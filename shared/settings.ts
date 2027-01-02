import { isValidPluginWebBaseUrl } from "./web-surface-url.js";
import { isValidTopologyPaseoUrl } from "./hub-topology-schema.js";
import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { IDENTITY_COLOR_NAMES, type IdentityColorName } from "./identity-palette.js";
import { OfflineMemberPrefsStashSchema } from "./member-prefs.js";
import {
  DEFAULT_MODELS_DEV_ENDPOINT_URL,
  ModelPriceOverrideSchema,
  type ModelPriceOverride,
} from "./model-pricing.js";
import {
  AgentRoutingMetadataSchema,
  BotRoutingPolicySchema,
  BotRoutingPresetOverrideSchema,
  bumpRoutingTier,
  cloneDefaultHostModelRoutingSettings,
  cloneDefaultRoutingPresets,
  cloneEmptyTierModels,
  DEFAULT_HOST_MODEL_ROUTING_SETTINGS,
  DEFAULT_PROVIDER_CONCURRENCY_LIMITS,
  DEFAULT_ROUTING_PRESETS,
  formatRoutingDecisionSummary,
  HostModelRoutingSettingsSchema,
  inferProviderFamily,
  NOOP_BUDGET_ROUTING_ADVISOR,
  parseAgentRoutingMetadata,
  REPO_REVIEW_GATE_MODES,
  RepoReviewGateModeSchema,
  RepoTeamCollabConfigSchema,
  resolveCatalogEntryTiers,
  resolveDefaultFirstByteTimeoutSec,
  resolveOrderedTierModels,
  ROUTING_CAPABILITY_REQUIREMENTS,
  ROUTING_CATALOG_SOURCES,
  ROUTING_ESCALATION_MODES,
  ROUTING_FALLBACK_STRATEGIES,
  ROUTING_LOAD_BALANCE_MODES,
  ROUTING_RISK_LEVELS,
  ROUTING_TIERS,
  ROUTING_TRIGGER_SOURCES,
  RoutingCapabilityRequirementSchema,
  RoutingCatalogEntrySchema,
  RoutingCatalogSourceSchema,
  RoutingCircuitBreakerSettingsSchema,
  RoutingEscalationModeSchema,
  RoutingEscalationSettingsSchema,
  RoutingFallbackCandidateSchema,
  RoutingFallbackStrategySchema,
  RoutingLoadBalanceModeSchema,
  RoutingModelCapabilitiesSchema,
  RoutingPresetSchema,
  RoutingRiskLevelSchema,
  RoutingTierModelsSchema,
  RoutingTierSchema,
  RoutingTriggerRulesSchema,
  RoutingTriggerSourceSchema,
  TEAM_COLLAB_DISPATCH_LEAF_ENV,
  TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY,
  TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY,
  TEAM_COLLAB_ROUTING_META_KEY,
  type AgentRoutingMetadata,
  type BotRoutingPolicy,
  type BotRoutingPresetOverride,
  type BudgetRoutingAdvisor,
  type BudgetRoutingAdvisorContext,
  type BudgetRoutingAdvisorDecision,
  type HostModelRoutingSettings,
  type RepoReviewGateMode,
  type RepoTeamCollabConfig,
  type RoutingCapabilityRequirement,
  type RoutingCatalogEntry,
  type RoutingCatalogSource,
  type RoutingCircuitBreakerSettings,
  type RoutingEscalationMode,
  type RoutingEscalationSettings,
  type RoutingFallbackCandidate,
  type RoutingFallbackStrategy,
  type RoutingLoadBalanceMode,
  type RoutingModelCapabilities,
  type RoutingPreset,
  type RoutingRiskLevel,
  type RoutingTier,
  type RoutingTierModels,
  type RoutingTriggerRules,
  type RoutingTriggerSource,
} from "./model-routing.js";

export {
  AgentRoutingMetadataSchema,
  BotRoutingPolicySchema,
  BotRoutingPresetOverrideSchema,
  bumpRoutingTier,
  cloneDefaultHostModelRoutingSettings,
  cloneDefaultRoutingPresets,
  cloneEmptyTierModels,
  DEFAULT_HOST_MODEL_ROUTING_SETTINGS,
  DEFAULT_PROVIDER_CONCURRENCY_LIMITS,
  DEFAULT_ROUTING_PRESETS,
  formatRoutingDecisionSummary,
  HostModelRoutingSettingsSchema,
  inferProviderFamily,
  NOOP_BUDGET_ROUTING_ADVISOR,
  parseAgentRoutingMetadata,
  REPO_REVIEW_GATE_MODES,
  RepoReviewGateModeSchema,
  RepoTeamCollabConfigSchema,
  resolveCatalogEntryTiers,
  resolveDefaultFirstByteTimeoutSec,
  resolveOrderedTierModels,
  ROUTING_CAPABILITY_REQUIREMENTS,
  ROUTING_CATALOG_SOURCES,
  ROUTING_ESCALATION_MODES,
  ROUTING_FALLBACK_STRATEGIES,
  ROUTING_LOAD_BALANCE_MODES,
  ROUTING_RISK_LEVELS,
  ROUTING_TIERS,
  ROUTING_TRIGGER_SOURCES,
  RoutingCapabilityRequirementSchema,
  RoutingCatalogEntrySchema,
  RoutingCatalogSourceSchema,
  RoutingCircuitBreakerSettingsSchema,
  RoutingEscalationModeSchema,
  RoutingEscalationSettingsSchema,
  RoutingFallbackCandidateSchema,
  RoutingFallbackStrategySchema,
  RoutingLoadBalanceModeSchema,
  RoutingModelCapabilitiesSchema,
  RoutingPresetSchema,
  RoutingRiskLevelSchema,
  RoutingTierModelsSchema,
  RoutingTierSchema,
  RoutingTriggerRulesSchema,
  RoutingTriggerSourceSchema,
  TEAM_COLLAB_DISPATCH_LEAF_ENV,
  TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY,
  TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY,
  TEAM_COLLAB_ROUTING_META_KEY,
  type AgentRoutingMetadata,
  type BotRoutingPolicy,
  type BotRoutingPresetOverride,
  type BudgetRoutingAdvisor,
  type BudgetRoutingAdvisorContext,
  type BudgetRoutingAdvisorDecision,
  type HostModelRoutingSettings,
  type RepoReviewGateMode,
  type RepoTeamCollabConfig,
  type RoutingCapabilityRequirement,
  type RoutingCatalogEntry,
  type RoutingCatalogSource,
  type RoutingCircuitBreakerSettings,
  type RoutingEscalationMode,
  type RoutingEscalationSettings,
  type RoutingFallbackCandidate,
  type RoutingFallbackStrategy,
  type RoutingLoadBalanceMode,
  type RoutingModelCapabilities,
  type RoutingPreset,
  type RoutingRiskLevel,
  type RoutingTier,
  type RoutingTierModels,
  type RoutingTriggerRules,
  type RoutingTriggerSource,
};
import {
  cloneDefaultHostSoundAlertSettings,
  cloneDefaultDeviceSoundPreferences,
  DEFAULT_DEVICE_SOUND_PREFERENCES,
  DEFAULT_HOST_SOUND_ALERT_SETTINGS,
  DeviceSoundPreferencesSchema,
  HostSoundAlertSettingsSchema,
  parseWorkspaceSoundOverrideMetadata,
  serializeWorkspaceSoundOverrideMetadata,
  TEAM_COLLAB_SOUND_META_KEY,
  type DeviceSoundPreferences,
  type HostSoundAlertSettings,
  type WorkspaceSoundOverride,
} from "./sound-alerts.js";
import {
  buildFallbackSemanticSlots,
  buildNamingExtractionPrompt,
  buildNamingOutputSchema,
  cloneDefaultAgentNamingRule,
  cloneDefaultHostNamingSettings,
  cloneDefaultWorkspaceNamingRule,
  computeRuleDigest,
  DEFAULT_HOST_NAMING_SETTINGS,
  DETERMINISTIC_NAMING_VARS,
  EntityNamingMetadataSchema,
  extractTemplateVariables,
  findMatchingProjectOverride,
  HostNamingSettingsSchema,
  isInternalNamingAgent,
  MAX_EXPLICIT_AGENT_TITLE_CHARS,
  MAX_NAMING_EXTRA_INSTRUCTIONS_CHARS,
  MAX_NAMING_TEMPLATE_CHARS,
  measureTitleVisualWidth,
  NAMING_LANGUAGES,
  NAMING_PRESET_IDS,
  NAMING_PRESETS,
  NAMING_TARGET_KINDS,
  NAMING_TARGET_LANGUAGES,
  NamingAgentRuleSchema,
  NamingDeliveryChannelSchema,
  NamingEntityStatusSchema,
  NamingLanguageSchema,
  NamingLockedReasonSchema,
  NamingModelOverrideSchema,
  NamingPresetIdSchema,
  NamingPresetOrCustomSchema,
  NamingProjectAgentOverrideSchema,
  NamingProjectOverrideSchema,
  NamingProjectWorkspaceOverrideSchema,
  NamingSourceKindSchema,
  NamingTargetKindSchema,
  NamingTargetLanguageSchema,
  NamingWorkspaceRuleSchema,
  parseEntityNamingMetadata,
  parseStructuredSemanticSlots,
  renderNamingTemplate,
  rerenderTitleForOwnershipChange,
  resolveEffectiveAgentTitle,
  resolveEffectiveNamingRule,
  sanitizeGeneratedTitle,
  sanitizeSingleLineValue,
  SEMANTIC_NAMING_SLOTS,
  SemanticNamingSlotsValueSchema,
  TEAM_COLLAB_INTERNAL_META_KEY,
  TEAM_COLLAB_INTERNAL_NAMING_VALUE,
  TEAM_COLLAB_NAMING_META_KEY,
  templateUsesOwnershipVars,
  truncateByVisualWidth,
  WORKSPACE_TITLE_HARD_CHARS,
  WORKSPACE_TITLE_SOFT_WIDTH,
  type DeterministicNamingVar,
  type EffectiveNamingRule,
  type EntityNamingMetadata,
  type FallbackSemanticContext,
  type HostNamingSettings,
  type NamingAgentRule,
  type NamingDeliveryChannel,
  type NamingEntityStatus,
  type NamingLanguage,
  type NamingLockedReason,
  type NamingModelOverride,
  type NamingPresetDefinition,
  type NamingPresetId,
  type NamingPresetOrCustom,
  type NamingProjectAgentOverride,
  type NamingProjectOverride,
  type NamingProjectWorkspaceOverride,
  type NamingPromptBuildInput,
  type NamingSourceKind,
  type NamingTargetKind,
  type NamingTargetLanguage,
  type NamingValuesMap,
  type NamingVariableExtraction,
  type NamingVariableKey,
  type NamingWorkspaceRule,
  type ProjectLookupContext,
  type SemanticNamingSlot,
  type SemanticNamingSlotsValue,
} from "./naming.js";

