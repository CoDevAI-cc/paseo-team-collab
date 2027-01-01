import {
  BotTaskAutoDecisionSummarySchema,
  BotTaskDecisionSchema,
  DecisionPrecedentSchema,
  DecisionProxyModeSchema,
} from "./decision-proxy.js";
import { BotRoutingPolicySchema } from "./model-routing.js";
import { definePermittedRpc, definePermittedSubscription } from "./rpc-permissions.js";
import { z } from "zod";
import {
  BotTaskAcceptanceCriterionInputSchema,
  BotTaskChangeEventSchema,
  BotTaskDelegationRunSchema,
  BotTaskDeliverableInputSchema,
  BotTaskDetailSchema,
  BotTaskIconKeySchema,
  BotTaskIdSchema,
  BotTaskLinkKindSchema,
  BotTaskLinkRelationSchema,
  BotTaskLingeringAgentSchema,
  BotTaskListCountsSchema,
  BotTaskListDirectionSchema,
  BotTaskPrioritySchema,
  BotTaskRecordSchema,
  BotTaskStatusSchema,
} from "./bot-tasks.js";
import {
  BOT_GRAPH_TASK_FLOW_MAX_ROOTS,
  BotGraphTaskFlowPayloadSchema,
  BotGraphTopologyModeSchema,
  BotGraphTopologyPayloadSchema,
} from "./bot-graph-model.js";
import { DelegationFooterStateSnapshotSchema } from "./delegation-card-model.js";
import {
  BotAttachmentRoleSchema,
  BotAutoAttachModeSchema,
  BotAvatarSchema,
  BotBuiltinToolGroupSchema,
  BotDefinitionSchema,
  BotDelegationRecordSchema,
  BotEventSubscriptionSchema,
  BotEvolutionConflictDetailSchema,
  BotEvolutionHistoryItemSchema,
  BotEvolutionHistoryStatusSchema,
  BotEvolutionPendingItemSchema,
  BotEvolutionProposalSchema,
  BotEvolutionRiskTierSchema,
  BotEvolutionTargetSchema,
  BotGuardrailStatusSchema,
  BotGuardrailsSchema,
  BotHubBindingSchema,
  BotIdSchema,
  BotInboxActivityItemSchema,
  BotInboxEvolutionItemSchema,
  BotInboxNeedsInputItemSchema,
  BotKnowledgeDocSummarySchema,
  BotKnowledgePolicySchema,
  BotKnowledgeScopeSchema,
  BotMcpBindingSchema,
  BotMcpServerEntrySchema,
  BotMcpTransportSchema,
  BotMemoryDocSummarySchema,
  BotQuickActionsInputSchema,
  BotMemoryPolicySchema,
  BotProfileScopeSchema,
  BotRuntimeSummarySchema,
  BotScheduleSchema,
  BotScheduleThreadModeSchema,
  BotScheduleThreadRotationSchema,
  BotScopeSchema,
  BotSkillSummarySchema,
  BotTemplateIdSchema,
  BotThreadSummarySchema,
  BotTriggerRunRecordSchema,
  BotWebhookChannelSchema,
  BuiltinSkillInstallStatusSchema,
  BuiltinSkillToolGroupSchema,
  TeamMemberIdSchema,
  TextOptimizeFieldKindSchema,
} from "./bots.js";

const ActorMemberIdInput = z.string().trim().min(1).max(64).nullable().optional();

const SecretValuesMapInput = z
  .record(z.string().trim().min(1).max(128), z.string().max(8192))
  .optional();

export const teamCollabBotsListRpc = definePermittedRpc({
  name: "team_collab.bots.list.request",
  permissions: ["daemon.read", "workspace.read"],
  input: z
    .object({
      actorMemberId: ActorMemberIdInput,
    })
    .optional()
    .default({}),
  output: z.object({
    hostId: z.string(),
    bots: z.array(BotRuntimeSummarySchema),
  }),
});
export type TeamCollabBotsListInput = z.infer<typeof teamCollabBotsListRpc.input>;
export type TeamCollabBotsListOutput = z.infer<typeof teamCollabBotsListRpc.output>;

export const teamCollabBotsInboxRpc = definePermittedRpc({
  name: "team_collab.bots.inbox.request",
  permissions: ["workspace.read"],
  input: z
    .object({
      actorMemberId: ActorMemberIdInput,
      sinceHours: z.number().int().min(1).max(72).default(24),
    })
    .optional()
    .default({ sinceHours: 24 }),
  output: z.object({
    hostId: z.string(),
    pendingEvolution: z.array(BotInboxEvolutionItemSchema).max(200),
    needsInput: z.array(BotInboxNeedsInputItemSchema).max(200),
    activities: z.array(BotInboxActivityItemSchema).max(100),
  }),
});
export type TeamCollabBotsInboxInput = z.infer<typeof teamCollabBotsInboxRpc.input>;
export type TeamCollabBotsInboxOutput = z.infer<typeof teamCollabBotsInboxRpc.output>;

export const teamCollabBotsGetRpc = definePermittedRpc({
  name: "team_collab.bots.get.request",
  permissions: ["daemon.read", "workspace.read"],
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: ActorMemberIdInput,
  }),
  output: z.object({
    found: z.boolean(),
    summary: BotRuntimeSummarySchema.nullable().default(null),
  }),
});
export type TeamCollabBotsGetInput = z.infer<typeof teamCollabBotsGetRpc.input>;
export type TeamCollabBotsGetOutput = z.infer<typeof teamCollabBotsGetRpc.output>;

export const TeamCollabBotsCreateInputSchema = z.object({
  id: BotIdSchema.optional(),
  name: z.string().trim().min(1).max(80),
  shortName: z.string().trim().min(1).max(24).optional(),
  officeRoom: z.string().trim().min(1).max(64).optional(),
  roleLabel: z.string().trim().min(1).max(40).optional(),
  description: z.string().trim().max(400).optional(),
  templateId: BotTemplateIdSchema.default("conductor"),
  avatar: BotAvatarSchema.optional(),
  avatarDataUri: z
    .string()
    .max(512 * 1024)
    .nullable()
    .optional(),
  scope: BotScopeSchema.default("personal"),
  actorMemberId: z.string().trim().min(1).max(64),
  teamSlug: z.string().trim().min(1).max(32).nullable().optional(),
  maintainerMemberIds: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
  provider: z.string().trim().min(1).max(120).optional(),
  model: z.string().trim().min(1).max(160).optional(),
  thinkingOptionId: z.string().trim().min(1).max(64).optional(),
  soulMarkdown: z.string().max(65536).optional(),
  agentsMarkdown: z.string().max(65536).optional(),
  userMarkdown: z.string().max(32768).optional(),
  coreMemoryMarkdown: z.string().max(65536).optional(),
  memoryPolicy: BotMemoryPolicySchema.optional(),
  knowledgePolicy: BotKnowledgePolicySchema.optional(),
  mcpBindings: z.array(BotMcpBindingSchema).max(32).optional(),
  enabledHostSkillIds: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
  disabledBuiltinSkillIds: z.array(BotIdSchema).max(50).optional(),
  enabledBuiltinToolGroups: z.array(BotBuiltinToolGroupSchema).max(10).optional(),
  webhooks: z.array(BotWebhookChannelSchema).max(20).optional(),
  schedules: z.array(BotScheduleSchema).max(20).optional(),
  enablePeriodicLearning: z.boolean().optional(),
  eventSubscriptions: z.array(BotEventSubscriptionSchema).max(20).optional(),
  guardrails: BotGuardrailsSchema.optional(),
  autoAttachToAgents: BotAutoAttachModeSchema.optional(),
  defaultAttachmentRole: BotAttachmentRoleSchema.optional(),
  planGateEnabled: z.boolean().optional(),
  hidden: z.boolean().optional(),
  isPrimaryPersonalBot: z.boolean().optional(),
  allowedDelegateBotIds: z.array(BotIdSchema).max(32).optional(),
  routingPolicy: BotRoutingPolicySchema.optional(),
  quickActions: BotQuickActionsInputSchema.optional(),
  inlineSecretValues: SecretValuesMapInput,
});

export const teamCollabBotsCreateRpc = definePermittedRpc({
  name: "team_collab.bots.create.request",
  permissions: ["daemon.manage"],
  input: TeamCollabBotsCreateInputSchema,
  output: z.object({
    ok: z.boolean(),
    summary: BotRuntimeSummarySchema,
  }),
});
export type TeamCollabBotsCreateInput = z.infer<typeof teamCollabBotsCreateRpc.input>;
export type TeamCollabBotsCreateOutput = z.infer<typeof teamCollabBotsCreateRpc.output>;

export const teamCollabBotsUpdateRpc = definePermittedRpc({
  name: "team_collab.bots.update.request",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(80).optional(),
    shortName: z.string().trim().min(1).max(24).nullable().optional(),
    officeRoom: z.string().trim().min(1).max(64).nullable().optional(),
    roleLabel: z.string().trim().min(1).max(40).nullable().optional(),
    description: z.string().trim().max(400).nullable().optional(),
    avatar: BotAvatarSchema.optional(),
    scope: BotScopeSchema.optional(),
    teamSlug: z.string().trim().min(1).max(32).nullable().optional(),
    maintainerMemberIds: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
    provider: z.string().trim().min(1).max(120).nullable().optional(),
    model: z.string().trim().min(1).max(160).nullable().optional(),
    thinkingOptionId: z.string().trim().min(1).max(64).nullable().optional(),
    memoryPolicy: BotMemoryPolicySchema.optional(),
    knowledgePolicy: BotKnowledgePolicySchema.optional(),
    mcpBindings: z.array(BotMcpBindingSchema).max(32).optional(),
    enabledHostSkillIds: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
    disabledBuiltinSkillIds: z.array(BotIdSchema).max(50).optional(),
    enabledBuiltinToolGroups: z.array(BotBuiltinToolGroupSchema).max(10).optional(),
    webhooks: z.array(BotWebhookChannelSchema).max(20).optional(),
    schedules: z.array(BotScheduleSchema).max(20).optional(),
    eventSubscriptions: z.array(BotEventSubscriptionSchema).max(20).optional(),
    guardrails: BotGuardrailsSchema.optional(),
    autoAttachToAgents: BotAutoAttachModeSchema.optional(),
    defaultAttachmentRole: BotAttachmentRoleSchema.optional(),
    planGateEnabled: z.boolean().optional(),
    hidden: z.boolean().optional(),
    isPrimaryPersonalBot: z.boolean().optional(),
    allowedDelegateBotIds: z.array(BotIdSchema).max(32).optional(),
    routingPolicy: BotRoutingPolicySchema.nullable().optional(),
    quickActions: BotQuickActionsInputSchema.nullable().optional(),
    inlineSecretValues: SecretValuesMapInput,
  }),
  output: z.object({
    ok: z.boolean(),
    summary: BotRuntimeSummarySchema,
  }),
});
export type TeamCollabBotsUpdateInput = z.infer<typeof teamCollabBotsUpdateRpc.input>;
export type TeamCollabBotsUpdateOutput = z.infer<typeof teamCollabBotsUpdateRpc.output>;

export const teamCollabBotsDeleteRpc = definePermittedRpc({
  name: "team_collab.bots.delete.request",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: z.string().trim().min(1).max(64),
  }),
  output: z.object({
    ok: z.boolean(),
    deleted: z.boolean(),
    botId: z.string(),
  }),
});
export type TeamCollabBotsDeleteInput = z.infer<typeof teamCollabBotsDeleteRpc.input>;
export type TeamCollabBotsDeleteOutput = z.infer<typeof teamCollabBotsDeleteRpc.output>;

