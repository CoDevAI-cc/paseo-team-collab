import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { IDENTITY_COLOR_NAMES, type IdentityColorName } from "./identity-palette.js";
import { TEAM_COLLAB_INTERNAL_META_KEY } from "./naming.js";
import { redactSecrets } from "./turn-classifier.js";

export const TEAM_COLLAB_BOT_ID_META_KEY = "team-collab.bot-id" as const;
export const TEAM_COLLAB_BOT_SCOPE_META_KEY = "team-collab.bot-scope" as const;
export const TEAM_COLLAB_BOT_THREAD_ID_META_KEY = "team-collab.bot-thread-id" as const;
export const TEAM_COLLAB_ATTACHED_BOTS_META_KEY = "team-collab.attached-bots" as const;
export const TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY = "team-collab.attached-bot-roles" as const;
export const TEAM_COLLAB_ATTACHED_BOTS_SYNC_META_KEY = "team-collab.attached-bots-sync" as const;
export const TEAM_COLLAB_AGENT_BOTS_PANEL_ID = "team-collab-agent-bots" as const;
export const TEAM_COLLAB_INTERNAL_OPTIMIZER_VALUE = "text-optimizer" as const;
export const TEAM_BOT_WORKBENCH_SCREEN_ID = "team-collab-bot-workbench" as const;
export const BOT_PERIODIC_LEARNING_SCHEDULE_ID = "periodic-learning" as const;

export const BOT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const BOT_CORE_MEMORY_DEFAULT_MAX_BYTES = 8192 as const;
export const BOT_CORE_MEMORY_MIN_BYTES = 1024 as const;
export const BOT_CORE_MEMORY_MAX_BYTES = 65536 as const;
export const BOT_AVATAR_MAX_BYTES = 256 * 1024;

export const BotIdSchema = z
  .string()
  .trim()
  .regex(BOT_ID_PATTERN, "Bot ID must match /^[a-z0-9][a-z0-9._-]{0,63}$/");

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

export const BotMemoryPolicySchema = z.object({
  mode: BotMemoryModeSchema.catch("local").default("local"),
  externalMcpIds: z
    .array(z.string().trim().min(1).max(64))
    .catch(() => [])
    .default(() => []),
  autoExtractMemory: z.boolean().catch(false).default(false),
  coreMemoryMaxBytes: z
    .number()
    .int()
    .min(BOT_CORE_MEMORY_MIN_BYTES)
    .max(BOT_CORE_MEMORY_MAX_BYTES)
    .catch(BOT_CORE_MEMORY_DEFAULT_MAX_BYTES)
    .default(BOT_CORE_MEMORY_DEFAULT_MAX_BYTES),
});
export type BotMemoryPolicy = z.infer<typeof BotMemoryPolicySchema>;

export const DEFAULT_BOT_MEMORY_POLICY: BotMemoryPolicy = {
  mode: "local",
  externalMcpIds: [],
  autoExtractMemory: false,
  coreMemoryMaxBytes: BOT_CORE_MEMORY_DEFAULT_MAX_BYTES,
};

export const BotMcpTransportSchema = z.enum(["stdio", "http", "sse"]);
export type BotMcpTransport = z.infer<typeof BotMcpTransportSchema>;

export const BotMcpRoleSchema = z.enum(["general", "memory"]);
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

export const BotSkillSummarySchema = z.object({
  id: z.string().trim().min(1).max(128),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(400).default(""),
  source: z.enum(["host", "private"]),
  filePath: z.string().min(1),
  enabled: z.boolean().default(true),
});
export type BotSkillSummary = z.infer<typeof BotSkillSummarySchema>;

export const BotScheduleKindSchema = z.enum(["interval", "cron"]);
export type BotScheduleKind = z.infer<typeof BotScheduleKindSchema>;

const HHMM_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;

export const BotScheduleThreadModeSchema = z.enum(["primary", "dedicated"]);
export type BotScheduleThreadMode = z.infer<typeof BotScheduleThreadModeSchema>;

