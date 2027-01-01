import { z } from "zod";

export const TEAM_COLLAB_ROUTING_META_KEY = "team-collab.routing" as const;
export const TEAM_COLLAB_DISPATCH_LEAF_ENV = "TEAM_COLLAB_DISPATCH_LEAF" as const;
export const TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY = "team-collab.dispatch-leaf" as const;
export const TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY = "team-collab.dispatch-readonly" as const;

export const ROUTING_TIERS = ["fast", "standard", "plan", "review", "max"] as const;
export const RoutingTierSchema = z.enum(ROUTING_TIERS);
export type RoutingTier = z.infer<typeof RoutingTierSchema>;

export const ROUTING_FALLBACK_STRATEGIES = ["peer_first", "tier_down"] as const;
export const RoutingFallbackStrategySchema = z.enum(ROUTING_FALLBACK_STRATEGIES);
export type RoutingFallbackStrategy = z.infer<typeof RoutingFallbackStrategySchema>;

export const ROUTING_TRIGGER_SOURCES = [
  "manual",
  "dispatch",
  "delegation",
  "scheduled",
  "background",
  "escalation",
  "relay",
] as const;
export const RoutingTriggerSourceSchema = z.enum(ROUTING_TRIGGER_SOURCES);
export type RoutingTriggerSource = z.infer<typeof RoutingTriggerSourceSchema>;

export const ROUTING_RISK_LEVELS = ["low", "normal", "high"] as const;
export const RoutingRiskLevelSchema = z.enum(ROUTING_RISK_LEVELS);
export type RoutingRiskLevel = z.infer<typeof RoutingRiskLevelSchema>;

export const ROUTING_CAPABILITY_REQUIREMENTS = [
  "vision",
  "tools",
  "longContext",
  "coding",
  "computerUse",
  "chineseCopy",
] as const;
export const RoutingCapabilityRequirementSchema = z.enum(ROUTING_CAPABILITY_REQUIREMENTS);
export type RoutingCapabilityRequirement = z.infer<typeof RoutingCapabilityRequirementSchema>;

export const ROUTING_ESCALATION_MODES = ["advisor", "takeover"] as const;
export const RoutingEscalationModeSchema = z.enum(ROUTING_ESCALATION_MODES);
export type RoutingEscalationMode = z.infer<typeof RoutingEscalationModeSchema>;

export const REPO_REVIEW_GATE_MODES = ["off", "pr-only", "risk-based", "strict"] as const;
export const RepoReviewGateModeSchema = z.enum(REPO_REVIEW_GATE_MODES);
export type RepoReviewGateMode = z.infer<typeof RepoReviewGateModeSchema>;

export const ROUTING_LOAD_BALANCE_MODES = ["priority", "overflow", "least_loaded"] as const;
export const RoutingLoadBalanceModeSchema = z.enum(ROUTING_LOAD_BALANCE_MODES);
export type RoutingLoadBalanceMode = z.infer<typeof RoutingLoadBalanceModeSchema>;

export const ROUTING_CATALOG_SOURCES = ["auto", "manual"] as const;
export const RoutingCatalogSourceSchema = z.enum(ROUTING_CATALOG_SOURCES);
export type RoutingCatalogSource = z.infer<typeof RoutingCatalogSourceSchema>;

export const ROUTING_READONLY_CAPABILITY_LEVELS = [
  "native_readonly_mode",
  "tool_strip_enforced",
  "prompt_only",
] as const;
export const RoutingReadonlyCapabilityLevelSchema = z.enum(ROUTING_READONLY_CAPABILITY_LEVELS);
export type RoutingReadonlyCapabilityLevel = z.infer<typeof RoutingReadonlyCapabilityLevelSchema>;

export const ROUTING_READONLY_GUARD_MODES = ["strict", "warn"] as const;
export const RoutingReadonlyGuardModeSchema = z.enum(ROUTING_READONLY_GUARD_MODES);
export type RoutingReadonlyGuardMode = z.infer<typeof RoutingReadonlyGuardModeSchema>;

export const REVIEW_MODES = ["full", "incremental"] as const;
export const ReviewModeSchema = z.enum(REVIEW_MODES);
export type ReviewMode = z.infer<typeof ReviewModeSchema>;

export const ROUTING_CANDIDATE_SOURCES = [
  "explicit",
  "scenario",
  "tier_match",
  "preset_primary",
  "fallback",
  "default",
] as const;
export const RoutingCandidateSourceSchema = z.enum(ROUTING_CANDIDATE_SOURCES);
export type RoutingCandidateSource = z.infer<typeof RoutingCandidateSourceSchema>;

export const RoutingCandidateConcurrencyTraceSchema = z.object({
  providerActive: z.number().int().nonnegative(),
  providerHardLimit: z.number().int().positive().nullable(),
  modelActive: z.number().int().nonnegative(),
  modelSoftLimit: z.number().int().positive().nullable(),
  modelHardLimit: z.number().int().positive().nullable(),
  hardLimited: z.boolean(),
  softSaturated: z.boolean(),
  occupancyRatio: z.number().nonnegative(),
});
export type RoutingCandidateConcurrencyTrace = z.infer<
  typeof RoutingCandidateConcurrencyTraceSchema