export const teamCollabBotsEnsurePrimaryRpc = definePermittedRpc({
  name: "team_collab.bots.ensure_primary.request",
  permissions: ["workspace.write"],
  input: z.object({
    actorMemberId: z.string().trim().min(1).max(64),
    claimBotId: BotIdSchema.nullable().optional(),
    createIfMissing: z.boolean().default(true),
    provider: z.string().trim().min(1).max(120).optional(),
    model: z.string().trim().min(1).max(160).optional(),
    thinkingOptionId: z.string().trim().min(1).max(64).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    created: z.boolean(),
    summary: BotRuntimeSummarySchema.nullable().default(null),
  }),
});
export type TeamCollabBotsEnsurePrimaryInput = z.infer<typeof teamCollabBotsEnsurePrimaryRpc.input>;
export type TeamCollabBotsEnsurePrimaryOutput = z.infer<
  typeof teamCollabBotsEnsurePrimaryRpc.output
>;

export const BotKnowledgeTargetSchema = z.object({
  scope: BotKnowledgeScopeSchema,
  scopeId: z.string().trim().min(1).max(64).nullable().default(null),
});
export type BotKnowledgeTarget = z.infer<typeof BotKnowledgeTargetSchema>;

export const teamCollabBotsBrainReadRpc = definePermittedRpc({
  name: "team_collab.bots.brain_read.request",
  permissions: ["workspace.read"],
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: ActorMemberIdInput,
  }),
  output: z.object({
    bot: BotDefinitionSchema,
    hostId: z.string(),
    canEdit: z.boolean(),
    soulMarkdown: z.string(),
    agentsMarkdown: z.string().optional(),
    agentsIsDefault: z.boolean().optional(),
    userMarkdown: z.string().optional(),
    inheritedProfileScope: BotProfileScopeSchema.nullable().optional(),
    inheritedProfileId: z.string().nullable().optional(),
    inheritedProfileMarkdown: z.string().optional(),
    coreMemoryMarkdown: z.string(),
    coreMemoryBytes: z.number().int().nonnegative(),
    memoryDocs: z.array(BotMemoryDocSummarySchema),
    knowledgeDocs: z.array(BotKnowledgeDocSummarySchema).optional(),
    writableKnowledgeTargets: z.array(BotKnowledgeTargetSchema).optional(),
    mcpTemplates: z.array(BotMcpServerEntrySchema),
    configuredSecretKeys: z.array(z.string()),
    threads: z.array(BotThreadSummarySchema),
    archivedThreads: z.array(BotThreadSummarySchema).default([]),
    evolutionProposals: z.array(BotEvolutionProposalSchema).default([]),
    skills: z.array(BotSkillSummarySchema).default([]),
    guardrailStatus: BotGuardrailStatusSchema.optional(),
    recentRuns: z.array(BotTriggerRunRecordSchema).default([]),
  }),
});
export type TeamCollabBotsBrainReadInput = z.infer<typeof teamCollabBotsBrainReadRpc.input>;
export type TeamCollabBotsBrainReadOutput = z.infer<typeof teamCollabBotsBrainReadRpc.output>;

export const teamCollabBotsBrainSaveRpc = definePermittedRpc({
  name: "team_collab.bots.brain_save.request",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: z.string().trim().min(1).max(64),
    soulMarkdown: z.string().max(65536).optional(),
    agentsMarkdown: z.string().max(65536).optional(),
    userMarkdown: z.string().max(32768).optional(),
    coreMemoryMarkdown: z.string().max(65536).optional(),
    archiveRelPath: z.string().trim().min(1).max(160).optional(),
    archiveContent: z.string().max(131072).optional(),
    memoryPolicy: BotMemoryPolicySchema.optional(),
    knowledgePolicy: BotKnowledgePolicySchema.optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    bot: BotDefinitionSchema,
    coreMemoryBytes: z.number().int().nonnegative(),
    memoryDocs: z.array(BotMemoryDocSummarySchema),
  }),
});
export type TeamCollabBotsBrainSaveInput = z.infer<typeof teamCollabBotsBrainSaveRpc.input>;
export type TeamCollabBotsBrainSaveOutput = z.infer<typeof teamCollabBotsBrainSaveRpc.output>;

export const teamCollabBotsMemorySearchRpc = definePermittedRpc({
  name: "team_collab.bots.memory_search.request",
  permissions: ["workspace.read"],
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: ActorMemberIdInput,
    query: z.string().max(256).default(""),
    limit: z.number().int().min(1).max(50).default(20),
  }),
  output: z.object({
    hits: z.array(
      z.object({
        relPath: z.string(),
        snippet: z.string(),
        updatedAt: z.string(),
        bytes: z.number().int().nonnegative(),
      }),
    ),
  }),
});
export type TeamCollabBotsMemorySearchInput = z.infer<typeof teamCollabBotsMemorySearchRpc.input>;
export type TeamCollabBotsMemorySearchOutput = z.infer<typeof teamCollabBotsMemorySearchRpc.output>;

export const teamCollabBotsMemoryDeleteRpc = definePermittedRpc({
  name: "team_collab.bots.memory_delete.request",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: z.string().trim().min(1).max(64),
    relPath: z.string().trim().min(1).max(160),
  }),
  output: z.object({
    ok: z.boolean(),
    deleted: z.boolean(),
    memoryDocs: z.array(BotMemoryDocSummarySchema),
  }),
});
export type TeamCollabBotsMemoryDeleteInput = z.infer<typeof teamCollabBotsMemoryDeleteRpc.input>;
export type TeamCollabBotsMemoryDeleteOutput = z.infer<typeof teamCollabBotsMemoryDeleteRpc.output>;

export const teamCollabBotsAvatarUploadRpc = definePermittedRpc({
  name: "team_collab.bots.avatar_upload.request",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: z.string().trim().min(1).max(64),
    dataUri: z
      .string()
      .max(512 * 1024)
      .nullable(),
  }),
  output: z.object({
    ok: z.boolean(),
    avatarDataUri: z.string().nullable(),
    summary: BotRuntimeSummarySchema,
  }),
});
export type TeamCollabBotsAvatarUploadInput = z.infer<typeof teamCollabBotsAvatarUploadRpc.input>;
export type TeamCollabBotsAvatarUploadOutput = z.infer<typeof teamCollabBotsAvatarUploadRpc.output>;

export const teamCollabBotsThreadCreateRpc = definePermittedRpc({
  name: "team_collab.bots.thread_create.request",
  permissions: ["workspace.write"],
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: z.string().trim().min(1).max(64),
    title: z.string().trim().min(1).max(120).optional(),
    rolloverFromThreadId: z.string().trim().min(1).max(128).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    thread: BotThreadSummarySchema,
  }),
});
export type TeamCollabBotsThreadCreateInput = z.infer<typeof teamCollabBotsThreadCreateRpc.input>;
export type TeamCollabBotsThreadCreateOutput = z.infer<typeof teamCollabBotsThreadCreateRpc.output>;

export const teamCollabBotsSendRpc = definePermittedRpc({
  name: "team_collab.bots.send.request",
  permissions: ["workspace.write"],
  input: z.object({
    botId: BotIdSchema,
    threadId: z.string().trim().min(1).max(128).optional(),
    actorMemberId: ActorMemberIdInput,
    text: z.string().trim().min(1).max(32768),
  }),
  output: z.object({
    ok: z.boolean(),
    threadId: z.string(),
    agentId: z.string(),
  }),
});
export type TeamCollabBotsSendInput = z.infer<typeof teamCollabBotsSendRpc.input>;
export type TeamCollabBotsSendOutput = z.infer<typeof teamCollabBotsSendRpc.output>;

export const teamCollabMcpRegistryListRpc = definePermittedRpc({
  name: "team_collab.mcp.registry_list.request",
  permissions: ["daemon.read", "workspace.read"],
  input: z.object({}).optional().default({}),
  output: z.object({
    templates: z.array(BotMcpServerEntrySchema),
    configuredSecretKeys: z.array(z.string()),
  }),
});
export type TeamCollabMcpRegistryListOutput = z.infer<typeof teamCollabMcpRegistryListRpc.output>;

export const teamCollabMcpRegistryUpsertRpc = definePermittedRpc({
  name: "team_collab.mcp.registry_upsert.request",
  permissions: ["daemon.manage"],
  input: z.object({
    template: BotMcpServerEntrySchema,
    secretValues: SecretValuesMapInput,
  }),
  output: z.object({
    ok: z.boolean(),
    templates: z.array(BotMcpServerEntrySchema),
    configuredSecretKeys: z.array(z.string()),
  }),
});
export type TeamCollabMcpRegistryUpsertInput = z.infer<typeof teamCollabMcpRegistryUpsertRpc.input>;
export type TeamCollabMcpRegistryUpsertOutput = z.infer<
  typeof teamCollabMcpRegistryUpsertRpc.output
>;

export const teamCollabMcpRegistryRemoveRpc = definePermittedRpc({
  name: "team_collab.mcp.registry_remove.request",
  permissions: ["daemon.manage"],
  input: z.object({
    templateId: BotIdSchema,
    deleteSecretKeys: z.array(z.string().trim().min(1).max(128)).max(20).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    removed: z.boolean(),
    templates: z.array(BotMcpServerEntrySchema),
    configuredSecretKeys: z.array(z.string()),
  }),
});
export type TeamCollabMcpRegistryRemoveInput = z.infer<typeof teamCollabMcpRegistryRemoveRpc.input>;
export type TeamCollabMcpRegistryRemoveOutput = z.infer<
  typeof teamCollabMcpRegistryRemoveRpc.output
>;

export const teamCollabMcpRegistryTestRpc = definePermittedRpc({
  name: "team_collab.mcp.registry_test.request",
  permissions: ["daemon.manage"],
  input: z.object({
    templateId: BotIdSchema,
  }),
  output: z.object({
    ok: z.boolean(),
    transport: BotMcpTransportSchema,
    statusCode: z.number().int().nullable().default(null),
    latencyMs: z.number().int().nonnegative(),
    serverName: z.string().nullable().default(null),
    protocolVersion: z.string().nullable().default(null),
    toolCount: z.number().int().nonnegative().nullable().default(null),
    toolNames: z.array(z.string()).max(12).default([]),
    error: z.string().nullable().default(null),
  }),
});
export type TeamCollabMcpRegistryTestInput = z.infer<typeof teamCollabMcpRegistryTestRpc.input>;
export type TeamCollabMcpRegistryTestOutput = z.infer<typeof teamCollabMcpRegistryTestRpc.output>;

export const teamCollabBotsSkillSaveRpc = definePermittedRpc({
  name: "team_collab.bots.skill_save.request",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: z.string().trim().min(1).max(64),
    skillId: BotIdSchema,
    markdown: z.string().max(131072),
  }),
  output: z.object({
    ok: z.boolean(),
    skills: z.array(BotSkillSummarySchema),
  }),
});
export type TeamCollabBotsSkillSaveInput = z.infer<typeof teamCollabBotsSkillSaveRpc.input>;
export type TeamCollabBotsSkillSaveOutput = z.infer<typeof teamCollabBotsSkillSaveRpc.output>;

export const teamCollabBotsSkillDeleteRpc = definePermittedRpc({
  name: "team_collab.bots.skill_delete.request",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: z.string().trim().min(1).max(64),
    skillId: BotIdSchema,
  }),
  output: z.object({
    ok: z.boolean(),
    deleted: z.boolean(),
    skills: z.array(BotSkillSummarySchema),
  }),
});
export type TeamCollabBotsSkillDeleteInput = z.infer<typeof teamCollabBotsSkillDeleteRpc.input>;
export type TeamCollabBotsSkillDeleteOutput = z.infer<typeof teamCollabBotsSkillDeleteRpc.output>;

