import { BuildNotPreparedError } from "./host-builds.js";
import { buildDashboard } from "./dashboard.js";
import { deliverCodexPing } from "./codex-notify.js";
import { catalogJson, TOOL_CATALOG, validateToolInput } from "./tool-catalog.js";
import { spawn } from "node:child_process";
import { createHash, randomBytes, createHmac } from "node:crypto";
import { constants, closeSync, openSync, readdirSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";

import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { AdapterRegistry } from "./adapters/adapter.js";
import { AntigravityAdapter } from "./adapters/antigravity/adapter.js";
import { ClaudeAdapter } from "./adapters/claude/adapter.js";
import { CodexAdapter } from "./adapters/codex/adapter.js";
import { CursorAdapter } from "./adapters/cursor/adapter.js";
import { CopilotAdapter } from "./adapters/copilot/adapter.js";
import { VibeAdapter } from "./adapters/vibe/adapter.js";
import { OpenCodeAdapter } from "./adapters/opencode/adapter.js";
import { LiveConfig } from "./config/live.js";
import {
  MODELS_FILE_CHECKED_ENV,
  MODELS_FILE_ENV,
  parseModelsFileChecked,
  resolveModelsFile,
} from "./config/models-file.js";
import { isBackend } from "./core/types.js";
import type { EventReadOptions } from "./events/buffer.js";
import type { NormalizedEventType } from "./events/schema.js";
import type { ListAgentsInput, AgentSnapshot, SendMessageInput, SpawnAgentInput, Supervisor } from "./supervisor.js";
import { Supervisor as SupervisorClass } from "./supervisor.js";
import { EnsembleManager } from "./ensemble/manager.js";
import { RoutingHistory } from "./routing/history.js";
import { assertPrivateFile, projectKey, projectState, privateDirectory, readPrivateFile } from "./storage/private.js";
import { z } from "zod";
import { checkForUpdate, currentVersion } from "./update-check.js";
import { UsageLedger } from "./usage.js";
import { durableJson, lanePaths, missing } from "./generation-layout.js";
import type { WorkerView } from "./generation-wire.js";
import type { SharedSupervisorState } from "./supervisor.js";

export const HOST_PROTOCOL = 3;

/** A fingerprint of compiled code: a hash of the `.js` files, and when the newest of them was written. */
export interface BuildInfo {
  readonly build: string;
  /** Newest file mtime (ms). Orders builds, so a proxy never replaces a host with older code. */
  readonly builtAt: number;
}

const BUILD_DIRECTORY = dirname(fileURLToPath(import.meta.url));

/**
 * The build this process loaded, taken at import time so a later rebuild on disk does not change
 * it. A proxy that finds an idle host on an older build, with no other session attached, replaces
 * it, so rebuilding and reconnecting picks up new code.
 */
const LOADED_BUILD = readBuild(BUILD_DIRECTORY);

function readBuild(directory: string): BuildInfo {
  const hash = createHash("sha256");
  let builtAt = 0;
  try {
    const files = readdirSync(directory, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".js"))
      .sort();
    for (const file of files) {
      const path = join(directory, file);
      hash.update(file).update("\0").update(readFileSync(path)).update("\0");
      builtAt = Math.max(builtAt, statSync(path).mtimeMs);
    }
  } catch {
    return { build: "unknown", builtAt: 0 };
  }
  return { build: hash.digest("hex").slice(0, 16), builtAt: Math.floor(builtAt) };
}

/** This process's build. `SUBAGENT_MCP_BUILD_ID` / `SUBAGENT_MCP_BUILD_TIME` override it (tests). */
export function buildInfo(): BuildInfo {
  const time = Number(process.env.SUBAGENT_MCP_BUILD_TIME);
  return {
    build: process.env.SUBAGENT_MCP_BUILD_ID ?? LOADED_BUILD.build,
    builtAt: Number.isFinite(time) && process.env.SUBAGENT_MCP_BUILD_TIME !== undefined ? time : LOADED_BUILD.builtAt,
  };
}

/** The build currently on disk, which differs from `buildInfo()` after a rebuild. */
export function diskBuildInfo(): BuildInfo {
  return process.env.SUBAGENT_MCP_DISK_BUILD_ID !== undefined
    ? { build: process.env.SUBAGENT_MCP_DISK_BUILD_ID, builtAt: Number(process.env.SUBAGENT_MCP_BUILD_TIME ?? 0) }
    : readBuild(BUILD_DIRECTORY);
}

export interface HostHello {
  readonly protocol?: number;
  readonly router?: number;
  readonly artifact?: string;
  readonly version?: string;
  readonly pid?: number;
  readonly build?: string;
  readonly builtAt?: number;
  /** Connected clients, including the one asking. */
  readonly clients?: number;
  /** Connected clients that completed the explicit attach_session handshake. */
  readonly attached?: number;
  readonly active?: number;
  readonly waiting?: number;
  /** Queued tasks with a future start_at; they are preserved across a replacement host. */
  readonly scheduled?: number;
}

export type HostDisposition = "keep" | "newer" | "stale" | "replace" | "refuse";

/**
 * What a connecting proxy does with a host:
 * - `keep`: same build.
 * - `newer`: the host runs newer code than this proxy; keep it (never downgrade) and reconnect the proxy.
 * - `replace`: the host runs older code (or predates build reporting), is idle, and no other session uses it.
 * - `stale`: older code, but agents are running or waiting, or another session is attached; keep it for now.
 * - `refuse`/`replace` on a protocol mismatch, by whether agents are running.
 */
export function hostDisposition(hello: HostHello, local: BuildInfo): HostDisposition {
  // Scheduled/queued tasks are persisted and re-armed by the replacement, so they do not count as busy.
  const busy = (hello.active ?? 0) > 0 || (hello.waiting ?? 0) > 0;
  if (hello.router !== undefined && hello.protocol === HOST_PROTOCOL) return "keep";
  if (hello.protocol !== HOST_PROTOCOL) return busy ? "refuse" : "replace";
  if (hello.build === local.build) return "keep";
  if (typeof hello.builtAt === "number" && hello.builtAt > local.builtAt) return "newer";
  const otherClients = Math.max(0, (hello.clients ?? 1) - 1);
  return busy || otherClients > 0 ? "stale" : "replace";
}

const IDLE_EXIT_MS = 60_000;
/** After a failed first connection, how long a tool call waits before trying the host again. */
const RECONNECT_RETRY_MS = 30_000;
const CONNECT_WAIT_MS = 25_000;
const RECORDED_HOST_WAIT_MS = 2_000;
/** Bound on re-flushing pings that were enqueued while an attach_session was already flushing. */
const ATTACH_FLUSH_ROUNDS = 5;
/** Bound on one socket write to a ping consumer; a peer that stops reading is dropped. */
export const SEND_TIMEOUT_MS = 5_000;
/** Bound on waiting for in-flight completion notifiers before the host exits. */
export const NOTIFIER_DRAIN_TIMEOUT_MS = 3_000;
/** Delay before retrying pings still queued when a bounded attach flush ends. */
export const ATTACH_REDELIVER_DELAY_MS = 1_000;
/** How long the notifier set must stay empty before shutdown trusts it is drained. */
export const NOTIFIER_SETTLE_MS = 50;

/** The part of a net.Socket this module needs, so a stalled peer can be tested without a real socket. */
export interface WritablePeer {
  readonly destroyed: boolean;
  readonly writable: boolean;
  write(data: string, callback?: (error?: Error | null) => void): boolean;
  destroy(): unknown;
}

/**
 * Write one newline-delimited message, resolving false if the peer stalls past the timeout (then
 * destroying it). A peer that stops reading would otherwise never complete the write callback.
 */
export function sendSocketMessage(
  socket: WritablePeer,
  message: Readonly<Record<string, unknown>>,
  timeoutMs = SEND_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    if (socket.destroyed || !socket.writable) {
      resolve(false);
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    let settled = false;
    const finish = (delivered: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(delivered);
    };
    timer = setTimeout(() => {
      finish(false);
      socket.destroy();
    }, timeoutMs);
    timer.unref();
    try {
      socket.write(`${JSON.stringify(message)}\n`, (error?: Error | null) => finish(error === undefined || error === null));
    } catch {
      finish(false);
    }
  });
}

/** True while the host must stay up: live agents, capacity waiters, or queued/scheduled tasks. */
export function hasLiveWork(
  supervisor: Pick<Supervisor, "concurrency" | "listAgents" | "hasPendingWork">,
): boolean {
  const { active, waiting } = supervisor.concurrency();
  if (active > 0 || waiting > 0 || supervisor.hasPendingWork()) return true;
  return supervisor.listAgents().some((agent) => {
    const state = agent["state"];
    return state === "running" || state === "starting" || state === "needs_approval";
  });
}

export interface HostPaths {
  readonly socketPath: string;
  readonly directory: string;
  readonly pidPath: string;
  readonly snapshotPath: string;
  readonly usagePath: string;
  readonly lockPath: string;
  readonly logPath: string;
}

export function hostPaths(cwd: string): HostPaths {
  const directory = projectState(cwd);
  const hash = projectKey(cwd);
  return {
    socketPath: join("/tmp", `subagent-mcp-${process.getuid!()}`, `${hash}.sock`),
    directory,
    pidPath: join(directory, "host.json"),
    snapshotPath: join(directory, "sessions.json"),
    usagePath: join(directory, "usage.json"),
    lockPath: join(directory, "host.lock"),
    logPath: join(directory, "host.log"),
  };
}

