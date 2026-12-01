#!/usr/bin/env node
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { CopilotClient, RuntimeConnection } from "@microsoft/copilot-sdk";
import { fusionAgent } from "./adapter.mjs";
import { modelSelections } from "./model-selections.mjs";
import { quotaPort, servesQuota, startQuotaServer } from "./quota-server.mjs";

// Desktop apps may start providers with a minimal PATH. Common install locations are appended so
// the Copilot CLI, and the GitHub CLI (`gh`) whose sign-in Copilot can use, are still found.
const extraPath = ["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local", "bin")];
const pathEntries = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
process.env.PATH = [...pathEntries, ...extraPath.filter((entry) => !pathEntries.includes(entry))].join(delimiter);

// npm installs the CLI on Windows as a `copilot.cmd` shim, which Node cannot start without a
// shell. The SDK starts a `.js` path with Node, so the shim's script is used instead.
function windowsShimScript(shim) {
  const match = /"%(?:~)?dp0%?\\?([^"]+?\.js)"/i.exec(readFileSync(shim, "utf8"));
  const script = match && join(dirname(shim), match[1]);
  if (!script || !existsSync(script)) {
    throw new Error(`Cannot start ${shim}; set COPILOT_FUSION_CLI to copilot.exe or to the Copilot CLI's .js entry point.`);
  }
  return script;
}

const windows = process.platform === "win32";
const samePath = (a, b) => (windows ? a.toLowerCase() === b.toLowerCase() : a === b);
const runnable = (path) => (windows && /\.cmd$/i.test(path) ? windowsShimScript(path) : path);

function findCopilotCli() {
  if (process.env.COPILOT_FUSION_CLI) return runnable(process.env.COPILOT_FUSION_CLI);
  const ownBin = realpathSync(fileURLToPath(new URL("bin/", import.meta.url)));
  const names = windows ? ["copilot.exe", "copilot.cmd"] : ["copilot"];
  const directories = process.env.PATH.split(delimiter).filter(Boolean);
  for (const directory of directories) {
    for (const name of names) {
      const candidate = join(directory, name);
      try {
        accessSync(candidate, constants.X_OK);
        if (samePath(dirname(realpathSync(candidate)), ownBin)) continue;
        return runnable(candidate);
      } catch {}
    }
  }
  throw new Error("Copilot CLI not found. Install it or set COPILOT_FUSION_CLI to its path.");
}

// Copilot keeps sessions and sign-ins in COPILOT_HOME, by default ~/.copilot, so the adapter
// uses Copilot's own default.
const legacyHome = fileURLToPath(new URL(".copilot-home/", import.meta.url));
if (!process.env.COPILOT_HOME && existsSync(legacyHome)) process.env.COPILOT_HOME = legacyHome;
const selectionsDirectory = process.env.COPILOT_HOME && samePath(resolve(process.env.COPILOT_HOME), resolve(legacyHome))
  ? join(legacyHome, "fusion-acp-models")
  : fileURLToPath(new URL(".state/model-selections/", import.meta.url));
mkdirSync(selectionsDirectory, { recursive: true, mode: 0o700 });
const sdk = new CopilotClient({
  mode: "coding-agent",
  runtime: RuntimeConnection.forSpawnedStdio({
    path: findCopilotCli(),
  }),
  github: { useLoggedInUser: true },
});
// T3 Code reads Copilot's quota from this local endpoint; see the README. It starts once the
// client has said who it is, so T3's short-lived helper processes never hold the port.
const log = (message) => console.error(`copilot-fusion-acp: ${message}`);
const port = quotaPort(process.env.COPILOT_FUSION_QUOTA_PORT, log);
let quota;
const agent = fusionAgent(sdk, {
  onInitialize: ({ clientInfo }) => {
    if (port && !quota && servesQuota(clientInfo)) quota = startQuotaServer(sdk, { port, log });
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
