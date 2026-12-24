import { AgentApp, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import { COPILOT_META_KEY, createSessionStreams, createTurnStream, errorAdvice, isReview } from "./turn-stream.mjs";

const tiers = ["standard", "high", "max"];
const tierLabels = {
  standard: { name: "Standard", description: "Balanced routing and cost" },
  high: { name: "High", description: "HydraFusion cascade routing" },
  max: { name: "Max", description: "Maximum HydraFusion routing" },
};
const routingIds = { standard: "balance", high: "hydrafusion", max: "hydrafusion-max" };
// Turns have no time limit, as with T3 Code's other providers; they end when Copilot finishes or on Stop.
// The SDK requires a timeout for its wait, so it gets one that never expires.
const sdkWaitMs = 2 ** 52;
const legacyTier = (id) => tiers.find((tier) => `fusion-${tier}` === id);
const tierForRoutingId = (id) => tiers.find((tier) => routingIds[tier] === id);
const contextTiers = [
  { value: "default", name: "Default" },
  { value: "long_context", name: "Long context" },
];
const fusionEntry = { name: "Copilot Fusion", longContext: true, efforts: [], context: contextTiers };
const priceCategories = { low: "Low cost", medium: "Medium cost", high: "High cost", very_high: "Very high cost" };
const priceFields = [
  ["input", "inputPrice"], ["output", "outputPrice"], ["cache read", "cacheReadPrice"],
  ["cache write", "cacheWritePrice"], ["1-hour cache write", "cacheWrite1hPrice"],
];
const tokenCount = (count) => count >= 1e6 ? `${+(count / 1e6).toFixed(2)}M` : `${Math.round(count / 1000)}K`;

// The cost of one context tier, as VS Code's model picker shows it. Copilot prices every model in
// AI credits (`models.listTokenPriceUnits`), per batch of `batchSize` tokens.
function priceText(tier, batchSize, category) {
  const prices = priceFields.filter(([, key]) => Number.isFinite(tier[key])).map(([label, key]) => `${label} ${tier[key]}`);
  return [
    priceCategories[category],
    prices.length > 0 && `Credits per ${tokenCount(batchSize ?? 1e6)} tokens: ${prices.join(" · ")}`,
  ].filter(Boolean).join(". ") || undefined;
}

// A priced model offers its context sizes, each named by its size and described by its prices. A
// model with one size gets a one-choice option, so the picker still shows its size and prices.
function contextChoices(prices, category) {
  if (!prices) return undefined;
  const choice = (value, fallback, tier) => {
    const description = priceText(tier, prices.batchSize, category);
    return { value, name: tier.maxPromptTokens ? tokenCount(tier.maxPromptTokens) : fallback, ...(description && { description }) };
  };
  return [choice("default", "Standard", prices), ...(prices.longContext ? [choice("long_context", "Long context", prices.longContext)] : [])];
}
// Without HYDRAFUSION_LONG_CONTEXT, Fusion routing drops the session's context tier. The runtime
// streams staged Fusion phases only for its own CLI unless HYDRAFUSION_STAGED_STREAMING is set,
// as VS Code does.
const featureFlags = { HYDRAFUSION_LONG_CONTEXT: true, HYDRAFUSION_STAGED_STREAMING: true };
const builtinMcpServers = ["github-mcp-server", "githubiq"];

async function modelCatalog(sdk) {
  const options = new Map([["fusion", fusionEntry]]);
  for (const { id, name, policy, billing, modelPickerPriceCategory, supportedReasoningEfforts, defaultReasoningEffort } of await sdk.listModels()) {
    if (policy?.state === "disabled" || ["fusion", "hydrafusion", "hydrafusion-max"].includes(id)) continue;
    if (!options.has(id)) {
      options.set(id, {
        name: name ?? id,
        longContext: !!billing?.tokenPrices?.longContext,
        context: contextChoices(billing?.tokenPrices, modelPickerPriceCategory),
        efforts: Array.isArray(supportedReasoningEfforts) ? supportedReasoningEfforts : [],
        defaultEffort: defaultReasoningEffort,
      });
    }
  }
  return options;
}

const supportsLongContext = (state, model = state.model) => state.catalog.get(model)?.longContext === true;
const contextOptionsFor = (state, model = state.model) => state.catalog.get(model)?.context ?? [];
const contextTierFor = (state, model = state.model) =>
  supportsLongContext(state, model) ? state.contextTier : undefined;
const supportedEffortsFor = (state, model = state.model) =>
  model === "fusion" ? [] : (state.catalog.get(model)?.efforts ?? []);
const effectiveReasoningEffort = (state, model = state.model, preferred = state.reasoningEffort) => {
  const efforts = supportedEffortsFor(state, model);
  if (efforts.length === 0) return undefined;
  if (preferred && efforts.includes(preferred)) return preferred;
  const fallback = state.catalog.get(model)?.defaultEffort;
  return fallback && efforts.includes(fallback) ? fallback : efforts[0];
};

function config(state) {
  const efforts = supportedEffortsFor(state);
  const reasoningEffort = effectiveReasoningEffort(state);
  return {
    configOptions: [{
      category: "model",
      id: "model",
      name: "Model",
      type: "select",
      currentValue: state.model,
      options: Array.from(state.catalog, ([value, { name }]) => ({ value, name })),
    }, ...(state.model === "fusion" ? [{
      category: "thought_level",
      id: "effort",
      name: "Effort",
      type: "select",
      currentValue: state.fusionTier,
      options: tiers.map((value) => ({ value, ...tierLabels[value] })),
    }] : efforts.length > 0 ? [{
      category: "thought_level",
      id: "reasoning_effort",
      name: "Reasoning Effort",
      type: "select",
      currentValue: reasoningEffort,
      options: efforts.map((value) => ({ value, name: value })),
    }] : []), ...(contextOptionsFor(state).length > 0 ? [{
      category: "model_config",
      id: "context",
      name: "Context",
      type: "select",
      currentValue: contextTierFor(state) ?? "default",
      options: contextOptionsFor(state),
    }] : [])],
  };
}

function promptText(blocks) {
  const text = blocks.map((block) => {
    if (block.type === "text") return block.text;
    if (block.type === "resource_link") return `Resource: ${block.uri}`;
    if (block.type === "resource" && typeof block.resource.text === "string") {
      return `Resource: ${block.resource.uri}\n${block.resource.text}`;
    }
    throw RequestError.invalidParams({ message: `Unsupported prompt block: ${block.type}` });
  }).join("\n\n");
  if (!text.trim()) throw RequestError.invalidParams({ message: "A text prompt is required." });
  return text;
}

function mcpServers(servers) {
  const entries = servers.map((server) => {
    if (!server.type || server.type === "stdio") {
      return [server.name, {
        type: "stdio",
        command: server.command,
        args: server.args,
        env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])),
        tools: ["*"],
      }];
    }
    return [server.name, {
      type: server.type,
      url: server.url,
      headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
      tools: ["*"],
    }];
  });
  if (new Set(entries.map(([name]) => name)).size !== entries.length) {
    throw RequestError.invalidParams({ message: "MCP server names must be distinct." });
  }
  return Object.fromEntries(entries);
}