export type HostRole = "owner" | "observe" | "approve" | "delegate";
const observation = new Set(["hello", "tool_catalog", "list_agents", "get_dashboard", "get_agent_events",
  "get_agent_result", "get_agent_diff", "host_status", "get_ensemble", "wait_for_agents", "list_models", "list_agent_configs"]);

export function roleKey(secret: string, role: HostRole): string {
  return createHmac("sha256", secret).update(role).digest("hex");
}

export async function hostCredential(socketPath: string, role: HostRole): Promise<string> {
  return roleKey(await readFile(socketPath + ".key", "utf8"), role);
}

export function permits(role: HostRole, method: string): boolean {
  if (role === "owner" || observation.has(method)) return true;
  if (role === "approve") return method === "resolve_approval";
  return role === "delegate" && ["spawn_agent", "send_message", "start_ensemble",
    "codex_spawn_agent", "codex_send_message", "codex_start_ensemble"].includes(method);
}

/** Scan each chunk once. Only join fragments when a complete JSON line arrives. */
export class SocketLines {
  readonly #parts: string[] = [];

  *push(chunk: string): Iterable<string> {
    let start = 0;
    for (let end = chunk.indexOf("\n"); end >= 0; end = chunk.indexOf("\n", start)) {
      this.#parts.push(chunk.slice(start, end));
      const line = this.#parts.join("");
      this.#parts.length = 0;
      start = end + 1;
      if (line.trim()) yield line;
    }
    if (start < chunk.length) this.#parts.push(chunk.slice(start));
  }
}

export interface RunningHost {
  /** Broadcast a ping to attached sessions; resolves with how many sockets the write completed on. */
  notify(message: Readonly<Record<string, unknown>>): Promise<number>;
  /** Retry pings still queued (for example after a bounded attach flush) to attached sessions. */
  redeliverQueued(): Promise<void>;
  close(): Promise<void>;
  /** Raw socket count, including probes and CLI clients that never attached. */
  readonly clients: number;
  /** Sockets that completed the explicit `attach_session` handshake. */
  readonly attached: number;
}

