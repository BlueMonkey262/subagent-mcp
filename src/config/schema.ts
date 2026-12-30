import type { Backend } from "../core/types.js";
import type { ModelPolicy } from "../core/model-policy.js";

export type PermissionDefault = "allow" | "deny" | "escalate";

/** Values accepted by `claude --permission-mode`. */
export const CLAUDE_PERMISSION_MODES = ["auto", "manual", "acceptEdits", "plan", "dontAsk", "bypassPermissions"] as const;
export type ClaudePermissionMode = (typeof CLAUDE_PERMISSION_MODES)[number];

export const VIBE_PERMISSION_MODES = ["ask", "accept-edits", "smart-approve", "auto-approve"] as const;
export type VibePermissionMode = (typeof VIBE_PERMISSION_MODES)[number];

export function isVibePermissionMode(value: unknown): value is VibePermissionMode {
  return typeof value === "string" && (VIBE_PERMISSION_MODES as readonly string[]).includes(value);
}

/** Used when an agent config sets no `permission.mode`. */
export const DEFAULT_CLAUDE_PERMISSION_MODE: ClaudePermissionMode = "auto";

export interface PermissionConfig {
  readonly allow: readonly string[];
  readonly deny: readonly string[];
  readonly default: PermissionDefault;
  /** Claude permission mode or Vibe approval policy, selected by backend. */
  readonly mode?: ClaudePermissionMode | VibePermissionMode;
}

export interface AgentConfig {
  readonly worktreeSetup?: readonly string[];
  readonly name: string;
  readonly backend: Backend;
  /** Pinned when present. Omission intentionally forces a model at spawn time. */
  readonly model?: string;
  /**
   * Pinned when present. Claude, Codex, Antigravity, and Copilot honor supported effort levels.
   * OpenCode v2 uses variants, Vibe uses session thinking, and Cursor uses model IDs.
   */
  readonly reasoningEffort?: string;
  /** Antigravity-only custom-agent name, passed to `agy --agent`. */
  readonly antigravityAgent?: string;
  /**
   * Vibe only: `cli` (default) runs headless `vibe -p`, which cannot ask for approval; `acp` runs
   * `vibe-acp` and routes each tool permission through the approval flow. Fixed per agent at spawn.
   */
  readonly vibeTransport?: "cli" | "acp";
  /** Vibe only: per-turn cap on prompt + completion tokens (`vibe --max-tokens`). */
  readonly vibeMaxTokens?: number;
  /**
   * Vibe only: per-turn cap in US dollars (`vibe --max-price`). Approximate: Vibe prices calls from
   * its own model price table, which Mistral notes may be missing or stale. Not a billing guarantee.
   */
  readonly vibeMaxPriceUsd?: number;
  /** Optional repo-relative definition file; resolved and audited before launch. */
  readonly antigravityAgentFile?: string;
  readonly description: string;
  readonly systemPrompt: string;
  readonly maxTurns?: number;
  /** Seconds, matching the human-authored frontmatter. */
  readonly timeout?: number;
  readonly permission: PermissionConfig;
  readonly env: Readonly<Record<string, string>>;
  readonly sourcePath: string;
}

export interface ModelEntry {
  /** Exact value accepted by a spawn call and passed to the backend. */
  readonly name: string;
  readonly defaultEffort?: string;
  readonly thinkingLevels?: readonly string[];
  /** Actual model id behind a Vibe or endpoint alias; absent for ordinary roster entries. */
  readonly upstreamModel?: string;
  /** Provider/backend version identifier for non-stationary routing records. */
  readonly version?: string;
  readonly description?: string;
  /**
   * Backend-specific model-provider override (Codex's `modelProvider` on `thread/start` /
   * `thread/resume`, resolved against `~/.codex/config.toml`'s `[model_providers.*]`). Vibe uses it to identify the alias when setting thinking.
   */
  readonly provider?: string;
}

export type ModelRoster = Readonly<Record<Backend, readonly ModelEntry[]>>;

/** Optional spend ceiling for one backend. `list_models` subtracts observed usage from these. */
export interface Allowance {
  readonly maxSpawns?: number;
  readonly maxInputTokens?: number;
  readonly maxOutputTokens?: number;
  readonly maxCostUsd?: number;
}

/**
 * Per-provider guard for models routed through OpenCode (`provider/model` ids), separate from the
 * global agent cap and from any backend's own plan limits.
 */
export interface ProviderLimit {
  /** Active agents using this provider at once; further spawns and resumes wait for a slot. */
  readonly maxConcurrent?: number;
  /** After a turn fails on a recognized rate limit, new turns for this provider wait this long. */
  readonly cooldownSeconds?: number;
}

export interface ServerLimits {
  readonly maxConcurrent: number;
  readonly codexResumeIdleMs: number;
  /** A running agent without a heartbeat or live backend probe for this long is reported stale. */
  readonly staleAgentMs: number;
  /** Default bounded wait for send_message before it returns a running receipt. */
  readonly sendMessageWaitMs: number;
  /** How late a persisted scheduled task may start before it is blocked as MISSED_START. */
  readonly scheduledGraceMs: number;
  readonly perBackendConcurrency: Readonly<Partial<Record<Backend, number>>>;
  /** `backend:model-glob` patterns; every matching rule applies as its own pool. */
  readonly perModelConcurrency: readonly ModelConcurrencyRule[];
  readonly allowances: Readonly<Partial<Record<Backend, Allowance>>>;
  /** Which backends and models are refused (see core/model-policy.ts). */
  readonly modelPolicy: ModelPolicy;
  /** Keyed by provider id (the part of an OpenCode model id before the first `/`). */
  readonly providerLimits: Readonly<Record<string, ProviderLimit>>;
}

export interface ModelConcurrencyRule {
  readonly pattern: string;
  readonly limit: number;
}

export interface ResolvedAgentConfig extends Omit<AgentConfig, "model"> {
  readonly model: string;
  /** From the matching roster entry's `provider`. Used by Codex and Vibe. */
  readonly modelProvider?: string;
  readonly vibeUpstreamModel?: string;
}
