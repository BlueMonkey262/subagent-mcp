import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostPaths, readSnapshot } from "../src/host.js";
import { backendEnvironment } from "../src/adapters/environment.js";
import { dependencyContext } from "../src/dependencies.js";
import { mkdir } from "node:fs/promises";
import { contextTools } from "../src/context-tools.js";

test("runtime state is outside the checkout and malformed queues fail closed", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "private-state-"));
  assert.ok(!hostPaths(cwd).directory.startsWith(cwd + "/"));
  const file = join(cwd, "bad.json");
  await writeFile(file, JSON.stringify({ version: 1, agents: [], pending: [{ state: "queued" }] }));
  await assert.rejects(readSnapshot(file));
  const input = { agent: "general", prompt: "work", description: "test" };
  const pending = [{ id: "job", state: "queued", created_at: new Date().toISOString(), dependencies: [], input }];
  await writeFile(file, JSON.stringify({ version: 1, agents: [], pending }));
  await assert.rejects(readSnapshot(file), /Inconsistent/);
});

test("backend environments filter credentials and host flags even with overrides", () => {
  const old = process.env;
  try {
    process.env = { PATH: "/bin", ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "b", EXTRA: "c",
      SUBAGENT_MCP_HOST: "1", SUBAGENT_MCP_PASS_CODEX: "EXTRA,SUBAGENT_MCP_HOST" };
    assert.deepEqual(backendEnvironment("codex", {}, { SUBAGENT_MCP_HOST: "1", SUBAGENT_MCP_DEPTH: "2" }),
      { PATH: "/bin", OPENAI_API_KEY: "b", EXTRA: "c", SUBAGENT_MCP_DEPTH: "2" });
  } finally { process.env = old; }
});

test("dependency context shares one budget, selects fields and preserves source references", () => {
  const rows = ["a", "b"].map(agent_id => ({ agent_id, turn: 1, result: "duplicate",
    structured_result: { blob: "x".repeat(10_000), other: "omit this" } }));
  const context = dependencyContext(rows, 512, ["blob"]);
  assert.ok(context.length <= 512);
  assert.match(context, /"a".*truncated/);
  assert.match(context, /"b".*truncated/);
  assert.doesNotMatch(context, /duplicate|omit this/);
  assert.equal(dependencyContext([]), "");
});

test("context guidance respects checkout boundaries, executables and RTK hooks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "context-"));
  await mkdir(join(dir, ".codegraph"));
  for (const binary of ["rtk", "codegraph"]) await writeFile(join(dir, binary), "", { mode: 0o700 });
  assert.match(contextTools(dir, dir, "hook"), /codegraph explore.*\nRTK already/);
  const other = join(dir, "other");
  await mkdir(other);
  await writeFile(join(other, ".git"), "gitdir: elsewhere");
  assert.equal(contextTools(other, dir, "off"), "");
  assert.equal(contextTools(other, "", "hook"), "");
});

test("small dependency budgets keep complete short answers before reserving truncation markers", () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ agent_id: "a" + i, turn: 1, result: "OK" }));
  const full = dependencyContext(rows, 512);
  assert.equal(full, dependencyContext(rows));
  const partial = dependencyContext(rows.map(row => ({ ...row, result: "x".repeat(200) })), 512);
  assert.ok(partial.length <= 512);
  for (const row of rows) assert.ok(partial.includes(row.agent_id));
});
