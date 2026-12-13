import { fork, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";

import { catalogJson, TOOL_CATALOG, validateToolInput } from "./tool-catalog.js";
import { MAX_CONTENT_CHARS } from "./truncate.js";
import { dashboardView } from "./dashboard.js";
import { checkForUpdate } from "./update-check.js";
import { fitToBudget } from "./ensemble/budget.js";
import { newestFirst, pageAgents, type ListAgentsInput, type TaskDependency } from "./supervisor.js";
import { databasePath, durableJson, lanePaths, manifestPath, readManifest, type GenerationManifest } from "./generation-layout.js";
import { GenerationState } from "./generation-state.js";
import { errorBody, GenerationPeer, record, type Row, type WorkerInit, type WorkerView } from "./generation-wire.js";
import { BUILD_ID, BuildNotPreparedError, buildsDirectory, GENERATION_PROTOCOL, prepareHostBuild, verifyHostBuild } from "./host-builds.js";
import {
  claimHostSocket, delay, HOST_PROTOCOL, hostPaths, isAlive, permits, publishHostKey, readSnapshot, recordHostSocket,
  releaseHostSocket, ownsHostPaths, roleKey, sendSocketMessage, SocketLines, type HostHello, type HostPaths, type HostRole,
} from "./host.js";

import { assertPrivateFile, privateDirectory, readPrivateFile } from "./storage/private.js";

type Lane = GenerationManifest["lanes"][number];
interface LaneView { lane: Lane; view: WorkerView }

interface Worker {
  readonly lane: string;
  readonly build: string;
  readonly child: ChildProcess;
  readonly peer: GenerationPeer;
  readonly exited: Promise<number | null>;
  view: WorkerView;
  inFlight: number;
  retiring?: Promise<void>;
}

interface Client {
  socket: Socket;
  token?: string;
  attached: boolean;
  acknowledgments?: Map<string, (ok: boolean) => void>;
}

const AGENT_METHODS = new Set(["send_message", "codex_send_message", "get_agent_result", "get_agent_diff",
  "get_agent_events", "stop_agent", "cleanup_worktree"]);
const ROUTER_TOOLS = new Set(["upgrade_host", "host_status", "restart_host", "list_agents", "get_dashboard",
  "wait_for_agents", "get_ensemble", "stop_agents"]);
const WAITING_AGENT = new Set(["starting", "running", "queued"]);

export async function runHostRouter(install: string): Promise<void> {
  const paths = hostPaths(process.cwd());
  if (!await claimHostSocket(paths)) return;
  let router: HostRouter | undefined;
  try {
    await assertPrivateFile(databasePath(paths));
    router = new HostRouter(paths, new GenerationState(databasePath(paths)));
    await router.start(install);
  } catch (error) {
    await router?.close().catch(() => undefined);
    await releaseHostSocket(paths);
    throw error;
  }
}

class HostRouter {
  readonly #workers = new Map<string, Worker>();
  readonly #starting = new Map<string, Promise<Worker>>();
  readonly #openingBuilds = new Map<string, number>();
  readonly #retiring = new Map<string, Promise<void>>();
  readonly #archive = new Map<string, WorkerView>();
  readonly #workerErrors = new Map<string, string>();
  readonly #retryAfter = new Map<string, number>();
  readonly #clients = new Set<Client>();
  #manifest!: GenerationManifest;
  #server?: Server;
  #maintenance?: NodeJS.Timeout;
  #updateTimer?: NodeJS.Timeout;
  #updateCheck = Promise.resolve();
  #maintenanceRun: Promise<void> | undefined;
  #transition: Promise<unknown> | undefined;
  #closing: Promise<void> | undefined;
  #shuttingDown = false;
  #staging: string | undefined;
  #lastUpgradeError: string | undefined;
  #lastClientAt = Date.now();
  #catalog: { build: string; tools: unknown[] } | undefined;

  constructor(readonly paths: HostPaths, readonly state: GenerationState, readonly cwd = process.cwd()) {}

  async start(install: string): Promise<void> {
    // A disconnected worker closes its adapters and flushes its own shard. Never start a second
    // writer while a worker from the previous coordinator still owns the shard.
    for (const lease of this.state.workers()) {
      const deadline = Date.now() + 19_000;
      while (isAlive(lease.pid) && Date.now() < deadline) await delay(100);
      if (isAlive(lease.pid)) throw new Error(`Generation worker ${lease.pid} is still exiting; retry after it has stopped`);
      this.state.reapWorker(lease.id);
      if (dirname(lease.socket) === dirname(this.paths.socketPath) && /^g-[a-f0-9]{24}\.sock$/.test(lease.socket.split("/").at(-1)!)) {
        await rm(lease.socket, { force: true });
      }
    }
    const manifest = readManifest(this.paths);
    if (manifest) {
      this.#manifest = manifest;
    } else {
      const build = await prepareHostBuild(this.cwd, install);
      this.#manifest = { version: 1, active: "base", lanes: [{ id: "base", build, archived: false }] };
    }
    await this.#cleanupUncommittedLanes();
    for (const lane of this.#manifest.lanes.filter(lane => lane.archived)) {
      // The index is written before the archived flag is committed. Keep errors visible if durable
      // state was damaged, rather than silently hiding the lane or making up a new owner.
      try {
        const view = JSON.parse(await readPrivateFile(this.#archivePath(lane.id))) as WorkerView;
        if (!Array.isArray(view.agents) || !Array.isArray(view.ensembles) || !Array.isArray(view.aliases)
            || !Array.isArray(view.overview) || typeof view.concurrency?.scheduled !== "number" || view.busy !== false) {
          throw new Error(`Invalid archive index for ${lane.id}`);
        }
        this.#archive.set(lane.id, view);
      } catch (error) {
        this.#workerErrors.set(lane.id, errorBody(error).message);
      }
    }
    const active = this.#active();
    try {
      const worker = await this.#worker(active);
      this.#catalog = await this.#readCatalog(worker);
    } catch (error) {
      if (!manifest) throw error;
      // A pinned worker can fail after a successful upgrade (including across a cold restart).
      // Keep the management endpoint available so the operator can inspect it and roll back.
      this.#workerErrors.set(active.id, errorBody(error).message);
      this.#catalog = { build: active.build, tools: catalogJson() };
    }
    if (!manifest) durableJson(manifestPath(this.paths), this.#manifest);
    await this.#listen();
    this.#checkUpdates();
    this.#updateTimer = setInterval(() => this.#checkUpdates(), 24 * 60 * 60 * 1_000);
    this.#updateTimer.unref();
    this.#maintenance = setInterval(() => {
      this.#maintenanceRun ??= this.#maintain().catch(error => {
        process.stderr.write(`subagent-mcp: host maintenance: ${String(error)}\n`);
      }).finally(() => { this.#maintenanceRun = undefined; });
    }, 750);
    this.#maintenance.unref();
    const signal = () => { this.#shuttingDown = true; void this.close().catch(() => { process.exitCode = 1; }); };
    process.once("SIGINT", signal);
    process.once("SIGTERM", signal);
  }

  async #cleanupUncommittedLanes(): Promise<void> {
    const parent = join(this.paths.directory, "lanes");
    await privateDirectory(parent);
    const committed = new Set(this.#manifest.lanes.map(lane => lane.id));
    for (const entry of await readdir(parent, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[a-f0-9]{16}$/.test(entry.name) || committed.has(entry.name)) continue;
      const paths = lanePaths(this.paths, entry.name);
      try {
        const marker = JSON.parse(await readPrivateFile(join(paths.directory, "staging.json")));
        if (!record(marker) || marker.lane !== entry.name) continue;
        const snapshot = await readSnapshot(paths.snapshotPath);
        if (snapshot.agents.length || snapshot.pending.length || snapshot.undeliveredPings.length) continue;
        await rm(paths.directory, { recursive: true, force: true });
      } catch { /* Leave unknown or unreadable state in place. */ }
    }
  }

  #checkUpdates(): void {
    this.#updateCheck = this.#updateCheck.then(async () => {
      const current = this.#workers.get(this.#manifest.active)?.view.hello.version;
      if (!current || this.#shuttingDown) return;
      await checkForUpdate({ memoryDirectory: this.paths.directory, current });
    }).catch(() => undefined);
  }

  #archivePath(id: string): string { return join(lanePaths(this.paths, id).directory, "archive.json"); }
  #active(): Lane { return this.#manifest.lanes.find(lane => lane.id === this.#manifest.active)!; }

  async #listen(): Promise<void> {
    const secret = randomBytes(32).toString("hex");
    const roles = new Map((["owner", "observe", "approve", "delegate"] as const).map(role => [roleKey(secret, role), role]));
    const server = createServer(socket => {
      const client: Client = { socket, attached: false };
      this.#clients.add(client);
      this.#lastClientAt = Date.now();
      const lines = new SocketLines();
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        for (const line of lines.push(chunk)) void this.#request(client, line, roles);
      });
      socket.on("error", () => socket.destroy());
      socket.on("close", () => {
        this.#clients.delete(client);
        this.#lastClientAt = Date.now();
        for (const finish of client.acknowledgments?.values() ?? []) finish(false);
      });
    });
    this.#server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.paths.socketPath, resolve);
    });
    await chmod(this.paths.socketPath, 0o600);
    await publishHostKey(this.paths.socketPath, secret);
    await recordHostSocket(this.paths);
  }

  async #request(client: Client, line: string, roles: ReadonlyMap<string, HostRole>): Promise<void> {
    let id: unknown = null;
    try {
      const request: unknown = JSON.parse(line);
      if (!record(request) || typeof request.method !== "string" || !("id" in request)) throw new Error("Host request requires id and method");
      id = request.id;
      const { method, token } = request;
      const role = typeof token === "string" ? roles.get(token) : undefined;
      if (role === undefined || (client.token && client.token !== token) || !permits(role, method) || method.startsWith("@")) {
        throw Object.assign(new Error("Host authorization denied"), { code: "FORBIDDEN" });
      }
      client.token = token as string;
      const result = await this.#dispatch(client, method, request.params);
      await sendSocketMessage(client.socket, { id, result });
      if (method === "shutdown") void this.close().catch(() => { process.exitCode = 1; });
    } catch (error) {
      await sendSocketMessage(client.socket, { id, error: errorBody(error) });
    }
  }

  async #dispatch(client: Client, method: string, params: unknown): Promise<unknown> {
    if (this.#shuttingDown && method !== "hello" && method !== "host_status") {
      throw Object.assign(new Error("subagent-mcp host is shutting down"), { code: "HOST_SHUTTING_DOWN" });
    }
    const args = record(params) ? params : {};
    const checked = ROUTER_TOOLS.has(method) ? validateToolInput(method, args) : { ok: true as const, value: args };
    if (!checked.ok) throw new Error(checked.error);
    const input = record(checked.value) ? checked.value : {};
    switch (method) {
      case "hello": return this.#hello();
      case "host_status": return this.#status(await this.#views({ tolerateErrors: true }));
      case "tool_catalog": return this.#catalog;
      case "upgrade_host": return this.#upgrade(input);
      case "shutdown":
        // Older clients send a bare shutdown when they decide to replace an idle host. Do not
        // let them bypass the coordinator and start a standalone writer on the base snapshot.
        if (typeof input.force !== "boolean") throw new Error("Restarting the router requires an updated front end and restart_host");
        return this.#requestRestart(input.force);
      case "notification_ack": {
        const finish = typeof input.delivery_id === "string" && client.acknowledgments?.get(input.delivery_id);
        if (!finish) return false;
        finish(input.ok === true);
        return true;
      }
      case "attach_session": {
        if (input.acknowledge === true) client.acknowledgments ??= new Map();
        client.attached = true;
        const delivered = await this.#flushNotifications();
        return { attached: !client.socket.destroyed, delivered, attached_sessions: this.#attached() };
      }
      case "list_agents": {
        const views = await this.#views({ tolerateErrors: true });
        const agents = views.flatMap(view => view.view.agents);
        const configWarning = views.find(entry => entry.lane.id === this.#manifest.active)?.view.configWarning;
        const storageErrors = views.flatMap(entry => entry.view.storageError === undefined ? [] : [entry.view.storageError]);
        return {
          ...pageAgents(agents, input as ListAgentsInput),
          concurrency: this.#concurrency(views),
          liveness: {
            checked_at: new Date().toISOString(),
            live: agents.filter(agent => agent.liveness === "live").length,
            stale: agents.filter(agent => agent.liveness === "stale").length,
            unresponsive: agents.filter(agent => record(agent.error) && agent.error.code === "AGENT_UNRESPONSIVE").length,
          },
          ...(configWarning === undefined ? {} : { config_warning: configWarning }),
          ...(storageErrors.length ? { storage_error: storageErrors.join("\n") } : {}),
          ...this.#unavailable(views),
        };
      }
      case "get_dashboard": return this.#dashboard(input);
      case "list_models": {
        const lane = this.#active();
        const result = await this.#invoke<Row>(lane, method, input);
        return { ...result, concurrency: this.#concurrency(await this.#views({ tolerateErrors: true })) };
      }
      case "wait_for_agents": return this.#wait(input);
      case "get_ensemble":
        if (typeof input.ensemble !== "string") return this.#listEnsembles(input);
        return this.#invoke(await this.#ensembleOwner(input.ensemble), method, input);
      case "cancel_ensemble": return this.#invoke(await this.#ensembleOwner(String(input.ensemble)), method, input);
      case "resolve_approval": {
        const views = await this.#views({ tolerateErrors: true });
        const owners = views.filter(entry => entry.view.agents.some(agent => agent.request_id === input.request_id));
        if (owners.length > 1) throw new Error("Approval ID is ambiguous across host generations");
        if (this.#manifest.lanes.some(lane => !lane.archived && !views.some(entry => entry.lane.id === lane.id))) {
          throw new Error("Cannot verify a unique approval owner while a host generation is unavailable");
        }
        if (!owners[0]) throw new Error(`No agent has pending approval ${String(input.request_id)}`);
        return this.#invoke(owners[0].lane, method, input);
      }
      case "stop_agents": return this.#stopAgents(input);
      default: {
        if (AGENT_METHODS.has(method)) {
          const args = method === "codex_send_message" && record(input.input) ? input.input : input;
          const owner = await this.#agentOwner(String(args.agent));
          if (method === "codex_send_message") {
            return this.#invoke(owner.lane, method, { ...input, input: { ...args, agent: owner.id } });
          }
          return this.#invoke(owner.lane, method, { ...input, agent: owner.id });
        }
        // Capture ownership before the first await. The manifest pointer changes in a single turn
        // of the router's event loop. In-flight requests are never redirected or replayed.
        return this.#invoke(this.#active(), method, input);
      }
    }
  }

  #attached(): number { return [...this.#clients].filter(client => client.attached && !client.socket.destroyed).length; }

  async #deliver(client: Client, message: Row): Promise<boolean> {
    const pending = client.acknowledgments;
    // Existing proxies cannot acknowledge. Preserve their legacy delivery behavior.
    if (!pending) return sendSocketMessage(client.socket, message);
    const delivery_id = randomUUID();
    return new Promise<boolean>(resolve => {
      const finish = (ok: boolean) => {
        clearTimeout(timer);
        pending.delete(delivery_id);
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), 3_000);
      pending.set(delivery_id, finish);
      void sendSocketMessage(client.socket, { ...message, delivery_id })
        .then(sent => { if (!sent) finish(false); }, () => finish(false));
    });
  }

  async #broadcastNotification(message: Row): Promise<number> {
    if (!["detached", "ensemble"].includes(String(message.event)) || !record(message.data)) return 0;
    const delivered = await Promise.all([...this.#clients].filter(client => client.attached)
      .map(client => this.#deliver(client, message)));
    // A backpressured consumer is dropped by sendSocketMessage. Requeue if any attached consumer
    // was missed so its next attach can retry (consequently peers may see a duplicate).
    return delivered.every(Boolean) ? delivered.length : 0;
  }

  async #flushNotifications(): Promise<number> {
    const counts = await Promise.allSettled(this.#manifest.lanes.filter(lane =>
      !lane.archived || this.#workers.has(lane.id) || this.#archive.get(lane.id)?.pendingNotifications)
      .map(lane => this.#invoke<number>(lane, "@flush_notifications")));
    return counts.reduce((sum, result) => sum + (result.status === "fulfilled" ? result.value : 0), 0);
  }

  async #worker(lane: Lane): Promise<Worker> {
    const retiring = this.#retiring.get(lane.id);
    if (retiring) {
      await retiring;
      return this.#worker(this.#manifest.lanes.find(item => item.id === lane.id) ?? lane);
    }
    const running = this.#workers.get(lane.id);
    if (running) return running;
    lane = this.#manifest.lanes.find(item => item.id === lane.id) ?? lane;
    const underway = this.#starting.get(lane.id);
    if (underway) return underway;
    if (this.#closing) throw new Error("Host router is closing");
    if ((this.#retryAfter.get(lane.id) ?? 0) > Date.now()) {
      throw new Error(this.#workerErrors.get(lane.id) ?? "Generation worker is recovering");
    }
    const start = this.#openLane(lane)
      .then(async worker => {
        if (this.#server?.listening && lane.id === this.#manifest.active) {
          try {
            const catalog = await this.#readCatalog(worker);
            if (lane.id === this.#manifest.active) {
              this.#catalog = catalog;
              this.#announceBuild(lane, worker, catalog.build);
              this.#checkUpdates();
            }
          } catch (error) { this.#workerErrors.set(lane.id, errorBody(error).message); }
        }
        return worker;
      }).catch(error => {
        this.#workerErrors.set(lane.id, errorBody(error).message);
        this.#retryAfter.set(lane.id, Date.now() + 5_000);
        throw error;
      }).finally(() => this.#starting.delete(lane.id));
    this.#starting.set(lane.id, start);
    return start;
  }

  async #openLane(lane: Lane): Promise<Worker> {
    const build = lane.archived ? this.#active().build : lane.build;
    try {
      return await this.#launch(lane, build, false);
    } catch (error) {
      // Startup failed or the original worker's build is unavailable. A draining lane may
      // recover on the selected build after the original process has exited. Keep the active
      // lane pinned on failure so rollback is an operator decision.
      const active = this.#active();
      if (this.#shuttingDown || lane.archived || active.id === lane.id || active.build === build) throw error;
      return this.#launch(lane, active.build, false);
    }
  }

  async #launch(lane: Lane, build: string, staged: boolean): Promise<Worker> {
    this.#openingBuilds.set(build, (this.#openingBuilds.get(build) ?? 0) + 1);
    try { return await this.#forkWorker(lane, build, staged); }
    finally {
      const remaining = this.#openingBuilds.get(build)! - 1;
      if (remaining === 0) this.#openingBuilds.delete(build);
      else this.#openingBuilds.set(build, remaining);
    }
  }

  async #forkWorker(lane: Lane, build: string, staged: boolean): Promise<Worker> {
    const entry = await verifyHostBuild(this.cwd, build);
    if (!staged && (lane.archived || lane.build !== build)) {
      // Initialization can reconcile records and deliver notifications before replying to hello.
      // Discard the archive as an authority before the new worker can touch the shard.
      const next = { ...this.#manifest, lanes: this.#manifest.lanes.map(item =>
        item.id === lane.id ? { ...item, archived: false, build } : item) };
      durableJson(manifestPath(this.paths), next);
      this.#manifest = next;
      this.#archive.delete(lane.id);
    }
    const id = randomUUID();
    const socket = join(dirname(this.paths.socketPath), `g-${id.replaceAll("-", "").slice(0, 24)}.sock`);
    const env = { ...process.env };
    delete env.NODE_PATH;
    delete env.NODE_OPTIONS;
    const child = fork(entry, [], { cwd: this.cwd, env, execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const exited = new Promise<number | null>(resolve => {
      child.once("exit", code => resolve(code));
      child.once("error", () => { if (child.pid === undefined) resolve(null); });
    });
    const peer = new GenerationPeer(child, (method, input) => this.#fromWorker(lane.id, method, input));
    try {
      if (child.pid === undefined) throw new Error("Generation process could not be started");
      this.state.addWorker({ id, pid: child.pid, socket });
    } catch (error) {
      child.kill("SIGKILL");
      await exited;
      throw error;
    }
    let worker: Worker | undefined;
    void exited.then(async code => {
      let cleanupError: unknown;
      try { this.state.reapWorker(id); }
      catch (error) { cleanupError = error; }
      if (worker && this.#workers.get(lane.id) === worker) {
        this.#workers.delete(lane.id);
        if (!this.#shuttingDown && (code !== 0 || !worker.retiring)) {
          this.#workerErrors.set(lane.id, `Generation worker exited (${String(code)})`);
          this.#retryAfter.set(lane.id, Date.now() + 1_000);
        }
      }
      await rm(socket, { force: true }).catch(() => undefined);
      if (cleanupError !== undefined) throw cleanupError;
    }).catch(error => process.stderr.write(`subagent-mcp: worker cleanup failed: ${String(error)}\n`));
    try {
      const init: WorkerInit = { protocol: GENERATION_PROTOCOL, worker: id, socket, lane: lane.id, staged };
      const ready = await peer.call<{ protocol: number; view: WorkerView }>("@initialize", init, 12_000);
      if (ready.protocol !== GENERATION_PROTOCOL || ready.view.hello.protocol !== HOST_PROTOCOL || ready.view.hello.pid !== child.pid) {
        throw new Error("Candidate worker failed its readiness handshake");
      }
      worker = { lane: lane.id, build, child, peer, exited, view: ready.view, inFlight: 0 };
      if (!staged) this.#workers.set(lane.id, worker);
      this.#workerErrors.delete(lane.id);
      this.#retryAfter.delete(lane.id);
      return worker;
    } catch (error) {
      // The worker never served public calls. Disconnect first so it can close any startup resources.
      if (child.connected) child.disconnect();
      await this.#waitForWorker(child, exited);
      throw error;
    }
  }

  async #waitForWorker(child: ChildProcess, exited: Promise<number | null>): Promise<number | null> {
    const timer = setTimeout(() => child.kill("SIGKILL"), 19_000);
    timer.unref();
    try { return await exited; }
    finally { clearTimeout(timer); }
  }

  async #fromWorker(lane: string, method: string, input: unknown): Promise<unknown> {
    if (method === "notification" && record(input)) return this.#broadcastNotification(input);
    if (method === "bind_dependency" && record(input) && typeof input.agent === "string") {
      const owner = await this.#agentOwner(input.agent, lane);
      const dependency = await this.#invoke<TaskDependency | undefined>(owner.lane, "@bind_dependency", { agent: owner.id });
      if (!dependency) throw new Error(`Unknown prerequisite "${input.agent}"`);
      return { ...dependency, lane: owner.lane.id };
    }
    if (method === "check_dependency" && record(input)) {
      const owner = this.#manifest.lanes.find(candidate => candidate.id === input.lane && candidate.id !== lane);
      if (!owner) throw new Error("Dependency lane is unavailable");
      return this.#invoke(owner, "@check_dependency", input, 4_000);
    }
    throw new Error("Unknown worker request");
  }

  async #invoke<T = unknown>(lane: Lane, method: string, input?: unknown, timeout = 0): Promise<T> {
    let worker = await this.#worker(lane);
    while (worker.retiring || this.#workers.get(lane.id) !== worker) worker = await this.#worker(lane);
    if (this.#shuttingDown && !method.startsWith("@")) throw new Error("Host router is shutting down");
    worker.inFlight++;
    try { return await worker.peer.call<T>(method, input, timeout); }
    finally { worker.inFlight--; }
  }

  async #views(options: { skip?: string; tolerateErrors?: boolean } = {}): Promise<LaneView[]> {
    const lanes = this.#manifest.lanes.filter(lane => lane.id !== options.skip);
    const results = await Promise.all(lanes.map(async lane => {
      try {
        const existing = this.#workers.get(lane.id);
        if (existing?.retiring) return { lane, view: existing.view };
        const index = this.#archive.get(lane.id);
        if (!existing && lane.archived && index) return { lane, view: index };
        if (!existing && options.tolerateErrors) return undefined;
        const worker = existing ?? await this.#worker(lane);
        worker.inFlight++;
        try { worker.view = await worker.peer.call<WorkerView>("@inspect", undefined, 4_000); }
        finally { worker.inFlight--; }
        return { lane, view: worker.view };
      } catch (error) {
        if (!options.tolerateErrors) throw error;
        return undefined;
      }
    }));
    return results.filter(result => result !== undefined);
  }

  async #agentOwner(identifier: string, skip?: string): Promise<{ lane: Lane; id: string }> {
    const options = { tolerateErrors: true, ...(skip === undefined ? {} : { skip }) };
    const views = await this.#views(options);
    try {
      return this.#ownerFromViews(identifier, views, skip);
    } catch (error) {
      // The management socket comes up before recovering draining lanes. A lookup immediately
      // after restart can await those owners without making ordinary status reads wait.
      const inspected = new Set(views.map(entry => entry.lane.id));
      const recovering = skip === undefined ? this.#manifest.lanes.filter(lane =>
        !lane.archived && !inspected.has(lane.id) && !this.#retiring.has(lane.id)) : [];
      if (recovering.length === 0) throw error;
      await Promise.allSettled(recovering.map(lane => this.#worker(lane)));
      const recovered = (await this.#views(options)).filter(entry => !inspected.has(entry.lane.id));
      return this.#ownerFromViews(identifier, [...views, ...recovered], skip);
    }
  }

  #ownerFromViews(identifier: string, views: readonly LaneView[], skip?: string): { lane: Lane; id: string } {
    const owners = views.filter(({ view }) => view.agents.some(agent => agent.agent_id === identifier)
      || view.aliases.some(alias => alias.task === identifier));
    if (owners.length > 1) throw new Error("Agent ID is ambiguous across host generations");
    if (owners[0]) return { lane: owners[0].lane, id: identifier };
    const names = views.flatMap(({ lane, view }) => view.agents.filter(agent => agent.name === identifier)
      .map(agent => ({ lane, agent }))).sort((a, b) => newestFirst(a.agent, b.agent));
    if (names[0]) return { lane: names[0].lane, id: String(names[0].agent.agent_id) };
    const unavailable = this.#unavailable(views).unavailable_generations?.filter(id => id !== skip);
    const hint = unavailable?.length ? ` (unavailable generations: ${unavailable.join(", ")})` : "";
    throw new Error(`Unknown agent "${identifier}"${hint}`);
  }

  async #ensembleOwner(identifier: string): Promise<Lane> {
    const results = (await this.#views({ tolerateErrors: true })).flatMap(({ lane, view }) => view.ensembles.map(ensemble => ({ lane, ensemble })));
    const owners = results.filter(result => result.ensemble.ensemble_id === identifier);
    if (owners.length > 1) throw new Error("Ensemble ID is ambiguous across host generations");
    const match = owners[0]
      ?? results.filter(result => result.ensemble.name === identifier)
        .sort((a, b) => b.ensemble.created_at.localeCompare(a.ensemble.created_at))[0];
    if (!match) throw new Error(`Unknown ensemble "${identifier}"`);
    return match.lane;
  }

  async #readCatalog(worker: Worker): Promise<{ build: string; tools: unknown[] }> {
    const catalog = await worker.peer.call<{ build: string; tools: Row[] }>("tool_catalog", undefined, 4_000);
    if (typeof catalog.build !== "string" || !Array.isArray(catalog.tools)) throw new Error("Candidate did not provide a tool catalog");
    const routerTools = new Map(catalogJson(TOOL_CATALOG.filter(tool => ROUTER_TOOLS.has(tool.name))).map(tool => [tool.name, tool]));
    return {
      build: catalog.build,
      tools: catalog.tools.map(tool => routerTools.get(String(tool.name)) ?? tool)
        .concat([...routerTools.values()].filter(tool => !catalog.tools.some(candidate => candidate.name === tool.name))),
    };
  }

  #unavailable(views: readonly LaneView[]): { unavailable_generations?: string[] } {
    const available = new Set(views.map(entry => entry.lane.id));
    const missing = this.#manifest.lanes.filter(lane => !available.has(lane.id)).map(lane => lane.id);
    return missing.length ? { unavailable_generations: missing } : {};
  }

  #concurrency(views: readonly LaneView[]) {
    const shared = this.state.counts();
    const per_backend: Record<string, unknown> = {};
    const per_model: Record<string, unknown> = {};
    for (const { key, ...pool } of shared.pools) {
      if (key.startsWith("backend:")) per_backend[key.slice(8)] = pool;
      if (key.startsWith("model:")) per_model[key.slice(6)] = pool;
    }
    return { limit: shared.limit, active: shared.active, waiting: shared.waiting,
      scheduled: views.reduce((total, entry) => total + entry.view.concurrency.scheduled, 0), per_backend, per_model };
  }

  async #hello(): Promise<HostHello> {
    const views = await this.#views({ tolerateErrors: true });
    const active = this.#active();
    const worker = this.#workers.get(active.id);
    return {
      protocol: HOST_PROTOCOL, router: GENERATION_PROTOCOL, pid: process.pid, artifact: active.build,
      ...(this.#catalog ? { build: this.#catalog.build } : {}),
      ...(worker?.view.hello.builtAt === undefined ? {} : { builtAt: worker.view.hello.builtAt }),
      clients: this.#clients.size, attached: this.#attached(), ...this.#concurrency(views),
    };
  }

  #status(views: readonly LaneView[]) {
    return {
      mode: "rolling", router_pid: process.pid, protocol: HOST_PROTOCOL, generation_protocol: GENERATION_PROTOCOL,
      active_generation: this.#manifest.active, active_build: this.#active().build,
      active_version: this.#workers.get(this.#manifest.active)?.view.hello.version,
      rollback_build: this.#manifest.previous,
      staging_build: this.#staging,
      last_upgrade_error: this.#lastUpgradeError,
      generations: this.#manifest.lanes.map(lane => {
        const worker = this.#workers.get(lane.id);
        const view = views.find(entry => entry.lane.id === lane.id)?.view;
        return {
          id: lane.id, build: lane.build,
          state: lane.id === this.#manifest.active ? "active" : lane.archived ? "archived" : "draining",
          ...(worker ? { pid: worker.child.pid, running_build: worker.build } : {}),
          ...(view ? { active: view.concurrency.active, waiting: view.concurrency.waiting, scheduled: view.concurrency.scheduled } : {}),
          ...(view?.pendingCodexNotifications ? { pending_codex_notifications: true } : {}),
          error: this.#workerErrors.get(lane.id),
        };
      }),
    };
  }

  async #dashboard(input: Row) {
    const views = await this.#views({ tolerateErrors: true });
    let latest: string | null = null;
    try {
      const update: unknown = JSON.parse(await readFile(join(this.paths.directory, "update.json"), "utf8"));
      const version = this.#workers.get(this.#manifest.active)?.view.hello.version;
      if (record(update) && update.current === version && update.available && typeof update.latest === "string") latest = update.latest;
    } catch { /* optional cache */ }
    return dashboardView({
      agents: views.flatMap(entry => entry.view.agents).sort(newestFirst),
      ensembles: views.flatMap(entry => entry.view.overview)
        .sort((left, right) => String(right.created_at).localeCompare(String(left.created_at))),
      concurrency: this.#concurrency(views),
    }, {
      since: typeof input.since === "string" ? input.since : undefined,
      recent: typeof input.recent === "number" ? input.recent : undefined,
      ensembles: typeof input.ensembles === "number" ? input.ensembles : undefined,
    }, { latest, host: this.#status(views) });
  }

  async #listEnsembles(input: Row) {
    const base = await this.#invoke<Row>(this.#active(), "get_ensemble", {
      max_chars: Math.max(MAX_CONTENT_CHARS, Number(input.max_chars ?? MAX_CONTENT_CHARS)),
      limit: 1,
    }).catch(() => ({}));
    const selected = Array.isArray(input.status) ? new Set(input.status) : undefined;
    const ensembles = (await this.#views({ tolerateErrors: true })).flatMap(entry => entry.view.ensembles)
      .filter(ensemble => !selected || selected.has(ensemble.status))
      .sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, Number(input.limit ?? 20));
    return fitToBudget({ ...base, ensembles }, Number(input.max_chars ?? 4000));
  }

  async #wait(input: Row): Promise<Row> {
    const identifiers = input.agents as string[];
    const views = await this.#views({ tolerateErrors: true });
    const owners = identifiers.map(identifier => this.#ownerFromViews(identifier, views));
    const groups = new Map<string, { lane: Lane; ids: string[]; indexes: number[] }>();
    for (const [index, owner] of owners.entries()) {
      const group = groups.get(owner.lane.id) ?? { lane: owner.lane, ids: [], indexes: [] };
      group.ids.push(owner.id);
      group.indexes.push(index);
      groups.set(owner.lane.id, group);
    }
    type WaitResult = { agents: Row[]; newly_settled: string[]; timed_out: boolean };
    const query = async (timeoutSeconds: number): Promise<WaitResult> => {
      const results = await Promise.all([...groups.values()].map(async group => ({
        group,
        result: await this.#invoke<WaitResult>(group.lane, "wait_for_agents", {
          ...input, agents: group.ids, timeout_seconds: timeoutSeconds,
        }),
      })));
      const agents: Row[] = [];
      const newly: string[] = [];
      for (const { group, result } of results) {
        for (const [index, item] of result.agents.entries()) agents[group.indexes[index]!] = item;
        for (const id of result.newly_settled) newly.push(identifiers[group.indexes[group.ids.indexOf(id)]!]!);
      }
      return { agents, newly_settled: newly, timed_out: results.some(item => item.result.timed_out) };
    };
    if (groups.size === 1) return query(Number(input.timeout_seconds ?? 60));
    const deadline = Date.now() + Number(input.timeout_seconds ?? 60) * 1000;
    // Short non-blocking reads compose the two wait predicates without leaving losing long polls
    // running on workers. Each shard uses its own existing wait/result schema.
    for (;;) {
      const answer = await query(0);
      const fresh = new Set(answer.newly_settled);
      const approvals = answer.agents.some((agent, index) => fresh.has(identifiers[index]!) &&
        (agent.status ?? agent.state) === "needs_approval");
      const ready = approvals || (input.mode === "any" ? fresh.size > 0 :
        answer.agents.every(agent => !WAITING_AGENT.has(String(agent.status ?? agent.state))) &&
        (input.since === undefined || fresh.size > 0));
      if (ready || Date.now() >= deadline) return { ...answer, timed_out: !ready };
      await delay(Math.min(150, deadline - Date.now()));
    }
  }

  async #stopAgents(input: Row) {
    if (Array.isArray(input.agents)) {
      const views = await this.#views({ tolerateErrors: true });
      return Promise.all(input.agents.map(async identifier => {
        try {
          const owner = this.#ownerFromViews(String(identifier), views);
          const [result] = await this.#invoke<Row[]>(owner.lane, "stop_agents", { agents: [owner.id] });
          return result;
        } catch (error) { return { agent_id: identifier, error: String(error) }; }
      }));
    }
    if (typeof input.group_id !== "string") throw new Error("Supply agents or group_id");
    const views = await this.#views({ tolerateErrors: true });
    return (await Promise.all(views.filter(entry => entry.view.agents.some(agent => agent.group_id === input.group_id)
      || entry.view.aliases.some(alias => alias.group === input.group_id))
      .map(entry => this.#invoke<Row[]>(entry.lane, "stop_agents", input)))).flat();
  }

  #upgrade(input: Row): Promise<unknown> {
    if (this.#transition) throw new Error("Another host transition is in progress");
    const requested = input.rollback === true ? this.#manifest.previous : input.build;
    if (input.rollback === true && input.build !== undefined) throw new Error("Supply either build or rollback");
    if (typeof requested !== "string" || !BUILD_ID.test(requested)) {
      throw new Error(input.rollback === true ? "There is no previous build to roll back to" : "Supply a prepared build ID");
    }
    if (requested === this.#active().build) {
      this.#lastUpgradeError = undefined;
      return Promise.resolve({ upgraded: false, active_build: requested });
    }
    this.#staging = requested;
    const upgrade = this.#stage(requested).then(result => {
      this.#lastUpgradeError = undefined;
      return result;
    }, error => {
      // An unknown ID is a rejected request. Keep actual candidate failures visible.
      if (!(error instanceof BuildNotPreparedError)) this.#lastUpgradeError = errorBody(error).message;
      throw error;
    }).finally(() => { this.#staging = undefined; this.#transition = undefined; });
    this.#transition = upgrade;
    return upgrade;
  }

  async #stage(build: string) {
    const prior = this.#active();
    const oldRollback = this.#manifest.previous;
    const lane: Lane = { id: randomBytes(8).toString("hex"), build, archived: false };
    const directory = lanePaths(this.paths, lane.id).directory;
    await mkdir(directory, { mode: 0o700 });
    let candidate: Worker | undefined;
    let committed = false;
    try {
      durableJson(join(directory, "staging.json"), { lane: lane.id });
      candidate = await this.#launch(lane, build, true);
      for (const existing of this.#manifest.lanes) await candidate.peer.call("@validate_lane", existing.id, 8_000);
      const catalog = await this.#readCatalog(candidate);
      await candidate.peer.call("@activate", undefined, 4_000);
      if (!candidate.child.connected || this.#shuttingDown) throw new Error("Candidate exited or the router is closing");
      // Durable commit and in-memory publication are synchronous. New calls pick either the old
      // active lane or the new one, while calls already dispatched retain their owner.
      const next: GenerationManifest = {
        ...this.#manifest, active: lane.id, previous: prior.build, lanes: [...this.#manifest.lanes, lane],
      };
      durableJson(manifestPath(this.paths), next);
      this.#workers.set(lane.id, candidate);
      this.#manifest = next;
      this.#catalog = catalog;
      // The previously active lane can now recover with the selected build if its own failed.
      if (!this.#workers.has(prior.id)) this.#retryAfter.delete(prior.id);
      committed = true;
      if (oldRollback) void this.#prune(oldRollback).catch(() => undefined);
      this.#announceBuild(lane, candidate, catalog.build);
      this.#checkUpdates();
      void rm(join(directory, "staging.json"), { force: true }).catch(() => undefined);
      return { upgraded: true, active_build: build, active_generation: lane.id,
        previous_build: prior.build, previous_generation: prior.id, router_pid: process.pid };
    } finally {
      if (!committed) {
        if (candidate) await this.#stopWorker(candidate);
        await rm(directory, { recursive: true, force: true });
      }
    }
  }

  #announceBuild(lane: Lane, worker: Worker, build: string): void {
    const hello = { protocol: HOST_PROTOCOL, router: GENERATION_PROTOCOL, pid: process.pid, artifact: lane.build,
      build, builtAt: worker.view.hello.builtAt };
    for (const { socket, token } of this.#clients) {
      if (token !== undefined) void sendSocketMessage(socket, { event: "host_changed", data: hello });
    }
  }

  async #maintain(): Promise<void> {
    if (this.#shuttingDown || this.#transition) return;
    for (const lane of this.#manifest.lanes) {
      if ((!lane.archived || !this.#archive.has(lane.id)) && !this.#workers.has(lane.id)
          && !this.#starting.has(lane.id) && !this.#retiring.has(lane.id)) {
        void this.#worker(lane).catch(() => undefined);
      }
    }
    const views = await this.#views({ tolerateErrors: true });
    if (this.#shuttingDown || this.#transition) return;
    // A draining worker can retire after a failed send. Retry its archived queue even
    // when the consumer stayed connected across the cutover.
    if (this.#attached() > 0 && views.some(entry => entry.view.pendingNotifications)) {
      await this.#flushNotifications();
    }
    if (this.#shuttingDown || this.#transition) return;
    for (const { lane, view } of views) {
      if (lane.id === this.#manifest.active || view.busy || (view.pendingNotifications && this.#attached() > 0)) continue;
      const worker = this.#workers.get(lane.id);
      if (!worker || worker.inFlight > 0 || worker.retiring) continue;
      worker.retiring = this.#retire(worker);
      this.#retiring.set(lane.id, worker.retiring);
      await worker.retiring;
    }
    if (this.#clients.size === 0 && Date.now() - this.#lastClientAt > 60_000 &&
        views.length === this.#manifest.lanes.length && views.every(entry => !entry.view.busy)) {
      await this.#requestRestart(true);
      void this.close().catch(() => { process.exitCode = 1; });
    }
  }

  async #retire(worker: Worker): Promise<void> {
    try {
      const view = await worker.peer.call<WorkerView | undefined>("@retire", undefined, 20_000);
      if (!view) return;
      if (await this.#waitForWorker(worker.child, worker.exited) !== 0) return;
      durableJson(this.#archivePath(worker.lane), view);
      const next = { ...this.#manifest, lanes: this.#manifest.lanes.map(item =>
        item.id === worker.lane ? { ...item, archived: true } : item) };
      durableJson(manifestPath(this.paths), next);
      this.#manifest = next;
      this.#archive.set(worker.lane, view);
      await this.#prune(worker.build);
    } finally { delete worker.retiring; this.#retiring.delete(worker.lane); }
  }

  async #prune(build: string): Promise<void> {
    if (this.#openingBuilds.has(build) || this.#staging === build || this.#manifest.previous === build || this.#manifest.lanes.some(lane => !lane.archived && lane.build === build)
        || [...this.#workers.values()].some(worker => worker.build === build)) return;
    await rm(join(buildsDirectory(this.cwd), build), { recursive: true, force: true });
  }

  #requestRestart(force: boolean): Promise<unknown> {
    if (this.#transition || this.#shuttingDown) throw new Error("Another host transition is in progress");
    if (!force && this.#clients.size > 1) throw new Error("Other sessions are connected; pass force to restart");
    this.#shuttingDown = true;
    const prepare = (async () => {
      const paused: Worker[] = [];
      try {
        await Promise.allSettled(this.#retiring.values());
        const views = await this.#views();
        if (this.state.counts().active > 0 || this.state.counts().waiting > 0 || views.some(entry => entry.view.live)) {
          throw new Error("subagent-mcp host still has running agents and will not restart");
        }
        for (const worker of this.#workers.values()) {
          if (worker.inFlight > 0 || !await worker.peer.call<boolean>("@pause_schedules", undefined, 4_000)) {
            throw new Error("subagent-mcp host still has running agents or requests and will not restart");
          }
          paused.push(worker);
        }
        return { shuttingDown: true };
      } catch (error) {
        await Promise.allSettled(paused.map(worker => worker.peer.call("@resume_schedules", undefined, 4_000)));
        this.#shuttingDown = false;
        throw error;
      }
    })().finally(() => { this.#transition = undefined; });
    this.#transition = prepare;
    return prepare;
  }

  async #stopWorker(worker: Worker): Promise<void> {
    await worker.peer.call("@shutdown", undefined, 18_000).catch(() => {
      if (worker.child.connected) worker.child.disconnect();
    });
    await this.#waitForWorker(worker.child, worker.exited);
  }

  close(): Promise<void> {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  async #close(): Promise<void> {
    this.#shuttingDown = true;
    clearInterval(this.#maintenance);
    clearInterval(this.#updateTimer);
    await Promise.allSettled([this.#transition, this.#maintenanceRun, ...this.#starting.values()]);
    await Promise.all([...this.#workers.values()].map(worker => this.#stopWorker(worker)));
    for (const client of this.#clients) client.socket.destroy();
    // net.Server.close unlinks the socket pathname even if another server now owns it.
    if (this.#server?.listening && await ownsHostPaths(this.paths, process.pid)) {
      await new Promise<void>(resolve => this.#server!.close(() => resolve()));
    } else {
      this.#server?.unref();
    }
    this.state.close();
    await releaseHostSocket(this.paths);
  }
}