import {
  appearanceSettings,
  AppearanceDocumentSchema,
  AppearanceSchema,
  EMPTY_APPEARANCE,
  GROUP_COLOR_VALUES,
  isEmptyAppearance,
  NO_APPEARANCE,
  resolveGroupColorHex,
  type Appearance,
  type AppearanceDocument,
} from "./appearance.js";
import {
  copyGlobalGroupsToMemberInDoc,
  createGroupInDoc,
  deleteGroupInDoc,
  EMPTY_GROUPS,
  EMPTY_GROUPS_SLICE,
  GROUP_COLORS,
  GroupColorSchema,
  groupIcon,
  GroupIconSchema,
  groupOfProject,
  GroupSchema,
  groupsSettings,
  GroupsDocumentSchema,
  GroupsSliceSchema,
  hasGroupsData,
  hasGroupsOrMembership,
  moveGroupInDoc,
  moveGroupStepInDoc,
  moveProjectInDoc,
  normalizeGroupScopeMemberId,
  parentOf,
  patchGroupSliceInDoc,
  reorderGroupInDoc,
  reorderProjectInDoc,
  resolveGroupsSlice,
  sortByProjectOrder,
  subgroupsOf,
  topGroupOfProject,
  topLevelGroups,
  updateGroupInDoc,
  type Group,
  type GroupColor,
  type GroupDraft,
  type GroupIcon,
  type GroupsDocument,
  type GroupsSlice,
} from "./groups.js";

import {
  BOT_AVATAR_MAX_BYTES,
  BOT_CORE_MEMORY_DEFAULT_MAX_BYTES,
  BOT_CORE_MEMORY_MAX_BYTES,
  BOT_CORE_MEMORY_MIN_BYTES,
  BOT_ID_PATTERN,
  BOT_LEARNING_PROMPT_VERSION,
  BOT_PERIODIC_LEARNING_SCHEDULE_ID,
  BOT_STARTER_TEMPLATES,
  BotAvatarPresetIdSchema,
  BotAvatarSchema,
  BotBuiltinToolGroupSchema,
  BotDefinitionSchema,
  BotDockScopeFilterSchema,
  BotEvolutionProposalSchema,
  BotEvolutionStatusSchema,
  BotEvolutionTargetSchema,
  BotGuardrailsSchema,
  BotIdSchema,
  BotMcpBindingSchema,
  BotMcpRoleSchema,
  BotMcpServerEntrySchema,
  BotMcpTransportSchema,
  BotMemoryDocSummarySchema,
  BotMemoryModeSchema,
  BotMemoryPolicySchema,
  BotRuntimeStatusSchema,
  BotRuntimeSummarySchema,
  BotScopeSchema,
  BotTemplateIdSchema,
  BotThreadSummarySchema,
  BotWritePolicySchema,
  buildDefaultLearningSchedule,
  canMemberEditBot,
  canMemberViewBot,
  DEFAULT_BOT_AVATAR,
  DEFAULT_BOT_GUARDRAILS,
  DEFAULT_BOT_MEMORY_POLICY,
  DEFAULT_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS,
  DEFAULT_TEAM_BOTS_SETTINGS,
  DEFAULT_TEAM_MCP_REGISTRY_SETTINGS,
  extractDurablePreferenceCandidate,
  formatBotTeamAttributedMessage,
  getBotStarterTemplate,
  getRecommendedHostSkillIdsForTemplate,
  isDecisionProxyDirectory,
  isInternalBotAgentRecord,
  isInternalBotWorkspaceRecord,
  isInternalDecisionProxyAgentRecord,
  isInternalOptimizerAgentRecord,
  isLegacyDefaultLearningPrompt,
  isManagedBotDirectory,
  isManagedBotMetadata,
  isValidSimpleCronExpr,
  makeBotDockKey,
  MAX_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS,
  MEMBER_ID_PATTERN,
  parseManagedBotMetadata,
  refreshLegacyLearningSchedule,
  sortBotsForDock,
  TEAM_COLLAB_BOT_ID_META_KEY,
  TEAM_COLLAB_BOT_SCOPE_META_KEY,
  TEAM_COLLAB_BOT_THREAD_ID_META_KEY,
  TEAM_COLLAB_INTERNAL_DECISION_PROXY_VALUE,
  TEAM_COLLAB_INTERNAL_OPTIMIZER_VALUE,
  TEAM_SLUG_PATTERN,
  teamBotsSettings,
  TeamBotsSettingsSchema,
  teamMcpRegistrySettings,
  TeamMcpRegistrySettingsSchema,
  TeamMemberIdSchema,
  TeamSlugSchema,
  TextOptimizeFieldKindSchema,
  type BotAvatar,
  type BotAvatarPresetId,
  type BotBuiltinToolGroup,
  type BotDefinition,
  type BotDockScopeFilter,
  type BotEvolutionProposal,
  type BotEvolutionStatus,
  type BotEvolutionTarget,
  type BotGuardrails,
  type BotMcpBinding,
  type BotMcpRole,
  type BotMcpServerEntry,
  type BotMcpTransport,
  type BotMemoryDocSummary,
  type BotMemoryMode,
  type BotMemoryPolicy,
  type BotRuntimeStatus,
  type BotRuntimeSummary,
  type BotScope,
  type BotStarterTemplate,
  type BotTemplateId,
  type BotThreadSummary,
  type BotWritePolicy,
  type ManagedBotMetadata,
  type TeamBotsSettings,
  type TeamMcpRegistrySettings,
  type TeamSlug,
  type TextOptimizeFieldKind,
} from "./bots.js";
import { cloneDefaultDecisionProxyPolicy, DecisionProxyPolicySchema } from "./decision-proxy.js";

