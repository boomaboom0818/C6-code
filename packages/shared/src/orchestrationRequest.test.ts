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
