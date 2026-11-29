import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  type OrchestrationV2PlanStep,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  classifyOrchestrationTaskText,
  deriveOrchestrationWorkspaceState,
  recommendModelFromCatalog,
  resolveAutoOrchestratorModelSelection,
} from "./orchestrationWorkspace.ts";
import type { ThreadStructure } from "./models.ts";

const MOCK_PROVIDERS: ReadonlyArray<ServerProvider> = [
  {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    status: "ready",
    version: "1.0.0",
    checkedAt: "2026-11-28T00:00:00.000Z",
    auth: { status: "authenticated" },
    models: [
      {
        slug: "gpt-6-astra",
        name: "GPT-6 Astra",
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "gpt-6.2-astra",
        name: "GPT-6.2 Astra",
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "gpt-6.1-terra",
        name: "GPT-6.1 Terra",
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "gpt-6-luna",
        name: "GPT-6 Luna",
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "gpt-6.1-sol",
        name: "GPT-6.1 Sol",
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "gpt-6.2-sol",
        name: "GPT-6.2 Sol",
        isCustom: false,
        capabilities: null,
      },
    ],
    skills: [],
    slashCommands: [],
  },
  {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    status: "ready",
    version: "1.0.0",
    checkedAt: "2026-11-28T00:00:00.000Z",
    auth: { status: "authenticated" },
    models: [
      {
        slug: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "claude-sonnet-5-5",
        name: "Claude Sonnet 5.5",
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "claude-haiku-5-5",
        name: "Claude Haiku 5.5",
        isCustom: false,
        capabilities: null,
      },
    ],
    skills: [],
    slashCommands: [],
  },
  {
    instanceId: ProviderInstanceId.make("opencode"),
    driver: ProviderDriverKind.make("opencode"),
    displayName: "OpenCode (Bitdeer)",
    enabled: true,
    installed: true,
    status: "ready",
    version: "1.0.0",
    checkedAt: "2026-11-28T00:00:00.000Z",
    auth: { status: "authenticated" },
    models: [
      {
        slug: "opencode/deepseek-v4.1-flash-free",
        name: "DeepSeek V4.1 Flash Free",
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "bitdeer/deepseek-ai/DeepSeek-V4.1-Flash-1017",
        name: "DeepSeek V4.1 Flash 1017",
        isCustom: false,
        capabilities: null,
      },
    ],
    skills: [],
    slashCommands: [],
  },
  {
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
    displayName: "Antigravity",
    enabled: true,
    installed: true,
    status: "ready",
    version: "1.0.0",
    checkedAt: "2026-11-28T00:00:00.000Z",
    auth: { status: "authenticated" },
    models: [
      {
        slug: "gemini-4-neon",
        name: "Gemini 4 Neon",
        isCustom: false,
        capabilities: null,
      },
    ],
    skills: [],
    slashCommands: [],
  },
];