export * from "./decision-proxy.js";

export {
  BOT_AVATAR_MAX_BYTES,
  BOT_CORE_MEMORY_DEFAULT_MAX_BYTES,
  BOT_CORE_MEMORY_MAX_BYTES,
  BOT_CORE_MEMORY_MIN_BYTES,
  BOT_ID_PATTERN,
  BOT_LEARNING_PROMPT_VERSION,
  BOT_PERIODIC_LEARNING_SCHEDULE_ID,
  BOT_STARTER_TEMPLATES,
  BotAvatarPresetIdSchema,
  BotAvatarSchema,
  BotBuiltinToolGroupSchema,
  BotDefinitionSchema,
  BotDockScopeFilterSchema,
  BotEvolutionProposalSchema,
  BotEvolutionStatusSchema,
  BotEvolutionTargetSchema,
  BotGuardrailsSchema,
  BotIdSchema,
  BotMcpBindingSchema,
  BotMcpRoleSchema,
  BotMcpServerEntrySchema,
  BotMcpTransportSchema,
  BotMemoryDocSummarySchema,
  BotMemoryModeSchema,
  BotMemoryPolicySchema,
  BotRuntimeStatusSchema,
  BotRuntimeSummarySchema,
  BotScopeSchema,
  BotTemplateIdSchema,
  BotThreadSummarySchema,
  BotWritePolicySchema,
  buildDefaultLearningSchedule,
  canMemberEditBot,
  canMemberViewBot,
  DEFAULT_BOT_AVATAR,
  DEFAULT_BOT_GUARDRAILS,
  DEFAULT_BOT_MEMORY_POLICY,
  DEFAULT_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS,
  DEFAULT_TEAM_BOTS_SETTINGS,
  DEFAULT_TEAM_MCP_REGISTRY_SETTINGS,
  extractDurablePreferenceCandidate,
  formatBotTeamAttributedMessage,
  getBotStarterTemplate,
  getRecommendedHostSkillIdsForTemplate,
  isDecisionProxyDirectory,
  isInternalBotAgentRecord,
  isInternalBotWorkspaceRecord,
  isInternalDecisionProxyAgentRecord,
  isInternalOptimizerAgentRecord,
  isLegacyDefaultLearningPrompt,
  isManagedBotDirectory,
  isManagedBotMetadata,
  isValidSimpleCronExpr,
  makeBotDockKey,
  MAX_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS,
  MEMBER_ID_PATTERN,
  parseManagedBotMetadata,
  refreshLegacyLearningSchedule,
  sortBotsForDock,
  TEAM_COLLAB_BOT_ID_META_KEY,
  TEAM_COLLAB_BOT_SCOPE_META_KEY,
  TEAM_COLLAB_BOT_THREAD_ID_META_KEY,
  TEAM_COLLAB_INTERNAL_DECISION_PROXY_VALUE,
  TEAM_COLLAB_INTERNAL_OPTIMIZER_VALUE,
  TEAM_SLUG_PATTERN,
  teamBotsSettings,
  TeamBotsSettingsSchema,
  teamMcpRegistrySettings,
  TeamMcpRegistrySettingsSchema,
  TeamMemberIdSchema,
  TeamSlugSchema,
  TextOptimizeFieldKindSchema,
  type BotAvatar,
  type BotAvatarPresetId,
  type BotBuiltinToolGroup,
  type BotDefinition,
  type BotDockScopeFilter,
  type BotEvolutionProposal,
  type BotEvolutionStatus,
  type BotEvolutionTarget,
  type BotGuardrails,
  type BotMcpBinding,
  type BotMcpRole,
  type BotMcpServerEntry,
  type BotMcpTransport,
  type BotMemoryDocSummary,
  type BotMemoryMode,
  type BotMemoryPolicy,
  type BotRuntimeStatus,
  type BotRuntimeSummary,
  type BotScope,
  type BotStarterTemplate,
  type BotTemplateId,
  type BotThreadSummary,
  type BotWritePolicy,
  type ManagedBotMetadata,
  type TeamBotsSettings,
  type TeamMcpRegistrySettings,
  type TeamSlug,
  type TextOptimizeFieldKind,
};

export {
  appearanceSettings,
  AppearanceDocumentSchema,
  AppearanceSchema,
  copyGlobalGroupsToMemberInDoc,
  createGroupInDoc,
  DEFAULT_DEVICE_SOUND_PREFERENCES,
  DEFAULT_HOST_SOUND_ALERT_SETTINGS,
  deleteGroupInDoc,
  DeviceSoundPreferencesSchema,
  EMPTY_APPEARANCE,
  EMPTY_GROUPS,
  EMPTY_GROUPS_SLICE,
  GROUP_COLORS,
  GROUP_COLOR_VALUES,
  GroupColorSchema,
  groupIcon,
  GroupIconSchema,
  groupOfProject,
  GroupSchema,
  groupsSettings,
  GroupsDocumentSchema,
  GroupsSliceSchema,
  hasGroupsData,
  hasGroupsOrMembership,
  HostSoundAlertSettingsSchema,
  isEmptyAppearance,
  moveGroupInDoc,
  moveGroupStepInDoc,
  moveProjectInDoc,
  NO_APPEARANCE,
  normalizeGroupScopeMemberId,
  parentOf,
  parseWorkspaceSoundOverrideMetadata,
  patchGroupSliceInDoc,
  reorderGroupInDoc,
  reorderProjectInDoc,
  resolveGroupColorHex,
  resolveGroupsSlice,
  serializeWorkspaceSoundOverrideMetadata,
  sortByProjectOrder,
  subgroupsOf,
  TEAM_COLLAB_SOUND_META_KEY,
  topGroupOfProject,
  topLevelGroups,
  updateGroupInDoc,
  type Appearance,
  type AppearanceDocument,
  type DeviceSoundPreferences,
  type Group,
  type GroupColor,
  type GroupDraft,
  type GroupIcon,
  type GroupsDocument,
  type GroupsSlice,
  type HostSoundAlertSettings,
  type WorkspaceSoundOverride,
};

