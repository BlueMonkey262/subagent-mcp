import { hostCredential } from "../src/host.js";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { AdapterRegistry } from "../src/adapters/adapter.js";
import { FakeAdapter, type FakeStep } from "../src/adapters/fake.js";
import { LiveConfig } from "../src/config/live.js";
import { ConfigRegistry } from "../src/config/registry.js";
import type { AgentConfig, ModelRoster } from "../src/config/schema.js";
import { buildInfo, connectHost, drainNotifierTasks, HOST_PROTOCOL, hostDisposition, hostPaths, HostClient, HostSession, sendSocketMessage, serveHost } from "../src/host.js";
import { attachSessionAfterInitialize } from "../src/session.js";
import { Supervisor } from "../src/supervisor.js";
import { EnsembleManager } from "../src/ensemble/manager.js";

// Daemon integration tests must never contact the release API.
process.env.SUBAGENT_MCP_UPDATE_CHECK = "0";

const permission = { allow: [], deny: [], default: "escalate" as const };
const serverPath = fileURLToPath(new URL("../src/server.js", import.meta.url));

function daemonOptions(cwd: string): {
  cwd: string;
  agentsDirectory: string;
  modelsFile: string;
  scriptPath: string;
} {
  const agentsDirectory = join(cwd, ".subagents");
  return {
    cwd,
    agentsDirectory,
    modelsFile: join(agentsDirectory, "models.yaml"),
    scriptPath: serverPath,
  };
}

async function startStandalone(cwd: string): Promise<HostClient> {
  const options = daemonOptions(cwd);
  const child = spawn(process.execPath, [options.scriptPath], {
    cwd,
    stdio: "ignore",
    detached: true,
    env: {
      ...process.env,
      SUBAGENT_MCP_HOST: "1",
      SUBAGENT_MCP_AGENTS_DIR: options.agentsDirectory,
      SUBAGENT_MCP_MODELS_FILE: options.modelsFile,
    },
  });
  child.unref();
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && child.exitCode === null) {
    const client = await HostClient.connect(hostPaths(cwd).socketPath, 100).catch(() => undefined);
    if (client) {
      try {
        const hello = await client.call("hello", undefined, 500) as { pid: number };
        assert.equal(hello.pid, child.pid);
        return client;
      } catch { client.close(); }
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  child.kill("SIGTERM");
  throw new Error("Standalone host fixture did not start");
}

async function waitForChild(child: ChildProcess, timeoutMs = 5_000): Promise<number | null> {
  if (child.exitCode !== null) return child.exitCode;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`child ${String(child.pid)} did not exit`)), timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

async function waitForPidExit(pid: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`pid ${pid} did not exit`);
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function registry(): ConfigRegistry {
  const agent: AgentConfig = {
    name: "general",
    backend: "codex",
    model: "fake-model",
    description: "General agent",
    systemPrompt: "",
    permission,
    env: {},
    sourcePath: "test-fixture",
  };
  const roster: ModelRoster = {
    claude: [],
    codex: [{ name: "fake-model" }],
    opencode: [],
    antigravity: [],
    cursor: [],
    copilot: [], vibe: [],
  };
  return new ConfigRegistry([agent], roster);
}

async function stopDaemon(cwd: string): Promise<void> {
  const paths = hostPaths(cwd);
  const client = await HostClient.connect(paths.socketPath, 300).catch(() => undefined);
  if (client !== undefined) {
    await client.call("shutdown", { force: true }).catch(() => undefined);
    client.close();
  }
  const killIfOther = async (pid: number): Promise<void> => {
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // already gone
    }
  };
  try {
    const parsed: unknown = JSON.parse(await readFile(paths.pidPath, "utf8"));
    const pid = typeof parsed === "object" && parsed !== null && "pid" in parsed ? Number(parsed.pid) : Number.NaN;
    await killIfOther(pid);
  } catch {
    // no pid file
  }
  try {
    await killIfOther(Number((await readFile(join(paths.lockPath, "pid"), "utf8")).trim()));
  } catch {
    // no lock
  }
  await rm(paths.lockPath, { recursive: true, force: true });
  await rm(paths.socketPath, { force: true });
}

test("a second client still sees an agent after the first disconnects", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-"));
  const adapter = new FakeAdapter("codex");
  adapter.queueScript([{
    create: (context) => ({
      type: "turn.completed",
      agentId: context.agentId,
      backend: context.backend,
      data: { turnId: context.turnId, status: "completed" as const, finalText: "done" },
    }),
  }]);
  const supervisor = new Supervisor({
    registry: registry(),
    adapters: new AdapterRegistry([adapter]),
    cwd,
  });
  const paths = hostPaths(cwd);
  const endpoint = await serveHost({ socketPath: paths.socketPath, supervisor });
  try {
    const first = await HostClient.connect(paths.socketPath);
    const spawned = await first.call("spawn_agent", {
      agent: "general",
      prompt: "hello",
      description: "host",
      run_in_background: true,
    }) as { agent_id: string; timeout_seconds: null };
    assert.equal(spawned.timeout_seconds, null);
    first.close();

    const second = await HostClient.connect(paths.socketPath);
    const listed = await second.call("list_agents") as { agents: { agent_id: string }[] };
    assert.equal(listed.agents.some((agent) => agent.agent_id === spawned.agent_id), true);
    second.close();
  } finally {
    await endpoint.close();
    await rm(paths.socketPath, { force: true });
  }
});

test("an unconfigured host tells the caller how to fix it and to reconnect", { timeout: 20_000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-noconfig-"));
  const agents = join(cwd, ".subagents");
  const models = join(agents, "models.yaml");
  let client: HostClient | undefined;
  try {
    client = await connectHost({ cwd, agentsDirectory: agents, modelsFile: models, scriptPath: serverPath });
    await assert.rejects(
      client.call("spawn_agent", { agent: "general", prompt: "hello", description: "missing" }),
      (error: unknown) => error instanceof Error
        && /ask the user to run `\/mcp` and then reconnect subagent-mcp/.test(error.message)
        && error.message.includes(models),
    );
  } finally {
    client?.close();
    await stopDaemon(cwd);
  }
});

test("reconnecting attaches to the same host and keeps a spawned agent", { timeout: 20_000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-reconnect-"));
  const agents = join(cwd, ".subagents");
  const models = join(agents, "models.yaml");
  await mkdir(agents, { recursive: true });
  await writeFile(models, `models:
  claude: []
  codex: [fake-model]
  opencode: []
  antigravity: []
  cursor: []
`);
  await writeFile(join(agents, "general.md"), `---
name: general
backend: codex
model: fake-model
description: General agent
---
Work.
`);
  const options = { cwd, agentsDirectory: agents, modelsFile: models, scriptPath: serverPath };
  let first: HostClient | undefined;
  let second: HostClient | undefined;
  try {
    first = await connectHost(options);
    const hello = await first.call("hello") as { pid: number };
    const live = new LiveConfig({ agentsDirectory: agents, modelsFile: models });
    await live.reload();
    assert.equal(live.hasConfig(), true);
    live.close();
    first.close();
    first = undefined;

    second = await connectHost(options);
    const again = await second.call("hello") as { pid: number };
    assert.equal(again.pid, hello.pid);
    const listed = await second.call("list_agents") as { agents: unknown[] };
    assert.deepEqual(listed.agents, []);
  } finally {
    first?.close();
    second?.close();
    await stopDaemon(cwd);
  }
});

