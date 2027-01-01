import { definePermittedRpc, definePermittedSubscription } from "./rpc-permissions.js";
import { z } from "zod";
import { BotIdentityColorSchema, BotScopeSchema } from "./bots.js";
import { REMOTE_DISPATCH_AUTHZ_PROBE_RPC } from "./remote-dispatch-guard.js";
import { escapeCsvCell } from "./csv.js";
import { MemberSyncedPreferencesSchema, type MemberSyncedPreferences } from "./member-prefs.js";
import {
  TriagePermissionActionSchema,
  TriagePermissionKindSchema,
  TriagePermissionSummarySchema,
  type TriagePermissionAction,
  type TriagePermissionKind,
  type TriagePermissionSummary,
} from "./permission-view.js";
import {
  ModelPriceEntrySchema,
  ModelPriceOverrideSchema,
  type ModelPriceEntry,
  type ModelPriceOverride,
} from "./model-pricing.js";
import {
  AgentRoutingMetadataSchema,
  HostModelRoutingSettingsSchema,
  RoutingCandidateTraceEntrySchema,
  RoutingCapabilityRequirementSchema,
  RoutingCatalogEntrySchema,
  RoutingLoadBalanceModeSchema,
  RoutingModelCapabilitiesSchema,
  RoutingRiskLevelSchema,
  RoutingTierModelsSchema,
  RoutingTierSchema,
  RoutingTriggerSourceSchema,
} from "./model-routing.js";
import {
  WorkspaceLabelColorEntrySchema,
  type IdentityColorName,
  type WorkspaceLabelColorEntry,
} from "./identity-palette.js";
import {
  appearanceSettings,
  AppearanceDocumentSchema,
  AppearanceSchema,
  buildFallbackSemanticSlots,
  buildNamingExtractionPrompt,
  buildNamingOutputSchema,
  cloneDefaultAgentNamingRule,
  cloneDefaultHostNamingSettings,
  cloneDefaultWorkspaceNamingRule,
  BOT_WORKBENCH_DRAFT_MAX_ENTRIES,
  BotWorkbenchUiInspectorTabSchema,
  BotWorkbenchUiPreferencesSchema,
  cloneDefaultBotWorkbenchUiPreferences,
  computeRuleDigest,
  copyGlobalGroupsToMemberInDoc,
  createSystemBotOwnerMetadata,
  DEFAULT_BOT_WORKBENCH_UI_PREFERENCES,
  DEFAULT_DEVICE_SOUND_PREFERENCES,
  type BotWorkbenchUiInspectorTab,
  type BotWorkbenchUiPreferences,
  DEFAULT_HOST_NAMING_SETTINGS,
  DEFAULT_HOST_SOUND_ALERT_SETTINGS,
  DEFAULT_LANGUAGE_OVERRIDE,
  DEFAULT_SIDEBAR_CUSTOM_FIELDS,
  DEFAULT_SIDEBAR_DEVICE_PREFERENCES,
  DEFAULT_SIDEBAR_FIELD_PLACEMENTS,
  DEFAULT_TEAM_COLLAB_SETTINGS,
  DETERMINISTIC_NAMING_VARS,
  DeviceSoundPreferencesSchema,
  EMPTY_APPEARANCE,
  EMPTY_GROUPS,
  EMPTY_GROUPS_SLICE,
  EntityNamingMetadataSchema,
  extractTemplateVariables,
  findMatchingProjectOverride,
  formatTeamWorkspaceLabel,
  GitProviderKindSchema,
  GROUP_COLORS,
  GROUP_COLOR_VALUES,
  GroupColorSchema,
  groupIcon,
  GroupIconSchema,
  GroupSchema,
  groupsSettings,
  GroupsDocumentSchema,
  GroupsSliceSchema,
  hasGroupsData,
  hasGroupsOrMembership,
  HostNamingSettingsSchema,
  HostSoundAlertSettingsSchema,
  isInternalNamingAgent,
  LanguageOverrideSchema,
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
  NO_APPEARANCE,
  isTeamWorkspaceLabel,
  LINEAGE_ID_PATTERN,
  LineageIdSchema,
  MAX_WORKSPACE_NOTE_CODE_POINTS,
  MEMBER_ID_PATTERN,
  MigratedToMetadataSchema,
  normalizeGroupScopeMemberId,
  normalizeTeamSlug,
  parseEntityNamingMetadata,
  parseStructuredSemanticSlots,
  parseTeamWorkspaceLabel,
  parseWorkspaceColorMetadata,
  parseWorkspaceDispatchedBotMetadata,
  parseWorkspaceIconMetadata,
  parseWorkspaceLineageId,
  parseWorkspaceMigratedToMetadata,
  parseWorkspaceNoteMetadata,
  parseWorkspaceOwnerMetadata,
  parseWorkspacePendingTeamMetadata,
  parseWorkspaceSoundOverrideMetadata,
  patchGroupSliceInDoc,
  PendingTeamHandoffStatusSchema,
  PendingTeamMetadataSchema,
  renderNamingTemplate,
  rerenderTitleForOwnershipChange,
  resolveEffectiveAgentTitle,
  resolveEffectiveNamingRule,
  resolveGroupsSlice,
  sanitizeGeneratedTitle,
  sanitizeLineageId,
  sanitizeSingleLineValue,
  sanitizeWorkspaceColorInput,
  sanitizeWorkspaceIconInput,
  sanitizeWorkspaceNoteInput,
  SEMANTIC_NAMING_SLOTS,
  SemanticNamingSlotsValueSchema,
  serializeWorkspaceSoundOverrideMetadata,
  SIDEBAR_SECTION_AGE_LIMIT_DAYS_DEFAULT,
  SIDEBAR_SECTION_AGE_LIMIT_DAYS_MAX,
  SIDEBAR_SECTION_ROW_LIMIT_DEFAULT,
  SIDEBAR_SECTION_ROW_LIMIT_MAX,
  SidebarCustomFieldsSchema,
  SidebarDensityModeSchema,
  SidebarDevicePreferencesSchema,
  sidebarDevicePreferencesSettings,
  SidebarFieldPlacementSchema,
  SidebarFieldPlacementsSchema,
  SidebarGroupBySchema,
  SidebarIndentationSchema,
  SidebarLabelLimitSchema,
  SidebarOpenTopWorkspaceOnSchema,
  SidebarRowHeightSchema,
  SidebarSectionAgeLimitDaysSchema,
  SidebarSortBySchema,
  SidebarSortDirectionSchema,
  SidebarTextSizeSchema,
  SidebarTitleLinesSchema,
  SYSTEM_BOT_DEFAULT_EMAIL,
  SYSTEM_BOT_DEFAULT_NAME,
  SYSTEM_BOT_MEMBER_ID,
  TEAM_COLLAB_COLOR_META_KEY,
  TEAM_COLLAB_DISPATCHED_BOT_META_KEY,
  TEAM_COLLAB_ICON_META_KEY,
  TEAM_COLLAB_INTERNAL_META_KEY,
  TEAM_COLLAB_INTERNAL_NAMING_VALUE,
  TEAM_COLLAB_LINEAGE_ID_META_KEY,
  TEAM_COLLAB_MIGRATED_TO_META_KEY,
  TEAM_COLLAB_NAMING_META_KEY,
  TEAM_COLLAB_NOTE_META_KEY,
  TEAM_COLLAB_OWNER_META_KEY,
  TEAM_COLLAB_PENDING_TEAM_META_KEY,
  TEAM_COLLAB_SOUND_META_KEY,
  TEAM_SLUG_PATTERN,
  TEAM_WORKSPACE_LABEL_PREFIX,
  TeamCollabPoliciesSchema,
  teamCollabSettings,
  TeamCollabSettingsSchema,
  TeamMemberIdSchema,
  TeamMemberProfileSchema,
  TeamMetadataEntrySchema,
  TeamSlugSchema,
  templateUsesOwnershipVars,
  truncateByVisualWidth,
  WORKSPACE_ICON_NAMES,
  WORKSPACE_TITLE_HARD_CHARS,
  WORKSPACE_TITLE_SOFT_WIDTH,
  WorkspaceDispatchedBotMetadataSchema,
  WorkspaceDispatchedBotSourceSchema,
  WorkspaceOwnerKindSchema,
  WorkspaceOwnerMetadataSchema,
  type Appearance,
  type AppearanceDocument,
  type DeterministicNamingVar,
  type DeviceSoundPreferences,
  type EffectiveNamingRule,
  type EntityNamingMetadata,
  type FallbackSemanticContext,
  type GitProviderKind,
  type Group,
  type GroupColor,
  type GroupDraft,
  type GroupIcon,
  type GroupsDocument,
  type GroupsSlice,
  type HostNamingSettings,
  type HostSoundAlertSettings,
  type LanguageOverride,
  type MigratedToMetadata,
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
  type PendingTeamHandoffStatus,
  type PendingTeamMetadata,
  type ProjectLookupContext,
  type SemanticNamingSlot,
  type SemanticNamingSlotsValue,
  type SidebarCustomFields,
  type SidebarDensityMode,
  type SidebarDevicePreferences,
  type SidebarFieldPlacement,
  type SidebarFieldPlacementKey,
  type SidebarFieldPlacements,
  type SidebarIndentation,
  type SidebarLabelLimit,
  type SidebarOpenTopWorkspaceOn,
  type SidebarRowHeight,
  type SidebarTextSize,
  type TeamCollabPolicies,
  type TeamCollabSettings,
  type TeamMemberProfile,
  type TeamMemberProfileInput,
  type TeamMetadataEntry,
  type TeamSlug,
  type WorkspaceDispatchedBotMetadata,
  type WorkspaceDispatchedBotSource,
  type WorkspaceIconName,
  type WorkspaceOwnerKind,
  type WorkspaceOwnerMetadata,
  type WorkspaceSoundOverride,
} from "./settings.js";
import {
  classifyPermissionSoundEvent,
  classifyTurnStopSoundEvent,
  getDefaultToneForEvent,
  getToneSpec,
  HIGH_PRIORITY_SOUND_EVENTS,
  isHighRiskPermissionCommand,
  matchesSoundRule,
  MemberSoundConfigSchema,
  resolveDefaultMemberSoundPack,
  resolveSoundAlertDecision,
  ShortTaskSoundModeSchema,
  SOUND_ALERT_EVENT_KINDS,
  SOUND_PACK_IDS,
  SOUND_PACKS,
  SOUND_TONE_CATALOG,
  SoundAlertEventKindSchema,
  SoundAlertEventSchema,
  SoundAlertOwnerKindSchema,
  SoundCustomScopeSchema,
  SoundFocusPolicySchema,
  SoundNoteSpecSchema,
  SoundPackIdSchema,
  SoundRuleActionSchema,
  SoundRuleEventScopeSchema,
  SoundRuleSchema,
  SoundScopeModeSchema,
  SoundSubagentPolicySchema,
  SoundToneSpecSchema,
  SoundVoiceModeSchema,
  SoundWaveformSchema,
  WorkspaceSoundOverrideSchema,
  type MemberSoundConfig,
  type ResolveSoundAlertDecisionInput,
  type ShortTaskSoundMode,
  type SoundAlertCooldownState,
  type SoundAlertDecision,
  type SoundAlertDecisionReason,
  type SoundAlertEventKind,
  type SoundAlertEventPayload,
  type SoundAlertOwnerKind,
  type SoundCustomScope,
  type SoundFocusPolicy,
  type SoundNoteSpec,
  type SoundPackDefinition,
  type SoundPackId,
  type SoundRule,
  type SoundRuleAction,
  type SoundRuleEventScope,
  type SoundScopeMode,
  type SoundSubagentPolicy,
  type SoundToneId,
  type SoundToneSlot,
  type SoundToneSpec,
  type SoundVoiceMode,
  type SoundWaveform,
} from "./sound-alerts.js";

export {
  appearanceSettings,
  AppearanceDocumentSchema,
  AppearanceSchema,
  buildFallbackSemanticSlots,
  buildNamingExtractionPrompt,
  buildNamingOutputSchema,
  classifyPermissionSoundEvent,
  classifyTurnStopSoundEvent,
  cloneDefaultAgentNamingRule,
  cloneDefaultHostNamingSettings,
  cloneDefaultWorkspaceNamingRule,
  BOT_WORKBENCH_DRAFT_MAX_ENTRIES,
  BotWorkbenchUiInspectorTabSchema,
  BotWorkbenchUiPreferencesSchema,
  cloneDefaultBotWorkbenchUiPreferences,
  computeRuleDigest,
  copyGlobalGroupsToMemberInDoc,
  createSystemBotOwnerMetadata,
  DEFAULT_BOT_WORKBENCH_UI_PREFERENCES,
  DEFAULT_DEVICE_SOUND_PREFERENCES,
  type BotWorkbenchUiInspectorTab,
  type BotWorkbenchUiPreferences,
  DEFAULT_HOST_NAMING_SETTINGS,
  DEFAULT_HOST_SOUND_ALERT_SETTINGS,
  DEFAULT_LANGUAGE_OVERRIDE,
  DEFAULT_SIDEBAR_CUSTOM_FIELDS,
  DEFAULT_SIDEBAR_DEVICE_PREFERENCES,
  DEFAULT_SIDEBAR_FIELD_PLACEMENTS,
  DEFAULT_TEAM_COLLAB_SETTINGS,
  DETERMINISTIC_NAMING_VARS,
  DeviceSoundPreferencesSchema,
  EMPTY_APPEARANCE,
  EMPTY_GROUPS,
  EMPTY_GROUPS_SLICE,
  EntityNamingMetadataSchema,
  escapeCsvCell,
  extractTemplateVariables,
  findMatchingProjectOverride,
  formatTeamWorkspaceLabel,
  getDefaultToneForEvent,
  getToneSpec,
  GitProviderKindSchema,
  GROUP_COLORS,
  GROUP_COLOR_VALUES,
  GroupColorSchema,
  groupIcon,
  GroupIconSchema,
  GroupSchema,
  groupsSettings,
  GroupsDocumentSchema,
  GroupsSliceSchema,
  hasGroupsData,
  hasGroupsOrMembership,
  HIGH_PRIORITY_SOUND_EVENTS,
  HostNamingSettingsSchema,
  HostSoundAlertSettingsSchema,
  NO_APPEARANCE,
  isHighRiskPermissionCommand,
  isInternalNamingAgent,
  isTeamWorkspaceLabel,
  LanguageOverrideSchema,
  LINEAGE_ID_PATTERN,
  LineageIdSchema,
  matchesSoundRule,
  MAX_EXPLICIT_AGENT_TITLE_CHARS,
  MAX_NAMING_EXTRA_INSTRUCTIONS_CHARS,
  MAX_NAMING_TEMPLATE_CHARS,
  MAX_WORKSPACE_NOTE_CODE_POINTS,
  measureTitleVisualWidth,
  MEMBER_ID_PATTERN,
  MemberSoundConfigSchema,
  MigratedToMetadataSchema,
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
  normalizeGroupScopeMemberId,
  normalizeTeamSlug,
  parseEntityNamingMetadata,
  parseStructuredSemanticSlots,
  parseTeamWorkspaceLabel,
  parseWorkspaceColorMetadata,
  parseWorkspaceDispatchedBotMetadata,
  parseWorkspaceIconMetadata,
  parseWorkspaceLineageId,
  parseWorkspaceMigratedToMetadata,
  parseWorkspaceNoteMetadata,
  parseWorkspaceOwnerMetadata,
  parseWorkspacePendingTeamMetadata,
  parseWorkspaceSoundOverrideMetadata,
  patchGroupSliceInDoc,
  PendingTeamHandoffStatusSchema,
  PendingTeamMetadataSchema,
  renderNamingTemplate,
  rerenderTitleForOwnershipChange,
  resolveDefaultMemberSoundPack,
  resolveEffectiveAgentTitle,
  resolveEffectiveNamingRule,
  resolveGroupsSlice,
  resolveSoundAlertDecision,
  sanitizeGeneratedTitle,
  sanitizeLineageId,
  sanitizeSingleLineValue,
  sanitizeWorkspaceColorInput,
  sanitizeWorkspaceIconInput,
  sanitizeWorkspaceNoteInput,
  SEMANTIC_NAMING_SLOTS,
  SemanticNamingSlotsValueSchema,
  serializeWorkspaceSoundOverrideMetadata,
  ShortTaskSoundModeSchema,
  SIDEBAR_SECTION_AGE_LIMIT_DAYS_DEFAULT,
  SIDEBAR_SECTION_AGE_LIMIT_DAYS_MAX,
  SIDEBAR_SECTION_ROW_LIMIT_DEFAULT,
  SIDEBAR_SECTION_ROW_LIMIT_MAX,
  SidebarCustomFieldsSchema,
  SidebarDensityModeSchema,
  SidebarDevicePreferencesSchema,
  sidebarDevicePreferencesSettings,
  SidebarFieldPlacementSchema,
  SidebarFieldPlacementsSchema,
  SidebarGroupBySchema,
  SidebarIndentationSchema,
  SidebarLabelLimitSchema,
  SidebarOpenTopWorkspaceOnSchema,
  SidebarRowHeightSchema,
  SidebarSectionAgeLimitDaysSchema,
  SidebarSortBySchema,
  SidebarSortDirectionSchema,
  SidebarTextSizeSchema,
  SidebarTitleLinesSchema,
  SOUND_ALERT_EVENT_KINDS,
  SOUND_PACK_IDS,
  SOUND_PACKS,
  SOUND_TONE_CATALOG,
  SoundAlertEventKindSchema,
  SoundAlertEventSchema,
  SoundAlertOwnerKindSchema,
  SoundCustomScopeSchema,
  SoundFocusPolicySchema,
  SoundNoteSpecSchema,
  SoundPackIdSchema,
  SoundRuleActionSchema,
  SoundRuleEventScopeSchema,
  SoundRuleSchema,
  SoundScopeModeSchema,
  SoundSubagentPolicySchema,
  SoundToneSpecSchema,
  SoundVoiceModeSchema,
  SoundWaveformSchema,
  SYSTEM_BOT_DEFAULT_EMAIL,
  SYSTEM_BOT_DEFAULT_NAME,
  SYSTEM_BOT_MEMBER_ID,
  TEAM_COLLAB_COLOR_META_KEY,
  TEAM_COLLAB_DISPATCHED_BOT_META_KEY,
  TEAM_COLLAB_ICON_META_KEY,
  TEAM_COLLAB_INTERNAL_META_KEY,
  TEAM_COLLAB_INTERNAL_NAMING_VALUE,
  TEAM_COLLAB_LINEAGE_ID_META_KEY,
  TEAM_COLLAB_MIGRATED_TO_META_KEY,
  TEAM_COLLAB_NAMING_META_KEY,
  TEAM_COLLAB_NOTE_META_KEY,
  TEAM_COLLAB_OWNER_META_KEY,
  TEAM_COLLAB_PENDING_TEAM_META_KEY,
  TEAM_COLLAB_SOUND_META_KEY,
  TEAM_SLUG_PATTERN,
  TEAM_WORKSPACE_LABEL_PREFIX,
  TeamCollabPoliciesSchema,
  teamCollabSettings,
  TeamCollabSettingsSchema,
  TeamMemberIdSchema,
  TeamMemberProfileSchema,
  TeamMetadataEntrySchema,
  TeamSlugSchema,
  templateUsesOwnershipVars,
  truncateByVisualWidth,
  WORKSPACE_ICON_NAMES,
  WORKSPACE_TITLE_HARD_CHARS,
  WORKSPACE_TITLE_SOFT_WIDTH,
  WorkspaceDispatchedBotMetadataSchema,
  WorkspaceDispatchedBotSourceSchema,
  WorkspaceLabelColorEntrySchema,
  WorkspaceOwnerKindSchema,
  WorkspaceOwnerMetadataSchema,
  WorkspaceSoundOverrideSchema,
  type Appearance,
  type AppearanceDocument,
  type DeterministicNamingVar,
  type DeviceSoundPreferences,
  type EffectiveNamingRule,
  type EntityNamingMetadata,
  type FallbackSemanticContext,
  type GitProviderKind,
  type Group,
  type GroupColor,
  type GroupDraft,
  type GroupIcon,
  type GroupsDocument,
  type GroupsSlice,
  type HostNamingSettings,
  type HostSoundAlertSettings,
  type IdentityColorName,
  type LanguageOverride,
  type MemberSoundConfig,
  type MigratedToMetadata,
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
  type PendingTeamHandoffStatus,
  type PendingTeamMetadata,
  type ProjectLookupContext,
  type ResolveSoundAlertDecisionInput,
  type SemanticNamingSlot,
  type SemanticNamingSlotsValue,
  type ShortTaskSoundMode,
  type SidebarCustomFields,
  type SidebarDensityMode,
  type SidebarDevicePreferences,
  type SidebarFieldPlacement,
  type SidebarFieldPlacementKey,
  type SidebarFieldPlacements,
  type SidebarIndentation,
  type SidebarLabelLimit,
  type SidebarOpenTopWorkspaceOn,
  type SidebarRowHeight,
  type SidebarTextSize,
  type SoundAlertCooldownState,
  type SoundAlertDecision,
  type SoundAlertDecisionReason,
  type SoundAlertEventKind,
  type SoundAlertEventPayload,
  type SoundAlertOwnerKind,
  type SoundCustomScope,
  type SoundFocusPolicy,
  type SoundNoteSpec,
  type SoundPackDefinition,
  type SoundPackId,
  type SoundRule,
  type SoundRuleAction,
  type SoundRuleEventScope,
  type SoundScopeMode,
  type SoundSubagentPolicy,
  type SoundToneId,
  type SoundToneSlot,
  type SoundToneSpec,
  type SoundVoiceMode,
  type SoundWaveform,
  type TeamCollabPolicies,
  type TeamCollabSettings,
  type TeamMemberProfile,
  type TeamMemberProfileInput,
  type TeamMetadataEntry,
  type TeamSlug,
  type WorkspaceDispatchedBotMetadata,
  type WorkspaceDispatchedBotSource,
  type WorkspaceIconName,
  type WorkspaceLabelColorEntry,
  type WorkspaceOwnerKind,
  type WorkspaceOwnerMetadata,
  type WorkspaceSoundOverride,
};