export {
  buildFallbackSemanticSlots,
  buildNamingExtractionPrompt,
  buildNamingOutputSchema,
  cloneDefaultAgentNamingRule,
  cloneDefaultHostNamingSettings,
  cloneDefaultWorkspaceNamingRule,
  computeRuleDigest,
  DEFAULT_HOST_NAMING_SETTINGS,
  DETERMINISTIC_NAMING_VARS,
  EntityNamingMetadataSchema,
  extractTemplateVariables,
  findMatchingProjectOverride,
  HostNamingSettingsSchema,
  isInternalNamingAgent,
  MAX_EXPLICIT_AGENT_TITLE_CHARS,
  MAX_NAMING_EXTRA_INSTRUCTIONS_CHARS,
  MAX_NAMING_TEMPLATE_CHARS,
  measureTitleVisualWidth,
  NAMING_LANGUAGES,
  NAMING_PRESET_IDS,
  NAMING_PRESETS,
  NAMING_TARGET_KINDS,
  NAMING_TARGET_LANGUAGES,
  NamingAgentRuleSchema,
  NamingDeliveryChannelSchema,
  NamingEntityStatusSchema,
  NamingLanguageSchema,
  NamingLockedReasonSchema,
  NamingModelOverrideSchema,
  NamingPresetIdSchema,
  NamingPresetOrCustomSchema,
  NamingProjectAgentOverrideSchema,
  NamingProjectOverrideSchema,
  NamingProjectWorkspaceOverrideSchema,
  NamingSourceKindSchema,
  NamingTargetKindSchema,
  NamingTargetLanguageSchema,
  NamingWorkspaceRuleSchema,
  parseEntityNamingMetadata,
  parseStructuredSemanticSlots,
  renderNamingTemplate,
  rerenderTitleForOwnershipChange,
  resolveEffectiveAgentTitle,
  resolveEffectiveNamingRule,
  sanitizeGeneratedTitle,
  sanitizeSingleLineValue,
  SEMANTIC_NAMING_SLOTS,
  SemanticNamingSlotsValueSchema,
  TEAM_COLLAB_INTERNAL_META_KEY,
  TEAM_COLLAB_INTERNAL_NAMING_VALUE,
  TEAM_COLLAB_NAMING_META_KEY,
  templateUsesOwnershipVars,
  truncateByVisualWidth,
  WORKSPACE_TITLE_HARD_CHARS,
  WORKSPACE_TITLE_SOFT_WIDTH,
  type DeterministicNamingVar,
  type EffectiveNamingRule,
  type EntityNamingMetadata,
  type FallbackSemanticContext,
  type HostNamingSettings,
  type NamingAgentRule,
  type NamingDeliveryChannel,
  type NamingEntityStatus,
  type NamingLanguage,
  type NamingLockedReason,
  type NamingModelOverride,
  type NamingPresetDefinition,
  type NamingPresetId,
  type NamingPresetOrCustom,
  type NamingProjectAgentOverride,
  type NamingProjectOverride,
  type NamingProjectWorkspaceOverride,
  type NamingPromptBuildInput,
  type NamingSourceKind,
  type NamingTargetKind,
  type NamingTargetLanguage,
  type NamingValuesMap,
  type NamingVariableExtraction,
  type NamingVariableKey,
  type NamingWorkspaceRule,
  type ProjectLookupContext,
  type SemanticNamingSlot,
  type SemanticNamingSlotsValue,
};

export const TEAM_COLLAB_OWNER_META_KEY = "team-collab.owner" as const;
export const TEAM_COLLAB_PENDING_TEAM_META_KEY = "team-collab.pending-team" as const;
export const TEAM_COLLAB_NOTE_META_KEY = "team-collab.note" as const;
export const TEAM_COLLAB_ICON_META_KEY = "team-collab.icon" as const;
export const TEAM_COLLAB_COLOR_META_KEY = "team-collab.color" as const;
export const TEAM_COLLAB_LINEAGE_ID_META_KEY = "team-collab.lineage-id" as const;
export const TEAM_COLLAB_MIGRATED_TO_META_KEY = "team-collab.migrated-to" as const;
export const TEAM_COLLAB_DISPATCHED_BOT_META_KEY = "team-collab.dispatched-bot" as const;
export const MAX_WORKSPACE_NOTE_CODE_POINTS = 280 as const;
export const TEAM_WORKSPACE_LABEL_PREFIX = "@team:" as const;

export const WORKSPACE_ICON_NAMES = [
  "Rocket",
  "Bug",
  "Flame",
  "Wrench",
  "Sparkles",
  "Code2",
  "Terminal",
  "Database",
  "Globe",
  "Server",
  "Shield",
  "FlaskConical",
  "Layers",
  "Package",
  "BookOpen",
  "Star",
] as const;
export type WorkspaceIconName = (typeof WORKSPACE_ICON_NAMES)[number];

const WORKSPACE_ICON_PATTERN = /^[A-Z][A-Za-z0-9]{0,47}$/;
const IDENTITY_COLOR_SET: ReadonlySet<string> = new Set(IDENTITY_COLOR_NAMES);
export const SYSTEM_BOT_MEMBER_ID = "system-bot" as const;
export const SYSTEM_BOT_DEFAULT_NAME = "System Bot" as const;
export const SYSTEM_BOT_DEFAULT_EMAIL = "system-bot@paseo.local" as const;

export const LINEAGE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export const WorkspaceOwnerKindSchema = z.enum(["member", "bot"]);
export type WorkspaceOwnerKind = z.infer<typeof WorkspaceOwnerKindSchema>;

export const GitProviderKindSchema = z.enum(["gitea", "gitlab", "github", "generic"]);
export type GitProviderKind = z.infer<typeof GitProviderKindSchema>;

export const WorkspaceOwnerIdSchema = z.union([
  z.literal(SYSTEM_BOT_MEMBER_ID),
  TeamMemberIdSchema,
]);

export const WorkspaceOwnerMetadataSchema = z.object({
  id: WorkspaceOwnerIdSchema,
  name: z.string().min(1),
  email: z.string().min(1),
  kind: WorkspaceOwnerKindSchema,
  assignedAt: z.string().min(1),
});
export type WorkspaceOwnerMetadata = z.infer<typeof WorkspaceOwnerMetadataSchema>;

export const PendingTeamHandoffStatusSchema = z.enum(["handed_off", "changes_requested"]);
export type PendingTeamHandoffStatus = z.infer<typeof PendingTeamHandoffStatusSchema>;

export const PendingTeamMetadataSchema = z.object({
  teamId: TeamSlugSchema,
  handoffId: z.string().min(1),
  status: PendingTeamHandoffStatusSchema,
  fromOwnerId: z.string().nullable(),
  fromOwnerName: z.string().nullable(),
  fromTeamId: z.string().nullable(),
  assignedAt: z.string().min(1),
});
export type PendingTeamMetadata = z.infer<typeof PendingTeamMetadataSchema>;

export const LineageIdSchema = z
  .string()
  .trim()
  .regex(LINEAGE_ID_PATTERN, "Lineage ID must match /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/")
  .refine((val) => !val.includes(".."), "Lineage ID must not contain '..'");

export const MigratedToMetadataSchema = z.object({
  targetHostId: z.string().trim().min(1),
  targetHostLabel: z.string().trim().min(1),
  targetWorkspaceId: z.string().trim().min(1),
  targetBranch: z.string().trim().min(1),
  targetCommitSha: z.string().trim().min(1),
  lineageId: LineageIdSchema,
  transferId: z.string().trim().min(1),
  migratedAt: z.string().trim().min(1),
});
export type MigratedToMetadata = z.infer<typeof MigratedToMetadataSchema>;

export const WorkspaceDispatchedBotSourceSchema = z.enum([
  "create_workspace",
  "dispatch",
  "handoff",
  "native_agent",
]);
export type WorkspaceDispatchedBotSource = z.infer<typeof WorkspaceDispatchedBotSourceSchema>;

export const WorkspaceDispatchedBotMetadataSchema = z.object({
  botId: BotIdSchema,
  botName: z.string().trim().min(1).max(80).optional(),
  botShortName: z.string().trim().min(1).max(24).optional(),
  botScope: BotScopeSchema.optional(),
  ownerMemberId: z.string().trim().min(1).max(64).optional(),
  teamSlug: z.string().trim().min(1).max(32).nullable().optional(),
  originHostId: z.string().trim().min(1).max(128).optional(),
  dispatchedAt: z.string().min(1),
  source: WorkspaceDispatchedBotSourceSchema.catch("dispatch").default("dispatch"),
});
export type WorkspaceDispatchedBotMetadata = z.infer<typeof WorkspaceDispatchedBotMetadataSchema>;

