import * as DateTime from "effect/DateTime";
import type {
  ModelBenchmarkDataset,
  ModelBenchmarkDefinition,
  ModelBenchmarkOverrides,
  ModelBenchmarkScore,
  ModelCapabilityConfidence,
  ModelEffortLevel,
  ModelRoutingCandidate,
  ModelRoutingDifficulty,
  ModelRoutingExcludedCandidate,
  ModelRoutingResult,
  ModelRoutingStepRequirement,
  ModelSpecMetadata,
  OrchestrationV2ThreadProjection,
  OrchestrationV2PlanArtifact,
  ProviderBillingMode,
  ProviderDriverKind,
  ProviderInstanceConfig,
  ProviderInstanceId,
  ProviderOptionSelection,
  SelectProviderOptionDescriptor,
  ServerProvider,
  ServerProviderModel,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { IsoDateTime } from "@t3tools/contracts";
import { antigravityPoolApplies } from "@t3tools/shared/usageLimits";
import { lookupRate, type ModelRate, type RateTable } from "../../usage/usagePricing.ts";

export interface LocalVerificationOutcome {
  readonly model: string;
  readonly domain?: string;
  readonly passed: boolean;
}

export interface RoutingCandidateInput {
  readonly provider: ServerProvider;
  readonly model: ServerProviderModel;
  readonly instanceConfig?: ProviderInstanceConfig;
  readonly canRunChildTask: boolean;
  readonly constraints: ReadonlyArray<string>;
  readonly isFavorite: boolean;
  readonly isInheritedProvider: boolean;
  readonly extraUsageWindows?: ReadonlyArray<ServerProviderUsageWindow>;
}

export interface RankModelsForStepInput {
  readonly requirement: ModelRoutingStepRequirement;
  readonly candidates: ReadonlyArray<RoutingCandidateInput>;
  readonly dataset: ModelBenchmarkDataset;
  readonly rateTable?: RateTable;
  readonly rateTableFetchedAtMs?: number;
  readonly overrideRateTable?: RateTable;
  readonly verificationHistory?: ReadonlyArray<LocalVerificationOutcome>;
  readonly nowMs?: number;
  readonly plannedQuotaUsage?: ReadonlyMap<string, number>;
}

const DEFAULT_TOKENS_BY_DIFFICULTY: Record<
  ModelRoutingDifficulty,
  { readonly input: number; readonly output: number }
> = {
  mechanical: { input: 10_000, output: 2_000 },
  routine: { input: 30_000, output: 6_000 },
  hard: { input: 80_000, output: 16_000 },
};

const WEEK_MINS = 7 * 24 * 60;
const CODEX_ALLOWANCE_WINDOW_MS = 5 * 60 * 60 * 1000;

const SOURCE_TYPE_WEIGHT: Record<ModelBenchmarkScore["sourceType"], number> = {
  independent: 1.0,
  leaderboard: 0.9,
  vendor: 0.75,
};

const SUBSCRIPTION_DRIVERS = new Set<string>([
  "claudeAgent",
  "codex",
  "cursor",
  "antigravity",
  "kiro",
  "muse",
]);

const METERED_AUTH_RE = /api[_-]?key|apikey|token|metered|payg/i;
const SUBSCRIPTION_AUTH_RE = /oauth|sub|pro|max|plus|team|enterprise|chatgpt|claude|account/i;

const EXHAUSTED_USED_PERCENT = 95;
const IMMINENT_RESET_MS = 15 * 60 * 1000;
const NEUTRAL_CAPABILITY_SCORE = 50;
const BENCHMARK_PRIOR_WEIGHT = 1.5;
const BAYESIAN_PRIOR_STRENGTH = 6;
const UNKNOWN_EFFECTIVE_COST = Number.MAX_SAFE_INTEGER;
// Missing telemetry never makes a subscription look cheaper than one that reports usage:
// it takes the worst reported pressure in the same ranking, and never less than list price.
const MIN_UNKNOWN_QUOTA_PRESSURE = 1.0;
// Keep prices distinguishable even when a subscription reports zero usage.
const MIN_REPORTED_QUOTA_PRESSURE = 0.01;
// Policy: pace is extrapolated from at least this share of a window, so a fresh window's
// first requests don't project to many times the limit.
const PACE_MIN_ELAPSED = 0.1;
// Policy: hard steps need this many domain benchmarks, or the count of the best-covered model
// that can clear the hard score floor when the domain has less evidence, but never fewer than the floor.
const MIN_HARD_BENCHMARKS = 10;
const MIN_HARD_BENCHMARKS_FLOOR = 3;
// Policy: how far below the domain's best a model may score and still pass each gate.
const GATE_RULES: Record<
  ModelRoutingDifficulty,
  { readonly floor: number; readonly spread: number }
> = {
  mechanical: { floor: 30, spread: 30 },
  routine: { floor: 45, spread: 22 },
  hard: { floor: 52, spread: 10 },
};
// Policy: among gate passers only those this close to the best passer compete on cost.
const QUALITY_MARGIN: Record<ModelRoutingDifficulty, number> = {
  mechanical: Number.POSITIVE_INFINITY,
  routine: 8,
  hard: 3,
};
// Policy: costs within the same 10% log bucket are a near-tie that capability breaks.
const NEAR_TIE_COST_LOG = Math.log(1.1);
// Policy: auto-routing never goes above these; higher effort needs an explicit modelSelection.
const AUTO_EFFORT_CAP: Record<ModelRoutingDifficulty, ModelEffortLevel> = {
  mechanical: "medium",
  routine: "high",
  hard: "xhigh",
};

const EFFORT_LEVEL_ORDER: ReadonlyArray<ModelEffortLevel> = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];
const HARD_EFFORT_SCORE_TOLERANCE = 2;
// How many benchmarks of a model's own effort data outweigh the cross-model average shift.
const EFFORT_DELTA_PRIOR_BENCHMARKS = 2;

export function resolveBillingMode(
  provider: ServerProvider,
  instanceConfig?: ProviderInstanceConfig,
): ProviderBillingMode {
  if (instanceConfig?.billingMode !== undefined) {
    return instanceConfig.billingMode;
  }
  const authType = provider.auth.type ?? "";
  if (METERED_AUTH_RE.test(authType)) {
    return "metered";
  }
  if (SUBSCRIPTION_AUTH_RE.test(authType)) {
    return "subscription";
  }
  if ((provider.usageLimits?.windows.length ?? 0) > 0) {
    return "subscription";
  }
  return SUBSCRIPTION_DRIVERS.has(provider.driver) ? "subscription" : "metered";
}

export function mergeBenchmarkDataset(
  base: ModelBenchmarkDataset,
  overrides?: ModelBenchmarkOverrides,
): ModelBenchmarkDataset {
  if (!overrides) return base;

  const benchmarkMap = new Map<string, ModelBenchmarkDefinition>();
  for (const benchmark of base.benchmarks) {
    benchmarkMap.set(benchmark.id, benchmark);
  }
  for (const benchmark of overrides.benchmarks ?? []) {
    benchmarkMap.set(benchmark.id, benchmark);
  }

  const scoreKey = (entry: ModelBenchmarkScore) =>
    `${entry.model.toLowerCase()}::${entry.benchmark.toLowerCase()}::${entry.effort ?? ""}::${entry.setting ?? ""}`;
  const scoreMap = new Map<string, ModelBenchmarkScore>();
  for (const score of base.scores) {
    scoreMap.set(scoreKey(score), score);
  }
  for (const score of overrides.scores ?? []) {
    scoreMap.set(scoreKey(score), score);
  }

  const modelAliases: Record<string, string> = {
    ...base.modelAliases,
    ...overrides.modelAliases,
  };

  const modelSpecs: Record<string, ModelSpecMetadata> = { ...base.modelSpecs };
  for (const [model, override] of Object.entries(overrides.modelSpecs ?? {})) {
    modelSpecs[model] = { ...modelSpecs[model], ...override };
  }

  return {
    benchmarks: [...benchmarkMap.values()],
    scores: [...scoreMap.values()],
    ...(Object.keys(modelAliases).length > 0 ? { modelAliases } : {}),
    ...(Object.keys(modelSpecs).length > 0 ? { modelSpecs } : {}),
  };
}

