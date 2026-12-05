import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "@effect/vitest";
import {
  IsoDateTime,
  ModelBenchmarkDataset,
  type ModelEffortLevel,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { createOverrideRateTable, parseRateTable } from "../../usage/usagePricing.ts";
import { DEFAULT_MODEL_BENCHMARK_DATASET } from "./modelBenchmarks.ts";
import {
  canonicalizeModelId,
  mergeBenchmarkDataset,
  rankModelsForStep,
  resolveBillingMode,
  type RoutingCandidateInput,
} from "./modelRouting.ts";

const decodeBenchmarkDataset = Schema.decodeUnknownSync(ModelBenchmarkDataset);
const FIXTURE_SOURCE = "https://example.com/benchmark-results";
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
      source: FIXTURE_SOURCE,
      reportedDate: "2026-11-20",
    },
    {
      model: "claude-opus-5-5",
      benchmark: "swe-bench-pro",
      score: 79,
      sourceType: "independent",
      source: FIXTURE_SOURCE,
      reportedDate: "2026-11-20",
    },
    {
      model: "deepseek-v4.1-flash",
      benchmark: "swe-bench-pro",
      score: 58,
      sourceType: "independent",
      source: FIXTURE_SOURCE,
      reportedDate: "2026-11-20",
    },
    {
      model: "gemini-4-neon",
      benchmark: "design-arena",
      score: 1480,
      sourceType: "leaderboard",
      source: FIXTURE_SOURCE,
      reportedDate: "2026-11-20",
    },
    {
      model: "gpt-6.2-sol",
      benchmark: "design-arena",
      score: 1320,
      sourceType: "leaderboard",
      source: FIXTURE_SOURCE,
      reportedDate: "2026-11-20",
    },
    {
      model: "claude-opus-5-5",
      benchmark: "creative-writing-v3",
      score: 92,
      sourceType: "independent",
      source: FIXTURE_SOURCE,
      reportedDate: "2026-11-20",
    },
    {
      model: "gpt-6.2-sol",
      benchmark: "creative-writing-v3",
      score: 74,
      sourceType: "independent",
      source: FIXTURE_SOURCE,
      reportedDate: "2026-11-20",
    },
    {
      model: "deepseek-v4.1-flash",
      benchmark: "price-output-per-mtok",
      score: 0.4,
      sourceType: "independent",
      source: FIXTURE_SOURCE,
      reportedDate: "2026-11-20",
    },
    ...["gpt-6.2-sol", "claude-opus-5-5"].map((model) => ({
      model,
      benchmark: "price-output-per-mtok",
      score: 10,
      sourceType: "independent" as const,
      source: FIXTURE_SOURCE,
      reportedDate: "2026-11-20",
    })),
  ],
};

/** Each model scores the same on `count` (default 10) benchmarks in one domain. */
function domainDataset(
  entries: ReadonlyArray<readonly [model: string, score: number, count?: number]>,
): ModelBenchmarkDataset {
  const size = Math.max(...entries.map(([, , count = 10]) => count));
  const benchmarks = Array.from({ length: size }, (_, index) => ({
    id: `bench-${index}`,
    name: `bench-${index}`,
    domains: ["backend"],
    metric: "% resolved",
    higherIsBetter: true,
    scaleMax: 100,
  }));
  return {
    benchmarks,
    scores: entries.flatMap(([model, score, count = 10]) =>
      benchmarks.slice(0, count).map(({ id }) => ({
        model,
        benchmark: id,
        score,
        sourceType: "independent" as const,
        source: FIXTURE_SOURCE,
        reportedDate: "2026-11-20",
      })),
    ),
  };
}

