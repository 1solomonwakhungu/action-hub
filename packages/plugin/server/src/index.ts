#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { isJSONRPCErrorResponse, isJSONRPCRequest, isJSONRPCNotification, isJSONRPCResultResponse } from "@modelcontextprotocol/sdk/types.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { z } from "zod";
import {
  ActionHub,
  ActionHubError,
  CatalogCache,
  bootstrapCatalog,
  discoverSkillsFromDirectory,
  type ActionHubOptions,
} from "@action-hub/core";
import { DEFAULT_ABSTENTION_THRESHOLD, defaultConfigPath, loadConfig } from "./config.js";
import { createSdkClientFactory } from "./sdk-client.js";
import { warn, writeSnapshot, SnapshotDebouncer } from "./snapshot.js";
import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import {
  LOAD_DESCRIPTION_MAX_BYTES,
  LOAD_SCHEMA_MAX_BYTES,
  SEARCH_SUMMARY_MAX_BYTES,
  SKILL_INSTRUCTIONS_MAX_BYTES,
  hardenSchema,
  hardenText,
} from "./output-hardening.js";

/** One hardened formatter for every bundle-load response path. */
function hardenedBundlePayload(loaded: {
  id: string;
  displayName: string;
  description?: string;
  actions: Array<{ id: string; name: string; serverId: string; trust: string; summary: string; inputSchema?: unknown }>;
  tokensSaved: number;
}) {
  return {
    ok: true,
    bundle_id: loaded.id,
    display_name: hardenText(loaded.displayName, SEARCH_SUMMARY_MAX_BYTES),
    description: hardenText(loaded.description ?? "", LOAD_DESCRIPTION_MAX_BYTES),
    actions_count: loaded.actions.length,
    actions: loaded.actions.map((act) => ({
      action_id: act.id,
      name: hardenText(act.name, SEARCH_SUMMARY_MAX_BYTES),
      server: act.serverId,
      trust: act.trust,
      summary: hardenText(act.summary, SEARCH_SUMMARY_MAX_BYTES),
      input_schema: hardenSchema(act.inputSchema, LOAD_SCHEMA_MAX_BYTES),
    })),
    tokens_saved: loaded.tokensSaved,
    next: "All actions in this bundle are loaded. Call execute with any action_id and matching arguments.",
  };
}

const TOOL_DESCRIPTION = `Search, load, and run capabilities from every connected MCP server and installed skill.

Use this whenever a task needs an integration that is not already among your visible tools, or when you are unsure whether a capability exists.

Always follow three steps in order:
1. search — describe the task in natural language. Returns ranked candidates without schemas.
2. load — pass an action_id from search. Returns the full JSON Schema for its arguments.
3. execute — pass the same action_id plus arguments matching the loaded schema.

Never execute an action you have not loaded in this conversation; argument names cannot be reliably guessed from an action name.

If the request is vague or you do not know which integration owns it, call list_servers first. It returns a compressed index of the connected servers and the domain words each one covers; then search with those words or restrict the search with server_id.

Some actions are gated. If execute returns status "approval_required", it did NOT run. Show the user the server, action, and arguments, ask them to confirm, and only if they agree repeat the identical execute call with approval_token set to the returned token. The token is single-use, expires quickly, and is only valid for those exact arguments. Never approve on the user's behalf.`;

const inputShape = {
  operation: z
    .enum(["search", "load", "execute", "load_bundle", "search_bundles", "list_servers"])
    .describe("search finds candidates, load returns one action's schema, execute runs it, load_bundle loads a compound bundle of actions, list_servers returns a compressed index of connected servers and their domain words"),
  query: z
    .string()
    .optional()
    .describe("Natural-language description of the task. Required for search; ignored otherwise."),
  action_id: z
    .string()
    .optional()
    .describe("Identifier returned by search. Required for load and execute."),
  bundle_id: z
    .string()
    .optional()
    .describe("Identifier of a bundle to load. Required for load_bundle, or load when loading a bundle."),
  arguments: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("Arguments for execute, matching the schema returned by load."),
  server_id: z.string().optional().describe("Restrict a search to one server."),
  limit: z.number().int().min(1).max(50).optional().describe("Max search results. Default 10."),
  include_schema: z
    .boolean()
    .optional()
    .describe("When true, returns the inputSchema for matched actions directly in search results, saving a load round-trip."),
  approval_token: z
    .string()
    .optional()
    .describe(
      "Token from a prior approval_required response. Pass it on an identical execute call, only after the user has explicitly confirmed. Single-use, short-lived, and bound to these exact arguments.",
    ),
} as const;

