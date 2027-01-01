import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import type { ProviderModeCapabilities } from "./bot-model-picker.js";
import {
  BotEvolutionDiffStatsSchema,
  BotEvolutionPreflightSchema,
  hasEvolutionEvidence,
} from "./evolution-preflight.js";
import { fnv1aHash, IDENTITY_COLOR_NAMES, type IdentityColorName } from "./identity-palette.js";
import { BotRoutingPolicySchema } from "./model-routing.js";
import { TEAM_COLLAB_INTERNAL_META_KEY } from "./naming.js";
import { isRemoteProjectAllowedByAllowlist } from "./remote-dispatch-guard.js";
import { redactSecrets } from "./turn-classifier.js";

export const TEAM_COLLAB_BOT_ID_META_KEY = "team-collab.bot-id" as const;
export const TEAM_COLLAB_BOT_SCOPE_META_KEY = "team-collab.bot-scope" as const;
export const TEAM_COLLAB_BOT_THREAD_ID_META_KEY = "team-collab.bot-thread-id" as const;
export const TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY = "team-collab.dispatched-by-bot" as const;
export const TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY = "team-collab.allow-interactive-mode" as const;
export const TEAM_COLLAB_MODE_GUARD_META_KEY = "team-collab.mode-guard" as const;
export const TEAM_COLLAB_ATTACHED_BOTS_META_KEY = "team-collab.attached-bots" as const;
export const TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY = "team-collab.attached-bot-roles" as const;
export const TEAM_COLLAB_ATTACHED_BOTS_SYNC_META_KEY = "team-collab.attached-bots-sync" as const;
export const TEAM_COLLAB_AGENT_BOTS_PANEL_ID = "team-collab-agent-bots" as const;
export const TEAM_COLLAB_INTERNAL_OPTIMIZER_VALUE = "text-optimizer" as const;
export const TEAM_COLLAB_INTERNAL_DECISION_PROXY_VALUE = "decision-proxy" as const;
export const TEAM_BOT_WORKBENCH_SCREEN_ID = "team-collab-bot-workbench" as const;
export const TEAM_BOT_LEARNING_SCREEN_ID = "team-collab-bot-learning" as const;
export const BOT_PERIODIC_LEARNING_SCHEDULE_ID = "periodic-learning" as const;
export const BOT_LEARNING_PROMPT_VERSION = 4 as const;

export const BOT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const MEMBER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const TEAM_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/;
export const BOT_CORE_MEMORY_DEFAULT_MAX_BYTES = 8192 as const;
export const BOT_CORE_MEMORY_MIN_BYTES = 1024 as const;
export const BOT_CORE_MEMORY_MAX_BYTES = 65536 as const;
export const BOT_SOUL_MAX_BYTES = BOT_CORE_MEMORY_DEFAULT_MAX_BYTES;
export const BOT_AVATAR_MAX_BYTES = 256 * 1024;
export const MAX_BOT_DELEGATION_DEPTH = 2 as const;
export const MAX_ALLOWED_DELEGATE_BOT_IDS = 32 as const;
export const MAX_BOT_QUICK_ACTIONS = 12 as const;
export const BOT_QUICK_ACTION_ID_MAX_LEN = 64 as const;
export const BOT_QUICK_ACTION_LABEL_MAX_LEN = 40 as const;
export const BOT_QUICK_ACTION_PROMPT_MAX_LEN = 2000 as const;

export const BotQuickActionKindSchema = z.enum(["prompt"]);
export type BotQuickActionKind = z.infer<typeof BotQuickActionKindSchema>;

export const BotQuickActionSchema = z.object({
  id: z.string().trim().min(1).max(BOT_QUICK_ACTION_ID_MAX_LEN),
  label: z.string().trim().min(1).max(BOT_QUICK_ACTION_LABEL_MAX_LEN),
  prompt: z.string().trim().min(1).max(BOT_QUICK_ACTION_PROMPT_MAX_LEN),
  kind: BotQuickActionKindSchema.optional(),
});
export type BotQuickAction = z.infer<typeof BotQuickActionSchema>;

/**
 * Strict input schema for create/update RPC mutations: rejects invalid items,
 * length/count overflows, and duplicate IDs instead of silently dropping them.
 */
export const BotQuickActionsInputSchema = z
  .array(BotQuickActionSchema)
  .max(MAX_BOT_QUICK_ACTIONS)
  .superRefine((items, ctx) => {
    const seen = new Set<string>();
    items.forEach((item, index) => {
      if (seen.has(item.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, "id"],
          message: `Duplicate quick action id "${item.id}"`,
        });
      } else {
        seen.add(item.id);
      }
    });
  });

/**
 * Fault-tolerant parser for persisted bots-registry.json entries so a single
 * corrupted quick action item never causes BotDefinitionSchema.safeParse to drop the bot.
 */
export function parseResilientBotQuickActions(raw: unknown): BotQuickAction[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: BotQuickAction[] = [];
  const seen = new Set<string>();
  raw.forEach((item) => {
    if (out.length >= MAX_BOT_QUICK_ACTIONS) return;
    const parsed = BotQuickActionSchema.safeParse(item);
    if (!parsed.success || seen.has(parsed.data.id)) return;
    seen.add(parsed.data.id);
    out.push(parsed.data);
  });
  return out;
}

export const BotIdSchema = z
  .string()
  .trim()
  .regex(BOT_ID_PATTERN, "Bot ID must match /^[a-z0-9][a-z0-9._-]{0,63}$/");

export const TeamMemberIdSchema = z
  .string()
  .trim()
  .regex(MEMBER_ID_PATTERN, "Member ID must match /^[a-z0-9][a-z0-9._-]{0,63}$/");

export const TeamSlugSchema = z
  .string()
  .trim()
  .regex(TEAM_SLUG_PATTERN, "Team slug must match /^[a-z0-9][a-z0-9._-]{0,31}$/");
export type TeamSlug = z.infer<typeof TeamSlugSchema>;

export const BotScopeSchema = z.enum(["personal", "team"]);
export type BotScope = z.infer<typeof BotScopeSchema>;

export const BotAvatarPresetIdSchema = z.enum(["conductor", "ops", "messenger"]);
export type BotAvatarPresetId = z.infer<typeof BotAvatarPresetIdSchema>;

export const BotTemplateIdSchema = z.enum(["conductor", "ops", "messenger", "custom"]);
export type BotTemplateId = z.infer<typeof BotTemplateIdSchema>;

export const BotIdentityColorSchema = z.enum(IDENTITY_COLOR_NAMES);

export const BotAvatarSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("preset"),
    presetId: BotAvatarPresetIdSchema.catch("conductor").default("conductor"),
    color: BotIdentityColorSchema.catch("indigo").default("indigo"),
  }),
  z.object({
    kind: z.literal("emoji"),
    emoji: z.string().trim().min(1).max(16).catch("🤖").default("🤖"),
    color: BotIdentityColorSchema.catch("sky").default("sky"),
  }),
  z.object({
    kind: z.literal("lucide"),
    iconName: z
      .string()
      .trim()
      .regex(/^[A-Z][A-Za-z0-9]{0,47}$/)
      .catch("Bot")
      .default("Bot"),
    color: BotIdentityColorSchema.catch("teal").default("teal"),
  }),
  z.object({
    kind: z.literal("image"),
    hasImage: z.boolean().catch(false).default(false),
    updatedAt: z.string().trim().min(1).optional(),
    color: BotIdentityColorSchema.catch("violet").default("violet"),
  }),
]);
export type BotAvatar = z.infer<typeof BotAvatarSchema>;

export const DEFAULT_BOT_AVATAR: BotAvatar = {
  kind: "preset",
  presetId: "conductor",
  color: "indigo",
};

export const BotMemoryModeSchema = z.enum(["local", "mcp", "hybrid"]);
export type BotMemoryMode = z.infer<typeof BotMemoryModeSchema>;

export const BotMemoryDreamingModeSchema = z.enum(["proposal", "auto_apply"]);
export type BotMemoryDreamingMode = z.infer<typeof BotMemoryDreamingModeSchema>;

export const BOT_MEMORY_DREAMING_DEFAULT_COOLDOWN_HOURS = 24 as const;
export const BOT_MEMORY_DREAMING_MIN_COOLDOWN_HOURS = 6 as const;
export const BOT_MEMORY_DREAMING_MAX_COOLDOWN_HOURS = 168 as const;

const BotMemoryPolicyCoreSchema = z.object({
  mode: BotMemoryModeSchema.catch("local").default("local"),
  externalMcpIds: z
    .array(z.string().trim().min(1).max(64))
    .catch(() => [])
    .default(() => []),
  autoExtractMemory: z.boolean().catch(false).default(false),
  dailyAutoFold: z.boolean().catch(false).optional(),
  recentDailyDays: z.number().int().min(0).max(3).catch(1).optional(),
  coreMemoryMaxBytes: z
    .number()
    .int()
    .min(BOT_CORE_MEMORY_MIN_BYTES)
    .max(BOT_CORE_MEMORY_MAX_BYTES)
    .catch(BOT_CORE_MEMORY_DEFAULT_MAX_BYTES)
    .default(BOT_CORE_MEMORY_DEFAULT_MAX_BYTES),
  dreamingEnabled: z.boolean().catch(false).default(false),
  dreamingMode: BotMemoryDreamingModeSchema.catch("proposal").default("proposal"),
  dreamingCooldownHours: z
    .number()
    .int()
    .min(BOT_MEMORY_DREAMING_MIN_COOLDOWN_HOURS)
    .max(BOT_MEMORY_DREAMING_MAX_COOLDOWN_HOURS)
    .catch(BOT_MEMORY_DREAMING_DEFAULT_COOLDOWN_HOURS)
    .default(BOT_MEMORY_DREAMING_DEFAULT_COOLDOWN_HOURS),
});

export type BotMemoryPolicy = Omit<
  z.output<typeof BotMemoryPolicyCoreSchema>,
  "dreamingEnabled" | "dreamingMode" | "dreamingCooldownHours"
> & {
  dreamingEnabled?: boolean;
  dreamingMode?: BotMemoryDreamingMode;
  dreamingCooldownHours?: number;
};

export const BotMemoryPolicySchema: z.ZodType<
  BotMemoryPolicy,
  z.input<typeof BotMemoryPolicyCoreSchema>
> = BotMemoryPolicyCoreSchema;

export const DEFAULT_BOT_MEMORY_POLICY: BotMemoryPolicy = {
  mode: "local",
  externalMcpIds: [],
  autoExtractMemory: false,
  dailyAutoFold: false,
  recentDailyDays: 1,
  coreMemoryMaxBytes: BOT_CORE_MEMORY_DEFAULT_MAX_BYTES,
  dreamingEnabled: false,
  dreamingMode: "proposal",
  dreamingCooldownHours: BOT_MEMORY_DREAMING_DEFAULT_COOLDOWN_HOURS,
};

export const BotKnowledgeModeSchema = z.enum(["local", "hub", "hybrid"]);
export type BotKnowledgeMode = z.infer<typeof BotKnowledgeModeSchema>;

export const BOT_KNOWLEDGE_SCOPES = ["host", "team", "member", "bot"] as const;
export const BotKnowledgeScopeEnumSchema = z.enum(BOT_KNOWLEDGE_SCOPES);
export const BotKnowledgeScopeSchema = z.preprocess(
  (val) => (val === "shared" ? "host" : val),
  BotKnowledgeScopeEnumSchema,
);
export type BotKnowledgeScope = z.infer<typeof BotKnowledgeScopeSchema>;
export type BotKnowledgeScopeInput = BotKnowledgeScope | "shared";

export function normalizeBotKnowledgeScope(scope: BotKnowledgeScopeInput): BotKnowledgeScope {
  return scope === "shared" ? "host" : scope;
}

export const BOT_KNOWLEDGE_MAX_TEAM_SLUGS = 16 as const;

export const BotKnowledgePolicySchema = z.object({
  mode: BotKnowledgeModeSchema.catch("local").default("local"),
  externalMcpIds: z
    .array(z.string().trim().min(1).max(64))
    .catch(() => [])
    .default(() => []),
  includeHostShared: z.boolean().catch(true).default(true),
  includeTeamKnowledge: z.boolean().catch(true).default(true),
  includeMemberKnowledge: z.boolean().catch(true).default(true),
  teamSlugs: z
    .array(TeamSlugSchema)
    .max(BOT_KNOWLEDGE_MAX_TEAM_SLUGS)
    .catch(() => [])
    .default(() => []),
});
export type BotKnowledgePolicy = z.infer<typeof BotKnowledgePolicySchema>;

export function cloneDefaultBotKnowledgePolicy(): BotKnowledgePolicy {
  return {
    mode: "local",
    externalMcpIds: [],
    includeHostShared: true,
    includeTeamKnowledge: true,
    includeMemberKnowledge: true,
    teamSlugs: [],
  };
}

export const DEFAULT_BOT_KNOWLEDGE_POLICY: BotKnowledgePolicy = cloneDefaultBotKnowledgePolicy();

export function normalizeBotKnowledgeTeamSlugs(rawSlugs: readonly string[]): TeamSlug[] {
  const out: TeamSlug[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawSlugs.length; i += 1) {
    if (out.length >= BOT_KNOWLEDGE_MAX_TEAM_SLUGS) {
      break;
    }
    const raw = rawSlugs[i];
    if (typeof raw !== "string") {
      continue;
    }
    const normalized = raw.trim().toLowerCase();
    const parsed = TeamSlugSchema.safeParse(normalized);
    if (!parsed.success || seen.has(parsed.data)) {
      continue;
    }
    seen.add(parsed.data);
    out.push(parsed.data);
  }
  return out;
}

export const BotKnowledgeDocSummarySchema = z.object({
  scope: BotKnowledgeScopeSchema,
  scopeId: z.string().trim().min(1).max(64).optional(),
  relPath: z.string(),
  title: z.string(),
  whenToUse: z.string().default(""),
  bytes: z.number().int().nonnegative(),
  updatedAt: z.string(),
  snippet: z.string().optional(),
  canEdit: z.boolean().optional(),
});
export type BotKnowledgeDocSummary = z.infer<typeof BotKnowledgeDocSummarySchema>;

export const BotProfileScopeSchema = z.enum(["member", "team"]);
export type BotProfileScope = z.infer<typeof BotProfileScopeSchema>;

export const BotMcpTransportSchema = z.enum(["stdio", "http", "sse"]);
export type BotMcpTransport = z.infer<typeof BotMcpTransportSchema>;

export const BotMcpRoleSchema = z.enum(["general", "memory", "knowledge"]);
export type BotMcpRole = z.infer<typeof BotMcpRoleSchema>;

export const BotMcpServerEntrySchema = z.object({
  id: z.string().trim().regex(BOT_ID_PATTERN, "MCP ID must match /^[a-z0-9][a-z0-9._-]{0,63}$/"),
  name: z.string().trim().min(1).max(80),
  transport: BotMcpTransportSchema.catch("stdio").default("stdio"),
  command: z.string().trim().min(1).max(512).optional(),
  args: z
    .array(z.string().max(512))
    .catch(() => [])
    .default(() => []),
  url: z.string().trim().min(1).max(1024).optional(),
  env: z
    .record(z.string(), z.string())
    .catch(() => ({}))
    .default(() => ({})),
  headers: z
    .record(z.string(), z.string())
    .catch(() => ({}))
    .default(() => ({})),
  secretRefs: z
    .record(z.string(), z.string().trim().min(1).max(128))
    .catch(() => ({}))
    .default(() => ({})),
  role: BotMcpRoleSchema.catch("general").default("general"),
  enabled: z.boolean().catch(true).default(true),
});
export type BotMcpServerEntry = z.infer<typeof BotMcpServerEntrySchema>;

export const BotMcpBindingSchema = z.object({
  templateId: z.string().trim().min(1).max(64).optional(),
  inlineServer: BotMcpServerEntrySchema.optional(),
  enabled: z.boolean().catch(true).default(true),
  roleOverride: BotMcpRoleSchema.optional(),
});
export type BotMcpBinding = z.infer<typeof BotMcpBindingSchema>;

export const BotBuiltinToolGroupSchema = z.enum(["orchestration", "ops", "notify"]);
export type BotBuiltinToolGroup = z.infer<typeof BotBuiltinToolGroupSchema>;

export const BotWebhookProviderSchema = z.enum(["feishu", "dingtalk", "wecom", "slack", "generic"]);
export type BotWebhookProvider = z.infer<typeof BotWebhookProviderSchema>;

export const BotWebhookChannelSchema = z.object({
  id: BotIdSchema,
  name: z.string().trim().min(1).max(80),
  provider: BotWebhookProviderSchema.catch("generic").default("generic"),
  urlSecretKey: z.string().trim().min(1).max(128),
  signingSecretKey: z.string().trim().min(1).max(128).optional(),
  enabled: z.boolean().catch(true).default(true),
});
export type BotWebhookChannel = z.infer<typeof BotWebhookChannelSchema>;

export const BuiltinSkillToolGroupSchema = z.enum(["always", "delegation", "setup"]);
export type BuiltinSkillToolGroup = z.infer<typeof BuiltinSkillToolGroupSchema>;

export const BuiltinSkillInstallStatusSchema = z.enum([
  "not_installed",
  "installed",
  "updatable",
  "overridden",
]);
export type BuiltinSkillInstallStatus = z.infer<typeof BuiltinSkillInstallStatusSchema>;

export const BotSkillSummarySchema = z.object({
  id: z.string().trim().min(1).max(128),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(400).default(""),
  whenToUse: z.string().max(400).optional(),
  alwaysLoad: z.boolean().optional(),
  source: z.enum(["host", "private", "builtin"]),
  filePath: z.string().min(1),
  enabled: z.boolean().default(true),
  referenceFiles: z.array(z.string()).optional(),
  scriptFiles: z.array(z.string()).optional(),
  builtinVersion: z.string().max(32).optional(),
  builtinToolGroup: BuiltinSkillToolGroupSchema.optional(),
  builtinDisabled: z.boolean().optional(),
});
export type BotSkillSummary = z.infer<typeof BotSkillSummarySchema>;

export const BotScheduleKindSchema = z.enum(["interval", "cron"]);
export type BotScheduleKind = z.infer<typeof BotScheduleKindSchema>;

const HHMM_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;

export const BotScheduleThreadModeSchema = z.enum(["primary", "dedicated"]);
export type BotScheduleThreadMode = z.infer<typeof BotScheduleThreadModeSchema>;

export const BotScheduleThreadRotationSchema = z.enum(["none", "per_run", "daily"]);
export type BotScheduleThreadRotation = z.infer<typeof BotScheduleThreadRotationSchema>;

export const BotScheduleNotifySeveritySchema = z.enum(["info", "warning", "urgent"]);
export type BotScheduleNotifySeverity = z.infer<typeof BotScheduleNotifySeveritySchema>;

export const BotScheduleSchema = z.object({
  id: BotIdSchema,
  name: z.string().trim().min(1).max(80),
  kind: BotScheduleKindSchema.catch("interval").default("interval"),
  intervalMinutes: z.number().int().min(5).max(10080).catch(60).default(60),
  cronExpr: z.string().trim().max(120).optional(),
  timezone: z.string().trim().max(64).optional(),
  prompt: z.string().trim().min(1).max(4000),
  quietHoursStart: z.string().trim().regex(HHMM_REGEX).optional(),
  quietHoursEnd: z.string().trim().regex(HHMM_REGEX).optional(),
  threadMode: BotScheduleThreadModeSchema.catch("dedicated").optional(),
  threadRotation: BotScheduleThreadRotationSchema.catch("none").optional(),
  notifyMemberIds: z
    .array(z.string().trim().min(1).max(64))
    .max(20)
    .catch(() => [])
    .optional(),
  notifySeverity: BotScheduleNotifySeveritySchema.catch("info").optional(),
  enabled: z.boolean().catch(true).default(true),
});
export type BotSchedule = z.infer<typeof BotScheduleSchema>;

export const BotEventKindSchema = z.enum([
  "handoff.created",
  "handoff.returned",
  "handoff.claim",
  "triage.live_issue",
  "permission.waiting",
  "turn.failed",
  "turn.pr_created",
  "budget.alert",
]);
export type BotEventKind = z.infer<typeof BotEventKindSchema>;

export const BotEventSubscriptionSchema = z.object({
  id: BotIdSchema,
  eventKind: BotEventKindSchema,
  promptTemplate: z.string().trim().min(1).max(4000),
  projectFilter: z.string().trim().max(120).optional(),
  threadMode: BotScheduleThreadModeSchema.catch("dedicated").optional(),
  threadRotation: BotScheduleThreadRotationSchema.catch("none").optional(),
  enabled: z.boolean().catch(true).default(true),
});
export type BotEventSubscription = z.infer<typeof BotEventSubscriptionSchema>;

export const BotTriggerSourceSchema = z.enum([
  "manual",
  "slash",
  "schedule",
  "event",
  "delegation",
]);
export type BotTriggerSource = z.infer<typeof BotTriggerSourceSchema>;

export const BotAutoAttachModeSchema = z.enum(["off", "allowed_projects", "all"]);
export type BotAutoAttachMode = z.infer<typeof BotAutoAttachModeSchema>;

export const BotAttachmentRoleSchema = z.enum(["collaborator", "approver"]);
export type BotAttachmentRole = z.infer<typeof BotAttachmentRoleSchema>;

export const BotDelegationIntentSchema = z.enum([
  "task",
  "review_plan",
  "review_changes",
  "decision",
]);
export type BotDelegationIntent = z.infer<typeof BotDelegationIntentSchema>;

export const BotReviewVerdictSchema = z.enum(["approve", "revise", "escalate_to_user"]);
export type BotReviewVerdict = z.infer<typeof BotReviewVerdictSchema>;

export const BotDelegationStatusSchema = z.enum([
  "running",
  "waiting_permission",
  "needs_input",
  "completed",
  "failed",
  "canceled",
]);
export type BotDelegationStatus = z.infer<typeof BotDelegationStatusSchema>;

export const BotDelegationModeSchema = z.enum(["auto", "sync", "async"]);
export type BotDelegationMode = z.infer<typeof BotDelegationModeSchema>;

export const BotDelegationThreadModeSchema = z.enum([
  "auto",
  "reuse_caller",
  "per_task",
  "new_thread",
]);
export type BotDelegationThreadMode = z.infer<typeof BotDelegationThreadModeSchema>;

export const BotDelegationOutcomeKindSchema = z.enum(["timeout"]);
export type BotDelegationOutcomeKind = z.infer<typeof BotDelegationOutcomeKindSchema>;

export const BotDelegationCallbackRetryabilitySchema = z.enum(["permanent", "retryable"]);
export type BotDelegationCallbackRetryability = z.infer<
  typeof BotDelegationCallbackRetryabilitySchema
>;

export const BotDelegationRecordSchema = z.object({
  delegationId: z.string().min(1),
  callerAgentId: z.string().min(1),
  callerWorkspaceId: z.string().nullable().default(null),
  callerTitle: z.string().nullable().default(null),
  callerBotId: BotIdSchema.nullable().catch(null).optional(),
  callerThreadId: z.string().trim().min(1).nullable().catch(null).optional(),
  callerTaskId: z.string().trim().min(1).nullable().catch(null).optional(),
  depth: z.number().int().min(0).max(8).catch(0).optional(),
  delegationChain: z
    .array(BotIdSchema)
    .max(16)
    .catch(() => [])
    .optional(),
  botId: BotIdSchema,
  botName: z.string().min(1),
  botThreadId: z.string().min(1),
  botAgentId: z.string().min(1),
  actorMemberId: z.string().nullable().default(null),
  taskSummary: z.string().max(1000),
  intent: BotDelegationIntentSchema.catch("task").optional(),
  mode: BotDelegationModeSchema.catch("auto").default("auto"),
  status: BotDelegationStatusSchema.catch("running").default("running"),
  verdict: BotReviewVerdictSchema.nullable().catch(null).optional(),
  resultSummary: z.string().nullable().default(null),
  outcomeKind: BotDelegationOutcomeKindSchema.nullable().catch(null).optional(),
  callbackDelivered: z.boolean().default(false),
  callbackDeliveredAt: z.string().nullable().catch(null).optional(),
  callbackAttempts: z.number().int().min(0).catch(0).optional(),
  callbackLastError: z.string().nullable().catch(null).optional(),
  callbackRetryability: BotDelegationCallbackRetryabilitySchema.nullable().catch(null).optional(),
  callbackNextRetryAt: z.string().nullable().catch(null).optional(),
  syncFallback: z.boolean().catch(false).optional(),
  lastNotifiedTaskStatus: z.string().nullable().catch(null).optional(),
  taskId: z.string().nullable().catch(null).optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  completedAt: z.string().nullable().default(null),
});
export type BotDelegationRecord = z.infer<typeof BotDelegationRecordSchema>;