function normalizeSlug(slug: string): string {
  const normalized = slug.trim().toLowerCase();
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

function modelFamilyAndTier(slug: string): string | null {
  const parts = normalizeSlug(slug).split(/[-._]/);
  const words = parts.filter((part) => !/^v?\d+$/.test(part));
  return words.length === parts.length ? null : words.join("-");
}

export function canonicalizeModelId(
  modelId: string,
  knownModels: ReadonlySet<string>,
  aliases?: Readonly<Record<string, string>>,
): { readonly canonicalId: string | null; readonly confidence: ModelCapabilityConfidence } {
  const rawLower = modelId.trim().toLowerCase();
  if (aliases) {
    const directAlias = aliases[modelId] ?? aliases[rawLower];
    if (directAlias) {
      const aliasLower = directAlias.toLowerCase();
      if (knownModels.has(aliasLower)) {
        return { canonicalId: aliasLower, confidence: "measured" };
      }
    }
  }

  if (knownModels.has(rawLower)) {
    return { canonicalId: rawLower, confidence: "measured" };
  }

  const normalized = normalizeSlug(modelId);
  if (aliases?.[normalized]) {
    const aliasLower = aliases[normalized].toLowerCase();
    if (knownModels.has(aliasLower)) {
      return { canonicalId: aliasLower, confidence: "measured" };
    }
  }
  if (knownModels.has(normalized)) {
    return { canonicalId: normalized, confidence: "measured" };
  }

  const dottedToDashed = normalized.replaceAll(".", "-");
  if (knownModels.has(dottedToDashed)) {
    return { canonicalId: dottedToDashed, confidence: "measured" };
  }
  const dashedToDotted = normalized.replace(/(\d)-(\d)/g, "$1.$2");
  if (knownModels.has(dashedToDotted)) {
    return { canonicalId: dashedToDotted, confidence: "measured" };
  }

  if (/(?:-free|:free)$/.test(normalized)) {
    return { canonicalId: null, confidence: "none" };
  }

  const familyAndTier = modelFamilyAndTier(normalized);
  if (familyAndTier !== null) {
    const compareVersion = (left: string, right: string) =>
      left.replaceAll(".", "-").localeCompare(right.replaceAll(".", "-"), undefined, {
        numeric: true,
      });
    const newest = [...knownModels]
      .filter((candidate) => modelFamilyAndTier(candidate) === familyAndTier)
      .toSorted((left, right) => compareVersion(normalizeSlug(right), normalizeSlug(left)))[0];
    if (newest !== undefined && compareVersion(normalized, normalizeSlug(newest)) > 0) {
      return { canonicalId: newest, confidence: "inferred" };
    }
  }

  return { canonicalId: null, confidence: "none" };
}

function recencyWeight(reportedAtMs: number, nowMs: number): number {
  const ageDays = Math.max(0, (nowMs - reportedAtMs) / (1000 * 60 * 60 * 24));
  const decay = Math.pow(0.5, ageDays / 365);
  return Math.max(0.5, Math.min(1.0, decay));
}

interface NormalizedObservation {
  readonly normalized: number;
  readonly weight: number;
}

interface NormalizedBenchmarkEntry {
  readonly benchmark: ModelBenchmarkDefinition;
  /** Each model's representative run: most trusted source, best score on ties. */
  readonly modelScores: ReadonlyMap<string, NormalizedObservation>;
  readonly effortScores: ReadonlyMap<string, ReadonlyMap<ModelEffortLevel, NormalizedObservation>>;
}

interface NormalizedBenchmarkTable {
  readonly byBenchmark: ReadonlyMap<string, NormalizedBenchmarkEntry>;
  readonly knownModels: ReadonlySet<string>;
  readonly outputTokensPerSecond: ReadonlyMap<string, number>;
  readonly verbosityMultiplier: ReadonlyMap<string, number>;
  /** Effort level the model's verbosityMultiplier was measured at. */
  readonly verbosityEffort: ReadonlyMap<string, ModelEffortLevel>;
  readonly verbosityByEffort: ReadonlyMap<string, ReadonlyMap<ModelEffortLevel, number>>;
  readonly effortTokenRatios: ReadonlyMap<string, number>;
  /** Mean normalized-score shift of running a model at an effort vs its representative run. */
  readonly effortDeltas: ReadonlyMap<
    string,
    ReadonlyMap<ModelEffortLevel, { readonly mean: number; readonly samples: number }>
  >;
  readonly populationEffortDeltas: ReadonlyMap<ModelEffortLevel, number>;
}

function effortDeltaFor(
  table: NormalizedBenchmarkTable,
  modelKey: string,
  level: ModelEffortLevel,
): number | null {
  const own = table.effortDeltas.get(modelKey)?.get(level);
  if (!own) return null;
  const population = table.populationEffortDeltas.get(level);
  if (population === undefined) return own.mean;
  return (
    (own.samples * own.mean + EFFORT_DELTA_PRIOR_BENCHMARKS * population) /
    (own.samples + EFFORT_DELTA_PRIOR_BENCHMARKS)
  );
}

function verbosityAtEffort(
  table: NormalizedBenchmarkTable,
  modelKey: string,
  level: ModelEffortLevel,
): { readonly multiplier: number; readonly estimated: boolean } {
  const measured = table.verbosityByEffort.get(modelKey);
  const base = table.verbosityMultiplier.get(modelKey) ?? 1;
  const baseEffort = table.verbosityEffort.get(modelKey);
  let verbosity = 0;
  let estimated = true;
  for (const effort of EFFORT_LEVEL_ORDER) {
    const actual = measured?.get(effort);
    const nextMeasurement = EFFORT_LEVEL_ORDER.slice(EFFORT_LEVEL_ORDER.indexOf(effort) + 1)
      .map((next) => {
        const tokens = measured?.get(next);
        return tokens === undefined ? undefined : { level: next, tokens };
      })
      .find((next) => next !== undefined);
    const reference = nextMeasurement ?? { level: baseEffort, tokens: base };
    const ratio = table.effortTokenRatios.get(`${effort}:${reference.level}`) ?? 1;
    const estimate = actual ?? reference.tokens * Math.min(1, ratio);
    // A measured run can consume fewer tokens at higher effort.
    verbosity = Math.max(estimate, verbosity);
    estimated = actual !== verbosity;
    if (effort === level) break;
  }
  return { multiplier: verbosity, estimated };
}

const NON_CAPABILITY_META_BENCHMARKS = new Set<string>([
  "price-output-per-mtok",
  "output-tokens-per-second",
  "aa-tokens-per-suite",
  "aa-cost-to-run-suite",
  "aa-output-tokens-per-task",
]);

function buildNormalizedBenchmarks(
  dataset: ModelBenchmarkDataset,
  nowMs: number,
): NormalizedBenchmarkTable {
  const benchmarkById = new Map<string, ModelBenchmarkDefinition>();
  for (const benchmark of dataset.benchmarks) {
    benchmarkById.set(benchmark.id, benchmark);
  }

  type RawObservation = { score: number; weight: number };
  const rawByBenchmark = new Map<string, Map<string, RawObservation>>();
  const rawEffortByBenchmark = new Map<
    string,
    Map<string, Map<ModelEffortLevel, RawObservation>>
  >();
  const knownModels = new Set<string>();
  const outputTokensPerSecond = new Map<string, number>();
  const rawTokensPerSuite = new Map<string, Map<ModelEffortLevel | "unknown", number>>();

  // Prefer the higher-weight (independent/recent) entry; on a tie keep the better run.
  const keepBetter = (
    benchmark: ModelBenchmarkDefinition,
    existing: RawObservation | undefined,
    next: RawObservation,
  ): boolean =>
    !existing ||
    next.weight > existing.weight ||
    (next.weight === existing.weight &&
      (benchmark.higherIsBetter ? next.score > existing.score : next.score < existing.score));

  for (const entry of dataset.scores) {
    const reportedAt = Date.parse(entry.reportedDate ?? "");
    if (!entry.source || !/^https?:\/\/\S+$/i.test(entry.source) || !Number.isFinite(reportedAt)) {
      continue;
    }
    const modelKey = entry.model.trim().toLowerCase();
    if (entry.benchmark === "output-tokens-per-second") {
      if (entry.score > 0) {
        outputTokensPerSecond.set(modelKey, entry.score);
      }
      continue;
    }
    if (entry.benchmark === "aa-tokens-per-suite") {
      if (entry.score > 0) {
        let perEffort = rawTokensPerSuite.get(modelKey);
        if (!perEffort) {
          perEffort = new Map();
          rawTokensPerSuite.set(modelKey, perEffort);
        }
        perEffort.set(entry.effort ?? "unknown", entry.score);
      }
      continue;
    }

    const benchmark = benchmarkById.get(entry.benchmark);
    if (!benchmark || NON_CAPABILITY_META_BENCHMARKS.has(benchmark.id)) continue;

    knownModels.add(modelKey);
    const observation = {
      score: entry.score,
      weight:
        SOURCE_TYPE_WEIGHT[entry.sourceType] *
        (benchmark.saturated ? 0.35 : 1.0) *
        recencyWeight(reportedAt, nowMs),
    };

    let perModel = rawByBenchmark.get(entry.benchmark);
    if (!perModel) {
      perModel = new Map();
      rawByBenchmark.set(entry.benchmark, perModel);
    }
    if (keepBetter(benchmark, perModel.get(modelKey), observation)) {
      perModel.set(modelKey, observation);
    }

    if (entry.effort !== undefined) {
      let perEffortModel = rawEffortByBenchmark.get(entry.benchmark);
      if (!perEffortModel) {
        perEffortModel = new Map();
        rawEffortByBenchmark.set(entry.benchmark, perEffortModel);
      }
      let perLevel = perEffortModel.get(modelKey);
      if (!perLevel) {
        perLevel = new Map();
        perEffortModel.set(modelKey, perLevel);
      }
      if (keepBetter(benchmark, perLevel.get(entry.effort), observation)) {
        perLevel.set(entry.effort, observation);
      }
    }
  }

  const byBenchmark = new Map<string, NormalizedBenchmarkEntry>();

  for (const [benchmarkId, perModel] of rawByBenchmark) {
    const benchmark = benchmarkById.get(benchmarkId);
    if (!benchmark || perModel.size === 0) continue;

    // Cohort statistics use one representative run per model so models with many effort
    // variants don't dominate the mean.
    const values = [...perModel.values()].map((item) => item.score);
    const cohortSize = values.length;
    // Benchmarks with very few evaluated models have weak cross-model comparability.
    const cohortWeight = cohortSize <= 1 ? 0.15 : Math.min(1.0, (cohortSize - 1) / 6);

    const mean = values.reduce((sum, v) => sum + v, 0) / cohortSize;
    const variance = values.reduce((sum, v) => sum + (v - mean) * (v - mean), 0) / cohortSize;
    const stdDev = Math.sqrt(variance);

    const normalize = (item: RawObservation): NormalizedObservation => {
      const hasScale =
        benchmark.higherIsBetter &&
        typeof benchmark.scaleMax === "number" &&
        benchmark.scaleMax > 0 &&
        item.score >= 0 &&
        item.score <= benchmark.scaleMax;
      const absolute = hasScale ? (item.score / benchmark.scaleMax!) * 100 : null;

      let normalized: number;
      if (cohortSize >= 3 && stdDev > 1e-9) {
        // Z-score normalization resists single outliers and mismatched min/max cohorts.
        const z = benchmark.higherIsBetter
          ? (item.score - mean) / stdDev
          : (mean - item.score) / stdDev;
        const relative = Math.max(5, Math.min(98, 50 + 22 * z));
        normalized = absolute !== null ? 0.55 * relative + 0.45 * absolute : relative;
      } else if (cohortSize === 2 && stdDev > 1e-9) {
        const z = benchmark.higherIsBetter
          ? (item.score - mean) / stdDev
          : (mean - item.score) / stdDev;
        const relative = Math.max(20, Math.min(85, 50 + 15 * z));
        normalized = absolute !== null ? 0.35 * relative + 0.65 * absolute : relative;
      } else if (absolute !== null) {
        normalized = Math.max(0, Math.min(100, absolute));
      } else {
        normalized = NEUTRAL_CAPABILITY_SCORE;
      }

      return {
        normalized: Math.max(0, Math.min(100, normalized)),
        weight: item.weight * cohortWeight,
      };
    };

    const modelScores = new Map<string, NormalizedObservation>();
    for (const [modelKey, item] of perModel) {
      modelScores.set(modelKey, normalize(item));
    }

    const effortScores = new Map<string, Map<ModelEffortLevel, NormalizedObservation>>();
    for (const [modelKey, perLevel] of rawEffortByBenchmark.get(benchmarkId) ?? []) {
      const normalizedLevels = new Map<ModelEffortLevel, NormalizedObservation>();
      for (const [level, item] of perLevel) {
        normalizedLevels.set(level, normalize(item));
      }
      effortScores.set(modelKey, normalizedLevels);
    }

    byBenchmark.set(benchmarkId, { benchmark, modelScores, effortScores });
  }

  const deltaSums = new Map<string, Map<ModelEffortLevel, { sum: number; samples: number }>>();
  for (const entry of byBenchmark.values()) {
    for (const [modelKey, perLevel] of entry.effortScores) {
      const representative = entry.modelScores.get(modelKey);
      if (!representative) continue;
      let perModel = deltaSums.get(modelKey);
      if (!perModel) {
        perModel = new Map();
        deltaSums.set(modelKey, perModel);
      }
      for (const [level, observation] of perLevel) {
        const current = perModel.get(level) ?? { sum: 0, samples: 0 };
        perModel.set(level, {
          sum: current.sum + observation.normalized - representative.normalized,
          samples: current.samples + 1,
        });
      }
    }
  }
  const effortDeltas = new Map<
    string,
    Map<ModelEffortLevel, { readonly mean: number; readonly samples: number }>
  >();
  // Population shift averages per-model means so heavily benchmarked models don't dominate.
  const populationSums = new Map<ModelEffortLevel, { sum: number; models: number }>();
  for (const [modelKey, perLevel] of deltaSums) {
    const means = new Map<ModelEffortLevel, { readonly mean: number; readonly samples: number }>();
    for (const [level, { sum, samples }] of perLevel) {
      const levelMean = sum / samples;
      means.set(level, { mean: levelMean, samples });
      const population = populationSums.get(level) ?? { sum: 0, models: 0 };
      populationSums.set(level, { sum: population.sum + levelMean, models: population.models + 1 });
    }
    effortDeltas.set(modelKey, means);
  }
  const populationEffortDeltas = new Map<ModelEffortLevel, number>();
  for (const [level, { sum, models }] of populationSums) {
    populationEffortDeltas.set(level, sum / models);
  }

  const verbosityMultiplier = new Map<string, number>();
  const verbosityEffort = new Map<string, ModelEffortLevel>();
  const verbosityByEffort = new Map<string, Map<ModelEffortLevel, number>>();
  const representativeTokens = new Map<
    string,
    { readonly tokens: number; readonly effort: ModelEffortLevel | "unknown" }
  >();
  for (const [modelKey, perEffort] of rawTokensPerSuite) {
    const highest = [...perEffort].toSorted(
      ([left], [right]) =>
        (right === "unknown" ? -1 : EFFORT_LEVEL_ORDER.indexOf(right)) -
        (left === "unknown" ? -1 : EFFORT_LEVEL_ORDER.indexOf(left)),
    )[0];
    if (highest) representativeTokens.set(modelKey, { tokens: highest[1], effort: highest[0] });
  }
  if (representativeTokens.size > 0) {
    const sortedTokens = [...representativeTokens.values()]
      .map((item) => item.tokens)
      .toSorted((a, b) => a - b);
    const medianTokens = sortedTokens[Math.floor(sortedTokens.length / 2)]!;
    const multiplier = (tokens: number) => tokens / medianTokens;
    if (medianTokens > 0) {
      for (const [modelKey, { tokens, effort }] of representativeTokens) {
        verbosityMultiplier.set(modelKey, multiplier(tokens));
        if (effort !== "unknown") verbosityEffort.set(modelKey, effort);
      }
      for (const [modelKey, perEffort] of rawTokensPerSuite) {
        const levels = new Map<ModelEffortLevel, number>();
        for (const [effort, tokens] of perEffort) {
          if (effort !== "unknown") levels.set(effort, multiplier(tokens));
        }
        if (levels.size > 0) verbosityByEffort.set(modelKey, levels);
      }
    }
  }
  for (const [modelKey, spec] of Object.entries(dataset.modelSpecs ?? {})) {
    if (spec.verbosityMultiplier !== undefined && spec.verbosityMultiplier > 0) {
      verbosityMultiplier.set(modelKey.trim().toLowerCase(), spec.verbosityMultiplier);
    }
  }

  const effortRatios = new Map<string, number[]>();
  for (const levels of verbosityByEffort.values()) {
    for (const [level, tokens] of levels) {
      for (const [reference, referenceTokens] of levels) {
        const key = `${level}:${reference}`;
        const observations = effortRatios.get(key) ?? [];
        observations.push(tokens / referenceTokens);
        effortRatios.set(key, observations);
      }
    }
  }
  const effortTokenRatios = new Map(
    [...effortRatios].map(([key, observations]) => [
      key,
      observations.sort((left, right) => left - right)[Math.floor(observations.length / 2)]!,
    ]),
  );

  return {
    byBenchmark,
    knownModels,
    outputTokensPerSecond,
    verbosityMultiplier,
    verbosityEffort,
    verbosityByEffort,
    effortTokenRatios,
    effortDeltas,
    populationEffortDeltas,
  };
}

function computeModelDomainCapability(params: {
  readonly modelId: string;
  readonly domain: string;
  readonly table: NormalizedBenchmarkTable;
  readonly aliases?: Readonly<Record<string, string>> | undefined;
  readonly verificationHistory?: ReadonlyArray<LocalVerificationOutcome> | undefined;
  /** Scores the model at this effort, shifting runs without direct data by `delta`. */
  readonly effort?: { readonly level: ModelEffortLevel; readonly delta: number } | undefined;
}): {
  readonly score: number;
  readonly confidence: ModelCapabilityConfidence;
  readonly benchmarkCount: number;
  readonly effortMeasuredCount: number;
} {
  const { canonicalId, confidence } = canonicalizeModelId(
    params.modelId,
    params.table.knownModels,
    params.aliases,
  );
  const targetDomain = params.domain.trim().toLowerCase();

  let weightedSum = 0;
  let totalWeight = 0;
  let benchmarkCount = 0;
  let effortMeasuredCount = 0;
  let usedGeneralFallback = false;

  if (canonicalId !== null) {
    const collectForFilter = (predicate: (benchmark: ModelBenchmarkDefinition) => boolean) => {
      for (const entry of params.table.byBenchmark.values()) {
        if (!predicate(entry.benchmark)) continue;
        const obs = entry.modelScores.get(canonicalId);
        if (!obs) continue;
        let { normalized, weight } = obs;
        if (params.effort) {
          const direct = entry.effortScores.get(canonicalId)?.get(params.effort.level);
          if (direct) {
            ({ normalized, weight } = direct);
            effortMeasuredCount += 1;
          } else {
            normalized = Math.max(0, Math.min(100, normalized + params.effort.delta));
          }
        }
        weightedSum += normalized * weight;
        totalWeight += weight;
        benchmarkCount += 1;
      }
    };

    if (targetDomain === "general") {
      collectForFilter(
        (benchmark) => benchmark.domains.length > 0 || benchmark.id === "aa-intelligence-index",
      );
    } else {
      collectForFilter((benchmark) =>
        benchmark.domains.some((item) => {
          const tag = item.toLowerCase();
          return tag === targetDomain || (targetDomain === "coding" && tag === "agentic-coding");
        }),
      );
      // If the model has no benchmarks in the requested domain, fall back to general intelligence at lower confidence.
      if (benchmarkCount === 0) {
        usedGeneralFallback = true;
        collectForFilter(
          (benchmark) => benchmark.domains.length > 0 || benchmark.id === "aa-intelligence-index",
        );
      }
    }
  }

  // Empirical Bayes shrinkage toward neutral prior prevents 1-benchmark models from inflating past broadly tested models.
  let baseScore =
    totalWeight > 0
      ? (weightedSum + BENCHMARK_PRIOR_WEIGHT * NEUTRAL_CAPABILITY_SCORE) /
        (totalWeight + BENCHMARK_PRIOR_WEIGHT)
      : NEUTRAL_CAPABILITY_SCORE;
  let effectiveConfidence: ModelCapabilityConfidence =
    benchmarkCount === 0 ? "none" : confidence === "inferred" ? "inferred" : "measured";

  if (usedGeneralFallback && benchmarkCount > 0) {
    effectiveConfidence = "inferred";
    baseScore *= 0.88;
  }

  // Empirical Bayes adjustment from local plan verification outcomes.
  if (params.verificationHistory && params.verificationHistory.length > 0) {
    const modelNorm = normalizeSlug(params.modelId);
    let weightedPasses = 0;
    let weightedTotal = 0;
    for (const outcome of params.verificationHistory) {
      if (
        outcome.model.toLowerCase() !== params.modelId.toLowerCase() &&
        normalizeSlug(outcome.model) !== modelNorm
      ) {
        continue;
      }
      const weight = outcome.domain && outcome.domain.toLowerCase() === targetDomain ? 2.0 : 1.0;
      weightedTotal += weight;
      if (outcome.passed) {
        weightedPasses += weight;
      }
    }
    if (weightedTotal > 0) {
      const priorMean = baseScore / 100;
      const posterior =
        (BAYESIAN_PRIOR_STRENGTH * priorMean + weightedPasses) /
        (BAYESIAN_PRIOR_STRENGTH + weightedTotal);
      baseScore = posterior * 100;
      if (effectiveConfidence === "none") {
        effectiveConfidence = "inferred";
      }
    }
  }

  return {
    score: Math.round(baseScore * 10) / 10,
    confidence: effectiveConfidence,
    benchmarkCount,
    effortMeasuredCount,
  };
}

function windowAppliesToModel(
  window: ServerProviderUsageWindow,
  modelId: string,
  driver: string,
): boolean {
  if (driver === "antigravity" && !antigravityPoolApplies(window, modelId)) return false;
  if (!window.modelIds || window.modelIds.length === 0) return true;
  const lower = modelId.toLowerCase();
  const norm = normalizeSlug(modelId);
  return window.modelIds.some((id) => {
    const candidate = id.toLowerCase();
    return candidate === lower || normalizeSlug(candidate) === norm;
  });
}

function quotaWindows(candidate: RoutingCandidateInput) {
  return [
    ...(candidate.provider.usageLimits?.windows ?? []),
    ...(candidate.extraUsageWindows ?? []),
  ];
}

function quotaWindowKey(candidate: RoutingCandidateInput, window: ServerProviderUsageWindow) {
  return JSON.stringify([
    candidate.provider.instanceId,
    window.id,
    window.resetsAt,
    window.modelIds,
  ]);
}

function windowDurationMs(window: ServerProviderUsageWindow) {
  const minutes = window.windowDurationMins ?? (window.kind === "weekly" ? WEEK_MINS : 0);
  return minutes > 0 ? minutes * 60_000 : undefined;
}

export function reservePlanQuota(
  input: RankModelsForStepInput,
  selected: ModelRoutingCandidate,
  history: Pick<OrchestrationV2ThreadProjection, "providerThreads" | "providerTurns">,
  planned: Map<string, number>,
) {
  if (selected.billingMode !== "subscription") return;
  const candidate = input.candidates.find(
    ({ provider, model }) =>
      provider.instanceId === selected.providerInstanceId && model.slug === selected.model,
  );
  if (!candidate) return;

  const { provider } = candidate;
  const usage = provider.usageLimits;
  const through = Date.parse(usage?.checkedAt ?? "");
  const threadIds = new Set(
    history.providerThreads
      .filter((thread) => thread.providerInstanceId === provider.instanceId)
      .map((thread) => thread.id),
  );
  const defaults = DEFAULT_TOKENS_BY_DIFFICULTY[input.requirement.difficulty ?? "routine"];
  const estimatedTokens =
    (input.requirement.estimatedInputTokens ?? defaults.input) +
    (input.requirement.estimatedOutputTokens ?? defaults.output) *
      (selected.verbosityMultiplier ?? 1);
  const seen = new Set<string>();
  for (const window of quotaWindows(candidate)) {
    if (!windowAppliesToModel(window, selected.model, provider.driver)) continue;
    const key = quotaWindowKey(candidate, window);
    if (seen.has(key)) continue;
    seen.add(key);

    const resetsAt = Date.parse(window.resetsAt ?? "");
    if (resetsAt <= (input.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe()))) continue;
    const duration = windowDurationMs(window);
    const since = duration === undefined ? Number.NaN : resetsAt - duration;
    let observedTokens = 0;
    // Same-window local tokens cover only part of account usage. Using them as the
    // denominator conservatively estimates burn, without presuming a token allowance.
    if (usage?.windows.includes(window) && Number.isFinite(since) && window.usedPercent > 0) {
      for (const turn of history.providerTurns) {
        const tokens = turn.turnTokenUsage;
        if (
          !threadIds.has(turn.providerThreadId) ||
          tokens?.usageStatus !== "complete" ||
          tokens.localCommand ||
          turn.promptDropped ||
          turn.startedAt === null ||
          DateTime.toEpochMillis(turn.startedAt) < since ||
          turn.completedAt === null ||
          DateTime.toEpochMillis(turn.completedAt) > through ||
          (window.modelIds?.length &&
            (!turn.model || !windowAppliesToModel(window, turn.model, provider.driver)))
        )
          continue;
        observedTokens +=
          tokens.inputTokens +
          tokens.outputTokens +
          (tokens.otherUsage?.inputTokens ?? 0) +
          (tokens.otherUsage?.outputTokens ?? 0);
      }
    }
    let projectedPercent: number | undefined;
    if (observedTokens > 0) {
      projectedPercent = (window.usedPercent * estimatedTokens) / observedTokens;
    } else if (
      selected.driverKind === "codex" &&
      window.kind === "session" &&
      duration === CODEX_ALLOWANCE_WINDOW_MS &&
      (provider.auth.label === "ChatGPT Plus Subscription" ||
        provider.auth.label === "ChatGPT Business Subscription")
    ) {
      // Use the low end of the published five-hour local-message range for one step.
      // https://learn.chatgpt.com/docs/pricing
      const allowance =
        input.dataset.modelSpecs?.[normalizeSlug(selected.model)]?.codexAllowance?.min;
      if (allowance) projectedPercent = 100 / allowance;
    }
    if (projectedPercent !== undefined) {
      planned.set(key, (planned.get(key) ?? 0) + projectedPercent);
    }
  }
}

