import assert from "node:assert/strict";
import { test } from "node:test";
import { ClientApp } from "@agentclientprotocol/sdk";
import { fusionAgent } from "./adapter.mjs";

const prompt = {
  sessionId: "test-session",
  prompt: [{ type: "text", text: "Check the example" }],
};

const highChange = {
  type: "session.model_change", data: { newModel: "auto", autoTierIdCompat: "hydrafusion" },
};

async function fixture(t, { reportFusion = true, changes = [highChange], stored = new Map(), skills = [], expectPrompt = "Check the example" } = {}) {
  let handler;
  let options;
  let tier;
  let model = "auto";
  let decision;
  const updates = [];
  const switches = [];
  const sent = [];
  const invoked = [];
  const session = {
    sessionId: prompt.sessionId,
    permissionModeResult: { success: true, mode: "manual" },
    setModel: async (id, settings) => {
      switches.push({ id, settings });
      model = id === "fusion" ? "auto" : id;
      tier = settings?.fusionTier;
    },
    rpc: { model: {
      getCurrent: async () => ({ modelId: model, fusionTier: tier }),
      switchTo: async ({ modelId, ...settings }) => { await session.setModel(modelId, settings); return { modelId }; },
    }, commands: {
      list: async ({ includeSkills, includeBuiltins }) => ({
        commands: [...(includeSkills ? skills : []), ...(includeBuiltins ? [{ name: "compact", kind: "builtin" }] : [])],
      }),
      invoke: async (request) => {
        invoked.push(request);
        return { kind: "agent-prompt", prompt: `Skill ${request.name} expanded: ${request.input}`, displayPrompt: `/${request.name} ${request.input}` };
      },
    } },
    getEvents: async () => [
      { type: "session.start", data: { selectedModel: "auto", autoTier: "balance" } },
      ...changes,
      { type: "user.message", data: { content: "Earlier prompt" } },
      { type: "assistant.message", data: { content: "Earlier reply" } },
    ],
    on(listener) {
      handler = listener;
      return () => { handler = undefined; };
    },
    async sendAndWait(message) {
      sent.push(message);
      assert.equal(message.prompt, expectPrompt);
      decision = await options.permissions.onRequest({ kind: "shell", fullCommandText: "pwd" });
      handler({ type: "session.usage_info", agentId: "subagent", data: { currentTokens: 1, tokenLimit: 128000 } });
      handler({ type: "session.usage_info", data: { currentTokens: 15500, tokenLimit: 872000 } });
      if (reportFusion && tier === "high") {
        handler({ type: "session.fusion_completed", data: { syntheticModel: "hydrafusion", outcome: "completed" } });
      }
      return { data: { content: "Final reply" } };
    },
    disconnect: async () => {},
  };
  const sdk = {
    async listModels() {
      return [
        { id: "auto", name: "Auto" },
        {
          id: "gpt-6-luna",
          name: "GPT-6 Luna",
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
          modelPickerPriceCategory: "low",
          billing: {
            tokenPrices: {
              inputPrice: 10, outputPrice: 50, cacheReadPrice: 1, cacheWritePrice: 12.5,
              maxPromptTokens: 272000, batchSize: 1000000,
              longContext: { inputPrice: 20, outputPrice: 75, cacheReadPrice: 2, cacheWritePrice: 25, maxPromptTokens: 872000 },
            },
          },
        },
        {
          id: "mai-code-1.1-flash",
          name: "MAI Code 1.1 Flash",
          billing: { tokenPrices: { inputPrice: 20, outputPrice: 120, maxPromptTokens: 128000, batchSize: 1000000 } },
        },
        { id: "unavailable", name: "Disabled model", policy: { state: "disabled" } },
        { id: "hydrafusion", name: "Legacy Fusion alias" },
      ];
    },
    async createSession(config) {
      options = config;
      tier = config.github.capi.fusionTier;
      return session;
    },
    async resumeSession(id, config) {
      assert.equal(id, prompt.sessionId);
      options = config;
      tier = "standard";
      return session;
    },
  };
  const app = new ClientApp()
    .onNotification("session/update", ({ params }) => { updates.push(params.update); })
    .onRequest("session/request_permission", ({ params }) => {
      assert.equal(params.toolCall.title, "pwd");
      return { outcome: { outcome: "selected", optionId: "reject_once" } };
    });
  const selections = {
    read: async (id) => stored.get(id),
    write: async (id, model) => stored.set(id, model),
  };
  const connection = app.connect(fusionAgent(sdk, { selections }));
  t.after(() => connection.close());
  await connection.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  return { api: connection.agent, updates, switches, sent, invoked, decision: () => decision, options: () => options };
}