test("a second host process backs off without disturbing the first", { timeout: 20_000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-duplicate-"));
  const options = daemonOptions(cwd);
  const paths = hostPaths(cwd);
  let client: HostClient | undefined;
  let duplicate: ChildProcess | undefined;
  try {
    client = await connectHost(options);
    const first = await client.call("hello") as { pid: number };
    duplicate = spawn(process.execPath, [serverPath], {
      cwd,
      stdio: "ignore",
      env: {
        ...process.env,
        SUBAGENT_MCP_HOST: "1",
        SUBAGENT_MCP_AGENTS_DIR: options.agentsDirectory,
        SUBAGENT_MCP_MODELS_FILE: options.modelsFile,
      },
    });
    assert.equal(await waitForChild(duplicate), 0);

    const again = await client.call("hello") as { pid: number };
    assert.equal(again.pid, first.pid);
    assert.equal(Number((await readFile(join(paths.lockPath, "pid"), "utf8")).trim()), first.pid);
  } finally {
    if (duplicate !== undefined && duplicate.exitCode === null) duplicate.kill("SIGTERM");
    client?.close();
    await stopDaemon(cwd);
  }
});

test("an older standalone host shutdown preserves a newer host socket and lock", { timeout: 20_000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-ownership-"));
  const paths = hostPaths(cwd);
  let older: HostClient | undefined;
  let newer: HostClient | undefined;
  let fresh: HostClient | undefined;
  try {
    older = await startStandalone(cwd);
    const oldHello = await older.call("hello") as { pid: number };

    await rm(paths.socketPath, { force: true });
    await rm(paths.lockPath, { recursive: true, force: true });
    await rm(paths.pidPath, { force: true });

    newer = await startStandalone(cwd);
    const newHello = await newer.call("hello") as { pid: number };
    assert.notEqual(newHello.pid, oldHello.pid);

    await older.call("shutdown");
    older.close();
    older = undefined;
    await waitForPidExit(oldHello.pid);

    fresh = await HostClient.connect(paths.socketPath);
    const after = await fresh.call("hello") as { pid: number };
    assert.equal(after.pid, newHello.pid);
    assert.equal(Number((await readFile(join(paths.lockPath, "pid"), "utf8")).trim()), newHello.pid);
  } finally {
    older?.close();
    newer?.close();
    fresh?.close();
    await stopDaemon(cwd);
  }
});

test("connectHost refuses to duplicate a live recorded pid with a missing socket", { timeout: 10_000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-missing-socket-"));
  const paths = hostPaths(cwd);
  await mkdir(paths.directory, { recursive: true });
  await writeFile(paths.pidPath, `${JSON.stringify({
    pid: process.pid,
    protocol: 1,
    socketPath: paths.socketPath,
  })}\n`);

  await assert.rejects(
    connectHost(daemonOptions(cwd)),
    (error: unknown) => error instanceof Error
      && error.message.includes(`host pid ${process.pid}`)
      && error.message.includes(`stop pid ${process.pid}`)
      && error.message.includes("Refusing to start a duplicate"),
  );
  await assert.rejects(readFile(join(paths.lockPath, "pid"), "utf8"));
  assert.equal(JSON.parse(await readFile(paths.pidPath, "utf8")).pid, process.pid);
});

test("host errors keep their code, first in the message", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-codes-"));
  const supervisor = new Supervisor({ registry: registry(), adapters: new AdapterRegistry([new FakeAdapter("codex")]), cwd });
  const paths = hostPaths(cwd);
  const endpoint = await serveHost({ socketPath: paths.socketPath, supervisor });
  const client = await HostClient.connect(paths.socketPath);
  try {
    await assert.rejects(
      client.call("spawn_agent", { agent: "missing", prompt: "hi", description: "no such agent" }),
      (error: Error & { code?: string }) => error.code === "CONFIGURATION_ERROR" && error.message.startsWith("CONFIGURATION_ERROR: "),
    );
  } finally {
    client.close();
    await endpoint.close();
    await rm(paths.socketPath, { force: true });
  }
});

