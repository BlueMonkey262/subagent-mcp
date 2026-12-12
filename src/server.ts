#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { callCodexHost, codexSpawnDefaults } from "./codex-defaults.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { fileURLToPath } from "node:url";

import {
  CHANNEL_CAPABILITY,
  CHANNEL_INSTRUCTIONS,
  createChannelNotifier,
  createEnsembleChannelNotifier,
} from "./channel.js";
import { resolveModelsFile } from "./config/models-file.js";
import { HostSession, runHost } from "./host.js";
import { installRoot } from "./install-paths.js";
import { attachSessionAfterInitialize } from "./session.js";
import { ServedCatalog, TOOL_CATALOG, validateToolInput } from "./tool-catalog.js";

async function main(): Promise<void> {
  if (process.env.SUBAGENT_MCP_ROUTER === "1") {
    const { runHostRouter } = await import("./host-router.js");
    await runHostRouter(installRoot());
    return;
  }
  if (process.env.SUBAGENT_MCP_HOST === "1") {
    await runHost();
    return;
  }
  const nested = !!process.env.SUBAGENT_MCP_DEPTH;
  const authenticatedChild = !!process.env.SUBAGENT_MCP_CHILD_TOKEN && !!process.env.SUBAGENT_MCP_PARENT_SOCKET;
  const cwd = process.cwd();
  const agentsDirectory = process.env.SUBAGENT_MCP_AGENTS_DIR ?? `${cwd}/.subagents`;
  const models = resolveModelsFile({ cwd });

  const server = new McpServer(
    { name: "subagent-mcp", version: "0.1.0" },
    { capabilities: { experimental: { [CHANNEL_CAPABILITY]: {} } }, instructions: CHANNEL_INSTRUCTIONS },
  );
  const host = new HostSession({
    cwd,
    agentsDirectory,
    ...(process.env.SUBAGENT_MCP_AGENTS_DIR ? {} : { fallbackAgentsDirectory: `${installRoot()}/.subagents` }),
    modelsFile: models.path,
    modelsFileChecked: models.checked,
    scriptPath: fileURLToPath(import.meta.url),
  });
  host.onDetached(createChannelNotifier(server.server));
  host.onEnsemble(createEnsembleChannelNotifier(server.server));
  if (!nested || authenticatedChild) await host.connect();
  const call = async (method: string, params?: unknown, timeoutMs = 0): Promise<unknown> => {
    const result = await host.call(method, params, timeoutMs);
    // A newer host's tools are already listed here, so its "reconnect for updated tools" warning is moot.
    const warning = catalog.servesHost(host.hostBuild()) && host.hostIsNewer() ? undefined : host.warning();
    return warning !== undefined && typeof result === "object" && result !== null && !Array.isArray(result)
      ? { ...result, host_warning: warning }
      : result;
  };

  // Tools come from the catalog the connected host serves, so a newer host's tools are listed without
  // reconnecting; until one answers (or with a host that predates tool_catalog), this build's own.
  const catalog = new ServedCatalog(
    { hostBuild: () => host.hostBuild(), fetch: () => host.call("tool_catalog") },
    () => server.server.sendToolListChanged(),
  );
  host.onAttach(() => void catalog.refresh());
  // After a restart the new host's tools are listed before answering, so its "/mcp" warning is moot.
  const restart = async (force: boolean): Promise<unknown> => {
    const result = await host.restart(force);
    await catalog.refresh();
    if (!(catalog.servesHost(host.hostBuild()) && host.hostIsNewer())) return result;
    const { host_warning: _moot, ...rest } = result;
    return rest;
  };
  if (!nested || authenticatedChild) void catalog.refresh();

  server.server.registerCapabilities({ tools: { listChanged: true } });
  server.server.setRequestHandler(ListToolsRequestSchema, async () => {
    if (nested && !authenticatedChild) return { tools: [] };
    await catalog.refresh();
    return {
      tools: catalog.tools.filter(tool => !nested || ["spawn_agent", "wait_for_agents", "get_agent_result", "get_agent_events"].includes(tool.name)).map((tool) => ({
        name: tool.name,
        ...(tool.title === undefined ? {} : { title: tool.title }),
        description: tool.name === "spawn_agent" && server.server.getClientVersion()?.name === "codex-mcp-client"
          ? tool.description.replace("blocks by default until it finishes or needs your approval", "runs in the background by default, allowing you to continue working; set run_in_background to false to wait for completion or approval")
          : tool.description,
        inputSchema: tool.inputSchema as { type: "object"; [key: string]: unknown },
      })),
    };
  });
  server.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (nested && !authenticatedChild) return failure("Nested delegation is disabled for this backend");
    await catalog.refresh();
    const name = request.params.name;
    const tool = catalog.tools.find((candidate) => candidate.name === name);
    if (tool === undefined) return failure(`Tool ${name} not found`);
    let input: unknown = codexSpawnDefaults(server.server.getClientVersion()?.name, name, request.params.arguments ?? {});
    // A host that serves the catalog checks arguments itself; this build checks its own tools, and the
    // tools it answers itself (restart_host), which never reach the host.
    const local = LOCAL_TOOLS.has(name);
    if (!catalog.servesHost(host.hostBuild()) || local) {
      const checked = validateToolInput(name, input);
      if (!checked.ok) return failure(checked.error);
      input = checked.value;
    }
    try {
      const meta = request.params._meta;
      const thread = server.server.getClientVersion()?.name === "codex-mcp-client" && isRecord(meta)
        && typeof meta["threadId"] === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(meta["threadId"])
        ? meta["threadId"] : undefined;
      const value = local ? await restart(isRecord(input) && input["force"] === true)
        : !nested && thread !== undefined && (name === "spawn_agent" || name === "send_message" || name === "start_ensemble")
          ? await callCodexHost(call, name, input, thread, tool.timeoutMs)
          : await call(name, input, tool.timeoutMs);
      return tool.format === "compact" ? toCompactContent(value) : toContent(value);
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
  });

  const transport = new StdioServerTransport();
  // Probes and non-Claude clients never attach; the queue is drained after initialize for Claude Code.
  if (!nested) attachSessionAfterInitialize(server.server, host);
  await server.connect(transport);

  // The host process owns the agents. Exiting this proxy must not kill them.
  const shutdown = (): void => {
    host.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

/**
 * Tools this front end answers itself. Decided by this build's catalog, never by a host's: a newer
 * host's `local` flag on a tool this build doesn't implement must not reach the restart path.
 */
const LOCAL_TOOLS = new Set(TOOL_CATALOG.filter((tool) => tool.local === true).map((tool) => tool.name));

/** A tool error as MCP reports it: the call succeeded, the tool did not. */
function failure(message: string): { content: { type: "text"; text: string }[]; isError: true } {
  return { content: [{ type: "text", text: message }], isError: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Ensemble responses are sized to a character budget, so they are sent without indentation. */
function toCompactContent(value: unknown): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

function toContent(value: unknown): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

main().catch((error) => {
  process.stderr.write(`subagent-mcp: fatal error: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
