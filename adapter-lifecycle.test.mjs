import assert from "node:assert/strict";
import { test } from "node:test";
import { ClientApp } from "@agentclientprotocol/sdk";
import { fusionAgent } from "./adapter.mjs";

const workspace = { cwd: process.cwd(), mcpServers: [] };
const text = (value) => [{ type: "text", text: value }];
const tick = () => new Promise((resolve) => setImmediate(resolve));

function fakeSession({ id = "s1", turn, current, send } = {}) {
  const session = {
    sessionId: id,
    permissionModeResult: { success: true, mode: "manual" },
    listeners: new Set(),
    model: { modelId: "auto", fusionTier: "standard" },
    switches: [],
    sends: [],
    aborts: 0,
    disconnected: false,
    emit: (event) => { for (const listener of session.listeners) listener(event); },
    on(listener) {
      session.listeners.add(listener);
      return () => session.listeners.delete(listener);
    },
    async setModel(model, settings) {
      session.switches.push({ model, settings });
      session.model = model === "fusion" ? { modelId: "auto", fusionTier: settings.fusionTier } : { modelId: model };
    },
    rpc: { model: {
      getCurrent: async () => current?.(session) ?? session.model,
      switchTo: async ({ modelId, ...settings }) => { await session.setModel(modelId, settings); return { modelId }; },
    } },
    getEvents: async () => [],
    sendAndWait: (options) => turn(session, options.prompt, options),
    send: async (options) => { session.sends.push(options); await send?.(session, options); return `u${session.sends.length}`; },
    abort: async () => { session.aborts += 1; },
    disconnect: async () => { session.disconnected = true; },
  };
  return session;
}

async function harness(t, {
  sessions, capabilities = {}, saved = new Map(), resume, setup = (app) => app, models = [], noTools,
  write = async (id, value) => { saved.set(id, value); },
} = {}) {
  const created = [];
  const queue = [...sessions];
  const sdk = {
    listModels: async () => [{ id: "gpt-6-luna", name: "GPT-6 Luna" }, ...models],
    async createSession(options) {
      const session = queue.shift();
      if (options.sessionId) session.sessionId = options.sessionId;
      created.push(options);
      session.options = options;
      return session;
    },
    resumeSession: resume ?? (async (_id, options) => {
      const session = queue.shift();
      session.options = options;
      return session;
    }),
  };
  const updates = [];
  const ext = [];
  const app = setup(new ClientApp()
    .onNotification("session/update", ({ params }) => { updates.push(params.update); })
    .onNotification("github.com/copilot/sessionEvent", { parse: (params) => params }, ({ params }) => { ext.push(params); }));
  const selections = { read: async (id) => saved.get(id), write };
  const connection = app.connect(fusionAgent(sdk, { selections, noTools }));
  t.after(() => connection.close());
  const init = await connection.agent.request("initialize", { protocolVersion: 1, clientCapabilities: capabilities });
  return { api: connection.agent, updates, ext, created, saved, init };
}

const reply = (content = "Done") => ({ data: { messageId: "m", content } });

test("declares HTTP and SSE MCP support and session close", async (t) => {
  const { init } = await harness(t, { sessions: [] });
  assert.deepEqual(init.agentCapabilities.mcpCapabilities, { http: true, sse: true });
  assert.deepEqual(init.agentCapabilities.sessionCapabilities, { close: {} });
});

test("no-tools mode does not forward ACP MCP server configs on create or load", async (t) => {
  const local = { name: "local", type: "stdio", command: "example", args: [], env: [] };
  const remote = { name: "remote", type: "http", url: "https://example.test/mcp", headers: [] };
  const params = { ...workspace, mcpServers: [local, remote] };
  const created = fakeSession({ id: "new" });
  const resumed = fakeSession({ id: "existing" });
  const { api } = await harness(t, { sessions: [created, resumed], noTools: true });
  await api.request("session/new", params);
  await api.request("session/load", { ...params, sessionId: resumed.sessionId });
  for (const { options } of [created, resumed]) {
    assert.deepEqual(options.tools.availableTools, []);
    assert.equal(options.enableConfigDiscovery, false);
    assert.deepEqual(options.mcp.servers, {});
    assert.deepEqual(options.mcp.disabledServers, ["github-mcp-server", "githubiq", "local", "remote"]);
  }
  const enabled = await harness(t, { sessions: [fakeSession()] });
  await enabled.api.request("session/new", params);
  assert.equal(enabled.created[0].mcp.servers.local.command, local.command);
  assert.equal(enabled.created[0].mcp.servers.remote.url, remote.url);
  assert.equal(enabled.created[0].enableConfigDiscovery, true);
  assert.equal(enabled.created[0].tools, undefined);
});

test("requires verified manual permission mode on both create and load", async (t) => {
  const created = fakeSession({ id: "new" });
  const refused = fakeSession({ id: "refused" });
  const unverified = fakeSession({ id: "unverified" });
  const verified = fakeSession({ id: "verified" });
  created.permissionModeResult = { success: false, mode: "assisted" };
  refused.permissionModeResult = { success: false, mode: "allow-all" };
  unverified.permissionModeResult = undefined;
  verified.permissionModeResult = undefined;
  unverified.rpc.permissions = { getMode: async () => ({}) };
  verified.rpc.permissions = { getMode: async () => ({ mode: "manual" }) };
  const { api, updates } = await harness(t, { sessions: [created, refused, unverified, verified] });
  await assert.rejects(api.request("session/new", workspace), /did not confirm manual permission mode/);
  for (const session of [refused, unverified]) {
    await assert.rejects(api.request("session/load", { ...workspace, sessionId: session.sessionId }),
      /did not confirm manual permission mode/);
  }
  for (const session of [created, refused, unverified]) {
    assert.equal(session.options.permissions.mode, "manual");
    assert.equal(session.disconnected, true);
    await assert.rejects(api.request("session/prompt", { sessionId: session.sessionId, prompt: text("Hi") }), /session not found/);
  }
  assert.deepEqual(updates, []);
  await api.request("session/load", { ...workspace, sessionId: verified.sessionId });
  assert.equal(verified.options.permissions.mode, "manual");
});

test("returns Copilot's lost-session error with the code T3 restarts on", async (t) => {
  const session = fakeSession({ turn: async () => { throw new Error("session event delivery failed: session not found: abc"); } });
  const { api } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  await assert.rejects(api.request("session/prompt", { sessionId, prompt: text("Hi") }), (error) =>
    error.code === -32603 && /session not found/.test(error.data.details));
});

test("says how to continue when GPT models refuse the saved tool history", async (t) => {
  const reported = "Execution failed: 400 Missing namespace for function_call 'read_bash'.";
  const session = fakeSession({ turn: async () => { throw new Error(reported); } });
  const { api } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  await assert.rejects(api.request("session/prompt", { sessionId, prompt: text("Hi") }), (error) =>
    error.code === -32603 && /Select a Claude model/.test(error.data.details) && error.data.details.endsWith(reported));
});