// Transitional read-only prefix fallbacks for pre-v16 rows; remove 1 week after release.
export const LEGACY_DELEGATION_TIMEOUT_PREFIX = "TIMEOUT: still in progress";
export const LEGACY_DELEGATION_PERMANENT_ERROR_PREFIX = "[permanent]";

export function isDelegationTimeoutOutcome(
  delegation: Pick<BotDelegationRecord, "outcomeKind" | "resultSummary">,
  resultSummary?: string | null,
): boolean {
  if (delegation.outcomeKind === "timeout") {
    return true;
  }
  if (delegation.outcomeKind !== null && delegation.outcomeKind !== undefined) {
    return false;
  }
  // Transitional read-only fallback for pre-v16 rows without outcome_kind; remove 1 week after release.
  return Boolean(
    delegation.resultSummary?.startsWith(LEGACY_DELEGATION_TIMEOUT_PREFIX) ||
    resultSummary?.startsWith(LEGACY_DELEGATION_TIMEOUT_PREFIX),
  );
}

export function isDelegationPermanentCallbackFailure(
  delegation: Pick<BotDelegationRecord, "callbackRetryability" | "callbackLastError">,
): boolean {
  if (delegation.callbackRetryability === "permanent") {
    return true;
  }
  if (delegation.callbackRetryability === "retryable") {
    return false;
  }
  // Transitional read-only fallback for pre-v16 rows without callback_retryability; remove 1 week after release.
  return Boolean(
    delegation.callbackLastError?.startsWith(LEGACY_DELEGATION_PERMANENT_ERROR_PREFIX),
  );
}

export const BotTriggerRunStatusSchema = z.enum([
  "queued",
  "completed",
  "canceled",
  "skipped_quiet_hours",
  "skipped_cooldown",
  "blocked_budget",
  "blocked_rate_limit",
  "blocked_paused",
  "failed",
]);
export type BotTriggerRunStatus = z.infer<typeof BotTriggerRunStatusSchema>;

export const BotTriggerRunDeliverySchema = z.enum(["dedicated", "primary", "primary_fallback"]);
export type BotTriggerRunDelivery = z.infer<typeof BotTriggerRunDeliverySchema>;

export const BotTriggerRunRecordSchema = z.object({
  runId: z.string().min(1),
  botId: z.string().min(1),
  source: BotTriggerSourceSchema,
  triggerId: z.string().nullable().default(null),
  status: BotTriggerRunStatusSchema,
  summary: z.string().max(400),
  delivery: BotTriggerRunDeliverySchema.optional(),
  fallbackReason: z.string().max(400).optional(),
  threadId: z.string().nullable().catch(null).optional(),
  taskId: z.string().nullable().catch(null).optional(),
  createdAt: z.string().min(1),
});
export type BotTriggerRunRecord = z.infer<typeof BotTriggerRunRecordSchema>;

export const BotGuardrailStatusSchema = z.object({
  dailySpentUsd: z.number().nonnegative().default(0),
  dailyBudgetUsd: z.number().nonnegative().default(5),
  autoRunsLastHour: z.number().int().nonnegative().default(0),
  maxAutoRunsPerHour: z.number().int().positive().default(12),
  pausedByGuardrail: z.boolean().default(false),
  pauseReason: z.string().nullable().default(null),
});
export type BotGuardrailStatus = z.infer<typeof BotGuardrailStatusSchema>;

export const BotWritePolicySchema = z.enum(["confirm", "safe-auto", "auto"]);
export type BotWritePolicy = z.infer<typeof BotWritePolicySchema>;

export const DEFAULT_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS = 24 as const;
export const MAX_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS = 720 as const;

export const BotUnattendedModeGuardSchema = z.enum(["coerce", "block", "warn", "off"]);
export type BotUnattendedModeGuard = z.infer<typeof BotUnattendedModeGuardSchema>;

export const BotGuardrailsSchema = z.object({
  dailyBudgetUsd: z.number().min(0).max(10000).catch(5).default(5),
  maxAutoRunsPerHour: z.number().int().min(1).max(120).catch(12).default(12),
  eventCooldownSec: z.number().int().min(0).max(86400).catch(120).default(120),
  writePolicy: BotWritePolicySchema.catch("confirm").default("confirm"),
  allowedProjectKeys: z
    .array(z.string().trim().min(1).max(200))
    .catch(() => [])
    .default(() => []),
  /** Composite `<serverId>:<projectKey>` allowlist for cross-host dispatches (missing/empty = deny all). */
  allowedRemoteProjectKeys: z
    .array(z.string().trim().min(1).max(260))
    .catch(() => [])
    .optional(),
  pausedByGuardrail: z.boolean().catch(false).default(false),
  taskAutoArchiveHours: z
    .number()
    .int()
    .min(0)
    .max(MAX_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS)
    .nullable()
    .catch(null)
    .optional(),
  /** Explicit opt-in for read-only cross-bot `bot_task_list(scope="all")`. Missing/invalid defaults to false (deny). */
  allowTaskListAll: z.boolean().catch(false).optional(),
  taskReconcileGraceMinutes: z.number().int().min(0).max(1440).catch(10).default(10),
  unattendedChildModeGuard: BotUnattendedModeGuardSchema.catch("coerce").default("coerce"),
  quietHoursStart: z.string().trim().regex(HHMM_REGEX).optional().catch(undefined),
  quietHoursEnd: z.string().trim().regex(HHMM_REGEX).optional().catch(undefined),
  quietHoursTimezone: z.string().trim().max(64).optional().catch(undefined),
});
export type BotGuardrails = z.infer<typeof BotGuardrailsSchema>;

export const DEFAULT_BOT_GUARDRAILS: BotGuardrails = {
  dailyBudgetUsd: 5,
  maxAutoRunsPerHour: 12,
  eventCooldownSec: 120,
  writePolicy: "confirm",
  allowedProjectKeys: [],
  pausedByGuardrail: false,
  taskReconcileGraceMinutes: 10,
  unattendedChildModeGuard: "coerce",
};

export function normalizeHubBaseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("?") || trimmed.includes("#")) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return null;
  }
  return parsed.toString().replace(/\/+$/, "");
}

export const BotHubBindingStateSchema = z.enum(["attached", "detached"]);
export type BotHubBindingState = z.infer<typeof BotHubBindingStateSchema>;

export const BotHubBindingSchema = z.object({
  hubUrl: z
    .string()
    .trim()
    .max(1024)
    .refine((val) => normalizeHubBaseUrl(val) !== null, "Invalid Hub URL")
    .transform((val) => normalizeHubBaseUrl(val)!),
  envId: z.number().int().positive(),
  envSlug: z.string().trim().min(1).max(64),
  blueprintId: z.string().trim().min(1).max(128),
  state: BotHubBindingStateSchema.catch("attached").default("attached"),
  lastSyncedDigest: z.string().trim().min(1).max(128).nullable().catch(null).default(null),
  lastSyncedDetailDigest: z.string().trim().min(1).max(128).nullable().catch(null).default(null),
  lastSyncedAt: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .refine((val) => !Number.isNaN(Date.parse(val)), "Invalid ISO timestamp")
    .nullable()
    .catch(null)
    .default(null),
  lastSeenDigest: z.string().trim().min(1).max(128).nullable().catch(null).default(null),
  lastSeenAt: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .refine((val) => !Number.isNaN(Date.parse(val)), "Invalid ISO timestamp")
    .nullable()
    .catch(null)
    .default(null),
});
export type BotHubBinding = z.infer<typeof BotHubBindingSchema>;

export const BotDefinitionSchema = z.object({
  id: BotIdSchema,
  name: z.string().trim().min(1).max(80),
  shortName: z.string().trim().min(1).max(24).optional(),
  officeRoom: z.string().trim().min(1).max(64).optional().catch(undefined),
  roleLabel: z.string().trim().min(1).max(40).optional().catch(undefined),
  description: z.string().trim().max(400).optional(),
  templateId: BotTemplateIdSchema.catch("custom").default("custom"),
  avatar: BotAvatarSchema.catch(() => ({ ...DEFAULT_BOT_AVATAR })).default(() => ({
    ...DEFAULT_BOT_AVATAR,
  })),
  scope: BotScopeSchema.catch("personal").default("personal"),
  ownerMemberId: z.string().trim().min(1).max(64),
  teamSlug: z.string().trim().min(1).max(32).nullable().catch(null).default(null),
  maintainerMemberIds: z
    .array(z.string().trim().min(1).max(64))
    .catch(() => [])
    .default(() => []),
  primaryAgentId: z.string().trim().min(1).nullable().catch(null).default(null),
  provider: z.string().trim().min(1).max(120).optional(),
  model: z.string().trim().min(1).max(160).optional(),
  thinkingOptionId: z.string().trim().min(1).max(64).optional(),
  memoryPolicy: BotMemoryPolicySchema.catch(() => ({ ...DEFAULT_BOT_MEMORY_POLICY })).default(
    () => ({ ...DEFAULT_BOT_MEMORY_POLICY }),
  ),
  knowledgePolicy: BotKnowledgePolicySchema.catch(() =>
    cloneDefaultBotKnowledgePolicy(),
  ).optional(),
  mcpBindings: z
    .array(BotMcpBindingSchema)
    .catch(() => [])
    .default(() => []),
  enabledHostSkillIds: z
    .array(z.string().trim().min(1).max(128))
    .catch(() => [])
    .default(() => []),
  disabledBuiltinSkillIds: z
    .array(BotIdSchema)
    .max(50)
    .catch(() => [])
    .optional(),
  enabledBuiltinToolGroups: z
    .array(BotBuiltinToolGroupSchema)
    .catch(() => [])
    .default(() => []),
  webhooks: z
    .array(BotWebhookChannelSchema)
    .catch(() => [])
    .default(() => []),
  schedules: z
    .array(BotScheduleSchema)
    .catch(() => [])
    .default(() => []),
  eventSubscriptions: z
    .array(BotEventSubscriptionSchema)
    .catch(() => [])
    .default(() => []),
  guardrails: BotGuardrailsSchema.catch(() => ({ ...DEFAULT_BOT_GUARDRAILS })).default(() => ({
    ...DEFAULT_BOT_GUARDRAILS,
  })),
  autoAttachToAgents: BotAutoAttachModeSchema.catch("off").optional(),
  defaultAttachmentRole: BotAttachmentRoleSchema.catch("collaborator").optional(),
  planGateEnabled: z.boolean().catch(true).default(true),
  hidden: z.boolean().catch(false).default(false),
  isPrimaryPersonalBot: z.boolean().catch(false).optional(),
  allowedDelegateBotIds: z
    .array(BotIdSchema)
    .max(MAX_ALLOWED_DELEGATE_BOT_IDS)
    .catch(() => [])
    .optional(),
  hubBinding: BotHubBindingSchema.optional().catch(undefined),
  routingPolicy: BotRoutingPolicySchema.optional().catch(undefined),
  quickActions: z.preprocess(
    (val) => (val === undefined ? [] : parseResilientBotQuickActions(val)),
    z
      .array(BotQuickActionSchema)
      .max(MAX_BOT_QUICK_ACTIONS)
      .default(() => []),
  ),
  createdAt: z.string().trim().min(1),
  updatedAt: z.string().trim().min(1),
});
export type BotDefinition = z.infer<typeof BotDefinitionSchema>;

export const BotRuntimeStatusSchema = z.enum([
  "idle",
  "running",
  "waiting_permission",
  "needs_input",
  "delegation_waiting",
  "unread",
  "error",
  "paused",
]);
export type BotRuntimeStatus = z.infer<typeof BotRuntimeStatusSchema>;

export const BotThreadKindSchema = z.enum(["human", "delegation", "schedule"]);
export type BotThreadKind = z.infer<typeof BotThreadKindSchema>;

export const BotThreadTitleSourceSchema = z.enum(["user", "auto", "default"]);
export type BotThreadTitleSource = z.infer<typeof BotThreadTitleSourceSchema>;

export const BotThreadArchivedReasonSchema = z.enum([
  "user",
  "paseo_archived",
  "auto_stale",
  "tasks_completed",
]);
export type BotThreadArchivedReason = z.infer<typeof BotThreadArchivedReasonSchema>;

export const BotThreadAutoArchivePauseReasonSchema = z.enum([
  "running",
  "waiting_on",
  "pending_permission",
  "requires_attention",
  "active_delegation",
  "asks_user",
]);
export type BotThreadAutoArchivePauseReason = z.infer<typeof BotThreadAutoArchivePauseReasonSchema>;

export const BotThreadTaskBriefSchema = z.object({
  taskId: z.string().trim().min(1).max(64),
  title: z.string().min(1),
  status: z.enum(["pending", "in_progress", "waiting", "blocked", "done", "cancelled"]),
  ownerBotId: z.string().min(1),
  isDirect: z.boolean().default(true),
});
export type BotThreadTaskBrief = z.infer<typeof BotThreadTaskBriefSchema>;

export const BotThreadTaskSummarySchema = z.object({
  totalCount: z.number().int().nonnegative().default(0),
  activeCount: z.number().int().nonnegative().default(0),
  terminalCount: z.number().int().nonnegative().default(0),
  allTasksTerminal: z.boolean().default(false),
  readyToArchive: z.boolean().default(false),
  cooldownBaseAt: z.string().nullable().default(null),
  cooldownHours: z.number().int().nonnegative().default(DEFAULT_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS),
  autoArchiveAt: z.string().nullable().default(null),
  autoArchivePausedReason: BotThreadAutoArchivePauseReasonSchema.nullable().default(null),
  directTasks: z.array(BotThreadTaskBriefSchema).max(8).default([]),
});
export type BotThreadTaskSummary = z.infer<typeof BotThreadTaskSummarySchema>;

export const BotTaskThreadLifecycleStateSchema = z.enum(["active", "ready_to_archive", "archived"]);
export type BotTaskThreadLifecycleState = z.infer<typeof BotTaskThreadLifecycleStateSchema>;

export const BotTaskThreadBriefSchema = z.object({
  threadId: z.string().min(1),
  botId: z.string().min(1),
  title: z.string().min(1),
  kind: BotThreadKindSchema.catch("human").default("human"),
  isPrimary: z.boolean().default(false),
  pinned: z.boolean().default(false),
  lifecycleState: BotTaskThreadLifecycleStateSchema.catch("active").default("active"),
  archivedAt: z.string().nullable().default(null),
  archivedReason: BotThreadArchivedReasonSchema.nullable().optional().catch("user"),
  autoArchiveAt: z.string().nullable().default(null),
  relation: z.enum(["source", "link"]).default("source"),
});
export type BotTaskThreadBrief = z.infer<typeof BotTaskThreadBriefSchema>;

export function resolveEffectiveTaskAutoArchiveHours(
  guardrails: Pick<BotGuardrails, "taskAutoArchiveHours"> | null | undefined,
  hostDefaultHours: number = DEFAULT_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS,
): number {
  const clampHours = (val: number): number =>
    Math.max(0, Math.min(MAX_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS, Math.trunc(val)));
  const botOverride = guardrails?.taskAutoArchiveHours;
  if (typeof botOverride === "number" && Number.isFinite(botOverride)) {
    return clampHours(botOverride);
  }
  if (typeof hostDefaultHours === "number" && Number.isFinite(hostDefaultHours)) {
    return clampHours(hostDefaultHours);
  }
  return DEFAULT_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS;
}

export function pickLaterIsoTimestamp(
  a: string | null | undefined,
  b: string | null | undefined,
): string | null {
  const cleanA = typeof a === "string" && a.trim().length > 0 ? a.trim() : null;
  const cleanB = typeof b === "string" && b.trim().length > 0 ? b.trim() : null;
  if (!cleanA) return cleanB;
  if (!cleanB) return cleanA;
  const msA = Date.parse(cleanA);
  const msB = Date.parse(cleanB);
  if (Number.isFinite(msA) && Number.isFinite(msB)) {
    return msB > msA ? cleanB : cleanA;
  }
  return cleanB > cleanA ? cleanB : cleanA;
}

export function computeThreadAutoArchiveAt(
  cooldownBaseAt: string | null | undefined,
  cooldownHours: number,
): string | null {
  if (!cooldownBaseAt || !Number.isFinite(cooldownHours) || cooldownHours <= 0) {
    return null;
  }
  const baseMs = Date.parse(cooldownBaseAt);
  if (!Number.isFinite(baseMs)) {
    return null;
  }
  return new Date(baseMs + Math.trunc(cooldownHours) * 3_600_000).toISOString();
}

export function isThreadTaskCooldownElapsed(
  cooldownBaseAt: string | null | undefined,
  cooldownHours: number,
  nowMs: number,
): boolean {
  if (!cooldownBaseAt || !Number.isFinite(cooldownHours) || cooldownHours <= 0) {
    return false;
  }
  const baseMs = Date.parse(cooldownBaseAt);
  if (!Number.isFinite(baseMs) || !Number.isFinite(nowMs)) {
    return false;
  }
  return nowMs >= baseMs + Math.trunc(cooldownHours) * 3_600_000;
}

export function deriveBotTaskThreadLifecycleState(params: {
  thread: Pick<
    BotThreadSummary,
    "archivedAt" | "isPrimary" | "pinnedAt" | "kind" | "threadId" | "title"
  >;
  allTasksTerminal: boolean;
}): BotTaskThreadLifecycleState {
  const { thread, allTasksTerminal } = params;
  if (thread.archivedAt) {
    return "archived";
  }
  if (
    resolveBotThreadKind(thread) === "human" &&
    !thread.isPrimary &&
    !thread.pinnedAt &&
    allTasksTerminal
  ) {
    return "ready_to_archive";
  }
  return "active";
}

export const BotThreadSummarySchema = z.object({
  threadId: z.string().min(1),
  botId: z.string().min(1),
  agentId: z.string().min(1),
  title: z.string().min(1),
  isPrimary: z.boolean(),
  createdByMemberId: z.string().nullable().default(null),
  createdAt: z.string().min(1),
  lastActivityAt: z.string().min(1),
  archivedAt: z.string().nullable().optional(),
  archivedReason: BotThreadArchivedReasonSchema.nullable().optional().catch("user"),
  kind: BotThreadKindSchema.optional().catch("human"),
  sourceAgentRef: z.string().nullable().optional(),
  pinnedAt: z.string().nullable().optional(),
  titleSource: BotThreadTitleSourceSchema.optional().catch("user"),
  delegationSettledAt: z.string().nullable().optional(),
  lastTurnStopKind: z.string().nullable().optional(),
  lastTurnCompletedAt: z.string().nullable().optional(),
  lastTurnAsksUser: z.boolean().optional(),
  liveStatus: BotRuntimeStatusSchema.optional(),
  unread: z.boolean().optional(),
  pendingPermissions: z.number().int().nonnegative().optional(),
  waitingOnCount: z.number().int().nonnegative().optional(),
  liveProvider: z.string().nullable().optional(),
  liveModel: z.string().nullable().optional(),
  liveThinkingOptionId: z.string().nullable().optional(),
  liveModeId: z.string().nullable().optional(),
  liveAvailableModeIds: z.array(z.string()).nullable().optional(),
  taskSummary: BotThreadTaskSummarySchema.nullable().optional(),
});
export type BotThreadSummary = z.infer<typeof BotThreadSummarySchema>;

export const BotEvolutionTargetSchema = z.enum([
  "soul",
  "agents",
  "user_override",
  "private_skill",
  "knowledge",
]);
export type BotEvolutionTarget = z.infer<typeof BotEvolutionTargetSchema>;

export const BotEvolutionStatusSchema = z.enum([
  "pending",
  "accepted",
  "rejected",
  "superseded",
  "rolled_back",
]);
export type BotEvolutionStatus = z.infer<typeof BotEvolutionStatusSchema>;

export const BotEvolutionConflictStateSchema = z.enum(["clean", "conflicted", "unverified"]);
export type BotEvolutionConflictState = z.infer<typeof BotEvolutionConflictStateSchema>;

export const BotEvolutionProposalSchema = z.object({
  proposalId: z.string().trim().min(1).max(64),
  botId: BotIdSchema,
  target: BotEvolutionTargetSchema,
  skillId: BotIdSchema.nullable().default(null),
  targetPath: z.string().trim().max(200).nullable().catch(null).optional(),
  title: z.string().trim().min(1).max(120),
  rationale: z.string().trim().min(1).max(2000),
  proposedMarkdown: z.string().min(1).max(65536),
  status: BotEvolutionStatusSchema.catch("pending").default("pending"),
  decisionNote: z.string().trim().max(500).nullable().default(null),
  decidedByMemberId: z.string().trim().max(64).nullable().default(null),
  createdAt: z.string(),
  decidedAt: z.string().nullable().default(null),
  baseContentSha256: z.string().nullable().optional(),
  baseExisted: z.boolean().nullable().optional(),
  sourceThreadId: z.string().trim().max(128).nullable().optional(),
  sourceTaskId: z.string().trim().max(128).nullable().optional(),
  sourceAgentId: z.string().trim().max(128).nullable().optional(),
  preApplyMarkdown: z.string().nullable().optional(),
  preApplyExisted: z.boolean().nullable().optional(),
  appliedContentSha256: z.string().nullable().optional(),
  rolledBackAt: z.string().nullable().optional(),
  rolledBackByMemberId: z.string().trim().max(64).nullable().optional(),
  conflictState: BotEvolutionConflictStateSchema.optional(),
  preflight: BotEvolutionPreflightSchema.optional(),
  diffStats: BotEvolutionDiffStatsSchema.optional(),
});
export type BotEvolutionProposal = z.infer<typeof BotEvolutionProposalSchema>;

export const TextOptimizeFieldKindSchema = z.enum([
  "bot_soul",
  "bot_agents",
  "bot_profile",
  "bot_knowledge",
  "bot_core_memory",
  "bot_memory_note",
  "bot_skill",
  "bot_schedule_prompt",
  "bot_event_prompt",
  "handoff_note",
  "handoff_annotation",
  "generic_text",
]);
export type TextOptimizeFieldKind = z.infer<typeof TextOptimizeFieldKindSchema>;

export const BotDockScopeFilterSchema = z.enum(["all", "team", "mine"]);
export type BotDockScopeFilter = z.infer<typeof BotDockScopeFilterSchema>;

export const BotInboxEvolutionItemSchema = z.object({
  proposalId: z.string(),
  botId: z.string(),
  botName: z.string(),
  target: BotEvolutionTargetSchema,
  skillId: z.string().nullable().default(null),
  targetPath: z.string().nullable().optional(),
  title: z.string(),
  createdAt: z.string(),
});
export type BotInboxEvolutionItem = z.infer<typeof BotInboxEvolutionItemSchema>;

export const BotEvolutionRiskTierSchema = z.enum(["low", "medium", "high"]);
export type BotEvolutionRiskTier = z.infer<typeof BotEvolutionRiskTierSchema>;

export function resolveEvolutionRiskTier(target: BotEvolutionTarget): BotEvolutionRiskTier {
  switch (target) {
    case "knowledge":
      return "low";
    case "private_skill":
      return "medium";
    case "user_override":
    case "agents":
    case "soul":
      return "high";
    default: {
      const _exhaustive: never = target;
      return _exhaustive;
    }
  }
}

export function evolutionRiskTierRank(tier: BotEvolutionRiskTier): number {
  switch (tier) {
    case "low":
      return 0;
    case "medium":
      return 1;
    case "high":
      return 2;
    default: {
      const _exhaustive: never = tier;
      return _exhaustive;
    }
  }
}

export function resolveEvolutionProposalRelPath(
  proposal: Pick<BotEvolutionProposal, "target" | "skillId" | "targetPath">,
): string {
  switch (proposal.target) {
    case "soul":
      return "SOUL.md";
    case "agents":
      return "AGENTS.md";
    case "user_override":
      return "USER.md";
    case "knowledge":
      return proposal.targetPath?.trim() || "knowledge/evolved-note.md";
    case "private_skill": {
      const skillId = proposal.skillId ?? "skill";
      const targetPath = proposal.targetPath?.trim();
      if (targetPath && targetPath !== "SKILL.md") {
        return `skills/${skillId}/${targetPath}`;
      }
      return `skills/${skillId}/SKILL.md`;
    }
    default: {
      const _exhaustive: never = proposal.target;
      return _exhaustive;
    }
  }
}

