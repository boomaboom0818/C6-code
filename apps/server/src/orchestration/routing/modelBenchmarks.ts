import type { ModelBenchmarkDataset, ModelBenchmarkOverrides } from "@t3tools/contracts";
import rawDefaultDataset from "./modelBenchmarks.default.json" with { type: "json" };
import { mergeBenchmarkDataset } from "./modelRouting.ts";

export const DEFAULT_MODEL_BENCHMARK_DATASET: ModelBenchmarkDataset =
  rawDefaultDataset as unknown as ModelBenchmarkDataset;

export function loadMergedBenchmarkDataset(
  overrides?: ModelBenchmarkOverrides,
): ModelBenchmarkDataset {
  return mergeBenchmarkDataset(DEFAULT_MODEL_BENCHMARK_DATASET, overrides);
}
