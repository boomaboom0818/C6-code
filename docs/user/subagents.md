# Subagents and delegation

T3 Code supports running parallel agents—either spawned natively by a provider or delegated through T3 Code's orchestration tools—so a parent thread can split up research, implementation, or reviews across models, worktrees, or machines.

## Two kinds of subagents

| Type                         | How it starts                                                                                                                                                        | Interactive?                                | Where approvals go                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------- |
| **T3-delegated subagent**    | Agent calls `delegate_task` (supports choosing another provider/model, an isolated git worktree, or a [linked machine](./remote-access.md#link-another-environment)) | Yes—has its own composer                    | In the child thread (and surfaced via parent)            |
| **Provider-native subagent** | Spawned internally by Claude, Codex, Grok Build, Antigravity, fx, or Pi                                                                                              | Read-only—message the parent thread instead | Bubbles up to the parent thread with the subagent's name |

> Tip: Type `@` and part of a model name (such as `@opus` or `@opus:opencode`) in your prompt to tell the agent which model to delegate to without changing the current thread's model.

## Automatically divide and route a task

On web and desktop, choose **Orchestrate** in the composer model picker, then send your task. Whichever model you have selected becomes the coordinator; pick any other model in the picker to change it. The coordinator considers the enabled model catalog and records a task graph with model choices, routing reasons, dependencies and acceptance checks. Small requests can finish directly when delegation would add unnecessary work. Your draft stays unchanged. Orchestration stays on until you turn it off in the picker.

Open **Orchestration** in the thread's right panel to follow the graph. **Graph** shows every task in the thread on one page with its dependencies; turn on **Minimize settled** to collapse finished tasks. **List** shows the same tasks as a plain list. Click a task to see its status. Planned tasks have no worker yet. A completed worker waits for the coordinator to verify its acceptance checks before dependent tasks can start. Inspect an attempt beside the main chat to see its conversation and outputs. On mobile, the graph appears in **Agents**.

**Pause dispatch** prevents new workers from starting while existing workers finish. **Cancel workers** pauses dispatch and stops active graph workers. **Resume dispatch** asks the coordinator to recover the saved graph, preserving verified work and respecting its attempt limits. Failed work needs a new routing or repair rationale before retrying.

Reported tokens include only usage supplied by providers; missing usage stays unknown. Routing preferences are starting guidance, not measured guarantees of quality or savings. Graph workers currently run through providers on the coordinator's environment; manual delegation to linked machines remains available separately.

## Follow and manage subagents

- **Inspect**: Click a subagent card in the conversation or open **Agents** in the thread to view its timeline.
- **Side panel vs. main view**: On web and desktop, subagents open as a tab in the right panel by default (`Cmd`/`Ctrl`-click or middle-click opens in the main view). Change the default in **Settings → Chat → Open subagents and side chats in**.
- **Stopping & archiving**: Pressing **Stop** on a parent thread also stops its delegated subagents. Wait for or cancel active delegated tasks before archiving the parent thread.
- **Permissions**: A delegated subagent can never exceed its parent thread's [permission mode](./permission-modes.md).
- **PR watching**: Subagents cannot watch pull requests—the parent thread watches PRs instead.
- **Linked machines**: Delegating to a linked machine runs a regular thread on that host and wakes the parent when done; you can watch it live (read-only) without pairing directly ([Read a linked machine's threads](./remote-access.md#read-a-linked-machines-threads)).