export const teamCollabBotsTriggerRunRpc = definePermittedRpc({
  name: "team_collab.bots.trigger_run.request",
  permissions: ["automation.manage", "daemon.manage"],
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: z.string().trim().min(1).max(64),
    scheduleId: BotIdSchema.optional(),
    prompt: z.string().trim().min(1).max(4000).optional(),
    threadMode: BotScheduleThreadModeSchema.optional(),
    threadRotation: BotScheduleThreadRotationSchema.catch("none").optional(),
    dedicatedTriggerId: BotIdSchema.optional(),
    dedicatedTitle: z.string().trim().min(1).max(100).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    run: BotTriggerRunRecordSchema,
  }),
});
export type TeamCollabBotsTriggerRunInput = z.infer<typeof teamCollabBotsTriggerRunRpc.input>;
export type TeamCollabBotsTriggerRunOutput = z.infer<typeof teamCollabBotsTriggerRunRpc.output>;

export const teamCollabBotsGuardrailResetRpc = definePermittedRpc({
  name: "team_collab.bots.guardrail_reset.request",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: z.string().trim().min(1).max(64),
  }),
  output: z.object({
    ok: z.boolean(),
    summary: BotRuntimeSummarySchema,
    guardrailStatus: BotGuardrailStatusSchema,
  }),
});
export type TeamCollabBotsGuardrailResetInput = z.infer<
  typeof teamCollabBotsGuardrailResetRpc.input
>;
export type TeamCollabBotsGuardrailResetOutput = z.infer<
  typeof teamCollabBotsGuardrailResetRpc.output
>;

export const teamCollabBotsWebhookTestRpc = definePermittedRpc({
  name: "team_collab.bots.webhook_test.request",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: z.string().trim().min(1).max(64),
    channelId: BotIdSchema,
    message: z.string().trim().max(500).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    statusCode: z.number().int().nullable().default(null),
    error: z.string().nullable().default(null),
  }),
});
export type TeamCollabBotsWebhookTestInput = z.infer<typeof teamCollabBotsWebhookTestRpc.input>;
export type TeamCollabBotsWebhookTestOutput = z.infer<typeof teamCollabBotsWebhookTestRpc.output>;

export const teamCollabBotsThreadUpdateRpc = definePermittedRpc({
  name: "team_collab.bots.thread_update.request",
  permissions: ["workspace.write"],
  input: z.object({
    botId: BotIdSchema,
    threadId: z.string().trim().min(1).max(128),
    actorMemberId: z.string().trim().min(1).max(64),
    title: z.string().trim().min(1).max(120).optional(),
    archived: z.boolean().optional(),
    pinned: z.boolean().optional(),
    setPrimary: z.boolean().optional(),
    syncWritePolicyMode: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    thread: BotThreadSummarySchema,
    activeThreads: z.array(BotThreadSummarySchema),
    archivedThreads: z.array(BotThreadSummarySchema),
  }),
});
export type TeamCollabBotsThreadUpdateInput = z.infer<typeof teamCollabBotsThreadUpdateRpc.input>;
export type TeamCollabBotsThreadUpdateOutput = z.infer<typeof teamCollabBotsThreadUpdateRpc.output>;

export const teamCollabBotsThreadsBatchArchiveRpc = definePermittedRpc({
  name: "team_collab.bots.threads_batch_archive.request",
  permissions: ["workspace.write"],
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: z.string().trim().min(1).max(64),
    mode: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("ids"),
        threadIds: z.array(z.string().trim().min(1).max(128)).min(1).max(200),
      }),
      z.object({
        kind: z.literal("settled"),
      }),
    ]),
    reason: z.literal("user").default("user"),
  }),
  output: z.object({
    ok: z.boolean(),
    archivedThreadIds: z.array(z.string()),
    failed: z.array(
      z.object({
        threadId: z.string(),
        error: z.string(),
      }),
    ),
    activeThreads: z.array(BotThreadSummarySchema),
    archivedThreads: z.array(BotThreadSummarySchema),
  }),
});
export type TeamCollabBotsThreadsBatchArchiveInput = z.infer<
  typeof teamCollabBotsThreadsBatchArchiveRpc.input
>;
export type TeamCollabBotsThreadsBatchArchiveOutput = z.infer<
  typeof teamCollabBotsThreadsBatchArchiveRpc.output
>;

export const teamCollabBotsEvolutionResolveRpc = definePermittedRpc({
  name: "team_collab.bots.evolution_resolve.request",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: BotIdSchema,
    proposalId: z.string().trim().min(1).max(64),
    actorMemberId: z.string().trim().min(1).max(64),
    decision: z.enum(["accept", "reject", "supersede"]),
    editedMarkdown: z.string().min(1).max(65536).optional(),
    expectedCurrentSha256: z.string().max(128).optional(),
    forceConflicted: z.boolean().optional(),
    decisionNote: z.string().trim().max(500).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    proposal: BotEvolutionProposalSchema,
    proposals: z.array(BotEvolutionProposalSchema),
    conflict: BotEvolutionConflictDetailSchema.optional(),
  }),
});
export type TeamCollabBotsEvolutionResolveInput = z.infer<
  typeof teamCollabBotsEvolutionResolveRpc.input
>;
export type TeamCollabBotsEvolutionResolveOutput = z.infer<
  typeof teamCollabBotsEvolutionResolveRpc.output
>;

export const teamCollabBotsEvolutionListPendingRpc = definePermittedRpc({
  name: "team_collab.bots.evolution_list_pending.request",
  permissions: ["workspace.read"],
  input: z
    .object({
      actorMemberId: ActorMemberIdInput,
      botId: BotIdSchema.optional(),
      target: BotEvolutionTargetSchema.optional(),
      riskTier: BotEvolutionRiskTierSchema.optional(),
    })
    .optional()
    .default({}),
  output: z.object({
    hostId: z.string(),
    items: z.array(BotEvolutionPendingItemSchema),
  }),
});
export type TeamCollabBotsEvolutionListPendingInput = z.infer<
  typeof teamCollabBotsEvolutionListPendingRpc.input
>;
export type TeamCollabBotsEvolutionListPendingOutput = z.infer<
  typeof teamCollabBotsEvolutionListPendingRpc.output
>;

export const teamCollabBotsEvolutionBatchAcceptRpc = definePermittedRpc({
  name: "team_collab.bots.evolution_batch_accept.request",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: BotIdSchema,
    proposalIds: z.array(z.string().trim().min(1).max(64)).min(1).max(100),
    actorMemberId: z.string().trim().min(1).max(64),
    decisionNote: z.string().trim().max(500).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    accepted: z.array(BotEvolutionProposalSchema),
    proposals: z.array(BotEvolutionProposalSchema),
  }),
});
export type TeamCollabBotsEvolutionBatchAcceptInput = z.infer<
  typeof teamCollabBotsEvolutionBatchAcceptRpc.input
>;
export type TeamCollabBotsEvolutionBatchAcceptOutput = z.infer<
  typeof teamCollabBotsEvolutionBatchAcceptRpc.output
>;

export const teamCollabBotsEvolutionBatchDecideRpc = definePermittedRpc({
  name: "team_collab.bots.evolution_batch_decide.request",
  permissions: ["daemon.manage"],
  input: z.object({
    items: z
      .array(
        z.object({
          botId: BotIdSchema.optional(),
          proposalId: z.string().trim().min(1).max(64),
          expectedCurrentSha256: z.string().max(128).optional(),
        }),
      )
      .min(1)
      .max(100),
    actorMemberId: z.string().trim().min(1).max(64),
    decision: z.enum(["accept", "reject", "supersede"]),
    confirmHighRisk: z.boolean().optional(),
    decisionNote: z.string().trim().max(500).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    decided: z.array(BotEvolutionProposalSchema),
    conflicts: z.array(BotEvolutionConflictDetailSchema).default([]),
  }),
});
export type TeamCollabBotsEvolutionBatchDecideInput = z.infer<
  typeof teamCollabBotsEvolutionBatchDecideRpc.input
>;
export type TeamCollabBotsEvolutionBatchDecideOutput = z.infer<
  typeof teamCollabBotsEvolutionBatchDecideRpc.output
>;

export const teamCollabBotsEvolutionListHistoryRpc = definePermittedRpc({
  name: "team_collab.bots.evolution_list_history.request",
  permissions: ["workspace.read"],
  input: z
    .object({
      actorMemberId: ActorMemberIdInput,
      botId: BotIdSchema.optional(),
      status: BotEvolutionHistoryStatusSchema.optional(),
      target: BotEvolutionTargetSchema.optional(),
      risk: BotEvolutionRiskTierSchema.optional(),
      from: z.string().trim().max(64).optional(),
      to: z.string().trim().max(64).optional(),
      limit: z.number().int().min(1).max(200).optional(),
    })
    .optional()
    .default({}),
  output: z.object({
    hostId: z.string(),
    items: z.array(BotEvolutionHistoryItemSchema),
  }),
});
export type TeamCollabBotsEvolutionListHistoryInput = z.infer<
  typeof teamCollabBotsEvolutionListHistoryRpc.input
>;
export type TeamCollabBotsEvolutionListHistoryOutput = z.infer<
  typeof teamCollabBotsEvolutionListHistoryRpc.output
>;

export const teamCollabBotsEvolutionRollbackRpc = definePermittedRpc({
  name: "team_collab.bots.evolution_rollback.request",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: BotIdSchema,
    proposalId: z.string().trim().min(1).max(64),
    actorMemberId: z.string().trim().min(1).max(64),
    decisionNote: z.string().trim().max(500).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    proposal: BotEvolutionProposalSchema,
    proposals: z.array(BotEvolutionProposalSchema),
    conflict: BotEvolutionConflictDetailSchema.optional(),
  }),
});
export type TeamCollabBotsEvolutionRollbackInput = z.infer<
  typeof teamCollabBotsEvolutionRollbackRpc.input
>;
export type TeamCollabBotsEvolutionRollbackOutput = z.infer<
  typeof teamCollabBotsEvolutionRollbackRpc.output
>;

export const teamCollabTextOptimizeRpc = definePermittedRpc({
  name: "team_collab.text.optimize.request",
  permissions: ["workspace.write"],
  input: z.object({
    fieldKind: TextOptimizeFieldKindSchema,
    currentText: z.string().max(65536).default(""),
    instruction: z.string().trim().max(1000).optional(),
    locale: z.enum(["en", "zh-CN"]).optional(),
    botId: BotIdSchema.optional(),
    actorMemberId: z.string().trim().min(1).max(64).optional(),
    contextHints: z
      .record(z.string().max(64), z.string().max(1000))
      .refine((hints) => Object.keys(hints).length <= 20, "Too many context hints")
      .optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    optimizedText: z.string(),
    summary: z.string(),
    providerUsed: z.string().nullable().default(null),
    error: z.string().nullable().default(null),
  }),
});
export type TeamCollabTextOptimizeInput = z.infer<typeof teamCollabTextOptimizeRpc.input>;
export type TeamCollabTextOptimizeOutput = z.infer<typeof teamCollabTextOptimizeRpc.output>;

export const teamCollabBotsMarkReadRpc = definePermittedRpc({
  name: "team_collab.bots.mark_read.request",
  permissions: ["workspace.write"],
  input: z.object({
    botId: BotIdSchema,
    threadId: z.string().trim().min(1).max(128).optional(),
    actorMemberId: ActorMemberIdInput,
  }),
  output: z.object({
    ok: z.boolean(),
    summary: BotRuntimeSummarySchema.nullable().default(null),
  }),
});
export type TeamCollabBotsMarkReadInput = z.infer<typeof teamCollabBotsMarkReadRpc.input>;
export type TeamCollabBotsMarkReadOutput = z.infer<typeof teamCollabBotsMarkReadRpc.output>;

