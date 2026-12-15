import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { COPILOT_SESSION_EVENT, createSessionStreams, createTurnStream } from "./turn-stream.mjs";

async function run(t, events, { extEvents = [], routeLabel, todos = [] } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "turn-stream-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const sent = [];
  const client = { notify: async (method, params) => { sent.push(method === "session/update" ? params.update : { method, ...params }); } };
  const session = { rpc: { plan: { readSqlTodos: async () => ({ rows: todos }) } } };
  const stream = createTurnStream({ client, sessionId: "s1", cwd, session, extEvents: new Set(extEvents), routeLabel });
  for (const event of events) stream.handle(event);
  return { sent, cwd, ...(await stream.drain()) };
}

test("streams reply and reasoning, separating blocks and skipping already-streamed messages", async (t) => {
  const { sent, replied } = await run(t, [
    { type: "assistant.reasoning_delta", data: { reasoningId: "r1", deltaContent: "Think" } },
    { type: "assistant.reasoning_delta", data: { reasoningId: "r2", deltaContent: "More" } },
    { type: "assistant.message_delta", data: { messageId: "m1", deltaContent: "Hel" } },
    { type: "assistant.message_delta", data: { messageId: "m1", deltaContent: "lo" } },
    { type: "assistant.message", data: { messageId: "m1", content: "Hello" } },
    { type: "assistant.reasoning", data: { reasoningId: "r3", content: "Unstreamed thought" } },
  ]);
  assert.equal(replied, true);
  assert.deepEqual(sent.map((u) => [u.sessionUpdate, u.content.text]), [
    ["agent_thought_chunk", "Think"], ["agent_thought_chunk", "\n\nMore"],
    ["agent_message_chunk", "Hel"], ["agent_message_chunk", "lo"],
    ["agent_thought_chunk", "Unstreamed thought"],
  ]);
});

test("forwards requested raw events before their updates and tags subagent work", async (t) => {
  const { sent } = await run(t, [
    { type: "subagent.started", agentId: "a1", timestamp: "t", data: { toolCallId: "task1" } },
    { type: "assistant.message_delta", agentId: "a1", timestamp: "t", data: { messageId: "m2", deltaContent: "child" } },
    { type: "tool.execution_start", agentId: "a1", timestamp: "t", data: { toolCallId: "c1", toolName: "bash", arguments: { command: "wc -l x" } } },
  ], { extEvents: ["subagent.started", "assistant.message_delta", "tool.execution_start"] });
  assert.deepEqual(sent.map((u) => u.method ?? u.sessionUpdate), [
    COPILOT_SESSION_EVENT, COPILOT_SESSION_EVENT, "agent_message_chunk", COPILOT_SESSION_EVENT, "tool_call",
  ]);
  assert.equal(sent[2].content.text, "child");
  assert.deepEqual(sent[0], { method: COPILOT_SESSION_EVENT, sessionId: "s1", type: "subagent.started", timestamp: "t", agentId: "a1", data: { toolCallId: "task1" } });
  assert.deepEqual(sent[4]._meta, { "github.com/copilot": { agentId: "a1" } });
});

test("drops subagent text when the client cannot route it to a child thread", async (t) => {
  const { sent } = await run(t, [
    { type: "assistant.message_delta", agentId: "a1", data: { messageId: "m2", deltaContent: "child" } },
  ]);
  assert.deepEqual(sent, []);
});

