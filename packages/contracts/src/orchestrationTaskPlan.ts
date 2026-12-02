import * as Schema from "effect/Schema";
import {
  CommandId,
  ThreadId,
  IsoDateTime,
  NodeId,
  PlanId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

const Text = (max: number) => TrimmedNonEmptyString.check(Schema.isMaxLength(max));
export const OrchestrationTaskDefinition = Schema.Struct({
  prompt: Text(8_000),
  acceptance: Text(2_000),
  dependsOn: Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(24)),
  modelSelection: ModelSelection,
  rationale: Text(2_000),
  isolation: Schema.Literals(["shared", "worktree"]),
});
export const OrchestrationTaskAttempt = Schema.Struct({
  taskId: NodeId,
  childThreadId: Schema.optional(ThreadId),
  modelSelection: ModelSelection,
  rationale: Text(2_000),
  createdAt: IsoDateTime,
});
export const OrchestrationTaskDetails = Schema.Struct({
  ...OrchestrationTaskDefinition.fields,
  attempts: Schema.Array(OrchestrationTaskAttempt).check(Schema.isMaxLength(3)),
  verification: Schema.optional(
    Schema.Struct({
      taskId: NodeId,
      passed: Schema.Boolean,
      evidence: Text(4_000),
    }),
  ),
});
export type OrchestrationTaskDetails = typeof OrchestrationTaskDetails.Type;
export const OrchestrationTaskPlanPolicy = Schema.Struct({
  maxConcurrent: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 })),
  maxAttempts: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  pausedByUser: Schema.optional(Schema.Literal(true)),
});
export type OrchestrationTaskPlanPolicy = typeof OrchestrationTaskPlanPolicy.Type;
export const OrchestrationTaskPlanRef = Schema.Struct({
  planId: PlanId,
  stepId: TrimmedNonEmptyString,
});
export const OrchestrationTaskPlanNonCreateMutation = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("verify"),
    ...OrchestrationTaskPlanRef.fields,
    taskId: NodeId,
    passed: Schema.Boolean,
    evidence: Text(4_000),
  }),
  Schema.Struct({
    action: Schema.Literal("route"),
    ...OrchestrationTaskPlanRef.fields,
    modelSelection: ModelSelection,
    rationale: Text(2_000),
  }),
  Schema.Struct({ action: Schema.Literal("pause"), planId: PlanId }),
  Schema.Struct({ action: Schema.Literal("resume"), planId: PlanId }),
]);

export const OrchestrationTaskPlanMutation = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("create"),
    planId: PlanId,
    maxConcurrent: OrchestrationTaskPlanPolicy.fields.maxConcurrent,
    maxAttempts: OrchestrationTaskPlanPolicy.fields.maxAttempts,
    steps: Schema.Array(
      Schema.Struct({
        id: TrimmedNonEmptyString,
        text: Text(500),
        ...OrchestrationTaskDefinition.fields,
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(24)),
  }),
  ...OrchestrationTaskPlanNonCreateMutation.members,
]);
export type OrchestrationTaskPlanMutation = typeof OrchestrationTaskPlanMutation.Type;

export const OrchestrationTaskPlanControlInput = Schema.Struct({
  threadId: ThreadId,
  planId: PlanId,
  commandId: CommandId,
  action: Schema.Literals(["pause", "resume", "cancel"]),
});
export type OrchestrationTaskPlanControlInput = typeof OrchestrationTaskPlanControlInput.Type;
export class OrchestrationTaskPlanControlError extends Schema.TaggedError<OrchestrationTaskPlanControlError>()(
  "OrchestrationTaskPlanControlError",
  {
    threadId: ThreadId,
    detail: Schema.String,
  },
) {
  override get message() {
    return this.detail;
  }
}
