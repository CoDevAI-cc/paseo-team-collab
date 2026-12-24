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

export const ROUTING_CAPABILITY_REQUIREMENTS = ["vision", "tools", "longContext"] as const;
export const RoutingCapabilityRequirementSchema = z.enum(ROUTING_CAPABILITY_REQUIREMENTS);
export type RoutingCapabilityRequirement = z.infer<typeof RoutingCapabilityRequirementSchema>;

export const ROUTING_ESCALATION_MODES = ["advisor", "takeover"] as const;
export const RoutingEscalationModeSchema = z.enum(ROUTING_ESCALATION_MODES);
export type RoutingEscalationMode = z.infer<typeof RoutingEscalationModeSchema>;

export const REPO_REVIEW_GATE_MODES = ["off", "pr-only", "risk-based", "strict"] as const;
export const RepoReviewGateModeSchema = z.enum(REPO_REVIEW_GATE_MODES);
export type RepoReviewGateMode = z.infer<typeof RepoReviewGateModeSchema>;

export const RoutingModelCapabilitiesSchema = z.object({
  vision: z.boolean().optional().catch(undefined),
  tools: z.boolean().optional().catch(undefined),
  longContext: z.boolean().optional().catch(undefined),
});
export type RoutingModelCapabilities = z.infer<typeof RoutingModelCapabilitiesSchema>;

export const RoutingCatalogEntrySchema = z.object({
  family: z.string().trim().min(1).max(64).catch("unknown").default("unknown"),
  tier: RoutingTierSchema.catch("standard").default("standard"),
  caps: RoutingModelCapabilitiesSchema.catch(() => ({})).default(() => ({})),
});
export type RoutingCatalogEntry = z.infer<typeof RoutingCatalogEntrySchema>;

export const RoutingFallbackCandidateSchema = z.object({
  provider: z.string().trim().min(1).max(160),
  strategy: RoutingFallbackStrategySchema.catch("peer_first").default("peer_first"),
  thinkingOptionId: z.string().trim().min(1).max(64).optional().catch(undefined),
});
export type RoutingFallbackCandidate = z.infer<typeof RoutingFallbackCandidateSchema>;

export const DEFAULT_PROVIDER_CONCURRENCY_LIMITS: Readonly<Record<string, number>> = Object.freeze({
  pi: 2,
});

export function resolveDefaultFirstByteTimeoutSec(presetId?: string | null): number {
  return presetId?.trim() === "review" ? 45 : 60;
}

export const RoutingPresetSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    tier: RoutingTierSchema.catch("standard").default("standard"),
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
    maxToolCalls: z.number().int().min(1).max(500).optional().catch(undefined),
    stepDownOnPlanApprove: z.string().trim().min(1).max(64).optional().catch(undefined),
  })
  .overwrite((preset) => normalizeRoutingPresetDefaults(preset));
export type RoutingPreset = z.infer<typeof RoutingPresetSchema>;

const LEGACY_REVIEW_PREFERRED_MODELS = ["pi/custom/glm-5.4"] as const;
const LEGACY_REVIEW_FALLBACK_CHAIN: readonly RoutingFallbackCandidate[] = [
  { provider: "gemini-4-neon", strategy: "peer_first" },
];
const LEGACY_REVIEW_DISALLOWED_FALLBACKS = ["orchestrator-neon"] as const;

function matchesStringTuple(
  actual: readonly string[] | undefined,
  expected: readonly string[],
): boolean {
  return (
    Array.isArray(actual) &&
    actual.length === expected.length &&
    actual.every((value, idx) => value === expected[idx])
  );
}

function matchesLegacyReviewFallbackChain(
  actual: readonly RoutingFallbackCandidate[] | undefined,
): boolean {
  return (
    Array.isArray(actual) &&
    actual.length === LEGACY_REVIEW_FALLBACK_CHAIN.length &&
    actual.every((cand, idx) => {
      const exp = LEGACY_REVIEW_FALLBACK_CHAIN[idx]!;
      return (
        cand.provider === exp.provider &&
        cand.strategy === exp.strategy &&
        cand.thinkingOptionId === undefined
      );
    })
  );
}