>;

export const RoutingCandidateTraceEntrySchema = z.object({
  spec: z.string(),
  source: RoutingCandidateSourceSchema,
  sameTier: z.boolean(),
  family: z.string(),
  status: z.enum(["selected", "eliminated", "standby"]),
  stage: z.number().int().min(1).max(4),
  reason: z.string().optional(),
  circuitOpen: z.boolean().optional(),
  concurrency: RoutingCandidateConcurrencyTraceSchema.optional(),
});
export type RoutingCandidateTraceEntry = z.infer<typeof RoutingCandidateTraceEntrySchema>;

export const RoutingModelCapabilitiesSchema = z.object({
  vision: z.boolean().optional().catch(undefined),
  tools: z.boolean().optional().catch(undefined),
  longContext: z.boolean().optional().catch(undefined),
  coding: z.boolean().optional().catch(undefined),
  computerUse: z.boolean().optional().catch(undefined),
  chineseCopy: z.boolean().optional().catch(undefined),
});
export type RoutingModelCapabilities = z.infer<typeof RoutingModelCapabilitiesSchema>;

export const RoutingScenarioRuleSchema = z.object({
  id: z.string().trim().min(1).max(64),
  enabled: z.boolean().catch(true).default(true),
  matchRecipes: z
    .array(z.string().trim().min(1).max(128))
    .max(32)
    .catch(() => [])
    .default(() => []),
  matchTags: z
    .array(z.string().trim().min(1).max(64))
    .max(16)
    .catch(() => [])
    .default(() => []),
  presetId: z.string().trim().min(1).max(64).optional().catch(undefined),
  tier: RoutingTierSchema.optional().catch(undefined),
  preferredModels: z
    .array(z.string().trim().min(1).max(160))
    .max(16)
    .catch(() => [])
    .default(() => []),
  requiredCaps: z
    .array(RoutingCapabilityRequirementSchema)
    .max(8)
    .catch(() => [])
    .default(() => []),
  readonly: z.boolean().optional().catch(undefined),
  heterogeneous: z.boolean().optional().catch(undefined),
  thinkingOptionId: z.string().trim().min(1).max(64).optional().catch(undefined),
});
export type RoutingScenarioRule = z.infer<typeof RoutingScenarioRuleSchema>;

/** Strips a trailing `@v<N>` version suffix from a recipe identifier. */
export function stripRecipeVersionSuffix(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return trimmed.replace(/@v\d+$/i, "").trim();
}

export interface RoutingScenarioMatchInput {
  readonly scenarios?: Readonly<Record<string, RoutingScenarioRule>>;
  readonly scenario?: string | null;
  readonly recipeId?: string | null;
  readonly labels?: Readonly<Record<string, string | undefined>> | null;
  readonly tags?: readonly string[] | null;
}

export interface RoutingScenarioMatchResult {
  readonly rule: RoutingScenarioRule | null;
  readonly matchKind: "explicit" | "recipe" | "tag" | "none";
  readonly unknownExplicitScenario: string | null;
}

function collectScenarioLookupTags(
  labels?: Readonly<Record<string, string | undefined>> | null,
  tags?: readonly string[] | null,
): Set<string> {
  const out = new Set<string>();
  const addTokens = (raw: string | undefined | null) => {
    if (!raw) return;
    for (const part of raw.split(/[,\s]+/)) {
      const clean = part.trim().toLowerCase();
      if (clean) out.add(clean);
    }
  };
  if (tags) {
    for (const tag of tags) {
      addTokens(tag);
    }
  }
  if (labels) {
    addTokens(labels.tag);
    addTokens(labels.tags);
    addTokens(labels.scenario);
    addTokens(labels["team-collab.tag"]);
    addTokens(labels["team-collab.tags"]);
  }
  return out;
}

/** Deterministic L3 scenario matcher: explicit scenario > recipeId (strips @vN) > labels/tags. */
export function matchRoutingScenario(input: RoutingScenarioMatchInput): RoutingScenarioMatchResult {
  const scenarios = input.scenarios;
  if (!scenarios || Object.keys(scenarios).length === 0) {
    const explicit = input.scenario?.trim() || null;
    return { rule: null, matchKind: "none", unknownExplicitScenario: explicit };
  }

  const explicitScenario = input.scenario?.trim() || "";
  if (explicitScenario) {
    const direct = Object.prototype.hasOwnProperty.call(scenarios, explicitScenario)
      ? scenarios[explicitScenario]
      : undefined;
    if (direct && direct.enabled !== false) {
      return { rule: direct, matchKind: "explicit", unknownExplicitScenario: null };
    }
    for (const rule of Object.values(scenarios)) {
      if (rule && rule.enabled !== false && rule.id.trim() === explicitScenario) {
        return { rule, matchKind: "explicit", unknownExplicitScenario: null };
      }
    }
    return { rule: null, matchKind: "none", unknownExplicitScenario: explicitScenario };
  }

  const recipeRaw = input.recipeId?.trim() || input.labels?.recipe?.trim() || "";
  const normalizedRecipe = stripRecipeVersionSuffix(recipeRaw).toLowerCase();
  if (normalizedRecipe) {
    for (const rule of Object.values(scenarios)) {
      if (!rule || rule.enabled === false || !rule.matchRecipes?.length) continue;
      if (
        rule.matchRecipes.some(
          (entry) => stripRecipeVersionSuffix(entry).toLowerCase() === normalizedRecipe,
        )
      ) {
        return { rule, matchKind: "recipe", unknownExplicitScenario: null };
      }
    }
  }

  const tagSet = collectScenarioLookupTags(input.labels, input.tags);
  if (tagSet.size > 0) {
    for (const rule of Object.values(scenarios)) {
      if (!rule || rule.enabled === false || !rule.matchTags?.length) continue;
      if (rule.matchTags.some((entry) => tagSet.has(entry.trim().toLowerCase()))) {
        return { rule, matchKind: "tag", unknownExplicitScenario: null };
      }
    }
  }

  return { rule: null, matchKind: "none", unknownExplicitScenario: null };
}

