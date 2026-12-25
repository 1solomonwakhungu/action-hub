import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// npm installs the `action-hub-mcp` bin as a symlink to dist/index.js, so
// process.argv[1] is the link while import.meta.url is the real file.
test("server starts when launched through a symlinked bin", async () => {
  const root = mkdtempSync(join(tmpdir(), "ah-bin-symlink-"));
  mkdirSync(join(root, "skills"));
  writeFileSync(join(root, "servers.json"), JSON.stringify({ servers: [], autoDiscover: false }));
  const bin = join(root, "action-hub-mcp");
  symlinkSync(join(import.meta.dirname, "../dist/index.js"), bin);
  const child = spawn(process.execPath, [bin], {
    env: {
      ...process.env,
      HOME: root,
      XDG_CACHE_HOME: join(root, ".cache"),
      ACTION_HUB_CONFIG: join(root, "servers.json"),
      ACTION_HUB_SKILLS_DIR: join(root, "skills"),
    },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = new Promise<void>((done) => child.once("close", () => done()));
  try {
    child.stdin.on("error", () => {}); // EPIPE when the server exits at once
    child.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bin", version: "1.0.0" } },
    })}\n`);
    let output = "";
    const replied = new Promise<void>((done) => {
      child.stdout.on("data", (chunk) => {
        output += String(chunk);
        if (output.includes("\n")) done();
      });
    });
    await Promise.race([replied, closed]);
    assert.match(output, /"serverInfo":\{"name":"action-hub"/);
  } finally {
    child.kill("SIGKILL");
    await closed;
    rmSync(root, { recursive: true, force: true });
  }
});