export const TeamMemberProfileSchema = z.object({
  id: TeamMemberIdSchema,
  name: z.string().trim().min(1),
  email: z
    .string()
    .trim()
    .min(3)
    .refine((val) => val.includes("@") && !/\s/.test(val), "Invalid email address"),
  teams: z.array(TeamSlugSchema).default([]),
  gitProvider: GitProviderKindSchema.optional(),
  gitUsername: z.string().trim().min(1).optional(),
  giteaUsername: z.string().trim().min(1).optional(),
  githubUsername: z.string().trim().min(1).optional(),
  hubUserId: z.number().int().positive().optional().catch(undefined),
  enabled: z.boolean().default(true),
});
export type TeamMemberProfile = Omit<z.infer<typeof TeamMemberProfileSchema>, "teams"> & {
  teams?: string[];
};
export type TeamMemberProfileInput = z.input<typeof TeamMemberProfileSchema>;

export const TeamMetadataEntrySchema = z.object({
  displayName: z.string().trim().min(1).max(80).optional().catch(undefined),
  description: z.string().trim().max(400).optional().catch(undefined),
  hubGroupId: z.number().int().positive().optional().catch(undefined),
});
export type TeamMetadataEntry = z.infer<typeof TeamMetadataEntrySchema>;

export const HostAdminMemberIdsSchema = z.array(TeamMemberIdSchema).max(64);
export type HostAdminMemberIds = z.infer<typeof HostAdminMemberIdsSchema>;

export const STANDALONE_RETENTION_DAYS_DEFAULT = 90 as const;
export const HUB_BOUND_RETENTION_DAYS_DEFAULT = 30 as const;
export const HUB_BOUND_RETENTION_DAYS_MIN = 7 as const;
export const HUB_BOUND_RETENTION_DAYS_MAX = 3650 as const;

export const HubRetentionDaysSchema = z
  .number()
  .int()
  .min(HUB_BOUND_RETENTION_DAYS_MIN)
  .max(HUB_BOUND_RETENTION_DAYS_MAX);

export function validateHubRetentionDays(
  raw: unknown,
): { ok: true; value: number } | { ok: false; error: string } {
  const parsed = HubRetentionDaysSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      error: `hubRetentionDays must be an integer between ${HUB_BOUND_RETENTION_DAYS_MIN} and ${HUB_BOUND_RETENTION_DAYS_MAX}`,
    };
  }
  return { ok: true, value: parsed.data };
}

export const RequireHubAckStreamsSchema = z.object({
  turnEvents: z.boolean().optional().catch(undefined),
  auditEvents: z.boolean().optional().catch(undefined),
});
export type RequireHubAckStreams = z.infer<typeof RequireHubAckStreamsSchema>;

export function resolveEffectiveHubAckStreams(input?: {
  requireHubAckBeforePrune?: boolean;
  requireHubAckStreams?: RequireHubAckStreams | null;
}): { turnEvents: boolean; auditEvents: boolean } {
  const legacy = Boolean(input?.requireHubAckBeforePrune);
  return {
    turnEvents: Boolean(input?.requireHubAckStreams?.turnEvents ?? legacy),
    auditEvents: Boolean(input?.requireHubAckStreams?.auditEvents ?? legacy),
  };
}

export const TeamCollabPoliciesSchema = z.object({
  enforceWorktreeOnCreate: z.boolean().default(true),
  blockUnclaimedGitCommitPush: z.boolean().default(true),
  allowSharedLocalCheckoutCommit: z.boolean().default(false),
  retentionDays: z.number().int().min(7).max(3650).default(STANDALONE_RETENTION_DAYS_DEFAULT),
  hubRetentionDays: HubRetentionDaysSchema.optional(),
  requireHubAckBeforePrune: z.boolean().optional(),
  requireHubAckStreams: RequireHubAckStreamsSchema.optional(),
  hubTelemetrySyncEnabled: z.boolean().optional(),
  auditRetentionDays: z.number().int().min(7).max(3650).optional(),
  dailyMemberBudgetUsd: z.number().min(0).max(100000).optional(),
  dailyWorkspaceBudgetUsd: z.number().min(0).max(100000).optional(),
  decisionProxy: DecisionProxyPolicySchema.optional(),
  botThreadTaskAutoArchiveHours: z
    .number()
    .int()
    .min(0)
    .max(MAX_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS)
    .optional(),
  hostAdminMemberIds: HostAdminMemberIdsSchema.optional(),
});
export type TeamCollabPolicies = z.infer<typeof TeamCollabPoliciesSchema>;

const StoredTeamMemberProfileSchema = TeamMemberProfileSchema.extend({
  teams: z
    .array(TeamSlugSchema)
    .catch(() => [])
    .default(() => []),
  gitProvider: GitProviderKindSchema.optional().catch(undefined),
  enabled: z.boolean().catch(true).default(true),
});

export const TeamCollabSettingsSchema = z.object({
  members: z
    .array(StoredTeamMemberProfileSchema)
    .catch(() => [])
    .default(() => []),
  enforceWorktreeOnCreate: z.boolean().catch(true).default(true),
  blockUnclaimedGitCommitPush: z.boolean().catch(true).default(true),
  allowSharedLocalCheckoutCommit: z.boolean().catch(false).default(false),
  retentionDays: z
    .number()
    .int()
    .min(7)
    .max(3650)
    .catch(STANDALONE_RETENTION_DAYS_DEFAULT)
    .default(STANDALONE_RETENTION_DAYS_DEFAULT),
  hubRetentionDays: HubRetentionDaysSchema.catch(HUB_BOUND_RETENTION_DAYS_DEFAULT).default(
    HUB_BOUND_RETENTION_DAYS_DEFAULT,
  ),
  requireHubAckBeforePrune: z.boolean().catch(false).default(false),
  requireHubAckStreams: RequireHubAckStreamsSchema.optional().catch(undefined),
  hubTelemetrySyncEnabled: z.boolean().catch(false).default(false),
  auditRetentionDays: z.number().int().min(7).max(3650).catch(180).default(180),
  dailyMemberBudgetUsd: z.number().min(0).max(100000).catch(0).default(0),
  dailyWorkspaceBudgetUsd: z.number().min(0).max(100000).catch(0).default(0),
  decisionProxy: DecisionProxyPolicySchema.catch(() => cloneDefaultDecisionProxyPolicy()).default(
    () => cloneDefaultDecisionProxyPolicy(),
  ),
  soundAlerts: HostSoundAlertSettingsSchema.catch(() =>
    cloneDefaultHostSoundAlertSettings(),
  ).default(() => cloneDefaultHostSoundAlertSettings()),
  naming: HostNamingSettingsSchema.catch(() => cloneDefaultHostNamingSettings()).default(() =>
    cloneDefaultHostNamingSettings(),
  ),
  modelsDevEnabled: z.boolean().catch(true).default(true),
  modelsDevEndpointUrl: z
    .string()
    .trim()
    .refine((val) => {
      try {
        const parsed = new URL(val);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
      } catch {
        return false;
      }
    }, "Invalid HTTP(S) URL")
    .catch(DEFAULT_MODELS_DEV_ENDPOINT_URL)
    .default(DEFAULT_MODELS_DEV_ENDPOINT_URL),
  modelsDevPriceOverrides: z
    .array(ModelPriceOverrideSchema)
    .catch(() => [] as ModelPriceOverride[])
    .default(() => []),
  botThreadTaskAutoArchiveHours: z
    .number()
    .int()
    .min(0)
    .max(MAX_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS)
    .catch(DEFAULT_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS)
    .default(DEFAULT_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS),
  modelRouting: HostModelRoutingSettingsSchema.catch(() =>
    cloneDefaultHostModelRoutingSettings(),
  ).default(() => cloneDefaultHostModelRoutingSettings()),
  hostAdminMemberIds: HostAdminMemberIdsSchema.catch(() => []).default(() => []),
  teamMetadata: z
    .record(TeamSlugSchema, TeamMetadataEntrySchema)
    .catch(() => ({}))
    .default(() => ({})),
  prActivityWatchEnabled: z.boolean().catch(false).default(false),
  webBaseUrl: z
    .string()
    .trim()
    .refine((val) => !val || isValidPluginWebBaseUrl(val), "Invalid HTTP(S) web base URL")
    .optional()
    .catch(undefined),
  topologySyncEnabled: z.boolean().optional().catch(false),
  topologySyncPaseoUrl: z
    .string()
    .trim()
    .refine(
      (val) => !val || isValidTopologyPaseoUrl(val),
      "Invalid HTTP(S) topology sync Paseo URL",
    )
    .catch("")
    .default(""),
});
export type TeamCollabSettings = z.infer<typeof TeamCollabSettingsSchema>;