export const DateStringSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD date string");

export const PlatformCredentialIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[a-zA-Z0-9._-]+$/, "Invalid credential ID");

export const PlatformCredentialStatusSchema = z.object({
  id: PlatformCredentialIdSchema,
  provider: GitProviderKindSchema,
  serverUrl: z.string(),
  username: z.string().nullable().default(null),
  hasToken: z.boolean().default(false),
  tokenPreview: z.string().nullable().default(null),
  hasSshKey: z.boolean().default(false),
  sshKeyPathPreview: z.string().nullable().default(null),
});
export type PlatformCredentialStatus = z.infer<typeof PlatformCredentialStatusSchema>;

export const MemberCredentialStatusSchema = z.object({
  gitProvider: GitProviderKindSchema.default("gitea"),
  hasHttpToken: z.boolean().default(false),
  httpTokenPreview: z.string().nullable().default(null),
  httpServerUrl: z.string().nullable().default(null),
  hasGiteaToken: z.boolean(),
  giteaTokenPreview: z.string().nullable(),
  giteaUrl: z.string().nullable().optional(),
  hasGithubToken: z.boolean(),
  githubTokenPreview: z.string().nullable(),
  hasSshKey: z.boolean(),
  sshKeyPathPreview: z.string().nullable(),
  platformCredentials: z.array(PlatformCredentialStatusSchema).default([]),
});
export type MemberCredentialStatus = z.infer<typeof MemberCredentialStatusSchema>;

export const RosterMemberStatusSchema = TeamMemberProfileSchema.extend({
  credentials: MemberCredentialStatusSchema,
});
export type RosterMemberStatus = Omit<z.infer<typeof RosterMemberStatusSchema>, "teams"> & {
  teams?: string[];
};

export const DiscoveredHostAccountSchema = z.object({
  source: z.enum(["gt", "tea", "gh", "glab", "git-global"]),
  gitProvider: GitProviderKindSchema.default("gitea"),
  loginName: z.string(),
  suggestedId: TeamMemberIdSchema,
  suggestedName: z.string(),
  suggestedEmail: z.string(),
  giteaUrl: z.string().nullable(),
  giteaUsername: z.string().nullable(),
  hasToken: z.boolean(),
  tokenPreview: z.string().nullable(),
  hasSshKey: z.boolean(),
  sshKeyPathPreview: z.string().nullable(),
  isDefault: z.boolean(),
  alreadyInRoster: z.boolean(),
  boundMemberId: z.string().nullable().default(null),
});
export type DiscoveredHostAccount = z.infer<typeof DiscoveredHostAccountSchema>;

// oxlint-disable-next-line no-control-regex -- intentional CR/LF/NUL validation for credential fields
const CONTROL_CHAR_PATTERN = /[\r\n\0]/;

export const NoControlCharStringSchema = z
  .string()
  .refine(
    (val) => !CONTROL_CHAR_PATTERN.test(val),
    "Credential fields must not contain CR, LF, or NUL control characters",
  );

const OptionalSecretStringSchema = NoControlCharStringSchema.nullable().optional();

export const HttpUrlStringSchema = z
  .string()
  .refine(
    (val) => !CONTROL_CHAR_PATTERN.test(val),
    "Server URL must not contain CR, LF, or NUL control characters",
  )
  .refine((val) => {
    const trimmed = val.trim();
    if (!trimmed) {
      return true;
    }
    try {
      const parsed = new URL(trimmed);
      return (
        (parsed.protocol === "http:" || parsed.protocol === "https:") && Boolean(parsed.hostname)
      );
    } catch {
      return false;
    }
  }, "Server URL must be a valid http:// or https:// URL");

const OptionalGiteaUrlSchema = HttpUrlStringSchema.nullable().optional();

export const PlatformCredentialInputSchema = z.object({
  id: PlatformCredentialIdSchema.optional(),
  provider: GitProviderKindSchema,
  serverUrl: HttpUrlStringSchema.nullable().optional(),
  username: NoControlCharStringSchema.nullable().optional(),
  token: OptionalSecretStringSchema,
  sshKeyPath: OptionalSecretStringSchema,
  useDiscoveredLogin: z
    .string()
    .trim()
    .min(1)
    .refine(
      (val) => !CONTROL_CHAR_PATTERN.test(val),
      "useDiscoveredLogin must not contain CR, LF, or NUL control characters",
    )
    .optional(),
});
export type PlatformCredentialInput = z.infer<typeof PlatformCredentialInputSchema>;

export const MemberCredentialsInputSchema = z.object({
  gitProvider: GitProviderKindSchema.optional(),
  httpToken: NoControlCharStringSchema.nullable().optional(),
  httpServerUrl: HttpUrlStringSchema.nullable().optional(),
  giteaToken: OptionalSecretStringSchema,
  giteaUrl: OptionalGiteaUrlSchema,
  githubToken: OptionalSecretStringSchema,
  sshKeyPath: OptionalSecretStringSchema,
  useDiscoveredTeaLogin: z
    .string()
    .trim()
    .min(1)
    .refine(
      (val) => !CONTROL_CHAR_PATTERN.test(val),
      "useDiscoveredTeaLogin must not contain CR, LF, or NUL control characters",
    )
    .optional(),
  platformCredentials: z.array(PlatformCredentialInputSchema).optional(),
});
export type MemberCredentialsInput = z.infer<typeof MemberCredentialsInputSchema>;

export const DetectedServerHintSchema = z.object({
  gitProvider: GitProviderKindSchema,
  serverUrl: z.string(),
});
export type DetectedServerHint = z.infer<typeof DetectedServerHintSchema>;

export const teamCollabRosterStatusRpc = definePermittedRpc({
  name: "team_collab.roster.status.request",
  permissions: ["daemon.read", "workspace.read"],
  input: z.object({}).optional().default({}),
  output: z.object({
    members: z.array(RosterMemberStatusSchema),
    policies: TeamCollabPoliciesSchema,
    discoveredAccounts: z.array(DiscoveredHostAccountSchema).default([]),
    discoveredSshKeys: z.array(z.string()).default([]),
    detectedServerHint: DetectedServerHintSchema.nullable().default(null),
    topologySyncDefaultEnabled: z.boolean().default(false),
  }),
});

export const teamCollabSyncHostAccountsRpc = definePermittedRpc({
  name: "team_collab.roster.sync_host.request",
  permissions: ["daemon.manage"],
  input: z
    .object({
      loginNames: z.array(z.string()).optional(),
      overwriteExistingCredentials: z.boolean().default(false),
      targetMemberId: TeamMemberIdSchema.optional(),
      actorMemberId: z.string().trim().min(1).nullable().optional(),
      deviceReaderId: z.string().trim().min(1).nullable().optional(),
    })
    .refine(
      (val) => !val.targetMemberId || (Array.isArray(val.loginNames) && val.loginNames.length > 0),
      {
        message: "loginNames must be provided as a non-empty array when targetMemberId is set",
        path: ["loginNames"],
      },
    )
    .optional()
    .default({ overwriteExistingCredentials: false }),
  output: z.object({
    importedIds: z.array(z.string()),
    members: z.array(RosterMemberStatusSchema),
    discoveredAccounts: z.array(DiscoveredHostAccountSchema),
  }),
});

export const teamCollabMemberUpsertRpc = definePermittedRpc({
  name: "team_collab.member.upsert.request",
  permissions: ["daemon.manage"],
  input: z.object({
    member: TeamMemberProfileSchema,
    credentials: MemberCredentialsInputSchema.optional(),
    actorMemberId: z.string().trim().min(1).nullable().optional(),
    deviceReaderId: z.string().trim().min(1).nullable().optional(),
  }),
  output: z.object({
    member: RosterMemberStatusSchema,
    success: z.boolean(),
  }),
});

export const teamCollabMemberRemoveRpc = definePermittedRpc({
  name: "team_collab.member.remove.request",
  permissions: ["daemon.manage"],
  input: z.object({
    memberId: TeamMemberIdSchema,
    actorMemberId: z.string().trim().min(1).nullable().optional(),
    deviceReaderId: z.string().trim().min(1).nullable().optional(),
  }),
  output: z.object({
    memberId: z.string(),
    removed: z.boolean(),
  }),
});

export const teamCollabWorkspaceAssignRpc = definePermittedRpc({
  name: "team_collab.workspace.assign.request",
  permissions: ["workspace.write"],
  input: z.object({
    workspaceId: z.string().min(1),
    memberId: z.string().min(1).nullable(),
    actorMemberId: z.string().trim().min(1).nullable().optional(),
    deviceReaderId: z.string().trim().min(1).nullable().optional(),
    handoffFromMemberId: z.string().trim().min(1).nullable().optional(),
    confirmed: z.boolean().optional(),
  }),
  output: z.object({
    workspaceId: z.string(),
    owner: WorkspaceOwnerMetadataSchema.nullable(),
    gitConfigured: z.boolean(),
    isWorktree: z.boolean(),
  }),
});

export const UsageTotalsSchema = z.object({
  turns: z.number().int().nonnegative(),
  completedTurns: z.number().int().nonnegative(),
  failedTurns: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalCostUsd: z.number().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  commitCount: z.number().int().nonnegative(),
});
export type UsageTotals = z.infer<typeof UsageTotalsSchema>;

export const MemberModelUsageSchema = z.object({
  provider: z.string(),
  model: z.string(),
  turns: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative(),
  totalCostUsd: z.number().nonnegative(),
});
export type MemberModelUsage = z.infer<typeof MemberModelUsageSchema>;

export const MemberUsageSummarySchema = z.object({
  ownerId: z.string(),
  ownerName: z.string(),
  ownerEmail: z.string(),
  kind: z.string(),
  turns: z.number().int().nonnegative(),
  completedTurns: z.number().int().nonnegative().default(0),
  failedTurns: z.number().int().nonnegative().default(0),
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalCostUsd: z.number().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  commitCount: z.number().int().nonnegative(),
  models: z.array(MemberModelUsageSchema),
});
export type MemberUsageSummary = z.infer<typeof MemberUsageSummarySchema>;

export const DailyUsagePointSchema = z.object({
  date: DateStringSchema,
  ownerId: z.string(),
  ownerName: z.string(),
  kind: z.string(),
  turns: z.number().int().nonnegative(),
  completedTurns: z.number().int().nonnegative(),
  failedTurns: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalCostUsd: z.number().nonnegative(),
  durationMs: z.number().int().nonnegative(),
});
export type DailyUsagePoint = z.infer<typeof DailyUsagePointSchema>;

export const TurnStopKindSchema = z.enum([
  "completed",
  "asks_user",
  "quota",
  "unfinished",
  "silent",
  "failed",
  "canceled",
]);
export type TurnStopKind = z.infer<typeof TurnStopKindSchema>;

export const TurnNudgeKindSchema = z.enum(["go-ahead", "keep-going"]);
export type TurnNudgeKind = z.infer<typeof TurnNudgeKindSchema>;

export const ChangedFilesSummarySchema = z.object({
  files: z.array(z.string()).max(8).default([]),
  totalFiles: z.number().int().nonnegative().default(0),
  editCount: z.number().int().nonnegative().default(0),
  shellCount: z.number().int().nonnegative().default(0),
});
export type ChangedFilesSummary = z.infer<typeof ChangedFilesSummarySchema>;

export const LiveIssueKindSchema = z.enum(["looping", "stuck"]);
export type LiveIssueKind = z.infer<typeof LiveIssueKindSchema>;

export const LiveIssueSchema = z.object({
  kind: LiveIssueKindSchema,
  key: z.string().min(1),
  toolName: z.string().nullable().default(null),
  repeatCount: z.number().int().nonnegative().nullable().default(null),
  silentMs: z.number().int().nonnegative().nullable().default(null),
  summary: z.string(),
  detectedAt: z.string(),
});
export type LiveIssue = z.infer<typeof LiveIssueSchema>;

export const TodoProgressSchema = z.object({
  total: z.number().int().nonnegative(),
  completed: z.number().int().nonnegative(),
  inProgress: z.number().int().nonnegative(),
  activeText: z.string().nullable().default(null),
});
export type TodoProgress = z.infer<typeof TodoProgressSchema>;

export const CacheWarmthStateSchema = z.enum(["warm", "expiring", "cold"]);
export type CacheWarmthState = z.infer<typeof CacheWarmthStateSchema>;

export const CacheWarmthEntrySchema = z.object({
  agentId: z.string(),
  workspaceId: z.string().nullable().optional(),
  provider: z.string(),
  ttlMs: z.number().int().positive(),
  touchedAt: z.string(),
  expiresAt: z.string(),
  state: CacheWarmthStateSchema,
  compacted: z.boolean().default(false),
  estimated: z.boolean().default(false),
});
export type CacheWarmthEntry = z.infer<typeof CacheWarmthEntrySchema>;

export const BudgetScopeKindSchema = z.enum(["member", "workspace"]);
export type BudgetScopeKind = z.infer<typeof BudgetScopeKindSchema>;

export const BudgetLevelSchema = z.enum(["ok", "warn_80", "limit_100"]);
export type BudgetLevel = z.infer<typeof BudgetLevelSchema>;

