#!/usr/bin/env node
import { realpath, stat } from "node:fs/promises";
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { HostClient, hostPaths } from "../dist/src/host.js";
import { prepareHostBuild } from "../dist/src/host-builds.js";
import { installRoot } from "../dist/src/install-paths.js";

const usage = `subagent-mcp host prepare [TRUSTED_INSTALL] [--cwd DIR]
subagent-mcp host status [--cwd DIR]
subagent-mcp host upgrade BUILD [--cwd DIR]
subagent-mcp host rollback [--cwd DIR]

--cwd selects the project whose host and private state to use (default: current directory).
TRUSTED_INSTALL selects the source build (default: this install). Relative paths use the calling directory.`;

async function main() {
  const { values, positionals: [command, value, ...extra] } = parseArgs({
    allowPositionals: true,
    options: { cwd: { type: "string", multiple: true }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) { console.log(usage); return; }
  if (values.cwd && (values.cwd.length !== 1 || !values.cwd[0])) throw new Error("Supply one project directory with --cwd");
  if (extra.length || !["prepare", "status", "upgrade", "rollback"].includes(command)
    || (command === "upgrade" && !value) || (["status", "rollback"].includes(command) && value)) {
    throw new Error(usage);
  }
  if (process.env.SUBAGENT_MCP_DEPTH) throw new Error("Host management requires a local operator session");
  const cwd = await realpath(values.cwd?.[0] ?? process.cwd());
  if (!(await stat(cwd)).isDirectory()) throw new Error(`Expected a project directory at ${cwd}`);
  if (command === "prepare") {
    const build = await prepareHostBuild(cwd, value === undefined ? installRoot() : resolve(value));
    console.error(`Prepared host build for project ${cwd}`);
    console.log(build);
    return;
  }
  const client = await HostClient.connect(hostPaths(cwd).socketPath, 1_000, command === "status" ? "observe" : "owner");
  try {
    if (command === "status") {
      let status;
      try { status = await client.call("host_status", {}, 10_000); }
      catch (error) {
        if (!/Unknown host method/.test(error.message)) throw error;
        status = { mode: "legacy", ...await client.call("hello", undefined, 2_000) };
      }
      console.log(JSON.stringify(status, null, 2));
    } else {
      const hello = await client.call("hello", undefined, 2_000);
      if (!hello.router) throw new Error("Start the rolling router after the legacy host has drained. See UPDATING.md.");
      const argument = command === "rollback" ? { rollback: true } : { build: value };
      console.log(JSON.stringify(await client.call("upgrade_host", argument), null, 2));
      if (process.stderr.isTTY) {
        console.error("Run subagent-mcp events --follow or subagent-mcp state-path from the target project.");
      }
    }
  } finally {
    client.close();
  }
}

main().catch(error => {
  console.error(`subagent-mcp: ${error.message}`);
  process.exitCode = 1;
});
