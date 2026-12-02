import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "@effect/vitest";
import {
  IsoDateTime,
  ModelBenchmarkDataset,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { createOverrideRateTable } from "../../usage/usagePricing.ts";
import { DEFAULT_MODEL_BENCHMARK_DATASET } from "./modelBenchmarks.ts";
import {
  canonicalizeModelId,
  mergeBenchmarkDataset,
  rankModelsForStep,
  resolveBillingMode,
  type RoutingCandidateInput,
} from "./modelRouting.ts";

const decodeBenchmarkDataset = Schema.decodeUnknownSync(ModelBenchmarkDataset);
const NOW_MS = Date.parse("2026-12-01T12:00:00.000Z");
const isoAtOffset = (offsetMs: number): IsoDateTime =>
  IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(NOW_MS + offsetMs)));

interface MakeProviderOptions {
  readonly instanceId?: ProviderInstanceId;
  readonly driver?: ProviderDriverKind;
  readonly enabled?: boolean;
  readonly auth?: ServerProvider["auth"];
  readonly usageLimits?: ServerProvider["usageLimits"];
}

function makeProvider(options: MakeProviderOptions = {}): ServerProvider {
  const driver = options.driver ?? ProviderDriverKind.make("codex");
  return {
    instanceId: options.instanceId ?? ProviderInstanceId.make(driver),
    driver,
    enabled: options.enabled ?? true,
    installed: true,
    version: null,
    status: "ready",
    auth: options.auth ?? { status: "authenticated", type: "oauth" },
    checkedAt: isoAtOffset(0),
    models: [],
    slashCommands: [],
    skills: [],
    ...(options.usageLimits !== undefined ? { usageLimits: options.usageLimits } : {}),
  };
}

function makeModel(
  slug: string,
  overrides: Partial<ServerProviderModel> = {},
): ServerProviderModel {
  return {
    slug,
    name: overrides.name ?? slug,
    isCustom: false,
    capabilities: null,
    ...overrides,
  };
}

function makeCandidate(
  provider: ServerProvider,
  model: ServerProviderModel,
  overrides: Partial<RoutingCandidateInput> = {},
): RoutingCandidateInput {
  return {
    provider,
    model,
    canRunChildTask: true,
    constraints: [],
    isFavorite: false,
    isInheritedProvider: false,
    ...overrides,
  };
}

const SAMPLE_DATASET: ModelBenchmarkDataset = {
  benchmarks: [
    {
      id: "swe-bench-pro",
      name: "SWE-bench Pro",
      domains: ["backend", "agentic-coding"],
      metric: "% resolved",
      higherIsBetter: true,
      scaleMax: 100,
      saturated: false,
    },
    {
      id: "design-arena",
      name: "Design Arena",
      domains: ["visual-design", "frontend"],
      metric: "Elo",
      higherIsBetter: true,
      saturated: false,
    },
    {
      id: "creative-writing-v3",
      name: "Creative Writing v3",
      domains: ["writing"],
      metric: "score",
      higherIsBetter: true,
      scaleMax: 100,
      saturated: false,
    },
    {
      id: "price-output-per-mtok",
      name: "Output price",
      domains: [],
      metric: "USD per 1M output tokens",
      higherIsBetter: false,
    },
  ],
  scores: [
    {
      model: "gpt-6.2-sol",
      benchmark: "swe-bench-pro",
      score: 82,
      sourceType: "independent",
      reportedDate: "2026-11-20",
    },
    {
      model: "claude-opus-5-5",
      benchmark: "swe-bench-pro",
      score: 79,
      sourceType: "independent",
      reportedDate: "2026-11-20",
    },
    {
      model: "deepseek-v4.1-flash",
      benchmark: "swe-bench-pro",
      score: 58,
      sourceType: "independent",
      reportedDate: "2026-11-20",
    },
    {
      model: "gemini-4-neon",
      benchmark: "design-arena",
      score: 1480,
      sourceType: "leaderboard",
      reportedDate: "2026-11-20",
    },
    {
      model: "gpt-6.2-sol",
      benchmark: "design-arena",
      score: 1320,
      sourceType: "leaderboard",
      reportedDate: "2026-11-20",
    },
    {
      model: "claude-opus-5-5",
      benchmark: "creative-writing-v3",
      score: 92,
      sourceType: "independent",
      reportedDate: "2026-11-20",
    },
    {
      model: "gpt-6.2-sol",
      benchmark: "creative-writing-v3",
      score: 74,
      sourceType: "independent",
      reportedDate: "2026-11-20",
    },
    {
      model: "deepseek-v4.1-flash",
      benchmark: "price-output-per-mtok",
      score: 0.4,
      sourceType: "independent",
      reportedDate: "2026-11-20",
    },
  ],
};