export async function serveHost(options: {
  readonly socketPath: string;
  readonly supervisor: Supervisor;
  readonly ensembles?: EnsembleManager;
  /** The models.yaml this host loaded: list_models reports it so the panel edits the same file. */
  readonly modelsFile?: string;
  readonly onClients?: (count: number) => void;
  readonly onShutdown?: () => void;
  /** Set once the host begins shutting down; no further mutating RPCs are accepted. */
  readonly shuttingDown?: () => boolean;
  /** Bound on one ping write, exposed so tests can exercise a stalled peer quickly. */
  readonly sendTimeoutMs?: number;
  /** Worker socket accepts only live delegation credentials. The coordinator uses fork IPC. */
  readonly childrenOnly?: boolean;
}): Promise<RunningHost> {
  if (dirname(options.socketPath) !== join("/tmp", `subagent-mcp-${process.getuid!()}`)) {
    throw new Error("Use hostPaths(cwd).socketPath for the private host socket");
  }
  await privateDirectory(dirname(options.socketPath));
  options.supervisor.setHostSocket(options.socketPath);
  const secret = randomBytes(32).toString("hex");
  const roles = new Map(options.childrenOnly ? [] : (["owner", "observe", "approve", "delegate"] as const).map(role => [roleKey(secret, role), role]));
  const sockets = new Set<Socket>();
  const attached = new Set<Socket>();
  let shuttingDown = false;
  const send = (socket: WritablePeer, message: Readonly<Record<string, unknown>>) =>
    sendSocketMessage(socket, message, options.sendTimeoutMs);
  const broadcast = async (message: Readonly<Record<string, unknown>>): Promise<number> => {
    const targets = [...attached].filter((socket) => !socket.destroyed && socket.writable);
    let timedOut = false;
    const results = await Promise.all(targets.map(async (socket) => {
      const delivered = await send(socket, message);
      if (!delivered && socket.destroyed) {
        // The peer stopped reading and sendSocketMessage destroyed it. Do not keep counting it as
        // an attached consumer; the ping must be delivered to it later instead of being lost.
        attached.delete(socket);
        timedOut = true;
      }
      return delivered;
    }));
    const delivered = results.filter((result) => result).length;
    if (timedOut && delivered > 0 && message["event"] === "detached" && isRecord(message["data"])) {
      // At least one other session received it, so the caller would otherwise treat it as fully
      // delivered. Requeue it for the dropped session's next attach. When nobody received it,
      // runHost's `delivered === 0` path enqueues it once instead.
      await options.supervisor.enqueueUndeliveredPing(message["data"]).catch(() => undefined);
    }
    return delivered;
  };
  let redeliverTimer: NodeJS.Timeout | undefined;
  const redeliverQueued = async (): Promise<void> => {
    if (!options.supervisor.hasUndeliveredClaudePings()) return;
    for (const socket of [...attached]) {
      if (socket.destroyed || !socket.writable) {
        attached.delete(socket);
        continue;
      }
      try {
        await options.supervisor.flushUndeliveredPings((result) => typeof result["codex_thread"] === "string" ? false : send(socket, { event: "detached", data: result }));
      } catch {
        continue;
      }
      if (!options.supervisor.hasUndeliveredClaudePings()) return;
    }
  };
  const scheduleRedeliver = (): void => {
    if (redeliverTimer !== undefined) return;
    redeliverTimer = setTimeout(() => {
      redeliverTimer = undefined;
      void redeliverQueued().catch(() => undefined);
    }, ATTACH_REDELIVER_DELAY_MS);
    redeliverTimer.unref();
  };
  const attach = async (socket: Socket): Promise<Readonly<Record<string, unknown>>> => {
    // Register before flushing so a ping that settles during the flush broadcasts to this socket
    // instead of finding no consumer and being queued behind the copy that flush already took.
    attached.add(socket);
    let delivered = 0;
    try {
      for (let attempt = 0; attempt < ATTACH_FLUSH_ROUNDS; attempt += 1) {
        delivered += await options.supervisor.flushUndeliveredPings((result) => typeof result["codex_thread"] === "string" ? false : send(socket, { event: "detached", data: result }));
        if (socket.destroyed || !socket.writable) {
          attached.delete(socket);
          return { attached: false, delivered, attached_sessions: attached.size };
        }
        // A settle may have enqueued a ping after this flush copied the queue; drain that too.
        if (!options.supervisor.hasUndeliveredClaudePings()) break;
      }
    } catch (error) {
      attached.delete(socket);
      throw error;
    }
    // The bounded rounds can end with the queue still non-empty (writes failing while the socket
    // stays writable, or notifiers adding pings across rounds). Retry once shortly after attach.
    if (options.supervisor.hasUndeliveredClaudePings() && attached.has(socket)) scheduleRedeliver();
    return { attached: true, delivered, attached_sessions: attached.size };
  };
  const server: Server = createServer((socket) => {
    let boundToken: string | undefined;
    sockets.add(socket);
    options.onClients?.(sockets.size);
    const buffer = new SocketLines();
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      for (const line of buffer.push(chunk)) {
        void handleLine(socket, line, options.supervisor, () => {
          if (shuttingDown) return;
          shuttingDown = true;
          options.onShutdown?.();
        }, {
          authorize: (token, method, params) => {
            if (typeof token !== "string" || (boundToken && token !== boundToken)) return false;
            const role = roles.get(token);
            if (role ? !permits(role, method) : !options.supervisor.childAccess(token, method, params)) return false;
            boundToken = token;
            return true;
          },
          parentId: () => boundToken && !roles.has(boundToken) ? options.supervisor.parentForToken(boundToken) : undefined,
          clients: () => sockets.size,
          attached: () => attached.size,
          attach: () => attach(socket),
          shuttingDown: () => shuttingDown || options.shuttingDown?.() === true,
          ...(options.ensembles === undefined ? {} : { ensembles: options.ensembles }),
          ...(options.modelsFile === undefined ? {} : { modelsFile: options.modelsFile }),
        });
      }
    });
    const drop = (): void => {
      sockets.delete(socket);
      attached.delete(socket);
      options.onClients?.(sockets.size);
    };
    socket.on("close", drop);
    socket.on("error", drop);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  try {
    await chmod(options.socketPath, 0o600);
    if (!options.childrenOnly) await publishHostKey(options.socketPath, secret);
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    get clients() {
      return sockets.size;
    },
    get attached() {
      return attached.size;
    },
    notify(message) {
      return broadcast(message);
    },
    redeliverQueued,
    close() {
      if (redeliverTimer !== undefined) {
        clearTimeout(redeliverTimer);
        redeliverTimer = undefined;
      }
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      attached.clear();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export async function publishHostKey(socketPath: string, secret: string): Promise<void> {
  const keyPath = socketPath + ".key";
  const temporary = keyPath + "." + process.pid;
  await writeFile(temporary, secret, { mode: 0o600, flag: "wx" });
  await rename(temporary, keyPath);
}

/** Attach to the project host, starting one if this working directory does not already have one. */
export async function connectHost(options: {
  readonly cwd: string;
  readonly observeOnly?: boolean;
  readonly agentsDirectory: string;
  readonly fallbackAgentsDirectory?: string;
  readonly modelsFile: string;
  readonly modelsFileChecked?: readonly string[];
  readonly scriptPath: string;
}): Promise<HostClient> {
  const paths = hostPaths(options.cwd);
  if (process.env.SUBAGENT_MCP_DEPTH) {
    const { SUBAGENT_MCP_PARENT_SOCKET: socket, SUBAGENT_MCP_CHILD_TOKEN: token } = process.env;
    if (!socket || !token) throw new Error("Nested client requires an authenticated delegation parent");
    return HostClient.connect(socket, 5000, "delegate", token);
  }
  if (options.observeOnly) return HostClient.connect(paths.socketPath, 1000, "observe");
  await privateDirectory(paths.directory);
  await privateDirectory(dirname(paths.socketPath));
  const existing = await connectCompatibleHost(paths.socketPath);
  if (existing.client !== undefined) {
    if (existing.pid !== undefined) await refreshLockForOwner(paths.lockPath, existing.pid);
    return existing.client;
  }
  if (existing.stoppedPid !== undefined) {
    await waitForExit(existing.stoppedPid, RECORDED_HOST_WAIT_MS);
  }

  if (await socketIsListening(join(tmpdir(), `subagent-mcp-${projectKey(options.cwd).slice(0, 16)}.sock`))) {
    throw new Error("An unauthenticated protocol 2 host still owns work. Let it drain and stop it using its original client before reconnecting.");
  }
  const owner = await liveHostOwner(paths);
  if (owner !== undefined) {
    const deadline = Date.now() + RECORDED_HOST_WAIT_MS;
    while (Date.now() < deadline && isAlive(owner.pid)) {
      const retry = await connectCompatibleHost(paths.socketPath);
      if (retry.client !== undefined) {
        if (retry.pid !== undefined) await refreshLockForOwner(paths.lockPath, retry.pid);
        return retry.client;
      }
      if (retry.stoppedPid !== undefined) {
        await waitForExit(retry.stoppedPid, RECORDED_HOST_WAIT_MS);
        break;
      }
      await delay(50);
    }
    if (isAlive(owner.pid)) {
      throw new Error(
        `subagent-mcp host pid ${owner.pid} recorded in ${owner.source} is still running, but its socket ` +
          `at ${paths.socketPath} is unreachable. Refusing to start a duplicate; stop pid ${owner.pid}, ` +
          "using its original client after its work drains, then reconnect subagent-mcp.",
      );
    }
  }
  if (await socketIsListening(paths.socketPath) && await probeHost(paths.socketPath).then(probe => probe.state === "occupied")) {
    throw new Error("The host socket is occupied without authenticated protocol 3. Let the legacy host drain and stop it using its original client before reconnecting.");
  }
  await startDaemon(options, paths);
  return waitForHost(paths);
}

const RESTART_EXIT_WAIT_MS = 22_000;
/** Bounded retry backoff for the attach_session handshake. */
const ATTACH_RETRY_DELAYS_MS = [250, 500, 1_000, 2_000] as const;

/**
 * The proxy's connection to its project host, and the one place that replaces it. Owns the client
 * so a failed restart never leaves tool calls on a closed connection.
 */
export class HostSession {
  #client: HostClient | undefined;
  #error: Error | undefined;
  #wantsAttach = false;
  #attached = false;
  #attachInFlight: Promise<unknown> | undefined;
  #attachFailureLogged = false;
  readonly #detached: ((data: Readonly<Record<string, unknown>>) => void)[] = [];
  readonly #ensemble: ((data: Readonly<Record<string, unknown>>) => void)[] = [];
  /** Front-end listeners run on every (re)connection; not to be confused with `#attached` (ping-consumer state). */
  readonly #onConnect: (() => void)[] = [];
  /** One reconnect at a time: concurrent calls after a drop share it instead of each opening a socket. */
  #reconnecting: Promise<void> | undefined;
  #lastAttempt = 0;

  constructor(readonly options: Parameters<typeof connectHost>[0]) {}

  /** Called after reconnecting or when the router announces a new catalog identity. */
  onAttach(listener: () => void): void {
    this.#onConnect.push(listener);
  }

  /** The connected host's build id, if it reported one. */
  hostBuild(): string | undefined {
    return this.#client?.host?.artifact ?? this.#client?.host?.build;
  }

  #reconnect(): Promise<void> {
    this.#reconnecting ??= (async () => {
      this.#lastAttempt = Date.now();
      try {
        this.#attach(await connectHost(this.options));
      } catch (error) {
        this.#fail(error);
      } finally {
        this.#reconnecting = undefined;
      }
    })();
    return this.#reconnecting;
  }

  async connect(): Promise<void> {
    this.#lastAttempt = Date.now();
    try {
      this.#attach(await connectHost(this.options));
    } catch (error) {
      // Startup failures used to reach stderr (visible in Claude Code's MCP log); keep that.
      process.stderr.write(`subagent-mcp: ${error instanceof Error ? error.message : String(error)}\n`);
      this.#fail(error);
    }
  }

  /**
   * Register this proxy as a ping consumer. Called only after the MCP initialize handshake, and
   * only for Claude Code; a later reconnect/restart re-attaches automatically.
   */
  async attachSession(): Promise<unknown> {
    this.#wantsAttach = true;
    const client = this.#client;
    if (client === undefined) {
      throw this.#error ?? new Error("subagent-mcp host is not connected. Ask the user to run `/mcp` and then reconnect subagent-mcp.");
    }
    return this.#startAttach(client);
  }

  onDetached(listener: (data: Readonly<Record<string, unknown>>) => void): void {
    this.#detached.push(listener);
    this.#client?.onDetached(listener);
  }

  /** A background ensemble finalized (one consolidated event per ensemble). */
  onEnsemble(listener: (data: Readonly<Record<string, unknown>>) => void): void {
    this.#ensemble.push(listener);
    this.#client?.onEnsemble(listener);
  }

  async call(method: string, params?: unknown, timeoutMs = 0): Promise<unknown> {
    // Another session's restart_host (or a crash) closes the socket; connect to the host that is up now
    // instead of failing every call until the user reconnects with /mcp.
    // A first connection that failed is tried again too, at most every RECONNECT_RETRY_MS.
    const lost = this.#client?.closed === true;
    const neverUp = this.#client === undefined && Date.now() - this.#lastAttempt >= RECONNECT_RETRY_MS;
    if (lost || neverUp) await this.#reconnect();
    const client = this.#client;
    if (client === undefined) {
      throw this.#error ?? new Error("subagent-mcp host is not connected. Ask the user to run `/mcp` and then reconnect subagent-mcp.");
    }
    let result: unknown;
    try {
      result = await client.call(method, params, timeoutMs);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("Unknown host method")) throw error;
      if (method === "host_status") return { mode: "legacy", ...await client.call("hello", undefined, 2_000) as HostHello };
      if (method === "upgrade_host") throw new Error("This host predates rolling upgrades. Use restart_host after its running work finishes to install the router.");
      throw error;
    }
    if (method === "hello" && isRecord(result) && result["attached"] === 0) this.#attached = false;
    // A failed attach must not strand this connection for good: retry after the next successful call.
    if (this.#wantsAttach && !this.#attached && this.#attachInFlight === undefined) {
      void this.#startAttach(client).catch(() => undefined);
    }
    return result;
  }

  /** The connected host runs a newer build than this proxy. */
  hostIsNewer(): boolean {
    const host = this.#client?.host;
    const local = buildInfo();
    return host !== undefined && host.build !== local.build && typeof host.builtAt === "number" && host.builtAt > local.builtAt;
  }

  /** Why the connected host's code differs from this proxy's, if it does. */
  warning(): string | undefined {
    const host = this.#client?.host;
    const local = buildInfo();
    if (host?.router !== undefined || host === undefined || host.build === local.build) return undefined;
    if (typeof host.builtAt === "number" && host.builtAt > local.builtAt) {
      return "The subagent-mcp host runs newer code than this MCP connection. Ask the user to run `/mcp` and " +
        "reconnect subagent-mcp to load updated tool definitions.";
    }
    return "The subagent-mcp host runs an older build than this MCP connection, because agents were running or " +
      "another session was attached when it connected. Once agents finish and other sessions disconnect, call " +
      "restart_host to load the new code.";
  }

  /**
   * Replace the host with one running the code on disk. Refused while agents run or wait (always),
   * and, unless `force`, when the host already runs the code on disk or other sessions are attached
   * (replacing it would drop their connections).
   */
  async restart(force = false): Promise<Readonly<Record<string, unknown>>> {
    const client = this.#client;
    const hello = client === undefined ? undefined : await client.call("hello", undefined, 2_000).catch(() => undefined) as HostHello | undefined;
    if (hello !== undefined && client !== undefined) {
      if ((hello.active ?? 0) > 0 || (hello.waiting ?? 0) > 0) {
        throw new Error("subagent-mcp host still has running agents and will not restart; wait for them to finish.");
      }
      if (!force && hello.build === diskBuildInfo().build) {
        throw new Error("The subagent-mcp host already runs the code on disk; there is nothing to reload. Pass force: true to restart anyway.");
      }
      const others = Math.max(0, (hello.clients ?? 1) - 1);
      if (!force && others > 0) {
        throw new Error(
          `${others} other session(s) are connected to this subagent-mcp host; restarting would disconnect them. ` +
            "Ask the user, then pass force: true to restart anyway.",
        );
      }
      await client.call("shutdown", hello.router === undefined ? undefined : { force }, 8_000);
      client.close();
      this.#client = undefined;
      const pid = positiveInteger(hello.pid);
      if (pid !== undefined) await waitForExit(pid, RESTART_EXIT_WAIT_MS);
    }
    try {
      this.#attach(await connectHost(this.options));
    } catch (error) {
      this.#fail(error);
      throw this.#error;
    }
    const next = this.#client!.host;
    const scheduled = hello?.scheduled ?? 0;
    return {
      restarted: true,
      ...(hello?.pid === undefined ? {} : { previous_pid: hello.pid }),
      pid: next?.pid,
      build: next?.build,
      build_changed: hello?.build !== next?.build,
      scheduled_tasks_preserved: scheduled,
      ...(scheduled === 0 ? {} : {
        note: `${scheduled} scheduled task(s) were preserved; the replacement host re-armed their timers.`,
      }),
      ...(this.warning() === undefined ? {} : { host_warning: this.warning() }),
    };
  }

  close(): void {
    this.#client?.close();
  }

  #attach(client: HostClient): void {
    // A replaced client must not keep delivering events (or count as another session at the host).
    if (this.#client !== undefined && this.#client !== client) this.#client.close();
    this.#client = client;
    this.#error = undefined;
    this.#attached = false;
    this.#attachInFlight = undefined;
    for (const listener of this.#detached) client.onDetached(listener);
    for (const listener of this.#ensemble) client.onEnsemble(listener);
    client.onHostChanged(() => {
      if (client !== this.#client) return;
      for (const listener of this.#onConnect) listener();
    });
    // #18's listeners (refresh the served catalog after a reconnect/restart) ...
    for (const listener of this.#onConnect) listener();
    // ... and main's ping-consumer re-attach, which retries on this new connection.
    if (this.#wantsAttach) {
      // The replacement host restored queued pings; consume them on this connection too.
      void this.#startAttach(client).catch(() => undefined);
    }
  }

  #startAttach(client: HostClient): Promise<unknown> {
    if (this.#attachInFlight !== undefined) return this.#attachInFlight;
    const run = this.#attachWithRetry(client);
    const tracked = run.then(
      (result) => {
        if (this.#attachInFlight === tracked) this.#attachInFlight = undefined;
        return result;
      },
      (error: unknown) => {
        if (this.#attachInFlight === tracked) this.#attachInFlight = undefined;
        throw error;
      },
    );
    this.#attachInFlight = tracked;
    return tracked;
  }

  async #attachWithRetry(client: HostClient): Promise<unknown> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= ATTACH_RETRY_DELAYS_MS.length; attempt += 1) {
      if (this.#client !== client) throw new Error("subagent-mcp host connection changed before attach");
      try {
        const result = await client.call("attach_session", { acknowledge: this.#detached.length > 0 && this.#ensemble.length > 0 }, 5_000);
        if (this.#client !== client) throw new Error("subagent-mcp host connection changed before attach");
        this.#attached = true;
        this.#attachFailureLogged = false;
        return result;
      } catch (error) {
        lastError = error;
        const wait = ATTACH_RETRY_DELAYS_MS[attempt];
        if (wait === undefined) break;
        await delay(wait);
      }
    }
    this.#attached = false;
    if (!this.#attachFailureLogged) {
      this.#attachFailureLogged = true;
      process.stderr.write(
        `subagent-mcp: attach_session failed after ${ATTACH_RETRY_DELAYS_MS.length + 1} attempts: ` +
          `${lastError instanceof Error ? lastError.message : String(lastError)}\n`,
      );
    }
    throw lastError;
  }

  #fail(error: unknown): void {
    this.#client = undefined;
    this.#attached = false;
    this.#attachInFlight = undefined;
    const message = error instanceof Error ? error.message : String(error);
    this.#error = new Error(message.includes("/mcp") ? message : `${message} Ask the user to run \`/mcp\` and then reconnect subagent-mcp.`);
  }
}

/**
 * Wait for in-flight completion notifiers, bounded so a stuck notifier cannot hold shutdown open.
 * A settle can start a notifier asynchronously after closeAll() (real adapters emit their
 * interrupted turn.completed later), so an empty set must stay empty for a short settle period
 * before shutdown takes its final snapshot.
 */
export async function drainNotifierTasks(
  tasks: ReadonlySet<Promise<unknown>>,
  timeoutMs = NOTIFIER_DRAIN_TIMEOUT_MS,
  settleMs = NOTIFIER_SETTLE_MS,
  lastActivity?: () => number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const started = Date.now();
  const wait = (ms: number): Promise<void> => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, ms));
    timer.unref();
  });
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    if (tasks.size === 0) {
      const quietSince = Math.max(started, lastActivity?.() ?? started);
      const quietFor = Date.now() - quietSince;
      if (quietFor >= settleMs) return;
      await wait(Math.min(settleMs - quietFor, remaining));
      continue;
    }
    await Promise.race([Promise.allSettled([...tasks]), wait(remaining)]);
  }
}

interface WorkerHostOptions {
  readonly socketPath: string;
  readonly lane: string;
  readonly staged: boolean;
  readonly shared: SharedSupervisorState;
  notify(message: Readonly<Record<string, unknown>>): Promise<number>;
}

export interface WorkerRuntime {
  inspect(): WorkerView;
  call(method: string, input: unknown): Promise<unknown>;
  flushNotifications(): Promise<number>;
  pauseSchedules(): boolean;
  resumeSchedules(): void;
  shutdown(): Promise<void>;
}

export async function claimHostSocket(paths: HostPaths): Promise<boolean> {
  await privateDirectory(paths.directory);
  await privateDirectory(dirname(paths.socketPath));

  if (await socketIsListening(join(tmpdir(), `subagent-mcp-${projectKey(process.cwd()).slice(0, 16)}.sock`))) return false;
  const firstProbe = await probeHost(paths.socketPath);
  if (firstProbe.state === "live") {
    if (firstProbe.pid !== undefined) await refreshLockForOwner(paths.lockPath, firstProbe.pid);
    return false;
  }
  if (firstProbe.state === "occupied") return false;
  const recordedPid = await readHostPid(paths.pidPath);
  if (recordedPid !== undefined && recordedPid !== process.pid && isAlive(recordedPid)) {
    await refreshLockForOwner(paths.lockPath, recordedPid);
    return false;
  }
  const starterPid = positiveInteger(process.env.SUBAGENT_MCP_STARTER_PID);
  if (!await acquireHostLock(paths.lockPath, process.pid, starterPid)) return false;
  const lockedProbe = await probeHost(paths.socketPath);
  if (lockedProbe.state !== "stale") {
    if (lockedProbe.pid !== undefined) await refreshLockForOwner(paths.lockPath, lockedProbe.pid);
    else await removeOwnedLock(paths.lockPath, process.pid);
    return false;
  }
  await rm(paths.socketPath, { force: true }).catch(() => undefined);

  return true;
}

export async function releaseHostSocket(paths: HostPaths): Promise<void> {
  if (!await ownsHostPaths(paths, process.pid)) return;
  await rm(paths.socketPath, { force: true });
  await removeOwnedLock(paths.lockPath, process.pid);
  if (await readHostPid(paths.pidPath) === process.pid) await rm(paths.pidPath, { force: true });
}

export async function recordHostSocket(paths: HostPaths): Promise<void> {
  await writeFile(paths.pidPath, `${JSON.stringify({ pid: process.pid, protocol: HOST_PROTOCOL, socketPath: paths.socketPath })}\n`, { mode: 0o600 });
  await refreshLockForOwner(paths.lockPath, process.pid);
}

export async function runHost(): Promise<void> {
  const paths = hostPaths(process.cwd());
  if (!await claimHostSocket(paths)) return;
  await runHostRuntime(paths);
}

export async function runWorkerHost(options: WorkerHostOptions): Promise<WorkerRuntime> {
  const base = hostPaths(process.cwd());
  if (options.lane !== "base") await privateDirectory(join(base.directory, "lanes"));
  const paths = lanePaths(base, options.lane);
  await privateDirectory(paths.directory);
  await assertPrivateFile(paths.usagePath);
  await assertPrivateFile(paths.snapshotPath + ".results.jsonl");
  await assertPrivateFile(join(base.directory, "routing-history.jsonl"));
  await privateDirectory(join(paths.directory, "ensembles"));
  return runHostRuntime({ ...paths, socketPath: options.socketPath }, options);
}

async function runHostRuntime(paths: HostPaths, worker?: WorkerHostOptions): Promise<WorkerRuntime> {
  const cwd = process.cwd();
  const agentsDirectory = process.env.SUBAGENT_MCP_AGENTS_DIR ?? join(cwd, ".subagents");
  const models = resolveModelsFile({ cwd });
  const modelsFileChecked = parseModelsFileChecked(process.env[MODELS_FILE_CHECKED_ENV]) ?? models.checked;
  // Pre-upgrade routers already carry the launcher's two-path project/install roster search.
  // Their workers run from sealed copies, so installRoot() there is not the live install.
  const legacyInstall = agentsDirectory === join(cwd, ".subagents") && modelsFileChecked.length === 2 &&
    modelsFileChecked[0] === join(agentsDirectory, "models.yaml") && modelsFileChecked[1] === models.path
    ? dirname(models.path) : undefined;
  const fallback = process.env.SUBAGENT_MCP_AGENT_FALLBACK ?? legacyInstall;
  const live = new LiveConfig({
    agentsDirectory,
    ...(fallback && fallback !== agentsDirectory ? { fallbackAgentsDirectory: fallback } : {}),
    modelsFile: models.path,
    modelsFileChecked,
  });
  await live.reload();
  if (worker?.staged && live.configWarning() !== undefined) {
    live.close();
    throw new Error(`Candidate configuration failed: ${live.configWarning()}`);
  }
  const usage = new UsageLedger(paths.usagePath, worker?.shared.admission.state);
  await usage.load();
  const claude = new ClaudeAdapter();
  const codex = new CodexAdapter();
  const opencode = new OpenCodeAdapter();
  const antigravity = new AntigravityAdapter();
  const cursor = new CursorAdapter();
  const copilot = new CopilotAdapter();
  const vibe = new VibeAdapter({ catalogCachePath: join(paths.directory, "vibe-models.json") });
  let endpoint: RunningHost | undefined;
  let ensembles: EnsembleManager | undefined;
  const notifierTasks = new Set<Promise<unknown>>();
  /** Last time a completion notifier was added or settled; shutdown's drain waits for it to go quiet. */
  let notifierActivity = Date.now();
  const deliverClaudePing = async (data: Readonly<Record<string, unknown>>) =>
    !!worker && typeof data.codex_thread !== "string" && await worker.notify({ event: "detached", data }) > 0;
  const supervisor = new SupervisorClass({
    registry: live,
    ...(worker ? { shared: worker.shared } : {}),
    adapters: new AdapterRegistry([claude, codex, opencode, antigravity, cursor, copilot, vibe]),
    cwd,
    usage,
    updateCachePath: join(projectState(cwd), "update.json"),
    maxConcurrent: live.maxConcurrent(),
    staleAgentMs: live.staleAgentMs(),
    scheduledGraceMs: live.scheduledGraceMs(),
    onDetachedSettled: (result) => {
      // Managed ensemble members report through their ensemble's single consolidated event.
      if (ensembles?.routeDetached(result) === true) return;
      // A probe/CLI socket is not a consumer; only an attached session counts. If none are
      // attached (or the writes failed), persist the ping for the next attach_session instead.
      const task = (async () => {
        if (typeof result["codex_thread"] === "string") {
          try {
            await supervisor.enqueueUndeliveredPing(result);
            await supervisor.flushUndeliveredPings(deliverCodexPing);
          } catch (error) {
            process.stderr.write(`subagent-mcp: could not persist Codex notification: ${String(error)}\n`);
          }
          return;
        }
        if (worker) {
          // Commit before sending. The serialized flush also coordinates reconnects and retries.
          try {
            await supervisor.enqueueUndeliveredPing(result);
            await supervisor.flushUndeliveredPings(deliverClaudePing);
          } catch (error) {
            process.stderr.write(`subagent-mcp: could not queue Claude notification: ${String(error)}\n`);
          }
          return;
        }
        const notify = endpoint?.notify;
        const delivered = notify === undefined ? 0 : await notify({ event: "detached", data: result }).catch(() => 0);
        if (delivered === 0) {
          await supervisor.enqueueUndeliveredPing(result).catch(() => undefined);
          // The session is attached but the broadcast write failed; retry from the persisted queue.
          if (endpoint !== undefined && endpoint.attached > 0) {
            await endpoint.redeliverQueued().catch(() => undefined);
          }
        }
      })();
      notifierTasks.add(task);
      notifierActivity = Date.now();
      void task.finally(() => { notifierTasks.delete(task); notifierActivity = Date.now(); });
    },
  });
  supervisor.setHostSocket(paths.socketPath);
  live.watch(() => {
    supervisor.setMaxConcurrent(live.maxConcurrent());
    supervisor.setStaleAgentMs(live.staleAgentMs());
    supervisor.setSendMessageWaitMs(live.sendMessageWaitMs());
    supervisor.setScheduledGraceMs(live.scheduledGraceMs());
    supervisor.setCapacityConfig(live.perBackendConcurrency(), live.perModelConcurrency());
    supervisor.checkLiveness();
  });
  const { agents, pending, undeliveredPings } = await readSnapshot(paths.snapshotPath);
  if (worker) {
    const owners = new Set([...agents.map(agent => agent.id),
      ...pending.filter(task => task.state === "queued" || task.state === "starting").map(task => task.id)]);
    worker.shared.admission.state.reconcileNames(worker.lane, owners);
  }
  supervisor.restore(agents);
  // Workers persist launch claims before arming work. Restore the event cursor on a clean handoff.
  if (worker) {
    try {
      supervisor.restoreEvents(JSON.parse(await readPrivateFile(paths.snapshotPath + ".events.json")));
    } catch (error) { if (!missing(error)) throw error; }
  }
  supervisor.restoreUndeliveredPings(undeliveredPings);
  supervisor.restorePending(pending, worker === undefined);
  supervisor.enablePersistence(paths.snapshotPath, worker === undefined);
  await supervisor.recoverResults();
  await supervisor.flushSnapshot();
  // Retry failed Codex deliveries, including pings restored after a host restart. The shared
  // flush lock prevents this timer and a fresh completion from delivering the same ping twice.
  const codexPingTimer = setInterval(() => void supervisor.flushUndeliveredPings(deliverCodexPing).catch(() => undefined), 10_000);
  codexPingTimer.unref();
  void supervisor.flushUndeliveredPings(deliverCodexPing).catch(() => undefined);
  const history = new RoutingHistory(join(worker ? projectState(cwd) : paths.directory, "routing-history.jsonl"), worker?.shared.admission.state);
  await history.load().catch((error) => process.stderr.write(`subagent-mcp: routing history unreadable: ${String(error)}\n`));
  ensembles = new EnsembleManager({
    supervisor,
    cwd,
    history,
    ...(worker ? { admission: worker.shared.admission } : {}),
    directory: join(paths.directory, "ensembles"),
    onSettled: async (event) => {
      if (typeof event["codex_thread"] === "string") {
        await supervisor.enqueueUndeliveredPing(event);
        void supervisor.flushUndeliveredPings(deliverCodexPing).catch(() => undefined);
        return true;
      }
      // A probe/CLI socket is not a consumer; only an attached session can receive the event.
      // Returning false leaves the record's notification pending for the next attach_session.
      if (worker) return (await worker.notify({ event: "ensemble", data: event })) > 0;
      if (endpoint === undefined || endpoint.attached === 0) return false;
      return (await endpoint.notify({ event: "ensemble", data: event })) > 0;
    },
  });
  await ensembles.restore().catch((error) => {
    if (worker) throw error;
    process.stderr.write(`subagent-mcp: ensemble restore failed: ${String(error)}\n`);
  });

  const runUpdateCheck = (): void => {
    if (worker) return;
    void checkForUpdate({ memoryDirectory: paths.directory }).catch(() => undefined);
  };
  runUpdateCheck();
  const updateTimer = worker ? undefined : setInterval(runUpdateCheck, 24 * 60 * 60 * 1_000);
  updateTimer?.unref();
  const livenessTimer = setInterval(() => supervisor.checkLiveness(), 5_000);
  livenessTimer.unref();

  let shuttingDown = false;
  let idleTimer: NodeJS.Timeout | undefined;
  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (): Promise<void> => shutdownPromise ??= stop();
  const stop = async (): Promise<void> => {
    shuttingDown = true;
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    clearInterval(updateTimer);
    clearInterval(livenessTimer);
    clearInterval(codexPingTimer);
    live.close();
    // Stop scheduled work first, then interrupt live agents. Their settle pings fire after
    // closeAll(), so drain notifiers after it and before the final snapshot.
    await supervisor.quiesce();
    await Promise.all([
      claude.closeAll(),
      codex.closeAll(),
      opencode.closeAll(),
      antigravity.closeAll(),
      cursor.closeAll(),
      copilot.closeAll(),
      vibe.closeAll(),
    ]).catch(() => undefined);
    await drainNotifierTasks(notifierTasks, NOTIFIER_DRAIN_TIMEOUT_MS, NOTIFIER_SETTLE_MS, () => notifierActivity);
    const ownsPaths = worker !== undefined || await ownsHostPaths(paths, process.pid);
    // Persist the final snapshot before closing the endpoint or removing the socket/pid/lock. Once
    // those are gone a replacement host can start, and it must not later be overwritten by ours.
    if (worker) {
      await ensembles?.flush();
      await supervisor.flushSnapshot();
      durableJson(paths.snapshotPath + ".events.json", supervisor.eventCheckpoint());
    } else {
      await supervisor.flushSnapshot().catch(() => undefined);
    }
    ensembles?.close();
    // Nothing may write after this point: a task that outlived quiesce must not race a replacement
    // host with a stale snapshot.
    supervisor.closePersistence();
    // net.Server.close() unlinks Unix sockets, so an orphan must exit without closing a replacement's path.
    if (ownsPaths) await endpoint?.close();
    if (!worker) {
      if (ownsPaths) await releaseHostSocket(paths);
      process.exit(0);
    }
  };
  const scheduleIdle = (clients: number): void => {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleTimer = undefined;
    if (clients > 0 || shuttingDown) return;
    idleTimer = setTimeout(() => {
      supervisor.checkLiveness();
      if (hasLiveWork(supervisor) || supervisor.hasUndeliveredCodexPings() || ensembles?.hasActive() === true) {
        scheduleIdle(0);
        return;
      }
      void shutdown();
    }, IDLE_EXIT_MS);
  };

  endpoint = await serveHost({
    socketPath: paths.socketPath,
    supervisor,
    ensembles,
    modelsFile: models.path,
    ...(worker ? { childrenOnly: true } : { onClients: scheduleIdle }),
    onShutdown: () => void shutdown(),
    shuttingDown: () => shuttingDown,
  });
  if (!worker) {
    await recordHostSocket(paths);
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
  }
  if (worker && !worker.staged) supervisor.armPending();
  const manager = ensembles;
  const context: DispatchContext = {
    authorize: () => true,
    parentId: () => undefined,
    clients: () => 0,
    attached: () => 0,
    attach: async () => ({}),
    shuttingDown: () => shuttingDown,
    ensembles: manager,
    modelsFile: models.path,
  };
  return {
    shutdown,
    pauseSchedules() {
      const counts = supervisor.concurrency(true);
      return counts.active === 0 && counts.waiting === 0 && !manager.hasActive() && supervisor.pauseSchedules();
    },
    resumeSchedules: () => supervisor.resumeSchedules(),
    async flushNotifications() {
      if (!worker) return 0;
      const delivered = await supervisor.flushUndeliveredPings(deliverClaudePing);
      await manager.deliverPending();
      return delivered;
    },
    inspect() {
      const agents = supervisor.listAgents();
      const concurrency = supervisor.concurrency(true);
      const configWarning = live.configWarning();
      const storageError = supervisor.storageError();
      const liveWork = concurrency.active > 0 || concurrency.waiting > 0 || manager.hasActive() ||
        agents.some(agent => ["starting", "running", "needs_approval"].includes(String(agent.state)));
      return {
        hello: { protocol: HOST_PROTOCOL, pid: process.pid, version: currentVersion(), ...HOST_BUILD },
        agents,
        aliases: supervisor.taskAliases(),
        ensembles: manager.listRecords(),
        overview: manager.overview(Number.MAX_SAFE_INTEGER),
        concurrency,
        live: liveWork,
        busy: liveWork || supervisor.hasPendingWork() || supervisor.hasUndeliveredCodexPings(),
        pendingNotifications: supervisor.hasUndeliveredClaudePings() || manager.hasPendingNotification(),
        pendingCodexNotifications: supervisor.hasUndeliveredCodexPings(),
        ...(configWarning === undefined ? {} : { configWarning }),
        ...(storageError === undefined ? {} : { storageError }),
      };
    },
    async call(method, input) {
      if (shuttingDown) throw new Error("Generation is shutting down");
      if (method === "@activate") { worker?.shared.admission.activate(); supervisor.armPending(); return; }
      if (method === "@bind_dependency") return supervisor.dependencyBinding(requiredString(input as Record<string, unknown>, "agent"));
      if (method === "@check_dependency") return supervisor.dependencyOutcome(input as Parameters<Supervisor["dependencyOutcome"]>[0]);
      return dispatch(supervisor, method, input, context);
    },
  };
}

// Rolling upgrades can leave an older coordinator serving the socket. Match only a
// missing build directory, never a missing file inside a damaged build.
function legacyMissingBuild(message: unknown): string | undefined {
  if (typeof message !== "string") return undefined;
  return /^(?:ENOENT: )?ENOENT: .*realpath '.*\/builds\/([a-f0-9]{64})'$/.exec(message)?.[1]
    ?? /^Build ([a-f0-9]{64}) is missing for project .*\. Builds are project-specific\./.exec(message)?.[1];
}

export class HostClient {
  readonly #socket: Socket;
  readonly #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  readonly #detached: Array<(data: Readonly<Record<string, unknown>>) => void> = [];
  readonly #ensemble: Array<(data: Readonly<Record<string, unknown>>) => void> = [];
  readonly #buffer = new SocketLines();
  readonly #hostChanged: (() => void)[] = [];
  #nextId = 1;
  #closed = false;
  /** The host's `hello` when this client connected: its build, and whether it was kept as stale or newer. */
  host: HostHello | undefined;

  /** The socket closed (the host exited or restarted); calls fail until a new client connects. */
  get closed(): boolean {
    return this.#closed;
  }

  static async connect(socketPath: string, timeoutMs = 5_000, role: HostRole = "owner", token?: string): Promise<HostClient> {
    const credential = token ?? await hostCredential(socketPath, role);
    return new Promise((resolve, reject) => {
      const socket = createConnection(socketPath);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`Timed out connecting to the subagent-mcp host at ${socketPath}`));
      }, timeoutMs);
      const fail = (error: Error): void => {
        clearTimeout(timer);
        socket.destroy();
        reject(error);
      };
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.removeAllListeners("error");
        resolve(new HostClient(socket, credential));
      });
      socket.once("error", (error) => fail(error));
    });
  }

  private constructor(socket: Socket, private readonly credential: string) {
    this.#socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.#onData(chunk));
    socket.on("error", () => this.#failAll(new Error("subagent-mcp host connection failed")));
    socket.on("close", () => this.#failAll(new Error("subagent-mcp host connection closed")));
  }

  onDetached(listener: (data: Readonly<Record<string, unknown>>) => void): void {
    this.#detached.push(listener);
  }

  onEnsemble(listener: (data: Readonly<Record<string, unknown>>) => void): void {
    this.#ensemble.push(listener);
  }

  onHostChanged(listener: () => void): void { this.#hostChanged.push(listener); }

  call(method: string, params?: unknown, timeoutMs = 0): Promise<unknown> {
    if (this.#closed) return Promise.reject(new Error("subagent-mcp host connection is closed"));
    const id = this.#nextId++;
    const response = new Promise<unknown>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      if (timeoutMs > 0) {
        const timer = setTimeout(() => {
          if (!this.#pending.has(id)) return;
          this.#pending.delete(id);
          reject(new Error(`subagent-mcp host ${method} timed out`));
        }, timeoutMs);
        timer.unref();
      }
    });
    this.#socket.write(`${JSON.stringify({ id, method, token: this.credential, ...(params === undefined ? {} : { params }) })}\n`);
    if (method === "upgrade_host") return response.catch(error => {
      const build = legacyMissingBuild(error.message);
      if (build) throw new BuildNotPreparedError(build);
      throw error;
    });
    if (method === "host_status" || method === "get_dashboard") return response.then(result => {
      const status = method === "get_dashboard" && isRecord(result) ? result.host : result;
      if (isRecord(status) && legacyMissingBuild(status.last_upgrade_error)) delete status.last_upgrade_error;
      return result;
    });
    return response;
  }

  close(): void {
    this.#closed = true;
    this.#socket.end();
  }

  #onData(chunk: string): void {
    for (const line of this.#buffer.push(chunk)) {
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(message)) continue;
      if (message.event === "host_changed" && isRecord(message.data) && message.data.router !== undefined) {
        this.host = message.data as HostHello;
        for (const listener of this.#hostChanged) listener();
        continue;
      }
      if ((message.event === "detached" || message.event === "ensemble") && isRecord(message.data)) {
        const listeners = message.event === "detached" ? this.#detached : this.#ensemble;
        const { data, delivery_id } = message;
        // Never acknowledge merely receiving a socket frame. Await every registered handler,
        // including the asynchronous MCP channel send, and reply on this same connection.
        void Promise.allSettled(listeners.map(async listener => listener(data))).then(async outcomes => {
          if (typeof delivery_id !== "string" || this.#closed) return;
          const ok = outcomes.length > 0 && outcomes.every(outcome => outcome.status === "fulfilled");
          await this.call("notification_ack", { delivery_id, ok }, 2_000);
        }).catch(() => undefined);
        continue;
      }
      if (typeof message["id"] !== "number") continue;
      const pending = this.#pending.get(message["id"]);
      if (pending === undefined) continue;
      this.#pending.delete(message["id"]);
      if (isRecord(message["error"])) {
        const text = message["error"]["message"];
        const code = message["error"]["code"];
        // The code leads the message so a model reading only the tool error text still sees it.
        const body = typeof text === "string" ? text : "subagent-mcp host request failed";
        const error = new Error(typeof code === "string" ? `${code}: ${body}` : body) as Error & { code?: string };
        if (typeof code === "string") error.code = code;
        pending.reject(error);
      } else {
        pending.resolve(message["result"]);
      }
    }
  }

  #failAll(error: Error): void {
    this.#closed = true;
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
  }
}

async function handleLine(
  socket: Socket,
  line: string,
  supervisor: Supervisor,
  onShutdown: () => void,
  context: DispatchContext,
): Promise<void> {
  let request: unknown;
  try {
    request = JSON.parse(line);
  } catch {
    socket.write(`${JSON.stringify({ id: null, error: { message: "Malformed host request" } })}\n`);
    return;
  }
  if (!isRecord(request) || typeof request["id"] !== "number" || typeof request["method"] !== "string") {
    socket.write(`${JSON.stringify({ id: null, error: { message: "Host request requires id and method" } })}\n`);
    return;
  }
  const id = request["id"];
  const method = request["method"];
  if (!context.authorize(request.token, method, request.params)) {
    socket.write(JSON.stringify({ id, error: { message: "Host authorization denied", code: "FORBIDDEN" } }) + "\n");
    return;
  }
  if (method !== "hello" && method !== "shutdown" && context.shuttingDown()) {
    socket.write(`${JSON.stringify({ id, error: { message: "subagent-mcp host is shutting down", code: "HOST_SHUTTING_DOWN" } })}\n`);
    return;
  }
  try {
    const result = await dispatch(supervisor, method, request["params"], context);
    socket.write(`${JSON.stringify({ id, result })}\n`);
    // A client that makes tool calls has its listeners attached: retry events no one was connected to receive.
    // tool_catalog is a front end's own startup read, before its MCP client is listening, so it doesn't count.
    if (method !== "hello" && method !== "shutdown" && method !== "tool_catalog") void context.ensembles?.deliverPending();
    if (method === "shutdown") setTimeout(onShutdown, 30);
  } catch (error) {
    const body = error instanceof Error
      ? { message: error.message, ...("code" in error && typeof error.code === "string" ? { code: error.code } : {}) }
      : { message: String(error) };
    socket.write(`${JSON.stringify({ id, error: body })}\n`);
  }
}

/** The build this host process started with (see `buildId`); fixed for the life of the process. */
const HOST_BUILD = buildInfo();

interface DispatchContext {
  readonly authorize: (token: unknown, method: string, params: unknown) => boolean;
  readonly parentId: () => string | undefined;
  /** Raw clients currently connected to this host, including probes. */
  readonly clients: () => number;
  /** Clients that completed the explicit attach_session handshake. */
  readonly attached: () => number;
  /** Mark the calling socket as a ping consumer and flush the persisted queue to it. */
  readonly attach: () => Promise<Readonly<Record<string, unknown>>>;
  /** True once the host is shutting down and must not accept more state changes. */
  readonly shuttingDown: () => boolean;
  readonly ensembles?: EnsembleManager;
  readonly modelsFile?: string;
}

async function dispatch(supervisor: Supervisor, method: string, params: unknown, context: DispatchContext): Promise<unknown> {
  let codexThread: string | undefined;
  if (method === "codex_spawn_agent" || method === "codex_send_message" || method === "codex_start_ensemble") {
    if (!isRecord(params) || typeof params["thread"] !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(params["thread"])) throw new Error("Invalid Codex thread ID");
    codexThread = params["thread"];
    params = params["input"];
    method = method.slice("codex_".length);
  }
  // Front ends that list this host's catalog forward calls without checking them, so the host does.
  // Methods that are not catalog tools (hello, attach_session, shutdown, tool_catalog) pass through.
  const checked = validateToolInput(method, isRecord(params) ? params : {});
  if (!checked.ok) throw new Error(checked.error);
  const input = isRecord(checked.value) ? checked.value : {};
  // A stale backend process must not keep the host "busy" for restart/idle decisions.
  supervisor.checkLiveness();
  switch (method) {
    case "tool_catalog":
      return { build: HOST_BUILD.build, tools: catalogJson() };
    case "hello":
      return {
        protocol: HOST_PROTOCOL,
        pid: process.pid,
        build: HOST_BUILD.build,
        builtAt: HOST_BUILD.builtAt,
        clients: context.clients(),
        attached: context.attached(),
        ...supervisor.concurrency(),
      };
    case "attach_session":
      return context.attach();
    case "host_status":
      return { mode: "legacy", protocol: HOST_PROTOCOL, pid: process.pid, ...HOST_BUILD, ...supervisor.concurrency() };
    case "upgrade_host":
      throw new Error("This host predates rolling upgrades. Use restart_host after its running work finishes to install the router.");
    case "spawn_agent": {
      // Ensemble membership is trusted state the ensemble manager sets in-process, never tool input.
      const { ensemble: _ensemble, worktree_snapshot: _snapshot, ...spawn } = input;
      return supervisor.spawnAgent({ ...spawn, parentId: context.parentId(), ...(codexThread === undefined ? {} : { codexThread }) } as unknown as SpawnAgentInput);
    }
    case "start_ensemble":
      return requireEnsembles(context).start(input, codexThread);
    case "get_ensemble":
      return requireEnsembles(context).get(input);
    case "cancel_ensemble":
      return requireEnsembles(context).cancel(requiredString(input, "ensemble"));
    case "send_message":
      return supervisor.sendMessage({ ...input, ...(codexThread === undefined ? {} : { codexThread }) } as unknown as SendMessageInput);
    case "list_agents":
      return supervisor.sessionView(input as ListAgentsInput);
    case "get_dashboard":
      let latest: string | null = null;
      try {
        const info = JSON.parse(await readFile(join(projectState(process.cwd()), "update.json"), "utf8"));
        if (info.available && typeof info.latest === "string") latest = info.latest;
      } catch { /* optional cache */ }
      return { latest, ...buildDashboard(supervisor, context.ensembles, {
        since: typeof input["since"] === "string" ? input["since"] : undefined,
        recent: typeof input["recent"] === "number" ? input["recent"] : undefined,
        ensembles: typeof input["ensembles"] === "number" ? input["ensembles"] : undefined,
      }) };
    case "get_agent_diff":
      return supervisor.agentDiff(requiredString(input, "agent"), typeof input["max_chars"] === "number" ? input["max_chars"] : undefined);
    case "list_agent_configs": return supervisor.listAgentConfigs();
    case "wait_for_agents": return supervisor.waitForAgents(input.agents as string[], input.mode as 'all' | 'any' | undefined,
      input.timeout_seconds as number | undefined, input.since as string | undefined, input.max_result_chars as number | undefined);
    case "get_agent_result": return supervisor.getAgentResult(requiredString(input, 'agent'), input.turn as number | undefined, input.offset as number | undefined, input.limit as number | undefined,
      { raw: input.raw === true, fullHistory: input.full_history === true });
    case "cleanup_worktree": return supervisor.cleanupWorktree(requiredString(input, 'agent'));
    case "stop_agents": return supervisor.stopAgents(input.agents as string[] | undefined, input.group_id as string | undefined);
    case "stop_agent":
      return supervisor.stopAgent(requiredString(input, "agent"));
    case "resolve_approval": {
      const requestId = requiredString(input, "request_id");
      const decision = requiredDecision(input["decision"]);
      const message = input["message"];
      return typeof message === "string"
        ? supervisor.resolveApproval(requestId, decision, message)
        : supervisor.resolveApproval(requestId, decision);
    }
    case "get_agent_events": {
      const agent = requiredString(input, "agent");
      const since = typeof input["since"] === "number" ? input["since"] : 0;
      if (input["summary"] === true) return supervisor.summarizeAgentEvents(agent, 5, since);
      const types = Array.isArray(input["types"]) ? (input["types"] as NormalizedEventType[]) : undefined;
      const coalesce = input["coalesce"] === true;
      const options: EventReadOptions | undefined =
        types !== undefined || coalesce ? { ...(types !== undefined ? { types } : {}), ...(coalesce ? { coalesce } : {}) } : undefined;
      return typeof input["limit"] === "number"
        ? supervisor.getAgentEvents(agent, since, input["limit"], options)
        : supervisor.getAgentEvents(agent, since, undefined, options);
    }
    case "list_models": {
      const models = await supervisor.listModels(
        isBackend(input["backend"]) ? input["backend"] : undefined,
        ...(typeof input["live"] === "boolean" ? [input["live"]] : []),
      );
      // Name the exact models.yaml the resolver picked, so the panel edits that file.
      return context.modelsFile === undefined ? models : { ...models, models_file: context.modelsFile };
    }
    case "shutdown": {
      const { active, waiting } = supervisor.concurrency();
      if (active > 0 || waiting > 0) {
        throw new Error("subagent-mcp host still has running agents and will not shut down");
      }
      return { shuttingDown: true };
    }
    default:
      throw new Error(`Unknown host method ${method}`);
  }
}

async function startDaemon(
  options: {
    readonly cwd: string;
    readonly agentsDirectory: string;
    readonly fallbackAgentsDirectory?: string;
    readonly modelsFile: string;
    readonly modelsFileChecked?: readonly string[];
    readonly scriptPath: string;
  },
  paths: HostPaths,
): Promise<void> {
  const acquired = await acquireHostLock(paths.lockPath, process.pid);
  if (!acquired) return;
  await assertPrivateFile(paths.logPath);
  const log = openSync(paths.logPath, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  delete env.SUBAGENT_MCP_HOST;
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(process.execPath, [options.scriptPath], {
      cwd: options.cwd,
      detached: true,
      stdio: ["ignore", "ignore", log],
      env: {
        ...env,
        SUBAGENT_MCP_ROUTER: "1",
        SUBAGENT_MCP_STARTER_PID: String(process.pid),
        SUBAGENT_MCP_AGENTS_DIR: options.agentsDirectory,
        SUBAGENT_MCP_AGENT_FALLBACK: options.fallbackAgentsDirectory ?? "",
        [MODELS_FILE_ENV]: options.modelsFile,
        [MODELS_FILE_CHECKED_ENV]: JSON.stringify(options.modelsFileChecked ?? [options.modelsFile]),
      },
    });
  } finally {
    closeSync(log);
  }
  child.on("error", () => void removeOwnedLock(paths.lockPath, child.pid ?? process.pid));
  child.unref();
  if (child.pid !== undefined) await writeFile(join(paths.lockPath, "pid"), String(child.pid));
}

async function acquireHostLock(lockPath: string, ownerPid: number, inheritedPid?: number): Promise<boolean> {
  try {
    await mkdir(lockPath);
    await writeFile(join(lockPath, "pid"), String(ownerPid));
    return true;
  } catch (error) {
    if (!isErrno(error, "EEXIST")) throw error;
  }
  const pid = await readLockPid(lockPath);
  if (pid === ownerPid || (inheritedPid !== undefined && pid === inheritedPid)) {
    await writeFile(join(lockPath, "pid"), String(ownerPid));
    return true;
  }
  if (pid !== undefined && isAlive(pid)) return false;
  await rm(lockPath, { recursive: true, force: true });
  try {
    await mkdir(lockPath);
    await writeFile(join(lockPath, "pid"), String(ownerPid));
    return true;
  } catch (error) {
    if (isErrno(error, "EEXIST")) return false;
    throw error;
  }
}

async function connectCompatibleHost(socketPath: string): Promise<{
  readonly client?: HostClient;
  readonly pid?: number;
  readonly stoppedPid?: number;
}> {
  const client = await HostClient.connect(socketPath, 250).catch(() => undefined);
  if (client === undefined) return {};
  let keep = false;
  try {
    const hello = await client.call("hello", undefined, 2_000) as HostHello;
    const disposition = hostDisposition(hello, buildInfo());
    if (disposition === "keep" || disposition === "stale" || disposition === "newer") {
      keep = true;
      client.host = hello;
      const pid = positiveInteger(hello.pid);
      return { client, ...(pid === undefined ? {} : { pid }) };
    }
    if (disposition === "refuse") {
      throw new Error(
        `subagent-mcp host speaks protocol ${String(hello.protocol)} and still has running agents. ` +
          "Stop those agents, then ask the user to run `/mcp` and then reconnect subagent-mcp.",
      );
    }
    await client.call("shutdown").catch(() => undefined);
    const stoppedPid = positiveInteger(hello.pid);
    return { ...(stoppedPid === undefined ? {} : { stoppedPid }) };
  } finally {
    if (!keep) client.close();
  }
}

async function probeHost(socketPath: string): Promise<{
  readonly state: "live" | "stale" | "occupied";
  readonly pid?: number;
}> {
  let client: HostClient;
  try {
    client = await HostClient.connect(socketPath, 250);
  } catch (error) {
    if (!isErrno(error, "ENOENT") && !isErrno(error, "ECONNREFUSED")) return { state: "occupied" };
    return { state: await socketIsListening(socketPath) ? "occupied" : "stale" };
  }
  try {
    const hello = await client.call("hello", undefined, 2_000) as { pid?: number };
    const pid = positiveInteger(hello.pid);
    return { state: "live", ...(pid === undefined ? {} : { pid }) };
  } catch {
    return { state: "occupied" };
  } finally {
    client.close();
  }
}

async function socketIsListening(path: string): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection(path);
    const finish = (occupied: boolean) => { socket.destroy(); resolve(occupied); };
    socket.setTimeout(250, () => finish(true));
    socket.once("connect", () => finish(true));
    socket.once("error", error => finish(!isErrno(error, "ENOENT") && !isErrno(error, "ECONNREFUSED")));
  });
}

