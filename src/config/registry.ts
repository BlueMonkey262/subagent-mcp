import { readdir, readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { parse } from "yaml";

import { withEndpointModels } from "./endpoints.js";
import { ConfigurationError } from "../core/errors.js";
import {
  AGENT_DEPTH_ENV,
  DEFAULT_CODEX_RESUME_IDLE_MS,
  DEFAULT_SCHEDULED_GRACE_MS,
  DEFAULT_SEND_MESSAGE_WAIT_MS,
  DEFAULT_STALE_AGENT_MS,
  MAX_CONCURRENT_AGENTS,
} from "../core/limits.js";
import { BACKENDS, isBackend, type Backend } from "../core/types.js";
import { OPEN_POLICY, parseBackendList, parsePatternList, type ModelPolicy } from "../core/model-policy.js";
import {
  CLAUDE_PERMISSION_MODES,
  VIBE_PERMISSION_MODES,
  isVibePermissionMode,
  type AgentConfig,
  type Allowance,
  type ClaudePermissionMode,
  type ModelEntry,
  type ModelRoster,
  type ModelConcurrencyRule,
  type PermissionConfig,
  type PermissionDefault,
  type ProviderLimit,
  type ResolvedAgentConfig,
  type ServerLimits,
} from "./schema.js";

type UnknownRecord = Record<string, unknown>;

export interface RegistryLoadOptions {
  readonly agentsDirectory: string;
  readonly modelsFile: string;
}

export interface ResolveAgentOptions {
  readonly agent: string;
  readonly model?: string;
  readonly backend?: Backend;
  readonly reasoningEffort?: string;
  readonly resume?: boolean;
}

export interface AgentConfigSource {
  listAgents(): readonly AgentConfig[];
  resolveAgent(options: ResolveAgentOptions): ResolvedAgentConfig;
  listModels(backend?: Backend): Readonly<Record<Backend, readonly ModelEntry[]>> | readonly ModelEntry[];
  maxConcurrent(): number;
  codexResumeIdleMs(): number;
  staleAgentMs(): number;
  sendMessageWaitMs(): number;
  scheduledGraceMs(): number;
  perBackendConcurrency(): Readonly<Partial<Record<Backend, number>>>;
  perModelConcurrency(): readonly ModelConcurrencyRule[];
  allowances(): Readonly<Partial<Record<Backend, Allowance>>>;
  modelPolicy(): ModelPolicy;
  providerLimits(): Readonly<Record<string, ProviderLimit>>;
  configWarning(): string | undefined;
}

/** Backends added after the original roster format; a models.yaml may omit them. */
const LATER_BACKENDS = new Set<Backend>(["antigravity", "cursor", "copilot", "vibe"]);

export class ConfigRegistry implements AgentConfigSource {
  readonly #agents = new Map<string, AgentConfig>();

  constructor(
    agents: readonly AgentConfig[],
    readonly roster: ModelRoster,
    readonly limits: ServerLimits = defaultServerLimits(),
  ) {
    for (const agent of agents) {
      if (this.#agents.has(agent.name)) {
        throw new ConfigurationError(`Duplicate agent config name: ${agent.name}`);
      }
      this.#agents.set(agent.name, agent);
    }
  }

  listAgents(): readonly AgentConfig[] {
    return [...this.#agents.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  getAgent(name: string): AgentConfig {
    const agent = this.#agents.get(name);
    if (!agent) {
      const known = [...this.#agents.keys()].sort();
      throw new ConfigurationError(
        `Unknown agent config "${name}". Valid agents: ${formatList(known)}. Loaded from: ${formatList([...new Set(this.listAgents().map(agent => agent.sourcePath))])}`,
        { agent: name, validAgents: known },
      );
    }
    return agent;
  }

  listModels(backend?: Backend): Readonly<Record<Backend, readonly ModelEntry[]>> | readonly ModelEntry[] {
    return backend === undefined ? this.roster : this.roster[backend];
  }

  maxConcurrent(): number {
    return this.limits.maxConcurrent;
  }

  codexResumeIdleMs(): number {
    return this.limits.codexResumeIdleMs;
  }

  staleAgentMs(): number {
    return this.limits.staleAgentMs;
  }

  sendMessageWaitMs(): number {
    return this.limits.sendMessageWaitMs;
  }

  scheduledGraceMs(): number {
    return this.limits.scheduledGraceMs;
  }

  perBackendConcurrency(): Readonly<Partial<Record<Backend, number>>> {
    return this.limits.perBackendConcurrency;
  }

  perModelConcurrency(): readonly ModelConcurrencyRule[] {
    return this.limits.perModelConcurrency;
  }

  allowances(): Readonly<Partial<Record<Backend, Allowance>>> {
    return this.limits.allowances;
  }

  modelPolicy(): ModelPolicy {
    return this.limits.modelPolicy;
  }

  providerLimits(): Readonly<Record<string, ProviderLimit>> {
    return this.limits.providerLimits;
  }

  configWarning(): string | undefined {
    return undefined;
  }

  resolveAgent(options: ResolveAgentOptions): ResolvedAgentConfig {
    const agent = this.getAgent(options.agent);
    const backend = options.backend ?? agent.backend;
    if (agent.model !== undefined && options.model !== undefined && options.model !== agent.model) {
      throw new ConfigurationError(
        `Agent "${agent.name}" pins model "${agent.model}"; spawn cannot override it with "${options.model}"`,
        { agent: agent.name, pinnedModel: agent.model, requestedModel: options.model },
      );
    }
    const model = agent.model ?? options.model;
    if (model === undefined || model.trim() === "") {
      throw modelSelectionError(backend, undefined, this.roster[backend]);
    }
    const models = this.roster[backend];
    const modelEntry = models.find((candidate) => candidate.name === model);
    if (!modelEntry) {
      throw modelSelectionError(backend, model, models);
    }
    if (
      agent.reasoningEffort !== undefined &&
      options.reasoningEffort !== undefined &&
      options.reasoningEffort !== agent.reasoningEffort
    ) {
      throw new ConfigurationError(
        `Agent "${agent.name}" pins reasoningEffort "${agent.reasoningEffort}"; spawn cannot override it with "${options.reasoningEffort}"`,
        { agent: agent.name, pinnedReasoningEffort: agent.reasoningEffort, requestedReasoningEffort: options.reasoningEffort },
      );
    }
    const reasoningEffort = agent.reasoningEffort ?? options.reasoningEffort ?? (options.resume ? undefined : modelEntry.defaultEffort);
    if (reasoningEffort !== undefined && backend === "cursor") {
      throw new ConfigurationError(`Backend "cursor" does not honor effort "${reasoningEffort}". Cursor folds effort into the model id (for example grok-4.7-high).`, { backend, effort: reasoningEffort });
    }
    if (backend === "vibe" && reasoningEffort !== undefined) {
      if (!modelEntry.provider || !modelEntry.upstreamModel || !modelEntry.thinkingLevels?.length) {
        throw new ConfigurationError(`Vibe effort requires provider, upstreamModel and thinkingLevels for "${model}" in models.yaml. See list_models with live data after a CLI run.`);
      }
      if (!modelEntry.thinkingLevels.includes(reasoningEffort)) {
        throw new ConfigurationError(`Unsupported Vibe effort "${reasoningEffort}" for ${model}. Choose ${modelEntry.thinkingLevels.join(", ")}.`);
      }
    }
    if (agent.permission.mode !== undefined && isVibePermissionMode(agent.permission.mode) !== (backend === "vibe")) {
      throw new ConfigurationError(`Agent "${agent.name}" cannot use permission.mode "${agent.permission.mode}" on ${backend}`);
    }
    if (backend !== "vibe" && agent.vibeTransport !== undefined) {
      throw new ConfigurationError(
        `Agent "${agent.name}" sets vibeTransport, which only applies to the Vibe backend; it cannot run on ${backend}`,
        { agent: agent.name, backend },
      );
    }
    if (agent.vibeTransport === "acp" && agent.vibeMaxPriceUsd !== undefined) {
      throw new ConfigurationError(
        `Agent "${agent.name}" sets vibeMaxPriceUsd, which vibe-acp cannot enforce; remove it or use vibeTransport: cli`,
        { agent: agent.name },
      );
    }
    if (backend !== "vibe" && (agent.vibeMaxTokens !== undefined || agent.vibeMaxPriceUsd !== undefined)) {
      // A cap the chosen backend would silently drop overstates the protection; refuse instead.
      throw new ConfigurationError(
        `Agent "${agent.name}" sets vibeMaxTokens/vibeMaxPriceUsd, which only the Vibe backend enforces; it cannot run on ${backend}`,
        { agent: agent.name, backend },
      );
    }
    if (backend === "antigravity" && agent.antigravityAgent === undefined) {
      throw new ConfigurationError(
        `Agent "${agent.name}" uses the Antigravity backend but does not set antigravityAgent`,
        { agent: agent.name, backend },
      );
    }
    return {
      ...agent,
      backend,
      model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      ...(backend === "vibe" && modelEntry.upstreamModel ? { vibeUpstreamModel: modelEntry.upstreamModel } : {}),
      ...(modelEntry.provider === undefined ? {} : { modelProvider: modelEntry.provider }),
    };
  }
}

export function defaultServerLimits(): ServerLimits {
  return {
    maxConcurrent: MAX_CONCURRENT_AGENTS,
    codexResumeIdleMs: DEFAULT_CODEX_RESUME_IDLE_MS,
    staleAgentMs: DEFAULT_STALE_AGENT_MS,
    sendMessageWaitMs: DEFAULT_SEND_MESSAGE_WAIT_MS,
    scheduledGraceMs: DEFAULT_SCHEDULED_GRACE_MS,
    perBackendConcurrency: {},
    perModelConcurrency: [],
    allowances: {},
    modelPolicy: OPEN_POLICY,
    providerLimits: {},
  };
}

export interface RegistryLoadStatus {
  readonly registry: ConfigRegistry;
  /** True when the roster was loaded empty because no models file existed. */
  readonly modelsFileMissing: boolean;
}

export interface RegistryLoadOverrides extends RegistryLoadOptions {
  /** Load an empty roster instead of failing when `modelsFile` does not exist. */
  readonly allowMissingModels?: boolean;
}

export async function loadConfigRegistry(options: RegistryLoadOptions): Promise<ConfigRegistry> {
  return (await loadConfigRegistryWithStatus(options)).registry;
}

export async function loadConfigRegistryWithStatus(options: RegistryLoadOverrides): Promise<RegistryLoadStatus> {
  const [agents, models] = await Promise.all([
    loadAgentConfigs(options.agentsDirectory),
    loadModelsFileMaybe(options.modelsFile, options.allowMissingModels === true),
  ]);
  // With no models.yaml there is no roster to add endpoint models to either.
  const roster = models.missing ? models.file.roster : await withEndpointModels(models.file.roster);
  return { registry: new ConfigRegistry(agents, roster, models.file.limits), modelsFileMissing: models.missing };
}

async function loadModelsFileMaybe(path: string, allowMissing: boolean): Promise<{ file: ModelsFile; missing: boolean }> {
  try {
    return { file: await loadModelsFile(path), missing: false };
  } catch (error) {
    if (!allowMissing || !isErrno(error, "ENOENT")) throw error;
    return { file: { roster: emptyRoster(), limits: defaultServerLimits() }, missing: true };
  }
}

function emptyRoster(): ModelRoster {
  return { claude: [], codex: [], opencode: [], antigravity: [], cursor: [], copilot: [], vibe: [] };
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

const AGENT_CONFIG_SUFFIX = ".md";
const AGENT_EXAMPLE_SUFFIX = ".md.example";

export async function loadAgentConfigs(directory: string): Promise<readonly AgentConfig[]> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    throw new ConfigurationError(`Unable to read agent config directory ${directory}`, {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  // Real `<name>.md` configs win. A directory with none (this repo's bundled `.subagents/`) falls back to
  // the tracked `<name>.md.example` files that seed a person's own config.
  const pick = (suffix: string) => entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
    .map((entry) => resolve(directory, entry.name))
    .sort();
  const configs = pick(AGENT_CONFIG_SUFFIX);
  return Promise.all((configs.length > 0 ? configs : pick(AGENT_EXAMPLE_SUFFIX)).map(loadAgentConfig));
}

export async function loadAgentConfig(path: string): Promise<AgentConfig> {
  const text = await readFile(path, "utf8");
  const { frontmatter, body } = splitFrontmatter(text, path);
  const value = parseYamlObject(frontmatter, path);
  const name = requiredString(value, "name", path);
  const fileName = basename(path);
  const expectedName = fileName.endsWith(AGENT_EXAMPLE_SUFFIX)
    ? fileName.slice(0, -AGENT_EXAMPLE_SUFFIX.length)
    : basename(path, AGENT_CONFIG_SUFFIX);
  if (name !== expectedName) {
    throw new ConfigurationError(`Agent name "${name}" must match filename "${expectedName}.md"`, {
      path,
    });
  }
  const backendValue = value["backend"];
  if (!isBackend(backendValue)) {
    throw new ConfigurationError(`Invalid backend in ${path}; expected ${BACKENDS.join(", ")}`);
  }
  const model = optionalString(value, "model", path);
  const reasoningEffort = optionalString(value, "reasoningEffort", path);
  const antigravityAgent = optionalString(value, "antigravityAgent", path);
  const vibeTransport = optionalString(value, "vibeTransport", path);
  if (vibeTransport !== undefined && vibeTransport !== "cli" && vibeTransport !== "acp") {
    throw new ConfigurationError(`vibeTransport in ${path} must be "cli" or "acp"`);
  }
  const vibeMaxTokens = optionalPositiveInteger(value, "vibeMaxTokens", path);
  const vibeMaxPriceUsd = optionalPositiveNumber(value, "vibeMaxPriceUsd", path);
  const antigravityAgentFile = optionalString(value, "antigravityAgentFile", path);
  const description = requiredString(value, "description", path);
  const maxTurns = optionalPositiveInteger(value, "maxTurns", path);
  const timeout = optionalPositiveInteger(value, "timeout", path);
  const permission = parsePermission(value["permission"], path, backendValue);
  const worktreeSetup = value['worktreeSetup'];
  if (worktreeSetup !== undefined && (!Array.isArray(worktreeSetup) || worktreeSetup.some(command => typeof command !== 'string' || !command.trim()))) throw new ConfigurationError(`worktreeSetup must be an array of commands in ${path}`);
  const env = parseStringMap(value["env"], `${path}: env`);

  return {
    name,
    backend: backendValue,
    ...(model === undefined ? {} : { model }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(antigravityAgent === undefined ? {} : { antigravityAgent }),
    ...(vibeTransport === undefined ? {} : { vibeTransport: vibeTransport as "cli" | "acp" }),
    ...(vibeMaxTokens === undefined ? {} : { vibeMaxTokens }),
    ...(vibeMaxPriceUsd === undefined ? {} : { vibeMaxPriceUsd }),
    ...(antigravityAgentFile === undefined ? {} : { antigravityAgentFile }),
    description,
    systemPrompt: body.trim(),
    ...(maxTurns === undefined ? {} : { maxTurns }),
    ...(timeout === undefined ? {} : { timeout }),
    permission,
    env,
    ...(worktreeSetup === undefined ? {} : { worktreeSetup: worktreeSetup as string[] }),
    sourcePath: path,
  };
}

export interface ModelsFile {
  readonly roster: ModelRoster;
  readonly limits: ServerLimits;
}

export async function loadModelRoster(path: string): Promise<ModelRoster> {
  return (await loadModelsFile(path)).roster;
}

export async function loadModelsFile(path: string): Promise<ModelsFile> {
  const source = await readFile(path, "utf8");
  const root = parseYamlObject(source, path);
  const defaults = root["defaultEffort"] ?? {};
  if (!isRecord(defaults) || Object.keys(defaults).some(key => key !== "opencode" && key !== "vibe")) {
    throw new ConfigurationError(`${path}: defaultEffort must be a mapping keyed by opencode or vibe`);
  }
  const rawModels = isRecord(root["models"]) ? root["models"] : root;
  const roster = Object.fromEntries(
    BACKENDS.map((backend) => [
      backend,
      // Antigravity, Cursor, Copilot and Vibe were added after the original roster format. Let older projects
      // load until they deliberately add a model, while preserving strict array validation for
      // every key they do provide and for the pre-existing backends.
      LATER_BACKENDS.has(backend) && rawModels[backend] === undefined
        ? []
        : parseModelEntries(rawModels[backend], path, backend, optionalString(defaults, backend, path)),
    ]),
  ) as Record<Backend, readonly ModelEntry[]>;
  return { roster, limits: parseServerLimits(root, path) };
}

function parseModelEntries(value: unknown, path: string, backend: Backend, fallback?: string): readonly ModelEntry[] {
  if (!Array.isArray(value)) {
    throw new ConfigurationError(`${path}: models.${backend} must be an array (it may be empty)`);
  }
  const entries = value.map((item, index): ModelEntry => {
    if (typeof item === "string" && item.trim() !== "") item = { name: item };
    if (!isRecord(item)) {
      throw new ConfigurationError(`${path}: models.${backend}[${index}] must be a string or object`);
    }
    const name = requiredString(item, "name", `${path}: models.${backend}[${index}]`);
    const defaultEffort = backend === "opencode" || backend === "vibe" ? optionalString(item, "defaultEffort", path) ?? fallback : undefined;
    const upstreamModel = backend === "vibe" ? optionalString(item, "upstreamModel", path) : undefined;
    const thinkingLevels = backend === "vibe" ? stringArray(item["thinkingLevels"], `${path}: ${name}.thinkingLevels`) : [];
    const version = optionalString(item, "version", path);
    const description = optionalString(item, "description", path);
    const provider = optionalString(item, "provider", path);
    return {
      name,
      ...(defaultEffort === undefined ? {} : { defaultEffort }),
      ...(upstreamModel === undefined ? {} : { upstreamModel }),
      ...(thinkingLevels.length ? { thinkingLevels } : {}),
      ...(version === undefined ? {} : { version }),
      ...(description === undefined ? {} : { description }),
      ...(provider === undefined ? {} : { provider }),
    };
  });
  const duplicates = entries.filter((entry, index) => entries.findIndex((other) => other.name === entry.name) !== index);
  if (duplicates.length > 0) {
    throw new ConfigurationError(`${path}: duplicate ${backend} model names: ${formatList(duplicates.map((x) => x.name))}`);
  }
  return entries;
}

function parsePermission(value: unknown, path: string, backend: Backend): PermissionConfig {
  if (value === undefined) return { allow: [], deny: [], default: "escalate" };
  if (!isRecord(value)) throw new ConfigurationError(`${path}: permission must be an object`);
  const allow = stringArray(value["allow"], `${path}: permission.allow`);
  const deny = stringArray(value["deny"], `${path}: permission.deny`);
  const mode = value["mode"];
  const defaultValue = value["default"] ?? (mode === "auto-approve" ? "allow" : "escalate");
  if (!isPermissionDefault(defaultValue)) {
    throw new ConfigurationError(`${path}: permission.default must be allow, deny, or escalate`);
  }
  if (mode === undefined) return { allow, deny, default: defaultValue };
  if (backend === "vibe") {
    if (!isVibePermissionMode(mode)) {
      throw new ConfigurationError(`${path}: permission.mode must be one of ${VIBE_PERMISSION_MODES.join(", ")}`);
    }
    return { allow, deny, default: defaultValue, mode };
  }
  if (!isClaudePermissionMode(mode)) {
    throw new ConfigurationError(`${path}: permission.mode must be one of ${CLAUDE_PERMISSION_MODES.join(", ")}`);
  }
  return { allow, deny, default: defaultValue, mode };
}

function isClaudePermissionMode(value: unknown): value is ClaudePermissionMode {
  return typeof value === "string" && (CLAUDE_PERMISSION_MODES as readonly string[]).includes(value);
}

function splitFrontmatter(text: string, path: string): { frontmatter: string; body: string } {
  const normalized = text.replace(/^\uFEFF/, "");
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(normalized);
  if (!match) throw new ConfigurationError(`${path}: expected YAML frontmatter delimited by ---`);
  return { frontmatter: match[1] ?? "", body: match[2] ?? "" };
}

function parseYamlObject(source: string, path: string): UnknownRecord {
  let parsed: unknown;
  try {
    parsed = parse(source);
  } catch (error) {
    throw new ConfigurationError(`${path}: invalid YAML`, {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  if (!isRecord(parsed)) throw new ConfigurationError(`${path}: YAML root must be an object`);
  return parsed;
}

function requiredString(record: UnknownRecord, key: string, context: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new ConfigurationError(`${context}: ${key} must be a non-empty string`);
  }
  return value;
}

function optionalString(record: UnknownRecord, key: string, context: string): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new ConfigurationError(`${context}: ${key} must be a non-empty string when present`);
  }
  return value;
}

function optionalBoolean(record: UnknownRecord, key: string, context: string): boolean | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new ConfigurationError(`${context}: ${key} must be true or false`);
  return value;
}

function optionalPositiveInteger(record: UnknownRecord, key: string, context: string): number | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new ConfigurationError(`${context}: ${key} must be a positive integer`);
  }
  return value;
}

function parseStringMap(value: unknown, context: string): Readonly<Record<string, string>> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new ConfigurationError(`${context} must be an object`);
  const entries = Object.entries(value);
  if (entries.some(([, item]) => typeof item !== "string")) {
    throw new ConfigurationError(`${context} values must all be strings`);
  }
  if (entries.some(([key]) => key === AGENT_DEPTH_ENV)) {
    throw new ConfigurationError(`${context} must not set reserved variable ${AGENT_DEPTH_ENV}; depth is bridge-owned`);
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

function stringArray(value: unknown, context: string): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.trim() === "")) {
    throw new ConfigurationError(`${context} must be an array of non-empty strings`);
  }
  return value as string[];
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPermissionDefault(value: unknown): value is PermissionDefault {
  return value === "allow" || value === "deny" || value === "escalate";
}

function parseServerLimits(root: UnknownRecord, path: string): ServerLimits {
  const maxConcurrent = optionalPositiveInteger(root, "maxConcurrent", path) ?? MAX_CONCURRENT_AGENTS;
  const idleSeconds = optionalPositiveInteger(root, "codexResumeIdleSeconds", path);
  const staleSeconds = optionalPositiveInteger(root, "staleAgentSeconds", path);
  const sendWaitSeconds = optionalPositiveInteger(root, "sendMessageWaitSeconds", path);
  const scheduledGraceSeconds = optionalPositiveInteger(root, "scheduledGraceSeconds", path);
  return {
    maxConcurrent,
    codexResumeIdleMs: idleSeconds === undefined ? DEFAULT_CODEX_RESUME_IDLE_MS : idleSeconds * 1000,
    staleAgentMs: staleSeconds === undefined ? DEFAULT_STALE_AGENT_MS : staleSeconds * 1000,
    sendMessageWaitMs: sendWaitSeconds === undefined ? DEFAULT_SEND_MESSAGE_WAIT_MS : sendWaitSeconds * 1000,
    scheduledGraceMs: scheduledGraceSeconds === undefined ? DEFAULT_SCHEDULED_GRACE_MS : scheduledGraceSeconds * 1000,
    perBackendConcurrency: parsePerBackendConcurrency(root["perBackendConcurrency"], path),
    perModelConcurrency: parsePerModelConcurrency(root["perModelConcurrency"], path),
    allowances: parseAllowances(root["allowances"], path),
    modelPolicy: {
      blockClaudeModels: optionalBoolean(root, "blockClaudeModels", path) ?? false,
      disabledBackends: parseBackendList(stringArray(root["disabledBackends"], `${path}: disabledBackends`), `${path}: disabledBackends`),
      blockModels: parsePatternList(stringArray(root["blockModels"], `${path}: blockModels`), `${path}: blockModels`),
    },
    providerLimits: parseProviderLimits(root["providerLimits"], path),
  };
}

function parseProviderLimits(value: unknown, path: string): Readonly<Record<string, ProviderLimit>> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new ConfigurationError(`${path}: providerLimits must be an object keyed by provider id`);
  const limits: Record<string, ProviderLimit> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!/^[A-Za-z0-9._-]+$/.test(key)) {
      throw new ConfigurationError(`${path}: providerLimits.${key} is not a provider id (the part of an OpenCode model id before "/")`);
    }
    if (!isRecord(raw)) throw new ConfigurationError(`${path}: providerLimits.${key} must be an object`);
    const context = `${path}: providerLimits.${key}`;
    const unknown = Object.keys(raw).filter((field) => field !== "maxConcurrent" && field !== "cooldownSeconds");
    if (unknown.length > 0) throw new ConfigurationError(`${context}: unknown field(s) ${unknown.join(", ")}; expected maxConcurrent, cooldownSeconds`);
    const maxConcurrent = optionalPositiveInteger(raw, "maxConcurrent", context);
    const cooldownSeconds = optionalPositiveInteger(raw, "cooldownSeconds", context);
    limits[key] = {
      ...(maxConcurrent === undefined ? {} : { maxConcurrent }),
      ...(cooldownSeconds === undefined ? {} : { cooldownSeconds }),
    };
  }
  return limits;
}