describe("modelRouting", () => {
  it("resolves billing mode from per-instance override first, then auth/driver heuristic", () => {
    const codexSub = makeProvider({ driver: ProviderDriverKind.make("codex") });
    expect(resolveBillingMode(codexSub)).toBe("subscription");
    expect(
      resolveBillingMode(codexSub, {
        driver: ProviderDriverKind.make("codex"),
        billingMode: "metered",
      }),
    ).toBe("metered");

    const claudeApiKey = makeProvider({
      driver: ProviderDriverKind.make("claudeAgent"),
      auth: { status: "authenticated", type: "apiKey" },
    });
    expect(resolveBillingMode(claudeApiKey)).toBe("metered");

    const opencode = makeProvider({
      driver: ProviderDriverKind.make("opencode"),
      auth: { status: "authenticated" },
    });
    expect(resolveBillingMode(opencode)).toBe("metered");
  });

  it("canonicalizes prefixed, free, and future family models", () => {
    const known = new Set(["deepseek-v4.1-flash", "claude-opus-5-5", "gpt-6.2-sol"]);
    expect(canonicalizeModelId("opencode/deepseek-v4.1-flash-free", known)).toEqual({
      canonicalId: "deepseek-v4.1-flash",
      confidence: "measured",
    });
    expect(canonicalizeModelId("bitdeer/deepseek-ai/DeepSeek-V4.1-Flash-1017", known)).toEqual({
      canonicalId: "deepseek-v4.1-flash",
      confidence: "measured",
    });
    expect(canonicalizeModelId("claude-opus-6-0", known)).toEqual({
      canonicalId: "claude-opus-5-5",
      confidence: "inferred",
    });
    expect(canonicalizeModelId("brand-new-unknown-model", known)).toEqual({
      canonicalId: null,
      confidence: "none",
    });
  });

  it("hard-filters disabled, legacy, zero-spend-cap, and exhausted models unless reset is imminent", () => {
    const disabledProvider = makeProvider({
      instanceId: ProviderInstanceId.make("disabled"),
      enabled: false,
    });
    const exhaustedProvider = makeProvider({
      instanceId: ProviderInstanceId.make("exhausted"),
      usageLimits: {
        checkedAt: isoAtOffset(0),
        windows: [
          {
            id: "weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 98,
            resetsAt: isoAtOffset(4 * 60 * 60 * 1000),
          },
        ],
      },
    });
    const imminentResetProvider = makeProvider({
      instanceId: ProviderInstanceId.make("imminent"),
      usageLimits: {
        checkedAt: isoAtOffset(0),
        windows: [
          {
            id: "session",
            kind: "session",
            label: "5h session",
            usedPercent: 97,
            resetsAt: isoAtOffset(5 * 60 * 1000),
          },
        ],
      },
    });

    const result = rankModelsForStep({
      requirement: { domain: "backend", difficulty: "hard" },
      dataset: SAMPLE_DATASET,
      nowMs: NOW_MS,
      candidates: [
        makeCandidate(disabledProvider, makeModel("gpt-6.2-sol"), {
          canRunChildTask: false,
          constraints: ["Provider instance is disabled."],
        }),
        makeCandidate(exhaustedProvider, makeModel("claude-opus-5-5")),
        makeCandidate(imminentResetProvider, makeModel("claude-opus-5", { isLegacy: true })),
        makeCandidate(imminentResetProvider, makeModel("gpt-6.2-sol")),
      ],
    });

    expect(result.excluded).toHaveLength(3);
    expect(result.ranked).toHaveLength(1);
    expect(result.recommended?.providerInstanceId).toBe("imminent");
    expect(result.recommended?.model).toBe("gpt-6.2-sol");
  });

  it("prefers relaxed subscription over heavily burned weekly subscription when both pass the capability gate", () => {
    // 60% used on day 1 of a 7-day window -> high burn ratio (~4.2)
    const heavyBurnCodex = makeProvider({
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      usageLimits: {
        checkedAt: isoAtOffset(0),
        windows: [
          {
            id: "weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 60,
            windowDurationMins: 10_080,
            resetsAt: isoAtOffset(6 * 24 * 60 * 60 * 1000),
          },
        ],
      },
    });
    // 60% used with 10 minutes left -> low burn ratio (~0.60)
    const almostResetClaude = makeProvider({
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      usageLimits: {
        checkedAt: isoAtOffset(0),
        windows: [
          {
            id: "session",
            kind: "session",
            label: "5h session",
            usedPercent: 60,
            windowDurationMins: 300,
            resetsAt: isoAtOffset(10 * 60 * 1000),
          },
        ],
      },
    });

    const result = rankModelsForStep({
      requirement: { domain: "backend", difficulty: "hard" },
      dataset: SAMPLE_DATASET,
      nowMs: NOW_MS,
      candidates: [
        makeCandidate(heavyBurnCodex, makeModel("gpt-6.2-sol")),
        makeCandidate(almostResetClaude, makeModel("claude-opus-5-5")),
      ],
    });

    expect(result.recommended?.model).toBe("claude-opus-5-5");
    expect(result.ranked[0]!.quotaPressure!).toBeLessThan(result.ranked[1]!.quotaPressure!);
  });

  it("does not discount a provider that reports no usage window", () => {
    // 8% used two days into a weekly window -> clearly under pace.
    const reportingClaude = makeProvider({
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      usageLimits: {
        checkedAt: isoAtOffset(0),
        windows: [
          {
            id: "weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 8,
            windowDurationMins: 10_080,
            resetsAt: isoAtOffset(5 * 24 * 60 * 60 * 1000),
          },
        ],
      },
    });
    const silentAntigravity = makeProvider({
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
    });

    const result = rankModelsForStep({
      requirement: { domain: "backend", difficulty: "hard" },
      dataset: SAMPLE_DATASET,
      nowMs: NOW_MS,
      candidates: [
        makeCandidate(silentAntigravity, makeModel("claude-opus-5-5"), {
          isFavorite: true,
          isInheritedProvider: true,
        }),
        makeCandidate(reportingClaude, makeModel("claude-opus-5-5")),
      ],
    });

    const silent = result.ranked.find((entry) => entry.providerInstanceId === "antigravity");
    expect(silent?.billingMode).toBe("subscription");
    expect(silent?.quotaPressure).toBe(1);
    expect(result.recommended?.providerInstanceId).toBe("claudeAgent");
  });

  it("picks domain specialists for visual-design and writing tasks", () => {
    const provider = makeProvider({ instanceId: ProviderInstanceId.make("antigravity") });

    const designResult = rankModelsForStep({
      requirement: { domain: "visual-design", difficulty: "hard" },
      dataset: SAMPLE_DATASET,
      nowMs: NOW_MS,
      candidates: [
        makeCandidate(provider, makeModel("gpt-6.2-sol")),
        makeCandidate(provider, makeModel("gemini-4-neon")),
      ],
    });
    expect(designResult.recommended?.model).toBe("gemini-4-neon");

    const writingResult = rankModelsForStep({
      requirement: { domain: "writing", difficulty: "hard" },
      dataset: SAMPLE_DATASET,
      nowMs: NOW_MS,
      candidates: [
        makeCandidate(provider, makeModel("gpt-6.2-sol")),
        makeCandidate(provider, makeModel("claude-opus-5-5")),
      ],
    });
    expect(writingResult.recommended?.model).toBe("claude-opus-5-5");
  });

  it("picks free or cheap metered models for mechanical tasks when they pass the gate", () => {
    const opencode = makeProvider({
      instanceId: ProviderInstanceId.make("opencode"),
      driver: ProviderDriverKind.make("opencode"),
      auth: { status: "authenticated" },
    });
    const codex = makeProvider({
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      usageLimits: {
        checkedAt: isoAtOffset(0),
        windows: [
          {
            id: "weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 40,
            windowDurationMins: 10_080,
            resetsAt: isoAtOffset(5 * 24 * 60 * 60 * 1000),
          },
        ],
      },
    });

    const overrideRateTable = createOverrideRateTable({
      "gpt-6.2-sol": {
        inputCostPerMillionTokens: 10,
        outputCostPerMillionTokens: 30,
      },
    });

    const result = rankModelsForStep({
      requirement: { domain: "backend", difficulty: "mechanical" },
      dataset: SAMPLE_DATASET,
      overrideRateTable,
      nowMs: NOW_MS,
      candidates: [
        makeCandidate(codex, makeModel("gpt-6.2-sol")),
        makeCandidate(opencode, makeModel("opencode/deepseek-v4.1-flash-free")),
      ],
    });

    expect(result.recommended?.model).toBe("opencode/deepseek-v4.1-flash-free");
    expect(result.recommended?.effectiveCost).toBe(0);
  });

  it("adjusts capability with local verification history and supports config overrides for new models", () => {
    const merged = mergeBenchmarkDataset(SAMPLE_DATASET, {
      scores: [
        {
          model: "future-model-x",
          benchmark: "swe-bench-pro",
          score: 95,
          sourceType: "independent",
          reportedDate: "2026-12-01",
        },
      ],
    });

    const provider = makeProvider({ instanceId: ProviderInstanceId.make("codex") });
    const withNewModel = rankModelsForStep({
      requirement: { domain: "backend", difficulty: "hard" },
      dataset: merged,
      nowMs: NOW_MS,
      candidates: [
        makeCandidate(provider, makeModel("gpt-6.2-sol")),
        makeCandidate(provider, makeModel("future-model-x")),
      ],
    });
    expect(withNewModel.recommended?.model).toBe("future-model-x");

    const afterLocalFailures = rankModelsForStep({
      requirement: { domain: "backend", difficulty: "hard" },
      dataset: merged,
      nowMs: NOW_MS,
      verificationHistory: [
        { model: "future-model-x", domain: "backend", passed: false },
        { model: "future-model-x", domain: "backend", passed: false },
        { model: "future-model-x", domain: "backend", passed: false },
        { model: "future-model-x", domain: "backend", passed: false },
      ],
      candidates: [
        makeCandidate(provider, makeModel("gpt-6.2-sol")),
        makeCandidate(provider, makeModel("future-model-x")),
      ],
    });
    expect(afterLocalFailures.recommended?.model).toBe("gpt-6.2-sol");
  });

  it("accounts for tokens-per-task verbosity, speed, vision/context filters, and reasoning effort options", () => {
    const richDataset: ModelBenchmarkDataset = {
      ...SAMPLE_DATASET,
      benchmarks: [
        ...SAMPLE_DATASET.benchmarks,
        {
          id: "aa-tokens-per-suite",
          name: "Tokens per suite",
          domains: [],
          metric: "millions of output tokens",
          higherIsBetter: false,
        },
        {
          id: "output-tokens-per-second",
          name: "Output speed",
          domains: [],
          metric: "tokens/sec",
          higherIsBetter: true,
        },
      ],
      scores: [
        ...SAMPLE_DATASET.scores,
        // gpt-6.2-sol is 3x more verbose than claude-opus-5-5
        {
          model: "gpt-6.2-sol",
          benchmark: "aa-tokens-per-suite",
          score: 90,
          sourceType: "independent",
        },
        {
          model: "claude-opus-5-5",
          benchmark: "aa-tokens-per-suite",
          score: 30,
          sourceType: "independent",
        },
        {
          model: "claude-opus-5-5",
          benchmark: "output-tokens-per-second",
          score: 120,
          sourceType: "independent",
        },
        {
          model: "gpt-6.2-sol",
          benchmark: "output-tokens-per-second",
          score: 45,
          sourceType: "independent",
        },
      ],
      modelSpecs: {
        "gpt-6.2-sol": { supportsVision: true, contextWindowTokens: 400_000 },
        "claude-opus-5-5": { supportsVision: true, contextWindowTokens: 1_000_000 },
        "deepseek-v4.1-flash": { supportsVision: false, contextWindowTokens: 128_000 },
      },
    };

    const apiProvider = makeProvider({
      instanceId: ProviderInstanceId.make("api"),
      driver: ProviderDriverKind.make("opencode"),
      auth: { status: "authenticated", type: "apiKey" },
    });

    // Same per-token price, but gpt-6.2-sol uses 3x as many output tokens -> claude-opus-5-5 wins!
    const equalRates = createOverrideRateTable({
      "gpt-6.2-sol": { inputCostPerMillionTokens: 5, outputCostPerMillionTokens: 15 },
      "claude-opus-5-5": { inputCostPerMillionTokens: 5, outputCostPerMillionTokens: 15 },
    });

    const effortCaps = {
      optionDescriptors: [
        {
          id: "reasoning_effort",
          label: "Reasoning Effort",
          type: "select" as const,
          role: "reasoning" as const,
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
      ],
    };

    const verbosityResult = rankModelsForStep({
      requirement: {
        domain: "backend",
        difficulty: "hard",
        requireVision: true,
        requiredContextTokens: 200_000,
      },
      dataset: richDataset,
      overrideRateTable: equalRates,
      nowMs: NOW_MS,
      candidates: [
        makeCandidate(apiProvider, makeModel("gpt-6.2-sol", { capabilities: effortCaps })),
        makeCandidate(apiProvider, makeModel("claude-opus-5-5", { capabilities: effortCaps })),
        makeCandidate(apiProvider, makeModel("deepseek-v4.1-flash")),
      ],
    });

    // deepseek-v4.1-flash is excluded for both lacking vision and small context window
    expect(verbosityResult.excluded).toHaveLength(1);
    expect(verbosityResult.excluded[0]!.model).toBe("deepseek-v4.1-flash");
    // claude-opus-5-5 wins because 1/3rd the output tokens per task at equal token rate
    expect(verbosityResult.recommended?.model).toBe("claude-opus-5-5");
    expect(verbosityResult.recommended?.recommendedOptions).toEqual([
      { id: "reasoning_effort", value: "high" },
    ]);
    expect(verbosityResult.recommended?.outputTokensPerSecond).toBe(120);
  });

  it("prevents a 1-benchmark free model from beating broadly benchmarked frontier models on hard tasks", () => {
    const decoded = decodeBenchmarkDataset(DEFAULT_MODEL_BENCHMARK_DATASET);
    const antigravity = makeProvider({
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
    });
    const opencode = makeProvider({
      instanceId: ProviderInstanceId.make("opencode"),
      driver: ProviderDriverKind.make("opencode"),
      auth: { status: "authenticated" },
    });

    const result = rankModelsForStep({
      requirement: { domain: "writing", difficulty: "hard" },
      dataset: decoded,
      nowMs: NOW_MS,
      candidates: [
        makeCandidate(opencode, makeModel("opencode/flint-40b-free")),
        makeCandidate(antigravity, makeModel("gemini-4-neon")),
        makeCandidate(antigravity, makeModel("claude-opus-5-5")),
      ],
    });

    expect(result.recommended?.model).not.toBe("opencode/flint-40b-free");
    expect(result.recommended?.benchmarkCount).toBeGreaterThanOrEqual(2);
  });

  it("validates the bundled default benchmark dataset against the schema and ranks real models across domains", () => {
    const decoded = decodeBenchmarkDataset(DEFAULT_MODEL_BENCHMARK_DATASET);
    expect(decoded.benchmarks.length).toBeGreaterThanOrEqual(100);
    expect(decoded.scores.length).toBeGreaterThanOrEqual(2000);

    const provider = makeProvider({ instanceId: ProviderInstanceId.make("codex") });
    const candidates = [
      makeCandidate(provider, makeModel("gpt-6.2-sol")),
      makeCandidate(provider, makeModel("claude-opus-5-5")),
      makeCandidate(provider, makeModel("gemini-4-neon")),
      makeCandidate(provider, makeModel("grok-4.7")),
      makeCandidate(provider, makeModel("deepseek-v4.1-flash")),
    ];

    for (const domain of [
      "backend",
      "math",
      "physics",
      "writing",
      "visual-design",
      "ml-research",
    ]) {
      const result = rankModelsForStep({
        requirement: { domain, difficulty: "hard" },
        dataset: decoded,
        nowMs: NOW_MS,
        candidates,
      });
      expect(result.recommended).not.toBeNull();
      expect(result.recommended!.capabilityConfidence).toBe("measured");
      expect(result.recommended!.benchmarkCount).toBeGreaterThan(0);
    }
  });

  describe("effort levels", () => {
    const effortModel = makeModel("alpha-1", {
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Effort",
            type: "select",
            role: "reasoning",
            options: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium", isDefault: true },
              { id: "max", label: "Max" },
            ],
          },
        ],
      },
    });

    const effortDataset = (alpha: {
      readonly low: number;
      readonly medium: number;
      readonly max: number;
    }): ModelBenchmarkDataset => ({
      benchmarks: ["bench-a", "bench-b"].map((id) => ({
        id,
        name: id,
        domains: ["backend"],
        metric: "% resolved",
        higherIsBetter: true,
        scaleMax: 100,
      })),
      scores: [
        ...["bench-a", "bench-b"].flatMap((benchmark) => [
          ...(["low", "medium", "max"] as const).map((effort) => ({
            model: "alpha-1",
            benchmark,
            score: alpha[effort],
            effort,
            sourceType: "independent" as const,
            reportedDate: "2026-11-01",
          })),
          ...[
            ["peer-a", 70],
            ["peer-b", 60],
            ["peer-c", 50],
          ].map(([model, score]) => ({
            model: String(model),
            benchmark,
            score: Number(score),
            sourceType: "independent" as const,
            reportedDate: "2026-11-01",
          })),
        ]),
        ...["alpha-1", "peer-a", "peer-b", "peer-c"].map((model) => ({
          model,
          benchmark: "aa-tokens-per-suite",
          score: 100,
          effort: "max" as const,
          sourceType: "independent" as const,
        })),
      ],
    });

    const rank = (dataset: ModelBenchmarkDataset, difficulty: "mechanical" | "routine" | "hard") =>
      rankModelsForStep({
        requirement: { domain: "backend", difficulty },
        dataset,
        nowMs: NOW_MS,
        candidates: [makeCandidate(makeProvider(), effortModel)],
      });

    it("runs a hard step below max effort when the data shows that level clears the bar", () => {
      const result = rank(effortDataset({ low: 40, medium: 68, max: 70 }), "hard");

      expect(result.ranked).toHaveLength(1);
      expect(result.recommended?.recommendedOptions).toEqual([{ id: "effort", value: "medium" }]);
      expect(result.recommended?.reason).toContain("medium effort, 2/2 measured at it");
    });

    it("keeps max effort for hard steps when lower effort measurably falls short", () => {
      const dataset = effortDataset({ low: 30, medium: 45, max: 70 });

      expect(rank(dataset, "hard").recommended?.recommendedOptions).toEqual([
        { id: "effort", value: "max" },
      ]);
      expect(rank(dataset, "mechanical").recommended?.recommendedOptions).not.toEqual([
        { id: "effort", value: "max" },
      ]);
    });

    it("keeps hard steps within 2 points of the model's best effort but lets routine steps drop lower", () => {
      const dataset = effortDataset({ low: 40, medium: 64, max: 70 });

      expect(rank(dataset, "hard").recommended?.recommendedOptions).toEqual([
        { id: "effort", value: "max" },
      ]);
      expect(rank(dataset, "routine").recommended?.recommendedOptions).toEqual([
        { id: "effort", value: "medium" },
      ]);
    });

    it("does not climb a chain of near-tied effort costs to the priciest level", () => {
      const dataset: ModelBenchmarkDataset = {
        ...effortDataset({ low: 60, medium: 64, max: 70 }),
      };
      const withHigh: ModelBenchmarkDataset = {
        ...dataset,
        scores: [
          ...dataset.scores,
          ...["bench-a", "bench-b"].map((benchmark) => ({
            model: "alpha-1",
            benchmark,
            score: 67,
            effort: "high" as const,
            sourceType: "independent" as const,
            reportedDate: "2026-11-01",
          })),
        ],
      };
      const fourLevels = makeModel("alpha-1", {
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Effort",
              type: "select",
              role: "reasoning",
              options: ["max", "high", "medium", "low"].map((id) => ({ id, label: id })),
            },
          ],
        },
      });

      const result = rankModelsForStep({
        requirement: { domain: "backend", difficulty: "mechanical" },
        dataset: withHigh,
        nowMs: NOW_MS,
        candidates: [makeCandidate(makeProvider(), fourLevels)],
      });

      // Neighbouring levels are within the cost tie band, but low and max are not.
      expect(result.recommended?.recommendedOptions).toEqual([{ id: "effort", value: "medium" }]);
    });
  });
});