export const BudgetStatusEntrySchema = z.object({
  scopeKind: BudgetScopeKindSchema,
  scopeId: z.string(),
  date: DateStringSchema,
  spentUsd: z.number().nonnegative(),
  limitUsd: z.number().positive(),
  ratio: z.number().nonnegative(),
  level: BudgetLevelSchema,
});
export type BudgetStatusEntry = z.infer<typeof BudgetStatusEntrySchema>;

export const HandoffActionKindSchema = z.enum(["handoff", "return_changes", "claim"]);
export type HandoffActionKind = z.infer<typeof HandoffActionKindSchema>;

export const HandoffStatusSchema = z.enum(["handed_off", "changes_requested", "claimed"]);
export type HandoffStatus = z.infer<typeof HandoffStatusSchema>;

export const HandoffTargetKindSchema = z.enum(["member", "team"]);
export type HandoffTargetKind = z.infer<typeof HandoffTargetKindSchema>;

export const HandoffChecklistItemSchema = z.object({
  id: z.string().trim().min(1).max(80),
  text: z.string().trim().min(1).max(300),
  done: z.boolean().default(false),
});
export type HandoffChecklistItem = z.infer<typeof HandoffChecklistItemSchema>;

export const HandoffEventSchema = z.object({
  handoffId: z.string().min(1),
  workspaceId: z.string().min(1),
  seq: z.number().int().positive(),
  actionKind: HandoffActionKindSchema,
  status: HandoffStatusSchema,
  fromOwnerId: z.string().nullable().default(null),
  fromOwnerName: z.string().nullable().default(null),
  fromTeamId: z.string().nullable().default(null),
  toTargetKind: HandoffTargetKindSchema,
  toMemberId: z.string().nullable().default(null),
  toMemberName: z.string().nullable().default(null),
  toTeamId: z.string().nullable().default(null),
  note: z.string().nullable().default(null),
  checklist: z.array(HandoffChecklistItemSchema).default([]),
  gitBranch: z.string().nullable().default(null),
  isDirty: z.boolean().nullable().default(null),
  dirtyFileCount: z.number().int().nonnegative().nullable().default(null),
  prUrl: z.string().nullable().default(null),
  resultSummarySnapshot: z.string().nullable().default(null),
  changedFiles: z.array(z.string()).default([]),
  createdAt: z.string().min(1),
  lineageId: z.string().nullable().optional(),
  sourceHostId: z.string().nullable().optional(),
  targetHostId: z.string().nullable().optional(),
  targetWorkspaceId: z.string().nullable().optional(),
});
export type HandoffEvent = z.infer<typeof HandoffEventSchema>;

export const HandoffAnnotationAnchorTypeSchema = z.enum(["section", "file", "general"]);
export type HandoffAnnotationAnchorType = z.infer<typeof HandoffAnnotationAnchorTypeSchema>;

export const HandoffAnnotationKindSchema = z.enum(["action_required", "question", "note"]);
export type HandoffAnnotationKind = z.infer<typeof HandoffAnnotationKindSchema>;

export const HandoffAnnotationStatusSchema = z.enum(["open", "resolved"]);
export type HandoffAnnotationStatus = z.infer<typeof HandoffAnnotationStatusSchema>;

export const HandoffAnnotationSchema = z.object({
  annotationId: z.string().min(1),
  workspaceId: z.string().min(1),
  handoffId: z.string().nullable().default(null),
  anchorType: HandoffAnnotationAnchorTypeSchema,
  anchorKey: z.string().trim().min(1).max(400),
  kind: HandoffAnnotationKindSchema,
  status: HandoffAnnotationStatusSchema.default("open"),
  authorId: z.string().min(1),
  authorName: z.string().min(1),
  authorTeamId: z.string().nullable().default(null),
  body: z.string().trim().min(1).max(1500),
  resolutionNote: z.string().nullable().default(null),
  resolvedById: z.string().nullable().default(null),
  resolvedByName: z.string().nullable().default(null),
  createdAt: z.string().min(1),
  resolvedAt: z.string().nullable().default(null),
});
export type HandoffAnnotation = z.infer<typeof HandoffAnnotationSchema>;

export const HandoffSuggestedReturnTargetSchema = z.object({
  targetKind: HandoffTargetKindSchema,
  memberId: z.string().nullable().default(null),
  memberName: z.string().nullable().default(null),
  teamId: z.string().nullable().default(null),
  sourceHandoffId: z.string().nullable().default(null),
  hostId: z.string().nullable().optional(),
  hostLabel: z.string().nullable().optional(),
});
export type HandoffSuggestedReturnTarget = z.infer<typeof HandoffSuggestedReturnTargetSchema>;

export const HandoffBlockedRunningAgentSchema = z.object({
  agentId: z.string().min(1),
  title: z.string().nullable().default(null),
});
export type HandoffBlockedRunningAgent = z.infer<typeof HandoffBlockedRunningAgentSchema>;

export const HandoffConflictInfoSchema = z.object({
  reason: z.enum(["handoff_changed", "already_claimed", "not_pending_team", "running_agents"]),
  currentHandoffId: z.string().nullable().default(null),
  currentOwner: WorkspaceOwnerMetadataSchema.nullable().default(null),
  currentPendingTeam: PendingTeamMetadataSchema.nullable().default(null),
  message: z.string().nullable().default(null),
});
export type HandoffConflictInfo = z.infer<typeof HandoffConflictInfoSchema>;

export const TriageStageSchema = z.enum([
  "permission",
  "question",
  "error",
  "live_issue",
  "handoff",
  "unread",
  "delegated_running",
  "running",
  "idle",
]);
export type TriageStage = z.infer<typeof TriageStageSchema>;

export const TriageAgentStatusSchema = z.enum([
  "initializing",
  "idle",
  "running",
  "error",
  "closed",
]);
export type TriageAgentStatus = z.infer<typeof TriageAgentStatusSchema>;

export const TriageItemSchema = z.object({
  agentId: z.string(),
  workspaceId: z.string().nullable().default(null),
  parentAgentId: z.string().nullable().default(null),
  isSubagent: z.boolean().default(false),
  activeChildCount: z.number().int().nonnegative().default(0),
  title: z.string().nullable().default(null),
  provider: z.string(),
  model: z.string().nullable().default(null),
  branch: z.string().nullable().default(null),
  status: TriageAgentStatusSchema,
  owner: WorkspaceOwnerMetadataSchema.nullable().default(null),
  pendingTeam: PendingTeamMetadataSchema.nullable().optional(),
  stage: TriageStageSchema,
  priority: z.number().int().nonnegative(),
  attentionReason: z.enum(["finished", "error", "permission"]).nullable().default(null),
  requiresAttention: z.boolean().default(false),
  stopKind: TurnStopKindSchema.nullable().default(null),
  asksUser: z.boolean().default(false),
  nudgeKind: TurnNudgeKindSchema.nullable().default(null),
  nudgeQuote: z.string().nullable().default(null),
  quotaResetAt: z.string().nullable().default(null),
  liveIssue: LiveIssueSchema.nullable().default(null),
  todoProgress: TodoProgressSchema.nullable().default(null),
  pendingPermissions: z.array(TriagePermissionSummarySchema).default([]),
  promptPreview: z.string().nullable().default(null),
  resultSummary: z.string().nullable().default(null),
  changedFiles: ChangedFilesSummarySchema.nullable().default(null),
  toolCallCount: z.number().int().nonnegative().default(0),
  prUrl: z.string().nullable().default(null),
  cacheWarmth: CacheWarmthEntrySchema.nullable().default(null),
  lastActivityAt: z.string().nullable().default(null),
  lastTurnEndedAt: z.string().nullable().default(null),
  lastUserMessageAt: z.string().nullable().default(null),
  latestTurnId: z.string().nullable().optional(),
  activeTurnId: z.string().nullable().default(null),
  activeTurnStartedAt: z.string().nullable().optional(),
  isRead: z.boolean().default(false),
  isSnoozed: z.boolean().default(false),
  snoozeUntil: z.string().nullable().default(null),
  acknowledgedIssueKey: z.string().nullable().default(null),
  handoffId: z.string().nullable().optional(),
  handoffStatus: HandoffStatusSchema.nullable().optional(),
  handoffNote: z.string().nullable().optional(),
  openAnnotationCount: z.number().int().nonnegative().optional(),
  openActionRequiredCount: z.number().int().nonnegative().optional(),
  agentHarnessRole: z.string().nullable().optional(),
  agentHarnessPhase: z.string().nullable().optional(),
  agentHarnessTier: z.string().nullable().optional(),
});
export type TriageItem = z.infer<typeof TriageItemSchema>;

export const TriageCountsSchema = z.object({
  permission: z.number().int().nonnegative().default(0),
  question: z.number().int().nonnegative().default(0),
  error: z.number().int().nonnegative().default(0),
  liveIssue: z.number().int().nonnegative().default(0),
  handoff: z.number().int().nonnegative().default(0),
  unread: z.number().int().nonnegative().default(0),
  running: z.number().int().nonnegative().default(0),
  delegatedRunning: z.number().int().nonnegative().default(0),
  totalActionable: z.number().int().nonnegative().default(0),
});
export type TriageCounts = Omit<z.infer<typeof TriageCountsSchema>, "handoff"> & {
  handoff?: number;
};

export const WorkspaceHandoffBriefSchema = z.object({
  workspaceId: z.string(),
  previousOwnerId: z.string().nullable().default(null),
  previousOwnerName: z.string().nullable().default(null),
  currentOwnerId: z.string().nullable().default(null),
  currentOwnerName: z.string().nullable().default(null),
  assignedAt: z.string().nullable().default(null),
  branch: z.string().nullable().default(null),
  isDirty: z.boolean().nullable().default(null),
  dirtyFileCount: z.number().int().nonnegative().nullable().default(null),
  lastTurnAt: z.string().nullable().default(null),
  lastTurnOwnerName: z.string().nullable().default(null),
  promptPreview: z.string().nullable().default(null),
  resultSummary: z.string().nullable().default(null),
  changedFiles: ChangedFilesSummarySchema.nullable().default(null),
  toolCallCount: z.number().int().nonnegative().default(0),
  prUrl: z.string().nullable().default(null),
  stopKind: TurnStopKindSchema.nullable().default(null),
  asksUser: z.boolean().default(false),
  blockingSummary: z.string().nullable().default(null),
  handoffId: z.string().nullable().optional(),
  status: HandoffStatusSchema.nullable().optional(),
  pendingTeamId: z.string().nullable().optional(),
  pendingTeamStatus: PendingTeamHandoffStatusSchema.nullable().optional(),
  fromTeamId: z.string().nullable().optional(),
  toTeamId: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
  openAnnotationCount: z.number().int().nonnegative().optional(),
  openActionRequiredCount: z.number().int().nonnegative().optional(),
  hopCount: z.number().int().nonnegative().optional(),
  lineageId: z.string().nullable().optional(),
  migratedTo: MigratedToMetadataSchema.nullable().optional(),
});
export type WorkspaceHandoffBrief = z.infer<typeof WorkspaceHandoffBriefSchema>;

export const RecentTurnRecordSchema = z.object({
  turnId: z.string().nullable(),
  timestamp: z.string(),
  ownerId: z.string(),
  ownerName: z.string(),
  workspaceId: z.string().nullable(),
  branch: z.string().nullable(),
  agentId: z.string(),
  provider: z.string(),
  model: z.string().nullable(),
  durationMs: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  outcome: z.string(),
  promptPreview: z.string().nullable(),
  resultSummary: z.string().nullable().optional(),
  changedFiles: ChangedFilesSummarySchema.nullable().optional(),
  toolCallCount: z.number().int().nonnegative().optional(),
  prUrl: z.string().nullable().optional(),
  stopKind: TurnStopKindSchema.optional(),
  asksUser: z.boolean().optional(),
  nudgeKind: TurnNudgeKindSchema.nullable().optional(),
  nudgeQuote: z.string().nullable().optional(),
  quotaResetAt: z.string().nullable().optional(),
});
export type RecentTurnRecord = z.infer<typeof RecentTurnRecordSchema>;

export const UNASSIGNED_WORKSPACE_ID = "(no-workspace)" as const;

export const WorkspaceUsageDetailSchema = z.object({
  workspaceId: z.string(),
  branch: z.string().nullable().default(null),
  ownerId: z.string(),
  ownerName: z.string(),
  turns: z.number().int().nonnegative(),
  completedTurns: z.number().int().nonnegative(),
  failedTurns: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalCostUsd: z.number().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  zeroChangeTurns: z.number().int().nonnegative().default(0),
});
export type WorkspaceUsageDetail = z.infer<typeof WorkspaceUsageDetailSchema>;

export const ModelUsageDetailSchema = z.object({
  provider: z.string(),
  model: z.string(),
  turns: z.number().int().nonnegative(),
  completedTurns: z.number().int().nonnegative(),
  failedTurns: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalCostUsd: z.number().nonnegative(),
  durationMs: z.number().int().nonnegative(),
});
export type ModelUsageDetail = z.infer<typeof ModelUsageDetailSchema>;

export const HourlyUsagePointSchema = z.object({
  hour: z.number().int().min(0).max(23),
  turns: z.number().int().nonnegative(),
  completedTurns: z.number().int().nonnegative(),
  failedTurns: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalCostUsd: z.number().nonnegative(),
  durationMs: z.number().int().nonnegative(),
});
export type HourlyUsagePoint = z.infer<typeof HourlyUsagePointSchema>;

export const UsageEfficiencySummarySchema = z.object({
  failedCostUsd: z.number().nonnegative(),
  failedTurns: z.number().int().nonnegative(),
  canceledTurns: z.number().int().nonnegative(),
  zeroChangeHighCostTurns: z.number().int().nonnegative(),
  zeroChangeCostUsd: z.number().nonnegative(),
  cacheEligibleInputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  cacheHitRatePct: z.number().min(0).max(100),
});
export type UsageEfficiencySummary = z.infer<typeof UsageEfficiencySummarySchema>;

export const UsageExportScopeSchema = z.enum(["rollups", "turns"]);
export type UsageExportScope = z.infer<typeof UsageExportScopeSchema>;

export const teamCollabUsageQueryRpc = definePermittedRpc({
  name: "team_collab.usage.query.request",
  permissions: ["workspace.read"],
  input: z
    .object({
      fromDate: DateStringSchema.optional(),
      toDate: DateStringSchema.optional(),
      fromTimestamp: z.string().min(1).optional(),
      toTimestamp: z.string().min(1).optional(),
      utcOffsetMinutes: z.number().int().min(-840).max(840).optional(),
      memberId: z.string().min(1).optional(),
      workspaceId: z.string().min(1).optional(),
      provider: z.string().min(1).optional(),
      model: z.string().min(1).optional(),
      stopKind: TurnStopKindSchema.optional(),
      searchQuery: z.string().max(200).optional(),
      offsetTurns: z.number().int().min(0).max(50_000).optional(),
      limitTurns: z.number().int().min(1).max(500).default(50),
    })
    .default({ limitTurns: 50 }),
  output: z.object({
    totals: UsageTotalsSchema,
    byMember: z.array(MemberUsageSummarySchema),
    dailySeries: z.array(DailyUsagePointSchema),
    recentTurns: z.array(RecentTurnRecordSchema),
    budgetStatuses: z.array(BudgetStatusEntrySchema).optional(),
    byWorkspace: z.array(WorkspaceUsageDetailSchema).optional(),
    byModel: z.array(ModelUsageDetailSchema).optional(),
    hourlySeries: z.array(HourlyUsagePointSchema).optional(),
    efficiency: UsageEfficiencySummarySchema.optional(),
    hasMoreTurns: z.boolean().optional(),
    totalMatchingTurns: z.number().int().nonnegative().optional(),
  }),
});

export const UsageExportFormatSchema = z.enum(["csv", "json"]);
export type UsageExportFormat = z.infer<typeof UsageExportFormatSchema>;

export const teamCollabUsageExportRpc = definePermittedRpc({
  name: "team_collab.usage.export.request",
  permissions: ["workspace.read"],
  input: z
    .object({
      fromDate: DateStringSchema.optional(),
      toDate: DateStringSchema.optional(),
      fromTimestamp: z.string().min(1).optional(),
      toTimestamp: z.string().min(1).optional(),
      utcOffsetMinutes: z.number().int().min(-840).max(840).optional(),
      memberId: z.string().min(1).optional(),
      workspaceId: z.string().min(1).optional(),
      provider: z.string().min(1).optional(),
      model: z.string().min(1).optional(),
      stopKind: TurnStopKindSchema.optional(),
      searchQuery: z.string().max(200).optional(),
      scope: UsageExportScopeSchema.optional(),
      limitRows: z.number().int().min(1).max(10_000).optional(),
      format: UsageExportFormatSchema.default("csv"),
    })
    .default({ format: "csv" }),
  output: z.object({
    format: UsageExportFormatSchema,
    filename: z.string(),
    content: z.string(),
    rowCount: z.number().int().nonnegative(),
    truncated: z.boolean().optional(),
  }),
});

export const AuditCategorySchema = z.enum([
  "permission",
  "policy_guard",
  "member_admin",
  "policy_change",
  "workspace_lifecycle",
  "handoff",
  "budget_alert",
  "decision_proxy",
  "agent",
]);
export type AuditCategory = z.infer<typeof AuditCategorySchema>;

export const AuditRiskLevelSchema = z.enum(["high", "medium", "info"]);
export type AuditRiskLevel = z.infer<typeof AuditRiskLevelSchema>;

export const AuditActorSourceSchema = z.enum([
  "plugin_rpc",
  "in_place_ui",
  "policy_guard",
  "native_session",
  "settings_sync",
  "system",
]);
export type AuditActorSource = z.infer<typeof AuditActorSourceSchema>;