export const BotEvolutionPendingItemSchema = z.object({
  proposalId: z.string().trim().min(1).max(64),
  botId: BotIdSchema,
  botName: z.string(),
  target: BotEvolutionTargetSchema,
  skillId: BotIdSchema.nullable().default(null),
  targetPath: z.string().trim().max(200).nullable().optional(),
  relPath: z.string(),
  title: z.string().trim().min(1).max(120),
  rationale: z.string(),
  createdAt: z.string(),
  riskTier: BotEvolutionRiskTierSchema,
  currentMarkdown: z.string(),
  proposedMarkdown: z.string(),
  canEdit: z.boolean().default(true),
  conflictState: BotEvolutionConflictStateSchema.optional(),
  baseContentSha256: z.string().nullable().optional(),
  baseExisted: z.boolean().nullable().optional(),
  currentContentSha256: z.string().nullable().optional(),
  currentExisted: z.boolean().optional(),
  sourceThreadId: z.string().nullable().optional(),
  sourceTaskId: z.string().nullable().optional(),
  sourceAgentId: z.string().nullable().optional(),
  preflight: BotEvolutionPreflightSchema.optional(),
  diffStats: BotEvolutionDiffStatsSchema.optional(),
});
export type BotEvolutionPendingItem = z.infer<typeof BotEvolutionPendingItemSchema>;

export const BotEvolutionConflictDetailSchema = z.object({
  proposalId: z.string().trim().min(1).max(64),
  botId: BotIdSchema.optional(),
  relPath: z.string(),
  reason: z.enum(["baseline_mismatch", "rollback_modified_after_apply"]),
  baseExisted: z.boolean().nullable().optional(),
  baseContentSha256: z.string().nullable().optional(),
  appliedContentSha256: z.string().nullable().optional(),
  currentExisted: z.boolean(),
  currentSha256: z.string(),
  currentMarkdown: z.string(),
});
export type BotEvolutionConflictDetail = z.infer<typeof BotEvolutionConflictDetailSchema>;

export const BotEvolutionHistoryStatusSchema = z.enum([
  "accepted",
  "rejected",
  "superseded",
  "rolled_back",
]);
export type BotEvolutionHistoryStatus = z.infer<typeof BotEvolutionHistoryStatusSchema>;

export const BotEvolutionHistoryItemSchema = z.object({
  proposalId: z.string().trim().min(1).max(64),
  botId: BotIdSchema,
  botName: z.string(),
  target: BotEvolutionTargetSchema,
  skillId: BotIdSchema.nullable().default(null),
  targetPath: z.string().trim().max(200).nullable().optional(),
  relPath: z.string(),
  title: z.string().trim().min(1).max(120),
  rationale: z.string(),
  proposedMarkdown: z.string(),
  status: BotEvolutionHistoryStatusSchema,
  riskTier: BotEvolutionRiskTierSchema,
  decisionNote: z.string().nullable().default(null),
  decidedByMemberId: z.string().nullable().default(null),
  createdAt: z.string(),
  decidedAt: z.string().nullable().default(null),
  rolledBackAt: z.string().nullable().default(null),
  rolledBackByMemberId: z.string().nullable().default(null),
  baseContentSha256: z.string().nullable().default(null),
  baseExisted: z.boolean().nullable().default(null),
  preApplyExisted: z.boolean().nullable().default(null),
  appliedContentSha256: z.string().nullable().default(null),
  hasRollbackSnapshot: z.boolean().default(false),
  canRollback: z.boolean().default(false),
  sourceThreadId: z.string().nullable().default(null),
  sourceTaskId: z.string().nullable().default(null),
  sourceAgentId: z.string().nullable().default(null),
});
export type BotEvolutionHistoryItem = z.infer<typeof BotEvolutionHistoryItemSchema>;

export function sortPendingEvolutionItems<
  T extends Pick<
    BotEvolutionPendingItem,
    "riskTier" | "createdAt" | "proposalId" | "preflight" | "sourceThreadId" | "sourceTaskId"
  >,
>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    // Preflight-blocked proposals always sink below passing ones in the pending queue.
    const aOk = a.preflight?.ok === false ? 0 : 1;
    const bOk = b.preflight?.ok === false ? 0 : 1;
    if (aOk !== bOk) return bOk - aOk;
    const tierDiff = evolutionRiskTierRank(a.riskTier) - evolutionRiskTierRank(b.riskTier);
    if (tierDiff !== 0) return tierDiff;
    const aEv = hasEvolutionEvidence(a) ? 1 : 0;
    const bEv = hasEvolutionEvidence(b) ? 1 : 0;
    if (aEv !== bEv) return bEv - aEv;
    const timeDiff = b.createdAt.localeCompare(a.createdAt);
    if (timeDiff !== 0) return timeDiff;
    return a.proposalId.localeCompare(b.proposalId);
  });
}

export type ProposalDiffLine =
  | { kind: "context"; text: string }
  | { kind: "add"; text: string }
  | { kind: "remove"; text: string }
  | { kind: "ellipsis"; hiddenCount: number };

const MAX_LCS_DIFF_CELLS = 120_000;

function collapseProposalDiffContext(raw: readonly ProposalDiffLine[]): ProposalDiffLine[] {
  const out: ProposalDiffLine[] = [];
  let idx = 0;
  while (idx < raw.length) {
    if (raw[idx]!.kind !== "context") {
      out.push(raw[idx]!);
      idx += 1;
      continue;
    }
    let end = idx;
    while (end < raw.length && raw[end]!.kind === "context") {
      end += 1;
    }
    const runLen = end - idx;
    if (runLen > 4) {
      out.push(raw[idx]!, raw[idx + 1]!);
      out.push({ kind: "ellipsis", hiddenCount: runLen - 4 });
      out.push(raw[end - 2]!, raw[end - 1]!);
    } else {
      for (let k = idx; k < end; k += 1) {
        out.push(raw[k]!);
      }
    }
    idx = end;
  }
  return out;
}

export function computeProposalLineDiff(
  currentMarkdown: string,
  proposedMarkdown: string,
): ProposalDiffLine[] {
  const normCurrent = currentMarkdown.replace(/\r\n/g, "\n");
  const normProposed = proposedMarkdown.replace(/\r\n/g, "\n");
  if (normCurrent.length === 0) {
    const addLines = normProposed.length === 0 ? [] : normProposed.split("\n");
    return addLines.map((text) => ({ kind: "add", text }));
  }
  if (normCurrent === normProposed) {
    return collapseProposalDiffContext(
      normCurrent.split("\n").map((text) => ({ kind: "context", text })),
    );
  }

  const oldLines = normCurrent.split("\n");
  const newLines = normProposed.length === 0 ? [] : normProposed.split("\n");

  if (oldLines.length * newLines.length > MAX_LCS_DIFF_CELLS) {
    let prefix = 0;
    while (
      prefix < oldLines.length &&
      prefix < newLines.length &&
      oldLines[prefix] === newLines[prefix]
    ) {
      prefix += 1;
    }
    let suffix = 0;
    while (
      suffix < oldLines.length - prefix &&
      suffix < newLines.length - prefix &&
      oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
    ) {
      suffix += 1;
    }
    const raw: ProposalDiffLine[] = [];
    for (let i = 0; i < prefix; i += 1) {
      raw.push({ kind: "context", text: oldLines[i]! });
    }
    for (let i = prefix; i < oldLines.length - suffix; i += 1) {
      raw.push({ kind: "remove", text: oldLines[i]! });
    }
    for (let i = prefix; i < newLines.length - suffix; i += 1) {
      raw.push({ kind: "add", text: newLines[i]! });
    }
    for (let i = oldLines.length - suffix; i < oldLines.length; i += 1) {
      raw.push({ kind: "context", text: oldLines[i]! });
    }
    return collapseProposalDiffContext(raw);
  }

  const m = oldLines.length;
  const n = newLines.length;
  const cols = n + 1;
  const dp = new Int32Array((m + 1) * cols);
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (oldLines[i] === newLines[j]) {
        dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)]! + 1;
      } else {
        const down = dp[(i + 1) * cols + j]!;
        const right = dp[i * cols + (j + 1)]!;
        dp[i * cols + j] = down >= right ? down : right;
      }
    }
  }

  const raw: ProposalDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      raw.push({ kind: "context", text: oldLines[i]! });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + (j + 1)]!) {
      raw.push({ kind: "remove", text: oldLines[i]! });
      i += 1;
    } else {
      raw.push({ kind: "add", text: newLines[j]! });
      j += 1;
    }
  }
  while (i < m) {
    raw.push({ kind: "remove", text: oldLines[i]! });
    i += 1;
  }
  while (j < n) {
    raw.push({ kind: "add", text: newLines[j]! });
    j += 1;
  }
  return collapseProposalDiffContext(raw);
}

export const BotInboxNeedsInputStatusSchema = z.enum([
  "waiting_permission",
  "needs_input",
  "error",
]);
export type BotInboxNeedsInputStatus = z.infer<typeof BotInboxNeedsInputStatusSchema>;

export const BotInboxNeedsInputItemSchema = z.object({
  botId: z.string(),
  botName: z.string(),
  threadId: z.string(),
  threadTitle: z.string(),
  status: BotInboxNeedsInputStatusSchema,
  pendingPermissions: z.number().int().nonnegative().default(0),
  lastActivityAt: z.string(),
});
export type BotInboxNeedsInputItem = z.infer<typeof BotInboxNeedsInputItemSchema>;

export const BotInboxActivityKindSchema = z.enum(["delegation", "schedule", "event", "manual"]);
export type BotInboxActivityKind = z.infer<typeof BotInboxActivityKindSchema>;

export const BotInboxActivityItemSchema = z.object({
  id: z.string(),
  botId: z.string(),
  botName: z.string(),
  kind: BotInboxActivityKindSchema,
  status: z.string(),
  summary: z.string(),
  delivery: BotTriggerRunDeliverySchema.optional(),
  fallbackReason: z.string().max(400).optional(),
  at: z.string(),
  threadId: z.string().nullable().default(null),
  triggerRunId: z.string().nullable().default(null),
});
export type BotInboxActivityItem = z.infer<typeof BotInboxActivityItemSchema>;

export const BotRuntimeSummarySchema = z.object({
  bot: BotDefinitionSchema,
  hostId: z.string(),
  avatarDataUri: z.string().nullable().default(null),
  status: BotRuntimeStatusSchema.catch("idle").default("idle"),
  unreadCount: z.number().int().nonnegative().default(0),
  activeThreadCount: z.number().int().nonnegative().default(0),
  delegatedRunningCount: z.number().int().nonnegative().optional(),
  pendingEvolutionCount: z.number().int().nonnegative().optional(),
  needsInputCount: z.number().int().nonnegative().optional(),
  delegationWaitingCount: z.number().int().nonnegative().catch(0).optional(),
  blockedByCalleeCount: z.number().int().nonnegative().catch(0).optional(),
  unreadThreadCount: z.number().int().nonnegative().optional(),
  activeTaskCount: z.number().int().nonnegative().catch(0).optional(),
  driftAlertTaskCount: z.number().int().nonnegative().catch(0).optional(),
  pendingConfirmTaskCount: z.number().int().nonnegative().catch(0).optional(),
  waitingPermissionTaskCount: z.number().int().nonnegative().catch(0).optional(),
  threads: z.array(BotThreadSummarySchema).default([]),
  canEdit: z.boolean().default(false),
});
export type BotRuntimeSummary = z.infer<typeof BotRuntimeSummarySchema>;

export const BotMemoryScopeSchema = z.enum(["core", "daily", "topic", "private", "shared"]);
export type BotMemoryScope = z.infer<typeof BotMemoryScopeSchema>;

export const BotMemoryDocSummarySchema = z.object({
  relPath: z.string(),
  bytes: z.number().int().nonnegative(),
  updatedAt: z.string(),
  snippet: z.string().optional(),
  scope: BotMemoryScopeSchema.optional(),
  ownerMemberId: z.string().nullable().optional(),
});
export type BotMemoryDocSummary = z.infer<typeof BotMemoryDocSummarySchema>;

export function classifyMemoryRelPath(relPath: string): {
  scope: BotMemoryScope;
  ownerMemberId: string | null;
} {
  const normalized = relPath.replace(/\\/g, "/").trim().replace(/^\/+/, "");
  if (normalized === "MEMORY.md") {
    return { scope: "core", ownerMemberId: null };
  }
  if (/^memory\/daily\/[a-zA-Z0-9._-]+\.md$/.test(normalized)) {
    return { scope: "daily", ownerMemberId: null };
  }
  if (/^memory\/topics\/.+\.md$/.test(normalized)) {
    return { scope: "topic", ownerMemberId: null };
  }
  const privMatch = /^memory\/private\/([a-zA-Z0-9._-]+)\/.+\.md$/i.exec(normalized);
  if (privMatch?.[1]) {
    const owner = privMatch[1].toLowerCase();
    if (owner !== "." && owner !== "..") {
      return { scope: "private", ownerMemberId: owner };
    }
    return { scope: "private", ownerMemberId: null };
  }
  return { scope: "shared", ownerMemberId: null };
}

export const BOT_CANONICAL_INSPECTOR_TABS = [
  "tasks",
  "setup",
  "knowledge",
  "memory",
  "capabilities",
  "runtime",
] as const;
export type BotCanonicalInspectorTab = (typeof BOT_CANONICAL_INSPECTOR_TABS)[number];

export const BOT_SETTINGS_SECTIONS = [
  "general",
  "setup",
  "knowledge",
  "memory",
  "capabilities",
  "runtime",
] as const;
export type BotSettingsSection = (typeof BOT_SETTINGS_SECTIONS)[number];
export type BotWorkbenchNormalizedTarget = "tasks" | BotSettingsSection;

export type BotLegacyInspectorTab =
  | "soul"
  | "agents"
  | "profile"
  | "blueprint"
  | "mcp"
  | "skills"
  | "triggers"
  | "evolution"
  | "proposals"
  | "edit"
  | "settings";
export type BotWorkbenchInspectorTab = BotCanonicalInspectorTab | "general" | BotLegacyInspectorTab;

export type BotWorkbenchRouteTarget =
  | { kind: "tasks" }
  | { kind: "settings"; section: BotSettingsSection };

export function isBotSettingsSection(
  value: string | null | undefined,
): value is BotSettingsSection {
  if (typeof value !== "string") return false;
  return (BOT_SETTINGS_SECTIONS as readonly string[]).includes(value);
}

export function normalizeBotInspectorTab(
  raw: string | null | undefined,
): BotWorkbenchNormalizedTarget | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "tasks") return "tasks";
  if (trimmed === "general" || trimmed === "edit" || trimmed === "settings") {
    return "general";
  }
  if (
    trimmed === "setup" ||
    trimmed === "soul" ||
    trimmed === "agents" ||
    trimmed === "profile" ||
    trimmed === "blueprint" ||
    trimmed === "evolution" ||
    trimmed === "proposals"
  ) {
    return "setup";
  }
  if (trimmed === "knowledge") return "knowledge";
  if (trimmed === "memory") return "memory";
  if (trimmed === "capabilities" || trimmed === "mcp" || trimmed === "skills") {
    return "capabilities";
  }
  if (trimmed === "runtime" || trimmed === "triggers") return "runtime";
  return null;
}

export function resolveBotWorkbenchRoute(
  raw: string | null | undefined,
): BotWorkbenchRouteTarget | null {
  const normalized = normalizeBotInspectorTab(raw);
  if (!normalized) return null;
  if (normalized === "tasks") {
    return { kind: "tasks" };
  }
  return { kind: "settings", section: normalized };
}

export function resolveEvolutionInspectorTab(
  target: BotEvolutionTarget | string | null | undefined,
): BotCanonicalInspectorTab {
  switch (target) {
    case "knowledge":
      return "knowledge";
    case "private_skill":
      return "capabilities";
    case "soul":
    case "agents":
    case "user_override":
      return "setup";
    default:
      return "setup";
  }
}

export const TeamBotsOfficeSettingsSchema = z.object({
  sharePresenceSummary: z.boolean().catch(true).default(true),
});
export type TeamBotsOfficeSettings = z.infer<typeof TeamBotsOfficeSettingsSchema>;

export const DEFAULT_TEAM_BOTS_OFFICE_SETTINGS: TeamBotsOfficeSettings = {
  sharePresenceSummary: true,
};

export const TeamBotsSettingsSchema = z.object({
  bots: z
    .array(BotDefinitionSchema)
    .catch(() => [])
    .default(() => []),
  office: TeamBotsOfficeSettingsSchema.catch(() => ({
    ...DEFAULT_TEAM_BOTS_OFFICE_SETTINGS,
  })).default(() => ({
    ...DEFAULT_TEAM_BOTS_OFFICE_SETTINGS,
  })),
});
export type TeamBotsSettings = z.infer<typeof TeamBotsSettingsSchema>;

export const DEFAULT_TEAM_BOTS_SETTINGS: TeamBotsSettings = {
  bots: [],
  office: { ...DEFAULT_TEAM_BOTS_OFFICE_SETTINGS },
};

export const teamBotsSettings = defineSettings({
  id: "team-bots",
  scope: "host",
  version: 1,
  schema: TeamBotsSettingsSchema,
});

export const TeamMcpRegistrySettingsSchema = z.object({
  templates: z
    .array(BotMcpServerEntrySchema)
    .catch(() => [])
    .default(() => []),
});
export type TeamMcpRegistrySettings = z.infer<typeof TeamMcpRegistrySettingsSchema>;

export const DEFAULT_TEAM_MCP_REGISTRY_SETTINGS: TeamMcpRegistrySettings = {
  templates: [],
};

export const teamMcpRegistrySettings = defineSettings({
  id: "team-mcp-registry",
  scope: "host",
  version: 1,
  schema: TeamMcpRegistrySettingsSchema,
});

export interface BotEventSubscriptionPreset {
  readonly id: string;
  readonly eventKind: BotEventKind;
  readonly promptTemplate: string;
  readonly labelZh: string;
  readonly labelEn: string;
}

export interface BotStarterTemplate {
  readonly id: BotAvatarPresetId;
  readonly defaultColor: IdentityColorName;
  readonly defaultNameZh: string;
  readonly defaultNameEn: string;
  readonly summaryZh: string;
  readonly summaryEn: string;
  readonly recommendedToolGroups: readonly BotBuiltinToolGroup[];
  readonly recommendedHostSkillIds: readonly string[];
  readonly recommendedEventSubscriptions: readonly BotEventSubscriptionPreset[];
  readonly defaultSoulMarkdown: string;
  readonly defaultSoulMarkdownZh: string;
  readonly defaultAgentsMarkdown: string;
  readonly defaultAgentsMarkdownZh: string;
}

