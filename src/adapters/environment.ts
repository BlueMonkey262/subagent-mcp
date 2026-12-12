import { MAX_AGENT_DEPTH } from "../core/limits.js";
import type { Backend } from "../core/types.js";

const common = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TERM",
  "TMPDIR", "TMP", "TEMP", "TZ", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"];
const authentication: Record<Backend, string[]> = {
  claude: ["CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN"],
  codex: ["CODEX_HOME", "OPENAI_API_KEY", "OPENAI_BASE_URL", "SUBAGENT_MCP_PROXY_KEY"],
  antigravity: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS"],
  vibe: ["VIBE_HOME", "MISTRAL_API_KEY"],
  cursor: ["CURSOR_API_KEY"],
  copilot: ["GH_TOKEN", "GITHUB_TOKEN", "COPILOT_GITHUB_TOKEN", "GH_CONFIG_DIR"],
  opencode: ["OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT"],
};

export function backendEnvironment(backend: Backend, options?: NodeJS.ProcessEnv, agent?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const additional = process.env[`SUBAGENT_MCP_PASS_${backend.toUpperCase()}`]?.split(",").map(k => k.trim()) ?? [];
  const keys = new Set([...common, ...authentication[backend], ...additional]);
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => keys.has(key)));
  const env = { ...inherited, ...options, ...agent };
  for (const key of Object.keys(env)) {
    if (key.startsWith("SUBAGENT_MCP_") && key !== "SUBAGENT_MCP_DEPTH" &&
        !(backend === "codex" && key === "SUBAGENT_MCP_PROXY_KEY")) delete env[key];
  }
  if (agent?.SUBAGENT_MCP_CHILD_TOKEN && agent.SUBAGENT_MCP_PARENT_SOCKET) {
    env.SUBAGENT_MCP_CHILD_TOKEN = agent.SUBAGENT_MCP_CHILD_TOKEN;
    env.SUBAGENT_MCP_PARENT_SOCKET = agent.SUBAGENT_MCP_PARENT_SOCKET;
  }
  // A shared server cannot bind grandchildren to a single parent.
  if (backend === "opencode") env.SUBAGENT_MCP_DEPTH = String(MAX_AGENT_DEPTH);
  return env;
}
