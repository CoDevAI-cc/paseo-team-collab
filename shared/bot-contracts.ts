import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import {
  BotAttachmentRoleSchema,
  BotAutoAttachModeSchema,
  BotAvatarSchema,
  BotBuiltinToolGroupSchema,
  BotDefinitionSchema,
  BotDelegationRecordSchema,
  BotEventSubscriptionSchema,
  BotEvolutionProposalSchema,
  BotGuardrailStatusSchema,
  BotGuardrailsSchema,
  BotIdSchema,
  BotMcpBindingSchema,
  BotMcpServerEntrySchema,
  BotMcpTransportSchema,
  BotMemoryDocSummarySchema,
  BotMemoryPolicySchema,
  BotRuntimeSummarySchema,
  BotScheduleSchema,
  BotScopeSchema,
  BotSkillSummarySchema,
  BotTemplateIdSchema,
  BotThreadSummarySchema,
  BotTriggerRunRecordSchema,
  BotWebhookChannelSchema,
  TextOptimizeFieldKindSchema,
} from "./bots.js";

const ActorMemberIdInput = z.string().trim().min(1).max(64).nullable().optional();

const SecretValuesMapInput = z
  .record(z.string().trim().min(1).max(128), z.string().max(8192))
  .optional();

export const teamCollabBotsListRpc = defineRpc({
  name: "team_collab.bots.list.request",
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

export const teamCollabBotsGetRpc = defineRpc({
  name: "team_collab.bots.get.request",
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

export const teamCollabBotsCreateRpc = defineRpc({
  name: "team_collab.bots.create.request",
  input: z.object({
    id: BotIdSchema.optional(),
    name: z.string().trim().min(1).max(80),
    shortName: z.string().trim().min(1).max(24).optional(),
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
    coreMemoryMarkdown: z.string().max(65536).optional(),
    memoryPolicy: BotMemoryPolicySchema.optional(),
    mcpBindings: z.array(BotMcpBindingSchema).max(32).optional(),
    enabledHostSkillIds: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
    enabledBuiltinToolGroups: z.array(BotBuiltinToolGroupSchema).max(10).optional(),
    webhooks: z.array(BotWebhookChannelSchema).max(20).optional(),
    schedules: z.array(BotScheduleSchema).max(20).optional(),
    eventSubscriptions: z.array(BotEventSubscriptionSchema).max(20).optional(),
    guardrails: BotGuardrailsSchema.optional(),
    autoAttachToAgents: BotAutoAttachModeSchema.optional(),
    defaultAttachmentRole: BotAttachmentRoleSchema.optional(),
    planGateEnabled: z.boolean().optional(),
    inlineSecretValues: SecretValuesMapInput,
  }),
  output: z.object({
    ok: z.boolean(),
    summary: BotRuntimeSummarySchema,
  }),
});
export type TeamCollabBotsCreateInput = z.infer<typeof teamCollabBotsCreateRpc.input>;
export type TeamCollabBotsCreateOutput = z.infer<typeof teamCollabBotsCreateRpc.output>;

export const teamCollabBotsUpdateRpc = defineRpc({
  name: "team_collab.bots.update.request",
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(80).optional(),
    shortName: z.string().trim().min(1).max(24).nullable().optional(),
    description: z.string().trim().max(400).nullable().optional(),
    avatar: BotAvatarSchema.optional(),
    scope: BotScopeSchema.optional(),
    teamSlug: z.string().trim().min(1).max(32).nullable().optional(),
    maintainerMemberIds: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
    provider: z.string().trim().min(1).max(120).nullable().optional(),
    model: z.string().trim().min(1).max(160).nullable().optional(),
    thinkingOptionId: z.string().trim().min(1).max(64).nullable().optional(),
    memoryPolicy: BotMemoryPolicySchema.optional(),
    mcpBindings: z.array(BotMcpBindingSchema).max(32).optional(),
    enabledHostSkillIds: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
    enabledBuiltinToolGroups: z.array(BotBuiltinToolGroupSchema).max(10).optional(),
    webhooks: z.array(BotWebhookChannelSchema).max(20).optional(),
    schedules: z.array(BotScheduleSchema).max(20).optional(),
    eventSubscriptions: z.array(BotEventSubscriptionSchema).max(20).optional(),
    guardrails: BotGuardrailsSchema.optional(),
    autoAttachToAgents: BotAutoAttachModeSchema.optional(),
    defaultAttachmentRole: BotAttachmentRoleSchema.optional(),
    planGateEnabled: z.boolean().optional(),
    inlineSecretValues: SecretValuesMapInput,
  }),
  output: z.object({
    ok: z.boolean(),
    summary: BotRuntimeSummarySchema,
  }),
});
export type TeamCollabBotsUpdateInput = z.infer<typeof teamCollabBotsUpdateRpc.input>;
export type TeamCollabBotsUpdateOutput = z.infer<typeof teamCollabBotsUpdateRpc.output>;

export const teamCollabBotsDeleteRpc = defineRpc({
  name: "team_collab.bots.delete.request",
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

export const teamCollabBotsBrainReadRpc = defineRpc({
  name: "team_collab.bots.brain_read.request",
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: ActorMemberIdInput,
  }),
  output: z.object({
    bot: BotDefinitionSchema,
    hostId: z.string(),
    canEdit: z.boolean(),
    soulMarkdown: z.string(),
    coreMemoryMarkdown: z.string(),
    coreMemoryBytes: z.number().int().nonnegative(),
    memoryDocs: z.array(BotMemoryDocSummarySchema),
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

export const teamCollabBotsBrainSaveRpc = defineRpc({
  name: "team_collab.bots.brain_save.request",
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: z.string().trim().min(1).max(64),
    soulMarkdown: z.string().max(65536).optional(),
    coreMemoryMarkdown: z.string().max(65536).optional(),
    archiveRelPath: z.string().trim().min(1).max(160).optional(),
    archiveContent: z.string().max(131072).optional(),
    memoryPolicy: BotMemoryPolicySchema.optional(),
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

export const teamCollabBotsMemorySearchRpc = defineRpc({
  name: "team_collab.bots.memory_search.request",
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

export const teamCollabBotsMemoryDeleteRpc = defineRpc({
  name: "team_collab.bots.memory_delete.request",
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

export const teamCollabBotsAvatarUploadRpc = defineRpc({
  name: "team_collab.bots.avatar_upload.request",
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

export const teamCollabBotsThreadCreateRpc = defineRpc({
  name: "team_collab.bots.thread_create.request",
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

export const teamCollabBotsSendRpc = defineRpc({
  name: "team_collab.bots.send.request",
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

export const teamCollabMcpRegistryListRpc = defineRpc({
  name: "team_collab.mcp.registry_list.request",
  input: z.object({}).optional().default({}),
  output: z.object({
    templates: z.array(BotMcpServerEntrySchema),
    configuredSecretKeys: z.array(z.string()),
  }),
});
export type TeamCollabMcpRegistryListOutput = z.infer<typeof teamCollabMcpRegistryListRpc.output>;

export const teamCollabMcpRegistryUpsertRpc = defineRpc({
  name: "team_collab.mcp.registry_upsert.request",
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

export const teamCollabMcpRegistryRemoveRpc = defineRpc({
  name: "team_collab.mcp.registry_remove.request",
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

export const teamCollabMcpRegistryTestRpc = defineRpc({
  name: "team_collab.mcp.registry_test.request",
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

export const teamCollabBotsSkillSaveRpc = defineRpc({
  name: "team_collab.bots.skill_save.request",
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

export const teamCollabBotsSkillDeleteRpc = defineRpc({
  name: "team_collab.bots.skill_delete.request",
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

export const teamCollabBotsTriggerRunRpc = defineRpc({
  name: "team_collab.bots.trigger_run.request",
  input: z.object({
    botId: BotIdSchema,
    actorMemberId: z.string().trim().min(1).max(64),
    scheduleId: BotIdSchema.optional(),
    prompt: z.string().trim().min(1).max(4000).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    run: BotTriggerRunRecordSchema,
  }),
});
export type TeamCollabBotsTriggerRunInput = z.infer<typeof teamCollabBotsTriggerRunRpc.input>;
export type TeamCollabBotsTriggerRunOutput = z.infer<typeof teamCollabBotsTriggerRunRpc.output>;

export const teamCollabBotsGuardrailResetRpc = defineRpc({
  name: "team_collab.bots.guardrail_reset.request",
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

export const teamCollabBotsWebhookTestRpc = defineRpc({
  name: "team_collab.bots.webhook_test.request",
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

export const teamCollabBotsThreadUpdateRpc = defineRpc({
  name: "team_collab.bots.thread_update.request",
  input: z.object({
    botId: BotIdSchema,
    threadId: z.string().trim().min(1).max(128),
    actorMemberId: z.string().trim().min(1).max(64),
    title: z.string().trim().min(1).max(120).optional(),
    archived: z.boolean().optional(),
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

export const teamCollabBotsEvolutionResolveRpc = defineRpc({
  name: "team_collab.bots.evolution_resolve.request",
  input: z.object({
    botId: BotIdSchema,
    proposalId: z.string().trim().min(1).max(64),
    actorMemberId: z.string().trim().min(1).max(64),
    decision: z.enum(["accept", "reject"]),
    editedMarkdown: z.string().min(1).max(65536).optional(),
    decisionNote: z.string().trim().max(500).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    proposal: BotEvolutionProposalSchema,
    proposals: z.array(BotEvolutionProposalSchema),
  }),
});
export type TeamCollabBotsEvolutionResolveInput = z.infer<
  typeof teamCollabBotsEvolutionResolveRpc.input
>;
export type TeamCollabBotsEvolutionResolveOutput = z.infer<
  typeof teamCollabBotsEvolutionResolveRpc.output
>;

export const teamCollabTextOptimizeRpc = defineRpc({
  name: "team_collab.text.optimize.request",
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

export const teamCollabBotsMarkReadRpc = defineRpc({
  name: "team_collab.bots.mark_read.request",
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

export const teamCollabAgentBotsGetRpc = defineRpc({
  name: "team_collab.agent_bots.get.request",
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

export const teamCollabAgentBotsSetRpc = defineRpc({
  name: "team_collab.agent_bots.set.request",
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
