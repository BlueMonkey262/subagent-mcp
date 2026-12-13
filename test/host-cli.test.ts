import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { verifyHostBuild, WORKER_ENTRY } from "../src/host-builds.js";

const cli = fileURLToPath(new URL("../../bin/host.mjs", import.meta.url));

test("host prepare targets --cwd independently of the source and keeps stdout scriptable", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "host-cli-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "target project");
  const install = join(root, "install");
  const env = { ...process.env, XDG_STATE_HOME: join(root, "state"), SUBAGENT_MCP_DEPTH: "" };
  const prior = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = env.XDG_STATE_HOME;
  t.after(() => {
    if (prior === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prior;
  });
  await mkdir(project);
  await mkdir(join(install, "dist/src"), { recursive: true });
  await mkdir(join(install, "node_modules"));
  for (const file of [WORKER_ENTRY, "package.json", "package-lock.json"]) await writeFile(join(install, file), "{}");
  const run = (...args: string[]) => promisify(execFile)(process.execPath, [cli, ...args], { cwd: root, env });
  const { stdout, stderr } = await run("prepare", "install", "--cwd", "target project");
  assert.match(stdout, /^[a-f0-9]{64}\n$/);
  assert.ok(stderr.includes(project));
  await verifyHostBuild(project, stdout.trim());
  await assert.rejects(verifyHostBuild(root, stdout.trim()), /project-specific.*host prepare.*--cwd/);
  await assert.rejects(run("prepare", "install", "--cwd", "missing"), /ENOENT/);
  await assert.rejects(run("prepare", "install", "--cwd", "install", "--cwd", project), /one project directory/);
});