interface QuotaEvaluation {
  readonly exhaustedReason: string | null;
  /** Undefined when no usage window applies to the model. */
  readonly pressure: number | undefined;
  readonly summary: string;
}

function evaluateUsageLimits(
  candidate: RoutingCandidateInput,
  plannedQuotaUsage: ReadonlyMap<string, number> | undefined,
  nowMs: number,
): QuotaEvaluation {
  const { usageLimits } = candidate.provider;
  if (usageLimits?.zeroSpendCap) {
    return {
      exhaustedReason: "Provider has a $0 monthly spend cap.",
      pressure: Number.POSITIVE_INFINITY,
      summary: "$0 spend cap",
    };
  }

  const allWindows = quotaWindows(candidate).filter(
    (window) =>
      !(Date.parse(window.resetsAt ?? "") <= nowMs) &&
      windowAppliesToModel(window, candidate.model.slug, candidate.provider.driver),
  );

  if (allWindows.length === 0) {
    return {
      exhaustedReason: null,
      pressure: undefined,
      summary: "no usage window reported",
    };
  }

  let worstPressure = 0;
  let worstSummary = "low usage";

  for (const window of allWindows) {
    const resetsAtMs = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
    const hasReset = Number.isFinite(resetsAtMs);
    const remainingMs = hasReset ? Math.max(0, resetsAtMs - nowMs) : Number.NaN;
    const planned = plannedQuotaUsage?.get(quotaWindowKey(candidate, window)) ?? 0;
    const usedPercent = Math.min(100, window.usedPercent + planned);
    const qualifier = planned > 0 ? " projected" : "";
    const displayedPercent = planned > 0 ? usedPercent.toFixed(1) : Math.round(usedPercent);
    const summary = `${displayedPercent}% ${window.kind}${qualifier} used`;

    if (
      usedPercent >= EXHAUSTED_USED_PERCENT &&
      (!hasReset || remainingMs > IMMINENT_RESET_MS || (planned > 0 && usedPercent === 100))
    ) {
      return {
        exhaustedReason: `${window.label} limit is at ${displayedPercent}%${qualifier}${hasReset ? ` (resets in ${Math.ceil(remainingMs / 60_000)}m)` : ""}.`,
        pressure: Number.POSITIVE_INFINITY,
        summary,
      };
    }

    const duration = windowDurationMs(window);
    const elapsed =
      hasReset && duration !== undefined ? Math.max(0, 1 - remainingMs / duration) : 1;
    // Use it or lose it: project end-of-window use at the current pace (used + pace x
    // remaining = used / elapsed). Squaring keeps on-pace at list price, makes quota that
    // would expire unused cheaper, and makes quota that would run out before reset steeply dearer.
    const projected = usedPercent / 100 / Math.max(elapsed, PACE_MIN_ELAPSED);
    const pressure = projected ** 2;

    if (pressure >= worstPressure) {
      worstPressure = pressure;
      worstSummary = `${summary}, ${Math.round(projected * 100)}% at reset on pace`;
    }
  }

  return {
    exhaustedReason: null,
    pressure: Math.max(MIN_REPORTED_QUOTA_PRESSURE, worstPressure),
    summary: worstSummary,
  };
}