describe("modelRouting", () => {
  describe("sourced routing data", () => {
    const rank = (
      provider: ServerProvider,
      slugs: readonly string[],
      options: Partial<Parameters<typeof rankModelsForStep>[0]> = {},
    ) =>
      rankModelsForStep({
        requirement: { domain: "coding", difficulty: "mechanical" },
        dataset: DEFAULT_MODEL_BENCHMARK_DATASET,
        nowMs: NOW_MS,
        candidates: slugs.map((slug) => makeCandidate(provider, makeModel(slug))),
        ...options,
      });

    it("uses published input, output, and cached input rates", () => {
      const provider = makeProvider({ auth: { status: "authenticated", type: "apiKey" } });
      const result = rank(provider, ["gpt-6.2-astra"], {
        requirement: {
          domain: "coding",
          difficulty: "mechanical",
          estimatedInputTokens: 20_000,
          estimatedCachedInputTokens: 10_000,
          estimatedOutputTokens: 100,
        },
      });
      expect(result.recommended?.estimatedCostUsd).toBeCloseTo(
        (10_000 * 8 + 10_000 * 0.4 + 100 * 40 * result.recommended!.verbosityMultiplier!) /
          1_000_000,
        8,
      );
    });

    it("bills cached input at the input rate when the registry omits its rate", () => {
      const provider = makeProvider({ auth: { status: "authenticated", type: "apiKey" } });
      const requirement = {
        domain: "coding",
        estimatedInputTokens: 1_000,
        estimatedOutputTokens: 0,
      };
      const rateTable = parseRateTable({
        "registry-model": { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 },
      });
      const uncached = rank(provider, ["registry-model"], { requirement, rateTable });
      const cached = rank(provider, ["registry-model"], {
        requirement: { ...requirement, estimatedCachedInputTokens: 500 },
        rateTable,
      });
      expect(uncached.recommended?.estimatedCostUsd).toBeCloseTo(0.001, 8);
      expect(cached.recommended?.estimatedCostUsd).toBeCloseTo(0.001, 8);
      expect(cached.recommended?.reason).toContain("cached input billed at input rate");
    });

    it("prefers overrides, then the newest complete pricing row", () => {
      const provider = makeProvider({ auth: { status: "authenticated", type: "apiKey" } });
      const estimate = (
        date: string,
        overrideRateTable?: ReturnType<typeof createOverrideRateTable>,
      ) =>
        rank(provider, ["gpt-6.2-sol"], {
          requirement: { domain: "coding", estimatedInputTokens: 1_000, estimatedOutputTokens: 0 },
          rateTable: parseRateTable({
            "gpt-6.2-sol": { input_cost_per_token: 100e-6, output_cost_per_token: 10e-6 },
          }),
          rateTableFetchedAtMs: Date.parse(date),
          ...(overrideRateTable === undefined ? {} : { overrideRateTable }),
        }).recommended!;
      const older = estimate("2026-12-02");
      const newer = estimate("2026-12-04");
      const override = estimate(
        "2026-12-04",
        createOverrideRateTable({
          "gpt-6.2-sol": { inputCostPerMillionTokens: 3, outputCostPerMillionTokens: 10 },
        }),
      );
      expect(older.estimatedCostUsd).toBeCloseTo(0.002, 8);
      expect(older.reason).toContain("as of 2026-12-03");
      expect(newer.estimatedCostUsd).toBeCloseTo(0.1, 8);
      expect(newer.reason).toContain("LiteLLM fetched 2026-12-04");
      expect(override.estimatedCostUsd).toBeCloseTo(0.003, 8);
      expect(override.reason).toContain("usagePriceOverrides");
    });

    it("leaves output-only prices unknown and ranks them behind known prices", () => {
      const provider = makeProvider({ auth: { status: "authenticated", type: "apiKey" } });
      const result = rank(provider, ["deepseek-v4.1-flash", "gpt-6.2-sol"], {
        dataset: SAMPLE_DATASET,
        overrideRateTable: createOverrideRateTable({
          "gpt-6.2-sol": { inputCostPerMillionTokens: 100, outputCostPerMillionTokens: 100 },
        }),
      });
      expect(result.recommended?.model).toBe("gpt-6.2-sol");
      expect(result.ranked[1]?.estimatedCostUsd).toBeUndefined();
      expect(result.ranked[1]?.reason).toContain("price unknown");
    });

    it("recognizes published free routes and keeps unsupported suffixes unpriced", () => {
      const provider = makeProvider({
        driver: ProviderDriverKind.make("opencode"),
        auth: { status: "authenticated", type: "apiKey" },
      });
      const result = rank(provider, ["opencode/big-pickle", "opencode/unknown-model-free"], {
        rateTable: parseRateTable({
          "opencode/unknown-model-free": { input_cost_per_token: 0, output_cost_per_token: 0 },
        }),
      });
      expect(result.recommended).toMatchObject({
        model: "opencode/big-pickle",
        estimatedCostUsd: 0,
      });
      expect(result.ranked[1]?.estimatedCostUsd).toBeUndefined();
    });

    it("keeps BF16 checkpoint results out of the hosted Flint route's evidence", () => {
      const provider = makeProvider({ driver: ProviderDriverKind.make("opencode") });
      const result = rank(provider, ["opencode/flint-40b-free"], {
        requirement: { domain: "coding", difficulty: "routine" },
      });
      expect(result.recommended).toMatchObject({
        capabilityConfidence: "none",
        benchmarkCount: 0,
        passedCapabilityGate: false,
      });
    });

    it("prices metered and subscription steps from the same effort-scaled token estimate", () => {
      const codex = makeProvider({
        auth: { status: "authenticated", type: "oauth", label: "ChatGPT Plus Subscription" },
      });
      const metered = makeProvider({ auth: { status: "authenticated", type: "apiKey" } });
      const estimate = (provider: ServerProvider, id: string) =>
        rank(provider, [], {
          requirement: {
            domain: "coding",
            estimatedInputTokens: 20_000,
            estimatedCachedInputTokens: 5_000,
            estimatedOutputTokens: 2_000,
          },
          candidates: [
            makeCandidate(
              provider,
              makeModel("gpt-6.2-sol", {
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "effort",
                      label: "Effort",
                      type: "select",
                      options: [{ id, label: id }],
                    },
                  ],
                },
              }),
            ),
          ],
        }).recommended!;
      const low = estimate(codex, "low");
      const high = estimate(codex, "high");
      expect(low.effectiveCost).toBeCloseTo(estimate(metered, "low").estimatedCostUsd!, 8);
      expect(high.effectiveCost).toBeCloseTo(estimate(metered, "high").estimatedCostUsd!, 8);
      expect(high.effectiveCost).toBeGreaterThan(low.effectiveCost);
      expect(low.reason).toContain("https://developers.openai.com/api/docs/pricing");
    });

    it("uses the published Google relative quota burn for the coding orchestrator", () => {
      const antigravity = makeProvider({ driver: ProviderDriverKind.make("antigravity") });
      const google = rank(antigravity, ["gemini-4-carbon", "gemini-pro-orchestrator"], {
        requirement: { domain: "coding", difficulty: "routine" },
      });
      const carbon = google.ranked.find((candidate) => candidate.model === "gemini-4-carbon")!;
      const orchestrator = google.ranked.find(
        (candidate) => candidate.model === "gemini-pro-orchestrator",
      )!;
      expect(orchestrator.effectiveCost / carbon.effectiveCost).toBeCloseTo(0.76);
      expect(orchestrator.reason).toContain("Terminal-Bench 4.1");
    });

    it("includes input and output prices for standalone Antigravity models", () => {
      const antigravity = makeProvider({ driver: ProviderDriverKind.make("antigravity") });
      const { ranked } = rank(antigravity, ["gemini-4-carbon", "gemini-4-neon"], {
        requirement: { domain: "coding", difficulty: "routine" },
      });
      const carbon = ranked.find((candidate) => candidate.model === "gemini-4-carbon")!;
      const neon = ranked.find((candidate) => candidate.model === "gemini-4-neon")!;
      expect(carbon.reason).toContain("list price");
      expect(carbon.effectiveCost / neon.effectiveCost).toBeCloseTo(
        carbon.estimatedCostUsd! / neon.estimatedCostUsd!,
      );
    });

    it("prices an explicit $0 override instead of leaving it unknown", () => {
      const provider = makeProvider({ auth: { status: "authenticated", type: "apiKey" } });
      const result = rank(provider, ["local-model"], {
        overrideRateTable: createOverrideRateTable({
          "local-model": { inputCostPerMillionTokens: 0, outputCostPerMillionTokens: 0 },
        }),
      });
      expect(result.recommended).toMatchObject({ estimatedCostUsd: 0, effectiveCost: 0 });
    });

    it.each(["routine", "hard"] as const)(
      "excludes scores with missing provenance from the %s evidence gate",
      (difficulty) => {
        const benchmarks = Array.from({ length: 10 }, (_, index) => ({
          ...SAMPLE_DATASET.benchmarks[0]!,
          id: `bench-${index}`,
        }));
        const result = rank(makeProvider(), ["new-model"], {
          requirement: { domain: "coding", difficulty },
          dataset: {
            benchmarks,
            scores: benchmarks.map(({ id }, index) => ({
              model: "new-model",
              benchmark: id,
              score: 100,
              sourceType: "independent",
              ...(index % 2 === 0
                ? { reportedDate: "2026-11-20" }
                : { source: "https://example.com/results" }),
            })),
          },
        });
        expect(result.recommended).toMatchObject({
          benchmarkCount: 0,
          passedCapabilityGate: false,
        });
      },
    );

    it("uses measured effort token ratios and labels missing effort measurements", () => {
      const provider = makeProvider({ auth: { status: "authenticated", type: "apiKey" } });
      const verbosityAt = (id: string) =>
        rank(provider, [], {
          requirement: { domain: "coding", difficulty: "hard" },
          candidates: [
            makeCandidate(
              provider,
              makeModel("gpt-6.2-astra", {
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "effort",
                      label: "Effort",
                      role: "reasoning",
                      type: "select",
                      options: [{ id, label: id }],
                    },
                  ],
                },
              }),
            ),
          ],
        }).recommended!;
      const [low, medium, high] = [verbosityAt("low"), verbosityAt("medium"), verbosityAt("high")];
      expect(medium.verbosityMultiplier! / low.verbosityMultiplier!).toBeCloseTo(12.4 / 6.31, 4);
      expect(high.verbosityMultiplier! / medium.verbosityMultiplier!).toBeCloseTo(20 / 12.4, 4);
      expect(verbosityAt("minimal").reason).toContain("estimated effort token scaling");
    });
  });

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
    const known = new Set([
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash-1017",
      "claude-opus-5-5",
      "gpt-6.2-sol",
    ]);
    expect(canonicalizeModelId("opencode/deepseek-v4.1-flash-free", known)).toEqual({
      canonicalId: null,
      confidence: "none",
    });
    expect(canonicalizeModelId("bitdeer/deepseek-ai/DeepSeek-V4.1-Flash-1017", known)).toEqual({
      canonicalId: "deepseek-v4.1-flash-1017",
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
    expect(canonicalizeModelId("gpt-7-sol", known)).toEqual({
      canonicalId: "gpt-6.2-sol",
      confidence: "inferred",
    });
    expect(canonicalizeModelId("gpt-7-luna", new Set([...known, "gpt-6-luna"]))).toEqual({
      canonicalId: "gpt-6-luna",
      confidence: "inferred",
    });
    for (const olderSibling of ["gpt-5.4-mini", "claude-opus-4-8", "gpt-7-luna", "gpt-7-astra"]) {
      expect(canonicalizeModelId(olderSibling, known)).toEqual({
        canonicalId: null,
        confidence: "none",
      });
    }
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
    // Most of the weekly window is still ahead.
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
    // Most of the session window has elapsed.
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
      requirement: { domain: "backend", difficulty: "routine", estimatedOutputTokens: 0 },
      dataset: SAMPLE_DATASET,
      overrideRateTable: createOverrideRateTable({
        "gpt-6.2-sol": { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 10 },
        "claude-opus-5-5": { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 10 },
      }),
      nowMs: NOW_MS,
      candidates: [
        makeCandidate(heavyBurnCodex, makeModel("gpt-6.2-sol")),
        makeCandidate(almostResetClaude, makeModel("claude-opus-5-5")),
      ],
    });

    expect(result.ranked.every((item) => item.passedCapabilityGate)).toBe(true);
    expect(result.recommended?.model).toBe("claude-opus-5-5");
    expect(result.ranked[0]!.quotaPressure!).toBeLessThan(result.ranked[1]!.quotaPressure!);
    expect(result.recommended?.reason).toContain("list price");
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
      requirement: { domain: "backend", difficulty: "routine" },
      dataset: SAMPLE_DATASET,
      overrideRateTable: createOverrideRateTable({
        "claude-opus-5-5": { inputCostPerMillionTokens: 4, outputCostPerMillionTokens: 20 },
      }),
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

  it("prices a provider without usage data at the worst reported pressure", () => {
    // 60% used one day into a weekly window -> on pace for 420%.
    const overPaceCodex = makeProvider({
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
    const silentMuse = makeProvider({
      instanceId: ProviderInstanceId.make("muse"),
      driver: ProviderDriverKind.make("muse"),
    });

    const result = rankModelsForStep({
      requirement: { domain: "backend", difficulty: "routine" },
      dataset: SAMPLE_DATASET,
      overrideRateTable: createOverrideRateTable({
        "gpt-6.2-sol": { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 10 },
      }),
      nowMs: NOW_MS,
      candidates: [
        makeCandidate(silentMuse, makeModel("gpt-6.2-sol")),
        makeCandidate(overPaceCodex, makeModel("gpt-6.2-sol")),
      ],
    });

    const pressure = (id: string) =>
      result.ranked.find((entry) => entry.providerInstanceId === id)?.quotaPressure;
    expect(pressure("codex")).toBeGreaterThan(4);
    expect(pressure("muse")).toBe(pressure("codex"));
  });

  it("meters Antigravity Gemini and Claude/GPT models against their own pools", () => {
    const antigravity = makeProvider({
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      usageLimits: {
        checkedAt: isoAtOffset(0),
        windows: [
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini Models · Weekly",
            usedPercent: 97,
            windowDurationMins: 10_080,
            resetsAt: isoAtOffset(4 * 24 * 60 * 60 * 1000),
          },
          {
            id: "3p-weekly",
            kind: "weekly",
            label: "Claude and GPT models · Weekly",
            usedPercent: 10,
            windowDurationMins: 10_080,
            resetsAt: isoAtOffset(4 * 24 * 60 * 60 * 1000),
          },
        ],
      },
    });

    const result = rankModelsForStep({
      requirement: { domain: "backend", difficulty: "routine" },
      dataset: SAMPLE_DATASET,
      nowMs: NOW_MS,
      candidates: [
        makeCandidate(antigravity, makeModel("gemini-4-neon")),
        makeCandidate(antigravity, makeModel("claude-opus-5-5")),
      ],
    });

    expect(result.excluded.map((entry) => entry.model)).toEqual(["gemini-4-neon"]);
    const opus = result.ranked.find((entry) => entry.model === "claude-opus-5-5");
    expect(opus?.quotaPressure).toBeLessThan(1);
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

    const freeSlug = "deepseek-v4.1-flash-free";
    const result = rankModelsForStep({
      requirement: { domain: "backend", difficulty: "mechanical" },
      dataset: {
        ...SAMPLE_DATASET,
        modelSpecs: {
          [freeSlug]: DEFAULT_MODEL_BENCHMARK_DATASET.modelSpecs![freeSlug]!,
        },
        scores: [...SAMPLE_DATASET.scores, { ...SAMPLE_DATASET.scores[2]!, model: freeSlug }],
      },
      overrideRateTable,
      nowMs: NOW_MS,
      candidates: [
        makeCandidate(codex, makeModel("gpt-6.2-sol")),
        makeCandidate(opencode, makeModel(`opencode/${freeSlug}`)),
      ],
    });

    expect(result.recommended?.model).toBe("opencode/deepseek-v4.1-flash-free");
    expect(result.recommended?.effectiveCost).toBe(0);
  });

  it("prefers a priced metered model over a price guess at comparable capability", () => {
    const provider = makeProvider({ auth: { status: "authenticated", type: "apiKey" } });
    const result = rankModelsForStep({
      requirement: { domain: "backend", difficulty: "routine" },
      dataset: SAMPLE_DATASET,
      overrideRateTable: createOverrideRateTable({
        "claude-opus-5-5": { inputCostPerMillionTokens: 5, outputCostPerMillionTokens: 20 },
      }),
      nowMs: NOW_MS,
      candidates: [
        makeCandidate(provider, makeModel("gpt-6.2-sol")),
        makeCandidate(provider, makeModel("claude-opus-5-5")),
      ],
    });

    expect(result.ranked.every((item) => item.passedCapabilityGate)).toBe(true);
    expect(result.recommended?.model).toBe("claude-opus-5-5");
    expect(result.ranked[1]?.estimatedCostUsd).toBeUndefined();
  });

  it("adjusts capability with local verification history and supports config overrides for new models", () => {
    const merged = mergeBenchmarkDataset(SAMPLE_DATASET, {
      scores: [
        {
          model: "future-model-x",
          benchmark: "swe-bench-pro",
          score: 95,
          sourceType: "independent",
          source: FIXTURE_SOURCE,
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
          source: FIXTURE_SOURCE,
          reportedDate: "2026-11-20",
        },
        {
          model: "claude-opus-5-5",
          benchmark: "aa-tokens-per-suite",
          score: 30,
          sourceType: "independent",
          source: FIXTURE_SOURCE,
          reportedDate: "2026-11-20",
        },
        {
          model: "claude-opus-5-5",
          benchmark: "output-tokens-per-second",
          score: 120,
          sourceType: "independent",
          source: FIXTURE_SOURCE,
          reportedDate: "2026-11-20",
        },
        {
          model: "gpt-6.2-sol",
          benchmark: "output-tokens-per-second",
          score: 45,
          sourceType: "independent",
          source: FIXTURE_SOURCE,
          reportedDate: "2026-11-20",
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
        difficulty: "routine",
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
      { id: "reasoning_effort", value: "medium" },
    ]);
    expect(verbosityResult.recommended?.outputTokensPerSecond).toBe(120);
  });

  it("keeps sparse and unbenchmarked models below well-benchmarked models for coding", () => {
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

    const flint = makeCandidate(opencode, makeModel("opencode/flint-40b-free"));
    const unknown = makeCandidate(opencode, makeModel("unknown-model-free"));
    const rank = (difficulty: "routine" | "hard", candidates: RoutingCandidateInput[]) =>
      rankModelsForStep({
        requirement: { domain: "coding", difficulty },
        dataset: decoded,
        nowMs: NOW_MS,
        candidates,
      });

    for (const candidate of [flint, unknown]) {
      const result = rank("hard", [candidate]);
      expect(result.recommended?.benchmarkCount).toBeLessThan(10);
      expect(result.recommended?.passedCapabilityGate).toBe(false);
      expect(result.fallbackUsed).toBe(true);
    }

    const candidates = [flint, unknown, makeCandidate(antigravity, makeModel("claude-opus-5-5"))];
    for (const difficulty of ["routine", "hard"] as const) {
      const result = rank(difficulty, candidates);
      expect(result.recommended).toMatchObject({
        model: "claude-opus-5-5",
        capabilityConfidence: "measured",
        passedCapabilityGate: true,
      });
      expect(result.ranked.find((item) => item.model === unknown.model.slug)).toMatchObject({
        capabilityConfidence: "none",
        passedCapabilityGate: false,
      });
    }
  });

  it("validates the bundled default benchmark dataset against the schema and ranks real models across domains", () => {
    const decoded = decodeBenchmarkDataset(DEFAULT_MODEL_BENCHMARK_DATASET);
    expect(decoded.benchmarks.length).toBeGreaterThanOrEqual(100);
    expect(decoded.scores.length).toBeGreaterThanOrEqual(2000);
    expect(
      decoded.scores.find(({ source, reportedDate }) => !source || !reportedDate),
    ).toBeUndefined();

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
      expect(result.recommended!.capabilityConfidence, domain).toBe("measured");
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

    const benchmarkIds = Array.from({ length: 10 }, (_, index) => `bench-${index}`);
    const effortDataset = (
      alpha: Partial<Record<ModelEffortLevel, number>>,
    ): ModelBenchmarkDataset => ({
      benchmarks: benchmarkIds.map((id) => ({
        id,
        name: id,
        domains: ["backend"],
        metric: "% resolved",
        higherIsBetter: true,
        scaleMax: 100,
      })),
      scores: [
        ...benchmarkIds.flatMap((benchmark) => [
          ...Object.entries(alpha).map(([effort, score]) => ({
            model: "alpha-1",
            benchmark,
            score,
            effort: effort as ModelEffortLevel,
            sourceType: "independent" as const,
            source: FIXTURE_SOURCE,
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
            source: FIXTURE_SOURCE,
            reportedDate: "2026-11-01",
          })),
        ]),
        ...["alpha-1", "peer-a", "peer-b", "peer-c"].map((model) => ({
          model,
          benchmark: "aa-tokens-per-suite",
          score: 100,
          effort: "max" as const,
          sourceType: "independent" as const,
          source: FIXTURE_SOURCE,
          reportedDate: "2026-11-01",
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

    it("runs a hard step below max effort when that level is close to the best", () => {
      const result = rank(effortDataset({ low: 40, medium: 69, max: 70 }), "hard");

      expect(result.ranked).toHaveLength(1);
      expect(result.recommended?.recommendedOptions).toEqual([{ id: "effort", value: "medium" }]);
      expect(result.recommended?.passedCapabilityGate).toBe(true);
    });

    it("never auto-picks max for hard steps, even when lower effort measurably falls short", () => {
      const dataset = effortDataset({ low: 30, medium: 45, max: 70 });

      expect(rank(dataset, "hard").recommended?.recommendedOptions).toEqual([
        { id: "effort", value: "medium" },
      ]);
      // Unpriced levels tie on cost, so the stronger allowed level wins.
      expect(rank(dataset, "mechanical").recommended?.recommendedOptions).toEqual([
        { id: "effort", value: "medium" },
      ]);
    });

    it("keeps hard effort within two points of the best allowed effort", () => {
      const dataset = effortDataset({ low: 58, medium: 64, max: 70 });

      expect(rank(dataset, "hard").recommended?.recommendedOptions).toEqual([
        { id: "effort", value: "medium" },
      ]);
      expect(rank(dataset, "routine").recommended?.recommendedOptions).toEqual([
        { id: "effort", value: "medium" },
      ]);
    });

    it("auto-routes at most medium, high, and xhigh effort by difficulty and never max", () => {
      const model = makeModel("alpha-1", {
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Effort",
              type: "select",
              role: "reasoning",
              options: ["low", "medium", "high", "xhigh", "max"].map((id) => ({ id, label: id })),
            },
          ],
        },
      });
      const dataset = effortDataset({ low: 40, medium: 50, high: 60, xhigh: 70, max: 80 });
      const effortFor = (difficulty: "mechanical" | "routine" | "hard") =>
        rankModelsForStep({
          requirement: { domain: "backend", difficulty },
          dataset,
          nowMs: NOW_MS,
          candidates: [makeCandidate(makeProvider(), model)],
        }).recommended?.recommendedOptions;

      expect(effortFor("mechanical")).toEqual([{ id: "effort", value: "medium" }]);
      expect(effortFor("routine")).toEqual([{ id: "effort", value: "high" }]);
      expect(effortFor("hard")).toEqual([{ id: "effort", value: "xhigh" }]);
    });

    it("uses a lower effort for easy tasks when benchmark runs only cover max", () => {
      const dataset = effortDataset({ low: 60, medium: 64, max: 70 });
      const maxOnly = {
        ...dataset,
        scores: dataset.scores.filter(
          (score) => score.effort === undefined || score.effort === "max",
        ),
      };
      expect(rank(maxOnly, "mechanical").recommended?.recommendedOptions).toEqual([
        { id: "effort", value: "low" },
      ]);
      expect(rank(maxOnly, "routine").recommended?.recommendedOptions).toEqual([
        { id: "effort", value: "medium" },
      ]);
    });

    const optionsFor = (
      difficulty: "mechanical" | "routine",
      descriptor: {
        readonly id: string;
        readonly label: string;
        readonly options: ReadonlyArray<string>;
        readonly promptInjectedValues?: ReadonlyArray<string>;
      },
    ) =>
      rankModelsForStep({
        requirement: { domain: "backend", difficulty },
        dataset: { benchmarks: [], scores: [] },
        nowMs: NOW_MS,
        candidates: [
          makeCandidate(
            makeProvider(),
            makeModel("unlisted-model", {
              capabilities: {
                optionDescriptors: [
                  {
                    ...descriptor,
                    type: "select",
                    options: descriptor.options.map((id) => ({ id, label: id })),
                  },
                ],
              },
            }),
          ),
        ],
      }).recommended?.recommendedOptions;

    it("sends an explicit effort through OpenCode variants and Pi thinking levels", () => {
      expect(
        optionsFor("routine", {
          id: "variant",
          label: "Reasoning",
          options: ["t3:default", "low", "medium", "high"],
        }),
      ).toEqual([{ id: "variant", value: "medium" }]);
      expect(
        optionsFor("mechanical", {
          id: "thinking",
          label: "Thinking",
          options: ["off", "minimal", "low", "medium", "high"],
        }),
      ).toEqual([{ id: "thinking", value: "low" }]);
    });

    it("uses low rather than minimal effort for mechanical steps without effort data", () => {
      expect(
        optionsFor("mechanical", {
          id: "reasoningEffort",
          label: "Reasoning",
          options: ["minimal", "low", "medium", "high", "xhigh", "max"],
        }),
      ).toEqual([{ id: "reasoningEffort", value: "low" }]);
    });

    it("never picks Claude's provider-default or ultrathink choices as effort levels", () => {
      const claude = (options: ReadonlyArray<string>) =>
        optionsFor("routine", {
          id: "effort",
          label: "Reasoning",
          options,
          promptInjectedValues: ["ultrathink"],
        });
      expect(claude(["default", "low", "high", "max", "ultrathink"])).toEqual([
        { id: "effort", value: "low" },
      ]);
      expect(claude(["default", "ultrathink"])).toBeUndefined();
    });

    it("shifts an unmeasured difficulty-default effort by the cross-model average", () => {
      const measured = effortDataset({ low: 30, medium: 45, max: 70 });
      // alpha-1 keeps only its max runs; beta-1 carries the per-effort evidence.
      const dataset: ModelBenchmarkDataset = {
        ...measured,
        scores: measured.scores.flatMap((score) => {
          if (score.model !== "alpha-1") return [score];
          const beta = { ...score, model: "beta-1" };
          return score.effort === "max" ? [score, beta] : [beta];
        }),
      };
      const at = (id: string) =>
        rankModelsForStep({
          requirement: { domain: "backend", difficulty: "routine" },
          dataset,
          nowMs: NOW_MS,
          candidates: [
            makeCandidate(
              makeProvider(),
              makeModel("alpha-1", {
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "effort",
                      label: "Effort",
                      type: "select",
                      options: [{ id, label: id }],
                    },
                  ],
                },
              }),
            ),
          ],
        }).recommended!;
      expect(at("medium").capabilityScore).toBeLessThan(at("max").capabilityScore - 5);
      expect(at("medium").reason).toContain("cross-model effort shift");
    });

    it.each(["oauth", "apiKey"])(
      "keeps tokens and cost nondecreasing with effort for %s",
      (type) => {
        const dataset = effortDataset({ low: 60, medium: 64, max: 70 });
        const inconsistentTokens: ModelBenchmarkDataset = {
          benchmarks: dataset.benchmarks,
          scores: [
            ...dataset.scores,
            ...(["low", "medium"] as const).map((effort) => ({
              model: "alpha-1",
              benchmark: "aa-tokens-per-suite",
              score: 200,
              effort,
              sourceType: "independent" as const,
              source: FIXTURE_SOURCE,
              reportedDate: "2026-11-01",
            })),
          ],
        };
        const provider = makeProvider({ auth: { status: "authenticated", type } });
        const results = ["low", "medium", "high"].map((id) => {
          const model = makeModel("alpha-1", {
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select",
                  role: "reasoning",
                  options: [{ id, label: id }],
                },
              ],
            },
          });
          return rankModelsForStep({
            requirement: { domain: "backend", difficulty: "routine" },
            dataset: inconsistentTokens,
            overrideRateTable: createOverrideRateTable({
              "alpha-1": { inputCostPerMillionTokens: 5, outputCostPerMillionTokens: 10 },
            }),
            nowMs: NOW_MS,
            candidates: [makeCandidate(provider, model)],
          }).recommended!;
        });
        for (const [index, higher] of results.slice(1).entries()) {
          expect(higher.verbosityMultiplier!).toBeGreaterThanOrEqual(
            results[index]!.verbosityMultiplier!,
          );
          expect(higher.effectiveCost).toBeGreaterThanOrEqual(results[index]!.effectiveCost);
        }
        expect(results[2]?.reason).toContain("estimated effort token scaling");
      },
    );

    it.each([
      { difficulty: "mechanical", model: "gpt-6.2-sol", effort: "medium" },
      { difficulty: "routine", model: "gpt-6.2-sol", effort: "medium" },
    ] as const)(
      "routes $difficulty coding to an adequate cheaper Codex model",
      ({ difficulty, model, effort }) => {
        const provider = makeProvider({
          usageLimits: {
            checkedAt: isoAtOffset(0),
            windows: [
              {
                id: "weekly",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 6,
                resetsAt: isoAtOffset(6.5 * 24 * 60 * 60 * 1000),
              },
            ],
          },
        });
        const candidates = ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-luna"].map((slug) =>
          makeCandidate(provider, { ...effortModel, slug, name: slug }),
        );
        const result = rankModelsForStep({
          requirement: { domain: "coding", difficulty },
          dataset: DEFAULT_MODEL_BENCHMARK_DATASET,
          nowMs: NOW_MS,
          candidates,
        });
        expect(result.recommended).toMatchObject({
          model,
          passedCapabilityGate: true,
          recommendedOptions: [{ id: "effort", value: effort }],
        });
        const [astra, sol, luna] = candidates.map(({ model }) =>
          result.ranked.find((item) => item.model === model.slug)!,
        );
        expect(astra!.effectiveCost).toBeGreaterThan(sol!.effectiveCost);
        expect(astra!.effectiveCost).toBeGreaterThan(luna!.effectiveCost);
      },
    );
  });

  describe("routing policy", () => {
    const apiProvider = makeProvider({
      instanceId: ProviderInstanceId.make("api"),
      driver: ProviderDriverKind.make("opencode"),
      auth: { status: "authenticated", type: "apiKey" },
    });
    const tiers = domainDataset([
      ["strong", 95],
      ["mid", 88],
      ["weak", 70],
      ["floor", 30],
    ]);
    const tierRates = createOverrideRateTable({
      strong: { inputCostPerMillionTokens: 10, outputCostPerMillionTokens: 50 },
      mid: { inputCostPerMillionTokens: 3, outputCostPerMillionTokens: 15 },
      weak: { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 5 },
      floor: { inputCostPerMillionTokens: 0.1, outputCostPerMillionTokens: 0.5 },
    });
    const rankTiers = (difficulty: "mechanical" | "routine" | "hard") =>
      rankModelsForStep({
        requirement: { domain: "backend", difficulty },
        dataset: tiers,
        overrideRateTable: tierRates,
        nowMs: NOW_MS,
        candidates: ["strong", "mid", "weak", "floor"].map((slug) =>
          makeCandidate(apiProvider, makeModel(slug)),
        ),
      });

    it("picks the cheapest passer within the difficulty's quality margin of the best", () => {
      const routine = rankTiers("routine");
      const weak = routine.ranked.find((item) => item.model === "weak")!;
      // weak passes the routine gate and is cheaper, but trails the best by more than 8 points.
      expect(weak.passedCapabilityGate).toBe(true);
      expect(weak.effectiveCost).toBeLessThan(routine.recommended!.effectiveCost);
      expect(routine.recommended?.model).toBe("mid");
      // mid trails the best by more than 3 points, so hard steps pay for strong.
      expect(rankTiers("hard").recommended?.model).toBe("strong");
      expect(rankTiers("mechanical").recommended?.model).toBe("weak");
    });

    it("fails mechanical candidates far below the domain's best instead of a fixed floor", () => {
      const floor = rankTiers("mechanical").ranked.find((item) => item.model === "floor")!;
      expect(floor.capabilityScore).toBeGreaterThan(15);
      expect(floor.passedCapabilityGate).toBe(false);
    });

    it("scales the hard evidence requirement to the domain's best-covered model", () => {
      const result = rankModelsForStep({
        requirement: { domain: "backend", difficulty: "hard" },
        // wide has the most evidence but is too weak to pass, so it doesn't set the bar.
        dataset: domainDataset([
          ["covered", 90, 5],
          ["sparse", 95, 2],
          ["other", 60, 5],
          ["wide", 20, 8],
        ]),
        nowMs: NOW_MS,
        candidates: ["covered", "sparse", "other", "wide"].map((slug) =>
          makeCandidate(apiProvider, makeModel(slug)),
        ),
      });
      expect(result.fallbackUsed).toBe(false);
      expect(result.recommended).toMatchObject({
        model: "covered",
        benchmarkCount: 5,
        passedCapabilityGate: true,
      });
      expect(result.ranked.find((item) => item.model === "sparse")?.passedCapabilityGate).toBe(
        false,
      );
    });

    it("falls back to a comparable subscription model before metered spend", () => {
      const subscription = makeProvider({
        instanceId: ProviderInstanceId.make("sub"),
        driver: ProviderDriverKind.make("claudeAgent"),
      });
      const result = rankModelsForStep({
        requirement: { domain: "backend", difficulty: "hard" },
        // Two benchmarks each is below the evidence floor, so nothing passes.
        dataset: domainDataset([
          ["alpha", 95, 2],
          ["beta", 92, 2],
          ["gamma", 40, 2],
        ]),
        nowMs: NOW_MS,
        candidates: [
          makeCandidate(apiProvider, makeModel("alpha")),
          makeCandidate(subscription, makeModel("beta")),
          makeCandidate(apiProvider, makeModel("gamma")),
        ],
      });
      expect(result.fallbackUsed).toBe(true);
      expect(result.ranked.map((item) => item.model)).toEqual(["beta", "alpha", "gamma"]);
      expect(result.ranked[1]!.capabilityScore).toBeGreaterThan(result.ranked[0]!.capabilityScore);
    });

    it("discounts quota that would expire unused and surcharges quota on pace to run out", () => {
      const day = 24 * 60 * 60 * 1000;
      const weekly = (usedPercent: number, daysLeft: number) =>
        makeProvider({
          instanceId: ProviderInstanceId.make(
            `weekly_${usedPercent}_${Math.round(daysLeft * 100)}`,
          ),
          driver: ProviderDriverKind.make("claudeAgent"),
          usageLimits: {
            checkedAt: isoAtOffset(0),
            windows: [
              {
                id: "weekly",
                kind: "weekly",
                label: "Weekly",
                usedPercent,
                windowDurationMins: 10_080,
                resetsAt: isoAtOffset(daysLeft * day),
              },
            ],
          },
        });
      const rankOn = (...providers: ReadonlyArray<ServerProvider>) =>
        rankModelsForStep({
          requirement: { domain: "backend", difficulty: "routine" },
          dataset: SAMPLE_DATASET,
          overrideRateTable: createOverrideRateTable({
            "claude-opus-5-5": { inputCostPerMillionTokens: 5, outputCostPerMillionTokens: 25 },
          }),
          nowMs: NOW_MS,
          candidates: providers.map((provider) =>
            makeCandidate(provider, makeModel("claude-opus-5-5")),
          ),
        });
      const pressure = (provider: ServerProvider) => rankOn(provider).recommended!.quotaPressure!;

      const underPace = weekly(81, 1);
      const onPace = weekly(50, 3.5);
      expect(pressure(onPace)).toBeCloseTo(1);
      expect(pressure(underPace)).toBeLessThan(1);
      expect(rankOn(onPace, underPace).recommended?.providerInstanceId).toBe(underPace.instanceId);
      expect(pressure(weekly(81, 3.3))).toBeGreaterThan(2);
      // A fresh window's first use does not extrapolate to many times the limit.
      expect(pressure(weekly(1, 6.99))).toBeLessThan(1);
      expect(rankOn(weekly(0, 7)).recommended!.effectiveCost).toBeGreaterThan(0);
      expect(pressure(weekly(99, -1))).toBe(1);
    });
  });
});
