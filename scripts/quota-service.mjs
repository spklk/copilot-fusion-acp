#!/usr/bin/env node
// Installs, checks, restarts and removes the quota service as a launchd user agent (macOS only).
// Usage: npm run quota-service -- install [--port <port>] | status | restart | uninstall
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { DEFAULT_SERVICE_PORT } from "../quota-service.mjs";

export const LABEL = "copilot-fusion-acp.quota";
const root = fileURLToPath(new URL("..", import.meta.url));
const launcher = join(root, "bin", "quota-service");
const plistPath = join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const logPath = join(homedir(), "Library", "Logs", `${LABEL}.log`);

const xml = (value) => String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);
const string = (value) => `<string>${xml(value)}</string>`;

// launchd starts the launcher, which finds Node.js on PATH at each start, so a Node.js upgrade
// does not break the job. The job runs while the launcher exists, so a deleted clone leaves an
// idle plist rather than a respawn loop, and only in a logged-in GUI session, which has the
// keychain that Copilot's sign-in uses. RunAtLoad is left out: KeepAlive starts the job.
export function plist({ launcher, port, root, logPath, env }) {
  const environment = Object.entries(env).map(([key, value]) => `    <key>${xml(key)}</key>\n    ${string(value)}`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${string(LABEL)}
  <key>ProgramArguments</key>
  <array>
    ${string(launcher)}
    ${string("--port")}
    ${string(port)}
    ${string("--log")}
    ${string(logPath)}
  </array>
  <key>WorkingDirectory</key>
  ${string(root)}
  <key>EnvironmentVariables</key>
  <dict>
${environment}
  </dict>
  <key>KeepAlive</key>
  <dict>
    <key>PathState</key>
    <dict>
      <key>${xml(launcher)}</key>
      <true/>
    </dict>
  </dict>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  ${string(logPath)}
  <key>StandardErrorPath</key>
  ${string(logPath)}
</dict>
</plist>
`;
}

export function findOnPath(name, path = process.env.PATH ?? "", skip = []) {
  for (const directory of path.split(delimiter).filter(Boolean)) {
    const candidate = join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (skip.includes(dirname(realpathSync(candidate)))) continue;
      return candidate;
    } catch {}
  }
  return undefined;
}

// launchd gives a job almost no environment. The service gets a PATH with the directories where
// Node.js, the Copilot CLI and the GitHub CLI were found at install time (their links, not the
// versioned targets), plus the adapter's own overrides when they are set.
export function serviceEnvironment(env = process.env, which = findOnPath) {
  const ownBin = join(root, "bin");
  const found = ["node", "copilot", "gh"].map((name) => which(name, env.PATH ?? "", [ownBin])).filter(Boolean).map((path) => dirname(path));
  const standard = ["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local", "bin"), "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  const kept = ["COPILOT_HOME", "COPILOT_FUSION_CLI", "COPILOT_FUSION_NODE"].filter((key) => env[key]).map((key) => [key, env[key]]);
  return { PATH: [...new Set([...found, ...standard])].join(":"), ...Object.fromEntries(kept) };
}

// T3 shows the quota in threads of the provider instance named in the URL; instances that run this
// clone's launcher are suggested. Read only.
function t3Instances() {
  try {
    const settings = JSON.parse(readFileSync(join(homedir(), ".t3", "userdata", "settings.json"), "utf8"));
    const own = realpathSync(join(root, "bin", "copilot"));
    return Object.entries(settings.providerInstances ?? {})
      .filter(([, instance]) => {
        try {
          return realpathSync(instance?.config?.commandPath ?? "") === own;
        } catch {
          return false;
        }
      })
      .map(([id]) => id);
  } catch {
    return [];
  }
}

function get(port, path, timeoutMs = 10_000) {
  return new Promise((resolve) => {
    const req = request({ host: "127.0.0.1", port, path, timeout: timeoutMs, headers: { host: `127.0.0.1:${port}` } }, (response) => {
      let body = "";
      response.on("data", (chunk) => (body += chunk));
      response.on("end", () => {
        let json;
        try {
          json = JSON.parse(body);
        } catch {}
        resolve({ status: response.statusCode, role: response.headers["x-copilot-fusion-quota"], json });
      });
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", (error) => resolve({ error: error.message }));
    req.end();
  });
}

const launchctl = (...args) => spawnSync("launchctl", args, { encoding: "utf8" });
const domain = () => `gui/${process.getuid()}`;
const target = () => `${domain()}/${LABEL}`;
const loaded = () => launchctl("print", target()).status === 0;
async function waitFor(check, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await sleep(250);
  }
  return check();
}
const installedPort = () => {
  try {
    return Number(/<string>--port<\/string>\s*<string>(\d+)<\/string>/.exec(readFileSync(plistPath, "utf8"))?.[1]) || undefined;
  } catch {
    return undefined;
  }
};
const fail = (message) => {
  console.error(message);
  process.exit(1);
};

async function report(port) {
  const health = await get(port, "/health", 2_000);
  if (health.error || health.role !== "service") {
    console.log(`Endpoint 127.0.0.1:${port}: ${health.error ? `not answering (${health.error})` : `answered by ${health.role ?? "something else"}, not the service`}.`);
    return false;
  }
  const quota = await get(port, "/quota");
  const account = quota.json?.accounts?.[0];
  if (quota.status === 200 && account) {
    const window = account.windows[0];
    console.log(`Quota: ${account.label}; ${window.label} ${Math.round(100 - window.usedPercent)}% left.`);
  } else if (quota.status === 200) {
    console.log("Quota: Copilot reports no limited quota for this account.");
  } else {
    console.log(`Quota: not readable (${quota.error ?? quota.json?.error ?? `HTTP ${quota.status}`}). See ${logPath}.`);
  }
  const { readAt, failedAt, error } = health.json ?? {};
  if (readAt) console.log(`Last good reading: ${readAt}.`);
  if (failedAt) console.log(`Last failed reading: ${failedAt} (${error}).`);
  return true;
}

function urlHint(port) {
  const instances = t3Instances();
  const ids = instances.length > 0 ? instances : ["<provider instance id>"];
  console.log("\nIn T3 Code, under Settings → Providers, use this HTTP source URL (replace an existing adapter one):");
  for (const id of ids) console.log(`  http://127.0.0.1:${port}/quota?instance=${encodeURIComponent(id)}`);
}

async function install(port) {
  if (process.getuid() === 0) fail("Run this as your own user, not as root.");
  if (!existsSync(join(root, "node_modules", "@microsoft", "copilot-sdk"))) fail("Run `npm ci` in the repository first.");
  try {
    accessSync(launcher, constants.X_OK);
  } catch {
    fail(`${launcher} is missing or not executable.`);
  }
  const { extendPath, findCopilotCli } = await import("../copilot-setup.mjs");
  extendPath();
  try {
    findCopilotCli();
  } catch (error) {
    fail(error.message);
  }
  if (launchctl("print", domain()).status !== 0) fail("No logged-in GUI session; install from a terminal in your desktop session.");

  mkdirSync(dirname(plistPath), { recursive: true });
  mkdirSync(dirname(logPath), { recursive: true });
  const staged = `${plistPath}.new`;
  writeFileSync(staged, plist({ launcher, port, root, logPath, env: serviceEnvironment() }), { mode: 0o644 });
  const lint = spawnSync("plutil", ["-lint", staged], { encoding: "utf8" });
  if (lint.status !== 0) {
    rmSync(staged, { force: true });
    fail(`The generated plist is invalid: ${lint.stdout}${lint.stderr}`);
  }
  const previous = existsSync(plistPath) ? readFileSync(plistPath, "utf8") : undefined;
  if (loaded()) {
    launchctl("bootout", target());
    if (!(await waitFor(() => !loaded(), 10_000))) fail("The running service did not stop; try again.");
  }
  renameSync(staged, plistPath);
  launchctl("enable", target());
  const boot = launchctl("bootstrap", domain(), plistPath);
  if (boot.status !== 0) {
    if (previous) {
      writeFileSync(plistPath, previous);
      launchctl("bootstrap", domain(), plistPath);
    } else {
      rmSync(plistPath, { force: true });
    }
    fail(`launchd refused the service: ${boot.stderr.trim() || boot.stdout.trim()}${previous ? " The previous version was restored." : ""}`);
  }
  if (!(await waitFor(async () => (await get(port, "/health", 1_000)).role === "service", 15_000))) {
    fail(`The service did not start answering on 127.0.0.1:${port}. See ${logPath} and \`npm run quota-service -- status\`.`);
  }
  console.log(`Installed the quota service (${plistPath}).`);
  await report(port);
  urlHint(port);
}

async function status() {
  if (!existsSync(plistPath)) return console.log("The quota service is not installed.");
  const port = installedPort() ?? DEFAULT_SERVICE_PORT;
  const print = launchctl("print", target());
  if (print.status !== 0) {
    console.log(`Installed (${plistPath}) but not loaded; run \`npm run quota-service -- install\` again.`);
  } else {
    const facts = new Map();
    for (const line of print.stdout.split("\n").map((text) => text.trim())) {
      const match = /^(state|pid|last exit code|program) = (.*)$/.exec(line);
      if (match && !facts.has(match[1])) facts.set(match[1], match[2]);
    }
    console.log(`Loaded: ${[...facts].map(([key, value]) => `${key} = ${value}`).join("; ")}.`);
  }
  const program = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]+)<\/string>/.exec(readFileSync(plistPath, "utf8"))?.[1];
  if (program && program !== xml(launcher)) console.log(`Note: the service runs another clone's launcher: ${program}.`);
  await report(port);
  console.log(`Log: ${logPath}`);
}

