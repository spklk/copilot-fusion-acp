# Coding standards

Apply every rule to the diff under review. Each rule prevents a bug that an earlier review found.
Facts marked *live* were observed with Copilot CLI 1.0.117 and SDK 2.0.4.

## ACP protocol
- Tool call IDs are unique per session. T3 keys cards by session and `toolCallId`, with no turn
  number, and keeps cards from before a reconnect: counters and cross-turn tool state live in
  `createSessionStreams()`, and generated card IDs carry a random prefix per opened session.
- Outgoing ACP requests are withdrawn with `{ cancellationSignal, stopWaitingOnCancel: true }`;
  this ACP SDK ignores a `signal` option.
- Copilot errors reach the client as JSON-RPC -32603 with `data.details`; T3 restarts lost
  sessions on that.
- Every question or permission request is withdrawn when its turn ends, or when Copilot sends
  `permission.completed` / `elicitation.completed` for it.
- Failed permission and question requests log only the client's error code, never its text.

## Permissions
- Create and resume both request manual permission mode. Confirm the runtime's effective mode
  before replaying or accepting prompts; resume can otherwise restore a bypass mode.
- No-tools mode filters the tool catalog and suppresses MCP configuration and startup
  separately. A tool allowlist does not stop MCP processes or authentication.
- Edit updates report the paths and results from Copilot. The adapter never reads those paths;
  its filesystem access can differ from the runtime's.

## Model selection
- Model changes go through `rpc.model.switchTo()`, never the SDK's `setModel()`, which drops the
  result. `status: "confirmation_required"` means Copilot did not switch (the conversation exceeds
  the target's context window): refuse with an explanation, and leave compaction to the user.
- A deferred switch (`deferred: true`) is not applied yet; the next prompt checks again.
- A model change is saved before Copilot switches, and refused if the save fails; if the switch
  fails, the previous selection is saved back. The picker, the saved selection and Copilot agree.
- The checks before and after a turn compare context tier and reasoning effort only where the
  adapter sets them explicitly, so a restore can put them back. When only those differ, the
  warning card says so and lists the selected and the reported settings.
- `model.getCurrent()` (*live*): before the first prompt it reports the committed tier; after a
  cold resume it omits `fusionTier` and reports only `autoTier`; a pending tier, including null
  for plain Auto, replaces the committed one. Plain Auto has no Auto preference at all: no
  `autoTier` after a turn, `pendingAutoTier: null` before it.
- A session whose saved model left the catalog (retired, or disabled by policy) opens on Copilot
  Fusion Standard with a failed card naming the model, instead of failing every load.

## Session lifecycle
- A saved selection's `prompted: false` is the only evidence that a session may be recreated
  under its ID when Copilot cannot find it. The first prompt is sent only after `prompted: true`
  is saved and only if no Cancel arrived meanwhile; a failed save refuses the prompt; a first
  prompt cancelled after its record was saved resets it to `prompted: false`. Selections saved
  before 0.5.2 lack the field, so a never-prompted session from then cannot reopen. Changes here
  keep `verification/lifecycle/Lifecycle.tla` true (see `AGENTS.md`, Checks).
- A reopened session listens before it reads history; live events are held during the replay and
  sent afterwards unless the snapshot already had them (matched by event `id`).
- Replayed history puts a paragraph break between consecutive messages of one kind, as the live
  stream does.
- One session listener outlives turns; a session's streams share one update queue and all
  cross-turn state. Root and subagent events are kept apart by `agentId`.
- Model checks stop waiting when Cancel arrives, so a silent runtime cannot hold Cancel or Close.
- A turn ends when the main agent goes idle: a root `assistant.idle` after the turn's own
  `user.message`. Copilot defers `session.idle`, and with it `sendAndWait`, while a shell command or
  agent it moved to the background still runs; waiting for it kept the turn open after T3 had
  ended it, so the next prompt was refused as busy. The background work's later events arrive
  between turns, or during a later turn.
- A turn owns only what its own message started. Each send carries a fresh `clientTurnId`, and
  the `user.message` echoing it marks the turn's message (runtimes that echo none fall back to the
  first root message after the send). The reply is the last root answer whose
  `originatingMessageId` is that message, or untagged after it; another run's text is never the
  reply. Permission requests are rejected before the turn's message starts and for tools that a
  root message of another run requested.
- A prompt that arrives after the turn's send and before its idle steers it: it goes to Copilot
  with `mode: "immediate"` and its own `clientTurnId`, and its response is the turn's response.
  The steer's message and the runs it starts belong to the turn, and an idle that comes before
  Copilot starts a pending steer does not end the turn, since Copilot then runs the steer as a new
  run (*live*). Nothing is sent once Cancel or Close arrived. Any other prompt during a turn, and a
  skill command, gets `Agent is already processing a prompt.`, which T3 Code retries every second.
  Cancel drops the steers Copilot has not started (*live*), so their text goes in front of the
  session's next sent prompt, unless Copilot echoes them between turns after all.
- Cancel ends the ACP wait at once, and checks after a turn have a deadline, so neither a silent
  runtime nor background work can hold a prompt open.

## Final answers
- The final reply is checked by delivered text at the end of a turn: it is compared with the last
  unbroken answer block, ignoring only trailing whitespace.
- A turn that ends in an error still shows the last committed root message.
- `Missing namespace for function_call` (*live*, CLI 1.0.125) is permanent for GPT models: Copilot
  replays a saved call without its namespace while that tool is not loaded. A retry and another GPT
  model failed; `claude-haiku-5.5` continued the session and compacted it, and GPT then worked again.
  The error names only the first such call. A resume and a runtime-inserted `read_bash` both caused it.