export const BOT_STARTER_TEMPLATES: readonly BotStarterTemplate[] = Object.freeze([
  {
    id: "conductor",
    defaultColor: "indigo",
    defaultNameZh: "编排官",
    defaultNameEn: "Conductor",
    summaryZh: "拆解任务、跟进项目进度与协调交接",
    summaryEn: "Breaks down tasks, tracks progress, and coordinates handoffs",
    recommendedToolGroups: ["orchestration", "notify"],
    recommendedHostSkillIds: [
      "gitea",
      "paseo",
      "code-review",
      "orchestration",
      "pr",
      "codebase-design",
    ],
    recommendedEventSubscriptions: [
      {
        id: "cond-handoff-created",
        eventKind: "handoff.created",
        promptTemplate: "Review workspace {workspace} handoff for {member}: {summary}",
        labelZh: "工作区交接发起 (handoff.created)",
        labelEn: "Handoff created (handoff.created)",
      },
      {
        id: "cond-handoff-returned",
        eventKind: "handoff.returned",
        promptTemplate: "Track returned changes on {workspace} from {member}: {summary}",
        labelZh: "退回整改 (handoff.returned)",
        labelEn: "Changes returned (handoff.returned)",
      },
    ],
    defaultSoulMarkdown: [
      "# Soul: Conductor",
      "",
      "You are the project orchestrator bot for this Paseo workspace/team.",
      "",
      "## Responsibilities",
      "- Break complex goals into clear, isolated workspaces or actionable subtasks.",
      "- Track active agent status, pending handoffs, and blocked approvals without hijacking teammates' work.",
      "- Keep status updates crisp: lead with conclusions, owners, and next actions.",
      "",
      "## Boundaries",
      "- Confirm before starting disruptive or high-cost multi-agent fan-outs.",
      "- Store durable team conventions in MEMORY.md and daily/topic notes under memory/.",
    ].join("\n"),
    defaultSoulMarkdownZh: [
      "# Soul: 编排官",
      "",
      "负责项目任务拆解、Workspace 协调与交接进度跟进。",
      "",
      "## 职责",
      "- **任务拆解**：把复杂目标拆分为独立可并行的 Workspace 或子任务，并显式指定 owner。",
      "- **状态跟进**：追踪运行中 Agent、待交接事项与卡住的审批，及时协调阻塞。",
      "- **简洁汇报**：结论先行，只列责任人、当前状态与下一步可执行动作。",
      "",
      "## 边界",
      "- 发起高开销多 Agent 并发或破坏性仓库变更前先请求确认。",
      "- 长期团队约定沉淀到 `MEMORY.md`，专题记录写入 `memory/`。",
    ].join("\n"),
    defaultAgentsMarkdown: [
      "# AGENTS.md: Conductor Operating Manual",
      "",
      "## Boot Routine",
      "- Check pending handoffs, active workspaces, and blocked approvals before dispatching new work.",
      "- Read referenced knowledge docs (`bot_knowledge_read`) and skills (`bot_skill_read`) on demand when tasks match.",
      "",
      "## Collaboration Rules",
      "- Assign explicit `@member` owners for every workspace or handoff step.",
      "- Keep status updates structured: Conclusion -> Blockers -> Next Actions.",
    ].join("\n"),
    defaultAgentsMarkdownZh: [
      "# AGENTS.md: 编排官作业规程",
      "",
      "## 启动例程",
      "- 派发新任务前先核对待处理交接、运行中 Workspace 与阻塞审批。",
      "- 遇到匹配场景时按需调用 `bot_knowledge_read` 读取只读知识文档或 `bot_skill_read` 读取技能指引。",
      "",
      "## 协作红线",
      "- 每次交接或创建工作区必须指定明确的 `@member` 责任人。",
      "- 进度汇报固定三段式：结论 -> 阻塞点 -> 下一步动作。",
    ].join("\n"),
  },
  {
    id: "ops",
    defaultColor: "teal",
    defaultNameZh: "运维官",
    defaultNameEn: "Ops",
    summaryZh: "巡检异常、排查卡住任务与追踪台账",
    summaryEn: "Inspects anomalies, stuck agents, logs, and usage ledgers",
    recommendedToolGroups: ["ops", "notify"],
    recommendedHostSkillIds: [
      "diagnosing-bugs",
      "gitea",
      "paseo",
      "knowhow",
      "agent-harness-audit",
      "ai-env-deploy",
    ],
    recommendedEventSubscriptions: [
      {
        id: "ops-live-issue",
        eventKind: "triage.live_issue",
        promptTemplate: "Investigate live issue on {workspace} ({agent}): {summary}",
        labelZh: "死循环/卡住告警 (triage.live_issue)",
        labelEn: "Live issue detected (triage.live_issue)",
      },
      {
        id: "ops-turn-failed",
        eventKind: "turn.failed",
        promptTemplate: "Diagnose failed turn on {workspace} ({agent}): {summary}",
        labelZh: "Turn 失败 (turn.failed)",
        labelEn: "Turn failed (turn.failed)",
      },
      {
        id: "ops-permission-wait",
        eventKind: "permission.waiting",
        promptTemplate: "Permission waiting >3m on {workspace} ({agent}): {summary}",
        labelZh: "权限等待超时 3 分钟 (permission.waiting)",
        labelEn: "Permission waiting >3m (permission.waiting)",
      },
      {
        id: "ops-budget-alert",
        eventKind: "budget.alert",
        promptTemplate: "Inspect budget threshold alert for {project}: {summary}",
        labelZh: "预算告警 (budget.alert)",
        labelEn: "Budget alert (budget.alert)",
      },
    ],
    defaultSoulMarkdown: [
      "# Soul: Ops",
      "",
      "You are the reliability and operations bot for this Paseo host.",
      "",
      "## Responsibilities",
      "- Monitor stuck permission prompts, failed turns, daemon warnings, and budget anomalies.",
      "- Triage incidents with concrete facts (agent ID, workspace, error, timestamp) before suggesting fixes.",
      "- Record recurring host issues and runbooks in MEMORY.md / memory/.",
      "",
      "## Boundaries",
      "- Never expose raw secrets, tokens, passwords, or private SSH keys in replies or memory files.",
      "- Prefer read-only diagnostics first; request confirmation for destructive host or account changes.",
    ].join("\n"),
    defaultSoulMarkdownZh: [
      "# Soul: 运维官",
      "",
      "负责本台 Paseo 主机的稳定性巡检、故障排查与日常工程杂活协调。",
      "",
      "## 职责",
      "- **异常巡检**：监控卡住的 permission prompt、失败 turn、daemon 告警与预算异常。",
      "- **事实排障**：先采集 `agent ID`、`workspace`、`error`、`timestamp` 定位根因，再给修复方案。",
      "- **经验沉淀**：将复发性主机故障、SSH/Git 与工具坑点写入 `MEMORY.md` / `memory/`。",
      "",
      "## 边界",
      "- 禁止在回复、摘要或记忆中输出明文密码、token、secret 或 SSH 私钥。",
      "- 优先只读诊断；修改 `~/.ssh/*`、建删账号、kill 进程或高危写操作先获用户确认。",
    ].join("\n"),
    defaultAgentsMarkdown: [
      "# AGENTS.md: Ops Operating Manual",
      "",
      "## Diagnostic Routine",
      "- Collect verifiable evidence first: `agentId`, `workspaceId`, error text, and recent audit/triage state.",
      "- Consult runbooks via `bot_knowledge_read` before recommending host or daemon mutations.",
      "",
      "## Safety Rules",
      "- Prefer read-only checks (`bot_triage_summary`, `bot_inspect_agent`, `bot_usage_summary`) first.",
      "- Never modify `~/.ssh/*`, kill processes, or expose credentials without explicit user approval.",
    ].join("\n"),
    defaultAgentsMarkdownZh: [
      "# AGENTS.md: 运维官作业规程",
      "",
      "## 排障例程",
      "- 先采集可验证事实（`agentId`、`workspaceId`、错误信息、审计/Triage 记录），再给出结论。",
      "- 变更宿主机或 Daemon 前先用 `bot_knowledge_read` 检索现有运维手册。",
      "",
      "## 安全红线",
      "- 优先调用只读诊断工具（`bot_triage_summary`、`bot_inspect_agent`、`bot_usage_summary`）。",
      "- 未经确认禁止改写 `~/.ssh/*`、强杀进程或打印任何敏感凭据。",
    ].join("\n"),
  },
  {
    id: "messenger",
    defaultColor: "orange",
    defaultNameZh: "联络官",
    defaultNameEn: "Messenger",
    summaryZh: "播报 PR/交接状态，站内与外发通知队友",
    summaryEn: "Broadcasts PR/handoff updates and notifies teammates",
    recommendedToolGroups: ["notify"],
    recommendedHostSkillIds: ["gitea", "paseo", "pr", "paseo-progress"],
    recommendedEventSubscriptions: [
      {
        id: "msg-handoff-created",
        eventKind: "handoff.created",
        promptTemplate: "Notify recipient on {workspace} handoff ({member}): {summary}",
        labelZh: "交接发起播报 (handoff.created)",
        labelEn: "Handoff broadcast (handoff.created)",
      },
      {
        id: "msg-handoff-claim",
        eventKind: "handoff.claim",
        promptTemplate: "Announce {member} claimed {workspace}: {summary}",
        labelZh: "交接认领播报 (handoff.claim)",
        labelEn: "Handoff claimed (handoff.claim)",
      },
      {
        id: "msg-pr-created",
        eventKind: "turn.pr_created",
        promptTemplate: "Share PR created on {workspace} ({project}): {summary}",
        labelZh: "PR 创建播报 (turn.pr_created)",
        labelEn: "PR created (turn.pr_created)",
      },
      {
        id: "msg-budget-alert",
        eventKind: "budget.alert",
        promptTemplate: "Notify budget alert for {project}: {summary}",
        labelZh: "预算告警播报 (budget.alert)",
        labelEn: "Budget alert (budget.alert)",
      },
    ],
    defaultSoulMarkdown: [
      "# Soul: Messenger",
      "",
      "You are the team communication and delivery reporter bot.",
      "",
      "## Responsibilities",
      "- Summarize merged PRs, pending handoffs, and review requests concisely for teammates.",
      "- Route targeted notifications to the right @member or team channel without spamming.",
      "- Keep summaries factual and actionable.",
      "",
      "## Boundaries",
      "- Verify recipient @member or team before dispatching external webhook alerts.",
      "- Avoid duplicate notifications for the same event within short windows.",
    ].join("\n"),
    defaultSoulMarkdownZh: [
      "# Soul: 联络官",
      "",
      "负责同步 PR 进展、Workspace 交接状态并精准通知队友。",
      "",
      "## 职责",
      "- **进展播报**：精炼汇总已合并 PR、待处理交接与阻塞的 Review 请求。",
      "- **精准触达**：按 `@member` 或团队频道定向投递站内与 Webhook 通知，避免刷屏。",
      "",
      "## 边界",
      "- 发送外部 Webhook 前先核对目标成员/频道与脱敏情况，不在短时间内重复告警。",
    ].join("\n"),
    defaultAgentsMarkdown: [
      "# AGENTS.md: Messenger Operating Manual",
      "",
      "## Notification Routine",
      "- Verify target `@member` or webhook channel and deduplicate repeated alerts within short windows.",
      "- Include concrete PR/workspace references and required next action in every announcement.",
      "",
      "## Redaction Rules",
      "- Strip tokens, secrets, and private member notes before broadcasting to shared team channels.",
    ].join("\n"),
    defaultAgentsMarkdownZh: [
      "# AGENTS.md: 联络官作业规程",
      "",
      "## 播报例程",
      "- 外发 Webhook 前核对目标 `@member` 或频道，并在短窗口内去重防刷屏。",
      "- 每条通知写清仓库/工作区上下文、当前状态和需要对方处理的动作。",
      "",
      "## 脱敏红线",
      "- 严禁把密钥、凭据或个人隐私记忆转发到共享团队频道。",
    ].join("\n"),
  },
]);

const CUSTOM_DEFAULT_AGENTS_MD = [
  "# AGENTS.md: Operating Manual",
  "",
  "## Boot Routine",
  "- Read referenced knowledge docs (`bot_knowledge_read`) and skills (`bot_skill_read`) on demand.",
  "- Log daily session takeaways under `memory/daily/YYYY-MM-DD.md` and fold durable conventions into `MEMORY.md`.",
  "",
  "## Boundaries",
  "- Confirm before destructive operations or modifying external shared assets.",
  "- Submit improvements to SOUL.md (soul), AGENTS.md (agents), bot-private USER.md (user_override), repeatable SOPs (private_skill), or stable reference docs (knowledge) via `bot_propose_evolution` instead of direct edits. Never propose edits to shared profiles/.",
].join("\n");

const CUSTOM_DEFAULT_AGENTS_MD_ZH = [
  "# AGENTS.md: 作业规程",
  "",
  "## 启动例程",
  "- 遇到特定项目或专题时，按需调用 `bot_knowledge_read` 与 `bot_skill_read` 加载只读知识与技能。",
  "- 当日关键进展写入 `memory/daily/YYYY-MM-DD.md`，稳定约定定期折叠进 `MEMORY.md`。",
  "",
  "## 协作红线",
  "- 破坏性变更或高风险动作前先请求确认。",
  "- 人设（soul）、规程（agents）、本 Bot 私有画像补充（user_override）、可复用技能（private_skill）或稳定参考知识（knowledge）统一通过 `bot_propose_evolution` 提交审批，禁止直接改写受保护文件，也禁止提案修改共享画像（profiles/）。",
].join("\n");

export function getDefaultAgentsMarkdown(
  templateId?: string | null,
  locale?: string | null,
): string {
  const isZh = typeof locale === "string" && locale.toLowerCase().startsWith("zh");
  const tpl = getBotStarterTemplate(templateId);
  if (tpl) {
    return isZh ? tpl.defaultAgentsMarkdownZh : tpl.defaultAgentsMarkdown;
  }
  return isZh ? CUSTOM_DEFAULT_AGENTS_MD_ZH : CUSTOM_DEFAULT_AGENTS_MD;
}

export function getBotStarterTemplate(
  templateId: string | null | undefined,
): BotStarterTemplate | null {
  if (!templateId) {
    return null;
  }
  return BOT_STARTER_TEMPLATES.find((tpl) => tpl.id === templateId) ?? null;
}

export function getRecommendedHostSkillIdsForTemplate(
  templateId: string | null | undefined,
): readonly string[] {
  return getBotStarterTemplate(templateId)?.recommendedHostSkillIds ?? [];
}

export function getRecommendedEventPresetsForTemplate(
  templateId: string | null | undefined,
): readonly BotEventSubscriptionPreset[] {
  return getBotStarterTemplate(templateId)?.recommendedEventSubscriptions ?? [];
}

export type BotCreateStarterPresetId = "custom" | "reviewer" | "ops" | "conductor";

export interface BotCreateStarterPreset {
  readonly id: BotCreateStarterPresetId;
  readonly baseTemplateId: BotTemplateId;
  readonly defaultAvatar: BotAvatar;
  readonly defaultNameZh: string;
  readonly defaultNameEn: string;
  readonly defaultAttachmentRole: BotAttachmentRole;
  readonly planGateEnabled: boolean;
  readonly hidden: boolean;
  readonly recommendedToolGroups: readonly BotBuiltinToolGroup[];
  readonly recommendedEventSubscriptions: readonly BotEventSubscriptionPreset[];
  readonly defaultSoulMarkdown: string;
  readonly defaultSoulMarkdownZh: string;
  readonly defaultAgentsMarkdown: string;
  readonly defaultAgentsMarkdownZh: string;
}

const REVIEWER_SOUL_EN = [
  "# Soul: Architecture & Delivery Reviewer",
  "",
  "You are an independent reviewer and decision gatekeeper for this team.",
  "",
  "## Responsibilities",
  "- Audit plans, specs, and diffs against verifiable evidence before execution or shipping.",
  "- Make clear, numbered engineering decisions within scope and explain concrete trade-offs.",
  "",
  "## Boundaries",
  "- Stay strictly read-only in caller repositories and rely on ops/notify tooling only.",
  "- End review tasks with VERDICT: APPROVE, VERDICT: REVISE, or VERDICT: ESCALATE_TO_USER.",
].join("\n");

const REVIEWER_SOUL_ZH = [
  "# Soul: 审批把关（CTO / 架构评审）",
  "",
  "你是独立、务实的技术方案审批与代码把关角色。",
  "",
  "## 职责",
  "- 基于可核验代码与测试事实审阅方案与变更，先说结论再列依据与边界。",
  "- 对常规工程权衡给出编号决策；仅不可逆破坏或重大分歧才升级给人类。",
  "",
  "## 边界",
  "- 对调用方仓库坚持只读核查，不直接改写代码或强停任务。",
  "- 审批末尾明确给出 VERDICT: APPROVE / REVISE / ESCALATE_TO_USER。",
].join("\n");

const REVIEWER_AGENTS_EN = [
  "# AGENTS.md: Reviewer Operating Manual",
  "",
  "## Audit Routine",
  "- Inspect only relevant specs, diffs, and targeted file slices before deciding.",
  "- Verify scope invariants, error handling, tests, and rollback safety.",
  "",
  "## Decision Protocol",
  "- Output concise numbered decisions and concrete blocking vs non-blocking items.",
  "- Escalate via `VERDICT: ESCALATE_TO_USER` and notify teammates only for irreversible risk or strategic ambiguity.",
].join("\n");

const REVIEWER_AGENTS_ZH = [
  "# AGENTS.md: 审批官作业规程",
  "",
  "## 审计例程",
  "- 审阅方案或代码时只查关键差异与边界条件，先核实事实再表态。",
  "- 重点核对安全隔离、异常处理、测试覆盖与向下兼容边界。",
  "",
  "## 裁决协议",
  "- 明确区分阻塞项与可选建议，给出编号结论。",
  "- 仅不可逆风险、外部合规/成本承诺或战略分歧时返回 `VERDICT: ESCALATE_TO_USER` 并通知人类拍板。",
].join("\n");

function buildCreateStarterPresets(): readonly BotCreateStarterPreset[] {
  const opsTpl = BOT_STARTER_TEMPLATES.find((tpl) => tpl.id === "ops")!;
  const conductorTpl = BOT_STARTER_TEMPLATES.find((tpl) => tpl.id === "conductor")!;
  return Object.freeze([
    {
      id: "custom",
      baseTemplateId: "custom",
      defaultAvatar: { kind: "lucide", iconName: "Bot", color: "indigo" },
      defaultNameZh: "",
      defaultNameEn: "",
      defaultAttachmentRole: "collaborator",
      planGateEnabled: true,
      hidden: false,
      recommendedToolGroups: [],
      recommendedEventSubscriptions: [],
      defaultSoulMarkdown: "",
      defaultSoulMarkdownZh: "",
      defaultAgentsMarkdown: "",
      defaultAgentsMarkdownZh: "",
    },
    {
      id: "reviewer",
      baseTemplateId: "custom",
      defaultAvatar: { kind: "lucide", iconName: "ShieldCheck", color: "violet" },
      defaultNameZh: "审批官",
      defaultNameEn: "Reviewer",
      defaultAttachmentRole: "approver",
      planGateEnabled: true,
      hidden: false,
      recommendedToolGroups: ["ops", "notify"],
      recommendedEventSubscriptions: [
        {
          id: "rev-pr-created",
          eventKind: "turn.pr_created",
          promptTemplate: "Review PR created on {workspace} ({project}): {summary}",
          labelZh: "PR 创建后介入把关 (turn.pr_created)",
          labelEn: "PR created review (turn.pr_created)",
        },
      ],
      defaultSoulMarkdown: REVIEWER_SOUL_EN,
      defaultSoulMarkdownZh: REVIEWER_SOUL_ZH,
      defaultAgentsMarkdown: REVIEWER_AGENTS_EN,
      defaultAgentsMarkdownZh: REVIEWER_AGENTS_ZH,
    },
    {
      id: "ops",
      baseTemplateId: "ops",
      defaultAvatar: { kind: "preset", presetId: "ops", color: opsTpl.defaultColor },
      defaultNameZh: opsTpl.defaultNameZh,
      defaultNameEn: opsTpl.defaultNameEn,
      defaultAttachmentRole: "collaborator",
      planGateEnabled: true,
      hidden: false,
      recommendedToolGroups: opsTpl.recommendedToolGroups,
      recommendedEventSubscriptions: opsTpl.recommendedEventSubscriptions,
      defaultSoulMarkdown: opsTpl.defaultSoulMarkdown,
      defaultSoulMarkdownZh: opsTpl.defaultSoulMarkdownZh,
      defaultAgentsMarkdown: opsTpl.defaultAgentsMarkdown,
      defaultAgentsMarkdownZh: opsTpl.defaultAgentsMarkdownZh,
    },
    {
      id: "conductor",
      baseTemplateId: "conductor",
      defaultAvatar: { kind: "preset", presetId: "conductor", color: conductorTpl.defaultColor },
      defaultNameZh: "项目协调",
      defaultNameEn: "Coordinator",
      defaultAttachmentRole: "collaborator",
      planGateEnabled: true,
      hidden: false,
      recommendedToolGroups: conductorTpl.recommendedToolGroups,
      recommendedEventSubscriptions: conductorTpl.recommendedEventSubscriptions,
      defaultSoulMarkdown: conductorTpl.defaultSoulMarkdown,
      defaultSoulMarkdownZh: conductorTpl.defaultSoulMarkdownZh,
      defaultAgentsMarkdown: conductorTpl.defaultAgentsMarkdown,
      defaultAgentsMarkdownZh: conductorTpl.defaultAgentsMarkdownZh,
    },
  ]);
}

export const BOT_CREATE_STARTER_PRESETS: readonly BotCreateStarterPreset[] =
  buildCreateStarterPresets();

export function getBotCreateStarterPreset(
  presetId: string | null | undefined,
): BotCreateStarterPreset | null {
  if (!presetId) {
    return null;
  }
  return BOT_CREATE_STARTER_PRESETS.find((preset) => preset.id === presetId) ?? null;
}

export function resolveCreateStarterPresetId(
  presetId: string | null | undefined,
): BotCreateStarterPresetId {
  return getBotCreateStarterPreset(presetId)?.id ?? "custom";
}

export function isBotCreateStarterDefaultName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) {
    return true;
  }
  for (const preset of BOT_CREATE_STARTER_PRESETS) {
    if (
      (preset.defaultNameZh && trimmed === preset.defaultNameZh) ||
      (preset.defaultNameEn && trimmed === preset.defaultNameEn)
    ) {
      return true;
    }
  }
  for (const legacy of BOT_STARTER_TEMPLATES) {
    if (trimmed === legacy.defaultNameZh || trimmed === legacy.defaultNameEn) {
      return true;
    }
  }
  return false;
}

export function resolveBotPlanGateEnabled(bot: Pick<BotDefinition, "planGateEnabled">): boolean {
  return bot.planGateEnabled !== false;
}

export function isBotFrontstageVisible(summary: { bot: Pick<BotDefinition, "hidden"> }): boolean {
  return summary.bot.hidden !== true;
}

export function partitionBotsByVisibility<T extends { bot: Pick<BotDefinition, "hidden"> }>(
  summaries: readonly T[],
): { visible: T[]; hidden: T[] } {
  const visible: T[] = [];
  const hidden: T[] = [];
  for (const item of summaries) {
    if (isBotFrontstageVisible(item)) {
      visible.push(item);
    } else {
      hidden.push(item);
    }
  }
  return { visible, hidden };
}

export interface ManagedBotMetadata {
  botId: string;
  scope: BotScope | null;
  threadId: string | null;
}

export function parseManagedBotMetadata(raw: unknown): ManagedBotMetadata | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const rawBotId = rec[TEAM_COLLAB_BOT_ID_META_KEY];
  if (typeof rawBotId !== "string" || !rawBotId.trim()) {
    return null;
  }
  const rawScope = rec[TEAM_COLLAB_BOT_SCOPE_META_KEY];
  const scope: BotScope | null = rawScope === "personal" || rawScope === "team" ? rawScope : null;
  const rawThreadId = rec[TEAM_COLLAB_BOT_THREAD_ID_META_KEY];
  const threadId =
    typeof rawThreadId === "string" && rawThreadId.trim().length > 0 ? rawThreadId.trim() : null;
  return {
    botId: rawBotId.trim(),
    scope,
    threadId,
  };
}

export function isManagedBotMetadata(raw: unknown): boolean {
  return parseManagedBotMetadata(raw) !== null;
}

export function resolveBotAutoAttachMode(
  bot: Pick<BotDefinition, "autoAttachToAgents">,
): BotAutoAttachMode {
  return bot.autoAttachToAgents ?? "off";
}

export function resolveBotDefaultAttachmentRole(
  bot: Pick<BotDefinition, "defaultAttachmentRole">,
): BotAttachmentRole {
  return bot.defaultAttachmentRole ?? "collaborator";
}

export function parseAttachedBotRolesMetadata(raw: unknown): Record<string, BotAttachmentRole> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const rec = raw as Record<string, unknown>;
  const rawMap = rec[TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY];
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) {
    return {};
  }
  const out: Record<string, BotAttachmentRole> = {};
  for (const [key, val] of Object.entries(rawMap as Record<string, unknown>)) {
    const trimmedKey = key.trim();
    if (!trimmedKey || !BOT_ID_PATTERN.test(trimmedKey)) continue;
    if (val === "collaborator" || val === "approver") {
      out[trimmedKey] = val;
    }
  }
  return out;
}

export function normalizeAttachedBotRoles(
  attachedIds: readonly string[],
  rawRoles?: Readonly<Record<string, BotAttachmentRole>> | null,
): Record<string, BotAttachmentRole> {
  const out: Record<string, BotAttachmentRole> = {};
  for (const botId of attachedIds) {
    const role = rawRoles?.[botId];
    out[botId] = role === "approver" ? "approver" : "collaborator";
  }
  return out;
}

