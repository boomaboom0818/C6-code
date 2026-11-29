import { useAtomValue } from "@effect/atom-react";
import { deriveOrchestrationWorkspaceState } from "@t3tools/client-runtime/state/orchestration-workspace";
import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { uuidv4 } from "../../lib/uuid";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

export function OrchestrationTaskGraph(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onOpen: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const statuses = {
    planned: gt("Planned"),
    pending: gt("Pending"),
    running: gt("Running"),
    waiting: gt("Waiting"),
    blocked: gt("Blocked"),
    completed: gt("Completed"),
    failed: gt("Failed"),
    cancelled: gt("Cancelled"),
    interrupted: gt("Interrupted"),
  };
  const thread = useAtomValue(environmentThreadDetails.quietThreadAtom(props));
  const control = useAtomCommand(threadEnvironment.controlTaskPlan);
  const canControl = useAtomValue(
    threadEnvironment.controlTaskPlan.permissionAtom(props.environmentId),
  );
  const [busy, setBusy] = useState(false);
  const projection = thread?.projection ?? null;
  const ordinals = new Map(projection?.runs.map((run) => [run.id, run.ordinal]));
  const plans =
    projection?.plans.filter(
      (plan) => plan.kind === "todo_list" && plan.orchestration && plan.status !== "superseded",
    ) ?? [];
  const plan = [...plans].sort((a, b) => {
    const activeA = a.status === "active" || a.status === "draft";
    const activeB = b.status === "active" || b.status === "draft";
    return (
      Number(activeB) - Number(activeA) ||
      (ordinals.get(b.runId!) ?? 0) - (ordinals.get(a.runId!) ?? 0)
    );
  })[0];
  if (plan?.kind !== "todo_list" || !plan.orchestration) return null;
  const workspace = deriveOrchestrationWorkspaceState(
    {
      projection,
      planSteps: plan.steps,
      taskPlanStatus: plan.status,
      providers: [],
      relationshipShells: [],
    },
    messages,
  );
  const change = async (action: "pause" | "resume" | "cancel") => {
    if (!canControl || busy) return;
    setBusy(true);
    await control({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        planId: plan.id,
        action,
        commandId: CommandId.make(uuidv4()),
      },
    }).finally(() => setBusy(false));
  };
  return (
    <View className="gap-3 border-b border-border py-4">
      <Text className="font-t3-semibold text-base">
        <T>Orchestration task graph</T>
      </Text>
      <Text className="text-sm text-foreground-muted">
        {plan.status === "draft"
          ? gt("Dispatch paused")
          : plan.status === "completed"
            ? gt("All acceptance checks verified")
            : gt("Dispatch active")}
      </Text>
      {plan.status !== "completed" ? (
        <View className="flex-row flex-wrap gap-2">
          <Button
            label={plan.status === "draft" ? gt("Resume dispatch") : gt("Pause dispatch")}
            disabled={!canControl || busy}
            onPress={() => void change(plan.status === "draft" ? "resume" : "pause")}
          />
          <Button
            label={gt("Cancel workers")}
            tone="danger"
            disabled={!canControl || busy}
            onPress={() => void change("cancel")}
          />
        </View>
      ) : null}
      {workspace.nodes
        .filter((node) => node.dependenciesKnown)
        .map((node) => (
          <View key={node.id} className="gap-1 rounded-xl border border-border p-3">
            <Text className="font-t3-semibold">
              {node.code}: {node.title}
            </Text>
            <Text className="text-sm">{statuses[node.status]}</Text>
            <Text className="text-sm text-foreground-muted">
              {node.progress ?? node.categoryLabel}
            </Text>
            <Text className="text-sm">{node.assignedModel.modelName}</Text>
            <Text className="text-sm text-foreground-muted">{node.recommendation.rationale}</Text>
            <Text className="text-sm">
              {node.dependsOnIds.length
                ? gt("Depends on: {deps}", { deps: node.dependsOnIds.join(", ") })
                : gt("Root task")}
            </Text>
            <Text className="text-sm">{node.acceptance}</Text>
            {node.verificationEvidence ? (
              <Text className="text-sm text-foreground-muted">{node.verificationEvidence}</Text>
            ) : null}
            {node.error ? <Text className="text-sm text-danger">{node.error}</Text> : null}
            {node.output ? (
              <Text numberOfLines={8} className="text-sm">
                {node.output}
              </Text>
            ) : null}
            {node.nextRoute ? (
              <Text className="text-sm text-foreground-muted">
                {gt("Next model: {model}", { model: node.nextRoute.modelSelection.model })}
                {"\n"}
                {node.nextRoute.rationale}
              </Text>
            ) : null}
            <Text className="text-sm text-foreground-muted">
              {node.usage
                ? gt("{tokens} tokens reported", { tokens: node.usage.totalTokens })
                : gt("No token usage reported by provider")}
            </Text>
            {node.attempts?.map((attempt, index) => (
              <View key={attempt.taskId} className="gap-1 pt-2">
                <Text className="text-sm">
                  {gt("Attempt {number}: {model}", {
                    number: index + 1,
                    model: attempt.modelSelection.model,
                  })}
                </Text>
                <Text className="text-sm text-foreground-muted">{attempt.rationale}</Text>
                {attempt.childThreadId ? (
                  <Button
                    label={gt("Inspect attempt")}
                    onPress={() => props.onOpen(attempt.childThreadId!)}
                  />
                ) : null}
              </View>
            ))}
          </View>
        ))}
    </View>
  );
}