test("never stops a long turn on its own, like T3's other providers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let finish;
  let started;
  const sent = new Promise((resolve) => { started = resolve; });
  const session = fakeSession({ turn: () => new Promise((resolve) => { finish = resolve; started(); }) });
  const { api } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  let settled = false;
  const prompt = api.request("session/prompt", { sessionId, prompt: text("Hi") });
  prompt.finally(() => { settled = true; }).catch(() => {});
  await Promise.race([sent, prompt.then(() => { throw new Error("The turn ended before Copilot got the prompt."); })]);
  t.mock.timers.tick(6 * 60 * 60_000);
  for (let i = 0; i < 5; i += 1) await tick();
  assert.equal(settled, false);
  assert.equal(session.aborts, 0);
  finish(reply());
  assert.equal((await prompt).stopReason, "end_turn");
});

test("delivers a background subagent's completion after the parent turn ends", async (t) => {
  const session = fakeSession({ turn: async (s) => {
    s.emit({ type: "subagent.started", agentId: "child", data: { toolCallId: "task" } });
    return reply();
  } });
  const { api, ext } = await harness(t, {
    sessions: [session],
    capabilities: { _meta: { "github.com/copilot": { events: ["subagent.started", "subagent.completed"] } } },
  });
  const { sessionId } = await api.request("session/new", workspace);
  await api.request("session/prompt", { sessionId, prompt: text("Hi") });
  session.emit({ type: "subagent.completed", agentId: "child", data: { toolCallId: "task" } });
  for (let i = 0; i < 5 && ext.length < 2; i += 1) await tick();
  assert.deepEqual(ext.map(({ type }) => type), ["subagent.started", "subagent.completed"]);
});

test("restores the selected model after Copilot switches away during a turn", async (t) => {
  let fallback = false;
  const session = fakeSession({ turn: async (s) => {
    if (!fallback) {
      fallback = true;
      s.model = { modelId: "gpt-6-luna" };
      s.emit({ type: "session.model_change", data: { previousModel: "auto", newModel: "gpt-6-luna", cause: "refusal_fallback" } });
    }
    return reply();
  } });
  const { api, updates } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  await api.request("session/set_config_option", { sessionId, configId: "effort", value: "high" });
  assert.equal((await api.request("session/prompt", { sessionId, prompt: text("Hi") })).stopReason, "end_turn");
  assert.ok(updates.some(({ title }) => title === "Copilot switched away from Copilot Fusion High during this turn"));
  assert.ok(updates.some(({ title }) => title === "Model changed: auto → gpt-6-luna"));
  await api.request("session/prompt", { sessionId, prompt: text("Again") });
  assert.deepEqual(session.switches.map(({ model, settings }) => `${model}:${settings.fusionTier ?? ""}`), ["fusion:high", "fusion:high"]);
});

test("refuses a model change it cannot save, leaving the picker, the saved selection and Copilot as they were", async (t) => {
  const session = fakeSession({ turn: async () => reply() });
  const { api, saved } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  const before = saved.get(sessionId);
  const set = saved.set;
  saved.set = () => { throw new Error("disk full"); };
  await assert.rejects(api.request("session/set_config_option", { sessionId, configId: "model", value: "gpt-6-luna" }), (error) =>
    /not changed: disk full/.test(error.message));
  saved.set = set;
  assert.deepEqual(saved.get(sessionId), before);
  assert.deepEqual(session.switches, []);
  const unchanged = await api.request("session/set_config_option", { sessionId, configId: "effort", value: "standard" });
  assert.equal(unchanged.configOptions[0].currentValue, "fusion");
});

test("saves the previous selection back when Copilot rejects a model change", async (t) => {
  const session = fakeSession();
  session.rpc.model.switchTo = async () => { throw new Error("model unavailable"); };
  const { api, saved } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  await assert.rejects(api.request("session/set_config_option", { sessionId, configId: "model", value: "gpt-6-luna" }), /model unavailable/);
  assert.equal(saved.get(sessionId).model, "fusion");
});

test("ignores a subagent's Fusion completion when checking the parent's route", async (t) => {
  const session = fakeSession({ turn: async (s) => {
    s.emit({ type: "session.fusion_completed", data: { syntheticModel: "hydrafusion", outcome: "completed" } });
    s.emit({ type: "session.fusion_completed", agentId: "child", data: { syntheticModel: "hydrafusion-max", outcome: "completed" } });
    return reply();
  } });
  const { api, updates } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  await api.request("session/set_config_option", { sessionId, configId: "effort", value: "high" });
  await api.request("session/prompt", { sessionId, prompt: text("Hi") });
  assert.ok(!updates.some(({ title }) => /did not confirm/.test(title ?? "")));
});

test("returns cancelled without a reply when Cancel arrives during the final checks", async (t) => {
  let api;
  let sessionId;
  const session = fakeSession({
    turn: async () => reply("Late reply"),
    current: (s) => {
      if (!s.checkedBeforeTurn) {
        s.checkedBeforeTurn = true;
        return s.model;
      }
      api.notify("session/cancel", { sessionId });
      return new Promise((resolve) => setTimeout(() => resolve(s.model), 20));
    },
  });
  const h = await harness(t, { sessions: [session] });
  api = h.api;
  ({ sessionId } = await api.request("session/new", workspace));
  const result = await api.request("session/prompt", { sessionId, prompt: text("Hi") });
  assert.equal(result.stopReason, "cancelled");
  assert.ok(!h.updates.some(({ content }) => content?.text === "Late reply"));
});

test("opens a session once when two loads race", async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const session = fakeSession();
  const { api } = await harness(t, { sessions: [], resume: async () => { await gate; return session; } });
  const first = api.request("session/load", { ...workspace, sessionId: "s1" });
  await tick();
  await assert.rejects(api.request("session/load", { ...workspace, sessionId: "s1" }), /already loaded/);
  release();
  await first;
});

test("closing stops a running turn and refuses new prompts", async (t) => {
  let finish;
  const session = fakeSession({ turn: () => new Promise((resolve) => { finish = resolve; }) });
  session.abort = async () => { session.aborts += 1; finish(reply()); };
  const { api } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  const running = api.request("session/prompt", { sessionId, prompt: text("Hi") });
  await tick();
  const closing = api.request("session/close", { sessionId });
  await tick();
  await assert.rejects(api.request("session/prompt", { sessionId, prompt: text("Again") }), /closing|not found/);
  assert.equal((await running).stopReason, "cancelled");
  await closing;
  assert.equal(session.disconnected, true);
});

test("opens a session that never ran a prompt by recreating it with its selection", async (t) => {
  const session = fakeSession();
  const saved = new Map([["never-ran", { model: "fusion", fusionTier: "max", contextTier: "long_context", prompted: false }]]);
  const { api, created } = await harness(t, {
    sessions: [session], saved,
    resume: async () => { throw new Error("Failed to load session events: Session not found: never-ran"); },
  });
  const loaded = await api.request("session/load", { ...workspace, sessionId: "never-ran" });
  assert.deepEqual(loaded.configOptions.map(({ currentValue }) => currentValue), ["fusion", "max", "long_context"]);
  assert.equal(created[0].sessionId, "never-ran");
  assert.deepEqual([created[0].github.capi.fusionTier, created[0].inference.contextTier], ["max", "long_context"]);
});

