# Fusion High/Max and `long_context`: public-source research

**Checked:** 2026-11-30. Focus: first-party-hosted Copilot CLI, Copilot SDK, and VS Code issues/changelogs; reports below are user observations unless identified as release notes or maintainer comments.

## Fix found (2026-11-30)

Copilot CLI 1.0.117's runtime gates this behavior on the undocumented feature flag `HYDRAFUSION_LONG_CONTEXT` (ExP name `copilot_cli_hydrafusion_long_context`). The runtime contains the message “Fusion long-context flag read failed; keeping the selected context tier”. With the flag off, Fusion routing drops the tier. Passing it via the SDK (`experiments: { flags: { HYDRAFUSION_LONG_CONTEXT: true } }`; experimental mode not required) gave these results on the GPT-6 Luna route:

| Fusion tier | Flag | Reported token limit |
| --- | --- | --- |
| High | off | 272,000 |
| High | on | 872,000 (both turns of a two-turn session) |
| Max | on | 872,000 |

The `session.model_change` event still reports `contextTier: null`, and `model.getCurrent()` omits the tier after the turn, so neither one indicates the effective window; `session.usage_info.tokenLimit` does. The adapter now sets the flag and offers a Context selector. The plain CLI equivalent (`COPILOT_CLI_ENABLED_FEATURE_FLAGS=HYDRAFUSION_LONG_CONTEXT`) is unverified because `-p` JSON output emits no `usage_info`. Being undocumented, the flag may change or disappear in a future CLI release.

**Verified in T3 (2026-11-30):** a T3 thread on the Copilot Fusion provider with Fusion High and Context set to Long recorded a context meter of 922,000 tokens (GPT-6.2 Sol: 1,050K window minus 128K output; its default tier is 272K). The adapter forwards `session.usage_info` as an ACP `usage_update`, and T3 stores it on the provider thread (`contextUsage.maxTokens` in `statev2.sqlite`).

## Bottom line (before the fix)

I did not find a publicly indexed report or verified workaround for the reset observed on Copilot CLI 1.0.117: Fusion High/Max accepted `long_context` at setup, then cleared it during the turn. This also reproduced for High in plain CLI, without T3, ACP, or the SDK. It is not clear whether GitHub considers this a bug or a limitation.

The closest reports cover **two separate settings**:

- `contextTier` selects the model's context size (for example, default 272K vs. `long_context`).
- `fusionTier` selects Fusion routing (Standard/High/Max).

ACP reports document context-tier resets on ordinary model selection, and separate reports document Fusion/tier discovery or routing gaps in ACP. Neither is the same behavior as the plain-CLI reproduction.

## What we verified locally

- On CLI 1.0.117, `copilot --model auto --auto-tier hydrafusion --context long_context -p … --output-format json` started with `contextTier: "long_context"`, then emitted `session.model_change` with `contextTier: null` before resolving and completing a HydraFusion turn. Running without ACP or the adapter did not preserve the context tier.
- With SDK 2.0.4 on the same CLI, direct GPT-6 Luna at High reasoning and Fusion Standard routed to Luna both reported an 872K token limit with `long_context`. Fusion High cleared the tier on both a single-model route and a cascade; the cascade's GPT-6.1 Sol solver reported 272K. Fusion Max cleared it on the tested single-model routes. These limits apply to the observed routes, not Fusion as a whole.
- Selecting an eligible named model with Long context, or using Fusion Standard with `long_context`, preserves the larger window on the paths tested. Neither preserves High/Max orchestration. The registered T3 Fusion adapter does not currently expose a context selector.