test("shows live command output and edit locations with Copilot's result", async (t) => {
  const { sent, cwd } = await run(t, [
    { type: "tool.execution_start", data: { toolCallId: "c1", toolName: "bash", arguments: { command: "ls" } } },
    { type: "tool.shell_output", data: { toolCallId: "c1", text: "a\n" } },
    { type: "tool.shell_output", data: { toolCallId: "c1", text: "b\n" } },
    { type: "tool.execution_complete", data: { toolCallId: "c1", success: true, result: { content: "a\nb\n" } } },
    { type: "tool.execution_start", data: { toolCallId: "e1", toolName: "apply_patch", arguments: "*** Begin Patch\n*** Update File: notes.txt\n@@\n-alpha\n+beta\n*** End Patch\n" } },
    { type: "tool.execution_complete", data: { toolCallId: "e1", success: true, fileEdits: [{ path: "notes.txt", kind: "edit" }], result: { content: "Modified 1 file" } } },
    { type: "tool.execution_start", data: { toolCallId: "g1", toolName: "rg", arguments: { pattern: "alpha", path: "." } } },
    { type: "tool.execution_complete", data: { toolCallId: "g1", success: false, error: { message: "boom" } } },
    { type: "tool.execution_start", data: { toolCallId: "g2", toolName: "grep", arguments: { pattern: "beta", paths: "src" } } },
    { type: "tool.execution_start", data: { toolCallId: "g3", toolName: "grep", arguments: { pattern: "beta", paths: ["src", "lib"] } } },
    { type: "tool.execution_start", data: { toolCallId: "g4", toolName: "grep", arguments: { pattern: "beta", path: "lib", paths: "src" } } },
    { type: "tool.execution_start", data: { toolCallId: "o1", toolName: "custom_tool", arguments: { paths: "src" } } },
  ]);
  const [start, live1, live2, done, edit, editDone, search, failed, grep, grepMany, grepBoth, other] = sent;
  assert.deepEqual([start.kind, start.title, start.status], ["execute", "ls", "in_progress"]);
  assert.deepEqual([live1.content[0].content.text, live2.content[0].content.text], ["a\n", "a\nb\n"]);
  assert.equal(done.status, "completed");
  assert.equal(edit.kind, "edit");
  assert.match(edit.title, /Editing .*notes\.txt$/);
  assert.deepEqual(editDone.locations, [{ path: join(cwd, "notes.txt") }]);
  assert.deepEqual(editDone.content, [{ type: "content", content: { type: "text", text: "Modified 1 file" } }]);
  assert.deepEqual([search.kind, search.title], ["search", "Searching for 'alpha'"]);
  assert.deepEqual(search.rawInput, { pattern: "alpha", path: "." });
  // T3 names a search's folder from `path`; Copilot's grep calls it `paths`.
  assert.deepEqual(grep.rawInput, { pattern: "beta", paths: "src", path: "src" });
  assert.deepEqual(grep.locations, [{ path: join(cwd, "src") }]);
  assert.deepEqual(grepMany.rawInput, { pattern: "beta", paths: ["src", "lib"] });
  assert.deepEqual(grepMany.locations, [{ path: join(cwd, "src") }, { path: join(cwd, "lib") }]);
  assert.deepEqual(grepBoth.rawInput, { pattern: "beta", path: "lib", paths: "src" });
  assert.deepEqual(other.rawInput, { paths: "src" });
  assert.deepEqual([failed.status, failed.content[0].content.text], ["failed", "boom"]);
});

test("publishes the todo list as a plan only when it changes", async (t) => {
  const { sent } = await run(t, [{ type: "session.todos_changed", data: {} }, { type: "session.todos_changed", data: {} }], {
    todos: [{ title: "Read", status: "done" }, { title: "Edit", status: "in_progress" }, { title: "Ship", status: "pending" }],
  });
  assert.deepEqual(sent, [{ sessionUpdate: "plan", entries: [
    { content: "Read", priority: "medium", status: "completed" },
    { content: "Edit", priority: "medium", status: "in_progress" },
    { content: "Ship", priority: "medium", status: "pending" },
  ] }]);
});

test("shows the Fusion route and phases, with review phases as thoughts", async (t) => {
  const fusion = (phaseId, phaseKind) => ({ fusionId: "f1", phaseId, phaseKind, sourceModel: "gpt-x", pattern: "cascade", policy: "p", syntheticModel: "hydrafusion" });
  const { sent, usage } = await run(t, [
    { type: "session.fusion_route_started", data: { attemptId: "a1", turnKind: "user" } },
    { type: "session.fusion_resolved", data: { fusionId: "f1", pattern: "cascade", primaryModel: "gpt-x", judgeModel: "gpt-j", fallbackModel: "gpt-f", followUpModel: "gpt-x", policy: "p", contractVersion: 1 } },
    { type: "assistant.message_delta", data: { messageId: "m1", deltaContent: "Answer", fusion: fusion("p1", "primary") } },
    { type: "assistant.message_delta", data: { messageId: "m2", deltaContent: "Looks right", fusion: fusion("p2", "judge") } },
    { type: "assistant.usage", data: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 4, cacheWriteTokens: 1, reasoningTokens: 1 } },
    { type: "session.fusion_completed", data: { fusionId: "f1", outcome: "completed", finalSourceModel: "gpt-x", finalSourcePhaseId: "p1", inputTokens: 10, cachedTokens: 4, outputTokens: 2, durationMs: 1500, pattern: "cascade" } },
  ], { routeLabel: "Copilot Fusion High" });
  assert.deepEqual(sent.map((u) => [u.sessionUpdate, u.title ?? u.content?.text ?? u.status]), [
    ["tool_call", "Copilot Fusion High: choosing a route"],
    ["tool_call_update", "Copilot Fusion High · cascade · gpt-x"],
    ["tool_call", "Fusion primary phase · gpt-x"],
    ["agent_message_chunk", "Answer"],
    ["tool_call_update", "completed"],
    ["tool_call", "Fusion judge phase · gpt-x"],
    ["agent_thought_chunk", "Looks right"],
    ["tool_call_update", "completed"],
    ["tool_call_update", "completed"],
  ]);
  assert.match(sent.at(-1).content[0].content.text, /Final answer from: gpt-x \(phase p1\)/);
  assert.deepEqual(usage, { inputTokens: 10, outputTokens: 2, thoughtTokens: 1, cachedReadTokens: 4, cachedWriteTokens: 1, totalTokens: 12 });
});

