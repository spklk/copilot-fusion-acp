# Copilot Fusion ACP adapter: notes for agents

Read `README.md` first. Facts below are not obvious from the code.

## How it fits T3 Code
- T3 runs the provider as a *Local ACP command* (its entry under `providerInstances` in
  `~/.t3/userdata/settings.json`). The executable must be `bin/copilot`:
  T3 turns on its Copilot integration (subagent child threads, search items, MCP tool
  names, `github.com/copilot/sessionEvent` forwarding) only for an executable named `copilot`.
- T3 caches each model's options per adapter version; bump `agentInfo.version` when the
  config options change.
- To verify what T3 recorded, read `~/.t3/userdata/statev2.sqlite` read-only:
  `orchestration_v2_projection_turn_items` (item types per thread) and
  `orchestration_v2_projection_provider_threads` (`contextUsage`, the context meter).
- Account quota cannot travel over ACP: T3's ACP driver never sets provider usage limits. The
  adapter serves it from `quota-server.mjs` as a T3 HTTP quota source
  (`usageLimitSources`, kind `http`). T3 shows an account's windows only in threads of the
  provider instance named by its `providerInstanceId`, and drops them when a read fails (it keeps
  last good readings only for `cliproxy` sources). `account.getQuota`'s `resetDate` is the
  time of the reading (live, SDK 2.0.4); the reset date is `quota_reset_date_utc` of
  `account.getCurrentAuth().authInfo.copilotUser`. T3 starts one adapter process per thread
  session (stopped on archive, settle, 30 minutes idle, or quit), plus short-lived helpers that
  initialize as `t3-code-provider-test`, `-provider-probe`, `-session-manager` or
  `-provider-auth`; those never start the quota server. The opt-in macOS quota service
  (`quota-service.mjs`, managed by `scripts/quota-service.mjs`) serves the same endpoint on its own
  port (41486) from a launchd agent, so it never competes with the adapters; launchd keeps it
  alive only while `bin/quota-service` exists. It does not watch its files: after changing its
  code, run `npm run quota-service -- restart`. Copilot writes a log file for each CLI start, so
  the service keeps one client and stops it when idle.
- Event shapes: `copilot --acp` is the reference for ACP output; capture it with a raw
  stdio client before changing a mapping, rather than guessing.
- Steering: T3's ACP registry driver (`apps/server/dist/adapter-*.mjs` in `app.asar`, used for
  both local and registry sources) gives Copilot providers no active steering, and its Copilot
  flavor has no `steersWithPrompt`, so T3 queues messages sent during a turn.
  `scripts/t3-steering.mjs` adds a `steersWithPrompt` that reads the adapter's
  `agentCapabilities._meta["copilot-fusion-acp"].steering`. T3 then sends a second
  `session/prompt` during the turn, ends its turn on the latest prompt's response, and retries a
  prompt every second while it fails with a message that starts `Agent is already processing`; it
  does not steer while a permission or question is pending. Check what a session got in
  `orchestration_v2_projection_provider_sessions` (`capabilities.turns.supportsActiveSteering`).
- Copilot steering (live, CLI 1.0.117): `send({ mode: "immediate" })` during a tool call joins the
  running interaction; during the final reply it starts right after it, with no `assistant.idle`
  in between. Either way the later answers keep the first message's `originatingMessageId`, and
  one `assistant.idle` ends both. A steer that reaches an idle session runs as a new run.

## Copilot questions
- With a client that advertises `elicitation.form` (T3 does), the session uses
  `askUserVariant: "elicitation"` and forwards Copilot's `ask_user` forms and MCP forms as ACP
  `elicitation/create`. Only Copilot's own question uses the `ask_user` tool call ID. MCP
  requests label the runtime-reported server separately from the server's own text. Without
  form support, `ask_user` stays off. T3 answers through `t3_pending_request`, which is also
  how an agent can answer a test question.

## Checks
- `npm test` runs the unit and lifecycle tests. CI (`.github/workflows/test.yml`) runs them on
  macOS, Linux and Windows, and checks the lifecycle model with TLC. `.github/workflows/retry.yml`
  reruns a CI run up to twice when a job was cancelled, timed out or never got a runner; a plain
  test failure stays failed. Local `gh` logins have read access only, so they cannot rerun CI.
- The quota server, its retry timer and the reader's cut-off timer are unref'd. A test that waits
  on any of them must keep the event loop alive itself (a ref'd interval cleared in `t.after`):
  otherwise Node cancels it and the rest of the file on Linux and Windows, while macOS often
  passes by timing.
- A change to session opening, the first prompt or Cancel keeps
  `verification/lifecycle/Lifecycle.tla` true. Check it with the `statechart` skill, passing
  `--config Lifecycle.cfg` and `--view lifecycle-view.mjs`; all four invariants must hold.
- After a live turn, `npm run inspect -- <sessionId>` prints what Copilot recorded for the
  session (settings, model changes, Fusion and Auto routing, context window) and the saved
  selection. Each Fusion tier leaves its own trace (live, CLI 1.0.117): Standard routes as
  `balance` and shows only `auto_mode_resolved`; High shows `fusion_resolved` with
  `policy=standard` and switches to `hydrafusion`; Max shows `policy=max` and `hydrafusion-max`.

## Reviewing
Apply every rule in `CODING_STANDARDS.md` to the diff.

## Known gaps
- Per-turn token usage is sent in the prompt response, but T3 Nightly 0.1.14 records it only for
  providers flagged `reportsPerTurnPromptUsage`, which its Copilot integration is not.
- The Windows launcher (`bin/copilot.cmd`) is untested on Windows; CI runs only the tests there.
- Work that continues after its turn ends (a background subagent, or the agent resuming when a
  background shell finishes) has its permission requests rejected; whether T3 shows requests or
  messages outside a running turn is untested. A background subagent's request during a later
  turn cannot be told apart from that turn's own subagents, so it can still be shown there.
- When a turn ends on `assistant.idle`, the SDK's own `sendAndWait` stays pending until
  `session.idle` or the session disconnects; it cannot be cancelled, and it does not affect the session.
- Copilot starts a steer only at its next model request, so a long step, such as one tool call
  that writes a whole file, delays it with nothing on screen. Cancel drops a steer that Copilot has
  not started (live, CLI 1.0.128): it never runs and leaves no `user.message`, while T3 still shows
  it in the cancelled turn. The adapter sends it in front of the next prompt, but keeps it only in
  memory, so it is lost if T3 stops the adapter process first (for example after 30 minutes idle).
- The T3 steering patch (`scripts/t3-steering.mjs`) is untested on Windows and Linux, and a T3
  update removes it.

## Local notes
If `AGENTS.local.md` exists, read it before you commit, push or move the clone. It holds
notes for one machine and is not committed.
