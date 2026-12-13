import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { matchesModelPattern } from "./core/model-policy.js";
import { CapacityError } from "./core/errors.js";
import { providerOf } from "./core/providers.js";
import type { Backend } from "./core/types.js";
import { MAX_CONCURRENT_AGENTS, type CapacityPoolView } from "./core/limits.js";
import type { OutcomeRecord } from "./routing/history.js";

interface Slot {
  id: string;
  worker: string;
  backend: Backend;
  model: string;
  held: number;
}

interface Limits {
  limit: number;
  pools: Record<string, number>;
}

export interface WorkerLease {
  id: string;
  pid: number;
  socket: string;
}

/** One private project database shared by the coordinator and all worker builds. */
export class GenerationState {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS workers (id TEXT PRIMARY KEY, pid INTEGER NOT NULL, socket TEXT NOT NULL, limits TEXT);
      CREATE TABLE IF NOT EXISTS slots (id TEXT PRIMARY KEY, worker TEXT NOT NULL, backend TEXT NOT NULL, model TEXT NOT NULL, held INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS names (name TEXT PRIMARY KEY, lane TEXT NOT NULL, owner TEXT NOT NULL, worker TEXT);
      CREATE TABLE IF NOT EXISTS usage (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ensemble_owners (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, name TEXT NOT NULL, worker TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ensemble_fingerprint ON ensemble_owners(fingerprint);
      CREATE TABLE IF NOT EXISTS routing_history (seq INTEGER PRIMARY KEY, backend TEXT NOT NULL, model TEXT NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS routing_model ON routing_history(backend, model, seq);
      CREATE TABLE IF NOT EXISTS shared_imports (name TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS cooldowns (provider TEXT PRIMARY KEY, until_ms INTEGER NOT NULL, spread_ms INTEGER NOT NULL);
    `);
  }

  close(): void { this.#db.close(); }

  #write<T>(run: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  workers(): WorkerLease[] {
    return this.#db.prepare("SELECT id, pid, socket FROM workers").all() as unknown as WorkerLease[];
  }

  addWorker(worker: WorkerLease): void {
    this.#db.prepare("INSERT INTO workers (id,pid,socket) VALUES (?,?,?)").run(worker.id, worker.pid, worker.socket);
  }

  /** Called only after the OS has reported the worker exited. */
  reapWorker(id: string): void {
    this.#write(() => {
      this.#db.prepare("DELETE FROM slots WHERE worker = ?").run(id);
      this.#db.prepare("DELETE FROM names WHERE worker = ?").run(id);
      this.#db.prepare("DELETE FROM ensemble_owners WHERE worker = ?").run(id);
      this.#db.prepare("DELETE FROM workers WHERE id = ?").run(id);
    });
  }

  setLimits(worker: string, limits: Limits): void {
    if (this.#db.prepare("UPDATE workers SET limits = ? WHERE id = ?").run(JSON.stringify(limits), worker).changes !== 1) {
      throw new Error("Worker lease was lost");
    }
  }

  #limits(): Limits {
    const live = this.#db.prepare("SELECT limits FROM workers WHERE limits IS NOT NULL").all();
    const limit = { limit: Infinity, pools: {} } as Limits;
    for (const row of live) {
      const config = JSON.parse(String(row.limits)) as Limits;
      limit.limit = Math.min(limit.limit, config.limit);
      for (const [pool, cap] of Object.entries(config.pools)) limit.pools[pool] = Math.min(limit.pools[pool] ?? Infinity, cap);
    }
    return live.length ? limit : { limit: MAX_CONCURRENT_AGENTS, pools: {} };
  }

  #slots(): Slot[] {
    return this.#db.prepare("SELECT * FROM slots ORDER BY rowid").all() as unknown as Slot[];
  }

  enqueue(worker: string, id: string, backend: Backend, model: string): void {
    this.#db.prepare("INSERT INTO slots VALUES (?,?,?,?,0)").run(id, worker, backend, model);
  }

  release(id: string): void {
    this.#db.prepare("DELETE FROM slots WHERE id = ?").run(id);
  }

  tryAcquire(id: string, immediate: boolean): boolean {
    return this.#write(() => {
      const slots = this.#slots();
      const active = slots.filter(slot => slot.held);
      const waiting = slots.filter(slot => !slot.held);
      const limits = this.#limits();
      if (active.length >= limits.limit) return false;
      if (immediate && waiting.length > 1) return false;
      const eligible = waiting.find(slot => Object.entries(limits.pools).every(([pool, limit]) =>
        !inPool(slot, pool) || active.filter(holder => inPool(holder, pool)).length < limit));
      if (eligible?.id !== id) return false;
      this.#db.prepare("UPDATE slots SET held = 1 WHERE id = ?").run(id);
      return true;
    });
  }

  counts(worker?: string): { active: number; waiting: number; pools: CapacityPoolView[]; limit: number } {
    const slots = this.#slots().filter(slot => worker === undefined || slot.worker === worker);
    const config = this.#limits();
    return {
      limit: config.limit,
      active: slots.filter(slot => slot.held).length,
      waiting: slots.filter(slot => !slot.held).length,
      pools: Object.entries(config.pools).sort(([left], [right]) => left.localeCompare(right)).map(([key, limit]) => ({
        key, limit,
        active: slots.filter(slot => slot.held && inPool(slot, key)).length,
        waiting: slots.filter(slot => !slot.held && inPool(slot, key)).length,
      })),
    };
  }

  nameTaken(name: string, lane?: string, owner?: string): boolean {
    const row = this.#db.prepare("SELECT lane, owner FROM names WHERE name = ?").get(name.toLowerCase());
    return row !== undefined && (row.lane !== lane || row.owner !== owner);
  }

  nameLane(name: string): string | undefined {
    return this.#db.prepare("SELECT lane FROM names WHERE name = ?").get(name.toLowerCase())?.lane as string | undefined;
  }

  claimName(name: string, lane: string, owner: string, worker?: string): boolean {
    return this.#db.prepare("INSERT OR IGNORE INTO names VALUES (?,?,?,?)").run(name.toLowerCase(), lane, owner, worker ?? null).changes === 1
      || !this.nameTaken(name, lane, owner);
  }

  transferName(name: string, lane: string, from: string, to: string): void {
    const updated = this.#db.prepare("UPDATE names SET owner = ?, worker = NULL WHERE name = ? AND lane = ? AND owner = ?")
      .run(to, name.toLowerCase(), lane, from);
    if (updated.changes !== 1) throw new Error("Agent name reservation was lost");
  }

  releaseName(name: string, lane: string, owner: string): void {
    this.#db.prepare("DELETE FROM names WHERE name = ? AND lane = ? AND owner = ?").run(name.toLowerCase(), lane, owner);
  }

  reconcileNames(lane: string, owners: ReadonlySet<string>): void {
    this.#write(() => {
      const names = this.#db.prepare("SELECT name, owner FROM names WHERE lane = ? AND worker IS NULL").all(lane);
      for (const row of names) {
        if (!owners.has(String(row.owner))) this.releaseName(String(row.name), lane, String(row.owner));
      }
    });
  }

  readUsage(): string | undefined {
    return this.#db.prepare("SELECT body FROM usage WHERE id = 1").get()?.body as string | undefined;
  }

  initializeUsage(body: string): void {
    this.#db.prepare("INSERT OR IGNORE INTO usage VALUES (1,?)").run(body);
  }

  updateUsage(apply: (body: string | undefined) => string): void {
    this.#write(() => this.#db.prepare("INSERT INTO usage VALUES (1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body")
      .run(apply(this.readUsage())));
  }

  activeEnsemble(fingerprint: string): { id: string; name: string } | undefined {
    return this.#db.prepare("SELECT id, name FROM ensemble_owners WHERE fingerprint = ? ORDER BY rowid LIMIT 1")
      .get(fingerprint) as { id: string; name: string } | undefined;
  }

  claimEnsemble(worker: string, id: string, fingerprint: string, name: string, allowDuplicate: boolean) {
    return this.#write(() => {
      const current = allowDuplicate ? undefined : this.activeEnsemble(fingerprint);
      if (current) return current;
      this.#db.prepare("INSERT OR IGNORE INTO ensemble_owners VALUES (?,?,?,?)").run(id, fingerprint, name, worker);
      return undefined;
    });
  }

  releaseEnsemble(worker: string, id: string): void {
    this.#db.prepare("DELETE FROM ensemble_owners WHERE id = ? AND worker = ?").run(id, worker);
  }

  historyImported(): boolean {
    return this.#db.prepare("SELECT name FROM shared_imports WHERE name = 'routing_history'").get() !== undefined;
  }

  importHistory(outcomes: readonly OutcomeRecord[]): void {
    this.#write(() => {
      if (this.historyImported()) return;
      for (const outcome of outcomes) this.recordOutcome(outcome);
      this.#db.prepare("INSERT INTO shared_imports VALUES ('routing_history')").run();
    });
  }

  recordOutcome(outcome: OutcomeRecord): void {
    this.#db.prepare("INSERT INTO routing_history (backend, model, body) VALUES (?,?,?)")
      .run(outcome.backend, outcome.model, JSON.stringify(outcome));
  }

  modelOutcomes(backend: Backend, model: string, limit: number): OutcomeRecord[] {
    const rows = this.#db.prepare("SELECT body FROM routing_history WHERE backend = ? AND model = ? ORDER BY seq DESC LIMIT ?")
      .all(backend, model, limit);
    return rows.map(row => JSON.parse(String(row.body)) as OutcomeRecord);
  }

  recentOutcomes(perModel: number): OutcomeRecord[] {
    const rows = this.#db.prepare(`SELECT body FROM (
      SELECT body, row_number() OVER (PARTITION BY backend, model ORDER BY seq DESC) AS position FROM routing_history
    ) WHERE position <= ?`).all(perModel);
    return rows.map(row => JSON.parse(String(row.body)) as OutcomeRecord);
  }

  cooldown(provider: string): { until: number; spread: number } {
    const row = this.#db.prepare("SELECT until_ms, spread_ms FROM cooldowns WHERE provider = ?").get(provider);
    return row ? { until: Number(row.until_ms), spread: Number(row.spread_ms) } : { until: 0, spread: 0 };
  }

  setCooldown(provider: string, until: number, spread: number): void {
    this.#db.prepare(`INSERT INTO cooldowns VALUES (?,?,?) ON CONFLICT(provider) DO UPDATE
      SET until_ms = excluded.until_ms, spread_ms = excluded.spread_ms WHERE excluded.until_ms > cooldowns.until_ms`).run(provider, until, spread);
  }
}

export class SharedAdmission {
  #stopping = false;
  #published: boolean;
  #limit: number;
  #pools: Record<string, number> = {};

  constructor(readonly state: GenerationState, readonly worker: string, limit: number, published = true) {
    this.#limit = limit;
    this.#published = published;
    this.#publish();
  }

  setLimit(limit: number): void { this.#limit = limit; this.#publish(); }
  setPools(pools: Record<string, number>): void { this.#pools = pools; this.#publish(); }
  activate(): void { this.#published = true; this.#publish(); }
  #publish(): void {
    if (this.#published) this.state.setLimits(this.worker, { limit: this.#limit, pools: this.#pools });
  }
  stop(): void { this.#stopping = true; }

  async acquire(backend: Backend, model: string, immediate: boolean): Promise<() => void> {
    if (this.#stopping) throw new CapacityError("Host is shutting down");
    const id = randomUUID();
    this.state.enqueue(this.worker, id, backend, model);
    try {
      while (!this.#stopping) {
        if (this.state.tryAcquire(id, immediate)) return () => this.state.release(id);
        if (immediate) throw new CapacityError("Project concurrency or pool limit reached");
        await new Promise(resolve => setTimeout(resolve, 75));
      }
      throw new CapacityError("Host is shutting down");
    } catch (error) {
      this.state.release(id);
      throw error;
    }
  }
}

function inPool(slot: Slot, pool: string): boolean {
  if (pool.startsWith("backend:")) return slot.backend === pool.slice(8);
  if (pool.startsWith("provider:")) return providerOf(slot.backend, slot.model) === pool.slice(9);
  return matchesModelPattern(pool.slice(6), slot.backend, slot.model);
}