test("shows the model Fusion Standard chose, but not beside a Fusion route card", async (t) => {
  const resolved = { type: "session.auto_mode_resolved", data: { chosenModel: "gpt-5.6-luna", selectionReason: "Low complexity." } };
  const { sent } = await run(t, [resolved], { routeLabel: "Copilot Fusion Standard" });
  assert.deepEqual(sent.map((u) => [u.title, u.content[0].content.text]), [["Copilot Fusion Standard chose gpt-5.6-luna", "Low complexity."]]);
  const routed = await run(t, [{ type: "session.fusion_route_started", data: { attemptId: "a1" } }, resolved], { routeLabel: "Copilot Fusion High" });
  assert.deepEqual(routed.sent.map((u) => u.title), ["Copilot Fusion High: choosing a route"]);
});

test("ignores tool events a committed Fusion phase replays", async (t) => {
  const start = { type: "tool.execution_start", data: { toolCallId: "c1", toolName: "bash", arguments: { command: "ls" } } };
  const done = { type: "tool.execution_complete", data: { toolCallId: "c1", success: true, result: { content: "ok" } } };
  const { sent } = await run(t, [start, done, start, done]);
  assert.deepEqual(sent.map((u) => u.sessionUpdate), ["tool_call", "tool_call_update"]);
});

test("shows each Fusion phase from phase events, with the judge's verdict and unstreamed review", async (t) => {
  const phase = (phaseId, phaseKind, model, extra = {}) => ({ fusionId: "f1", phaseId, phaseKind, role: phaseKind, model, pattern: "cascade", conversationScope: phaseKind === "judge" ? "review" : "root", ...extra });
  const usage = { inputTokens: 100, cachedTokens: 40, outputTokens: 10, requestCount: 1, totalNanoAiu: 1 };
  const { sent } = await run(t, [
    { type: "assistant.fusion_phase_started", data: phase("p1", "primary", "gpt-x", { reasoningEffort: "medium" }) },
    { type: "assistant.message_delta", data: { messageId: "m1", deltaContent: "Answer", fusion: { ...phase("p1", "primary", "gpt-x"), sourceModel: "gpt-x" } } },
    { type: "assistant.fusion_phase_completed", data: { ...phase("p1", "primary", "gpt-x"), status: "succeeded", durationMs: 2000, usage, content: "Answer", verdict: null } },
    { type: "assistant.fusion_phase_started", data: phase("p2", "judge", "gpt-j") },
    { type: "assistant.fusion_phase_completed", data: { ...phase("p2", "judge", "gpt-j"), status: "succeeded", durationMs: 1000, usage, content: JSON.stringify({ score: 2, rationale: "The fix misses empty input." }), verdict: "repair", readOnly: true } },
    { type: "assistant.fusion_phase_started", data: phase("p3", "repair", "claude-z") },
    { type: "assistant.fusion_phase_failed", data: { ...phase("p3", "repair", "claude-z"), status: "failed", reason: "timeout", degradedToPhaseId: "p1", durationMs: 9000, usage } },
  ]);
  assert.deepEqual(sent.map((u) => [u.sessionUpdate, u.title ?? u.content?.text ?? u.content?.[0]?.content?.text ?? u.status]), [
    ["tool_call", "Fusion primary phase · gpt-x (medium)"],
    ["agent_message_chunk", "Answer"],
    ["tool_call_update", "Model: gpt-x\nDuration: 2.0 s\nTokens: 100 in (40 cached), 10 out, 1 request(s)"],
    ["tool_call", "Fusion judge phase · gpt-j · read-only review"],
    ["tool_call_update", "Fusion judge phase · gpt-j · read-only review — verdict: repair"],
    ["tool_call", "Fusion repair phase · claude-z"],
    ["tool_call_update", "Failed: timeout\nContinued with phase p1\nDuration: 9.0 s\nTokens: 100 in (40 cached), 10 out, 1 request(s)"],
  ]);
  assert.match(sent[4].content[0].content.text, /^Verdict: repair\n.*read-only[\s\S]*\n\nScore: 2\nRationale: The fix misses empty input\.$/);
  assert.equal(sent[6].status, "failed");
});