/** Collects extra hub usage windows that apply to a provider instance from UsageLimitSources snapshots. */
export function collectHubUsageWindowsForProvider(
  provider: ServerProvider,
  snapshots: ReadonlyArray<UsageLimitSourceSnapshot>,
): ReadonlyArray<ServerProviderUsageWindow> {
  const windows: Array<ServerProviderUsageWindow> = [];
  for (const snapshot of snapshots) {
    for (const account of snapshot.accounts) {
      if (account.driver !== provider.driver) continue;
      if (
        provider.auth.email &&
        account.email &&
        provider.auth.email.toLowerCase() !== account.email.toLowerCase()
      ) {
        continue;
      }
      if (account.usageLimits.unavailable) continue;
      windows.push(...account.usageLimits.windows);
    }
    for (const quotaAccount of snapshot.quotaAccounts ?? []) {
      if (
        quotaAccount.providerInstanceId &&
        quotaAccount.providerInstanceId !== provider.instanceId
      ) {
        continue;
      }
      windows.push(...quotaAccount.windows);
    }
  }
  return windows;
}

/** Extracts past plan step verification outcomes from a thread's todo_list plans. */
export function extractVerificationHistory(
  plans: ReadonlyArray<OrchestrationV2PlanArtifact> | undefined,
): ReadonlyArray<LocalVerificationOutcome> {
  if (!plans || plans.length === 0) return [];
  const outcomes: Array<LocalVerificationOutcome> = [];
  for (const plan of plans) {
    if (plan.kind !== "todo_list") continue;
    for (const step of plan.steps) {
      const verification = step.orchestration?.verification;
      if (!verification) continue;
      const attempt = step.orchestration?.attempts.find(
        (item) => item.taskId === verification.taskId,
      );
      const model = attempt?.modelSelection.model ?? step.orchestration?.modelSelection.model;
      if (!model) continue;
      outcomes.push({
        model,
        passed: verification.passed,
      });
    }
  }
  return outcomes;
}