test("does not attach a cancelled question's tool call to the next turn's form", async (t) => {
  let turnCount = 0;
  const asked = [];
  const session = fakeSession({ turn: async (s) => {
    turnCount += 1;
    if (turnCount === 1) {
      s.emit({ type: "tool.execution_start", data: { toolCallId: "ask1", toolName: "ask_user", arguments: {} } });
      throw new Error("aborted");
    }
    await s.options.interaction.onElicitationRequest({ mode: "form", message: "Token?", requestedSchema: { type: "object", properties: {} } });
    return reply();
  } });
  const sdk = {
    listModels: async () => [],
    createSession: async (options) => { session.options = options; return session; },
  };
  const app = new ClientApp()
    .onNotification("session/update", () => {})
    .onRequest("elicitation/create", ({ params }) => { asked.push(params); return { action: "cancel" }; });
  const connection = app.connect(fusionAgent(sdk, { selections: { read: async () => {}, write: async () => {} } }));
  t.after(() => connection.close());
  await connection.agent.request("initialize", { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } });
  const { sessionId } = await connection.agent.request("session/new", workspace);
  await assert.rejects(connection.agent.request("session/prompt", { sessionId, prompt: text("One") }));
  await connection.agent.request("session/prompt", { sessionId, prompt: text("Two") });
  assert.equal(asked[0].toolCallId, undefined);
});

test("does not restore a subagent's model or replay its messages on load", async (t) => {
  const session = fakeSession();
  session.getEvents = async () => [
    { type: "session.start", data: { selectedModel: "gpt-6-luna" } },
    { type: "user.message", data: { content: "Parent prompt" } },
    { type: "session.model_change", agentId: "child", data: { newModel: "auto", autoTierIdCompat: "hydrafusion-max" } },
    { type: "assistant.message", agentId: "child", data: { content: "Child reply" } },
    { type: "assistant.message", data: { content: "Parent reply" } },
  ];
  session.model = { modelId: "gpt-6-luna" };
  const { api, updates } = await harness(t, { sessions: [], resume: async () => session });
  const loaded = await api.request("session/load", { ...workspace, sessionId: "s1" });
  assert.equal(loaded.configOptions[0].currentValue, "gpt-6-luna");
  assert.deepEqual(updates.map(({ content }) => content.text), ["Parent prompt", "Parent reply"]);
});

test("treats a cold-resumed Fusion session that reports only its routing ID as running the selection", async (t) => {
  const session = fakeSession({ turn: async () => reply() });
  session.model = { modelId: "auto", autoTier: "hydrafusion" };
  const saved = new Map([["s1", { model: "fusion", fusionTier: "high", contextTier: "default" }]]);
  const { api, updates } = await harness(t, { sessions: [], saved, resume: async () => session });
  await api.request("session/load", { ...workspace, sessionId: "s1" });
  await api.request("session/prompt", { sessionId: "s1", prompt: text("Hi") });
  assert.deepEqual(session.switches, []);
  assert.ok(!updates.some(({ title }) => /switched away/.test(title ?? "")));
});

test("restores the selection when a different tier is pending, and Fusion left on under plain Auto", async (t) => {
  const session = fakeSession({ turn: async () => reply() });
  const { api } = await harness(t, { sessions: [session], models: [{ id: "auto", name: "Auto" }] });
  const { sessionId } = await api.request("session/new", workspace);
  await api.request("session/set_config_option", { sessionId, configId: "effort", value: "high" });
  session.model = { modelId: "auto", fusionTier: "high", pendingAutoTier: null };
  await api.request("session/prompt", { sessionId, prompt: text("One") });
  await api.request("session/set_config_option", { sessionId, configId: "model", value: "auto" });
  session.model = { modelId: "auto", fusionTier: "max" };
  await api.request("session/prompt", { sessionId, prompt: text("Two") });
  assert.deepEqual(session.switches.map(({ model, settings }) => `${model}:${settings.fusionTier ?? ""}`), ["fusion:high", "fusion:high", "auto:", "auto:"]);
});

test("withdraws an open permission request when a turn fails", async (t) => {
  let decision;
  let shown;
  const asked = new Promise((resolve) => { shown = resolve; });
  const session = fakeSession({ turn: async (s) => {
    s.emit({ type: "user.message", data: { messageId: "u1" } });
    decision = s.options.permissions.onRequest({ kind: "shell", fullCommandText: "ls" }, { requestId: "q1" });
    await asked;
    throw new Error("Copilot stopped responding");
  } });
  const { api } = await harness(t, {
    sessions: [session],
    setup: (app) => app.onRequest("session/request_permission", ({ signal }) => { shown(signal); return new Promise(() => {}); }),
  });
  const { sessionId } = await api.request("session/new", workspace);
  await assert.rejects(api.request("session/prompt", { sessionId, prompt: text("Hi") }), (error) =>
    /Copilot stopped responding/.test(error.data.details));
  assert.deepEqual(await decision, { kind: "reject" });
  const signal = await asked;
  for (let i = 0; i < 5 && !signal.aborted; i += 1) await tick();
  assert.equal(signal.aborted, true);
});

test("keeps a turn open while a question waits for hours, then finishes it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let answer;
  let asked;
  let received;
  const opened = new Promise((resolve) => { asked = resolve; });
  const session = fakeSession({ turn: async (s) => {
    s.emit({ type: "user.message", data: { messageId: "u1" } });
    s.emit({ type: "tool.execution_start", data: { toolCallId: "ask1", toolName: "ask_user", arguments: { message: "Go?" } } });
    received = await s.options.interaction.onElicitationRequest({ mode: "form", message: "Go?" });
    return reply();
  } });
  const { api } = await harness(t, {
    sessions: [session],
    capabilities: { elicitation: { form: {} } },
    setup: (app) => app.onRequest("elicitation/create", () => new Promise((resolve) => { answer = resolve; asked(); })),
  });
  const { sessionId } = await api.request("session/new", workspace);
  const prompt = api.request("session/prompt", { sessionId, prompt: text("Hi") });
  await opened;
  t.mock.timers.tick(4 * 60 * 60_000);
  for (let i = 0; i < 5; i += 1) await tick();
  answer({ action: "accept", content: { go: "yes" } });
  assert.equal((await prompt).stopReason, "end_turn");
  assert.deepEqual(received, { action: "accept", content: { go: "yes" } });
  assert.equal(session.aborts, 0);
});

test("closes a tool that Copilot reports as interrupted without a completion", async (t) => {
  const session = fakeSession({ turn: async (s) => {
    s.emit({ type: "user.message", data: { messageId: "u1" } });
    s.emit({ type: "tool.execution_start", data: { toolCallId: "sh1", toolName: "bash", arguments: { command: "sleep 600" } } });
    s.emit({ type: "agent.interrupted", data: { toolCallIds: ["sh1"] } });
    return reply();
  } });
  const { api, updates } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  await api.request("session/prompt", { sessionId, prompt: text("Hi") });
  assert.ok(updates.some(({ toolCallId, status }) => toolCallId === "sh1" && status === "failed"));
});

