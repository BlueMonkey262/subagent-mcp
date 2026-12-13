# Updating subagent-mcp

Use this procedure from the project that owns the host. `<repo>` is the trusted install checkout
that provides `bin/subagent-mcp`. Check the installed coordinator with `subagent-mcp host status`
or the MCP tool `host_status`.

## 1. Review the release

Read the release notes, check which configuration files changed, and review any overlap with edits
in the install checkout. Keep local edits and untracked files. If you use the panel's update
command, review and approve the candidate before activating it.

## 2. Build and test in a separate checkout

Build the release from a trusted checkout of the code. Run its tests with a fresh, temporary
`XDG_STATE_HOME`.

```sh
cd <trusted-release-checkout>
npm ci --ignore-scripts
npm run build
XDG_STATE_HOME="$(mktemp -d)" npm test
```

Use Node.js 22.13+ on the 22.x line, or 23.4+. The host requires the built-in `node:sqlite`
module, which is enabled by default on these versions. A dependency install that uses links to
an external checkout must be replaced by a self-contained install before staging.

## 3. Migration notes

Apply every step the release notes list (config keys added or renamed, behavior changes). Edit the
person's own files only with their yes, show diffs, and keep their comments and hand-written entries.

Releases that change `models.yaml` or agent-config semantics must add a dated note here:

- *2026-12-12, follow-ups and results.* Busy agents combine multiple `send_message` prompts
  into one follow-up. Use `replace_queued: true` to replace the pending batch.
  Result logs now live under `~/.local/state/subagent-mcp/projects/<key>/` by default.
  Run `subagent-mcp state-path` from the project for the exact directory. Recover missed
  turns with `subagent-mcp events --since <ISO-TIME> --full` and add `--follow` to keep watching.

- *2026-12-12, shared agent definitions and Claude notifications.* A project containing
  only a roster or a legacy memory directory uses the install's agent definitions. A local
  definition set or an explicit `SUBAGENT_MCP_AGENTS_DIR` remains authoritative. Back up
  temporary project copies before removing them, then check `list_agent_configs` for the
  source paths. Use `subagent-mcp events --follow --full` instead of tailing a worker log.
  Restart the watcher to change its input. The status line script updates on its next run.
  Restart the coordinator once idle and reopen Claude Code through the launcher to load the
  new mod and notification acknowledgments. Existing workers keep their current code until
  they drain. The acknowledgment covers the MCP transport. Claude can still suppress channel
  events, so the mod also reconciles recent dashboard changes when the same session resumes.

- *2026-11-14, `.subagents/` and `.agents/` are no longer tracked.* The repo now ships only templates
  (`.subagents/<name>.md.example`, `.subagents/models.yaml.example`,
  `.agents/agents/<name>.md.example`), and the rest of `.subagents/` and `.agents/` is gitignored. This
  release deletes the tracked files those templates replace, so the `merge --ff-only` in step 4 refuses
  while any of them has local edits: `git -C <repo> status --short` lists them as modified. For each one,
  move it aside first (`mv <file> <file>.mine`), run the merge, then move it back (`mv <file>.mine
  <file>`). From then on they are ignored files that no update touches. If an unedited tracked
  `models.yaml` is removed, copy the example and keep the models you have:
  `cp .subagents/models.yaml.example .subagents/models.yaml`, then edit it. There is no live roster
  fallback: with no `models.yaml` the server starts with an empty roster, and `list_models` /
  `spawn_agent` report the paths checked and that same instruction. Agent configs without a real
  `<name>.md` still fall back to the bundled `<name>.md.example`.
  The example's Claude ids changed: `claude-sonnet-5` → `claude-sonnet-5-5`, `claude-opus-5` →
  `claude-opus-5-5`, and `claude-haiku-4-5-20251001` → `claude-haiku-5-5`. Update those entries in a
  copied roster if the CLI offers them.
  `.agents/agents/subagent-general.md` moved the same way, to `subagent-general.md.example`. The server
  copies the template into place without the `.example` suffix before launching `agy` when the real file
  is missing, and never overwrites an existing file; no manual copy is needed.

## 4. Prepare and activate

Run these from your **project directory** with its usual `XDG_STATE_HOME`. Preparation copies
the compiled worker, its installed dependencies, and its bundled runtime templates into the
project's private state. It prints a SHA-256 build ID and leaves the running host alone.

