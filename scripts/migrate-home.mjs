#!/usr/bin/env node
// Copies sessions and model choices from an older install's `.copilot-home/` (inside the clone) to
// COPILOT_HOME (~/.copilot by default), so existing threads keep resuming once the adapter uses it.
// The old folder is left as it is, and nothing already in the new home is overwritten: each item is
// copied into a staging folder next to its destination and moved into place only if the destination
// is still absent. A session copied by an earlier run is replaced only when its copy is byte-for-byte
// what that run wrote and no session in the new home is open, so a session that has since resumed
// from the new home is never touched; run it again after the old adapter processes have stopped to
// pick up their last turns.
// Lock files (`inuse.<pid>.lock`/`.hold`, `.workspace-fork.lock`) belong to the CLI that made them and
// aren't copied; a session whose lock belongs to a live process is skipped until it stops.
// Afterwards one copied session is resumed, without a turn, from a scratch copy of the new home's
// session to show the copies load.
// Usage: npm run migrate-home [-- --dry-run] [-- --allow-running]
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync,
  lstatSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { configOptions } from "../adapter.mjs";
import { copilotClient, copilotHome, extendPath, legacyHome, samePath, selectionsDirectory } from "../copilot-setup.mjs";

const dryRun = process.argv.includes("--dry-run");
const allowRunning = process.argv.includes("--allow-running");
const home = copilotHome();
const MARKER = ".migrated-from-adapter-home";

if (!existsSync(legacyHome)) {
  console.log(`Nothing to migrate: ${legacyHome} does not exist.`);
  process.exit(0);
}
if (samePath(home, legacyHome.replace(/\/$/, ""))) {
  console.error("COPILOT_HOME points at the old folder; unset it and run again.");
  process.exit(2);
}

// Adapter processes from this clone that are still running may be writing to the old folder.
const clone = join(legacyHome, "..");
const running = (() => {
  try {
    return execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" }).split("\n")
      .filter((line) => line.includes(join(clone, "agent.mjs")) || line.includes(`${join(clone, "bin")}/../agent.mjs`))
      .map((line) => line.trim().split(/\s+/)[0]);
  } catch {
    return [];
  }
})();
if (running.length && !allowRunning && !dryRun) {
  console.error(`${running.length} adapter process(es) from this clone are running (pids ${running.join(", ")}); a session ` +
    "open in one may still be written. Quit T3 Code (or restart the provider) and run again, or pass --allow-running " +
    "and run again later: a copy nobody has written to since is refreshed then.");
  process.exit(2);
}

const LOCK_FILE = /^(inuse\.\d+\.(lock|hold)|\.workspace-fork\.lock)$/;
const skipped = (path) => LOCK_FILE.test(basename(path));

// The pids in a session's `inuse.<pid>.lock` files that are still running.
function liveHolders(dir) {
  return readdirSync(dir).map((name) => /^inuse\.(\d+)\.lock$/.exec(name)?.[1]).filter(Boolean).filter((pid) => {
    try {
      process.kill(Number(pid), 0);
      return true;
    } catch (error) {
      return error.code === "EPERM";
    }
  });
}

// A fingerprint of every file under a folder except the marker: relative path, size and content hash.
function fingerprint(path) {
  const hash = createHash("sha256");
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      if (name === MARKER || skipped(name)) continue;
      const full = join(dir, name);
      const stat = lstatSync(full); // a symlink, even a broken one, is hashed as its target path
      if (stat.isDirectory()) walk(full);
      else if (stat.isSymbolicLink()) hash.update(`${relative(path, full)}\0link\0${readlinkSync(full)}\0`);
      else hash.update(`${relative(path, full)}\0${stat.size}\0`).update(readFileSync(full)).update("\0");
    }
  };
  walk(path);
  return hash.digest("hex");
}

// Whether no session in the new home is open in a running CLI. The CLI's in-use lock can't be held
// from here, so a copy is only replaced while nothing uses the new home at all; a CLI that opens it
// in the moment between this check and the two renames is the remaining (narrow) race.
function quiescent() {
  const dir = join(home, "session-state");
  return readdirSync(dir).every((id) => {
    try {
      return !lstatSync(join(dir, id)).isDirectory() || !liveHolders(join(dir, id)).length;
    } catch (error) {
      if (error.code === "ENOENT") return true; // removed meanwhile
      throw error; // a session that can't be read may be open: stop rather than guess
    }
  });
}

