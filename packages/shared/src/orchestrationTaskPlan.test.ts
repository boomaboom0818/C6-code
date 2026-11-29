import { describe, expect, it } from "vite-plus/test";
import {
  NodeId,
  PlanId,
  ProviderInstanceId,
  ThreadId,
  TrimmedNonEmptyString,
  type OrchestrationV2PlanStep,
} from "@t3tools/contracts";
import {
  taskDispatchProblem,
  taskGraphProblem,
  taskMutationProblem,
  type TaskGraphPlan,
} from "./orchestrationTaskPlan.ts";

const selection = {
  instanceId: ProviderInstanceId.make("worker"),
  model: "code-model",
  options: [],
};
function step(id: string, dependsOn: string[] = []): OrchestrationV2PlanStep {
  return {
    id: TrimmedNonEmptyString.make(id),
    text: TrimmedNonEmptyString.make(id),
    status: "pending",
    orchestration: {
      prompt: "Implement the bounded change.",
      acceptance: "The focused regression passes.",
      dependsOn,
      modelSelection: selection,
      rationale: "Matches the task requirements.",
      isolation: "shared",
      attempts: [],
    },
  };
}
function plan(steps: OrchestrationV2PlanStep[]): TaskGraphPlan {
  return {
    id: PlanId.make("graph"),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: NodeId.make("root"),
    kind: "todo_list",
    status: "active",
    steps,
    orchestration: { maxConcurrent: 2, maxAttempts: 2, revision: 1 },
  };
}
function attempted(task: OrchestrationV2PlanStep, passed?: boolean): OrchestrationV2PlanStep {
  const taskId = NodeId.make(`worker:${task.id}`);
  return {
    ...task,
    orchestration: {
      ...task.orchestration!,
      attempts: [
        {
          taskId,
          modelSelection: selection,
          rationale: task.orchestration!.rationale,
          createdAt: "2026-11-28T00:00:00.000Z",
        },
      ],
      ...(passed === undefined
        ? {}
        : { verification: { taskId, passed, evidence: "Focused check result" } }),
    },
  };
}

describe("durable task graph invariants", () => {
  it("rejects invalid dependency graphs and oversized briefs", () => {
    expect(taskGraphProblem([step("a"), step("b", ["a"])])).toBeNull();
    for (const steps of [
      [step("a"), step("a")],
      [step("a", ["missing"])],
      [step("a", ["a"])],
      [step("a", ["b"]), step("b", ["a"])],
      [step("a"), step("b", ["a", "a"])],
    ])
      expect(taskGraphProblem(steps)).not.toBeNull();
    const task = step("a");
    expect(
      taskGraphProblem([
        { ...task, orchestration: { ...task.orchestration!, prompt: "x".repeat(48_001) } },
      ]),
    ).toContain("budget");
  });
  it("gates dependencies on verified completed attempts, not claimed plan status", () => {
    const downstream = step("b", ["a"]);
    const worker = { id: NodeId.make("worker:a"), status: "completed" as const };
    expect(taskDispatchProblem(plan([attempted(step("a")), downstream]), "b", [worker])).toContain(
      "not verified",
    );
    expect(
      taskDispatchProblem(plan([attempted(step("a"), true), downstream]), "b", [worker]),
    ).toBeNull();
    expect(
      taskDispatchProblem(plan([attempted(step("a"), true), downstream]), "b", [
        { ...worker, status: "failed" },
      ]),
    ).toContain("not verified");
  });
  it("rejects duplicate dispatch, unresolved workers, exhausted retries and paused graphs", () => {
    const a = attempted(step("a"));
    const graph = plan([a]);
    expect(taskDispatchProblem(graph, "a", [])).toContain("unresolved");
    expect(
      taskDispatchProblem(graph, "a", [{ id: NodeId.make("worker:a"), status: "running" }]),
    ).toContain("unresolved");
    expect(
      taskDispatchProblem(graph, "a", [{ id: NodeId.make("worker:a"), status: "completed" }]),
    ).toContain("Verify");
    expect(
      taskDispatchProblem(graph, "a", [{ id: NodeId.make("worker:a"), status: "failed" }]),
    ).toContain("rationale");
    expect(
      taskDispatchProblem(
        plan([
          {
            ...a,
            orchestration: {
              ...a.orchestration!,
              rationale: "Use the newly observed failing check to repair only the retry bound.",
            },
          },
        ]),
        "a",
        [{ id: NodeId.make("worker:a"), status: "failed" }],
      ),
    ).toBeNull();
    const finalAttempt = { ...graph, orchestration: { ...graph.orchestration, maxAttempts: 1 } };
    expect(
      taskDispatchProblem(finalAttempt, "a", [{ id: NodeId.make("worker:a"), status: "running" }]),
    ).toContain("unresolved");
    expect(
      taskDispatchProblem(finalAttempt, "a", [
        { id: NodeId.make("worker:a"), status: "completed" },
      ]),
    ).toContain("Verify");
    expect(
      taskDispatchProblem(finalAttempt, "a", [{ id: NodeId.make("worker:a"), status: "failed" }]),
    ).toContain("budget");
    expect(taskDispatchProblem({ ...graph, status: "draft" }, "a", [])).toContain("not active");
    expect(taskDispatchProblem(plan([attempted(step("a"), true)]), "a", [])).toContain(
      "already verified",
    );
  });
  it("enforces concurrency and rejects false or stale verification", () => {
    const a = attempted(step("a"));
    const graph = {
      ...plan([a, step("b")]),
      orchestration: { maxConcurrent: 1, maxAttempts: 2, revision: 1 },
    };
    expect(
      taskDispatchProblem(graph, "b", [{ id: NodeId.make("worker:a"), status: "running" }]),
    ).toContain("concurrency");
    const mutation = {
      action: "verify" as const,
      planId: graph.id,
      stepId: a.id,
      taskId: NodeId.make("worker:a"),
      passed: true,
      evidence: "Check passed",
    };
    expect(
      taskMutationProblem(graph, mutation, [{ id: mutation.taskId, status: "failed" }]),
    ).toContain("Only a completed");
    expect(
      taskMutationProblem(graph, { ...mutation, taskId: NodeId.make("stale") }, [
        { id: NodeId.make("worker:a"), status: "completed" },
      ]),
    ).toContain("latest");
    expect(
      taskMutationProblem(graph, mutation, [{ id: mutation.taskId, status: "completed" }]),
    ).toBeNull();
  });
});