const workspace = { cwd: process.cwd(), mcpServers: [] };
async function selectHigh(api) {
  const opened = await api.request("session/new", workspace);
  assert.deepEqual(opened.configOptions.map(({ id, category, currentValue }) => ({ id, category, currentValue })), [
    { id: "model", category: "model", currentValue: "fusion" },
    { id: "effort", category: "thought_level", currentValue: "standard" },
    { id: "context", category: "model_config", currentValue: "default" },
  ]);
  assert.deepEqual(opened.configOptions[0].options.map(({ value }) => value), [
    "fusion", "auto", "gpt-6-luna", "mai-code-1.1-flash",
  ]);
  await api.request("session/set_config_option", {
    sessionId: opened.sessionId, configId: "effort", value: "high",
  });
}

test("forwards the host permission denial and sends only the committed reply", async (t) => {
  const { api, updates, decision } = await fixture(t);
  await selectHigh(api);
  assert.equal((await api.request("session/prompt", prompt)).stopReason, "end_turn");
  assert.deepEqual(decision(), { kind: "reject" });
  assert.deepEqual(updates, [
    { sessionUpdate: "usage_update", used: 15500, size: 872000 },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Final reply" } },
  ]);
});

test("reports an unconfirmed Fusion High route without withdrawing the reply", async (t) => {
  const { api, updates } = await fixture(t, { reportFusion: false });
  await selectHigh(api);
  assert.equal((await api.request("session/prompt", prompt)).stopReason, "end_turn");
  const warning = updates.find(({ sessionUpdate, title }) => sessionUpdate === "tool_call" && /did not confirm/.test(title));
  assert.equal(warning.title, "Copilot did not confirm Copilot Fusion High routing for this turn");
  assert.equal(warning.status, "failed");
  assert.equal(updates.at(-1).content.text, "Final reply");
});

const skills = [{
  name: "review-change", kind: "skill", description: "Review the current change", input: { hint: "what to review" },
}];
const skillPrompt = (text) => ({ ...prompt, prompt: [{ type: "text", text }] });

test("offers Copilot's skills as commands and sends a chosen one as Copilot expands it", async (t) => {
  const { api, updates, sent, invoked } = await fixture(t, { skills, expectPrompt: "Skill review-change expanded: the diff" });
  await api.request("session/new", workspace);
  assert.deepEqual(updates, [{
    sessionUpdate: "available_commands_update",
    availableCommands: [{ name: "review-change", description: "Review the current change", input: { hint: "what to review" } }],
  }]);
  assert.equal((await api.request("session/prompt", skillPrompt("/review-change the diff"))).stopReason, "end_turn");
  assert.deepEqual(invoked, [{ name: "review-change", input: "the diff" }]);
  assert.deepEqual(sent.map(({ prompt: text, displayPrompt }) => ({ text, displayPrompt })), [
    { text: "Skill review-change expanded: the diff", displayPrompt: "/review-change the diff" },
  ]);
});

test("sends a slash prompt that names no skill unchanged", async (t) => {
  const { api, sent, invoked } = await fixture(t, { skills, expectPrompt: "/compact now" });
  await api.request("session/new", workspace);
  assert.equal((await api.request("session/prompt", skillPrompt("/compact now"))).stopReason, "end_turn");
  assert.deepEqual(invoked, []);
  assert.equal(sent[0].displayPrompt, undefined);
});