test("identifies the MCP server separately from its form or URL and links only Copilot's own question", async (t) => {
  const asked = [];
  const url = "https://example.test/form";
  const source = "srv\n\u202e";
  const session = fakeSession({ turn: async (s) => {
    s.emit({ type: "tool.execution_start", data: { toolCallId: "ask1", toolName: "ask_user", arguments: {} } });
    await s.options.interaction.onElicitationRequest({ mode: "form", message: "Server input?", elicitationSource: "srv" });
    await s.options.interaction.onElicitationRequest({ mode: "url", url, message: "Open the form", elicitationSource: source });
    await s.options.interaction.onElicitationRequest({ mode: "form", message: "Which one?" });
    return reply();
  } });
  const { api } = await harness(t, {
    sessions: [session],
    capabilities: { elicitation: { form: {}, url: {} } },
    setup: (app) => app.onRequest("elicitation/create", ({ params }) => { asked.push(params); return { action: "cancel" }; }),
  });
  const { sessionId } = await api.request("session/new", workspace);
  await api.request("session/prompt", { sessionId, prompt: text("Hi") });
  assert.deepEqual(asked.map(({ toolCallId }) => toolCallId), [undefined, undefined, "ask1"]);
  assert.deepEqual(asked.map(({ message }) => message), [
    'MCP server: "srv"\n\nServer message:\nServer input?',
    'MCP server: "srv\\n\\u{202e}"\n\nServer message:\nOpen the form',
    "Which one?",
  ]);
  assert.deepEqual(asked[0]._meta, { "github.com/copilot": { elicitationSource: "srv" } });
  assert.deepEqual(asked[1]._meta, { "github.com/copilot": { elicitationSource: source } });
  assert.equal(asked[1].url, url);
});

test("forwards URL requests to a client that shows links but not forms", async (t) => {
  const session = fakeSession();
  const { api } = await harness(t, { sessions: [session], capabilities: { elicitation: { url: {} } } });
  await api.request("session/new", workspace);
  assert.equal(typeof session.options.interaction.onElicitationRequest, "function");
  assert.equal(session.options.interaction.askUserVariant, undefined);
});

test("recreates a never-prompted session safely when its model is gone or lacks long context", async (t) => {
  const missing = new Map([["gone", { model: "retired-model", prompted: false }], ["short", { model: "gpt-6-luna", contextTier: "long_context", prompted: false }]]);
  const { api, created, updates } = await harness(t, {
    sessions: [fakeSession(), fakeSession()], saved: missing,
    resume: async () => { throw new Error("Session not found"); },
  });
  const gone = await api.request("session/load", { ...workspace, sessionId: "gone" });
  assert.deepEqual(gone.configOptions.slice(0, 2).map(({ currentValue }) => currentValue), ["fusion", "standard"]);
  for (let i = 0; i < 5 && !updates.length; i += 1) await tick();
  assert.equal(updates.at(-1).title, "retired-model is no longer available");
  await api.request("session/load", { ...workspace, sessionId: "short" });
  assert.equal(created[1].inference.contextTier, "default");
});

test("opens a session whose model left the catalog on Fusion Standard and says so", async (t) => {
  const session = fakeSession();
  session.model = { modelId: "retired-model" };
  session.getEvents = async () => [{ type: "session.start", data: { selectedModel: "retired-model" } }];
  const saved = new Map([["s1", { model: "retired-model", prompted: true }]]);
  const { api, updates } = await harness(t, { sessions: [], saved, resume: async () => session });
  const loaded = await api.request("session/load", { ...workspace, sessionId: "s1" });
  assert.deepEqual(loaded.configOptions.slice(0, 2).map(({ currentValue }) => currentValue), ["fusion", "standard"]);
  assert.equal(session.switches.at(-1).model, "fusion");
  assert.equal(saved.get("s1").model, "fusion");
  for (let i = 0; i < 5 && !updates.length; i += 1) await tick();
  assert.equal(updates.at(-1).title, "retired-model is no longer available");
});

test("replays a turn's separate replies with the paragraph break the live stream gives them", async (t) => {
  const session = fakeSession();
  session.getEvents = async () => [
    { type: "user.message", data: { content: "Build it" } },
    { type: "assistant.message", data: { content: "I'll run the build first." } },
    { type: "assistant.message", data: { content: "The build passes." } },
  ];
  const { api, updates } = await harness(t, { sessions: [], resume: async () => session });
  await api.request("session/load", { ...workspace, sessionId: "s1" });
  assert.deepEqual(updates.map(({ content }) => content.text), ["Build it", "I'll run the build first.", "\n\nThe build passes."]);
});

test("closing waits for updates that arrived between turns", async (t) => {
  let release;
  const gate = new Promise((ok) => { release = ok; });
  const session = fakeSession({ turn: async () => reply() });
  session.rpc.plan = { readSqlTodos: async () => { await gate; return { rows: [{ title: "Later", status: "pending" }] }; } };
  const { api, updates } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  await api.request("session/prompt", { sessionId, prompt: text("Hi") });
  session.emit({ type: "session.todos_changed", data: {} });
  let closed = false;
  const closing = api.request("session/close", { sessionId }).then(() => { closed = true; });
  for (let i = 0; i < 5; i += 1) await tick();
  assert.equal(closed, false);
  release();
  await closing;
  for (let i = 0; i < 5 && !updates.some(({ sessionUpdate }) => sessionUpdate === "plan"); i += 1) await tick();
  assert.ok(updates.some(({ sessionUpdate }) => sessionUpdate === "plan"));
});

test("cancelling a turn on a disconnected runtime returns cancelled", async (t) => {
  let finish;
  const session = fakeSession({ turn: () => new Promise((_, fail) => { finish = fail; }) });
  session.abort = async () => { finish(new Error("aborted")); throw new Error("Connection is disposed"); };
  const errors = t.mock.method(console, "error", () => {});
  const { api } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  const prompt = api.request("session/prompt", { sessionId, prompt: text("Hi") });
  for (let i = 0; i < 5 && !finish; i += 1) await tick();
  await api.notify("session/cancel", { sessionId });
  assert.equal((await prompt).stopReason, "cancelled");
  for (let i = 0; i < 5 && errors.mock.callCount() === 0; i += 1) await tick();
  assert.match(errors.mock.calls[0].arguments.join(" "), /Could not stop Copilot/);
});

test("asks the user when the prompt request says managed approval no longer needs a human", async (t) => {
  let decision;
  const session = fakeSession({ turn: async (s) => {
    s.emit({ type: "user.message", data: { messageId: "u1" } });
    decision = await s.options.permissions.onRequest(
      { kind: "shell", fullCommandText: "ls", managedApprovalRequired: true },
      { promptRequest: { kind: "commands", managedApprovalRequired: false } });
    return reply();
  } });
  const { api } = await harness(t, {
    sessions: [session],
    setup: (app) => app.onRequest("session/request_permission", () => ({ outcome: { outcome: "selected", optionId: "allow_once" } })),
  });
  const { sessionId } = await api.request("session/new", workspace);
  await api.request("session/prompt", { sessionId, prompt: text("Hi") });
  assert.deepEqual(decision, { kind: "approved" });
});

test("refuses a model switch that Copilot would only make after compacting the conversation", async (t) => {
  const session = fakeSession();
  session.rpc.model.switchTo = async () => ({
    status: "confirmation_required",
    confirmation: { targetModelDisplayName: "GPT-6 Luna", currentTokens: 300000, targetLimit: 200000, longContextLimit: 900000 },
  });
  const { api } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  await assert.rejects(api.request("session/set_config_option", { sessionId, configId: "model", value: "gpt-6-luna" }), (error) =>
    /300,000 tokens\) is longer than GPT-6 Luna's context window \(200,000 tokens\).*select Long context first/.test(error.message));
  const unchanged = await api.request("session/set_config_option", { sessionId, configId: "effort", value: "standard" });
  assert.equal(unchanged.configOptions[0].currentValue, "fusion");
});

