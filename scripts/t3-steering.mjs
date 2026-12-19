#!/usr/bin/env node
// Lets T3 Code steer this adapter's turns by patching T3's app.asar in place.
// T3 turns steering off for the providers it treats as Copilot; the patch lets an agent that
// advertises `_meta["copilot-fusion-acp"].steering` in its initialize response turn it back on.
// A T3 Code update replaces app.asar, which removes the patch: run apply again after each update.
// Usage: npm run t3-steering -- status | dry-run | apply | restore
// T3_APP may name the T3 Code app or its app.asar.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DIST = "apps/server/dist";
const stateRoot = fileURLToPath(new URL("../.state/t3-steering/", import.meta.url));

// T3's ACP registry driver gives Copilot agents their own turn capabilities; the flavor object that
// holds them is where T3 looks for `steersWithPrompt`.
const ANCHOR = /capabilities:([\w$]+)\?\{\.\.\.([\w$]+),turns:\{\.\.\.\2\.turns,supportsSteeringByInterruptRestart:!1\}\}:\2,/;
export const PATCH = 'steersWithPrompt:e=>e.agentCapabilities?._meta?.["copilot-fusion-acp"]?.steering===!0,';
// Comments that change nothing at run time make room, so the file keeps its size in the archive.
const SOURCE_MAP = /\n*\/\/# sourceMappingURL=\S+\s*$/;
const PURE = "/* @__PURE__ */ ";

export function patchFlavor(text) {
  const hits = [...text.matchAll(new RegExp(ANCHOR, "g"))];
  if (hits.length !== 1) {
    throw new Error(`T3's Copilot turn capabilities matched ${hits.length} times, expected once; this T3 build needs a new patch.`);
  }
  const end = hits[0].index + hits[0][0].length;
  let out = (text.slice(0, end) + PATCH + text.slice(end)).replace(SOURCE_MAP, "");
  const size = Buffer.byteLength(text);
  while (Buffer.byteLength(out) > size && out.includes(PURE)) out = out.replace(PURE, "");
  const over = Buffer.byteLength(out) - size;
  if (over > 0) throw new Error(`The patch needs ${over} more bytes than T3's bundle can spare.`);
  return out + " ".repeat(-over);
}