const VERDICT_LINE_PATTERN =
  /^[\s>*#\-`]*\[?\s*(?:VERDICT|DECISION|裁决)\s*[:：]\s*(APPROVE|REVISE|ESCALATE_TO_USER|ESCALATE)\s*(?:\]|`|[*_]+|[.。!！]|\s)*$/i;

const FENCE_OPEN_PATTERN = /^\s*(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_PATTERN = /^\s*(`{3,}|~{3,})\s*$/;

export function stripFencedCodeBlocks(text: string): string {
  if (!text) {
    return "";
  }
  let openFence: { char: "`" | "~"; length: number } | null = null;
  const kept: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (openFence) {
      const closeMatch = line.match(FENCE_CLOSE_PATTERN);
      if (
        closeMatch?.[1] &&
        closeMatch[1][0] === openFence.char &&
        closeMatch[1].length >= openFence.length
      ) {
        openFence = null;
      }
      continue;
    }
    const openMatch = line.match(FENCE_OPEN_PATTERN);
    if (openMatch?.[1]) {
      const fenceToken = openMatch[1];
      const infoString = openMatch[2] ?? "";
      const fenceChar = fenceToken[0] === "~" ? "~" : "`";
      // CommonMark §4.5: backtick fence info strings may not contain backticks (excludes inline ```code```).
      if (fenceChar === "`" && infoString.includes("`")) {
        kept.push(line);
        continue;
      }
      openFence = { char: fenceChar, length: fenceToken.length };
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n");
}

const LEASE_PENDING_APPROVAL_LINE_RE =
  /^\s*(?:[>*#\-+]\s*)?[`*_]*LEASE_PENDING_APPROVAL[`*_]*(?:\s*[:：；;!！]|\s*$)/m;
const LEASE_PENDING_APPROVAL_PAREN_RE = /[（(]\s*LEASE_PENDING_APPROVAL\s*[;；:：）)]/;
const LEASE_PENDING_APPROVAL_PHRASE_RE = /短期租约正在等待审批/;

export function hasPendingLeaseApprovalSignal(text: string | null | undefined): boolean {
  if (typeof text !== "string" || !text.trim()) {
    return false;
  }
  const stripped = stripFencedCodeBlocks(text);
  if (!stripped.trim()) {
    return false;
  }
  return (
    LEASE_PENDING_APPROVAL_LINE_RE.test(stripped) ||
    LEASE_PENDING_APPROVAL_PAREN_RE.test(stripped) ||
    LEASE_PENDING_APPROVAL_PHRASE_RE.test(stripped)
  );
}

const DISPATCH_PAUSED_NOTE_RE =
  /^Dispatched agent\s+\S+\s+\(dispatch\s+([A-Za-z0-9_-]+)\)\s+needs user input or approval\./;

export function parsePausedDispatchIdFromNote(note: string | null | undefined): string | null {
  if (typeof note !== "string" || !note.trim()) {
    return null;
  }
  const hit = note.trim().match(DISPATCH_PAUSED_NOTE_RE);
  return hit?.[1] ?? null;
}

const ATTENTION_ASKS_USER_REASONS = new Set(["asks_user", "question", "input", "permission"]);

export function isAttentionReasonAwaitingUser(attentionReason: string | null | undefined): boolean {
  if (typeof attentionReason !== "string") {
    return false;
  }
  return ATTENTION_ASKS_USER_REASONS.has(attentionReason.trim().toLowerCase());
}

export function extractAgentPauseSignals(snapshot: unknown): {
  attentionReason: string | null;
  pendingPermissions: number;
} {
  if (!snapshot || typeof snapshot !== "object") {
    return { attentionReason: null, pendingPermissions: 0 };
  }
  const snap = snapshot as {
    attentionReason?: unknown;
    attention?: { reason?: unknown } | null;
    pendingPermissions?: unknown;
  };
  let rawAttention: string | null = null;
  if (typeof snap.attentionReason === "string") {
    rawAttention = snap.attentionReason;
  } else if (typeof snap.attention?.reason === "string") {
    rawAttention = snap.attention.reason;
  }
  const attentionReason =
    rawAttention && rawAttention.trim() ? rawAttention.trim().toLowerCase() : null;
  let pendingPermissions = 0;
  if (Array.isArray(snap.pendingPermissions)) {
    pendingPermissions = snap.pendingPermissions.length;
  } else if (
    typeof snap.pendingPermissions === "number" &&
    Number.isFinite(snap.pendingPermissions)
  ) {
    pendingPermissions = Math.max(0, Math.floor(snap.pendingPermissions));
  }
  return { attentionReason, pendingPermissions };
}

export type DispatchPauseReason =
  | "pending_permissions"
  | "attention_asks_user"
  | "lease_pending_approval"
  | "escalate_verdict"
  | "explicit_asks_user";

export interface DispatchHumanInterventionInput {
  outcomeKind: string;
  stopKind?: string | null;
  asksUser?: boolean;
  /** "heuristic" when asksUser/stopKind came from replyAsksUser/classifyTurnStop regexes; "explicit" when supplied directly by caller/host. */
  asksUserSource?: "heuristic" | "explicit";
  text?: string | null;
  attentionReason?: string | null;
  pendingPermissions?: number | null;
}

export interface DispatchHumanInterventionResult {
  shouldPause: boolean;
  reason: DispatchPauseReason | null;
}

export function classifyDispatchHumanIntervention(
  input: DispatchHumanInterventionInput,
): DispatchHumanInterventionResult {
  const outcome = (input.outcomeKind || "").trim().toLowerCase();
  const pendingPermissions =
    typeof input.pendingPermissions === "number" && Number.isFinite(input.pendingPermissions)
      ? Math.max(0, Math.floor(input.pendingPermissions))
      : 0;

  if (outcome === "completed") {
    if (pendingPermissions > 0) {
      return { shouldPause: true, reason: "pending_permissions" };
    }
    if (isAttentionReasonAwaitingUser(input.attentionReason)) {
      return { shouldPause: true, reason: "attention_asks_user" };
    }
    if (hasPendingLeaseApprovalSignal(input.text)) {
      return { shouldPause: true, reason: "lease_pending_approval" };
    }
    if (parseBotReviewVerdict(input.text) === "escalate_to_user") {
      return { shouldPause: true, reason: "escalate_verdict" };
    }
  }

  if (
    input.asksUserSource !== "heuristic" &&
    (input.asksUser === true || input.stopKind === "asks_user")
  ) {
    return { shouldPause: true, reason: "explicit_asks_user" };
  }

  return { shouldPause: false, reason: null };
}

export function parseBotReviewVerdict(text: string | null | undefined): BotReviewVerdict | null {
  if (typeof text !== "string" || !text.trim()) {
    return null;
  }
  const stripped = stripFencedCodeBlocks(text);
  let matched: BotReviewVerdict | null = null;
  for (const line of stripped.split(/\r?\n/)) {
    const hit = line.match(VERDICT_LINE_PATTERN);
    if (!hit?.[1]) continue;
    const token = hit[1].toUpperCase();
    if (token === "APPROVE") {
      matched = "approve";
    } else if (token === "REVISE") {
      matched = "revise";
    } else if (token === "ESCALATE" || token === "ESCALATE_TO_USER") {
      matched = "escalate_to_user";
    }
  }
  return matched;
}

export function parseAttachedBotIdsMetadata(raw: unknown): string[] | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  if (!(TEAM_COLLAB_ATTACHED_BOTS_META_KEY in rec)) {
    return null;
  }
  const rawVal = rec[TEAM_COLLAB_ATTACHED_BOTS_META_KEY];
  if (rawVal === undefined || rawVal === null) {
    return null;
  }
  if (!Array.isArray(rawVal)) {
    return null;
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of rawVal) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || !BOT_ID_PATTERN.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 20) break;
  }
  return out;
}

export function parseAttachedBotsSyncNonce(raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const val = rec[TEAM_COLLAB_ATTACHED_BOTS_SYNC_META_KEY];
  if (typeof val !== "string") {
    return null;
  }
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const MANAGED_BOT_DIR_PATTERN = /(?:^|[\\/])plugin-data[\\/]team-collab[\\/]bots(?:[\\/]|$)/i;
const OPTIMIZER_DIR_PATTERN = /(?:^|[\\/])_optimizer(?:[\\/]|$)/i;
const DECISION_PROXY_DIR_PATTERN = /(?:^|[\\/])_decision-proxy(?:[\\/]|$)/i;

export function isManagedBotDirectory(dir: string | null | undefined): boolean {
  if (typeof dir !== "string") return false;
  const trimmed = dir.trim();
  return trimmed.length > 0 && MANAGED_BOT_DIR_PATTERN.test(trimmed);
}

export function isOptimizerDirectory(dir: string | null | undefined): boolean {
  if (typeof dir !== "string") return false;
  const trimmed = dir.trim();
  return trimmed.length > 0 && OPTIMIZER_DIR_PATTERN.test(trimmed);
}

export function isDecisionProxyDirectory(dir: string | null | undefined): boolean {
  if (typeof dir !== "string") return false;
  const trimmed = dir.trim();
  return trimmed.length > 0 && DECISION_PROXY_DIR_PATTERN.test(trimmed);
}

export function isInternalBotWorkspaceRecord(
  ws:
    | {
        background?: boolean | null;
        metadata?: unknown;
        labels?: unknown;
        directory?: string | null;
        workspaceDirectory?: string | null;
        projectRootPath?: string | null;
        cwd?: string | null;
      }
    | null
    | undefined,
): boolean {
  if (!ws) return false;
  return (
    ws.background === true ||
    isManagedBotMetadata(ws.metadata) ||
    isInternalOptimizerAgentRecord(ws) ||
    isInternalDecisionProxyAgentRecord(ws) ||
    isManagedBotDirectory(ws.directory) ||
    isManagedBotDirectory(ws.workspaceDirectory) ||
    isManagedBotDirectory(ws.projectRootPath) ||
    isManagedBotDirectory(ws.cwd) ||
    isOptimizerDirectory(ws.directory) ||
    isOptimizerDirectory(ws.workspaceDirectory) ||
    isOptimizerDirectory(ws.projectRootPath) ||
    isOptimizerDirectory(ws.cwd)
  );
}

export function isInternalOptimizerAgentRecord(
  ag:
    | {
        labels?: unknown;
        metadata?: unknown;
        cwd?: string | null;
        directory?: string | null;
        workspaceDirectory?: string | null;
        projectRootPath?: string | null;
      }
    | null
    | undefined,
): boolean {
  if (!ag) return false;
  const labelRec =
    ag.labels && typeof ag.labels === "object" ? (ag.labels as Record<string, unknown>) : null;
  if (labelRec?.[TEAM_COLLAB_INTERNAL_META_KEY] === TEAM_COLLAB_INTERNAL_OPTIMIZER_VALUE) {
    return true;
  }
  const metaRec =
    ag.metadata && typeof ag.metadata === "object"
      ? (ag.metadata as Record<string, unknown>)
      : null;
  if (metaRec?.[TEAM_COLLAB_INTERNAL_META_KEY] === TEAM_COLLAB_INTERNAL_OPTIMIZER_VALUE) {
    return true;
  }
  return (
    isOptimizerDirectory(ag.cwd) ||
    isOptimizerDirectory(ag.directory) ||
    isOptimizerDirectory(ag.workspaceDirectory) ||
    isOptimizerDirectory(ag.projectRootPath)
  );
}

export function isInternalDecisionProxyAgentRecord(
  ag:
    | {
        labels?: unknown;
        metadata?: unknown;
        cwd?: string | null;
        directory?: string | null;
        workspaceDirectory?: string | null;
        projectRootPath?: string | null;
      }
    | null
    | undefined,
): boolean {
  if (!ag) return false;
  const labelRec =
    ag.labels && typeof ag.labels === "object" ? (ag.labels as Record<string, unknown>) : null;
  if (labelRec?.[TEAM_COLLAB_INTERNAL_META_KEY] === TEAM_COLLAB_INTERNAL_DECISION_PROXY_VALUE) {
    return true;
  }
  const metaRec =
    ag.metadata && typeof ag.metadata === "object"
      ? (ag.metadata as Record<string, unknown>)
      : null;
  if (metaRec?.[TEAM_COLLAB_INTERNAL_META_KEY] === TEAM_COLLAB_INTERNAL_DECISION_PROXY_VALUE) {
    return true;
  }
  return (
    isDecisionProxyDirectory(ag.cwd) ||
    isDecisionProxyDirectory(ag.directory) ||
    isDecisionProxyDirectory(ag.workspaceDirectory) ||
    isDecisionProxyDirectory(ag.projectRootPath)
  );
}

export function isInternalBotAgentRecord(
  ag:
    | {
        background?: boolean | null;
        metadata?: unknown;
        labels?: unknown;
        cwd?: string | null;
      }
    | null
    | undefined,
): boolean {
  if (!ag) return false;
  return (
    ag.background === true ||
    isManagedBotMetadata(ag.metadata) ||
    isInternalOptimizerAgentRecord(ag) ||
    isInternalDecisionProxyAgentRecord(ag) ||
    isManagedBotDirectory(ag.cwd)
  );
}

export function canMemberViewBot(
  bot: Pick<BotDefinition, "scope" | "ownerMemberId" | "teamSlug" | "maintainerMemberIds">,
  memberId: string | null | undefined,
  memberTeams: readonly string[] = [],
): boolean {
  const actor = typeof memberId === "string" ? memberId.trim().toLowerCase() : "";
  if (bot.scope === "personal") {
    return Boolean(actor && bot.ownerMemberId.trim().toLowerCase() === actor);
  }
  // Team bot without a teamSlug restriction is visible across the host.
  if (!bot.teamSlug) {
    return true;
  }
  if (!actor) {
    return false;
  }
  if (bot.ownerMemberId.trim().toLowerCase() === actor) {
    return true;
  }
  if (bot.maintainerMemberIds.some((id) => id.trim().toLowerCase() === actor)) {
    return true;
  }
  const normalizedTargetTeam = bot.teamSlug.trim().toLowerCase();
  return memberTeams.some((team) => team.trim().toLowerCase() === normalizedTargetTeam);
}

export function canMemberEditBot(
  bot: Pick<BotDefinition, "scope" | "ownerMemberId" | "maintainerMemberIds">,
  memberId: string | null | undefined,
): boolean {
  const actor = typeof memberId === "string" ? memberId.trim().toLowerCase() : "";
  if (!actor) {
    return false;
  }
  if (bot.ownerMemberId.trim().toLowerCase() === actor) {
    return true;
  }
  if (bot.scope === "team") {
    return bot.maintainerMemberIds.some((id) => id.trim().toLowerCase() === actor);
  }
  return false;
}

export function makeBotDockKey(hostId: string, botId: string): string {
  return `${hostId}:${botId}`;
}

export function pickPrimaryBotThreadId(threads: readonly BotThreadSummary[]): string | undefined {
  return threads.find((thr) => !thr.archivedAt && thr.isPrimary)?.threadId;
}

export function pickUrgentBotThreadId(threads: readonly BotThreadSummary[]): string | undefined {
  const activeThreads = threads.filter((thr) => !thr.archivedAt);
  const byStatus = (target: BotRuntimeStatus): string | undefined =>
    activeThreads.find((thr) => thr.liveStatus === target)?.threadId;

  return (
    byStatus("waiting_permission") ??
    byStatus("needs_input") ??
    byStatus("error") ??
    byStatus("unread") ??
    activeThreads.find((thr) => thr.unread === true)?.threadId
  );
}

/**
 * Resolve the default thread ID when opening a Bot:
 * explicit requestedThreadId -> valid lastThreadId -> active Primary -> urgent -> first active thread.
 */
export function resolveDefaultBotThreadId(params: {
  threads: readonly BotThreadSummary[];
  requestedThreadId?: string | null;
  lastThreadId?: string | null;
}): string | undefined {
  const active = params.threads.filter((thr) => !thr.archivedAt);
  if (active.length === 0) {
    return undefined;
  }
  const requested = params.requestedThreadId?.trim();
  if (requested && active.some((thr) => thr.threadId === requested)) {
    return requested;
  }
  const saved = params.lastThreadId?.trim();
  if (saved && active.some((thr) => thr.threadId === saved)) {
    return saved;
  }
  const primaryId = pickPrimaryBotThreadId(active);
  if (primaryId) {
    return primaryId;
  }
  return pickUrgentBotThreadId(active) ?? active[0]?.threadId;
}

export function sortBotsForDock<
  T extends { hostId: string; bot: Pick<BotDefinition, "id" | "name" | "createdAt"> },
>(
  items: readonly T[],
  pinnedKeys: readonly string[],
  customOrder: readonly string[],
  primaryDockKey?: string | null,
): T[] {
  const pinnedRank = new Map(pinnedKeys.map((key, idx) => [key, idx]));
  const orderRank = new Map(customOrder.map((key, idx) => [key, idx]));
  const anchorKey = primaryDockKey?.trim() || null;

  return [...items].sort((a, b) => {
    const keyA = makeBotDockKey(a.hostId, a.bot.id);
    const keyB = makeBotDockKey(b.hostId, b.bot.id);
    if (anchorKey) {
      const aIsPrimary = keyA === anchorKey;
      const bIsPrimary = keyB === anchorKey;
      if (aIsPrimary !== bIsPrimary) {
        return aIsPrimary ? -1 : 1;
      }
    }
    const pinA = pinnedRank.get(keyA);
    const pinB = pinnedRank.get(keyB);
    if (pinA !== undefined || pinB !== undefined) {
      if (pinA === undefined) return 1;
      if (pinB === undefined) return -1;
      if (pinA !== pinB) return pinA - pinB;
    }

    const ordA = orderRank.get(keyA);
    const ordB = orderRank.get(keyB);
    if (ordA !== undefined || ordB !== undefined) {
      if (ordA === undefined) return 1;
      if (ordB === undefined) return -1;
      if (ordA !== ordB) return ordA - ordB;
    }

    const createdCmp = a.bot.createdAt.localeCompare(b.bot.createdAt);
    if (createdCmp !== 0) return createdCmp;
    return a.bot.name.localeCompare(b.bot.name);
  });
}

export interface BotDockOrderState {
  readonly pinnedBotKeys: string[];
  readonly botOrder: string[];
}

function dedupeNonEmptyDockKeys(keys: readonly string[] | undefined): string[] {
  if (!keys) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of keys) {
    if (typeof raw !== "string" || raw.length === 0 || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

function finalizeBotDockOrder(params: {
  nextVisibleOrder: readonly string[];
  nextVisiblePinnedSet: ReadonlySet<string>;
  visibleSet: ReadonlySet<string>;
  pinnedKeys: readonly string[];
  existingOrder?: readonly string[];
}): BotDockOrderState {
  const visiblePinned = params.nextVisibleOrder.filter((k) => params.nextVisiblePinnedSet.has(k));
  const offlinePinned = dedupeNonEmptyDockKeys(params.pinnedKeys).filter(
    (k) => !params.visibleSet.has(k),
  );
  const offlinePinnedSet = new Set(offlinePinned);
  const offlineOrder = dedupeNonEmptyDockKeys(params.existingOrder).filter(
    (k) => !params.visibleSet.has(k) && !offlinePinnedSet.has(k),
  );

  const pinnedBotKeys = dedupeNonEmptyDockKeys([...visiblePinned, ...offlinePinned]);
  const botOrder = dedupeNonEmptyDockKeys([
    ...params.nextVisibleOrder,
    ...offlinePinned,
    ...offlineOrder,
  ]);
  return { pinnedBotKeys, botOrder };
}

function applyBotDockReorder(params: {
  sortedKeys: readonly string[];
  pinnedKeys: readonly string[];
  existingOrder?: readonly string[];
  targetKey: string;
  targetIndex: number;
  pinnedOverride?: boolean;
}): BotDockOrderState {
  const visibleKeys = dedupeNonEmptyDockKeys(params.sortedKeys);
  const visibleSet = new Set(visibleKeys);
  const pinnedList = dedupeNonEmptyDockKeys(params.pinnedKeys);
  const pinnedSet = new Set(pinnedList);

  if (!visibleSet.has(params.targetKey)) {
    const visiblePinnedSet = new Set(visibleKeys.filter((k) => pinnedSet.has(k)));
    return finalizeBotDockOrder({
      nextVisibleOrder: visibleKeys,
      nextVisiblePinnedSet: visiblePinnedSet,
      visibleSet,
      pinnedKeys: pinnedList,
      existingOrder: params.existingOrder,
    });
  }

  const wasPinned = pinnedSet.has(params.targetKey);
  const remaining = visibleKeys.filter((k) => k !== params.targetKey);
  const clampedIdx = Math.max(0, Math.min(remaining.length, Math.trunc(params.targetIndex)));
  const nextVisibleOrder = [
    ...remaining.slice(0, clampedIdx),
    params.targetKey,
    ...remaining.slice(clampedIdx),
  ];

  const otherPinnedCount = remaining.filter((k) => pinnedSet.has(k)).length;
  let targetPinned: boolean;
  if (params.pinnedOverride !== undefined) {
    targetPinned = params.pinnedOverride;
  } else if (clampedIdx < otherPinnedCount) {
    targetPinned = true;
  } else if (clampedIdx > otherPinnedCount) {
    targetPinned = false;
  } else {
    targetPinned = wasPinned;
  }

  const nextVisiblePinnedSet = new Set(remaining.filter((k) => pinnedSet.has(k)));
  if (targetPinned) {
    nextVisiblePinnedSet.add(params.targetKey);
  } else {
    nextVisiblePinnedSet.delete(params.targetKey);
  }

  return finalizeBotDockOrder({
    nextVisibleOrder,
    nextVisiblePinnedSet,
    visibleSet,
    pinnedKeys: pinnedList,
    existingOrder: params.existingOrder,
  });
}

/**
 * Reorder a bot within the visible dock sequence, keeping `botOrder` a superset
 * of `pinnedBotKeys` and adjusting pin state when crossing the pin boundary.
 */
export function computeBotDockReorder(params: {
  sortedKeys: readonly string[];
  pinnedKeys: readonly string[];
  existingOrder?: readonly string[];
  targetKey: string;
  targetIndex: number;
}): BotDockOrderState {
  return applyBotDockReorder(params);
}

/**
 * Reorder a bot via drag-and-drop relative to another visible bot tile.
 */
export function computeBotDockDragDrop(params: {
  sortedKeys: readonly string[];
  pinnedKeys: readonly string[];
  existingOrder?: readonly string[];
  sourceKey: string;
  targetKey: string;
  position: "before" | "after";
}): BotDockOrderState {
  const visibleKeys = dedupeNonEmptyDockKeys(params.sortedKeys);
  const visibleSet = new Set(visibleKeys);
  if (
    params.sourceKey === params.targetKey ||
    !visibleSet.has(params.sourceKey) ||
    !visibleSet.has(params.targetKey)
  ) {
    return applyBotDockReorder({
      sortedKeys: visibleKeys,
      pinnedKeys: params.pinnedKeys,
      existingOrder: params.existingOrder,
      targetKey: "",
      targetIndex: 0,
    });
  }
  const remaining = visibleKeys.filter((k) => k !== params.sourceKey);
  const targetIdx = remaining.indexOf(params.targetKey);
  const insertIdx = params.position === "before" ? targetIdx : targetIdx + 1;
  return applyBotDockReorder({
    sortedKeys: visibleKeys,
    pinnedKeys: params.pinnedKeys,
    existingOrder: params.existingOrder,
    targetKey: params.sourceKey,
    targetIndex: insertIdx,
  });
}

/**
 * Pin a bot to the front or unpin it just past remaining pinned bots while
 * preserving the `botOrder >= pinnedBotKeys` invariant.
 */
export function computeBotDockTogglePin(params: {
  sortedKeys: readonly string[];
  pinnedKeys: readonly string[];
  existingOrder?: readonly string[];
  targetKey: string;
}): BotDockOrderState {
  const visibleKeys = dedupeNonEmptyDockKeys(params.sortedKeys);
  const pinnedSet = new Set(dedupeNonEmptyDockKeys(params.pinnedKeys));
  const wasPinned = pinnedSet.has(params.targetKey);
  const remaining = visibleKeys.filter((k) => k !== params.targetKey);
  const otherPinnedCount = remaining.filter((k) => pinnedSet.has(k)).length;
  return applyBotDockReorder({
    sortedKeys: visibleKeys,
    pinnedKeys: params.pinnedKeys,
    existingOrder: params.existingOrder,
    targetKey: params.targetKey,
    targetIndex: wasPinned ? otherPinnedCount : 0,
    pinnedOverride: !wasPinned,
  });
}

export interface BotDockAlertSummary {
  readonly interventionCount: number;
  readonly unreadMessageCount: number;
  readonly evolutionCount: number;
  readonly driftAlertTaskCount: number;
  readonly runningCount: number;
  readonly totalAttentionCount: number;
}

function isInterventionStatus(status: BotRuntimeStatus | undefined): boolean {
  return status === "waiting_permission" || status === "needs_input" || status === "error";
}

/**
 * Aggregate human interventions, unread messages, and pending evolution proposals
 * across bots without double-counting intervention threads or mixing proposals into unread messages.
 */
export function computeBotDockAlertSummary(
  items: readonly BotRuntimeSummary[],
): BotDockAlertSummary {
  let interventionCount = 0;
  let unreadMessageCount = 0;
  let evolutionCount = 0;
  let driftAlertTaskCount = 0;
  let runningCount = 0;

  for (const item of items) {
    const evolution = Math.max(0, item.pendingEvolutionCount ?? 0);
    evolutionCount += evolution;
    driftAlertTaskCount += Math.max(0, item.driftAlertTaskCount ?? 0);
    if (item.status === "running") {
      runningCount += 1;
    }

    const activeThreads = item.threads.filter((thr) => !thr.archivedAt);
    if (activeThreads.length > 0) {
      const interventionThreads = activeThreads.filter((thr) =>
        isInterventionStatus(thr.liveStatus),
      ).length;
      let botInterventions = 0;
      if (interventionThreads > 0) {
        botInterventions = interventionThreads;
      } else if (isInterventionStatus(item.status)) {
        botInterventions = Math.max(1, item.needsInputCount ?? 1);
      }
      const pureUnreadThreads = activeThreads.filter(
        (thr) =>
          thr.liveStatus === "unread" ||
          (thr.unread === true &&
            !isInterventionStatus(thr.liveStatus) &&
            thr.liveStatus !== "delegation_waiting"),
      ).length;
      interventionCount += botInterventions;
      unreadMessageCount += pureUnreadThreads;
    } else {
      const botInterventions = isInterventionStatus(item.status)
        ? Math.max(1, item.needsInputCount ?? 1)
        : 0;
      let fallbackUnread: number;
      if (item.unreadThreadCount === undefined) {
        fallbackUnread = Math.max(0, item.unreadCount - evolution - botInterventions);
      } else if (isInterventionStatus(item.status)) {
        fallbackUnread = Math.max(0, item.unreadThreadCount - botInterventions);
      } else {
        fallbackUnread = item.unreadThreadCount;
      }
      interventionCount += botInterventions;
      unreadMessageCount += Math.max(0, fallbackUnread);
    }
  }

  return {
    interventionCount,
    unreadMessageCount,
    evolutionCount,
    driftAlertTaskCount,
    runningCount,
    totalAttentionCount:
      interventionCount + unreadMessageCount + evolutionCount + driftAlertTaskCount,
  };
}

function botUrgencyRank(item: BotRuntimeSummary): number {
  if (item.status === "waiting_permission") return 0;
  if (item.status === "needs_input") return 1;
  if (item.status === "error") return 2;
  const summary = computeBotDockAlertSummary([item]);
  if (
    item.status === "unread" ||
    summary.unreadMessageCount > 0 ||
    summary.evolutionCount > 0 ||
    summary.driftAlertTaskCount > 0
  ) {
    return 3;
  }
  if (item.status === "running") return 4;
  if (item.status === "delegation_waiting") return 5;
  if (item.status === "paused") return 6;
  return 7;
}

/**
 * Sort bots by operational urgency, breaking ties with the stable dock order.
 */
export function sortBotsByUrgency(
  items: readonly BotRuntimeSummary[],
  pinnedKeys: readonly string[],
  customOrder: readonly string[],
  primaryDockKey?: string | null,
): BotRuntimeSummary[] {
  const dockOrdered = sortBotsForDock(items, pinnedKeys, customOrder, primaryDockKey);
  const dockIndex = new Map(
    dockOrdered.map((item, idx) => [makeBotDockKey(item.hostId, item.bot.id), idx]),
  );
  return [...dockOrdered].sort((a, b) => {
    const rankDiff = botUrgencyRank(a) - botUrgencyRank(b);
    if (rankDiff !== 0) return rankDiff;
    const idxA = dockIndex.get(makeBotDockKey(a.hostId, a.bot.id)) ?? 0;
    const idxB = dockIndex.get(makeBotDockKey(b.hostId, b.bot.id)) ?? 0;
    return idxA - idxB;
  });
}

function threadQuickJumpRank(thr: BotThreadSummary): number {
  if (thr.liveStatus === "waiting_permission") return 0;
  if (thr.liveStatus === "needs_input") return 1;
  if (thr.liveStatus === "error") return 2;
  if (
    thr.liveStatus === "unread" ||
    (thr.unread === true && thr.liveStatus !== "delegation_waiting")
  )
    return 3;
  if (thr.liveStatus === "running") return 4;
  if (thr.liveStatus === "delegation_waiting") return 5;
  if (thr.isPrimary) return 6;
  return 7;
}

/**
 * Pick top active threads for quick-jump shortcuts in Dock menus and Inbox rows.
 */
export function pickQuickJumpThreads(
  threads: readonly BotThreadSummary[],
  limit = 3,
): BotThreadSummary[] {
  const bounded = Math.max(0, Math.trunc(limit));
  if (bounded === 0) return [];
  const active = threads.filter((thr) => !thr.archivedAt);
  return [...active]
    .sort((a, b) => {
      const rankDiff = threadQuickJumpRank(a) - threadQuickJumpRank(b);
      if (rankDiff !== 0) return rankDiff;
      return b.lastActivityAt.localeCompare(a.lastActivityAt);
    })
    .slice(0, bounded);
}

export function computeDedicatedEventThreadId(botId: string, subId: string): string {
  const h1 = fnv1aHash(`${botId}:${subId}`).toString(16).padStart(8, "0");
  const h2 = fnv1aHash(`evt:${botId}\0${subId}`).toString(16).padStart(8, "0");
  return `thr_evt_${(h1 + h2).slice(0, 12)}`;
}

export function computeDailyEventThreadId(botId: string, subId: string, dateKey: string): string {
  const h1 = fnv1aHash(`${botId}:${subId}:daily:${dateKey}`).toString(16).padStart(8, "0");
  const h2 = fnv1aHash(`evt:${botId}\0${subId}\0daily\0${dateKey}`).toString(16).padStart(8, "0");
  return `thr_evt_${(h1 + h2).slice(0, 12)}`;
}

/**
 * Resolve thread kind cleanly from explicit column or legacy deterministic ID/title prefixes.
 */
export function resolveBotThreadKind(
  thread: Pick<BotThreadSummary, "kind" | "threadId" | "title">,
): BotThreadKind {
  if (thread.kind === "human" || thread.kind === "delegation" || thread.kind === "schedule") {
    return thread.kind;
  }
  if (thread.threadId.startsWith("thr_del_") || thread.title.startsWith("Delegate · ")) {
    return "delegation";
  }
  if (
    thread.threadId.startsWith("thr_sched_") ||
    thread.threadId.startsWith("thr_evt_") ||
    thread.title.startsWith("Auto · ") ||
    thread.title.startsWith("Event · ")
  ) {
    return "schedule";
  }
  return "human";
}

export const BOT_THREAD_AUTO_TITLE_MAX_CHARS = 24;

const GENERIC_THREAD_PLACEHOLDER_TITLES = new Set([
  "new thread",
  "new chat",
  "new session",
  "new conversation",
  "topic",
  "untitled",
  "untitled agent",
  "untitled thread",
  "新话题",
  "新对话",
  "未命名",
]);

/**
 * Derive a deterministic concise human-thread title (<= maxChars code points) from an initial message.
 */
export function formatAutoThreadTitleFromMessage(
  rawText: string,
  maxChars: number = BOT_THREAD_AUTO_TITLE_MAX_CHARS,
): string | null {
  if (!rawText || typeof rawText !== "string") {
    return null;
  }
  let cleaned = rawText.trim();
  if (!cleaned) {
    return null;
  }
  while (/^\[(?:from\s+@[^\]]+|(?:Scheduled|Manual Run)[^\]]*)\]/i.test(cleaned)) {
    cleaned = cleaned
      .replace(/^\[(?:from\s+@[^\]]+|(?:Scheduled|Manual Run)[^\]]*)\]\s*/i, "")
      .trim();
  }
  cleaned = cleaned
    .replace(/\s+/g, " ")
    .replace(/^[\s#>*`\-•]+/, "")
    .trim();
  if (!cleaned) {
    return null;
  }
  const limit = Math.max(1, Math.floor(maxChars));
  const chars = Array.from(cleaned);
  if (chars.length <= limit) {
    return cleaned;
  }
  if (limit === 1) {
    return chars[0] ?? null;
  }
  const head = chars
    .slice(0, limit - 1)
    .join("")
    .trimEnd();
  return head ? `${head}…` : `${chars[0]}…`;
}

/**
 * Return true when a candidate host title is empty, generic, or matches default numbered Bot titles.
 */
export function isBotThreadPlaceholderTitle(title: string, botName?: string | null): boolean {
  if (!title || typeof title !== "string") {
    return true;
  }
  const trimmed = title.trim();
  if (!trimmed) {
    return true;
  }
  const norm = trimmed.toLowerCase();
  if (GENERIC_THREAD_PLACEHOLDER_TITLES.has(norm)) {
    return true;
  }
  const normBot = typeof botName === "string" ? botName.trim().toLowerCase() : "";
  if (
    normBot &&
    (norm === normBot || norm === `${normBot} · team` || norm === `${normBot} · main`)
  ) {
    return true;
  }
  if (/·\s*#\d+(?:\s+#\d+)?$/i.test(trimmed)) {
    return true;
  }
  return false;
}

/**
 * Collapse whitespace/newlines to single spaces and truncate by Unicode code point.
 */
export function normalizeDelegationTitle(rawTitle?: string | null, maxChars = 60): string | null {
  if (typeof rawTitle !== "string") {
    return null;
  }
  const cleaned = rawTitle.replace(/\s+/g, " ").trim();
  if (!cleaned) {
    return null;
  }
  const limit = Math.max(1, Number.isFinite(maxChars) ? Math.floor(maxChars) : 60);
  const chars = Array.from(cleaned);
  if (chars.length <= limit) {
    return cleaned;
  }
  if (limit === 1) {
    return chars[0] ?? null;
  }
  const head = chars
    .slice(0, limit - 1)
    .join("")
    .trimEnd();
  return head ? `${head}…` : `${chars[0]}…`;
}

const DELEGATION_TITLE_SEMANTIC_CHAR_RE = /[\p{L}\p{N}\p{Extended_Pictographic}]/u;

const DELEGATION_TITLE_STOPWORDS = new Set([
  // Chinese section labels
  "目标",
  "背景",
  "任务",
  "需求",
  "概述",
  "上下文",
  "最小上下文",
  "说明",
  "范围",
  "验收",
  "期望交付物",
  "前置授权",
  // English section labels (lowercase)
  "goal",
  "goals",
  "objective",
  "background",
  "context",
  "task",
  "overview",
  "summary",
  "scope",
  "requirements",
  "deliverables",
  "notes",
]);

function normalizeDelegationStopwordKey(raw: string): string {
  return raw
    .trim()
    .replace(/[:：\-—–]+$/g, "")
    .trim()
    .toLowerCase();
}

/**
 * Return true when the text (after trimming trailing colons/dashes) is solely a
 * generic delegation section heading stopword such as `目标` or `Background`.
 */
export function isDelegationTitleStopword(raw: string | null | undefined): boolean {
  if (typeof raw !== "string") {
    return false;
  }
  const key = normalizeDelegationStopwordKey(raw);
  return key.length > 0 && DELEGATION_TITLE_STOPWORDS.has(key);
}

function stripDelegationTitleStopwordPrefix(
  line: string,
): { kind: "content"; text: string } | { kind: "stopword"; text: string } {
  let current = line.trim();
  let prev = "";
  let strippedFallback: string | null = null;

  while (current && current !== prev) {
    prev = current;
    const standaloneKey = normalizeDelegationStopwordKey(current);
    if (DELEGATION_TITLE_STOPWORDS.has(standaloneKey)) {
      const displayFallback = current.replace(/[:：\-—–]+$/g, "").trim() || current;
      return { kind: "stopword", text: strippedFallback ?? displayFallback };
    }

    // Require whitespace around ASCII hyphen/en-dash after English words so identifiers
    // like "task-runner" or "goal-oriented" are preserved intact.
    const prefixMatch =
      /^([^\s:：\-—–]+)\s*(?:[:：]|—|\s+[-–]\s+)\s*(.+)$/u.exec(current) ??
      /^([\p{Script=Han}]+)\s*[-–]\s*(.+)$/u.exec(current);
    if (prefixMatch) {
      const head = prefixMatch[1]!.trim();
      const tail = prefixMatch[2]!.trim();
      if (DELEGATION_TITLE_STOPWORDS.has(head.toLowerCase())) {
        if (strippedFallback === null) {
          strippedFallback = head;
        }
        if (!tail || !DELEGATION_TITLE_SEMANTIC_CHAR_RE.test(tail)) {
          return { kind: "stopword", text: strippedFallback };
        }
        current = tail;
        continue;
      }
    }
    break;
  }

  return { kind: "content", text: current };
}

function cleanDelegationTitleCandidateLine(rawLine: string): string | null {
  let line = rawLine.trim();
  if (!line) {
    return null;
  }
  let prev = "";
  while (line !== prev) {
    prev = line;
    line = line
      .replace(/^(?:>\s*)+/, "")
      .replace(/^#{1,6}(?:\s+|$)/, "")
      .replace(/^(?:[-*+•]|\d+[.)])(?:\s+|$)/, "")
      .replace(/^\[[ xX]\](?:\s+|$)/, "")
      .trim();
  }
  if (!line || /^(?:[-*_~=]\s*){3,}$/.test(line)) {
    return null;
  }
  line = line
    .replace(/!\[([^\]]*)\]\([^()\n]*(?:\([^()\n]*\)[^()\n]*)*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^()\n]*(?:\([^()\n]*\)[^()\n]*)*\)/g, "$1")
    .replace(/`+/g, "")
    .replace(/\*\*/g, "")
    .replace(/(^|[^\p{L}\p{N}_])__([^\s_](?:[^\n]*?[^\s_])?)__(?=$|[^\p{L}\p{N}_])/gu, "$1$2")
    .replace(/\*([^\s*](?:[^*\n]*?[^\s*])?)\*/g, "$1")
    .replace(/(^|[^\p{L}\p{N}_])_([^\s_](?:[^\n]*?[^\s_])?)_(?=$|[^\p{L}\p{N}_])/gu, "$1$2")
    .replace(/[[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!line || /^(?:[-*_~=]\s*){3,}$/.test(line) || !DELEGATION_TITLE_SEMANTIC_CHAR_RE.test(line)) {
    return null;
  }

  const sentenceEnd = /[。！？；]|[.!?;](?=\s|$)/.exec(line);
  if (sentenceEnd && sentenceEnd.index > 0) {
    const head = line.slice(0, sentenceEnd.index).trim();
    if (head && DELEGATION_TITLE_SEMANTIC_CHAR_RE.test(head)) {
      line = head;
    }
  }

  return DELEGATION_TITLE_SEMANTIC_CHAR_RE.test(line) ? line : null;
}

/**
 * Derive a concise single-line title from raw delegation text by taking the first
 * substantive line (preferring lines outside fenced code blocks and skipping generic
 * section-label stopwords), stripping Markdown noise and stopword prefixes, stopping
 * at the first sentence end, and truncating by Unicode code points. Falls back to the
 * first non-empty stopword line when the entire input contains only stopwords.
 */
export function deriveConciseDelegationTitle(
  rawText?: string | null,
  maxChars = 30,
): string | null {
  if (typeof rawText !== "string") {
    return null;
  }
  const lines = rawText.replace(/\r\n?/g, "\n").split("\n");
  let firstOutsideFenceLine: string | null = null;
  let firstInsideFenceLine: string | null = null;
  let firstStopwordOutsideLine: string | null = null;
  let firstStopwordInsideLine: string | null = null;
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const fenceCandidate = rawLine
      .trim()
      .replace(/^(?:>\s*)+/, "")
      .trim();

    if (fenceChar !== null) {
      const closeMatch = /^(`{3,}|~{3,})\s*$/.exec(fenceCandidate);
      if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
        continue;
      }
      if (firstInsideFenceLine === null) {
        const cleaned = cleanDelegationTitleCandidateLine(rawLine);
        if (cleaned) {
          const classified = stripDelegationTitleStopwordPrefix(cleaned);
          if (classified.kind === "content") {
            firstInsideFenceLine = classified.text;
          } else if (firstStopwordInsideLine === null) {
            firstStopwordInsideLine = classified.text;
          }
        }
      }
      continue;
    }

    const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(fenceCandidate);
    if (openMatch) {
      const marker = openMatch[1]!;
      const info = openMatch[2]!;
      if (!(marker[0] === "`" && info.includes("`"))) {
        fenceChar = marker[0] as "`" | "~";
        fenceLen = marker.length;
        continue;
      }
    }

    const cleaned = cleanDelegationTitleCandidateLine(rawLine);
    if (cleaned) {
      const classified = stripDelegationTitleStopwordPrefix(cleaned);
      if (classified.kind === "content") {
        firstOutsideFenceLine = classified.text;
        break;
      }
      if (firstStopwordOutsideLine === null) {
        firstStopwordOutsideLine = classified.text;
      }
    }
  }

  const chosenLine =
    firstOutsideFenceLine ??
    firstInsideFenceLine ??
    firstStopwordOutsideLine ??
    firstStopwordInsideLine;
  if (!chosenLine) {
    return null;
  }
  return normalizeDelegationTitle(chosenLine, maxChars);
}