export const DEFAULT_TEAM_COLLAB_SETTINGS: TeamCollabSettings = {
  members: [],
  enforceWorktreeOnCreate: true,
  blockUnclaimedGitCommitPush: true,
  allowSharedLocalCheckoutCommit: false,
  retentionDays: STANDALONE_RETENTION_DAYS_DEFAULT,
  hubRetentionDays: HUB_BOUND_RETENTION_DAYS_DEFAULT,
  requireHubAckBeforePrune: false,
  hubTelemetrySyncEnabled: false,
  auditRetentionDays: 180,
  dailyMemberBudgetUsd: 0,
  dailyWorkspaceBudgetUsd: 0,
  decisionProxy: cloneDefaultDecisionProxyPolicy(),
  soundAlerts: cloneDefaultHostSoundAlertSettings(),
  naming: cloneDefaultHostNamingSettings(),
  modelsDevEnabled: true,
  modelsDevEndpointUrl: DEFAULT_MODELS_DEV_ENDPOINT_URL,
  modelsDevPriceOverrides: [],
  botThreadTaskAutoArchiveHours: DEFAULT_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS,
  modelRouting: cloneDefaultHostModelRoutingSettings(),
  hostAdminMemberIds: [],
  teamMetadata: {},
  prActivityWatchEnabled: false,
  topologySyncPaseoUrl: "",
};

export const teamCollabSettings = defineSettings({
  id: "team-collab",
  scope: "host",
  version: 1,
  schema: TeamCollabSettingsSchema,
});

export function createSystemBotOwnerMetadata(
  assignedAt: string = new Date().toISOString(),
): WorkspaceOwnerMetadata {
  return {
    id: SYSTEM_BOT_MEMBER_ID,
    name: SYSTEM_BOT_DEFAULT_NAME,
    email: SYSTEM_BOT_DEFAULT_EMAIL,
    kind: "bot",
    assignedAt,
  };
}

export function parseWorkspaceOwnerMetadata(raw: unknown): WorkspaceOwnerMetadata | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const candidate =
    TEAM_COLLAB_OWNER_META_KEY in raw
      ? (raw as Record<string, unknown>)[TEAM_COLLAB_OWNER_META_KEY]
      : raw;
  if (!candidate || typeof candidate !== "object") {
    return null;
  }
  const parsed = WorkspaceOwnerMetadataSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function normalizeTeamSlug(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized || !TEAM_SLUG_PATTERN.test(normalized)) {
    return null;
  }
  return normalized;
}

export function formatTeamWorkspaceLabel(teamId: string): string {
  const normalized = normalizeTeamSlug(teamId);
  return `${TEAM_WORKSPACE_LABEL_PREFIX}${normalized ?? teamId.trim().toLowerCase()}`;
}

export function parseTeamWorkspaceLabel(label: string | null | undefined): string | null {
  if (typeof label !== "string") {
    return null;
  }
  const normalized = label.trim().toLowerCase();
  if (!normalized.startsWith(TEAM_WORKSPACE_LABEL_PREFIX)) {
    return null;
  }
  return normalizeTeamSlug(normalized.slice(TEAM_WORKSPACE_LABEL_PREFIX.length));
}

export function isTeamWorkspaceLabel(label: string | null | undefined): boolean {
  return parseTeamWorkspaceLabel(label) !== null;
}

export function parseWorkspacePendingTeamMetadata(raw: unknown): PendingTeamMetadata | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const candidate =
    TEAM_COLLAB_PENDING_TEAM_META_KEY in raw
      ? (raw as Record<string, unknown>)[TEAM_COLLAB_PENDING_TEAM_META_KEY]
      : raw;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return null;
  }
  const parsed = PendingTeamMetadataSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function sanitizeWorkspaceNoteInput(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  if (!normalized) {
    return null;
  }
  const codePoints = Array.from(normalized);
  if (codePoints.length <= MAX_WORKSPACE_NOTE_CODE_POINTS) {
    return normalized;
  }
  const truncated = codePoints.slice(0, MAX_WORKSPACE_NOTE_CODE_POINTS).join("").trimEnd();
  return truncated.length > 0 ? truncated : null;
}

export function parseWorkspaceNoteMetadata(raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const candidate = (raw as Record<string, unknown>)[TEAM_COLLAB_NOTE_META_KEY];
  if (typeof candidate !== "string") {
    return null;
  }
  return sanitizeWorkspaceNoteInput(candidate);
}

export function sanitizeWorkspaceIconInput(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || !WORKSPACE_ICON_PATTERN.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function parseWorkspaceIconMetadata(raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const candidate = (raw as Record<string, unknown>)[TEAM_COLLAB_ICON_META_KEY];
  if (typeof candidate !== "string") {
    return null;
  }
  return sanitizeWorkspaceIconInput(candidate);
}

export function sanitizeWorkspaceColorInput(
  raw: string | null | undefined,
): IdentityColorName | null {
  if (typeof raw !== "string") {
    return null;
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized || !IDENTITY_COLOR_SET.has(normalized)) {
    return null;
  }
  return normalized as IdentityColorName;
}

export function parseWorkspaceColorMetadata(raw: unknown): IdentityColorName | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const candidate = (raw as Record<string, unknown>)[TEAM_COLLAB_COLOR_META_KEY];
  if (typeof candidate !== "string") {
    return null;
  }
  return sanitizeWorkspaceColorInput(candidate);
}

/** Sanitizes a cross-host handoff lineage ID or returns null when malformed. */
export function sanitizeLineageId(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const parsed = LineageIdSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Extracts and validates `team-collab.lineage-id` from a workspace metadata map or raw value. */
export function parseWorkspaceLineageId(raw: unknown): string | null {
  if (typeof raw === "string") {
    return sanitizeLineageId(raw);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const candidate = (raw as Record<string, unknown>)[TEAM_COLLAB_LINEAGE_ID_META_KEY];
  if (typeof candidate !== "string") {
    return null;
  }
  return sanitizeLineageId(candidate);
}

/** Extracts and validates `team-collab.migrated-to` from a workspace metadata map or object. */
export function parseWorkspaceMigratedToMetadata(raw: unknown): MigratedToMetadata | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const candidate =
    TEAM_COLLAB_MIGRATED_TO_META_KEY in raw
      ? (raw as Record<string, unknown>)[TEAM_COLLAB_MIGRATED_TO_META_KEY]
      : raw;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return null;
  }
  const parsed = MigratedToMetadataSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/** Extracts and validates `team-collab.dispatched-bot` from a workspace metadata map or object. */
export function parseWorkspaceDispatchedBotMetadata(
  raw: unknown,
): WorkspaceDispatchedBotMetadata | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const candidate =
    TEAM_COLLAB_DISPATCHED_BOT_META_KEY in raw
      ? (raw as Record<string, unknown>)[TEAM_COLLAB_DISPATCHED_BOT_META_KEY]
      : raw;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return null;
  }
  const parsed = WorkspaceDispatchedBotMetadataSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export const SidebarGroupBySchema = z.enum([
  "owner",
  "bot",
  "host",
  "project",
  "pr",
  "status",
  "label",
  "none",
]);
export const SidebarSortBySchema = z.enum(["recent", "name", "newest"]);
export const SidebarSortDirectionSchema = z.enum(["asc", "desc"]);
export const SidebarTitleLinesSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);
export const SidebarDensityModeSchema = z.enum(["compact", "standard", "custom"]);
export type SidebarDensityMode = z.infer<typeof SidebarDensityModeSchema>;

