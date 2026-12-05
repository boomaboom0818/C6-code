import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderOptionSelections } from "./model.ts";
import { ProviderBillingMode, ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

export const ModelRoutingDifficulty = Schema.Literals(["mechanical", "routine", "hard"]);
export type ModelRoutingDifficulty = typeof ModelRoutingDifficulty.Type;

export const ModelBenchmarkSourceType = Schema.Literals(["independent", "leaderboard", "vendor"]);
export type ModelBenchmarkSourceType = typeof ModelBenchmarkSourceType.Type;

export const ModelCapabilityConfidence = Schema.Literals(["measured", "inferred", "none"]);
export type ModelCapabilityConfidence = typeof ModelCapabilityConfidence.Type;

const FiniteNumber = Schema.Number.check(Schema.isFinite());
const NonNegativeNumber = Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0));

export const ModelBenchmarkDefinition = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  domains: Schema.Array(TrimmedNonEmptyString),
  metric: TrimmedNonEmptyString,
  higherIsBetter: Schema.Boolean,
  scaleMax: Schema.optional(Schema.NullOr(FiniteNumber)),
  url: Schema.optional(TrimmedNonEmptyString),
  saturated: Schema.optional(Schema.Boolean),
  notes: Schema.optional(Schema.String),
});
export type ModelBenchmarkDefinition = typeof ModelBenchmarkDefinition.Type;

export const ModelEffortLevel = Schema.Literals([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export type ModelEffortLevel = typeof ModelEffortLevel.Type;

export const ModelBenchmarkScore = Schema.Struct({
  model: TrimmedNonEmptyString,
  benchmark: TrimmedNonEmptyString,
  score: FiniteNumber,
  setting: Schema.optional(Schema.String),
  /** Reasoning effort the score was measured at; omit when the source doesn't say. */
  effort: Schema.optional(ModelEffortLevel),
  sourceType: ModelBenchmarkSourceType,
  source: Schema.optional(TrimmedNonEmptyString),
  originalSource: Schema.optional(TrimmedNonEmptyString),
  reportedDate: Schema.optional(TrimmedNonEmptyString),
});
export type ModelBenchmarkScore = typeof ModelBenchmarkScore.Type;

const ModelRateEvidence = Schema.Struct({
  input: Schema.optional(NonNegativeNumber),
  output: Schema.optional(NonNegativeNumber),
  cachedInput: Schema.optional(NonNegativeNumber),
  sourceUrl: TrimmedNonEmptyString,
  asOf: TrimmedNonEmptyString,
});

export const ModelSpecMetadata = Schema.Struct({
  supportsVision: Schema.optional(Schema.Boolean),
  contextWindowTokens: Schema.optional(NonNegativeInt),
  /** Relative output-token verbosity multiplier vs median model (1.0 = median, 2.0 = uses 2x tokens). */
  verbosityMultiplier: Schema.optional(NonNegativeNumber),
  /** USD per million tokens for the named provider's route. */
  pricing: Schema.optional(
    Schema.Struct({
      ...ModelRateEvidence.fields,
      driver: ProviderDriverKind,
      longContext: Schema.optional(
        Schema.Struct({
          ...ModelRateEvidence.fields,
          minInputTokens: NonNegativeInt,
        }),
      ),
    }),
  ),
  freeRoute: Schema.optional(
    Schema.Struct({
      driver: ProviderDriverKind,
      sourceUrl: TrimmedNonEmptyString,
      asOf: TrimmedNonEmptyString,
    }),
  ),
  codexAllowance: Schema.optional(
    Schema.Struct({
      min: NonNegativeInt,
      max: NonNegativeInt,
      sourceUrl: TrimmedNonEmptyString,
      asOf: TrimmedNonEmptyString,
    }),
  ),
  antigravityQuota: Schema.optional(
    Schema.Struct({
      relativeToCarbon: NonNegativeNumber,
      sourceUrl: TrimmedNonEmptyString,
      asOf: TrimmedNonEmptyString,
    }),
  ),
});
export type ModelSpecMetadata = typeof ModelSpecMetadata.Type;

export const ModelBenchmarkDataset = Schema.Struct({
  benchmarks: Schema.Array(ModelBenchmarkDefinition),
  scores: Schema.Array(ModelBenchmarkScore),
  /** Maps an alias or newly released model slug to a canonical benchmark model ID. */
  modelAliases: Schema.optional(Schema.Record(TrimmedNonEmptyString, TrimmedNonEmptyString)),
  /** Optional modality, context-window, and routing metadata keyed by model ID. */
  modelSpecs: Schema.optional(Schema.Record(TrimmedNonEmptyString, ModelSpecMetadata)),
});
export type ModelBenchmarkDataset = typeof ModelBenchmarkDataset.Type;

/** User-provided additions or overrides in settings.json; merged on top of the bundled dataset. */
export const ModelBenchmarkOverrides = Schema.Struct({
  benchmarks: Schema.optionalKey(Schema.Array(ModelBenchmarkDefinition)),
  scores: Schema.optionalKey(Schema.Array(ModelBenchmarkScore)),
  modelAliases: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, TrimmedNonEmptyString)),
  modelSpecs: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, ModelSpecMetadata)),
});
export type ModelBenchmarkOverrides = typeof ModelBenchmarkOverrides.Type;