/** Run `body` with build-identity env overrides, restoring the previous values afterwards. */
async function withBuildEnv<T>(env: Record<string, string | undefined>, body: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  const apply = (values: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(env);
  try {
    return await body();
  } finally {
    apply(saved);
  }
}

const buildEnv = (id: string, time: number) => ({ SUBAGENT_MCP_BUILD_ID: id, SUBAGENT_MCP_BUILD_TIME: String(time) });

test("a stalled socket write is bounded and destroys that peer", async () => {
  const keepAlive = setTimeout(() => undefined, 200);
  let destroyed = false;
  const stalled = {
    destroyed: false,
    writable: true,
    write: () => true, // never invokes the completion callback, like a peer that stopped reading
    destroy: () => { destroyed = true; },
  };
  try {
    const started = Date.now();
    const delivered = await sendSocketMessage(stalled, { event: "detached", data: {} }, 20);
    assert.equal(delivered, false, "a write that never completes resolves false");
    assert.equal(destroyed, true, "the stalled peer is destroyed so later writes do not queue up");
    assert.ok(Date.now() - started < 1_000, "the timeout bounds the wait");
  } finally {
    clearTimeout(keepAlive);
  }
});

test("a timed-out ping write drops the stalled session and requeues the ping", { timeout: 10_000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-ping-timeout-"));
  const supervisor = new Supervisor({ registry: registry(), adapters: new AdapterRegistry([new FakeAdapter("codex")]), cwd });
  const paths = hostPaths(cwd);
  const endpoint = await serveHost({ socketPath: paths.socketPath, supervisor, sendTimeoutMs: 300 });
  const healthy = await HostClient.connect(paths.socketPath);
  const received: Readonly<Record<string, unknown>>[] = [];
  healthy.onDetached((data) => received.push(data));
  const raw = createConnection(paths.socketPath);
  await once(raw, "connect");
  let late: HostClient | undefined;
  try {
    await healthy.call("attach_session");
    raw.write(`${JSON.stringify({ id: 1, token: await hostCredential(paths.socketPath, "owner"), method: "attach_session" })}\n`);
    await waitUntil(() => endpoint.attached === 2);
    // Stop reading so a multi-megabyte ping cannot finish writing within the timeout.
    raw.pause();

    const delivered = await endpoint.notify({
      event: "detached",
      data: { agent_id: "stalled", backend: "codex", status: "completed", result: "x".repeat(4_000_000) },
    });
    assert.equal(delivered, 1, "only the healthy session received the ping");
    assert.equal(endpoint.attached, 1, "the stalled session was dropped from the attached set");
    assert.equal(received.length, 1, "the healthy session was not counted as the dropped one");
    assert.equal(supervisor.undeliveredPingCount(), 1, "the ping is queued for the dropped session");

    late = await HostClient.connect(paths.socketPath);
    const latePings: Readonly<Record<string, unknown>>[] = [];
    late.onDetached((data) => latePings.push(data));
    await late.call("attach_session");
    await waitUntil(() => latePings.length === 1);
    assert.equal(latePings[0]?.["agent_id"], "stalled");
    assert.equal(supervisor.undeliveredPingCount(), 0, "the queued ping was delivered on the next attach");
  } finally {
    raw.destroy();
    healthy.close();
    late?.close();
    await endpoint.close();
    await rm(paths.socketPath, { force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});

test("draining in-flight notifier tasks is bounded so shutdown always proceeds", async () => {
  const keepAlive = setTimeout(() => undefined, 200);
  const never = new Promise<void>(() => undefined);
  const tasks = new Set<Promise<unknown>>([never]);
  try {
    const started = Date.now();
    await drainNotifierTasks(tasks, 20);
    assert.ok(Date.now() - started < 1_000, "a hung notifier does not hold the drain forever");
  } finally {
    clearTimeout(keepAlive);
  }
});

test("draining waits through a settle period for a notifier that starts late", async () => {
  const keepAlive = setTimeout(() => undefined, 1_000);
  const tasks = new Set<Promise<unknown>>();
  let lastActivity = Date.now();
  let resolveLate: (() => void) | undefined;
  const late = new Promise<void>((resolve) => { resolveLate = resolve; });
  const added = setTimeout(() => {
    tasks.add(late);
    lastActivity = Date.now();
    const finished = setTimeout(() => resolveLate?.(), 15);
    void late.finally(() => { tasks.delete(late); lastActivity = Date.now(); clearTimeout(finished); });
  }, 10);
  const started = Date.now();
  try {
    await drainNotifierTasks(tasks, 500, 30, () => lastActivity);
    assert.equal(tasks.size, 0, "the late notifier was awaited");
    assert.ok(Date.now() - started >= 50, "an empty set is watched for a settle period");
  } finally {
    clearTimeout(keepAlive);
    clearTimeout(added);
  }
});

test("hostDisposition: replace only an older, idle host no other session uses; never downgrade", () => {
  const local = { build: "new", builtAt: 2_000 };
  const host = (extra: Record<string, unknown>) => ({ protocol: HOST_PROTOCOL, clients: 1, ...extra });
  assert.equal(hostDisposition(host({ build: "new", builtAt: 2_000, active: 2 }), local), "keep");
  assert.equal(hostDisposition(host({ build: "old", builtAt: 1_000 }), local), "replace");
  assert.equal(hostDisposition(host({}), local), "replace", "a host from before builds were reported is older");
  assert.equal(hostDisposition(host({ build: "old", builtAt: 1_000, active: 1 }), local), "stale");
  assert.equal(hostDisposition(host({ build: "old", builtAt: 1_000, waiting: 1 }), local), "stale");
  assert.equal(hostDisposition(host({ build: "old", builtAt: 1_000, clients: 2 }), local), "stale", "another session is attached");
  assert.equal(hostDisposition(host({ build: "newer", builtAt: 3_000 }), local), "newer", "never downgrade");
  assert.equal(hostDisposition({ protocol: HOST_PROTOCOL - 1 }, local), "replace");
  assert.equal(hostDisposition({ protocol: HOST_PROTOCOL - 1, active: 1 }, local), "refuse");
  assert.match(buildInfo().build, /^[0-9a-f]{16}$|^unknown$/);
});

test("reconnecting migrates an idle standalone host to the router", { timeout: 20_000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-rebuild-"));
  const options = daemonOptions(cwd);
  await mkdir(options.agentsDirectory, { recursive: true });
  try {
    const before = await withBuildEnv(buildEnv("build-a", 1_000), async () => {
      const client = await startStandalone(cwd);
      const hello = await client.call("hello") as { pid: number; build: string; clients: number };
      client.close();
      return hello;
    });
    assert.equal(before.build, "build-a");
    assert.equal(before.clients, 1);
    const after = await withBuildEnv(buildEnv("build-b", 2_000), async () => {
      const client = await connectHost(options);
      const hello = await client.call("hello") as { pid: number; build: string };
      client.close();
      return hello;
    });
    assert.equal(after.build, "build-b");
    assert.notEqual(after.pid, before.pid);
    await waitForPidExit(before.pid);
  } finally {
    await stopDaemon(cwd);
  }
});

test("a host another session is using is kept, and restart_host refuses without force", { timeout: 20_000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-shared-"));
  const options = daemonOptions(cwd);
  await mkdir(options.agentsDirectory, { recursive: true });
  let sessionA: HostClient | undefined;
  const sessionB = new HostSession(options);
  try {
    sessionA = await withBuildEnv(buildEnv("build-a", 1_000), () => startStandalone(cwd));
    const first = await sessionA.call("hello") as { pid: number };
    await withBuildEnv({ ...buildEnv("build-b", 2_000), SUBAGENT_MCP_DISK_BUILD_ID: "build-b" }, async () => {
      await sessionB.connect();
      const shared = await sessionB.call("hello") as { pid: number; build: string; clients: number };
      assert.equal(shared.pid, first.pid, "session A's host was not replaced");
      assert.equal(shared.build, "build-a");
      assert.equal(shared.clients, 2);
      assert.match(sessionB.warning() ?? "", /older build/);
      await assert.rejects(sessionB.restart(), /other session\(s\) are connected/);
      assert.equal((await sessionA!.call("hello") as { pid: number }).pid, first.pid, "A is still connected");
    });
  } finally {
    sessionA?.close();
    sessionB.close();
    await stopDaemon(cwd);
  }
});

test("a host newer than the connecting proxy is never downgraded", { timeout: 20_000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-newer-"));
  const options = daemonOptions(cwd);
  await mkdir(options.agentsDirectory, { recursive: true });
  try {
    const newer = await withBuildEnv(buildEnv("build-new", 2_000), async () => {
      const client = await startStandalone(cwd);
      const hello = await client.call("hello") as { pid: number };
      client.close();
      return hello;
    });
    await withBuildEnv(buildEnv("build-old", 1_000), async () => {
      const session = new HostSession(options);
      await session.connect();
      assert.equal((await session.call("hello") as { pid: number }).pid, newer.pid);
      assert.match(session.warning() ?? "", /newer code than this MCP connection/);
      session.close();
    });
  } finally {
    await stopDaemon(cwd);
  }
});

test("a failed restart leaves a clear error instead of a closed connection", { timeout: 30_000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-failed-restart-"));
  const options = { ...daemonOptions(cwd) };
  await mkdir(options.agentsDirectory, { recursive: true });
  const session = new HostSession(options);
  try {
    await withBuildEnv({ ...buildEnv("build-a", 1_000), SUBAGENT_MCP_DISK_BUILD_ID: "build-b" }, async () => {
      await session.connect();
      options.scriptPath = join(cwd, "missing-server.js"); // the replacement cannot start
      await assert.rejects(session.restart(), /did not come up/);
      await assert.rejects(session.call("hello"), /reconnect subagent-mcp/, "not \"connection is closed\"");
    });
  } finally {
    session.close();
    await stopDaemon(cwd);
  }
});

test("restart re-attaches the proxy and re-arms a scheduled task", { timeout: 30_000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-scheduled-restart-"));
  const agents = join(cwd, ".subagents");
  const models = join(agents, "models.yaml");
  await mkdir(agents, { recursive: true });
  await writeFile(models, `models:
  claude: []
  codex: [fake-model]
  opencode: []
  antigravity: []
  cursor: []
`);
  await writeFile(join(agents, "general.md"), `---
name: general
backend: codex
model: fake-model
description: General agent
---
Work.
`);
  const session = new HostSession({ cwd, agentsDirectory: agents, modelsFile: models, scriptPath: serverPath });
  try {
    await session.connect();
    await session.attachSession();
    assert.equal((await session.call("hello") as { attached: number }).attached, 1);
    const spawned = await session.call("spawn_agent", {
      agent: "general", prompt: "later", description: "delayed", delay_seconds: 600,
    }) as { status: string };
    assert.equal(spawned.status, "queued");
    const before = await session.call("hello") as { pid: number; scheduled: number };
    assert.equal(before.scheduled, 1);

    const restarted = await session.restart(true) as {
      pid: number;
      scheduled_tasks_preserved: number;
      note?: string;
    };
    assert.notEqual(restarted.pid, before.pid);
    assert.equal(restarted.scheduled_tasks_preserved, 1);
    assert.match(restarted.note ?? "", /1 scheduled task/);

    let attached = 0;
    let scheduled = 0;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const hello = await session.call("hello") as { attached: number; scheduled: number };
      attached = hello.attached;
      scheduled = hello.scheduled;
      if (attached === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(attached, 1, "the proxy re-attached after the restart");
    assert.equal(scheduled, 1, "the replacement host restored the scheduled task");
  } finally {
    session.close();
    await stopDaemon(cwd);
  }
});

test("restart is refused while an agent waits for approval, and the host stays up", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-busy-"));
  const adapter = new FakeAdapter("codex");
  adapter.queueScript([{
    create: (context) => ({
      type: "approval.requested",
      agentId: context.agentId,
      backend: context.backend,
      data: {
        requestId: "req-busy",
        agentId: context.agentId,
        backend: "codex" as const,
        toolName: "Bash",
        input: { command: "npm test" },
        command: "npm test",
        cwd,
        requestedAt: new Date().toISOString(),
      },
    }),
  }]);
  const supervisor = new Supervisor({ registry: registry(), adapters: new AdapterRegistry([adapter]), cwd });
  const paths = hostPaths(cwd);
  const endpoint = await serveHost({ socketPath: paths.socketPath, supervisor });
  const session = new HostSession(daemonOptions(cwd));
  try {
    await session.connect();
    const spawned = await session.call("spawn_agent", { agent: "general", prompt: "work", description: "busy" }) as { status: string };
    assert.equal(spawned.status, "needs_approval");
    await assert.rejects(session.restart(true), /running agents/, "force never overrides running agents");
    assert.equal((await session.call("hello") as { active: number }).active, 1, "the busy host is still serving");
  } finally {
    session.close();
    await endpoint.close();
    await rm(paths.socketPath, { force: true });
  }
});

test("the host runs ensembles over the socket, strips forged membership and pushes one ensemble event", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-ensemble-"));
  const adapter = new FakeAdapter("codex");
  const done = (text: string): FakeStep[] => [{
    create: (context) => ({
      type: "turn.completed" as const, agentId: context.agentId, backend: context.backend,
      data: { turnId: context.turnId, status: "completed" as const, finalText: text },
    }),
    delayMs: 20,
  }];
  adapter.queueScript(done("forged"));
  adapter.queueScript(done("one"));
  adapter.queueScript(done("two"));
  let endpoint: Awaited<ReturnType<typeof serveHost>> | undefined;
  let ensembles: EnsembleManager | undefined;
  const supervisor = new Supervisor({
    registry: registry(), adapters: new AdapterRegistry([adapter]), cwd,
    onDetachedSettled: (result) => { if (ensembles?.routeDetached(result) !== true) endpoint?.notify({ event: "detached", data: result }); },
  });
  ensembles = new EnsembleManager({ supervisor, cwd, profileSources: [], launchWaitMs: 50,
    onSettled: async (event) => endpoint !== undefined && (await endpoint.notify({ event: "ensemble", data: event })) > 0 });
  const paths = hostPaths(cwd);
  endpoint = await serveHost({ socketPath: paths.socketPath, supervisor, ensembles });
  try {
    const client = await HostClient.connect(paths.socketPath);
    const detached: Record<string, unknown>[] = [];
    const settled: Record<string, unknown>[] = [];
    client.onDetached((data) => detached.push(data));
    client.onEnsemble((data) => settled.push(data));
    // Pings reach attached sessions only (offline pings queue until a session attaches).
    await client.call("attach_session");
    const forged = await client.call("spawn_agent", {
      agent: "general", prompt: "p", description: "d", run_in_background: true, ensemble: { id: "ens-x", role: "r" },
    }) as Record<string, unknown>;
    assert.equal(forged.ensemble_id, undefined);
    const started = await client.call("start_ensemble", {
      task: "t", agents: [{ role: "a", config: "general" }, { role: "b", config: "general" }],
    }) as Record<string, unknown>;
    assert.equal(started.agents_requested, 2);
    const deadline = Date.now() + 3_000;
    while (settled.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(settled.length, 1);
    assert.equal(settled[0]!.status, "completed");
    assert.deepEqual(detached.map((data) => data.agent_id), [forged.agent_id], "only the ordinary agent notified");
    const fetched = await client.call("get_ensemble", { ensemble: String(started.ensemble_id), role: "b" }) as Record<string, unknown>;
    assert.ok(["one", "two"].includes(String(fetched.result)));
    client.close();
  } finally {
    ensembles.close();
    await endpoint.close();
    await rm(paths.socketPath, { force: true });
  }
});

async function configuredCwd(prefix: string): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), prefix));
  const agents = join(cwd, ".subagents");
  await mkdir(agents, { recursive: true });
  await writeFile(join(agents, "models.yaml"), "models:\n  claude: []\n  codex: [fake-model]\n  opencode: []\n  antigravity: []\n  cursor: []\n");
  await writeFile(join(agents, "general.md"), "---\nname: general\nbackend: codex\nmodel: fake-model\ndescription: General agent\n---\nWork.\n");
  return cwd;
}

