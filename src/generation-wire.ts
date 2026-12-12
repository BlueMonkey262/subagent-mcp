import type { HostHello } from "./host.js";
import type { Supervisor } from "./supervisor.js";
import type { EnsembleManager } from "./ensemble/manager.js";

export type Row = Readonly<Record<string, unknown>>;

export interface WorkerInit {
  readonly protocol: number;
  readonly lane: string;
  readonly worker: string;
  readonly socket: string;
  readonly staged: boolean;
}

export interface WorkerView {
  readonly hello: HostHello;
  readonly agents: ReturnType<Supervisor["listAgents"]>;
  readonly aliases: ReturnType<Supervisor["taskAliases"]>;
  readonly ensembles: ReturnType<EnsembleManager["listRecords"]>;
  readonly overview: ReturnType<EnsembleManager["overview"]>;
  readonly concurrency: ReturnType<Supervisor["concurrency"]>;
  readonly pendingNotifications: boolean;
  readonly pendingCodexNotifications: boolean;
  readonly busy: boolean;
  readonly live: boolean;
  readonly configWarning?: string;
  readonly storageError?: string;
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Reply = { resolve: (result: unknown) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout };
interface ProcessChannel {
  readonly connected?: boolean;
  on(event: string, listener: (message: unknown) => void): unknown;
  send(message: Record<string, unknown>, callback: (error: Error | null) => void): unknown;
}

/** Private bidirectional RPC on the fork's inherited IPC channel, with no filesystem credential. */
export class GenerationPeer {
  readonly #pending = new Map<number, Reply>();
  #next = 0;
  #closed = false;

  constructor(readonly channel: ProcessChannel, readonly handle: (method: string, input: unknown) => Promise<unknown>) {
    channel.on("message", (message: unknown) => {
      if (!record(message) || typeof message.id !== "number") return;
      const id = message.id;
      if (typeof message.method === "string") {
        void Promise.resolve().then(() => handle(message.method as string, message.input)).then(
          result => this.#respond({ id, result }),
          error => this.#respond({ id, error: errorBody(error) }),
        );
        return;
      }
      const reply = this.#pending.get(id);
      if (!reply) return;
      this.#pending.delete(id);
      if (reply.timer) clearTimeout(reply.timer);
      if (record(message.error)) {
        const error = new Error(String(message.error.message));
        reply.reject(Object.assign(error, { code: message.error.code }));
      } else {
        reply.resolve(message.result);
      }
    });
    channel.on("disconnect", () => this.close());
    channel.on("exit", () => this.close());
    channel.on("error", () => this.close());
  }

  call<T>(method: string, input?: unknown, timeout = 0): Promise<T> {
    if (this.#closed || !this.channel.connected) return Promise.reject(new Error("Generation worker disconnected"));
    const id = ++this.#next;
    return new Promise<T>((resolve, reject) => {
      const timer = timeout > 0 ? setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Generation request ${method} timed out`));
      }, timeout) : undefined;
      timer?.unref();
      this.#pending.set(id, { resolve: result => resolve(result as T), reject, ...(timer ? { timer } : {}) });
      this.channel.send({ id, method, input }, error => {
        if (!error) return;
        this.#pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(error);
      });
    });
  }

  #respond(message: Record<string, unknown>): void {
    if (this.channel.connected) this.channel.send(message, () => undefined);
  }

  close(): void {
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error("Generation worker disconnected"));
    }
    this.#pending.clear();
  }
}

export function errorBody(error: unknown): { message: string; code?: string } {
  return {
    message: error instanceof Error ? error.message : String(error),
    ...(record(error) && typeof error.code === "string" ? { code: error.code } : {}),
  };
}