async function liveHostOwner(paths: HostPaths): Promise<{ readonly pid: number; readonly source: string } | undefined> {
  const hostPid = await readHostPid(paths.pidPath);
  if (hostPid !== undefined && isAlive(hostPid)) return { pid: hostPid, source: paths.pidPath };
  const lockPid = await readLockPid(paths.lockPath);
  return lockPid !== undefined && isAlive(lockPid) ? { pid: lockPid, source: join(paths.lockPath, "pid") } : undefined;
}

export async function ownsHostPaths(paths: HostPaths, pid: number): Promise<boolean> {
  const hostPid = await readHostPid(paths.pidPath);
  if (hostPid !== undefined && hostPid !== pid && isAlive(hostPid)) return false;
  const lockPid = await readLockPid(paths.lockPath);
  return hostPid === pid || lockPid === pid;
}

async function refreshLockForOwner(lockPath: string, pid: number): Promise<void> {
  try {
    await mkdir(lockPath);
    await writeFile(join(lockPath, "pid"), String(pid));
    return;
  } catch (error) {
    if (!isErrno(error, "EEXIST")) throw error;
  }
  const lockPid = await readLockPid(lockPath);
  if (lockPid !== undefined && lockPid !== pid && isAlive(lockPid)) return;
  await writeFile(join(lockPath, "pid"), String(pid));
}

