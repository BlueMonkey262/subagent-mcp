import { isVibePermissionMode, type PermissionConfig, type VibePermissionMode } from "../../config/schema.js";
import { SubagentError } from "../../core/errors.js";
import type { SpawnRequest } from "../adapter.js";

export class VibeAdapterError extends SubagentError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super(message, "VIBE_ADAPTER_ERROR", details);
  }
}

/**
 * Tool filter for the restricted profile: Vibe's file reader and search tool. Observed live on
 * Vibe 3.1.2, this filter does NOT hide Vibe's core tools (`bash`, `write_file`, `edit`,
 * `run_typescript`, `skill`); neither does `--disabled-tools`. What keeps the profile read-only is
 * the `ask` agent below: headless Vibe denies every call that needs approval (`tool_denied`),
 * including tool calls made from inside `run_typescript`, whose sandbox has no filesystem access
 * of its own. The filter is kept as a second layer for Vibe versions that honor it.
 */
export const VIBE_READ_ONLY_TOOLS = ["read_file", "grep"] as const;

/**
 * Builtin Vibe agent that runs no tool without approval except reads; headless mode denies the rest.
 * This is the enforcement for the restricted profile (see VIBE_READ_ONLY_TOOLS).
 */
export const VIBE_RESTRICTED_AGENT = "ask";

export type VibeProfile = "restricted" | "trusted" | VibePermissionMode;

export interface VibeArgumentRequest extends Pick<SpawnRequest, "model" | "cwd" | "permission" | "maxTurns" | "timeoutMs" | "vibeMaxTokens" | "vibeMaxPriceUsd"> {
  readonly outputDir: string;
}

/** Configs without a native policy retain the original CLI profiles. */
export function vibeProfile(permission: PermissionConfig): VibeProfile {
  return validateVibePermission(permission) ?? (permission.default === "allow" ? "trusted" : "restricted");
}

/**
 * argv for one headless Vibe run (`vibe -p`, one process per turn).
 *
 * - The prompt goes on stdin (`-p` with no text), so it is never visible in the process list and
 *   has no argv size limit. `-p` is last so clap cannot read a following flag as its value.
 * - `--model` only applies to a new session (Vibe rejects it on `--resume`); a resumed session
 *   keeps the model it was created with.
 * - `--workdir` is explicit so an inherited `VIBE_CWD` cannot move the run out of the
 *   supervisor-selected directory. Vibe's own `--worktree` is never used.
 * - `--time-limit` lets Vibe stop the turn itself and still write its export; the adapter keeps a
 *   hard backstop of its own.
 */
export function buildVibeArguments(request: VibeArgumentRequest, resumeId?: string): string[] {
  if (typeof request.model !== "string" || request.model.trim() === "") {
    throw new VibeAdapterError("Vibe requires an explicit model alias");
  }
  if (typeof request.cwd !== "string" || request.cwd.trim() === "") {
    throw new VibeAdapterError("Vibe requires a cwd");
  }
  if (typeof request.outputDir !== "string" || request.outputDir.trim() === "") {
    throw new VibeAdapterError("Vibe requires an output directory");
  }
  const profile = vibeProfile(request.permission);
  const args = [
    "--output", "streaming",
    "--output-dir", request.outputDir,
    "--workdir", request.cwd,
  ];
  if (resumeId === undefined) args.push("--model", request.model);
  else args.push("--resume", resumeId);
  if (request.maxTurns !== undefined) args.push("--max-turns", String(request.maxTurns));
  if (request.timeoutMs !== undefined) args.push("--time-limit", String(Math.max(1, Math.ceil(request.timeoutMs / 1000))));
  // Both count this run's root session and Vibe's own subagents; hitting one ends the turn as
  // token_limit / price_limit. --max-price is approximate (Vibe's price table may be stale).
  if (request.vibeMaxTokens !== undefined) args.push("--max-tokens", String(request.vibeMaxTokens));
  if (request.vibeMaxPriceUsd !== undefined) args.push("--max-price", String(request.vibeMaxPriceUsd));
  if (profile === "trusted") {
    // `--trust` loads the project's .vibe/ config and AGENTS.md. That config can run hooks and MCP
    // servers, which is no wider than what an auto-approved agent can already do in this directory.
    args.push("--auto-approve", "--trust");
  } else if (profile === "restricted") {
    args.push("--agent", VIBE_RESTRICTED_AGENT);
    for (const tool of VIBE_READ_ONLY_TOOLS) args.push("--enabled-tools", tool);
  } else {
    // A native approval policy does not opt into trusting project hooks or MCP servers.
    args.push("--approval-policy", profile);
  }
  args.push("-p");
  return args;
}

/** Only ACP in ask mode can route every governed call through the supervisor. */
export function validateVibePermission(permission: PermissionConfig, transport: "cli" | "acp" = "cli"): VibePermissionMode | undefined {
  if (!permission || !Array.isArray(permission.allow) || !Array.isArray(permission.deny)) {
    throw new VibeAdapterError("Vibe requires resolved permission rules");
  }
  const { mode } = permission;
  if (mode !== undefined && !isVibePermissionMode(mode)) {
    throw new VibeAdapterError(`Unsupported Vibe permission.mode "${mode}"`);
  }
  if (mode === "auto-approve" && permission.default !== "allow") {
    throw new VibeAdapterError("Vibe auto-approve requires permission.default: allow");
  }
  if (transport === "acp" && mode !== undefined && mode !== "auto-approve" && permission.default === "allow") {
    throw new VibeAdapterError("Use permission.default: escalate or deny for Vibe ACP approval prompts");
  }
  if ((transport === "cli" || (mode !== undefined && mode !== "ask")) && (permission.allow.length || permission.deny.length)) {
    throw new VibeAdapterError(
      `Vibe ${transport === "cli" ? "CLI" : mode} cannot enforce per-command permission rules. Use vibeTransport: acp with permission.mode: ask or leave both lists empty.`,
      { allow: permission.allow, deny: permission.deny },
    );
  }
  return mode;
}

/**
 * Fold the agent config's instructions into the first prompt. `--system-prompt-file` would replace
 * Vibe's own coding-agent instructions, so the subagent's role goes in the conversation instead,
 * where it stays for every resumed turn.
 */
export function composeVibePrompt(systemPrompt: string, prompt: string): string {
  const instructions = systemPrompt.trim();
  if (instructions === "") return prompt;
  return `<subagent_instructions>\n${instructions}\n</subagent_instructions>\n\n<task>\n${prompt}\n</task>`;
}

// Vibe 3.1.2 silently ignores sparse environment models. Re-state the alias identity
// so the environment layer can merge thinking without writing the shared config.
export function vibeEffortEnv(
  request: Pick<SpawnRequest, "model" | "modelProvider" | "vibeUpstreamModel" | "reasoningEffort">,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (request.reasoningEffort === undefined) return env;
  if (!request.modelProvider || !request.vibeUpstreamModel) throw new VibeAdapterError("Vibe effort needs provider and upstreamModel");
  if (Object.keys(env).some(key => /^VIBE_MODELS(?:__|$)/i.test(key))) {
    throw new VibeAdapterError("Vibe effort conflicts with an existing VIBE_MODELS override");
  }
  const model = { alias: request.model, name: request.vibeUpstreamModel, provider: request.modelProvider, thinking: request.reasoningEffort };
  return { ...env, VIBE_MODELS: JSON.stringify({ [request.model]: model }) };
}
