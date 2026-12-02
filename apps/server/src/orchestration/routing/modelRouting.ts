import * as DateTime from "effect/DateTime";
import type {
  ModelBenchmarkDataset,
  ModelBenchmarkDefinition,
  ModelBenchmarkOverrides,
  ModelBenchmarkScore,
  ModelCapabilityConfidence,
  ModelRoutingCandidate,
  ModelRoutingDifficulty,
  ModelRoutingExcludedCandidate,
  ModelRoutingResult,
  ModelRoutingStepRequirement,
  ModelSpecMetadata,
  OrchestrationV2PlanArtifact,
  ProviderBillingMode,
  ProviderDriverKind,
  ProviderInstanceConfig,
  ProviderInstanceId,
  ProviderOptionSelection,
  SelectProviderOptionDescriptor,
  ServerProvider,
  ServerProviderModel,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { IsoDateTime } from "@t3tools/contracts";
import { lookupRate, type RateTable } from "../../usage/usagePricing.ts";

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
  readonly overrideRateTable?: RateTable;
  readonly verificationHistory?: ReadonlyArray<LocalVerificationOutcome>;
  readonly nowMs?: number;
}

const DEFAULT_TOKENS_BY_DIFFICULTY: Record<
  ModelRoutingDifficulty,
  { readonly input: number; readonly output: number }
> = {
  mechanical: { input: 10_000, output: 2_000 },
  routine: { input: 30_000, output: 6_000 },
  hard: { input: 80_000, output: 16_000 },
};

const DEFAULT_WINDOW_DURATION_MINS: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 300,
  weekly: 10_080,
  monthly: 43_200,
  other: 1_440,
};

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
const UNKNOWN_METERED_COST_USD = 0.05;
const DEFAULT_SUBSCRIPTION_PRESSURE = 0.35;
const COST_TIE_EPSILON_USD = 0.005;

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
    `${entry.model.toLowerCase()}::${entry.benchmark.toLowerCase()}::${entry.setting ?? ""}`;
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

  const modelSpecs: Record<string, ModelSpecMetadata> = {
    ...base.modelSpecs,
    ...overrides.modelSpecs,
  };

  return {
    benchmarks: [...benchmarkMap.values()],
    scores: [...scoreMap.values()],
    ...(Object.keys(modelAliases).length > 0 ? { modelAliases } : {}),
    ...(Object.keys(modelSpecs).length > 0 ? { modelSpecs } : {}),
  };
}

function normalizeSlug(slug: string): string {
  let normalized = slug.trim().toLowerCase();
  const slashIdx = normalized.lastIndexOf("/");
  if (slashIdx !== -1) {
    normalized = normalized.slice(slashIdx + 1);
  }
  normalized = normalized.replace(/:free$/i, "").replace(/-free$/i, "");
  normalized = normalized.replace(/-\d{4}$/, "");
  return normalized;
}

function extractModelFamily(slug: string): string | null {
  const normalized = normalizeSlug(slug);
  const match = normalized.match(/^([a-z]+(?:-[a-z]+)?)[-._]?\d/);
  return match?.[1] ?? null;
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

  // Family fallback for newly released versions not yet in the benchmark dataset.
  const family = extractModelFamily(normalized);
  if (family) {
    const familyMatches = [...knownModels]
      .filter(
        (candidate) => candidate.startsWith(`${family}-`) || candidate.startsWith(`${family}.`),
      )
      .toSorted((left, right) => right.localeCompare(left, undefined, { numeric: true }));
    if (familyMatches.length > 0) {
      return { canonicalId: familyMatches[0]!, confidence: "inferred" };
    }
  }

  return { canonicalId: null, confidence: "none" };
}

function recencyWeight(reportedDate: string | undefined, nowMs: number): number {
  if (!reportedDate) return 0.85;
  const parsed = Date.parse(reportedDate);
  if (!Number.isFinite(parsed)) return 0.85;
  const ageDays = Math.max(0, (nowMs - parsed) / (1000 * 60 * 60 * 24));
  const decay = Math.pow(0.5, ageDays / 365);
  return Math.max(0.5, Math.min(1.0, decay));
}

interface NormalizedBenchmarkTable {
  readonly byBenchmark: ReadonlyMap<
    string,
    {
      readonly benchmark: ModelBenchmarkDefinition;
      readonly modelScores: ReadonlyMap<
        string,
        { readonly normalized: number; readonly weight: number }
      >;
    }
  >;
  readonly knownModels: ReadonlySet<string>;
  readonly fallbackOutputPricePerMTok: ReadonlyMap<string, number>;
  readonly outputTokensPerSecond: ReadonlyMap<string, number>;
  readonly verbosityMultiplier: ReadonlyMap<string, number>;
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

