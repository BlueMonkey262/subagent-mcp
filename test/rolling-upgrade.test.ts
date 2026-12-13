import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { buildInfo, connectHost, delay, HostClient, hostPaths, HostSession, isAlive } from "../src/host.js";
import { readManifest } from "../src/generation-layout.js";
import { prepareHostBuild } from "../src/host-builds.js";
import { projectKey } from "../src/storage/private.js";
import { readProjectResults } from "../src/watch.js";

const install = fileURLToPath(new URL("../../", import.meta.url));
const serverPath = join(install, "dist", "src", "server.js");
const fixture = join(install, "test", "rolling-claude-fixture.mjs");
process.env.SUBAGENT_MCP_UPDATE_CHECK = "0";

interface Generation {
  id: string;
  build: string;
  running_build?: string;
  state: string;
  pid?: number;
  scheduled?: number;
}
interface Status {
  active_build: string;
  active_generation: string;
  router_pid: number;
  generations: Generation[];
  last_upgrade_error?: string;
}
interface AgentResult {
  agent_id: string;
  status: string;
  result?: string;
  request_id?: string;
  turn?: number;
}
interface Launch {
  agent: string;
  resumed: boolean;
  worker: number;
  socket: string;
  token: string;
}
interface Dashboard {
  host: Status;
  approvals: { request_id: string; agent_id: string; ensemble_id: string }[];
  agents: { agent_id: string; state: string; name?: string }[];
  concurrency: { active: number; waiting: number; per_backend: { claude: { active: number; limit: number } } };
}

async function eventually<T>(check: () => Promise<T | undefined>, timeout = 8_000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const observed = await check();
    if (observed !== undefined) return observed;
    await delay(35);
  }
  throw new Error("Timed out waiting for rolling host state");
}

async function preparedBuilds(cwd: string, source: string): Promise<{ next: string; broken: string }> {
  await mkdir(join(source, "dist"), { recursive: true });
  for (const path of ["dist/src", "node_modules", "package.json", "package-lock.json"]) {
    await cp(join(install, path), join(source, path), { recursive: true, verbatimSymlinks: true });
  }
  const worker = join(source, "dist", "src", "generation-worker.js");
  await appendFile(worker, `
import { existsSync } from "node:fs";
if (existsSync(".fixture-refuse-startup")) throw new Error("selected worker failed on cold startup");
`);
  const next = await prepareHostBuild(cwd, source);
  await appendFile(worker, "\nthrow new Error('candidate failed before readiness');\n");
  const broken = await prepareHostBuild(cwd, source);
  // The prepared artifacts must be self-contained after the operator removes the build checkout.
  await rm(source, { recursive: true });
  return { next, broken };
}

async function makeProject(root: string) {
  const cwd = join(root, "project");
  const agentsDirectory = join(cwd, ".subagents");
  const modelsFile = join(agentsDirectory, "models.yaml");
  const launchesPath = join(cwd, "fixture-launches.jsonl");
  const bin = join(root, "bin");
  await mkdir(agentsDirectory, { recursive: true });
  await mkdir(bin);
  await writeFile(join(bin, "claude"),
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixture)} "$@"\n`, { mode: 0o700 });
  await writeFile(modelsFile, "models:\n  claude: [fixture-model]\n  codex: []\n  opencode: []\n  antigravity: []\n  cursor: []\n  copilot: []\n  vibe: []\nmaxConcurrent: 4\nperBackendConcurrency:\n  claude: 3\n");
  await writeFile(join(agentsDirectory, "general.md"), `---
name: general
backend: claude
model: fixture-model
description: Rolling upgrade fixture
permission:
  mode: manual
  default: escalate
env:
  PATH: ${JSON.stringify(bin + ":" + process.env.PATH)}
  ROLLING_TEST_LAUNCHES: ${JSON.stringify(launchesPath)}