function elicitationHandler(state, client, supported) {
  return async (request) => {
    const turn = state.cancel?.signal;
    if (!turn || turn.aborted) return { action: "cancel" };
    const mode = request.mode ?? "form";
    if (mode === "url" ? !supported.url || !request.url : !supported.form) return { action: "decline" };
    const source = request.elicitationSource;
    const sourceLabel = source && JSON.stringify(source).replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu,
      (char) => `\\u{${char.codePointAt(0).toString(16)}}`);
    const { signal, release } = pendingRequest(state, turn, request.requestId);
    try {
      const result = await client.request("elicitation/create", {
        sessionId: state.session.sessionId,
        mode,
        message: sourceLabel ? `MCP server: ${sourceLabel}\n\nServer message:\n${request.message}` : request.message,
        ...(mode === "url"
          ? { url: request.url, elicitationId: request.requestId ?? crypto.randomUUID() }
          : { requestedSchema: request.requestedSchema ?? { type: "object", properties: {} } }),
        ...(source ? { _meta: { [COPILOT_META_KEY]: { elicitationSource: source } } }
          : state.askUserToolCallId && { toolCallId: state.askUserToolCallId }),
      }, { cancellationSignal: signal, stopWaitingOnCancel: true });
      return { action: result.action, ...(result.content && { content: result.content }) };
    } catch (error) {
      if (!signal.aborted) console.error("Could not ask the user through T3, error code:", error.code ?? "none");
      return { action: "cancel" };
    } finally {
      release();
    }
  };
}

function pendingRequest(state, turn, requestId) {
  const ask = new AbortController();
  const stop = () => ask.abort();
  turn.addEventListener("abort", stop, { once: true });
  if (requestId) state.pending.set(requestId, ask);
  return {
    signal: ask.signal,
    release: () => {
      turn.removeEventListener("abort", stop);
      if (requestId && state.pending.get(requestId) === ask) state.pending.delete(requestId);
    },
  };
}

// Managed policy can require a human answer. A standard prompt kind's own marker is current
// (Assisted approval can clear it); otherwise the raw request's marker decides.
const standardPromptKinds = new Set(["commands", "read", "write", "url", "workflow"]);
const managedApprovalRequired = (permission, invocation) => {
  const prompt = invocation?.promptRequest;
  return !!(prompt && standardPromptKinds.has(prompt.kind) ? prompt.managedApprovalRequired : permission.managedApprovalRequired);
};

// The user's instructions, skills, hooks (account and safety guards) and MCP servers live in
// COPILOT_HOME and the workspace, and the SDK loads them only with config discovery on. No-tools
// sessions load none of them.
export const configOptions = (noTools) => noTools
  ? { tools: { availableTools: [] }, enableConfigDiscovery: false }
  : { enableConfigDiscovery: true };