  const rawByBenchmark = new Map<string, Map<string, { score: number; weight: number }>>();
  const knownModels = new Set<string>();
  const fallbackOutputPricePerMTok = new Map<string, number>();
  const outputTokensPerSecond = new Map<string, number>();
  const rawTokensPerSuite = new Map<string, number>();

  for (const entry of dataset.scores) {
    const modelKey = entry.model.trim().toLowerCase();
    if (entry.benchmark === "price-output-per-mtok") {
      if (entry.score >= 0) {
        fallbackOutputPricePerMTok.set(modelKey, entry.score);
      }
      continue;
    }
    if (entry.benchmark === "output-tokens-per-second") {
      if (entry.score > 0) {
        outputTokensPerSecond.set(modelKey, entry.score);
      }
      continue;
    }
    if (entry.benchmark === "aa-tokens-per-suite") {
      if (entry.score > 0) {
        rawTokensPerSuite.set(modelKey, entry.score);
      }
      continue;
    }

    const benchmark = benchmarkById.get(entry.benchmark);
    if (!benchmark || NON_CAPABILITY_META_BENCHMARKS.has(benchmark.id)) continue;

    knownModels.add(modelKey);
    const weight =
      SOURCE_TYPE_WEIGHT[entry.sourceType] *
      (benchmark.saturated ? 0.35 : 1.0) *
      recencyWeight(entry.reportedDate, nowMs);

    let perModel = rawByBenchmark.get(entry.benchmark);
    if (!perModel) {
      perModel = new Map();
      rawByBenchmark.set(entry.benchmark, perModel);
    }

    const existing = perModel.get(modelKey);
    // Prefer higher-weight (independent/recent) entry; on tie keep the higher-performing run.
    if (
      !existing ||
      weight > existing.weight ||
      (weight === existing.weight &&
        (benchmark.higherIsBetter ? entry.score > existing.score : entry.score < existing.score))
    ) {
      perModel.set(modelKey, { score: entry.score, weight });
    }
  }

  const byBenchmark = new Map<
    string,
    {
      readonly benchmark: ModelBenchmarkDefinition;
      readonly modelScores: ReadonlyMap<
        string,
        { readonly normalized: number; readonly weight: number }
      >;
    }
  >();

  for (const [benchmarkId, perModel] of rawByBenchmark) {
    const benchmark = benchmarkById.get(benchmarkId);
    if (!benchmark || perModel.size === 0) continue;

    const values = [...perModel.values()].map((item) => item.score);
    const cohortSize = values.length;
    // Benchmarks with very few evaluated models have weak cross-model comparability.
    const cohortWeight = cohortSize <= 1 ? 0.15 : Math.min(1.0, (cohortSize - 1) / 6);

    const mean = values.reduce((sum, v) => sum + v, 0) / cohortSize;
    const variance = values.reduce((sum, v) => sum + (v - mean) * (v - mean), 0) / cohortSize;
    const stdDev = Math.sqrt(variance);

    const normalizedMap = new Map<
      string,
      { readonly normalized: number; readonly weight: number }
    >();
    for (const [modelKey, item] of perModel) {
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

      normalizedMap.set(modelKey, {
        normalized: Math.max(0, Math.min(100, normalized)),
        weight: item.weight * cohortWeight,
      });
    }

    byBenchmark.set(benchmarkId, { benchmark, modelScores: normalizedMap });
  }

  const verbosityMultiplier = new Map<string, number>();
  if (rawTokensPerSuite.size > 0) {
    const sortedTokens = [...rawTokensPerSuite.values()].toSorted((a, b) => a - b);
    const medianTokens = sortedTokens[Math.floor(sortedTokens.length / 2)]!;
    if (medianTokens > 0) {
      for (const [modelKey, tokens] of rawTokensPerSuite) {
        const mult = Math.max(0.35, Math.min(4.0, tokens / medianTokens));
        verbosityMultiplier.set(modelKey, Math.round(mult * 100) / 100);
      }
    }
  }
  for (const [modelKey, spec] of Object.entries(dataset.modelSpecs ?? {})) {
    if (spec.verbosityMultiplier !== undefined && spec.verbosityMultiplier > 0) {
      verbosityMultiplier.set(
        modelKey.trim().toLowerCase(),
        Math.max(0.35, Math.min(4.0, spec.verbosityMultiplier)),
      );
    }
  }