export const BotScheduleSchema = z.object({
  id: BotIdSchema,
  name: z.string().trim().min(1).max(80),
  kind: BotScheduleKindSchema.catch("interval").default("interval"),
  intervalMinutes: z.number().int().min(5).max(10080).catch(60).default(60),
  cronExpr: z.string().trim().max(120).optional(),
  prompt: z.string().trim().min(1).max(4000),
  quietHoursStart: z.string().trim().regex(HHMM_REGEX).optional(),
  quietHoursEnd: z.string().trim().regex(HHMM_REGEX).optional(),
  threadMode: BotScheduleThreadModeSchema.catch("dedicated").optional(),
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

export const BotDelegationRecordSchema = z.object({
  delegationId: z.string().min(1),
  callerAgentId: z.string().min(1),
  callerWorkspaceId: z.string().nullable().default(null),
  callerTitle: z.string().nullable().default(null),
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
  callbackDelivered: z.boolean().default(false),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  completedAt: z.string().nullable().default(null),
});
export type BotDelegationRecord = z.infer<typeof BotDelegationRecordSchema>;

export const BotTriggerRunStatusSchema = z.enum([
  "queued",
  "skipped_quiet_hours",
  "skipped_cooldown",
  "blocked_budget",
  "blocked_rate_limit",
  "blocked_paused",
  "failed",
]);
export type BotTriggerRunStatus = z.infer<typeof BotTriggerRunStatusSchema>;

export const BotTriggerRunRecordSchema = z.object({
  runId: z.string().min(1),
  botId: z.string().min(1),
  source: BotTriggerSourceSchema,
  triggerId: z.string().nullable().default(null),
  status: BotTriggerRunStatusSchema,
  summary: z.string().max(400),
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

export const BotGuardrailsSchema = z.object({
  dailyBudgetUsd: z.number().min(0).max(10000).catch(5).default(5),
  maxAutoRunsPerHour: z.number().int().min(1).max(120).catch(12).default(12),
  eventCooldownSec: z.number().int().min(0).max(86400).catch(120).default(120),
  writePolicy: BotWritePolicySchema.catch("confirm").default("confirm"),
  allowedProjectKeys: z
    .array(z.string().trim().min(1).max(200))
    .catch(() => [])
    .default(() => []),
  pausedByGuardrail: z.boolean().catch(false).default(false),
});
export type BotGuardrails = z.infer<typeof BotGuardrailsSchema>;

export const DEFAULT_BOT_GUARDRAILS: BotGuardrails = {
  dailyBudgetUsd: 5,
  maxAutoRunsPerHour: 12,
  eventCooldownSec: 120,
  writePolicy: "confirm",
  allowedProjectKeys: [],
  pausedByGuardrail: false,
};

export const BotDefinitionSchema = z.object({
  id: BotIdSchema,
  name: z.string().trim().min(1).max(80),
  shortName: z.string().trim().min(1).max(24).optional(),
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
  mcpBindings: z
    .array(BotMcpBindingSchema)
    .catch(() => [])
    .default(() => []),
  enabledHostSkillIds: z
    .array(z.string().trim().min(1).max(128))
    .catch(() => [])
    .default(() => []),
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
  createdAt: z.string().trim().min(1),
  updatedAt: z.string().trim().min(1),
});
export type BotDefinition = z.infer<typeof BotDefinitionSchema>;

export const BotRuntimeStatusSchema = z.enum([
  "idle",
  "running",
  "waiting_permission",
  "needs_input",
  "unread",
  "error",
  "paused",
]);
export type BotRuntimeStatus = z.infer<typeof BotRuntimeStatusSchema>;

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
  archivedReason: z.enum(["user", "paseo_archived"]).nullable().optional(),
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
});
export type BotThreadSummary = z.infer<typeof BotThreadSummarySchema>;

export const BotEvolutionTargetSchema = z.enum(["soul", "private_skill"]);
export type BotEvolutionTarget = z.infer<typeof BotEvolutionTargetSchema>;

export const BotEvolutionStatusSchema = z.enum(["pending", "accepted", "rejected"]);
export type BotEvolutionStatus = z.infer<typeof BotEvolutionStatusSchema>;

export const BotEvolutionProposalSchema = z.object({
  proposalId: z.string().trim().min(1).max(64),
  botId: BotIdSchema,
  target: BotEvolutionTargetSchema,
  skillId: BotIdSchema.nullable().default(null),
  title: z.string().trim().min(1).max(120),
  rationale: z.string().trim().min(1).max(2000),
  proposedMarkdown: z.string().min(1).max(65536),
  status: BotEvolutionStatusSchema.catch("pending").default("pending"),
  decisionNote: z.string().trim().max(500).nullable().default(null),
  decidedByMemberId: z.string().trim().max(64).nullable().default(null),
  createdAt: z.string(),
  decidedAt: z.string().nullable().default(null),
});
export type BotEvolutionProposal = z.infer<typeof BotEvolutionProposalSchema>;

export const TextOptimizeFieldKindSchema = z.enum([
  "bot_soul",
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
  unreadThreadCount: z.number().int().nonnegative().optional(),
  threads: z.array(BotThreadSummarySchema).default([]),
  canEdit: z.boolean().default(false),
});
export type BotRuntimeSummary = z.infer<typeof BotRuntimeSummarySchema>;

export const BotMemoryDocSummarySchema = z.object({
  relPath: z.string(),
  bytes: z.number().int().nonnegative(),
  updatedAt: z.string(),
  snippet: z.string().optional(),
});
export type BotMemoryDocSummary = z.infer<typeof BotMemoryDocSummarySchema>;

export const TeamBotsSettingsSchema = z.object({
  bots: z
    .array(BotDefinitionSchema)
    .catch(() => [])
    .default(() => []),
});
export type TeamBotsSettings = z.infer<typeof TeamBotsSettingsSchema>;

export const DEFAULT_TEAM_BOTS_SETTINGS: TeamBotsSettings = {
  bots: [],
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
  },
]);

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