test("offers the skills of a reopened session after its history", async (t) => {
  const { api, updates } = await fixture(t, { skills });
  await api.request("session/load", { ...workspace, sessionId: prompt.sessionId });
  assert.deepEqual(updates.map(({ sessionUpdate }) => sessionUpdate), [
    "user_message_chunk", "agent_message_chunk", "available_commands_update",
  ]);
});

test("reapplies the journal's Fusion tier and replays conversation on load", async (t) => {
  const { api, updates } = await fixture(t);
  const loaded = await api.request("session/load", { ...workspace, sessionId: prompt.sessionId });
  assert.equal(loaded.configOptions[0].currentValue, "fusion");
  assert.equal(loaded.configOptions[1].currentValue, "high");
  assert.deepEqual(updates.map(({ sessionUpdate }) => sessionUpdate), [
    "user_message_chunk", "agent_message_chunk",
  ]);
  assert.equal((await api.request("session/prompt", prompt)).stopReason, "end_turn");
});

test("switches from Fusion to a named model with reasoning effort and plain Auto in one session", async (t) => {
  const { api, updates, switches } = await fixture(t);
  await selectHigh(api);
  const luna = await api.request("session/set_config_option", {
    sessionId: prompt.sessionId, configId: "model", value: "gpt-6-luna",
  });
  assert.deepEqual(luna.configOptions.map(({ id, category, currentValue }) => ({ id, category, currentValue })), [
    { id: "model", category: "model", currentValue: "gpt-6-luna" },
    { id: "reasoning_effort", category: "thought_level", currentValue: "medium" },
    { id: "context", category: "model_config", currentValue: "default" },
  ]);
  const xhigh = await api.request("session/set_config_option", {
    sessionId: prompt.sessionId, configId: "reasoning_effort", value: "xhigh",
  });
  assert.equal(xhigh.configOptions[1].currentValue, "xhigh");
  assert.equal((await api.request("session/prompt", prompt)).stopReason, "end_turn");

  const auto = await api.request("session/set_config_option", {
    sessionId: prompt.sessionId, configId: "model", value: "auto",
  });
  assert.deepEqual(auto.configOptions.map(({ id, currentValue }) => ({ id, currentValue })), [
    { id: "model", currentValue: "auto" },
  ]);
  assert.equal((await api.request("session/prompt", prompt)).stopReason, "end_turn");

  assert.deepEqual(switches, [
    { id: "fusion", settings: { fusionTier: "high", contextTier: "default", reasoningEffort: null } },
    { id: "gpt-6-luna", settings: { contextTier: "default", reasoningEffort: "medium" } },
    { id: "gpt-6-luna", settings: { contextTier: "default", reasoningEffort: "xhigh" } },
    { id: "auto", settings: { autoTier: null, reasoningEffort: null } },
  ]);
  assert.deepEqual(updates.filter(({ content }) => content).map(({ content }) => content.text), ["Final reply", "Final reply"]);
});

test("names each model's context sizes and describes them with their prices", async (t) => {
  const { api, switches } = await fixture(t);
  await api.request("session/new", workspace);
  const luna = await api.request("session/set_config_option", {
    sessionId: prompt.sessionId, configId: "model", value: "gpt-6-luna",
  });
  assert.deepEqual(luna.configOptions.at(-1).options, [
    { value: "default", name: "272K", description: "Low cost. Credits per 1M tokens: input 10 · output 50 · cache read 1 · cache write 12.5" },
    { value: "long_context", name: "872K", description: "Low cost. Credits per 1M tokens: input 20 · output 75 · cache read 2 · cache write 25" },
  ]);
  const flash = await api.request("session/set_config_option", {
    sessionId: prompt.sessionId, configId: "model", value: "mai-code-1.1-flash",
  });
  assert.deepEqual(flash.configOptions.at(-1), {
    category: "model_config", id: "context", name: "Context", type: "select", currentValue: "default",
    options: [{ value: "default", name: "128K", description: "Credits per 1M tokens: input 20 · output 120" }],
  });
  const count = switches.length;
  const same = await api.request("session/set_config_option", {
    sessionId: prompt.sessionId, configId: "context", value: "default",
  });
  assert.equal(same.configOptions.at(-1).currentValue, "default");
  assert.equal(switches.length, count);
  assert.deepEqual(switches.at(-1), { id: "mai-code-1.1-flash", settings: { reasoningEffort: null } });
  await assert.rejects(api.request("session/set_config_option", {
    sessionId: prompt.sessionId, configId: "context", value: "long_context",
  }), (error) => /context size this model supports/.test(error.data?.message));
});

