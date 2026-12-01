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
- Event shapes: `copilot --acp` is the reference for ACP output; capture it with a raw
  stdio client before changing a mapping, rather than guessing.

## Copilot questions
- With a client that advertises `elicitation.form` (T3 does), the session uses
  `askUserVariant: "elicitation"` and forwards Copilot's `ask_user` forms and MCP forms as ACP
  `elicitation/create`. Only Copilot's own question uses the `ask_user` tool call ID. MCP
  requests label the runtime-reported server separately from the server's own text. Without
  form support, `ask_user` stays off. T3 answers through `t3_pending_request`, which is also
  how an agent can answer a test question.

## Permission boundaries
- Create and resume both request manual permission mode. Confirm the runtime's effective
  mode before replaying or accepting prompts; resume can otherwise restore a bypass mode.
- No-tools mode filters the tool catalog and suppresses MCP configuration and startup
  separately. A tool allowlist does not stop MCP processes or authentication.
- Edit updates report the paths and results from Copilot. Do not read those paths in the
  adapter; its filesystem access can differ from the runtime's.

## Backlog
None open. Items 1–10 agreed on 2026-11-30 (Fusion phases, model changes, recommendations,
notices, compaction, subagent errors, tool progress, skills and hooks, intent, questions) are done.

## Adversarial review (2026-11-30)
Four reviewers (GPT-6.1 Sol, a lifecycle and an installation reviewer, GPT-6 Astra) found about
20 problems; all are fixed in 0.5.0 with regression tests (`adapter-lifecycle.test.mjs`, the
later tests in `turn-stream.test.mjs`), except:
- "High then Long context leaves the runtime at default": a false alarm. `model.getCurrent()`
  reports the committed tier before the first prompt; a live High→Long turn reported 872K.
- Per-turn token usage: sent in the prompt response, but T3 Nightly 0.1.14 only records it for
  providers flagged `reportsPerTurnPromptUsage`, which its Copilot integration is not.
- The Windows `copilot.cmd` handling is untested on Windows.
Design rules that came out of it: final replies are checked by delivered text at the end of a
turn; root and subagent events are kept apart (`agentId`); one session listener outlives turns;
Copilot errors use JSON-RPC -32603 with `data.details` (T3 restarts lost sessions on that).

A fifth review (GPT-6 Neon, on 0.5.0) found about 25 smaller problems, fixed in 0.5.1. Rules from it:
- ACP tool call IDs must be unique per session: T3 keys cards by session and `toolCallId`, with
  no turn number. Counters and cross-turn tool state live in `createSessionStreams()`.
- Outgoing ACP requests are withdrawn with `{ cancellationSignal, stopWaitingOnCancel: true }`;
  this ACP SDK ignores a `signal` option.
- After a cold resume `model.getCurrent()` omits `fusionTier` and reports only `autoTier`
  (seen live); a pending tier, including null for plain Auto, replaces the committed one.
Not changed: a background subagent's permission request after its parent turn ends is still
rejected; whether T3 shows a request outside a running turn is untested.

A sixth review (GPT-6 Astra, on 0.5.1) found 15 more, fixed in 0.5.2. Rules from it:
- Model changes go through `rpc.model.switchTo()`, never the SDK's `setModel()`, which drops the
  result. `status: "confirmation_required"` means Copilot did not switch (the conversation exceeds
  the target's context window); the adapter refuses with an explanation and never compacts.
- A saved selection's `prompted: false` is the only evidence that a session may be recreated
  under its ID when Copilot cannot find it; it is set to true before the first prompt is sent.
  Selections saved before 0.5.2 lack it, so a never-prompted session from then cannot reopen.
  The first prompt is sent only after `prompted: true` is saved and only if no Cancel arrived
  meanwhile; a failed save refuses the prompt (0.5.3). `verification/lifecycle/Lifecycle.tla`
  models this. Check it with the `statechart` skill, passing `--config Lifecycle.cfg` and
  `--view lifecycle-view.mjs`; all four invariants must hold. A first prompt cancelled after
  its record was saved resets it to `prompted: false`, since Copilot never stored the session.

An interrogate run (Claude Opus 5.5 and GPT-6.2 Sol, on 0.5.3) added these rules in 0.5.4:
- A model change is saved before Copilot switches, and refused if the save fails; if the switch
  fails, the previous selection is saved back. The picker, the saved selection and Copilot agree.
- A deferred switch (`deferred: true`) is not applied yet; the next prompt checks again.
- The model check before and after a turn also compares context tier and reasoning effort, but
  only where the adapter sets them explicitly, so a restore can put them back.
- A reopened session listens before it reads history; live events are held during the replay
  and sent afterwards unless the snapshot already had them (matched by event `id`).
- Model checks stop waiting when Cancel arrives, so a silent runtime cannot hold Cancel or Close.
- A turn that ends in an error still shows the last committed root message.
- The final answer is compared with the last unbroken answer block, ignoring only trailing
  whitespace.
- Failed permission and question requests log only the client's error code, never its text.
- A session whose saved model left the catalog (retired, or disabled by policy) opens on
  Copilot Fusion Standard with a failed card naming the model, instead of failing every load.
- Replayed history puts a paragraph break between consecutive messages of one kind, as the
  live stream does.
- When only the context tier or reasoning effort changed, the warning card says so and lists
  the selected and the reported settings.
- A session's streams share one update queue and all cross-turn state, and generated card IDs
  carry a random prefix per opened session, because T3 keeps cards from before a reconnect.
- Plain Auto has no Auto preference at all (live: no `autoTier` after a turn,
  `pendingAutoTier: null` before it).
- Every question or permission request is withdrawn when its turn ends or when Copilot sends
  `permission.completed` / `elicitation.completed` for it.

## Local notes
If `AGENTS.local.md` exists, read it before you commit, push or move the clone. It holds
notes for one machine and is not committed.
