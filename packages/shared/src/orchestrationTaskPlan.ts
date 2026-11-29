import type {
  OrchestrationTaskPlanMutation,
  OrchestrationTaskPlanPolicy,
  OrchestrationV2PlanArtifact,
  OrchestrationV2PlanStep,
  OrchestrationV2Subagent,
} from "@t3tools/contracts";
import { isOrchestrationV2WorkActive } from "@t3tools/contracts";

export type TaskGraphPlan = Extract<OrchestrationV2PlanArtifact, { kind: "todo_list" }> & {
  readonly orchestration: OrchestrationTaskPlanPolicy;
};

export function taskGraphProblem(
  steps: ReadonlyArray<Pick<OrchestrationV2PlanStep, "id" | "orchestration">>,
): string | null {
  const ids = new Set(steps.map((step) => step.id));
  if (ids.size !== steps.length) return "Task ids must be unique.";
  const resolved = new Set<string>();
  let size = -1;
  let totalText = 0;
  for (const step of steps) {
    const task = step.orchestration;
    if (!task) return "Every graph task needs an execution definition.";
    if (new Set(task.dependsOn).size !== task.dependsOn.length)
      return "Dependencies must be unique.";
    for (const dependency of task.dependsOn) {
      if (!ids.has(dependency)) return `Unknown dependency ${dependency}.`;
      if (dependency === step.id) return "A task cannot depend on itself.";
    }
    totalText += task.prompt.length + task.acceptance.length + task.rationale.length;
  }
  if (totalText > 48_000) return "The task graph exceeds the 48,000-character brief budget.";
  while (resolved.size !== size) {
    size = resolved.size;
    for (const step of steps) {
      if (step.orchestration!.dependsOn.every((id) => resolved.has(id))) resolved.add(step.id);
    }
  }
  return resolved.size === steps.length ? null : "Task dependencies contain a cycle.";
}

export function latestTaskAttempt(step: OrchestrationV2PlanStep) {
  return step.orchestration?.attempts.at(-1);
}

export function taskVerified(step: OrchestrationV2PlanStep): boolean {
  const attempt = latestTaskAttempt(step);
  return (
    attempt !== undefined &&
    step.orchestration?.verification?.taskId === attempt.taskId &&
    step.orchestration.verification.passed
  );
}

export function taskDispatchProblem(
  plan: TaskGraphPlan,
  stepId: string,
  workers: ReadonlyArray<Pick<OrchestrationV2Subagent, "id" | "status">>,
): string | null {
  if (plan.status !== "active") return "The task graph is not active. Resume it before dispatch.";
  const step = plan.steps.find((entry) => entry.id === stepId);
  if (!step?.orchestration) return `Unknown graph task ${stepId}.`;
  if (taskVerified(step)) return "This task is already verified.";
  const byId = new Map(workers.map((worker) => [worker.id, worker]));
  const previous = latestTaskAttempt(step);
  if (previous) {
    const worker = byId.get(previous.taskId);
    if (!worker || isOrchestrationV2WorkActive(worker.status))
      return "The previous task attempt is still unresolved.";
    if (
      worker.status === "completed" &&
      step.orchestration.verification?.taskId !== previous.taskId
    )
      return "Verify the completed attempt before retrying.";
  }
  if (step.orchestration.attempts.length >= plan.orchestration.maxAttempts)
    return "This task has exhausted its attempt budget.";
  if (previous?.rationale === step.orchestration.rationale)
    return "Record a new routing or retry rationale before another attempt.";
  for (const id of step.orchestration.dependsOn) {
    const upstream = plan.steps.find((entry) => entry.id === id);
    if (
      !upstream ||
      !taskVerified(upstream) ||
      byId.get(latestTaskAttempt(upstream)!.taskId)?.status !== "completed"
    )
      return `Dependency ${id} is not verified.`;
  }
  const active = plan.steps.filter((entry) => {
    const attempt = latestTaskAttempt(entry);
    return (
      attempt !== undefined &&
      (!byId.has(attempt.taskId) || isOrchestrationV2WorkActive(byId.get(attempt.taskId)!.status))
    );
  }).length;
  return active >= plan.orchestration.maxConcurrent
    ? "The task graph is at its concurrency limit."
    : null;
}

export function taskMutationProblem(
  plan: TaskGraphPlan,
  mutation: Exclude<OrchestrationTaskPlanMutation, { action: "create" }>,
  workers: ReadonlyArray<Pick<OrchestrationV2Subagent, "id" | "status">>,
): string | null {
  if (mutation.action === "pause" || mutation.action === "resume") return null;
  const step = plan.steps.find((entry) => entry.id === mutation.stepId);
  if (!step?.orchestration) return `Unknown graph task ${mutation.stepId}.`;
  const attempt = latestTaskAttempt(step);
  const worker = attempt && workers.find((entry) => entry.id === attempt.taskId);
  if (attempt && (!worker || isOrchestrationV2WorkActive(worker.status)))
    return "The task attempt must settle before verification or rerouting.";
  if (mutation.action === "verify") {
    if (!attempt || attempt.taskId !== mutation.taskId)
      return "Verification must name the latest task attempt.";
    if (mutation.passed && worker?.status !== "completed")
      return "Only a completed attempt can pass verification.";
    if (
      taskVerified(step) &&
      !mutation.passed &&
      plan.steps.some(
        (entry) =>
          entry.orchestration?.dependsOn.includes(step.id) &&
          entry.orchestration.attempts.length > 0,
      )
    )
      return "A dispatched dependent already relies on this verification.";
    return null;
  }
  if (taskVerified(step)) return "Verified work cannot be rerouted.";
  if (
    attempt &&
    worker?.status === "completed" &&
    step.orchestration.verification?.taskId !== attempt.taskId
  )
    return "Verify the completed attempt before rerouting.";
  return step.orchestration.attempts.length >= plan.orchestration.maxAttempts
    ? "This task has exhausted its attempt budget."
    : null;
}