// Copy into a staging folder beside the destination, then move it into place. `replace` is checked
// again just before the move, so a write between the first check and the move still wins. A replaced
// copy is moved to a backup folder, never deleted, and is moved back if the new copy can't be put in
// its place.
const backups = [];
function publish(from, to, replace) {
  const staging = `${to}.migrating-${randomUUID()}`;
  cpSync(from, staging, {
    recursive: true, preserveTimestamps: true, errorOnExist: true, force: false, verbatimSymlinks: true,
    filter: (path) => !skipped(path) && !(basename(path) === MARKER && dirname(path) === from),
  });
  writeFileSync(join(staging, MARKER), `${fingerprint(staging)}\n`, { flag: "wx" });
  if (!existsSync(to)) {
    renameSync(staging, to); // fails if another writer created a non-empty folder meanwhile
    return true;
  }
  const backup = join(home, "session-state.replaced", `${basename(to)}-${randomUUID()}`);
  mkdirSync(dirname(backup), { recursive: true }); // ready before the last check, to keep the gap to the rename short
  if (!replace?.()) {
    rmSync(staging, { recursive: true, force: true });
    return false;
  }
  renameSync(to, backup);
  try {
    renameSync(staging, to);
  } catch (error) {
    try {
      renameSync(backup, to);
    } catch {
      throw new Error(`${to} was moved to ${backup} and its replacement couldn't be put in its place (${error.message}); ` +
        `move ${backup} back to ${to}. The new copy is in ${staging}.`);
    }
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  backups.push(backup);
  return true;
}

const counts = { copied: 0, refreshed: 0, kept: 0, unchanged: 0, busy: 0 };
const migratedIds = []; // copied or refreshed: the resume check samples from these
const sessions = join(legacyHome, "session-state");
if (!dryRun) mkdirSync(join(home, "session-state"), { recursive: true });
for (const id of existsSync(sessions) ? readdirSync(sessions) : []) {
  if (id.startsWith(".")) continue; // operation locks belong to the running CLI
  const from = join(sessions, id);
  const to = join(home, "session-state", id);
  if (!lstatSync(from).isDirectory()) continue;
  if (liveHolders(from).length) {
    counts.busy++; // still open in a running CLI; its last writes would be missed
    continue;
  }
  const marker = join(to, MARKER);
  if (!existsSync(to)) {
    if (!dryRun && !publish(from, to)) continue;
    counts.copied++;
    migratedIds.push(id);
    continue;
  }
  // Refresh only a copy that is still exactly what an earlier run wrote, and only if the old
  // folder has changed since.
  const written = existsSync(marker) ? readFileSync(marker, "utf8").trim() : null;
  if (!written || fingerprint(to) !== written) {
    counts.kept++;
    continue;
  }
  if (fingerprint(from) === written) {
    counts.unchanged++;
    continue;
  }
  if (!dryRun && !quiescent()) {
    counts.busy++; // a session in the new home is open, so its copy is left as it is until nothing is
    continue;
  }
  if (!dryRun && !publish(from, to, () => fingerprint(to) === written && quiescent())) {
    counts.kept++;
    continue;
  }
  counts.refreshed++;
  migratedIds.push(id);
}

let selections = 0;
const models = join(legacyHome, "fusion-acp-models");
if (!dryRun) mkdirSync(selectionsDirectory, { recursive: true, mode: 0o700 });
for (const name of existsSync(models) ? readdirSync(models) : []) {
  const to = join(selectionsDirectory, name);
  if (existsSync(to)) continue;
  if (!dryRun) {
    try {
      copyFileSync(join(models, name), to, constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code === "EEXIST") continue;
      throw error;
    }
  }
  selections++;
}

const verb = dryRun ? "Would copy" : "Copied";
console.log(`${verb} ${counts.copied} sessions and ${dryRun ? "refresh" : "refreshed"} ${counts.refreshed} into ` +
  `${join(home, "session-state")}; ${counts.kept} already there were left alone and ${counts.unchanged} copies were current. ` +
  (counts.busy ? `${counts.busy} sessions were skipped because a running process has them, or a session in the new ` +
    "home, open; run this again once no Copilot session is open. " : "") +
  `${verb} ${selections} model choices into ${selectionsDirectory}.` +
  (backups.length ? ` The ${backups.length} copies that were refreshed were moved to ${dirname(backups[0])}; delete them once the threads resume.` : ""));

// Resume one copied or refreshed session from a scratch home holding only that session, so the check
// doesn't add events to the real copy.
const sample = [...migratedIds].reverse().find((id) => existsSync(join(home, "session-state", id, "events.jsonl")));
if (!dryRun && sample) {
  const scratch = mkdtempSync(join(tmpdir(), "fusion-migrate-check-"));
  const saved = process.env.COPILOT_HOME;
  try {
    cpSync(join(home, "session-state", sample), join(scratch, "session-state", sample), { recursive: true });
    process.env.COPILOT_HOME = scratch;
    extendPath();
    const client = copilotClient();
    try {
      await client.start();
      const session = await client.resumeSession(sample, {
        ...configOptions(true),
        permissions: { mode: "manual", onRequest: async () => ({ kind: "reject" }) },
      });
      const events = await session.getEvents();
      await session.disconnect?.();
      if (!events.some((e) => e.type === "user.message")) throw new Error("it resumed without its messages");
      console.log(`A migrated session (${sample}) resumes with its ${events.length} events.`);
    } finally {
      await client.stop().catch(() => {});
    }
  } catch (error) {
    console.error(`A migrated session (${sample}) did not resume: ${error.message}`);
    process.exitCode = 1;
  } finally {
    if (saved === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = saved;
    rmSync(scratch, { recursive: true, force: true });
  }
}
if (running.length) console.log(`${running.length} old adapter process(es) are still running; run this again after they stop.`);
console.log(`${legacyHome} is unchanged; delete it once threads resume from the new home.`);
process.exit(process.exitCode ?? 0);
