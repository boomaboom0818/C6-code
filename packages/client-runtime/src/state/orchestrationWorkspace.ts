import type {
  ModelSelection,
  OrchestrationTaskDetails,
  OrchestrationV2PlanStep,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { isOrchestrationV2WorkActive } from "@t3tools/contracts";
import { resolveSelectableModel } from "@t3tools/shared/model";
import { latestTaskAttempt, taskVerified } from "@t3tools/shared/orchestrationTaskPlan";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import {
  deriveWorkflowGroups,
  isTerminalSubagentStatus,
  projectedSubagentsToRuntime,
  type RuntimeSubagent,
  type RuntimeSubagentStatus,
  type SubagentUsage,
} from "./subagentRuntime.ts";
import { formatSubagentDisplayTitle, subagentDetailPreview } from "./subagentDisplay.ts";
import type { ThreadStructure } from "./models.ts";

export type OrchestrationTaskCategory =
  | "coordinator"
  | "difficult_planning"
  | "implementation"
  | "ui_task"
  | "simple_bounded";

export type OrchestrationTaskDispatchState = "planned" | "dispatched" | "escalated";

export type OrchestrationTaskStatus =
  | "planned"
  | "pending"
  | "running"
  | "waiting"
  | "blocked"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface CatalogModelRecommendation {
  readonly category: OrchestrationTaskCategory;
  readonly categoryLabel: string;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly providerDisplayName: string | null;
  readonly driver: ProviderDriverKind | null;
  readonly modelSlug: string | null;
  readonly modelName: string | null;
  readonly effort: string | null;
  readonly matchedPreference: string | null;
  readonly rationale: string;
  readonly escalationTarget: {
    readonly providerInstanceId: ProviderInstanceId;
    readonly providerDisplayName: string;
    readonly driver: ProviderDriverKind;
    readonly modelSlug: string;
    readonly modelName: string;
    readonly rationale: string;
  } | null;
}

export interface OrchestrationWorkspaceNode {
  readonly id: string;
  readonly code: string;
  readonly title: string;
  readonly prompt: string | null;
  readonly phaseIndex: number;
  readonly phaseTitle: string;
  readonly status: OrchestrationTaskStatus;
  readonly dispatchState: OrchestrationTaskDispatchState;
  readonly dependsOnIds: ReadonlyArray<string>;
  readonly dependenciesKnown?: boolean;
  readonly acceptance?: string;
  readonly verificationEvidence?: string | undefined;
  readonly attemptCount?: number;
  readonly attempts?: OrchestrationTaskDetails["attempts"];
  readonly nextRoute?: { readonly modelSelection: ModelSelection; readonly rationale: string };
  readonly parallelGroup: string | null;
  readonly category: OrchestrationTaskCategory;
  readonly categoryLabel: string;
  readonly assignedModel: {
    readonly providerInstanceId: ProviderInstanceId | null;
    readonly providerDisplayName: string | null;
    readonly driver: ProviderDriverKind | null;
    readonly modelSlug: string | null;
    readonly modelName: string | null;
    readonly effort: string | null;
    readonly isLiveReported: boolean;
  };
  readonly recommendation: CatalogModelRecommendation;
  readonly usage: SubagentUsage | null;
  readonly progress: string | null;
  readonly output: string | null;
  readonly error: string | null;
  readonly childThreadId: ThreadId | null;
  readonly subagentId: OrchestrationV2Subagent["id"] | null;
  readonly origin: OrchestrationV2Subagent["origin"] | null;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

export interface OrchestrationWorkspaceSummary {
  readonly totalTasks: number;
  readonly plannedOnlyCount: number;
  readonly dispatchedCount: number;
  readonly runningCount: number;
  readonly waitingCount: number;
  readonly blockedCount: number;
  readonly completedCount: number;
  readonly failedCount: number;
  readonly parallelLaneCount: number;
  readonly totalReportedTokens: number;
  readonly reportedUsageTaskCount: number;
}

export interface OrchestrationWorkspaceState {
  readonly coordinatorModel: {
    readonly providerInstanceId: ProviderInstanceId;
    readonly modelSlug: string;
  } | null;
  readonly nodes: ReadonlyArray<OrchestrationWorkspaceNode>;
  readonly summary: OrchestrationWorkspaceSummary;
  readonly catalogRecommendations: Readonly<
    Record<OrchestrationTaskCategory, CatalogModelRecommendation>
  >;
}

const CATEGORY_LABELS = {
  coordinator: msg("Front-door orchestrator"),
  difficult_planning: msg("Difficult planning"),
  implementation: msg("Implementation"),
  ui_task: msg("Smaller UI task"),
  simple_bounded: msg("Simple bounded task"),
} as const;

interface PreferencePattern {
  readonly preferenceName: string;
  readonly pattern: RegExp;
  readonly defaultEffort?: string;
}

const CATEGORY_PREFERENCES: Record<OrchestrationTaskCategory, ReadonlyArray<PreferencePattern>> = {
  coordinator: [
    {
      preferenceName: "DeepSeek V4.1 (Bitdeer)",
      pattern: /bitdeer.*deepseek.*v4\.1/i,
      defaultEffort: "medium",
    },
    {
      preferenceName: "DeepSeek V4.1",
      pattern: /deepseek.*v4\.1/i,
      defaultEffort: "medium",
    },
    { preferenceName: "Haiku", pattern: /\bhaiku\b/i, defaultEffort: "low" },
    { preferenceName: "Luna", pattern: /\bluna\b/i, defaultEffort: "low" },
  ],
  difficult_planning: [
    { preferenceName: "Astra", pattern: /\bastra\b/i, defaultEffort: "high" },
    { preferenceName: "Opus", pattern: /\bopus\b/i, defaultEffort: "high" },
    { preferenceName: "Neon", pattern: /\bneon\b/i, defaultEffort: "high" },
  ],
  implementation: [
    { preferenceName: "Neon", pattern: /\bneon\b/i, defaultEffort: "high" },
    { preferenceName: "Opus", pattern: /\bopus\b/i, defaultEffort: "medium" },
    { preferenceName: "Sol", pattern: /\bsol\b/i, defaultEffort: "medium" },
  ],
  ui_task: [
    { preferenceName: "Sonnet", pattern: /\bsonnet\b/i, defaultEffort: "medium" },
    { preferenceName: "Terra", pattern: /\bterra\b/i, defaultEffort: "low" },
    { preferenceName: "Argon", pattern: /\bargon\b/i, defaultEffort: "medium" },
  ],
  simple_bounded: [
    { preferenceName: "Haiku", pattern: /\bhaiku\b/i, defaultEffort: "low" },
    { preferenceName: "Luna", pattern: /\bluna\b/i, defaultEffort: "low" },
    { preferenceName: "Flash", pattern: /\bflash\b/i, defaultEffort: "low" },
  ],
};

export function classifyOrchestrationTaskText(text: string): OrchestrationTaskCategory {
  const normalized = text.toLowerCase();
  if (
    /\b(plan|architect|design|decompose|investigate|spec|strategy|analyze|research|audit|triage)\b/.test(
      normalized,
    )
  ) {
    return "difficult_planning";
  }
  if (
    /\b(ui|component|css|style|layout|panel|modal|dialog|banner|button|tab|view|screen|theme|icon|badge|tooltip|responsive)\b/.test(
      normalized,
    )
  ) {
    return "ui_task";
  }
  if (
    /\b(typo|rename|copy|i18n|translation|docs|readme|format|lint|export|bump|clean|simple|small|quick|bounded|summary|changelog)\b/.test(
      normalized,
    )
  ) {
    return "simple_bounded";
  }
  return "implementation";
}

function isProviderReadyForRouting(provider: ServerProvider): boolean {
  return (
    provider.enabled !== false &&
    provider.installed &&
    provider.supportsTextGeneration !== false &&
    provider.status !== "disabled" &&
    provider.status !== "error" &&
    provider.models.length > 0
  );
}

interface DiscoveredCatalogCandidate {
  readonly provider: ServerProvider;
  readonly model: ServerProvider["models"][number];
}

function discoverCatalogCandidates(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<DiscoveredCatalogCandidate> {
  const readyProviders = providers.filter(isProviderReadyForRouting);
  const activeProviders = readyProviders;
  return activeProviders.flatMap((provider) =>
    provider.models.filter((model) => !model.isLegacy).map((model) => ({ provider, model })),
  );
}

function parseCatalogVersionTuple(text: string): ReadonlyArray<number> {
  const match = text.match(/(\d+(?:[.-]\d+)*)/);
  if (!match?.[1]) return [0];
  return match[1].split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
}

function compareCatalogCandidateVersions(
  left: DiscoveredCatalogCandidate,
  right: DiscoveredCatalogCandidate,
): number {
  const leftVer = parseCatalogVersionTuple(left.model.slug);
  const rightVer = parseCatalogVersionTuple(right.model.slug);
  const maxLen = Math.max(leftVer.length, rightVer.length);
  for (let i = 0; i < maxLen; i += 1) {
    const diff = (rightVer[i] ?? 0) - (leftVer[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function pickBestMatchingCandidate(
  candidates: ReadonlyArray<DiscoveredCatalogCandidate>,
  pattern: RegExp,
  excludeSlug?: string,
): DiscoveredCatalogCandidate | undefined {
  const matches = candidates.filter(
    ({ model }) =>
      model.slug !== excludeSlug && (pattern.test(model.slug) || pattern.test(model.name)),
  );
  if (matches.length <= 1) return matches[0];
  return [...matches].sort(compareCatalogCandidateVersions)[0];
}

export function recommendModelFromCatalog(
  category: OrchestrationTaskCategory,
  providers: ReadonlyArray<ServerProvider>,
  resolve: MFunctionType = mFallback,
): CatalogModelRecommendation {
  const categoryLabel = resolve(CATEGORY_LABELS[category]);
  const candidates = discoverCatalogCandidates(providers);
  const preferences = CATEGORY_PREFERENCES[category];

  let matchedCandidate: DiscoveredCatalogCandidate | undefined;
  let matchedPref: PreferencePattern | undefined;

  for (const pref of preferences) {
    const found = pickBestMatchingCandidate(candidates, pref.pattern);
    if (found !== undefined) {
      matchedCandidate = found;
      matchedPref = pref;
      break;
    }
  }

  if (matchedCandidate === undefined) {
    matchedCandidate = candidates.find(({ model }) => model.isDefault) ?? candidates[0];
  }

  const escalationCategory: OrchestrationTaskCategory =
    category === "coordinator"
      ? "difficult_planning"
      : category === "simple_bounded"
        ? "ui_task"
        : category === "ui_task"
          ? "implementation"
          : "difficult_planning";
  const escalationPrefs = CATEGORY_PREFERENCES[escalationCategory];
  let escalationCandidate: DiscoveredCatalogCandidate | undefined;
  let escalationPrefLabel: string | null = null;
  for (const pref of escalationPrefs) {
    const found = pickBestMatchingCandidate(candidates, pref.pattern, matchedCandidate?.model.slug);
    if (found !== undefined) {
      escalationCandidate = found;
      escalationPrefLabel = pref.preferenceName;
      break;
    }
  }

  if (matchedCandidate === undefined) {
    return {
      category,
      categoryLabel,
      providerInstanceId: null,
      providerDisplayName: null,
      driver: null,
      modelSlug: null,
      modelName: null,
      effort: null,
      matchedPreference: null,
      rationale: resolve(
        msg("No live provider catalog models discovered for {category}.", {
          category: categoryLabel.toLowerCase(),
        }),
      ),
      escalationTarget: null,
    };
  }

  const providerDisplayName =
    matchedCandidate.provider.displayName ?? matchedCandidate.provider.driver;
  const rationale = matchedPref
    ? resolve(
        msg(
          "Selected {model} ({provider}) from live catalog: matches starting preference ({preference}) for {category}.",
          {
            model: matchedCandidate.model.name,
            provider: providerDisplayName,
            preference: matchedPref.preferenceName,
            category: categoryLabel.toLowerCase(),
          },
        ),
      )
    : resolve(
        msg(
          "Selected {model} ({provider}) from live catalog as available default for {category}.",
          {
            model: matchedCandidate.model.name,
            provider: providerDisplayName,
            category: categoryLabel.toLowerCase(),
          },
        ),
      );

  const escalationTarget =
    escalationCandidate === undefined
      ? null
      : {
          providerInstanceId: escalationCandidate.provider.instanceId,
          providerDisplayName:
            escalationCandidate.provider.displayName ?? escalationCandidate.provider.driver,
          driver: escalationCandidate.provider.driver,
          modelSlug: escalationCandidate.model.slug,
          modelName: escalationCandidate.model.name,
          rationale: escalationPrefLabel
            ? resolve(
                msg("Escalate to {model} ({preference} tier) if bounded verification fails.", {
                  model: escalationCandidate.model.name,
                  preference: escalationPrefLabel,
                }),
              )
            : resolve(
                msg("Escalate to {model} on failure.", {
                  model: escalationCandidate.model.name,
                }),
              ),
        };

  return {
    category,
    categoryLabel,
    providerInstanceId: matchedCandidate.provider.instanceId,
    providerDisplayName,
    driver: matchedCandidate.provider.driver,
    modelSlug: matchedCandidate.model.slug,
    modelName: matchedCandidate.model.name,
    effort: matchedPref?.defaultEffort ?? null,
    matchedPreference: matchedPref?.preferenceName ?? null,
    rationale,
    escalationTarget,
  };
}

export function resolveAutoOrchestratorModelSelection(
  providers: ReadonlyArray<ServerProvider>,
  category: OrchestrationTaskCategory = "coordinator",
  resolve: MFunctionType = mFallback,
): {
  readonly selection: ModelSelection;
  readonly recommendation: CatalogModelRecommendation;
} | null {
  const recommendation = recommendModelFromCatalog(category, providers, resolve);
  if (!recommendation.providerInstanceId || !recommendation.modelSlug) {
    return null;
  }
  return {
    selection: {
      instanceId: recommendation.providerInstanceId,
      model: recommendation.modelSlug,
      options: [],
    },
    recommendation,
  };
}

function mapRuntimeStatusToTaskStatus(status: RuntimeSubagentStatus): OrchestrationTaskStatus {
  switch (status) {
    case "pending":
      return "pending";
    case "running":
      return "running";
    case "waiting":
    case "idle":
      return "waiting";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "interrupted":
      return "interrupted";
  }
}

function deriveChildThreadTokenUsage(
  projection: ThreadStructure | null,
  subagent: OrchestrationV2Subagent | undefined,
): SubagentUsage | null {
  if (!projection || !subagent?.providerThreadId) return null;
  const turns = projection.providerTurns.filter(
    (turn) => turn.providerThreadId === subagent.providerThreadId && turn.tokenUsage !== undefined,
  );
  if (turns.length === 0) return null;
  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  for (const turn of turns) {
    if (turn.tokenUsage) {
      totalTokens += turn.tokenUsage.usedTokens;
      inputTokens += turn.tokenUsage.inputTokens ?? 0;
      outputTokens += turn.tokenUsage.outputTokens ?? 0;
    }
  }
  if (totalTokens === 0) return null;
  return {
    totalTokens,
    ...(inputTokens > 0 ? { inputTokens } : {}),
    ...(outputTokens > 0 ? { outputTokens } : {}),
  };
}

export function deriveOrchestrationWorkspaceState(
  input: {
    readonly projection: ThreadStructure | null;
    readonly planSteps: ReadonlyArray<OrchestrationV2PlanStep>;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly relationshipShells: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly taskPlanStatus?: string | undefined;
  },
  resolve: MFunctionType = mFallback,
): OrchestrationWorkspaceState {
  const { projection, planSteps, providers, relationshipShells } = input;
  const catalogRecommendations: Record<OrchestrationTaskCategory, CatalogModelRecommendation> = {
    coordinator: recommendModelFromCatalog("coordinator", providers, resolve),
    difficult_planning: recommendModelFromCatalog("difficult_planning", providers, resolve),
    implementation: recommendModelFromCatalog("implementation", providers, resolve),
    ui_task: recommendModelFromCatalog("ui_task", providers, resolve),
    simple_bounded: recommendModelFromCatalog("simple_bounded", providers, resolve),
  };

  const shellsById = new Map(relationshipShells.map((shell) => [shell.id, shell]));
  const projectedSubagents = projection?.subagents ?? [];
  const projectedById = new Map(projectedSubagents.map((subagent) => [subagent.id, subagent]));
  const runtimeSubagents = projectedSubagentsToRuntime(projectedSubagents);
  const workflowGroups = deriveWorkflowGroups(runtimeSubagents, resolve);
  const workflowMemberIds = new Set(
    workflowGroups.flatMap((group) => [
      ...group.phases.flatMap((phase) => phase.members.map((member) => member.id)),
      ...group.unphasedMembers.map((member) => member.id),
    ]),
  );

  const standaloneAgents = runtimeSubagents.filter(
    (agent) => agent.kind !== "workflow" && !workflowMemberIds.has(agent.id),
  );

  const nodes: OrchestrationWorkspaceNode[] = [];
  const matchedSubagentIds = new Set<string>();

  const buildDispatchedNode = (params: {
    readonly code: string;
    readonly agent: RuntimeSubagent;
    readonly rawSubagent: OrchestrationV2Subagent | undefined;
    readonly phaseIndex: number;
    readonly phaseTitle: string;
    readonly dependsOnIds: ReadonlyArray<string>;
    readonly parallelGroup: string | null;
    readonly planStepText?: string;
  }): OrchestrationWorkspaceNode => {
    const {
      code,
      agent,
      rawSubagent,
      phaseIndex,
      phaseTitle,
      dependsOnIds,
      parallelGroup,
      planStepText,
    } = params;
    const childShell =
      agent.childThreadId !== null ? shellsById.get(agent.childThreadId as ThreadId) : undefined;
    const title = formatSubagentDisplayTitle(planStepText ?? childShell?.title ?? agent.title);
    const prompt = rawSubagent?.prompt ?? agent.progress ?? null;
    const category = classifyOrchestrationTaskText(`${title} ${prompt ?? ""}`);
    const recommendation = catalogRecommendations[category];

    const providerInstanceId =
      rawSubagent?.providerInstanceId ?? childShell?.providerInstanceId ?? null;
    const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
    const driver = rawSubagent?.driver ?? provider?.driver ?? null;
    const rawModelSlug =
      rawSubagent?.executedModel ??
      agent.model ??
      rawSubagent?.modelSelection?.model ??
      childShell?.modelSelection.model ??
      null;
    const resolvedSlug =
      provider && rawModelSlug
        ? (resolveSelectableModel(provider.driver, rawModelSlug, provider.models) ?? rawModelSlug)
        : rawModelSlug;
    const catalogModel = provider?.models.find((entry) => entry.slug === resolvedSlug);

    const liveStatus =
      childShell && !isOrchestrationV2WorkActive(agent.status) && childShell.activityRunStatus
        ? (childShell.activityRunStatus as RuntimeSubagentStatus)
        : agent.status;
    const taskStatus = mapRuntimeStatusToTaskStatus(liveStatus);
    const usage = agent.usage ?? deriveChildThreadTokenUsage(projection, rawSubagent);

    const preview = subagentDetailPreview({
      status: liveStatus,
      result: agent.result ?? agent.error,
      progress: agent.progress,
    });

    const specificRationale = resolve(
      msg("Model selection rationale not reported by the coordinator."),
    );

    return {
      id: agent.id,
      code,
      title,
      prompt,
      phaseIndex,
      phaseTitle,
      status: taskStatus,
      dispatchState: "dispatched",
      dependsOnIds,
      parallelGroup,
      category,
      categoryLabel: resolve(CATEGORY_LABELS[category]),
      assignedModel: {
        providerInstanceId,
        providerDisplayName: provider?.displayName ?? driver ?? null,
        driver: driver ?? null,
        modelSlug: resolvedSlug,
        modelName: catalogModel?.name ?? resolvedSlug,
        effort: agent.effort,
        isLiveReported: resolvedSlug !== null,
      },
      recommendation: {
        ...recommendation,
        rationale: specificRationale,
      },
      usage,
      progress: agent.progress,
      output: isTerminalSubagentStatus(liveStatus) ? (agent.result ?? preview) : preview,
      error:
        taskStatus === "failed"
          ? (agent.error ?? agent.result ?? resolve(msg("Task execution failed.")))
          : null,
      childThreadId: (agent.childThreadId as ThreadId | null) ?? null,
      subagentId: rawSubagent?.id ?? null,
      origin: rawSubagent?.origin ?? null,
      worktreePath: childShell?.worktreePath ?? null,
      branch: childShell?.branch ?? null,
      startedAt: agent.startedAt,
      completedAt: agent.completedAt,
    };
  };

  for (const group of workflowGroups) {
    let previousPhaseMemberIds: ReadonlyArray<string> = [];
    for (const phase of group.phases) {
      const parallelGroup =
        phase.members.length > 1
          ? resolve(msg("Workflow · {phase}", { phase: phase.title }))
          : null;
      const currentPhaseNodeIds: string[] = [];
      for (const member of phase.members) {
        matchedSubagentIds.add(member.id);
        const code = `T${nodes.length + 1}`;
        const rawSubagent =
          member.parentAgentId !== null
            ? projectedById.get(member.parentAgentId as OrchestrationV2Subagent["id"])
            : undefined;
        const node = buildDispatchedNode({
          code,
          agent: member,
          rawSubagent,
          phaseIndex: phase.index,
          phaseTitle: resolve(
            msg("{workflow} · {phase}", {
              workflow: group.workflow.workflowName ?? resolve(msg("Workflow")),
              phase: phase.title,
            }),
          ),
          dependsOnIds: previousPhaseMemberIds,
          parallelGroup,
        });
        nodes.push(node);
        currentPhaseNodeIds.push(node.code);
      }
      if (currentPhaseNodeIds.length > 0) {
        previousPhaseMemberIds = currentPhaseNodeIds;
      }
    }
  }

  const graphCodes = new Map(
    planSteps.map((step, index) => [step.id, `T${nodes.length + index + 1}`]),
  );
  for (const [stepIndex, step] of planSteps.entries()) {
    const code = `T${nodes.length + 1}`;
    const category = classifyOrchestrationTaskText(step.text);
    const recommendation = catalogRecommendations[category];
    if (step.orchestration) {
      const task = step.orchestration;
      for (const attempt of task.attempts) matchedSubagentIds.add(attempt.taskId);
      const attempt = latestTaskAttempt(step);
      const worker = attempt ? projectedById.get(attempt.taskId) : undefined;
      const runtime = attempt
        ? runtimeSubagents.find((agent) => agent.id === attempt.taskId)
        : undefined;
      const selection = attempt?.modelSelection ?? task.modelSelection;
      const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
      const catalogModel = provider?.models.find((entry) => entry.slug === selection.model);
      const child = worker?.childThreadId ? shellsById.get(worker.childThreadId) : undefined;
      const verified = taskVerified(step);
      const failedVerification =
        task.verification?.taskId === attempt?.taskId && task.verification?.passed === false;
      const depsReady = task.dependsOn.every((id) => {
        const upstream = planSteps.find((entry) => entry.id === id);
        return upstream !== undefined && taskVerified(upstream);
      });
      const status: OrchestrationTaskStatus = verified
        ? "completed"
        : failedVerification
          ? "failed"
          : worker
            ? worker.status === "completed"
              ? "waiting"
              : mapRuntimeStatusToTaskStatus(worker.status)
            : attempt
              ? "waiting"
              : !depsReady
                ? "blocked"
                : input.taskPlanStatus === "draft"
                  ? "waiting"
                  : "planned";
      const reportedAttempts = task.attempts.flatMap((entry) => {
        const usage =
          runtimeSubagents.find((agent) => agent.id === entry.taskId)?.usage ??
          deriveChildThreadTokenUsage(projection, projectedById.get(entry.taskId));
        return usage ? [usage] : [];
      });
      nodes.push({
        id: `plan-step:${step.id}`,
        code,
        title: step.text,
        prompt: task.prompt,
        phaseIndex: 10,
        phaseTitle: resolve(msg("Orchestration Task Graph")),
        status,
        dispatchState: attempt ? "dispatched" : "planned",
        dependsOnIds: task.dependsOn.map((id) => graphCodes.get(id) ?? id),
        dependenciesKnown: true,
        acceptance: task.acceptance,
        verificationEvidence: task.verification?.evidence,
        attemptCount: task.attempts.length,
        attempts: task.attempts,
        ...(attempt && attempt.rationale !== task.rationale
          ? { nextRoute: { modelSelection: task.modelSelection, rationale: task.rationale } }
          : {}),
        parallelGroup: null,
        category,
        categoryLabel: resolve(CATEGORY_LABELS[category]),
        assignedModel: {
          providerInstanceId: selection.instanceId,
          providerDisplayName: provider?.displayName ?? null,
          driver: provider?.driver ?? null,
          modelSlug: worker?.executedModel ?? worker?.model ?? selection.model,
          modelName: catalogModel?.name ?? selection.model,
          effort: runtime?.effort ?? null,
          isLiveReported: attempt !== undefined,
        },
        recommendation: { ...recommendation, rationale: attempt?.rationale ?? task.rationale },
        usage:
          reportedAttempts.length > 0
            ? { totalTokens: reportedAttempts.reduce((sum, entry) => sum + entry.totalTokens, 0) }
            : null,
        progress: verified
          ? resolve(msg("Acceptance checks verified."))
          : worker?.status === "completed"
            ? resolve(msg("Worker completed; acceptance checks await verification."))
            : attempt && !worker
              ? resolve(msg("Worker details are not loaded. The dispatch is recorded in the plan."))
              : !depsReady
                ? resolve(msg("Waiting for verified dependencies."))
                : (runtime?.progress ?? null),
        output: runtime?.result ?? null,
        error: failedVerification
          ? (task.verification?.evidence ?? null)
          : (runtime?.error ?? null),
        childThreadId: worker?.childThreadId ?? attempt?.childThreadId ?? null,
        subagentId: worker?.id ?? attempt?.taskId ?? null,
        origin: worker?.origin ?? (attempt ? "app_owned" : null),
        worktreePath: child?.worktreePath ?? null,
        branch: child?.branch ?? null,
        startedAt: runtime?.startedAt ?? null,
        completedAt: runtime?.completedAt ?? null,
      });
      continue;
    }
    const status: OrchestrationTaskStatus =
      step.status === "completed" ? "completed" : step.status === "running" ? "running" : "planned";

    nodes.push({
      id: `plan-step:${step.id}`,
      code,
      title: step.text,
      prompt: null,
      phaseIndex: 10 + stepIndex,
      phaseTitle:
        step.status === "pending"
          ? resolve(msg("Planned Work (Not Dispatched Yet)"))
          : resolve(msg("Coordinator Plan Steps")),
      status,
      dispatchState: "planned",
      dependsOnIds: [],
      parallelGroup: null,
      category,
      categoryLabel: resolve(CATEGORY_LABELS[category]),
      assignedModel: {
        providerInstanceId: null,
        providerDisplayName: null,
        driver: null,
        modelSlug: null,
        modelName: null,
        effort: null,
        isLiveReported: false,
      },
      recommendation,
      usage: null,
      progress:
        step.status === "running"
          ? resolve(msg("Executing in coordinator plan..."))
          : step.status === "completed"
            ? resolve(msg("Completed in coordinator plan."))
            : resolve(msg("Planned step (not dispatched to a worker thread yet).")),
      output: null,
      error: null,
      childThreadId: null,
      subagentId: null,
      origin: null,
      worktreePath: null,
      branch: null,
      startedAt: step.durationAnchorAt ?? null,
      completedAt: null,
    });
  }

  const remainingAgents = standaloneAgents.filter((agent) => !matchedSubagentIds.has(agent.id));
  for (const agent of remainingAgents) {
    nodes.push(
      buildDispatchedNode({
        code: `T${nodes.length + 1}`,
        agent,
        rawSubagent: projectedById.get(agent.id as OrchestrationV2Subagent["id"]),
        phaseIndex: 100,
        phaseTitle: resolve(msg("Delegated Workers")),
        dependsOnIds: [],
        parallelGroup: null,
      }),
    );
  }

  let plannedOnlyCount = 0;
  let dispatchedCount = 0;
  let runningCount = 0;
  let waitingCount = 0;
  let blockedCount = 0;
  let completedCount = 0;
  let failedCount = 0;
  let totalReportedTokens = 0;
  let reportedUsageTaskCount = 0;
  const parallelGroups = new Set<string>();

  for (const node of nodes) {
    if (node.dispatchState === "planned") plannedOnlyCount += 1;
    else dispatchedCount += 1;

    if (node.status === "running" || node.status === "pending") runningCount += 1;
    else if (node.status === "waiting") waitingCount += 1;
    else if (node.status === "blocked") blockedCount += 1;
    else if (node.status === "completed") completedCount += 1;
    else if (node.status === "failed") failedCount += 1;

    if (node.parallelGroup !== null) parallelGroups.add(node.parallelGroup);
    if (node.usage && node.usage.totalTokens > 0) {
      totalReportedTokens += node.usage.totalTokens;
      reportedUsageTaskCount += 1;
    }
  }

  return {
    coordinatorModel: projection
      ? {
          providerInstanceId: projection.thread.modelSelection.instanceId,
          modelSlug: projection.thread.modelSelection.model,
        }
      : null,
    nodes,
    summary: {
      totalTasks: nodes.length,
      plannedOnlyCount,
      dispatchedCount,
      runningCount,
      waitingCount,
      blockedCount,
      completedCount,
      failedCount,
      parallelLaneCount: parallelGroups.size,
      totalReportedTokens,
      reportedUsageTaskCount,
    },
    catalogRecommendations,
  };
}