test("says how to continue when GPT models refuse the saved tool history", async (t) => {
  const message = "Execution failed: 400 Missing namespace for function_call 'read_bash'. It does not exist in the default namespace.";
  const { sent } = await run(t, [
    { type: "session.error", data: { errorType: "query", statusCode: 400, message } },
    { type: "session.error", agentId: "a1", data: { errorType: "query", statusCode: 400, message } },
  ]);
  const [main, subagent] = sent.filter(({ sessionUpdate }) => sessionUpdate === "tool_call");
  assert.equal(main.status, "failed");
  assert.equal(main.title, "Copilot can't continue this conversation with a GPT model");
  assert.match(main.content[0].content.text, /Select a Claude model .* or start a new thread\.\n\nExecution failed: 400 Missing namespace/);
  assert.match(subagent.title, /^Error: Execution failed: 400 Missing namespace/);
  assert.doesNotMatch(subagent.content?.[0]?.content.text ?? "", /Claude/);
});

test("shows model changes, failed calls, recommendations and notices", async (t) => {
  const { sent } = await run(t, [
    { type: "session.model_change", data: { previousModel: "auto", newModel: "auto" } },
    { type: "session.model_change", data: { previousModel: "gpt-x", newModel: "gpt-y", cause: "rate_limited" } },
    { type: "model.call_failure", data: { model: "gpt-x", retryAttempt: 2, statusCode: 429, errorMessage: "Too many requests", source: "x" } },
    { type: "auto_mode_switch.requested", data: { requestId: "r1", errorCode: "rate_limited", retryAfterSeconds: 30 } },
    { type: "auto_mode_switch.completed", data: { requestId: "r1", response: "yes" } },
    { type: "session.auto_tier_recommendation", data: { recommendedAutoTier: "intelligence" } },
    { type: "session.warning", data: { warningType: "quota", message: "80% of premium requests used" } },
    { type: "session.error", data: { errorType: "provider", statusCode: 500, message: "Upstream failed" } },
  ]);
  assert.deepEqual(sent.map((u) => [u.sessionUpdate, u.status, u.title]), [
    ["tool_call", "completed", "Model changed: gpt-x → gpt-y"],
    ["tool_call", "failed", "Model call failed · gpt-x (attempt 2)"],
    ["tool_call", "in_progress", "Auto wants to switch models (rate_limited)"],
    ["tool_call_update", "completed", undefined],
    ["tool_call", "completed", "Copilot recommends Copilot Fusion High (Auto Intelligence)"],
    ["tool_call", "completed", "Warning: 80% of premium requests used"],
    ["tool_call", "failed", "Error: Upstream failed"],
  ]);
  assert.equal(sent[1].content[0].content.text, "Error: Too many requests\nCode: 429");
});

test("shows compaction as a T3 compaction item and truncation as a card", async (t) => {
  const { sent } = await run(t, [
    { type: "session.compaction_start", data: { compactionAttemptId: "c9", trigger: "threshold", currentTokens: 250000, tokenLimit: 272000 } },
    { type: "session.compaction_complete", data: { compactionAttemptId: "c9", success: true, preCompactionTokens: 250000, postCompactionTokens: 30000, messagesRemoved: 40, model: "gpt-x", summaryContent: "Summary of earlier work" } },
    { type: "session.compaction_start", agentId: "a1", data: { compactionAttemptId: "c10" } },
    { type: "session.truncation", data: { messagesRemovedDuringTruncation: 3, tokensRemovedDuringTruncation: 900, preTruncationTokensInMessages: 5000, postTruncationTokensInMessages: 4100, tokenLimit: 4500, performedBy: "runtime", preTruncationMessagesLength: 10, postTruncationMessagesLength: 7 } },
  ]);
  assert.deepEqual(sent.map((u) => [u.toolCallId, u.status]), [["acp-compaction:c9", "in_progress"], ["acp-compaction:c9", "completed"], ["truncation:1", "completed"]]);
  assert.equal(sent[1].rawOutput, "Summary of earlier work");
  assert.match(sent[1].content[0].content.text, /Tokens: 250000 → 30000\nMessages removed: 40/);
  assert.equal(sent[2].title, "Context truncated: 3 messages (900 tokens) removed");
});