test("the host serves its tool catalog and rejects arguments that do not match it", { timeout: 20_000 }, async () => {
  const cwd = await configuredCwd("subagent-host-catalog-");
  let client: HostClient | undefined;
  try {
    client = await connectHost(daemonOptions(cwd));
    const catalog = await client.call("tool_catalog") as { build: string; tools: { name: string; inputSchema: { type: string } }[] };
    assert.equal(typeof catalog.build, "string");
    assert.ok(catalog.tools.some((tool) => tool.name === "get_dashboard" && tool.inputSchema.type === "object"));
    await assert.rejects(client.call("list_agents", { limit: 0 }), /Invalid arguments for list_agents/);
    assert.deepEqual((await client.call("list_agents", { limit: 5 }) as { agents: unknown[] }).agents, []);
  } finally {
    client?.close();
    await stopDaemon(cwd);
  }
});

test("a session whose host another session restarted reconnects on its next call", { timeout: 30_000 }, async () => {
  const cwd = await configuredCwd("subagent-host-rejoin-");
  const options = daemonOptions(cwd);
  const first = new HostSession(options);
  const second = new HostSession(options);
  let attaches = 0;
  first.onAttach(() => { attaches += 1; });
  try {
    await first.connect();
    const before = await first.call("hello") as { pid: number };
    await second.connect();
    await second.restart(true);
    // Several calls at once after the drop share one reconnect.
    const hellos = await Promise.all([first.call("hello"), first.call("hello"), first.call("hello")]) as { pid: number; clients: number }[];
    const after = hellos[0]!;
    assert.notEqual(after.pid, before.pid, "talking to the new host");
    assert.ok(hellos.every((hello) => hello.pid === after.pid));
    assert.equal(attaches, 2, "one reconnect, and it counts as an attach, so the tool list is checked again");
    assert.equal((await second.call("hello") as { clients: number }).clients, 2, "no orphaned extra connection");
  } finally {
    first.close();
    second.close();
    await stopDaemon(cwd);
  }
});

