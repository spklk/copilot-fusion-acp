import { accessSync, constants, existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CopilotClient, RuntimeConnection } from "@microsoft/copilot-sdk";

// Setup shared by the adapter and the quota service, so both find the same Copilot CLI and use
// the same sign-in.

export const windows = process.platform === "win32";
export const samePath = (a, b) => (windows ? a.toLowerCase() === b.toLowerCase() : a === b);

// Desktop apps and launchd start processes with a minimal PATH. Common install locations are
// appended so the Copilot CLI, and the GitHub CLI (`gh`) whose sign-in Copilot can use, are
// still found.
export const EXTRA_PATH = ["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local", "bin")];
export function extendPath() {
  const entries = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  process.env.PATH = [...entries, ...EXTRA_PATH.filter((entry) => !entries.includes(entry))].join(delimiter);
}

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

const runnable = (path) => (windows && /\.cmd$/i.test(path) ? windowsShimScript(path) : path);

export function findCopilotCli() {
  if (process.env.COPILOT_FUSION_CLI) return runnable(process.env.COPILOT_FUSION_CLI);
  const ownBin = realpathSync(fileURLToPath(new URL("bin/", import.meta.url)));
  const names = windows ? ["copilot.exe", "copilot.cmd"] : ["copilot"];
  const directories = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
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

// Copilot keeps sessions and sign-ins in COPILOT_HOME, by default ~/.copilot. An older install of
// this adapter kept them in `.copilot-home/` inside the clone, which is still used if it exists.
export const legacyHome = fileURLToPath(new URL(".copilot-home/", import.meta.url));
export function useLegacyHome() {
  if (!process.env.COPILOT_HOME && existsSync(legacyHome)) process.env.COPILOT_HOME = legacyHome;
}

export function copilotClient() {
  return new CopilotClient({
    mode: "coding-agent",
    runtime: RuntimeConnection.forSpawnedStdio({ path: findCopilotCli() }),
    github: { useLoggedInUser: true },
  });
}
