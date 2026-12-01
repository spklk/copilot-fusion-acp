import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { test } from "node:test";
import { quotaAccount, quotaPort, quotaReader, quotaResponse, readCopilotAccount, servesQuota, startQuotaServer } from "./quota-server.mjs";

// Shapes from a live `account.getQuota` and `account.getCurrentAuth` (SDK 2.0.4).
const snapshots = {
  chat: { isUnlimitedEntitlement: true, entitlementRequests: 0, remainingPercentage: 100, resetDate: "2026-12-01T13:54:30.782Z" },
  premium_interactions: { isUnlimitedEntitlement: false, entitlementRequests: 113000, usedRequests: 3955, remainingPercentage: 96.5, resetDate: "2026-12-01T13:54:30.782Z", tokenBasedBilling: true },
};
const user = { copilot_plan: "enterprise", quota_reset_date_utc: "2027-01-01T00:00:00.000Z" };
const auth = { authInfo: { copilotUser: user } };

function fakeSdk({ quota = { quotaSnapshots: snapshots }, currentAuth = auth } = {}) {
  const calls = { start: 0, getQuota: 0 };
  return {
    calls,
    start: async () => void calls.start++,
    rpc: {
      account: {
        getQuota: async () => {
          calls.getQuota++;
          if (quota instanceof Error) throw quota;
          return quota;
        },
        getCurrentAuth: async () => {
          if (currentAuth instanceof Error) throw currentAuth;
          return currentAuth;
        },
      },
    },
  };
}

function get(port, path, host = `127.0.0.1:${port}`) {
  return new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port, path, headers: { host } }, (response) => {
      let body = "";
      response.on("data", (chunk) => (body += chunk));
      response.on("end", () => resolve({ status: response.statusCode, role: response.headers["x-copilot-fusion-quota"], body: JSON.parse(body) }));
    }).on("error", reject).end();
  });
}

const reader = (sdk, options) => quotaReader(() => readCopilotAccount(sdk), options);

async function serve(t, sdk, options = {}) {
  const quota = startQuotaServer(reader(sdk), { port: 0, ...options });
  t.after(() => quota.close());
  await once(quota.server, "listening");
  return quota;
}

test("limited quotas become monthly windows that reset on the user's reset date", () => {
  assert.deepEqual(quotaAccount(snapshots, user), {
    label: "Copilot Enterprise · 3,955 / 113,000 credits used",
    windows: [{ id: "premium_interactions", kind: "monthly", label: "Credits", usedPercent: 3.5, resetsAt: "2027-01-01T00:00:00.000Z" }],
  });
});

test("request-based premium quotas keep their name, and an unknown plan is plain Copilot", () => {
  const premium = { isUnlimitedEntitlement: false, entitlementRequests: 300, usedRequests: 10.4, remainingPercentage: 96.5 };
  const account = quotaAccount({ premium_interactions: premium });
  assert.equal(account.label, "Copilot · 10 / 300 premium requests used");
  assert.equal(account.windows[0].label, "Premium requests");
  assert.equal("resetsAt" in account.windows[0], false);
  assert.equal(quotaAccount({ chat: snapshots.chat }, user).label, "Copilot Enterprise");
});

test("used percent is rounded and stays within 0 and 100, and a quota without a percentage is skipped", () => {
  const { windows } = quotaAccount({
    over: { isUnlimitedEntitlement: false, entitlementRequests: 10, remainingPercentage: -20 },
    rounded: { isUnlimitedEntitlement: false, entitlementRequests: 10, remainingPercentage: 96.4 },
    unknown: { isUnlimitedEntitlement: false, entitlementRequests: 10 },
  });
  assert.deepEqual(windows, [
    { id: "over", kind: "monthly", label: "over", usedPercent: 100 },
    { id: "rounded", kind: "monthly", label: "rounded", usedPercent: 3.6 },
  ]);
});

test("the account names the provider instance only when one is given", () => {
  const account = quotaAccount(snapshots, user);
  assert.equal(quotaResponse(account, "copilot_fusion").accounts[0].providerInstanceId, "copilot_fusion");
  assert.equal("providerInstanceId" in quotaResponse(account).accounts[0], false);
  assert.deepEqual(quotaResponse({ label: "Copilot", windows: [] }, "copilot_fusion"), { version: 1, accounts: [] });
});

test("the reader caches a reading for a minute, and a missing reset date leaves resetsAt out", async () => {
  let time = 0;
  const sdk = fakeSdk({ currentAuth: new Error("no auth") });
  const read = reader(sdk, { now: () => time });
  const [first, second] = await Promise.all([read(), read()]);
  assert.deepEqual(first, second);
  assert.equal("resetsAt" in first.windows[0], false);
  time = 59_999;
  await read();
  assert.equal(sdk.calls.getQuota, 1);
  time = 60_000;
  await read();
  assert.equal(sdk.calls.getQuota, 2);
});

