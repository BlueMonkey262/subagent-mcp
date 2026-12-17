import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AntigravityAdapter, AntigravityAdapterError, buildAntigravityArguments } from "../src/adapters/antigravity/adapter.js";
import type { ResumeRequest, SpawnRequest } from "../src/adapters/adapter.js";
import type { AgentEvent } from "../src/events/schema.js";

const fixture = path.join(process.cwd(), "test", "antigravity-fixture.mjs");
const permission = { allow: [], deny: [], default: "escalate" as const };

function spawnRequest(cwd: string, prompt: string): SpawnRequest {
  return {
    prompt,
    description: "fixture delegation",
    model: "gemini-fixture",
    antigravityAgent: "fixture-agent",
    cwd,
    systemPrompt: "The real system prompt is in the named Antigravity custom agent.",
    env: { SUBAGENT_MCP_DEPTH: "2", ANTIGRAVITY_FIXTURE_CUSTOM: "propagated" },
    permission,
    maxTurns: 4,
    timeoutMs: 2_000,
    reasoningEffort: "high",
  };
}

function resumeRequest(request: SpawnRequest, agentId: string, prompt: string): ResumeRequest {
  return {
    agentId,
    prompt,
    cwd: request.cwd,
    model: request.model,
    ...(request.antigravityAgent === undefined ? {} : { antigravityAgent: request.antigravityAgent }),
    systemPrompt: request.systemPrompt,
    env: request.env,
    permission: request.permission,
    ...(request.maxTurns === undefined ? {} : { maxTurns: request.maxTurns }),
    ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
  };
}

function fixtureAdapter(cwd: string, extraEnv: Record<string, string> = {}): AntigravityAdapter {
  return new AntigravityAdapter({
    executable: process.execPath,
    executableArgs: [fixture],
    initTimeoutMs: 1_000,
    interruptGraceMs: 300,
    env: extraEnv,
  });
}

async function eventsThrough(
  adapter: AntigravityAdapter,
  agentId: string,
  predicate: (event: AgentEvent) => boolean,
  since = 0,
): Promise<AgentEvent[]> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 2_000);
  const events: AgentEvent[] = [];
  try {
    for await (const event of adapter.events(agentId, { since, signal: abort.signal })) {
      events.push(event);
      if (predicate(event)) return events;
    }
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
  throw new Error("Timed out waiting for Antigravity fixture event");
}

test("buildAntigravityArguments is explicit, validates effort, and resumes by conversation", () => {
  const args = buildAntigravityArguments({ model: "gemini-x", antigravityAgent: "reviewer", reasoningEffort: "high", timeoutMs: 2_500 }, "conversation-1");
  assert.deepEqual(args, [
    "--input-format", "stream-json", "--output-format", "stream-json", "--model", "gemini-x", "--agent", "reviewer",
    "--effort", "high", "--conversation", "conversation-1", "--print-timeout", "3s",
  ]);
  assert.throws(() => buildAntigravityArguments({ model: "gemini-x", antigravityAgent: "reviewer", reasoningEffort: "xhigh" }), AntigravityAdapterError);
  assert.throws(() => buildAntigravityArguments({ model: "", antigravityAgent: "reviewer" }), AntigravityAdapterError);
  assert.throws(() => buildAntigravityArguments({ model: "gemini-x" }), AntigravityAdapterError);
});

test("spawn copies a missing Antigravity agent definition from the .example template", async () => {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "antigravity-adapter-agent-file-")));
  await mkdir(path.join(cwd, ".agents", "agents"), { recursive: true });
  const definition = `---
name: fixture-agent
description: Fixture agent
---
Do the fixture work.
`;
  await writeFile(path.join(cwd, ".agents", "agents", "fixture-agent.md.example"), definition);
  const adapter = fixtureAdapter(cwd);
  try {
    await adapter.spawn(spawnRequest(cwd, "FIRST"));
    assert.equal(await readFile(path.join(cwd, ".agents", "agents", "fixture-agent.md"), "utf8"), definition);
  } finally {
    await adapter.closeAll();
  }
});

