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
  ProviderBillingMode,
  ProviderDriverKind,
  ProviderInstanceConfig,
  ProviderInstanceId,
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
]);

const METERED_AUTH_RE = /api[_-]?key|apikey|token|metered|payg/i;
const SUBSCRIPTION_AUTH_RE = /oauth|sub|pro|max|plus|team|enterprise|chatgpt|claude|account/i;

const EXHAUSTED_USED_PERCENT = 95;
const IMMINENT_RESET_MS = 15 * 60 * 1000;
const NEUTRAL_CAPABILITY_SCORE = 50;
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

  return {
    benchmarks: [...benchmarkMap.values()],
    scores: [...scoreMap.values()],
    ...(Object.keys(modelAliases).length > 0 ? { modelAliases } : {}),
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
}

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

  for (const entry of dataset.scores) {
    const modelKey = entry.model.trim().toLowerCase();
    if (entry.benchmark === "price-output-per-mtok") {
      if (entry.score >= 0) {
        fallbackOutputPricePerMTok.set(modelKey, entry.score);
      }
      continue;
    }

    const benchmark = benchmarkById.get(entry.benchmark);
    if (!benchmark) continue;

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
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = max - min;

    const normalizedMap = new Map<
      string,
      { readonly normalized: number; readonly weight: number }
    >();
    for (const [modelKey, item] of perModel) {
      let normalized: number;
      if (span > 1e-9) {
        const relative = benchmark.higherIsBetter
          ? ((item.score - min) / span) * 100
          : ((max - item.score) / span) * 100;
        if (
          benchmark.higherIsBetter &&
          typeof benchmark.scaleMax === "number" &&
          benchmark.scaleMax > 0 &&
          item.score >= 0 &&
          item.score <= benchmark.scaleMax
        ) {
          const absolute = (item.score / benchmark.scaleMax) * 100;
          // Blend relative spread with absolute scale so a strong cohort doesn't crush mid-tier models.
          normalized = 0.5 * relative + 0.5 * absolute;
        } else {
          normalized = relative;
        }
      } else if (
        benchmark.higherIsBetter &&
        typeof benchmark.scaleMax === "number" &&
        benchmark.scaleMax > 0
      ) {
        normalized = Math.max(0, Math.min(100, (item.score / benchmark.scaleMax) * 100));
      } else {
        normalized = NEUTRAL_CAPABILITY_SCORE;
      }

      normalizedMap.set(modelKey, {
        normalized: Math.max(0, Math.min(100, normalized)),
        weight: item.weight,
      });
    }

    byBenchmark.set(benchmarkId, { benchmark, modelScores: normalizedMap });
  }

  return { byBenchmark, knownModels, fallbackOutputPricePerMTok };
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

  let baseScore = totalWeight > 0 ? weightedSum / totalWeight : NEUTRAL_CAPABILITY_SCORE;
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
    readonly effectiveCost: number;
    readonly costSummary: string;
    readonly isFavorite: boolean;
    readonly isInheritedProvider: boolean;
  }> = [];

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

    let effectiveCost: number;
    let estimatedCostUsd: number | undefined;
    let quotaPressure: number | undefined;
    let costSummary: string;

    if (billingMode === "subscription") {
      quotaPressure = quota.pressure;
      // Map quota pressure onto USD-equivalent scale so relaxed subscriptions beat paid APIs,
      // while high burn-rate subscriptions yield to cheaper API or less-pressured subscriptions.
      effectiveCost =
        Math.round(0.02 * Math.pow(Math.max(0.05, quota.pressure), 1.5) * 10_000) / 10_000;
      costSummary = `subscription (${quota.summary}, pressure ${quota.pressure.toFixed(2)})`;
    } else {
      const priced = estimateMeteredStepCostUsd({
        modelId: candidate.model.slug,
        inputTokens: estimatedInputTokens,
        outputTokens: estimatedOutputTokens,
        overrideRateTable: input.overrideRateTable,
        rateTable: input.rateTable,
        fallbackOutputPricePerMTok: table.fallbackOutputPricePerMTok,
      });
      estimatedCostUsd = priced.costUsd;
      effectiveCost = priced.costUsd ?? UNKNOWN_METERED_COST_USD;
      costSummary = priced.isFree
        ? "free tier ($0)"
        : priced.costUsd !== undefined
          ? `metered (~$${priced.costUsd.toFixed(3)}/step)`
          : "metered (price unknown)";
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

  const passesGate = (item: (typeof eligible)[number]): boolean => {
    if (difficulty === "hard") {
      if (hasBenchmarkedCandidate && item.capabilityConfidence === "none") return false;
      return item.capabilityScore >= Math.max(55, bestCapability - 12);
    }
    if (difficulty === "routine") {
      return item.capabilityScore >= Math.max(45, bestCapability - 25);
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