// OpenCode's `variant` and Pi's `thinking` only say what they control in their labels.
const EFFORT_DESCRIPTOR_RE = /reasoning|effort|thought|thinking/i;

// "default" sends no effort, and Claude's ultrathink is a prompt keyword; neither is a level.
function effortLevelForOption(choiceId: string): ModelEffortLevel | null {
  const lower = choiceId
    .trim()
    .toLowerCase()
    .replaceAll(/[\s_-]/g, "");
  if (lower === "none" || lower === "off" || lower === "disabled") return "none";
  if (lower === "minimal" || lower === "min") return "minimal";
  if (lower === "low") return "low";
  if (lower === "medium" || lower === "med" || lower === "standard") return "medium";
  if (lower === "high") return "high";
  if (lower === "xhigh" || lower === "extrahigh") return "xhigh";
  if (lower === "max") return "max";
  return null;
}

interface EffortOption {
  readonly descriptorId: string;
  readonly optionId: string;
  readonly level: ModelEffortLevel;
}

/** The model's advertised reasoning/effort choices, lowest effort first. */
function listEffortOptions(model: ServerProviderModel): ReadonlyArray<EffortOption> {
  const descriptor = model.capabilities?.optionDescriptors?.find(
    (candidate): candidate is SelectProviderOptionDescriptor =>
      candidate.type === "select" &&
      candidate.role !== "mode" &&
      (candidate.role === "reasoning" ||
        EFFORT_DESCRIPTOR_RE.test(candidate.id) ||
        EFFORT_DESCRIPTOR_RE.test(candidate.label)),
  );
  if (!descriptor) return [];
  return descriptor.options
    .flatMap((option) => {
      const level = effortLevelForOption(option.id);
      return level === null
        ? []
        : [
            {
              descriptorId: descriptor.id,
              optionId: option.id,
              level,
            },
          ];
    })
    .toSorted(
      (left, right) =>
        EFFORT_LEVEL_ORDER.indexOf(left.level) - EFFORT_LEVEL_ORDER.indexOf(right.level),
    );
}