export const AuditEventSchema = z.object({
  auditId: z.string().min(1),
  timestamp: z.string().min(1),
  date: DateStringSchema,
  category: AuditCategorySchema,
  action: z.string().min(1),
  riskLevel: AuditRiskLevelSchema,
  actorSource: AuditActorSourceSchema,
  actorId: z.string().nullable().default(null),
  actorName: z.string().nullable().default(null),
  deviceReaderId: z.string().nullable().default(null),
  targetOwnerId: z.string().nullable().default(null),
  targetOwnerName: z.string().nullable().default(null),
  workspaceId: z.string().nullable().default(null),
  agentId: z.string().nullable().default(null),
  requestId: z.string().nullable().default(null),
  isCrossMember: z.boolean().default(false),
  isPersistent: z.boolean().default(false),
  summary: z.string(),
  detail: z.string().nullable().default(null),
});
export type AuditEvent = z.infer<typeof AuditEventSchema>;

export const AuditRiskCountsSchema = z.object({
  high: z.number().int().nonnegative().default(0),
  medium: z.number().int().nonnegative().default(0),
  info: z.number().int().nonnegative().default(0),
});
export type AuditRiskCounts = z.infer<typeof AuditRiskCountsSchema>;

export const teamCollabAuditRecordPermissionRpc = definePermittedRpc({
  name: "team_collab.audit.record_permission.request",
  permissions: ["workspace.write"],
  input: z.object({
    requestId: z.string().trim().min(1),
    agentId: z.string().trim().min(1),
    workspaceId: z.string().trim().min(1).nullable().optional(),
    behavior: z.enum(["allow", "deny"]),
    actionLabel: z.string().trim().max(120).optional(),
    isPersistent: z.boolean().default(false),
    actorMemberId: z.string().trim().min(1).nullable().optional(),
    deviceReaderId: z.string().trim().min(1).nullable().optional(),
    crossMemberChoice: z.enum(["act_only", "takeover_and_act"]).nullable().optional(),
    targetOwnerId: z.string().trim().min(1).nullable().optional(),
    targetOwnerName: z.string().trim().min(1).nullable().optional(),
    command: z.string().max(1000).nullable().optional(),
    filePath: z.string().max(1000).nullable().optional(),
    toolName: z.string().max(200).nullable().optional(),
  }),
  output: z.object({
    recorded: z.boolean(),
    auditId: z.string().nullable().default(null),
  }),
});

export const teamCollabAuditQueryRpc = definePermittedRpc({
  name: "team_collab.audit.query.request",
  permissions: ["workspace.read"],
  input: z
    .object({
      fromDate: DateStringSchema.optional(),
      toDate: DateStringSchema.optional(),
      fromTimestamp: z.string().min(1).optional(),
      toTimestamp: z.string().min(1).optional(),
      category: AuditCategorySchema.optional(),
      riskLevel: AuditRiskLevelSchema.optional(),
      memberId: z.string().min(1).optional(),
      workspaceId: z.string().min(1).optional(),
      searchQuery: z.string().max(200).optional(),
      limit: z.number().int().min(1).max(500).optional(),
      offset: z.number().int().min(0).max(50_000).optional(),
    })
    .default({}),
  output: z.object({
    events: z.array(AuditEventSchema),
    totalCount: z.number().int().nonnegative(),
    hasMore: z.boolean(),
    countsByRisk: AuditRiskCountsSchema,
  }),
});

export const teamCollabAuditExportRpc = definePermittedRpc({
  name: "team_collab.audit.export.request",
  permissions: ["workspace.read"],
  input: z
    .object({
      fromDate: DateStringSchema.optional(),
      toDate: DateStringSchema.optional(),
      fromTimestamp: z.string().min(1).optional(),
      toTimestamp: z.string().min(1).optional(),
      category: AuditCategorySchema.optional(),
      riskLevel: AuditRiskLevelSchema.optional(),
      memberId: z.string().min(1).optional(),
      workspaceId: z.string().min(1).optional(),
      searchQuery: z.string().max(200).optional(),
      format: UsageExportFormatSchema.optional(),
      limitRows: z.number().int().min(1).max(10_000).optional(),
    })
    .default({}),
  output: z.object({
    format: UsageExportFormatSchema,
    filename: z.string(),
    content: z.string(),
    rowCount: z.number().int().nonnegative(),
    truncated: z.boolean().optional(),
  }),
});

export const WorkspaceUsageBriefSchema = z.object({
  workspaceId: z.string(),
  turns: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative(),
  totalCostUsd: z.number().nonnegative(),
  todayCostUsd: z.number().nonnegative(),
  totalDurationMs: z.number().nonnegative().optional(),
  commitCount: z.number().int().nonnegative().default(0),
  lastTurnAt: z.string().nullable(),
  lastResultSummary: z.string().nullable().optional(),
  lastChangedFileCount: z.number().int().nonnegative().optional(),
  lastStopKind: TurnStopKindSchema.nullable().optional(),
  lastPrUrl: z.string().nullable().optional(),
  budgetStatus: BudgetStatusEntrySchema.nullable().optional(),
});
export type WorkspaceUsageBrief = z.infer<typeof WorkspaceUsageBriefSchema>;

export const WorkspaceInteractionBriefSchema = z.object({
  workspaceId: z.string(),
  lastPermissionAt: z.string().nullable().default(null),
});
export type WorkspaceInteractionBrief = z.infer<typeof WorkspaceInteractionBriefSchema>;

export const MemberTodayBriefSchema = z.object({
  ownerId: z.string(),
  turnsToday: z.number().int().nonnegative(),
  costTodayUsd: z.number().nonnegative(),
  budgetStatus: BudgetStatusEntrySchema.nullable().optional(),
});
export type MemberTodayBrief = z.infer<typeof MemberTodayBriefSchema>;

export const WorkspaceBlockReasonSchema = z.enum([
  "none",
  "unclaimed_workspace",
  "shared_main_checkout",
]);
export type WorkspaceBlockReason = z.infer<typeof WorkspaceBlockReasonSchema>;

export const WorkspaceGuardStateSchema = z.object({
  workspaceId: z.string(),
  isWorktree: z.boolean(),
  isSharedMainCheckout: z.boolean(),
  commitPushBlocked: z.boolean(),
  blockReason: WorkspaceBlockReasonSchema,
});
export type WorkspaceGuardState = z.infer<typeof WorkspaceGuardStateSchema>;

export const SidebarStatusFacetSchema = z.enum([
  "waiting_permission",
  "needs_input",
  "error",
  "unread",
  "running",
  "attention",
  "idle",
]);
export type SidebarStatusFacet = z.infer<typeof SidebarStatusFacetSchema>;

export const SidebarPrStateFacetSchema = z.enum([
  "open",
  "draft",
  "merged",
  "conflict",
  "failing_ci",
  "none",
]);
export type SidebarPrStateFacet = z.infer<typeof SidebarPrStateFacetSchema>;

export const SidebarQuickFilterSchema = z.enum(["all", "mine", "unclaimed", "attention", "bot"]);

export const SidebarFacetFiltersSchema = z.object({
  statuses: z.array(SidebarStatusFacetSchema).default([]),
  hostIds: z.array(z.string()).default([]),
  projectKeys: z.array(z.string()).default([]),
  labels: z.array(z.string()).default([]),
  prStates: z.array(SidebarPrStateFacetSchema).default([]),
  botIds: z.array(z.string()).default([]),
});
export type SidebarFacetFilters = z.infer<typeof SidebarFacetFiltersSchema>;

export const SidebarBotCatalogEntrySchema = z.object({
  botId: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(80),
  shortName: z.string().trim().min(1).max(24).optional(),
  color: BotIdentityColorSchema.optional(),
  scope: BotScopeSchema,
  ownerMemberId: z.string().trim().min(1).max(64),
  teamSlug: z.string().trim().min(1).max(32).nullable().optional(),
  maintainerMemberIds: z.array(z.string().trim().min(1).max(64)).optional(),
});
export type SidebarBotCatalogEntry = z.infer<typeof SidebarBotCatalogEntrySchema>;

export const WorkspaceBotParticipantBriefSchema = z.object({
  botId: z.string().trim().min(1).max(64),
  botName: z.string().trim().min(1).max(80).optional(),
  botShortName: z.string().trim().min(1).max(24).optional(),
  color: BotIdentityColorSchema.optional(),
  hasActiveAgent: z.boolean().default(false),
  activeAgentLastActivityAt: z.string().nullable().default(null),
  hasActiveTask: z.boolean().default(false),
  activeTaskUpdatedAt: z.string().nullable().default(null),
  firstSeenAt: z.string().min(1),
  lastActivityAt: z.string().min(1),
  isDeleted: z.boolean().default(false),
});
export type WorkspaceBotParticipantBrief = z.infer<typeof WorkspaceBotParticipantBriefSchema>;

export const WorkspaceBotSummaryBriefSchema = z.object({
  workspaceId: z.string().min(1),
  participants: z.array(WorkspaceBotParticipantBriefSchema).max(32).default([]),
});
export type WorkspaceBotSummaryBrief = z.infer<typeof WorkspaceBotSummaryBriefSchema>;

export const SavedSidebarViewSchema = z.object({
  id: z.string().trim().min(1).max(120),
  name: z.string().trim().min(1).max(80),
  query: z.string().max(400).default(""),
  quickFilter: SidebarQuickFilterSchema.optional(),
  facets: SidebarFacetFiltersSchema.default({
    statuses: [],
    hostIds: [],
    projectKeys: [],
    labels: [],
    prStates: [],
    botIds: [],
  }),
  groupBy: SidebarGroupBySchema.optional(),
  updatedAt: z.string().min(1),
  deletedAt: z.string().nullable().optional(),
});
export type SavedSidebarView = z.infer<typeof SavedSidebarViewSchema>;

export const teamCollabSidebarSnapshotRpc = definePermittedRpc({
  name: "team_collab.sidebar.snapshot.request",
  permissions: ["workspace.read"],
  input: z
    .object({
      workspaceIds: z.array(z.string()).max(500).optional(),
      actorMemberId: z.string().trim().min(1).max(64).nullable().optional(),
    })
    .optional()
    .default({}),
  output: z.object({
    hostId: z.string(),
    members: z.array(TeamMemberProfileSchema),
    policies: TeamCollabPoliciesSchema,
    memberToday: z.array(MemberTodayBriefSchema),
    workspaceUsage: z.array(WorkspaceUsageBriefSchema),
    workspaceInteractions: z.array(WorkspaceInteractionBriefSchema).optional(),
    workspaceGuards: z.array(WorkspaceGuardStateSchema),
    budgetStatuses: z.array(BudgetStatusEntrySchema).optional(),
    handoffs: z.array(WorkspaceHandoffBriefSchema).optional(),
    workspaceBots: z.array(WorkspaceBotSummaryBriefSchema).optional(),
    botCatalog: z.array(SidebarBotCatalogEntrySchema).optional(),
    labelColors: z.array(WorkspaceLabelColorEntrySchema).default([]),
    savedViews: z.array(SavedSidebarViewSchema).default([]),
    memberPrefs: z.array(MemberSyncedPreferencesSchema).default([]),
  }),
});

export const teamCollabSidebarSavedViewsSetRpc = definePermittedRpc({
  name: "team_collab.sidebar.saved_views.set.request",
  permissions: ["workspace.write"],
  input: z.object({
    views: z.array(SavedSidebarViewSchema).max(50),
  }),
  output: z.object({
    savedViews: z.array(SavedSidebarViewSchema),
  }),
});

export const teamCollabSidebarMemberPrefsSetRpc = definePermittedRpc({
  name: "team_collab.sidebar.member_prefs.set.request",
  permissions: ["workspace.write"],
  input: z.object({
    prefs: MemberSyncedPreferencesSchema,
  }),
  output: z.object({
    prefs: MemberSyncedPreferencesSchema,
  }),
});

export const TriageMarkReadActionSchema = z.enum(["read", "ack", "snooze_1h", "clear_snooze"]);
export type TriageMarkReadAction = z.infer<typeof TriageMarkReadActionSchema>;

export const teamCollabTriageSnapshotRpc = definePermittedRpc({
  name: "team_collab.triage.snapshot.request",
  permissions: ["workspace.read"],
  input: z
    .object({
      readerKey: z.string().trim().min(1).max(160).optional(),
      memberId: z.string().trim().min(1).max(80).nullable().optional(),
      deviceReaderId: z.string().trim().min(1).max(120).nullable().optional(),
      sinceRevision: z.string().trim().min(1).max(80).nullable().optional(),
      workspaceIds: z.array(z.string()).max(500).optional(),
      includeIdle: z.boolean().default(false),
    })
    .optional()
    .default({ includeIdle: false }),
  output: z.object({
    hostId: z.string(),
    revision: z.string(),
    unchanged: z.boolean().default(false),
    generatedAt: z.string(),
    readerKey: z.string(),
    monitorActive: z.boolean().default(false),
    items: z.array(TriageItemSchema).default([]),
    handoffs: z.array(WorkspaceHandoffBriefSchema).default([]),
    workspaceInteractions: z.array(WorkspaceInteractionBriefSchema).optional(),
    cacheWarmth: z.array(CacheWarmthEntrySchema).default([]),
    budgetStatuses: z.array(BudgetStatusEntrySchema).default([]),
    workspaceBots: z.array(WorkspaceBotSummaryBriefSchema).optional(),
    botCatalog: z.array(SidebarBotCatalogEntrySchema).optional(),
    counts: TriageCountsSchema.default({
      permission: 0,
      question: 0,
      error: 0,
      liveIssue: 0,
      handoff: 0,
      unread: 0,
      running: 0,
      delegatedRunning: 0,
      totalActionable: 0,
    }),
  }),
});

export const teamCollabHandoffCreateRpc = definePermittedRpc({
  name: "team_collab.handoff.create.request",
  permissions: ["workspace.write"],
  input: z
    .object({
      workspaceId: z.string().trim().min(1),
      targetKind: HandoffTargetKindSchema,
      targetMemberId: z.string().trim().min(1).nullable().optional(),
      targetTeamId: TeamSlugSchema.nullable().optional(),
      actionKind: z.enum(["handoff", "return_changes"]).default("handoff"),
      note: z.string().max(2000).nullable().optional(),
      checklist: z.array(HandoffChecklistItemSchema).max(50).optional(),
      actorMemberId: z.string().trim().min(1).nullable().optional(),
      actorTeamId: TeamSlugSchema.nullable().optional(),
      handoffFromMemberId: z.string().trim().min(1).nullable().optional(),
      confirmed: z.boolean().optional(),
      expectedHandoffId: z.string().trim().min(1).nullable().optional(),
      interruptRunning: z.boolean().default(false),
    })
    .refine(
      (val) =>
        val.targetKind === "member"
          ? Boolean(val.targetMemberId && val.targetMemberId.trim().length > 0)
          : Boolean(val.targetTeamId && val.targetTeamId.trim().length > 0),
      {
        message:
          "targetMemberId is required when targetKind is 'member', and targetTeamId is required when targetKind is 'team'",
      },
    ),
  output: z.object({
    workspaceId: z.string(),
    ok: z.boolean().default(true),
    event: HandoffEventSchema.nullable().default(null),
    owner: WorkspaceOwnerMetadataSchema.nullable().default(null),
    pendingTeam: PendingTeamMetadataSchema.nullable().default(null),
    brief: WorkspaceHandoffBriefSchema.nullable().default(null),
    gitConfigured: z.boolean().default(false),
    isWorktree: z.boolean().default(false),
    mirrorSynced: z.boolean().default(false),
    mirrorPath: z.string().nullable().default(null),
    blockedByRunningAgents: z.array(HandoffBlockedRunningAgentSchema).default([]),
    conflict: HandoffConflictInfoSchema.nullable().default(null),
  }),
});

export const teamCollabHandoffClaimRpc = definePermittedRpc({
  name: "team_collab.handoff.claim.request",
  permissions: ["workspace.write"],
  input: z.object({
    workspaceId: z.string().trim().min(1),
    memberId: TeamMemberIdSchema,
    expectedHandoffId: z.string().trim().min(1).nullable().optional(),
    note: z.string().max(2000).nullable().optional(),
  }),
  output: z.object({
    workspaceId: z.string(),
    claimed: z.boolean(),
    event: HandoffEventSchema.nullable().default(null),
    owner: WorkspaceOwnerMetadataSchema.nullable().default(null),
    pendingTeam: PendingTeamMetadataSchema.nullable().default(null),
    brief: WorkspaceHandoffBriefSchema.nullable().default(null),
    gitConfigured: z.boolean().default(false),
    isWorktree: z.boolean().default(false),
    mirrorSynced: z.boolean().default(false),
    mirrorPath: z.string().nullable().default(null),
    conflict: HandoffConflictInfoSchema.nullable().default(null),
  }),
});

export const teamCollabHandoffDetailRpc = definePermittedRpc({
  name: "team_collab.handoff.detail.request",
  permissions: ["workspace.read"],
  input: z.object({
    workspaceId: z.string().trim().min(1),
    actorMemberId: z.string().trim().min(1).nullable().optional(),
    limitEvents: z.number().int().min(1).max(100).default(20),
  }),
  output: z.object({
    workspaceId: z.string(),
    owner: WorkspaceOwnerMetadataSchema.nullable().default(null),
    pendingTeam: PendingTeamMetadataSchema.nullable().default(null),
    brief: WorkspaceHandoffBriefSchema.nullable().default(null),
    events: z.array(HandoffEventSchema).default([]),
    annotations: z.array(HandoffAnnotationSchema).default([]),
    suggestedReturnTarget: HandoffSuggestedReturnTargetSchema.nullable().default(null),
    mirrorRelativePath: z.string().default(".paseo/HANDOFF.md"),
    changedFiles: z.array(z.string()).default([]),
    openAnnotationCount: z.number().int().nonnegative().default(0),
    openActionRequiredCount: z.number().int().nonnegative().default(0),
  }),
});