test("routes a subagent failure into its child thread before T3 closes it", async (t) => {
  const { sent } = await run(t, [
    { type: "subagent.failed", agentId: "a1", timestamp: "t", data: { toolCallId: "task1", error: "model unavailable", agentName: "task", agentDisplayName: "x" } },
    { type: "tool.execution_complete", data: { toolCallId: "task1", success: false, error: { message: "model unavailable" } } },
  ], { extEvents: ["subagent.failed", "assistant.message_delta"] });
  assert.deepEqual(sent.map((u) => u.method ? `${u.method}:${u.type}` : u.sessionUpdate), [
    `${COPILOT_SESSION_EVENT}:assistant.message_delta`, "agent_message_chunk", `${COPILOT_SESSION_EVENT}:subagent.failed`, "tool_call_update",
  ]);
  assert.equal(sent[0].data.deltaContent, sent[1].content.text);
  assert.equal(sent[1].content.text, "Subagent failed: model unavailable");
  assert.equal(sent[3].rawOutput.content, "model unavailable");
});

test("shows tool progress, intent, skills and hooks", async (t) => {
  const { sent } = await run(t, [
    { type: "tool.execution_start", data: { toolCallId: "m1", toolName: "github-search", arguments: {} } },
    { type: "tool.execution_progress", data: { toolCallId: "m1", progressMessage: "Searching 3 repositories" } },
    { type: "assistant.intent", data: { intent: "Fixing the parser" } },
    { type: "assistant.intent", data: { intent: "Fixing the parser" } },
    { type: "skill.invoked", data: { name: "release", path: "/s/release/SKILL.md", content: "…", description: "Cut a release" } },
    { type: "hook.start", data: { hookInvocationId: "h1", hookType: "preToolUse", input: { tool: "bash" } } },
    { type: "hook.end", data: { hookInvocationId: "h1", hookType: "preToolUse", success: false, error: { message: "blocked by policy" } } },
  ]);
  assert.deepEqual(sent.map((u) => [u.sessionUpdate, u.status, u.title ?? u.content?.text ?? u.content?.[0]?.content?.text]), [
    ["tool_call", "in_progress", "github-search"],
    ["tool_call_update", "in_progress", "Searching 3 repositories"],
    ["agent_thought_chunk", undefined, "**Fixing the parser**\n\n"],
    ["tool_call", "completed", "Skill: release"],
    ["tool_call", "in_progress", "Hook: preToolUse"],
    ["tool_call_update", "failed", "blocked by policy"],
  ]);
});

const stream = (t, client) => {
  const sent = [];
  const notify = client ?? (async (method, params) => { sent.push(method === "session/update" ? params.update : { method, ...params }); });
  return { sent, stream: createTurnStream({ client: { notify }, sessionId: "s1", cwd: tmpdir(), session: { rpc: { plan: { readSqlTodos: async () => ({ rows: [] }) } } } }) };
};
const texts = (sent) => sent.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text);

test("shows the committed answer when a repair phase only streamed reasoning", async (t) => {
  const { sent, stream: s } = stream(t);
  const fusion = (phaseId, phaseKind) => ({ fusionId: "f1", phaseId, phaseKind });
  s.handle({ type: "assistant.message_delta", data: { messageId: "m1", deltaContent: "Wrong draft", fusion: fusion("p1", "primary") } });
  s.handle({ type: "assistant.reasoning_delta", data: { reasoningId: "r3", deltaContent: "Fixing it", fusion: fusion("p3", "repair") } });
  const { replied } = await s.finish({ messageId: "m3", content: "Correct final answer" });
  assert.equal(replied, true);
  assert.deepEqual(texts(sent), ["Wrong draft", "Correct final answer"]);
  assert.deepEqual(sent.filter((u) => u.sessionUpdate === "tool_call").map((u) => u.title), [
    "Fusion primary phase · model", "Fusion repair phase · model",
  ]);
});

test("does not repeat a final answer the client already received", async (t) => {
  const { sent, stream: s } = stream(t);
  s.handle({ type: "assistant.message_delta", data: { messageId: "m1", deltaContent: "Hel" } });
  s.handle({ type: "assistant.message_delta", data: { messageId: "m1", deltaContent: "lo" } });
  await s.finish({ messageId: "m1", content: "Hello" });
  assert.deepEqual(texts(sent), ["Hel", "lo"]);
});