describe("orchestrationWorkspace", () => {
  it("classifies task text into routing tiers", () => {
    expect(classifyOrchestrationTaskText("Decompose architecture and plan dependency graph")).toBe(
      "difficult_planning",
    );
    expect(classifyOrchestrationTaskText("Build responsive panel component and badge layout")).toBe(
      "ui_task",
    );
    expect(classifyOrchestrationTaskText("Update i18n translation keys and format export")).toBe(
      "simple_bounded",
    );
    expect(classifyOrchestrationTaskText("Implement Effect outbox transaction handler")).toBe(
      "implementation",
    );
  });

  it("discovers models from live catalog matching starting preferences without hardcoding IDs", () => {
    const planningRec = recommendModelFromCatalog("difficult_planning", MOCK_PROVIDERS);
    expect(planningRec.modelSlug).toBe("gpt-6.2-astra");
    expect(planningRec.matchedPreference).toBe("Astra");
    expect(planningRec.rationale).toContain("Astra");

    const implRec = recommendModelFromCatalog("implementation", MOCK_PROVIDERS);
    expect(implRec.modelSlug).toBe("gemini-4-neon");
    expect(implRec.matchedPreference).toBe("Neon");

    const uiRec = recommendModelFromCatalog("ui_task", MOCK_PROVIDERS);
    expect(uiRec.modelSlug).toBe("claude-sonnet-5-5");
    expect(uiRec.matchedPreference).toBe("Sonnet");

    const boundedRec = recommendModelFromCatalog("simple_bounded", MOCK_PROVIDERS);
    expect(boundedRec.modelSlug).toBe("claude-haiku-5-5");
    expect(boundedRec.matchedPreference).toBe("Haiku");
    expect(boundedRec.escalationTarget?.modelSlug).toBe("claude-sonnet-5-5");
  });

  it("does not route to disabled providers when none are ready", () => {
    const disabled = MOCK_PROVIDERS.map((provider) => ({ ...provider, enabled: false }));
    expect(resolveAutoOrchestratorModelSelection(disabled)).toBeNull();
  });

  it("resolves auto-orchestrator model selection from catalog preferring Bitdeer DeepSeek V4.1", () => {
    const auto = resolveAutoOrchestratorModelSelection(MOCK_PROVIDERS);
    expect(auto?.selection.instanceId).toBe("opencode");
    expect(auto?.selection.model).toBe("bitdeer/deepseek-ai/DeepSeek-V4.1-Flash-1017");
    expect(auto?.recommendation.matchedPreference).toBe("DeepSeek V4.1 (Bitdeer)");

    const planningAuto = resolveAutoOrchestratorModelSelection(
      MOCK_PROVIDERS,
      "difficult_planning",
    );
    expect(planningAuto?.selection.instanceId).toBe("codex");
    expect(planningAuto?.selection.model).toBe("gpt-6.2-astra");
  });

  it("uses durable attempt ids and verified dependencies even when worker details are not loaded", () => {
    const modelSelection = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-haiku-5-5",
    };
    const attempt = {
      taskId: NodeId.make("actual-worker"),
      childThreadId: ThreadId.make("worker-thread"),
      modelSelection,
      rationale: "Bounded file inspection",
      createdAt: "2026-11-28T00:00:00.000Z",
    };
    const definition = {
      prompt: "Read the exact package name",
      acceptance: "Matches source",
      dependsOn: [],
      modelSelection,
      rationale: "Bounded file inspection",
      isolation: "shared" as const,
      attempts: [],
    };
    const a: OrchestrationV2PlanStep = {
      id: "a",
      text: "Read package A",
      status: "running",
      orchestration: { ...definition, attempts: [attempt] },
    };
    const b: OrchestrationV2PlanStep = {
      id: "b",
      text: "Verify package A",
      status: "pending",
      orchestration: { ...definition, dependsOn: ["a"] },
    };
    const derive = (planSteps: OrchestrationV2PlanStep[], taskPlanStatus = "active") =>
      deriveOrchestrationWorkspaceState({
        projection: null,
        planSteps,
        providers: MOCK_PROVIDERS,
        relationshipShells: [],
        taskPlanStatus,
      });
    const state = derive([a, b]);
    expect(state.nodes).toHaveLength(2);
    expect(state.nodes[0]).toMatchObject({
      dispatchState: "dispatched",
      status: "waiting",
      childThreadId: "worker-thread",
      subagentId: "actual-worker",
      attemptCount: 1,
    });
    expect(state.nodes[1]).toMatchObject({
      dispatchState: "planned",
      status: "blocked",
      dependsOnIds: ["T1"],
      dependenciesKnown: true,
    });
    const verified = {
      ...a,
      orchestration: {
        ...a.orchestration!,
        verification: { taskId: attempt.taskId, passed: true, evidence: "Compared exact field" },
      },
    };
    expect(derive([verified, b]).nodes.map((node) => node.status)).toEqual([
      "completed",
      "planned",
    ]);
    expect(derive([verified, b], "draft").nodes[1]?.status).toBe("waiting");
    expect(
      derive([
        {
          ...a,
          orchestration: {
            ...a.orchestration!,
            verification: { taskId: attempt.taskId, passed: false, evidence: "Wrong field" },
          },
        },
        b,
      ]).nodes[0]?.status,
    ).toBe("failed");
  });

  it("distinguishes planned-only tasks from dispatched workers and preserves real usage", () => {
    const now = DateTime.makeUnsafe(Date.parse("2026-11-28T18:00:00Z"));
    const planSteps: ReadonlyArray<OrchestrationV2PlanStep> = [
      {
        id: TrimmedNonEmptyString.make("step-1"),
        text: TrimmedNonEmptyString.make("Implement Effect service handler"),
        status: "running",
      },
      {
        id: TrimmedNonEmptyString.make("step-2"),
        text: TrimmedNonEmptyString.make("Update i18n translation copy"),
        status: "pending",
      },
    ];

    const subagent: OrchestrationV2Subagent = {
      id: NodeId.make("sub-1"),
      threadId: ThreadId.make("thread-main"),
      runId: RunId.make("run-1"),
      parentNodeId: NodeId.make("node-root"),
      origin: "app_owned",
      createdBy: "agent",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      providerThreadId: null,
      childThreadId: ThreadId.make("thread-child-1"),
      nativeTaskRef: null,
      prompt: "Implement Effect service handler in packages/client-runtime",
      title: "Implement Effect service handler",
      model: "claude-opus-5-5",
      status: "running",
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };

    const projection = {
      thread: {
        id: ThreadId.make("thread-main"),
        projectId: ProjectId.make("proj-1"),
        title: TrimmedNonEmptyString.make("Main thread"),
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-argon",
        },
      },
      subagents: [subagent],
      providerTurns: [],
    } as unknown as ThreadStructure;

    const shells: ReadonlyArray<OrchestrationV2ThreadShell> = [];

    const state = deriveOrchestrationWorkspaceState({
      projection,
      planSteps,
      providers: MOCK_PROVIDERS,
      relationshipShells: shells,
    });

    expect(state.summary.totalTasks).toBe(3);
    expect(state.summary.dispatchedCount).toBe(1);
    expect(state.summary.plannedOnlyCount).toBe(2);
    expect(state.summary.totalReportedTokens).toBe(0);

    const dispatchedNode = state.nodes.find((node) => node.dispatchState === "dispatched")!;
    expect(dispatchedNode.dispatchState).toBe("dispatched");
    expect(dispatchedNode.assignedModel.modelSlug).toBe("claude-opus-5-5");
    expect(dispatchedNode.assignedModel.isLiveReported).toBe(true);
    expect(dispatchedNode.childThreadId).toBe("thread-child-1");

    const plannedNode = state.nodes[1]!;
    expect(plannedNode.dispatchState).toBe("planned");
    expect(plannedNode.status).toBe("planned");
    expect(plannedNode.dependsOnIds).toEqual([]);
    expect(plannedNode.assignedModel.isLiveReported).toBe(false);
    expect(plannedNode.assignedModel.modelSlug).toBeNull();
  });
});
