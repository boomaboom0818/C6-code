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

## Model routing

The server includes a deterministic model ranker (`rankModelsForStep`) that scores enabled provider models for a step's `domain` and `difficulty` (`mechanical`, `routine`, or `hard`; defaults to `routine`):

- **Inputs:** a bundled dataset of 199 benchmarks and 3,873 scores across 35 models and 26 domains (mergeable with `modelBenchmarkOverrides` in settings), live metered pricing (from the usage rate table, price overrides, or dataset fallback prices), current subscription usage windows (provider and hub snapshots), token verbosity and output speed metrics, thread verification pass/fail history, favorites, and the inherited provider. Steps can also specify `estimatedInputTokens`, `estimatedOutputTokens`, `requiredContextTokens`, `requireVision`, `preferFast`, and `includeLegacy`.
- **Filtering:** excludes providers that cannot run child tasks, legacy models (unless `includeLegacy` is set), models that do not meet vision or `requiredContextTokens` requirements, providers with a `$0` spend cap, and models whose usage window is at or above `95%` without a reset within 15 minutes.
- **Scoring and ranking:** normalizes domain benchmarks weighted by source type, saturation, and recency (falling back to general benchmarks at reduced weight when domain data is absent), then applies an empirical Bayes update from prior plan verification outcomes in the thread. Models must pass a difficulty-based capability gate (falling back to the highest-capability eligible model if none pass), and passing candidates are ordered by lowest effective cost—estimated USD step cost for metered models (free for `-free`/`:free` slugs) or verbosity-adjusted quota burn-rate pressure for subscription models, with a speed adjustment when `preferFast` or `mechanical` applies. Candidates within $0.005 of the cheapest remaining one compete on capability score, then favorites, inherited provider, and output speed. Providers that report no usage window are treated as on pace rather than idle.
- **Effort levels:** benchmark scores can carry the `effort` they were measured at. When a model advertises a reasoning/effort option and has effort-tagged scores, each advertised level it has data for is ranked as its own candidate, so a step gets the cheapest level that clears the gate, and gets more effort only where the data shows it helps. On `hard` steps a level must also score within 2 points of the same model's best level: a cheaper model may trail the best by the usual 10 points, but a model's own lower effort may not. Levels without direct scores on a benchmark use the model's average shift at that level, pulled toward the cross-model average. Token cost per level uses measured per-effort token counts when the dataset has them, and otherwise an assumed share of max-effort tokens. Models without effort-tagged scores fall back to a difficulty rule (`low` for mechanical, `medium` for routine, highest for hard).
- **Plan and discovery integration:** in `orchestration_plan` `operation.create`, omitting `modelSelection` and supplying a step's `routing` field (defaulting to `{ domain: "general", difficulty: "routine" }`) lets the server select the top-ranked model, attach recommended reasoning options, and fill `rationale`; providing an explicit `modelSelection` overrides the router and requires a `rationale`. Coordinators can inspect rankings ahead of time by calling `orchestrator_capabilities` with `recommend`.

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