export const teamCollabAgentBotsGetRpc = definePermittedRpc({
  name: "team_collab.agent_bots.get.request",
  permissions: ["workspace.read"],
  input: z.object({
    agentId: z.string().trim().min(1).max(128),
    actorMemberId: ActorMemberIdInput,
  }),
  output: z.object({
    hostId: z.string(),
    agentId: z.string(),
    attachedBotIds: z.array(BotIdSchema),
    attachedBotRoles: z.record(z.string(), BotAttachmentRoleSchema).default({}),
    attachedBots: z.array(BotRuntimeSummarySchema),
    availableBots: z.array(BotRuntimeSummarySchema),
    delegations: z.array(BotDelegationRecordSchema),
    ownerClaimed: z.boolean().default(true),
    pendingReload: z.boolean().default(false),
  }),
});
export type TeamCollabAgentBotsGetInput = z.infer<typeof teamCollabAgentBotsGetRpc.input>;
export type TeamCollabAgentBotsGetOutput = z.infer<typeof teamCollabAgentBotsGetRpc.output>;

export const teamCollabAgentBotsSetRpc = definePermittedRpc({
  name: "team_collab.agent_bots.set.request",
  permissions: ["workspace.write"],
  input: z.object({
    agentId: z.string().trim().min(1).max(128).optional(),
    syncNonce: z.string().trim().min(1).max(128).optional(),
    botIds: z.array(BotIdSchema).max(20),
    botRoles: z.record(z.string(), BotAttachmentRoleSchema).optional(),
    forceReload: z.boolean().optional(),
    actorMemberId: ActorMemberIdInput,
  }),
  output: z.object({
    ok: z.boolean(),
    hostId: z.string(),
    agentId: z.string().nullable().default(null),
    attachedBotIds: z.array(BotIdSchema),
    attachedBotRoles: z.record(z.string(), BotAttachmentRoleSchema).default({}),
    attachedBots: z.array(BotRuntimeSummarySchema),
    reloadStatus: z.enum([
      "live",
      "reloaded",
      "deferred_until_turn_end",
      "deferred_background_tasks",
      "not_found",
    ]),
  }),
});
export type TeamCollabAgentBotsSetInput = z.infer<typeof teamCollabAgentBotsSetRpc.input>;
export type TeamCollabAgentBotsSetOutput = z.infer<typeof teamCollabAgentBotsSetRpc.output>;

export const teamCollabBotsProfileGetRpc = definePermittedRpc({
  name: "team_collab.bots.profile_get.request",
  permissions: ["workspace.read"],
  input: z.object({
    scope: BotProfileScopeSchema,
    targetId: z.string().trim().min(1).max(64),
    actorMemberId: ActorMemberIdInput,
  }),
  output: z.object({
    scope: BotProfileScopeSchema,
    targetId: z.string(),
    markdown: z.string(),
    updatedAt: z.string().nullable().default(null),
    canEdit: z.boolean(),
  }),
});
export type TeamCollabBotsProfileGetInput = z.infer<typeof teamCollabBotsProfileGetRpc.input>;
export type TeamCollabBotsProfileGetOutput = z.infer<typeof teamCollabBotsProfileGetRpc.output>;

export const teamCollabBotsProfileSaveRpc = definePermittedRpc({
  name: "team_collab.bots.profile_save.request",
  permissions: ["daemon.manage"],
  input: z.object({
    scope: BotProfileScopeSchema,
    targetId: z.string().trim().min(1).max(64),
    actorMemberId: z.string().trim().min(1).max(64),
    markdown: z.string().max(32768),
  }),
  output: z.object({
    ok: z.boolean(),
    scope: BotProfileScopeSchema,
    targetId: z.string(),
    markdown: z.string(),
    updatedAt: z.string(),
  }),
});
export type TeamCollabBotsProfileSaveInput = z.infer<typeof teamCollabBotsProfileSaveRpc.input>;
export type TeamCollabBotsProfileSaveOutput = z.infer<typeof teamCollabBotsProfileSaveRpc.output>;

export const teamCollabBotsKnowledgeListRpc = definePermittedRpc({
  name: "team_collab.bots.knowledge_list.request",
  permissions: ["workspace.read"],
  input: z.object({
    botId: BotIdSchema.optional(),
    scope: BotKnowledgeScopeSchema.optional(),
    scopeId: z.string().trim().min(1).max(64).optional(),
    actorMemberId: ActorMemberIdInput,
  }),
  output: z.object({
    scope: BotKnowledgeScopeSchema.nullable().default(null),
    scopeId: z.string().nullable().default(null),
    knowledgeDocs: z.array(BotKnowledgeDocSummarySchema),
    writableKnowledgeTargets: z.array(BotKnowledgeTargetSchema).optional(),
  }),
});
export type TeamCollabBotsKnowledgeListInput = z.infer<typeof teamCollabBotsKnowledgeListRpc.input>;
export type TeamCollabBotsKnowledgeListOutput = z.infer<
  typeof teamCollabBotsKnowledgeListRpc.output
>;

export const teamCollabBotsKnowledgeReadRpc = definePermittedRpc({
  name: "team_collab.bots.knowledge_read.request",
  permissions: ["workspace.read"],
  input: z.object({
    botId: BotIdSchema.optional(),
    scope: BotKnowledgeScopeSchema,
    scopeId: z.string().trim().min(1).max(64).optional(),
    relPath: z.string().trim().min(1).max(200),
    actorMemberId: ActorMemberIdInput,
  }),
  output: z.object({
    found: z.boolean(),
    scope: BotKnowledgeScopeSchema,
    scopeId: z.string().nullable().default(null),
    relPath: z.string(),
    title: z.string(),
    whenToUse: z.string(),
    content: z.string(),
    updatedAt: z.string().nullable().default(null),
  }),
});
export type TeamCollabBotsKnowledgeReadInput = z.infer<typeof teamCollabBotsKnowledgeReadRpc.input>;
export type TeamCollabBotsKnowledgeReadOutput = z.infer<
  typeof teamCollabBotsKnowledgeReadRpc.output
>;

export const teamCollabBotsKnowledgeSaveRpc = definePermittedRpc({
  name: "team_collab.bots.knowledge_save.request",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: BotIdSchema.optional(),
    scope: BotKnowledgeScopeSchema,
    scopeId: z.string().trim().min(1).max(64).optional(),
    relPath: z.string().trim().min(1).max(200),
    content: z.string().max(131072),
    actorMemberId: z.string().trim().min(1).max(64),
  }),
  output: z.object({
    ok: z.boolean(),
    doc: BotKnowledgeDocSummarySchema,
    knowledgeDocs: z.array(BotKnowledgeDocSummarySchema),
  }),
});
export type TeamCollabBotsKnowledgeSaveInput = z.infer<typeof teamCollabBotsKnowledgeSaveRpc.input>;
export type TeamCollabBotsKnowledgeSaveOutput = z.infer<
  typeof teamCollabBotsKnowledgeSaveRpc.output
>;

export const teamCollabBotsKnowledgeDeleteRpc = definePermittedRpc({
  name: "team_collab.bots.knowledge_delete.request",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: BotIdSchema.optional(),
    scope: BotKnowledgeScopeSchema,
    scopeId: z.string().trim().min(1).max(64).optional(),
    relPath: z.string().trim().min(1).max(200),
    actorMemberId: z.string().trim().min(1).max(64),
  }),
  output: z.object({
    ok: z.boolean(),
    deleted: z.boolean(),
    knowledgeDocs: z.array(BotKnowledgeDocSummarySchema),
  }),
});
export type TeamCollabBotsKnowledgeDeleteInput = z.infer<
  typeof teamCollabBotsKnowledgeDeleteRpc.input
>;
export type TeamCollabBotsKnowledgeDeleteOutput = z.infer<
  typeof teamCollabBotsKnowledgeDeleteRpc.output
>;

export const teamCollabBotsKnowledgeMoveRpc = definePermittedRpc({
  name: "team_collab.bots.knowledge_move.request",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: BotIdSchema.optional(),
    fromScope: BotKnowledgeScopeSchema,
    fromScopeId: z.string().trim().min(1).max(64).optional(),
    fromRelPath: z.string().trim().min(1).max(200),
    toScope: BotKnowledgeScopeSchema,
    toScopeId: z.string().trim().min(1).max(64).optional(),
    toRelPath: z.string().trim().min(1).max(200).optional(),
    overwrite: z.boolean().optional(),
    actorMemberId: z.string().trim().min(1).max(64),
  }),
  output: z.object({
    ok: z.boolean(),
    overwritten: z.boolean(),
    doc: BotKnowledgeDocSummarySchema,
    knowledgeDocs: z.array(BotKnowledgeDocSummarySchema),
  }),
});
export type TeamCollabBotsKnowledgeMoveInput = z.infer<typeof teamCollabBotsKnowledgeMoveRpc.input>;
export type TeamCollabBotsKnowledgeMoveOutput = z.infer<
  typeof teamCollabBotsKnowledgeMoveRpc.output
>;

export const teamCollabBotsSkillFileReadRpc = definePermittedRpc({
  name: "team_collab.bots.skill_file_read.request",
  permissions: ["workspace.read"],
  input: z.object({
    botId: BotIdSchema,
    skillId: BotIdSchema,
    relPath: z.string().trim().min(1).max(200).default("SKILL.md"),
    actorMemberId: ActorMemberIdInput,
    preferSource: z.enum(["private", "builtin"]).optional(),
  }),
  output: z.object({
    found: z.boolean(),
    skillId: z.string(),
    relPath: z.string(),
    content: z.string(),
    referenceFiles: z.array(z.string()).default([]),
    scriptFiles: z.array(z.string()).default([]),
    source: z.enum(["private", "builtin"]).optional(),
    disabled: z.boolean().optional(),
  }),
});
export type TeamCollabBotsSkillFileReadInput = z.infer<typeof teamCollabBotsSkillFileReadRpc.input>;
export type TeamCollabBotsSkillFileReadOutput = z.infer<
  typeof teamCollabBotsSkillFileReadRpc.output
>;

export const BuiltinSkillStatusItemSchema = z.object({
  id: z.string().trim().min(1).max(128),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(400),
  version: z.string().max(32),
  sha256: z.string().max(128),
  toolGroup: BuiltinSkillToolGroupSchema,
  installStatus: BuiltinSkillInstallStatusSchema,
  targetFilePath: z.string().min(1),
  installedSha256: z.string().nullable(),
  installedVersion: z.string().nullable(),
  disabled: z.boolean().optional(),
});
export type BuiltinSkillStatusItem = z.infer<typeof BuiltinSkillStatusItemSchema>;

export const teamCollabBotsBuiltinSkillsStatusRpc = definePermittedRpc({
  name: "team_collab.bots.builtin_skills_status.request",
  permissions: ["workspace.read"],
  input: z
    .object({
      actorMemberId: ActorMemberIdInput,
      botId: BotIdSchema.optional(),
      targetDir: z.string().trim().min(1).max(512).optional(),
    })
    .optional(),
  output: z.object({
    targetDir: z.string(),
    defaultTargetDir: z.string(),
    canInstall: z.boolean(),
    skills: z.array(BuiltinSkillStatusItemSchema),
  }),
});
export type TeamCollabBotsBuiltinSkillsStatusInput = z.infer<
  typeof teamCollabBotsBuiltinSkillsStatusRpc.input
>;
export type TeamCollabBotsBuiltinSkillsStatusOutput = z.infer<
  typeof teamCollabBotsBuiltinSkillsStatusRpc.output
>;

export const teamCollabBotsBuiltinSkillsInstallRpc = definePermittedRpc({
  name: "team_collab.bots.builtin_skills_install.request",
  permissions: ["daemon.manage"],
  input: z.object({
    actorMemberId: z.string().trim().min(1).max(64),
    targetDir: z.string().trim().min(1).max(512).optional(),
    force: z.boolean().optional(),
    skillIds: z.array(BotIdSchema).max(50).optional(),
    skipIds: z.array(BotIdSchema).max(50).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    targetDir: z.string(),
    installed: z.array(z.string()),
    updated: z.array(z.string()),
    unchanged: z.array(z.string()),
    skipped: z.array(
      z.object({
        id: z.string(),
        reason: z.string(),
      }),
    ),
    skills: z.array(BuiltinSkillStatusItemSchema),
  }),
});
export type TeamCollabBotsBuiltinSkillsInstallInput = z.infer<
  typeof teamCollabBotsBuiltinSkillsInstallRpc.input