export const teamCollabHandoffAnnotateRpc = definePermittedRpc({
  name: "team_collab.handoff.annotate.request",
  permissions: ["workspace.write"],
  input: z.object({
    workspaceId: z.string().trim().min(1),
    handoffId: z.string().trim().min(1).nullable().optional(),
    anchorType: HandoffAnnotationAnchorTypeSchema,
    anchorKey: z.string().trim().min(1).max(400),
    kind: HandoffAnnotationKindSchema.default("note"),
    body: z.string().trim().min(1).max(1500),
    authorId: z.string().trim().min(1),
    authorName: z.string().trim().min(1).optional(),
    authorTeamId: TeamSlugSchema.nullable().optional(),
  }),
  output: z.object({
    workspaceId: z.string(),
    annotation: HandoffAnnotationSchema,
    openAnnotationCount: z.number().int().nonnegative(),
    openActionRequiredCount: z.number().int().nonnegative(),
    mirrorSynced: z.boolean().default(false),
  }),
});

export const teamCollabHandoffResolveAnnotationRpc = definePermittedRpc({
  name: "team_collab.handoff.resolve_annotation.request",
  permissions: ["workspace.write"],
  input: z.object({
    workspaceId: z.string().trim().min(1),
    annotationId: z.string().trim().min(1),
    status: HandoffAnnotationStatusSchema,
    actorId: z.string().trim().min(1),
    actorName: z.string().trim().min(1).optional(),
    resolutionNote: z.string().max(1000).nullable().optional(),
  }),
  output: z.object({
    workspaceId: z.string(),
    annotation: HandoffAnnotationSchema,
    openAnnotationCount: z.number().int().nonnegative(),
    openActionRequiredCount: z.number().int().nonnegative(),
    mirrorSynced: z.boolean().default(false),
  }),
});

export const teamCollabTriageMarkReadRpc = definePermittedRpc({
  name: "team_collab.triage.mark_read.request",
  permissions: ["workspace.write"],
  input: z.object({
    readerKey: z.string().trim().min(1).max(160).optional(),
    memberId: z.string().trim().min(1).max(80).nullable().optional(),
    deviceReaderId: z.string().trim().min(1).max(120).nullable().optional(),
    agentId: z.string().trim().min(1),
    workspaceId: z.string().trim().min(1).nullable().optional(),
    action: TriageMarkReadActionSchema.default("read"),
    ackIssueKey: z.string().trim().min(1).max(200).nullable().optional(),
    completionAt: z.string().trim().min(1).nullable().optional(),
  }),
  output: z.object({
    readerKey: z.string(),
    agentId: z.string(),
    action: TriageMarkReadActionSchema,
    readAt: z.string().nullable(),
    snoozeUntil: z.string().nullable(),
    acknowledgedIssueKey: z.string().nullable(),
    revision: z.string(),
  }),
});

export const CLIENT_NOTIFICATION_FILTER_GET_RPC = "paseo.notifications.filter.get.request" as const;
export const CLIENT_NOTIFICATION_FILTER_SET_RPC = "paseo.notifications.filter.set.request" as const;

export const ClientNotificationFilterEventsSchema = z.object({
  agentFinished: z.boolean().default(true),
  agentPermission: z.boolean().default(true),
  agentError: z.boolean().default(true),
  terminal: z.boolean().default(true),
  plugin: z.boolean().default(true),
});
export type ClientNotificationFilterEvents = z.infer<typeof ClientNotificationFilterEventsSchema>;

export const ClientNotificationFilterSchema = z.object({
  mode: z.enum(["all", "selected"]).default("all"),
  ownerIds: z.array(z.string().trim().min(1)).default([]),
  includeUnclaimed: z.boolean().default(false),
  includeSystemBot: z.boolean().default(false),
  events: ClientNotificationFilterEventsSchema.default({
    agentFinished: true,
    agentPermission: true,
    agentError: true,
    terminal: true,
    plugin: true,
  }),
});
export type ClientNotificationFilter = z.infer<typeof ClientNotificationFilterSchema>;
export type ClientNotificationFilterInput = z.input<typeof ClientNotificationFilterSchema>;
export type NotificationMemberScope = Omit<
  Pick<ClientNotificationFilter, "mode" | "ownerIds" | "includeUnclaimed" | "includeSystemBot">,
  "ownerIds"
> & {
  ownerIds: readonly string[];
};

/**
 * Matches a workspace/event owner against a device notification member scope.
 */
export function matchesNotificationMemberScope(
  scope: NotificationMemberScope,
  owner: {
    ownerId?: string | null;
    ownerKind?: "member" | "bot" | "unclaimed" | null;
  },
): boolean {
  if (scope.mode === "all") {
    return true;
  }
  const ownerId = owner.ownerId?.trim() || null;
  if (owner.ownerKind === "bot" || ownerId === "system-bot") {
    return scope.includeSystemBot || scope.ownerIds.includes("system-bot");
  }
  if (!ownerId || ownerId === "unclaimed" || owner.ownerKind === "unclaimed") {
    return scope.includeUnclaimed;
  }
  return scope.ownerIds.includes(ownerId);
}

export const DEFAULT_CLIENT_NOTIFICATION_FILTER: ClientNotificationFilter = {
  mode: "all",
  ownerIds: [],
  includeUnclaimed: false,
  includeSystemBot: false,
  events: {
    agentFinished: true,
    agentPermission: true,
    agentError: true,
    terminal: true,
    plugin: true,
  },
};

export const ClientNotificationFilterResponseSchema = z.object({
  supported: z.boolean(),
  clientId: z.string().nullable(),
  filter: ClientNotificationFilterSchema,
});
export type ClientNotificationFilterResponse = z.infer<
  typeof ClientNotificationFilterResponseSchema
>;

export const teamCollabNotificationFilterGetRpc = definePermittedRpc({
  name: CLIENT_NOTIFICATION_FILTER_GET_RPC,
  permissions: ["workspace.read"],
  input: z.object({}).optional().default({}),
  output: ClientNotificationFilterResponseSchema,
});

export const teamCollabNotificationFilterSetRpc = definePermittedRpc({
  name: CLIENT_NOTIFICATION_FILTER_SET_RPC,
  permissions: ["workspace.write"],
  input: ClientNotificationFilterSchema,
  output: ClientNotificationFilterResponseSchema,
});

export type TeamCollabRosterStatusInput = z.infer<typeof teamCollabRosterStatusRpc.input>;
export type TeamCollabRosterStatusOutput = Omit<
  z.infer<typeof teamCollabRosterStatusRpc.output>,
  "members"
> & {
  members: RosterMemberStatus[];
};
export type TeamCollabSyncHostAccountsInput = z.infer<typeof teamCollabSyncHostAccountsRpc.input>;
export type TeamCollabSyncHostAccountsOutput = Omit<
  z.infer<typeof teamCollabSyncHostAccountsRpc.output>,
  "members"
> & {
  members: RosterMemberStatus[];
};
export type TeamCollabMemberUpsertInput = z.infer<typeof teamCollabMemberUpsertRpc.input>;
export type TeamCollabMemberUpsertOutput = Omit<
  z.infer<typeof teamCollabMemberUpsertRpc.output>,
  "member"
> & {
  member: RosterMemberStatus;
};
export type TeamCollabMemberRemoveInput = z.infer<typeof teamCollabMemberRemoveRpc.input>;
export type TeamCollabMemberRemoveOutput = z.infer<typeof teamCollabMemberRemoveRpc.output>;
export type TeamCollabWorkspaceAssignInput = z.infer<typeof teamCollabWorkspaceAssignRpc.input>;
export type TeamCollabWorkspaceAssignOutput = z.infer<typeof teamCollabWorkspaceAssignRpc.output>;
export type TeamCollabUsageQueryInput = z.infer<typeof teamCollabUsageQueryRpc.input>;
export type TeamCollabUsageQueryOutput = z.infer<typeof teamCollabUsageQueryRpc.output>;
export type TeamCollabUsageExportInput = z.infer<typeof teamCollabUsageExportRpc.input>;
export type TeamCollabUsageExportOutput = z.infer<typeof teamCollabUsageExportRpc.output>;
export type TeamCollabAuditRecordPermissionInput = z.infer<
  typeof teamCollabAuditRecordPermissionRpc.input
>;
export type TeamCollabAuditRecordPermissionOutput = z.infer<
  typeof teamCollabAuditRecordPermissionRpc.output
>;
export type TeamCollabAuditQueryInput = z.infer<typeof teamCollabAuditQueryRpc.input>;
export type TeamCollabAuditQueryOutput = z.infer<typeof teamCollabAuditQueryRpc.output>;
export type TeamCollabAuditExportInput = z.infer<typeof teamCollabAuditExportRpc.input>;
export type TeamCollabAuditExportOutput = z.infer<typeof teamCollabAuditExportRpc.output>;
export type TeamCollabSidebarSnapshotInput = z.infer<typeof teamCollabSidebarSnapshotRpc.input>;
export type TeamCollabSidebarSnapshotOutput = Omit<
  z.infer<typeof teamCollabSidebarSnapshotRpc.output>,
  "members" | "labelColors" | "savedViews" | "memberPrefs"
> & {
  members: TeamMemberProfile[];
  labelColors?: WorkspaceLabelColorEntry[];
  savedViews?: SavedSidebarView[];
  memberPrefs?: MemberSyncedPreferences[];
};
export type TeamCollabSidebarSavedViewsSetInput = z.infer<
  typeof teamCollabSidebarSavedViewsSetRpc.input
>;
export type TeamCollabSidebarSavedViewsSetOutput = z.infer<
  typeof teamCollabSidebarSavedViewsSetRpc.output
>;
export type TeamCollabSidebarMemberPrefsSetInput = z.infer<
  typeof teamCollabSidebarMemberPrefsSetRpc.input
>;
export type TeamCollabSidebarMemberPrefsSetOutput = z.infer<
  typeof teamCollabSidebarMemberPrefsSetRpc.output
>;
export type TeamCollabTriageSnapshotInput = z.infer<typeof teamCollabTriageSnapshotRpc.input>;
export type TeamCollabTriageSnapshotOutput = Omit<
  z.infer<typeof teamCollabTriageSnapshotRpc.output>,
  "counts"
> & {
  counts: TriageCounts;
};
export type TeamCollabTriageMarkReadInput = z.infer<typeof teamCollabTriageMarkReadRpc.input>;
export type TeamCollabTriageMarkReadOutput = z.infer<typeof teamCollabTriageMarkReadRpc.output>;
export type TeamCollabHandoffCreateInput = z.infer<typeof teamCollabHandoffCreateRpc.input>;
export type TeamCollabHandoffCreateOutput = z.infer<typeof teamCollabHandoffCreateRpc.output>;
export type TeamCollabHandoffClaimInput = z.infer<typeof teamCollabHandoffClaimRpc.input>;
export type TeamCollabHandoffClaimOutput = z.infer<typeof teamCollabHandoffClaimRpc.output>;
export type TeamCollabHandoffDetailInput = z.infer<typeof teamCollabHandoffDetailRpc.input>;
export type TeamCollabHandoffDetailOutput = z.infer<typeof teamCollabHandoffDetailRpc.output>;
export type TeamCollabHandoffAnnotateInput = z.infer<typeof teamCollabHandoffAnnotateRpc.input>;
export type TeamCollabHandoffAnnotateOutput = z.infer<typeof teamCollabHandoffAnnotateRpc.output>;
export type TeamCollabHandoffResolveAnnotationInput = z.infer<
  typeof teamCollabHandoffResolveAnnotationRpc.input
>;
export type TeamCollabHandoffResolveAnnotationOutput = z.infer<
  typeof teamCollabHandoffResolveAnnotationRpc.output
>;

export function resolveReaderKey(input?: {
  readerKey?: string | null;
  memberId?: string | null;
  deviceReaderId?: string | null;
}): string {
  const direct = input?.readerKey?.trim();
  if (direct) {
    return direct;
  }
  const memberId = input?.memberId?.trim();
  if (memberId) {
    return `member:${memberId}`;
  }
  const deviceId = input?.deviceReaderId?.trim();
  if (deviceId) {
    return `device:${deviceId}`;
  }
  return "device:anonymous";
}

export const CROSS_HOST_PROTOCOL_VERSION = 1 as const;
export const CROSS_HOST_CHUNK_FRAME_MAGIC = "PCH1" as const;
export const CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES = 2 * 1024 * 1024;
export const CROSS_HOST_DEFAULT_MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;
export const CROSS_HOST_LOCAL_REPO_MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
const MAX_CROSS_HOST_FRAME_HEADER_BYTES = 64 * 1024;

export const CrossHostErrorCodeSchema = z.enum([
  "workspace_not_found",
  "not_git_repository",
  "empty_repository_without_commits",
  "repo_mismatch",
  "already_migrated",
  "running_agents_blocked",
  "active_terminals_blocked",
  "archive_size_exceeded",
  "symlink_rejected",
  "target_path_conflict",
  "source_modified_during_transfer",
  "lfs_unsupported",
  "submodule_dirty_unsupported",
  "unsupported_remote_plugin",
  "transfer_not_found",
  "transfer_failed",
]);
export type CrossHostErrorCode = z.infer<typeof CrossHostErrorCodeSchema>;

export const CrossHostGitFingerprintSchema = z.object({
  normalizedRemoteUrls: z.array(z.string()).default([]),
  rootCommitSha: z.string().min(1),
  headSha: z.string().min(1),
  currentBranch: z.string().nullable().default(null),
  relativeSubdir: z.string().default(""),
  isWorktree: z.boolean().default(false),
});
export type CrossHostGitFingerprint = z.infer<typeof CrossHostGitFingerprintSchema>;

export const CrossHostSourceDigestSchema = z.object({
  sourceHeadSha: z.string().min(1),
  sourceBranch: z.string().nullable().default(null),
  workingTreeDigest: z.string().min(1),
  isDirty: z.boolean().optional(),
  dirtyFileCount: z.number().int().nonnegative().optional(),
  capturedAt: z.string().optional(),
});
export type CrossHostSourceDigest = z.infer<typeof CrossHostSourceDigestSchema>;

export const CrossHostTargetProjectMatchKindSchema = z.enum(["exact", "matched"]);
export type CrossHostTargetProjectMatchKind = z.infer<typeof CrossHostTargetProjectMatchKindSchema>;

export const CrossHostTargetProjectMatchSchema = z.object({
  projectId: z.string().min(1),
  projectName: z.string().min(1),
  rootPath: z.string().min(1),
  matchKind: CrossHostTargetProjectMatchKindSchema,
  matchedRemoteUrls: z.array(z.string()).default([]),
  rootCommitMatched: z.boolean().default(false),
});
export type CrossHostTargetProjectMatch = z.infer<typeof CrossHostTargetProjectMatchSchema>;

export const CrossHostBranchResolutionSchema = z.enum([
  "create",
  "fast_forward",
  "reuse_lineage",
  "suffix",
]);
export type CrossHostBranchResolution = z.infer<typeof CrossHostBranchResolutionSchema>;

export const CrossHostBranchPlanSchema = z.object({
  resolution: CrossHostBranchResolutionSchema,
  requestedBranch: z.string().min(1),
  resolvedBranch: z.string().min(1),
  reusedWorkspaceId: z.string().nullable().default(null),
  reusedWorkspacePath: z.string().nullable().default(null),
  reason: z.string().nullable().default(null),
});
export type CrossHostBranchPlan = z.infer<typeof CrossHostBranchPlanSchema>;

export const CrossHostChunkFrameHeaderSchema = z.object({
  transferId: z.string().min(1),
  exportId: z.string().min(1).optional(),
  chunkIndex: z.number().int().nonnegative(),
  totalChunks: z.number().int().positive().optional(),
  sha256: z.string().min(1),
  expectedArchiveSha256: z.string().min(1).optional(),
  expectedArchiveSizeBytes: z.number().int().nonnegative().optional(),
});
export type CrossHostChunkFrameHeader = z.infer<typeof CrossHostChunkFrameHeaderSchema>;

const frameTextEncoder = new TextEncoder();
const frameTextDecoder = new TextDecoder("utf-8", { fatal: true });

/** Encodes a `PCH1` cross-host chunk frame using pure JS (`TextEncoder` + `DataView`). */
export function encodeCrossHostChunkFrame(
  header: CrossHostChunkFrameHeader,
  chunkBytes: Uint8Array,
): Uint8Array {
  const parsedHeader = CrossHostChunkFrameHeaderSchema.parse(header);
  const headerBytes = frameTextEncoder.encode(JSON.stringify(parsedHeader));
  if (headerBytes.byteLength === 0 || headerBytes.byteLength > MAX_CROSS_HOST_FRAME_HEADER_BYTES) {
    throw new RangeError(
      `Cross-host chunk header size ${headerBytes.byteLength} exceeds bounds (1..${MAX_CROSS_HOST_FRAME_HEADER_BYTES})`,
    );
  }
  const frame = new Uint8Array(8 + headerBytes.byteLength + chunkBytes.byteLength);
  frame[0] = 0x50; // 'P'
  frame[1] = 0x43; // 'C'
  frame[2] = 0x48; // 'H'
  frame[3] = 0x31; // '1'
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  view.setUint32(4, headerBytes.byteLength, false);
  frame.set(headerBytes, 8);
  frame.set(chunkBytes, 8 + headerBytes.byteLength);
  return frame;
}