test("does not recreate a prompted session whose Copilot history is gone", async (t) => {
  const session = fakeSession({ turn: async () => reply() });
  const { api, saved, created } = await harness(t, {
    sessions: [session, fakeSession()],
    resume: async () => { throw new Error("Session not found: s1"); },
  });
  const { sessionId } = await api.request("session/new", workspace);
  assert.equal(saved.get(sessionId).prompted, false);
  await api.request("session/prompt", { sessionId, prompt: text("Hi") });
  assert.equal(saved.get(sessionId).prompted, true);
  await api.request("session/close", { sessionId });
  await assert.rejects(api.request("session/load", { ...workspace, sessionId }), (error) =>
    error.code === -32603 && /Session not found/.test(error.data.details));
  assert.equal(created.length, 1);
});

test("falls back to Standard for an unknown saved Fusion tier and keeps prompting", async (t) => {
  const session = fakeSession({ turn: async () => reply() });
  const saved = new Map([["s1", { model: "fusion", fusionTier: "ultra", contextTier: "huge" }]]);
  const { api } = await harness(t, { sessions: [], saved, resume: async () => session });
  const loaded = await api.request("session/load", { ...workspace, sessionId: "s1" });
  assert.deepEqual(loaded.configOptions.map(({ currentValue }) => currentValue), ["fusion", "standard", "default"]);
  assert.equal((await api.request("session/prompt", { sessionId: "s1", prompt: text("One") })).stopReason, "end_turn");
  assert.equal((await api.request("session/prompt", { sessionId: "s1", prompt: text("Two") })).stopReason, "end_turn");
});

test("keeps the reply when the model check after it fails", async (t) => {
  let calls = 0;
  const session = fakeSession({ turn: async () => reply("The answer"), current: (s) => {
    calls += 1;
    if (calls === 2) throw new Error("runtime busy");
    return s.model;
  } });
  const { api, updates } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  assert.equal((await api.request("session/prompt", { sessionId, prompt: text("Hi") })).stopReason, "end_turn");
  assert.ok(updates.some(({ content }) => content?.text === "The answer"));
  assert.ok(updates.some(({ title }) => title === "Could not check which model Copilot used for this turn"));
});

test("a close that arrives during a load closes the session once it has loaded", async (t) => {
  let release;
  const gate = new Promise((ok) => { release = ok; });
  const session = fakeSession({ turn: async () => reply() });
  const { api } = await harness(t, { sessions: [], resume: async () => { await gate; return session; } });
  const loading = api.request("session/load", { ...workspace, sessionId: "s1" });
  await tick();
  const closing = api.request("session/close", { sessionId: "s1" });
  release();
  await loading;
  await closing;
  assert.equal(session.disconnected, true);
  await assert.rejects(api.request("session/prompt", { sessionId: "s1", prompt: text("Hi") }), /not found/);
});

test("forgets a session whose disconnect failed, so it can be opened again", async (t) => {
  const session = fakeSession();
  session.disconnect = async () => { throw new Error("pipe closed"); };
  const again = fakeSession();
  const { api } = await harness(t, { sessions: [session], resume: async () => again });
  const { sessionId } = await api.request("session/new", workspace);
  await assert.rejects(api.request("session/close", { sessionId }), /pipe closed/);
  await api.request("session/load", { ...workspace, sessionId });
});

test("withdraws a permission request Copilot resolved itself, and any left open when the turn ends", async (t) => {
  const signals = [];
  const decisions = [];
  const session = fakeSession({ turn: async (s) => {
    s.emit({ type: "user.message", data: { messageId: "u1" } });
    decisions.push(s.options.permissions.onRequest({ kind: "read", fileName: "a" }, { requestId: "q1" }));
    decisions.push(s.options.permissions.onRequest({ kind: "read", fileName: "b" }, { requestId: "q2" }));
    for (let i = 0; i < 5 && signals.length < 2; i += 1) await tick();
    s.emit({ type: "permission.completed", data: { requestId: "q1", result: { kind: "approved" } } });
    assert.deepEqual(await decisions[0], { kind: "reject" });
    return reply();
  } });
  const { api } = await harness(t, {
    sessions: [session],
    setup: (app) => app.onRequest("session/request_permission", ({ signal }) => { signals.push(signal); return new Promise(() => {}); }),
  });
  const { sessionId } = await api.request("session/new", workspace);
  await api.request("session/prompt", { sessionId, prompt: text("Hi") });
  assert.deepEqual(await decisions[1], { kind: "reject" });
  for (let i = 0; i < 5 && !signals.every((signal) => signal.aborted); i += 1) await tick();
  assert.deepEqual(signals.map((signal) => signal.aborted), [true, true]);
});

test("returns cancelled without the final answer when Cancel arrives while updates are going out", async (t) => {
  let release;
  const gate = new Promise((ok) => { release = ok; });
  const session = fakeSession({ turn: async (s) => {
    s.emit({ type: "session.todos_changed", data: {} });
    return reply("Late answer");
  } });
  session.rpc.plan = { readSqlTodos: async () => { await gate; return { rows: [{ title: "x", status: "pending" }] }; } };
  const { api, updates } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  const prompt = api.request("session/prompt", { sessionId, prompt: text("Hi") });
  for (let i = 0; i < 10; i += 1) await tick();
  await api.notify("session/cancel", { sessionId });
  await tick();
  release();
  assert.equal((await prompt).stopReason, "cancelled");
  assert.ok(!updates.some(({ content }) => content?.text === "Late answer"));
});

test("replays a Fusion review as reasoning when a session is opened again", async (t) => {
  const session = fakeSession();
  session.getEvents = async () => [
    { type: "user.message", data: { content: "Question" } },
    { type: "assistant.message", data: { content: "Score 2", fusion: { phaseKind: "judge", conversationScope: "review" } } },
    { type: "assistant.message", data: { content: "Answer" } },
  ];
  const { api, updates } = await harness(t, { sessions: [], resume: async () => session });
  await api.request("session/load", { ...workspace, sessionId: "s1" });
  assert.deepEqual(updates.map((u) => [u.sessionUpdate, u.content.text]), [
    ["user_message_chunk", "Question"], ["agent_thought_chunk", "Score 2"], ["agent_message_chunk", "Answer"],
  ]);
});

test("restores plain Auto when Copilot runs another Auto preference", async (t) => {
  const session = fakeSession({ turn: async () => reply() });
  const { api } = await harness(t, { sessions: [session], models: [{ id: "auto", name: "Auto" }] });
  const { sessionId } = await api.request("session/new", workspace);
  await api.request("session/set_config_option", { sessionId, configId: "model", value: "auto" });
  session.model = { modelId: "auto", autoTier: "efficiency" };
  await api.request("session/prompt", { sessionId, prompt: text("Hi") });
  session.model = { modelId: "auto", autoTier: "balance", pendingAutoTier: null };
  await api.request("session/prompt", { sessionId, prompt: text("Again") });
  assert.deepEqual(session.switches.map(({ model }) => model), ["auto", "auto"]);
});