async function restart() {
  if (!loaded()) fail("The quota service is not loaded; run `npm run quota-service -- install`.");
  launchctl("kickstart", "-k", target());
  const port = installedPort() ?? DEFAULT_SERVICE_PORT;
  if (!(await waitFor(async () => (await get(port, "/health", 1_000)).role === "service", 15_000))) {
    fail(`The service did not answer after restarting. See ${logPath}.`);
  }
  console.log("Restarted the quota service.");
  await report(port);
}

async function uninstall() {
  const port = installedPort();
  if (loaded()) {
    const out = launchctl("bootout", target());
    if (!(await waitFor(() => !loaded(), 10_000))) fail(`The service did not stop: ${out.stderr.trim()}`);
  }
  if (existsSync(plistPath)) {
    if (!readFileSync(plistPath, "utf8").includes(string(LABEL))) fail(`${plistPath} is not this service's plist; left in place.`);
    rmSync(plistPath);
  }
  rmSync(logPath, { force: true });
  console.log("Removed the quota service, its plist and its log.");
  console.log(`In T3 Code, remove the HTTP source${port ? ` on port ${port}` : ""}, or point it back at the adapters' port (41487).`);
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { port: { type: "string" } } });
  const [command] = positionals;
  if (process.platform !== "darwin") fail("The quota service is only supported on macOS.");
  if (command === "install") {
    const port = Number(values.port ?? DEFAULT_SERVICE_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`Invalid port ${values.port}.`);
    return install(port);
  }
  if (command === "status") return status();
  if (command === "restart") return restart();
  if (command === "uninstall") return uninstall();
  fail("Usage: npm run quota-service -- install [--port <port>] | status | restart | uninstall");
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) await main();