>;
export type TeamCollabBotsBuiltinSkillsInstallOutput = z.infer<
  typeof teamCollabBotsBuiltinSkillsInstallRpc.output
>;

export const teamCollabBotsSkillFileSaveRpc = definePermittedRpc({
  name: "team_collab.bots.skill_file_save.request",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: BotIdSchema,
    skillId: BotIdSchema,
    relPath: z.string().trim().min(1).max(200),
    content: z.string().max(131072),
    actorMemberId: z.string().trim().min(1).max(64),
  }),
  output: z.object({
    ok: z.boolean(),
    skills: z.array(BotSkillSummarySchema),
  }),
});
export type TeamCollabBotsSkillFileSaveInput = z.infer<typeof teamCollabBotsSkillFileSaveRpc.input>;
export type TeamCollabBotsSkillFileSaveOutput = z.infer<
  typeof teamCollabBotsSkillFileSaveRpc.output
>;

export const teamCollabBotsSkillFileDeleteRpc = definePermittedRpc({
  name: "team_collab.bots.skill_file_delete.request",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: BotIdSchema,
    skillId: BotIdSchema,
    relPath: z.string().trim().min(1).max(200),
    actorMemberId: z.string().trim().min(1).max(64),
  }),
  output: z.object({
    ok: z.boolean(),
    deleted: z.boolean(),
    skills: z.array(BotSkillSummarySchema),
  }),
});
export type TeamCollabBotsSkillFileDeleteInput = z.infer<
  typeof teamCollabBotsSkillFileDeleteRpc.input
>;
export type TeamCollabBotsSkillFileDeleteOutput = z.infer<
  typeof teamCollabBotsSkillFileDeleteRpc.output
>;

export const teamCollabBotsMemoryFoldRpc = definePermittedRpc({
  name: "team_collab.bots.memory_fold.request",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: z.string().trim().min(1).max(64),
    days: z.number().int().min(1).max(30).default(7),
    archiveFoldedDaily: z.boolean().default(true),
  }),
  output: z.object({
    ok: z.boolean(),
    foldedFiles: z.array(z.string()),
    appendedLines: z.number().int().nonnegative(),
    coreMemoryBytes: z.number().int().nonnegative(),
    coreMemoryMarkdown: z.string(),
    memoryDocs: z.array(BotMemoryDocSummarySchema),
  }),
});
export type TeamCollabBotsMemoryFoldInput = z.infer<typeof teamCollabBotsMemoryFoldRpc.input>;
export type TeamCollabBotsMemoryFoldOutput = z.infer<typeof teamCollabBotsMemoryFoldRpc.output>;

export const teamCollabBotsTasksListRpc = definePermittedRpc({
  name: "team_collab.bots.tasks_list.request",
  permissions: ["workspace.read"],
  input: z
    .object({
      actorMemberId: ActorMemberIdInput,
      botId: BotIdSchema.optional(),
      direction: BotTaskListDirectionSchema.optional(),
      statuses: z.array(BotTaskStatusSchema).max(6).optional(),
      onlyDriftAlert: z.boolean().optional(),
      driftStates: z
        .array(z.enum(["pending_confirm", "needs_review"]))
        .max(2)
        .optional(),
      includeWaitingPermission: z.boolean().optional(),
      rootTaskId: BotTaskIdSchema.optional(),
      sourceThreadId: z.string().trim().min(1).max(128).optional(),
      search: z.string().trim().max(200).optional(),
      includeClosed: z.boolean().optional().default(false),
      limit: z.number().int().min(1).max(200).optional().default(50),
      cursor: z.string().trim().min(1).max(128).optional(),
    })
    .optional()
    .default({ includeClosed: false, limit: 50 }),
  output: z.object({
    hostId: z.string(),
    tasks: z.array(BotTaskRecordSchema),
    counts: BotTaskListCountsSchema,
    legacyUnlinkedDelegations: z.array(BotTaskDelegationRunSchema).optional(),
    nextCursor: z.string().nullable().optional(),
  }),
});
export type TeamCollabBotsTasksListInput = z.infer<typeof teamCollabBotsTasksListRpc.input>;
export type TeamCollabBotsTasksListOutput = z.infer<typeof teamCollabBotsTasksListRpc.output>;

export const teamCollabBotsTaskGetRpc = definePermittedRpc({
  name: "team_collab.bots.task_get.request",
  permissions: ["workspace.read"],
  input: z.object({
    actorMemberId: ActorMemberIdInput,
    taskId: BotTaskIdSchema,
  }),
  output: z.object({
    found: z.boolean(),
    detail: BotTaskDetailSchema.nullable().default(null),
    canEdit: z.boolean().default(false),
  }),
});
export type TeamCollabBotsTaskGetInput = z.infer<typeof teamCollabBotsTaskGetRpc.input>;
export type TeamCollabBotsTaskGetOutput = z.infer<typeof teamCollabBotsTaskGetRpc.output>;

export const teamCollabBotsTaskCreateRpc = definePermittedRpc({
  name: "team_collab.bots.task_create.request",
  permissions: ["workspace.write"],
  input: z.object({
    actorMemberId: z.string().trim().min(1).max(64),
    ownerBotId: BotIdSchema,
    title: z.string().trim().min(1).max(160),
    summary: z.string().max(4000).optional().default(""),
    status: BotTaskStatusSchema.optional().default("pending"),
    priority: BotTaskPrioritySchema.optional().default("normal"),
    parentTaskId: BotTaskIdSchema.nullable().optional(),
    dependsOn: z.array(BotTaskIdSchema).max(20).optional(),
    openspecRef: z.string().trim().max(240).nullable().optional(),
    blockedReason: z.string().trim().max(500).nullable().optional(),
    iconKey: BotTaskIconKeySchema.nullable().optional(),
    acceptanceCriteria: z.array(BotTaskAcceptanceCriterionInputSchema).max(20).optional(),
    sourceThreadId: z.string().trim().min(1).max(128).nullable().optional(),
    sourceAgentId: z.string().trim().min(1).max(128).nullable().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    task: BotTaskRecordSchema,
  }),
});
export type TeamCollabBotsTaskCreateInput = z.infer<typeof teamCollabBotsTaskCreateRpc.input>;
export type TeamCollabBotsTaskCreateOutput = z.infer<typeof teamCollabBotsTaskCreateRpc.output>;

export const teamCollabBotsTaskUpdateRpc = definePermittedRpc({
  name: "team_collab.bots.task_update.request",
  permissions: ["workspace.write"],
  input: z.object({
    actorMemberId: z.string().trim().min(1).max(64),
    taskId: BotTaskIdSchema,
    title: z.string().trim().min(1).max(160).optional(),
    summary: z.string().max(4000).optional(),
    status: BotTaskStatusSchema.optional(),
    priority: BotTaskPrioritySchema.optional(),
    ownerBotId: BotIdSchema.optional(),
    parentTaskId: BotTaskIdSchema.nullable().optional(),
    dependsOn: z.array(BotTaskIdSchema).max(20).optional(),
    blockedReason: z.string().trim().max(500).nullable().optional(),
    openspecRef: z.string().trim().max(240).nullable().optional(),
    iconKey: BotTaskIconKeySchema.nullable().optional(),
    sourceThreadId: z.string().trim().min(1).max(128).nullable().optional(),
    acceptanceCriteria: z.array(BotTaskAcceptanceCriterionInputSchema).max(20).optional(),
    progressNote: z.string().trim().min(1).max(2000).optional(),
    deliverablesAdd: z.array(BotTaskDeliverableInputSchema).max(10).optional(),
    deliverablesRemoveIds: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
    archiveLingeringAgents: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    task: BotTaskRecordSchema,
    lingeringAgents: z.array(BotTaskLingeringAgentSchema).optional(),
  }),
});
export type TeamCollabBotsTaskUpdateInput = z.infer<typeof teamCollabBotsTaskUpdateRpc.input>;
export type TeamCollabBotsTaskUpdateOutput = z.infer<typeof teamCollabBotsTaskUpdateRpc.output>;

export const teamCollabBotsTaskLinkRpc = definePermittedRpc({
  name: "team_collab.bots.task_link.request",
  permissions: ["workspace.write"],
  input: z.object({
    actorMemberId: z.string().trim().min(1).max(64),
    taskId: BotTaskIdSchema,
    kind: BotTaskLinkKindSchema,
    targetId: z.string().trim().min(1).max(200),
    hostId: z.string().trim().max(128).nullable().optional(),
    workspaceId: z.string().trim().max(128).nullable().optional(),
    targetBotId: z.string().trim().max(64).nullable().optional(),
    relation: BotTaskLinkRelationSchema.optional().default("executes"),
    label: z.string().trim().max(160).nullable().optional(),
    deliverable: BotTaskDeliverableInputSchema.optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    task: BotTaskRecordSchema,
    deduplicated: z.boolean().default(false),
  }),
});
export type TeamCollabBotsTaskLinkInput = z.infer<typeof teamCollabBotsTaskLinkRpc.input>;
export type TeamCollabBotsTaskLinkOutput = z.infer<typeof teamCollabBotsTaskLinkRpc.output>;

export const teamCollabBotsTaskDispatchRpc = definePermittedRpc({
  name: "team_collab.bots.task_dispatch.request",
  permissions: ["workspace.write"],
  input: z.object({
    actorMemberId: z.string().trim().min(1).max(64),
    taskId: BotTaskIdSchema,
    threadId: z.string().trim().min(1).max(128).nullable().optional(),
    promptNote: z.string().trim().max(2000).nullable().optional(),
    ignoreDependencies: z.boolean().optional().default(false),
  }),
  output: z.object({
    ok: z.boolean(),
    task: BotTaskRecordSchema,
    threadId: z.string(),
    agentId: z.string(),
  }),
});
export type TeamCollabBotsTaskDispatchInput = z.infer<typeof teamCollabBotsTaskDispatchRpc.input>;
export type TeamCollabBotsTaskDispatchOutput = z.infer<typeof teamCollabBotsTaskDispatchRpc.output>;

export const teamCollabBotsTasksEventsSubscription = definePermittedSubscription({
  name: "team_collab.bots.tasks.events",
  permissions: ["workspace.read"],
  input: z
    .object({
      botId: BotIdSchema.optional(),
    })
    .optional()
    .default({}),
  event: BotTaskChangeEventSchema,
});
export type TeamCollabBotsTasksEventsSubscriptionEvent = z.infer<
  typeof teamCollabBotsTasksEventsSubscription.event
>;

export const teamCollabBotsTopologyRpc = definePermittedRpc({
  name: "team_collab.bots.topology.request",
  permissions: ["workspace.read"],
  input: z
    .object({
      actorMemberId: ActorMemberIdInput,
      viewerHostId: z.string().trim().min(1).max(128).nullable().optional(),
      includeHistory30d: z.boolean().optional().default(false),
      mode: BotGraphTopologyModeSchema.optional(),
      includeHidden: z.boolean().optional(),
      focusRootTaskId: BotTaskIdSchema.nullable().optional(),
      focusRootTaskIds: z.array(BotTaskIdSchema).max(BOT_GRAPH_TASK_FLOW_MAX_ROOTS).optional(),
    })
    .optional()
    .default({ includeHistory30d: false }),
  output: BotGraphTopologyPayloadSchema,
});
export type TeamCollabBotsTopologyInput = z.input<typeof teamCollabBotsTopologyRpc.input>;
export type TeamCollabBotsTopologyOutput = z.infer<typeof teamCollabBotsTopologyRpc.output>;

