// Local stream-JSON fixture. Give each initial launch a distinct backend conversation ID.
import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

const resume = process.argv.find(arg => arg.startsWith("--resume="))?.slice("--resume=".length);
const agent = resume ?? randomUUID();
process.env.CLAUDE_FIXTURE_SESSION_ID = agent;
appendFileSync(process.env.ROLLING_TEST_LAUNCHES, JSON.stringify({
  agent,
  resumed: resume !== undefined,
  worker: process.ppid,
  socket: process.env.SUBAGENT_MCP_PARENT_SOCKET,
  token: process.env.SUBAGENT_MCP_CHILD_TOKEN,
}) + "\n", { mode: 0o600 });

await import("./claude-fixture.mjs");
