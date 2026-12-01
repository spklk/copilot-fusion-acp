#!/usr/bin/env node
import { realpathSync, statSync, truncateSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { copilotClient, extendPath, useLegacyHome } from "./copilot-setup.mjs";
import { quotaReader, readCopilotAccount, startQuotaServer } from "./quota-server.mjs";

// The quota service: the quota endpoint as a process of its own, run by launchd (see
// scripts/quota-service.mjs), so T3 Code can read Copilot's quota while no adapter runs. It uses
// its own port, so it never competes with the adapters for theirs.

export const DEFAULT_SERVICE_PORT = 41486;
const IDLE_MS = 15 * 60_000;
const STOP_MS = 10_000;
const MAX_LOG_BYTES = 1_000_000;

// One Copilot client serves the reads while T3 polls; it stops after a quiet spell, so no Copilot
// CLI runs while T3 does not ask. A failed or hung client is dropped and the next read starts a
// new one. Each client start writes a Copilot log file, so clients are not started per read.
export function serviceClient({ create, idleMs = IDLE_MS, stopMs = STOP_MS, log = () => {} }) {
  let client;
  let idle;
  const drop = (force) => {
    const current = client;
    client = undefined;
    clearTimeout(idle);
    if (!current) return Promise.resolve();
    const forced = () => current.forceStop().catch((error) => log(`Could not stop the Copilot client: ${error?.message ?? error}`));
    if (force) return forced();
    let timer;
    const late = new Promise((resolve) => {
      timer = setTimeout(resolve, stopMs, "late");
    });
    return Promise.race([current.stop().catch(() => "failed"), late]).then((outcome) => {
      clearTimeout(timer);
      return outcome === "late" || outcome === "failed" ? forced() : undefined;
    });
  };
  return {
    read: async () => {
      client ??= create();
      const current = client;
      try {
        return await readCopilotAccount(current);
      } catch (error) {
        if (client === current) drop(true);
        throw error;
      } finally {
        if (client === current) {
          clearTimeout(idle);
          idle = setTimeout(() => drop(false), idleMs);
          idle.unref();
        }
      }
    },
    abandon: () => drop(true),
    stop: () => drop(false),
  };
}

function trimLog(path) {
  try {
    if (path && statSync(path).size > MAX_LOG_BYTES) truncateSync(path, 0);
  } catch {}
}

async function main() {
  const { values } = parseArgs({ options: { port: { type: "string" }, log: { type: "string" } } });
  const port = Number(values.port ?? DEFAULT_SERVICE_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid port ${values.port}.`);
  trimLog(values.log);
  extendPath();
  useLegacyHome();
  const log = (message) => console.error(`${new Date().toISOString()} ${message}`);
  const client = serviceClient({ create: copilotClient, log });
  const quota = startQuotaServer(quotaReader(client.read, { onTimeout: client.abandon }), { port, log, role: "service" });
  quota.server.ref();
  quota.server.once("listening", () => log(`Serving Copilot's quota on 127.0.0.1:${port}.`));
  const shutdown = async () => {
    await quota.close();
    await client.stop();
    process.exit(0);
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) await main();
