import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { apply, patchFlavor, readArchive, restore } from "./scripts/t3-steering.mjs";

const sha = (data) => createHash("sha256").update(data).digest("hex");
const pure = "/* @__PURE__ */ ";
const flavor = `#!/usr/bin/env node\n\nconst a=${pure}Object(1),b=${pure}Object(2),c=${pure}Object(3),d=${pure}Object(4);` +
  "export const flavor=(u,K)=>({capabilities:u?{...K,turns:{...K.turns,supportsSteeringByInterruptRestart:!1}}:K,customModels:[]});\n" +
  "//# sourceMappingURL=adapter-X.mjs.map";

// The Electron archive layout: a size pickle, a header pickle holding JSON, then the files' data.
function archive(files) {
  const header = { files: {} };
  const data = [];
  let offset = 0;
  for (const [file, text] of Object.entries(files)) {
    const content = Buffer.from(text);
    const parts = file.split("/");
    let dir = header;
    for (const part of parts.slice(0, -1)) dir = (dir.files[part] ??= { files: {} });
    dir.files[parts.at(-1)] = {
      size: content.length, offset: String(offset),
      integrity: { algorithm: "SHA256", hash: sha(content), blockSize: 4194304, blocks: [sha(content)] },
    };
    offset += content.length;
    data.push(content);
  }
  const json = Buffer.from(JSON.stringify(header));
  const pickle = Buffer.alloc(8 + Math.ceil(json.length / 4) * 4);
  pickle.writeUInt32LE(pickle.length - 4, 0);
  pickle.writeUInt32LE(json.length, 4);
  json.copy(pickle, 8);
  const size = Buffer.alloc(8);
  size.writeUInt32LE(4, 0);
  size.writeUInt32LE(pickle.length, 4);
  return Buffer.concat([size, pickle, ...data]);
}

test("the T3 patch keeps the bundle's size and steers only for an agent that offers it", async () => {
  const patched = patchFlavor(flavor);
  assert.equal(Buffer.byteLength(patched), Buffer.byteLength(flavor));
  const { flavor: make } = await import(`data:text/javascript,${encodeURIComponent(patched)}`);
  const steers = make(true, { turns: {} }).steersWithPrompt;
  assert.equal(steers({ agentCapabilities: { _meta: { "copilot-fusion-acp": { steering: true } } } }), true);
  assert.equal(steers({ agentCapabilities: {} }), false);
  assert.throws(() => patchFlavor(flavor.replace("!1}}", "!0}}")), /needs a new patch/);
});

test("the T3 patch applies to app.asar and restores the original file", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "t3-steering-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const asar = join(dir, "app.asar");
  const state = join(dir, "state");
  writeFileSync(asar, archive({
    "package.json": JSON.stringify({ version: "1.2.3" }),
    "apps/server/dist/other.mjs": "export const other = 1;",
    "apps/server/dist/adapter-X.mjs": flavor,
  }));
  const original = readFileSync(asar);
  assert.match(apply({ asar, state }), /Patched T3 Code 1\.2\.3/);
  const patched = readArchive(asar);
  assert.equal(patched.patched, true);
  assert.equal(patched.node.integrity.hash, sha(patched.content));
  assert.match(apply({ asar, state }), /already/);
  assert.match(restore({ asar, state }), /Restored/);
  assert.deepEqual(readFileSync(asar), original);
});