export const RoutingCatalogEntrySchema = z.object({
  enabled: z.boolean().catch(true).default(true),
  family: z.string().trim().min(1).max(64).catch("unknown").default("unknown"),
  tier: RoutingTierSchema.optional().catch(undefined),
  tiers: z.array(RoutingTierSchema).max(5).optional().catch(undefined),
  caps: RoutingModelCapabilitiesSchema.catch(() => ({})).default(() => ({})),
  softConcurrencyLimit: z.number().int().min(1).max(100).optional().catch(undefined),
  hardConcurrencyLimit: z.number().int().min(1).max(100).optional().catch(undefined),
  excludePresets: z
    .array(z.string().trim().min(1).max(64))
    .max(32)
    .catch(() => [])
    .default(() => []),
  thinkingOptionId: z.string().trim().min(1).max(64).optional().catch(undefined),
  source: RoutingCatalogSourceSchema.optional().catch(undefined),
});
export type RoutingCatalogEntry = z.infer<typeof RoutingCatalogEntrySchema>;

export const RoutingTierModelsSchema = z.object({
  fast: z
    .array(z.string().trim().min(1).max(160))
    .max(32)
    .catch(() => [])
    .default(() => []),
  standard: z
    .array(z.string().trim().min(1).max(160))
    .max(32)
    .catch(() => [])
    .default(() => []),
  plan: z
    .array(z.string().trim().min(1).max(160))
    .max(32)
    .catch(() => [])
    .default(() => []),
  review: z
    .array(z.string().trim().min(1).max(160))
    .max(32)
    .catch(() => [])
    .default(() => []),
  max: z
    .array(z.string().trim().min(1).max(160))
    .max(32)
    .catch(() => [])
    .default(() => []),
});
export type RoutingTierModels = z.infer<typeof RoutingTierModelsSchema>;

export function cloneEmptyTierModels(): RoutingTierModels {
  return {
    fast: [],
    standard: [],
    plan: [],
    review: [],
    max: [],
  };
}

/** Resolves effective tiers for a catalog entry while preserving legacy single-tier compatibility. */
export function resolveCatalogEntryTiers(entry: RoutingCatalogEntry): RoutingTier[] {
  if (Array.isArray(entry.tiers)) {
    const seen = new Set<RoutingTier>();
    const out: RoutingTier[] = [];
    for (const tier of entry.tiers) {
      if (!seen.has(tier)) {
        seen.add(tier);
        out.push(tier);
      }
    }
    return out;
  }
  if (entry.tier) {
    return [entry.tier];
  }
  return ["standard"];
}

/** Resolves ordered candidate specs for a tier from `tierModels` plus matching enabled catalog entries. */
export function resolveOrderedTierModels(
  tier: RoutingTier,
  settings: Pick<HostModelRoutingSettings, "catalog" | "tierModels">,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const catalog = settings.catalog ?? {};
  const explicitList = settings.tierModels?.[tier] ?? [];

  for (const rawSpec of explicitList) {
    const spec = rawSpec.trim();
    if (!spec || seen.has(spec)) {
      continue;
    }
    const entry = catalog[spec];
    if (entry && entry.enabled === false) {
      continue;
    }
    seen.add(spec);
    out.push(spec);
  }

  for (const [rawKey, entry] of Object.entries(catalog)) {
    const spec = rawKey.trim();
    if (!spec || seen.has(spec) || !entry || entry.enabled === false) {
      continue;
    }
    if (resolveCatalogEntryTiers(entry).includes(tier)) {
      seen.add(spec);
      out.push(spec);
    }
  }

  return out;
}

export const RoutingFallbackCandidateSchema = z.object({
  provider: z.string().trim().min(1).max(160),
  strategy: RoutingFallbackStrategySchema.catch("peer_first").default("peer_first"),
  thinkingOptionId: z.string().trim().min(1).max(64).optional().catch(undefined),
});
export type RoutingFallbackCandidate = z.infer<typeof RoutingFallbackCandidateSchema>;

export const DEFAULT_PROVIDER_CONCURRENCY_LIMITS: Readonly<Record<string, number>> = Object.freeze(
  {},
);