function parsePerBackendConcurrency(value: unknown, path: string): Readonly<Partial<Record<Backend, number>>> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new ConfigurationError(`${path}: perBackendConcurrency must be an object`);
  const limits: Partial<Record<Backend, number>> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!isBackend(key)) {
      throw new ConfigurationError(`${path}: perBackendConcurrency.${key} is not a backend (${BACKENDS.join(", ")})`);
    }
    limits[key] = positiveIntegerValue(raw, `${path}: perBackendConcurrency.${key}`);
  }
  return limits;
}

function parsePerModelConcurrency(value: unknown, path: string): readonly ModelConcurrencyRule[] {
  if (value === undefined) return [];
  if (!isRecord(value)) throw new ConfigurationError(`${path}: perModelConcurrency must be an object`);
  return Object.entries(value).map(([key, raw]) => ({
    pattern: parsePatternList([key], `${path}: perModelConcurrency`)[0]!,
    limit: positiveIntegerValue(raw, `${path}: perModelConcurrency.${key}`),
  }));
}

function positiveIntegerValue(value: unknown, context: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new ConfigurationError(`${context} must be a positive integer`);
  }
  return value;
}

function parseAllowances(value: unknown, path: string): Readonly<Partial<Record<Backend, Allowance>>> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new ConfigurationError(`${path}: allowances must be an object`);
  const allowances: Partial<Record<Backend, Allowance>> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!isBackend(key)) {
      throw new ConfigurationError(`${path}: allowances.${key} is not a backend (${BACKENDS.join(", ")})`);
    }
    if (!isRecord(raw)) throw new ConfigurationError(`${path}: allowances.${key} must be an object`);
    const context = `${path}: allowances.${key}`;
    const maxSpawns = optionalPositiveInteger(raw, "maxSpawns", context);
    const maxInputTokens = optionalPositiveInteger(raw, "maxInputTokens", context);
    const maxOutputTokens = optionalPositiveInteger(raw, "maxOutputTokens", context);
    const maxCostUsd = optionalPositiveNumber(raw, "maxCostUsd", context);
    allowances[key] = {
      ...(maxSpawns === undefined ? {} : { maxSpawns }),
      ...(maxInputTokens === undefined ? {} : { maxInputTokens }),
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
      ...(maxCostUsd === undefined ? {} : { maxCostUsd }),
    };
  }
  return allowances;
}

function optionalPositiveNumber(record: UnknownRecord, key: string, context: string): number | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new ConfigurationError(`${context}: ${key} must be a positive number`);
  }
  return value;
}

function modelSelectionError(backend: Backend, requested: string | undefined, models: readonly ModelEntry[]): ConfigurationError {
  const valid = models.map((model) => model.name);
  const prefix = requested === undefined
    ? `No model selected for backend ${backend}`
    : `Unknown model "${requested}" for backend ${backend}`;
  return new ConfigurationError(`${prefix}. Valid models: ${formatList(valid)}`, {
    backend,
    ...(requested === undefined ? {} : { requested }),
    validModels: valid,
  });
}

function formatList(values: readonly string[]): string {
  return values.length === 0 ? "(none configured)" : values.join(", ");
}