test("resends the final answer when a reply chunk failed to reach the client", async (t) => {
  const sent = [];
  let failed = false;
  const { stream: s } = stream(t, async (method, { update }) => {
    if (update.sessionUpdate === "agent_message_chunk" && !failed) {
      failed = true;
      throw new Error("pipe closed");
    }
    sent.push(update);
  });
  const errors = t.mock.method(console, "error", () => {});
  s.handle({ type: "assistant.message_delta", data: { messageId: "m1", deltaContent: "Hello" } });
  const { replied } = await s.finish({ messageId: "m1", content: "Hello" });
  assert.equal(replied, true);
  assert.deepEqual(texts(sent), ["Hello"]);
  assert.equal(errors.mock.callCount(), 1);
});

test("reports no reply when nothing reached the client", async (t) => {
  const { stream: s } = stream(t, async () => { throw new Error("pipe closed"); });
  t.mock.method(console, "error", () => {});
  s.handle({ type: "assistant.message_delta", data: { messageId: "m1", deltaContent: "Hello" } });
  await assert.rejects(s.finish({ messageId: "m1", content: "Hello" }), /pipe closed/);
});

test("reports a partial edit failure without streaming host-side file contents", async (t) => {
  const outside = await mkdtemp(join(tmpdir(), "turn-stream-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const path = join(outside, "notes.txt");
  await writeFile(path, "host-only fixture text");
  const { sent } = await run(t, [
    { type: "tool.execution_start", data: { toolCallId: "e", toolName: "edit", arguments: { path } } },
    { type: "tool.execution_complete", data: {
      toolCallId: "e", success: false, fileEdits: [{ kind: "edit", path }], error: { message: "Second edit failed" },
    } },
  ]);
  const done = sent.at(-1);
  assert.equal(done.status, "failed");
  assert.deepEqual(done.locations, [{ path }]);
  assert.deepEqual(done.content, [{ type: "content", content: { type: "text", text: "Second edit failed" } }]);
  assert.doesNotMatch(JSON.stringify(sent), /host-only fixture text/);
});

test("keeps a finished command finished when its events are replayed", async (t) => {
  const { sent, stream: s } = stream(t);
  const events = [
    { type: "tool.execution_start", data: { toolCallId: "c", toolName: "bash", arguments: { command: "true" } } },
    { type: "tool.shell_output", data: { toolCallId: "c", text: "done" } },
    { type: "tool.execution_complete", data: { toolCallId: "c", success: true, result: { content: "done" } } },
  ];
  for (const event of [...events, ...events]) s.handle(event);
  await s.drain();
  assert.deepEqual(sent.map((u) => u.status), ["in_progress", "in_progress", "completed"]);
});

test("shows a tool's full display output, but a file read's own content", async (t) => {
  const { sent, stream: s } = stream(t);
  s.handle({ type: "tool.execution_start", data: { toolCallId: "c", toolName: "bash", arguments: { command: "cat log" } } });
  s.handle({ type: "tool.execution_complete", data: { toolCallId: "c", success: true, result: { content: "line 1 …", detailedContent: "line 1\nline 2" } } });
  s.handle({ type: "tool.execution_start", data: { toolCallId: "v", toolName: "view", arguments: { path: "/x" } } });
  s.handle({ type: "tool.execution_complete", data: { toolCallId: "v", success: true, result: { content: "file text", detailedContent: "diff --git …" } } });
  await s.drain();
  const outputs = sent.filter((u) => u.status === "completed").map((u) => u.content[0].content.text);
  assert.deepEqual(outputs, ["line 1\nline 2", "file text"]);
});

test("clears the plan when the todo list is emptied", async (t) => {
  let rows = [{ title: "Read", status: "pending" }];
  const sent = [];
  const s = createTurnStream({ sessionId: "s1", cwd: tmpdir(), client: { notify: async (_, { update }) => { sent.push(update); } },
    session: { rpc: { plan: { readSqlTodos: async () => ({ rows }) } } } });
  s.handle({ type: "session.todos_changed", data: {} });
  await s.drain();
  rows = [];
  s.handle({ type: "session.todos_changed", data: {} });
  await s.drain();
  assert.deepEqual(sent.map((u) => u.entries.length), [1, 0]);
});

test("keeps a subagent's Fusion routing and model changes out of the parent's cards", async (t) => {
  const sent = [];
  const s = createTurnStream({ sessionId: "s1", cwd: tmpdir(), session: {}, routeLabel: "Copilot Fusion High",
    client: { notify: async (_, { update }) => { sent.push(update); } } });
  s.handle({ type: "session.fusion_route_started", data: { attemptId: "parent" } });
  s.handle({ type: "session.fusion_route_started", agentId: "child", data: { attemptId: "child" } });
  s.handle({ type: "assistant.fusion_phase_started", agentId: "child", data: { fusionId: "c", phaseId: "cp", phaseKind: "primary", model: "x" } });
  s.handle({ type: "session.fusion_completed", agentId: "child", data: { outcome: "completed", inputTokens: 1, cachedTokens: 0, outputTokens: 1, durationMs: 1 } });
  s.handle({ type: "session.model_change", agentId: "child", data: { previousModel: "a", newModel: "b", cause: "refusal_fallback" } });
  s.handle({ type: "session.model_change", data: { previousModel: "a", newModel: "b" } });
  s.handle({ type: "session.fusion_completed", data: { outcome: "completed", inputTokens: 1, cachedTokens: 0, outputTokens: 1, durationMs: 1 } });
  await s.drain();
  assert.deepEqual(sent.map((u) => [u.toolCallId, u.status, u._meta ? "child" : "parent"]), [
    ["fusion-route:parent", "in_progress", "parent"],
    ["model-change:1", "completed", "child"],
    ["fusion-route:parent", "completed", "parent"],
  ]);
});

test("keeps card IDs unique and tool state across the streams of one session", async () => {
  const cwd = tmpdir();
  const path = join(cwd, "example.txt");
  const sent = [];
  const shared = createSessionStreams();
  const open = () => createTurnStream({ sessionId: "s1", cwd, session: {}, shared, client: { notify: async (_, { update }) => { sent.push(update); } } });
  const first = open();
  first.handle({ type: "session.warning", data: { message: "One", warningType: "w" } });
  first.handle({ type: "tool.execution_start", agentId: "a1", data: { toolCallId: "e", toolName: "edit", arguments: { path } } });
  first.handle({ type: "auto_mode_switch.requested", data: { requestId: "r1" } });
  await first.drain();
  const later = open();
  later.handle({ type: "session.warning", data: { message: "Two", warningType: "w" } });
  later.handle({ type: "tool.execution_complete", agentId: "a1", data: { toolCallId: "e", success: true, fileEdits: [{ kind: "edit", path }] } });
  later.handle({ type: "auto_mode_switch.completed", data: { requestId: "r1", response: "yes" } });
  await later.drain();
  const warnings = sent.filter((u) => u.title?.startsWith("Warning")).map((u) => u.toolCallId);
  assert.equal(new Set(warnings).size, 2);
  const edit = sent.find((u) => u.toolCallId === "e" && u.sessionUpdate === "tool_call_update");
  assert.deepEqual([edit.status, edit.locations, edit._meta], ["completed", [{ path }], { "github.com/copilot": { agentId: "a1" } }]);
  assert.equal(sent.find((u) => u.toolCallId === "auto-switch:r1" && u.sessionUpdate === "tool_call_update").status, "completed");
});

test("closes a judge's phase whose JSON has an empty key", async (t) => {
  const data = { fusionId: "f1", phaseId: "p2", phaseKind: "judge", model: "gpt-j" };
  const { sent } = await run(t, [
    { type: "assistant.fusion_phase_started", data },
    { type: "assistant.fusion_phase_completed", data: { ...data, status: "succeeded", content: JSON.stringify({ "": "odd", score: 1 }) } },
  ]);
  assert.equal(sent.at(-1).status, "completed");
  assert.match(sent.at(-1).content[0].content.text, /: odd\nScore: 1$/);
});

test("pairs a compaction without an attempt ID and shows a zero token count", async (t) => {
  const { sent } = await run(t, [
    { type: "session.compaction_start", data: { currentTokens: 0 } },
    { type: "session.compaction_complete", data: { success: true } },
  ]);
  assert.deepEqual(sent.map((u) => [u.sessionUpdate, u.toolCallId]), [["tool_call", "acp-compaction:1"], ["tool_call_update", "acp-compaction:1"]]);
  assert.match(sent[0].content[0].content.text, /Context: 0 tokens/);
});

test("resends a partly delivered final answer as a block of its own", async (t) => {
  const sent = [];
  let count = 0;
  const { stream: s } = stream(t, async (method, { update }) => {
    if (update.sessionUpdate === "agent_message_chunk" && ++count === 2) throw new Error("pipe closed");
    sent.push(update);
  });
  t.mock.method(console, "error", () => {});
  s.handle({ type: "assistant.message_delta", data: { messageId: "m1", deltaContent: "Hel" } });
  s.handle({ type: "assistant.message_delta", data: { messageId: "m1", deltaContent: "lo" } });
  await s.finish({ messageId: "m1", content: "Hello" });
  assert.deepEqual(texts(sent), ["Hel", "\n\nHello"]);
});

test("names a Fusion route outside a Fusion turn without an undefined label", async (t) => {
  const { sent } = await run(t, [{ type: "session.fusion_route_started", data: { attemptId: "a" } }]);
  assert.equal(sent[0].title, "Copilot Fusion: choosing a route");
});

test("shows the committed answer last even when an earlier draft had the same text", async (t) => {
  const { sent, stream: s } = stream(t);
  s.handle({ type: "assistant.message_delta", data: { messageId: "m1", deltaContent: "A" } });
  s.handle({ type: "assistant.message_delta", data: { messageId: "m2", deltaContent: "B" } });
  await s.finish({ messageId: "m3", content: "A" });
  assert.deepEqual(texts(sent), ["A", "\n\nB", "\n\nA"]);
});

test("gives generated card IDs a prefix per opened session, and announces a tool once", async (t) => {
  const first = createSessionStreams();
  const second = createSessionStreams();
  assert.notEqual(first.next(), second.next());
  const { sent } = await run(t, [
    { type: "tool.execution_start", data: { toolCallId: "x", toolName: "bash", arguments: { command: "ls" } } },
    { type: "tool.execution_start", data: { toolCallId: "x", toolName: "bash", arguments: { command: "ls" } } },
  ]);
  assert.equal(sent.filter((u) => u.sessionUpdate === "tool_call").length, 1);
});

test("keeps update order, the plan and an unnamed compaction across a session's streams", async (t) => {
  let release;
  const gate = new Promise((ok) => { release = ok; });
  let rows = [{ title: "Step", status: "pending" }];
  const sent = [];
  const shared = createSessionStreams();
  const open = () => createTurnStream({ sessionId: "s1", cwd: tmpdir(), shared,
    session: { rpc: { plan: { readSqlTodos: async () => { await gate; return { rows }; } } } },
    client: { notify: async (_, { update }) => { sent.push(update); } } });
  const idle = open();
  idle.handle({ type: "session.todos_changed", data: {} });
  idle.handle({ type: "tool.execution_start", agentId: "a1", data: { toolCallId: "r", toolName: "view", arguments: {} } });
  idle.handle({ type: "session.compaction_start", data: {} });
  const turn = open();
  turn.handle({ type: "tool.execution_complete", agentId: "a1", data: { toolCallId: "r", success: true, result: { content: "ok" } } });
  turn.handle({ type: "session.compaction_complete", data: { success: true } });
  release();
  await turn.drain();
  rows = [];
  const later = open();
  later.handle({ type: "session.todos_changed", data: {} });
  await later.drain();
  assert.deepEqual(sent.filter((u) => u.toolCallId === "r").map((u) => u.sessionUpdate), ["tool_call", "tool_call_update"]);
  const compaction = sent.filter((u) => u.toolCallId?.startsWith("acp-compaction:"));
  assert.equal(new Set(compaction.map((u) => u.toolCallId)).size, 1);
  assert.deepEqual(sent.filter((u) => u.sessionUpdate === "plan").map((u) => u.entries.length), [1, 0]);
});

test("resends the committed answer when another message interrupted it on screen", async (t) => {
  const { sent, stream: s } = stream(t);
  s.handle({ type: "assistant.message_delta", data: { messageId: "final", deltaContent: "First part. " } });
  s.handle({ type: "assistant.message_delta", data: { messageId: "draft", deltaContent: "Scratch draft." } });
  s.handle({ type: "assistant.message_delta", data: { messageId: "final", deltaContent: "Second part." } });
  await s.finish({ messageId: "final", content: "First part. Second part." });
  assert.equal(texts(sent).at(-1), "\n\nFirst part. Second part.");
});

test("keeps the committed answer's leading indentation", async (t) => {
  const { sent, stream: s } = stream(t);
  s.handle({ type: "assistant.message_delta", data: { messageId: "draft", deltaContent: "fixture code" } });
  await s.finish({ messageId: "final", content: "    fixture code" });
  assert.equal(texts(sent).at(-1), "\n\n    fixture code");
});
