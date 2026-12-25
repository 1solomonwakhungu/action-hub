import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// MCP stdio clients shut a server down by closing its stdin. A connected
// downstream server keeps the event loop alive, so EOF must end the process.
test("stdio server answers pending requests, then exits when stdin closes", async () => {
  const root = mkdtempSync(join(tmpdir(), "ah-stdio-eof-"));
  const pidFile = join(root, "downstream.pid");
  mkdirSync(join(root, "skills"));
  writeFileSync(join(root, "servers.json"), JSON.stringify({
    servers: [{
      id: "downstream",
      transport: {
        type: "stdio",
        command: process.execPath,
        args: [join(import.meta.dirname, "fixtures/f26-server.mjs")],
        env: { F26_PID_FILE: pidFile },
      },
      trust: "trusted",
      timeoutMs: 1_000,
    }],
    autoDiscover: false,
  }));
  const child = spawn(process.execPath, [join(import.meta.dirname, "../dist/index.js")], {
    env: {
      ...process.env,
      HOME: root,
      XDG_CACHE_HOME: join(root, ".cache"),
      ACTION_HUB_CONFIG: join(root, "servers.json"),
      ACTION_HUB_SKILLS_DIR: join(root, "skills"),
    },
    stdio: ["pipe", "pipe", "ignore"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += String(chunk); });
  const closed = new Promise<number | null>((done) => child.once("close", (code) => done(code)));
  try {
    const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "eof", version: "1.0.0" } } });
    send({ method: "notifications/initialized" });
    // The tool never answers, so this call is still pending at EOF and ends in
    // the 1s execution timeout.
    send({ id: 2, method: "tools/call", params: { name: "action_hub", arguments: { operation: "execute", action_id: "downstream:slow_tool", arguments: {} } } });
    child.stdin.end();

    const code = await Promise.race([closed, delay(15_000, "still running" as const, { ref: false })]);
    assert.equal(code, 0, "server must exit cleanly after stdin closes");
    assert.match(output, /"id":2\b/, "the pending call must be answered before exit");
    assert.ok(existsSync(pidFile), "the downstream server must have been started");
    assert.throws(() => process.kill(Number(readFileSync(pidFile, "utf8")), 0), "the downstream server must be stopped");
  } finally {
    child.kill("SIGTERM");
    if (await Promise.race([closed.then(() => true), delay(5_000, false, { ref: false })]) === false) child.kill("SIGKILL");
    await closed;
    rmSync(root, { recursive: true, force: true });
  }
});