test("does not send the first prompt when Cancel arrives while the session's start is being recorded", async (t) => {
  let started;
  const recording = new Promise((ok) => { started = ok; });
  let release;
  const gate = new Promise((ok) => { release = ok; });
  const sent = [];
  const session = fakeSession({ turn: async (_s, prompt) => { sent.push(prompt); return reply(); } });
  const saved = new Map();
  const { api } = await harness(t, {
    sessions: [session], saved,
    write: async (id, value) => {
      if (value.prompted) { started(); await gate; }
      saved.set(id, value);
    },
  });
  const { sessionId } = await api.request("session/new", workspace);
  const result = api.request("session/prompt", { sessionId, prompt: text("Hello") });
  await recording;
  await api.notify("session/cancel", { sessionId });
  for (let i = 0; i < 5; i += 1) await tick();
  release();
  assert.equal((await result).stopReason, "cancelled");
  assert.deepEqual(sent, []);
});

test("does not send the first prompt when its start cannot be recorded, so a lost session is never recreated empty", async (t) => {
  const sent = [];
  let failing = true;
  const session = fakeSession({ turn: async (_s, prompt) => { sent.push(prompt); return reply(); } });
  const saved = new Map();
  const { api } = await harness(t, {
    sessions: [session], saved,
    write: async (id, value) => {
      if (value.prompted && failing) throw new Error("disk full");
      saved.set(id, value);
    },
  });
  const { sessionId } = await api.request("session/new", workspace);
  await assert.rejects(api.request("session/prompt", { sessionId, prompt: text("Hello") }), (error) =>
    /prompt was not sent: disk full/.test(error.message));
  assert.deepEqual(sent, []);
  assert.equal(saved.get(sessionId).prompted, false);
  failing = false;
  assert.equal((await api.request("session/prompt", { sessionId, prompt: text("Again") })).stopReason, "end_turn");
  assert.deepEqual(sent, ["Again"]);
  assert.equal(saved.get(sessionId).prompted, true);
});

test("a first prompt cancelled while its start is recorded leaves the session able to reopen", async (t) => {
  let started;
  const recording = new Promise((ok) => { started = ok; });
  let release;
  const gate = new Promise((ok) => { release = ok; });
  const saved = new Map();
  const { api } = await harness(t, {
    sessions: [fakeSession({ turn: async () => reply() }), fakeSession()], saved,
    resume: async () => { throw new Error("Session not found: s1"); },
    write: async (id, value) => {
      if (value.prompted) { started(); await gate; }
      saved.set(id, value);
    },
  });
  const { sessionId } = await api.request("session/new", workspace);
  const result = api.request("session/prompt", { sessionId, prompt: text("Hello") });
  await recording;
  await api.notify("session/cancel", { sessionId });
  for (let i = 0; i < 5; i += 1) await tick();
  release();
  assert.equal((await result).stopReason, "cancelled");
  assert.equal(saved.get(sessionId).prompted, false);
  await api.request("session/close", { sessionId });
  await api.request("session/load", { ...workspace, sessionId });
});

test("shows a reply that Copilot commits while a reopened session replays its history", async (t) => {
  const session = fakeSession();
  let snapshotTaken;
  const taken = new Promise((ok) => { snapshotTaken = ok; });
  let release;
  const gate = new Promise((ok) => { release = ok; });
  session.getEvents = async () => {
    const snapshot = [{ id: "e1", type: "user.message", data: { content: "Earlier" } }];
    snapshotTaken();
    await gate;
    return snapshot;
  };
  const { api, updates } = await harness(t, { sessions: [], resume: async () => session });
  const loading = api.request("session/load", { ...workspace, sessionId: "s1" });
  await taken;
  session.emit({ id: "e2", type: "assistant.message", data: { messageId: "m", content: "Arrived during load" } });
  release();
  await loading;
  for (let i = 0; i < 5 && updates.length < 2; i += 1) await tick();
  assert.deepEqual(updates.map(({ content }) => content?.text), ["Earlier", "Arrived during load"]);
});

test("restores context tier and reasoning effort that Copilot dropped for the same model", async (t) => {
  const session = fakeSession({ turn: async () => reply() });
  session.rpc.model.switchTo = async ({ modelId, ...settings }) => {
    session.switches.push({ model: modelId, settings });
    session.model = { modelId, contextTier: settings.contextTier, reasoningEffort: settings.reasoningEffort };
    return { modelId };
  };
  const wide = { id: "wide", name: "Wide", billing: { tokenPrices: { longContext: {} } }, supportedReasoningEfforts: ["low", "high"], defaultReasoningEffort: "low" };
  const { api } = await harness(t, { sessions: [session], models: [wide] });
  const { sessionId } = await api.request("session/new", workspace);
  await api.request("session/set_config_option", { sessionId, configId: "model", value: "wide" });
  await api.request("session/set_config_option", { sessionId, configId: "context", value: "long_context" });
  await api.request("session/set_config_option", { sessionId, configId: "reasoning_effort", value: "high" });
  session.model = { modelId: "wide", contextTier: "default", reasoningEffort: "low" };
  await api.request("session/prompt", { sessionId, prompt: text("Hi") });
  assert.deepEqual(session.switches.at(-1).settings, { contextTier: "long_context", reasoningEffort: "high" });
});

test("Cancel and Close do not wait for a model check that never answers", async (t) => {
  let reads = 0;
  const session = fakeSession({ turn: async () => reply(), current: (s) => {
    reads += 1;
    return reads === 2 ? new Promise(() => {}) : s.model;
  } });
  const { api } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  const prompt = api.request("session/prompt", { sessionId, prompt: text("Hi") });
  for (let i = 0; i < 20 && reads < 2; i += 1) await tick();
  await api.notify("session/cancel", { sessionId });
  assert.equal((await prompt).stopReason, "cancelled");
  await api.request("session/close", { sessionId });
  assert.equal(session.disconnected, true);
});

test("shows the committed reply when the turn ends in an error", async (t) => {
  const session = fakeSession({ turn: async (s) => {
    s.emit({ type: "assistant.message_delta", data: { messageId: "m", deltaContent: "Comm" } });
    s.emit({ type: "assistant.message", data: { messageId: "m", content: "Committed answer" } });
    throw new Error("Runtime disconnected");
  } });
  const { api, updates } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  await assert.rejects(api.request("session/prompt", { sessionId, prompt: text("Hi") }), /Runtime disconnected/);
  assert.equal(updates.filter(({ sessionUpdate }) => sessionUpdate === "agent_message_chunk").at(-1).content.text, "\n\nCommitted answer");
});

test("does not log the client's error text for a failed permission request", async (t) => {
  let decision;
  const session = fakeSession({ turn: async (s) => {
    s.emit({ type: "user.message", data: { messageId: "u1" } });
    decision = await s.options.permissions.onRequest({ kind: "shell", fullCommandText: "deploy --token SECRET" }, { requestId: "q" });
    return reply();
  } });
  const errors = t.mock.method(console, "error", () => {});
  const { api } = await harness(t, {
    sessions: [session],
    setup: (app) => app.onRequest("session/request_permission", () => { throw new Error("Could not render deploy --token SECRET"); }),
  });
  const { sessionId } = await api.request("session/new", workspace);
  await api.request("session/prompt", { sessionId, prompt: text("Hi") });
  assert.deepEqual(decision, { kind: "reject" });
  assert.ok(errors.mock.calls.length > 0 && errors.mock.calls.every(({ arguments: args }) => !args.join(" ").includes("SECRET")));
});

