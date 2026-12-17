import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { signalOrphanedGroup, signalProcessGroup } from "../../process-group.js";

import type { ApprovalResolution } from "../../approval/types.js";
import { SubagentError } from "../../core/errors.js";
import type { Usage } from "../../core/types.js";
import { EventBuffer } from "../../events/buffer.js";
import type { AgentEvent, NewAgentEvent, NormalizedEventData, NormalizedEventType } from "../../events/schema.js";
import { scanChildOutput } from "../../safety/output.js";
import type { AdapterLiveness, AdapterTurn, BackendAdapter, EventOptions, ProviderInfo, ProviderModel, ResumeRequest, SpawnRequest } from "../adapter.js";

/**
 * Verified live against the installed `codex-cli 0.153.3` app-server (see the probe transcripts
 * this adapter was built from). Two findings from that verification, not from documentation:
 *
 * 1. No `jsonrpc` member appears on any wire message, matching the acceptance doc's note.
 * 2. On this host, Codex's `workspaceWrite` sandbox does not actually confine writes to
 *    `writableRoots`, and `networkAccess: false` does not block network egress — a probed
 *    command wrote outside cwd and another completed an HTTPS request with neither ever
 *    reaching `item/*\/requestApproval`. This looks like a Linux sandbox (Landlock/seccomp)
 *    that silently degrades to no enforcement rather than failing closed when the sandbox
 *    backend is unavailable (e.g. inside this container). This adapter still wires the full
 *    approval-request/response protocol correctly, but on a host with a similarly inert
 *    sandbox the bridge will only ever see approvals Codex itself decides to ask for — treat
 *    the Codex backend here as running with effectively full execution trust until sandbox
 *    enforcement is independently confirmed on the target host.
 */

const DEFAULT_INIT_TIMEOUT_MS = 15_000;
const DEFAULT_INTERRUPT_GRACE_MS = 5_000;
const DEFAULT_STDERR_LIMIT_BYTES = 32 * 1024;
/** `model/list` pages followed per `providerInfo` call; the catalog is a handful of models. */
const MAX_MODEL_PAGES = 10;
/** Most recent `account/usage/read` daily buckets kept in `providerInfo`. */
const DAILY_USAGE_DAYS = 7;
/** Each `providerInfo` section gets this long, so one hung request cannot sink the others. */
const DEFAULT_LIVE_SECTION_TIMEOUT_MS = 10_000;
/** After SIGTERM, how long the `providerInfo` app-server gets to exit before SIGKILL. */
const DEFAULT_PROBE_REAP_GRACE_MS = 2_000;
/**
 * How long a thread's `app-server` stays up after its turn settles. Each app-server loads this
 * bridge as an MCP server, and that proxy holds the host router open, so keeping every finished
 * thread's process alive pins the router, its workers and their children indefinitely. A later
 * resume relaunches the process with `thread/resume`.
 */
const DEFAULT_IDLE_CLOSE_MS = 5 * 60_000;

type SpawnProcess = (
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithoutStdio,
) => ChildProcessWithoutNullStreams;

export interface CodexAdapterOptions {
  readonly executable?: string;
  readonly executableArgs?: readonly string[];
  readonly initTimeoutMs?: number;
  readonly interruptGraceMs?: number;
  readonly stderrLimitBytes?: number;
  readonly env?: Readonly<Record<string, string>>;
  readonly buffer?: EventBuffer;
  readonly spawnProcess?: SpawnProcess;
  /** Per-section limit for `providerInfo` (default 10s). */
  readonly liveSectionTimeoutMs?: number;
  /** SIGTERM-to-SIGKILL grace for the `providerInfo` app-server (default 2s). */
  readonly probeReapGraceMs?: number;
  /** How long a settled thread's app-server is kept for a quick resume before it is reaped (default 5 min). */
  readonly idleCloseMs?: number;
}

export class CodexAdapterError extends SubagentError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super(message, "CODEX_ADAPTER_ERROR", details);
  }
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
  settled: boolean;
}

interface PendingApproval {
  readonly wireId: number | string;
  readonly itemId: string;
  readonly toolName: string;
  readonly input: Readonly<Record<string, unknown>>;
}

interface CodexTurn {
  id?: string;
  terminal: boolean;
  interruptRequested: boolean;
  timedOut: boolean;
  timeout?: NodeJS.Timeout;
  interruptPromise?: Promise<void>;
}

interface CodexSession {
  threadId?: string;
  readonly expectedThreadId?: string;
  readonly requestModel: string;
  readonly cwd: string;
  readonly child: ChildProcessWithoutNullStreams;
  readonly ready: Deferred<string>;
  readonly outgoing: Map<number, Deferred<Readonly<Record<string, unknown>>>>;
  readonly pendingApprovals: Map<string, PendingApproval>;
  readonly startedItems: Map<string, Readonly<Record<string, unknown>>>;
  readonly completedToolIds: Set<string>;
  currentTurn: CodexTurn;
  lastUsage?: Usage;
  /** Thread-cumulative token totals just before this turn's first model call; see `turnUsage`. */
  turnUsageBase?: TokenCounts;
  /** True when this turn's starting point could not be determined, so its usage is not reported. */
  turnUsageUnknown?: boolean;
  /** The latest thread-cumulative `total` seen in this process, a fallback baseline when `last` is missing. */
  threadTotal?: TokenCounts;
  stdoutBuffer: string;
  stderr: string;
  exited: boolean;
  nextRequestId: number;
  initTimer?: NodeJS.Timeout;
  /** Armed when a turn settles; reaps the idle app-server. */
  idleTimer?: NodeJS.Timeout;
  /** Set once an idle reap has signalled the process, so a resume relaunches instead of reusing it. */
  reaping?: boolean;
}