/** Difficulty rule used when there is no effort-level benchmark data for the model. */
function ruleEffortOption(
  options: ReadonlyArray<EffortOption>,
  difficulty: ModelRoutingDifficulty,
): EffortOption | undefined {
  const reasoning = options.filter((option) => option.level !== "none");
  const pool = reasoning.length > 0 ? reasoning : options;
  const target = difficulty === "mechanical" ? "low" : difficulty === "routine" ? "medium" : "high";
  return (
    pool.findLast(
      (option) => EFFORT_LEVEL_ORDER.indexOf(option.level) <= EFFORT_LEVEL_ORDER.indexOf(target),
    ) ?? pool[0]
  );
}

const optionSelection = (option: EffortOption): ReadonlyArray<ProviderOptionSelection> => [
  { id: option.descriptorId, value: option.optionId },
];

function ratesPerMillion(rate: ModelRate, inputTokens: number) {
  const tier = rate.contextTiers.find(({ thresholdTokens }) => inputTokens > thresholdTokens);
  const active = tier?.rate ?? rate;
  return {
    input: active.inputCostPerToken * 1_000_000,
    output: active.outputCostPerToken * 1_000_000,
    cachedInput: active.hasExplicitCacheReadRate
      ? active.cacheReadCostPerToken * 1_000_000
      : undefined,
  };
}

function routePricing(
  input: RankModelsForStepInput,
  driver: ProviderDriverKind,
  model: string,
  inputTokens: number,
) {
  const rawId = model.trim().toLowerCase();
  const prefix = driver.toLowerCase() + "/";
  const routeId = rawId.startsWith(prefix) ? rawId.slice(prefix.length) : rawId;
  const spec = input.dataset.modelSpecs?.[rawId] ?? input.dataset.modelSpecs?.[routeId];
  const pricing = input.dataset.modelSpecs?.[`${prefix}${routeId}`]?.pricing ?? spec?.pricing;
  const free = spec?.freeRoute?.driver === driver ? spec.freeRoute : undefined;
  const catalog = free
    ? { input: 0, output: 0, cachedInput: 0, asOf: free.asOf, sourceUrl: free.sourceUrl }
    : pricing?.driver === driver
      ? pricing.longContext && inputTokens >= pricing.longContext.minInputTokens
        ? pricing.longContext
        : pricing
      : undefined;
  const override = input.overrideRateTable?.get(model.trim());
  if (override) {
    return { ...ratesPerMillion(override, inputTokens), source: "usagePriceOverrides" };
  }
  const liveRate = input.rateTable && lookupRate(input.rateTable, model);
  const registry = liveRate ? ratesPerMillion(liveRate, inputTokens) : undefined;
  const published = catalog?.input !== undefined && catalog.output !== undefined;
  const live = registry && (registry.input > 0 || registry.output > 0);
  if (live && (!published || (input.rateTableFetchedAtMs ?? 0) > (Date.parse(catalog.asOf) || 0))) {
    const date =
      input.rateTableFetchedAtMs === undefined
        ? " (fetch date unavailable)"
        : ` fetched ${DateTime.formatIso(DateTime.makeUnsafe(input.rateTableFetchedAtMs)).slice(0, 10)}`;
    return { ...registry, source: `LiteLLM${date}` };
  }
  if (published) {
    return {
      ...catalog,
      input: catalog.input,
      output: catalog.output,
      source: `${free ? "listed free tier, " : ""}${catalog.sourceUrl} as of ${catalog.asOf}`,
    };
  }
  return undefined;
}