export const ModelRoutingStepRequirement = Schema.Struct({
  domain: TrimmedNonEmptyString.pipe(
    Schema.annotateEncoded({
      description:
        'Choose one benchmark tag, such as "backend", "frontend", "coding", "math", "writing", "visual-design", or "general". Use the tag verbatim.',
    }),
  ),
  difficulty: Schema.optional(ModelRoutingDifficulty),
  estimatedInputTokens: Schema.optional(
    NonNegativeInt.annotate({
      description: "Estimated total input tokens, including cached tokens.",
    }),
  ),
  estimatedCachedInputTokens: Schema.optional(
    NonNegativeInt.annotate({
      description:
        "Estimated cached subset of the total input tokens. Omit if the cached portion is unknown.",
    }),
  ),
  estimatedOutputTokens: Schema.optional(NonNegativeInt),
  requiredContextTokens: Schema.optional(NonNegativeInt),
  requireVision: Schema.optional(Schema.Boolean),
  preferFast: Schema.optional(Schema.Boolean),
  includeLegacy: Schema.optional(Schema.Boolean),
});
export type ModelRoutingStepRequirement = typeof ModelRoutingStepRequirement.Type;

export const ModelRoutingCandidate = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  driverKind: ProviderDriverKind,
  model: TrimmedNonEmptyString,
  label: Schema.optional(TrimmedNonEmptyString),
  capabilityScore: FiniteNumber,
  capabilityConfidence: ModelCapabilityConfidence,
  benchmarkCount: NonNegativeInt,
  billingMode: ProviderBillingMode,
  estimatedCostUsd: Schema.optional(NonNegativeNumber),
  quotaPressure: Schema.optional(NonNegativeNumber),
  outputTokensPerSecond: Schema.optional(NonNegativeNumber),
  verbosityMultiplier: Schema.optional(NonNegativeNumber),
  recommendedOptions: Schema.optional(ProviderOptionSelections),
  effectiveCost: NonNegativeNumber,
  passedCapabilityGate: Schema.Boolean,
  isFavorite: Schema.Boolean,
  isInheritedProvider: Schema.Boolean,
  reason: TrimmedNonEmptyString,
});
export type ModelRoutingCandidate = typeof ModelRoutingCandidate.Type;

export const ModelRoutingExcludedCandidate = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  driverKind: ProviderDriverKind,
  model: TrimmedNonEmptyString,
  reasons: Schema.Array(TrimmedNonEmptyString),
});
export type ModelRoutingExcludedCandidate = typeof ModelRoutingExcludedCandidate.Type;

export const ModelRoutingResult = Schema.Struct({
  domain: TrimmedNonEmptyString,
  difficulty: ModelRoutingDifficulty,
  recommended: Schema.NullOr(ModelRoutingCandidate),
  ranked: Schema.Array(ModelRoutingCandidate),
  excluded: Schema.Array(ModelRoutingExcludedCandidate),
  fallbackUsed: Schema.Boolean,
  evaluatedAt: IsoDateTime,
});
export type ModelRoutingResult = typeof ModelRoutingResult.Type;