test("the MCP server lists the catalog, forwards calls, and reports bad arguments as tool errors", { timeout: 30_000 }, async () => {
  const cwd = await configuredCwd("subagent-host-mcp-");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { TOOL_CATALOG } = await import("../src/tool-catalog.js");
  const client = new Client({ name: "test", version: "0" });
  const env = {
    ...process.env,
    SUBAGENT_MCP_UPDATE_CHECK: "0",
    SUBAGENT_MCP_AGENTS_DIR: daemonOptions(cwd).agentsDirectory,
    SUBAGENT_MCP_MODELS_FILE: daemonOptions(cwd).modelsFile,
  } as Record<string, string>;
  for (const flag of ["HOST", "ROUTER", "STARTER_PID", "DEPTH", "CHILD_TOKEN", "PARENT_SOCKET"]) delete env[`SUBAGENT_MCP_${flag}`];
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath], cwd, env });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), TOOL_CATALOG.map((tool) => tool.name).sort());
    const spawn = listed.tools.find((tool) => tool.name === "spawn_agent")!;
    assert.ok((spawn.inputSchema.required as string[]).includes("prompt"));
    const ok = await client.callTool({ name: "list_agents", arguments: { limit: 3 } }) as { isError?: boolean; content: { text: string }[] };
    assert.notEqual(ok.isError, true);
    assert.deepEqual(JSON.parse(ok.content[0]!.text).agents, []);
    const bad = await client.callTool({ name: "list_agents", arguments: { limit: 0 } }) as { isError?: boolean; content: { text: string }[] };
    assert.equal(bad.isError, true);
    assert.match(bad.content[0]!.text, /Invalid arguments for list_agents/);
    const missing = await client.callTool({ name: "no_such_tool", arguments: {} }) as { isError?: boolean };
    assert.equal(missing.isError, true);
    // restart_host is answered by the front end, so the front end checks its arguments.
    const restart = await client.callTool({ name: "restart_host", arguments: { force: "yes" } }) as { isError?: boolean; content: { text: string }[] };
    assert.equal(restart.isError, true);
    assert.match(restart.content[0]!.text, /Invalid arguments for restart_host/);
  } finally {
    await client.close().catch(() => undefined);
    await stopDaemon(cwd);
  }
});

test("list_models names the models.yaml the host loaded", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-"));
  const supervisor = new Supervisor({ registry: registry(), adapters: new AdapterRegistry([new FakeAdapter("codex")]), cwd });
  const paths = hostPaths(cwd);
  const endpoint = await serveHost({ socketPath: paths.socketPath, supervisor, modelsFile: "/bundled/.subagents/models.yaml" });
  try {
    const client = await HostClient.connect(paths.socketPath);
    const models = await client.call("list_models") as { models_file?: string };
    assert.equal(models.models_file, "/bundled/.subagents/models.yaml");
    client.close();
  } finally {
    await endpoint.close();
  }
});

test("an ensemble that settles before attach stays pending until attach_session", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-ensemble-unattached-"));
  const adapter = new FakeAdapter("codex");
  adapter.queueScript([{
    create: (context) => ({
      type: "turn.completed" as const, agentId: context.agentId, backend: context.backend,
      data: { turnId: context.turnId, status: "completed" as const, finalText: "done" },
    }),
    delayMs: 20,
  }]);
  let endpoint: Awaited<ReturnType<typeof serveHost>> | undefined;
  let ensembles: EnsembleManager | undefined;
  const supervisor = new Supervisor({
    registry: registry(), adapters: new AdapterRegistry([adapter]), cwd,
    onDetachedSettled: (result) => { if (ensembles?.routeDetached(result) !== true) endpoint?.notify({ event: "detached", data: result }); },
  });
  ensembles = new EnsembleManager({ supervisor, cwd, profileSources: [], launchWaitMs: 50,
    onSettled: async (event) => {
      if (endpoint === undefined || endpoint.attached === 0) return false;
      return (await endpoint.notify({ event: "ensemble", data: event })) > 0;
    } });
  const paths = hostPaths(cwd);
  endpoint = await serveHost({ socketPath: paths.socketPath, supervisor, ensembles });
  try {
    const client = await HostClient.connect(paths.socketPath);
    const settled: Record<string, unknown>[] = [];
    client.onEnsemble((data) => settled.push(data));
    const started = await client.call("start_ensemble", {
      task: "t", agents: [{ role: "a", config: "general" }],
    }) as Record<string, unknown>;
    const deadline = Date.now() + 3_000;
    let undelivered = false;
    while (Date.now() < deadline) {
      const listed = await client.call("get_ensemble", {}) as { ensembles?: { ensemble_id: string; status: string; undelivered?: boolean }[] };
      const record = listed.ensembles?.find((entry) => entry.ensemble_id === String(started.ensemble_id));
      if (record?.status === "completed") { undelivered = record.undelivered === true; break; }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(settled.length, 0, "a connected but unattached probe never receives the event");
    assert.equal(undelivered, true, "the event is still pending, not marked delivered");
    await client.call("attach_session");
    await waitUntil(() => settled.length === 1);
    assert.equal(settled[0]!.status, "completed");
    client.close();
  } finally {
    ensembles.close();
    await endpoint.close();
    await rm(paths.socketPath, { force: true });
  }
});