export const LanguageOverrideSchema = z.enum(["auto", "zh-CN", "en"]);
export type LanguageOverride = z.infer<typeof LanguageOverrideSchema>;
export const DEFAULT_LANGUAGE_OVERRIDE: LanguageOverride = "auto";

export const SidebarOpenTopWorkspaceOnSchema = z.enum(["off", "single"]);
export type SidebarOpenTopWorkspaceOn = z.infer<typeof SidebarOpenTopWorkspaceOnSchema>;

export const SidebarLabelLimitSchema = z.enum(["1", "2", "3", "all"]);
export type SidebarLabelLimit = z.infer<typeof SidebarLabelLimitSchema>;

export const SidebarTextSizeSchema = z.enum(["compact", "standard", "large"]);
export type SidebarTextSize = z.infer<typeof SidebarTextSizeSchema>;

export const SidebarRowHeightSchema = z.enum(["compact", "standard", "comfortable"]);
export type SidebarRowHeight = z.infer<typeof SidebarRowHeightSchema>;

export const SidebarIndentationSchema = z.enum(["compact", "standard", "wide"]);
export type SidebarIndentation = z.infer<typeof SidebarIndentationSchema>;

export const SidebarFieldPlacementSchema = z.enum(["line2", "line3", "hidden"]);
export type SidebarFieldPlacement = z.infer<typeof SidebarFieldPlacementSchema>;

export const SidebarFieldPlacementsSchema = z.object({
  projectBranch: SidebarFieldPlacementSchema.catch("line2").default("line2"),
  host: SidebarFieldPlacementSchema.catch("line2").default("line2"),
  owner: SidebarFieldPlacementSchema.catch("line3").default("line3"),
  urgency: SidebarFieldPlacementSchema.catch("line3").default("line3"),
  guardSetup: SidebarFieldPlacementSchema.catch("line3").default("line3"),
  labels: SidebarFieldPlacementSchema.catch("line3").default("line3"),
  prLinks: SidebarFieldPlacementSchema.catch("line3").default("line3"),
  linkedIssues: SidebarFieldPlacementSchema.catch("line3").default("line3"),
  ports: SidebarFieldPlacementSchema.catch("line3").default("line3"),
  modelAndMode: SidebarFieldPlacementSchema.catch("hidden").default("hidden"),
  diffStat: SidebarFieldPlacementSchema.catch("hidden").default("hidden"),
  backgroundWork: SidebarFieldPlacementSchema.catch("hidden").default("hidden"),
  note: SidebarFieldPlacementSchema.catch("hidden").default("hidden"),
  resultSummary: SidebarFieldPlacementSchema.catch("hidden").default("hidden"),
});
export type SidebarFieldPlacements = z.infer<typeof SidebarFieldPlacementsSchema>;
export type SidebarFieldPlacementKey = keyof SidebarFieldPlacements;

export const DEFAULT_SIDEBAR_FIELD_PLACEMENTS: Readonly<SidebarFieldPlacements> = Object.freeze({
  projectBranch: "line2",
  host: "line2",
  owner: "line3",
  urgency: "line3",
  guardSetup: "line3",
  labels: "line3",
  prLinks: "line3",
  linkedIssues: "line3",
  ports: "line3",
  modelAndMode: "hidden",
  diffStat: "hidden",
  backgroundWork: "hidden",
  note: "hidden",
  resultSummary: "hidden",
});

/** Most rows a grouped section shows before the rest wait behind "Show more"; 0 disables the cap. */
export const SIDEBAR_SECTION_ROW_LIMIT_MIN = 0;
export const SIDEBAR_SECTION_ROW_LIMIT_MAX = 99;
export const SIDEBAR_SECTION_ROW_LIMIT_DEFAULT = 6;
export const SidebarSectionRowLimitSchema = z
  .number()
  .int()
  .min(SIDEBAR_SECTION_ROW_LIMIT_MIN)
  .max(SIDEBAR_SECTION_ROW_LIMIT_MAX);

/** Hide inactive workspaces older than N days behind "Show more"; 0 disables the age limit. */
export const SIDEBAR_SECTION_AGE_LIMIT_DAYS_MIN = 0;
export const SIDEBAR_SECTION_AGE_LIMIT_DAYS_MAX = 365;
export const SIDEBAR_SECTION_AGE_LIMIT_DAYS_DEFAULT = 0;
export const SidebarSectionAgeLimitDaysSchema = z
  .number()
  .int()
  .min(SIDEBAR_SECTION_AGE_LIMIT_DAYS_MIN)
  .max(SIDEBAR_SECTION_AGE_LIMIT_DAYS_MAX);

export const SidebarCustomFieldsSchema = z.object({
  showProjectBranch: z.boolean().catch(true).default(true),
  showProgressAndElapsed: z.boolean().catch(true).default(true),
  showPrConflict: z.boolean().catch(true).default(true),
  showLinkedIssues: z.boolean().catch(true).default(true),
  showPorts: z.boolean().catch(true).default(true),
  showSetupStatus: z.boolean().catch(true).default(true),
  showLabels: z.boolean().catch(true).default(true),
  showModelAndMode: z.boolean().catch(false).default(false),
  showDiffStat: z.boolean().catch(false).default(false),
  showBackgroundWork: z.boolean().catch(false).default(false),
  showNote: z.boolean().catch(false).default(false),
  showResultSummary: z.boolean().catch(false).default(false),
});
export type SidebarCustomFields = z.infer<typeof SidebarCustomFieldsSchema>;

export const DEFAULT_SIDEBAR_CUSTOM_FIELDS: Readonly<SidebarCustomFields> = Object.freeze({
  showProjectBranch: true,
  showProgressAndElapsed: true,
  showPrConflict: true,
  showLinkedIssues: true,
  showPorts: true,
  showSetupStatus: true,
  showLabels: true,
  showModelAndMode: false,
  showDiffStat: false,
  showBackgroundWork: false,
  showNote: false,
  showResultSummary: false,
});

const OrderRecordSchema = z
  .record(
    z.string(),
    z.array(z.string()).catch(() => []),
  )
  .catch(() => ({}))
  .default(() => ({}));

export const BOT_WORKBENCH_DRAFT_MAX_ENTRIES = 50;

export const BotWorkbenchUiInspectorTabSchema = z.enum([
  "tasks",
  "setup",
  "knowledge",
  "memory",
  "capabilities",
  "runtime",
]);
export type BotWorkbenchUiInspectorTab = z.infer<typeof BotWorkbenchUiInspectorTabSchema>;