  return {
    byBenchmark,
    knownModels,
    fallbackOutputPricePerMTok,
    outputTokensPerSecond,
    verbosityMultiplier,
  };
}

function computeModelDomainCapability(params: {
  readonly modelId: string;
  readonly domain: string;
  readonly table: NormalizedBenchmarkTable;
  readonly aliases?: Readonly<Record<string, string>> | undefined;
  readonly verificationHistory?: ReadonlyArray<LocalVerificationOutcome> | undefined;
}): {
  readonly score: number;
  readonly confidence: ModelCapabilityConfidence;
  readonly benchmarkCount: number;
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

  if (canonicalId !== null) {
    const collectForFilter = (predicate: (benchmark: ModelBenchmarkDefinition) => boolean) => {
      for (const entry of params.table.byBenchmark.values()) {
        if (!predicate(entry.benchmark)) continue;
        const obs = entry.modelScores.get(canonicalId);
        if (!obs) continue;
        weightedSum += obs.normalized * obs.weight;
        totalWeight += obs.weight;
        benchmarkCount += 1;
      }
    };

    if (targetDomain === "general") {
      collectForFilter(
        (benchmark) => benchmark.domains.length > 0 || benchmark.id === "aa-intelligence-index",
      );
    } else {
      collectForFilter((benchmark) =>
        benchmark.domains.some((item) => item.toLowerCase() === targetDomain),
      );
      // If the model has no benchmarks in the requested domain, fall back to general intelligence at lower confidence.
      if (benchmarkCount === 0) {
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

  if (canonicalId !== null && targetDomain !== "general" && benchmarkCount > 0) {
    // Check if any matched benchmark actually belonged to the target domain.
    let domainMatched = false;
    for (const entry of params.table.byBenchmark.values()) {
      if (
        entry.benchmark.domains.some((item) => item.toLowerCase() === targetDomain) &&
        entry.modelScores.has(canonicalId)
      ) {
        domainMatched = true;
        break;
      }
    }
    if (!domainMatched) {
      effectiveConfidence = "inferred";
      // Discount general-domain fallback slightly so directly measured domain specialists win ties.
      baseScore *= 0.88;
    }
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
  };
}

function windowAppliesToModel(window: ServerProviderUsageWindow, modelId: string): boolean {
  if (!window.modelIds || window.modelIds.length === 0) return true;
  const lower = modelId.toLowerCase();
  const norm = normalizeSlug(modelId);
  return window.modelIds.some((id) => {
    const candidate = id.toLowerCase();
    return candidate === lower || normalizeSlug(candidate) === norm;
  });
}

interface QuotaEvaluation {
  readonly exhaustedReason: string | null;
  readonly pressure: number;
  readonly summary: string;
}

function evaluateUsageLimits(
  usageLimits: ServerProviderUsageLimits | undefined,
  extraWindows: ReadonlyArray<ServerProviderUsageWindow> | undefined,
  modelId: string,
  nowMs: number,
): QuotaEvaluation {
  if (usageLimits?.zeroSpendCap) {
    return {
      exhaustedReason: "Provider has a $0 monthly spend cap.",
      pressure: Number.POSITIVE_INFINITY,
      summary: "$0 spend cap",
    };
  }

  const allWindows: Array<ServerProviderUsageWindow> = [
    ...(usageLimits?.windows ?? []),
    ...(extraWindows ?? []),
  ].filter((window) => windowAppliesToModel(window, modelId));

  if (allWindows.length === 0) {
    return {
      exhaustedReason: null,
      pressure: DEFAULT_SUBSCRIPTION_PRESSURE,
      summary: "no usage window reported",
    };
  }

  let worstPressure = 0;
  let worstSummary = "low usage";

  for (const window of allWindows) {
    const resetsAtMs = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
    const hasReset = Number.isFinite(resetsAtMs);
    const remainingMs = hasReset ? Math.max(0, resetsAtMs - nowMs) : Number.NaN;

    if (
      window.usedPercent >= EXHAUSTED_USED_PERCENT &&
      (!hasReset || remainingMs > IMMINENT_RESET_MS)
    ) {
      return {
        exhaustedReason: `${window.label} limit is at ${Math.round(window.usedPercent)}%${hasReset ? ` (resets in ${Math.ceil(remainingMs / 60_000)}m)` : ""}.`,
        pressure: Number.POSITIVE_INFINITY,
        summary: `${Math.round(window.usedPercent)}% ${window.kind} used`,
      };
    }

    const durationMins = window.windowDurationMins ?? DEFAULT_WINDOW_DURATION_MINS[window.kind];
    const durationMs = Math.max(60_000, durationMins * 60_000);

    let pressure: number;
    if (hasReset) {
      const fractionElapsed = Math.max(0.05, Math.min(1.0, 1 - remainingMs / durationMs));
      pressure = window.usedPercent / 100 / fractionElapsed;
    } else {
      pressure = (window.usedPercent / 100) * 1.5;
    }

    if (pressure >= worstPressure) {
      worstPressure = pressure;
      worstSummary = `${Math.round(window.usedPercent)}% ${window.kind} used`;
    }
  }

  return {
    exhaustedReason: null,
    pressure: Math.round(worstPressure * 100) / 100,
    summary: worstSummary,
  };
}

function estimateMeteredStepCostUsd(params: {
  readonly modelId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly overrideRateTable?: RateTable | undefined;
  readonly rateTable?: RateTable | undefined;
  readonly fallbackOutputPricePerMTok: ReadonlyMap<string, number>;
}): { readonly costUsd: number | undefined; readonly isFree: boolean } {
  const lower = params.modelId.toLowerCase();
  if (lower.endsWith("-free") || lower.endsWith(":free")) {
    return { costUsd: 0, isFree: true };
  }

  const rate =
    (params.overrideRateTable ? lookupRate(params.overrideRateTable, params.modelId) : null) ??
    (params.rateTable ? lookupRate(params.rateTable, params.modelId) : null);

  if (rate) {
    const costUsd =
      params.inputTokens * rate.inputCostPerToken + params.outputTokens * rate.outputCostPerToken;
    return {
      costUsd: Math.round(costUsd * 10_000) / 10_000,
      isFree: costUsd === 0,
    };
  }

  const norm = normalizeSlug(params.modelId);
  const outputPerMTok = params.fallbackOutputPricePerMTok.get(norm);
  if (outputPerMTok !== undefined) {
    // Approximate input rate as 1/4 of output rate when only output price is listed.
    const inputPerMTok = outputPerMTok * 0.25;
    const costUsd =
      (params.inputTokens * inputPerMTok + params.outputTokens * outputPerMTok) / 1_000_000;
    return {
      costUsd: Math.round(costUsd * 10_000) / 10_000,
      isFree: costUsd === 0,
    };
  }

  return { costUsd: undefined, isFree: false };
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

const EFFORT_DESCRIPTOR_RE = /reasoning|effort|thought/i;

function effortTierRank(choiceId: string): number | null {
  const lower = choiceId.trim().toLowerCase();
  if (lower === "none" || lower === "off" || lower === "disabled") return 0;
  if (lower === "minimal" || lower === "min" || lower === "low") return 1;
  if (lower === "medium" || lower === "med" || lower === "standard" || lower === "default")
    return 2;
  if (lower === "high") return 3;
  if (lower === "xhigh" || lower === "max" || lower === "ultrathink" || lower === "extra_high")
    return 4;
  return null;
}

/** Recommends a reasoning/effort option value matching step difficulty when the model advertises one. */
function selectRecommendedOptions(
  model: ServerProviderModel,
  difficulty: ModelRoutingDifficulty,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  const descriptors = model.capabilities?.optionDescriptors;
  if (!descriptors || descriptors.length === 0) return undefined;

  const reasoningDescriptor = descriptors.find(
    (descriptor): descriptor is SelectProviderOptionDescriptor =>
      descriptor.type === "select" &&
      (descriptor.role === "reasoning" || EFFORT_DESCRIPTOR_RE.test(descriptor.id)),
  );
  if (!reasoningDescriptor || reasoningDescriptor.options.length === 0) return undefined;

  const rankedChoices = reasoningDescriptor.options
    .map((option) => ({ option, tier: effortTierRank(option.id) }))
    .filter(
      (entry): entry is { option: (typeof reasoningDescriptor.options)[number]; tier: number } =>
        entry.tier !== null,
    );

  if (rankedChoices.length === 0) return undefined;

  let chosen: (typeof reasoningDescriptor.options)[number] | undefined;
  if (difficulty === "mechanical") {
    const nonZero = rankedChoices
      .filter((entry) => entry.tier >= 1)
      .toSorted((a, b) => a.tier - b.tier);
    chosen = nonZero[0]?.option ?? rankedChoices.toSorted((a, b) => a.tier - b.tier)[0]?.option;
  } else if (difficulty === "routine") {
    chosen =
      rankedChoices.find((entry) => entry.tier === 2)?.option ??
      reasoningDescriptor.options.find((option) => option.isDefault) ??
      rankedChoices.toSorted((a, b) => a.tier - b.tier)[Math.floor(rankedChoices.length / 2)]
        ?.option;
  } else {
    // hard: prefer high (3) or max/xhigh (4), picking the highest available tier.
    chosen = rankedChoices.toSorted((a, b) => b.tier - a.tier)[0]?.option;
  }

  return chosen ? [{ id: reasoningDescriptor.id, value: chosen.id }] : undefined;
}

export function rankModelsForStep(input: RankModelsForStepInput): ModelRoutingResult {
  const nowMs = input.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());
  const evaluatedAt = IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(nowMs)));
  const difficulty: ModelRoutingDifficulty = input.requirement.difficulty ?? "routine";
  const domain = input.requirement.domain.trim();
  const tokenDefaults = DEFAULT_TOKENS_BY_DIFFICULTY[difficulty];
  const estimatedInputTokens = input.requirement.estimatedInputTokens ?? tokenDefaults.input;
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
    readonly effectiveCost: number;
    readonly costSummary: string;
    readonly isFavorite: boolean;
    readonly isInheritedProvider: boolean;
  }> = [];

  const needsVision = input.requirement.requireVision === true || domain.toLowerCase() === "vision";
  const requiredContextTokens = input.requirement.requiredContextTokens;
  const preferFast = input.requirement.preferFast === true || difficulty === "mechanical";

  for (const candidate of input.candidates) {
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

    const { canonicalId } = canonicalizeModelId(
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

    const quota = evaluateUsageLimits(
      candidate.provider.usageLimits,
      candidate.extraUsageWindows,
      candidate.model.slug,
      nowMs,
    );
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
    const capability = computeModelDomainCapability({
      modelId: candidate.model.slug,
      domain,
      table,
      aliases: input.dataset.modelAliases,
      verificationHistory: input.verificationHistory,
    });

    const verbosityMultiplier =
      table.verbosityMultiplier.get(specKey) ??
      (canonicalId ? table.verbosityMultiplier.get(canonicalId) : undefined);
    const effectiveVerbosity = verbosityMultiplier ?? 1.0;
    const outputTokensPerSecond =
      table.outputTokensPerSecond.get(specKey) ??
      (canonicalId ? table.outputTokensPerSecond.get(canonicalId) : undefined);
    const recommendedOptions = selectRecommendedOptions(candidate.model, difficulty);

    let effectiveCost: number;
    let estimatedCostUsd: number | undefined;
    let quotaPressure: number | undefined;
    let costSummary: string;

    if (billingMode === "subscription") {
      // Scale subscription quota pressure modestly by verbosity so verbose reasoning models
      // reflect their higher quota consumption per completed step.
      const verbosityAdjustedPressure =
        Math.round(quota.pressure * Math.pow(effectiveVerbosity, 0.5) * 100) / 100;
      quotaPressure = verbosityAdjustedPressure;
      effectiveCost =
        Math.round(0.02 * Math.pow(Math.max(0.05, verbosityAdjustedPressure), 1.5) * 10_000) /
        10_000;
      const verbosityTag =
        verbosityMultiplier !== undefined && Math.abs(verbosityMultiplier - 1) >= 0.15
          ? `, ${verbosityMultiplier.toFixed(1)}x tokens`
          : "";
      costSummary = `subscription (${quota.summary}, pressure ${verbosityAdjustedPressure.toFixed(2)}${verbosityTag})`;
    } else {
      const adjustedOutputTokens = Math.round(estimatedOutputTokens * effectiveVerbosity);
      const priced = estimateMeteredStepCostUsd({
        modelId: candidate.model.slug,
        inputTokens: estimatedInputTokens,
        outputTokens: adjustedOutputTokens,
        overrideRateTable: input.overrideRateTable,
        rateTable: input.rateTable,
        fallbackOutputPricePerMTok: table.fallbackOutputPricePerMTok,
      });
      estimatedCostUsd = priced.costUsd;
      effectiveCost = priced.costUsd ?? UNKNOWN_METERED_COST_USD;
      const verbosityTag =
        verbosityMultiplier !== undefined && Math.abs(verbosityMultiplier - 1) >= 0.15
          ? `, ${verbosityMultiplier.toFixed(1)}x tokens`
          : "";
      costSummary = priced.isFree
        ? "free tier ($0)"
        : priced.costUsd !== undefined
          ? `metered (~$${priced.costUsd.toFixed(3)}/step${verbosityTag})`
          : "metered (price unknown)";
    }

    // Apply a small speed preference discount when latency matters and speed is known.
    if (
      preferFast &&
      outputTokensPerSecond !== undefined &&
      outputTokensPerSecond > 0 &&
      effectiveCost > 0
    ) {
      const speedFactor = Math.max(0.85, Math.min(1.15, 80 / outputTokensPerSecond));
      effectiveCost = Math.round(effectiveCost * speedFactor * 10_000) / 10_000;
    }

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
      ...(recommendedOptions !== undefined ? { recommendedOptions } : {}),
      effectiveCost,
      costSummary,
      isFavorite: candidate.isFavorite,
      isInheritedProvider: candidate.isInheritedProvider,
    });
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

  const bestCapability = Math.max(...eligible.map((item) => item.capabilityScore));
  const hasBenchmarkedCandidate = eligible.some((item) => item.capabilityConfidence !== "none");
  const hasMeasuredCandidate = eligible.some((item) => item.capabilityConfidence === "measured");
  const hasMultiBenchmarkMeasured = eligible.some(
    (item) => item.capabilityConfidence === "measured" && item.benchmarkCount >= 2,
  );

  const passesGate = (item: (typeof eligible)[number]): boolean => {
    if (difficulty === "hard") {
      if (hasBenchmarkedCandidate && item.capabilityConfidence === "none") return false;
      if (hasMeasuredCandidate && item.capabilityConfidence !== "measured") return false;
      if (hasMultiBenchmarkMeasured && item.benchmarkCount < 2) return false;
      return item.capabilityScore >= Math.max(52, bestCapability - 10);
    }
    if (difficulty === "routine") {
      return item.capabilityScore >= Math.max(45, bestCapability - 22);
    }
    // mechanical: any non-excluded model with reasonable floor or unbenchmarked passes
    return item.capabilityConfidence === "none" || item.capabilityScore >= 15;
  };

  const withGate = eligible.map((item) => ({
    ...item,
    passedCapabilityGate: passesGate(item),
  }));

  const anyPassed = withGate.some((item) => item.passedCapabilityGate);
  const fallbackUsed = !anyPassed;

  const sorted = withGate.toSorted((left, right) => {
    if (left.passedCapabilityGate !== right.passedCapabilityGate) {
      return left.passedCapabilityGate ? -1 : 1;
    }

    if (anyPassed && left.passedCapabilityGate) {
      const costDiff = left.effectiveCost - right.effectiveCost;
      if (Math.abs(costDiff) > COST_TIE_EPSILON_USD) {
        return costDiff;
      }
    }

    // Either both failed gate (fallback: pick strongest) or costs are tied: prefer higher capability.
    if (Math.abs(left.capabilityScore - right.capabilityScore) > 0.5) {
      return right.capabilityScore - left.capabilityScore;
    }

    if (left.isFavorite !== right.isFavorite) {
      return left.isFavorite ? -1 : 1;
    }

    if (left.isInheritedProvider !== right.isInheritedProvider) {
      return left.isInheritedProvider ? -1 : 1;
    }

    if (
      left.outputTokensPerSecond !== undefined &&
      right.outputTokensPerSecond !== undefined &&
      Math.abs(left.outputTokensPerSecond - right.outputTokensPerSecond) > 10
    ) {
      return right.outputTokensPerSecond - left.outputTokensPerSecond;
    }

    const providerCmp = left.providerInstanceId.localeCompare(right.providerInstanceId);
    if (providerCmp !== 0) return providerCmp;
    return left.model.localeCompare(right.model);
  });

  const ranked: Array<ModelRoutingCandidate> = sorted.map((item) => {
    const gateNote = item.passedCapabilityGate
      ? `passes ${difficulty}`
      : `below ${difficulty} gate`;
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

    const reason = `${gateNote} (${domain} ${item.capabilityScore.toFixed(1)}, ${confNote}); ${item.costSummary}${tieNotes.length > 0 ? `; ${tieNotes.join(", ")}` : ""}`;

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
      passedCapabilityGate: item.passedCapabilityGate,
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
    fallbackUsed,
    evaluatedAt,
  };
}
