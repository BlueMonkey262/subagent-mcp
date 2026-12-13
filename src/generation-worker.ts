import { assertPrivateFile, privateDirectory, readPrivateFile } from "./storage/private.js";
import { hostPaths, readSnapshot, runWorkerHost, type WorkerRuntime } from "./host.js";
import { MAX_CONCURRENT_AGENTS } from "./core/limits.js";
import { GENERATION_PROTOCOL } from "./host-builds.js";
import { databasePath, LANE_ID, lanePaths, missing } from "./generation-layout.js";
import { GenerationState, SharedAdmission } from "./generation-state.js";
import { GenerationPeer, record, type WorkerInit, type WorkerView } from "./generation-wire.js";
import type { DependencyCheck, TaskDependency } from "./supervisor.js";
import { join } from "node:path";
import { lstat, readdir } from "node:fs/promises";
import type { EnsembleRecord } from "./ensemble/types.js";
import { recordProblem } from "./ensemble/manager.js";

if (!process.send || !process.connected) throw new Error("A generation worker requires a coordinator");

const paths = hostPaths(process.cwd());
let runtime: WorkerRuntime | undefined;
let state: GenerationState | undefined;
let initializing = false;
let ending = false;

async function stop(retiring = false): Promise<WorkerView | undefined> {
  if (ending) return;
  ending = true;
  const deadline = setTimeout(() => process.exit(1), 18_000);
  deadline.unref();
  try {
    await runtime?.shutdown();
    const view = retiring ? runtime?.inspect() : undefined;
    state?.close();
    // Let the IPC reply reach the router before the channel closes.
    setTimeout(() => process.exit(0), 20);
    return view;
  } catch (error) {
    process.stderr.write(`subagent-mcp: generation shutdown failed: ${String(error)}\n`);
    setTimeout(() => process.exit(1), 20);
    throw error;
  }
}

async function validateLane(lane: string): Promise<void> {
  const laneState = lanePaths(paths, lane);
  await readSnapshot(laneState.snapshotPath);
  const events = laneState.snapshotPath + ".events.json";
  try {
    const value: unknown = JSON.parse(await readPrivateFile(events));
    if (!record(value) || value.version !== 1) throw new Error("Unsupported event checkpoint");
  } catch (error) { if (!missing(error)) throw error; }
  const ensembles = join(laneState.directory, "ensembles");
  let files: string[];
  try {
    if (!(await lstat(ensembles)).isDirectory()) throw new Error("Unsafe ensemble state directory");
    files = await readdir(ensembles);
  }
  catch (error) { if (missing(error)) return; throw error; }
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const value: unknown = JSON.parse(await readPrivateFile(join(ensembles, file)));
      const reason = recordProblem(value as EnsembleRecord);
      if (reason !== undefined) throw new Error(reason);
    } catch (error) {
      if (!missing(error)) throw new Error(`Cannot restore ensemble ${file} in lane ${lane}: ${String(error)}`);
    }
  }
}

const peer = new GenerationPeer({
  get connected() { return process.connected === true; },
  on: (event, listener) => process.on(event, listener),
  send: (message, callback) => process.send!(message, callback),
}, async (method, input) => {
  if (method === "@initialize") {
    if (initializing || ending) throw new Error("Worker already initialized or stopping");
    initializing = true;
    const init = input as WorkerInit;
    if (init.protocol !== GENERATION_PROTOCOL || !LANE_ID.test(init.lane)) throw new Error("Unsupported generation protocol");
    await privateDirectory(paths.directory);
    await assertPrivateFile(databasePath(paths));
    state = new GenerationState(databasePath(paths));
    const admission = new SharedAdmission(state, init.worker, MAX_CONCURRENT_AGENTS, !init.staged);
    runtime = await runWorkerHost({
      socketPath: init.socket,
      lane: init.lane,
      staged: init.staged,
      shared: {
        lane: init.lane,
        admission,
        bindDependency: agent => peer.call<TaskDependency>("bind_dependency", { agent }, 5_000),
        checkDependency: dependency => peer.call<DependencyCheck>("check_dependency", dependency, 5_000),
      },
      notify: message => peer.call<number>("notification", message, 8_000),
    });
    if (ending) { await runtime.shutdown(); throw new Error("Worker stopped during initialization"); }
    return { protocol: GENERATION_PROTOCOL, view: runtime.inspect() };
  }
  if (!runtime || ending) throw new Error("Generation worker is unavailable");
  switch (method) {
    case "@inspect": return runtime.inspect();
    case "@validate_lane": return validateLane(String(input));
    case "@flush_notifications": return runtime.flushNotifications();
    case "@pause_schedules": return runtime.pauseSchedules();
    case "@resume_schedules": return runtime.resumeSchedules();
    case "@retire":
      if (runtime.inspect().busy) return undefined;
      return stop(true);
    case "@shutdown": return stop();
    default: return runtime.call(method, input);
  }
});

function onStop(): void {
  // During asynchronous initialization the socket/timers may still be registered. Give the
  // initializer a chance to see the disconnect, with a hard bound on an orphan's lifetime.
  if (!runtime && initializing) {
    peer.close();
    ending = true;
    setTimeout(() => process.exit(1), 5_000).unref();
    return;
  }
  void stop().catch(() => undefined);
}
process.on("disconnect", onStop);
process.on("SIGTERM", onStop);
process.on("SIGINT", onStop);
