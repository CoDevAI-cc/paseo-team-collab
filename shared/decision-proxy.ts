import { z } from "zod";
import { redactSecrets, truncateCodePoints } from "./turn-classifier.js";

export const DECISION_PROXY_LIMITS = {
  TOPIC_MAX_CP: 24,
  CONCLUSION_MAX_CP: 30,
  RATIONALE_MAX_CP: 40,
  OVERRIDE_CHOICE_MAX_CP: 30,
  OVERRIDE_NOTE_MAX_CP: 120,
  OPTIONS_MAX_COUNT: 4,
  OPTION_ITEM_MAX_CP: 40,
  DETAIL_DECISIONS_DEFAULT_LIMIT: 20,
  L2_DEFAULT_COOLDOWN_MINUTES: 15,
  L1_MIN_CONFIDENCE: 0.85,
  L2_MIN_CONFIDENCE: 0.75,
  EVALUATOR_TIMEOUT_MS: 15_000,
  DAILY_OVERRIDE_CIRCUIT_BREAKER_THRESHOLD: 2,
} as const;

export function codePointLength(s: string): number {
  return Array.from(s).length;
}

export function sanitizeDecisionText(raw: string, maxCp: number): string {
  if (typeof raw !== "string") {
    return "";
  }
  const limit = Math.max(0, Math.floor(maxCp));
  if (limit === 0) {
    return "";
  }
  const collapsed = redactSecrets(raw).replace(/\s+/g, " ").trim();
  if (!collapsed) {
    return "";
  }
  return truncateCodePoints(collapsed, limit).trim();
}

export function sanitizeDecisionOptions(raw: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return [];
  }
  const out: string[] = [];
  for (let i = 0; i < raw.length && out.length < DECISION_PROXY_LIMITS.OPTIONS_MAX_COUNT; i += 1) {
    const item = raw[i];
    if (typeof item !== "string") continue;
    const cleaned = sanitizeDecisionText(item, DECISION_PROXY_LIMITS.OPTION_ITEM_MAX_CP);
    if (cleaned) {
      out.push(cleaned);
    }
  }
  return out;
}

export const DecisionRiskTierSchema = z.enum(["L1", "L2", "L3"]);
export type DecisionRiskTier = z.infer<typeof DecisionRiskTierSchema>;

export const DecisionProxyModeSchema = z.enum(["shadow", "auto_l1", "auto_l2_delayed"]);
export type DecisionProxyMode = z.infer<typeof DecisionProxyModeSchema>;

export const DecisionStatusSchema = z.enum([
  "shadow",
  "auto_applied",
  "pending_review",
  "committed",
  "overridden",
  "escalated_human",
]);
export type DecisionStatus = z.infer<typeof DecisionStatusSchema>;

export const DecisionActorSchema = z.enum(["proxy", "human"]);
export type DecisionActor = z.infer<typeof DecisionActorSchema>;

export const DecisionRollbackCostSchema = z.enum([
  "trivial",
  "low",
  "medium",
  "high",
  "irreversible",
]);
export type DecisionRollbackCost = z.infer<typeof DecisionRollbackCostSchema>;

export const DecisionPrecedentSourceSchema = z.enum([
  "user_md",
  "digest_seed",
  "override",
  "curator_proposal",
]);
export type DecisionPrecedentSource = z.infer<typeof DecisionPrecedentSourceSchema>;

export const DecisionPrecedentStatusSchema = z.enum(["active", "superseded", "disabled"]);
export type DecisionPrecedentStatus = z.infer<typeof DecisionPrecedentStatusSchema>;

export const DecisionPrecedentScopeSchema = z.enum(["owner", "bot"]);
export type DecisionPrecedentScope = z.infer<typeof DecisionPrecedentScopeSchema>;

export const DecisionProxyQuietHoursBehaviorSchema = z.enum(["pause_and_defer", "escalate_human"]);
export type DecisionProxyQuietHoursBehavior = z.infer<typeof DecisionProxyQuietHoursBehaviorSchema>;

const RISK_TIER_RANK: Readonly<Record<DecisionRiskTier, number>> = {
  L1: 1,
  L2: 2,
  L3: 3,
};