async function removeOwnedLock(lockPath: string, pid: number): Promise<void> {
  if (await readLockPid(lockPath) !== pid) return;
  await rm(lockPath, { recursive: true, force: true }).catch(() => undefined);
}

async function readLockPid(lockPath: string): Promise<number | undefined> {
  const path = join(lockPath, "pid");
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const pid = await readPid(path);
    if (pid !== undefined) return pid;
    if (attempt < 2) await delay(20);
  }
  return undefined;
}

async function readHostPid(path: string): Promise<number | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readPrivateFile(path));
    return isRecord(parsed) ? positiveInteger(parsed["pid"]) : undefined;
  } catch {
    return undefined;
  }
}

async function waitForExit(pid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isAlive(pid)) await delay(25);
}

async function waitForHost(paths: HostPaths): Promise<HostClient> {
  const { socketPath } = paths;
  const deadline = Date.now() + CONNECT_WAIT_MS;
  let lastError: unknown;
  while (Date.now() < deadline) {
    let client: HostClient | undefined;
    try {
      client = await HostClient.connect(socketPath, 300);
      const hello = await client.call("hello", undefined, 2_000) as HostHello;
      if (hello.protocol !== HOST_PROTOCOL) {
        throw new Error(`subagent-mcp host protocol is ${String(hello.protocol)}, this client speaks ${HOST_PROTOCOL}`);
      }
      client.host = hello;
      return client;
    } catch (error) {
      client?.close();
      lastError = error;
      if (Date.now() > deadline - CONNECT_WAIT_MS + 450 && !await liveHostOwner(paths)) break;
      await delay(50);
    }
  }
  const detail = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(
    `subagent-mcp host did not come up. ${detail} See ${paths.logPath}. Ask the user to run \`/mcp\` and then reconnect subagent-mcp.`,
  );
}

