# Orchestration Workspace

An unofficial, experimental fork of [T3 Code](https://github.com/pingdotgg/t3code) by [boomaboom0818](https://github.com/boomaboom0818). This project is not affiliated with, endorsed by, or maintained by T3 Tools.

The goal is to give a coding task to a coordinator that discovers your available models, delegates bounded work, verifies results, and keeps the whole process visible in a native workspace. Optimize total work, subscription quota, and elapsed time while preserving the task's required reasoning and capabilities.

## What this fork adds

- **Orchestrate mode:** enable it in the composer model picker and send a task. The selected model, whichever you choose, coordinates; it sizes the work, and trivial requests can finish directly.
- **Durable task graphs:** record task boundaries, real dependencies, model selections, routing reasons, and acceptance checks before dispatching workers.
- **Bounded execution:** independent tasks can run concurrently. Dependencies require verified completion, and retries require a new repair or routing rationale within the recorded attempt budget.
- **A native workspace:** inspect planned and dispatched tasks, running or blocked work, outputs, verification evidence, and attempt history beside the main conversation.
- **Controls:** pause new dispatches, cancel active graph workers, and resume from the saved graph without repeating verified work.
- **Catalog discovery:** consider enabled providers and their advertised models, including Codex, Claude, Grok, Antigravity, OpenCode, and configured local models. Model-family preferences are guidance, not an allowlist or benchmark ranking.
- **Manual control:** turn orchestration off in the model picker to send to the selected model directly.

The implementation reuses T3 Code's existing delegation, permissions, worktrees, event persistence, and client runtime. Reported usage comes from providers; missing usage remains unknown. The fork does not claim measured token savings or universally optimal model choices.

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