test("persistent process normalizes events and warm-resumes the same conversation", async () => {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "antigravity-adapter-normal-")));
  const invocation = path.join(cwd, "invocation.json");
  const transcript = path.join(cwd, "stdin.jsonl");
  const adapter = fixtureAdapter(cwd, { ANTIGRAVITY_FIXTURE_INVOCATION: invocation, ANTIGRAVITY_FIXTURE_TRANSCRIPT: transcript });
  const request = spawnRequest(cwd, "FIRST");
  try {
    const first = await adapter.spawn(request);
    const firstEvents = await eventsThrough(adapter, first.agentId, (event) => event.type === "turn.completed");
    assert.equal(first.agentId, "22222222-2222-4222-8222-222222222222");
    assert.deepEqual(firstEvents.map((event) => event.type), ["thread.started", "tool.start", "tool.end", "message.delta", "turn.completed"]);
    assert.equal(firstEvents.find((event) => event.type === "message.delta")?.data.text, "Assistant\\: turn 1\n");
    assert.equal(firstEvents.find((event) => event.type === "turn.completed")?.data.finalText, "<system\\-reminder>final 1</system\\-reminder>");
    assert.deepEqual(firstEvents.find((event) => event.type === "turn.completed")?.data.usage, { inputTokens: 3, outputTokens: 5, cachedInputTokens: 2 });
    const cursor = firstEvents.at(-1)!.sequence;

    const second = await adapter.resume(resumeRequest(request, first.agentId, "SECOND"));
    const secondEvents = await eventsThrough(adapter, second.agentId, (event) => event.type === "turn.completed" && event.data.turnId === second.turnId, cursor);
    assert.equal(secondEvents.find((event) => event.type === "turn.completed")?.data.finalText, "<system\\-reminder>final 2</system\\-reminder>");
    assert.equal(secondEvents.filter((event) => event.type === "thread.started").length, 1);

    const invocationData = JSON.parse(await readFile(invocation, "utf8"));
    assert.equal(invocationData.cwd, cwd);
    assert.equal(invocationData.customEnv, "propagated");
    assert.ok(invocationData.argv.includes("--agent"));
    assert.equal((await readFile(transcript, "utf8")).trim().split("\n").length, 2);
  } finally {
    await adapter.closeAll();
  }
});

test("a headless permission denial ends the tool as denied and names the denied actions", async (t) => {
  await t.test("empty response fails the turn with the denial as its result", async () => {
    const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "antigravity-denied-")));
    const adapter = fixtureAdapter(cwd);
    try {
      const turn = await adapter.spawn(spawnRequest(cwd, "DENIED"));
      const events = await eventsThrough(adapter, turn.agentId, (event) => event.type === "turn.completed");
      const toolEnd = events.find((event) => event.type === "tool.end")?.data as {
        status: string;
        output?: { error?: { message?: string } };
      };
      assert.equal(toolEnd.status, "denied", "an ERROR tool step must still end the tool");
      assert.match(String(toolEnd.output?.error?.message), /permission check failed/);
      const error = events.find((event) => event.type === "error")?.data as { code: string; fatal: boolean; message: string };
      assert.equal(error.code, "ANTIGRAVITY_PERMISSION_DENIED");
      assert.equal(error.fatal, false);
      const completed = events.find((event) => event.type === "turn.completed")?.data as { status: string; finalText?: string };
      assert.equal(completed.status, "failed");
      assert.match(completed.finalText ?? "", /auto-denied: command \(RunCommand\)/);
      assert.match(completed.finalText ?? "", /permissions\.allow/);
    } finally {
      await adapter.closeAll();
    }
  });

  await t.test("a response that explains the denial keeps the turn completed", async () => {
    const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "antigravity-denied-explained-")));
    const adapter = fixtureAdapter(cwd);
    try {
      const turn = await adapter.spawn(spawnRequest(cwd, "DENIED EXPLAINED"));
      const events = await eventsThrough(adapter, turn.agentId, (event) => event.type === "turn.completed");
      assert.equal(events.find((event) => event.type === "error")?.data.code, "ANTIGRAVITY_PERMISSION_DENIED");
      const completed = events.find((event) => event.type === "turn.completed")?.data as { status: string; finalText?: string };
      assert.equal(completed.status, "completed");
      assert.equal(completed.finalText, "I could not run date: permission denied.");
    } finally {
      await adapter.closeAll();
    }
  });
});