function normalizeRoutingPresetDefaults(preset: RoutingPreset): RoutingPreset {
  const defaultPreset = DEFAULT_ROUTING_PRESETS[preset.id];
  if (!defaultPreset) {
    return {
      ...preset,
      firstByteTimeoutSec:
        preset.firstByteTimeoutSec ?? resolveDefaultFirstByteTimeoutSec(preset.id),
    };
  }

  const isUntouchedLegacyV0Review =
    preset.id === "review" &&
    (preset.firstByteTimeoutSec === undefined || preset.firstByteTimeoutSec === 60) &&
    preset.primary === undefined &&
    preset.preferredModels === undefined &&
    preset.maxToolCalls === undefined &&
    preset.disallowedFallbacks === undefined &&
    (!preset.fallbackChain || preset.fallbackChain.length === 0);

  const isUntouchedLegacyV1Review =
    preset.id === "review" &&
    preset.primary === undefined &&
    (preset.firstByteTimeoutSec === undefined || preset.firstByteTimeoutSec === 45) &&
    (preset.maxToolCalls === undefined || preset.maxToolCalls === 25) &&
    matchesStringTuple(preset.preferredModels, LEGACY_REVIEW_PREFERRED_MODELS) &&
    matchesLegacyReviewFallbackChain(preset.fallbackChain) &&
    matchesStringTuple(preset.disallowedFallbacks, LEGACY_REVIEW_DISALLOWED_FALLBACKS);

  const isUntouchedLegacyReview = isUntouchedLegacyV0Review || isUntouchedLegacyV1Review;

  const firstByteTimeoutSec = isUntouchedLegacyReview
    ? defaultPreset.firstByteTimeoutSec
    : (preset.firstByteTimeoutSec ?? resolveDefaultFirstByteTimeoutSec(preset.id));

  const fallbackChain = isUntouchedLegacyReview
    ? defaultPreset.fallbackChain.map((cand) => ({ ...cand }))
    : preset.fallbackChain;

  let preferredModels = preset.preferredModels;
  if (
    isUntouchedLegacyV1Review ||
    (preferredModels === undefined && defaultPreset.preferredModels)
  ) {
    preferredModels = defaultPreset.preferredModels
      ? [...defaultPreset.preferredModels]
      : undefined;
  }

  const maxToolCalls =
    preset.maxToolCalls !== undefined ? preset.maxToolCalls : defaultPreset.maxToolCalls;

  let disallowedFallbacks = preset.disallowedFallbacks;
  if (
    isUntouchedLegacyV1Review ||
    (disallowedFallbacks === undefined && defaultPreset.disallowedFallbacks)
  ) {
    disallowedFallbacks = defaultPreset.disallowedFallbacks
      ? [...defaultPreset.disallowedFallbacks]
      : undefined;
  }

  return {
    ...preset,
    ...(preferredModels !== undefined ? { preferredModels } : {}),
    fallbackChain,
    ...(disallowedFallbacks !== undefined ? { disallowedFallbacks } : {}),
    firstByteTimeoutSec,
    ...(maxToolCalls !== undefined ? { maxToolCalls } : {}),
  };
}

export function cloneDefaultRoutingPresets(): Record<string, RoutingPreset> {
  return {
    plan: {
      id: "plan",
      tier: "plan",
      preferredModels: ["gemini-4-neon"],
      fallbackChain: [{ provider: "orchestrator-neon", strategy: "tier_down" }],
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
      preferredModels: ["gemini-4-neon"],
      fallbackChain: [{ provider: "orchestrator-neon", strategy: "tier_down" }],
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
      preferredModels: ["glm-acp-agent/glm-5.4", "pi/custom/glm-5.4"],
      fallbackChain: [
        { provider: "pi/custom/glm-5.4", strategy: "peer_first" },
        { provider: "antigravity/claude-sonnet-5-5", strategy: "peer_first" },
        { provider: "gemini-4-neon", strategy: "peer_first" },
      ],
      disallowedFallbacks: ["orchestrator-neon", "gemini-pro-orchestrator"],
      readonly: true,
      leaf: true,
      requiredCaps: [],
      heterogeneous: true,
      firstByteTimeoutSec: 45,
      maxToolCalls: 25,
    },
    impl: {
      id: "impl",
      tier: "standard",
      preferredModels: ["gemini-helium"],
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
});
export type HostModelRoutingSettings = z.infer<typeof HostModelRoutingSettingsSchema>;

export function cloneDefaultHostModelRoutingSettings(): HostModelRoutingSettings {
  return {
    enabled: true,
    catalog: {},
    presets: cloneDefaultRoutingPresets(),
    triggerRules: { ...DEFAULT_TRIGGER_RULES },
    circuitBreaker: { ...DEFAULT_CIRCUIT_BREAKER_SETTINGS },
    escalation: { ...DEFAULT_ESCALATION_SETTINGS },
    allowHeterogeneousDegradation: true,
    autoRolloverPrimaryThreads: true,
    providerConcurrencyLimits: { ...DEFAULT_PROVIDER_CONCURRENCY_LIMITS },
  };
}

export const DEFAULT_HOST_MODEL_ROUTING_SETTINGS: Readonly<HostModelRoutingSettings> =
  Object.freeze(cloneDefaultHostModelRoutingSettings());

export const BotRoutingPresetOverrideSchema = z.object({
  tier: RoutingTierSchema.optional().catch(undefined),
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
  maxToolCalls: z.number().int().min(1).max(500).optional().catch(undefined),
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

export const AgentRoutingMetadataSchema = z.object({
  presetId: z.string().trim().min(1).max(64),
  tier: RoutingTierSchema,
  plannedProvider: z.string().trim().min(1).max(160),
  actualProvider: z.string().trim().min(1).max(160),
  providerFamily: z.string().trim().min(1).max(64),
  thinkingOptionId: z.string().trim().min(1).max(64).optional(),
  modeId: z.string().trim().min(1).max(64).optional(),
  readonly: z.boolean(),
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
  maxToolCalls: z.number().int().min(1).max(500).optional(),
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