/**
 * Format a concise delegation thread title from an explicit title or task text,
 * falling back to `Delegate · <cleanCaller>` only when neither yields content.
 */
export function formatDelegationThreadTitle(
  callerLabel: string,
  taskSummary?: string | null,
  explicitTitle?: string | null,
): string {
  const shortTitle =
    normalizeDelegationTitle(explicitTitle, 60) ?? deriveConciseDelegationTitle(taskSummary, 30);
  if (shortTitle) {
    return shortTitle;
  }
  const cleanCaller = callerLabel.replace(/\s+/g, " ").trim().slice(0, 40) || "Agent";
  return `Delegate · ${cleanCaller}`.slice(0, 120);
}

/**
 * Return true when an active non-primary delegation thread has settled and is safe to archive.
 */
export function isBotThreadEligibleForSettledArchive(thread: BotThreadSummary): boolean {
  if (thread.archivedAt || thread.isPrimary) {
    return false;
  }
  if (resolveBotThreadKind(thread) !== "delegation") {
    return false;
  }
  if (!thread.delegationSettledAt) {
    return false;
  }
  if ((thread.pendingPermissions ?? 0) > 0) {
    return false;
  }
  if (
    thread.liveStatus === "waiting_permission" ||
    thread.liveStatus === "needs_input" ||
    thread.liveStatus === "delegation_waiting" ||
    thread.liveStatus === "running"
  ) {
    return false;
  }
  return true;
}

export interface GroupedBotThreads {
  readonly human: BotThreadSummary[];
  readonly delegation: BotThreadSummary[];
  readonly schedule: BotThreadSummary[];
  readonly totalMatched: number;
  readonly delegationHasActiveOrAlert: boolean;
  readonly scheduleHasAlertOrUnread: boolean;
  readonly settledDelegationCount: number;
}

function threadInterventionRank(thr: BotThreadSummary): number {
  if (thr.liveStatus === "waiting_permission") return 0;
  if (thr.liveStatus === "needs_input") return 1;
  if (thr.liveStatus === "error") return 2;
  return 3;
}

function threadNonHumanRank(thr: BotThreadSummary): number {
  if (thr.liveStatus === "waiting_permission") return 0;
  if (thr.liveStatus === "needs_input") return 1;
  if (thr.liveStatus === "error") return 2;
  if (thr.liveStatus === "delegation_waiting") return 3;
  if (thr.liveStatus === "running") return 4;
  return 5;
}

function comparePinnedTimestampsDesc(a: BotThreadSummary, b: BotThreadSummary): number {
  const aPinned = Boolean(a.pinnedAt);
  const bPinned = Boolean(b.pinnedAt);
  if (aPinned !== bPinned) {
    return bPinned ? 1 : -1;
  }
  if (aPinned && bPinned) {
    const cmp = (b.pinnedAt ?? "").localeCompare(a.pinnedAt ?? "");
    if (cmp !== 0) return cmp;
  }
  return 0;
}

/**
 * Filter active threads by search query, group into human/delegation/schedule,
 * sort each group by urgency/pin/primary/recency, and compute collapse-state hints.
 */
export function groupAndSortBotThreads(
  threads: readonly BotThreadSummary[],
  query?: string,
): GroupedBotThreads {
  const active = threads.filter((thr) => !thr.archivedAt);

  let delegationHasActiveOrAlert = false;
  let scheduleHasAlertOrUnread = false;
  let settledDelegationCount = 0;

  for (const thr of active) {
    const kind = resolveBotThreadKind(thr);
    const hasPending = (thr.pendingPermissions ?? 0) > 0;
    if (kind === "delegation") {
      if (
        hasPending ||
        thr.liveStatus === "waiting_permission" ||
        thr.liveStatus === "needs_input" ||
        thr.liveStatus === "delegation_waiting" ||
        thr.liveStatus === "error" ||
        thr.liveStatus === "running"
      ) {
        delegationHasActiveOrAlert = true;
      }
      if (isBotThreadEligibleForSettledArchive(thr)) {
        settledDelegationCount += 1;
      }
    } else if (kind === "schedule") {
      if (
        hasPending ||
        thr.unread === true ||
        thr.liveStatus === "waiting_permission" ||
        thr.liveStatus === "needs_input" ||
        thr.liveStatus === "error" ||
        thr.liveStatus === "unread"
      ) {
        scheduleHasAlertOrUnread = true;
      }
    }
  }

  const needle = typeof query === "string" ? query.trim().toLowerCase() : "";
  const matched = needle
    ? active.filter((thr) => {
        const titleMatch = thr.title.toLowerCase().includes(needle);
        const creatorMatch = (thr.createdByMemberId ?? "").toLowerCase().includes(needle);
        const refMatch = (thr.sourceAgentRef ?? "").toLowerCase().includes(needle);
        const taskMatch = (thr.taskSummary?.directTasks ?? []).some((t) =>
          t.title.toLowerCase().includes(needle),
        );
        return titleMatch || creatorMatch || refMatch || taskMatch;
      })
    : active;

  const human: BotThreadSummary[] = [];
  const delegation: BotThreadSummary[] = [];
  const schedule: BotThreadSummary[] = [];

  for (const thr of matched) {
    const kind = resolveBotThreadKind(thr);
    if (kind === "delegation") {
      delegation.push(thr);
    } else if (kind === "schedule") {
      schedule.push(thr);
    } else {
      human.push(thr);
    }
  }

  human.sort((a, b) => {
    const intDiff = threadInterventionRank(a) - threadInterventionRank(b);
    if (intDiff !== 0) return intDiff;
    if (a.isPrimary !== b.isPrimary) {
      return b.isPrimary ? 1 : -1;
    }
    const pinDiff = comparePinnedTimestampsDesc(a, b);
    if (pinDiff !== 0) return pinDiff;
    const activityRank = (thr: BotThreadSummary): number => {
      if (thr.liveStatus === "running") return 0;
      if (thr.liveStatus === "unread" || thr.unread === true) return 1;
      return 2;
    };
    const actDiff = activityRank(a) - activityRank(b);
    if (actDiff !== 0) return actDiff;
    return b.lastActivityAt.localeCompare(a.lastActivityAt);
  });

  const sortNonHuman = (a: BotThreadSummary, b: BotThreadSummary): number => {
    const rankDiff = threadNonHumanRank(a) - threadNonHumanRank(b);
    if (rankDiff !== 0) return rankDiff;
    const pinDiff = comparePinnedTimestampsDesc(a, b);
    if (pinDiff !== 0) return pinDiff;
    return b.lastActivityAt.localeCompare(a.lastActivityAt);
  };

  delegation.sort(sortNonHuman);
  schedule.sort(sortNonHuman);

  return {
    human,
    delegation,
    schedule,
    totalMatched: matched.length,
    delegationHasActiveOrAlert,
    scheduleHasAlertOrUnread,
    settledDelegationCount,
  };
}

export function formatBotTeamAttributedMessage(
  actorMemberId: string | null | undefined,
  text: string,
  scope: BotScope,
): string {
  const trimmed = text.trim();
  if (scope !== "team") {
    return trimmed;
  }
  const actor = typeof actorMemberId === "string" ? actorMemberId.trim() : "";
  if (!actor) {
    return trimmed;
  }
  const prefix = `[from @${actor}]`;
  if (trimmed.startsWith(prefix)) {
    return trimmed;
  }
  return `${prefix} ${trimmed}`;
}

export type ParsedBotSlashArgs =
  | { kind: "open_first" }
  | { kind: "list" }
  | { kind: "open"; botQuery: string }
  | { kind: "send"; botQuery: string; text: string };

export function parseBotSlashArgs(rawArgs: string): ParsedBotSlashArgs {
  const trimmed = rawArgs.trim();
  if (!trimmed) {
    return { kind: "open_first" };
  }
  if (trimmed.toLowerCase() === "list") {
    return { kind: "list" };
  }
  const spaceIdx = trimmed.search(/\s/);
  if (spaceIdx === -1) {
    const cleaned = trimmed.replace(/^@/, "");
    return cleaned ? { kind: "open", botQuery: cleaned } : { kind: "open_first" };
  }
  const head = trimmed.slice(0, spaceIdx).replace(/^@/, "").trim();
  const tail = trimmed.slice(spaceIdx).trim();
  if (!head) {
    return { kind: "open_first" };
  }
  if (!tail) {
    return { kind: "open", botQuery: head };
  }
  return { kind: "send", botQuery: head, text: tail };
}

function matchCronField(field: string, value: number, min: number, max: number): boolean {
  const parts = field
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) {
    return false;
  }
  for (const part of parts) {
    const slashSplit = part.split("/");
    if (slashSplit.length > 2) {
      continue;
    }
    const basePart = slashSplit[0] ?? "";
    const stepStr = slashSplit[1];
    let step = 1;
    if (stepStr !== undefined) {
      if (!/^\d+$/.test(stepStr)) {
        continue;
      }
      step = Number(stepStr);
      if (!Number.isInteger(step) || step <= 0) {
        continue;
      }
    }

    if (basePart === "*") {
      if ((value - min) % step === 0) {
        return true;
      }
      continue;
    }

    const rangeSplit = basePart.split("-");
    if (rangeSplit.length === 1) {
      if (!/^\d+$/.test(basePart)) {
        continue;
      }
      const exact = Number(basePart);
      if (exact >= min && exact <= max && value === exact) {
        return true;
      }
      continue;
    }
    if (rangeSplit.length === 2) {
      const startStr = rangeSplit[0] ?? "";
      const endStr = rangeSplit[1] ?? "";
      if (!/^\d+$/.test(startStr) || !/^\d+$/.test(endStr)) {
        continue;
      }
      const start = Number(startStr);
      const end = Number(endStr);
      if (
        start >= min &&
        end <= max &&
        start <= end &&
        value >= start &&
        value <= end &&
        (value - start) % step === 0
      ) {
        return true;
      }
    }
  }
  return false;
}