export function resolveDefaultFirstByteTimeoutSec(presetId?: string | null): number {
  return presetId?.trim() === "review" ? 45 : 60;
}

export const RoutingPresetSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    tier: RoutingTierSchema.catch("standard").default("standard"),
    loadBalanceMode: RoutingLoadBalanceModeSchema.catch("priority").default("priority"),
    primary: z.string().trim().min(1).max(160).optional().catch(undefined),
    preferredModels: z.array(z.string().trim().min(1).max(160)).max(16).optional().catch(undefined),
    thinkingOptionId: z.string().trim().min(1).max(64).optional().catch(undefined),
    fallbackChain: z
      .array(RoutingFallbackCandidateSchema)
      .max(16)
      .catch(() => [])
      .default(() => []),
    disallowedFallbacks: z
      .array(z.string().trim().min(1).max(160))
      .max(16)
      .optional()
      .catch(undefined),
    escalationTarget: z.string().trim().min(1).max(160).optional().catch(undefined),
    readonly: z.boolean().catch(false).default(false),
    leaf: z.boolean().catch(true).default(true),
    lazyToolConfig: z.string().trim().min(1).max(128).optional().catch(undefined),
    requiredCaps: z
      .array(RoutingCapabilityRequirementSchema)
      .max(8)
      .catch(() => [])
      .default(() => []),
    heterogeneous: z.boolean().catch(false).default(false),
    firstByteTimeoutSec: z.number().int().min(5).max(600).optional().catch(undefined),
    softMaxToolCalls: z.number().int().min(1).max(500).optional().catch(undefined),
    maxToolCalls: z.number().int().min(1).max(500).optional().catch(undefined),
    incrementalSoftMaxToolCalls: z.number().int().min(1).max(500).optional().catch(undefined),
    incrementalMaxToolCalls: z.number().int().min(1).max(500).optional().catch(undefined),
    maxTurns: z.number().int().min(1).max(500).optional().catch(undefined),
    stepDownOnPlanApprove: z.string().trim().min(1).max(64).optional().catch(undefined),
  })
  .overwrite((preset) => normalizeRoutingPresetDefaults(preset));
export type RoutingPreset = z.infer<typeof RoutingPresetSchema>;