test("host startup loads recovered results exactly once", async () => {
  const source = await readFile(fileURLToPath(new URL("../src/host.js", import.meta.url)), "utf8");
  assert.equal((source.match(/supervisor\.recoverResults\(\)/g) ?? []).length, 1, "the merge must not leave a duplicate startup call");
});

test("the proxy attaches only after initialize and only for Claude Code", () => {
  let calls = 0;
  const host = { attachSession: async () => { calls += 1; return {}; } };
  const fake = (name: string | undefined) => ({
    oninitialized: undefined as (() => void) | undefined,
    getClientVersion: () => (name === undefined ? undefined : { name, version: "1" }),
  });

  const claude = fake("claude-code");
  attachSessionAfterInitialize(claude as never, host);
  assert.equal(calls, 0, "initialize has not completed yet");
  claude.oninitialized?.();
  assert.equal(calls, 1, "Claude Code attaches after initialize");

  for (const name of ["codex", "opencode", undefined]) {
    const other = fake(name);
    attachSessionAfterInitialize(other as never, host);
    other.oninitialized?.();
  }
  assert.equal(calls, 1, "other clients never attach");
});

test("a probe does not consume queued pings; attach_session delivers to that socket only", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-attach-"));
  const supervisor = new Supervisor({ registry: registry(), adapters: new AdapterRegistry([new FakeAdapter("codex")]), cwd });
  const paths = hostPaths(cwd);
  const endpoint = await serveHost({ socketPath: paths.socketPath, supervisor });
  const probe = await HostClient.connect(paths.socketPath);
  const first = await HostClient.connect(paths.socketPath);
  const second = await HostClient.connect(paths.socketPath);
  const probePings: Readonly<Record<string, unknown>>[] = [];
  const firstPings: Readonly<Record<string, unknown>>[] = [];
  const secondPings: Readonly<Record<string, unknown>>[] = [];
  probe.onDetached((data) => probePings.push(data));
  first.onDetached((data) => firstPings.push(data));
  second.onDetached((data) => secondPings.push(data));
  try {
    await supervisor.enqueueUndeliveredPing({ agent_id: "a1", backend: "codex", status: "completed", result: "queued" });
    await probe.call("hello");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(probePings.length, 0, "a probe/hello connection never drains the queue");
    assert.equal(firstPings.length, 0);
    assert.equal(secondPings.length, 0);

    await first.call("attach_session");
    await waitUntil(() => firstPings.length === 1);
    assert.equal(firstPings[0]?.["result"], "queued");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(probePings.length, 0, "the probe still receives nothing");
    assert.equal(secondPings.length, 0, "another connected socket receives nothing");

    const attached = await second.call("attach_session") as { delivered: number };
    assert.equal(attached.delivered, 0, "the queue was already drained by the first attach");
    assert.equal(secondPings.length, 0);
  } finally {
    probe.close();
    first.close();
    second.close();
    await endpoint.close();
    await rm(paths.socketPath, { force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a settle with only a probe connected is queued, then delivered on attach_session", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-probe-settle-"));
  const adapter = new FakeAdapter("codex");
  adapter.queueScript([{
    create: (context) => ({
      type: "turn.completed",
      agentId: context.agentId,
      backend: context.backend,
      data: { turnId: context.turnId, status: "completed" as const, finalText: "probe result" },
    }),
  }]);
  let endpoint: Awaited<ReturnType<typeof serveHost>> | undefined;
  const supervisor = new Supervisor({
    registry: registry(),
    adapters: new AdapterRegistry([adapter]),
    cwd,
    onDetachedSettled: (result) => {
      void (async () => {
        const delivered = endpoint === undefined
          ? 0
          : await endpoint.notify({ event: "detached", data: result }).catch(() => 0);
        if (delivered === 0) await supervisor.enqueueUndeliveredPing(result).catch(() => undefined);
      })();
    },
  });
  const paths = hostPaths(cwd);
  endpoint = await serveHost({ socketPath: paths.socketPath, supervisor });
  const probe = await HostClient.connect(paths.socketPath);
  const probePings: Readonly<Record<string, unknown>>[] = [];
  probe.onDetached((data) => probePings.push(data));
  let consumer: HostClient | undefined;
  try {
    await probe.call("hello");
    const spawned = await supervisor.spawnAgent({
      agent: "general", prompt: "work", description: "probe", run_in_background: true,
    });
    await waitUntil(() => supervisor.listAgents().some((agent) =>
      agent["agent_id"] === spawned["agent_id"] && agent["state"] === "completed"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(probePings.length, 0, "a raw probe socket is not a consumer");

    consumer = await HostClient.connect(paths.socketPath);
    const consumerPings: Readonly<Record<string, unknown>>[] = [];
    consumer.onDetached((data) => consumerPings.push(data));
    await consumer.call("attach_session");
    await waitUntil(() => consumerPings.length === 1);
    assert.equal(consumerPings[0]?.["result"], "probe result");
    assert.equal(probePings.length, 0);
  } finally {
    probe.close();
    consumer?.close();
    await endpoint.close();
    await rm(paths.socketPath, { force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a failed attach_session is retried and delivers queued pings", { timeout: 20_000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-attach-retry-"));
  const supervisor = new Supervisor({ registry: registry(), adapters: new AdapterRegistry([new FakeAdapter("codex")]), cwd });
  const paths = hostPaths(cwd);
  const endpoint = await serveHost({ socketPath: paths.socketPath, supervisor });
  const session = new HostSession(daemonOptions(cwd));
  try {
    await supervisor.enqueueUndeliveredPing({ agent_id: "retry", backend: "codex", status: "completed", result: "delivered" });
    await session.connect();
    const received: Readonly<Record<string, unknown>>[] = [];
    session.onDetached((data) => received.push(data));
    const original = supervisor.flushUndeliveredPings.bind(supervisor);
    let attempts = 0;
    supervisor.flushUndeliveredPings = async (deliver) => {
      attempts += 1;
      if (attempts === 1) throw new Error("temporary attach failure");
      return original(deliver);
    };

    const attached = await session.attachSession() as { delivered: number };
    assert.equal(attempts, 2, "the failed attach was retried once");
    assert.equal(attached.delivered, 1);
    await waitUntil(() => received.length === 1);
    assert.equal(received[0]?.["result"], "delivered");
  } finally {
    session.close();
    await endpoint.close();
    await rm(paths.socketPath, { force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a permanently failing attach_session logs once and does not spin", { timeout: 20_000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-attach-permanent-"));
  const supervisor = new Supervisor({ registry: registry(), adapters: new AdapterRegistry([new FakeAdapter("codex")]), cwd });
  const paths = hostPaths(cwd);
  const endpoint = await serveHost({ socketPath: paths.socketPath, supervisor });
  const session = new HostSession(daemonOptions(cwd));
  const writes: string[] = [];
  const originalWrite = process.stderr.write;
  try {
    await session.connect();
    let attempts = 0;
    supervisor.flushUndeliveredPings = async () => {
      attempts += 1;
      throw new Error("permanent attach failure");
    };
    process.stderr.write = ((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      await assert.rejects(session.attachSession(), /permanent attach failure/);
    } finally {
      process.stderr.write = originalWrite;
    }
    assert.equal(attempts, 5, "the retry is bounded");
    assert.equal(writes.filter((line) => line.includes("attach_session failed")).length, 1);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(attempts, 5, "no background retry loop after the final failure");
  } finally {
    process.stderr.write = originalWrite;
    session.close();
    await endpoint.close();
    await rm(paths.socketPath, { force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});

test("startup restores pending tasks and pings before enabling persistence", { timeout: 20_000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-startup-restore-"));
  const paths = hostPaths(cwd);
  const startAt = new Date(Date.now() + 3_600_000).toISOString();
  await mkdir(paths.directory, { recursive: true });
  await writeFile(paths.snapshotPath, `${JSON.stringify({
    version: 1,
    agents: [],
    pending: [{
      id: "task-restored",
      created_at: new Date().toISOString(),
      input: { agent: "general", prompt: "later", description: "later", run_in_background: true },
      dependencies: [],
      state: "queued",
      start_at: startAt,
      notify: "always",
    }],
    undeliveredPings: [{ agent_id: "old-agent", backend: "codex", status: "completed", result: "kept" }],
  })}\n`);
  let client: HostClient | undefined;
  try {
    client = await connectHost(daemonOptions(cwd));
    await client.call("hello");
    const saved = JSON.parse(await readFile(paths.snapshotPath, "utf8")) as {
      pending?: { id: string }[];
      undeliveredPings?: unknown[];
    };
    assert.equal(saved.pending?.length, 1, "startup recovery did not clobber the queued task");
    assert.equal(saved.pending?.[0]?.id, "task-restored");
    assert.equal(saved.undeliveredPings?.length, 1, "startup recovery did not clobber the queued ping");
  } finally {
    client?.close();
    await stopDaemon(cwd);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("shutdown waits for an in-flight settle before writing the final snapshot", { timeout: 20_000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-notifier-shutdown-"));
  const paths = hostPaths(cwd);
  const fixture = pathToFileURL(join(process.cwd(), "test", "shutdown-notifier-fixture.mjs")).href;
  const saved = {
    NODE_OPTIONS: process.env.NODE_OPTIONS,
    SUBAGENT_TEST_PING_DELAY_MS: process.env.SUBAGENT_TEST_PING_DELAY_MS,
    SUBAGENT_TEST_PING_ID: process.env.SUBAGENT_TEST_PING_ID,
  };
  const pingId = "task-notifier-race";
  process.env.NODE_OPTIONS = `${saved.NODE_OPTIONS ?? ""} --import=${fixture}`.trim();
  process.env.SUBAGENT_TEST_PING_DELAY_MS = "400";
  process.env.SUBAGENT_TEST_PING_ID = pingId;
  let client: HostClient | undefined;
  try {
    client = await startStandalone(cwd);
    const hello = await client.call("hello") as { pid: number };
    process.kill(hello.pid, "SIGUSR2");
    // Let the signal handler start the async notifier, which stays in flight for 400ms.
    await new Promise((resolve) => setTimeout(resolve, 50));
    await client.call("shutdown");
    client.close();
    client = undefined;
    await waitForPidExit(hello.pid);

    const snapshot = JSON.parse(await readFile(paths.snapshotPath, "utf8")) as {
      undeliveredPings?: { agent_id?: string; task_id?: string }[];
    };
    assert.equal(
      snapshot.undeliveredPings?.some((ping) => ping.agent_id === pingId || ping.task_id === pingId),
      true,
      "the ping enqueued during shutdown reached the final snapshot",
    );
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    client?.close();
    await stopDaemon(cwd);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("shutdown drains pings from agents interrupted by closeAll before the final snapshot", { timeout: 20_000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-closeall-shutdown-"));
  const paths = hostPaths(cwd);
  const orderPath = join(cwd, "shutdown-closeall-order.json");
  const fixture = pathToFileURL(join(process.cwd(), "test", "shutdown-closeall-fixture.mjs")).href;
  const saved = {
    NODE_OPTIONS: process.env.NODE_OPTIONS,
    SUBAGENT_TEST_PING_DELAY_MS: process.env.SUBAGENT_TEST_PING_DELAY_MS,
    SUBAGENT_TEST_PING_ID: process.env.SUBAGENT_TEST_PING_ID,
    SUBAGENT_TEST_ORDER_PATH: process.env.SUBAGENT_TEST_ORDER_PATH,
  };
  const pingId = "task-closeall-race";
  process.env.NODE_OPTIONS = `${saved.NODE_OPTIONS ?? ""} --import=${fixture}`.trim();
  process.env.SUBAGENT_TEST_PING_DELAY_MS = "300";
  process.env.SUBAGENT_TEST_PING_ID = pingId;
  process.env.SUBAGENT_TEST_ORDER_PATH = orderPath;
  let client: HostClient | undefined;
  try {
    client = await startStandalone(cwd);
    const hello = await client.call("hello") as { pid: number };
    await client.call("shutdown");
    client.close();
    client = undefined;
    await waitForPidExit(hello.pid);

    const snapshot = JSON.parse(await readFile(paths.snapshotPath, "utf8")) as {
      undeliveredPings?: { agent_id?: string; task_id?: string }[];
    };
    assert.equal(
      snapshot.undeliveredPings?.some((ping) => ping.agent_id === pingId || ping.task_id === pingId),
      true,
      "the ping settled by closeAll reached the final snapshot",
    );
    const order = JSON.parse(await readFile(orderPath, "utf8")) as string[];
    assert.deepEqual(order.slice(-3), ["quiesce", "closeAll", "flush"], "closeAll runs before the notifier drain");
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    client?.close();
    await stopDaemon(cwd);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("shutdown writes the final snapshot before removing the socket, pid, and lock", { timeout: 20_000 }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "subagent-host-shutdown-order-"));
  const paths = hostPaths(cwd);
  const orderPath = join(cwd, "shutdown-order.json");
  const fixture = pathToFileURL(join(process.cwd(), "test", "shutdown-order-fixture.mjs")).href;
  const saved = {
    NODE_OPTIONS: process.env.NODE_OPTIONS,
    SUBAGENT_TEST_SOCKET: process.env.SUBAGENT_TEST_SOCKET,
    SUBAGENT_TEST_PID: process.env.SUBAGENT_TEST_PID,
    SUBAGENT_TEST_LOCK: process.env.SUBAGENT_TEST_LOCK,
    SUBAGENT_TEST_ORDER_PATH: process.env.SUBAGENT_TEST_ORDER_PATH,
  };
  process.env.NODE_OPTIONS = `${saved.NODE_OPTIONS ?? ""} --import=${fixture}`.trim();
  process.env.SUBAGENT_TEST_SOCKET = paths.socketPath;
  process.env.SUBAGENT_TEST_PID = paths.pidPath;
  process.env.SUBAGENT_TEST_LOCK = paths.lockPath;
  process.env.SUBAGENT_TEST_ORDER_PATH = orderPath;
  let client: HostClient | undefined;
  try {
    client = await startStandalone(cwd);
    const hello = await client.call("hello") as { pid: number };
    await client.call("shutdown");
    client.close();
    client = undefined;
    await waitForPidExit(hello.pid);
    const order = JSON.parse(await readFile(orderPath, "utf8")) as { socket: boolean; pid: boolean; lock: boolean };
    assert.deepEqual(order, { socket: true, pid: true, lock: true }, "the final snapshot ran before any endpoint removal");
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    client?.close();
    await stopDaemon(cwd);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("socket rejects unknown credentials and separates observer, delegate and approver", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "host-roles-"));
  const supervisor = new Supervisor({ registry: registry(), adapters: new AdapterRegistry([new FakeAdapter("codex")]), cwd });
  const { socketPath } = hostPaths(cwd);
  const server = await serveHost({ socketPath, supervisor });
  try {
    const invalid = await HostClient.connect(socketPath, 1000, "owner", "invalid");
    await assert.rejects(invalid.call("hello"), /authorization denied/);
    invalid.close();
    for (const role of ["observe", "approve", "delegate"] as const) {
      const client = await HostClient.connect(socketPath, 1000, role);
      await client.call("hello");
      await assert.rejects(client.call("shutdown"), /authorization denied/);
      if (role !== "delegate") await assert.rejects(client.call("spawn_agent"), /authorization denied/);
      if (role !== "approve") await assert.rejects(client.call("resolve_approval"), /authorization denied/);
      client.close();
    }
  } finally { await server.close(); }
});

test("shared host binds nesting and descendant limits to the authenticated parent", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "host-lineage-"));
  const adapter = new FakeAdapter("codex");
  const base = registry();
  const { model: _pinned, ...general } = base.getAgent("general");
  const agents = new ConfigRegistry([general, {
    ...base.getAgent("general"), name: "privileged", permission: { ...permission, default: "allow" },
  }, {
    ...base.getAgent("general"), name: "restricted", permission: { ...permission, default: "deny" },
  }], { ...base.roster, codex: [...base.roster.codex, { name: "alternate" }] });
  const supervisor = new Supervisor({ registry: agents, adapters: new AdapterRegistry([adapter]), cwd });
  const { socketPath } = hostPaths(cwd);
  const server = await serveHost({ socketPath, supervisor });
  const clients: HostClient[] = [];
  const connect = async (index: number) => {
    const token = adapter.spawnRequests[index]!.env.SUBAGENT_MCP_CHILD_TOKEN!;
    assert.ok(token);
    const client = await HostClient.connect(socketPath, 1000, "delegate", token);
    clients.push(client);
    return client;
  };
  try {
    const request = { agent: "general", model: "fake-model", prompt: "work", description: "test", run_in_background: true };
    const root = await supervisor.spawnAgent(request);
    const parent = await connect(0);
    await assert.rejects(parent.call("spawn_agent", { ...request, model: "alternate" }), /same eligible/);
    await assert.rejects(parent.call("spawn_agent", { ...request, name: root.agent_id }), /already in use/);
    await assert.rejects(parent.call("spawn_agent", { ...request, agent: "privileged" }), /same eligible/);
    const child = await parent.call("spawn_agent", request) as { agent_id: string };
    const nested = await connect(1);
    const grandchild = await nested.call("spawn_agent", request) as { agent_id: string };
    assert.deepEqual(adapter.spawnRequests.map(r => r.env.SUBAGENT_MCP_DEPTH), ["1", "2", "3"]);
    await assert.rejects((await connect(2)).call("spawn_agent", request), /nesting depth/);
    await assert.rejects(parent.call("get_agent_result", { agent: root.agent_id }), /authorization denied/);
    await assert.rejects(parent.call("resolve_approval"), /authorization denied/);
    await parent.call("get_agent_result", { agent: child.agent_id });
    await supervisor.stopAgent(grandchild.agent_id);
    await supervisor.stopAgent(child.agent_id);
    for (let i = 0; i < 10; i++) {
      const result = await parent.call("spawn_agent", request) as { agent_id: string };
      await supervisor.stopAgent(result.agent_id);
    }
    await assert.rejects(parent.call("spawn_agent", request), /12 descendants/);
    await supervisor.stopAgent(String(root.agent_id));
    await assert.rejects(parent.call("spawn_agent", request), /authorization denied/);
    await supervisor.spawnAgent({ ...request, agent: "restricted" });
    const restricted = await connect(adapter.spawnRequests.length - 1);
    await assert.rejects(restricted.call("spawn_agent", { ...request, agent: "restricted" }), /same eligible/);
    assert.ok(!JSON.stringify(supervisor.exportSnapshot()).includes(adapter.spawnRequests[0]!.env.SUBAGENT_MCP_CHILD_TOKEN!));
  } finally {
    for (const client of clients) client.close();
    await server.close();
  }
});

test("nested clients with no parent credentials expose no unusable tools", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const client = new Client({ name: "nested-test", version: "0" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [serverPath], env: { SUBAGENT_MCP_DEPTH: "3" } }));
    assert.deepEqual((await client.listTools()).tools, []);
  } finally { await client.close(); }
});

test("foreground children count once between publication and settlement", async () => {
  const adapter = new FakeAdapter("codex");
  const supervisor = new Supervisor({ registry: registry(), adapters: new AdapterRegistry([adapter]), cwd: "/tmp", maxConcurrent: 20 });
  const request = { agent: "general", prompt: "work", description: "test" };
  const root = await supervisor.spawnAgent({ ...request, run_in_background: true });
  const parentId = String(root.agent_id);
  const foreground = Promise.all(Array.from({ length: 6 }, () => supervisor.spawnAgent({ ...request, parentId })));
  await waitUntil(() => supervisor.listAgents().length === 7);
  try {
    for (let i = 0; i < 6; i++) await supervisor.spawnAgent({ ...request, parentId, run_in_background: true });
    await assert.rejects(supervisor.spawnAgent({ ...request, parentId }), /12 descendants/);
  } finally {
    await supervisor.stopAgents(supervisor.listAgents().map(a => String(a.agent_id)));
    await foreground;
  }
});