test("loads a named model selected after Fusion without restoring the older tier", async (t) => {
  const { api, switches } = await fixture(t, {
    changes: [highChange, { type: "session.model_change", data: { newModel: "gpt-6-luna" } }],
  });
  const loaded = await api.request("session/load", { ...workspace, sessionId: prompt.sessionId });
  assert.equal(loaded.configOptions[0].currentValue, "gpt-6-luna");
  assert.equal(loaded.configOptions[1].currentValue, "medium");
  assert.deepEqual(switches, [{ id: "gpt-6-luna", settings: { contextTier: "default", reasoningEffort: "medium" } }]);
});

test("keeps the picker selection across reconnects when the journal only records Auto", async (t) => {
  const stored = new Map();
  const { api } = await fixture(t, { stored });
  await selectHigh(api);
  const restarted = await fixture(t, {
    stored, changes: [{ type: "session.model_change", data: { newModel: "auto" } }],
  });
  const loaded = await restarted.api.request("session/load", { ...workspace, sessionId: prompt.sessionId });
  assert.equal(loaded.configOptions[0].currentValue, "fusion");
  assert.equal(loaded.configOptions[1].currentValue, "high");
  assert.equal((await restarted.api.request("session/prompt", prompt)).stopReason, "end_turn");
});

test("migrates legacy fusion-high selections on load", async (t) => {
  const stored = new Map([[prompt.sessionId, { model: "fusion-high", contextTier: "long_context" }]]);
  const { api, switches } = await fixture(t, { stored });
  const loaded = await api.request("session/load", { ...workspace, sessionId: prompt.sessionId });
  assert.deepEqual(loaded.configOptions.map(({ id, currentValue }) => ({ id, currentValue })), [
    { id: "model", currentValue: "fusion" },
    { id: "effort", currentValue: "high" },
    { id: "context", currentValue: "long_context" },
  ]);
  assert.deepEqual(switches, [{
    id: "fusion", settings: { fusionTier: "high", contextTier: "long_context", reasoningEffort: null },
  }]);
});