const gitObjectId = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const savedTask = z.strictObject({
  id: z.string().min(1), created_at: z.iso.datetime(), updated_at: z.iso.datetime().optional(),
  state: z.enum(["queued", "starting", "completed", "blocked", "interrupted"]),
  input: z.strictObject({
    ...TOOL_CATALOG.find(tool => tool.name === "spawn_agent")!.inputSchema,
    codexThread: z.guid().optional(),
    // EnsembleManager supplies these privately. They must survive queue persistence
    // without becoming accepted fields in the public spawn_agent schema.
    ensemble: z.strictObject({ id: z.string().min(1), role: z.string().min(1) }).optional(),
    worktree_snapshot: z.strictObject({
      commit: gitObjectId, base: gitObjectId, dirty: z.boolean(), submodules: z.boolean().optional(),
    }).optional(),
  }),
  dependencies: z.array(z.strictObject({ agent: z.string().min(1), turn: z.number().int().positive(), lane: z.string().regex(/^(base|[a-f0-9]{16})$/).optional() })),
  launch_claimed: z.boolean().optional(),
  start_at: z.iso.datetime().optional(), notify: z.enum(["always", "never", "on_failure"]).optional(),
  result: z.record(z.string(), z.unknown()).optional(),
});

export async function readSnapshot(path: string) {
  let data: string;
  try { data = await readPrivateFile(path); }
  catch (error) {
    if (isErrno(error, "ENOENT")) return { agents: [], pending: [], undeliveredPings: [] };
    throw error;
  }
  // Fail closed, leaving malformed state intact for inspection instead of overwriting it.
  const parsed = z.strictObject({
    version: z.literal(1), agents: z.array(z.custom<AgentSnapshot>(isSnapshot)),
    pending: z.array(savedTask).default([]),
    undeliveredPings: z.array(z.record(z.string(), z.unknown())).default([]),
  }).parse(JSON.parse(data));
  const ids = [...parsed.agents.map(agent => agent.id), ...parsed.pending.map(task => task.id)];
  if (new Set(ids).size !== ids.length) throw new Error("Duplicate IDs in host snapshot");
  for (const task of parsed.pending) {
    if (task.state !== "starting" && task.state !== "queued") continue;
    const input: Record<string, unknown> = task.input;
    if ((task.state === "queued" && task.launch_claimed === true) ||
        (!task.start_at && !task.dependencies.length) || input.delay_seconds !== undefined ||
        (input.start_at !== undefined && input.start_at !== task.start_at) ||
        (Array.isArray(input.depends_on) && input.depends_on.length !== task.dependencies.length)) {
      throw new Error("Inconsistent queued task in host snapshot");
    }
  }
  return { ...parsed, pending: parsed.pending as unknown as Parameters<Supervisor["restorePending"]>[0] };
}