export const teamCollabBotsTaskFlowRpc = definePermittedRpc({
  name: "team_collab.bots.task_flow.request",
  permissions: ["workspace.read"],
  input: z
    .object({
      actorMemberId: ActorMemberIdInput,
      rootTaskId: BotTaskIdSchema.optional(),
      rootTaskIds: z.array(BotTaskIdSchema).min(1).max(BOT_GRAPH_TASK_FLOW_MAX_ROOTS).optional(),
    })
    .refine((val) => Boolean(val.rootTaskId?.trim()) || (val.rootTaskIds?.length ?? 0) > 0, {
      message: "Either rootTaskId or rootTaskIds must be provided.",
    }),
  output: BotGraphTaskFlowPayloadSchema,
});
export type TeamCollabBotsTaskFlowInput = z.infer<typeof teamCollabBotsTaskFlowRpc.input>;
export type TeamCollabBotsTaskFlowOutput = z.infer<typeof teamCollabBotsTaskFlowRpc.output>;

export const HubBlueprintMergeStrategySchema = z.enum(["merge", "keep_local", "use_remote"]);
export type HubBlueprintMergeStrategyContract = z.infer<typeof HubBlueprintMergeStrategySchema>;

export const HubStandaloneReasonSchema = z.enum([
  "no_credentials",
  "invalid_credentials",
  "no_binding",
  "detached",
  "binding_mismatch",
]);

const HubDiffLineSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("context"), text: z.string() }),
  z.object({ kind: z.literal("add"), text: z.string() }),
  z.object({ kind: z.literal("remove"), text: z.string() }),
  z.object({ kind: z.literal("ellipsis"), hiddenCount: z.number().int().nonnegative() }),
]);

const HubThreeWayMergeConflictSchema = z.object({
  index: z.number().int().nonnegative(),
  baseLines: z.array(z.string()),
  localLines: z.array(z.string()),
  remoteLines: z.array(z.string()),
  startLineInMerged: z.number().int().positive(),
});

const HubThreeWayMergeResultSchema = z.object({
  status: z.enum(["unchanged", "clean", "conflict"]),
  merged: z.string(),
  changedFromLocal: z.boolean(),
  hasConflicts: z.boolean(),
  conflicts: z.array(HubThreeWayMergeConflictSchema),
  diffFromLocal: z.array(HubDiffLineSchema),
});

const HubBlueprintSkillAdvisoryItemSchema = z.object({
  skill_id: z.string().nullable(),
  skill_name: z.string(),
  version_policy: z.string(),
  pinned_version: z.string().nullable(),
  resolved_version: z.string().nullable(),
  source: z.string().nullable(),
});

const HubBlueprintKnowledgeLoadoutContractSchema = z.object({
  code_graph_ids: z.array(z.string()),
  wiki_ids: z.array(z.string()),
  auto_mount_mcp: z.boolean(),
  inject_index_summary: z.boolean(),
});

const HubBlueprintMemoryPolicyContractSchema = z.object({
  capture_mode: z.string(),
  read_scopes: z.array(z.string()),
  write_scope: z.string(),
  auto_mount_mcp: z.boolean(),
  inject_core_profile: z.boolean(),
});

const HubBlueprintCapabilityIntentContractSchema = z.object({
  readOnly: z.boolean().optional(),
  canDispatch: z.boolean().optional(),
  canMutateWorkspace: z.boolean().optional(),
  needsNotify: z.boolean().optional(),
  approvalGated: z.boolean().optional(),
});

const HubBlueprintErrorBranches = [
  z.object({ status: z.literal("standalone"), reason: HubStandaloneReasonSchema }),
  z.object({
    status: z.literal("error"),
    reason: z.enum([
      "bot_not_found",
      "member_id_required",
      "invalid_blueprint_id",
      "expected_detail_digest_required",
      "binding_changed",
    ]),
  }),
  z.object({ status: z.literal("hub_unreachable"), reason: z.enum(["network", "timeout"]) }),
  z.object({ status: z.literal("invalid_response") }),
  z.object({ status: z.literal("unauthorized"), httpStatus: z.literal(401) }),
  z.object({
    status: z.literal("env_owner_required"),
    httpStatus: z.literal(403),
    code: z.literal("ENV_OWNER_REQUIRED"),
  }),
  z.object({
    status: z.literal("forbidden"),
    httpStatus: z.literal(403),
    code: z.string().optional(),
  }),
  z.object({
    status: z.literal("blueprint_not_found"),
    httpStatus: z.literal(404),
    code: z.literal("NOT_FOUND"),
  }),
  z.object({ status: z.literal("hub_not_deployed"), httpStatus: z.literal(404) }),
  z.object({
    status: z.literal("http_error"),
    httpStatus: z.number().int(),
    code: z.string().optional(),
  }),
] as const;

export const teamCollabBotsHubBlueprintPreviewRpc = definePermittedRpc({
  name: "team_collab.bots.hub_blueprint_preview.request",
  permissions: ["workspace.read"],
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: ActorMemberIdInput,
    memberId: z.string().trim().min(1).max(64).optional(),
    forceRefresh: z.boolean().optional(),
  }),
  output: z.union([
    ...HubBlueprintErrorBranches,
    z.object({
      status: z.literal("ok"),
      notModified: z.boolean(),
      httpStatus: z.union([z.literal(200), z.literal(304)]),
      blueprintId: z.string(),
      resolvedBlueprintId: z.number().int().positive(),
      blueprintSlug: z.string(),
      blueprintName: z.string(),
      expectedDetailDigest: z.string(),
      blueprintContentSha256: z.string(),
      styleContentSha256: z.string().nullable(),
      hasBaseSnapshot: z.boolean(),
      localChangedFromBase: z.boolean(),
      hasConflicts: z.boolean(),
      soul: HubThreeWayMergeResultSchema,
      agents: HubThreeWayMergeResultSchema,
      skills: z.object({
        added: z.array(HubBlueprintSkillAdvisoryItemSchema),
        removed: z.array(HubBlueprintSkillAdvisoryItemSchema),
        changed: z.array(
          z.object({
            before: HubBlueprintSkillAdvisoryItemSchema,
            after: HubBlueprintSkillAdvisoryItemSchema,
          }),
        ),
        remote: z.array(HubBlueprintSkillAdvisoryItemSchema),
      }),
      knowledgeLoadout: z.object({
        changed: z.boolean(),
        base: HubBlueprintKnowledgeLoadoutContractSchema.nullable(),
        remote: HubBlueprintKnowledgeLoadoutContractSchema,
      }),
      style: z.object({
        changed: z.boolean(),
        baseStyleSha256: z.string().nullable(),
        remoteStyleSha256: z.string().nullable(),
        name: z.string().nullable(),
        slug: z.string().nullable(),
      }),
      memoryPolicy: HubBlueprintMemoryPolicyContractSchema.nullable(),
      capabilityIntent: HubBlueprintCapabilityIntentContractSchema.nullable(),
    }),
  ]),
});
export type TeamCollabBotsHubBlueprintPreviewInput = z.infer<
  typeof teamCollabBotsHubBlueprintPreviewRpc.input
>;
export type TeamCollabBotsHubBlueprintPreviewOutput = z.infer<
  typeof teamCollabBotsHubBlueprintPreviewRpc.output
>;

export const teamCollabBotsHubBlueprintApplyRpc = definePermittedRpc({
  name: "team_collab.bots.hub_blueprint_apply.request",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: z.string().trim().min(1).max(64),
    memberId: z.string().trim().min(1).max(64).optional(),
    expectedDetailDigest: z.string().trim().min(1).max(128),
    soulStrategy: HubBlueprintMergeStrategySchema.optional().default("merge"),
    agentsStrategy: HubBlueprintMergeStrategySchema.optional().default("merge"),
    resolvedSoulMarkdown: z.string().max(131072).optional(),
    resolvedAgentsMarkdown: z.string().max(131072).optional(),
    confirmed: z.literal(true).optional(),
  }),
  output: z.union([
    ...HubBlueprintErrorBranches,
    z.object({
      status: z.literal("stale_preview"),
      expectedDetailDigest: z.string(),
      actualDetailDigest: z.string(),
    }),
    z.object({
      status: z.literal("conflict"),
      expectedDetailDigest: z.string(),
      reason: z.enum(["merge_conflict", "unresolved_conflict_markers"]),
      soul: HubThreeWayMergeResultSchema,
      agents: HubThreeWayMergeResultSchema,
    }),
    z.object({
      status: z.literal("ok"),
      applied: z.boolean(),
      notModified: z.boolean(),
      httpStatus: z.union([z.literal(200), z.literal(304)]),
      blueprintId: z.string(),
      resolvedBlueprintId: z.number().int().positive(),
      blueprintSlug: z.string(),
      blueprintName: z.string(),
      blueprintContentSha256: z.string(),
      detailContentSha256: z.string(),
      styleContentSha256: z.string().nullable(),
      syncedAt: z.string(),
      soulUpdated: z.boolean(),
      agentsUpdated: z.boolean(),
      soulStrategy: z.enum(["merge", "keep_local", "use_remote", "resolved"]),
      agentsStrategy: z.enum(["merge", "keep_local", "use_remote", "resolved"]),
    }),
  ]),
});
export type TeamCollabBotsHubBlueprintApplyInput = z.infer<
  typeof teamCollabBotsHubBlueprintApplyRpc.input
>;
export type TeamCollabBotsHubBlueprintApplyOutput = z.infer<
  typeof teamCollabBotsHubBlueprintApplyRpc.output
>;

export const teamCollabBotsHubDetachRpc = definePermittedRpc({
  name: "team_collab.bots.hub_detach.request",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: z.string().trim().min(1).max(64),
    confirmed: z.literal(true),
  }),
  output: z.object({
    ok: z.boolean(),
    detached: z.boolean(),
    alreadyDetached: z.boolean().default(false),
    binding: BotHubBindingSchema.nullable().default(null),
  }),
});
export type TeamCollabBotsHubDetachInput = z.infer<typeof teamCollabBotsHubDetachRpc.input>;
export type TeamCollabBotsHubDetachOutput = z.infer<typeof teamCollabBotsHubDetachRpc.output>;

const HubSkillDiagnosticContractSchema = z.object({
  file: z.string(),
  path: z.string(),
  code: z.string(),
  category: z.string(),
  line: z.number().int().positive().optional(),
  message: z.string(),
});

