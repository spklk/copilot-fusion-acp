# Copilot Fusion ACP adapter

This adapter lets you use GitHub Copilot, including the effort levels of Copilot Fusion, in
[T3 Code](https://t3code.org) or another [Agent Client Protocol](https://agentclientprotocol.com)
(ACP) client. It runs on the Copilot SDK (`@microsoft/copilot-sdk`) and your existing Copilot
sign-in.

With this adapter you can switch between Fusion **Standard**, **High**, and **Max** in the
thread's model picker. Standard shows which model Copilot chose and why. When Fusion runs
multiple phases, you can see which model handled each one, where the final answer came from,
and the judge's verdict if a judge ran. You can also select **Auto** or a named Copilot model,
with reasoning effort and long context where supported.

If you only need to set the Fusion tier at launch, Copilot's built-in ACP mode has accepted
`--fusion-tier standard|high|max` since [CLI 1.0.124](https://github.com/github/copilot-cli/releases/tag/v1.0.124).
In CLI 1.0.125, stock `copilot --acp` did not advertise a Fusion tier picker when opening a session.

This is an experimental project. GitHub, Microsoft, and T3 Code do not endorse it and are not
affiliated with it. It depends on [undocumented Copilot settings](#compatibility).

## Requirements

- Node.js 22.12 or later.
- The GitHub Copilot CLI, signed in with `copilot login` or with the GitHub CLI's
  `gh auth login`. Your Copilot plan and policy decide which models and Fusion tiers you can use.

## Set up the adapter in T3 Code

1. Clone this repository. Run `npm ci` from the repository root.
2. In T3 Code, open **Settings → Providers → Add provider → Show more → Local ACP command**.
3. Name the provider **Copilot Fusion**. Set the executable to the absolute path of
   `bin/copilot`, or `bin\copilot.cmd` on Windows. Leave the arguments empty.
4. Open a thread and select **Copilot Fusion**, **Auto**, or a named Copilot model.
   The model submenu shows the options that the model supports:

   - **Effort** sets the Fusion tier: **Standard**, **High**, or **Max**.
   - **Reasoning Effort** sets a named model's reasoning level.
   - **Context** switches between **Default** and **Long context**. For a named model, each
     choice is named by its context window (for example **272K** and **872K**) and shows the
     model's cost category and the price in AI credits per million tokens, as VS Code's model
     picker does. A model with one context window shows it as the only choice, so its size and
     price stay visible.

The adapter saves your model and options, and restores them when you reopen the session.

`bin/copilot` is not the Copilot CLI. It starts this adapter. T3 Code turns on its Copilot
integration only for an executable named `copilot`. That integration shows subagents in child
threads, search tools as file searches, and MCP tool names.

Other ACP clients can run `node agent.mjs` directly.

### Show your Copilot quota in T3 Code

ACP has no message for account quota, so the adapter serves it over HTTP instead. While it runs,
it answers on `http://127.0.0.1:41487/quota`, in T3 Code's HTTP quota source format.

1. Open **Settings → Providers → Add HTTP source**.
2. Set the endpoint URL to `http://127.0.0.1:41487/quota?instance=<id>`. Replace `<id>` with the
   provider's instance ID, which is its key under `providerInstances` in T3 Code's
   `settings.json`, for example `acpRegistry_copilot_fusion`. Leave the token empty.

Threads of that provider then show **Usage limits** with your monthly premium request usage and
its reset date. With token-based billing, the row is named **Credits**. Its tooltip, and the
heading on T3 Code's **Usage → Limits** page, name your plan and the credits used, for example
"Copilot Enterprise · 4,407 / 113,000 credits used". T3 Code draws HTTP sources on that page as
text rows rather than bars, and titles them with the source's label, which defaults to
`127.0.0.1:41487`; give the source a label such as "Copilot" to change it. If the section is missing, turn on **Usage limits** in the thread details menu.
Unlimited quotas are not shown. T3 Code reads the source every few minutes, but only a running
adapter can answer, and T3 Code runs one for each open Copilot session. It stops a session's
adapter when you archive or settle the thread, after 30 minutes without activity, and when
T3 Code quits. While no session runs, the section stays empty and **Usage → Limits** reports
"Could not read the HTTP quota source". Only one adapter answers at a time; another takes over
within seconds when it exits. An adapter that is still running keeps serving the code it started
with, so after an update, the new code answers once the older adapters have stopped. The endpoint
listens only on `127.0.0.1` and answers only requests addressed to `127.0.0.1` or `localhost`.

#### Keep the quota visible on macOS

To show the quota while no Copilot session runs, install the quota service, a launchd agent that
serves the same endpoint on its own port, `41486`:

```sh
npm run quota-service -- install
```

The command checks that the service answers, shows its first reading, and prints the URL to use,
with the instance IDs of your T3 Code providers that run this clone. In T3 Code, replace the
HTTP source's URL with it, or remove the adapter source and add a new one. Nothing else changes:
the adapters keep their own endpoint on `41487`.

- `npm run quota-service -- status` shows whether launchd runs the service and what it reads.
- `npm run quota-service -- restart` runs the current code. Use it after you update the clone.
- `npm run quota-service -- uninstall` stops the service and deletes its plist and its log. Then
  remove the HTTP source in T3 Code, or point it back at `41487`.

The service starts at login and runs as you, with the Copilot CLI and sign-in that the adapter
uses. It keeps one Copilot CLI process open while T3 Code polls and stops it after 15 minutes
without a request. It logs to `~/Library/Logs/copilot-fusion-acp.quota.log`, and its plist is
`~/Library/LaunchAgents/copilot-fusion-acp.quota.plist`. Pass `--port <port>` to install it on
another port. Uninstall it before you delete or move the clone; after a move, install it again
from the new location. If you delete the clone first, launchd no longer starts the service, but
the plist stays until you remove it with
`launchctl bootout gui/$(id -u)/copilot-fusion-acp.quota` and
`rm ~/Library/LaunchAgents/copilot-fusion-acp.quota.plist`.

### Steer a running turn in T3 Code

A message that you send while Copilot works on a turn steers that turn: Copilot reads it at its
next step, and the turn ends with one reply that answers both. T3 Code, though, turns steering off
for every provider that it treats as Copilot, and queues the message until the turn ends. A local
patch to T3 Code turns steering on for this adapter:

```sh
npm run t3-steering -- apply
```

Then restart T3 Code. The patch changes one file in T3 Code's `app.asar` and keeps a copy of the
original in `.state/t3-steering/`. Other providers keep their behavior. A T3 Code update replaces
the patch, so run the command again after each update. If an update changed the code that the
patch looks for, the command says so and changes nothing. On Windows, quit T3 Code first.

- `npm run t3-steering -- status` shows whether T3 Code is patched.
- `npm run t3-steering -- dry-run` checks that the installed T3 Code can be patched.
- `npm run t3-steering -- restore` puts the original file back.

The command finds T3 Code Nightly or T3 Code in the usual install locations; set `T3_APP` to the
app or its `app.asar` to choose another. A message sent while a model check, Cancel or the end of
a turn is still running, and a skill command, waits until the turn ends, as before. Copilot drops
a message that you sent during a turn when you press Stop before it reads the message; the adapter
then sends it in front of your next message, and says so in the thread.

## Configuration

| Variable | Purpose |
|---|---|
| `COPILOT_FUSION_CLI` | Path to the Copilot CLI. By default, the adapter looks for `copilot` on `PATH`, then in `/opt/homebrew/bin`, `/usr/local/bin`, and `~/.local/bin`. On Windows, the adapter runs the script that an npm `copilot.cmd` points to. |
| `COPILOT_FUSION_NODE` | Path to Node.js. On macOS and Linux, the launcher tries `PATH`, then Homebrew and `/usr/local/bin`. On Windows, it tries the standard Program Files installation. For any other installation, set this to the absolute path of `node.exe`. |
| `COPILOT_HOME` | Where Copilot keeps sessions, sign-in, and your instructions, skills, hooks and MCP servers. The default is `~/.copilot`, the same home as the Copilot CLI. The adapter saves model choices in `.state/model-selections/`. |
| `COPILOT_FUSION_NO_TOOLS=1` | Start and resume sessions without tools. The adapter then ignores the MCP servers that the client passes, and turns off MCP discovery and Copilot's bundled MCP servers. |
| `COPILOT_FUSION_TRACE=1` | Log Fusion routing events to stderr. The log has no prompt content. |
| `COPILOT_FUSION_QUOTA_PORT` | Port of the [quota endpoint](#show-your-copilot-quota-in-t3-code). The default is `41487`. Set `off` to turn the endpoint off. |

## What a thread shows

- Reply and reasoning text as it streams.
- Tool calls with live shell output, results, and the locations of edited files. The adapter
  does not read files to build edit diffs.
- The todo list as a plan.
- Subagents in their own threads, including work that finishes after the turn.
- Questions that Copilot asks you, from its `ask_user` tool and from MCP servers. Each MCP
  question names its server.
- The context window. The adapter also reports per-turn token usage, but T3 Code Nightly 0.1.14
  does not record it for this provider.
- Your monthly Copilot quota under **Usage limits**, once you
  [add the quota endpoint](#show-your-copilot-quota-in-t3-code).
- A Fusion route card with the pattern, the models, the planned phases, the source of the final
  answer, and token counts.
- One card for each Fusion phase, with its model, duration, and tokens. A judge phase also shows
  its verdict and review. Failed phases show why they failed.
- For plain **Auto** and Fusion Standard, the model Copilot chose and why.
- Model changes, failed model calls, Auto model switches, tier recommendations, errors,
  warnings, notices, compaction, truncation, tool progress, skill loads, and hook runs.
- The model's stated intent, as a heading in the reasoning text.

Fusion can stream a draft before it commits to a final answer, and the adapter cannot take back
text it has sent. When a turn completes, the answer that Fusion committed is always the last
text in the reply. The adapter shows only the reasoning text that the model provides, so models
that keep their reasoning private show none.

## Compatibility

- The adapter sets two undocumented Copilot flags. `HYDRAFUSION_LONG_CONTEXT` keeps the
  long-context tier on Fusion routes that support it. `HYDRAFUSION_STAGED_STREAMING` streams
  each Fusion phase as it runs. A Copilot CLI update can change or remove either flag.
- T3 Code gives its Copilot integration only to an executable named `copilot`. A T3 Code update
  can change that.
- Copilot can use the GitHub CLI's sign-in. Some clients start the adapter with a minimal
  `PATH`, so the adapter adds the install locations listed under
  [Configuration](#configuration). That way it finds both `copilot` and `gh`.
- The adapter is tested on macOS with Copilot CLI 1.0.117 and T3 Code Nightly 0.1.14. It is not
  tested on Linux or Windows.
- The [steering patch](#steer-a-running-turn-in-t3-code) is tested with T3 Code Nightly
  0.1.17-nightly.20261217. A later build can need a new patch.

## Limitations

The adapter supports ACP v1. Prompts can contain text and text resources, but not binary
attachments. The adapter opens a session only after Copilot confirms manual permission mode. It
rejects a permission request that managed policy says needs a verified human answer, because it
cannot prove through ACP that a person answered.

If Copilot does not confirm the selected Fusion route, or switches models during a turn, the
adapter shows a warning. It then restores your selection before it sends the next prompt. If the
conversation is longer than the context window of the model you switch to, the adapter refuses
the switch. It does not compact the conversation for you.

Copilot sometimes saves a tool call incompletely, and GPT models then refuse the whole conversation
with `Missing namespace for function_call`
([reported](https://github.com/github/copilot-cli/issues/5400) to Copilot). Retrying does not help.
The adapter tells you when this happens: select a Claude model and send your message again, or
start a new thread.

Turns have no time limit, as with T3 Code's other providers: a turn runs until Copilot finishes
or you press Stop, so a long CI wait or a review that waits for you is not cut off. When you switch
providers in T3 Code, T3 carries the transcript over, but not Copilot's own session state.

### Instructions, skills and hooks

Sessions load the same configuration as the Copilot CLI: instruction files, skills, hooks and MCP
servers from `COPILOT_HOME` and the workspace. Sessions started with `COPILOT_FUSION_NO_TOOLS=1`
load none of it. Like `copilot --acp`, the adapter offers the session's skills as slash commands,
so T3 Code lists them in its `/` menu. A prompt that starts with one, such as `/my-skill some input`,
runs the skill as Copilot expands it, and the thread keeps the command as you typed it.
To see what a session loads, run `npm run check-config -- --cwd <folder>`. To make
it fail when something is missing, add `--expect-instructions <path>`, `--expect-hook <file name>`
or `--min-skills <n>`. `--probe denied` confirms that account-guard's `preToolUse` hook blocks its
self-test command, and `--probe allowed` that no hook blocks `true`. Neither probe runs anything.
With `COPILOT_FUSION_NO_TOOLS=1` it checks a session built like the adapter's no-tools sessions,
which load no configuration. It then checks the session's own tool list instead of the probe:
the list must be reported and hold no shell tool.

Versions before 0.6 kept sessions in `.copilot-home/` inside the clone, where none of this
configuration loads. Quit T3 Code, then run `npm run migrate-home` to copy those sessions and model
choices to `COPILOT_HOME`. It leaves the old folder unchanged and skips sessions open in a running
process. In the new home it only replaces a copy an earlier run made that nothing has written to
since, and only while no session in the new home is open. It moves the replaced copy to
`session-state.replaced/` rather than deleting it, and moves it back if the new copy can't take its place. It then checks that
a migrated session resumes. If you can't stop the old adapter, pass
`--allow-running` and run it again once the adapter has stopped. Then restart the quota service if
you use it.

## Development

Run `npm test` from the repository root. For implementation details, see the
[notes for coding agents](AGENTS.md) and the [long-context research](fusion-context-research.md).

## License

[MIT](LICENSE).