/** Decodes a `PCH1` cross-host chunk frame into validated header metadata and chunk bytes view. */
export function decodeCrossHostChunkFrame(frame: Uint8Array): {
  header: CrossHostChunkFrameHeader;
  chunkBytes: Uint8Array;
} {
  if (!(frame instanceof Uint8Array) || frame.byteLength < 8) {
    throw new Error("Invalid cross-host chunk frame: expected Uint8Array of at least 8 bytes");
  }
  if (frame[0] !== 0x50 || frame[1] !== 0x43 || frame[2] !== 0x48 || frame[3] !== 0x31) {
    throw new Error("Invalid cross-host chunk frame magic: expected PCH1");
  }
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const headerByteLength = view.getUint32(4, false);
  if (
    headerByteLength === 0 ||
    headerByteLength > MAX_CROSS_HOST_FRAME_HEADER_BYTES ||
    8 + headerByteLength > frame.byteLength
  ) {
    throw new RangeError(`Invalid cross-host chunk frame header length: ${headerByteLength}`);
  }
  const headerJsonText = frameTextDecoder.decode(frame.subarray(8, 8 + headerByteLength));
  const rawHeader: unknown = JSON.parse(headerJsonText);
  const header = CrossHostChunkFrameHeaderSchema.parse(rawHeader);
  const chunkBytes = frame.subarray(8 + headerByteLength);
  return { header, chunkBytes };
}

export const CrossHostJobKindSchema = z.enum(["export", "import", "transfer"]);
export type CrossHostJobKind = z.infer<typeof CrossHostJobKindSchema>;

export const CrossHostJobStatusSchema = z.enum(["queued", "running", "succeeded", "failed"]);
export type CrossHostJobStatus = z.infer<typeof CrossHostJobStatusSchema>;

export const CrossHostTransferStatusSchema = z.enum([
  "pending",
  "importing",
  "succeeded",
  "failed",
]);
export type CrossHostTransferStatus = z.infer<typeof CrossHostTransferStatusSchema>;

export const CrossHostTargetModeSchema = z.enum(["existing_project", "new_project"]);
export type CrossHostTargetMode = z.infer<typeof CrossHostTargetModeSchema>;

export const CrossHostArchiveManifestSchema = z.object({
  exportId: z.string().min(1),
  transferId: z.string().min(1),
  lineageId: LineageIdSchema,
  sourceHostId: z.string().min(1),
  sourceHostLabel: z.string().min(1).optional(),
  sourceWorkspaceId: z.string().min(1),
  sourceWorkspaceTitle: z.string().optional(),
  sourceWorkspaceKind: z.string().optional(),
  fingerprint: CrossHostGitFingerprintSchema,
  sourceDigest: CrossHostSourceDigestSchema,
  fastPath: z.boolean().default(false),
  hasBundle: z.boolean().default(false),
  hasStagedPatch: z.boolean().default(false),
  hasUnstagedPatch: z.boolean().default(false),
  hasUntrackedArchive: z.boolean().default(false),
  untrackedCount: z.number().int().nonnegative().default(0),
  archiveSizeBytes: z.number().int().nonnegative().default(0),
  archiveSha256: z.string().nullable().default(null),
  chunkSizeBytes: z.number().int().positive().default(CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES),
  totalChunks: z.number().int().nonnegative().default(0),
  createdAt: z.string().min(1),
});
export type CrossHostArchiveManifest = z.infer<typeof CrossHostArchiveManifestSchema>;

export const CrossHostAgentTurnSummarySchema = z.object({
  timestamp: z.string(),
  promptPreview: z.string().nullable().default(null),
  resultSummary: z.string().nullable().default(null),
  changedFiles: z.array(z.string()).default([]),
  stopKind: z.string().nullable().default(null),
  toolCallCount: z.number().int().nonnegative().default(0),
  prUrl: z.string().nullable().default(null),
});
export type CrossHostAgentTurnSummary = z.infer<typeof CrossHostAgentTurnSummarySchema>;

export const CrossHostAgentTimelineTailItemSchema = z.object({
  role: z.enum(["user", "assistant", "system"]),
  text: z.string(),
  timestamp: z.string().nullable().optional(),
});
export type CrossHostAgentTimelineTailItem = z.infer<typeof CrossHostAgentTimelineTailItemSchema>;

export const CrossHostAgentHarnessStateSchema = z.object({
  role: z.string().nullable().default(null),
  phase: z.string().nullable().default(null),
  currentTier: z.string().nullable().default(null),
});
export type CrossHostAgentHarnessState = z.infer<typeof CrossHostAgentHarnessStateSchema>;

export const CrossHostAgentCarryoverItemSchema = z.object({
  sourceAgentId: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().nullable().default(null),
  thinkingOptionId: z.string().nullable().default(null),
  modeId: z.string().nullable().default(null),
  title: z.string().nullable().default(null),
  status: z.string().nullable().default(null),
  lastActivityAt: z.string().nullable().default(null),
  parentAgentId: z.string().nullable().default(null),
  labels: z.record(z.string(), z.string()).default({}),
  agentHarness: CrossHostAgentHarnessStateSchema.nullable().default(null),
  recentTurns: z.array(CrossHostAgentTurnSummarySchema).default([]),
  timelineTail: z.array(CrossHostAgentTimelineTailItemSchema).default([]),
});
export type CrossHostAgentCarryoverItem = z.infer<typeof CrossHostAgentCarryoverItemSchema>;

export const CrossHostAgentCarryoverPayloadSchema = z.object({
  primaryAgentId: z.string().nullable().default(null),
  agents: z.array(CrossHostAgentCarryoverItemSchema).default([]),
});
export type CrossHostAgentCarryoverPayload = z.infer<typeof CrossHostAgentCarryoverPayloadSchema>;

export const TEAM_COLLAB_AGENT_CARRYOVER_TIMELINE_KIND = "team-collab-agent-carryover" as const;
export const TEAM_COLLAB_AGENT_CARRYOVER_TIMELINE_VERSION = 1 as const;

export const CrossHostAgentCarryoverTimelineDataSchema = z.object({
  kind: z.literal(TEAM_COLLAB_AGENT_CARRYOVER_TIMELINE_KIND),
  version: z.literal(TEAM_COLLAB_AGENT_CARRYOVER_TIMELINE_VERSION),
  sourceHostId: z.string().min(1),
  sourceHostLabel: z.string().min(1),
  sourceWorkspaceId: z.string().min(1),
  sourceAgentId: z.string().min(1),
  sourceProvider: z.string().min(1),
  sourceModel: z.string().nullable().optional(),
  effectiveProvider: z.string().min(1),
  effectiveModel: z.string().nullable().optional(),
  providerFallbackReason: z.string().nullable().optional(),
  agentHarnessRole: z.string().nullable().optional(),
  agentHarnessPhase: z.string().nullable().optional(),
  agentHarnessTier: z.string().nullable().optional(),
  handoffNote: z.string().nullable().optional(),
  openAnnotationCount: z.number().int().nonnegative().default(0),
  mirrorRelativePath: z.string().default(".paseo/HANDOFF.md"),
  recentTurns: z.array(CrossHostAgentTurnSummarySchema).default([]),
  timelineTail: z.array(CrossHostAgentTimelineTailItemSchema).default([]),
  landedAt: z.string().min(1),
});
export type CrossHostAgentCarryoverTimelineData = z.infer<
  typeof CrossHostAgentCarryoverTimelineDataSchema
>;

export const CrossHostCollaborationPayloadSchema = z.object({
  lineageId: LineageIdSchema,
  sourceHostId: z.string().min(1),
  sourceHostLabel: z.string().min(1).optional(),
  sourceWorkspaceId: z.string().min(1),
  sourceWorkspaceTitle: z.string().optional(),
  note: z.string().nullable().optional(),
  icon: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
  dispatchedBot: WorkspaceDispatchedBotMetadataSchema.nullable().optional(),
  handoffNote: z.string().max(2000).nullable().optional(),
  checklist: z.array(HandoffChecklistItemSchema).default([]),
  actorMemberId: z.string().nullable().optional(),
  actorMemberName: z.string().nullable().optional(),
  actorTeamId: TeamSlugSchema.nullable().optional(),
  targetKind: HandoffTargetKindSchema,
  targetMemberId: z.string().trim().min(1).nullable().optional(),
  targetTeamId: TeamSlugSchema.nullable().optional(),
  events: z.array(HandoffEventSchema).default([]),
  annotations: z.array(HandoffAnnotationSchema).default([]),
  agentCarryover: CrossHostAgentCarryoverPayloadSchema.optional(),
  resultSummary: z.string().max(2000).nullable().optional(),
  changedFiles: z.array(z.string().max(500)).max(200).optional(),
  prUrl: z.string().max(1000).nullable().optional(),
  blockingSummary: z.string().max(1000).nullable().optional(),
  actionKind: HandoffActionKindSchema.optional(),
});
export type CrossHostCollaborationPayload = z.infer<typeof CrossHostCollaborationPayloadSchema>;

export const CROSS_HOST_RESULT_SUMMARY_MAX_CHARS = 2000;
export const CROSS_HOST_CHANGED_FILE_PATH_MAX_CHARS = 500;
export const CROSS_HOST_CHANGED_FILES_MAX_ITEMS = 100;
export const CROSS_HOST_PR_URL_MAX_CHARS = 1000;
export const CROSS_HOST_BLOCKING_SUMMARY_MAX_CHARS = 1000;

function clampSchemaString(raw: string, maxLength: number): string {
  if (raw.length <= maxLength) {
    return raw;
  }
  const sliced = raw.slice(0, maxLength);
  const lastCode = sliced.charCodeAt(sliced.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    return sliced.slice(0, -1);
  }
  return sliced;
}

/** Clamps and deduplicates cross-host collaboration summary fields to match `CrossHostCollaborationPayloadSchema` bounds. */
export function sanitizeCrossHostCollaborationSummaryFields(input: {
  resultSummary?: string | null;
  changedFiles?: readonly string[];
  prUrl?: string | null;
  blockingSummary?: string | null;
}): {
  resultSummary?: string | null;
  changedFiles?: string[];
  prUrl?: string | null;
  blockingSummary?: string | null;
} {
  const out: {
    resultSummary?: string | null;
    changedFiles?: string[];
    prUrl?: string | null;
    blockingSummary?: string | null;
  } = {};

  if (input.resultSummary !== undefined) {
    if (input.resultSummary === null) {
      out.resultSummary = null;
    } else {
      const trimmed = input.resultSummary.trim();
      out.resultSummary = trimmed
        ? clampSchemaString(trimmed, CROSS_HOST_RESULT_SUMMARY_MAX_CHARS)
        : null;
    }
  }

  if (input.changedFiles !== undefined) {
    const deduped = new Set<string>();
    for (const rawFile of input.changedFiles) {
      const trimmed = rawFile.trim();
      if (!trimmed) continue;
      deduped.add(clampSchemaString(trimmed, CROSS_HOST_CHANGED_FILE_PATH_MAX_CHARS));
      if (deduped.size >= CROSS_HOST_CHANGED_FILES_MAX_ITEMS) break;
    }
    out.changedFiles = Array.from(deduped);
  }

  if (input.prUrl !== undefined) {
    if (input.prUrl === null) {
      out.prUrl = null;
    } else {
      const trimmed = input.prUrl.trim();
      out.prUrl = trimmed ? clampSchemaString(trimmed, CROSS_HOST_PR_URL_MAX_CHARS) : null;
    }
  }

  if (input.blockingSummary !== undefined) {
    if (input.blockingSummary === null) {
      out.blockingSummary = null;
    } else {
      const trimmed = input.blockingSummary.trim();
      out.blockingSummary = trimmed
        ? clampSchemaString(trimmed, CROSS_HOST_BLOCKING_SUMMARY_MAX_CHARS)
        : null;
    }
  }

  return out;
}

export const CrossHostImportResultSchema = z.object({
  transferId: z.string().min(1),
  lineageId: LineageIdSchema,
  targetHostId: z.string().min(1),
  targetHostLabel: z.string().min(1),
  targetProjectId: z.string().min(1),
  targetWorkspaceId: z.string().min(1),
  targetWorkspacePath: z.string().nullable().default(null),
  targetBranch: z.string().min(1),
  targetCommitSha: z.string().min(1),
  branchResolution: CrossHostBranchResolutionSchema,
  reusedWorkspace: z.boolean().default(false),
  createdNewProject: z.boolean().default(false),
  mirrorSynced: z.boolean().default(false),
  launchedAgentId: z.string().nullable().default(null),
  launchedAgentIds: z.array(z.string()).optional(),
  reusedAgentIds: z.array(z.string()).optional(),
  launchedAgentProvider: z.string().nullable().optional(),
  launchAgentWarning: z.string().nullable().optional(),
  completedAt: z.string().min(1),
});
export type CrossHostImportResult = z.infer<typeof CrossHostImportResultSchema>;

export const CrossHostTransferResultSchema = z.object({
  transferId: z.string().min(1),
  lineageId: LineageIdSchema,
  sourceWorkspaceId: z.string().min(1),
  targetHostId: z.string().min(1),
  targetHostLabel: z.string().min(1),
  targetWorkspaceId: z.string().min(1),
  targetBranch: z.string().min(1),
  targetCommitSha: z.string().min(1),
  branchResolution: CrossHostBranchResolutionSchema,
  sourceCommitted: z.boolean(),
  sourceArchived: z.boolean().default(false),
  archiveWarnings: z.array(z.string()).optional(),
  migratedTo: MigratedToMetadataSchema.nullable().default(null),
  launchedAgentIds: z.array(z.string()).optional(),
  reusedAgentIds: z.array(z.string()).optional(),
  launchedAgentProvider: z.string().nullable().optional(),
  launchAgentWarning: z.string().nullable().optional(),
  completedAt: z.string().min(1),
});
export type CrossHostTransferResult = z.infer<typeof CrossHostTransferResultSchema>;

function hasValidTargetProjectSelection(val: {
  targetMode: CrossHostTargetMode;
  targetProjectId?: string | null;
  newProjectPath?: string | null;
}): boolean {
  if (val.targetMode === "existing_project") {
    return Boolean(val.targetProjectId && val.targetProjectId.trim().length > 0);
  }
  return Boolean(val.newProjectPath && val.newProjectPath.trim().length > 0);
}

function hasValidHandoffRecipient(val: {
  targetKind: HandoffTargetKind;
  targetMemberId?: string | null;
  targetTeamId?: string | null;
}): boolean {
  if (val.targetKind === "member") {
    return Boolean(val.targetMemberId && val.targetMemberId.trim().length > 0);
  }
  return Boolean(val.targetTeamId && val.targetTeamId.trim().length > 0);
}

export const teamCollabHandoffCrossHostProbeRpc = definePermittedRpc({
  name: "team_collab.handoff.cross_host_probe.request",
  permissions: ["workspace.read"],
  input: z
    .object({
      workspaceId: z.string().trim().min(1).optional(),
    })
    .optional()
    .default({}),
  output: z.object({
    ok: z.boolean().default(true),
    supported: z.boolean().default(true),
    protocolVersion: z.number().int().positive().default(CROSS_HOST_PROTOCOL_VERSION),
    hostId: z.string().optional(),
    hostLabel: z.string().optional(),
    maxArchiveBytes: z.number().int().positive().default(CROSS_HOST_DEFAULT_MAX_ARCHIVE_BYTES),
    maxLocalRepoArchiveBytes: z
      .number()
      .int()
      .positive()
      .default(CROSS_HOST_LOCAL_REPO_MAX_ARCHIVE_BYTES),
    chunkSizeBytes: z.number().int().positive().default(CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES),
    supportsBinaryPayloads: z.boolean().default(true),
    supportsDaemonDirect: z.boolean().optional(),
    connectedHostIds: z.array(z.string()).default([]),
    workspaceId: z.string().nullable().optional(),
    eligible: z.boolean().optional(),
    isMainCheckout: z.boolean().optional(),
    errorCode: CrossHostErrorCodeSchema.nullable().optional(),
    message: z.string().nullable().optional(),
    fingerprint: CrossHostGitFingerprintSchema.nullable().optional(),
    sourceDigest: CrossHostSourceDigestSchema.nullable().optional(),
    lineageId: z.string().nullable().optional(),
    migratedTo: MigratedToMetadataSchema.nullable().optional(),
    workspaceAgents: z
      .array(
        CrossHostAgentCarryoverItemSchema.omit({
          recentTurns: true,
          timelineTail: true,
        }),
      )
      .optional(),
  }),
});

export const teamCollabHandoffCrossHostPreflightRpc = definePermittedRpc({
  name: "team_collab.handoff.cross_host_preflight.request",
  permissions: ["workspace.read"],
  input: z.object({
    sourceFingerprint: CrossHostGitFingerprintSchema,
    lineageId: LineageIdSchema.nullable().optional(),
    targetProjectId: z.string().trim().min(1).nullable().optional(),
    newProjectParentDir: z.string().trim().min(1).nullable().optional(),
    newProjectPath: z.string().trim().min(1).nullable().optional(),
    targetBranch: z.string().trim().min(1).nullable().optional(),
    sourceMemberId: z.string().trim().min(1).nullable().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    errorCode: CrossHostErrorCodeSchema.nullable().default(null),
    message: z.string().nullable().default(null),
    matchedProjects: z.array(CrossHostTargetProjectMatchSchema).default([]),
    recommendedProjectId: z.string().nullable().default(null),
    suggestedNewProjectPath: z.string().nullable().default(null),
    newProjectPathConflict: z.boolean().default(false),
    branchPlan: CrossHostBranchPlanSchema.nullable().default(null),
    targetKnownBranchShas: z.array(z.string()).default([]),
    targetHeadSha: z.string().nullable().default(null),
    targetMembers: z.array(TeamMemberProfileSchema).default([]),
    suggestedTargetMemberId: z.string().nullable().default(null),
    targetTeams: z.array(TeamSlugSchema).default([]),
  }),
});