export const teamCollabBotsHubPromoteSkillRpc = definePermittedRpc({
  name: "team_collab.bots.hub_promote_skill.request",
  permissions: ["daemon.manage"],
  input: z
    .object({
      botId: BotIdSchema,
      actorMemberId: z.string().trim().min(1).max(64),
      memberId: z.string().trim().min(1).max(64).optional(),
      proposalId: z.string().trim().min(1).max(64).optional(),
      skillId: BotIdSchema.optional(),
      skillSlug: z.string().trim().min(1).max(128).optional(),
      title: z.string().trim().max(200).optional(),
      summary: z.string().trim().max(2000).optional(),
      sourceId: z.number().int().positive().nullable().optional(),
      confirmScripts: z.boolean().default(false),
      prTitle: z.string().trim().max(256).optional(),
      prBody: z.string().trim().max(16000).optional(),
      idempotencyKey: z.string().trim().min(1).max(128).optional(),
      confirmed: z.literal(true).optional(),
    })
    .refine((v) => Boolean(v.proposalId) !== Boolean(v.skillId), {
      message: "Provide exactly one of proposalId or skillId",
    }),
  output: z.union([
    z.object({ status: z.literal("standalone"), reason: HubStandaloneReasonSchema }),
    z.object({
      status: z.literal("error"),
      reason: z.enum(["bot_not_found", "member_id_required"]),
    }),
    z.object({
      status: z.literal("blocked_local"),
      code: z.string(),
      error: z.string(),
      diagnostics: z.array(HubSkillDiagnosticContractSchema),
      categories: z.array(z.string()),
      scriptPaths: z.array(z.string()),
    }),
    z.object({ status: z.literal("hub_unreachable"), reason: z.enum(["network", "timeout"]) }),
    z.object({ status: z.literal("invalid_response") }),
    z.object({ status: z.literal("unauthorized"), httpStatus: z.literal(401) }),
    z.object({
      status: z.literal("env_owner_required"),
      httpStatus: z.literal(403),
      code: z.literal("ENV_OWNER_REQUIRED"),
    }),
    z.object({
      status: z.literal("forbidden"),
      httpStatus: z.literal(403),
      code: z.string().optional(),
    }),
    z.object({ status: z.literal("not_found"), httpStatus: z.literal(404), code: z.string() }),
    z.object({ status: z.literal("hub_not_deployed"), httpStatus: z.literal(404) }),
    z.object({
      status: z.literal("payload_too_large"),
      httpStatus: z.literal(413),
      code: z.string().optional(),
    }),
    z.object({
      status: z.literal("conflict"),
      httpStatus: z.literal(409),
      code: z.string().optional(),
      candidateId: z.string().optional(),
      stagedSkillId: z.string().optional(),
    }),
    z.object({
      status: z.literal("rejected_hub"),
      httpStatus: z.literal(422),
      code: z.string().optional(),
      candidateId: z.string().optional(),
      diagnostics: z.array(HubSkillDiagnosticContractSchema),
    }),
    z.object({
      status: z.literal("http_error"),
      httpStatus: z.number().int(),
      code: z.string().optional(),
    }),
    z.object({
      status: z.literal("ok"),
      httpStatus: z.union([z.literal(200), z.literal(202)]),
      promoteStatus: z.string(),
      deduplicated: z.boolean(),
      candidateId: z.string(),
      stagedSkillId: z.string().nullable(),
      skillSlug: z.string(),
      contentHash: z.string(),
      sourceId: z.number().int().positive().nullable(),
      branch: z.string().nullable(),
      commitSha: z.string().nullable(),
      prUrl: z.string().nullable(),
      prNumber: z.number().int().nullable(),
      manualHint: z.string().nullable(),
      warnings: z.array(z.string()),
    }),
  ]),
});
export type TeamCollabBotsHubPromoteSkillInput = z.infer<
  typeof teamCollabBotsHubPromoteSkillRpc.input
>;
export type TeamCollabBotsHubPromoteSkillOutput = z.infer<
  typeof teamCollabBotsHubPromoteSkillRpc.output
>;

export const teamCollabBotsTaskDecisionsListRpc = definePermittedRpc({
  name: "team_collab.bots.task_decisions_list.request",
  permissions: ["workspace.read"],
  input: z.object({
    actorMemberId: ActorMemberIdInput,
    taskId: BotTaskIdSchema,
    limit: z.number().int().min(1).max(100).optional().default(20),
  }),
  output: z.object({
    found: z.boolean(),
    canEdit: z.boolean().default(false),
    summary: BotTaskAutoDecisionSummarySchema.nullable().default(null),
    decisions: z.array(BotTaskDecisionSchema).default([]),
  }),
});
export type TeamCollabBotsTaskDecisionsListInput = z.input<
  typeof teamCollabBotsTaskDecisionsListRpc.input
>;
export type TeamCollabBotsTaskDecisionsListOutput = z.infer<
  typeof teamCollabBotsTaskDecisionsListRpc.output
>;

export const teamCollabBotsDecisionConfirmRpc = definePermittedRpc({
  name: "team_collab.bots.decision_confirm.request",
  permissions: ["workspace.write"],
  input: z.object({
    actorMemberId: z.string().trim().min(1).max(64),
    decisionId: z.string().trim().min(1).max(64),
    note: z.string().trim().max(240).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    decision: BotTaskDecisionSchema,
    alreadyConfirmed: z.boolean().default(false),
  }),
});
export type TeamCollabBotsDecisionConfirmInput = z.infer<
  typeof teamCollabBotsDecisionConfirmRpc.input
>;
export type TeamCollabBotsDecisionConfirmOutput = z.infer<
  typeof teamCollabBotsDecisionConfirmRpc.output
>;

export const teamCollabBotsDecisionOverrideRpc = definePermittedRpc({
  name: "team_collab.bots.decision_override.request",
  permissions: ["workspace.write"],
  input: z.object({
    actorMemberId: z.string().trim().min(1).max(64),
    decisionId: z.string().trim().min(1).max(64),
    overrideChoice: z.string().trim().min(1).max(200),
    overrideNote: z.string().trim().max(500).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    decision: BotTaskDecisionSchema,
    precedent: DecisionPrecedentSchema,
    circuitBreakerTripped: z.boolean().default(false),
    dailyOverrideCount: z.number().int().nonnegative().default(0),
    effectiveProxyMode: DecisionProxyModeSchema.default("shadow"),
    threadCorrectionSent: z.boolean().default(false),
  }),
});
export type TeamCollabBotsDecisionOverrideInput = z.infer<
  typeof teamCollabBotsDecisionOverrideRpc.input
>;
export type TeamCollabBotsDecisionOverrideOutput = z.infer<
  typeof teamCollabBotsDecisionOverrideRpc.output
>;

export const teamCollabBotsProgressReportReadRpc = definePermittedRpc({
  name: "team_collab.bots.progress_report_read.request",
  permissions: ["workspace.read"],
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: ActorMemberIdInput,
    fileName: z.string().trim().min(1).max(128).optional(),
  }),
  output: z.object({
    found: z.boolean(),
    markdown: z.string(),
    updatedAt: z.string().nullable(),
    fileName: z.string(),
    localPath: z.string().nullable(),
  }),
});
export type TeamCollabBotsProgressReportReadInput = z.infer<
  typeof teamCollabBotsProgressReportReadRpc.input
>;
export type TeamCollabBotsProgressReportReadOutput = z.infer<
  typeof teamCollabBotsProgressReportReadRpc.output
>;

export const teamCollabBotsDelegationFetchRpc = definePermittedRpc({
  name: "team_collab.bots.delegation_fetch.request",
  permissions: ["workspace.read"],
  input: z.object({
    delegationId: z.string().trim().min(1).max(128),
    actorMemberId: ActorMemberIdInput,
  }),
  output: z.object({
    found: z.boolean(),
    delegation: BotDelegationRecordSchema.nullable().default(null),
    task: z
      .object({
        taskId: BotTaskIdSchema,
        title: z.string(),
        status: BotTaskStatusSchema,
        ownerBotId: z.string(),
        updatedAt: z.string(),
      })
      .nullable()
      .default(null),
    canEdit: z.boolean().default(false),
    canCancel: z.boolean().default(false),
    canNudge: z.boolean().default(false),
  }),
});
export type TeamCollabBotsDelegationFetchInput = z.infer<
  typeof teamCollabBotsDelegationFetchRpc.input
>;
export type TeamCollabBotsDelegationFetchOutput = z.infer<
  typeof teamCollabBotsDelegationFetchRpc.output
>;

export const teamCollabBotsDelegationCancelRpc = definePermittedRpc({
  name: "team_collab.bots.delegation_cancel.request",
  permissions: ["workspace.write"],
  input: z.object({
    delegationId: z.string().trim().min(1).max(128),
    actorMemberId: z.string().trim().min(1).max(64),
    reason: z.string().trim().max(500).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    found: z.boolean(),
    delegation: BotDelegationRecordSchema.nullable().default(null),
    canceled: z.boolean().default(false),
    alreadyTerminal: z.boolean().default(false),
  }),
});
export type TeamCollabBotsDelegationCancelInput = z.infer<
  typeof teamCollabBotsDelegationCancelRpc.input
>;
export type TeamCollabBotsDelegationCancelOutput = z.infer<
  typeof teamCollabBotsDelegationCancelRpc.output
>;

export const teamCollabBotsDelegationNudgeRpc = definePermittedRpc({
  name: "team_collab.bots.delegation_nudge.request",
  permissions: ["workspace.write"],
  input: z.object({
    delegationId: z.string().trim().min(1).max(128),
    actorMemberId: z.string().trim().min(1).max(64),
    message: z.string().trim().max(1000).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    found: z.boolean(),
    delegation: BotDelegationRecordSchema.nullable().default(null),
    action: z.enum(["nudged", "already_terminal", "cooldown", "not_found", "failed"]),
    retryAfterMs: z.number().int().nonnegative().optional(),
    delivered: z.boolean().optional(),
    error: z.string().max(300).optional(),
  }),
});
export type TeamCollabBotsDelegationNudgeInput = z.infer<
  typeof teamCollabBotsDelegationNudgeRpc.input
>;
export type TeamCollabBotsDelegationNudgeOutput = z.infer<
  typeof teamCollabBotsDelegationNudgeRpc.output
>;

export const teamCollabBotsDelegationFooterStateRpc = definePermittedRpc({
  name: "team-collab.bots.delegation-footer-state.request",
  permissions: ["workspace.read"],
  input: z.object({}).optional().default({}),
  output: DelegationFooterStateSnapshotSchema,
});
export type TeamCollabBotsDelegationFooterStateInput = z.infer<
  typeof teamCollabBotsDelegationFooterStateRpc.input
>;
export type TeamCollabBotsDelegationFooterStateOutput = z.infer<
  typeof teamCollabBotsDelegationFooterStateRpc.output
>;

export const teamCollabBotsDelegationFooterEventsSubscription = definePermittedSubscription({
  name: "team-collab.bots.delegation-footer-state.events",
  permissions: ["workspace.read"],
  input: z.object({}).optional().default({}),
  event: DelegationFooterStateSnapshotSchema,
});
export type TeamCollabBotsDelegationFooterEventsSubscriptionEvent = z.infer<
  typeof teamCollabBotsDelegationFooterEventsSubscription.event
>;

export const BotDreamProposalIdSchema = z.string().regex(/^dream_[0-9]{13}_[a-f0-9]{8}$/);

export const BotDreamConflictTypeSchema = z.enum([
  "duplicate",
  "stale",
  "contradiction_with_knowledge",
  "contradiction_internal",
]);

export const BotDreamProposalStatusSchema = z.enum([
  "pending",
  "applied",
  "partial_applied",
  "aborted_mismatch",
]);

export const BotDreamProposalOpSchema = z.object({
  relPath: z.string().trim().min(1).max(240),
  conflictType: BotDreamConflictTypeSchema,
  reason: z.string().trim().min(1).max(500),
  oldText: z.string().min(1).max(16_000),
  newText: z.string().max(16_000),
  expectedSha256: z.string().regex(/^[a-f0-9]{64}$/),
  diffPreview: z.string().max(4_000),
});

export const BotDreamRejectedOpSchema = z.object({
  relPath: z.string().max(240),
  reason: z.string().max(300),
});

export const BotDreamMetricsSchema = z.object({
  conflictsDetected: z.number().int().nonnegative(),
  opsApplied: z.number().int().nonnegative(),
  bytesDelta: z.number().int(),
  costUsd: z.number().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  hashMismatchOrRollback: z.number().int().nonnegative(),
});

export const BotDreamProposalRecordSchema = z.object({
  proposalId: BotDreamProposalIdSchema,
  botId: z.string().min(1).max(128),
  mode: z.enum(["proposal", "auto_apply"]),
  status: BotDreamProposalStatusSchema,
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  appliedAt: z.string().nullable().default(null),
  providerUsed: z.string().nullable().default(null),
  inputFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  summary: z.string().max(500),
  ops: z.array(BotDreamProposalOpSchema).max(12),
  rejectedOps: z.array(BotDreamRejectedOpSchema).default([]),
  metrics: BotDreamMetricsSchema,
});