/** Persistent Codex `app-server` JSON-RPC adapter. One child process per session. */
export class CodexAdapter implements BackendAdapter {
  readonly backend = "codex" as const;
  /** Codex's approval-response wire format is decision-only; a deny `message` never reaches the child. */
  readonly relaysDenyMessage = false;
  readonly buffer: EventBuffer;
  readonly #options: Required<Pick<CodexAdapterOptions, "executable" | "executableArgs" | "initTimeoutMs" | "interruptGraceMs" | "stderrLimitBytes">> & CodexAdapterOptions;
  readonly #sessions = new Map<string, CodexSession>();
  readonly #launches = new Set<CodexSession>();
  readonly #spawnProcess: SpawnProcess;

  constructor(options: CodexAdapterOptions = {}) {
    this.#options = {
      ...options,
      executable: options.executable ?? "codex",
      executableArgs: options.executableArgs ?? ["app-server"],
      initTimeoutMs: positiveInteger(options.initTimeoutMs, DEFAULT_INIT_TIMEOUT_MS),
      interruptGraceMs: positiveInteger(options.interruptGraceMs, DEFAULT_INTERRUPT_GRACE_MS),
      stderrLimitBytes: positiveInteger(options.stderrLimitBytes, DEFAULT_STDERR_LIMIT_BYTES),
    };
    this.buffer = options.buffer ?? new EventBuffer();
    this.#spawnProcess = options.spawnProcess ?? ((command, args, spawnOptions) =>
      nodeSpawn(command, args, { ...spawnOptions, stdio: ["pipe", "pipe", "pipe"] }));
  }

  async spawn(request: SpawnRequest): Promise<AdapterTurn> {
    validateRequest(request.model, request.cwd);
    const policies = codexPolicies(request.env);
    const session = this.#launch(request);
    try {
      return await this.#spawnThread(session, request, policies);
    } catch (error) {
      this.#retire(session);
      throw error;
    }
  }

  async #spawnThread(session: CodexSession, request: SpawnRequest, policies: ReturnType<typeof codexPolicies>): Promise<AdapterTurn> {
    await this.#handshake(session);
    const threadStart = await this.#request(session, "thread/start", {
      cwd: request.cwd,
      model: request.model,
      ...(request.modelProvider === undefined ? {} : { modelProvider: request.modelProvider }),
      ...threadPolicies(policies),
    });
    const threadId = requireString(get(threadStart, "thread", "id"), "thread/start response thread.id");
    session.threadId = threadId;
    this.#sessions.set(threadId, session);
    this.#launches.delete(session);
    this.#emit(session, "thread.started", { threadId });
    this.#reportReviewer(session, threadStart.approvalsReviewer);
    await this.#startTurn(session, request.prompt, request.timeoutMs, request.reasoningEffort, turnPolicies(policies, request.cwd));
    return { agentId: threadId, turnId: requireString(session.currentTurn.id, "turn id"), backend: this.backend };
  }

  async resume(request: ResumeRequest): Promise<AdapterTurn> {
    validateRequest(request.model, request.cwd);
    const policies = codexPolicies(request.env);
    const existing = this.#sessions.get(request.agentId);
    if (existing && !existing.exited && !existing.reaping) {
      if (!existing.currentTurn.terminal) {
        throw new CodexAdapterError(`Codex thread ${request.agentId} already has an active turn`, { agentId: request.agentId });
      }
      await this.#startTurn(existing, request.prompt, request.timeoutMs, request.reasoningEffort, turnPolicies(policies, request.cwd));
      return { agentId: request.agentId, turnId: requireString(existing.currentTurn.id, "turn id"), backend: this.backend };
    }
    const session = this.#launch({ cwd: request.cwd, model: request.model, env: request.env }, request.agentId);
    try {
      return await this.#resumeThread(session, request, policies);
    } catch (error) {
      this.#retire(session);
      throw error;
    }
  }

  async #resumeThread(session: CodexSession, request: ResumeRequest, policies: ReturnType<typeof codexPolicies>): Promise<AdapterTurn> {
    await this.#handshake(session);
    const resumed = await this.#request(session, "thread/resume", {
      threadId: request.agentId,
      excludeTurns: true,
      ...(request.modelProvider === undefined ? {} : { modelProvider: request.modelProvider }),
      ...threadPolicies(policies),
    });
    const threadId = requireString(get(resumed, "thread", "id"), "thread/resume response thread.id");
    if (threadId !== request.agentId) {
      this.#terminate(session);
      throw new CodexAdapterError("Codex resumed with a different thread ID", { expected: request.agentId, actual: threadId });
    }
    session.threadId = threadId;
    this.#sessions.set(threadId, session);
    this.#launches.delete(session);
    this.#reportReviewer(session, resumed.approvalsReviewer);
    await this.#startTurn(session, request.prompt, request.timeoutMs, request.reasoningEffort, turnPolicies(policies, request.cwd));
    return { agentId: threadId, turnId: requireString(session.currentTurn.id, "turn id"), backend: this.backend };
  }

  async interrupt(agentId: string): Promise<void> {
    const session = this.#requireSession(agentId);
    const turn = session.currentTurn;
    if (turn.terminal) return;
    if (turn.interruptPromise) return turn.interruptPromise;
    turn.interruptRequested = true;
    // The group signal below reaches the app-server itself, so a later resume must relaunch it.
    session.reaping = true;
    // turn/interrupt does not reap shells Codex already spawned (cargo, check_task).
    // Signal the whole process group first; the protocol interrupt is best-effort after that.
    this.#signalGroup(session, "SIGTERM");
    turn.interruptPromise = (async () => {
      try {
        await this.#request(session, "turn/interrupt", { threadId: agentId, turnId: turn.id });
      } catch {
        // The process group is already dying.
      }
      await new Promise<void>((resolve) => {
        if (turn.terminal) return resolve();
        const timer = setTimeout(() => resolve(), this.#options.interruptGraceMs);
        timer.unref();
        const check = setInterval(() => {
          if (turn.terminal) {
            clearTimeout(timer);
            clearInterval(check);
            resolve();
          }
        }, 20);
        check.unref();
      });
      if (!turn.terminal) {
        this.#signalGroup(session, "SIGKILL");
        this.#completeTurn(session, turn.timedOut ? "failed" : "interrupted");
      }
    })();
    return turn.interruptPromise;
  }

  events(agentId: string, options: EventOptions = {}): AsyncIterable<AgentEvent> {
    return this.buffer.subscribe(agentId, options.since ?? 0, options.signal);
  }

  async approve(agentId: string, resolution: ApprovalResolution): Promise<void> {
    const session = this.#requireSession(agentId);
    const pending = session.pendingApprovals.get(resolution.requestId);
    if (!pending) {
      throw new CodexAdapterError(`No pending Codex approval ${resolution.requestId} for ${agentId}`, { agentId, requestId: resolution.requestId });
    }
    const decision = resolution.decision === "allow" ? "accept"
      : resolution.decision === "allow_for_session" ? "acceptForSession"
      : "decline";
    this.#send(session, { id: pending.wireId, result: { decision } });
    session.pendingApprovals.delete(resolution.requestId);
  }

  liveness(agentId: string): AdapterLiveness {
    const session = this.#sessions.get(agentId);
    if (session === undefined) return { state: "unknown", reason: "no live Codex session" };
    if (session.exited || session.child.exitCode !== null || session.child.signalCode !== null) {
      return { state: "stale", reason: "Codex process exited" };
    }
    if (session.child.stdin.destroyed || !session.child.stdin.writable) {
      return { state: "stale", reason: "Codex stdin is no longer writable" };
    }
    return { state: "live" };
  }

  async close(agentId: string): Promise<void> {
    const session = this.#requireSession(agentId);
    session.reaping = true;
    if (!session.currentTurn.terminal) await this.interrupt(agentId);
    this.#disarmIdle(session);
    this.#terminate(session);
  }

  /**
   * Live view from a short-lived `codex app-server` (Codex runs one per thread, so none is shared):
   * the model catalog (`model/list`, hidden models included and marked), the signed-in plan's rate
   * limits (`account/rateLimits/read`), account token activity (`account/usage/read`), and the auth
   * mode (`account/read`). Each section fails on its own: with API-key auth there are no plan limits,
   * and that shows up under `errors` while the model list still comes back.
   */
  async providerInfo(signal?: AbortSignal, env?: Readonly<Record<string, string>>): Promise<ProviderInfo> {
    signal?.throwIfAborted();
    const session = this.#launch({ cwd: process.cwd(), model: "", ...(env === undefined ? {} : { env }) });
    const abort = (): void => this.#terminate(session);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      await this.#handshake(session);
      const section = <T>(name: string, work: Promise<T>) => withTimeout(work, this.#options.liveSectionTimeoutMs ?? DEFAULT_LIVE_SECTION_TIMEOUT_MS, `Codex ${name}`);
      const [models, limits, usage, account] = await Promise.allSettled([
        section("model/list", this.#listModels(session)),
        section("account/rateLimits/read", this.#request(session, "account/rateLimits/read", {})),
        section("account/usage/read", this.#request(session, "account/usage/read", {})),
        section("account/read", this.#request(session, "account/read", {})),
      ]);
      const errors: Record<string, string> = {};
      const settled = <T>(name: string, result: PromiseSettledResult<unknown>, map: (value: unknown) => T): T | undefined => {
        if (result.status === "fulfilled") return map(result.value);
        errors[name] = describeError(result.reason);
        return undefined;
      };
      const catalog = settled("models", models, (value) => value as readonly Readonly<Record<string, unknown>>[]);
      const auth = settled("auth", account, summarizeAccount);
      const usageLimits = settled("usage_limits", limits, summarizeRateLimits);
      const accountUsage = settled("account_usage", usage, summarizeAccountUsage);
      const defaultModel = catalog?.find((model) => model.isDefault === true);
      return {
        ...(auth === undefined ? {} : { auth }),
        ...(typeof defaultModel?.id === "string" ? { default_model: defaultModel.id } : {}),
        ...(usageLimits === undefined ? {} : { usage_limits: usageLimits }),
        ...(accountUsage === undefined ? {} : { account_usage: accountUsage }),
        ...(catalog === undefined ? {} : { models: catalog.flatMap(summarizeCodexModel) }),
        ...(Object.keys(errors).length === 0 ? {} : { errors }),
      };
    } catch (error) {
      if (signal?.aborted) throw new CodexAdapterError("Codex live query was aborted", { reason: describeError(signal.reason) });
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
      await this.#reap(session);
    }
  }

  /** Codex keeps its ChatGPT login in `CODEX_HOME`, so a different home is a different account. */
  accountOf(env: Readonly<Record<string, string>>): string | undefined {
    const home = env["CODEX_HOME"];
    if (home === undefined || home.trim() === "") return undefined;
    const defaultHome = this.#options.env?.["CODEX_HOME"] ?? process.env["CODEX_HOME"] ?? join(homedir(), ".codex");
    const account = resolve(home);
    return account === resolve(defaultHome) ? undefined : account;
  }

  /**
   * Stop a `providerInfo` app-server: SIGTERM, a short grace, then SIGKILL the process group. It
   * stays tracked (so `closeAll` still reaches it) until its exit is observed.
   */
  async #reap(session: CodexSession): Promise<void> {
    const exited = new Promise<void>((resolve) => {
      if (session.exited) resolve();
      else session.child.once("exit", () => resolve());
    });
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      if (session.exited) break;
      this.#signalGroup(session, signal);
      await Promise.race([exited, delay(this.#options.probeReapGraceMs ?? DEFAULT_PROBE_REAP_GRACE_MS)]);
    }
    // The leader can exit on SIGTERM while a descendant that ignores it (a shell, an MCP server)
    // stays in the group. Kill whatever is left right away, while the group id cannot have been reused.
    if (session.exited) signalOrphanedGroup(session.child, "SIGKILL");
    if (session.exited) this.#launches.delete(session);
    else session.child.once("exit", () => this.#launches.delete(session));
  }

  /** Every `model/list` page, following `nextCursor`. */
  async #listModels(session: CodexSession): Promise<readonly Readonly<Record<string, unknown>>[]> {
    const models: Readonly<Record<string, unknown>>[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_MODEL_PAGES; page += 1) {
      const response = await this.#request(session, "model/list", { includeHidden: true, ...(cursor === undefined ? {} : { cursor }) });
      if (Array.isArray(response.data)) models.push(...response.data.filter(isRecord));
      cursor = typeof response.nextCursor === "string" && response.nextCursor !== "" ? response.nextCursor : undefined;
      if (cursor === undefined) break;
    }
    return models;
  }

  /** SIGTERM every app-server, then SIGKILL what is still running after the grace period. */
  async closeAll(): Promise<void> {
    const live = [...new Set([...this.#sessions.values(), ...this.#launches])].filter((session) => !session.exited);
    for (const session of live) {
      this.#disarmIdle(session);
      session.reaping = true;
    }
    await Promise.all(live.map((session) => this.#reap(session)));
  }

  /**
   * `request.env` is the agent definition's `env:` (plus the bridge's depth variable). Setting
   * `CODEX_HOME` there points an agent at another Codex home, and so another signed-in account.
   */
  #launch(request: Pick<SpawnRequest, "cwd" | "model"> & { readonly env?: SpawnRequest["env"] }, expectedThreadId?: string): CodexSession {
    const child = this.#spawnProcess(this.#options.executable, [...this.#options.executableArgs], {
      cwd: request.cwd,
      env: { ...process.env, ...this.#options.env, ...request.env },
      shell: false,
      windowsHide: true,
      // Own process group so stop and timeout can reap shells Codex spawned.
      detached: true,
    });
    const session: CodexSession = {
      ...(expectedThreadId === undefined ? {} : { expectedThreadId }),
      requestModel: request.model,
      cwd: request.cwd,
      child,
      ready: deferred<string>(),
      outgoing: new Map(),
      pendingApprovals: new Map(),
      startedItems: new Map(),
      completedToolIds: new Set(),
      currentTurn: { terminal: false, interruptRequested: false, timedOut: false },
      stdoutBuffer: "",
      stderr: "",
      nextRequestId: 1,
      exited: false,
    };
    this.#launches.add(session);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.#onStdout(session, chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      session.stderr = boundedAppend(session.stderr, chunk, this.#options.stderrLimitBytes);
    });
    child.on("error", (error) => this.#onProcessError(session, error));
    child.on("exit", (code, signal) => this.#onExit(session, code, signal));
    return session;
  }

  async #handshake(session: CodexSession): Promise<void> {
    const timer = setTimeout(() => {
      this.#terminate(session);
    }, this.#options.initTimeoutMs);
    timer.unref();
    try {
      await this.#request(session, "initialize", { clientInfo: { name: "subagent-mcp", version: "0.1.0" } });
      this.#send(session, { method: "initialized" });
    } finally {
      clearTimeout(timer);
    }
  }

  async #startTurn(session: CodexSession, prompt: string, timeoutMs?: number, reasoningEffort?: string, overrides: Record<string, unknown> = {}): Promise<void> {
    if (!session.threadId) throw new CodexAdapterError("Cannot start a Codex turn before thread/start resolves");
    this.#disarmIdle(session);
    session.currentTurn = { terminal: false, interruptRequested: false, timedOut: false };
    delete session.lastUsage;
    delete session.turnUsageBase;
    delete session.turnUsageUnknown;
    const turn = session.currentTurn;
    try {
      const started = await this.#request(session, "turn/start", {
        threadId: session.threadId,
        input: [{ type: "text", text: prompt }],
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        ...overrides,
      });
      turn.id = requireString(get(started, "turn", "id"), "turn/start response turn.id");
    } catch (error) {
      turn.terminal = true;
      this.#armIdle(session);
      throw error;
    }
    const turnId = turn.id;
    if (timeoutMs !== undefined) {
      session.currentTurn.timeout = setTimeout(() => {
        if (session.currentTurn.id !== turnId || session.currentTurn.terminal) return;
        session.currentTurn.timedOut = true;
        this.#emit(session, "error", { code: "CODEX_TURN_TIMEOUT", message: `Codex turn exceeded ${timeoutMs}ms`, fatal: true, details: { turnId } });
        this.#signalGroup(session, "SIGTERM");
        void this.interrupt(session.threadId ?? "").catch(() => this.#terminate(session));
      }, timeoutMs);
      session.currentTurn.timeout.unref();
    }
  }

  #onStdout(session: CodexSession, chunk: string): void {
    session.stdoutBuffer += chunk;
    let newline = session.stdoutBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = session.stdoutBuffer.slice(0, newline).replace(/\r$/, "");
      session.stdoutBuffer = session.stdoutBuffer.slice(newline + 1);
      if (line.trim() !== "") {
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch (error) {
          this.#protocolFailure(session, "Malformed JSON on Codex stdout", {
            parseError: error instanceof Error ? error.message : String(error),
          });
          return;
        }
        if (!isRecord(message)) {
          this.#protocolFailure(session, "Codex stdout message is not an object");
          return;
        }
        this.#onMessage(session, message);
      }
      newline = session.stdoutBuffer.indexOf("\n");
    }
  }

  #onMessage(session: CodexSession, message: Readonly<Record<string, unknown>>): void {
    const id = message.id;
    const method = message.method;
    if (typeof method !== "string") {
      // response to one of our outgoing requests
      if (typeof id !== "number" && typeof id !== "string") return;
      const pending = session.outgoing.get(Number(id));
      if (!pending || pending.settled) return;
      pending.settled = true;
      if (isRecord(message.error)) {
        pending.reject(new CodexAdapterError(`Codex request ${String(id)} failed`, { error: message.error }));
      } else {
        pending.resolve(isRecord(message.result) ? message.result : {});
      }
      return;
    }
    if (id !== undefined) {
      this.#onServerRequest(session, method, id, isRecord(message.params) ? message.params : {});
      return;
    }
    this.#onNotification(session, method, isRecord(message.params) ? message.params : {});
  }

  #onServerRequest(session: CodexSession, method: string, id: unknown, params: Readonly<Record<string, unknown>>): void {
    const wireId = typeof id === "number" || typeof id === "string" ? id : undefined;
    if (wireId === undefined) return;
    if (method === "item/permissions/requestApproval") {
      this.#send(session, { id: wireId, result: { permissions: {}, scope: "turn" } });
      if (session.threadId) {
        this.#emit(session, "error", {
          code: "CODEX_UNSUPPORTED_PERMISSION_REQUEST",
          message: "Codex requested additional permissions. subagent-mcp denied the request because it does not support granting permission profiles.",
          fatal: false,
          persists: true,
          details: { method },
        });
      }
      return;
    }
    if (!["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "execCommandApproval", "applyPatchApproval"].includes(method)) {
      return; // unhandled server request kinds (e.g. requestUserInput) are out of scope for now
    }
    if (!session.threadId) return;
    const itemId = requireString(params.itemId, "approval request itemId");
    const requestId = String(wireId);
    if (session.pendingApprovals.has(requestId)) return;
    const relatedItem = session.startedItems.get(itemId);
    const toolName = method.includes("fileChange") || method === "applyPatchApproval" ? "fileChange" : "commandExecution";
    const command = typeof params.command === "string" ? params.command : extractCommandFromItem(relatedItem);
    const paths = extractPathsFromItem(relatedItem);
    const reason = typeof params.reason === "string" ? params.reason : undefined;
    session.pendingApprovals.set(requestId, { wireId, itemId, toolName, input: params });
    this.#emit(session, "approval.requested", {
      requestId,
      agentId: session.threadId,
      backend: this.backend,
      toolName,
      input: params,
      cwd: typeof params.cwd === "string" ? params.cwd : session.cwd,
      ...(command === undefined ? {} : { command }),
      ...(paths.length === 0 ? {} : { paths }),
      ...(reason === undefined ? {} : { reason }),
      requestedAt: new Date().toISOString(),
    });
  }

  #onNotification(session: CodexSession, method: string, params: Readonly<Record<string, unknown>>): void {
    switch (method) {
      case "thread/settings/updated": {
        if (params.threadId === session.threadId) this.#reportReviewer(session, get(params, "threadSettings", "approvalsReviewer"));
        return;
      }
      case "item/started": {
        const item = isRecord(params.item) ? params.item : undefined;
        if (!item || typeof item.id !== "string") return;
        session.startedItems.set(item.id, item);
        if (item.type === "commandExecution" || item.type === "fileChange") {
          this.#emit(session, "tool.start", { toolCallId: item.id, toolName: String(item.type), input: item });
        }
        return;
      }
      case "item/agentMessage/delta": {
        if (typeof params.delta === "string" && params.delta !== "") {
          this.#emit(session, "message.delta", { text: scanChildOutput(params.delta) });
        }
        return;
      }
      case "item/completed": {
        const item = isRecord(params.item) ? params.item : undefined;
        if (!item || typeof item.id !== "string") return;
        session.startedItems.set(item.id, item);
        if ((item.type === "commandExecution" || item.type === "fileChange") && !session.completedToolIds.has(item.id)) {
          session.completedToolIds.add(item.id);
          this.#emit(session, "tool.end", {
            toolCallId: item.id,
            toolName: String(item.type),
            status: item.status === "failed" ? "failed" : "completed",
            output: item,
          });
        }
        return;
      }
      case "thread/tokenUsage/updated": {
        // A finished turn's usage is final; a late update must not reopen it, and an update for another
        // turn (e.g. a straggler that lands after resume() began the next one) is not this turn's usage.
        // But `total` is the whole thread's running count, so keep the baseline current from either:
        // the next turn's fallback (no `last`) subtracts it, and a stale baseline would charge that turn
        // for these calls. Totals only grow, so an older notification never moves the baseline back.
        if (session.currentTurn.terminal || params.turnId !== session.currentTurn.id) {
          const lateTotal = tokenCounts(get(params, "tokenUsage", "total"));
          const known = session.threadTotal;
          if (lateTotal !== undefined && (known === undefined || lateTotal.inputTokens + lateTotal.outputTokens >= known.inputTokens + known.outputTokens)) {
            session.threadTotal = lateTotal;
          }
          return;
        }
        if (session.currentTurn.id !== undefined && params.turnId === session.currentTurn.id) {
          // `total` is cumulative for the whole thread and `last` is one model call, so a turn's usage
          // is the latest `total` minus the `total` before its first call (`total - last` on the first
          // update). That needs no cross-turn state, so a thread resumed in a new process is not
          // double-counted. Without `last`, the previous `total` seen here is the baseline; with
          // neither, the turn's usage is unknown and is left unreported rather than guessed.
          const total = tokenCounts(get(params, "tokenUsage", "total"));
          if (total === undefined) return;
          const previousTotal = session.threadTotal;
          session.threadTotal = total;
          if (session.turnUsageUnknown) return;
          if (session.turnUsageBase === undefined) {
            const last = tokenCounts(get(params, "tokenUsage", "last"));
            const base = last !== undefined ? subtractCounts(total, last) : previousTotal;
            if (base === undefined) {
              session.turnUsageUnknown = true;
              return;
            }
            session.turnUsageBase = base;
          }
          session.lastUsage = toUsage(subtractCounts(total, session.turnUsageBase));
          if (session.threadId !== undefined) {
            const turnId = session.currentTurn.id;
            this.#emit(session, "usage.updated", { ...(turnId === undefined ? {} : { turnId }), usage: session.lastUsage });
          }
        }
        return;
      }
      case "turn/completed": {
        this.#onTurnCompleted(session, params);
        return;
      }
      default:
        return; // additive/unknown notifications are tolerated
    }
  }

  #reportReviewer(session: CodexSession, reviewer: unknown): void {
    if (session.threadId && isApprovalsReviewer(reviewer)) {
      this.#emit(session, "thread.settings.updated", { threadId: session.threadId, approvalsReviewer: reviewer });
    }
  }

  #onTurnCompleted(session: CodexSession, params: Readonly<Record<string, unknown>>): void {
    if (session.currentTurn.terminal) return;
    const turn = isRecord(params.turn) ? params.turn : undefined;
    if (!turn || typeof turn.status !== "string") {
      this.#protocolFailure(session, "Codex turn/completed lacks a turn.status");
      return;
    }
    const status = session.currentTurn.timedOut ? "failed"
      : turn.status === "completed" ? "completed"
      : turn.status === "interrupted" ? "interrupted"
      : "failed";
    if (status === "failed" && turn.status === "failed" && isRecord(turn.error)) {
      this.#emit(session, "error", {
        code: "CODEX_TURN_FAILED",
        message: scanChildOutput(typeof turn.error.message === "string" ? turn.error.message : "Codex turn failed"),
        fatal: false,
      });
    }
    const items = Array.isArray(turn.items) ? turn.items : [];
    const finalMessage = [...items].reverse().find(
      (item): item is Readonly<Record<string, unknown>> => isRecord(item) && item.type === "agentMessage" && typeof item.text === "string",
    );
    const finalText = typeof finalMessage?.text === "string" ? scanChildOutput(finalMessage.text) : undefined;
    this.#completeTurn(session, status, finalText, session.lastUsage);
  }

  #completeTurn(session: CodexSession, status: NormalizedEventData["turn.completed"]["status"], finalText?: string, usage: Usage | undefined = session.lastUsage): void {
    if (session.currentTurn.terminal) return;
    session.currentTurn.terminal = true;
    if (session.currentTurn.timeout) clearTimeout(session.currentTurn.timeout);
    for (const [requestId, pending] of session.pendingApprovals) {
      if (!session.completedToolIds.has(pending.itemId)) {
        session.completedToolIds.add(pending.itemId);
        this.#emit(session, "tool.end", { toolCallId: pending.itemId, toolName: pending.toolName, status: status === "interrupted" ? "cancelled" : "denied" });
      }
      session.pendingApprovals.delete(requestId);
    }
    this.#emit(session, "turn.completed", {
      turnId: requireString(session.currentTurn.id, "turn id"),
      status,
      ...(finalText === undefined ? {} : { finalText }),
      ...(usage === undefined ? {} : { usage }),
    });
    this.#armIdle(session);
  }

  #armIdle(session: CodexSession): void {
    this.#disarmIdle(session);
    if (session.exited) return;
    const timer = setTimeout(() => {
      delete session.idleTimer;
      if (session.exited || !session.currentTurn.terminal) return;
      this.#retire(session);
    }, this.#options.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS);
    timer.unref();
    session.idleTimer = timer;
  }

  /** Stop reusing this app-server and reap it: SIGTERM, then SIGKILL after the grace period. */
  #retire(session: CodexSession): void {
    this.#disarmIdle(session);
    if (session.reaping && session.exited) return;
    session.reaping = true;
    void this.#reap(session);
  }

  #disarmIdle(session: CodexSession): void {
    if (session.idleTimer === undefined) return;
    clearTimeout(session.idleTimer);
    delete session.idleTimer;
  }

  #request(session: CodexSession, method: string, params: Readonly<Record<string, unknown>>): Promise<Readonly<Record<string, unknown>>> {
    const id = session.nextRequestId++;
    const pending = deferred<Readonly<Record<string, unknown>>>();
    session.outgoing.set(id, pending);
    this.#send(session, { id, method, params });
    return pending.promise;
  }

  #send(session: CodexSession, value: Readonly<Record<string, unknown>>): void {
    if (session.exited || session.child.stdin.destroyed || !session.child.stdin.writable) {
      throw new CodexAdapterError("Codex stdin is not writable", { threadId: session.threadId ?? session.expectedThreadId });
    }
    session.child.stdin.write(`${JSON.stringify(value)}\n`, "utf8");
  }

  #onProcessError(session: CodexSession, error: Error): void {
    if (!session.ready.settled) {
      session.ready.settled = true;
      session.ready.reject(new CodexAdapterError(`Failed to start Codex: ${error.message}`, { executable: this.#options.executable }));
    }
    if (session.threadId && !session.currentTurn.terminal) {
      this.#emit(session, "error", { code: "CODEX_PROCESS_ERROR", message: error.message, fatal: true });
      this.#completeTurn(session, "failed");
    }
  }

  #onExit(session: CodexSession, code: number | null, signal: NodeJS.Signals | null): void {
    session.exited = true;
    this.#disarmIdle(session);
    for (const pending of session.outgoing.values()) {
      if (!pending.settled) {
        pending.settled = true;
        pending.reject(new CodexAdapterError("Codex process exited before responding", { code, signal }));
      }
    }
    if (session.threadId && !session.currentTurn.terminal) {
      const deliberate = session.currentTurn.timedOut || session.currentTurn.interruptRequested;
      if (!deliberate) {
        this.#emit(session, "error", {
          code: "CODEX_PROCESS_EXIT",
          message: "Codex process exited before the active turn completed",
          fatal: true,
          details: { code, signal, stderr: scanChildOutput(session.stderr) },
        });
      }
      this.#completeTurn(session, session.currentTurn.timedOut ? "failed" : session.currentTurn.interruptRequested ? "interrupted" : "failed");
    }
  }

  #protocolFailure(session: CodexSession, message: string, details?: Readonly<Record<string, unknown>>): void {
    const error = new CodexAdapterError(message, details);
    if (!session.ready.settled) {
      session.ready.settled = true;
      session.ready.reject(error);
    }
    if (session.threadId && !session.currentTurn.terminal) {
      this.#emit(session, "error", { code: "CODEX_PROTOCOL_ERROR", message, fatal: true, ...(details === undefined ? {} : { details }) });
      this.#completeTurn(session, "failed");
    }
    this.#terminate(session);
  }

  #emit<T extends NormalizedEventType>(session: CodexSession, type: T, data: NormalizedEventData[T]): AgentEvent<T> {
    if (!session.threadId) throw new CodexAdapterError(`Cannot emit ${type} before Codex thread is known`);
    return this.buffer.append({ type, agentId: session.threadId, backend: this.backend, data } as NewAgentEvent<T>) as AgentEvent<T>;
  }

  #requireSession(agentId: string): CodexSession {
    const session = this.#sessions.get(agentId);
    if (!session) throw new CodexAdapterError(`Unknown Codex thread ${agentId}`, { agentId });
    return session;
  }

  #signalGroup(session: CodexSession, signal: NodeJS.Signals): void {
    signalProcessGroup(session.child, signal);
  }

  #terminate(session: CodexSession): void {
    this.#signalGroup(session, "SIGTERM");
  }
}