```sh
subagent-mcp host prepare <trusted-release-checkout>
subagent-mcp host upgrade <build-id>
subagent-mcp host status
```

Each project stores its own builds. From another directory, pass the same `--cwd` to both commands.

```sh
project="/path/to/project"
build=$(subagent-mcp host prepare --cwd "$project") &&
  subagent-mcp host upgrade "$build" --cwd "$project"
```

Preparation reports the target project on stderr and prints only the build ID on stdout.
`host status` and `host rollback` accept the same flag. The optional install path is resolved
relative to the calling directory, even with `--cwd`.

`host prepare` with no path uses the checkout that provided the command. Prepare only builds
you trust to execute under your account. Preparation is a local operator command. The MCP owner
tool `upgrade_host` accepts only a prepared build ID, never a checkout path or a build command.
It does not download, build, or install code. A reconnect to a rolling host keeps its selected build.

The coordinator verifies the sealed build, starts a worker, checks readiness and compatibility
with the project's durable records, and then commits the active generation. Existing MCP
connections stay up. New spawns and ensembles use the new build. Old turns, approvals, child
delegation, and previously scheduled work keep their original owner. The dashboard and companion
show the active build and draining generations. `subagent-mcp events --follow` follows the turn
logs across the switch.

An unknown build ID returns `BUILD_NOT_PREPARED`. Prepare the build for this project and
use the ID printed by that command. Rejected IDs leave `last_upgrade_error` unchanged.
A successful upgrade, rollback or request for the already active build clears that field.
Restart an idle coordinator to load these status changes. Updated clients also recognize
missing-build errors from older coordinators.

If a candidate fails readiness, the active generation keeps serving. To switch future work back
to the previous build, use `subagent-mcp host rollback` or `upgrade_host { rollback: true }`.
Work started since the upgrade drains on its own generation. A rollback must pass the same
durable-state compatibility check.

### First upgrade from a standalone host

An authenticated standalone host can finish its work on the existing connection. Once its active
turns and approval requests settle, use `restart_host` from the updated MCP front end to start the
coordinator. A reconnect can also replace an older idle standalone host with no other clients.
For protocol 2, use its original client to let work settle and stop the old host, then reconnect
the updated front end. The coordinator refuses to take over a listening unauthenticated socket.
It reads the supported snapshot format only from the private state directory reported by
`subagent-mcp state-path`. Checkout-local sessions and schedules are left untouched. Review and
reschedule any jobs that were stored there.

On a rolling host, `restart_host` restarts the coordinator and workers on their selected builds.
It refuses while turns, approvals, or slot waiters are active. Queued schedules persist. Use a
normal install update and an idle restart to change the coordinator code itself.

### Drain and recovery

- A draining worker exits after its live agents, ensembles, and scheduled work settle. A job
  scheduled far ahead can keep that worker around until it runs or is cancelled. Undelivered
  Codex alerts can also keep the worker around while it retries. Slot and pool
  limits, usage, routing history, and agent names are shared across workers. An identical ensemble
  request still returns the running ensemble unless `allow_duplicate` is set.
- Finished records stay in their durable shard. A result, worktree action, or resume can reopen
  that shard using the current build. The router records the reopened shard and its worker build
  before recovery begins, so a restart loads its current records and pending notifications.
  Successful clean drains preserve the retained event
  checkpoint. Backend sessions still need to support cold resume. Session-only approval grants
  expire with their worker, and a changed Claude permission mode requires a new agent.
- Each scheduled job has one owning shard, and the worker persists a launch claim before starting
  it. After a hard crash with an ambiguous launch, the task reports the uncertainty and is not
  replayed. Legacy tasks saved as `starting` without a linked agent are treated as ambiguous, too.
  No generic backend can guarantee exactly-once external side effects across a crash.
- The coordinator keeps the active and previous rollback builds and any builds with live owners.
  Retired artifacts that are no longer referenced can be pruned. Persistent history remains.
  Older commands that read only the base result log need the updated CLI to see every shard.
- The rolling protocol and durable format are versioned. A release that cannot read the current
  format requires an offline migration. Older front ends must reconnect with updated code to
  restart the coordinator. Never point a standalone pre-router installation at
  state already used by a rolling host. A hard coordinator shutdown can interrupt work, just as
  shutting down the original host could. Completion notifications are retryable and can be
  redelivered after a transport failure or process crash.