test("keeps long context through Fusion High, plain Auto and a reconnect", async (t) => {
  const stored = new Map();
  const { api, switches, options } = await fixture(t, { stored });
  await selectHigh(api);
  assert.deepEqual(options().experiments, { flags: { HYDRAFUSION_LONG_CONTEXT: true, HYDRAFUSION_STAGED_STREAMING: true } });
  assert.deepEqual(options().inference, { contextTier: "default" });
  const config = await api.request("session/set_config_option", {
    sessionId: prompt.sessionId, configId: "context", value: "long_context",
  });
  assert.deepEqual(config.configOptions[2], {
    category: "model_config", id: "context", name: "Context", type: "select", currentValue: "long_context",
    options: [{ value: "default", name: "Default" }, { value: "long_context", name: "Long context" }],
  });
  const auto = await api.request("session/set_config_option", {
    sessionId: prompt.sessionId, configId: "model", value: "auto",
  });
  assert.equal(auto.configOptions.length, 1);
  await assert.rejects(api.request("session/set_config_option", {
    sessionId: prompt.sessionId, configId: "context", value: "long_context",
  }), (error) => /context size this model supports/.test(error.data?.message));
  await api.request("session/set_config_option", {
    sessionId: prompt.sessionId, configId: "model", value: "fusion",
  });
  await api.request("session/set_config_option", {
    sessionId: prompt.sessionId, configId: "effort", value: "max",
  });
  assert.deepEqual(switches.slice(1), [
    { id: "fusion", settings: { fusionTier: "high", contextTier: "long_context", reasoningEffort: null } },
    { id: "auto", settings: { autoTier: null, reasoningEffort: null } },
    { id: "fusion", settings: { fusionTier: "high", contextTier: "long_context", reasoningEffort: null } },
    { id: "fusion", settings: { fusionTier: "max", contextTier: "long_context", reasoningEffort: null } },
  ]);

  const restarted = await fixture(t, { stored });
  const loaded = await restarted.api.request("session/load", { ...workspace, sessionId: prompt.sessionId });
  assert.deepEqual(loaded.configOptions.map(({ currentValue }) => currentValue), ["fusion", "max", "long_context"]);
  assert.deepEqual(restarted.options().experiments, { flags: { HYDRAFUSION_LONG_CONTEXT: true, HYDRAFUSION_STAGED_STREAMING: true } });
  assert.deepEqual(restarted.switches, [{ id: "fusion", settings: { fusionTier: "max", contextTier: "long_context", reasoningEffort: null } }]);
});

test("asks the user through ACP elicitation when the client can show forms", async (t) => {
  let config;
  let release;
  const session = {
    sessionId: "ask-session",
    permissionModeResult: { success: true, mode: "manual" },
    setModel: async () => {},
    rpc: { model: { getCurrent: async () => ({ modelId: "auto", fusionTier: "standard" }), switchTo: async () => ({}) } },
    on: (listener) => { session.listener = listener; return () => {}; },
    async sendAndWait() {
      session.listener({ type: "tool.execution_start", data: { toolCallId: "ask1", toolName: "ask_user", arguments: {} } });
      const answer = await config.interaction.onElicitationRequest({
        sessionId: "ask-session", mode: "form", message: "Which color?",
        requestedSchema: { type: "object", properties: { color: { type: "string", enum: ["red", "blue"] } } },
      });
      release(answer);
      return { data: { content: "blue" } };
    },
    disconnect: async () => {},
  };
  const answered = new Promise((ok) => { release = ok; });
  const sdk = { listModels: async () => [], createSession: async (c) => { config = c; return session; } };
  const asked = [];
  const app = new ClientApp()
    .onNotification("session/update", () => {})
    .onRequest("elicitation/create", ({ params }) => { asked.push(params); return { action: "accept", content: { color: "blue" } }; });
  const connection = app.connect(fusionAgent(sdk, { selections: { read: async () => {}, write: async () => {} } }));
  t.after(() => connection.close());
  await connection.agent.request("initialize", { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } });
  const { sessionId } = await connection.agent.request("session/new", workspace);
  assert.equal(config.interaction.askUserVariant, "elicitation");
  await connection.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ask me" }] });
  assert.deepEqual(await answered, { action: "accept", content: { color: "blue" } });
  assert.deepEqual(asked, [{
    sessionId: "ask-session", mode: "form", message: "Which color?", toolCallId: "ask1",
    requestedSchema: { type: "object", properties: { color: { type: "string", enum: ["red", "blue"] } } },
  }]);
});

test("tells the host who the client is when it initializes", async (t) => {
  const seen = [];
  const app = new ClientApp();
  const connection = app.connect(fusionAgent({ listModels: async () => [] }, {
    selections: { read: async () => {}, write: async () => {} },
    onInitialize: (info) => seen.push(info),
  }));
  t.after(() => connection.close());
  await connection.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "t3-code-provider-test", version: "1" } });
  assert.deepEqual(seen, [{ clientInfo: { name: "t3-code-provider-test", version: "1" } }]);
});

test("leaves ask_user off when the client cannot show forms", async (t) => {
  const { api, options } = await fixture(t);
  await api.request("session/new", workspace);
  assert.equal(options().interaction, undefined);
});