function validateRequest(model: string, cwd: string): void {
  if (typeof model !== "string" || model.trim() === "") throw new CodexAdapterError("Codex requires an explicit model");
  if (typeof cwd !== "string" || cwd.trim() === "") throw new CodexAdapterError("Codex requires a cwd");
}

function positiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError("value must be a positive integer");
  return value;
}

function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (reason: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise, settled: false };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function get(record: Readonly<Record<string, unknown>>, ...path: readonly string[]): unknown {
  let current: unknown = record;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
}

function requireString(value: unknown, what: string): string {
  if (typeof value !== "string" || value === "") throw new CodexAdapterError(`Codex response is missing ${what}`);
  return value;
}

function extractCommandFromItem(item: Readonly<Record<string, unknown>> | undefined): string | undefined {
  return typeof item?.command === "string" ? item.command : undefined;
}

function extractPathsFromItem(item: Readonly<Record<string, unknown>> | undefined): readonly string[] {
  if (!item) return [];
  const paths = new Set<string>();
  const changes = item.changes;
  if (Array.isArray(changes)) {
    for (const change of changes) {
      if (isRecord(change) && typeof change.path === "string") paths.add(change.path);
    }
  }
  if (typeof item.path === "string") paths.add(item.path);
  return [...paths];
}