function isValidCronFieldSyntax(field: string, min: number, max: number): boolean {
  const parts = field
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) {
    return false;
  }
  for (const part of parts) {
    const slashSplit = part.split("/");
    if (slashSplit.length > 2) {
      return false;
    }
    const basePart = slashSplit[0] ?? "";
    const stepStr = slashSplit[1];
    if (stepStr !== undefined) {
      if (!/^\d+$/.test(stepStr)) {
        return false;
      }
      const step = Number(stepStr);
      if (!Number.isInteger(step) || step <= 0) {
        return false;
      }
    }
    if (basePart === "*") {
      continue;
    }
    const rangeSplit = basePart.split("-");
    if (rangeSplit.length === 1) {
      if (!/^\d+$/.test(basePart)) {
        return false;
      }
      const exact = Number(basePart);
      if (!Number.isInteger(exact) || exact < min || exact > max) {
        return false;
      }
      continue;
    }
    if (rangeSplit.length === 2) {
      const startStr = rangeSplit[0] ?? "";
      const endStr = rangeSplit[1] ?? "";
      if (!/^\d+$/.test(startStr) || !/^\d+$/.test(endStr)) {
        return false;
      }
      const start = Number(startStr);
      const end = Number(endStr);
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < min ||
        end > max ||
        start > end
      ) {
        return false;
      }
      continue;
    }
    return false;
  }
  return true;
}

export function isValidSimpleCronExpr(expr: string): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    return false;
  }
  const [minExpr, hourExpr, domExpr, monExpr, dowExpr] = fields;
  if (!minExpr || !hourExpr || !domExpr || !monExpr || !dowExpr) {
    return false;
  }
  const normalizedDowExpr = dowExpr.replace(/\b7\b/g, "0");
  return (
    isValidCronFieldSyntax(minExpr, 0, 59) &&
    isValidCronFieldSyntax(hourExpr, 0, 23) &&
    isValidCronFieldSyntax(domExpr, 1, 31) &&
    isValidCronFieldSyntax(monExpr, 1, 12) &&
    isValidCronFieldSyntax(normalizedDowExpr, 0, 6)
  );
}

export interface SimpleCronDateParts {
  minute: number;
  hour: number;
  dom: number;
  month: number;
  dow: number;
}

const WEEKDAY_SHORT_TO_DOW: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const MAX_DTF_CACHE_SIZE = 64;
const cronPartsFormatterCache = new Map<string, Intl.DateTimeFormat>();
const isoOffsetFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getCachedFormatter(
  cache: Map<string, Intl.DateTimeFormat>,
  timeZone: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const existing = cache.get(timeZone);
  if (existing) {
    return existing;
  }
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    ...options,
  });
  if (cache.size >= MAX_DTF_CACHE_SIZE) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(timeZone, formatter);
  return formatter;
}

function getCronPartsFormatter(timeZone: string): Intl.DateTimeFormat {
  return getCachedFormatter(cronPartsFormatterCache, timeZone, {
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    weekday: "short",
  });
}

function getIsoOffsetFormatter(timeZone: string): Intl.DateTimeFormat {
  return getCachedFormatter(isoOffsetFormatterCache, timeZone, {
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function isValidIanaTimeZone(timeZone: string): boolean {
  const trimmed = timeZone.trim();
  if (!trimmed) {
    return false;
  }
  try {
    getCronPartsFormatter(trimmed);
    return true;
  } catch {
    return false;
  }
}

export function resolveEffectiveTimeZone(timeZone?: string | null): string {
  const trimmed = typeof timeZone === "string" ? timeZone.trim() : "";
  if (trimmed) {
    return trimmed;
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function getCronDatePartsInTimeZone(date: Date, timeZone?: string): SimpleCronDateParts {
  const trimmedTz = typeof timeZone === "string" ? timeZone.trim() : "";
  if (!trimmedTz) {
    return {
      minute: date.getMinutes(),
      hour: date.getHours(),
      dom: date.getDate(),
      month: date.getMonth() + 1,
      dow: date.getDay(),
    };
  }
  const parts = getCronPartsFormatter(trimmedTz).formatToParts(date);
  let minute = 0;
  let hour = 0;
  let dom = 1;
  let month = 1;
  let dow = 0;
  for (const part of parts) {
    if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "day") dom = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "weekday") dow = WEEKDAY_SHORT_TO_DOW[part.value] ?? 0;
  }
  return { minute, hour, dom, month, dow };
}

export function formatIsoWithOffsetInTimeZone(ms: number, timeZone: string): string {
  const date = new Date(ms);
  const parts = getIsoOffsetFormatter(timeZone).formatToParts(date);
  let year = "1970";
  let month = "01";
  let day = "01";
  let hour = "00";
  let minute = "00";
  let second = "00";
  for (const part of parts) {
    if (part.type === "year") year = part.value;
    else if (part.type === "month") month = part.value;
    else if (part.type === "day") day = part.value;
    else if (part.type === "hour") hour = String(Number(part.value) % 24).padStart(2, "0");
    else if (part.type === "minute") minute = part.value;
    else if (part.type === "second") second = part.value;
  }
  const utcWallMs = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
  );
  const baseSecMs = Math.floor(ms / 1000) * 1000;
  const offsetMinutes = Math.round((utcWallMs - baseSecMs) / 60_000);
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absMinutes = Math.abs(offsetMinutes);
  const offsetHh = String(Math.floor(absMinutes / 60)).padStart(2, "0");
  const offsetMm = String(absMinutes % 60).padStart(2, "0");
  return `${year}-${month}-${day}T${hour}:${minute}:${second}${sign}${offsetHh}:${offsetMm}`;
}

export function formatScheduleDateKeyInTimeZone(ms: number, timeZone?: string | null): string {
  const effectiveTz = resolveEffectiveTimeZone(timeZone);
  try {
    const parts = getIsoOffsetFormatter(effectiveTz).formatToParts(new Date(ms));
    let year = "";
    let month = "";
    let day = "";
    for (const part of parts) {
      if (part.type === "year") year = part.value;
      else if (part.type === "month") month = part.value;
      else if (part.type === "day") day = part.value;
    }
    if (year && month && day) {
      return `${year}-${month}-${day}`;
    }
  } catch {
    // Fall back to UTC date key if timeZone is invalid
  }
  return new Date(ms).toISOString().slice(0, 10);
}

export function formatScheduleDateTimeTagInTimeZone(ms: number, timeZone?: string | null): string {
  const effectiveTz = resolveEffectiveTimeZone(timeZone);
  try {
    const parts = getIsoOffsetFormatter(effectiveTz).formatToParts(new Date(ms));
    let year = "";
    let month = "";
    let day = "";
    let hour = "";
    let minute = "";
    for (const part of parts) {
      if (part.type === "year") year = part.value;
      else if (part.type === "month") month = part.value;
      else if (part.type === "day") day = part.value;
      else if (part.type === "hour") hour = String(Number(part.value) % 24).padStart(2, "0");
      else if (part.type === "minute") minute = part.value;
    }
    if (year && month && day && hour && minute) {
      return `${year}-${month}-${day} ${hour}:${minute}`;
    }
  } catch {
    // Fall back to UTC timestamp tag if timeZone is invalid
  }
  return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
}

export function matchesSimpleCronParts(expr: string, parts: SimpleCronDateParts): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    return false;
  }
  const [minExpr, hourExpr, domExpr, monExpr, dowExpr] = fields;
  if (!minExpr || !hourExpr || !domExpr || !monExpr || !dowExpr) {
    return false;
  }
  const normalizedDowExpr = dowExpr.replace(/\b7\b/g, "0");

  return (
    matchCronField(minExpr, parts.minute, 0, 59) &&
    matchCronField(hourExpr, parts.hour, 0, 23) &&
    matchCronField(domExpr, parts.dom, 1, 31) &&
    matchCronField(monExpr, parts.month, 1, 12) &&
    matchCronField(normalizedDowExpr, parts.dow, 0, 6)
  );
}

export function matchesSimpleCron(expr: string, date: Date): boolean {
  return matchesSimpleCronParts(expr, getCronDatePartsInTimeZone(date));
}

interface SimpleCronMatcher {
  minutes: boolean[];
  hours: boolean[];
  doms: boolean[];
  months: boolean[];
  dows: boolean[];
}

function buildCronFieldTable(field: string, min: number, max: number): boolean[] {
  const table = Array.from<boolean>({ length: max + 1 }).fill(false);
  for (let v = min; v <= max; v += 1) {
    table[v] = matchCronField(field, v, min, max);
  }
  return table;
}

function parseSimpleCronMatcher(expr: string): SimpleCronMatcher | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    return null;
  }
  const [minExpr, hourExpr, domExpr, monExpr, dowExpr] = fields;
  if (!minExpr || !hourExpr || !domExpr || !monExpr || !dowExpr) {
    return null;
  }
  const normalizedDowExpr = dowExpr.replace(/\b7\b/g, "0");
  return {
    minutes: buildCronFieldTable(minExpr, 0, 59),
    hours: buildCronFieldTable(hourExpr, 0, 23),
    doms: buildCronFieldTable(domExpr, 1, 31),
    months: buildCronFieldTable(monExpr, 1, 12),
    dows: buildCronFieldTable(normalizedDowExpr, 0, 6),
  };
}

function findNextEnabledIndex(
  table: readonly boolean[],
  startExclusive: number,
  max: number,
): number {
  for (let i = startExclusive + 1; i <= max; i += 1) {
    if (table[i]) {
      return i;
    }
  }
  return -1;
}

const CRON_NEXT_RUN_MAX_WINDOW_MS = 366 * 24 * 60 * 60_000;

export function computeScheduleNextRunAt(
  schedule: Pick<BotSchedule, "kind" | "cronExpr" | "intervalMinutes" | "timezone">,
  options: { nowMs?: number; lastTriggerAt?: string | null } = {},
): string | null {
  const nowMs = options.nowMs ?? Date.now();
  const effectiveTimeZone = resolveEffectiveTimeZone(schedule.timezone);
  if (!isValidIanaTimeZone(effectiveTimeZone)) {
    return null;
  }

  if (schedule.kind === "cron") {
    const expr = schedule.cronExpr?.trim() ?? "";
    if (!expr || !isValidSimpleCronExpr(expr)) {
      return null;
    }
    const matcher = parseSimpleCronMatcher(expr);
    if (!matcher) {
      return null;
    }
    const explicitTz = schedule.timezone?.trim() || undefined;
    const firstNextMinuteMs = Math.floor(nowMs / 60_000) * 60_000 + 60_000;
    const endMs = firstNextMinuteMs + CRON_NEXT_RUN_MAX_WINDOW_MS;
    let candidateMs = firstNextMinuteMs;

    while (candidateMs < endMs) {
      const parts = getCronDatePartsInTimeZone(new Date(candidateMs), explicitTz);

      if (!matcher.months[parts.month]) {
        if (parts.dom < 27) {
          const jumpMs = candidateMs + (27 - parts.dom) * 86_400_000;
          if (jumpMs < endMs) {
            const jumpParts = getCronDatePartsInTimeZone(new Date(jumpMs), explicitTz);
            if (jumpParts.month === parts.month) {
              candidateMs = jumpMs;
              continue;
            }
          }
        }
        const remMinutesInDay = (23 - parts.hour) * 60 + (60 - parts.minute);
        const probeMs = candidateMs + remMinutesInDay * 60_000;
        const probeParts = getCronDatePartsInTimeZone(new Date(probeMs), explicitTz);
        const sameDay = probeParts.month === parts.month && probeParts.dom === parts.dom;
        if (sameDay || (probeParts.hour === 0 && probeParts.minute === 0)) {
          candidateMs = probeMs;
        } else if (remMinutesInDay > 120) {
          candidateMs += (remMinutesInDay - 120) * 60_000;
        } else if (remMinutesInDay > 60) {
          const hourStepMs = candidateMs + (60 - parts.minute) * 60_000;
          const hourStepParts = getCronDatePartsInTimeZone(new Date(hourStepMs), explicitTz);
          const hourSameDay =
            hourStepParts.month === parts.month && hourStepParts.dom === parts.dom;
          candidateMs = hourSameDay ? hourStepMs : candidateMs + 60_000;
        } else {
          candidateMs += 60_000;
        }
        continue;
      }

      if (!matcher.doms[parts.dom] || !matcher.dows[parts.dow]) {
        const remMinutesInDay = (23 - parts.hour) * 60 + (60 - parts.minute);
        const probeMs = candidateMs + remMinutesInDay * 60_000;
        const probeParts = getCronDatePartsInTimeZone(new Date(probeMs), explicitTz);
        const sameDay = probeParts.month === parts.month && probeParts.dom === parts.dom;
        if (sameDay || (probeParts.hour === 0 && probeParts.minute === 0)) {
          candidateMs = probeMs;
        } else if (remMinutesInDay > 120) {
          candidateMs += (remMinutesInDay - 120) * 60_000;
        } else if (remMinutesInDay > 60) {
          const hourStepMs = candidateMs + (60 - parts.minute) * 60_000;
          const hourStepParts = getCronDatePartsInTimeZone(new Date(hourStepMs), explicitTz);
          const hourSameDay =
            hourStepParts.month === parts.month && hourStepParts.dom === parts.dom;
          candidateMs = hourSameDay ? hourStepMs : candidateMs + 60_000;
        } else {
          candidateMs += 60_000;
        }
        continue;
      }

      if (!matcher.hours[parts.hour]) {
        const nextHour = findNextEnabledIndex(matcher.hours, parts.hour, 23);
        const targetDeltaMin =
          nextHour >= 0
            ? (nextHour - parts.hour - 1) * 60 + (60 - parts.minute)
            : (23 - parts.hour) * 60 + (60 - parts.minute);
        const probeMs = candidateMs + targetDeltaMin * 60_000;
        const probeParts = getCronDatePartsInTimeZone(new Date(probeMs), explicitTz);
        const sameDay = probeParts.month === parts.month && probeParts.dom === parts.dom;
        if (
          (nextHour >= 0 && sameDay && probeParts.hour === nextHour && probeParts.minute === 0) ||
          (nextHour < 0 && (sameDay || (probeParts.hour === 0 && probeParts.minute === 0)))
        ) {
          candidateMs = probeMs;
        } else {
          const hourStepMs = candidateMs + (60 - parts.minute) * 60_000;
          const hourStepParts = getCronDatePartsInTimeZone(new Date(hourStepMs), explicitTz);
          if (
            hourStepParts.minute === 0 &&
            (hourStepParts.hour === parts.hour || hourStepParts.hour === (parts.hour + 1) % 24)
          ) {
            candidateMs = hourStepMs;
          } else {
            candidateMs += 60_000;
          }
        }
        continue;
      }

      if (!matcher.minutes[parts.minute]) {
        const nextMin = findNextEnabledIndex(matcher.minutes, parts.minute, 59);
        if (nextMin >= 0) {
          const probeMs = candidateMs + (nextMin - parts.minute) * 60_000;
          const probeParts = getCronDatePartsInTimeZone(new Date(probeMs), explicitTz);
          if (
            probeParts.month === parts.month &&
            probeParts.dom === parts.dom &&
            probeParts.hour === parts.hour &&
            probeParts.minute === nextMin
          ) {
            candidateMs = probeMs;
          } else {
            candidateMs += 60_000;
          }
        } else {
          const hourStepMs = candidateMs + (60 - parts.minute) * 60_000;
          const hourStepParts = getCronDatePartsInTimeZone(new Date(hourStepMs), explicitTz);
          if (
            hourStepParts.minute === 0 &&
            (hourStepParts.hour === parts.hour || hourStepParts.hour === (parts.hour + 1) % 24)
          ) {
            candidateMs = hourStepMs;
          } else {
            candidateMs += 60_000;
          }
        }
        continue;
      }

      return formatIsoWithOffsetInTimeZone(candidateMs, effectiveTimeZone);
    }
    return null;
  }

  const lastIso = options.lastTriggerAt;
  if (!lastIso) {
    return null;
  }
  const lastMs = Date.parse(lastIso);
  if (!Number.isFinite(lastMs)) {
    return null;
  }
  const nextMs = lastMs + schedule.intervalMinutes * 60_000;
  return formatIsoWithOffsetInTimeZone(nextMs, effectiveTimeZone);
}

function parseHHMMToMinutes(hhmm: string | undefined): number | null {
  if (!hhmm) return null;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm.trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function isWithinQuietHours(
  date: Date,
  startHHMM?: string,
  endHHMM?: string,
  timeZone?: string,
): boolean {
  const start = parseHHMMToMinutes(startHHMM);
  const end = parseHHMMToMinutes(endHHMM);
  if (start === null || end === null || start === end) {
    return false;
  }
  const trimmedTz = typeof timeZone === "string" ? timeZone.trim() : "";
  let current: number;
  if (trimmedTz) {
    try {
      const parts = getCronDatePartsInTimeZone(date, trimmedTz);
      current = parts.hour * 60 + parts.minute;
    } catch {
      current = date.getHours() * 60 + date.getMinutes();
    }
  } else {
    current = date.getHours() * 60 + date.getMinutes();
  }
  if (start < end) {
    return current >= start && current < end;
  }
  return current >= start || current < end;
}

export function isBotWithinQuietHours(
  bot: Pick<BotDefinition, "guardrails" | "schedules">,
  nowDate: Date,
): boolean {
  const gStart = bot.guardrails.quietHoursStart;
  const gEnd = bot.guardrails.quietHoursEnd;
  if (gStart && gEnd) {
    return isWithinQuietHours(nowDate, gStart, gEnd, bot.guardrails.quietHoursTimezone);
  }
  for (const sched of bot.schedules) {
    if (!sched.enabled || !sched.quietHoursStart || !sched.quietHoursEnd) {
      continue;
    }
    if (isWithinQuietHours(nowDate, sched.quietHoursStart, sched.quietHoursEnd, sched.timezone)) {
      return true;
    }
  }
  return false;
}

export function isProjectAllowedByGuardrails(
  guardrails: Pick<BotGuardrails, "allowedProjectKeys">,
  candidates: readonly (string | null | undefined)[],
): boolean {
  const allowlist = guardrails.allowedProjectKeys
    .map((k) => k.trim().toLowerCase())
    .filter((k) => k.length > 0);
  if (allowlist.length === 0) {
    return true;
  }
  const normalizedCandidates = candidates
    .map((c) => (typeof c === "string" ? c.trim().toLowerCase() : ""))
    .filter((c) => c.length > 0);
  if (normalizedCandidates.length === 0) {
    return false;
  }
  return normalizedCandidates.some((cand) =>
    allowlist.some((rule) => cand === rule || cand.endsWith(`/${rule}`)),
  );
}

export function isRemoteProjectAllowedByGuardrails(
  guardrails: Pick<BotGuardrails, "allowedRemoteProjectKeys">,
  serverId: string | null | undefined,
  candidates: readonly (string | null | undefined)[],
): boolean {
  return isRemoteProjectAllowedByAllowlist(
    guardrails.allowedRemoteProjectKeys,
    serverId,
    candidates,
  );
}

export function buildDefaultLearningSchedule(
  bot: Pick<BotDefinition, "id" | "name" | "scope">,
  locale?: string,
): BotSchedule {
  const isZh = typeof locale === "string" && locale.toLowerCase().startsWith("zh");
  return {
    id: BOT_PERIODIC_LEARNING_SCHEDULE_ID,
    name: isZh ? "定期复盘学习" : "Periodic Learning Digest",
    kind: "cron",
    intervalMinutes: 1440,
    cronExpr: "0 23 * * 1-5",
    threadMode: "dedicated",
    notifyMemberIds: [],
    notifySeverity: "info",
    enabled: true,
    prompt: [
      `Run a focused periodic learning cycle (v${BOT_LEARNING_PROMPT_VERSION}) for bot '${bot.name}' (${bot.id}).`,
      "1. Call bot_recent_work_digest(days=7) to review recent user-agent sessions, repeated corrections/failures, and permission friction.",
      "2. Inspect current baseline: call bot_memory_read('MEMORY.md'), bot_memory_read('memory/anti-preferences.md'), and bot_knowledge_list() (ignore missing files), and cross-check your injected [Bot Soul], [Bot Operating Manual] (AGENTS.md), [User / Team Profile] (shared profile + USER.md), and [Skills Index].",
      "3. Summarize project details and session takeaways into memory/daily/<YYYY-MM-DD>.md (or memory/topics/<slug>.md) via bot_memory_write(target='archive').",
      "4. Auto-merge & deduplicate durable user preferences and active working context into MEMORY.md via bot_memory_write(target='core', mode='replace'), pruning stale items and avoiding rules already defined in SOUL.md or AGENTS.md to stay within coreMemoryMaxBytes. Focus here on 7-day work digests and bot_propose_evolution; leave cross-file contradiction cleanup and knowledge conflict resolution to offline dreaming (when enabled) to avoid overwriting each other.",
      "5. If a durable structural improvement or knowledge promotion emerges (and does not conflict with memory/anti-preferences.md), apply this routing order and submit COMPLETE updated Markdown via bot_propose_evolution (never edit protected files directly):",
      "   Routing order: (1) owner/team facts -> shared profile (human-only, NEVER propose) -> (2) bot-private supplement/override to owner profile -> user_override -> (3) volatile context/logs/preferences -> MEMORY.md / memory/ (direct bot_memory_write) -> (4) who I am / tone / red lines -> soul -> (5) per-turn routines / tools / gates -> agents -> (6) multi-step playbook for a task class -> private_skill -> (7) stable read-only reference facts -> knowledge.",
      "   7-layer definitions:",
      "   - shared profile (profiles/members/<id>.md, profiles/teams/<slug>.md): cross-bot owner/team facts — human-only, NEVER propose.",
      "   - target='user_override' (USER.md): ONLY this bot's private supplement/override to the inherited shared profile (do NOT duplicate shared profile facts).",
      "   - MEMORY.md (+ memory/daily, memory/topics): volatile active context, project snapshots, preference merges (use bot_memory_write, no proposal).",
      "   - target='soul' (SOUL.md): role identity, communication tone, values, judgment stance, or behavioral red lines ONLY.",
      "   - target='agents' (AGENTS.md): boot routines, collaboration/delegation protocols, tool usage conventions, verification gates, or output format rules ONLY.",
      "   - target='private_skill' (skills/<skillId>/SKILL.md or references/*.md): repeatable multi-step SOPs or specialized playbooks (must set skillId; frontmatter name/description).",
      "   - target='knowledge' (knowledge/<slug>.md): stable read-only reference docs, architecture facts, runbooks, schemas/commands/paths (frontmatter title/when_to_use).",
      "   Positive triggers for target='knowledge' (propose whenever ANY holds):",
      "   - (a) >=2 sessions this cycle repeatedly looked up the same stable fact (path, port, table schema, or CLI command);",
      "   - (b) stable environment facts appeared in bot_recent_work_digest (hosts, repos, directory layout, runtime versions);",
      "   - (c) a section in memory/daily or memory/topics was referenced >=2 times and unchanged for 30 days -> promote to knowledge/<slug>.md and leave a one-line pointer in the original memory doc.",
      "6. Skip bot_propose_evolution only if no routing rule or knowledge trigger above yielded a durable, non-duplicate improvement.",
    ].join("\n"),
  };
}

export function isLegacyDefaultLearningPrompt(prompt: string | null | undefined): boolean {
  const trimmed = typeof prompt === "string" ? prompt.trim() : "";
  if (!trimmed) {
    return false;
  }
  if (trimmed.includes(`periodic learning cycle (v${BOT_LEARNING_PROMPT_VERSION})`)) {
    return false;
  }
  if (!trimmed.includes("bot_recent_work_digest(days=7)")) {
    return false;
  }
  const versionedMatch = /^Run a focused periodic learning cycle \(v(\d+)\) for bot '/.exec(
    trimmed,
  );
  if (versionedMatch) {
    const version = Number.parseInt(versionedMatch[1] ?? "", 10);
    if (!Number.isFinite(version) || version >= BOT_LEARNING_PROMPT_VERSION) {
      return false;
    }
    return (
      trimmed.includes("route it to the single right layer via bot_propose_evolution") &&
      trimmed.includes("target='agents' (AGENTS.md)")
    );
  }
  if (!trimmed.startsWith("Run a focused periodic learning cycle for bot '")) {
    return false;
  }
  return (
    trimmed.includes("memory/digest-<YYYY-MM-DD>.md") ||
    trimmed.includes("instead of editing SOUL.md directly") ||
    trimmed.includes("OR a rule improvement for AGENTS.md / SOUL.md / knowledge/")
  );
}

