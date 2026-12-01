import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import {
  deriveOrchestrationWorkspaceState,
  type OrchestrationTaskStatus,
} from "@t3tools/client-runtime/state/orchestration-workspace";
import {
  CommandId,
  NodeId,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckCircle2Icon,
  CircleDotIcon,
  ClockIcon,
  NetworkIcon,
  SquareIcon,
  XCircleIcon,
} from "lucide-react";
import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";

import type { ComposerThreadTarget } from "../../composerDraftStore";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { openSideThread } from "../../lib/sideChatPane";
import { cn, randomUUID } from "../../lib/utils";
import { findLatestTaskList } from "../../session-logic";
import { useQuietThreadProjection, useThreadRelationshipShells } from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

function StatusIcon({ status }: { readonly status: OrchestrationTaskStatus }) {
  if (status === "completed")
    return <CheckCircle2Icon className="size-4 text-success" aria-hidden />;
  if (status === "failed") return <XCircleIcon className="size-4 text-destructive" aria-hidden />;
  if (status === "running" || status === "pending")
    return <CircleDotIcon className="size-4 text-info" aria-hidden />;
  return <ClockIcon className="size-4 text-muted-foreground" aria-hidden />;
}

export function OrchestrationWorkspacePanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly environmentId: EnvironmentId;
  readonly composerDraftTarget: ComposerThreadTarget;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const trigger = useSideThreadTrigger();
  const projection = useQuietThreadProjection(props.threadRef)?.projection ?? null;
  const relationshipShells = useThreadRelationshipShells(props.threadRef);
  const providers = useEnvironmentProviders().get(props.environmentId) ?? [];
  const [selectedPlanId, setSelectedPlanId] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | "planned" | "dispatched">("all");
  const [busy, setBusy] = useState(false);
  const [controlError, setControlError] = useState<string | null>(null);
  const controlTaskPlan = useAtomCommand(threadEnvironment.controlTaskPlan, {
    reportFailure: false,
  });
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const canControl = useAtomValue(
    threadEnvironment.controlTaskPlan.permissionAtom(props.environmentId),
  );
  const canStop = canControl;
  const defaultPlan = findLatestTaskList(projection);
  const graphPlans =
    projection?.plans.flatMap((plan) =>
      plan.kind === "todo_list" && plan.orchestration && plan.status !== "superseded" ? [plan] : [],
    ) ?? [];
  const plan =
    graphPlans.find((entry) => entry.id === selectedPlanId) ??
    graphPlans.find((entry) => entry.id === defaultPlan?.id) ??
    graphPlans.at(-1) ??
    defaultPlan;
  const graphTaskIds = new Set(
    plan?.kind === "todo_list"
      ? plan.steps.flatMap(
          (step) => step.orchestration?.attempts.map((attempt) => attempt.taskId) ?? [],
        )
      : [],
  );
  const scopedProjection =
    projection && plan?.orchestration
      ? {
          ...projection,
          subagents: projection.subagents.filter((agent) => graphTaskIds.has(agent.id)),
        }
      : projection;
  const state = deriveOrchestrationWorkspaceState(
    {
      projection: scopedProjection,
      planSteps: plan?.steps ?? [],
      providers,
      relationshipShells,
      taskPlanStatus: plan?.status,
    },
    messages,
  );
  const visibleNodes = state.nodes.filter(
    (node) =>
      filter === "all" ||
      (filter === "planned" ? node.dispatchState === "planned" : node.dispatchState !== "planned"),
  );
  const selectedNode =
    visibleNodes.find((node) => node.id === selectedNodeId) ?? visibleNodes[0] ?? null;
  const statuses = {
    planned: gt("Planned"),
    pending: gt("Pending"),
    running: gt("Running"),
    waiting: gt("Waiting"),
    blocked: gt("Blocked"),
    completed: gt("Verified"),
    failed: gt("Failed"),
    cancelled: gt("Cancelled"),
    interrupted: gt("Interrupted"),
  };
  const changePlan = async (action: "pause" | "resume" | "cancel") => {
    if (!plan?.orchestration || busy || !canControl) return;
    setBusy(true);
    setControlError(null);
    const result = await controlTaskPlan({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadRef.threadId,
        planId: plan.id,
        action,
        commandId: CommandId.make(randomUUID()),
      },
    }).finally(() => setBusy(false));
    if (result._tag === "Failure")
      setControlError(gt("Could not update orchestration. Try again."));
  };
  const stopWorker = async () => {
    if (!selectedNode?.subagentId || busy || !canStop) return;
    setBusy(true);
    setControlError(null);
    const result = await interruptTurn({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadRef.threadId,
        subagentId: NodeId.make(selectedNode.subagentId),
      },
    }).finally(() => setBusy(false));
    if (result._tag === "Failure") setControlError(gt("Could not stop worker. Try again."));
  };
  const openWorker = (threadId: ThreadId, intent: SideThreadOpenIntent) =>
    openSideThread({
      threadRef: scopeThreadRef(props.environmentId, threadId),
      panelRef: props.threadRef,
      intent,
      navigate: (ref) =>
        void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) }),
    });
  return (
    <div
      data-testid="orchestration-workspace-panel"
      className="flex h-full min-h-0 flex-col text-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border p-3">
        <div className="flex items-center gap-2">
          <NetworkIcon className="size-4" aria-hidden />
          <h2 className="font-semibold">
            <T>Orchestration</T>
          </h2>
        </div>
        {plan?.orchestration ? (
          <Badge variant={plan.status === "completed" ? "success" : "secondary"} size="sm">
            {plan.status === "completed"
              ? gt("Verified")
              : plan.status === "draft"
                ? gt("Paused")
                : gt("Active")}
          </Badge>
        ) : null}
      </div>
      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-4 p-3">
          {graphPlans.length > 1 ? (
            <Select
              value={plan?.id ?? ""}
              onValueChange={(id) => {
                setSelectedPlanId(id);
                setSelectedNodeId(null);
              }}
            >
              <SelectTrigger size="sm" aria-label={gt("Task graph")}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {graphPlans.map((entry) => (
                  <SelectItem key={entry.id} value={entry.id}>
                    {entry.steps[0]?.text ?? entry.id}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          {plan?.orchestration ? (
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">
                {gt("Up to {concurrent} workers, {attempts} attempts per task", {
                  concurrent: plan.orchestration.maxConcurrent,
                  attempts: plan.orchestration.maxAttempts,
                })}
              </p>
              {plan.status !== "completed" ? (
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!canControl || busy}
                    onClick={() => void changePlan(plan.status === "draft" ? "resume" : "pause")}
                  >
                    {plan.status === "draft" ? gt("Resume dispatch") : gt("Pause dispatch")}
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!canControl || busy}
                    onClick={() => void changePlan("cancel")}
                  >
                    <SquareIcon className="size-3" aria-hidden />
                    <T>Cancel workers</T>
                  </Button>
                </div>
              ) : null}
              {plan.status === "draft" ? (
                <p className="text-xs text-muted-foreground">
                  <T>
                    Dispatch is paused. Existing workers can finish; resume to continue the graph.
                  </T>
                </p>
              ) : null}
            </div>
          ) : null}
          {controlError ? (
            <p role="alert" className="text-xs text-destructive">
              {controlError}
            </p>
          ) : null}
          {state.nodes.length === 0 ? (
            <div className="space-y-2 py-6 text-muted-foreground">
              <p>
                <T>No task graph or delegated workers yet.</T>
              </p>
              <p className="text-xs">
                <T>
                  Choose Orchestrate in the composer model picker, then send your task. The selected
                  model coordinates: it records task boundaries, model choices, and acceptance
                  checks before dispatching work.
                </T>
              </p>
            </div>
          ) : (
            <>
              <p className="text-xs text-muted-foreground">
                {gt("{dispatched} dispatched, {planned} planned", {
                  dispatched: state.summary.dispatchedCount,
                  planned: state.summary.plannedOnlyCount,
                })}
              </p>
              <div className="flex flex-wrap gap-1" role="group" aria-label={gt("Filter tasks")}>
                <Button
                  size="xs"
                  variant={filter === "all" ? "secondary" : "ghost"}
                  onClick={() => setFilter("all")}
                >
                  <T>All</T>
                </Button>
                <Button
                  size="xs"
                  variant={filter === "planned" ? "secondary" : "ghost"}
                  onClick={() => setFilter("planned")}
                >
                  <T>Planned</T>
                </Button>
                <Button
                  size="xs"
                  variant={filter === "dispatched" ? "secondary" : "ghost"}
                  onClick={() => setFilter("dispatched")}
                >
                  <T>Dispatched</T>
                </Button>
              </div>
              <div className="space-y-2" aria-label={gt("Tasks")}>
                {visibleNodes.map((node) => (
                  <button
                    key={node.id}
                    type="button"
                    aria-pressed={node.id === selectedNode?.id}
                    onClick={() => setSelectedNodeId(node.id)}
                    className={cn(
                      "flex w-full gap-2 rounded-lg border p-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      node.id === selectedNode?.id
                        ? "border-ring bg-accent/30"
                        : "border-border hover:bg-accent/20",
                    )}
                  >
                    <StatusIcon status={node.status} />
                    <div className="min-w-0 flex-1 space-y-1">
                      <p className="font-medium">
                        {node.code}: {node.title}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {node.dependenciesKnown
                          ? statuses[node.status]
                          : node.status === "completed"
                            ? gt("Completed")
                            : statuses[node.status]}
                        {" · "}
                        {node.assignedModel.modelName ?? gt("Unassigned")}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {node.dependsOnIds.length
                          ? gt("Depends on: {deps}", { deps: node.dependsOnIds.join(", ") })
                          : node.dependenciesKnown
                            ? gt("Independent task")
                            : gt("Dependencies not reported")}
                      </p>
                    </div>
                  </button>
                ))}
              </div>
              {visibleNodes.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  <T>No tasks match this filter.</T>
                </p>
              ) : null}
            </>
          )}
          {selectedNode ? (
            <section
              className="space-y-3 border-t border-border pt-4"
              aria-label={gt("Task details")}
            >
              <h3 className="font-semibold">
                {selectedNode.code}: {selectedNode.title}
              </h3>
              <div className="space-y-1">
                <p className="text-xs font-medium">
                  <T>Model and routing reason</T>
                </p>
                <p>{selectedNode.assignedModel.modelName ?? gt("Unassigned")}</p>
                <p className="text-xs text-muted-foreground">
                  {selectedNode.recommendation.rationale}
                </p>
              </div>
              {selectedNode.nextRoute ? (
                <div>
                  <p className="text-xs font-medium">
                    <T>Next routing decision</T>
                  </p>
                  <p>{selectedNode.nextRoute.modelSelection.model}</p>
                  <p className="text-xs text-muted-foreground">
                    {selectedNode.nextRoute.rationale}
                  </p>
                </div>
              ) : null}
              {selectedNode.acceptance ? (
                <div className="space-y-1">
                  <p className="text-xs font-medium">
                    <T>Acceptance checks</T>
                  </p>
                  <p className="whitespace-pre-wrap text-xs">{selectedNode.acceptance}</p>
                </div>
              ) : null}
              {selectedNode.verificationEvidence ? (
                <div className="space-y-1">
                  <p className="text-xs font-medium">
                    <T>Verification evidence</T>
                  </p>
                  <p className="whitespace-pre-wrap text-xs text-muted-foreground">
                    {selectedNode.verificationEvidence}
                  </p>
                </div>
              ) : null}
              {selectedNode.error ? (
                <p role="alert" className="whitespace-pre-wrap text-xs text-destructive">
                  {selectedNode.error}
                </p>
              ) : null}
              {selectedNode.progress ? (
                <p className="whitespace-pre-wrap text-xs text-muted-foreground">
                  {selectedNode.progress}
                </p>
              ) : null}
              {selectedNode.output ? (
                <div className="space-y-1">
                  <p className="text-xs font-medium">
                    <T>Worker output</T>
                  </p>
                  <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words text-xs">
                    {selectedNode.output}
                  </pre>
                </div>
              ) : null}
              <p className="text-xs text-muted-foreground">
                {selectedNode.usage
                  ? gt("{tokens} worker tokens reported", {
                      tokens: selectedNode.usage.totalTokens.toLocaleString(),
                    })
                  : gt("Token usage not reported")}
              </p>
              {selectedNode.branch || selectedNode.worktreePath ? (
                <p className="break-all text-xs text-muted-foreground">
                  {selectedNode.branch ?? selectedNode.worktreePath}
                </p>
              ) : null}
              <div className="flex flex-wrap gap-2">
                {selectedNode.childThreadId ? (
                  <Button
                    size="xs"
                    variant="outline"
                    {...trigger((intent) => openWorker(selectedNode.childThreadId!, intent))}
                  >
                    <ArrowUpRightIcon className="size-3" aria-hidden />
                    <T>Inspect worker</T>
                  </Button>
                ) : null}
                {selectedNode.subagentId &&
                ["pending", "running", "waiting"].includes(selectedNode.status) ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!canStop || busy}
                    onClick={() => void stopWorker()}
                  >
                    <T>Stop worker</T>
                  </Button>
                ) : null}
              </div>
              {selectedNode.attempts?.length ? (
                <div className="space-y-2">
                  <p className="text-xs font-medium">
                    <T>Attempt history</T>
                  </p>
                  {selectedNode.attempts.map((attempt, index) => (
                    <div
                      key={attempt.taskId}
                      className="space-y-1 rounded-md border border-border p-2"
                    >
                      <p className="text-xs">
                        {gt("Attempt {number}: {model}", {
                          number: index + 1,
                          model: attempt.modelSelection.model,
                        })}
                      </p>
                      <p className="text-xs text-muted-foreground">{attempt.rationale}</p>
                      {attempt.childThreadId ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          {...trigger((intent) => openWorker(attempt.childThreadId!, intent))}
                        >
                          <T>Inspect attempt</T>
                        </Button>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : null}
            </section>
          ) : null}
        </div>
      </ScrollArea>
    </div>
  );
}
