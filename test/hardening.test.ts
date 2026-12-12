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
