import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");

async function readText(relativePath: string): Promise<string> {
  return readFile(resolve(repoRoot, relativePath), "utf8");
}

async function readJson<T>(relativePath: string): Promise<T> {
  return JSON.parse(await readText(relativePath)) as T;
}

function assertContained(root: string, target: string, label: string): string {
  const rel = relative(root, target);
  assert.ok(!isAbsolute(rel) && !rel.startsWith(".."), `${label} must stay inside ${root}`);
  return rel;
}

interface CodexMarketplace {
  name: string;
  interface?: { displayName?: string };
  plugins: Array<{
    name: string;
    version?: string;
    source: { source: string; path: string };
    policy: { installation: string; authentication: string };
    category?: string;
  }>;
}

interface CodexPluginManifest {
  name: string;
  version: string;
  description: string;
  author: { name: string; url: string };
  homepage: string;
  repository: string;
  license: string;
  keywords: string[];
  skills: string;
  mcpServers: string;
  interface: {
    displayName: string;
    shortDescription: string;
    longDescription: string;
    developerName: string;
    category: string;
    capabilities: string[];
    websiteURL: string;
    defaultPrompt: string[];
  };
}

interface LegacyPluginManifest {
  name: string;
  version: string;
  author: { name: string; url: string };
}

interface McpConfig {
  mcpServers: Record<string, { command: string; args?: string[] }>;
}

interface GlamaManifest {
  $schema: string;
  maintainers: string[];
}

interface RootPackageJson {
  workspaces: string[];
}

interface ReleasePleaseConfig {
  packages: Record<
    string,
    {
      "extra-files"?: Array<{ type: string; path: string; jsonpath?: string }>;
    }
  >;
}

test("Codex marketplace and plugin manifests resolve consistently within the repo", async () => {
  const marketplace = await readJson<CodexMarketplace>(".agents/plugins/marketplace.json");
  const codexPlugin = await readJson<CodexPluginManifest>("packages/plugin/.codex-plugin/plugin.json");
  const legacyPlugin = await readJson<LegacyPluginManifest>("packages/plugin/plugin.json");
  const manifest = await readJson<Record<string, string>>(".release-please-manifest.json");
  const rpConfig = await readJson<ReleasePleaseConfig>("release-please-config.json");
  const readme = await readText("README.md");
  const harnessGuides = await readText("docs/harness-guides.md");

  assert.equal(marketplace.name, "action-hub");
  assert.equal(marketplace.interface?.displayName, "Action Hub");

  const entries = marketplace.plugins.filter((entry) => entry.name === codexPlugin.name);
  assert.equal(entries.length, 1, "marketplace.json must declare exactly one action-hub plugin entry");

  const entry = entries[0]!;
  assert.equal(entry.version, undefined, "marketplace entry should not override plugin manifest version");
  assert.equal(entry.source.source, "local");
  assert.ok(entry.source.path.startsWith("./"), "marketplace local source path must start with ./");
  assert.equal(entry.policy.installation, "AVAILABLE");
  assert.equal(entry.policy.authentication, "ON_USE");
  assert.equal(entry.category, codexPlugin.interface.category);

  const pluginRoot = resolve(repoRoot, entry.source.path);
  const relFromRepo = assertContained(repoRoot, pluginRoot, "marketplace plugin source");
  assert.equal(relFromRepo, "packages/plugin");

  assert.equal(codexPlugin.name, legacyPlugin.name);
  assert.equal(codexPlugin.version, legacyPlugin.version);
  assert.equal(codexPlugin.version, manifest["packages/plugin/server"]);
  assert.deepEqual(codexPlugin.author, legacyPlugin.author);
  assert.equal(codexPlugin.license, "MIT");
  assert.equal(codexPlugin.repository, "https://github.com/1solomonwakhungu/action-hub");
  assert.equal(codexPlugin.homepage, "https://1solomonwakhungu.github.io/action-hub/");
  assert.equal(codexPlugin.interface.displayName, "Action Hub");
  assert.ok(codexPlugin.interface.defaultPrompt.length > 0);

  assert.ok(codexPlugin.skills.startsWith("./"), "Codex plugin skills path must start with ./");
  const skillsDir = resolve(pluginRoot, codexPlugin.skills);
  assertContained(pluginRoot, skillsDir, "skills path");
  const skillGuide = await readFile(resolve(skillsDir, "action-hub", "SKILL.md"), "utf8");
  assert.ok(skillGuide.split(/\r?\n/).includes("name: action-hub"), "SKILL.md must declare name: action-hub");

  assert.ok(codexPlugin.mcpServers.startsWith("./"), "Codex plugin mcpServers path must start with ./");
  const mcpPath = resolve(pluginRoot, codexPlugin.mcpServers);
  assertContained(pluginRoot, mcpPath, "mcpServers path");
  const mcpConfig = JSON.parse(await readFile(mcpPath, "utf8")) as McpConfig;
  assert.equal(mcpConfig.mcpServers["action-hub"]?.command, "action-hub");
  assert.deepEqual(mcpConfig.mcpServers["action-hub"]?.args, ["start"]);

  const serverExtraFiles = rpConfig.packages["packages/plugin/server"]?.["extra-files"] ?? [];
  assert.ok(
    serverExtraFiles.some(
      (file) =>
        file.type === "json" &&
        file.path === "/packages/plugin/.codex-plugin/plugin.json" &&
        file.jsonpath === "$.version",
    ),
    "release-please-config.json must keep packages/plugin/.codex-plugin/plugin.json version in sync",
  );

  for (const doc of [readme, harnessGuides]) {
    assert.ok(
      doc.includes("codex plugin marketplace add 1solomonwakhungu/action-hub"),
      "docs must document codex plugin marketplace add command",
    );
    assert.ok(
      doc.includes("codex plugin add action-hub@action-hub"),
      "docs must document codex plugin add action-hub@action-hub",
    );
  }
});