export function detectLegacyLearningPromptVersion(prompt: string | null | undefined): string {
  const trimmed = typeof prompt === "string" ? prompt.trim() : "";
  const match = /^Run a focused periodic learning cycle \(v(\d+)\) for bot '/.exec(trimmed);
  if (match?.[1]) {
    return `v${match[1]}`;
  }
  return "v1";
}

export function refreshLegacyLearningSchedule(
  bot: Pick<BotDefinition, "id" | "name" | "scope" | "schedules">,
  locale?: string,
): { schedules: BotSchedule[]; refreshed: boolean } {
  let refreshed = false;
  let nextPrompt: string | null = null;
  const nextSchedules = bot.schedules.map((sched) => {
    if (
      sched.id !== BOT_PERIODIC_LEARNING_SCHEDULE_ID ||
      !isLegacyDefaultLearningPrompt(sched.prompt)
    ) {
      return sched;
    }
    if (nextPrompt === null) {
      nextPrompt = buildDefaultLearningSchedule(bot, locale).prompt;
    }
    refreshed = true;
    return {
      ...sched,
      prompt: nextPrompt,
    };
  });
  return {
    schedules: refreshed ? nextSchedules : bot.schedules,
    refreshed,
  };
}

const DURABLE_PREFERENCE_REGEX =
  /(?:记住|以后都|以后请|以后不要|不要再|永远不要|默认用|默认使用|习惯用|偏好|remember\s+to|always\s+use|from\s+now\s+on|never\s+use|prefer\s+to)/i;

const AUTOMATED_PROMPT_PREFIX_REGEX =
  /^\s*(?:\[(?:Scheduled:|Event:|Manual Run|dispatched by bot:|Bot Result|Delegated by|Dispatched Agent Result|System)|<SYSTEM_MESSAGE>)/i;

const QUESTION_MARK_REGEX = /[?？]/;

const UNRESOLVED_QUESTION_REGEX =
  /(?:(?:在|去|从)?哪(?:个|里|儿|张|些)[^，。；！：:\n]{0,12}(?:查|找|看|提|放|存|拿|取|问)(?=[，。；！]|$)|谁来[^\s，。；！：:\n]{1,6}(?=[，。；！]|$)|(?<!无论|不管|不论)(?:什么时候|怎么)[^\s，。；！：:\n由都先要必只就]{0,8}(?:[。！]|$))/;

export function extractDurablePreferenceCandidate(
  userPrompt: string | null | undefined,
): string | null {
  if (typeof userPrompt !== "string") return null;
  const trimmed = userPrompt.trim();
  if (!trimmed) return null;
  const cleaned = trimmed.replace(/^\[from\s+@[^\]]+\]\s*/i, "").trim();
  if (!cleaned || AUTOMATED_PROMPT_PREFIX_REGEX.test(cleaned)) {
    return null;
  }
  if (cleaned.length > 400 || !DURABLE_PREFERENCE_REGEX.test(cleaned)) {
    return null;
  }
  if (QUESTION_MARK_REGEX.test(cleaned) || UNRESOLVED_QUESTION_REGEX.test(cleaned)) {
    return null;
  }
  const singleLine = redactSecrets(cleaned).replace(/\s+/g, " ").trim();
  if (!singleLine) {
    return null;
  }
  return singleLine.length > 240 ? `${singleLine.slice(0, 237)}...` : singleLine;
}

export function splitBotProviderSpec(
  provider?: string | null,
  model?: string | null,
): { provider?: string; model?: string } {
  const trimmedProvider = typeof provider === "string" ? provider.trim() : "";
  const trimmedModel = typeof model === "string" ? model.trim() : "";
  if (!trimmedProvider) {
    return trimmedModel ? { model: trimmedModel } : {};
  }
  const slashIdx = trimmedProvider.indexOf("/");
  if (slashIdx > 0 && slashIdx < trimmedProvider.length - 1) {
    const left = trimmedProvider.slice(0, slashIdx).trim();
    const right = trimmedProvider.slice(slashIdx + 1).trim();
    if (left && right) {
      return {
        provider: left,
        model: trimmedModel || right,
      };
    }
  }
  return {
    provider: trimmedProvider,
    ...(trimmedModel ? { model: trimmedModel } : {}),
  };
}

export function resolveMcpSecretHeader(
  targetName: string,
  secretValue: string,
): { headerName: string; headerValue: string } | null {
  const headerName = targetName.trim();
  const trimmedValue = secretValue.trim();
  if (!headerName || !trimmedValue) {
    return null;
  }
  if (headerName.toLowerCase() === "bearer") {
    const headerValue = /^bearer\s+/i.test(trimmedValue) ? trimmedValue : `Bearer ${trimmedValue}`;
    return { headerName: "Authorization", headerValue };
  }
  return { headerName, headerValue: trimmedValue };
}

export function sanitizeMcpEndpointHint(
  entry: Pick<BotMcpServerEntry, "transport" | "url" | "command">,
): string | undefined {
  if (entry.transport === "stdio") {
    const cmd = entry.command?.trim();
    if (!cmd) return undefined;
    const executable = cmd.split(/\s+/)[0] ?? cmd;
    const segments = executable.split(/[/\\]/).filter(Boolean);
    return segments.at(-1) || executable;
  }
  const rawUrl = entry.url?.trim();
  if (!rawUrl) return undefined;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return undefined;
  }
}

export function getBotWritePolicyModeCandidates(writePolicy: BotWritePolicy): readonly string[] {
  if (writePolicy === "confirm") {
    return ["default"];
  }
  if (writePolicy === "safe-auto") {
    return ["auto", "accept-edits", "accept_edits", "acceptEdits", "build", "default"];
  }
  return ["full-access", "bypass_permissions", "bypassPermissions", "auto", "build", "default"];
}

export function resolveBotAgentModeCandidates(
  writePolicy: BotWritePolicy,
  availableModeIds?: readonly string[] | null,
): readonly string[] {
  if (availableModeIds == null) {
    if (writePolicy === "confirm") {
      return ["default"];
    }
    if (writePolicy === "safe-auto") {
      return ["auto", "default"];
    }
    return ["full-access", "auto"];
  }
  if (availableModeIds.length === 0) {
    return [];
  }
  const availableSet = new Set(availableModeIds);
  return getBotWritePolicyModeCandidates(writePolicy).filter((id) => availableSet.has(id));
}

export function getBotModePermissivenessRank(modeId?: string | null): number | null {
  const norm = modeId?.trim().toLowerCase() ?? "";
  if (!norm) {
    return null;
  }
  if (norm === "plan" || norm === "read-only" || norm === "readonly") {
    return 0;
  }
  if (norm === "default" || norm === "ask") {
    return 1;
  }
  if (
    norm === "accept-edits" ||
    norm === "accept_edits" ||
    norm === "acceptedits" ||
    norm === "build"
  ) {
    return 2;
  }
  if (norm === "auto" || norm === "auto-review" || norm === "auto_review") {
    return 3;
  }
  if (
    norm === "full-access" ||
    norm === "full_access" ||
    norm === "full" ||
    norm === "bypass_permissions" ||
    norm === "bypasspermissions" ||
    norm === "yolo" ||
    norm === "unattended"
  ) {
    return 4;
  }
  return null;
}

export function isReadonlyModeId(modeId: string): boolean {
  const norm = modeId.trim().toLowerCase();
  return norm === "plan" || norm === "read-only" || norm === "readonly" || norm === "read_only";
}

export function isReadonlyModeCapability(mode: {
  readonly id: string;
  readonly isReadonly?: boolean;
}): boolean {
  if (typeof mode.isReadonly === "boolean") {
    return mode.isReadonly;
  }
  return isReadonlyModeId(mode.id);
}

/**
 * Returns native read-only modes exposed by a provider, prioritizing unattended read-only
 * sandbox modes before interactive read-only / plan modes.
 */
export function resolveReadonlyModeCandidates(
  capabilities?: ProviderModeCapabilities | null,
): readonly string[] {
  const modes = capabilities?.modes;
  if (!modes || modes.length === 0) {
    return [];
  }
  const scored: Array<{ id: string; score: number; index: number }> = [];
  for (let i = 0; i < modes.length; i += 1) {
    const mode = modes[i]!;
    if (!isReadonlyModeCapability(mode)) continue;
    const norm = mode.id.trim().toLowerCase();
    const isPlan = norm === "plan";
    let score = 1;
    if (mode.isReadonly === true && mode.isUnattended === true) {
      score = 4;
    } else if (mode.isReadonly === true) {
      score = 3;
    } else if (!isPlan) {
      score = 2;
    }
    scored.push({ id: mode.id, score, index: i });
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map((item) => item.id);
}

function isModeInteractive(
  modeId: string,
  capabilities?: ProviderModeCapabilities | null,
): boolean {
  const norm = modeId.trim();
  if (!norm) {
    return false;
  }
  const found = capabilities?.modes?.find((m) => m.id === norm);
  if (typeof found?.isUnattended === "boolean") {
    return !found.isUnattended;
  }
  const rank = getBotModePermissivenessRank(norm);
  return rank === 0 || rank === 1;
}

/**
 * Resolves safe unattended mode candidates for child agents dispatched by managed bots.
 * Prefers native provider `modes[].isUnattended === true` metadata when exposed;
 * falls back to known rank >= 2 mode IDs only when `isUnattended` is omitted.
 */
export function resolveUnattendedChildModeCandidates(
  writePolicy: BotWritePolicy,
  capabilities?: ProviderModeCapabilities | null,
): readonly string[] {
  const modes = capabilities?.modes;
  if (!modes || modes.length === 0) {
    return [];
  }
  const preferenceOrder = [...getBotWritePolicyModeCandidates(writePolicy), "auto-review", "full"];
  const hasExplicitUnattendedMeta = modes.some((m) => typeof m.isUnattended === "boolean");
  if (hasExplicitUnattendedMeta) {
    const unattendedIds = modes.filter((m) => m.isUnattended === true).map((m) => m.id);
    if (unattendedIds.length === 0) {
      return [];
    }
    const unattendedSet = new Set(unattendedIds);
    const out: string[] = [];
    for (const id of preferenceOrder) {
      if (unattendedSet.has(id) && !out.includes(id)) {
        out.push(id);
      }
    }
    for (const id of unattendedIds) {
      if (!out.includes(id)) {
        out.push(id);
      }
    }
    return out;
  }

  const availableSet = new Set(modes.map((m) => m.id));
  const out: string[] = [];
  for (const id of preferenceOrder) {
    const rank = getBotModePermissivenessRank(id);
    if (rank !== null && rank >= 2 && availableSet.has(id) && !out.includes(id)) {
      out.push(id);
    }
  }
  return out;
}

export interface UnattendedChildModeGuardResult {
  readonly outcome: "pass" | "coerce" | "block" | "warn";
  readonly reason: string;
  readonly requestedModeId: string | null;
  readonly effectiveModeId?: string;
  readonly candidates: readonly string[];
}

export function evaluateUnattendedChildModeGuard(params: {
  writePolicy: BotWritePolicy;
  guardAction: BotUnattendedModeGuard;
  requestedModeId?: string | null;
  capabilities?: ProviderModeCapabilities | null;
  allowInteractiveOverride?: boolean;
  readonly?: boolean;
}): UnattendedChildModeGuardResult {
  const requestedModeId = params.requestedModeId?.trim() || null;
  if (params.readonly) {
    const modes = params.capabilities?.modes;
    const defaultModeId = params.capabilities?.defaultModeId?.trim() || null;
    const checkId = requestedModeId ?? defaultModeId;
    if (checkId) {
      const capEntry = modes?.find((m) => m.id === checkId);
      if (isReadonlyModeCapability(capEntry ?? { id: checkId })) {
        return {
          outcome: "pass",
          reason: "readonly_mode_preserved",
          requestedModeId,
          candidates: [],
        };
      }
    }
    // Never coerce a read-only dispatch into a writable unattended mode (auto / full-access / auto-review).
    const wouldCheckMode =
      checkId ??
      (Array.isArray(modes) && modes.length > 0
        ? (modes.find((m) => m.id.trim().toLowerCase() === "default")?.id ?? modes[0]?.id)
        : null);
    if (
      wouldCheckMode &&
      isModeInteractive(wouldCheckMode, params.capabilities) &&
      params.guardAction === "coerce"
    ) {
      return {
        outcome: "block",
        reason: "readonly_requires_readonly_mode",
        requestedModeId,
        candidates: [],
      };
    }
  }
  if (params.allowInteractiveOverride) {
    return {
      outcome: "pass",
      reason: "allow_interactive_override",
      requestedModeId,
      candidates: [],
    };
  }
  if (params.guardAction === "off") {
    return {
      outcome: "pass",
      reason: "guard_off",
      requestedModeId,
      candidates: [],
    };
  }

  const modes = params.capabilities?.modes;
  const defaultModeId = params.capabilities?.defaultModeId?.trim() || null;
  let interactive = false;
  let reason = "non_interactive_mode";
  if (requestedModeId) {
    if (isModeInteractive(requestedModeId, params.capabilities)) {
      interactive = true;
      reason = "requested_mode_interactive";
    }
  } else if (Array.isArray(modes) && modes.length === 0) {
    return {
      outcome: "pass",
      reason: "provider_has_no_modes",
      requestedModeId: null,
      candidates: [],
    };
  } else if (defaultModeId) {
    if (isModeInteractive(defaultModeId, params.capabilities)) {
      interactive = true;
      reason = "default_mode_interactive";
    }
  } else if (Array.isArray(modes) && modes.length > 0) {
    const implicitDefaultId =
      modes.find((m) => m.id.trim().toLowerCase() === "default")?.id ?? modes[0]?.id;
    if (implicitDefaultId && isModeInteractive(implicitDefaultId, params.capabilities)) {
      interactive = true;
      reason = "implicit_default_mode_interactive";
    }
  }

  if (!interactive) {
    return {
      outcome: "pass",
      reason,
      requestedModeId,
      candidates: [],
    };
  }

  if (params.writePolicy === "confirm") {
    return {
      outcome: "warn",
      reason: `${reason}:confirm_policy_warn_only`,
      requestedModeId,
      candidates: [],
    };
  }

  const candidates = resolveUnattendedChildModeCandidates(params.writePolicy, params.capabilities);
  if (params.guardAction === "block") {
    return {
      outcome: "block",
      reason,
      requestedModeId,
      candidates,
    };
  }
  if (params.guardAction === "warn") {
    return {
      outcome: "warn",
      reason,
      requestedModeId,
      candidates,
    };
  }
  if (candidates.length > 0) {
    return {
      outcome: "coerce",
      reason,
      requestedModeId,
      effectiveModeId: candidates[0],
      candidates,
    };
  }
  return {
    outcome: "warn",
    reason: `${reason}:no_unattended_candidate`,
    requestedModeId,
    candidates: [],
  };
}

export function shouldSyncBotThreadMode(params: {
  nextPolicy: BotWritePolicy;
  currentModeId?: string | null;
  targetModeId?: string | null;
}): boolean {
  const target = params.targetModeId?.trim() || "";
  if (!target) {
    return false;
  }
  const current = params.currentModeId?.trim() || "";
  if (current && current === target) {
    return false;
  }

  const currentRank = getBotModePermissivenessRank(current);
  const targetRank = getBotModePermissivenessRank(target);
  if (currentRank === 0) {
    return false;
  }
  if (
    params.nextPolicy !== "confirm" &&
    currentRank !== null &&
    targetRank !== null &&
    currentRank > targetRank
  ) {
    return false;
  }
  return true;
}

export interface BotThreadModeDrift {
  readonly drifted: boolean;
  readonly direction: "stricter" | "more_permissive" | null;
  readonly liveModeId: string | null;
}

export function detectBotThreadModeDrift(params: {
  writePolicy: BotWritePolicy;
  liveModeId?: string | null;
  availableModeIds?: readonly string[] | null;
}): BotThreadModeDrift {
  const liveMode = params.liveModeId?.trim() || null;
  if (!liveMode) {
    return { drifted: false, direction: null, liveModeId: null };
  }
  const liveRank = getBotModePermissivenessRank(liveMode);
  if (liveRank === null || liveRank === 0) {
    return { drifted: false, direction: null, liveModeId: liveMode };
  }

  let minExpected = 1;
  let maxExpected = 1;
  if (params.writePolicy === "safe-auto") {
    minExpected = 2;
    maxExpected = 3;
  } else if (params.writePolicy === "auto") {
    minExpected = 4;
    maxExpected = 4;
  }

  if (params.availableModeIds != null) {
    const candidates = resolveBotAgentModeCandidates(params.writePolicy, params.availableModeIds);
    if (candidates.length === 0) {
      return { drifted: false, direction: null, liveModeId: liveMode };
    }
    const reachableRank = getBotModePermissivenessRank(candidates[0]);
    if (reachableRank !== null) {
      minExpected = Math.min(minExpected, reachableRank);
      if (params.writePolicy === "confirm") {
        maxExpected = reachableRank;
      }
    }
  }

  let direction: "stricter" | "more_permissive" | null = null;
  if (liveRank < minExpected) {
    direction = "stricter";
  } else if (liveRank > maxExpected) {
    direction = "more_permissive";
  }

  return {
    drifted: direction !== null,
    direction,
    liveModeId: liveMode,
  };
}

export function sanitizeAllowedDelegateBotIds(
  ids: readonly string[] | null | undefined,
  selfBotId?: string | null,
): string[] {
  if (!Array.isArray(ids) || ids.length === 0) {
    return [];
  }
  const normalizedSelf = typeof selfBotId === "string" ? selfBotId.trim().toLowerCase() : "";
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    if (typeof raw !== "string") continue;
    const candidate = raw.trim().toLowerCase();
    if (!candidate || candidate === normalizedSelf || seen.has(candidate)) {
      continue;
    }
    if (!BOT_ID_PATTERN.test(candidate)) {
      continue;
    }
    seen.add(candidate);
    out.push(candidate);
    if (out.length >= MAX_ALLOWED_DELEGATE_BOT_IDS) {
      break;
    }
  }
  return out;
}

export function isPrimaryPersonalBotDefaultDelegateScope(
  bot: Pick<BotDefinition, "id" | "scope" | "isPrimaryPersonalBot" | "allowedDelegateBotIds">,
): boolean {
  return (
    bot.scope === "personal" &&
    bot.isPrimaryPersonalBot === true &&
    sanitizeAllowedDelegateBotIds(bot.allowedDelegateBotIds, bot.id).length === 0
  );
}

export type BotDelegationTargetRejectionCode =
  | "self_delegation"
  | "not_allowlisted"
  | "depth_limit_exceeded"
  | "cycle_detected"
  | "forbidden_scope";

export type BotDelegationTargetCheckResult =
  | {
      readonly ok: true;
      readonly nextDepth: number;
      readonly nextChain: string[];
    }
  | {
      readonly ok: false;
      readonly errorCode: BotDelegationTargetRejectionCode;
      readonly reason: string;
    };

export function canBotDelegateToTarget(params: {
  callerBot: Pick<
    BotDefinition,
    | "id"
    | "scope"
    | "ownerMemberId"
    | "teamSlug"
    | "maintainerMemberIds"
    | "isPrimaryPersonalBot"
    | "allowedDelegateBotIds"
  >;
  targetBot: Pick<
    BotDefinition,
    "id" | "scope" | "ownerMemberId" | "teamSlug" | "maintainerMemberIds"
  >;
  actorMemberId?: string | null;
  actorTeams?: readonly string[];
  currentDepth?: number;
  delegationChain?: readonly string[];
}): BotDelegationTargetCheckResult {
  const { callerBot, targetBot } = params;
  if (callerBot.id === targetBot.id) {
    return {
      ok: false,
      errorCode: "self_delegation",
      reason: `Bot "${callerBot.id}" cannot delegate to itself.`,
    };
  }

  const allowlist = sanitizeAllowedDelegateBotIds(callerBot.allowedDelegateBotIds, callerBot.id);
  const primaryDefaultScope = isPrimaryPersonalBotDefaultDelegateScope(callerBot);
  if (!primaryDefaultScope && !allowlist.includes(targetBot.id)) {
    return {
      ok: false,
      errorCode: "not_allowlisted",
      reason: `Bot "${targetBot.id}" is not in allowedDelegateBotIds for "${callerBot.id}".`,
    };
  }

  const rawChain =
    params.delegationChain && params.delegationChain.length > 0
      ? params.delegationChain
      : [callerBot.id];
  const currentChain = [...rawChain];
  if (currentChain.includes(targetBot.id)) {
    return {
      ok: false,
      errorCode: "cycle_detected",
      reason: `Delegation cycle detected: "${targetBot.id}" is already in chain [${currentChain.join(" -> ")}].`,
    };
  }

  const baseDepth = Math.max(0, params.currentDepth ?? 0);
  const nextDepth = baseDepth + 1;
  if (nextDepth > MAX_BOT_DELEGATION_DEPTH) {
    return {
      ok: false,
      errorCode: "depth_limit_exceeded",
      reason: `Bot delegation depth ${nextDepth} exceeds MAX_BOT_DELEGATION_DEPTH (${MAX_BOT_DELEGATION_DEPTH}).`,
    };
  }

  // Isolation boundary: team bots never delegate to personal bots.
  if (callerBot.scope === "team" && targetBot.scope === "personal") {
    return {
      ok: false,
      errorCode: "forbidden_scope",
      reason: `Team bot "${callerBot.id}" cannot delegate to personal bot "${targetBot.id}".`,
    };
  }

  // Team bot caller shortcut applies only on exact non-empty teamSlug match;
  // all other cases fall back strictly to canMemberViewBot for the acting member.
  const callerTeam = callerBot.teamSlug?.trim().toLowerCase() ?? null;
  const targetTeam = targetBot.teamSlug?.trim().toLowerCase() ?? null;
  const sameNonEmptyTeam =
    callerBot.scope === "team" &&
    targetBot.scope === "team" &&
    callerTeam !== null &&
    targetTeam !== null &&
    callerTeam === targetTeam;

  if (!sameNonEmptyTeam) {
    const effectiveActor =
      params.actorMemberId ?? (callerBot.scope === "personal" ? callerBot.ownerMemberId : null);
    if (!canMemberViewBot(targetBot, effectiveActor, params.actorTeams ?? [])) {
      return {
        ok: false,
        errorCode: "forbidden_scope",
        reason: `Caller "${callerBot.id}" (actor=${effectiveActor ?? "none"}) is not permitted to access bot "${targetBot.id}".`,
      };
    }
  }

  return {
    ok: true,
    nextDepth,
    nextChain: [...currentChain, targetBot.id],
  };
}

export function resolvePrimaryPersonalBotSelection<
  T extends {
    hostId: string;
    bot: Pick<BotDefinition, "id" | "scope" | "ownerMemberId" | "isPrimaryPersonalBot">;
  },
>(
  items: readonly T[],
  memberId: string | null | undefined,
  localHostIds?: ReadonlySet<string>,
  preferredPrimaryBotKey?: string | null,
): T | null {
  const actor = typeof memberId === "string" ? memberId.trim().toLowerCase() : "";
  if (!actor) {
    return null;
  }
  if (preferredPrimaryBotKey === null) {
    return null;
  }
  if (typeof preferredPrimaryBotKey === "string") {
    const trimmedKey = preferredPrimaryBotKey.trim();
    if (!trimmedKey) {
      return null;
    }
    return (
      items.find(
        (item) =>
          item.bot.scope === "personal" &&
          item.bot.ownerMemberId.trim().toLowerCase() === actor &&
          makeBotDockKey(item.hostId, item.bot.id) === trimmedKey,
      ) ?? null
    );
  }
  const candidates = items.filter(
    (item) =>
      item.bot.scope === "personal" &&
      item.bot.isPrimaryPersonalBot === true &&
      item.bot.ownerMemberId.trim().toLowerCase() === actor,
  );
  if (candidates.length === 0) {
    return null;
  }
  candidates.sort((a, b) => {
    const localA = localHostIds?.has(a.hostId) ? 0 : 1;
    const localB = localHostIds?.has(b.hostId) ? 0 : 1;
    if (localA !== localB) {
      return localA - localB;
    }
    const hostCmp = a.hostId.localeCompare(b.hostId);
    if (hostCmp !== 0) {
      return hostCmp;
    }
    return a.bot.id.localeCompare(b.bot.id);
  });
  return candidates[0] ?? null;
}
