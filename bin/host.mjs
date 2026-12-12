#!/usr/bin/env node
import { resolve } from "node:path";
import { HostClient, hostPaths } from "../dist/src/host.js";
import { prepareHostBuild } from "../dist/src/host-builds.js";
import { installRoot } from "../dist/src/install-paths.js";

const [command, value, ...extra] = process.argv.slice(2);
const cwd = process.cwd();
const usage = "subagent-mcp host prepare [TRUSTED_INSTALL] | status | upgrade BUILD | rollback";

async function main() {
  if (extra.length || !["prepare", "status", "upgrade", "rollback"].includes(command)
    || (command === "upgrade" && !value) || (["status", "rollback"].includes(command) && value)) {
    throw new Error(usage);
  }
  if (process.env.SUBAGENT_MCP_DEPTH) throw new Error("Host management requires a local operator session");
  if (command === "prepare") {
    console.log(await prepareHostBuild(cwd, value === undefined ? installRoot() : resolve(value)));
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
        console.error("Follow results across workers with subagent-mcp events --follow. Locate project logs with subagent-mcp state-path.");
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
