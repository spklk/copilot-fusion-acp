import assert from "node:assert/strict";
import { test } from "node:test";
import { serviceClient } from "./quota-service.mjs";
import { LABEL, plist, serviceEnvironment } from "./scripts/quota-service.mjs";

const snapshots = {
  premium_interactions: { isUnlimitedEntitlement: false, entitlementRequests: 100, usedRequests: 10, remainingPercentage: 90 },
};

function fakeClient({ fail = false, stopHangs = false } = {}) {
  const calls = { start: 0, stop: 0, forceStop: 0 };
  return {
    calls,
    start: async () => void calls.start++,
    stop: () => {
      calls.stop++;
      return stopHangs ? new Promise(() => {}) : Promise.resolve();
    },
    forceStop: async () => void calls.forceStop++,
    rpc: {
      account: {
        getQuota: async () => {
          if (fail) throw new Error("offline");
          return { quotaSnapshots: snapshots };
        },
        getCurrentAuth: async () => ({ authInfo: { copilotUser: { copilot_plan: "business" } } }),
      },
    },
  };
}

const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("the plist runs the launcher while it exists, in the GUI session, with only the given environment", () => {
  const text = plist({
    launcher: "/repo & co/bin/quota-service", port: 41486, root: "/repo & co", logPath: "/logs/q.log",
    env: { PATH: "/opt/homebrew/bin:/usr/bin", COPILOT_HOME: "/home/<me>" },
  });
  assert.match(text, new RegExp(`<key>Label</key>\\s*<string>${LABEL.replace(/\./g, "\\.")}</string>`));
  assert.match(text, /<key>ProgramArguments<\/key>\s*<array>\s*<string>\/repo &amp; co\/bin\/quota-service<\/string>\s*<string>--port<\/string>\s*<string>41486<\/string>/);
  assert.match(text, /<key>PathState<\/key>\s*<dict>\s*<key>\/repo &amp; co\/bin\/quota-service<\/key>\s*<true\/>/);
  assert.match(text, /<key>LimitLoadToSessionType<\/key>\s*<string>Aqua<\/string>/);
  assert.match(text, /<key>ThrottleInterval<\/key>\s*<integer>30<\/integer>/);
  assert.match(text, /<key>COPILOT_HOME<\/key>\s*<string>\/home\/&lt;me&gt;<\/string>/);
  assert.doesNotMatch(text, /RunAtLoad/);
});

test("the service's PATH holds the found tools' directories, not their versioned targets, and keeps only set overrides", () => {
  const found = { node: "/opt/homebrew/bin/node", copilot: "/opt/tools/bin/copilot" };
  const env = serviceEnvironment({ PATH: "/x", COPILOT_FUSION_CLI: "/cli/copilot", SECRET_TOKEN: "no" }, (name) => found[name]);
  const path = env.PATH.split(":");
  assert.deepEqual(path.slice(0, 2), ["/opt/homebrew/bin", "/opt/tools/bin"]);
  assert.ok(path.includes("/usr/bin"));
  assert.equal(new Set(path).size, path.length);
  assert.deepEqual(Object.keys(env).sort(), ["COPILOT_FUSION_CLI", "PATH"]);
});

test("one client serves the reads and stops after a quiet spell", async () => {
  const clients = [];
  const service = serviceClient({ create: () => (clients.push(fakeClient()), clients.at(-1)), idleMs: 30 });
  assert.equal((await service.read()).label, "Copilot Business · 10 / 100 premium requests used");
  await service.read();
  assert.equal(clients.length, 1);
  assert.equal(clients[0].calls.stop, 0);
  await settle(60);
  assert.equal(clients[0].calls.stop, 1);
  await service.read();
  assert.equal(clients.length, 2);
  await service.stop();
});

test("a failed client is dropped, and a client whose stop hangs is forced", async () => {
  const clients = [fakeClient({ fail: true }), fakeClient({ stopHangs: true })];
  let next = 0;
  const service = serviceClient({ create: () => clients[next++], stopMs: 20 });
  await assert.rejects(service.read(), /offline/);
  assert.equal(clients[0].calls.forceStop, 1);
  await service.read();
  await service.stop();
  assert.equal(clients[1].calls.stop, 1);
  assert.equal(clients[1].calls.forceStop, 1);
});
