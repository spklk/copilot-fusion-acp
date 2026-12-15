import { randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";

// T3 treats a provider launched as `copilot` like Copilot's own ACP mode: it asks for these raw
// session events under this key, routes subagent work into child threads and shows search tools
// as file searches. The adapter forwards the events it is asked for, as `copilot --acp` does.
export const COPILOT_META_KEY = "github.com/copilot";
export const COPILOT_SESSION_EVENT = "github.com/copilot/sessionEvent";

const shellTools = new Set(["bash", "powershell"]);
const readTools = new Set(["view", "read", "read_file"]);
const searchTools = new Set(["rg", "grep", "glob"]);
const editTools = new Set(["apply_patch", "edit", "create", "str_replace", "str_replace_editor", "write", "write_file", "delete_file"]);
const reviewPhases = new Set(["judge", "critic"]);
const maxLiveOutput = 64 * 1024;

const text = (value) => ({ type: "content", content: { type: "text", text: value } });
const resolvePath = (cwd, path) => (isAbsolute(path) ? path : resolve(cwd, path));
const join = (lines) => lines.filter(Boolean).join("\n");

function patchPaths(patch) {
  return [...patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map((match) => match[1].trim());
}

function editPaths(args, cwd) {
  const paths = typeof args === "string" ? patchPaths(args)
    : [args?.path, args?.file_path, args?.filePath, args?.fileName, ...(typeof args?.input === "string" ? patchPaths(args.input) : [])];
  return [...new Set(paths.filter((path) => typeof path === "string" && path).map((path) => resolvePath(cwd, path)))];
}

function describeTool(data, cwd) {
  const name = data.toolName;
  const args = data.arguments ?? {};
  const path = typeof args.path === "string" ? resolvePath(cwd, args.path) : undefined;
  if (data.mcpServerName && data.mcpToolName) {
    return { kind: "other", title: `${data.mcpServerName}: ${data.mcpToolName}` };
  }
  if (shellTools.has(name)) return { kind: "execute", title: args.command ?? data.toolTitle ?? name };
  if (readTools.has(name)) return { kind: "read", title: path ? `Viewing ${path}` : data.toolTitle ?? name, ...(path && { locations: [{ path }] }) };
  if (searchTools.has(name)) {
    const where = [args.path, args.paths].flat().filter((value) => typeof value === "string").map((value) => ({ path: resolvePath(cwd, value) }));
    // T3 labels a search "Searched X in <folder>" from `path` in the raw input; Copilot's grep names it `paths`.
    const rawInput = typeof args.paths === "string" && args.path === undefined ? { ...args, path: args.paths } : undefined;
    return { kind: "search", title: args.pattern ? `Searching for '${args.pattern}'` : data.toolTitle ?? name, ...(where.length && { locations: where }), ...(rawInput && { rawInput }) };
  }
  if (editTools.has(name)) {
    const paths = editPaths(args, cwd);
    return { kind: name === "delete_file" ? "delete" : "edit", title: paths.length === 1 ? `Editing ${paths[0]}` : data.toolTitle ?? name, ...(paths.length && { locations: paths.map((value) => ({ path: value })) }) };
  }
  if (name === "web_fetch") return { kind: "fetch", title: args.url ? `Fetching ${args.url}` : data.toolTitle ?? name };
  if (name === "web_search") return { kind: "fetch", title: args.query ? `Searching the web: ${args.query}` : data.toolTitle ?? name };
  if (name === "task") return { kind: "other", title: args.description ?? data.toolTitle ?? "Subagent" };
  if (name === "sql") return { kind: "other", title: args.description ?? "Update todos" };
  if (name === "ask_user") return { kind: "other", title: args.message ?? args.question ?? "Asking you" };
  return { kind: "other", title: data.toolTitle ?? name };
}

const recommendedTiers = {
  efficiency: "Auto Efficiency",
  balance: "Copilot Fusion Standard (Auto Balance)",
  intelligence: "Copilot Fusion High (Auto Intelligence)",
};
const tokens = (usage) => usage && `Tokens: ${usage.inputTokens} in (${usage.cachedTokens ?? 0} cached), ${usage.outputTokens} out${usage.requestCount ? `, ${usage.requestCount} request(s)` : ""}`;
const seconds = (ms) => (typeof ms === "number" ? `${(ms / 1000).toFixed(1)} s` : undefined);
// Copilot can save a tool call without the namespace its tool search gave the tool. Once that tool is
// no longer loaded, GPT models refuse the whole conversation, on every retry. Claude models accept it.
const brokenToolHistory = /Missing namespace for function_call/;
const brokenToolHistoryAdvice = "GPT models can't continue this conversation, because Copilot saved an incomplete tool call in it. " +
  "Retrying won't help. Select a Claude model and send your message again, or start a new thread.";
export const errorAdvice = (message) => (brokenToolHistory.test(message) ? brokenToolHistoryAdvice : undefined);
const shorten = (value, length = 140) => (value.length > length ? `${value.slice(0, length - 1)}…` : value);

function phaseOutput(content) {
  try {
    const parsed = JSON.parse(content);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return Object.entries(parsed).map(([key, value]) =>
        `${key.charAt(0).toUpperCase()}${key.slice(1)}: ${typeof value === "string" ? value : JSON.stringify(value)}`).join("\n");
    }
  } catch {}
  return content;
}

const todoStatus = (status) => (status === "done" || status === "completed" ? "completed"
  : status === "in_progress" ? "in_progress" : "pending");

function routeSummary(data) {
  const critics = data.critics?.map(({ model, reasoningEffort }) => `${model}${reasoningEffort ? ` (${reasoningEffort})` : ""}`).join(", ");
  const phases = data.phasePlan?.map(({ kind, conditional }) => `${kind}${conditional ? " (if needed)" : ""}`).join(" → ");
  return join([
    `Pattern: ${data.pattern}`,
    `Primary model: ${data.primaryModel}${data.primaryReasoningEffort ? ` (${data.primaryReasoningEffort})` : ""}`,
    data.judgeModel && `Judge: ${data.judgeModel}`,
    critics && `Critics: ${critics}`,
    phases && `Phases: ${phases}`,
    `Fallback: ${data.fallbackModel}`,
    `Follow-up model: ${data.followUpModel}`,
    data.hint && `Hint: ${data.hint}`,
  ]);
}

function completionSummary(data) {
  return join([
    `Outcome: ${data.outcome}${data.degradedReason ? ` (degraded: ${data.degradedReason})` : ""}`,
    data.finalSourceModel && `Final answer from: ${data.finalSourceModel}${data.finalSourcePhaseId ? ` (phase ${data.finalSourcePhaseId})` : ""}`,
    `Tokens: ${data.inputTokens} in (${data.cachedTokens} cached), ${data.outputTokens} out`,
    `Duration: ${(data.durationMs / 1000).toFixed(1)} s`,
    data.failureReason && `Failure: ${data.failureReason}`,
    data.errorMessage && `Error: ${data.errorMessage}`,
  ]);
}

export const isReview = (fusion) => reviewPhases.has(fusion?.phaseKind) || fusion?.conversationScope === "review";

/**
 * ACP tool call IDs must be unique within a session, also across
 * reconnects (T3 keys its cards by session and ID), so generated IDs carry a prefix of their own.
 * A tool, compaction or model switch can start in one turn and finish after it (in a background
 * subagent, for example), and one queue keeps every update in the order Copilot sent it.
 */
export function createSessionStreams(prefix = randomUUID().slice(0, 8)) {
  let count = 0;
  return {
    next: () => (prefix ? `${prefix}-${++count}` : `${++count}`),
    queue: Promise.resolve(),
    announcedTools: new Set(),
    toolKinds: new Map(),
    liveOutput: new Map(),
    finishedTools: new Set(),
    switches: new Map(),
    compactions: new Map(),
    plan: undefined,
  };
}

export function createTurnStream({
  client, sessionId, cwd, session, extEvents = new Set(), routeLabel = "Copilot Fusion", shared = createSessionStreams(""),
}) {
  const enqueue = (work) => {
    shared.queue = shared.queue.then(work).catch((error) => console.error("Could not stream a Copilot event:", error.message));
  };
  let finished = false;
  const update = (value) => client.notify("session/update", { sessionId, update: value });
  const usage = { inputTokens: 0, outputTokens: 0, thoughtTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 };
  const streamedMessages = new Set();
  const streamedReasoning = new Set();
  const answers = new Map();
  const { announcedTools, toolKinds, liveOutput, finishedTools, switches, compactions, next } = shared;
  let last;
  let lastAnswer;
  let lastAnswerText = "";
  let lastMessage;
  let route;
  const phases = new Map();
  let phaseEvents = false;
  let intent;

  const meta = (agentId) => (agentId ? { _meta: { [COPILOT_META_KEY]: { agentId } } } : {});
  // Consecutive blocks of the same kind would run together, so a new block starts on a new paragraph.
  // Subagent text goes out unchanged: T3 moves it to the child thread by matching the raw delta.
  const chunk = async (kind, id, value, agentId) => {
    if (agentId) return update({ sessionUpdate: kind, content: { type: "text", text: value } });
    const separate = last && last.kind === kind && last.id !== id;
    await update({ sessionUpdate: kind, content: { type: "text", text: separate ? `\n\n${value}` : value } });
    last = { kind, id };
    if (kind === "agent_message_chunk") {
      answers.set(id, (answers.get(id) ?? "") + value);
      // The answer block on screen: another message's text starts a new one.
      lastAnswerText = lastAnswer === id ? lastAnswerText + value : value;
      lastAnswer = id;
    }
  };

  const card = (toolCallId, title, status, lines, extra = {}) => {
    last = undefined;
    const body = join(lines ?? []);
    return update({ sessionUpdate: "tool_call", toolCallId, kind: "think", status, title, ...(body && { content: [text(body)] }), ...extra });
  };
  const phaseTitle = (data) => `Fusion ${data.phaseKind ?? data.role ?? "phase"} phase · ${data.model ?? data.sourceModel ?? "model"}`
    + `${data.reasoningEffort ? ` (${data.reasoningEffort})` : ""}${data.conversationScope === "review" ? " · read-only review" : ""}`;
  const openPhase = async (data) => {
    if (!data?.phaseId) return;
    let entry = phases.get(data.phaseId);
    if (!entry) {
      // Without phase events, phases are only known from attributed output and run one after another.
      if (!phaseEvents) {
        for (const [phaseId, other] of phases) {
          if (other.open) await closePhase({ phaseId }, "completed", []);
        }
      }
      entry = { toolCallId: `fusion-phase:${data.fusionId}:${data.phaseId}`, open: true, answered: false, title: phaseTitle(data) };
      phases.set(data.phaseId, entry);
      await card(entry.toolCallId, entry.title, "in_progress", [], { rawInput: data });
    }
    return entry;
  };
  const notePhase = async (fusion, agentId, answered = false) => {
    if (agentId) return;
    const entry = await openPhase(fusion);
    if (entry && answered) entry.answered = true;
  };
  const closePhase = async (data, status, lines, title) => {
    const entry = await openPhase(data);
    if (!entry || !entry.open) return;
    entry.open = false;
    last = undefined;
    const body = join(lines);
    await update({
      sessionUpdate: "tool_call_update", toolCallId: entry.toolCallId, status, ...(title && { title }),
      ...(body && { content: [text(body)] }), rawOutput: data,
    });
  };

  const handlers = {
    "assistant.message_delta": async ({ data, agentId }) => {
      if (agentId && !extEvents.has("assistant.message_delta")) return;
      await notePhase(data.fusion, agentId, true);
      streamedMessages.add(data.messageId);
      await chunk(isReview(data.fusion) && !agentId ? "agent_thought_chunk" : "agent_message_chunk", data.messageId, data.deltaContent, agentId);
    },
    "assistant.reasoning_delta": async ({ data, agentId }) => {
      if (agentId && !extEvents.has("assistant.reasoning_delta")) return;
      await notePhase(data.fusion, agentId);
      streamedReasoning.add(data.reasoningId);
      await chunk("agent_thought_chunk", data.reasoningId, data.deltaContent, agentId);
    },
    "assistant.message": async ({ data, agentId }) => {
      if (agentId || !data.content || streamedMessages.has(data.messageId)) return;
      await notePhase(data.fusion, agentId, true);
      streamedMessages.add(data.messageId);
      await chunk(isReview(data.fusion) ? "agent_thought_chunk" : "agent_message_chunk", data.messageId, data.content);
    },
    "assistant.reasoning": async ({ data, agentId }) => {
      if (agentId || !data.content || streamedReasoning.has(data.reasoningId)) return;
      await chunk("agent_thought_chunk", data.reasoningId, data.content);
    },
    // When a Fusion phase commits, the runtime replays its tool events; a finished card stays finished.
    "tool.execution_start": async ({ data, agentId }) => {
      if (finishedTools.has(data.toolCallId) || announcedTools.has(data.toolCallId)) return;
      announcedTools.add(data.toolCallId);
      await notePhase(data.fusion, agentId);
      const described = describeTool(data, cwd);
      toolKinds.set(data.toolCallId, described.kind);
      last = undefined;
      await update({
        sessionUpdate: "tool_call", toolCallId: data.toolCallId, status: "in_progress",
        rawInput: data.arguments ?? {}, ...described, ...meta(agentId),
      });
    },
    "tool.shell_output": async ({ data, agentId }) => {
      if (finishedTools.has(data.toolCallId)) return;
      const output = ((liveOutput.get(data.toolCallId) ?? "") + data.text).slice(-maxLiveOutput);
      liveOutput.set(data.toolCallId, output);
      await update({ sessionUpdate: "tool_call_update", toolCallId: data.toolCallId, status: "in_progress", content: [text(output)], ...meta(agentId) });
    },
    "tool.execution_complete": async ({ data, agentId }) => {
      if (finishedTools.has(data.toolCallId)) return;
      finishedTools.add(data.toolCallId);
      liveOutput.delete(data.toolCallId);
      const locations = data.fileEdits?.map(({ path }) => ({ path: resolvePath(cwd, path) }));
      // `detailedContent` is Copilot's complete output for display; `content` may be shortened for the
      // model. A file read's detailed form is a diff of the whole file, so reads keep `content`.
      const kind = toolKinds.get(data.toolCallId);
      toolKinds.delete(data.toolCallId);
      const display = kind === "read" ? data.result?.content : data.result?.detailedContent ?? data.result?.content;
      const output = data.success ? display : data.error?.message ?? "The tool failed.";
      await update({
        sessionUpdate: "tool_call_update", toolCallId: data.toolCallId, status: data.success ? "completed" : "failed",
        ...(locations?.length && { locations }),
        // T3 shows a failed subagent's `rawOutput.content` as its result.
        content: output ? [text(output)] : [],
        rawOutput: data.success ? data.result ?? {} : { content: output, ...data.error }, ...meta(agentId),
      });
    },
    // Copilot leaves a tool it interrupts (a stopped turn, say) without a completion event.
    "agent.interrupted": async ({ data, agentId }) => {
      for (const toolCallId of data?.toolCallIds ?? []) {
        if (finishedTools.has(toolCallId) || !announcedTools.has(toolCallId)) continue;
        finishedTools.add(toolCallId);
        liveOutput.delete(toolCallId);
        toolKinds.delete(toolCallId);
        await update({
          sessionUpdate: "tool_call_update", toolCallId, status: "failed",
          content: [text("Stopped before it finished.")], ...meta(agentId),
        });
      }
    },
    "tool.execution_progress": async ({ data, agentId }) => {
      if (finishedTools.has(data.toolCallId) || liveOutput.has(data.toolCallId) || !data.progressMessage) return;
      await update({ sessionUpdate: "tool_call_update", toolCallId: data.toolCallId, status: "in_progress", content: [text(data.progressMessage)], ...meta(agentId) });
    },
    "assistant.intent": async ({ data, agentId }) => {
      if (agentId || !data.intent || data.intent === intent) return;
      intent = data.intent;
      await chunk("agent_thought_chunk", `intent:${next()}`, `**${data.intent}**\n\n`);
    },
    "skill.invoked": async ({ data, agentId }) => {
      await card(`skill:${next()}`, `Skill: ${data.name}`, "completed", [
        data.description, data.pluginName && `Plugin: ${data.pluginName}${data.pluginVersion ? ` ${data.pluginVersion}` : ""}`,
        data.source && `Source: ${data.source}`, data.path && `Path: ${data.path}`, data.arguments && `Arguments: ${data.arguments}`,
      ], { rawInput: { name: data.name, path: data.path, trigger: data.trigger }, ...meta(agentId) });
    },
    "hook.start": async ({ data, agentId }) => {
      await card(`hook:${data.hookInvocationId}`, `Hook: ${data.hookType}`, "in_progress", [], { rawInput: data.input ?? {}, ...meta(agentId) });
    },
    "hook.end": async ({ data, agentId }) => {
      const detail = data.error ? data.error.message ?? JSON.stringify(data.error) : data.output === undefined ? "" : typeof data.output === "string" ? data.output : JSON.stringify(data.output, null, 2);
      await update({
        sessionUpdate: "tool_call_update", toolCallId: `hook:${data.hookInvocationId}`, status: data.success ? "completed" : "failed",
        ...(detail && { content: [text(detail)] }), rawOutput: data.output ?? data.error ?? {}, ...meta(agentId),
      });
    },
    "session.todos_changed": async () => {
      const { rows } = await session.rpc.plan.readSqlTodos();
      const entries = rows.filter((row) => row.title || row.description).map((row) => ({
        content: row.title || row.description, priority: "medium", status: todoStatus(row.status),
      }));
      const listed = JSON.stringify(entries);

      if (listed === shared.plan || (!entries.length && shared.plan === undefined)) return;
      shared.plan = listed;
      await update({ sessionUpdate: "plan", entries });
    },
    "session.fusion_route_started": async ({ data, agentId }) => {
      if (agentId) return;
      route = `fusion-route:${data.attemptId ?? next()}`;
      last = undefined;
      await update({ sessionUpdate: "tool_call", toolCallId: route, kind: "think", status: "in_progress", title: `${routeLabel}: choosing a route`, rawInput: data });
    },
    "session.fusion_resolved": async ({ data, agentId }) => {
      if (agentId) return;
      route ??= `fusion-route:${data.fusionId}`;
      await update({
        sessionUpdate: "tool_call_update", toolCallId: route, status: "in_progress",
        title: `${routeLabel} · ${data.pattern} · ${data.primaryModel}`, content: [text(routeSummary(data))], rawOutput: data,
      });
    },
    "session.fusion_route_failed": async ({ data, agentId }) => {
      if (agentId || !route) return;
      await update({
        sessionUpdate: "tool_call_update", toolCallId: route, status: "failed",
        title: `${routeLabel}: routing failed, using ${data.fallbackModel}`,
        content: [text(join([`Reason: ${data.reason}`, data.errorMessage && `Error: ${data.errorMessage}`]))], rawOutput: data,
      });
      route = undefined;
    },
    "assistant.fusion_phase_started": async ({ data, agentId }) => {
      if (agentId) return;
      phaseEvents = true;
      await openPhase(data);
    },
    "assistant.fusion_phase_completed": async ({ data, agentId }) => {
      if (agentId) return;
      const entry = phases.get(data.phaseId);
      const verdict = data.verdict ? ` — verdict: ${shorten(data.verdict, 80)}` : "";
      await closePhase(data, data.status === "succeeded" ? "completed" : "failed", [
        data.verdict && `Verdict: ${data.verdict}`,
        data.status !== "succeeded" && `Status: ${data.status}`,
        `Model: ${data.model}${data.reasoningEffort ? ` (${data.reasoningEffort})` : ""}${data.readOnly ? ", read-only" : ""}`,
        seconds(data.durationMs) && `Duration: ${seconds(data.durationMs)}`,
        tokens(data.usage),
        !(entry?.answered) && data.content && `\n${phaseOutput(data.content)}`,
      ], verdict && `${entry?.title ?? phaseTitle(data)}${verdict}`);
    },
    "assistant.fusion_phase_failed": async ({ data, agentId }) => {
      if (agentId) return;
      await closePhase(data, "failed", [
        `Failed: ${data.reason}`,
        data.errorMessage && `Error: ${data.errorMessage}`,
        data.degradedToPhaseId && `Continued with phase ${data.degradedToPhaseId}`,
        seconds(data.durationMs) && `Duration: ${seconds(data.durationMs)}`,
        tokens(data.usage),
      ]);
    },
    "session.model_change": async ({ data, agentId }) => {
      // Changes the runtime makes on its own carry a cause; selections made through the picker do not.
      if (!data.cause || !data.previousModel || data.previousModel === data.newModel) return;
      await card(`model-change:${next()}`, `Model changed: ${data.previousModel} → ${data.newModel}`, "completed",
        [data.cause && `Cause: ${data.cause}`], { rawInput: data, ...meta(agentId) });
    },
    "model.call_failure": async ({ data, agentId }) => {
      await card(`model-failure:${next()}`, `Model call failed${data.model ? ` · ${data.model}` : ""}${data.retryAttempt ? ` (attempt ${data.retryAttempt})` : ""}`, "failed", [
        data.errorMessage && `Error: ${data.errorMessage}`,
        (data.statusCode || data.errorCode || data.errorType) && `Code: ${[data.statusCode, data.errorCode, data.errorType].filter(Boolean).join(" · ")}`,
        data.failureKind && `Kind: ${data.failureKind}`,
        data.incompleteStreamReason && `Stream ended: ${data.incompleteStreamReason}`,
        data.fusion?.phaseKind && `Fusion phase: ${data.fusion.phaseKind}`,
      ], { rawInput: data, ...meta(agentId) });
    },
    "auto_mode_switch.requested": async ({ data }) => {
      const toolCallId = `auto-switch:${data.requestId}`;
      switches.set(data.requestId, toolCallId);
      await card(toolCallId, `Auto wants to switch models${data.errorCode ? ` (${data.errorCode})` : ""}`, "in_progress",
        [data.retryAfterSeconds && `Retry after ${data.retryAfterSeconds} s`], { rawInput: data });
    },
    "auto_mode_switch.completed": async ({ data }) => {
      const toolCallId = switches.get(data.requestId);
      if (!toolCallId) return;
      switches.delete(data.requestId);
      await update({ sessionUpdate: "tool_call_update", toolCallId, status: data.response === "no" ? "failed" : "completed", content: [text(`Answer: ${data.response}`)], rawOutput: data });
    },
    "session.auto_tier_recommendation": async ({ data }) => {
      await card(`tier-recommendation:${next()}`, `Copilot recommends ${recommendedTiers[data.recommendedAutoTier] ?? data.recommendedAutoTier}`, "completed", [], { rawInput: data });
    },
    "session.error": async ({ data, agentId }) => {
      // A subagent has its own conversation; the advice is about the thread's.
      const advice = agentId ? undefined : errorAdvice(data.message);
      await card(`notice:${next()}`, advice ? "Copilot can't continue this conversation with a GPT model" : `Error: ${shorten(data.message)}`, "failed", [
        advice && `${advice}\n`,
        (advice || data.message.length > 140) && data.message,
        `Type: ${data.errorType}${data.statusCode ? ` · ${data.statusCode}` : ""}${data.errorCode ? ` · ${data.errorCode}` : ""}`,
        data.providerErrorCode && `Provider: ${[data.providerErrorType, data.providerErrorCode, data.providerErrorParam].filter(Boolean).join(" · ")}`,
        data.remediation && `Suggested action: ${data.remediation}`,
      ], { rawInput: data, ...meta(agentId) });
    },
    "session.warning": async ({ data, agentId }) => {
      await card(`notice:${next()}`, `Warning: ${shorten(data.message)}`, "completed", [
        data.message.length > 140 && data.message, `Type: ${data.warningType}`, data.url, data.remediation && `Suggested action: ${data.remediation}`,
      ], { rawInput: data, ...meta(agentId) });
    },
    "session.info": async ({ data, agentId }) => {
      await card(`notice:${next()}`, shorten(data.message), "completed", [data.message.length > 140 && data.message, data.tip, data.url], { rawInput: data, ...meta(agentId) });
    },
    // T3 shows a tool call whose ID starts with `acp-compaction:` as a compaction, with `rawOutput` as its summary.
    "session.compaction_start": async ({ data, agentId }) => {
      if (agentId) return;
      const toolCallId = `acp-compaction:${data.compactionAttemptId ?? next()}`;
      compactions.set(data.compactionAttemptId ?? "current", toolCallId);
      await card(toolCallId, "Compacting context", "in_progress", [
        data.trigger && `Trigger: ${data.trigger}`,
        data.currentTokens !== undefined && `Context: ${data.currentTokens}${data.tokenLimit ? ` of ${data.tokenLimit}` : ""} tokens`,
        data.switchTargetModel && `Switching to: ${data.switchTargetModel}`,
      ], { rawInput: data });
    },
    "session.compaction_complete": async ({ data, agentId }) => {
      if (agentId) return;
      let toolCallId = compactions.get(data.compactionAttemptId ?? "current");
      if (!toolCallId) {
        toolCallId = `acp-compaction:${data.compactionAttemptId ?? next()}`;
        await card(toolCallId, "Compacting context", "in_progress", [], { rawInput: {} });
      }
      compactions.delete(data.compactionAttemptId ?? "current");
      const stats = join([
        data.preCompactionTokens !== undefined && `Tokens: ${data.preCompactionTokens} → ${data.postCompactionTokens ?? "?"}`,
        data.messagesRemoved !== undefined && `Messages removed: ${data.messagesRemoved}`,
        data.model && `Summarized by: ${data.model}`,
        data.trigger && `Trigger: ${data.trigger}`,
        !data.success && `Failed: ${data.failureReason ?? data.error ?? data.outcome ?? "unknown"}`,
      ]);
      last = undefined;
      await update({
        sessionUpdate: "tool_call_update", toolCallId, status: data.success ? "completed" : "failed",
        ...(stats && { content: [text(stats)] }), rawOutput: data.summaryContent || stats,
      });
    },
    "session.truncation": async ({ data, agentId }) => {
      if (agentId) return;
      await card(`truncation:${next()}`, `Context truncated: ${data.messagesRemovedDuringTruncation} messages (${data.tokensRemovedDuringTruncation} tokens) removed`, "completed", [
        `Tokens: ${data.preTruncationTokensInMessages} → ${data.postTruncationTokensInMessages} of ${data.tokenLimit}`,
        `By: ${data.performedBy}`,
      ], { rawInput: data });
    },
    "session.fusion_completed": async ({ data, agentId }) => {
      if (agentId) return;
      for (const [phaseId, entry] of phases) {
        if (entry.open) await closePhase({ phaseId }, data.outcome === "completed" ? "completed" : "failed", []);
      }
      if (!route) return;
      await update({
        sessionUpdate: "tool_call_update", toolCallId: route, status: data.outcome === "completed" ? "completed" : "failed",
        content: [text(completionSummary(data))], rawOutput: data,
      });
      route = undefined;
    },
    "session.auto_mode_resolved": async ({ data, agentId }) => {
      // Fusion Standard routes like Auto and reports its choice only here; High and Max have a route card.
      if (agentId || !routeLabel || route || !data.chosenModel) return;
      last = undefined;
      await update({
        sessionUpdate: "tool_call", toolCallId: `auto-route:${next()}`, kind: "think", status: "completed", title: `${routeLabel} chose ${data.chosenModel}`,
        ...(data.selectionReason && { content: [text(data.selectionReason)] }), rawInput: data,
      });
    },
    "session.usage_info": async ({ data, agentId }) => {
      if (agentId) return;
      await update({ sessionUpdate: "usage_update", used: data.currentTokens, size: data.tokenLimit });
    },
    "assistant.usage": async ({ data }) => {
      usage.inputTokens += data.inputTokens ?? 0;
      usage.outputTokens += data.outputTokens ?? 0;
      usage.thoughtTokens += data.reasoningTokens ?? 0;
      usage.cachedReadTokens += data.cacheReadTokens ?? 0;
      usage.cachedWriteTokens += data.cacheWriteTokens ?? 0;
    },
  };

  return {
    handle(event) {
      if (event.type === "assistant.message" && !event.agentId && event.data?.content && !isReview(event.data.fusion)) {
        lastMessage = event.data;
      }
      // T3 closes the child thread on `subagent.failed`; the error is sent into it first,
      // routed the way T3 routes subagent text (a raw delta followed by the same chunk).
      if (event.type === "subagent.failed" && event.agentId && extEvents.has("assistant.message_delta")) {
        const failure = `Subagent failed: ${event.data.error}`;
        enqueue(() => client.notify(COPILOT_SESSION_EVENT, {
          sessionId, type: "assistant.message_delta", timestamp: event.timestamp, agentId: event.agentId,
          data: { messageId: `subagent-failure:${event.data.toolCallId}`, deltaContent: failure },
        }));
        enqueue(() => chunk("agent_message_chunk", undefined, failure, event.agentId));
      }
      if (extEvents.has(event.type)) {
        enqueue(() => client.notify(COPILOT_SESSION_EVENT, {
          sessionId, type: event.type, timestamp: event.timestamp,
          ...(event.agentId && { agentId: event.agentId }), data: event.data ?? {},
        }));
      }
      const handler = handlers[event.type];
      if (handler) enqueue(() => handler(event));
    },
    notice(title, lines, status = "completed") {
      enqueue(() => card(`notice:${next()}`, title, status, lines));
    },
    // `final` is the turn's final assistant message. A Fusion turn can stream an earlier draft and
    // commit a different answer, so the final answer is sent unless the client already has it.
    // The last committed root message seen, for a turn that ends in an error.
    lastMessage: () => lastMessage,
    async drain() {
      await shared.queue;
      return { replied: answers.size > 0, usage: { ...usage, totalTokens: usage.inputTokens + usage.outputTokens } };
    },
    async finish(final) {
      await shared.queue;
      if (!finished) {
        finished = true;
        const content = typeof final?.content === "string" ? final.content : "";
        const lastAnswerMatchesFinal = lastAnswer !== undefined && lastAnswerText.trimEnd() === content.trimEnd();
        if (content.trim() && !lastAnswerMatchesFinal) await chunk("agent_message_chunk", `final:${final.messageId ?? ""}`, content);
      }
      return this.drain();
    },
  };
}