function installRoots() {
  if (process.platform === "darwin") return ["/Applications", path.join(os.homedir(), "Applications")];
  if (process.platform === "win32") {
    return [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs"), process.env.ProgramFiles].filter(Boolean);
  }
  return ["/opt", path.join(os.homedir(), "Applications"), path.join(os.homedir(), ".local/opt")];
}

const asarIn = (app) => (app.endsWith(".asar") ? app
  : path.join(app, process.platform === "darwin" ? "Contents/Resources/app.asar" : "resources/app.asar"));

// The Nightly build comes first when both are installed.
export function findAsar(env = process.env) {
  if (env.T3_APP) return asarIn(env.T3_APP);
  const found = installRoots().flatMap((root) => {
    try {
      return fs.readdirSync(root).filter((name) => /t3[ -]?code/i.test(name)).map((name) => asarIn(path.join(root, name)));
    } catch {
      return [];
    }
  }).filter((asar) => fs.existsSync(asar));
  found.sort((a, b) => Number(/nightly/i.test(b)) - Number(/nightly/i.test(a)));
  if (!found.length) throw new Error("T3 Code was not found; set T3_APP to the app or its app.asar.");
  return found[0];
}

function readHeader(fd) {
  const size = Buffer.alloc(8);
  fs.readSync(fd, size, 0, 8, 0);
  const pickle = Buffer.alloc(size.readUInt32LE(4));
  fs.readSync(fd, pickle, 0, pickle.length, 8);
  const jsonLength = pickle.readUInt32LE(4);
  const json = pickle.subarray(8, 8 + jsonLength).toString("utf8");
  const header = JSON.parse(json);
  if (JSON.stringify(header) !== json) throw new Error("Unexpected app.asar header encoding.");
  return { header, jsonLength, dataStart: 8 + pickle.length };
}

const readEntry = (fd, dataStart, node) => {
  const content = Buffer.alloc(node.size);
  fs.readSync(fd, content, 0, node.size, dataStart + Number(node.offset));
  return content;
};

// Finds the file of T3's ACP registry driver, patched or not.
export function readArchive(asar) {
  const fd = fs.openSync(asar, "r");
  try {
    const { header, jsonLength, dataStart } = readHeader(fd);
    const version = JSON.parse(readEntry(fd, dataStart, header.files["package.json"]).toString("utf8")).version;
    const dist = DIST.split("/").reduce((dir, part) => dir?.files?.[part], header);
    if (!dist) throw new Error(`${DIST} was not found in ${asar}.`);
    for (const [name, node] of Object.entries(dist.files)) {
      if (!name.endsWith(".mjs") || node.unpacked || node.size === undefined) continue;
      const content = readEntry(fd, dataStart, node);
      const text = content.toString("utf8");
      if (!text.includes("supportsSteeringByInterruptRestart:!1}}")) continue;
      return { header, jsonLength, dataStart, version, name, node, content, patched: text.includes(PATCH) };
    }
    throw new Error(`T3's ACP registry driver was not found in ${asar}; this T3 build needs a new patch.`);
  } finally {
    fs.closeSync(fd);
  }
}

function integrityFor(content, blockSize) {
  const sha = (data) => createHash("sha256").update(data).digest("hex");
  const blocks = [];
  for (let i = 0; i < content.length; i += blockSize) blocks.push(sha(content.subarray(i, i + blockSize)));
  return { hash: sha(content), blocks };
}

// Writes a copy and renames it over app.asar, so a failed write leaves T3 as it was.
function writeEntry(asar, archive, content) {
  const { header, jsonLength, dataStart, node } = archive;
  if (content.length !== node.size) throw new Error("The new file has a different size; nothing was written.");
  if (node.integrity) Object.assign(node.integrity, integrityFor(content, node.integrity.blockSize));
  const json = Buffer.from(JSON.stringify(header), "utf8");
  if (json.length !== jsonLength) throw new Error("The app.asar header changed size; nothing was written.");
  const tmp = `${asar}.t3-steering-tmp`;
  fs.copyFileSync(asar, tmp, fs.constants.COPYFILE_FICLONE);
  try {
    const fd = fs.openSync(tmp, "r+");
    try {
      fs.writeSync(fd, json, 0, json.length, 16);
      fs.writeSync(fd, content, 0, content.length, dataStart + Number(node.offset));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (!readArchive(tmp).content.equals(content)) throw new Error("The written app.asar did not read back; nothing was changed.");
    fs.renameSync(tmp, asar);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

const backupOf = (archive, state) => path.join(state, `${archive.version}-${archive.name}`);

export function apply({ asar, state = stateRoot, dryRun = false }) {
  const archive = readArchive(asar);
  if (archive.patched) return `T3 Code ${archive.version} already lets this adapter steer.`;
  const patched = Buffer.from(patchFlavor(archive.content.toString("utf8")), "utf8");
  if (dryRun) return `Would patch ${archive.name} in T3 Code ${archive.version} (${asar}).`;
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(backupOf(archive, state), archive.content);
  writeEntry(asar, archive, patched);
  return `Patched T3 Code ${archive.version}. Restart T3 Code to steer this adapter's turns.`;
}

export function restore({ asar, state = stateRoot }) {
  const archive = readArchive(asar);
  if (!archive.patched) return `T3 Code ${archive.version} is not patched.`;
  const backup = backupOf(archive, state);
  if (!fs.existsSync(backup)) throw new Error(`No saved original at ${backup}; reinstall T3 Code to undo the patch.`);
  writeEntry(asar, archive, fs.readFileSync(backup));
  return `Restored T3 Code ${archive.version}. Restart T3 Code to use it.`;
}

export function status({ asar }) {
  const archive = readArchive(asar);
  return `T3 Code ${archive.version} (${asar}): ${archive.patched ? "patched, steering on" : "not patched, steering off"}.`;
}

async function main() {
  const command = process.argv[2] ?? "status";
  const run = { status, "dry-run": (options) => apply({ ...options, dryRun: true }), apply, restore }[command];
  if (!run) {
    console.error("Usage: npm run t3-steering -- status | dry-run | apply | restore");
    process.exit(2);
  }
  try {
    console.log(run({ asar: findAsar() }));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

if (process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url) await main();