const savedPermission = z.strictObject({
  allow: z.array(z.string()), deny: z.array(z.string()), default: z.enum(["allow", "deny", "escalate"]),
  mode: z.enum(["auto", "manual", "acceptEdits", "plan", "dontAsk", "bypassPermissions"]).optional(),
});

function isSnapshot(value: unknown): value is AgentSnapshot {
  return isRecord(value)
    && typeof value["id"] === "string"
    && typeof value["backend"] === "string"
    && isBackend(value["backend"])
    && typeof value["model"] === "string"
    && typeof value["agentConfig"] === "string"
    && typeof value["cwd"] === "string"
    && ["starting", "running", "needs_approval", "completed", "failed", "interrupted"].includes(String(value.state))
    && typeof value.background === "boolean"
    && (value.timeoutSeconds === null || typeof value.timeoutSeconds === "number")
    && (value.meta === undefined || (isRecord(value.meta) && Number.isSafeInteger(value.meta.turn)
      && Array.isArray(value.meta.history) && value.meta.history.every(isRecord)
      && (value.meta.permission === undefined || savedPermission.safeParse(value.meta.permission).success)
      && (value.meta.permissionCeiling === undefined || savedPermission.safeParse(value.meta.permissionCeiling).success)
      && (value.meta.ancestors === undefined || z.array(z.string()).max(2).safeParse(value.meta.ancestors).success)))
    && typeof value["createdAt"] === "string"
    && typeof value["updatedAt"] === "string";
}

async function readPid(path: string): Promise<number | undefined> {
  try {
    const value = Number((await readFile(path, "utf8")).trim());
    return Number.isInteger(value) && value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isErrno(error, "EPERM");
  }
}

function positiveInteger(value: unknown): number | undefined {
  const number = typeof value === "string" ? Number(value) : value;
  return typeof number === "number" && Number.isInteger(number) && number > 0 ? number : undefined;
}

function requiredString(record: Readonly<Record<string, unknown>>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${key} must be a non-empty string`);
  return value;
}

function requireEnsembles(context: DispatchContext): EnsembleManager {
  if (context.ensembles === undefined) throw new Error("This subagent-mcp host does not run ensembles");
  return context.ensembles;
}

function requiredDecision(value: unknown): "allow" | "allow_for_session" | "deny" {
  if (value === "allow" || value === "allow_for_session" || value === "deny") return value;
  throw new Error("decision must be allow, allow_for_session, or deny");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