export const teamCollabHandoffCrossHostExportStartRpc = definePermittedRpc({
  name: "team_collab.handoff.cross_host_export_start.request",
  permissions: ["workspace.write"],
  input: z.object({
    workspaceId: z.string().trim().min(1),
    transferId: z.string().trim().min(1).optional(),
    targetMode: CrossHostTargetModeSchema.optional(),
    targetKnownBranchShas: z.array(z.string()).max(100).optional(),
    targetHeadSha: z.string().trim().min(1).nullable().optional(),
    maxArchiveBytes: z.number().int().positive().optional(),
    chunkSizeBytes: z
      .number()
      .int()
      .positive()
      .max(CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES)
      .default(CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES),
    interruptRunning: z.boolean().default(false),
    carryoverAgents: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    jobId: z.string().nullable().default(null),
    exportId: z.string().nullable().default(null),
    transferId: z.string().nullable().default(null),
    errorCode: CrossHostErrorCodeSchema.nullable().default(null),
    message: z.string().nullable().default(null),
    blockedByRunningAgents: z.array(HandoffBlockedRunningAgentSchema).default([]),
  }),
});

export const CrossHostChunkPullEncodingSchema = z.enum(["binary", "base64"]);
export type CrossHostChunkPullEncoding = z.infer<typeof CrossHostChunkPullEncodingSchema>;

export const teamCollabHandoffCrossHostArchiveChunkPullRpc = definePermittedRpc({
  name: "team_collab.handoff.cross_host_archive_chunk_pull.request",
  permissions: ["workspace.write"],
  input: z.object({
    exportId: z.string().trim().min(1),
    chunkIndex: z.number().int().nonnegative(),
    encoding: CrossHostChunkPullEncodingSchema.default("base64"),
  }),
  output: z.object({
    ok: z.boolean(),
    exportId: z.string(),
    chunkIndex: z.number().int().nonnegative(),
    totalChunks: z.number().int().nonnegative().default(0),
    chunkSizeBytes: z.number().int().nonnegative().default(0),
    chunkSha256: z.string().nullable().default(null),
    chunkBase64: z.string().nullable().default(null),
    errorCode: CrossHostErrorCodeSchema.nullable().default(null),
    message: z.string().nullable().default(null),
  }),
});

export const teamCollabHandoffCrossHostArchiveChunkPullBinRpc = definePermittedRpc({
  name: "team_collab.handoff.cross_host_archive_chunk_pull_bin.request",
  permissions: ["workspace.write"],
  input: z.object({
    exportId: z.string().trim().min(1),
    transferId: z.string().trim().min(1).optional(),
    chunkIndex: z.number().int().nonnegative(),
  }),
  output: z.instanceof(Uint8Array),
});

const CrossHostArchiveChunkStageOutputSchema = z.object({
  ok: z.boolean(),
  transferId: z.string(),
  chunkIndex: z.number().int().nonnegative(),
  receivedChunks: z.number().int().nonnegative().default(0),
  totalChunks: z.number().int().nonnegative().default(0),
  complete: z.boolean().default(false),
  errorCode: CrossHostErrorCodeSchema.nullable().default(null),
  message: z.string().nullable().default(null),
});

export const teamCollabHandoffCrossHostArchiveChunkStageRpc = definePermittedRpc({
  name: "team_collab.handoff.cross_host_archive_chunk_stage.request",
  permissions: ["workspace.write"],
  input: z.object({
    transferId: z.string().trim().min(1),
    chunkIndex: z.number().int().nonnegative(),
    totalChunks: z.number().int().positive(),
    chunkSha256: z.string().trim().min(1),
    chunkBase64: z.string().min(1),
    expectedArchiveSha256: z.string().trim().min(1).optional(),
    expectedArchiveSizeBytes: z.number().int().nonnegative().optional(),
  }),
  output: CrossHostArchiveChunkStageOutputSchema,
});

export const teamCollabHandoffCrossHostArchiveChunkStageBinRpc = definePermittedRpc({
  name: "team_collab.handoff.cross_host_archive_chunk_stage_bin.request",
  permissions: ["workspace.write"],
  input: z.instanceof(Uint8Array),
  output: CrossHostArchiveChunkStageOutputSchema,
});

export const teamCollabHandoffCrossHostImportStartRpc = definePermittedRpc({
  name: "team_collab.handoff.cross_host_import_start.request",
  permissions: ["workspace.write"],
  input: z
    .object({
      transferId: z.string().trim().min(1),
      manifest: CrossHostArchiveManifestSchema,
      targetMode: CrossHostTargetModeSchema,
      targetProjectId: z.string().trim().min(1).nullable().optional(),
      newProjectPath: z.string().trim().min(1).nullable().optional(),
      newProjectName: z.string().trim().min(1).nullable().optional(),
      targetBranch: z.string().trim().min(1).nullable().optional(),
      collaboration: CrossHostCollaborationPayloadSchema,
      carryoverAgents: z.boolean().optional(),
      launchAgentPrompt: z.string().max(4000).nullable().optional(),
    })
    .refine(hasValidTargetProjectSelection, {
      message:
        "targetProjectId is required when targetMode is 'existing_project', and newProjectPath is required when targetMode is 'new_project'",
    }),
  output: z.object({
    ok: z.boolean(),
    jobId: z.string().nullable().default(null),
    transferId: z.string(),
    errorCode: CrossHostErrorCodeSchema.nullable().default(null),
    message: z.string().nullable().default(null),
  }),
});

export const teamCollabHandoffCrossHostJobStatusRpc = definePermittedRpc({
  name: "team_collab.handoff.cross_host_job_status.request",
  permissions: ["workspace.read"],
  input: z.object({
    jobId: z.string().trim().min(1),
  }),
  output: z.object({
    ok: z.boolean().default(true),
    found: z.boolean().default(true),
    jobId: z.string(),
    kind: CrossHostJobKindSchema.nullable().default(null),
    status: CrossHostJobStatusSchema.nullable().default(null),
    phase: z.string().nullable().default(null),
    progress: z.number().min(0).max(1).nullable().default(null),
    transferId: z.string().nullable().default(null),
    exportId: z.string().nullable().default(null),
    manifest: CrossHostArchiveManifestSchema.nullable().default(null),
    agentCarryover: CrossHostAgentCarryoverPayloadSchema.optional(),
    importResult: CrossHostImportResultSchema.nullable().default(null),
    transferResult: CrossHostTransferResultSchema.nullable().default(null),
    errorCode: CrossHostErrorCodeSchema.nullable().default(null),
    message: z.string().nullable().default(null),
    updatedAt: z.string().nullable().default(null),
  }),
});

export const teamCollabHandoffCrossHostStatusRpc = definePermittedRpc({
  name: "team_collab.handoff.cross_host_status.request",
  permissions: ["workspace.read"],
  input: z.object({
    transferId: z.string().trim().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
    found: z.boolean(),
    transferId: z.string(),
    status: CrossHostTransferStatusSchema.nullable().default(null),
    importResult: CrossHostImportResultSchema.nullable().default(null),
    errorCode: CrossHostErrorCodeSchema.nullable().default(null),
    message: z.string().nullable().default(null),
    updatedAt: z.string().nullable().default(null),
  }),
});

export const teamCollabHandoffCrossHostCommitSourceRpc = definePermittedRpc({
  name: "team_collab.handoff.cross_host_commit_source.request",
  permissions: ["workspace.write"],
  input: z.object({
    workspaceId: z.string().trim().min(1),
    transferId: z.string().trim().min(1),
    lineageId: LineageIdSchema,
    expectedSourceDigest: CrossHostSourceDigestSchema,
    targetHostId: z.string().trim().min(1),
    targetHostLabel: z.string().trim().min(1),
    targetWorkspaceId: z.string().trim().min(1),
    targetBranch: z.string().trim().min(1),
    targetCommitSha: z.string().trim().min(1),
    archiveSource: z.boolean().default(false),
    actorMemberId: z.string().trim().min(1).nullable().optional(),
    actorTeamId: TeamSlugSchema.nullable().optional(),
    targetKind: HandoffTargetKindSchema.optional(),
    targetMemberId: z.string().trim().min(1).nullable().optional(),
    targetTeamId: TeamSlugSchema.nullable().optional(),
    note: z.string().max(2000).nullable().optional(),
    actionKind: HandoffActionKindSchema.optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    workspaceId: z.string(),
    transferId: z.string(),
    archived: z.boolean().default(false),
    archiveWarnings: z.array(z.string()).default([]),
    migratedTo: MigratedToMetadataSchema.nullable().default(null),
    event: HandoffEventSchema.nullable().default(null),
    errorCode: CrossHostErrorCodeSchema.nullable().default(null),
    message: z.string().nullable().default(null),
  }),
});

export const teamCollabHandoffCrossHostUnlockRpc = definePermittedRpc({
  name: "team_collab.handoff.cross_host_unlock.request",
  permissions: ["workspace.manage"],
  input: z.object({
    workspaceId: z.string().trim().min(1),
    actorMemberId: z.string().trim().min(1).nullable().optional(),
    deviceReaderId: z.string().trim().min(1).nullable().optional(),
    reason: z.string().max(500).nullable().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    workspaceId: z.string(),
    unlocked: z.boolean(),
    previousMigratedTo: MigratedToMetadataSchema.nullable().default(null),
    errorCode: CrossHostErrorCodeSchema.nullable().default(null),
    message: z.string().nullable().default(null),
  }),
});

export const teamCollabHandoffCrossHostTransferStartRpc = definePermittedRpc({
  name: "team_collab.handoff.cross_host_transfer_start.request",
  permissions: ["workspace.write"],
  input: z
    .object({
      workspaceId: z.string().trim().min(1),
      transferId: z.string().trim().min(1).optional(),
      targetHostId: z.string().trim().min(1),
      targetHostLabel: z.string().trim().min(1).optional(),
      targetMode: CrossHostTargetModeSchema,
      targetProjectId: z.string().trim().min(1).nullable().optional(),
      newProjectPath: z.string().trim().min(1).nullable().optional(),
      newProjectName: z.string().trim().min(1).nullable().optional(),
      targetBranch: z.string().trim().min(1).nullable().optional(),
      targetKind: HandoffTargetKindSchema,
      targetMemberId: z.string().trim().min(1).nullable().optional(),
      targetTeamId: TeamSlugSchema.nullable().optional(),
      note: z.string().max(2000).nullable().optional(),
      checklist: z.array(HandoffChecklistItemSchema).max(50).optional(),
      actionKind: HandoffActionKindSchema.optional(),
      actorMemberId: z.string().trim().min(1).nullable().optional(),
      actorTeamId: TeamSlugSchema.nullable().optional(),
      archiveSource: z.boolean().default(false),
      interruptRunning: z.boolean().default(false),
      carryoverAgents: z.boolean().optional(),
      launchAgentPrompt: z.string().max(4000).nullable().optional(),
    })
    .refine(hasValidTargetProjectSelection, {
      message:
        "targetProjectId is required when targetMode is 'existing_project', and newProjectPath is required when targetMode is 'new_project'",
    })
    .refine(hasValidHandoffRecipient, {
      message:
        "targetMemberId is required when targetKind is 'member', and targetTeamId is required when targetKind is 'team'",
    }),
  output: z.object({
    ok: z.boolean(),
    jobId: z.string().nullable().default(null),
    transferId: z.string(),
    errorCode: CrossHostErrorCodeSchema.nullable().default(null),
    message: z.string().nullable().default(null),
    blockedByRunningAgents: z.array(HandoffBlockedRunningAgentSchema).default([]),
  }),
});

export type TeamCollabHandoffCrossHostProbeInput = z.infer<
  typeof teamCollabHandoffCrossHostProbeRpc.input
>;
export type TeamCollabHandoffCrossHostProbeOutput = z.infer<
  typeof teamCollabHandoffCrossHostProbeRpc.output
>;
export type TeamCollabHandoffCrossHostPreflightInput = z.infer<
  typeof teamCollabHandoffCrossHostPreflightRpc.input
>;
export type TeamCollabHandoffCrossHostPreflightOutput = z.infer<
  typeof teamCollabHandoffCrossHostPreflightRpc.output
>;
export type TeamCollabHandoffCrossHostExportStartInput = z.infer<
  typeof teamCollabHandoffCrossHostExportStartRpc.input
>;
export type TeamCollabHandoffCrossHostExportStartOutput = z.infer<
  typeof teamCollabHandoffCrossHostExportStartRpc.output
>;
export type TeamCollabHandoffCrossHostArchiveChunkPullInput = z.infer<
  typeof teamCollabHandoffCrossHostArchiveChunkPullRpc.input
>;
export type TeamCollabHandoffCrossHostArchiveChunkPullOutput = z.infer<
  typeof teamCollabHandoffCrossHostArchiveChunkPullRpc.output
>;
export type TeamCollabHandoffCrossHostArchiveChunkPullBinInput = z.infer<
  typeof teamCollabHandoffCrossHostArchiveChunkPullBinRpc.input
>;
export type TeamCollabHandoffCrossHostArchiveChunkStageInput = z.infer<
  typeof teamCollabHandoffCrossHostArchiveChunkStageRpc.input
>;
export type TeamCollabHandoffCrossHostArchiveChunkStageOutput = z.infer<
  typeof teamCollabHandoffCrossHostArchiveChunkStageRpc.output
>;
export type TeamCollabHandoffCrossHostImportStartInput = z.infer<
  typeof teamCollabHandoffCrossHostImportStartRpc.input
>;
export type TeamCollabHandoffCrossHostImportStartOutput = z.infer<
  typeof teamCollabHandoffCrossHostImportStartRpc.output
>;
export type TeamCollabHandoffCrossHostJobStatusInput = z.infer<
  typeof teamCollabHandoffCrossHostJobStatusRpc.input
>;
export type TeamCollabHandoffCrossHostJobStatusOutput = z.infer<
  typeof teamCollabHandoffCrossHostJobStatusRpc.output
>;
export type TeamCollabHandoffCrossHostStatusInput = z.infer<
  typeof teamCollabHandoffCrossHostStatusRpc.input
>;
export type TeamCollabHandoffCrossHostStatusOutput = z.infer<
  typeof teamCollabHandoffCrossHostStatusRpc.output
>;
export type TeamCollabHandoffCrossHostCommitSourceInput = z.infer<
  typeof teamCollabHandoffCrossHostCommitSourceRpc.input
>;
export type TeamCollabHandoffCrossHostCommitSourceOutput = z.infer<
  typeof teamCollabHandoffCrossHostCommitSourceRpc.output
>;
export type TeamCollabHandoffCrossHostUnlockInput = z.infer<
  typeof teamCollabHandoffCrossHostUnlockRpc.input
>;
export type TeamCollabHandoffCrossHostUnlockOutput = z.infer<
  typeof teamCollabHandoffCrossHostUnlockRpc.output
>;
export type TeamCollabHandoffCrossHostTransferStartInput = z.infer<
  typeof teamCollabHandoffCrossHostTransferStartRpc.input
>;
export type TeamCollabHandoffCrossHostTransferStartOutput = z.infer<
  typeof teamCollabHandoffCrossHostTransferStartRpc.output
>;

export const teamCollabSoundEventsSubscription = definePermittedSubscription({
  name: "team_collab.sound.events.subscribe",
  permissions: ["workspace.read"],
  input: z.object({}),
  event: SoundAlertEventSchema,
});
export type TeamCollabSoundEventsSubscriptionEvent = z.infer<
  typeof teamCollabSoundEventsSubscription.event
>;

export const NamingDaemonProviderEntrySchema = z.object({
  provider: z.string(),
  model: z.string().nullable().default(null),
  thinkingOptionId: z.string().nullable().default(null),
});
export type NamingDaemonProviderEntry = z.infer<typeof NamingDaemonProviderEntrySchema>;

export const NamingAvailableModelOptionSchema = z.object({
  provider: z.string(),
  providerLabel: z.string(),
  model: z.string(),
  modelLabel: z.string(),
});
export type NamingAvailableModelOption = z.infer<typeof NamingAvailableModelOptionSchema>;

export const NamingProjectEntrySchema = z.object({
  id: z.string(),
  displayName: z.string(),
  rootPath: z.string(),
});
export type NamingProjectEntry = z.infer<typeof NamingProjectEntrySchema>;

export const teamCollabNamingStatusRpc = definePermittedRpc({
  name: "team_collab.naming.status.request",
  permissions: ["workspace.read"],
  input: z.object({}).optional().default({}),
  output: z.object({
    agentRenameChannel: NamingDeliveryChannelSchema,
    cliAvailable: z.boolean(),
    cliPathPreview: z.string().nullable().default(null),
    sdkSupportsAgentTitle: z.boolean(),
    daemonProviders: z.array(NamingDaemonProviderEntrySchema).default([]),
    availableModels: z.array(NamingAvailableModelOptionSchema).default([]),
    projects: z.array(NamingProjectEntrySchema).default([]),
  }),
});
export type TeamCollabNamingStatusOutput = z.infer<typeof teamCollabNamingStatusRpc.output>;

export const teamCollabNamingPreviewRpc = definePermittedRpc({
  name: "team_collab.naming.preview.request",
  permissions: ["workspace.read"],
  input: z.object({
    target: NamingTargetKindSchema,
    prompt: z.string().max(4000).default(""),
    settingsDraft: HostNamingSettingsSchema.optional(),
    projectId: z.string().nullable().optional(),
    projectName: z.string().nullable().optional(),
    rootPath: z.string().nullable().optional(),
    branch: z.string().nullable().optional(),
    issueText: z.string().nullable().optional(),
    ownerId: z.string().nullable().optional(),
    ownerName: z.string().nullable().optional(),
    teamId: z.string().nullable().optional(),
    role: z.string().nullable().optional(),
  }),
  output: z.object({
    title: z.string(),
    slots: SemanticNamingSlotsValueSchema.default({}),
    sourceKind: NamingSourceKindSchema,
    usedLlm: z.boolean(),
    modelUsed: z.string().nullable().default(null),
    durationMs: z.number().int().nonnegative(),
    degradedReason: z.string().nullable().default(null),
  }),
});
export type TeamCollabNamingPreviewInput = z.infer<typeof teamCollabNamingPreviewRpc.input>;
export type TeamCollabNamingPreviewOutput = z.infer<typeof teamCollabNamingPreviewRpc.output>;