function normalizeRoutingPresetDefaults(preset: RoutingPreset): RoutingPreset {
  const defaultPreset = DEFAULT_ROUTING_PRESETS[preset.id];
  const firstByteTimeoutSec =
    preset.firstByteTimeoutSec ?? resolveDefaultFirstByteTimeoutSec(preset.id);
  const maxToolCalls =
    preset.maxToolCalls !== undefined ? preset.maxToolCalls : defaultPreset?.maxToolCalls;
  let candidateSoft: number | undefined;
  if (preset.softMaxToolCalls !== undefined) {
    candidateSoft = preset.softMaxToolCalls;
  } else if (
    defaultPreset?.softMaxToolCalls !== undefined &&
    (maxToolCalls === undefined || defaultPreset.softMaxToolCalls <= maxToolCalls)
  ) {
    candidateSoft = defaultPreset.softMaxToolCalls;
  }
  const incrementalMaxToolCalls =
    preset.incrementalMaxToolCalls !== undefined
      ? preset.incrementalMaxToolCalls
      : defaultPreset?.incrementalMaxToolCalls;
  let incrementalSoftMaxToolCalls: number | undefined;
  if (preset.incrementalSoftMaxToolCalls !== undefined) {
    incrementalSoftMaxToolCalls = preset.incrementalSoftMaxToolCalls;
  } else if (
    defaultPreset?.incrementalSoftMaxToolCalls !== undefined &&
    (incrementalMaxToolCalls === undefined ||
      defaultPreset.incrementalSoftMaxToolCalls <= incrementalMaxToolCalls)
  ) {
    incrementalSoftMaxToolCalls = defaultPreset.incrementalSoftMaxToolCalls;
  }
  const maxTurns = preset.maxTurns !== undefined ? preset.maxTurns : defaultPreset?.maxTurns;

  return {
    ...preset,
    loadBalanceMode: preset.loadBalanceMode ?? "priority",
    firstByteTimeoutSec,
    ...(candidateSoft !== undefined ? { softMaxToolCalls: candidateSoft } : {}),
    ...(maxToolCalls !== undefined ? { maxToolCalls } : {}),
    ...(incrementalSoftMaxToolCalls !== undefined ? { incrementalSoftMaxToolCalls } : {}),
    ...(incrementalMaxToolCalls !== undefined ? { incrementalMaxToolCalls } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
  };
}

export function cloneDefaultRoutingPresets(): Record<string, RoutingPreset> {
  return {
    coordinator: {
      id: "coordinator",
      tier: "standard",
      loadBalanceMode: "priority",
      fallbackChain: [],
      readonly: false,
      leaf: false,
      requiredCaps: [],
      heterogeneous: false,
      firstByteTimeoutSec: 60,
    },
    plan: {
      id: "plan",
      tier: "plan",
      loadBalanceMode: "priority",
      fallbackChain: [],
      readonly: false,
      leaf: true,
      requiredCaps: [],
      heterogeneous: false,
      firstByteTimeoutSec: 60,
      stepDownOnPlanApprove: "impl",
    },
    architect: {
      id: "architect",
      tier: "plan",
      loadBalanceMode: "priority",
      fallbackChain: [],
      readonly: false,
      leaf: true,
      requiredCaps: [],
      heterogeneous: false,
      firstByteTimeoutSec: 60,
      stepDownOnPlanApprove: "impl",
    },
    review: {
      id: "review",
      tier: "review",
      loadBalanceMode: "overflow",
      fallbackChain: [],
      readonly: true,
      leaf: true,
      requiredCaps: [],
      heterogeneous: true,
      firstByteTimeoutSec: 45,
      softMaxToolCalls: 35,
      maxToolCalls: 50,
      incrementalSoftMaxToolCalls: 15,
      incrementalMaxToolCalls: 25,
      maxTurns: 40,
    },
    impl: {
      id: "impl",
      tier: "standard",
      loadBalanceMode: "overflow",
      fallbackChain: [],
      readonly: false,
      leaf: true,
      requiredCaps: [],
      heterogeneous: false,
      firstByteTimeoutSec: 60,
    },
    scout: {
      id: "scout",
      tier: "fast",
      loadBalanceMode: "least_loaded",
      fallbackChain: [],
      readonly: true,
      leaf: true,
      requiredCaps: [],
      heterogeneous: false,
      firstByteTimeoutSec: 60,
    },
    scheduled: {
      id: "scheduled",
      tier: "fast",
      loadBalanceMode: "least_loaded",
      fallbackChain: [],
      readonly: false,
      leaf: true,
      requiredCaps: [],
      heterogeneous: false,
      firstByteTimeoutSec: 60,
    },
    peak: {
      id: "peak",
      tier: "max",
      loadBalanceMode: "priority",
      fallbackChain: [],
      readonly: false,
      leaf: true,
      requiredCaps: [],
      heterogeneous: false,
      firstByteTimeoutSec: 60,
    },
  };
}

export const DEFAULT_ROUTING_PRESETS: Readonly<Record<string, RoutingPreset>> = Object.freeze(
  cloneDefaultRoutingPresets(),
);

export const RoutingTriggerRulesSchema = z.object({
  scheduledTier: RoutingTierSchema.catch("fast").default("fast"),
  backgroundTier: RoutingTierSchema.catch("fast").default("fast"),
  highRiskBumpOneTier: z.boolean().catch(true).default(true),
});
export type RoutingTriggerRules = z.infer<typeof RoutingTriggerRulesSchema>;

export const RoutingCircuitBreakerSettingsSchema = z.object({
  failureThreshold: z.number().int().min(1).max(20).catch(2).default(2),
  cooldownSec: z.number().int().min(10).max(86400).catch(300).default(300),
  quotaMaxCooldownSec: z.number().int().min(60).max(86400).catch(1800).default(1800),
});
export type RoutingCircuitBreakerSettings = z.infer<typeof RoutingCircuitBreakerSettingsSchema>;

export const RoutingEscalationSettingsSchema = z.object({
  maxAutoStepsPerTask: z.number().int().min(0).max(10).catch(1).default(1),
  failureStreakThreshold: z.number().int().min(1).max(20).catch(2).default(2),
  loopDefaultMode: RoutingEscalationModeSchema.catch("advisor").default("advisor"),
  outerFailureDefaultMode: RoutingEscalationModeSchema.catch("takeover").default("takeover"),
});
export type RoutingEscalationSettings = z.infer<typeof RoutingEscalationSettingsSchema>;

const DEFAULT_TRIGGER_RULES: RoutingTriggerRules = {
  scheduledTier: "fast",
  backgroundTier: "fast",
  highRiskBumpOneTier: true,
};

const DEFAULT_CIRCUIT_BREAKER_SETTINGS: RoutingCircuitBreakerSettings = {
  failureThreshold: 2,
  cooldownSec: 300,
  quotaMaxCooldownSec: 1800,
};

const DEFAULT_ESCALATION_SETTINGS: RoutingEscalationSettings = {
  maxAutoStepsPerTask: 1,
  failureStreakThreshold: 2,
  loopDefaultMode: "advisor",
  outerFailureDefaultMode: "takeover",
};

export const HostModelRoutingSettingsSchema = z.object({
  enabled: z.boolean().catch(true).default(true),
  catalog: z
    .record(z.string(), RoutingCatalogEntrySchema)
    .catch(() => ({}))
    .default(() => ({})),
  tierModels: RoutingTierModelsSchema.catch(() => cloneEmptyTierModels()).default(() =>
    cloneEmptyTierModels(),
  ),
  scenarios: z
    .record(z.string().trim().min(1).max(64), RoutingScenarioRuleSchema)
    .catch(() => ({}))
    .default(() => ({})),
  presets: z
    .record(z.string(), RoutingPresetSchema)
    .catch(() => cloneDefaultRoutingPresets())
    .default(() => cloneDefaultRoutingPresets()),
  triggerRules: RoutingTriggerRulesSchema.catch(() => ({ ...DEFAULT_TRIGGER_RULES })).default(
    () => ({ ...DEFAULT_TRIGGER_RULES }),
  ),
  circuitBreaker: RoutingCircuitBreakerSettingsSchema.catch(() => ({
    ...DEFAULT_CIRCUIT_BREAKER_SETTINGS,
  })).default(() => ({ ...DEFAULT_CIRCUIT_BREAKER_SETTINGS })),
  escalation: RoutingEscalationSettingsSchema.catch(() => ({
    ...DEFAULT_ESCALATION_SETTINGS,
  })).default(() => ({ ...DEFAULT_ESCALATION_SETTINGS })),
  allowHeterogeneousDegradation: z.boolean().catch(true).default(true),
  autoRolloverPrimaryThreads: z.boolean().catch(true).default(true),
  providerConcurrencyLimits: z
    .record(z.string().trim().min(1).max(64), z.number().int().min(1).max(100).catch(2))
    .catch(() => ({ ...DEFAULT_PROVIDER_CONCURRENCY_LIMITS }))
    .default(() => ({ ...DEFAULT_PROVIDER_CONCURRENCY_LIMITS })),
  providerReadonlySupport: z
    .record(z.string().trim().min(1).max(160), RoutingReadonlyCapabilityLevelSchema)
    .optional()
    .catch(undefined),
  readonlyGuardMode: RoutingReadonlyGuardModeSchema.catch("strict").default("strict"),
});
export type HostModelRoutingSettings = z.infer<typeof HostModelRoutingSettingsSchema>;

export function cloneDefaultHostModelRoutingSettings(): HostModelRoutingSettings {
  return {
    enabled: true,
    catalog: {},
    tierModels: cloneEmptyTierModels(),
    scenarios: {},
    presets: cloneDefaultRoutingPresets(),
    triggerRules: { ...DEFAULT_TRIGGER_RULES },
    circuitBreaker: { ...DEFAULT_CIRCUIT_BREAKER_SETTINGS },
    escalation: { ...DEFAULT_ESCALATION_SETTINGS },
    allowHeterogeneousDegradation: true,
    autoRolloverPrimaryThreads: true,
    providerConcurrencyLimits: { ...DEFAULT_PROVIDER_CONCURRENCY_LIMITS },
    readonlyGuardMode: "strict",
  };
}

export const DEFAULT_HOST_MODEL_ROUTING_SETTINGS: Readonly<HostModelRoutingSettings> =
  Object.freeze(cloneDefaultHostModelRoutingSettings());

export const BotRoutingPresetOverrideSchema = z.object({
  tier: RoutingTierSchema.optional().catch(undefined),
  loadBalanceMode: RoutingLoadBalanceModeSchema.optional().catch(undefined),
  primary: z.string().trim().min(1).max(160).optional().catch(undefined),
  preferredModels: z.array(z.string().trim().min(1).max(160)).max(16).optional().catch(undefined),
  thinkingOptionId: z.string().trim().min(1).max(64).optional().catch(undefined),
  fallbackChain: z.array(RoutingFallbackCandidateSchema).max(16).optional().catch(undefined),
  disallowedFallbacks: z
    .array(z.string().trim().min(1).max(160))
    .max(16)
    .optional()
    .catch(undefined),
  escalationTarget: z.string().trim().min(1).max(160).optional().catch(undefined),
  readonly: z.boolean().optional().catch(undefined),
  leaf: z.boolean().optional().catch(undefined),
  lazyToolConfig: z.string().trim().min(1).max(128).optional().catch(undefined),
  requiredCaps: z.array(RoutingCapabilityRequirementSchema).max(8).optional().catch(undefined),
  heterogeneous: z.boolean().optional().catch(undefined),
  firstByteTimeoutSec: z.number().int().min(5).max(600).optional().catch(undefined),
  softMaxToolCalls: z.number().int().min(1).max(500).optional().catch(undefined),
  maxToolCalls: z.number().int().min(1).max(500).optional().catch(undefined),
  incrementalSoftMaxToolCalls: z.number().int().min(1).max(500).optional().catch(undefined),
  incrementalMaxToolCalls: z.number().int().min(1).max(500).optional().catch(undefined),
  maxTurns: z.number().int().min(1).max(500).optional().catch(undefined),
  stepDownOnPlanApprove: z.string().trim().min(1).max(64).optional().catch(undefined),
});
export type BotRoutingPresetOverride = z.infer<typeof BotRoutingPresetOverrideSchema>;

export const BotRoutingPolicySchema = z.object({
  defaultPresetId: z.string().trim().min(1).max(64).optional().catch(undefined),
  presetOverrides: z
    .record(z.string(), BotRoutingPresetOverrideSchema.optional().catch(undefined))
    .optional()
    .catch(undefined),
  escalationEnabled: z.boolean().optional().catch(undefined),
  allowCrossProviderRelay: z.boolean().optional().catch(undefined),
  autoRolloverPrimaryThreads: z.boolean().optional().catch(undefined),
});
export type BotRoutingPolicy = z.infer<typeof BotRoutingPolicySchema>;

export const RepoTeamCollabConfigSchema = z.object({
  reviewGateMode: RepoReviewGateModeSchema.optional().catch(undefined),
  docsFocus: z.array(z.string().trim().min(1).max(240)).max(64).optional().catch(undefined),
  highRiskPaths: z.array(z.string().trim().min(1).max(240)).max(128).optional().catch(undefined),
});
export type RepoTeamCollabConfig = z.infer<typeof RepoTeamCollabConfigSchema>;

export const ReadonlyBaselineSchema = z.object({
  workingTreeDigest: z.string().trim().min(1).max(128),
  sourceHeadSha: z.string().trim().min(1).max(128).optional(),
  sourceBranch: z.string().trim().max(256).nullable().optional(),
  isDirty: z.boolean().optional(),
  dirtyFileCount: z.number().int().nonnegative().optional(),
  capturedAt: z.string().trim().min(1).max(64),
});
export type ReadonlyBaseline = z.infer<typeof ReadonlyBaselineSchema>;

/** Picks the newer `readonlyBaseline` by `capturedAt` timestamp, falling back to the entry with a valid date. */
export function pickLatestReadonlyBaseline(
  a: ReadonlyBaseline | null | undefined,
  b: ReadonlyBaseline | null | undefined,
): ReadonlyBaseline | null {
  if (!a && !b) return null;
  if (a && !b) return a;
  if (!a && b) return b;
  const aMs = Date.parse(a!.capturedAt);
  const bMs = Date.parse(b!.capturedAt);
  const aValid = Number.isFinite(aMs);
  const bValid = Number.isFinite(bMs);
  if (aValid && bValid) {
    return bMs > aMs ? b! : a!;
  }
  if (bValid) return b!;
  return a!;
}

export const AgentRoutingMetadataSchema = z.object({
  presetId: z.string().trim().min(1).max(64),
  tier: RoutingTierSchema,
  plannedProvider: z.string().trim().min(1).max(160),
  actualProvider: z.string().trim().min(1).max(160),
  providerFamily: z.string().trim().min(1).max(64),
  thinkingOptionId: z.string().trim().min(1).max(64).optional(),
  modeId: z.string().trim().min(1).max(64).optional(),
  readonly: z.boolean(),
  readonlyBaseline: ReadonlyBaselineSchema.optional(),
  leaf: z.boolean(),
  lazyToolConfig: z.string().trim().min(1).max(128).optional(),
  heterogeneous: z.boolean(),
  heterogeneousDegraded: z.boolean(),
  fallbackUsed: z.boolean(),
  reason: z.string().trim().min(1).max(400),
  triggerSource: RoutingTriggerSourceSchema,
  risk: RoutingRiskLevelSchema,
  producerProvider: z.string().trim().min(1).max(160).optional(),
  producerFamily: z.string().trim().min(1).max(64).optional(),
  relayDepth: z.number().int().min(0).max(4).optional(),
  relayFromAgentId: z.string().trim().min(1).max(160).optional(),
  relayFromThreadId: z.string().trim().min(1).max(160).optional(),
  failoverHops: z.number().int().min(0).max(4).optional(),
  firstByteTimeoutSec: z.number().int().min(5).max(600).optional(),
  softMaxToolCalls: z.number().int().min(1).max(500).optional(),
  maxToolCalls: z.number().int().min(1).max(500).optional(),
  incrementalSoftMaxToolCalls: z.number().int().min(1).max(500).optional(),
  incrementalMaxToolCalls: z.number().int().min(1).max(500).optional(),
  maxTurns: z.number().int().min(1).max(500).optional(),
  reviewMode: ReviewModeSchema.optional(),
  escalationMode: RoutingEscalationModeSchema.optional(),
  escalationSource: z.string().trim().min(1).max(64).optional(),
  switchedFromProvider: z.string().trim().min(1).max(160).optional(),
  decidedAt: z.string().trim().min(1).max(64),
});
export type AgentRoutingMetadata = z.infer<typeof AgentRoutingMetadataSchema>;

/** Parses `team-collab.routing` metadata from a wrapper object, raw object, or JSON string. */
export function parseAgentRoutingMetadata(raw: unknown): AgentRoutingMetadata | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  let candidate: unknown = raw;
  if (typeof raw === "object" && !Array.isArray(raw) && TEAM_COLLAB_ROUTING_META_KEY in raw) {
    candidate = (raw as Record<string, unknown>)[TEAM_COLLAB_ROUTING_META_KEY];
  }
  if (typeof candidate === "string") {
    const trimmed = candidate.trim();
    if (!trimmed) {
      return null;
    }
    try {
      candidate = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return null;
  }
  const parsed = AgentRoutingMetadataSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

const TIER_BUMP_NEXT: Readonly<Record<RoutingTier, RoutingTier>> = {
  fast: "standard",
  standard: "plan",
  plan: "max",
  review: "max",
  max: "max",
};

/** Bumps a routing tier upward, capping at `max`. */
export function bumpRoutingTier(tier: RoutingTier, steps = 1): RoutingTier {
  let current: RoutingTier = tier;
  const count = Number.isFinite(steps) ? Math.max(0, Math.floor(steps)) : 0;
  for (let i = 0; i < count; i += 1) {
    current = TIER_BUMP_NEXT[current];
    if (current === "max") {
      break;
    }
  }
  return current;
}

function splitProviderSpecLocal(raw: string): { providerId: string; modelId: string } {
  const trimmed = raw.trim();
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0 && slashIdx < trimmed.length - 1) {
    return {
      providerId: trimmed.slice(0, slashIdx).trim(),
      modelId: trimmed.slice(slashIdx + 1).trim(),
    };
  }
  return { providerId: trimmed, modelId: "" };
}

/** Infers provider family from the host catalog first, falling back to provider/model heuristics. */
export function inferProviderFamily(
  providerSpec: string,
  catalog?: Readonly<Record<string, RoutingCatalogEntry>>,
): string {
  const trimmed = providerSpec.trim();
  if (!trimmed) {
    return "unknown";
  }
  const { providerId, modelId } = splitProviderSpecLocal(trimmed);
  if (catalog) {
    const exactEntry = catalog[trimmed];
    if (exactEntry?.family?.trim()) {
      return exactEntry.family.trim().toLowerCase();
    }
    const providerEntry = catalog[providerId];
    if (providerEntry?.family?.trim()) {
      return providerEntry.family.trim().toLowerCase();
    }
  }
  const probe = `${providerId} ${modelId}`.toLowerCase();
  if (
    probe.includes("claude") ||
    probe.includes("anthropic") ||
    probe.includes("sonnet") ||
    probe.includes("opus") ||
    probe.includes("haiku")
  ) {
    return "anthropic";
  }
  if (
    probe.includes("codex") ||
    probe.includes("openai") ||
    probe.includes("gpt") ||
    /\bo[134]\b/.test(probe)
  ) {
    return "openai";
  }
  if (probe.includes("gemini") || probe.includes("google") || probe.includes("antigravity")) {
    return "google";
  }
  if (probe.includes("deepseek")) {
    return "deepseek";
  }
  if (probe.includes("qwen")) {
    return "qwen";
  }
  if (probe.includes("minimax")) {
    return "minimax";
  }
  if (probe.includes("zhipu") || probe.includes("glm")) {
    return "zhipu";
  }
  return providerId.toLowerCase() || "unknown";
}

export function formatRoutingRelayHeadline(
  plannedProvider: string,
  actualProvider: string,
  reason: string,
): string {
  const planned = plannedProvider.trim() || "unknown";
  const actual = actualProvider.trim() || "unknown";
  const cleanReason = reason.trim() || "fallback";
  return `[Routing] 原计划 ${planned} -> 实际 ${actual}（${cleanReason}）`;
}

export function formatRoutingSwitchHeadline(
  fromProvider: string,
  toProvider: string,
  reason?: string | null,
): string {
  const from = fromProvider.trim() || "unknown";
  const to = toProvider.trim() || "unknown";
  const cleanReason = reason?.trim() || "manual_switch";
  return `[Routing] 切换 ${from} -> ${to}（${cleanReason}）`;
}

export function formatRoutingEscalationHeadline(
  mode: RoutingEscalationMode,
  fromProvider: string,
  toProvider: string,
  trigger: string,
  stepNumber?: number,
): string {
  const from = fromProvider.trim() || "unknown";
  const to = toProvider.trim() || "unknown";
  const cleanTrigger = trigger.trim() || "escalation";
  const stepSuffix =
    typeof stepNumber === "number" && stepNumber > 0 ? `#${Math.trunc(stepNumber)}` : "";
  return `[Routing] 自动升档(${mode}${stepSuffix}) ${from} -> ${to}（${cleanTrigger}）`;
}

export function formatRoutingDecisionSummary(
  decision: Pick<
    AgentRoutingMetadata,
    "presetId" | "plannedProvider" | "actualProvider" | "reason" | "heterogeneousDegraded"
  >,
): string {
  let reasonText = decision.reason.trim() || "default";
  if (decision.heterogeneousDegraded && !reasonText.includes("heterogeneous_degraded")) {
    reasonText = `${reasonText}, heterogeneous_degraded`;
  }
  return `[Routing] preset=${decision.presetId} · 原计划 ${decision.plannedProvider} -> 实际 ${decision.actualProvider}（${reasonText}）`;
}

export interface BudgetRoutingAdvisorContext {
  botId: string;
  triggerSource: RoutingTriggerSource;
  dailySpentUsd: number;
  dailyBudgetUsd: number;
  requestedTier: RoutingTier;
  isEscalation: boolean;
}

export interface BudgetRoutingAdvisorDecision {
  downgradeToTier?: RoutingTier;
  forbidEscalation: boolean;
  reason?: string;
}

export interface BudgetRoutingAdvisor {
  evaluate(ctx: BudgetRoutingAdvisorContext): BudgetRoutingAdvisorDecision;
}

export const NOOP_BUDGET_ROUTING_ADVISOR: BudgetRoutingAdvisor = {
  evaluate: () => ({ forbidEscalation: false }),
};