interface TokenCounts {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
}

/** A `TokenUsageBreakdown` (`thread/tokenUsage/updated`'s `total` or `last`), or undefined when it has no counts. */
function tokenCounts(breakdown: unknown): TokenCounts | undefined {
  if (!isRecord(breakdown)) return undefined;
  const count = (key: string): number | undefined => (typeof breakdown[key] === "number" ? breakdown[key] as number : undefined);
  const counts = [count("inputTokens"), count("outputTokens"), count("cachedInputTokens")];
  if (counts.every((value) => value === undefined)) return undefined;
  return { inputTokens: counts[0] ?? 0, outputTokens: counts[1] ?? 0, cachedInputTokens: counts[2] ?? 0 };
}

function subtractCounts(a: TokenCounts, b: TokenCounts): TokenCounts {
  return {
    inputTokens: Math.max(0, a.inputTokens - b.inputTokens),
    outputTokens: Math.max(0, a.outputTokens - b.outputTokens),
    cachedInputTokens: Math.max(0, a.cachedInputTokens - b.cachedInputTokens),
  };
}

function toUsage(counts: TokenCounts): Usage {
  return {
    inputTokens: counts.inputTokens,
    outputTokens: counts.outputTokens,
    cachedInputTokens: counts.cachedInputTokens,
    // Codex's inputTokens already includes the cached part.
    uncachedInputTokens: Math.max(0, counts.inputTokens - counts.cachedInputTokens),
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

/** Reject with a timeout error if `work` has not settled within `ms`. */
function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new CodexAdapterError(`${label} timed out after ${ms}ms`)), ms);
    timer.unref();
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}