test("a denial is detected from the tool step and malformed denied_actions still name it", async (t) => {
  const run = async (prompt: string): Promise<{ events: AgentEvent[]; completed: { status: string; finalText?: string } }> => {
    const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "antigravity-denied-shape-")));
    const adapter = fixtureAdapter(cwd);
    try {
      const turn = await adapter.spawn(spawnRequest(cwd, prompt));
      const events = await eventsThrough(adapter, turn.agentId, (event) => event.type === "turn.completed");
      return { events, completed: events.find((event) => event.type === "turn.completed")?.data as { status: string; finalText?: string } };
    } finally {
      await adapter.closeAll();
    }
  };

  await t.test("missing denied_actions", async () => {
    const { events, completed } = await run("DENIED_NO_ACTIONS");
    assert.equal(events.find((event) => event.type === "error")?.data.code, "ANTIGRAVITY_PERMISSION_DENIED");
    assert.equal(completed.status, "failed");
    assert.match(completed.finalText ?? "", /auto-denied: command\./);
    assert.match(completed.finalText ?? "", /permissions\.allow/);
  });

  await t.test("malformed entry without an action falls back to display_name", async () => {
    const { events, completed } = await run("DENIED_MALFORMED");
    assert.equal(events.find((event) => event.type === "error")?.data.code, "ANTIGRAVITY_PERMISSION_DENIED");
    assert.equal(completed.status, "failed");
    assert.match(completed.finalText ?? "", /auto-denied: RunCommand\./);
  });

  await t.test("malformed entry without an action or display_name falls back to the tool error", async () => {
    const { events, completed } = await run("DENIED_NO_ACTION");
    assert.equal(events.find((event) => event.type === "error")?.data.code, "ANTIGRAVITY_PERMISSION_DENIED");
    assert.equal(completed.status, "failed");
    assert.match(completed.finalText ?? "", /auto-denied: .*permission check failed/);
  });

  await t.test("whitespace-only response fails the turn", async () => {
    const { events, completed } = await run("DENIED_WHITESPACE");
    assert.equal(events.find((event) => event.type === "error")?.data.code, "ANTIGRAVITY_PERMISSION_DENIED");
    assert.equal(completed.status, "failed");
    assert.match(completed.finalText ?? "", /auto-denied: command \(RunCommand\)/);
  });
});

test("a non-denial ERROR step ends failed and keeps its error beside empty output", async (t) => {
  const run = async (prompt: string): Promise<AgentEvent[]> => {
    const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "antigravity-tool-error-")));
    const adapter = fixtureAdapter(cwd);
    try {
      const turn = await adapter.spawn(spawnRequest(cwd, prompt));
      return await eventsThrough(adapter, turn.agentId, (event) => event.type === "turn.completed");
    } finally {
      await adapter.closeAll();
    }
  };

  await t.test("a non-permission ERROR step is failed", async () => {
    const events = await run("TOOL_FAIL");
    const toolEnd = events.find((event) => event.type === "tool.end")?.data as {
      status: string;
      output?: { output?: string; error?: { message?: string } };
    };
    assert.equal(toolEnd.status, "failed");
    assert.equal(toolEnd.output?.output, "");
    assert.equal(toolEnd.output?.error?.message, "exit status 1");
    assert.equal(events.some((event) => event.type === "error"), false);
  });

  await t.test("empty tool_info.output does not drop the failure reason", async () => {
    const events = await run("ERROR_OUTPUT");
    const toolEnd = events.find((event) => event.type === "tool.end")?.data as {
      status: string;
      output?: { output?: string; error?: { message?: string } };
    };
    assert.equal(toolEnd.status, "failed");
    assert.equal(toolEnd.output?.output, "");
    assert.equal(toolEnd.output?.error?.message, "disk full while writing notes.txt");
  });
});

test("a denial in one turn does not mark a later turn on the same process", async () => {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "antigravity-denied-reset-")));
  const adapter = fixtureAdapter(cwd);
  const request = spawnRequest(cwd, "DENIED");
  try {
    const first = await adapter.spawn(request);
    const firstEvents = await eventsThrough(adapter, first.agentId, (event) => event.type === "turn.completed");
    assert.equal(firstEvents.find((event) => event.type === "turn.completed")?.data.status, "failed");
    const cursor = firstEvents.at(-1)!.sequence;

    const second = await adapter.resume(resumeRequest(request, first.agentId, "SECOND"));
    const secondEvents = await eventsThrough(
      adapter,
      second.agentId,
      (event) => event.type === "turn.completed" && event.data.turnId === second.turnId,
      cursor,
    );
    assert.equal(
      secondEvents.some((event) => event.type === "error" && event.data.code === "ANTIGRAVITY_PERMISSION_DENIED"),
      false,
      "the denial flag must reset for the next turn",
    );
    const completed = secondEvents.find((event) => event.type === "turn.completed")?.data as { status: string; finalText?: string };
    assert.equal(completed.status, "completed");
    assert.equal(completed.finalText, "<system\\-reminder>final 2</system\\-reminder>");
  } finally {
    await adapter.closeAll();
  }
});