[GitHub's Fusion documentation](https://docs.github.com/en/copilot/concepts/models/copilot-fusion) says Fusion has no context window of its own. It does not say whether an explicit long-context preference should survive High/Max routing.

## Closest context-tier report: CLI ACP model changes

[Copilot CLI #4275](https://github.com/github/copilot-cli/issues/4275) reports that ACP did not expose a `contextTier` config option. The clearest reproductions are in its comments:

- On CLI 1.0.93, `--context long_context` in ACP was still observed to use the default window on the first prompt ([Oct. 8 comment](https://github.com/github/copilot-cli/issues/4275#issuecomment-6052076749)).
- On CLI 1.0.103, a reporter found `--context long_context` worked at `session/new`, but any `session/set_config_option` for `model` reset the first prompt's reported allowance to 200K—even when re-selecting the same model ([Oct. 27 comment](https://github.com/github/copilot-cli/issues/4275#issuecomment-6433460095)).
- On CLI 1.0.112, a later report says that model switching now retained `long_context`: the observed `usage_update.size` was 936K before a switch and 872K after switching to GPT-6 Sol. The same report says ACP still did not expose `contextTier` in `configOptions` ([Nov. 15 comment](https://github.com/github/copilot-cli/issues/4275#issuecomment-6897893452)).

The issue was closed as completed on Nov. 24. The official [CLI 1.0.116 release notes](https://github.com/github/copilot-cli/releases/tag/v1.0.116) say: “Choose the context size for supported models in ACP-compatible editors without changing your saved defaults.” This is the best published update for **ordinary ACP context-size selection**; the stated 1.0.117 baseline is newer. It is not evidence that Fusion High/Max carries that selection through its routing/cascade.

## Fusion discovery and runtime are separate ACP gaps

- [Copilot CLI #5354](https://github.com/github/copilot-cli/issues/5354) reports that CLI 1.0.105 ACP advertised the routing option as `Auto`, without Fusion naming or a Fusion tier selector. Enabling `DYNAMIC_AUTO_TIERS` did not change that report's result. The issue explicitly distinguishes missing discovery/configuration from whether Auto might route to Fusion. A Nov. 27 comment reports the same discovery gap on 1.0.116.
- [Copilot CLI #5604](https://github.com/github/copilot-cli/issues/5604) adds a separate runtime test on 1.0.116 (Windows, minimal ACP client and T3 Code): `fusionTier=high` routed through HydraFusion in `copilot -p`, but ACP routed through `auto_v2`, with no Fusion events. The issue says Max was **not tested**. It also reports no `--fusion-tier` flag in 1.0.116 and that `fusionTier` is user-scope only.

That report tests the built-in `copilot --acp` path. Our local 1.0.117 cascade ran via the SDK-backed adapter, so it does not show that the built-in ACP path was fixed. The report is about **which route ran**, not a context-tier reset.

The tested route-around in #5604 is to use the non-ACP CLI path (`copilot -p`) with the configured Fusion tier; it observed High and Max through `-p`. That addresses tier routing, not long context: our non-ACP High run still cleared `long_context`.

## Context-size metadata is another distinct issue

[Copilot CLI #5466](https://github.com/github/copilot-cli/issues/5466) says ACP 1.0.112 omitted per-model context limits and per-tier pricing from model-option `_meta`, unlike `--headless` and VS Code's model configuration UI. It proposes adding those fields and references #4275 for runtime tier selection. This is a **visibility/metadata** report, not a reproduction of the runtime ignoring an accepted `long_context` selection. Its report predates the 1.0.116 context-size picker release note.

## Related VS Code report, different lifecycle

[VS Code #337876](https://github.com/microsoft/vscode/issues/337876) reports a similar model-configuration reset in the Agents window: the initial request used GPT-6 Sol Extra High/872K, but after draft-to-running handoff a queued or subsequent request could use Low/272K. The issue attributes this to model configuration not being carried through the provider-scoped draft/running session store, and proposes enabling the existing scoped adapter. A local fixed-build validation is described, but the issue page does not establish a released fix. This is a VS Code Agent Host handoff issue, not a Copilot CLI Fusion cascade report.

## Search limits

No directly matching report surfaced in the indexed `microsoft/copilot-sdk` issue/discussion search. The closest public reports found were in `github/copilot-cli` and `microsoft/vscode`; this does not establish that the SDK repository contains no relevant report. Search terms included `contextTier`, `long_context`, ACP, Fusion High/Max, 272K, and first-turn/model-switch resets.
