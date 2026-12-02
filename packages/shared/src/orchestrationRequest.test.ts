import { expect, it } from "vite-plus/test";
import { removeOrchestrationRequest, withOrchestrationRequest } from "./orchestrationRequest.ts";

it("preserves the user's task through repeated selection and manual deselection", () => {
  const task = "\nFix retry behavior.\nKeep `a < b` and [[context:file-1]] intact.\n";
  const request = withOrchestrationRequest(task);
  expect(request).not.toBe(task);
  expect(withOrchestrationRequest(request)).toBe(request);
  expect(removeOrchestrationRequest(request)).toBe(task);
  expect(removeOrchestrationRequest(task)).toBe(task);
  expect(removeOrchestrationRequest("<t3_orchestration_request>\nunfinished")).toBe(
    "<t3_orchestration_request>\nunfinished",
  );
});

it("tells the coordinator to delegate exploration and route past its own model", () => {
  const request = withOrchestrationRequest("Explore feature ideas for the fork.");
  expect(request).toContain("not do the work yourself");
  expect(request).toContain("exploration, research, brainstorming, ideas");
  expect(request).toContain("route it to a stronger model");
  expect(request).not.toContain(
    "Answer trivial questions, single lookups and atomic edits directly",
  );
});

it("does not tell the coordinator to investigate before dispatching", () => {
  const request = withOrchestrationRequest("Diagnose why retry() never stops.");
  expect(request).toContain("Do not explore the repository yourself first");
  expect(request).not.toContain("Dispatch after locating scope");
  expect(request).toContain("Dispatch without investigating the scope yourself");
});

it("instructs the coordinator to use automatic benchmark-backed model routing", () => {
  const request = withOrchestrationRequest("Implement a new chart view.");
  expect(request).toContain("Automatic model routing is active on the server");
  expect(request).toContain("omit modelSelection and provide routing: { domain, difficulty }");
  expect(request).toContain("orchestrator_capabilities with recommend: { domain, difficulty }");
});