export interface HubRuntime {
  hub: ActionHub;
  cache: CatalogCache;
  configHash: string;
  configPath: string;
  /**
   * Resolves when the authoritative re-index has completed and been written
   * back. With the deferred startup refresh this stays pending until
   * `startRefresh()` is called; `close()` awaits it only once started.
   */
  refreshed: Promise<unknown>;
  /** SQ3 (F49 pt2): flagged "no confident match" abstention settings. */
  searchAbstention: { enabled: boolean; threshold: number };
  /**
   * Starts the deferred re-index exactly once (subsequent calls return the
   * same promise). Hosts call this after the MCP transport is connected so
   * the re-index cannot steal the event loop before the server answers its
   * first request (stress finding F23).
   */
  startRefresh(): Promise<unknown>;
  /**
   * Coalesces the post-execute snapshot writes (F18 part 2). Optional so
   * lightweight test runtimes can omit it; dispatch falls back to the
   * per-execute write when absent.
   */
  snapshotDebouncer?: Pick<SnapshotDebouncer, "markDirty" | "flush">;
  close(): Promise<void>;
}

/**
 * Optional runtime overrides (F68/F69): tests default embeddings OFF (the
 * SQ4 default loads the WASM model and kicks a background rebuild whose
 * bounded close-settlement can leave trailing writes — it raced the test's
 * final rmdir with ENOTEMPTY) and can inject a CatalogCache to make the
 * post-embedding vector write deterministic (delayed or never-settling).
 * Omitted keys keep the production defaults.
 */
export interface HubRuntimeOptions {
  embeddings?: ActionHubOptions["embeddings"];
  cache?: CatalogCache;
}