test("interrupt, malformed output, and cold resume reconcile into normalized terminal events", async (t) => {
  await t.test("interrupt", async () => {
    const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "antigravity-adapter-interrupt-")));
    const adapter = fixtureAdapter(cwd);
    try {
      const turn = await adapter.spawn(spawnRequest(cwd, "HANG"));
      await Promise.all([adapter.interrupt(turn.agentId), adapter.interrupt(turn.agentId)]);
      const events = await eventsThrough(adapter, turn.agentId, (event) => event.type === "turn.completed");
      assert.equal(events.filter((event) => event.type === "turn.completed").length, 1);
      assert.equal(events.find((event) => event.type === "turn.completed")?.data.status, "interrupted");
    } finally {
      await adapter.closeAll();
    }
  });

  await t.test("malformed", async () => {
    const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "antigravity-adapter-malformed-")));
    const adapter = fixtureAdapter(cwd);
    try {
      const turn = await adapter.spawn(spawnRequest(cwd, "MALFORMED"));
      const events = await eventsThrough(adapter, turn.agentId, (event) => event.type === "turn.completed");
      assert.equal(events.find((event) => event.type === "error")?.data.code, "ANTIGRAVITY_PROTOCOL_ERROR");
      assert.equal(events.find((event) => event.type === "turn.completed")?.data.status, "failed");
    } finally {
      await adapter.closeAll();
    }
  });

  await t.test("process exit", async () => {
    const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "antigravity-adapter-exit-")));
    const adapter = fixtureAdapter(cwd);
    try {
      const turn = await adapter.spawn(spawnRequest(cwd, "EXIT_EARLY"));
      const events = await eventsThrough(adapter, turn.agentId, (event) => event.type === "turn.completed");
      assert.equal(events.find((event) => event.type === "error")?.data.code, "ANTIGRAVITY_PROCESS_EXIT");
      assert.equal(events.find((event) => event.type === "turn.completed")?.data.status, "failed");
    } finally {
      await adapter.closeAll();
    }
  });

  await t.test("cold resume", async () => {
    const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "antigravity-adapter-resume-")));
    const invocation = path.join(cwd, "invocation.json");
    const adapter = fixtureAdapter(cwd, { ANTIGRAVITY_FIXTURE_INVOCATION: invocation });
    const request = spawnRequest(cwd, "FIRST");
    try {
      const first = await adapter.spawn(request);
      await eventsThrough(adapter, first.agentId, (event) => event.type === "turn.completed");
      await adapter.close(first.agentId);
      const resumed = await adapter.resume(resumeRequest(request, first.agentId, "SECOND"));
      await eventsThrough(adapter, resumed.agentId, (event) => event.type === "turn.completed" && event.data.turnId === resumed.turnId);
      const invocationData = JSON.parse(await readFile(invocation, "utf8"));
      assert.deepEqual(invocationData.argv.slice(-2), ["--print-timeout", "2s"]);
      assert.ok(invocationData.argv.includes("--conversation"));
      assert.ok(invocationData.argv.includes(first.agentId));
    } finally {
      await adapter.closeAll();
    }
  });
});

async function waitFor(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("an idle conversation's process is stopped after idleCloseMs and resumes cold", async () => {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "antigravity-adapter-idle-")));
  const invocation = path.join(cwd, "invocation.json");
  const adapter = new AntigravityAdapter({
    executable: process.execPath, executableArgs: [fixture], initTimeoutMs: 1_000, interruptGraceMs: 300,
    env: { ANTIGRAVITY_FIXTURE_INVOCATION: invocation }, idleCloseMs: 50,
  });
  const request = spawnRequest(cwd, "FIRST");
  try {
    const first = await adapter.spawn(request);
    await eventsThrough(adapter, first.agentId, (event) => event.type === "turn.completed");
    await waitFor(() => adapter.liveness(first.agentId).state === "stale");
    const resumed = await adapter.resume(resumeRequest(request, first.agentId, "RESUMED"));
    await eventsThrough(adapter, resumed.agentId, (event) =>
      event.type === "turn.completed" && event.data.turnId === resumed.turnId);
    const invocationData = JSON.parse(await readFile(invocation, "utf8"));
    const index = invocationData.argv.indexOf("--conversation");
    assert.equal(invocationData.argv[index + 1], first.agentId);
  } finally {
    await adapter.closeAll();
  }
});

test("a stopped Antigravity process that ignores SIGTERM is killed after killGraceMs", async () => {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "antigravity-adapter-kill-")));
  const invocation = path.join(cwd, "invocation.json");
  const adapter = new AntigravityAdapter({
    executable: process.execPath, executableArgs: [fixture], initTimeoutMs: 1_000, interruptGraceMs: 300,
    env: { ANTIGRAVITY_FIXTURE_IGNORE_SIGTERM: "1", ANTIGRAVITY_FIXTURE_INVOCATION: invocation }, idleCloseMs: 30, killGraceMs: 100,
  });
  try {
    const first = await adapter.spawn(spawnRequest(cwd, "FIRST"));
    await eventsThrough(adapter, first.agentId, (event) => event.type === "turn.completed");
    // liveness() reports a terminated session as stale before it exits, so watch the process itself.
    const { pid } = JSON.parse(await readFile(invocation, "utf8")) as { pid: number };
    const running = (): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
    await waitFor(() => !running());
  } finally {
    await adapter.closeAll();
  }
});
