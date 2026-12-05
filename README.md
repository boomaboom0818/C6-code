# Orchestration Workspace

An unofficial, experimental fork of [T3 Code](https://github.com/pingdotgg/t3code) by [boomaboom0818](https://github.com/boomaboom0818). This project is not affiliated with, endorsed by, or maintained by T3 Tools.

The goal is to give a coding task to a coordinator that discovers your available models, delegates bounded work, verifies results, and keeps the whole process visible in a native workspace. Optimize total work, subscription quota, and elapsed time while preserving the task's required reasoning and capabilities.

## What this fork adds

- **Orchestrate mode:** enable it in the composer model picker and send a task. The selected model, whichever you choose, coordinates; it sizes the work, and trivial requests can finish directly.
- **Durable task graphs:** record task boundaries, real dependencies, model selections, routing reasons, and acceptance checks before dispatching workers.
- **Bounded execution:** independent tasks can run concurrently. Dependencies require verified completion, and retries require a new repair or routing rationale within the recorded attempt budget.
- **A native workspace:** inspect planned and dispatched tasks in a Graph or List view, track running or blocked work, and review outputs, verification evidence, and attempt history beside the main conversation.
- **Controls:** pause new dispatches, cancel active graph workers, and resume from the saved graph without repeating verified work.
- **Catalog discovery and model routing:** discover enabled providers and advertised models (including Codex, Claude, Grok, Antigravity, OpenCode, and configured local models), rank eligible models automatically per step, or override with an explicit `modelSelection` and rationale.
- **Manual control:** turn orchestration off in the model picker to send to the selected model directly.

The implementation reuses T3 Code's existing delegation, permissions, worktrees, event persistence, and client runtime. Reported usage comes from providers; missing usage remains unknown. The fork does not claim measured token savings or universally optimal model choices.

It works with Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, and any [ACP](./docs/user/providers-acp.md) agent.

## Model routing

The server includes a deterministic model ranker (`rankModelsForStep`) that scores enabled provider models for a step's `domain` and `difficulty` (`mechanical`, `routine`, or `hard`; defaults to `routine`):

- **Inputs.** Benchmark data comes from the bundled snapshot and `modelBenchmarkOverrides`. A newer model can borrow benchmark evidence from the same family and tier. Steps can specify `estimatedInputTokens`, `estimatedCachedInputTokens`, `estimatedOutputTokens`, `requiredContextTokens`, `requireVision`, `preferFast`, and `includeLegacy`.
- **Filtering.** The router excludes unavailable providers, legacy models unless enabled, models that miss vision or context requirements, providers with a $0 spend cap, and usage windows at or above 95% with more than 15 minutes until reset.
- **Ranking.** Sourced and dated benchmarks are weighted by source, saturation, and recency and can be adjusted with local verification outcomes. A model passes a difficulty's gate when it scores within 30 (mechanical), 22 (routine), or 10 (hard) points of the domain's best. Routine tasks require benchmark evidence. Hard tasks require ten domain benchmarks, or as many as the best-covered model has when the domain has less evidence, but at least three. Among passers, only models within 8 (routine) or 3 (hard) points of the best passer compete; mechanical tasks let every passer compete. The cheapest of those wins, and costs within 10% of each other go to the stronger model. Models with known prices rank ahead of unpriced ones. The router uses explicit price overrides first, then the newer of published bundle rates and cached LiteLLM rates. Cached input uses the input rate when the cache-read rate is unpublished. Subscriptions use the same token estimate at API list price, scaled by quota pressure: the square of the window's projected use at reset on the current pace. On pace costs list price, quota that would expire unused costs less, and quota that would run out before reset costs steeply more. A subscription that reports no usage takes the highest pressure among reporting subscriptions in the same ranking, never less than list price. Antigravity meters Gemini and Claude/GPT models in separate pools. Google’s coding orchestrator uses the published relative quota figure for its Carbon comparison. If every model misses the gate, the router falls back to the highest-capability model, preferring a subscription over metered spend at comparable capability.
- **Effort.** Routed steps use at most medium (mechanical), high (routine), or xhigh (hard) effort. Max, ultra, and ultrathink need an explicit `modelSelection`. Hard tasks use an effort that scores within two points of that model’s best allowed effort. The router uses effort-tagged measurements and cross-model estimates where available.
- **Plans.** In `orchestration_plan` create, omitting `modelSelection` lets the server rank models using the step’s `routing` field, which defaults to general and routine. The server attaches reasoning options and a rationale. Each routed step adds its projected use to subsequent steps when the window has same-window local token observations or a published allowance. Dispatch uses the saved selection. Fast mode, Ultracode, and priority require an explicit selection on each plan step. An explicit `modelSelection` requires a rationale. Use `orchestrator_capabilities` with `recommend` to inspect rankings.

## UI updates

- **Orchestration graph view:** the **Orchestration** right-panel tab defaults to a **Graph** view (alongside **List** view and **All** / **Planned** / **Dispatched** filters) that displays every task in the thread on one scrollable canvas—one band per plan ordered newest plan first, and newest tasks first within each dependency column. Orthogonal connectors route through the gaps between cards, and dependencies without a clear route render as dashed stubs with a tooltip.
- **Cool Graphite default theme:** Cool Graphite is the default palette in both dark (`#0f1115` canvas, `#171a21` surfaces, `#f0f3f8` text, `#3369e8` accent, `#6094ff` focus) and light (`#f8f9fb` canvas, `#ffffff` surfaces, `#181c24` text, `#2457d6` accent and focus) appearances.
- **Outline buttons:** outline buttons use a `2px` border (`border-2`) for clearer contrast against Cool Graphite surfaces.

## Try it from source

Use the Node version declared in `package.json` and install [Vite+](https://viteplus.dev/).

```sh
git clone --branch feat/orchestration-task-graphs https://github.com/boomaboom0818/t3-orchestrator.git
cd t3-orchestrator
vp i
vp run dev --home-dir .t3
```

Use the URL printed by the development runner. The explicit `.t3` home keeps development data separate from an installed T3 Code application's data. Configure your providers, pick a coordinator model, choose **Orchestrate**, and send a substantive task. Open **Orchestration** from the right panel's add menu or the command palette to follow it.

See [subagents and automatic routing](docs/user/subagents.md), [provider guides](docs/README.md), and [development setup](docs/operations/00_development.md).

## Existing history and desktop builds

Projects and threads belong to their server. Connect the fork's client to an existing T3 Code server to access the same live history without making a divergent database copy. That server must remain running. Connecting to an older stock server does not upgrade its backend or enable this fork's orchestration contracts; automatic task graphs require the fork's server.

Desktop packaging uses the upstream build scripts. For a separate installation, set `T3CODE_HOME` to a dedicated data home and `T3CODE_DESKTOP_USER_DATA_DIR` to a dedicated Chromium profile. Do not run simultaneous servers against the same SQLite database. Packaged downloads and an automatic fork update feed are not published here.

## Status and limitations

This is a supervised beta. Real-provider smoke runs have exercised parallel delegation, verified dependencies, and repair of a failed task without repeating verified work. The workspace displays live execution state rather than demo data.

Broad routing-quality and token-savings benchmarks remain unfinished, and every provider/model combination has not been tested end to end. Mobile graph inspection and controls are implemented but have not received a native-device walkthrough. Some Windows worktree and path-fixture tests also fail on the unchanged upstream base. Review agent changes and use normal Git checkpoints.

## Keeping up with upstream

New T3 Code releases do not automatically merge into this fork. Bring upstream changes into your fork, resolve conflicts, run the relevant checks, and rebuild. Installing an official T3 Code update over a custom build replaces the custom features. Automatic fork updates would need a release channel that publishes builds of this fork.

## Attribution and license

Based on the open-source T3 Code project maintained by T3 Tools and its contributors. The original source is [MIT licensed](LICENSE); see the upstream [trademark policy](TRADEMARK.md) for branding and distribution rules. This repository publishes source for experimentation and inspiration, not an official T3 Code release.