export function maxDecisionRiskTier(a: DecisionRiskTier, b: DecisionRiskTier): DecisionRiskTier {
  return RISK_TIER_RANK[a] >= RISK_TIER_RANK[b] ? a : b;
}

export const DecisionProxyPolicySchema = z.object({
  enabled: z.boolean().catch(true).default(true),
  mode: DecisionProxyModeSchema.catch("shadow").default("shadow"),
  l2CooldownMinutes: z
    .number()
    .int()
    .min(1)
    .max(1440)
    .catch(DECISION_PROXY_LIMITS.L2_DEFAULT_COOLDOWN_MINUTES)
    .default(DECISION_PROXY_LIMITS.L2_DEFAULT_COOLDOWN_MINUTES),
  quietHoursBehavior:
    DecisionProxyQuietHoursBehaviorSchema.catch("pause_and_defer").default("pause_and_defer"),
  precedentScope: DecisionPrecedentScopeSchema.catch("owner").default("owner"),
  dailyOverrideCircuitBreaker: z
    .number()
    .int()
    .min(1)
    .max(20)
    .catch(DECISION_PROXY_LIMITS.DAILY_OVERRIDE_CIRCUIT_BREAKER_THRESHOLD)
    .default(DECISION_PROXY_LIMITS.DAILY_OVERRIDE_CIRCUIT_BREAKER_THRESHOLD),
});
export type DecisionProxyPolicy = z.infer<typeof DecisionProxyPolicySchema>;

export function cloneDefaultDecisionProxyPolicy(): DecisionProxyPolicy {
  return {
    enabled: true,
    mode: "shadow",
    l2CooldownMinutes: DECISION_PROXY_LIMITS.L2_DEFAULT_COOLDOWN_MINUTES,
    quietHoursBehavior: "pause_and_defer",
    precedentScope: "owner",
    dailyOverrideCircuitBreaker: DECISION_PROXY_LIMITS.DAILY_OVERRIDE_CIRCUIT_BREAKER_THRESHOLD,
  };
}

export const DEFAULT_DECISION_PROXY_POLICY: Readonly<DecisionProxyPolicy> = Object.freeze(
  cloneDefaultDecisionProxyPolicy(),
);

export const BotTaskDecisionSchema = z.object({
  decisionId: z.string().trim().min(1).max(64),
  taskId: z.string().trim().min(1).max(64).nullable().default(null),
  delegationId: z.string().trim().min(1).max(64).nullable().default(null),
  botId: z.string().trim().min(1).max(64),
  ownerMemberId: z.string().trim().min(1).max(64),
  riskTier: DecisionRiskTierSchema,
  proxyMode: DecisionProxyModeSchema,
  status: DecisionStatusSchema,
  decidedBy: DecisionActorSchema,
  topic: z
    .string()
    .min(1)
    .refine(
      (v) => codePointLength(v) <= DECISION_PROXY_LIMITS.TOPIC_MAX_CP,
      `topic must be <= ${DECISION_PROXY_LIMITS.TOPIC_MAX_CP} Unicode code points`,
    ),
  conclusion: z
    .string()
    .min(1)
    .refine(
      (v) => codePointLength(v) <= DECISION_PROXY_LIMITS.CONCLUSION_MAX_CP,
      `conclusion must be <= ${DECISION_PROXY_LIMITS.CONCLUSION_MAX_CP} Unicode code points`,
    ),
  rationale: z
    .string()
    .refine(
      (v) => codePointLength(v) <= DECISION_PROXY_LIMITS.RATIONALE_MAX_CP,
      `rationale must be <= ${DECISION_PROXY_LIMITS.RATIONALE_MAX_CP} Unicode code points`,
    ),
  options: z
    .array(
      z
        .string()
        .min(1)
        .refine(
          (v) => codePointLength(v) <= DECISION_PROXY_LIMITS.OPTION_ITEM_MAX_CP,
          `option item must be <= ${DECISION_PROXY_LIMITS.OPTION_ITEM_MAX_CP} Unicode code points`,
        ),
    )
    .max(DECISION_PROXY_LIMITS.OPTIONS_MAX_COUNT)
    .default([]),
  confidence: z.number().min(0).max(1).nullable().default(null),
  precedentIds: z.array(z.string().trim().min(1).max(64)).default([]),
  rollbackCost: DecisionRollbackCostSchema.default("medium"),
  ruleHits: z.array(z.string().trim().min(1).max(80)).default([]),
  commitAfter: z.string().trim().min(1).max(64).nullable().default(null),
  overriddenAt: z.string().trim().min(1).max(64).nullable().default(null),
  overrideChoice: z
    .string()
    .min(1)
    .refine(
      (v) => codePointLength(v) <= DECISION_PROXY_LIMITS.OVERRIDE_CHOICE_MAX_CP,
      `overrideChoice must be <= ${DECISION_PROXY_LIMITS.OVERRIDE_CHOICE_MAX_CP} Unicode code points`,
    )
    .nullable()
    .default(null),
  overrideNote: z
    .string()
    .refine(
      (v) => codePointLength(v) <= DECISION_PROXY_LIMITS.OVERRIDE_NOTE_MAX_CP,
      `overrideNote must be <= ${DECISION_PROXY_LIMITS.OVERRIDE_NOTE_MAX_CP} Unicode code points`,
    )
    .nullable()
    .default(null),
  createdAt: z.string().trim().min(1).max(64),
});
export type BotTaskDecision = z.infer<typeof BotTaskDecisionSchema>;

