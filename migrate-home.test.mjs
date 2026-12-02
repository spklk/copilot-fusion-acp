import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { copilotHome, legacyHome } from "./copilot-setup.mjs";

const here = import.meta.dirname;

test("the adapter's Copilot home is ~/.copilot, not the clone's old folder", () => {
  const saved = process.env.COPILOT_HOME;
  delete process.env.COPILOT_HOME;
  try {
    assert.equal(copilotHome(), join(homedir(), ".copilot"));
    assert.notEqual(copilotHome(), legacyHome.replace(/\/$/, ""));
  } finally {
    if (saved !== undefined) process.env.COPILOT_HOME = saved;
  }
});

test("migrate-home copies absent sessions, keeps existing ones and skips locks and live sessions", (t) => {
  const root = mkdtempSync(join(tmpdir(), "fusion-migrate-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const clone = join(root, "clone");
  mkdirSync(join(clone, "scripts"), { recursive: true });
  for (const name of readdirSync(here).filter((n) => n.endsWith(".mjs") && !n.endsWith(".test.mjs"))) {
    cpSync(join(here, name), join(clone, name));
  }
  cpSync(join(here, "scripts", "migrate-home.mjs"), join(clone, "scripts", "migrate-home.mjs"));
  cpSync(join(here, "package.json"), join(clone, "package.json"));
  symlinkSync(join(here, "node_modules"), join(clone, "node_modules"));

  const old = join(clone, ".copilot-home", "session-state");
  const session = (id, files) => {
    mkdirSync(join(old, id), { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(old, id, name), text);
  };
  session("fresh", { "session.db": "db", "session.db-wal": "wal", "inuse.999999.lock": "999999", ".workspace-fork.lock": "" });
  symlinkSync("/nonexistent/target", join(old, "fresh", "broken-link"));
  session("live", { "session.db": "db", [`inuse.${process.pid}.lock`]: String(process.pid) });
  session("taken", { "session.db": "old" });
  const home = join(root, "home");
  mkdirSync(join(home, "session-state", "taken"), { recursive: true });
  writeFileSync(join(home, "session-state", "taken", "session.db"), "new");
  mkdirSync(join(clone, ".copilot-home", "fusion-acp-models"), { recursive: true });
  writeFileSync(join(clone, ".copilot-home", "fusion-acp-models", "s1"), "gpt");

  const run = () => execFileSync(process.execPath, [join(clone, "scripts", "migrate-home.mjs")], {
    env: { ...process.env, COPILOT_HOME: home }, encoding: "utf8",
  });
  const out = run();
  assert.match(out, /Copied 1 sessions/);
  assert.match(out, /1 sessions were skipped/);
  const fresh = join(home, "session-state", "fresh");
  assert.deepEqual(readdirSync(fresh).sort(), [".migrated-from-adapter-home", "broken-link", "session.db", "session.db-wal"]);
  assert.equal(existsSync(join(home, "session-state", "live")), false);
  assert.equal(readFileSync(join(home, "session-state", "taken", "session.db"), "utf8"), "new");
  assert.equal(readFileSync(join(clone, ".state", "model-selections", "s1"), "utf8"), "gpt");

  writeFileSync(join(old, "fresh", "session.db"), "db2"); // the old copy moved on; the new copy is untouched
  assert.match(run(), /refreshed 1/);
  assert.equal(readFileSync(join(fresh, "session.db"), "utf8"), "db2");
  const [backup] = readdirSync(join(home, "session-state.replaced"));
  assert.equal(readFileSync(join(home, "session-state.replaced", backup, "session.db"), "utf8"), "db"); // kept, not deleted
  writeFileSync(join(old, "fresh", "session.db"), "db2b");
  for (const open of [fresh, join(home, "session-state", "taken")]) {
    // the copy, or any other session in the new home, is open in a running CLI: the copy is left alone
    const lock = join(open, `inuse.${process.pid}.lock`);
    writeFileSync(lock, String(process.pid));
    assert.match(run(), /2 sessions were skipped/);
    assert.equal(readFileSync(join(fresh, "session.db"), "utf8"), "db2");
    rmSync(lock);
  }
  writeFileSync(join(fresh, "session.db"), "resumed"); // the new copy was written to: never replaced again
  writeFileSync(join(old, "fresh", "session.db"), "db3");
  assert.match(run(), /2 already there were left alone/); // it and "taken"
  assert.equal(readFileSync(join(fresh, "session.db"), "utf8"), "resumed");
});