function makeSessionOptions(params, state, client, noTools, elicitation) {
  return {
    workingDirectory: params.cwd,
    sessionLifecycleMode: "per-turn",
    streaming: true,
    includeSubAgentStreamingEvents: true,
    ...((elicitation.form || elicitation.url) && {
      interaction: {
        ...(elicitation.form && { askUserVariant: "elicitation" }),
        onElicitationRequest: elicitationHandler(state, client, elicitation),
      },
    }),
    experiments: { flags: featureFlags },
    ...configOptions(noTools),
    // Filtering the tool catalog alone does not stop MCP startup or authentication.
    mcp: noTools
      ? { servers: {}, disabledServers: [...new Set([...builtinMcpServers, ...params.mcpServers.map(({ name }) => name)])] }
      : { servers: mcpServers(params.mcpServers) },
    permissions: {
      mode: "manual",
      onRequest: async (permission, invocation) => {
        const turn = state.cancel?.signal;
        if (!turn || turn.aborted) return { kind: "reject" };
        // Background work from an earlier turn can ask while this one runs; it is not this turn's to approve.
        if (!state.turn?.messageId || state.foreignTools.has(permission.toolCallId)) return { kind: "reject" };
        if (managedApprovalRequired(permission, invocation)) {
          return { kind: "reject", feedback: "This provider cannot verify a managed human approval." };
        }
        const title = permission.fullCommandText ?? permission.fileName ??
          permission.toolName ?? `Copilot ${permission.kind} permission`;
        const options = [
          { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
          { optionId: "reject_once", kind: "reject_once", name: "Reject" },
        ];
        const { signal, release } = pendingRequest(state, turn, invocation?.requestId);
        try {
          const result = await client.request("session/request_permission", {
            sessionId: state.session.sessionId,
            toolCall: {
              toolCallId: permission.toolCallId ?? crypto.randomUUID(),
              title,
              kind: ({ shell: "execute", write: "edit", read: "read" })[permission.kind] ?? "other",
              status: "pending",
              rawInput: permission,
            },
            options,
          }, { cancellationSignal: signal, stopWaitingOnCancel: true });
          return result.outcome.outcome === "selected" && result.outcome.optionId === "allow_once"
            ? { kind: "approved" }
            : { kind: "reject" };
        } catch (error) {
          if (!signal.aborted) console.error("Could not request T3 permission, error code:", error.code ?? "none");
          return { kind: "reject" };
        } finally {
          release();
        }
      },
    },
  };
}

const notifyText = (client, sessionId, sessionUpdate, text) =>
  client.notify("session/update", { sessionId, update: { sessionUpdate, content: { type: "text", text } } });

function journalSelection(events) {
  for (const { type, data, agentId } of events.toReversed()) {
    if (agentId) continue;
    const model = type === "session.model_change" ? data.newModel
      : type === "session.start" ? data.selectedModel : undefined;
    if (!model) continue;
    const tier = tierForRoutingId(data.autoTierIdCompat ?? data.autoTier);
    return model === "auto" && tier ? { model: "fusion", fusionTier: tier } : { model };
  }
}

// The Fusion tier the runtime runs, or will run from the next prompt. `fusionTier` is missing
// until Auto metadata is known (after a cold resume, for example), so the routing ID in `autoTier`
// is used then. A pending tier, including null for plain Auto, replaces the committed one.
function runtimeTier(current, { pending = true } = {}) {
  if (current.modelId !== "auto") return undefined;
  if (pending && current.pendingAutoTier !== undefined) return tierForRoutingId(current.pendingAutoTier);
  return tiers.includes(current.fusionTier) ? current.fusionTier : tierForRoutingId(current.autoTier);
}

function currentSelection(current) {
  const tier = runtimeTier(current, { pending: false });
  return tier ? { model: "fusion", fusionTier: tier } : { model: current.modelId };
}

function normalizeSavedSelection(saved) {
  if (!saved?.model) return;
  const tier = legacyTier(saved.model);
  if (tier) return { ...saved, model: "fusion", fusionTier: saved.fusionTier ?? tier };
  return saved;
}

// Context tier and reasoning effort are compared only where the adapter sets them explicitly, so a
// restore can always put them back.
function runsOptions(state, current) {
  if (state.model === "auto") return true;
  if (supportsLongContext(state) && (current.contextTier ?? "default") !== state.contextTier) return false;
  const effort = effectiveReasoningEffort(state);
  return !effort || current.reasoningEffort === undefined || current.reasoningEffort === effort;
}

// A Fusion tier just selected is pending until the next prompt commits it. Plain Auto has no Auto
// preference at all (seen live: no `autoTier` once committed, `pendingAutoTier: null` while
// returning to it), so a non-Fusion preference such as `efficiency` is not plain Auto either.
const runsSelection = (state, current) => runsOptions(state, current) && runsModel(state, current);
function runsModel(state, current) {
  if (state.model === "fusion") return runtimeTier(current) === state.fusionTier;
  if (state.model === "auto") {
    const preference = current.pendingAutoTier !== undefined ? current.pendingAutoTier : current.autoTier;
    return current.modelId === "auto" && preference == null && !runtimeTier(current);
  }
  return current.modelId === state.model;
}

const describeSelection = (state) => (state.model === "fusion"
  ? `Copilot Fusion ${tierLabels[state.fusionTier].name}` : state.catalog.get(state.model)?.name ?? state.model);

const selectionOf = (state) => ({
  model: state.model, fusionTier: state.fusionTier, contextTier: state.contextTier, reasoningEffort: state.reasoningEffort,
  prompted: state.prompted,
});

// Errors from Copilot keep JSON-RPC's internal-error code with the message as `details`, which is
// how T3 recognizes a lost Copilot session and restarts it.
const failure = (message, extra = {}) => new RequestError(-32603, message, { details: message, ...extra });
const runtimeError = (error) => {
  if (error instanceof RequestError) return error;
  const advice = errorAdvice(error.message);
  return failure(advice ? `${advice} Copilot reported: ${error.message}` : error.message);
};

async function requireManualPermissions(session) {
  const result = session.permissionModeResult ?? await session.rpc.permissions.getMode();
  if (result?.mode !== "manual") {
    throw failure("Copilot did not confirm manual permission mode; the session was not opened.");
  }
}

// What the runtime reports, in the terms of the picker.
const describeRuntime = (state, current) => [
  current.modelId === "auto" && runtimeTier(current) ? `Copilot Fusion ${tierLabels[runtimeTier(current)]?.name ?? runtimeTier(current)}` : current.modelId,
  supportsLongContext(state) && `context ${current.contextTier ?? "default"}`,
  effectiveReasoningEffort(state) && current.reasoningEffort && `reasoning effort ${current.reasoningEffort}`,
].filter(Boolean).join(", ");
const describeSettings = (state) => [
  describeSelection(state),
  supportsLongContext(state) && `context ${state.contextTier}`,
  effectiveReasoningEffort(state) && `reasoning effort ${effectiveReasoningEffort(state)}`,
].filter(Boolean).join(", ");
// A model can leave the catalog (retired, or disabled by policy) while Copilot keeps the
// conversation, so the session opens on Fusion Standard instead of failing for good.
const replaceRetiredModel = (state) => {
  if (state.catalog.has(state.model)) return undefined;
  const retired = state.model;
  Object.assign(state, { model: "fusion", fusionTier: "standard", reasoningEffort: undefined });
  return retired;
};
const noticeRetired = (client, sessionId, state, retired) => client.notify("session/update", {
  sessionId,
  update: {
    sessionUpdate: "tool_call", toolCallId: `notice:${state.streams.next()}`, kind: "think", status: "failed",
    title: `${retired} is no longer available`,
    content: [{ type: "content", content: { type: "text", text: "This session now uses Copilot Fusion Standard. Choose another model from the model menu." } }],
  },
});
const checkTimeoutMs = 30 * 1000;
const withDeadline = (promise, ms, message, signal) => {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  const first = Promise.race([promise, late]);
  // The timer goes as soon as the wait ends, cancelled or not: left running, it holds the process open.
  return (signal ? unlessCancelled(signal, first) : first).finally(() => clearTimeout(timer));
};
// Resolves with undefined once `signal` aborts, so a slow runtime call cannot hold Cancel or Close.
const unlessCancelled = (signal, promise) => new Promise((resolve, reject) => {
  const stop = () => resolve(undefined);
  if (signal.aborted) return stop();
  signal.addEventListener("abort", stop, { once: true });
  promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
});
// Copilot's skills as ACP commands, the way `copilot --acp` offers them: T3 lists them in its "/"
// menu and sends a chosen one back as "/name input". Returns the names, empty if listing failed.
async function offerSkills(client, sessionId, session) {
  const names = new Set();
  if (!session.rpc?.commands?.list) return names; // a runtime without a command list offers none
  try {
    const { commands } = await withDeadline(
      session.rpc.commands.list({ includeSkills: true, includeBuiltins: false, includeClientCommands: false }),
      checkTimeoutMs, "Copilot did not list its skills in time.");
    const skills = commands.filter(({ kind }) => kind === "skill");
    for (const { name } of skills) names.add(name);
    if (skills.length) {
      await client.notify("session/update", { sessionId, update: {
        sessionUpdate: "available_commands_update",
        availableCommands: skills.map(({ name, description, input }) => ({
          name, description, ...(input?.hint ? { input: { hint: input.hint } } : {}),
        })),
      } });
    }
  } catch (error) {
    console.error("Could not offer Copilot's skills as commands:", error.message);
  }
  return names;
}
// "/name input" naming one of the session's skills, as Copilot's command invocation takes it.
function skillInvocation(prompt, names) {
  const [, name, input] = /^\/(\S+)\s*([\s\S]*)$/.exec(prompt.trim()) ?? [];
  return name && names.has(name) ? { name, ...(input ? { input } : {}) } : undefined;
}
const count = (value) => (typeof value === "number" ? value.toLocaleString("en-US") : "?");

function needsCompaction(state, model, confirmation = {}) {
  const name = confirmation.targetModelDisplayName ?? state.catalog.get(model)?.name ?? model;
  return failure([
    `This conversation (${count(confirmation.currentTokens)} tokens) is longer than ${name}'s context window (${count(confirmation.targetLimit)} tokens), so the model was not changed.`,
    confirmation.longContextLimit
      ? `It fits with Long context (${count(confirmation.longContextLimit)} tokens): select Long context first.`
      : "Start a new thread to use it.",
  ].join(" "), { reason: "confirmation_required" });
}

// The SDK's `setModel` drops the switch result, which says whether the switch happened.
async function setModel(session, state, model = state.model, contextTier = contextTierFor(state, model), fusionTier = state.fusionTier, reasoningEffort = effectiveReasoningEffort(state, model)) {
  const request = model === "fusion" ? { modelId: "fusion", fusionTier, contextTier, reasoningEffort: null }
    : model === "auto" ? { modelId: "auto", autoTier: null, reasoningEffort: null }
    : { modelId: model, ...(contextTier && { contextTier }), reasoningEffort: reasoningEffort ?? null };
  const result = await session.rpc.model.switchTo(request);
  if (result?.status === "confirmation_required") throw needsCompaction(state, model, result.confirmation);
  // A queued switch has not happened yet; the next prompt checks and applies it again.
  if (result?.deferred) state.drifted = true;
  return result;
}

export function fusionAgent(sdk, { selections, noTools = false, trace = () => {}, onInitialize = () => {} }) {
  const sessions = new Map();
  const agent = new AgentApp();
  let extEvents = new Set();
  let elicitation = { form: false, url: false };
  const opening = new Map();
  const find = (id) => {
    const state = sessions.get(id);
    if (!state) throw new RequestError(-32002, "Fusion session not found.");
    return state;
  };
  const requireIdle = (state, busy = "Fusion session is busy.") => {
    if (state.closing) throw new RequestError(-32001, "Fusion session is closing.");
    if (state.cancel || state.settingModel) throw new RequestError(-32001, busy);
  };
  const endTurn = (turn, data) => {
    turn.ended = true;
    turn.agentIdle?.(data);
  };
  // Background subagent events can still arrive between turns.
  // While a reopened session replays its history, live events are held, then sent unless the
  // history snapshot already had them.
  const listen = (state, client, sessionId) => {
    state.unsubscribe = state.session.on((event) => (state.held ? state.held.push(event) : dispatch(state, client, sessionId, event)));
  };
  const releaseHeld = (state, client, sessionId, snapshot) => {
    const seen = new Set(snapshot.map(({ id }) => id).filter(Boolean));
    const held = state.held ?? [];
    state.held = undefined;
    for (const event of held) if (!(event.id && seen.has(event.id))) dispatch(state, client, sessionId, event);
  };
  const dispatch = (state, client, sessionId, event) => {
    if (event.type === "permission.completed" || event.type === "elicitation.completed") {
      state.pending.get(event.data?.requestId)?.abort();
    }
    const turn = state.turn;
    if (turn) {
      if (event.type.startsWith("session.fusion_")) trace(event);
      if (!event.agentId && event.type === "session.fusion_completed") turn.routing = event.data;
      if (!event.agentId && event.type === "tool.execution_start" && event.data?.toolName === "ask_user") state.askUserToolCallId = event.data.toolCallId;
      if (event.type === "tool.execution_complete" && event.data.toolCallId === state.askUserToolCallId) state.askUserToolCallId = undefined;
      if (!event.agentId && event.type === "user.message" && turn.sent) {
        // Runtimes that do not echo clientTurnId leave it out; then the first message after a send is that send's.
        const echoed = event.data?.clientTurnId;
        if (turn.steers.delete(echoed ?? (turn.echoless && turn.steers.keys().next().value))) {
          turn.steered.add(event.data?.messageId);
          turn.heldIdle = undefined;
        } else if (!turn.messageId && (echoed === turn.clientTurnId || echoed === undefined)) {
          turn.messageId = event.data?.messageId ?? true;
          turn.echoless = echoed === undefined;
        }
      }
      if (!event.agentId && event.type === "assistant.message") {
        const origin = event.data?.originatingMessageId;
        if (turn.messageId && (!origin || origin === turn.messageId || turn.steered.has(origin))) {
          if (event.data?.content && !isReview(event.data.fusion)) turn.reply = event.data;
        } else {
          for (const { toolCallId } of event.data?.toolRequests ?? []) state.foreignTools.add(toolCallId);
        }
      }
      if (!event.agentId && event.type === "assistant.idle" && turn.messageId) {
        // A steer Copilot has not started yet runs after this idle, so the turn goes on.
        if (turn.steers.size) turn.heldIdle = event.data ?? {};
        else endTurn(turn, event.data ?? {});
      }
    } else if (!event.agentId && event.type === "assistant.message") {
      for (const { toolCallId } of event.data?.toolRequests ?? []) state.foreignTools.add(toolCallId);
    } else if (!event.agentId && event.type === "user.message") {
      state.unread?.delete(event.data?.clientTurnId);
    }
    if (event.type === "tool.execution_complete") state.foreignTools.delete(event.data?.toolCallId);
    const stream = turn?.stream ?? (state.idle ??= createTurnStream({
      client, sessionId, cwd: state.cwd, session: state.session, extEvents, shared: state.streams,
    }));
    stream.handle(event);
  };
  const open = async ({ params, client }, isResume) => {
    if (!isResume) return create({ params, client });
    if (sessions.has(params.sessionId) || opening.has(params.sessionId)) {
      throw new RequestError(-32001, "Copilot session is already loaded.");
    }
    const loading = load({ params, client });
    opening.set(params.sessionId, loading);
    try {
      return await loading;
    } finally {
      opening.delete(params.sessionId);
    }
  };
  const newState = async (params) => ({
    model: "fusion",
    fusionTier: "standard",
    contextTier: "default",
    reasoningEffort: undefined,
    catalog: await modelCatalog(sdk),
    cwd: params.cwd,
    streams: createSessionStreams(),
    pending: new Map(),
    foreignTools: new Set(),
    skills: new Set(),
    prompted: false,
  });
  const create = async ({ params, client }, sessionId, saved) => {
    const state = await newState(params);
    if (saved) {
      Object.assign(state, {
        model: saved.model,
        fusionTier: tiers.includes(saved.fusionTier) ? saved.fusionTier : "standard",
        contextTier: contextTiers.some(({ value }) => value === saved.contextTier) ? saved.contextTier : "default",
      });
      state.reasoningEffort = effectiveReasoningEffort(state, state.model, saved.reasoningEffort);
    }
    const retired = replaceRetiredModel(state);
    const options = makeSessionOptions(params, state, client, noTools, elicitation);
    try {
      state.session = await sdk.createSession({
        ...options,
        ...(sessionId && { sessionId }),
        model: "fusion",
        github: { capi: { fusionTier: state.model === "fusion" ? state.fusionTier : "standard" } },
        inference: { contextTier: contextTierFor(state) ?? "default" },
      });
    } catch (error) {
      throw runtimeError(error);
    }
    try {
      await requireManualPermissions(state.session);
      if (state.model !== "fusion") await setModel(state.session, state);
    } catch (error) {
      await state.session.disconnect();
      throw runtimeError(error);
    }
    // Copilot stores a session only after its first prompt, so the selection is what lets a
    // session that never ran be opened again.
    await selections.write(state.session.sessionId, selectionOf(state)).catch((error) =>
      console.error("Could not save the model selection:", error.message));
    listen(state, client, state.session.sessionId);
    sessions.set(state.session.sessionId, state);
    if (retired) await noticeRetired(client, state.session.sessionId, state, retired);
    state.skills = await offerSkills(client, state.session.sessionId, state.session);
    return { ...(sessionId ? {} : { sessionId: state.session.sessionId }), ...config(state) };
  };
  const load = async ({ params, client }) => {
    let saved;
    try {
      saved = normalizeSavedSelection(await selections.read(params.sessionId));
    } catch (error) {
      console.error("Could not read the saved model selection:", error.message);
    }
    const state = await newState(params);
    const options = makeSessionOptions(params, state, client, noTools, elicitation);
    try {
      state.session = await sdk.resumeSession(params.sessionId, options);
    } catch (error) {
      if (saved?.prompted === false && /session not found/i.test(error.message)) {
        return create({ params, client }, params.sessionId, saved);
      }
      throw runtimeError(error);
    }
    try {
      await requireManualPermissions(state.session);
      const current = await state.session.rpc.model.getCurrent();
      state.held = [];
      listen(state, client, params.sessionId);
      const events = await state.session.getEvents();
      const active = currentSelection(current);
      const restored = saved ?? journalSelection(events) ?? active;
      const contextTierSaved = saved?.contextTier ?? current.contextTier;
      state.model = restored.model;
      state.fusionTier = tiers.includes(restored.fusionTier) ? restored.fusionTier : "standard";
      state.contextTier = contextTiers.some(({ value }) => value === contextTierSaved) ? contextTierSaved : "default";
      state.reasoningEffort = effectiveReasoningEffort(state, state.model, saved?.reasoningEffort ?? current.reasoningEffort);
      state.prompted = true;
      const retired = replaceRetiredModel(state);
      const contextTier = contextTierFor(state);
      if (active.model !== state.model ||
        (state.model === "fusion" && active.fusionTier !== state.fusionTier) ||
        (contextTier ?? "default") !== (current.contextTier ?? "default") ||
        (state.reasoningEffort ?? undefined) !== (current.reasoningEffort ?? undefined)) {
        await setModel(state.session, state).catch((error) => {
          if (error.data?.reason !== "confirmation_required") throw error;
          state.drifted = true;
        });
      }
      // Consecutive messages of one kind get the paragraph break the live stream gives them.
      let previous;
      for (const event of events) {
        if (event.agentId || (event.type !== "user.message" && event.type !== "assistant.message")) continue;
        const text = event.data.content;
        if (typeof text === "string" && text) {
          const kind = event.type === "user.message" ? "user_message_chunk"
            : isReview(event.data.fusion) ? "agent_thought_chunk" : "agent_message_chunk";
          await notifyText(client, params.sessionId, kind, previous === kind && kind !== "user_message_chunk" ? `\n\n${text}` : text);
          previous = kind;
        }
      }
      if (retired) {
        await noticeRetired(client, params.sessionId, state, retired);
        await selections.write(params.sessionId, selectionOf(state)).catch((error) =>
          console.error("Could not save the model selection:", error.message));
      }
      releaseHeld(state, client, params.sessionId, events);
    } catch (error) {
      state.unsubscribe?.();
      await state.session.disconnect();
      throw runtimeError(error);
    }
    sessions.set(params.sessionId, state);
    state.skills = await offerSkills(client, params.sessionId, state.session);
    return config(state);
  };
  const close = (id) => {
    const state = find(id);
    state.closing ??= (async () => {
      if (state.cancel) {
        state.cancel.abort();
        await state.session.abort().catch(() => {});
      }
      await state.turnDone;
      await state.optionDone;
      state.unsubscribe?.();
      await state.streams.queue;
      try {
        await state.session.disconnect();
      } finally {
        sessions.delete(id);
      }
    })();
    return state.closing;
  };

  agent.onRequest("initialize", ({ params }) => {
    const requested = params.clientCapabilities?._meta?.[COPILOT_META_KEY]?.events;
    extEvents = new Set(Array.isArray(requested) ? requested.filter((type) => typeof type === "string") : []);
    const asks = params.clientCapabilities?.elicitation;
    elicitation = { form: !!asks?.form, url: !!asks?.url };
    onInitialize({ clientInfo: params.clientInfo });
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: "copilot-fusion-acp", title: "Copilot Fusion", version: "0.9.0" },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { embeddedContext: true },
        mcpCapabilities: { http: true, sse: true },
        sessionCapabilities: { close: {} },
        // A session/prompt sent during a turn steers it.
        _meta: { "copilot-fusion-acp": { steering: true } },
      },
    };
  });
  agent.onRequest("session/new", (context) => open(context, false));
  agent.onRequest("session/load", (context) => open(context, true));
  agent.onRequest("session/close", async ({ params }) => {
    await opening.get(params.sessionId)?.catch(() => {});
    await close(params.sessionId).catch((error) => { throw runtimeError(error); });
    return {};
  });
  agent.onRequest("session/set_config_option", async ({ params }) => {
    const state = find(params.sessionId);
    const next = {
      model: state.model,
      fusionTier: state.fusionTier,
      contextTier: state.contextTier,
      reasoningEffort: state.reasoningEffort,
    };
    const legacy = params.configId === "model" ? legacyTier(params.value) : undefined;
    if (params.configId === "model" && (state.catalog.has(params.value) || legacy)) {
      next.model = legacy ? "fusion" : params.value;
      if (legacy) next.fusionTier = legacy;
      next.reasoningEffort = effectiveReasoningEffort(state, next.model, state.reasoningEffort) ?? state.reasoningEffort;
    } else if (params.configId === "effort" && state.model === "fusion" && tiers.includes(params.value)) {
      next.fusionTier = params.value;
    } else if (params.configId === "reasoning_effort" && supportedEffortsFor(state).includes(params.value)) {
      next.reasoningEffort = params.value;
    } else if (params.configId === "context" && contextOptionsFor(state).some(({ value }) => value === params.value)) {
      // A model's only context size is offered to show its size and prices; choosing it changes nothing.
      if (supportsLongContext(state)) next.contextTier = params.value;
    } else {
      throw RequestError.invalidParams({
        message: params.configId === "context" ? "Select a context size this model supports."
          : params.configId === "effort" ? "Select a Fusion effort level."
          : params.configId === "reasoning_effort" ? "Select a reasoning effort this model supports."
          : "Select an available Copilot model.",
      });
    }
    requireIdle(state);
    if (next.model !== state.model || next.fusionTier !== state.fusionTier ||
      next.contextTier !== state.contextTier || next.reasoningEffort !== state.reasoningEffort) {
      state.settingModel = true;
      let settled;
      state.optionDone = new Promise((resolve) => { settled = resolve; });
      try {
        const nextEffort = effectiveReasoningEffort(state, next.model, next.reasoningEffort);
        // Saved before Copilot switches, so the picker, the saved selection and Copilot agree.
        try {
          await selections.write(params.sessionId, { ...selectionOf(state), ...next });
        } catch (error) {
          throw failure(`Could not save the model selection, so it was not changed: ${error.message}`);
        }
        try {
          state.drifted = false;
          await setModel(state.session, state, next.model, contextTierFor(state, next.model) && next.contextTier, next.fusionTier, nextEffort);
        } catch (error) {
          await selections.write(params.sessionId, selectionOf(state)).catch((saveError) =>
            console.error("Could not save the model selection:", saveError.message));
          throw error;
        }
        Object.assign(state, next);
      } catch (error) {
        throw runtimeError(error);
      } finally {
        state.settingModel = false;
        settled();
      }
    }
    return config(state);
  });
  const recordFirstPromptBeforeSend = async (sessionId, state) => {
    try {
      await selections.write(sessionId, { ...selectionOf(state), prompted: true });
    } catch (error) {
      throw failure(`Could not record that this session has started, so the prompt was not sent: ${error.message}`);
    }
    state.prompted = true;
  };
  // A prompt sent while Copilot works on a turn steers it: Copilot reads it at its next step, and
  // both prompts end with that turn. A prompt that cannot steer gets the busy error T3 Code retries.
  const steer = async (state, turn, content) => {
    const prompt = promptText(content);
    if (skillInvocation(prompt, state.skills)) throw new RequestError(-32001, "Agent is already processing a prompt.");
    const outcome = state.running;
    const clientTurnId = crypto.randomUUID();
    turn.steers.set(clientTurnId, prompt);
    try {
      await state.session.send({ prompt, mode: "immediate", clientTurnId });
    } catch (error) {
      turn.steers.delete(clientTurnId);
      if (!turn.steers.size && turn.heldIdle) endTurn(turn, turn.heldIdle);
      throw runtimeError(error);
    }
    return outcome;
  };
  agent.onRequest("session/prompt", async ({ params, client }) => {
    const state = find(params.sessionId);
    const turn = state.turn;
    if (turn?.sent && !turn.ended && !state.cancel.signal.aborted && !state.closing) return steer(state, turn, params.prompt);
    requireIdle(state, "Agent is already processing a prompt.");
    state.running = runPrompt(state, params, client);
    return state.running;
  });
  const runPrompt = async (state, params, client) => {
    const prompt = promptText(params.prompt);
    const cancel = new AbortController();
    state.cancel = cancel;
    state.askUserToolCallId = undefined;
    let settle;
    state.turnDone = new Promise((resolve) => { settle = resolve; });
    let stream;
    const cancelled = async () => ({ stopReason: "cancelled", usage: (await stream.drain()).usage });
    try {
      const tier = state.model === "fusion" ? state.fusionTier : undefined;
      const label = describeSelection(state);
      await state.idle?.drain();
      state.idle = undefined;
      stream = createTurnStream({
        client, sessionId: params.sessionId, cwd: state.cwd, session: state.session, extEvents, shared: state.streams,
        routeLabel: tier ? label : state.model === "auto" ? "Auto" : undefined,
      });
      state.turn = { stream, steers: new Map(), steered: new Set() };
      // Copilot can switch models on its own (a refusal or rate-limit fallback, say).
      const before = await unlessCancelled(cancel.signal, state.session.rpc.model.getCurrent());
      if (cancel.signal.aborted) return await cancelled();
      if (state.drifted || !runsSelection(state, before)) {
        state.drifted = false;
        await setModel(state.session, state);
      }
      if (cancel.signal.aborted) return await cancelled();
      // A skill command is sent as the prompt Copilot expands it to; the timeline keeps the command.
      // Expanded before the first prompt is recorded, so a Cancel here leaves the session new.
      let message = { prompt };
      const skill = skillInvocation(prompt, state.skills);
      if (skill) {
        const expanded = await unlessCancelled(cancel.signal, state.session.rpc.commands.invoke(skill));
        if (cancel.signal.aborted) return await cancelled();
        if (expanded?.kind === "agent-prompt") {
          message = { prompt: expanded.prompt, displayPrompt: expanded.displayPrompt || prompt };
        }
      }
      if (!state.prompted) {
        await recordFirstPromptBeforeSend(params.sessionId, state);
        if (cancel.signal.aborted) {
          // Copilot stores a session only after its first prompt, so this one can still be recreated.
          state.prompted = false;
          await selections.write(params.sessionId, selectionOf(state)).catch((error) =>
            console.error("Could not save the model selection:", error.message));
          return await cancelled();
        }
      }
      if (cancel.signal.aborted) return await cancelled();
      // Copilot defers session.idle, and with it sendAndWait, while a shell command or agent it moved
      // to the background is still running. The reply is complete once the main agent goes idle, so
      // the turn ends there; the background work's later events arrive between turns.
      // The SDK's own wait cannot be cancelled; when the agent's idle wins, it ends at session.idle or
      // when the session disconnects, neither of which affects the session.
      const idled = new Promise((resolve) => { state.turn.agentIdle = resolve; });
      const agentIdle = idled.then(({ aborted }) => {
        if (aborted) throw new Error("The requested run was aborted before completion.");
        // Text from an earlier run's background work can stream during this turn; it is not this turn's reply.
        if (!state.turn.reply) throw new Error("Copilot produced no final reply.");
        return { data: state.turn.reply };
      });
      // Cancel drops the steers Copilot has not started (live), so they go in front of this prompt.
      const unread = state.unread;
      state.unread = undefined;
      if (unread?.size) {
        message = { ...message, prompt: [...unread.values(), message.prompt].join("\n\n") };
        stream.notice(`Sent ${unread.size === 1 ? "a message" : `${unread.size} messages`} that Copilot never read before Stop with this one`,
          [...unread.values()].map((text) => (text.length > 200 ? `${text.slice(0, 200)}…` : text)));
      }
      const clientTurnId = crypto.randomUUID();
      Object.assign(state.turn, { clientTurnId, sent: true });
      const turn = state.turn;
      // Copilot can go idle before a steer reaches it; the steer then runs as a new run, which ends the turn.
      const settled = (async () => {
        const result = await state.session.sendAndWait({ ...message, clientTurnId }, sdkWaitMs);
        return turn.steers.size ? agentIdle : result;
      })();
      const result = await unlessCancelled(cancel.signal, Promise.race([settled, agentIdle]));
      turn.ended = true;
      const { routing } = turn;
      if (cancel.signal.aborted) return await cancelled();
      let current;
      try {
        current = await withDeadline(state.session.rpc.model.getCurrent(), checkTimeoutMs,
          "Copilot did not report its model in time.", cancel.signal);
      } catch (error) {
        stream.notice("Could not check which model Copilot used for this turn", [error.message], "failed");
      }
      if (cancel.signal.aborted) return await cancelled();
      if (current && !runsSelection(state, current)) {
        state.drifted = true;
        stream.notice(runsModel(state, current)
          ? `Copilot changed the settings of ${label} during this turn`
          : `Copilot switched away from ${label} during this turn`, [
          `Selected: ${describeSettings(state)}.`,
          `Copilot reported: ${describeRuntime(state, current)}.`,
          "Your selection is applied again before the next prompt.",
        ], "failed");
      }
      if (tier && tier !== "standard" && (routing?.syntheticModel !== routingIds[tier] || routing.outcome !== "completed")) {
        stream.notice(`Copilot did not confirm ${label} routing for this turn`, [
          routing ? `Fusion reported ${routing.syntheticModel} with outcome ${routing.outcome}.` : "No Fusion route was reported.",
        ], "failed");
      }
      if (state.model === "auto" && routing?.outcome === "completed") {
        stream.notice("Copilot ran Fusion for this turn instead of plain Auto", [], "failed");
      }
      await stream.drain();
      if (cancel.signal.aborted) return await cancelled();
      const { replied, usage } = await stream.finish(result?.data ?? null);
      if (cancel.signal.aborted) return { stopReason: "cancelled", usage };
      if (!replied) throw new Error("Copilot produced no final reply.");
      return { stopReason: "end_turn", usage };
    } catch (error) {
      await (cancel.signal.aborted ? stream?.drain() : stream?.finish(stream.lastMessage()));
      if (cancel.signal.aborted) return { stopReason: "cancelled" };
      throw runtimeError(error);
    } finally {
      if (cancel.signal.aborted && state.turn?.steers.size) state.unread = new Map([...state.unread ?? [], ...state.turn.steers]);
      cancel.abort();
      state.turn = undefined;
      state.cancel = undefined;
      state.askUserToolCallId = undefined;
      settle();
    }
  };
  agent.onNotification("session/cancel", async ({ params }) => {
    const state = sessions.get(params.sessionId);
    if (!state?.cancel || state.cancel.signal.aborted) return;
    state.cancel.abort();
    await state.session.abort().catch((error) => console.error("Could not stop Copilot:", error.message));
  });
  return agent;
}