export function resolveBotPlanGateEnabled(bot: Pick<BotDefinition, "planGateEnabled">): boolean {
  return bot.planGateEnabled !== false;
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

const FENCE_LINE_PATTERN = /^\s*(?:```|~~~)/;

export function parseBotReviewVerdict(text: string | null | undefined): BotReviewVerdict | null {
  if (typeof text !== "string" || !text.trim()) {
    return null;
  }
  let inCodeFence = false;
  let matched: BotReviewVerdict | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (FENCE_LINE_PATTERN.test(line)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) {
      continue;
    }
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

export function sortBotsForDock<
  T extends { hostId: string; bot: Pick<BotDefinition, "id" | "name" | "createdAt"> },
>(items: readonly T[], pinnedKeys: readonly string[], customOrder: readonly string[]): T[] {
  const pinnedRank = new Map(pinnedKeys.map((key, idx) => [key, idx]));
  const orderRank = new Map(customOrder.map((key, idx) => [key, idx]));

  return [...items].sort((a, b) => {
    const keyA = makeBotDockKey(a.hostId, a.bot.id);
    const keyB = makeBotDockKey(b.hostId, b.bot.id);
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

export function matchesSimpleCron(expr: string, date: Date): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    return false;
  }
  const [minExpr, hourExpr, domExpr, monExpr, dowExpr] = fields;
  if (!minExpr || !hourExpr || !domExpr || !monExpr || !dowExpr) {
    return false;
  }
  const minute = date.getMinutes();
  const hour = date.getHours();
  const dom = date.getDate();
  const month = date.getMonth() + 1;
  const dow = date.getDay();
  const normalizedDowExpr = dowExpr.replace(/\b7\b/g, "0");

  return (
    matchCronField(minExpr, minute, 0, 59) &&
    matchCronField(hourExpr, hour, 0, 23) &&
    matchCronField(domExpr, dom, 1, 31) &&
    matchCronField(monExpr, month, 1, 12) &&
    matchCronField(normalizedDowExpr, dow, 0, 6)
  );
}

function parseHHMMToMinutes(hhmm: string | undefined): number | null {
  if (!hhmm) return null;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm.trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function isWithinQuietHours(date: Date, startHHMM?: string, endHHMM?: string): boolean {
  const start = parseHHMMToMinutes(startHHMM);
  const end = parseHHMMToMinutes(endHHMM);
  if (start === null || end === null || start === end) {
    return false;
  }
  const current = date.getHours() * 60 + date.getMinutes();
  if (start < end) {
    return current >= start && current < end;
  }
  return current >= start || current < end;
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
    enabled: true,
    prompt: [
      `Run a focused periodic learning cycle for bot '${bot.name}' (${bot.id}).`,
      "1. Call bot_recent_work_digest(days=7) to review recent user-agent sessions, repeated corrections/failures, and permission patterns.",
      "2. Call bot_memory_read('MEMORY.md') and bot_memory_read('memory/anti-preferences.md') (ignore missing files).",
      "3. Summarize project details and durable takeaways into memory/digest-<YYYY-MM-DD>.md via bot_memory_write(target='archive').",
      "4. Auto-merge & deduplicate stable workflow rules and user preferences into MEMORY.md via bot_memory_write(target='core', mode='replace'), pruning outdated items to fit within coreMemoryMaxBytes.",
      "5. If you discover a repeatable SOP worth turning into a skill OR a role rule improvement for SOUL.md (and it does not conflict with memory/anti-preferences.md), submit it with bot_propose_evolution for user approval instead of editing SOUL.md directly.",
    ].join("\n"),
  };
}

const DURABLE_PREFERENCE_REGEX =
  /(?:记住|以后都|以后请|以后不要|不要再|永远不要|默认用|默认使用|习惯用|偏好|remember\s+to|always\s+use|from\s+now\s+on|never\s+use|prefer\s+to)/i;

const AUTOMATED_PROMPT_PREFIX_REGEX = /^\[(?:Scheduled:|Event:|Manual Run|dispatched by bot:)/i;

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
  if (norm === "auto") {
    return 3;
  }
  if (
    norm === "full-access" ||
    norm === "full_access" ||
    norm === "bypass_permissions" ||
    norm === "bypasspermissions" ||
    norm === "yolo" ||
    norm === "unattended"
  ) {
    return 4;
  }
  return null;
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