export function rankModelsForStep(input: RankModelsForStepInput): ModelRoutingResult {
  const nowMs = input.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());
  const evaluatedAt = IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(nowMs)));
  const difficulty: ModelRoutingDifficulty = input.requirement.difficulty ?? "routine";
  const domain = input.requirement.domain.trim();
  const tokenDefaults = DEFAULT_TOKENS_BY_DIFFICULTY[difficulty];
  const estimatedInputTokens = input.requirement.estimatedInputTokens ?? tokenDefaults.input;
  const cachedInputTokens = Math.min(
    estimatedInputTokens,
    input.requirement.estimatedCachedInputTokens ?? 0,
  );
  const uncachedInputTokens = estimatedInputTokens - cachedInputTokens;
  const estimatedOutputTokens = input.requirement.estimatedOutputTokens ?? tokenDefaults.output;

  const table = buildNormalizedBenchmarks(input.dataset, nowMs);

  const excluded: Array<ModelRoutingExcludedCandidate> = [];
  const eligible: Array<{
    readonly providerInstanceId: ProviderInstanceId;
    readonly driverKind: ProviderDriverKind;
    readonly model: string;
    readonly label?: string;
    readonly capabilityScore: number;
    readonly capabilityConfidence: ModelCapabilityConfidence;
    readonly benchmarkCount: number;
    readonly billingMode: ProviderBillingMode;
    readonly estimatedCostUsd?: number;
    readonly quotaPressure?: number;
    readonly outputTokensPerSecond?: number;
    readonly verbosityMultiplier?: number;
    readonly recommendedOptions?: ReadonlyArray<ProviderOptionSelection>;
    readonly effortLevel?: ModelEffortLevel;
    readonly effortNote?: string;
    readonly effectiveCost: number;
    readonly costSummary: string;
    readonly isFavorite: boolean;
    readonly isInheritedProvider: boolean;
  }> = [];

  const needsVision = input.requirement.requireVision === true || domain.toLowerCase() === "vision";
  const requiredContextTokens = input.requirement.requiredContextTokens;
  const preferFast = input.requirement.preferFast === true || difficulty === "mechanical";

  const evaluated = input.candidates.map((candidate) => ({
    candidate,
    quota: evaluateUsageLimits(candidate, input.plannedQuotaUsage, nowMs),
  }));
  const unknownQuotaPressure = Math.max(
    MIN_UNKNOWN_QUOTA_PRESSURE,
    ...evaluated.flatMap(({ candidate, quota }) =>
      quota.pressure !== undefined &&
      Number.isFinite(quota.pressure) &&
      resolveBillingMode(candidate.provider, candidate.instanceConfig) === "subscription"
        ? [quota.pressure]
        : [],
    ),
  );

  for (const { candidate, quota } of evaluated) {
    const reasons: Array<string> = [];
    if (!candidate.canRunChildTask || candidate.constraints.length > 0) {
      reasons.push(
        ...(candidate.constraints.length > 0
          ? candidate.constraints
          : ["Provider cannot run child tasks."]),
      );
    }
    if (candidate.model.isLegacy && !input.requirement.includeLegacy) {
      reasons.push("Model is marked legacy.");
    }

    const { canonicalId, confidence } = canonicalizeModelId(
      candidate.model.slug,
      table.knownModels,
      input.dataset.modelAliases,
    );
    const specKey = canonicalId ?? normalizeSlug(candidate.model.slug);
    const spec =
      input.dataset.modelSpecs?.[specKey] ?? input.dataset.modelSpecs?.[candidate.model.slug];

    if (needsVision && spec?.supportsVision === false) {
      reasons.push("Model does not support vision input.");
    }
    if (
      requiredContextTokens !== undefined &&
      spec?.contextWindowTokens !== undefined &&
      spec.contextWindowTokens < requiredContextTokens
    ) {
      reasons.push(
        `Context window (${spec.contextWindowTokens.toLocaleString()}) is smaller than required (${requiredContextTokens.toLocaleString()}).`,
      );
    }

    if (quota.exhaustedReason !== null) {
      reasons.push(quota.exhaustedReason);
    }

    if (reasons.length > 0) {
      excluded.push({
        providerInstanceId: candidate.provider.instanceId,
        driverKind: candidate.provider.driver,
        model: candidate.model.slug,
        reasons,
      });
      continue;
    }

    const billingMode = resolveBillingMode(candidate.provider, candidate.instanceConfig);
    const outputTokensPerSecond = table.outputTokensPerSecond.get(specKey);
    const tokenKey = confidence === "measured" ? specKey : normalizeSlug(candidate.model.slug);
    const modelVerbosity = table.verbosityMultiplier.get(tokenKey);
    const modelId = candidate.model.slug;
    const driver = candidate.provider.driver;
    const routeSpec = input.dataset.modelSpecs?.[normalizeSlug(modelId)];
    const rates = routePricing(input, driver, modelId, estimatedInputTokens);
    const carbonQuota =
      billingMode === "subscription" &&
      driver === "antigravity" &&
      domain.toLowerCase() === "coding" &&
      rates === undefined
        ? routeSpec?.antigravityQuota
        : undefined;
    const carbonRates =
      carbonQuota && routePricing(input, driver, "gemini-4-carbon", estimatedInputTokens);

    const effortOptions = listEffortOptions(candidate.model).filter(
      ({ level }) =>
        EFFORT_LEVEL_ORDER.indexOf(level) <=
        EFFORT_LEVEL_ORDER.indexOf(AUTO_EFFORT_CAP[difficulty]),
    );
    const ruleOption = ruleEffortOption(effortOptions, difficulty);
    const variants = effortOptions.flatMap((option) => {
      const measuredDelta =
        canonicalId === null ? null : effortDeltaFor(table, canonicalId, option.level);
      const crossModel =
        canonicalId !== null &&
        (difficulty === "hard" || (option === ruleOption && table.effortDeltas.has(canonicalId)))
          ? table.populationEffortDeltas.get(option.level)
          : undefined;
      const delta = measuredDelta ?? crossModel;
      return delta === undefined ? [] : [{ option, delta, estimated: measuredDelta === null }];
    });
    const scoredOptions: ReadonlyArray<{
      readonly option: EffortOption | undefined;
      readonly delta?: number;
      readonly estimated?: boolean;
    }> =
      variants.length === 0 ||
      (difficulty !== "hard" && ruleOption && !variants.some(({ option }) => option === ruleOption))
        ? [...variants, { option: ruleOption }]
        : variants;

    for (const variant of scoredOptions) {
      const capability = computeModelDomainCapability({
        modelId: candidate.model.slug,
        domain,
        table,
        aliases: input.dataset.modelAliases,
        verificationHistory: input.verificationHistory,
        effort:
          variant.option && variant.delta !== undefined
            ? { level: variant.option.level, delta: variant.delta }
            : undefined,
      });
      const effortTokens = variant.option
        ? verbosityAtEffort(table, tokenKey, variant.option.level)
        : undefined;
      const verbosityMultiplier = effortTokens?.multiplier ?? modelVerbosity;
      const effectiveVerbosity = verbosityMultiplier ?? 1.0;
      const verbosityTag =
        verbosityMultiplier !== undefined && Math.abs(verbosityMultiplier - 1) >= 0.15
          ? `, ${verbosityMultiplier.toFixed(1)}x tokens`
          : "";

      const price = rates ?? carbonRates;
      const pricedVerbosity = carbonRates
        ? variant.option
          ? verbosityAtEffort(table, "gemini-4-carbon", variant.option.level).multiplier
          : (table.verbosityMultiplier.get("gemini-4-carbon") ?? 1)
        : effectiveVerbosity;
      const estimatedCostUsd = price
        ? ((uncachedInputTokens * price.input +
            cachedInputTokens * (price.cachedInput ?? price.input) +
            estimatedOutputTokens * pricedVerbosity * price.output) /
            1_000_000) *
          (carbonRates ? carbonQuota.relativeToCarbon : 1)
        : undefined;
      const quotaPressure =
        billingMode === "subscription" ? (quota.pressure ?? unknownQuotaPressure) : undefined;
      const effectiveCost =
        estimatedCostUsd === undefined
          ? UNKNOWN_EFFECTIVE_COST
          : estimatedCostUsd * (quotaPressure ?? 1);
      const priceNotes = price
        ? [
            price.source,
            ...(cachedInputTokens > 0 && price.cachedInput === undefined
              ? ["cached input billed at input rate"]
              : []),
            ...(carbonRates
              ? [
                  `${carbonQuota.relativeToCarbon}x Carbon quota burn on Terminal-Bench 4.1, ${carbonQuota.sourceUrl} as of ${carbonQuota.asOf}`,
                ]
              : []),
          ].join(", ")
        : undefined;
      const cost =
        estimatedCostUsd === undefined
          ? "price unknown"
          : `~$${estimatedCostUsd.toFixed(3)}/step${verbosityTag}, ${priceNotes}`;
      const costSummary =
        quotaPressure === undefined
          ? `metered (${cost})`
          : `subscription (${quota.summary}, pressure ${quotaPressure.toFixed(2)}, ${price ? "list price " : ""}${cost})`;

      const effortNote = variant.option
        ? (variant.delta === undefined
            ? `${variant.option.level} effort by difficulty`
            : variant.estimated
              ? `${variant.option.level} effort, cross-model effort shift`
              : `${variant.option.level} effort, ${capability.effortMeasuredCount}/${capability.benchmarkCount} measured at it`) +
          (effortTokens?.estimated ? ", estimated effort token scaling" : "")
        : modelVerbosity === undefined && estimatedCostUsd !== undefined && estimatedCostUsd > 0
          ? "estimated output token usage"
          : undefined;

      eligible.push({
        providerInstanceId: candidate.provider.instanceId,
        driverKind: candidate.provider.driver,
        model: candidate.model.slug,
        ...(candidate.model.name !== candidate.model.slug ? { label: candidate.model.name } : {}),
        capabilityScore: capability.score,
        capabilityConfidence: capability.confidence,
        benchmarkCount: capability.benchmarkCount,
        billingMode,
        ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
        ...(quotaPressure !== undefined ? { quotaPressure } : {}),
        ...(outputTokensPerSecond !== undefined ? { outputTokensPerSecond } : {}),
        ...(verbosityMultiplier !== undefined ? { verbosityMultiplier } : {}),
        ...(variant.option
          ? {
              recommendedOptions: optionSelection(variant.option),
              effortLevel: variant.option.level,
            }
          : {}),
        ...(effortNote !== undefined ? { effortNote } : {}),
        effectiveCost,
        costSummary,
        isFavorite: candidate.isFavorite,
        isInheritedProvider: candidate.isInheritedProvider,
      });
    }
  }

  if (eligible.length === 0) {
    return {
      domain,
      difficulty,
      recommended: null,
      ranked: [],
      excluded,
      fallbackUsed: false,
      evaluatedAt,
    };
  }

  type Candidate = (typeof eligible)[number];
  const hasMeasuredCandidate = eligible.some((item) => item.capabilityConfidence === "measured");
  const domainCoverage = Math.max(
    ...eligible
      .filter(
        (item) =>
          (!hasMeasuredCandidate || item.capabilityConfidence === "measured") &&
          item.capabilityScore >= GATE_RULES.hard.floor,
      )
      .map((item) => item.benchmarkCount),
  );
  const requiredHardBenchmarks = Math.max(
    MIN_HARD_BENCHMARKS_FLOOR,
    Math.min(MIN_HARD_BENCHMARKS, domainCoverage),
  );
  const hasEvidence = (item: Candidate) =>
    item.capabilityConfidence !== "none" && item.benchmarkCount > 0;
  const evidenceTier = (item: Candidate) =>
    !hasEvidence(item) ? 0 : item.benchmarkCount < MIN_HARD_BENCHMARKS ? 1 : 2;
  const meetsEvidenceGate = (item: Candidate) => {
    if (difficulty === "hard") {
      return (
        hasEvidence(item) &&
        item.benchmarkCount >= requiredHardBenchmarks &&
        (!hasMeasuredCandidate || item.capabilityConfidence === "measured")
      );
    }
    return difficulty === "mechanical" || hasEvidence(item);
  };
  const bestCapability = Math.max(
    ...eligible
      .filter((item) => meetsEvidenceGate(item) && hasEvidence(item))
      .map((item) => item.capabilityScore),
  );

  const modelKey = (item: Candidate) => `${item.providerInstanceId}\u0000${item.model}`;
  const passesGate = (item: Candidate): boolean => {
    if (!meetsEvidenceGate(item)) return false;
    if (difficulty === "mechanical" && item.capabilityConfidence === "none") return true;
    const { floor, spread } = GATE_RULES[difficulty];
    return item.capabilityScore >= Math.max(floor, bestCapability - spread);
  };

  // Fixed buckets keep tie-breaks transitive; "within 0.5" style thresholds are not.
  const preferStronger = (left: Candidate, right: Candidate) => {
    const capabilityCmp =
      Math.round(right.capabilityScore * 2) - Math.round(left.capabilityScore * 2);
    if (capabilityCmp !== 0) return capabilityCmp;
    const evidenceCmp = evidenceTier(right) - evidenceTier(left);
    if (evidenceCmp !== 0) return evidenceCmp;
    if (left.isFavorite !== right.isFavorite) return left.isFavorite ? -1 : 1;
    if (left.isInheritedProvider !== right.isInheritedProvider) {
      return left.isInheritedProvider ? -1 : 1;
    }
    const speedCmp =
      Math.round((right.outputTokensPerSecond ?? 0) / 10) -
      Math.round((left.outputTokensPerSecond ?? 0) / 10);
    if (preferFast && speedCmp !== 0) return speedCmp;
    const providerCmp = left.providerInstanceId.localeCompare(right.providerInstanceId);
    if (providerCmp !== 0) return providerCmp;
    const modelCmp = left.model.localeCompare(right.model);
    if (modelCmp !== 0) return modelCmp;
    return left.effectiveCost - right.effectiveCost;
  };

  const bestByModel = new Map<string, number>();
  for (const item of eligible) {
    const key = modelKey(item);
    bestByModel.set(key, Math.max(bestByModel.get(key) ?? -Infinity, item.capabilityScore));
  }
  const selectable = (item: Candidate) =>
    passesGate(item) &&
    (difficulty !== "hard" ||
      item.capabilityScore >= bestByModel.get(modelKey(item))! - HARD_EFFORT_SCORE_TOLERANCE);
  const margin = QUALITY_MARGIN[difficulty];
  const [passing, failing] = eligible.reduce<[Array<Candidate>, Array<Candidate>]>(
    (groups, item) => {
      groups[selectable(item) ? 0 : 1].push(item);
      return groups;
    },
    [[], []],
  );
  const bestPassing = Math.max(...passing.map((item) => item.capabilityScore));
  const bestFailing = Math.max(
    ...failing.filter((item) => !passesGate(item)).map((item) => item.capabilityScore),
  );
  const withinMargin = (item: Candidate) =>
    item.capabilityScore >= (selectable(item) ? bestPassing : bestFailing) - margin;
  const costBucket = (item: Candidate) =>
    item.effectiveCost > 0
      ? Math.round(Math.log(item.effectiveCost) / NEAR_TIE_COST_LOG)
      : Number.MIN_SAFE_INTEGER;
  const unknownPrice = (item: Candidate) => item.estimatedCostUsd === undefined;
  const byQualityThenCost = (left: Candidate, right: Candidate) =>
    Number(withinMargin(right)) - Number(withinMargin(left)) ||
    Number(hasEvidence(right)) - Number(hasEvidence(left)) ||
    Number(unknownPrice(left)) - Number(unknownPrice(right)) ||
    costBucket(left) - costBucket(right) ||
    preferStronger(left, right);
  // Fallback ranks by capability, but metered spend loses to a comparable subscription.
  const subscriptionFirst = (left: Candidate, right: Candidate) =>
    withinMargin(left) && withinMargin(right)
      ? Number(right.billingMode === "subscription") - Number(left.billingMode === "subscription")
      : 0;
  const byFallbackCapability = (left: Candidate, right: Candidate) =>
    Number(withinMargin(right)) - Number(withinMargin(left)) ||
    subscriptionFirst(left, right) ||
    preferStronger(left, right);

  // Each model is represented by its first variant in rank order.
  const seenModels = new Set<string>();
  const sorted = [
    ...passing.toSorted(byQualityThenCost),
    ...failing.toSorted(byFallbackCapability),
  ].filter((item) => {
    const key = modelKey(item);
    if (seenModels.has(key)) return false;
    seenModels.add(key);
    return true;
  });

  const ranked: Array<ModelRoutingCandidate> = sorted.map((item) => {
    const passedCapabilityGate = passesGate(item);
    const gateNote = passedCapabilityGate ? `passes ${difficulty}` : `below ${difficulty} gate`;
    const confNote =
      item.capabilityConfidence === "measured"
        ? `${item.benchmarkCount} benchmarks`
        : item.capabilityConfidence === "inferred"
          ? "inferred"
          : "unbenchmarked";
    const tieNotes: Array<string> = [];
    if (item.outputTokensPerSecond !== undefined) {
      tieNotes.push(`${Math.round(item.outputTokensPerSecond)} tok/s`);
    }
    if (item.isFavorite) tieNotes.push("favorite");
    if (item.isInheritedProvider) tieNotes.push("same provider");

    const effortPart = item.effortNote !== undefined ? `; ${item.effortNote}` : "";
    const reason = `${gateNote} (${domain} ${item.capabilityScore.toFixed(1)}, ${confNote})${effortPart}; ${item.costSummary}${tieNotes.length > 0 ? `; ${tieNotes.join(", ")}` : ""}`;

    return {
      providerInstanceId: item.providerInstanceId,
      driverKind: item.driverKind,
      model: item.model,
      ...(item.label !== undefined ? { label: item.label } : {}),
      capabilityScore: item.capabilityScore,
      capabilityConfidence: item.capabilityConfidence,
      benchmarkCount: item.benchmarkCount,
      billingMode: item.billingMode,
      ...(item.estimatedCostUsd !== undefined ? { estimatedCostUsd: item.estimatedCostUsd } : {}),
      ...(item.quotaPressure !== undefined ? { quotaPressure: item.quotaPressure } : {}),
      ...(item.outputTokensPerSecond !== undefined
        ? { outputTokensPerSecond: item.outputTokensPerSecond }
        : {}),
      ...(item.verbosityMultiplier !== undefined
        ? { verbosityMultiplier: item.verbosityMultiplier }
        : {}),
      ...(item.recommendedOptions !== undefined
        ? { recommendedOptions: item.recommendedOptions }
        : {}),
      effectiveCost: item.effectiveCost,
      passedCapabilityGate,
      isFavorite: item.isFavorite,
      isInheritedProvider: item.isInheritedProvider,
      reason,
    };
  });

  return {
    domain,
    difficulty,
    recommended: ranked[0] ?? null,
    ranked,
    excluded,
    fallbackUsed: !ranked[0]?.passedCapabilityGate,
    evaluatedAt,
  };
}
