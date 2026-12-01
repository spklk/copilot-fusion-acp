import { createServer } from "node:http";

// Serves Copilot's quota in T3 Code's HTTP quota source format, so T3 shows it under
// "Usage limits" in the thread sidebar. ACP has no message for account quota.
//
// T3 polls the source (Settings → Providers → Add HTTP source) every few minutes and shows an
// account's windows in threads of the provider instance the account names. The instance comes
// from the `instance` query parameter, since only T3 knows its ID.

export const DEFAULT_QUOTA_PORT = 41487;
const RETRY_LISTEN_MS = 5_000;
const LABELS = { premium_interactions: "Premium requests", chat: "Chat", completions: "Completions" };

const validDate = (value) => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : undefined);
const count = (value) => Math.round(value).toLocaleString("en-US");
const limited = (snapshot) =>
  snapshot && !snapshot.isUnlimitedEntitlement && snapshot.entitlementRequests > 0 && Number.isFinite(snapshot.remainingPercentage);

function planName(plan) {
  const name = typeof plan === "string" ? plan.trim() : "";
  return name ? `Copilot ${name[0].toUpperCase()}${name.slice(1)}` : "Copilot";
}

// One T3 account per Copilot user. T3 shows a window's label as its row name, and the account
// label as the heading on the Limits page and in the row's tooltip, so the label carries the
// plan and the credits used, as VS Code shows them. With token-based billing, premium requests
// are counted in AI credits.
//
// `account.getQuota` reports each snapshot's read time as `resetDate` (live, SDK 2.0.4); the
// reset date is the Copilot user's `quota_reset_date_utc` from `account.getCurrentAuth`.
// Unlimited quotas have nothing to show.
export function quotaAccount(snapshots, user = {}) {
  const resetsAt = validDate(user.quota_reset_date_utc);
  const windows = [];
  for (const [id, snapshot] of Object.entries(snapshots ?? {})) {
    if (!limited(snapshot)) continue;
    windows.push({
      id,
      kind: "monthly",
      label: id === "premium_interactions" && snapshot.tokenBasedBilling ? "Credits" : (LABELS[id] ?? id),
      usedPercent: Math.min(100, Math.max(0, Math.round((100 - snapshot.remainingPercentage) * 100) / 100)),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  const premium = snapshots?.premium_interactions;
  const used = limited(premium) && Number.isFinite(premium.usedRequests)
    ? ` · ${count(premium.usedRequests)} / ${count(premium.entitlementRequests)} ${premium.tokenBasedBilling ? "credits" : "premium requests"} used`
    : "";
  return { label: `${planName(user.copilot_plan)}${used}`, windows };
}

export function quotaResponse(account, instance) {
  if (account.windows.length === 0) return { version: 1, accounts: [] };
  return {
    version: 1,
    accounts: [{ id: "copilot", ...account, ...(instance ? { providerInstanceId: instance } : {}) }],
  };
}

export async function readCopilotAccount(sdk) {
  await sdk.start();
  const [quota, auth] = await Promise.all([
    sdk.rpc.account.getQuota({}),
    sdk.rpc.account.getCurrentAuth().catch(() => undefined),
  ]);
  return quotaAccount(quota?.quotaSnapshots, auth?.authInfo?.copilotUser);
}

// A reading is cached for a minute. T3 waits 10 seconds for an answer and drops an HTTP source's
// rows when a read fails, so a read is cut off after 8 seconds, and a failed or cut-off read
// serves the last good reading while it is under half an hour old. After a failure, Copilot is
// asked again only after a minute. `onTimeout` lets the caller stop a client that hangs.
export function quotaReader(read, {
  now = Date.now, cacheMs = 60_000, retryMs = 60_000, staleMs = 30 * 60_000, timeoutMs = 8_000, onTimeout = () => {},
} = {}) {
  let cached;
  let failure;
  let pending;
  const fallback = (error) => {
    if (cached && now() - cached.at < staleMs) return cached.account;
    throw error;
  };
  const attempt = () => {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        onTimeout();
        reject(new Error(`Copilot did not answer within ${timeoutMs / 1000} seconds.`));
      }, timeoutMs);
      timer.unref?.();
    });
    return Promise.race([read(), timeout]).finally(() => clearTimeout(timer));
  };
  const reader = async () => {
    if (cached && now() - cached.at < cacheMs) return cached.account;
    if (failure && now() - failure.at < retryMs) return fallback(failure.error);
    pending ??= attempt()
      .then(
        (account) => {
          cached = { at: now(), account };
          failure = undefined;
          return account;
        },
        (error) => {
          failure = { at: now(), error };
          return fallback(error);
        },
      )
      .finally(() => {
        pending = undefined;
      });
    return pending;
  };
  reader.state = () => ({
    ...(cached ? { readAt: new Date(cached.at).toISOString() } : {}),
    ...(failure ? { failedAt: new Date(failure.at).toISOString(), error: String(failure.error?.message ?? failure.error) } : {}),
  });
  return reader;
}