export const teamCollabNamingApplyWorkspaceRpc = definePermittedRpc({
  name: "team_collab.naming.apply_workspace.request",
  permissions: ["workspace.write"],
  input: z.object({
    workspaceId: z.string().min(1),
    prompt: z.string().max(4000).nullable().optional(),
    forceOverwriteLocked: z.boolean().default(true),
    unlock: z.boolean().default(true),
    actorMemberId: z.string().trim().min(1).nullable().optional(),
  }),
  output: z.object({
    workspaceId: z.string(),
    applied: z.boolean(),
    skippedReason: z.string().nullable().default(null),
    title: z.string().nullable().default(null),
    naming: EntityNamingMetadataSchema.nullable().default(null),
  }),
});
export type TeamCollabNamingApplyWorkspaceInput = z.infer<
  typeof teamCollabNamingApplyWorkspaceRpc.input
>;
export type TeamCollabNamingApplyWorkspaceOutput = z.infer<
  typeof teamCollabNamingApplyWorkspaceRpc.output
>;

export const teamCollabNamingApplyAgentRpc = definePermittedRpc({
  name: "team_collab.naming.apply_agent.request",
  permissions: ["workspace.write"],
  input: z.object({
    agentId: z.string().min(1),
    prompt: z.string().max(4000).nullable().optional(),
    forceOverwriteLocked: z.boolean().default(true),
    unlock: z.boolean().default(true),
    actorMemberId: z.string().trim().min(1).nullable().optional(),
  }),
  output: z.object({
    agentId: z.string(),
    applied: z.boolean(),
    skippedReason: z.string().nullable().default(null),
    title: z.string().nullable().default(null),
    delivery: NamingDeliveryChannelSchema.nullable().default(null),
    naming: EntityNamingMetadataSchema.nullable().default(null),
  }),
});
export type TeamCollabNamingApplyAgentInput = z.infer<typeof teamCollabNamingApplyAgentRpc.input>;
export type TeamCollabNamingApplyAgentOutput = z.infer<typeof teamCollabNamingApplyAgentRpc.output>;

export const teamCollabNamingLockWorkspaceRpc = definePermittedRpc({
  name: "team_collab.naming.lock_workspace.request",
  permissions: ["workspace.write"],
  input: z.object({
    workspaceId: z.string().min(1),
    locked: z.boolean(),
    title: z.string().nullable().optional(),
    reason: NamingLockedReasonSchema.optional().default("manual_rename"),
  }),
  output: z.object({
    workspaceId: z.string(),
    locked: z.boolean(),
    naming: EntityNamingMetadataSchema.nullable().default(null),
  }),
});
export type TeamCollabNamingLockWorkspaceInput = z.infer<
  typeof teamCollabNamingLockWorkspaceRpc.input
>;
export type TeamCollabNamingLockWorkspaceOutput = z.infer<
  typeof teamCollabNamingLockWorkspaceRpc.output
>;

export const BatchNamingWorkspaceStatusSchema = z.enum([
  "named",
  "degraded",
  "skipped_locked",
  "skipped_empty",
  "failed",
]);
export type BatchNamingWorkspaceStatus = z.infer<typeof BatchNamingWorkspaceStatusSchema>;

export const teamCollabNamingBatchWorkspacesRpc = definePermittedRpc({
  name: "team_collab.naming.batch_workspaces.request",
  permissions: ["workspace.write"],
  input: z.object({
    workspaceIds: z.array(z.string().min(1)).min(1).max(200),
    forceOverwriteLocked: z.boolean().default(false),
    actorMemberId: z.string().trim().min(1).nullable().optional(),
  }),
  output: z.object({
    total: z.number().int().nonnegative(),
    succeededCount: z.number().int().nonnegative(),
    degradedCount: z.number().int().nonnegative(),
    skippedLockedCount: z.number().int().nonnegative(),
    skippedEmptyCount: z.number().int().nonnegative().default(0),
    failedCount: z.number().int().nonnegative(),
    results: z.array(
      z.object({
        workspaceId: z.string(),
        status: BatchNamingWorkspaceStatusSchema,
        title: z.string().nullable().default(null),
        error: z.string().nullable().default(null),
      }),
    ),
  }),
});
export type TeamCollabNamingBatchWorkspacesInput = z.infer<
  typeof teamCollabNamingBatchWorkspacesRpc.input
>;
export type TeamCollabNamingBatchWorkspacesOutput = z.infer<
  typeof teamCollabNamingBatchWorkspacesRpc.output
>;

export const teamCollabModelPricingLookupRpc = definePermittedRpc({
  name: "team_collab.model_pricing.lookup.request",
  permissions: ["daemon.read", "workspace.read"],
  input: z
    .object({
      query: z.string().max(128).optional().default(""),
      provider: z.string().max(64).optional(),
      model: z.string().max(128).optional(),
      limit: z.number().int().min(1).max(100).optional().default(30),
    })
    .optional()
    .default({ query: "", limit: 30 }),
  output: z.object({
    enabled: z.boolean(),
    endpointUrl: z.string(),
    lastFetchedAt: z.string().nullable().default(null),
    totalModels: z.number().int().nonnegative(),
    stale: z.boolean(),
    lastError: z.string().nullable().default(null),
    matches: z.array(ModelPriceEntrySchema),
    resolved: z
      .object({
        entry: ModelPriceEntrySchema,
        source: z.enum(["override", "models_dev"]),
        matchKind: z.enum(["override", "exact_provider_model", "exact_model", "normalized_model"]),
      })
      .nullable()
      .default(null),
  }),
});
export type TeamCollabModelPricingLookupInput = z.infer<
  typeof teamCollabModelPricingLookupRpc.input
>;
export type TeamCollabModelPricingLookupOutput = z.infer<
  typeof teamCollabModelPricingLookupRpc.output
>;

export const teamCollabModelPricingRefreshRpc = definePermittedRpc({
  name: "team_collab.model_pricing.refresh.request",
  permissions: ["daemon.manage"],
  input: z.object({}).optional().default({}),
  output: z.object({
    ok: z.boolean(),
    totalModels: z.number().int().nonnegative(),
    lastFetchedAt: z.string().nullable().default(null),
    error: z.string().nullable().default(null),
  }),
});
export type TeamCollabModelPricingRefreshOutput = z.infer<
  typeof teamCollabModelPricingRefreshRpc.output
>;

export const teamCollabUsageBackfillCostRpc = definePermittedRpc({
  name: "team_collab.usage.backfill_cost.request",
  permissions: ["daemon.manage"],
  input: z
    .object({
      dryRun: z.boolean().optional().default(false),
    })
    .optional()
    .default({ dryRun: false }),
  output: z.object({
    scannedTurns: z.number().int().nonnegative(),
    matchedTurns: z.number().int().nonnegative(),
    updatedTurns: z.number().int().nonnegative(),
    totalAddedCostUsd: z.number().nonnegative(),
  }),
});
export type TeamCollabUsageBackfillCostOutput = z.infer<
  typeof teamCollabUsageBackfillCostRpc.output
>;

export const ModelRoutingInspectProviderModelOptionSchema = z.object({
  id: z.string(),
  label: z.string().optional(),
  description: z.string().optional(),
  isDefault: z.boolean().optional(),
  legacy: z.boolean().optional(),
  isSelectable: z.boolean().optional(),
  defaultThinkingOptionId: z.string().nullable().optional(),
  thinkingOptions: z
    .array(
      z.object({
        id: z.string(),
        label: z.string(),
        description: z.string().optional(),
        isDefault: z.boolean().optional(),
      }),
    )
    .optional(),
});

export const ModelRoutingInspectProviderEntrySchema = z.object({
  provider: z.string(),
  models: z.array(z.string()),
  available: z.boolean(),
  label: z.string().optional(),
  description: z.string().optional(),
  error: z.string().optional(),
  shownModels: z.array(z.string()).optional(),
  modelOptions: z.array(ModelRoutingInspectProviderModelOptionSchema).optional(),
});

export const ModelRoutingDiscoveredModelSchema = z.object({
  spec: z.string(),
  provider: z.string(),
  modelId: z.string(),
  label: z.string(),
  available: z.boolean(),
  legacy: z.boolean(),
  isDefault: z.boolean(),
  shownRank: z.number().int().nullable(),
  hasThinking: z.boolean(),
  thinkingOptionCount: z.number().int().nonnegative(),
  defaultThinkingOptionId: z.string().optional(),
  family: z.string(),
  caps: RoutingModelCapabilitiesSchema,
  blendedPriceUsd: z.number().nullable(),
  inputPerMillionUsd: z.number().nullable(),
  outputPerMillionUsd: z.number().nullable(),
  contextWindow: z.number().int().nullable(),
  pricingSource: z.enum(["models_dev", "override"]).nullable(),
  recommendedTiers: z.array(RoutingTierSchema),
});

export const ModelRoutingCircuitStateSchema = z.object({
  providerKey: z.string(),
  consecutiveFailures: z.number().int().nonnegative(),
  openUntilMs: z.number().nullable(),
  open: z.boolean(),
  halfOpen: z.boolean(),
  lastFailureKind: z.enum(["quota", "availability", "timeout"]).nullable(),
  lastFailureAtMs: z.number().nullable(),
  lastError: z.string().nullable(),
});

export const ModelRoutingPricingStatusSchema = z.object({
  enabled: z.boolean(),
  lastFetchedAt: z.string().nullable().default(null),
  totalModels: z.number().int().nonnegative(),
  stale: z.boolean(),
  lastError: z.string().nullable().default(null),
});

export const RoutingQualityStatusSchema = z.enum(["healthy", "degraded", "insufficient_data"]);
export type RoutingQualityStatus = z.infer<typeof RoutingQualityStatusSchema>;

export const RoutingQualityWindowSchema = z.enum(["24h", "7d"]);
export type RoutingQualityWindow = z.infer<typeof RoutingQualityWindowSchema>;

export const RoutingQualityDimensionSchema = z.enum(["model", "recipe"]);
export type RoutingQualityDimension = z.infer<typeof RoutingQualityDimensionSchema>;

export const RoutingQualityMetricEntrySchema = z.object({
  dimension: RoutingQualityDimensionSchema,
  key: z.string(),
  provider: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  recipeId: z.string().nullable().optional(),
  recipeVersion: z.string().nullable().optional(),
  status: RoutingQualityStatusSchema,
  sampleCount: z.number().int().nonnegative(),
  minSamples: z.number().int().positive(),
  silentAbnormalCount: z.number().int().nonnegative(),
  silentAbnormalRate: z.number().min(0).max(1),
  reworkFailureCount: z.number().int().nonnegative(),
  reworkFailureRate: z.number().min(0).max(1),
  combinedAbnormalCount: z.number().int().nonnegative(),
  combinedAbnormalRate: z.number().min(0).max(1),
  avgToolDurationMs: z.number().nullable(),
  avgTurnDurationMs: z.number().nullable(),
  avgToolCallCount: z.number().nullable(),
  reasons: z.array(z.string()),
});
export type RoutingQualityMetricEntry = z.infer<typeof RoutingQualityMetricEntrySchema>;

export const RoutingQualitySignalSnapshotSchema = z.object({
  generatedAt: z.string(),
  window: RoutingQualityWindowSchema,
  sinceIso: z.string(),
  minSamples: z.number().int().positive(),
  totalDispatches: z.number().int().nonnegative(),
  joinedDispatches: z.number().int().nonnegative(),
  models: z.array(RoutingQualityMetricEntrySchema),
  recipes: z.array(RoutingQualityMetricEntrySchema),
  degradedCount: z.number().int().nonnegative(),
});
export type RoutingQualitySignalSnapshot = z.infer<typeof RoutingQualitySignalSnapshotSchema>;

export const RoutingQualityHealthSummarySchema = z.object({
  window24h: RoutingQualitySignalSnapshotSchema,
  window7d: RoutingQualitySignalSnapshotSchema,
});
export type RoutingQualityHealthSummary = z.infer<typeof RoutingQualityHealthSummarySchema>;

export const teamCollabModelRoutingPoolInspectRpc = definePermittedRpc({
  name: "team_collab.model_routing.pool.inspect.request",
  permissions: ["daemon.read"],
  input: z
    .object({
      refresh: z.boolean().optional().default(false),
    })
    .optional()
    .default({ refresh: false }),
  output: z.object({
    fetchedAt: z.string(),
    pricingStatus: ModelRoutingPricingStatusSchema,
    providers: z.array(ModelRoutingInspectProviderEntrySchema),
    discoveredModels: z.array(ModelRoutingDiscoveredModelSchema),
    recommendedCatalog: z.record(z.string(), RoutingCatalogEntrySchema),
    recommendedTierModels: RoutingTierModelsSchema,
    concurrencyByProvider: z.record(z.string(), z.number().int().nonnegative()),
    concurrencyByModel: z.record(z.string(), z.number().int().nonnegative()),
    circuitStates: z.array(ModelRoutingCircuitStateSchema),
    qualityHealth: RoutingQualityHealthSummarySchema.optional(),
  }),
});
export type TeamCollabModelRoutingPoolInspectInput = z.infer<
  typeof teamCollabModelRoutingPoolInspectRpc.input
>;
export type TeamCollabModelRoutingPoolInspectOutput = z.infer<
  typeof teamCollabModelRoutingPoolInspectRpc.output
>;

export const teamCollabModelRoutingPreviewRpc = definePermittedRpc({
  name: "team_collab.model_routing.preview.request",
  permissions: ["daemon.read"],
  input: z.object({
    draftSettings: HostModelRoutingSettingsSchema.optional(),
    presetId: z.string().trim().min(1).max(64),
    scenario: z.string().trim().min(1).max(64).optional(),
    recipeId: z.string().trim().min(1).max(160).optional(),
    tags: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
    risk: RoutingRiskLevelSchema.optional(),
    triggerSource: RoutingTriggerSourceSchema.optional(),
    producerProvider: z.string().trim().min(1).max(160).optional(),
    producerFamily: z.string().trim().min(1).max(64).optional(),
    requiredCaps: z.array(RoutingCapabilityRequirementSchema).max(8).optional(),
    botId: z.string().trim().min(1).max(128).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    decision: AgentRoutingMetadataSchema.optional(),
    summary: z.string().optional(),
    failureReason: z
      .enum([
        "bot_not_found",
        "heterogeneous_unavailable",
        "invalid_lazy_tool_config",
        "capability_unavailable",
        "readonly_unsupported",
        "circuit_open",
        "mode_blocked",
      ])
      .optional(),
    failureMessage: z.string().optional(),
    loadBalanceMode: RoutingLoadBalanceModeSchema,
    trace: z.array(RoutingCandidateTraceEntrySchema),
  }),
});
export type TeamCollabModelRoutingPreviewInput = z.infer<
  typeof teamCollabModelRoutingPreviewRpc.input
>;
export type TeamCollabModelRoutingPreviewOutput = z.infer<
  typeof teamCollabModelRoutingPreviewRpc.output
>;

export const RemoteDispatchAuthzSourceSchema = z.enum([
  "roster_member",
  "roster_team",
  "hub_shared_group",
]);

export const teamCollabDispatchRemoteAuthzProbeRpc = definePermittedRpc({
  name: REMOTE_DISPATCH_AUTHZ_PROBE_RPC,
  permissions: ["workspace.read"],
  input: z.object({
    action: z.enum(["create", "send"]),
    workspaceId: z.string().trim().min(1).max(256).optional(),
    agentId: z.string().trim().min(1).max(256).optional(),
    originServerId: z.string().trim().min(1).max(128),
    originMemberId: z.string().trim().min(1).max(128),
    originTeamSlug: z.string().trim().min(1).max(128).nullable().optional(),
    originSharedGroupId: z.number().int().positive().nullable().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    authorized: z.boolean(),
    authzSource: RemoteDispatchAuthzSourceSchema.nullable(),
    errorCode: z.string().nullable().optional(),
    message: z.string().nullable().optional(),
    workspaceId: z.string().nullable().optional(),
    projectCandidates: z.array(z.string()).default([]),
    isManagedBot: z.boolean().default(false),
    workspaceOwnerId: z.string().nullable().optional(),
    remoteSharedGroupId: z.number().int().positive().nullable().optional(),
  }),
});
export type TeamCollabDispatchRemoteAuthzProbeInput = z.infer<
  typeof teamCollabDispatchRemoteAuthzProbeRpc.input
>;
export type TeamCollabDispatchRemoteAuthzProbeOutput = z.infer<
  typeof teamCollabDispatchRemoteAuthzProbeRpc.output
>;

export * from "./model-routing.js";
export * from "./bots.js";
export * from "./remote-dispatch-guard.js";
export * from "./evolution-preflight.js";
export * from "./bot-tasks.js";
export * from "./decision-proxy.js";
export * from "./bot-graph-model.js";
export * from "./web-surface-url.js";
export * from "./bot-contracts.js";
export * from "./progress-report.js";
export * from "./member-prefs.js";

export {
  ModelPriceEntrySchema,
  ModelPriceOverrideSchema,
  TriagePermissionActionSchema,
  TriagePermissionKindSchema,
  TriagePermissionSummarySchema,
  type ModelPriceEntry,
  type ModelPriceOverride,
  type TriagePermissionAction,
  type TriagePermissionKind,
  type TriagePermissionSummary,
};