export const BotWorkbenchUiPreferencesSchema = z.object({
  lastThreadByBot: z
    .record(z.string().min(1), z.string().min(1))
    .catch(() => ({}))
    .default(() => ({})),
  draftByThread: z
    .record(z.string().min(1), z.string())
    .catch(() => ({}))
    .default(() => ({})),
  inspectorTabByBot: z
    .record(z.string().min(1), BotWorkbenchUiInspectorTabSchema)
    .catch(() => ({}))
    .default(() => ({})),
  splitWidth: z.number().finite().int().min(240).max(4096).catch(1200).default(1200),
  showHiddenBots: z.boolean().catch(false).default(false),
});
export type BotWorkbenchUiPreferences = z.infer<typeof BotWorkbenchUiPreferencesSchema>;

export function cloneDefaultBotWorkbenchUiPreferences(): BotWorkbenchUiPreferences {
  return {
    lastThreadByBot: {},
    draftByThread: {},
    inspectorTabByBot: {},
    splitWidth: 1200,
    showHiddenBots: false,
  };
}

export const DEFAULT_BOT_WORKBENCH_UI_PREFERENCES: Readonly<BotWorkbenchUiPreferences> =
  Object.freeze(cloneDefaultBotWorkbenchUiPreferences());

export const SidebarDevicePreferencesSchema = z.object({
  // undefined = pre-upgrade persisted document without defaultMemberId yet; null = explicitly cleared
  defaultMemberId: z.string().nullable().catch(null).optional(),
  groupBy: SidebarGroupBySchema.catch("owner").default("owner"),
  sortBy: SidebarSortBySchema.catch("recent").default("recent"),
  sortDirection: SidebarSortDirectionSchema.catch("asc").default("asc"),
  titleLines: SidebarTitleLinesSchema.catch(1).default(1),
  pinnedKeys: z
    .array(z.string())
    .catch(() => [])
    .default(() => []),
  pinnedOrder: z
    .array(z.string())
    .catch(() => [])
    .default(() => []),
  manualOrder: z.boolean().catch(false).default(false),
  workspaceOrder: OrderRecordSchema,
  sectionOrder: OrderRecordSchema,
  collapsedGroups: z
    .array(z.string())
    .catch(() => [])
    .default(() => []),
  stickyHeaders: z.boolean().catch(true).default(true),
  collapsedByDefault: z.boolean().catch(false).default(false),
  openTopWorkspaceOn: SidebarOpenTopWorkspaceOnSchema.catch("off").default("off"),
  useBracketHistoryShortcuts: z.boolean().catch(false).default(false),
  densityMode: SidebarDensityModeSchema.catch("standard").default("standard"),
  densityModeUserSet: z.boolean().catch(false).default(false),
  textSize: SidebarTextSizeSchema.catch("standard").default("standard"),
  rowHeight: SidebarRowHeightSchema.catch("standard").default("standard"),
  indentation: SidebarIndentationSchema.catch("standard").default("standard"),
  customFields: SidebarCustomFieldsSchema.catch(() => ({
    ...DEFAULT_SIDEBAR_CUSTOM_FIELDS,
  })).default(() => ({ ...DEFAULT_SIDEBAR_CUSTOM_FIELDS })),
  fieldPlacements: SidebarFieldPlacementsSchema.catch(() => ({
    ...DEFAULT_SIDEBAR_FIELD_PLACEMENTS,
  })).default(() => ({ ...DEFAULT_SIDEBAR_FIELD_PLACEMENTS })),
  labelLimit: SidebarLabelLimitSchema.catch("2").default("2"),
  sectionRowLimit: SidebarSectionRowLimitSchema.catch(SIDEBAR_SECTION_ROW_LIMIT_DEFAULT).default(
    SIDEBAR_SECTION_ROW_LIMIT_DEFAULT,
  ),
  sectionAgeLimitDays: SidebarSectionAgeLimitDaysSchema.catch(
    SIDEBAR_SECTION_AGE_LIMIT_DAYS_DEFAULT,
  ).default(SIDEBAR_SECTION_AGE_LIMIT_DAYS_DEFAULT),
  soundPrefs: DeviceSoundPreferencesSchema.catch(() =>
    cloneDefaultDeviceSoundPreferences(),
  ).default(() => cloneDefaultDeviceSoundPreferences()),
  botDockCollapsed: z.boolean().catch(false).default(false),
  botDockDismissed: z.boolean().catch(false).default(false),
  botDockScopeFilter: BotDockScopeFilterSchema.catch("all").default("all"),
  botWorkbenchInspectorOpen: z.boolean().catch(false).default(false),
  botWorkbenchUi: BotWorkbenchUiPreferencesSchema.catch(() =>
    cloneDefaultBotWorkbenchUiPreferences(),
  ).default(() => cloneDefaultBotWorkbenchUiPreferences()),
  pinnedBotKeys: z
    .array(z.string())
    .catch(() => [])
    .default(() => []),
  botOrder: z
    .array(z.string())
    .catch(() => [])
    .default(() => []),
  botDockUpdatedAt: z.string().min(1).nullable().catch(null).default(null),
  workspaceOrderUpdatedAt: z.string().min(1).nullable().catch(null).default(null),
  primaryBotKey: z.string().min(1).max(256).nullable().catch(null).default(null),
  primaryBotUpdatedAt: z.string().min(1).nullable().catch(null).default(null),
  syncedPrefsMemberId: z.string().min(1).nullable().catch(null).default(null),
  offlineMemberPrefsStash: OfflineMemberPrefsStashSchema,
  botGraphShowHistory30d: z.boolean().catch(false).default(false),
  botGraphLastRootTaskIdsByHost: z
    .record(z.string(), z.array(z.string()).max(6))
    .catch(() => ({}))
    .default(() => ({})),
  showTasksHeaderButton: z.boolean().catch(false).default(false),
  languageOverride: LanguageOverrideSchema.catch("auto").default("auto"),
});
export type SidebarDevicePreferences = z.infer<typeof SidebarDevicePreferencesSchema>;

export const DEFAULT_SIDEBAR_DEVICE_PREFERENCES: Readonly<SidebarDevicePreferences> = Object.freeze(
  {
    defaultMemberId: null,
    groupBy: "owner",
    sortBy: "recent",
    sortDirection: "asc",
    titleLines: 1,
    pinnedKeys: [],
    pinnedOrder: [],
    manualOrder: false,
    workspaceOrder: {},
    sectionOrder: {},
    collapsedGroups: [],
    stickyHeaders: true,
    collapsedByDefault: false,
    openTopWorkspaceOn: "off",
    useBracketHistoryShortcuts: false,
    densityMode: "standard",
    densityModeUserSet: false,
    textSize: "standard",
    rowHeight: "standard",
    indentation: "standard",
    customFields: { ...DEFAULT_SIDEBAR_CUSTOM_FIELDS },
    fieldPlacements: { ...DEFAULT_SIDEBAR_FIELD_PLACEMENTS },
    labelLimit: "2",
    sectionRowLimit: SIDEBAR_SECTION_ROW_LIMIT_DEFAULT,
    sectionAgeLimitDays: SIDEBAR_SECTION_AGE_LIMIT_DAYS_DEFAULT,
    soundPrefs: cloneDefaultDeviceSoundPreferences(),
    botDockCollapsed: false,
    botDockDismissed: false,
    botDockScopeFilter: "all",
    botWorkbenchInspectorOpen: false,
    botWorkbenchUi: cloneDefaultBotWorkbenchUiPreferences(),
    pinnedBotKeys: [],
    botOrder: [],
    botDockUpdatedAt: null,
    workspaceOrderUpdatedAt: null,
    primaryBotKey: null,
    primaryBotUpdatedAt: null,
    syncedPrefsMemberId: null,
    offlineMemberPrefsStash: {},
    botGraphShowHistory30d: false,
    botGraphLastRootTaskIdsByHost: {},
    showTasksHeaderButton: false,
    languageOverride: "auto",
  },
);

export const sidebarDevicePreferencesSettings = defineSettings({
  id: "sidebar-device-prefs",
  scope: "device",
  version: 1,
  schema: SidebarDevicePreferencesSchema,
});