// T3 also starts the adapter for short tasks (provider checks, sign-in, session listing and
// titles) under these client names. Such a process exits within seconds; holding the port would
// leave it unanswered until another adapter's retry.
const T3_HELPER_CLIENTS = new Set(["t3-code-provider-test", "t3-code-provider-probe", "t3-code-session-manager", "t3-code-provider-auth"]);
export const servesQuota = (clientInfo) => !T3_HELPER_CLIENTS.has(clientInfo?.name);

// Only local names are answered, so a web page cannot read the quota through DNS rebinding.
const localHost = (host, port) => ["127.0.0.1", "localhost", "[::1]"].some((name) => host === `${name}:${port}`);

// An invalid value turns the endpoint off rather than stopping the adapter.
export function quotaPort(value, log = () => {}) {
  if (value === undefined || value === "") return DEFAULT_QUOTA_PORT;
  if (value === "off" || value === "0") return undefined;
  const port = Number(value);
  if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
  log(`COPILOT_FUSION_QUOTA_PORT must be a port number or "off", not ${JSON.stringify(value)}; the quota endpoint is off.`);
  return undefined;
}

// Each adapter process that serves a client's sessions tries the port. While another holds it,
// this one retries every few seconds, so the source stays up as long as any such adapter runs.
// `role` names the server in a response header and on `/health`, which answers without reading
// Copilot. A repeated read error is logged once.
export function startQuotaServer(readAccount, { port, host = "127.0.0.1", log = () => {}, retryMs = RETRY_LISTEN_MS, role = "adapter" } = {}) {
  let lastError;
  const server = createServer(async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Copilot-Fusion-Quota": role });
      response.end(JSON.stringify(body));
    };
    const url = new URL(request.url ?? "/", "http://localhost");
    if (!localHost(request.headers.host, server.address()?.port)) return send(403, { error: "Use 127.0.0.1 or localhost." });
    if (request.method === "GET" && url.pathname === "/health") return send(200, { role, ...readAccount.state?.() });
    if (request.method !== "GET" || url.pathname !== "/quota") return send(404, { error: "Not found." });
    try {
      send(200, quotaResponse(await readAccount(), url.searchParams.get("instance")?.trim() || undefined));
      lastError = undefined;
    } catch (error) {
      const message = String(error?.message ?? error);
      if (message !== lastError) log(`Could not read Copilot quota: ${message}`);
      lastError = message;
      send(503, { error: "Could not read Copilot quota." });
    }
  });
  let retry;
  let closed = false;
  const listen = () => server.listen(port, host);
  server.on("error", (error) => {
    if (error.code !== "EADDRINUSE" || closed) return log(`Quota server stopped: ${error.message}`);
    retry = setTimeout(listen, retryMs);
    retry.unref();
  });
  server.unref();
  listen();
  return {
    server,
    close: () => {
      closed = true;
      clearTimeout(retry);
      return new Promise((resolve) => (server.listening ? server.close(() => resolve()) : resolve()));
    },
  };
}