export async function createHubRuntime(options: HubRuntimeOptions = {}): Promise<HubRuntime> {
  const configPath = defaultConfigPath();
  const config = await loadConfig(configPath);

  const hub = new ActionHub({
    servers: config.servers,
    bundles: config.bundles,
    clientFactory: createSdkClientFactory({ onWarning: warn }),
    policy: { autoApproveAtOrAbove: config.autoApproveAtOrAbove },
    approvals: { ttlMs: config.approvalTtlMs },
    ...(options.embeddings !== undefined ? { embeddings: options.embeddings } : {}),
  });

  // Skills are local and cheap, so they are treated as always-live: after the
  // catalog is restored from the warm cache (which may contain stale skill
  // records), the entire skill set is replaced with the current config +
  // skills-directory set — including removals.
  const skillsDir = process.env["ACTION_HUB_SKILLS_DIR"] ?? resolve(homedir(), ".action-hub", "skills");
  const dirSkills = await discoverSkillsFromDirectory(skillsDir);
  const configSkillIds = new Set((config.skills ?? []).map((s) => s.id));
  const skillRecords = [
    ...(config.skills ?? []).map((s) => ({
      id: s.id,
      name: s.name,
      serverId: s.sourceClient ?? "skills",
      summary: s.summary,
      description: s.description,
      tags: s.tags,
      trust: s.trust ?? "trusted",
    })),
    ...dirSkills
      .filter((s) => {
        if (configSkillIds.has(s.id)) {
          warn(
            `skill "${s.id}" is defined in both ${configPath} and ${skillsDir}; the config entry wins`,
          );
          return false;
        }
        return true;
      })
      .map((s) => ({
        id: s.id,
        name: s.name,
        serverId: s.sourceClient ?? "skills",
        summary: s.summary,
        description: s.description,
        tags: s.tags,
        trust: s.trust ?? "trusted",
      })),
  ];

  const cache = options.cache ?? new CatalogCache({ onWarning: warn });

  // A warm cache makes the hub answerable immediately. The authoritative
  // re-index is DEFERRED (F23): starting it here monopolises the event loop
  // before the MCP server answers initialize, which measured ~2 s of added
  // first-response latency at 15K actions and erased the warm-start win.
  // connectMcpClient starts it once the transport is connected.
  const bootstrap = await bootstrapCatalog(hub, {
    servers: config.servers,
    cache,
    onWarning: warn,
    deferRefresh: true,
  });

  hub.replaceSkills(skillRecords);

  // F18 part 2: coalesce the post-execute snapshot writes into at most one
  // per interval instead of rewriting the whole catalog after every execute.
  const snapshotDebouncer = new SnapshotDebouncer(() => writeSnapshot(hub, bootstrap.configHash, cache));

  let startedRefresh: Promise<unknown> | undefined;
  const startRefresh = (): Promise<unknown> => {
    startedRefresh ??= bootstrap.startRefresh().then(
      (results) => {
        for (const result of results) {
          if (result.error) warn(`failed to index "${result.serverId}": ${result.error}`);
        }
        return results;
      },
      (cause: unknown) => {
        warn(`re-index failed: ${cause instanceof Error ? cause.message : String(cause)}`);
        return [];
      },
    );
    return startedRefresh;
  };

  return {
    hub,
    cache,
    configHash: bootstrap.configHash,
    configPath,
    refreshed: bootstrap.refreshed,
    searchAbstention: config.searchAbstention,
    startRefresh,
    snapshotDebouncer,
    close: async () => {
      // Await only a refresh that was actually started; a runtime that never
      // connected must not force a full re-index at shutdown.
      if (startedRefresh) await startedRefresh.catch(() => undefined);
      await snapshotDebouncer.dispose();
      await hub.close();
      // F69: drain the post-embedding vector write, bounded. The persistence
      // stays off the startup critical path, but shutdown must not outlive it
      // — a pending cache.json.tmp rename racing the host's temp-dir cleanup
      // produced real post-close ENOENTs. The write promise never rejects
      // (failures surface via onWarning); on a timeout the non-settlement is
      // surfaced the same way, not swallowed, and the losing timer is
      // CLEARED so close() leaves no dangling handle.
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          bootstrap.vectorsWritten().then(() => {
            settled = true;
          }),
          new Promise<void>((done) => {
            // NOT unref'd: this deadline is real shutdown work. An unref'd
            // timer lets a quiet process exit before the bound fires (the
            // standalone blocked-write test showed the loop draining first).
            timer = setTimeout(done, 2_000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (!settled) {
        warn("post-embedding cache write did not settle within 2s of close()");
      }
    },
  };
}

export { startHttpServer, HUB_HTTP_TOKEN_ENV_VAR, type HttpServerOptions, type HttpServerHandle } from "./http-server.js";

export function createMcpServer(runtime: HubRuntime): McpServer {
  const server = new McpServer({ name: "action-hub", version: "0.2.0" }); // x-release-please-version

  // F23 rework: the authoritative re-index starts only after the server has
  // actually HANDLED an initialize handshake — `server.connect` merely
  // attaches the transport and would start the refresh before the first
  // response. The SDK fires `oninitialized` after the initialize exchange is
  // processed, for both stdio and HTTP transports. Memoised in the runtime,
  // so repeated connects or stateless HTTP requests start it at most once.
  server.server.oninitialized = () => {
    runtime.startRefresh();
  };

  server.registerTool(
    "action_hub",
    {
      title: "Action Hub",
      description: TOOL_DESCRIPTION,
      inputSchema: inputShape,
    },
    async (input) => {
      try {
        return text(
          await dispatch(
            runtime.hub,
            input,
            runtime.configHash,
            runtime.cache,
            runtime.snapshotDebouncer,
            runtime.searchAbstention,
          ),
        );
      } catch (cause) {
        const message =
          cause instanceof ActionHubError || cause instanceof Error
            ? cause.message
            : String(cause);
        return { ...text({ ok: false, error: message }), isError: true };
      }
    },
  );

  // FX19 (F6/F7): MCP-conformance guards around the SDK's registered
  // handlers. Tool-level input errors are normally CallToolResult errors
  // (isError), but two violations are protocol-level per the MCP spec and
  // must surface as JSON-RPC -32602: a missing/empty query for `search`
  // (and missing action_id for load/execute, same validation class), and an
  // unrecognized `tools/list` cursor (we never issue cursors, so any cursor
  // is unknown). The SDK converts McpErrors thrown inside the tool callback
  // into tool results, so these guards wrap the registered handlers
  // themselves. The private _requestHandlers map is pinned to the bundled
  // SDK version; if it ever moves, the guards degrade to the previous
  // behavior (no conformance error) rather than breaking the server.
  const protocol = server.server as unknown as {
    _requestHandlers?: Map<string, (request: unknown, extra: unknown) => Promise<unknown>>;
  };
  const requestHandlers = protocol._requestHandlers;
  if (requestHandlers) {
    const originalCallTool = requestHandlers.get("tools/call");
    if (originalCallTool) {
      requestHandlers.set("tools/call", async (request, extra) => {
        const params = (request as { params?: { arguments?: Record<string, unknown> } }).params ?? {};
        const input = (params.arguments ?? {}) as ToolInput;
        if (input.operation === "search" && (typeof input.query !== "string" || input.query.trim() === "")) {
          throw new McpError(ErrorCode.InvalidParams, "query is required");
        }
        const actionId = typeof input.action_id === "string" ? input.action_id.trim() : "";
        if (input.operation === "load" && actionId === "" && (typeof input.bundle_id !== "string" || input.bundle_id.trim() === "")) {
          // load supports two routes (action_id or bundle_id, dispatch "load"
          // case); at least one nonblank identifier is required.
          throw new McpError(ErrorCode.InvalidParams, `"action_id" (or "bundle_id") is required for operation "load"`);
        }
        if (input.operation === "execute" && actionId === "") {
          throw new McpError(ErrorCode.InvalidParams, `"action_id" is required for operation "execute"`);
        }
        return originalCallTool(request, extra);
      });
    }
    const originalListTools = requestHandlers.get("tools/list");
    if (originalListTools) {
      requestHandlers.set("tools/list", async (request, extra) => {
        // The hub issues no pagination cursors, so ANY cursor — including
        // the empty string, which is valid Cursor input syntax (z.string())
        // but identifies no page — is unknown (FX19 rework).
        if ("cursor" in ((request as { params?: object }).params ?? {})) {
          throw new McpError(ErrorCode.InvalidParams, "Unknown pagination cursor");
        }
        return originalListTools(request, extra);
      });
    }
  }

  return server;
}

export async function connectMcpClient(runtime: HubRuntime, transport: Transport): Promise<McpServer> {
  const server = createMcpServer(runtime);
  await server.connect(transport);
  // The authoritative re-index is NOT started here: `server.connect` only
  // attaches the transport. createMcpServer wires it to the initialize
  // handshake (`server.server.oninitialized`), so the refresh begins after
  // the server has actually handled a request, never before its first
  // response (F23 rework). A client that never handshakes simply never
  // triggers it; HTTP stateless requests additionally trigger it after the
  // first handled request in http-server.ts.
  return server;
}

export async function runDaemonServer(): Promise<void> {
  const { runDaemon } = await import("./daemon.js");
  await runDaemon();
}

/**
 * F53 (P3): over stdio, the MCP SDK silently drops malformed JSON-RPC frames:
 * `StdioServerTransport` reports both unparseable lines and parseable-but-
 * non-JSON-RPC frames (e.g. a top-level `arguments` object) to `onerror`
 * without replying (shared/protocol.js dispatches unclassifiable frames to
 * `onerror` and never answers). A client that sent a request with an id then
 * waits for that id and hangs.
 *
 * Fix (packet F53-R2 option A, no stream wrapping): hook the transport error
 * path via `server.onerror` and classify each reported error:
 *  - `SyntaxError` (unparseable JSON) -> `-32700 Parse error`, `id: null`
 *    (the JSON-RPC 2.0 spec requires a null id when the id is undetectable);
 *  - schema-invalid frames surface as the SDK's ZodError, which does NOT
 *    expose the parsed frame (verified against the SDK source: union failure
 *    issues carry no input), so the reply is `-32600 Invalid Request` with
 *    `id: null` — never a guessed id;
 * Every frame is answered at most once (WeakSet guard). Valid frames keep
 * the SDK's own ReadBuffer path (its 10 MiB bound and UTF-8 handling)
 * untouched.
 */
export function installStdioMalformedFrameReplies(server: McpServer): void {
  const answered = new WeakSet<object>();
  // McpServer wraps the raw Protocol (with the connected transport) at
  // `.server`; error reports and the live transport live there.
  const protocol = server.server as unknown as {
    onerror: ((error: unknown) => void) | undefined;
    transport?: Transport;
  };
  protocol.onerror = (error: unknown): void => {
    if (typeof error !== "object" || error === null || answered.has(error)) return;
    answered.add(error); // at most one reply per reported frame
    const isSyntaxError = error instanceof SyntaxError;
    const isSchemaRejection = !isSyntaxError && (error as { name?: unknown }).name === "ZodError";
    if (!isSyntaxError && !isSchemaRejection) return; // not a malformed frame; don't guess
    // JSON-RPC 2.0: unparseable JSON -> -32700; parseable but not a valid
    // JSON-RPC message -> -32600. Both classifier paths (SyntaxError,
    // ZodError) expose neither the frame nor its id, so the reply id is
    // always null (JSON-RPC 2.0 requires null when the id is undetectable).
    // F56b (HYG3): an earlier draft echoed the id out of the SDK's "Unknown
    // message type" error message, but that error class is neither a
    // SyntaxError nor a ZodError, so it is rejected by the classifier above
    // and never reaches this code — the branch was unreachable and is gone.
    const parseErrorCode = isSyntaxError ? -32700 : -32600;
    const detail = isSyntaxError
      ? "Parse error"
      : "Invalid Request: the frame was not a valid JSON-RPC message";
    const id: string | number | null = null;
    void protocol.transport
      ?.send({ jsonrpc: "2.0", id, error: { code: parseErrorCode, message: detail } } as unknown as JSONRPCMessage)
      .catch(() => undefined);
  };
}

/**
 * Boots the Action Hub meta-MCP server on stdio and resolves on transport
 * close or a termination signal.
 */
export async function runServer(): Promise<void> {
  const runtime = await createHubRuntime();
  const transport = new StdioServerTransport();
  const server = await connectMcpClient(runtime, transport);
  installStdioMalformedFrameReplies(server);
  await new Promise<void>((resolveShutdown) => {
    let closing = false;
    const shutdown = () => {
      if (closing) return;
      closing = true;
      void runtime.close()
        .catch(() => undefined)
        .finally(() => resolveShutdown());
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    transport.onclose = shutdown;
    // StdioServerTransport does not watch for EOF, and connected downstream
    // servers keep the process alive after the client is gone. Requests already
    // received are answered first; each one has its own execution timeout.
    const { _requestHandlerAbortControllers: inFlight } = server.server as unknown as {
      _requestHandlerAbortControllers?: Map<unknown, unknown>;
    };
    process.stdin.once("end", () => {
      const drain = () => {
        if (inFlight?.size) setTimeout(drain, 50);
        else shutdown();
      };
      setImmediate(drain);
    });
  });
}

type ToolInput = {
  operation: "search" | "load" | "execute" | "load_bundle" | "search_bundles" | "list_servers";
  query?: string;
  action_id?: string;
  bundle_id?: string;
  arguments?: Record<string, unknown>;
  server_id?: string;
  limit?: number;
  include_schema?: boolean;
  approval_token?: string;
};

async function dispatch(
  hub: ActionHub,
  input: ToolInput,
  configHash: string,
  cache: CatalogCache,
  snapshots?: Pick<SnapshotDebouncer, "markDirty" | "flush">,
  abstention: { enabled: boolean; threshold: number } = {
    enabled: false,
    threshold: DEFAULT_ABSTENTION_THRESHOLD,
  },
): Promise<unknown> {
  switch (input.operation) {
    case "search": {
      const includeSchema = input.include_schema === true;
      const hits = await hub.search(input.query ?? "", {
        limit: input.limit ?? 10,
        serverIds: input.server_id ? [input.server_id] : undefined,
        includeSchema,
      });
      // SQ3 (F49 part 2): flagged "no confident match" abstention. When the
      // flag is on and the top hit scores below the calibrated threshold, the
      // response says so instead of presenting low-confidence hits as facts.
      // Additive and backward compatible: `results` is empty and `abstained`
      // explains why; `closestMatch` preserves the near miss for the agent.
      // Bundle discovery runs FIRST and vetoes abstention: the general
      // search route has a bundle-discovery contract, and a matching bundle
      // is a confident capability the flag must not hide. The echoed query
      // is deliberately omitted — every echoed field on this server carries
      // an explicit output budget, and the agent already knows its own
      // query. Calibration: the legacy pre-SQ4 0.8 figure (measured on the
      // fused blend score) refused 31/31 real matches on the MiniLM cosine
      // channel. Held-out recalibration (`stress/abstention-threshold.mjs`
      // and `docs/harness-guides.md`) selected 0.36 as the shipped default
      // (30/31 real matches retained, 33/35 no-match queries abstained, and
      // harmless under the hashed fallback); the flag remains default-off so
      // operators can calibrate against their own catalog before opting in.
      const matchingBundles = hub.searchBundles(input.query ?? "");
      if (abstention.enabled && matchingBundles.length === 0) {
        // Confidence keys on the RAW semantic score when the channel is
        // active (SQ4): under RRF fusion the fused `score` is rank-scale
        // (≈1/(60+rank)) and has no absolute meaning, so thresholds
        // calibrated on semantic cosines (SQ1/SQ3) would refuse every
        // match. Under the hashed fallback `semantic` is the hashed-index
        // cosine (search.ts populates it whenever a scorer returned scores);
        // only with no semantic channel, or when the scorer failed for the
        // query, does the fused score stand in.
        // Both are cosine-scale, but they do not share an operating point
        // (see the calibration in docs/harness-guides.md).
        const topScore = hits[0]?.semantic ?? hits[0]?.score ?? 0;
        if (hits.length === 0 || topScore < abstention.threshold) {
          return {
            ok: true,
            count: 0,
            results: [],
            abstained: true,
            reason: "no_confident_match",
            threshold: abstention.threshold,
            closestMatch: hits[0]
              ? {
                  id: hits[0].id,
                  score: Math.round((hits[0].semantic ?? hits[0].score ?? 0) * 1000) / 1000,
                }
              : null,
            hint: "No action scored above the confidence threshold and no bundle matched. Rephrase with the exact tool or domain name (see servers), or ask the user how to proceed.",
            // Domain awareness (r/mcp follow-up 4): the compact directory
            // rides along so the agent can re-aim at a server without a
            // second round trip. Bounded: one short line per server, at most
            // COMPACT_DIRECTORY_MAX_SERVERS rows.
            ...compactDirectory(hub),
          };
        }
      }
      return {
        ok: true,
        count: hits.length,
        // An empty hit list is the other "I do not know which integration"
        // moment: hand over the compact directory instead of a bare [].
        ...(hits.length === 0 && matchingBundles.length === 0 ? compactDirectory(hub) : {}),
        results: hits.map((hit) => ({
          action_id: hit.id,
          name: hardenText(hit.name, SEARCH_SUMMARY_MAX_BYTES),
          server: hit.serverId,
          kind: hit.kind,
          summary: hardenText(hit.summary, SEARCH_SUMMARY_MAX_BYTES),
          ...(hit.inputSchema ? { input_schema: hardenSchema(hit.inputSchema, LOAD_SCHEMA_MAX_BYTES) } : {}),
        })),
        ...(matchingBundles.length > 0
          ? {
              bundles: matchingBundles.map((b) => ({
                bundle_id: b.id,
                display_name: hardenText(b.displayName, SEARCH_SUMMARY_MAX_BYTES),
                description: hardenText(b.description ?? "", SEARCH_SUMMARY_MAX_BYTES),
              })),
            }
          : {}),
        next: hits.length > 0
          ? includeSchema
            ? "You can directly call execute with the action_id and arguments."
            : "Call load with an action_id to get its argument schema, or execute directly if you already have the schema."
          : undefined,
      };
    }

    case "list_servers": {
      // Compressed domain/server awareness (r/mcp follow-up 4). Loaded as a
      // tool RESULT on demand, so the single fixed action_hub tool and its
      // description stay cache-stable: nothing about the catalog leaks into
      // the tool definition and no list_changed is ever emitted.
      const servers = hub.serverDirectory();
      return {
        ok: true,
        count: servers.length,
        servers: servers.map((entry) => ({
          server: entry.serverId,
          ...(entry.displayName ? { display_name: hardenText(entry.displayName, SEARCH_SUMMARY_MAX_BYTES) } : {}),
          ...(entry.description ? { description: hardenText(entry.description, SEARCH_SUMMARY_MAX_BYTES) } : {}),
          actions: entry.actionCount,
          kinds: entry.kinds,
          keywords: entry.keywords.map((keyword) => hardenText(keyword, DIRECTORY_KEYWORD_MAX_BYTES)),
        })),
        next:
          servers.length > 0
            ? "Pick the server whose domain words fit the task, then search with those words or pass its id as server_id."
            : "No servers are indexed yet. Search will return nothing until a server is configured and indexed.",
      };
    }

    case "search_bundles": {
      const bundles = hub.searchBundles(input.query ?? "");
      return {
        ok: true,
        count: bundles.length,
        bundles: bundles.map((b) => ({
          bundle_id: b.id,
          display_name: hardenText(b.displayName, SEARCH_SUMMARY_MAX_BYTES),
          description: hardenText(b.description ?? "", SEARCH_SUMMARY_MAX_BYTES),
          server_ids: b.serverIds,
          action_ids: b.actionIds,
        })),
        next: "Call load_bundle with bundle_id to load all tools in a bundle.",
      };
    }

    case "load_bundle": {
      const bundleId = input.bundle_id ?? input.action_id;
      if (!bundleId) throw new Error(`"bundle_id" is required for operation "load_bundle".`);
      return hardenedBundlePayload(hub.loadBundle(bundleId));
    }

    case "load": {
      if (input.bundle_id) {
        return hardenedBundlePayload(hub.loadBundle(input.bundle_id));
      }
      const actionId = requireActionId(input, "load");
      const action = hub.load(actionId);
      const descriptionLimit =
        action.kind === "skill" ? SKILL_INSTRUCTIONS_MAX_BYTES : LOAD_DESCRIPTION_MAX_BYTES;
      return {
        ok: true,
        action_id: action.id,
        name: hardenText(action.name, SEARCH_SUMMARY_MAX_BYTES),
        server: action.serverId,
        kind: action.kind,
        trust: action.trust,
        description: hardenText(action.description ?? action.summary, descriptionLimit),
        input_schema: hardenSchema(action.inputSchema, LOAD_SCHEMA_MAX_BYTES),
        next:
          action.kind === "skill"
            ? "This is a skill. Follow its instructions; do not execute it."
            : "Call execute with this action_id and arguments matching input_schema.",
      };
    }

    case "execute": {
      const actionId = requireActionId(input, "execute");
      const result = await hub.execute(
        actionId,
        input.arguments ?? {},
        input.approval_token ? { approvalToken: input.approval_token } : {},
      );
      // Marks the on-disk snapshot stale instead of rewriting the whole
      // persisted catalog after every execute (F18 part 2); the debouncer
      // coalesces bursts and flushes on close. Falls back to the per-execute
      // write when the runtime provides no debouncer (lightweight tests).
      if (snapshots) snapshots.markDirty();
      else void writeSnapshot(hub, configHash, cache);

      if (result.approval) {
        const approval = result.approval;
        return {
          ok: false,
          status: "approval_required",
          action_id: approval.actionId,
          server: approval.serverId,
          name: hardenText(approval.name, SEARCH_SUMMARY_MAX_BYTES),
          trust: approval.trust,
          reason: approval.reason,
          arguments_summary: approval.argumentsSummary,
          argument_keys: approval.argumentKeys,
          approval_token: approval.approvalToken,
          expires_at: approval.expiresAt,
          expires_in_seconds: Math.round(approval.ttlMs / 1000),
          executed: false,
          next: approval.instructions,
          duration_ms: result.durationMs,
        };
      }

      return {
        ok: result.ok,
        action_id: result.actionId,
        content: result.content,
        error: result.error,
        duration_ms: result.durationMs,
        cached: result.cached === true,
      };
    }
  }
}

/** Keywords come from the tokenizer (letters, digits, emoji), so this cap is a guard, not a budget. */
const DIRECTORY_KEYWORD_MAX_BYTES = 64;
/** Keywords per server in the directory that rides along on abstention and empty-result responses. */
const COMPACT_DIRECTORY_KEYWORDS = 4;
/**
 * Upper bound on servers in the ride-along directory. The abstention and
 * empty-page responses are supposed to stay small; past this many servers
 * the list is cut (in id order) and `servers_truncated` points the agent at
 * list_servers for the full set. 64 rows of four short words is about 4 KB
 * pretty-printed.
 */
const COMPACT_DIRECTORY_MAX_SERVERS = 64;

interface CompactDirectory {
  servers: Array<{ server: string; keywords: string[] }>;
  servers_truncated?: { shown: number; total: number; next: string };
}

/**
 * The directory in its smallest useful form (server id + a few domain words)
 * for responses that already carry a hint. The full entry set, with display
 * names and descriptions, is one list_servers call away. Returned as a
 * partial payload so the truncation marker only appears when it applies.
 */
function compactDirectory(hub: ActionHub): CompactDirectory {
  const entries = hub.serverDirectory({ keywordsPerServer: COMPACT_DIRECTORY_KEYWORDS });
  const servers = entries.slice(0, COMPACT_DIRECTORY_MAX_SERVERS).map((entry) => ({
    server: entry.serverId,
    keywords: entry.keywords.map((keyword) => hardenText(keyword, DIRECTORY_KEYWORD_MAX_BYTES)),
  }));
  return {
    servers,
    ...(entries.length > servers.length
      ? {
          servers_truncated: {
            shown: servers.length,
            total: entries.length,
            next: "Call list_servers for the full directory.",
          },
        }
      : {}),
  };
}

function requireActionId(input: ToolInput, operation: string): string {
  if (!input.action_id) {
    throw new Error(`"action_id" is required for operation "${operation}". Run a search first.`);
  }
  return input.action_id;
}

function text(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
}

function isRunAsEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    // npm links bins, so argv[1] is a symlink while import.meta.url is the real file.
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isRunAsEntryPoint()) {
  const launch = process.argv.includes("--daemon")
    ? runDaemonServer()
    : runServer();

  launch.then(
    () => process.exit(0),
    (cause: unknown) => {
      process.stderr.write(
        `action-hub: fatal: ${cause instanceof Error ? cause.stack : String(cause)}\n`,
      );
      process.exit(1);
    },
  );
}