test("ends the turn when the main agent goes idle while a background shell keeps Copilot busy", async (t) => {
  const prompts = [];
  const session = fakeSession({ turn: (s, prompt) => {
    prompts.push(prompt);
    if (prompts.length > 1) return reply("Next reply");
    s.emit({ type: "user.message", data: { content: prompt } });
    s.emit({ type: "assistant.message", data: { messageId: "m1", content: "Please sign in." } });
    s.emit({ type: "assistant.idle", data: {} });
    return new Promise(() => {}); // session.idle waits for the background shell
  } });
  const { api, updates } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  const first = await api.request("session/prompt", { sessionId, prompt: text("Run the scan") });
  assert.equal(first.stopReason, "end_turn");
  assert.ok(updates.some(({ sessionUpdate, content }) => sessionUpdate === "agent_message_chunk" && content.text.includes("Please sign in.")));
  const second = await api.request("session/prompt", { sessionId, prompt: text("Signed in") });
  assert.equal(second.stopReason, "end_turn");
  assert.deepEqual(prompts, ["Run the scan", "Signed in"]);
});

test("ignores the main agent going idle before the turn's own message starts", async (t) => {
  const session = fakeSession({ turn: async (s, prompt) => {
    s.emit({ type: "assistant.idle", data: {} }); // left over from earlier background work
    await tick();
    s.emit({ type: "user.message", data: { content: prompt } });
    s.emit({ type: "assistant.message", data: { messageId: "m", content: "Final reply" } });
    return reply("Final reply");
  } });
  const { api, updates } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  const result = await api.request("session/prompt", { sessionId, prompt: text("Hi") });
  assert.equal(result.stopReason, "end_turn");
  assert.ok(updates.some(({ sessionUpdate, content }) => sessionUpdate === "agent_message_chunk" && content.text.includes("Final reply")));
});

test("reports a run that Copilot aborted on its own when the main agent goes idle", async (t) => {
  const session = fakeSession({ turn: (s, prompt) => {
    s.emit({ type: "user.message", data: { content: prompt } });
    s.emit({ type: "assistant.idle", data: { aborted: true } });
    return new Promise(() => {});
  } });
  const { api } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  await assert.rejects(api.request("session/prompt", { sessionId, prompt: text("Hi") }), /aborted before completion/);
});

test("finishes a queued prompt only on its own message, not on background work that resumed first", async (t) => {
  const session = fakeSession({ turn: async (s, prompt, { clientTurnId }) => {
    s.emit({ type: "user.message", data: { messageId: "a2", clientTurnId: "earlier" } });
    s.emit({ type: "assistant.message", data: { messageId: "x", originatingMessageId: "a2", content: "Earlier follow-up" } });
    s.emit({ type: "assistant.idle", data: {} });
    for (let i = 0; i < 5; i += 1) await tick();
    s.emit({ type: "user.message", data: { messageId: "b", clientTurnId, content: prompt } });
    s.emit({ type: "assistant.message", data: { messageId: "y", originatingMessageId: "b", content: "This reply" } });
    s.emit({ type: "assistant.idle", data: {} });
    await new Promise(() => {});
  } });
  const { api, updates } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  const result = await api.request("session/prompt", { sessionId, prompt: text("Hi") });
  assert.equal(result.stopReason, "end_turn");
  const chunks = updates.filter(({ sessionUpdate }) => sessionUpdate === "agent_message_chunk");
  assert.match(chunks.at(-1).content.text, /This reply/);
});

test("does not take an earlier run's text as the reply of a turn that produced none", async (t) => {
  const session = fakeSession({ turn: (s, prompt, { clientTurnId }) => {
    s.emit({ type: "assistant.message", data: { messageId: "x", originatingMessageId: "a", content: "Stale text" } });
    s.emit({ type: "user.message", data: { messageId: "b", clientTurnId } });
    s.emit({ type: "assistant.idle", data: {} });
    return new Promise(() => {});
  } });
  const { api } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  await assert.rejects(api.request("session/prompt", { sessionId, prompt: text("Hi") }), /no final reply/);
});

test("rejects permission for background work of an earlier run without asking the user", async (t) => {
  const asked = [];
  const decisions = {};
  const session = fakeSession({ turn: async (s, prompt, { clientTurnId }) => {
    decisions.beforeOwnMessage = await s.options.permissions.onRequest({ kind: "shell", fullCommandText: "early", toolCallId: "t0" }, {});
    s.emit({ type: "user.message", data: { messageId: "b", clientTurnId } });
    s.emit({ type: "assistant.message", data: { messageId: "x", originatingMessageId: "a", content: "", toolRequests: [{ toolCallId: "a1" }] } });
    s.emit({ type: "assistant.message", data: { messageId: "y", originatingMessageId: "b", content: "", toolRequests: [{ toolCallId: "b1" }] } });
    decisions.earlier = await s.options.permissions.onRequest({ kind: "shell", fullCommandText: "background", toolCallId: "a1" }, {});
    decisions.own = await s.options.permissions.onRequest({ kind: "shell", fullCommandText: "mine", toolCallId: "b1" }, {});
    return reply();
  } });
  const { api } = await harness(t, {
    sessions: [session],
    setup: (app) => app.onRequest("session/request_permission", ({ params }) => {
      asked.push(params.toolCall.title);
      return { outcome: { outcome: "selected", optionId: "allow_once" } };
    }),
  });
  const { sessionId } = await api.request("session/new", workspace);
  await api.request("session/prompt", { sessionId, prompt: text("Hi") });
  assert.deepEqual(decisions, { beforeOwnMessage: { kind: "reject" }, earlier: { kind: "reject" }, own: { kind: "approved" } });
  assert.deepEqual(asked, ["mine"]);
});

test("returns Cancel even when Copilot never settles the turn", async (t) => {
  let turns = 0;
  const session = fakeSession({ turn: (s, prompt, { clientTurnId }) => {
    if ((turns += 1) > 1) return reply("Next reply");
    s.emit({ type: "user.message", data: { messageId: "b", clientTurnId } });
    return new Promise(() => {});
  } });
  const { api } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  const prompt = api.request("session/prompt", { sessionId, prompt: text("Hi") });
  for (let i = 0; i < 5; i += 1) await tick();
  await api.notify("session/cancel", { sessionId });
  assert.equal((await prompt).stopReason, "cancelled");
  assert.equal((await api.request("session/prompt", { sessionId, prompt: text("Again") })).stopReason, "end_turn");
});

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

