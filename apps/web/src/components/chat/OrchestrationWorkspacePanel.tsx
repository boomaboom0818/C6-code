import { useAtomValue } from "@effect/atom-react";
import * as DateTime from "effect/DateTime";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import {
  deriveOrchestrationWorkspaceState,
  type OrchestrationTaskStatus,
  type OrchestrationWorkspaceNode,
} from "@t3tools/client-runtime/state/orchestration-workspace";
import {
  CommandId,
  NodeId,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import {
  layoutOrchestrationTaskGraphCanvas,
  routeOrchestrationTaskGraphEdges,
} from "@t3tools/client-runtime/state/orchestration-task-graph-layout";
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
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [view, setView] = useState<"graph" | "list">("graph");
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
  const allGraphPlans =
    projection?.plans.flatMap((plan) =>
      plan.kind === "todo_list" && plan.orchestration ? [plan] : [],
    ) ?? [];
  const graphPlans = allGraphPlans.filter((entry) => entry.status !== "superseded");
  const plan =
    graphPlans.find((entry) => entry.id === defaultPlan?.id) ?? graphPlans.at(-1) ?? defaultPlan;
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
  const graphBands = allGraphPlans.length
    ? allGraphPlans.map((graphPlan) => {
        const taskIds = new Set(
          graphPlan.steps.flatMap(
            (step) => step.orchestration?.attempts.map((attempt) => attempt.taskId) ?? [],
          ),
        );
        const graphState = deriveOrchestrationWorkspaceState(
          {
            projection: projection
              ? {
                  ...projection,
                  subagents: projection.subagents.filter((agent) => taskIds.has(agent.id)),
                }
              : null,
            planSteps: graphPlan.steps,
            providers,
            relationshipShells,
            taskPlanStatus: graphPlan.status,
          },
          messages,
        );
        const run = projection?.runs.find((entry) => entry.id === graphPlan.runId);
        return {
          planId: graphPlan.id,
          createdAt: run ? DateTime.formatIso(run.requestedAt) : null,
          nodes: graphState.nodes.filter(
            (node) =>
              filter === "all" ||
              (filter === "planned"
                ? node.dispatchState === "planned"
                : node.dispatchState !== "planned"),
          ),
        };
      })
    : [{ planId: plan?.id ?? "default", nodes: visibleNodes }];
  const graphNodes = graphBands.flatMap((band) => band.nodes);
  const activeNodes = view === "graph" ? graphNodes : visibleNodes;
  const selectedNode = activeNodes.find((node) => node.id === selectedNodeId) ?? null;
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
  const renderTaskDetails = (selectedNode: OrchestrationWorkspaceNode) => {
    return (
      <section className="space-y-3 border-t border-border pt-4" aria-label={gt("Task details")}>
        <Button size="xs" variant="ghost" onClick={() => setSelectedNodeId(null)}>
          <T>Close details</T>
        </Button>
        <h3 className="font-semibold">
          {selectedNode.code}: {selectedNode.title}
        </h3>
        <p className="text-xs">{statuses[selectedNode.status]}</p>
        <p className="text-xs text-muted-foreground">
          {selectedNode.dependsOnIds.length
            ? gt("Depends on: {deps}", { deps: selectedNode.dependsOnIds.join(", ") })
            : selectedNode.dependenciesKnown
              ? gt("Independent task")
              : gt("Dependencies not reported")}
        </p>
        <div className="space-y-1">
          <p className="text-xs font-medium">
            <T>Model and routing reason</T>
          </p>
          <p>{selectedNode.assignedModel.modelName ?? gt("Unassigned")}</p>
          <p className="text-xs text-muted-foreground">{selectedNode.recommendation.rationale}</p>
        </div>
        {selectedNode.nextRoute ? (
          <div>
            <p className="text-xs font-medium">
              <T>Next routing decision</T>
            </p>
            <p>{selectedNode.nextRoute.modelSelection.model}</p>
            <p className="text-xs text-muted-foreground">{selectedNode.nextRoute.rationale}</p>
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
              <div key={attempt.taskId} className="space-y-1 rounded-md border border-border p-2">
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
    );
  };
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
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <div className="flex flex-1 flex-col gap-4 p-3">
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
          {(view === "graph" ? graphNodes.length : state.nodes.length) === 0 ? (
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
              <div
                className="flex flex-wrap items-center gap-1"
                role="group"
                aria-label={gt("Task view")}
              >
                <Button
                  size="xs"
                  variant={view === "graph" ? "secondary" : "ghost"}
                  aria-pressed={view === "graph"}
                  onClick={() => setView("graph")}
                >
                  <T>Graph</T>
                </Button>
                <Button
                  size="xs"
                  variant={view === "list" ? "secondary" : "ghost"}
                  aria-pressed={view === "list"}
                  onClick={() => setView("list")}
                >
                  <T>List</T>
                </Button>
              </div>
              {view === "graph" ? (
                <TaskGraphView
                  nodes={graphNodes}
                  bands={graphBands}
                  selectedNodeId={selectedNode?.id ?? null}
                  onSelect={(id) => setSelectedNodeId(id === selectedNodeId ? null : id)}
                />
              ) : (
                <div className="space-y-2" aria-label={gt("Tasks")}>
                  {visibleNodes.map((node) => (
                    <button
                      key={node.id}
                      type="button"
                      aria-pressed={node.id === selectedNode?.id}
                      onClick={() => setSelectedNodeId(node.id === selectedNodeId ? null : node.id)}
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
              )}
              {activeNodes.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  <T>No tasks match this filter.</T>
                </p>
              ) : null}
            </>
          )}
          {selectedNode ? renderTaskDetails(selectedNode) : null}
        </div>
      </div>
    </div>
  );
}

export const TASK_GRAPH_COLUMN_GAP = 56;

export function TaskGraphView({
  nodes,
  bands = [{ planId: "default", nodes }],
  selectedNodeId,
  onSelect,
}: {
  readonly nodes: ReadonlyArray<OrchestrationWorkspaceNode>;
  readonly bands?: ReadonlyArray<{
    readonly planId: string;
    readonly createdAt?: string | null | undefined;
    readonly nodes: ReadonlyArray<OrchestrationWorkspaceNode>;
  }>;
  readonly selectedNodeId: string | null;
  readonly onSelect: (id: string) => void;
}) {
  const gt = useGT();
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const layout = layoutOrchestrationTaskGraphCanvas(
    bands.map((band) => {
      const idsByCode = new Map(band.nodes.map((node) => [node.code, node.id]));
      return {
        planId: band.planId,
        createdAt: band.createdAt,
        nodes: band.nodes.map((node) => ({
          id: node.id,
          createdAt: node.attempts?.at(-1)?.createdAt ?? node.startedAt,
          dependsOnIds: node.dependsOnIds.flatMap((code) => {
            const id = idsByCode.get(code);
            return id ? [id] : [];
          }),
        })),
      };
    }),
  );
  const routes = routeOrchestrationTaskGraphEdges(
    layout.nodes.map((node) => ({ ...node, id: node.nodeId })),
    layout.edges,
    layout,
  );
  return (
    <div
      data-testid="task-graph-canvas"
      className="min-h-40 min-w-0 flex-1 overflow-auto"
      aria-label={gt("Task graph")}
    >
      <div
        className="relative"
        style={{ position: "relative", width: layout.width, height: layout.height }}
      >
        <svg
          className="pointer-events-none absolute inset-0"
          width={layout.width}
          height={layout.height}
          aria-hidden="true"
        >
          {routes.map((edge) => {
            const source = layout.nodes.find((node) => node.nodeId === edge.from)!;
            const target = layout.nodes.find((node) => node.nodeId === edge.to)!;
            const stubEnd = (x: number, y: number, direction: 1 | -1) => {
              let length = Math.min(
                TASK_GRAPH_COLUMN_GAP / 2,
                direction === 1 ? layout.width - x : x,
              );
              for (const card of layout.nodes) {
                if (y <= card.y || y >= card.y + card.height) continue;
                const distance = direction === 1 ? card.x - x : x - (card.x + card.width);
                if (distance >= 0) length = Math.min(length, distance);
                else if (x > card.x && x < card.x + card.width) length = 0;
              }
              return x + direction * length;
            };
            const sourceX = source.x + source.width;
            const sourceY = source.y + source.height / 2;
            const targetX = target.x;
            const targetY = target.y + target.height / 2;
            const d = edge.unrouted
              ? `M ${sourceX} ${sourceY} L ${stubEnd(sourceX, sourceY, 1)} ${sourceY} M ${stubEnd(targetX, targetY, -1)} ${targetY} L ${targetX} ${targetY}`
              : edge.points
                  .map((point, i) => `${i === 0 ? "M" : "L"} ${point.x} ${point.y}`)
                  .join(" ");
            return (
              <path
                key={`${edge.from}-${edge.to}`}
                data-testid="task-graph-edge"
                d={d}
                fill="none"
                stroke="currentColor"
                strokeDasharray={edge.unrouted ? "4 4" : undefined}
                className={cn("text-muted-foreground", edge.unrouted && "pointer-events-auto")}
              >
                {edge.unrouted ? (
                  <title>{gt("There is no clear path between these tasks.")}</title>
                ) : null}
              </path>
            );
          })}
        </svg>
        {layout.nodes.map((position) => {
          const node = byId.get(position.nodeId)!;
          return (
            <button
              key={position.nodeId}
              type="button"
              data-testid="task-graph-node"
              aria-pressed={position.nodeId === selectedNodeId}
              onClick={() => onSelect(position.nodeId)}
              style={{
                position: "absolute",
                boxSizing: "border-box",
                left: position.x,
                top: position.y,
                width: position.width,
                height: position.height,
              }}
              className={cn(
                "absolute flex gap-2 overflow-hidden rounded-lg border bg-background p-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                position.nodeId === selectedNodeId
                  ? "border-ring bg-accent/30"
                  : "border-border hover:bg-accent/20",
              )}
            >
              <StatusIcon status={node.status} />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">
                  {node.code}: {node.title}
                </span>
                {node.attemptCount != null ? (
                  <span className="text-xs text-muted-foreground">
                    {gt("{count} attempts", { count: node.attemptCount })}
                  </span>
                ) : null}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