---
Use the fixture.
`);
  return { cwd, agentsDirectory, modelsFile, launchesPath, scriptPath: serverPath };
}

async function stopRouter(pid: number | undefined): Promise<void> {
  if (pid === undefined || !isAlive(pid)) return;
  // The PID came from this test's private socket.
  try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
  await eventually(async () => !isAlive(pid) ? true : undefined, 15_000);
}

test("rolling cutover retains old ownership, globally admits work and reopens a drained shard on the new build",
  { timeout: 90_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "subagent-rolling-integration-"));
    const { cwd, agentsDirectory, modelsFile, launchesPath } = await makeProject(root);
    const session = new HostSession({ cwd, agentsDirectory, modelsFile, scriptPath: serverPath });
    const socket = hostPaths(cwd).socketPath;
    const detached: Record<string, unknown>[] = [];
    const ensembles: Record<string, unknown>[] = [];
    const launches = async (): Promise<Launch[]> => (await readFile(launchesPath, "utf8")).trim().split("\n")
      .map(line => JSON.parse(line) as Launch);
    const status = async () => await session.call("host_status") as Status;
    const board = async () => await session.call("get_dashboard") as Dashboard;
    const spawn = async (prompt: string, args = {}) => await session.call("spawn_agent", {
      agent: "general", description: "rolling fixture", prompt, ...args,
    }) as AgentResult;
    session.onDetached(event => detached.push(event));
    session.onEnsemble(event => ensembles.push(event));
    let nested: HostClient | undefined;
    let observer: HostClient | undefined;
    let approver: HostClient | undefined;
    let cleanupPid: number | undefined;
    try {
      const { next, broken } = await preparedBuilds(cwd, join(root, "candidate-install"));
      await session.connect();
      await session.attachSession();
      const initial = await status();
      cleanupPid = initial.router_pid;
      const old = initial.generations.find(generation => generation.id === initial.active_generation)!;
      assert.ok(old.pid);
      await assert.rejects(session.call("upgrade_host", { build: "0".repeat(64) }), {
        code: "BUILD_NOT_PREPARED", message: /not prepared for this project.*--cwd/,
      });
      const unchanged = await status();
      assert.equal(unchanged.active_generation, initial.active_generation);
      assert.equal(unchanged.last_upgrade_error, undefined);
      assert.equal((await board()).host.last_upgrade_error, undefined);
      assert.notEqual(initial.active_build, next, "preparing a build does not activate it");
      await assert.rejects(session.call("shutdown"), /requires an updated front end/);
      assert.equal((await session.call("hello") as { build: string }).build, buildInfo().build);

      const protectedAgent = await spawn("protected", {
        name: "protected",
        permission: { allow: [], deny: ["Bash"], default: "deny", mode: "manual" },
      });
      const oldAgent = await spawn("HANG", { name: "old-hold", run_in_background: true });
      const ensembleInput = { name: "old-ensemble", task: "APPROVAL", agents: [{ role: "reviewer", config: "general" }] };
      const started = await session.call("start_ensemble", ensembleInput) as { ensemble_id: string };
      const approval = await eventually(async () => (await board()).approvals.find(item => item.ensemble_id === started.ensemble_id));
      const scheduled = await spawn("scheduled old job", { name: "scheduled-old", delay_seconds: 2, depends_on: [approval.agent_id] });
      assert.equal(scheduled.status, "queued");
      const oldLaunch = (await launches()).find(entry => entry.agent === oldAgent.agent_id)!;
      assert.equal(oldLaunch.worker, old.pid);
      nested = await HostClient.connect(oldLaunch.socket, 2_000, "delegate", oldLaunch.token);
      observer = await HostClient.connect(socket, 2_000, "observe");
      approver = await HostClient.connect(socket, 2_000, "approve");
      await assert.rejects(observer.call("upgrade_host", { build: next }), /authorization denied/);
      await assert.rejects(nested.call("host_status"), /authorization denied/);
      await assert.rejects(nested.call("upgrade_host", { build: next }), /authorization denied/);

      const revision = (await session.call("get_dashboard") as { revision: string }).revision;
      await session.call("upgrade_host", { build: next });
      const after = await status();
      const active = after.generations.find(generation => generation.id === after.active_generation)!;
      assert.equal(after.active_build, next);
      assert.equal(after.router_pid, initial.router_pid, "the proxy socket stays attached to one coordinator");
      assert.notEqual(active.pid, old.pid);
      assert.equal(after.generations.find(generation => generation.id === old.id)?.state, "draining");
      assert.equal(after.generations.find(generation => generation.id === old.id)?.scheduled, 1);
      assert.equal(session.hostBuild(), next, "the connected frontend learned the new catalog identity");
      const changed = await session.call("get_dashboard", { since: revision }) as Dashboard;
      assert.equal(changed.host.active_build, next);
      assert.ok(changed.agents.some(agent => agent.agent_id === oldAgent.agent_id && agent.state === "running"));
      assert.ok(changed.approvals.some(item => item.request_id === approval.request_id));
      await assert.rejects(spawn("duplicate", { name: "OLD-HOLD" }), /name.*already in use/i);
      const duplicate = await session.call("start_ensemble", ensembleInput) as { deduplicated?: boolean; ensemble_id: string };
      assert.equal(duplicate.deduplicated, true);
      assert.equal(duplicate.ensemble_id, started.ensemble_id);

      const newAgent = await spawn("HANG", { name: "new-hold", run_in_background: true });
      assert.equal((await launches()).find(entry => entry.agent === newAgent.agent_id)?.worker, active.pid);
      assert.equal((await board()).concurrency.active, 3);
      assert.deepEqual((await board()).concurrency.per_backend.claude, { active: 3, limit: 3, waiting: 0 });
      await assert.rejects(nested.call("spawn_agent", { agent: "general", prompt: "at capacity", description: "nested" }), /capacity|concurrency/i);
      const waiting = spawn("waited for shared slot");
      await eventually(async () => (await board()).concurrency.waiting === 1 ? true : undefined);
      const crossDependency = await spawn("new generation dependency", { depends_on: [approval.agent_id] });
      assert.equal(crossDependency.status, "queued");

      const any = await observer.call("wait_for_agents", { agents: [approval.agent_id, "new-hold"], mode: "any", timeout_seconds: 1 }) as { newly_settled: string[]; timed_out: boolean };
      assert.equal(any.timed_out, false);
      assert.ok(any.newly_settled.includes(approval.agent_id));
      await assert.rejects(session.restart(true), /running agents/);

      await assert.rejects(session.call("upgrade_host", { build: broken }), /generation worker disconnected|ready/i);
      assert.equal((await status()).active_build, next);
      const failure = (await status()).last_upgrade_error;
      assert.ok(failure);
      await assert.rejects(session.call("upgrade_host", { build: "0".repeat(64) }), /not prepared for this project/);
      assert.equal((await status()).last_upgrade_error, failure);
      assert.deepEqual(await session.call("upgrade_host", { build: next }), { upgraded: false, active_build: next });
      assert.equal((await status()).last_upgrade_error, undefined);
      await approver.call("resolve_approval", { request_id: approval.request_id, decision: "allow_for_session" });
      const finished = await waiting;
      assert.equal(finished.status, "completed");

      const joined = await session.call("wait_for_agents", {
        agents: [scheduled.agent_id, crossDependency.agent_id, finished.agent_id],
        timeout_seconds: 15,
      }) as { agents: AgentResult[]; timed_out: boolean };
      assert.equal(joined.timed_out, false);
      assert.deepEqual(joined.agents.map(agent => agent.status), ["completed", "completed", "completed"]);
      assert.equal((await launches()).filter(entry => entry.agent === joined.agents[0]!.agent_id).length, 1);
      assert.equal((await launches()).find(entry => entry.agent === joined.agents[0]!.agent_id)?.worker, old.pid);
      assert.equal((await launches()).find(entry => entry.agent === joined.agents[1]!.agent_id)?.worker, active.pid);
      await eventually(async () => ensembles.some(event => event.ensemble_id === started.ensemble_id) ? true : undefined);
      assert.ok(detached.some(event => event.request_id === approval.request_id));
      const oldEnsemble = await session.call("get_ensemble", { ensemble: started.ensemble_id }) as { status: string };
      assert.equal(oldEnsemble.status, "completed");
      const listing = await session.call("get_ensemble") as { ensembles: { ensemble_id: string }[] };
      assert.ok(listing.ensembles.some(item => item.ensemble_id === started.ensemble_id));

      // Free one pool slot and verify the same scoped child is routed to its original worker.
      await session.call("stop_agents", { agents: [newAgent.agent_id] });
      const warm = await session.call("send_message", { agent: approval.agent_id, prompt: "APPROVAL" }) as AgentResult;
      assert.equal(warm.result, "approval allow", "the draining owner retains its live session grants");
      const child = await nested.call("spawn_agent", { agent: "general", prompt: "nested old", description: "nested" }) as AgentResult;
      assert.equal(child.status, "completed");
      assert.equal((await launches()).find(entry => entry.agent === child.agent_id)?.worker, old.pid);
      await assert.rejects(nested.call("get_agent_result", { agent: finished.agent_id }), /authorization denied/);
      await session.call("stop_agents", { agents: [oldAgent.agent_id] });

      await eventually(async () => (await status()).generations.find(generation =>
        generation.id === old.id && generation.state === "archived" && generation.pid === undefined));
      assert.equal(isAlive(old.pid), false, "the old process really exited");
      const history = await session.call("get_agent_events", { agent: protectedAgent.agent_id }) as { events: unknown[]; currentSequence: number };
      assert.ok(history.events.length > 0, "the drained worker's event checkpoint survives");
      const resumed = await session.call("send_message", { agent: "protected", prompt: "APPROVAL" }) as AgentResult;
      assert.equal(resumed.agent_id, protectedAgent.agent_id);
      assert.equal(resumed.status, "completed");
      assert.equal(resumed.result, "approval deny", "the persisted permission ceiling constrains the cold resume");
      const cold = (await launches()).find(entry => entry.agent === resumed.agent_id && entry.resumed);
      assert.ok(cold && cold.worker !== old.pid);
      const resumedEvents = await session.call("get_agent_events", { agent: resumed.agent_id, since: history.currentSequence }) as { events: unknown[] };
      assert.ok(resumedEvents.events.length > 0);

      const logs = [];
      for await (const result of readProjectResults(cwd, { fromStart: true })) logs.push(result);
      assert.ok(logs.some(result => result.agent_id === newAgent.agent_id));
      assert.equal(logs.filter(result => result.agent_id === joined.agents[0]!.agent_id).length, 1);
      const usage = await session.call("list_models", { backend: "claude", live: false }) as { usage: { spawns: number; resumes: number } };
      assert.equal(usage.usage.spawns, (await launches()).filter(entry => !entry.resumed).length);
      assert.equal(usage.usage.resumes, 2);

      // Reopen the lane, then restart before it can archive again. Its old archive index
      // cannot contain the new child or its pending notification.
      await session.call("send_message", { agent: oldAgent.agent_id, prompt: "HANG", run_in_background: true });
      const reopened = readManifest(hostPaths(cwd))?.lanes.find(lane => lane.id === old.id);
      assert.deepEqual(reopened, { id: old.id, build: next, archived: false });
      const resumedParent = (await launches()).find(entry => entry.agent === oldAgent.agent_id && entry.resumed)!;
      nested.close();
      nested = await HostClient.connect(resumedParent.socket, 2_000, "delegate", resumedParent.token);
      session.close();
      const offline = await nested.call("spawn_agent", {
        agent: "general", prompt: "nested while offline", description: "reopen recovery", run_in_background: true,
      }) as AgentResult;
      const settledOffline = await nested.call("wait_for_agents", { agents: [offline.agent_id], timeout_seconds: 5 }) as { agents: AgentResult[] };
      assert.equal(settledOffline.agents[0]?.status, "completed");
      await stopRouter(cleanupPid);
      await session.connect();
      cleanupPid = (await status()).router_pid;
      assert.notEqual(cleanupPid, initial.router_pid);
      await eventually(async () => (await board()).agents.find(agent => agent.agent_id === offline.agent_id));
      await eventually(async () => detached.some(event => event.agent_id === offline.agent_id) ? true : undefined);

      const beforeIdleRestart = cleanupPid;
      await session.call("upgrade_host", { rollback: true });
      assert.equal((await status()).active_build, initial.active_build);
      assert.equal((await status()).router_pid, beforeIdleRestart);
      const restarted = await session.restart(true);
      cleanupPid = Number(restarted.pid);
      assert.notEqual(cleanupPid, beforeIdleRestart);
      assert.equal((await status()).active_build, initial.active_build);
      assert.equal((await session.call("get_agent_result", { agent: "protected" }) as AgentResult).turn, 2);
    } finally {
      nested?.close();
      observer?.close();
      approver?.close();
      await stopRouter(cleanupPid).catch(() => undefined);
      session.close();
      await rm(root, { recursive: true, force: true });
    }
  });

test("an unavailable selected build still exposes rollback after the coordinator restarts", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "subagent-rolling-recovery-"));
  const project = await makeProject(root);
  const first = new HostSession(project);
  const second = new HostSession(project);
  let pid: number | undefined;
  try {
    const { next } = await preparedBuilds(project.cwd, join(root, "candidate-install"));
    await first.connect();
    const initial = await first.call("host_status") as Status;
    pid = initial.router_pid;
    await first.call("upgrade_host", { build: next });
    await writeFile(join(project.cwd, ".fixture-refuse-startup"), "");
    await stopRouter(pid);
    first.close();

    await second.connect();
    const status = await second.call("host_status") as Status;
    pid = status.router_pid;
    assert.equal(status.active_build, next);
    assert.equal(status.generations.find(generation => generation.id === status.active_generation)?.pid, undefined);
    await second.call("upgrade_host", { rollback: true });
    assert.equal((await second.call("host_status") as Status).active_build, initial.active_build);
    const result = await second.call("spawn_agent", {
      agent: "general", prompt: "work after rollback", description: "recovery fixture",
    }) as AgentResult;
    assert.equal(result.status, "completed");
    await eventually(async () => (await second.call("host_status") as Status).generations.find(generation =>
      generation.id === status.active_generation && generation.state === "archived"), 15_000);
  } finally {
    first.close();
    second.close();
    await stopRouter(pid).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("protocol 2 is left alone and ambiguous legacy launches are not replayed", { timeout: 35_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "subagent-rolling-legacy-"));
  const project = await makeProject(root);
  const paths = hostPaths(project.cwd);
  const legacyPath = join(tmpdir(), `subagent-mcp-${projectKey(project.cwd).slice(0, 16)}.sock`);
  const requests: string[] = [];
  const legacy = createServer(socket => socket.on("data", bytes => requests.push(String(bytes))));
  let pid: number | undefined;
  let client: HostClient | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      legacy.once("error", reject);
      legacy.listen(legacyPath, resolve);
    });
    await assert.rejects(connectHost(project), /unauthenticated protocol 2 host/);
    assert.deepEqual(requests, [], "no credentials or control requests were written to the legacy socket");
    await new Promise<void>(resolve => legacy.close(() => resolve()));

    const start_at = new Date(Date.now() - 1_000).toISOString();
    const task = { id: "task-legacy-uncertain", state: "starting", created_at: start_at, start_at,
      dependencies: [], input: { agent: "general", prompt: "must not rerun", description: "legacy task" } };
    await mkdir(paths.directory, { recursive: true });
    await writeFile(paths.snapshotPath, JSON.stringify({ version: 1, agents: [], pending: [task] }), { mode: 0o600 });
    const projectMemory = join(project.agentsDirectory, "memory");
    await mkdir(projectMemory);
    await writeFile(join(projectMemory, "sessions.json"), JSON.stringify({
      version: 1, agents: [], pending: [{ ...task, id: "task-untrusted-checkout", state: "queued" }],
    }));
    client = await connectHost(project);
    pid = (await client.call("hello") as { pid: number }).pid;
    const recovered = await client.call("get_agent_result", { agent: task.id }) as { state: string; result: { error: string } };
    assert.equal(recovered.state, "blocked");
    assert.match(recovered.result.error, /will not be replayed/);
    await assert.rejects(client.call("get_agent_result", { agent: "task-untrusted-checkout" }), /Unknown agent/);
    await assert.rejects(readFile(project.launchesPath, "utf8"), { code: "ENOENT" });
  } finally {
    client?.close();
    if (legacy.listening) await new Promise<void>(resolve => legacy.close(() => resolve()));
    await stopRouter(pid).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed Claude channel send survives disconnection and a successful retry clears the queue", { timeout: 45_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "rolling-notify-"));
  const project = await makeProject(root);
  const first = new HostSession(project);
  const second = new HostSession(project);
  let pid: number | undefined;
  try {
    let failed = false;
    first.onDetached(async () => { failed = true; throw new Error("transport closed"); });
    first.onEnsemble(() => {});
    await first.connect();
    pid = (await first.call("host_status") as Status).router_pid;
    await first.attachSession();
    const receipt = await first.call("spawn_agent", {
      agent: "general", prompt: "test", description: "delivery", run_in_background: true,
    }) as AgentResult;
    await eventually(async () => failed ? true : undefined);
    const pending = async () => JSON.parse(await readFile(hostPaths(project.cwd).snapshotPath, "utf8")).undeliveredPings ?? [];
    assert.equal((await pending())[0]?.agent_id, receipt.agent_id);
    // Retire the old worker with an offline completion. The replacement must still
    // retry a transient channel failure without needing another reconnect.
    const { next } = await preparedBuilds(project.cwd, join(root, "candidate-install"));
    const delivered: unknown[] = [];
    let retry = false;
    second.onDetached(event => {
      if (!retry) { retry = true; throw new Error("temporary transport failure"); }
      delivered.push(event.agent_id);
    });
    second.onEnsemble(() => {});
    await second.connect();
    first.close();
    const old = (await second.call("host_status") as Status).active_generation;
    await second.call("upgrade_host", { build: next });
    await eventually(async () => (await second.call("host_status") as Status).generations.find(
      generation => generation.id === old && generation.state === "archived"), 15_000);
    await second.attachSession();
    await eventually(async () => (await pending()).length === 0 ? true : undefined);
    assert.deepEqual(delivered, [receipt.agent_id]);
  } finally {
    first.close();
    second.close();
    await stopRouter(pid);
    await rm(root, { recursive: true, force: true });
  }
});

test("updated clients translate old coordinator build errors without hiding damaged builds", async t => {
  const root = await mkdtemp(join(tmpdir(), "legacy-build-"));
  const path = join(root, "host.sock");
  const id = "a".repeat(64);
  let message = `ENOENT: no such file or directory, realpath '/state/builds/${id}'`;
  const server = createServer(socket => socket.on("data", data => {
    const request = JSON.parse(data.toString());
    const status = { last_upgrade_error: message };
    const reply = request.method === "upgrade_host" ? { error: { code: "ENOENT", message } }
      : { result: request.method === "get_dashboard" ? { host: status } : status };
    socket.write(JSON.stringify({ id: request.id, ...reply }) + "\n");
  }));
  t.after(async () => { server.close(); await rm(root, { recursive: true, force: true }); });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(path, resolve));
  const client = await HostClient.connect(path, 2000, "owner", "fixture");
  try {
    await assert.rejects(client.call("upgrade_host", { build: id }), /not prepared for this project/);
    assert.deepEqual(await client.call("host_status"), {});
    assert.deepEqual(await client.call("get_dashboard"), { host: {} });
    message = `ENOENT: no such file or directory, realpath '/state/builds/${id}/seal.json'`;
    assert.deepEqual(await client.call("host_status"), { last_upgrade_error: message });
    await assert.rejects(client.call("upgrade_host", { build: id }), /seal.json/);
  } finally { client.close(); }
});
