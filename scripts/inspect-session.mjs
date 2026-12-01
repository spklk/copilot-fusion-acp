#!/usr/bin/env node
// Prints what Copilot recorded for one session (settings, model changes, Fusion and Auto routing,
// context window, errors) and the adapter's saved selection, for checking a live turn.
// Usage: npm run inspect -- <sessionId>
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const id = process.argv[2];
if (!id) {
  console.error("Usage: npm run inspect -- <sessionId>");
  process.exit(2);
}

// Same locations as agent.mjs.
const root = fileURLToPath(new URL("..", import.meta.url));
const legacy = join(root, ".copilot-home");
const home = process.env.COPILOT_HOME ?? (existsSync(legacy) ? legacy : join(homedir(), ".copilot"));
const selections = resolve(home) === resolve(legacy)
  ? join(legacy, "fusion-acp-models")
  : join(root, ".state", "model-selections");

const fields = (data, keys) => keys
  .filter((key) => data[key] !== undefined && data[key] !== null)
  .map((key) => `${key}=${typeof data[key] === "object" ? JSON.stringify(data[key]) : data[key]}`)
  .join(" ");

const shown = {
  "session.start": ["selectedModel", "autoTier", "contextTier", "reasoningEffort", "copilotVersion"],
  "session.resume": ["selectedModel", "autoTier", "contextTier", "reasoningEffort"],
  "session.model_change": ["previousModel", "newModel", "autoTier", "autoTierIdCompat", "previousAutoTier",
    "reasoningEffort", "contextTier", "source"],
  "session.fusion_resolved": ["pattern", "policy", "primaryModel", "secondaryModel", "primaryReasoningEffort", "ruleId"],
  "session.fusion_completed": ["pattern", "requestCount", "inputTokens", "outputTokens", "finalSourcePhaseId"],
  "session.auto_mode_resolved": ["chosenModel", "selectionReason"],
  "session.usage_info": ["tokenLimit", "currentTokens"],
  "session.error": ["errorType", "message"],
  "session.warning": ["warningType", "message"],
};

const events = join(home, "session-state", id, "events.jsonl");
if (!existsSync(events)) {
  console.error(`No Copilot session ${id} in ${home}`);
  process.exit(1);
}
let turn = 0;
for (const line of readFileSync(events, "utf8").split("\n")) {
  if (!line) continue;
  const { type, timestamp = "", data = {} } = JSON.parse(line);
  const time = timestamp.slice(11, 19);
  if (type === "assistant.turn_start") console.log(`${time} turn ${++turn}`);
  else if (shown[type]) console.log(`${time} ${type.replace("session.", "")} ${fields(data, shown[type])}`);
}

const saved = join(selections, createHash("sha256").update(id).digest("hex"));
console.log(`saved selection: ${existsSync(saved) ? readFileSync(saved, "utf8").trim() : "none"}`);