test("Glama, Smithery, Docker, and server.json manifests stay consistent", async () => {
  const glama = await readJson<GlamaManifest>("glama.json");
  assert.equal(glama.$schema, "https://glama.ai/mcp/schemas/server.json");
  assert.ok(Array.isArray(glama.maintainers) && glama.maintainers.length > 0);
  assert.equal(new Set(glama.maintainers).size, glama.maintainers.length, "glama.json maintainers must be unique");
  assert.ok(glama.maintainers.includes("1solomonwakhungu"));

  const smithery = await readText("smithery.yaml");
  assert.match(smithery, /^startCommand:\s*$/m);
  assert.match(smithery, /^\s+type:\s+stdio\s*$/m);
  assert.match(smithery, /^\s+configSchema:\s*$/m);
  assert.match(smithery, /^\s+commandFunction:\s*\|-\s*$/m);

  const fnMatch = smithery.match(/commandFunction:\s*\|-\r?\n([\s\S]*?)\r?\n\s*exampleConfig:/);
  assert.ok(fnMatch?.[1], "smithery.yaml must define commandFunction block");
  const commandFnSource = fnMatch[1].replace(/^    /gm, "");
  const commandFn = new Function(`return (${commandFnSource});`)() as (
    config: Record<string, string>,
  ) => { command: string; args: string[]; env: Record<string, string> };

  assert.deepEqual(commandFn({}), {
    command: "node",
    args: ["packages/cli/dist/index.js", "start"],
    env: {},
  });
  const populated = commandFn({
    configPath: "/etc/action-hub/servers.json",
    skillsDir: "/opt/skills",
  });
  assert.deepEqual(populated, {
    command: "node",
    args: ["packages/cli/dist/index.js", "start"],
    env: {
      ACTION_HUB_CONFIG: "/etc/action-hub/servers.json",
      ACTION_HUB_SKILLS_DIR: "/opt/skills",
    },
  });

  const serverJson = await readJson<{
    packages: Array<{
      runtimeHint?: string;
      environmentVariables?: Array<{ name: string; format?: string; isRequired?: boolean }>;
    }>;
  }>("server.json");
  assert.equal(serverJson.packages[0]?.runtimeHint, "npx");
  const serverEnvNames = (serverJson.packages[0]?.environmentVariables ?? []).map((item) => item.name);
  assert.deepEqual(serverEnvNames, Object.keys(populated.env));

  const serverConfigSrc = await readText("packages/plugin/server/src/config.ts");
  const serverIndexSrc = await readText("packages/plugin/server/src/index.ts");
  assert.ok(serverConfigSrc.includes('process.env["ACTION_HUB_CONFIG"]'), "server config must read ACTION_HUB_CONFIG");
  assert.ok(serverIndexSrc.includes('process.env["ACTION_HUB_SKILLS_DIR"]'), "server index must read ACTION_HUB_SKILLS_DIR");

  const dockerfile = await readText("Dockerfile");
  const rootPkg = await readJson<RootPackageJson>("package.json");
  for (const workspace of rootPkg.workspaces) {
    assert.ok(
      dockerfile.includes(`COPY ${workspace}/package.json ${workspace}/`),
      `Dockerfile must copy ${workspace}/package.json so npm ci resolves all workspaces`,
    );
  }
  assert.ok(
    dockerfile.includes("COPY --from=builder /app/packages/core/vendor ./packages/core/vendor"),
    "Dockerfile must copy vendored MiniLM assets into the runtime image",
  );
  assert.ok(
    dockerfile.includes("/app/LICENSE"),
    "Dockerfile must copy LICENSE into the runtime image",
  );
  assert.match(dockerfile, /^USER node$/m);
  assert.match(dockerfile, /^CMD \["node", "packages\/cli\/dist\/index\.js", "start"\]$/m);

  const manifestPaths = [
    ".agents/plugins/marketplace.json",
    "packages/plugin/.codex-plugin/plugin.json",
    "packages/plugin/.codex-plugin/mcp.json",
    "glama.json",
    "smithery.yaml",
    "server.json",
    "Dockerfile",
    ".dockerignore",
  ];
  for (const manifestPath of manifestPaths) {
    const content = await readText(manifestPath);
    assert.ok(!/[\u2014\u2013]/.test(content), `${manifestPath} must not contain em or en dashes`);
  }
});
