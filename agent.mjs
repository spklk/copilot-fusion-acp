#!/usr/bin/env node
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { fusionAgent } from "./adapter.mjs";
import { copilotClient, extendPath, legacyHome, samePath, useLegacyHome } from "./copilot-setup.mjs";
import { modelSelections } from "./model-selections.mjs";
import { quotaPort, quotaReader, readCopilotAccount, servesQuota, startQuotaServer } from "./quota-server.mjs";

extendPath();
useLegacyHome();
const selectionsDirectory = process.env.COPILOT_HOME && samePath(resolve(process.env.COPILOT_HOME), resolve(legacyHome))
  ? join(legacyHome, "fusion-acp-models")
  : fileURLToPath(new URL(".state/model-selections/", import.meta.url));
mkdirSync(selectionsDirectory, { recursive: true, mode: 0o700 });
const sdk = copilotClient();
// T3 Code reads Copilot's quota from this local endpoint; see the README. It starts once the
// client has said who it is, so T3's short-lived helper processes never hold the port.
const log = (message) => console.error(`copilot-fusion-acp: ${message}`);
const port = quotaPort(process.env.COPILOT_FUSION_QUOTA_PORT, log);
let quota;
const agent = fusionAgent(sdk, {
  onInitialize: ({ clientInfo }) => {
    if (port && !quota && servesQuota(clientInfo)) quota = startQuotaServer(quotaReader(() => readCopilotAccount(sdk)), { port, log });
  },
  selections: modelSelections(selectionsDirectory),
  noTools: process.env.COPILOT_FUSION_NO_TOOLS === "1",
  trace: ({ type, data }) => {
    if (process.env.COPILOT_FUSION_TRACE === "1") {
      console.error(JSON.stringify({ type, model: data.syntheticModel, pattern: data.pattern }));
    }
  },
});
const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
const connection = agent.connect(stream);
const stop = () => connection.close();
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
try {
  await connection.closed;
} finally {
  await quota?.close();
  await sdk.stop();
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
}