test("a failed read serves the last good reading, and fails only without one", async () => {
  let time = 0;
  let fail = false;
  const sdk = fakeSdk();
  const getQuota = sdk.rpc.account.getQuota;
  sdk.rpc.account.getQuota = async () => {
    if (fail) throw new Error("offline");
    return getQuota();
  };
  const read = reader(sdk, { now: () => time });
  const good = await read();
  fail = true;
  time = 60_000;
  assert.deepEqual(await read(), good);
  await assert.rejects(reader(sdk)(), /offline/);
});

test("after a failure the reader waits a minute before asking again, and stops serving a stale reading after half an hour", async () => {
  let time = 0;
  let reads = 0;
  let fail = false;
  const read = quotaReader(async () => {
    reads++;
    if (fail) throw new Error("offline");
    return { label: "Copilot", windows: [] };
  }, { now: () => time });
  const good = await read();
  fail = true;
  time = 60_000;
  assert.deepEqual(await read(), good);
  time = 119_999;
  assert.deepEqual(await read(), good);
  assert.equal(reads, 2);
  assert.match(read.state().error, /offline/);
  time = 30 * 60_000;
  await assert.rejects(read(), /offline/);
  assert.equal(reads, 3);
});

test("a read that hangs is cut off, reported to the caller, and does not block the next one", async (t) => {
  // The cut-off timer is unref'd, and the hanging read holds nothing open; in the adapter and the
  // service, the ACP connection or the server keeps the process alive.
  const alive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(alive));
  let hang = true;
  let timedOut = 0;
  let time = 0;
  const read = quotaReader(() => (hang ? new Promise(() => {}) : Promise.resolve({ label: "Copilot", windows: [] })), {
    now: () => time, timeoutMs: 20, onTimeout: () => timedOut++,
  });
  await assert.rejects(read(), /did not answer/);
  assert.equal(timedOut, 1);
  hang = false;
  time = 60_000;
  assert.deepEqual(await read(), { label: "Copilot", windows: [] });
  assert.equal("error" in read.state(), false);
});

test("the server names its role, and its health check does not read Copilot", async (t) => {
  const sdk = fakeSdk();
  const { server } = await serve(t, sdk, { role: "service" });
  const { port } = server.address();
  const health = await get(port, "/health");
  assert.equal(health.status, 200);
  assert.equal(health.role, "service");
  assert.deepEqual(health.body, { role: "service" });
  assert.equal(sdk.calls.getQuota, 0);
  assert.equal((await get(port, "/quota")).role, "service");
  assert.ok((await get(port, "/health")).body.readAt);
});

test("T3's short-lived helper processes do not serve the quota; threads and other clients do", () => {
  for (const name of ["t3-code-provider-test", "t3-code-provider-probe", "t3-code-session-manager", "t3-code-provider-auth"]) {
    assert.equal(servesQuota({ name, version: "1" }), false);
  }
  assert.equal(servesQuota({ name: "t3-code", version: "1" }), true);
  assert.equal(servesQuota({ name: "zed" }), true);
  assert.equal(servesQuota(undefined), true);
});

test("the port defaults, can be turned off, and an invalid value turns the endpoint off", () => {
  const logged = [];
  assert.equal(quotaPort(undefined), 41487);
  assert.equal(quotaPort("5000"), 5000);
  assert.equal(quotaPort("off"), undefined);
  assert.equal(quotaPort("0"), undefined);
  assert.equal(quotaPort("70000", (message) => logged.push(message)), undefined);
  assert.equal(logged.length, 1);
});

test("the server answers T3's quota request for the named instance", async (t) => {
  const { server } = await serve(t, fakeSdk());
  const { port } = server.address();
  const { status, body } = await get(port, "/quota?instance=copilot_fusion");
  assert.equal(status, 200);
  assert.equal(body.version, 1);
  assert.equal(body.accounts[0].providerInstanceId, "copilot_fusion");
  assert.equal(body.accounts[0].label, "Copilot Enterprise · 3,955 / 113,000 credits used");
  assert.equal(body.accounts[0].windows[0].usedPercent, 3.5);
  assert.equal((await get(port, "/quota", `localhost:${port}`)).status, 200);
});

test("the server refuses other host names and paths, and reports a failed read", async (t) => {
  const logged = [];
  const { server } = await serve(t, fakeSdk({ quota: new Error("offline") }), { log: (message) => logged.push(message) });
  const { port } = server.address();
  assert.equal((await get(port, "/quota", `attacker.example:${port}`)).status, 403);
  assert.equal((await get(port, "/other")).status, 404);
  assert.equal((await get(port, "/quota")).status, 503);
  assert.match(logged[0], /offline/);
});

test("a second server waits for the port and takes over when the first closes", async (t) => {
  // The server and its retry timer are unref'd; in the adapter, the ACP connection keeps the
  // process alive while it waits.
  const alive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(alive));
  const first = await serve(t, fakeSdk());
  const { port } = first.server.address();
  const second = startQuotaServer(reader(fakeSdk()), { port, retryMs: 20 });
  t.after(() => second.close());
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(second.server.listening, false);
  await first.close();
  await once(second.server, "listening");
  assert.equal((await get(port, "/quota")).status, 200);
});