export const teamCollabBotsMemoryDreamRunRpc = definePermittedRpc({
  name: "team-collab.bots.memory-dream.run",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: z.string().trim().min(1).max(64),
    bypassCooldown: z.boolean().optional().default(true),
    ignoreFingerprint: z.boolean().optional().default(false),
  }),
  output: z.object({
    ok: z.boolean(),
    botId: z.string(),
    status: z.enum([
      "succeeded",
      "skipped_disabled",
      "skipped_unchanged",
      "skipped_cooldown",
      "skipped_budget",
      "skipped_quiet_hours",
      "skipped_in_flight",
      "failed",
    ]),
    proposalId: z.string().nullable(),
    proposal: BotDreamProposalRecordSchema.nullable(),
    rejectedOps: z.array(BotDreamRejectedOpSchema),
    metrics: BotDreamMetricsSchema.extend({
      runs: z.string(),
    }),
    providerUsed: z.string().nullable(),
    error: z.string().nullable(),
  }),
});
export type TeamCollabBotsMemoryDreamRunInput = z.infer<
  typeof teamCollabBotsMemoryDreamRunRpc.input
>;
export type TeamCollabBotsMemoryDreamRunOutput = z.infer<
  typeof teamCollabBotsMemoryDreamRunRpc.output
>;

export const teamCollabBotsMemoryDreamListRpc = definePermittedRpc({
  name: "team-collab.bots.memory-dream.proposals",
  permissions: ["workspace.read"],
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: z.string().trim().min(1).max(64),
    limit: z.number().int().min(1).max(20).optional().default(20),
  }),
  output: z.object({
    ok: z.boolean(),
    botId: z.string(),
    proposals: z.array(BotDreamProposalRecordSchema),
  }),
});
export type TeamCollabBotsMemoryDreamListInput = z.infer<
  typeof teamCollabBotsMemoryDreamListRpc.input
>;
export type TeamCollabBotsMemoryDreamListOutput = z.infer<
  typeof teamCollabBotsMemoryDreamListRpc.output
>;

export const teamCollabBotsMemoryDreamApplyRpc = definePermittedRpc({
  name: "team-collab.bots.memory-dream.apply",
  permissions: ["daemon.manage"],
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: z.string().trim().min(1).max(64),
    proposalId: BotDreamProposalIdSchema,
  }),
  output: z.object({
    ok: z.boolean(),
    botId: z.string(),
    proposalId: z.string(),
    status: BotDreamProposalStatusSchema,
    appliedFiles: z.array(z.string()),
    snapshotsCreated: z.array(z.string()),
    opsApplied: z.number().int().nonnegative(),
    bytesDelta: z.number().int(),
    hashMismatchOrRollback: z.number().int().nonnegative(),
    errors: z.array(z.string()),
    durationMs: z.number().int().nonnegative(),
  }),
});
export type TeamCollabBotsMemoryDreamApplyInput = z.infer<
  typeof teamCollabBotsMemoryDreamApplyRpc.input
>;
export type TeamCollabBotsMemoryDreamApplyOutput = z.infer<
  typeof teamCollabBotsMemoryDreamApplyRpc.output
>;

export const CommandCenterErrorCodeSchema = z.enum([
  "CONFLICT_STALE_VERSION",
  "CONFLICT_ALREADY_SETTLED",
  "CONFLICT_IDEMPOTENCY_MISMATCH",
  "PERMISSION_DENIED",
  "INVALID_TARGET_BOT",
  "INVALID_ICON_KEY",
  "NOT_FOUND",
]);
export type CommandCenterErrorCode = z.infer<typeof CommandCenterErrorCodeSchema>;

export const CommandCenterTaskActionKindSchema = z.enum(["accept", "close", "transfer"]);
export type CommandCenterTaskActionKind = z.infer<typeof CommandCenterTaskActionKindSchema>;

export const teamCollabBotsThreadReplyAndDispatchRpc = definePermittedRpc({
  name: "team_collab.bots.thread_reply_and_dispatch.request",
  permissions: ["workspace.write"],
  input: z.object({
    actorMemberId: TeamMemberIdSchema,
    threadId: z.string().trim().min(1).max(128),
    decisionText: z.string().trim().min(1).max(4000),
    targetBotId: BotIdSchema,
    title: z.string().trim().min(1).max(160).optional(),
    iconKey: BotTaskIconKeySchema.nullable().optional(),
    workspaceId: z.string().trim().min(1).max(128).nullable().optional(),
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    threadId: z.string(),
    sourceBotId: z.string(),
    targetBotId: z.string(),
    taskId: BotTaskIdSchema,
    delegationId: z.string(),
    targetThreadId: z.string().nullable().default(null),
    settledAt: z.string(),
    iconKey: BotTaskIconKeySchema.nullable().default(null),
    replayed: z.boolean().default(false),
  }),
});
export type TeamCollabBotsThreadReplyAndDispatchInput = z.infer<
  typeof teamCollabBotsThreadReplyAndDispatchRpc.input
>;
export type TeamCollabBotsThreadReplyAndDispatchOutput = z.infer<
  typeof teamCollabBotsThreadReplyAndDispatchRpc.output
>;

export const teamCollabBotsTaskActionRpc = definePermittedRpc({
  name: "team_collab.bots.task_action.request",
  permissions: ["workspace.write"],
  input: z.object({
    actorMemberId: TeamMemberIdSchema,
    taskId: BotTaskIdSchema,
    action: CommandCenterTaskActionKindSchema,
    targetBotId: BotIdSchema.optional(),
    note: z.string().trim().max(2000).optional(),
    expectedUpdatedAt: z.string().trim().min(1).max(64).optional(),
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    task: BotTaskRecordSchema,
    action: CommandCenterTaskActionKindSchema,
    previousStatus: BotTaskStatusSchema,
    previousOwnerBotId: z.string(),
    eventId: z.string().nullable().default(null),
    replayed: z.boolean().default(false),
  }),
});
export type TeamCollabBotsTaskActionInput = z.infer<typeof teamCollabBotsTaskActionRpc.input>;
export type TeamCollabBotsTaskActionOutput = z.infer<typeof teamCollabBotsTaskActionRpc.output>;

export const teamCollabBotsDirectDelegateRpc = definePermittedRpc({
  name: "team_collab.bots.direct_delegate.request",
  permissions: ["workspace.write"],
  input: z.object({
    actorMemberId: TeamMemberIdSchema,
    targetBotId: BotIdSchema,
    title: z.string().trim().min(1).max(160),
    summary: z.string().max(4000).optional().default(""),
    priority: BotTaskPrioritySchema.optional().default("normal"),
    iconKey: BotTaskIconKeySchema.nullable().optional(),
    workspaceId: z.string().trim().min(1).max(128).nullable().optional(),
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    taskId: BotTaskIdSchema,
    delegationId: z.string(),
    targetBotId: z.string(),
    threadId: z.string().nullable().default(null),
    agentId: z.string().nullable().default(null),
    iconKey: BotTaskIconKeySchema.nullable().default(null),
    task: BotTaskRecordSchema,
    replayed: z.boolean().default(false),
  }),
});
export type TeamCollabBotsDirectDelegateInput = z.infer<
  typeof teamCollabBotsDirectDelegateRpc.input
>;
export type TeamCollabBotsDirectDelegateOutput = z.infer<
  typeof teamCollabBotsDirectDelegateRpc.output
>;

export const SCHEDULE_RERUN_COOLDOWN_MS = 30_000 as const;

export function makeScheduleRerunCooldownKey(scheduleId: string): string {
  return `schedule_rerun:${scheduleId.trim()}`;
}

export const teamCollabBotsScheduleToggleRpc = definePermittedRpc({
  name: "team_collab.bots.schedule.toggle",
  permissions: ["automation.manage", "daemon.manage"],
  input: z
    .object({
      botId: BotIdSchema,
      actorMemberId: TeamMemberIdSchema,
      scheduleId: BotIdSchema,
      enabled: z.boolean(),
      expectedUpdatedAt: z.string().trim().min(1).max(64),
    })
    .strict(),
  output: z.object({
    ok: z.boolean(),
    botId: BotIdSchema,
    scheduleId: BotIdSchema,
    enabled: z.boolean(),
    updatedAt: z.string(),
    note: z.literal("in_flight_not_interrupted").default("in_flight_not_interrupted"),
  }),
});
export type TeamCollabBotsScheduleToggleInput = z.infer<
  typeof teamCollabBotsScheduleToggleRpc.input
>;
export type TeamCollabBotsScheduleToggleOutput = z.infer<
  typeof teamCollabBotsScheduleToggleRpc.output
>;

export const teamCollabBotsScheduleRerunRpc = definePermittedRpc({
  name: "team_collab.bots.schedule.rerun",
  permissions: ["automation.manage", "daemon.manage"],
  input: z
    .object({
      botId: BotIdSchema,
      actorMemberId: TeamMemberIdSchema,
      triggerRunId: z.string().trim().min(1).max(128),
      idempotencyKey: z.string().trim().min(1).max(128),
    })
    .strict(),
  output: z.object({
    ok: z.boolean(),
    botId: BotIdSchema,
    scheduleId: BotIdSchema,
    sourceTriggerRunId: z.string(),
    run: BotTriggerRunRecordSchema,
    cooldownUntil: z.string(),
    replayed: z.boolean().default(false),
  }),
});
export type TeamCollabBotsScheduleRerunInput = z.infer<typeof teamCollabBotsScheduleRerunRpc.input>;
export type TeamCollabBotsScheduleRerunOutput = z.infer<
  typeof teamCollabBotsScheduleRerunRpc.output
>;

export const WORKSPACE_AGENT_CANCEL_REASON_MAX_CHARS = 240 as const;
export const WORKSPACE_AGENT_CANCEL_DIRTY_PREVIEW_LIMIT = 12 as const;

export const WorkspaceAgentCancelErrorCodeSchema = z.enum([
  "ok",
  "dirty_confirmation_required",
  "host_offline",
  "permission_denied",
  "internal_bot_protected",
  "turn_conflict",
  "not_found",
  "not_running",
  "cancel_unsupported",
  "cancel_failed",
]);
export type WorkspaceAgentCancelErrorCode = z.infer<typeof WorkspaceAgentCancelErrorCodeSchema>;

export const teamCollabWorkspacesAgentCancelRpc = definePermittedRpc({
  name: "team_collab.workspaces.agent.cancel",
  permissions: ["workspace.write", "hub.execute"],
  input: z
    .object({
      workspaceId: z.string().trim().min(1).max(200),
      agentId: z.string().trim().min(1).max(200),
      actorMemberId: TeamMemberIdSchema,
      expectedTurnId: z.string().trim().min(1).max(200),
      idempotencyKey: z.string().trim().min(1).max(128),
      serverId: z.string().trim().min(1).max(200).nullable().optional(),
      confirmDirty: z.boolean().optional().default(false),
      reason: z.string().trim().max(WORKSPACE_AGENT_CANCEL_REASON_MAX_CHARS).optional(),
    })
    .strict(),
  output: z.object({
    ok: z.boolean(),
    workspaceId: z.string(),
    agentId: z.string(),
    serverId: z.string().nullable(),
    cancelledTurnId: z.string(),
    replayed: z.boolean().default(false),
    code: WorkspaceAgentCancelErrorCodeSchema.default("ok"),
    message: z.string().nullable().optional(),
    isDirty: z.boolean().nullable().optional(),
    dirtyUnknown: z.boolean().optional(),
    dirtyFileCount: z.number().int().nonnegative().nullable().optional(),
    dirtyFiles: z.array(z.string()).optional(),
    dirtyReason: z.string().nullable().optional(),
    currentTurnId: z.string().nullable().optional(),
  }),
});
export type TeamCollabWorkspacesAgentCancelInput = z.infer<
  typeof teamCollabWorkspacesAgentCancelRpc.input
>;
export type TeamCollabWorkspacesAgentCancelOutput = z.infer<
  typeof teamCollabWorkspacesAgentCancelRpc.output
>;