function describeError(error: unknown): string {
  if (error instanceof CodexAdapterError && isRecord(error.details?.error) && typeof error.details.error.message === "string") {
    return `${error.message}: ${error.details.error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

/** One `model/list` entry, reduced to what routing needs. Codex does not report prices or context sizes here. */
function summarizeCodexModel(model: Readonly<Record<string, unknown>>): ProviderModel[] {
  const id = typeof model.id === "string" ? model.id : typeof model.model === "string" ? model.model : undefined;
  if (id === undefined) return [];
  const efforts = Array.isArray(model.supportedReasoningEfforts)
    ? model.supportedReasoningEfforts.flatMap((option: unknown) =>
      (isRecord(option) && typeof option.reasoningEffort === "string" ? [option.reasoningEffort] : []))
    : [];
  return [{
    id,
    ...(typeof model.displayName === "string" ? { name: model.displayName } : {}),
    ...(typeof model.description === "string" && model.description !== "" ? { description: model.description } : {}),
    ...(model.isDefault === true ? { default: true } : {}),
    ...(model.hidden === true ? { hidden: true } : {}),
    ...(efforts.length === 0 ? {} : { reasoning_efforts: efforts }),
    ...(typeof model.defaultReasoningEffort === "string" ? { default_effort: model.defaultReasoningEffort } : {}),
  }];
}

/** `account/read`, without the email address or account/workspace identifiers. */
function summarizeAccount(value: unknown): Readonly<Record<string, unknown>> {
  const account = isRecord(value) && isRecord(value.account) ? value.account : undefined;
  return {
    mode: typeof account?.type === "string" ? account.type : "none",
    ...(typeof account?.planType === "string" ? { plan: account.planType } : {}),
  };
}

/**
 * `account/rateLimits/read`: each metered bucket's windows (`usedPercent`, `resetsAt` epoch
 * seconds) become `percent_used`/`remaining_percent`/ISO `resets_at`, matching OpenCode's shape.
 */
function summarizeRateLimits(value: unknown): Readonly<Record<string, unknown>> {
  if (!isRecord(value)) return {};
  const byId = isRecord(value.rateLimitsByLimitId) ? value.rateLimitsByLimitId : undefined;
  const single = isRecord(value.rateLimits) ? value.rateLimits : undefined;
  const buckets: [string, Readonly<Record<string, unknown>>][] = byId !== undefined
    ? Object.entries(byId).flatMap(([id, snapshot]) => (isRecord(snapshot) ? [[id, snapshot]] : []))
    : single === undefined ? [] : [[typeof single.limitId === "string" ? single.limitId : "codex", single]];
  const plan = buckets.map(([, snapshot]) => snapshot.planType).find((planType) => typeof planType === "string");
  const resetCredits = isRecord(value.rateLimitResetCredits) ? value.rateLimitResetCredits : undefined;
  return {
    ...(typeof plan === "string" ? { plan } : {}),
    ...(typeof value.ordinaryUsageAllowed === "boolean" ? { usage_allowed: value.ordinaryUsageAllowed } : {}),
    limits: Object.fromEntries(buckets.map(([id, snapshot]) => [id, summarizeRateLimitSnapshot(snapshot)])),
    ...(typeof resetCredits?.availableCount === "number" ? { reset_credits_available: resetCredits.availableCount } : {}),
  };
}

function summarizeRateLimitSnapshot(snapshot: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const credits = isRecord(snapshot.credits) ? snapshot.credits : undefined;
  return {
    ...(typeof snapshot.limitName === "string" ? { name: snapshot.limitName } : {}),
    ...(isRecord(snapshot.primary) ? { primary: summarizeWindow(snapshot.primary) } : {}),
    ...(isRecord(snapshot.secondary) ? { secondary: summarizeWindow(snapshot.secondary) } : {}),
    limited: typeof snapshot.rateLimitReachedType === "string" || snapshot.spendControlReached === true,
    ...(typeof snapshot.rateLimitReachedType === "string" ? { limit_reached: snapshot.rateLimitReachedType } : {}),
    ...(credits === undefined
      ? {}
      : {
        credits: {
          ...(typeof credits.hasCredits === "boolean" ? { has_credits: credits.hasCredits } : {}),
          ...(typeof credits.unlimited === "boolean" ? { unlimited: credits.unlimited } : {}),
          ...(typeof credits.balance === "string" ? { balance: credits.balance } : {}),
        },
      }),
  };
}

function summarizeWindow(window: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const percent = typeof window.usedPercent === "number" ? window.usedPercent : undefined;
  return {
    ...(percent === undefined ? {} : { percent_used: percent, remaining_percent: Math.max(0, 100 - percent) }),
    ...(typeof window.windowDurationMins === "number" ? { window_minutes: window.windowDurationMins } : {}),
    ...(typeof window.resetsAt === "number" ? { resets_at: new Date(window.resetsAt * 1000).toISOString() } : {}),
  };
}

/** `account/usage/read`: lifetime summary plus the last week of daily token totals. */
function summarizeAccountUsage(value: unknown): Readonly<Record<string, unknown>> {
  if (!isRecord(value)) return {};
  const summary = isRecord(value.summary) ? value.summary : {};
  const daily = Array.isArray(value.dailyUsageBuckets)
    ? value.dailyUsageBuckets.flatMap((bucket: unknown) =>
      (isRecord(bucket) && typeof bucket.startDate === "string" && typeof bucket.tokens === "number"
        ? [{ date: bucket.startDate, tokens: bucket.tokens }]
        : []))
    : [];
  return {
    ...(typeof summary.lifetimeTokens === "number" ? { lifetime_tokens: summary.lifetimeTokens } : {}),
    ...(typeof summary.peakDailyTokens === "number" ? { peak_daily_tokens: summary.peakDailyTokens } : {}),
    ...(daily.length === 0 ? {} : { recent_daily_tokens: daily.slice(-DAILY_USAGE_DAYS) }),
  };
}

function boundedAppend(current: string, chunk: string, limit: number): string {
  const combined = current + chunk;
  if (Buffer.byteLength(combined) <= limit) return combined;
  const bytes = Buffer.from(combined);
  return `[stderr truncated]\n${bytes.subarray(Math.max(0, bytes.length - limit)).toString("utf8")}`;
}

const APPROVAL_POLICIES = new Set(["untrusted", "on-request", "never"]);
const SANDBOX_MODES = {
  workspaceWrite: "workspace-write",
  dangerFullAccess: "danger-full-access",
  readOnly: "read-only",
} as const;

type ApprovalsReviewer = NormalizedEventData["thread.settings.updated"]["approvalsReviewer"];
type SandboxMode = keyof typeof SANDBOX_MODES;

function isApprovalsReviewer(value: unknown): value is ApprovalsReviewer {
  return value === "user" || value === "auto_review" || value === "guardian_subagent";
}

function isSandboxMode(value: string): value is SandboxMode {
  return Object.hasOwn(SANDBOX_MODES, value);
}

function codexPolicies(env: Readonly<Record<string, string>> | undefined) {
  const approvalPolicy = env?.SUBAGENT_CODEX_APPROVAL_POLICY;
  const approvalsReviewer = env?.SUBAGENT_CODEX_APPROVALS_REVIEWER;
  const sandbox = env?.SUBAGENT_CODEX_SANDBOX;
  if (approvalPolicy !== undefined && !APPROVAL_POLICIES.has(approvalPolicy)) {
    throw new CodexAdapterError(`Unknown SUBAGENT_CODEX_APPROVAL_POLICY ${approvalPolicy}`);
  }
  if (approvalsReviewer !== undefined && !isApprovalsReviewer(approvalsReviewer)) {
    throw new CodexAdapterError(`Unknown SUBAGENT_CODEX_APPROVALS_REVIEWER ${approvalsReviewer}`);
  }
  if (sandbox !== undefined && !isSandboxMode(sandbox)) {
    throw new CodexAdapterError(`Unknown SUBAGENT_CODEX_SANDBOX ${sandbox}`);
  }
  return { approvalPolicy, approvalsReviewer, sandbox };
}

function threadPolicies({ approvalPolicy, approvalsReviewer, sandbox }: ReturnType<typeof codexPolicies>) {
  return {
    approvalPolicy: approvalPolicy ?? "on-request",
    approvalsReviewer,
    sandbox: sandbox === undefined ? undefined : SANDBOX_MODES[sandbox],
  };
}

function turnPolicies({ approvalPolicy, approvalsReviewer, sandbox }: ReturnType<typeof codexPolicies>, cwd: string) {
  const sandboxPolicy = sandbox === "workspaceWrite"
    ? { type: sandbox, networkAccess: false, writableRoots: [cwd], excludeTmpdirEnvVar: false, excludeSlashTmp: false }
    : sandbox === "readOnly" ? { type: sandbox, networkAccess: false }
    : sandbox === "dangerFullAccess" ? { type: sandbox }
    : undefined;
  return { approvalPolicy, approvalsReviewer, sandboxPolicy };
}