test("steers a running turn with a prompt sent during it", async (t) => {
  const running = deferred();
  const steer = deferred();
  const session = fakeSession({
    send: (s, options) => steer.resolve(options),
    turn: async (s, prompt, { clientTurnId }) => {
      s.emit({ type: "user.message", data: { messageId: "b", clientTurnId } });
      s.emit({ type: "assistant.message", data: { messageId: "m1", originatingMessageId: "b", content: "", toolRequests: [{ toolCallId: "t1" }] } });
      running.resolve();
      const steered = await steer.promise;
      s.emit({ type: "user.message", data: { messageId: "c", clientTurnId: steered.clientTurnId } });
      s.emit({ type: "assistant.message", data: { messageId: "m2", originatingMessageId: "b", content: "Checked A and B" } });
      s.emit({ type: "assistant.idle", data: {} });
      return new Promise(() => {});
    },
  });
  const { api, updates } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  const first = api.request("session/prompt", { sessionId, prompt: text("Check A") });
  await running.promise;
  const second = api.request("session/prompt", { sessionId, prompt: text("Also check B") });
  assert.deepEqual((await Promise.all([first, second])).map(({ stopReason }) => stopReason), ["end_turn", "end_turn"]);
  assert.deepEqual(session.sends.map(({ prompt, mode }) => ({ prompt, mode })), [{ prompt: "Also check B", mode: "immediate" }]);
  assert.match(updates.filter(({ sessionUpdate }) => sessionUpdate === "agent_message_chunk").at(-1).content.text, /Checked A and B/);
});

test("keeps the turn open when Copilot goes idle before it starts the steer", async (t) => {
  const running = deferred();
  const steer = deferred();
  let decision;
  const session = fakeSession({
    send: (s, options) => steer.resolve(options),
    turn: async (s, prompt, { clientTurnId }) => {
      s.emit({ type: "user.message", data: { messageId: "b", clientTurnId } });
      s.emit({ type: "assistant.message", data: { messageId: "m1", originatingMessageId: "b", content: "Only A" } });
      running.resolve();
      const steered = await steer.promise;
      s.emit({ type: "assistant.idle", data: {} });
      setImmediate(async () => {
        s.emit({ type: "user.message", data: { messageId: "c", clientTurnId: steered.clientTurnId } });
        s.emit({ type: "assistant.message", data: { messageId: "m2", originatingMessageId: "c", content: "", toolRequests: [{ toolCallId: "t2" }] } });
        decision = await s.options.permissions.onRequest({ kind: "shell", fullCommandText: "check B", toolCallId: "t2" }, {});
        s.emit({ type: "assistant.message", data: { messageId: "m3", originatingMessageId: "c", content: "A and B" } });
        s.emit({ type: "assistant.idle", data: {} });
      });
      return { data: { messageId: "m1", content: "Only A" } };
    },
  });
  const { api, updates } = await harness(t, {
    sessions: [session],
    setup: (app) => app.onRequest("session/request_permission", () => ({ outcome: { outcome: "selected", optionId: "allow_once" } })),
  });
  const { sessionId } = await api.request("session/new", workspace);
  const first = api.request("session/prompt", { sessionId, prompt: text("Check A") });
  await running.promise;
  const second = api.request("session/prompt", { sessionId, prompt: text("Also check B") });
  assert.deepEqual((await Promise.all([first, second])).map(({ stopReason }) => stopReason), ["end_turn", "end_turn"]);
  assert.deepEqual(decision, { kind: "approved" });
  assert.match(updates.filter(({ sessionUpdate }) => sessionUpdate === "agent_message_chunk").at(-1).content.text, /A and B/);
});

test("asks a prompt to retry while the turn cannot take a steer", async (t) => {
  let gate;
  const close = () => { gate = deferred(); };
  const session = fakeSession({
    current: (s) => gate?.promise.then(() => s.model) ?? s.model,
    turn: (s, prompt, { clientTurnId }) => {
      s.emit({ type: "user.message", data: { messageId: "b", clientTurnId } });
      s.emit({ type: "assistant.message", data: { messageId: "m", originatingMessageId: "b", content: "Done" } });
      close();
      s.emit({ type: "assistant.idle", data: {} });
      return new Promise(() => {});
    },
  });
  const { api } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  close();
  const first = api.request("session/prompt", { sessionId, prompt: text("Hi") });
  for (let i = 0; i < 5; i += 1) await tick();
  await assert.rejects(api.request("session/prompt", { sessionId, prompt: text("Before the send") }), /Agent is already processing/);
  gate.resolve();
  for (let i = 0; i < 5; i += 1) await tick();
  await assert.rejects(api.request("session/prompt", { sessionId, prompt: text("After the reply") }), /Agent is already processing/);
  gate.resolve();
  assert.equal((await first).stopReason, "end_turn");
  assert.deepEqual(session.sends, []);
});

test("ends a steer as cancelled when its turn is cancelled", async (t) => {
  const running = deferred();
  const sent = deferred();
  const session = fakeSession({
    send: () => sent.resolve(),
    turn: (s, prompt, { clientTurnId }) => {
      s.emit({ type: "user.message", data: { messageId: "b", clientTurnId } });
      running.resolve();
      return new Promise(() => {});
    },
  });
  const { api } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  const first = api.request("session/prompt", { sessionId, prompt: text("Hi") });
  await running.promise;
  const second = api.request("session/prompt", { sessionId, prompt: text("Also this") });
  await Promise.race([sent.promise, second]);
  await api.notify("session/cancel", { sessionId });
  assert.deepEqual([(await first).stopReason, (await second).stopReason], ["cancelled", "cancelled"]);
});

test("puts a steer Copilot never read before Cancel in front of the next prompt, once", async (t) => {
  const running = deferred();
  const sent = deferred();
  const prompts = [];
  const session = fakeSession({
    send: (s, { prompt, clientTurnId }) => {
      if (prompt === "Read") s.emit({ type: "user.message", data: { messageId: "r", clientTurnId } });
      if (s.sends.length === 3) sent.resolve();
    },
    turn: (s, prompt, { clientTurnId }) => {
      const n = prompts.push(prompt);
      s.emit({ type: "user.message", data: { messageId: `b${n}`, clientTurnId } });
      if (n === 1) {
        running.resolve();
        return new Promise(() => {});
      }
      s.emit({ type: "assistant.message", data: { messageId: `m${n}`, originatingMessageId: `b${n}`, content: "Done" } });
      s.emit({ type: "assistant.idle", data: {} });
      return reply();
    },
  });
  const { api, updates } = await harness(t, { sessions: [session] });
  const { sessionId } = await api.request("session/new", workspace);
  const first = api.request("session/prompt", { sessionId, prompt: text("Hi") });
  await running.promise;
  const steers = ["Read", "Unread", "Late"].map((value) => api.request("session/prompt", { sessionId, prompt: text(value) }));
  await Promise.race([sent.promise, ...steers]);
  await api.notify("session/cancel", { sessionId });
  assert.deepEqual((await Promise.all([first, ...steers])).map(({ stopReason }) => stopReason), Array(4).fill("cancelled"));
  // Copilot started this one as Cancel arrived.
  session.emit({ type: "user.message", data: { messageId: "l", clientTurnId: session.sends.find(({ prompt }) => prompt === "Late").clientTurnId } });
  assert.equal((await api.request("session/prompt", { sessionId, prompt: text("Next") })).stopReason, "end_turn");
  assert.equal((await api.request("session/prompt", { sessionId, prompt: text("Then") })).stopReason, "end_turn");
  assert.deepEqual(prompts.slice(1), ["Unread\n\nNext", "Then"]);
  assert.ok(updates.some(({ title }) => /never read/.test(title ?? "")));
});