export const DecisionPrecedentSchema = z.object({
  precedentId: z.string().trim().min(1).max(64),
  ownerMemberId: z.string().trim().min(1).max(64),
  domain: z
    .string()
    .trim()
    .min(1)
    .refine((v) => codePointLength(v) <= 64, "domain must be <= 64 Unicode code points"),
  scenarioPattern: z
    .string()
    .min(1)
    .refine((v) => codePointLength(v) <= 200, "scenarioPattern must be <= 200 Unicode code points"),
  ruleSummary: z
    .string()
    .min(1)
    .refine((v) => codePointLength(v) <= 240, "ruleSummary must be <= 240 Unicode code points"),
  preferredChoice: z
    .string()
    .min(1)
    .refine((v) => codePointLength(v) <= 40, "preferredChoice must be <= 40 Unicode code points"),
  riskFloor: DecisionRiskTierSchema.default("L1"),
  source: DecisionPrecedentSourceSchema,
  weight: z.number().min(0).max(100).default(1.0),
  overrideCount: z.number().int().nonnegative().default(0),
  status: DecisionPrecedentStatusSchema.default("active"),
  updatedAt: z.string().trim().min(1).max(64),
});
export type DecisionPrecedent = z.infer<typeof DecisionPrecedentSchema>;

export const BotTaskAutoDecisionLatestSchema = z.object({
  decisionId: z.string().trim().min(1).max(64),
  riskTier: DecisionRiskTierSchema,
  status: DecisionStatusSchema,
  decidedBy: DecisionActorSchema,
  topic: z
    .string()
    .min(1)
    .refine(
      (v) => codePointLength(v) <= DECISION_PROXY_LIMITS.TOPIC_MAX_CP,
      `topic must be <= ${DECISION_PROXY_LIMITS.TOPIC_MAX_CP} Unicode code points`,
    ),
  conclusion: z
    .string()
    .min(1)
    .refine(
      (v) => codePointLength(v) <= DECISION_PROXY_LIMITS.CONCLUSION_MAX_CP,
      `conclusion must be <= ${DECISION_PROXY_LIMITS.CONCLUSION_MAX_CP} Unicode code points`,
    ),
  commitAfter: z.string().trim().min(1).max(64).nullable().default(null),
  createdAt: z.string().trim().min(1).max(64),
});
export type BotTaskAutoDecisionLatest = z.infer<typeof BotTaskAutoDecisionLatestSchema>;

export const BotTaskAutoDecisionSummarySchema = z.object({
  total: z.number().int().nonnegative().default(0),
  pendingReviewCount: z.number().int().nonnegative().default(0),
  autoAppliedCount: z.number().int().nonnegative().default(0),
  shadowCount: z.number().int().nonnegative().default(0),
  overriddenCount: z.number().int().nonnegative().default(0),
  escalatedCount: z.number().int().nonnegative().default(0),
  latest: BotTaskAutoDecisionLatestSchema.nullable().default(null),
});
export type BotTaskAutoDecisionSummary = z.infer<typeof BotTaskAutoDecisionSummarySchema>;
