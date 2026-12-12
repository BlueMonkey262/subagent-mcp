import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostPaths, readSnapshot } from "../src/host.js";

test("runtime state is outside the checkout and malformed queues fail closed", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "private-state-"));
  assert.ok(!hostPaths(cwd).directory.startsWith(cwd + "/"));
  const file = join(cwd, "bad.json");
  await writeFile(file, JSON.stringify({ version: 1, agents: [], pending: [{ state: "queued" }] }));
  await assert.rejects(readSnapshot(file));
});

import { backendEnvironment } from "../src/adapters/environment.js";
test("backend environments filter credentials and host flags even with overrides", () => {
  const old = process.env;
  try {
    process.env = { PATH: "/bin", ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "b", EXTRA: "c",
      SUBAGENT_MCP_HOST: "1", SUBAGENT_MCP_PASS_CODEX: "EXTRA,SUBAGENT_MCP_HOST" };
    assert.deepEqual(backendEnvironment("codex", {}, { SUBAGENT_MCP_HOST: "1", SUBAGENT_MCP_DEPTH: "2" }),
      { PATH: "/bin", OPENAI_API_KEY: "b", EXTRA: "c", SUBAGENT_MCP_DEPTH: "2" });
  } finally { process.env = old; }
});
