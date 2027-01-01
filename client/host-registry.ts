import { useSyncExternalStore } from "react";
import {
  getSharedNavHistory,
  isNavHistorySuppressed,
  resetSharedNavHistoryForTests,
  withNavHistorySuppression,
  type NavHistoryEntry,
  type NavHistoryEntryInput,
} from "./sidebar-history.js";

// Keep canonical screen ID literals local so host-registry stays free of client/messages.ts
// (@getpaseo/plugin/client defineTranslations) side effects in lightweight Node tests.
const NAV_BOT_GRAPH_SCREEN_ID = "team-collab-bot-graph" as const;
const NAV_BOT_LEARNING_SCREEN_ID = "team-collab-bot-learning" as const;
const NAV_BOT_TASKS_SCREEN_ID = "team-collab-bot-tasks" as const;
const NAV_USAGE_SCREEN_ID = "team-usage" as const;
import type {
  ClientNotificationFilter,
  ClientNotificationFilterResponse,
  HostNamingSettings,
  HostSoundAlertSettings,
  MemberSyncedPreferences,
  SavedSidebarView,
  TeamCollabAgentBotsGetInput,
  TeamCollabAgentBotsGetOutput,
  TeamCollabAgentBotsSetInput,
  TeamCollabAgentBotsSetOutput,
  TeamCollabAuditExportInput,
  TeamCollabAuditExportOutput,
  TeamCollabAuditQueryInput,
  TeamCollabAuditQueryOutput,
  TeamCollabAuditRecordPermissionInput,
  TeamCollabAuditRecordPermissionOutput,
  TeamCollabBotsAvatarUploadInput,
  TeamCollabBotsAvatarUploadOutput,
  TeamCollabBotsBrainReadInput,
  TeamCollabBotsBrainReadOutput,
  TeamCollabBotsBrainSaveInput,
  TeamCollabBotsBrainSaveOutput,
  TeamCollabBotsCreateInput,
  TeamCollabBotsCreateOutput,
  TeamCollabBotsDelegationCancelInput,
  TeamCollabBotsDelegationCancelOutput,
  TeamCollabBotsDelegationFetchInput,
  TeamCollabBotsDelegationFetchOutput,
  TeamCollabBotsDelegationNudgeInput,
  TeamCollabBotsDelegationNudgeOutput,
  TeamCollabBotsDeleteInput,
  TeamCollabBotsDeleteOutput,
  TeamCollabBotsEnsurePrimaryInput,
  TeamCollabBotsEnsurePrimaryOutput,
  TeamCollabBotsEvolutionBatchAcceptInput,
  TeamCollabBotsEvolutionBatchAcceptOutput,
  TeamCollabBotsEvolutionBatchDecideInput,
  TeamCollabBotsEvolutionBatchDecideOutput,
  TeamCollabBotsEvolutionListHistoryInput,
  TeamCollabBotsEvolutionListHistoryOutput,
  TeamCollabBotsEvolutionListPendingInput,
  TeamCollabBotsEvolutionListPendingOutput,
  TeamCollabBotsEvolutionResolveInput,
  TeamCollabBotsEvolutionResolveOutput,
  TeamCollabBotsEvolutionRollbackInput,
  TeamCollabBotsEvolutionRollbackOutput,
  TeamCollabBotsHubBlueprintApplyInput,
  TeamCollabBotsHubBlueprintApplyOutput,
  TeamCollabBotsHubBlueprintPreviewInput,
  TeamCollabBotsHubBlueprintPreviewOutput,
  TeamCollabBotsHubDetachInput,
  TeamCollabBotsHubDetachOutput,
  TeamCollabBotsHubPromoteSkillInput,
  TeamCollabBotsHubPromoteSkillOutput,
  BotEvolutionTarget,
  TeamCollabBotsGetInput,
  TeamCollabBotsGetOutput,
  TeamCollabBotsGuardrailResetInput,
  TeamCollabBotsGuardrailResetOutput,
  TeamCollabBotsInboxInput,
  TeamCollabBotsInboxOutput,
  BotGraphViewMode,
  BotTaskListDirection,
  BotWorkbenchInspectorTab,
  TeamCollabBotsKnowledgeDeleteInput,
  TeamCollabBotsKnowledgeDeleteOutput,
  TeamCollabBotsKnowledgeMoveInput,
  TeamCollabBotsKnowledgeMoveOutput,
  TeamCollabBotsKnowledgeReadInput,
  TeamCollabBotsKnowledgeReadOutput,
  TeamCollabBotsKnowledgeSaveInput,
  TeamCollabBotsKnowledgeSaveOutput,
  BotRuntimeSummary,
  TeamCollabBotsListInput,
  TeamCollabBotsListOutput,
  TeamCollabBotsMarkReadInput,
  TeamCollabBotsMarkReadOutput,
  TeamCollabBotsMemoryDeleteInput,
  TeamCollabBotsMemoryDeleteOutput,
  TeamCollabBotsMemoryFoldInput,
  TeamCollabBotsMemoryFoldOutput,
  TeamCollabBotsMemorySearchInput,
  TeamCollabBotsMemorySearchOutput,
  TeamCollabBotsProfileGetInput,
  TeamCollabBotsProfileGetOutput,
  TeamCollabBotsProfileSaveInput,
  TeamCollabBotsProfileSaveOutput,
  TeamCollabBotsProgressReportReadInput,
  TeamCollabBotsProgressReportReadOutput,
  TeamCollabBotsSendInput,
  TeamCollabBotsSendOutput,
  TeamCollabBotsSkillDeleteInput,
  TeamCollabBotsSkillDeleteOutput,
  TeamCollabBotsSkillFileDeleteInput,
  TeamCollabBotsSkillFileDeleteOutput,
  TeamCollabBotsSkillFileReadInput,
  TeamCollabBotsSkillFileReadOutput,
  TeamCollabBotsSkillFileSaveInput,
  TeamCollabBotsSkillFileSaveOutput,
  TeamCollabBotsSkillSaveInput,
  TeamCollabBotsSkillSaveOutput,
  TeamCollabBotsBuiltinSkillsInstallInput,
  TeamCollabBotsBuiltinSkillsInstallOutput,
  TeamCollabBotsBuiltinSkillsStatusInput,
  TeamCollabBotsBuiltinSkillsStatusOutput,
  TeamCollabBotsThreadCreateInput,
  TeamCollabBotsThreadCreateOutput,
  TeamCollabBotsThreadsBatchArchiveInput,
  TeamCollabBotsThreadsBatchArchiveOutput,
  TeamCollabBotsThreadUpdateInput,
  TeamCollabBotsThreadUpdateOutput,
  TeamCollabBotsScheduleRerunInput,
  TeamCollabBotsScheduleRerunOutput,
  TeamCollabBotsScheduleToggleInput,
  TeamCollabBotsScheduleToggleOutput,
  TeamCollabWorkspacesAgentCancelInput,
  TeamCollabWorkspacesAgentCancelOutput,
  TeamCollabBotsTriggerRunInput,
  TeamCollabBotsTriggerRunOutput,
  TeamCollabBotsDecisionConfirmInput,
  TeamCollabBotsDecisionConfirmOutput,
  TeamCollabBotsDecisionOverrideInput,
  TeamCollabBotsDecisionOverrideOutput,
  TeamCollabBotsTaskCreateInput,
  TeamCollabBotsTaskCreateOutput,
  TeamCollabBotsTaskDecisionsListInput,
  TeamCollabBotsTaskDecisionsListOutput,
  TeamCollabBotsTaskDispatchInput,
  TeamCollabBotsTaskDispatchOutput,
  TeamCollabBotsTaskGetInput,
  TeamCollabBotsTaskGetOutput,
  TeamCollabBotsTaskLinkInput,
  TeamCollabBotsTaskLinkOutput,
  TeamCollabBotsTasksListInput,
  TeamCollabBotsTasksListOutput,
  TeamCollabBotsTaskFlowInput,
  TeamCollabBotsTaskFlowOutput,
  TeamCollabBotsTaskUpdateInput,
  TeamCollabBotsTaskUpdateOutput,
  TeamCollabBotsTopologyInput,
  TeamCollabBotsTopologyOutput,
  TeamCollabBotsThreadReplyAndDispatchInput,
  TeamCollabBotsThreadReplyAndDispatchOutput,
  TeamCollabBotsTaskActionInput,
  TeamCollabBotsTaskActionOutput,
  TeamCollabBotsDirectDelegateInput,
  TeamCollabBotsDirectDelegateOutput,
  TeamCollabBotsUpdateInput,
  TeamCollabBotsUpdateOutput,
  TeamCollabBotsWebhookTestInput,
  TeamCollabBotsWebhookTestOutput,
  TeamCollabHandoffAnnotateInput,
  TeamCollabHandoffAnnotateOutput,
  TeamCollabHandoffClaimInput,
  TeamCollabHandoffClaimOutput,
  TeamCollabHandoffCreateInput,
  TeamCollabHandoffCreateOutput,
  TeamCollabHandoffCrossHostArchiveChunkPullBinInput,
  TeamCollabHandoffCrossHostArchiveChunkPullInput,
  TeamCollabHandoffCrossHostArchiveChunkPullOutput,
  TeamCollabHandoffCrossHostArchiveChunkStageInput,
  TeamCollabHandoffCrossHostArchiveChunkStageOutput,
  TeamCollabHandoffCrossHostCommitSourceInput,
  TeamCollabHandoffCrossHostCommitSourceOutput,
  TeamCollabHandoffCrossHostExportStartInput,
  TeamCollabHandoffCrossHostExportStartOutput,
  TeamCollabHandoffCrossHostImportStartInput,
  TeamCollabHandoffCrossHostImportStartOutput,
  TeamCollabHandoffCrossHostJobStatusInput,
  TeamCollabHandoffCrossHostJobStatusOutput,
  TeamCollabHandoffCrossHostPreflightInput,
  TeamCollabHandoffCrossHostPreflightOutput,
  TeamCollabHandoffCrossHostProbeInput,
  TeamCollabHandoffCrossHostProbeOutput,
  TeamCollabHandoffCrossHostStatusInput,
  TeamCollabHandoffCrossHostStatusOutput,
  TeamCollabHandoffCrossHostTransferStartInput,
  TeamCollabHandoffCrossHostTransferStartOutput,
  TeamCollabHandoffCrossHostUnlockInput,
  TeamCollabHandoffCrossHostUnlockOutput,
  TeamCollabHandoffDetailInput,
  TeamCollabHandoffDetailOutput,
  TeamCollabHandoffResolveAnnotationInput,
  TeamCollabHandoffResolveAnnotationOutput,
  TeamCollabMcpRegistryListOutput,
  TeamCollabMcpRegistryRemoveInput,
  TeamCollabMcpRegistryRemoveOutput,
  TeamCollabMcpRegistryTestInput,
  TeamCollabMcpRegistryTestOutput,
  TeamCollabMcpRegistryUpsertInput,
  TeamCollabMcpRegistryUpsertOutput,
  TeamCollabModelPricingLookupInput,
  TeamCollabModelPricingLookupOutput,
  TeamCollabModelPricingRefreshOutput,
  TeamCollabNamingApplyAgentInput,
  TeamCollabNamingApplyAgentOutput,
  TeamCollabNamingApplyWorkspaceInput,
  TeamCollabNamingApplyWorkspaceOutput,
  TeamCollabNamingBatchWorkspacesInput,
  TeamCollabNamingBatchWorkspacesOutput,
  TeamCollabNamingLockWorkspaceInput,
  TeamCollabNamingLockWorkspaceOutput,
  TeamCollabNamingPreviewInput,
  TeamCollabNamingPreviewOutput,
  TeamCollabNamingStatusOutput,
  TeamCollabSidebarSnapshotOutput,
  TeamCollabTextOptimizeInput,
  TeamCollabTextOptimizeOutput,
  TeamCollabTriageMarkReadInput,
  TeamCollabTriageMarkReadOutput,
  TeamCollabTriageSnapshotInput,
  TeamCollabTriageSnapshotOutput,
  TeamCollabUsageBackfillCostOutput,
  TeamCollabUsageExportInput,
  TeamCollabUsageExportOutput,
  TeamCollabUsageQueryInput,
  TeamCollabUsageQueryOutput,
  TeamCollabWorkspaceAssignOutput,
  WorkspaceHandoffBrief,
} from "../shared/contracts.js";
import { mergeMemberSyncedPreferences, normalizeMemberPrefsKey } from "../shared/contracts.js";
import {
  type BotProviderCatalogEntry,
  type BotProviderModelOption,
  type BotThinkingOption,
} from "../shared/bot-model-picker.js";
import { deepJsonEqual } from "../shared/sidebar-model.js";
import { readLocalHostIds } from "./web.js";

export type { BotProviderCatalogEntry, BotProviderModelOption, BotThinkingOption };

export type HostCrossHostCapabilityStatus = "unknown" | "supported" | "unsupported";

export interface HostCrossHostCapabilityEntry {
  readonly status: HostCrossHostCapabilityStatus;
  readonly probe: TeamCollabHandoffCrossHostProbeOutput | null;
  readonly checkedAtMs: number;
  readonly error?: string | null;
}

export type HostProviderOption = BotProviderCatalogEntry;

export type { BotWorkbenchInspectorTab };

export interface TeamCollabHostEntry {
  hostId: string | null;
  assignWorkspace(
    workspaceId: string,
    memberId: string | null,
  ): Promise<TeamCollabWorkspaceAssignOutput>;
  fetchSnapshot(
    workspaceIds?: string[],
    options?: { actorMemberId?: string | null },
  ): Promise<TeamCollabSidebarSnapshotOutput>;
  saveSavedViews?(views: readonly SavedSidebarView[]): Promise<{ savedViews: SavedSidebarView[] }>;
  saveMemberPrefs?(prefs: MemberSyncedPreferences): Promise<{ prefs: MemberSyncedPreferences }>;
  fetchTriageSnapshot?(
    input?: Partial<TeamCollabTriageSnapshotInput>,
  ): Promise<TeamCollabTriageSnapshotOutput>;
  markTriageRead?(input: TeamCollabTriageMarkReadInput): Promise<TeamCollabTriageMarkReadOutput>;
  fetchUsageLedger?(
    input?: Partial<TeamCollabUsageQueryInput>,
  ): Promise<TeamCollabUsageQueryOutput>;
  exportUsageLedger?(
    input?: Partial<TeamCollabUsageExportInput>,
  ): Promise<TeamCollabUsageExportOutput>;
  lookupModelPricing?(
    input?: Partial<TeamCollabModelPricingLookupInput>,
  ): Promise<TeamCollabModelPricingLookupOutput>;
  refreshModelPricing?(): Promise<TeamCollabModelPricingRefreshOutput>;
  backfillUsageCost?(input?: { dryRun?: boolean }): Promise<TeamCollabUsageBackfillCostOutput>;
  recordPermissionAudit?(
    input: TeamCollabAuditRecordPermissionInput,
  ): Promise<TeamCollabAuditRecordPermissionOutput>;
  fetchAuditEvents?(
    input?: Partial<TeamCollabAuditQueryInput>,
  ): Promise<TeamCollabAuditQueryOutput>;
  exportAuditEvents?(
    input?: Partial<TeamCollabAuditExportInput>,
  ): Promise<TeamCollabAuditExportOutput>;
  setNotificationFilter?(
    filter: ClientNotificationFilter,
  ): Promise<ClientNotificationFilterResponse>;
  readNotificationFilter?(): Promise<ClientNotificationFilter | null>;
  createHandoff?(input: TeamCollabHandoffCreateInput): Promise<TeamCollabHandoffCreateOutput>;
  claimHandoff?(input: TeamCollabHandoffClaimInput): Promise<TeamCollabHandoffClaimOutput>;
  fetchHandoffDetail?(input: TeamCollabHandoffDetailInput): Promise<TeamCollabHandoffDetailOutput>;
  addHandoffAnnotation?(
    input: TeamCollabHandoffAnnotateInput,
  ): Promise<TeamCollabHandoffAnnotateOutput>;
  resolveHandoffAnnotation?(
    input: TeamCollabHandoffResolveAnnotationInput,
  ): Promise<TeamCollabHandoffResolveAnnotationOutput>;
  probeCrossHost?(
    input?: Partial<TeamCollabHandoffCrossHostProbeInput>,
  ): Promise<TeamCollabHandoffCrossHostProbeOutput>;
  preflightCrossHost?(
    input: TeamCollabHandoffCrossHostPreflightInput,
  ): Promise<TeamCollabHandoffCrossHostPreflightOutput>;
  startCrossHostExport?(
    input: TeamCollabHandoffCrossHostExportStartInput,
  ): Promise<TeamCollabHandoffCrossHostExportStartOutput>;
  pullCrossHostArchiveChunk?(
    input: TeamCollabHandoffCrossHostArchiveChunkPullInput,
  ): Promise<TeamCollabHandoffCrossHostArchiveChunkPullOutput>;
  pullCrossHostArchiveChunkBin?(
    input: TeamCollabHandoffCrossHostArchiveChunkPullBinInput,
  ): Promise<Uint8Array>;
  stageCrossHostArchiveChunk?(
    input: TeamCollabHandoffCrossHostArchiveChunkStageInput,
  ): Promise<TeamCollabHandoffCrossHostArchiveChunkStageOutput>;
  stageCrossHostArchiveChunkBin?(
    frame: Uint8Array,
  ): Promise<TeamCollabHandoffCrossHostArchiveChunkStageOutput>;
  startCrossHostImport?(
    input: TeamCollabHandoffCrossHostImportStartInput,
  ): Promise<TeamCollabHandoffCrossHostImportStartOutput>;
  getCrossHostJobStatus?(
    input: TeamCollabHandoffCrossHostJobStatusInput,
  ): Promise<TeamCollabHandoffCrossHostJobStatusOutput>;
  getCrossHostStatus?(
    input: TeamCollabHandoffCrossHostStatusInput,
  ): Promise<TeamCollabHandoffCrossHostStatusOutput>;
  commitCrossHostSource?(
    input: TeamCollabHandoffCrossHostCommitSourceInput,
  ): Promise<TeamCollabHandoffCrossHostCommitSourceOutput>;
  unlockCrossHostWorkspace?(
    input: TeamCollabHandoffCrossHostUnlockInput,
  ): Promise<TeamCollabHandoffCrossHostUnlockOutput>;
  startCrossHostTransfer?(
    input: TeamCollabHandoffCrossHostTransferStartInput,
  ): Promise<TeamCollabHandoffCrossHostTransferStartOutput>;
  openHandoffPanel?(workspaceId: string): void;
  readSoundSettings?(): Promise<HostSoundAlertSettings | null>;
  syncSoundAlerts?(soundAlerts: HostSoundAlertSettings): Promise<boolean>;
  getNamingStatus?(): Promise<TeamCollabNamingStatusOutput>;
  previewNaming?(input: TeamCollabNamingPreviewInput): Promise<TeamCollabNamingPreviewOutput>;
  applyWorkspaceNaming?(
    input: TeamCollabNamingApplyWorkspaceInput,
  ): Promise<TeamCollabNamingApplyWorkspaceOutput>;
  applyAgentNaming?(
    input: TeamCollabNamingApplyAgentInput,
  ): Promise<TeamCollabNamingApplyAgentOutput>;
  lockWorkspaceNaming?(
    input: TeamCollabNamingLockWorkspaceInput,
  ): Promise<TeamCollabNamingLockWorkspaceOutput>;
  batchNamingWorkspaces?(
    input: TeamCollabNamingBatchWorkspacesInput,
  ): Promise<TeamCollabNamingBatchWorkspacesOutput>;
  syncNamingSettings?(naming: HostNamingSettings): Promise<boolean>;
  openUsageScreen(params?: Record<string, string>): void;
  openSettingsScreen(): void;
  listBots?(input?: Partial<TeamCollabBotsListInput>): Promise<TeamCollabBotsListOutput>;
  getBotInbox?(input?: Partial<TeamCollabBotsInboxInput>): Promise<TeamCollabBotsInboxOutput>;
  getBot?(input: TeamCollabBotsGetInput): Promise<TeamCollabBotsGetOutput>;
  createBot?(input: TeamCollabBotsCreateInput): Promise<TeamCollabBotsCreateOutput>;
  updateBot?(input: TeamCollabBotsUpdateInput): Promise<TeamCollabBotsUpdateOutput>;
  deleteBot?(input: TeamCollabBotsDeleteInput): Promise<TeamCollabBotsDeleteOutput>;
  ensurePrimaryBot?(
    input: TeamCollabBotsEnsurePrimaryInput,
  ): Promise<TeamCollabBotsEnsurePrimaryOutput>;
  readBotBrain?(input: TeamCollabBotsBrainReadInput): Promise<TeamCollabBotsBrainReadOutput>;
  saveBotBrain?(input: TeamCollabBotsBrainSaveInput): Promise<TeamCollabBotsBrainSaveOutput>;
  searchBotMemory?(
    input: TeamCollabBotsMemorySearchInput,
  ): Promise<TeamCollabBotsMemorySearchOutput>;
  deleteBotMemory?(
    input: TeamCollabBotsMemoryDeleteInput,
  ): Promise<TeamCollabBotsMemoryDeleteOutput>;
  uploadBotAvatar?(
    input: TeamCollabBotsAvatarUploadInput,
  ): Promise<TeamCollabBotsAvatarUploadOutput>;
  createBotThread?(
    input: TeamCollabBotsThreadCreateInput,
  ): Promise<TeamCollabBotsThreadCreateOutput>;
  sendBotMessage?(input: TeamCollabBotsSendInput): Promise<TeamCollabBotsSendOutput>;
  markBotRead?(input: TeamCollabBotsMarkReadInput): Promise<TeamCollabBotsMarkReadOutput>;
  listMcpRegistry?(): Promise<TeamCollabMcpRegistryListOutput>;
  upsertMcpTemplate?(
    input: TeamCollabMcpRegistryUpsertInput,
  ): Promise<TeamCollabMcpRegistryUpsertOutput>;
  removeMcpTemplate?(
    input: TeamCollabMcpRegistryRemoveInput,
  ): Promise<TeamCollabMcpRegistryRemoveOutput>;
  testMcpTemplate?(input: TeamCollabMcpRegistryTestInput): Promise<TeamCollabMcpRegistryTestOutput>;
  saveBotSkill?(input: TeamCollabBotsSkillSaveInput): Promise<TeamCollabBotsSkillSaveOutput>;
  deleteBotSkill?(input: TeamCollabBotsSkillDeleteInput): Promise<TeamCollabBotsSkillDeleteOutput>;
  readBotSkillFile?(
    input: TeamCollabBotsSkillFileReadInput,
  ): Promise<TeamCollabBotsSkillFileReadOutput>;
  getBuiltinSkillsStatus?(
    input?: TeamCollabBotsBuiltinSkillsStatusInput,
  ): Promise<TeamCollabBotsBuiltinSkillsStatusOutput>;
  installBuiltinSkills?(
    input: TeamCollabBotsBuiltinSkillsInstallInput,
  ): Promise<TeamCollabBotsBuiltinSkillsInstallOutput>;
  saveBotSkillFile?(
    input: TeamCollabBotsSkillFileSaveInput,
  ): Promise<TeamCollabBotsSkillFileSaveOutput>;
  deleteBotSkillFile?(
    input: TeamCollabBotsSkillFileDeleteInput,
  ): Promise<TeamCollabBotsSkillFileDeleteOutput>;
  getBotProfile?(input: TeamCollabBotsProfileGetInput): Promise<TeamCollabBotsProfileGetOutput>;
  saveBotProfile?(input: TeamCollabBotsProfileSaveInput): Promise<TeamCollabBotsProfileSaveOutput>;
  readBotKnowledge?(
    input: TeamCollabBotsKnowledgeReadInput,
  ): Promise<TeamCollabBotsKnowledgeReadOutput>;
  readBotProgressReport?(
    input: TeamCollabBotsProgressReportReadInput,
  ): Promise<TeamCollabBotsProgressReportReadOutput>;
  saveBotKnowledge?(
    input: TeamCollabBotsKnowledgeSaveInput,
  ): Promise<TeamCollabBotsKnowledgeSaveOutput>;
  deleteBotKnowledge?(
    input: TeamCollabBotsKnowledgeDeleteInput,
  ): Promise<TeamCollabBotsKnowledgeDeleteOutput>;
  moveBotKnowledge?(
    input: TeamCollabBotsKnowledgeMoveInput,
  ): Promise<TeamCollabBotsKnowledgeMoveOutput>;
  foldBotMemory?(input: TeamCollabBotsMemoryFoldInput): Promise<TeamCollabBotsMemoryFoldOutput>;
  triggerBotRun?(input: TeamCollabBotsTriggerRunInput): Promise<TeamCollabBotsTriggerRunOutput>;
  toggleBotSchedule?(
    input: TeamCollabBotsScheduleToggleInput,
  ): Promise<TeamCollabBotsScheduleToggleOutput>;
  rerunBotSchedule?(
    input: TeamCollabBotsScheduleRerunInput,
  ): Promise<TeamCollabBotsScheduleRerunOutput>;
  cancelWorkspaceAgent?(
    input: TeamCollabWorkspacesAgentCancelInput,
  ): Promise<TeamCollabWorkspacesAgentCancelOutput>;
  resetBotGuardrail?(
    input: TeamCollabBotsGuardrailResetInput,
  ): Promise<TeamCollabBotsGuardrailResetOutput>;
  testBotWebhook?(input: TeamCollabBotsWebhookTestInput): Promise<TeamCollabBotsWebhookTestOutput>;
  updateBotThread?(
    input: TeamCollabBotsThreadUpdateInput,
  ): Promise<TeamCollabBotsThreadUpdateOutput>;
  batchArchiveBotThreads?(
    input: TeamCollabBotsThreadsBatchArchiveInput,
  ): Promise<TeamCollabBotsThreadsBatchArchiveOutput>;
  resolveBotEvolution?(
    input: TeamCollabBotsEvolutionResolveInput,
  ): Promise<TeamCollabBotsEvolutionResolveOutput>;
  previewHubBlueprint?(
    input: TeamCollabBotsHubBlueprintPreviewInput,
  ): Promise<TeamCollabBotsHubBlueprintPreviewOutput>;
  applyHubBlueprint?(
    input: TeamCollabBotsHubBlueprintApplyInput,
  ): Promise<TeamCollabBotsHubBlueprintApplyOutput>;
  detachHubBinding?(input: TeamCollabBotsHubDetachInput): Promise<TeamCollabBotsHubDetachOutput>;
  promoteHubSkill?(
    input: TeamCollabBotsHubPromoteSkillInput,
  ): Promise<TeamCollabBotsHubPromoteSkillOutput>;
  listPendingBotEvolutions?(
    input?: Partial<TeamCollabBotsEvolutionListPendingInput>,
  ): Promise<TeamCollabBotsEvolutionListPendingOutput>;
  listBotEvolutionHistory?(
    input?: Partial<TeamCollabBotsEvolutionListHistoryInput>,
  ): Promise<TeamCollabBotsEvolutionListHistoryOutput>;
  rollbackBotEvolution?(
    input: TeamCollabBotsEvolutionRollbackInput,
  ): Promise<TeamCollabBotsEvolutionRollbackOutput>;
  batchAcceptBotEvolutions?(
    input: TeamCollabBotsEvolutionBatchAcceptInput,
  ): Promise<TeamCollabBotsEvolutionBatchAcceptOutput>;
  batchDecideBotEvolutions?(
    input: TeamCollabBotsEvolutionBatchDecideInput,
  ): Promise<TeamCollabBotsEvolutionBatchDecideOutput>;
  optimizeText?(input: TeamCollabTextOptimizeInput): Promise<TeamCollabTextOptimizeOutput>;
  listProviders?(): Promise<HostProviderOption[]>;
  listProviderModels?(provider: string): Promise<BotProviderModelOption[]>;
  refreshProviders?(): Promise<HostProviderOption[]>;
  openBotWorkbench?(params: {
    hostId?: string;
    botId: string;
    botName?: string;
    threadId?: string;
    actorMemberId?: string;
    inspectorTab?: BotWorkbenchInspectorTab;
    tasksDirection?: BotTaskListDirection;
    focusTaskId?: string;
  }): void;
  openBotGraph?(params: {
    hostId?: string | null;
    tab?: BotGraphViewMode;
    rootTaskId?: string;
    rootTaskIds?: string[];
    taskId?: string;
    focusBotId?: string;
    actorMemberId?: string;
  }): void;
  openBotLearning?(params?: {
    hostId?: string | null;
    botId?: string | null;
    actorMemberId?: string | null;
    target?: BotEvolutionTarget;
    proposalId?: string | null;
    mode?: "pending" | "history";
  }): void;
  openBotTasks?(params?: {
    hostId?: string | null;
    botId?: string | null;
    direction?: BotTaskListDirection;
    focusTaskId?: string | null;
    actorMemberId?: string | null;
  }): void;
  getBotTopology?(input?: TeamCollabBotsTopologyInput): Promise<TeamCollabBotsTopologyOutput>;
  getBotTaskFlow?(input: TeamCollabBotsTaskFlowInput): Promise<TeamCollabBotsTaskFlowOutput>;
  threadReplyAndDispatch?(
    input: TeamCollabBotsThreadReplyAndDispatchInput,
  ): Promise<TeamCollabBotsThreadReplyAndDispatchOutput>;
  taskAction?(input: TeamCollabBotsTaskActionInput): Promise<TeamCollabBotsTaskActionOutput>;
  directDelegate?(
    input: TeamCollabBotsDirectDelegateInput,
  ): Promise<TeamCollabBotsDirectDelegateOutput>;
  listBotTasks?(
    input?: Partial<TeamCollabBotsTasksListInput>,
  ): Promise<TeamCollabBotsTasksListOutput>;
  getBotTask?(input: TeamCollabBotsTaskGetInput): Promise<TeamCollabBotsTaskGetOutput>;
  fetchBotDelegation?(
    input: TeamCollabBotsDelegationFetchInput,
  ): Promise<TeamCollabBotsDelegationFetchOutput>;
  nudgeBotDelegation?(
    input: TeamCollabBotsDelegationNudgeInput,
  ): Promise<TeamCollabBotsDelegationNudgeOutput>;
  cancelBotDelegation?(
    input: TeamCollabBotsDelegationCancelInput,
  ): Promise<TeamCollabBotsDelegationCancelOutput>;
  listBotTaskDecisions?(
    input: TeamCollabBotsTaskDecisionsListInput,
  ): Promise<TeamCollabBotsTaskDecisionsListOutput>;
  confirmBotDecision?(
    input: TeamCollabBotsDecisionConfirmInput,
  ): Promise<TeamCollabBotsDecisionConfirmOutput>;
  overrideBotDecision?(
    input: TeamCollabBotsDecisionOverrideInput,
  ): Promise<TeamCollabBotsDecisionOverrideOutput>;
  createBotTask?(input: TeamCollabBotsTaskCreateInput): Promise<TeamCollabBotsTaskCreateOutput>;
  updateBotTask?(input: TeamCollabBotsTaskUpdateInput): Promise<TeamCollabBotsTaskUpdateOutput>;
  linkBotTask?(input: TeamCollabBotsTaskLinkInput): Promise<TeamCollabBotsTaskLinkOutput>;
  dispatchBotTask?(
    input: TeamCollabBotsTaskDispatchInput,
  ): Promise<TeamCollabBotsTaskDispatchOutput>;
  getAgentBots?(input: TeamCollabAgentBotsGetInput): Promise<TeamCollabAgentBotsGetOutput>;
  setAgentBots?(input: TeamCollabAgentBotsSetInput): Promise<TeamCollabAgentBotsSetOutput>;
  latestSnapshot: TeamCollabSidebarSnapshotOutput | null;
  latestSnapshotActorKey?: string | null;
}

export interface RegisterTeamCollabHostInput {
  hostId: string | null;
  assignWorkspace(
    workspaceId: string,
    memberId: string | null,
  ): Promise<TeamCollabWorkspaceAssignOutput>;
  fetchSnapshot(
    workspaceIds?: string[],
    options?: { actorMemberId?: string | null },
  ): Promise<TeamCollabSidebarSnapshotOutput>;
  saveSavedViews?(views: readonly SavedSidebarView[]): Promise<{ savedViews: SavedSidebarView[] }>;
  saveMemberPrefs?(prefs: MemberSyncedPreferences): Promise<{ prefs: MemberSyncedPreferences }>;
  fetchTriageSnapshot?(
    input?: Partial<TeamCollabTriageSnapshotInput>,
  ): Promise<TeamCollabTriageSnapshotOutput>;
  markTriageRead?(input: TeamCollabTriageMarkReadInput): Promise<TeamCollabTriageMarkReadOutput>;
  fetchUsageLedger?(
    input?: Partial<TeamCollabUsageQueryInput>,
  ): Promise<TeamCollabUsageQueryOutput>;
  exportUsageLedger?(
    input?: Partial<TeamCollabUsageExportInput>,
  ): Promise<TeamCollabUsageExportOutput>;
  lookupModelPricing?(
    input?: Partial<TeamCollabModelPricingLookupInput>,
  ): Promise<TeamCollabModelPricingLookupOutput>;
  refreshModelPricing?(): Promise<TeamCollabModelPricingRefreshOutput>;
  backfillUsageCost?(input?: { dryRun?: boolean }): Promise<TeamCollabUsageBackfillCostOutput>;
  recordPermissionAudit?(
    input: TeamCollabAuditRecordPermissionInput,
  ): Promise<TeamCollabAuditRecordPermissionOutput>;
  fetchAuditEvents?(
    input?: Partial<TeamCollabAuditQueryInput>,
  ): Promise<TeamCollabAuditQueryOutput>;
  exportAuditEvents?(
    input?: Partial<TeamCollabAuditExportInput>,
  ): Promise<TeamCollabAuditExportOutput>;
  setNotificationFilter?(
    filter: ClientNotificationFilter,
  ): Promise<ClientNotificationFilterResponse>;
  readNotificationFilter?(): Promise<ClientNotificationFilter | null>;
  createHandoff?(input: TeamCollabHandoffCreateInput): Promise<TeamCollabHandoffCreateOutput>;
  claimHandoff?(input: TeamCollabHandoffClaimInput): Promise<TeamCollabHandoffClaimOutput>;
  fetchHandoffDetail?(input: TeamCollabHandoffDetailInput): Promise<TeamCollabHandoffDetailOutput>;
  addHandoffAnnotation?(
    input: TeamCollabHandoffAnnotateInput,
  ): Promise<TeamCollabHandoffAnnotateOutput>;
  resolveHandoffAnnotation?(
    input: TeamCollabHandoffResolveAnnotationInput,
  ): Promise<TeamCollabHandoffResolveAnnotationOutput>;
  probeCrossHost?(
    input?: Partial<TeamCollabHandoffCrossHostProbeInput>,
  ): Promise<TeamCollabHandoffCrossHostProbeOutput>;
  preflightCrossHost?(
    input: TeamCollabHandoffCrossHostPreflightInput,
  ): Promise<TeamCollabHandoffCrossHostPreflightOutput>;
  startCrossHostExport?(
    input: TeamCollabHandoffCrossHostExportStartInput,
  ): Promise<TeamCollabHandoffCrossHostExportStartOutput>;
  pullCrossHostArchiveChunk?(
    input: TeamCollabHandoffCrossHostArchiveChunkPullInput,
  ): Promise<TeamCollabHandoffCrossHostArchiveChunkPullOutput>;
  pullCrossHostArchiveChunkBin?(
    input: TeamCollabHandoffCrossHostArchiveChunkPullBinInput,
  ): Promise<Uint8Array>;
  stageCrossHostArchiveChunk?(
    input: TeamCollabHandoffCrossHostArchiveChunkStageInput,
  ): Promise<TeamCollabHandoffCrossHostArchiveChunkStageOutput>;
  stageCrossHostArchiveChunkBin?(
    frame: Uint8Array,
  ): Promise<TeamCollabHandoffCrossHostArchiveChunkStageOutput>;
  startCrossHostImport?(
    input: TeamCollabHandoffCrossHostImportStartInput,
  ): Promise<TeamCollabHandoffCrossHostImportStartOutput>;
  getCrossHostJobStatus?(
    input: TeamCollabHandoffCrossHostJobStatusInput,
  ): Promise<TeamCollabHandoffCrossHostJobStatusOutput>;
  getCrossHostStatus?(
    input: TeamCollabHandoffCrossHostStatusInput,
  ): Promise<TeamCollabHandoffCrossHostStatusOutput>;
  commitCrossHostSource?(
    input: TeamCollabHandoffCrossHostCommitSourceInput,
  ): Promise<TeamCollabHandoffCrossHostCommitSourceOutput>;
  unlockCrossHostWorkspace?(
    input: TeamCollabHandoffCrossHostUnlockInput,
  ): Promise<TeamCollabHandoffCrossHostUnlockOutput>;
  startCrossHostTransfer?(
    input: TeamCollabHandoffCrossHostTransferStartInput,
  ): Promise<TeamCollabHandoffCrossHostTransferStartOutput>;
  openHandoffPanel?(workspaceId: string): void;
  readSoundSettings?(): Promise<HostSoundAlertSettings | null>;
  syncSoundAlerts?(soundAlerts: HostSoundAlertSettings): Promise<boolean>;
  getNamingStatus?(): Promise<TeamCollabNamingStatusOutput>;
  previewNaming?(input: TeamCollabNamingPreviewInput): Promise<TeamCollabNamingPreviewOutput>;
  applyWorkspaceNaming?(
    input: TeamCollabNamingApplyWorkspaceInput,
  ): Promise<TeamCollabNamingApplyWorkspaceOutput>;
  applyAgentNaming?(
    input: TeamCollabNamingApplyAgentInput,
  ): Promise<TeamCollabNamingApplyAgentOutput>;
  lockWorkspaceNaming?(
    input: TeamCollabNamingLockWorkspaceInput,
  ): Promise<TeamCollabNamingLockWorkspaceOutput>;
  batchNamingWorkspaces?(
    input: TeamCollabNamingBatchWorkspacesInput,
  ): Promise<TeamCollabNamingBatchWorkspacesOutput>;
  syncNamingSettings?(naming: HostNamingSettings): Promise<boolean>;
  openUsageScreen(params?: Record<string, string>): void;
  openSettingsScreen(): void;
  listBots?(input?: Partial<TeamCollabBotsListInput>): Promise<TeamCollabBotsListOutput>;
  getBotInbox?(input?: Partial<TeamCollabBotsInboxInput>): Promise<TeamCollabBotsInboxOutput>;
  getBot?(input: TeamCollabBotsGetInput): Promise<TeamCollabBotsGetOutput>;
  createBot?(input: TeamCollabBotsCreateInput): Promise<TeamCollabBotsCreateOutput>;
  updateBot?(input: TeamCollabBotsUpdateInput): Promise<TeamCollabBotsUpdateOutput>;
  deleteBot?(input: TeamCollabBotsDeleteInput): Promise<TeamCollabBotsDeleteOutput>;
  ensurePrimaryBot?(
    input: TeamCollabBotsEnsurePrimaryInput,
  ): Promise<TeamCollabBotsEnsurePrimaryOutput>;
  readBotBrain?(input: TeamCollabBotsBrainReadInput): Promise<TeamCollabBotsBrainReadOutput>;
  saveBotBrain?(input: TeamCollabBotsBrainSaveInput): Promise<TeamCollabBotsBrainSaveOutput>;
  searchBotMemory?(
    input: TeamCollabBotsMemorySearchInput,
  ): Promise<TeamCollabBotsMemorySearchOutput>;
  deleteBotMemory?(
    input: TeamCollabBotsMemoryDeleteInput,
  ): Promise<TeamCollabBotsMemoryDeleteOutput>;
  uploadBotAvatar?(
    input: TeamCollabBotsAvatarUploadInput,
  ): Promise<TeamCollabBotsAvatarUploadOutput>;
  createBotThread?(
    input: TeamCollabBotsThreadCreateInput,
  ): Promise<TeamCollabBotsThreadCreateOutput>;
  sendBotMessage?(input: TeamCollabBotsSendInput): Promise<TeamCollabBotsSendOutput>;
  markBotRead?(input: TeamCollabBotsMarkReadInput): Promise<TeamCollabBotsMarkReadOutput>;
  listMcpRegistry?(): Promise<TeamCollabMcpRegistryListOutput>;
  upsertMcpTemplate?(
    input: TeamCollabMcpRegistryUpsertInput,
  ): Promise<TeamCollabMcpRegistryUpsertOutput>;
  removeMcpTemplate?(
    input: TeamCollabMcpRegistryRemoveInput,
  ): Promise<TeamCollabMcpRegistryRemoveOutput>;
  testMcpTemplate?(input: TeamCollabMcpRegistryTestInput): Promise<TeamCollabMcpRegistryTestOutput>;
  saveBotSkill?(input: TeamCollabBotsSkillSaveInput): Promise<TeamCollabBotsSkillSaveOutput>;
  deleteBotSkill?(input: TeamCollabBotsSkillDeleteInput): Promise<TeamCollabBotsSkillDeleteOutput>;
  readBotSkillFile?(
    input: TeamCollabBotsSkillFileReadInput,
  ): Promise<TeamCollabBotsSkillFileReadOutput>;
  getBuiltinSkillsStatus?(
    input?: TeamCollabBotsBuiltinSkillsStatusInput,
  ): Promise<TeamCollabBotsBuiltinSkillsStatusOutput>;
  installBuiltinSkills?(
    input: TeamCollabBotsBuiltinSkillsInstallInput,
  ): Promise<TeamCollabBotsBuiltinSkillsInstallOutput>;
  saveBotSkillFile?(
    input: TeamCollabBotsSkillFileSaveInput,
  ): Promise<TeamCollabBotsSkillFileSaveOutput>;
  deleteBotSkillFile?(
    input: TeamCollabBotsSkillFileDeleteInput,
  ): Promise<TeamCollabBotsSkillFileDeleteOutput>;
  getBotProfile?(input: TeamCollabBotsProfileGetInput): Promise<TeamCollabBotsProfileGetOutput>;
  saveBotProfile?(input: TeamCollabBotsProfileSaveInput): Promise<TeamCollabBotsProfileSaveOutput>;
  readBotKnowledge?(
    input: TeamCollabBotsKnowledgeReadInput,
  ): Promise<TeamCollabBotsKnowledgeReadOutput>;
  readBotProgressReport?(
    input: TeamCollabBotsProgressReportReadInput,
  ): Promise<TeamCollabBotsProgressReportReadOutput>;
  saveBotKnowledge?(
    input: TeamCollabBotsKnowledgeSaveInput,
  ): Promise<TeamCollabBotsKnowledgeSaveOutput>;
  deleteBotKnowledge?(
    input: TeamCollabBotsKnowledgeDeleteInput,
  ): Promise<TeamCollabBotsKnowledgeDeleteOutput>;
  moveBotKnowledge?(
    input: TeamCollabBotsKnowledgeMoveInput,
  ): Promise<TeamCollabBotsKnowledgeMoveOutput>;
  foldBotMemory?(input: TeamCollabBotsMemoryFoldInput): Promise<TeamCollabBotsMemoryFoldOutput>;
  triggerBotRun?(input: TeamCollabBotsTriggerRunInput): Promise<TeamCollabBotsTriggerRunOutput>;
  toggleBotSchedule?(
    input: TeamCollabBotsScheduleToggleInput,
  ): Promise<TeamCollabBotsScheduleToggleOutput>;
  rerunBotSchedule?(
    input: TeamCollabBotsScheduleRerunInput,
  ): Promise<TeamCollabBotsScheduleRerunOutput>;
  cancelWorkspaceAgent?(
    input: TeamCollabWorkspacesAgentCancelInput,
  ): Promise<TeamCollabWorkspacesAgentCancelOutput>;
  resetBotGuardrail?(
    input: TeamCollabBotsGuardrailResetInput,
  ): Promise<TeamCollabBotsGuardrailResetOutput>;
  testBotWebhook?(input: TeamCollabBotsWebhookTestInput): Promise<TeamCollabBotsWebhookTestOutput>;
  updateBotThread?(
    input: TeamCollabBotsThreadUpdateInput,
  ): Promise<TeamCollabBotsThreadUpdateOutput>;
  batchArchiveBotThreads?(
    input: TeamCollabBotsThreadsBatchArchiveInput,
  ): Promise<TeamCollabBotsThreadsBatchArchiveOutput>;
  resolveBotEvolution?(
    input: TeamCollabBotsEvolutionResolveInput,
  ): Promise<TeamCollabBotsEvolutionResolveOutput>;
  previewHubBlueprint?(
    input: TeamCollabBotsHubBlueprintPreviewInput,
  ): Promise<TeamCollabBotsHubBlueprintPreviewOutput>;
  applyHubBlueprint?(
    input: TeamCollabBotsHubBlueprintApplyInput,
  ): Promise<TeamCollabBotsHubBlueprintApplyOutput>;
  detachHubBinding?(input: TeamCollabBotsHubDetachInput): Promise<TeamCollabBotsHubDetachOutput>;
  promoteHubSkill?(
    input: TeamCollabBotsHubPromoteSkillInput,
  ): Promise<TeamCollabBotsHubPromoteSkillOutput>;
  listPendingBotEvolutions?(
    input?: Partial<TeamCollabBotsEvolutionListPendingInput>,
  ): Promise<TeamCollabBotsEvolutionListPendingOutput>;
  listBotEvolutionHistory?(
    input?: Partial<TeamCollabBotsEvolutionListHistoryInput>,
  ): Promise<TeamCollabBotsEvolutionListHistoryOutput>;
  rollbackBotEvolution?(
    input: TeamCollabBotsEvolutionRollbackInput,
  ): Promise<TeamCollabBotsEvolutionRollbackOutput>;
  batchAcceptBotEvolutions?(
    input: TeamCollabBotsEvolutionBatchAcceptInput,
  ): Promise<TeamCollabBotsEvolutionBatchAcceptOutput>;
  batchDecideBotEvolutions?(
    input: TeamCollabBotsEvolutionBatchDecideInput,
  ): Promise<TeamCollabBotsEvolutionBatchDecideOutput>;
  optimizeText?(input: TeamCollabTextOptimizeInput): Promise<TeamCollabTextOptimizeOutput>;
  listProviders?(): Promise<HostProviderOption[]>;
  listProviderModels?(provider: string): Promise<BotProviderModelOption[]>;
  refreshProviders?(): Promise<HostProviderOption[]>;
  openBotWorkbench?(params: {
    hostId?: string;
    botId: string;
    botName?: string;
    threadId?: string;
    actorMemberId?: string;
    inspectorTab?: BotWorkbenchInspectorTab;
    tasksDirection?: BotTaskListDirection;
    focusTaskId?: string;
  }): void;
  openBotGraph?(params: {
    hostId?: string | null;
    tab?: BotGraphViewMode;
    rootTaskId?: string;
    rootTaskIds?: string[];
    taskId?: string;
    focusBotId?: string;
    actorMemberId?: string;
  }): void;
  openBotLearning?(params?: {
    hostId?: string | null;
    botId?: string | null;
    actorMemberId?: string | null;
    target?: BotEvolutionTarget;
    proposalId?: string | null;
    mode?: "pending" | "history";
  }): void;
  openBotTasks?(params?: {
    hostId?: string | null;
    botId?: string | null;
    direction?: BotTaskListDirection;
    focusTaskId?: string | null;
    actorMemberId?: string | null;
  }): void;
  getBotTopology?(input?: TeamCollabBotsTopologyInput): Promise<TeamCollabBotsTopologyOutput>;
  getBotTaskFlow?(input: TeamCollabBotsTaskFlowInput): Promise<TeamCollabBotsTaskFlowOutput>;
  threadReplyAndDispatch?(
    input: TeamCollabBotsThreadReplyAndDispatchInput,
  ): Promise<TeamCollabBotsThreadReplyAndDispatchOutput>;
  taskAction?(input: TeamCollabBotsTaskActionInput): Promise<TeamCollabBotsTaskActionOutput>;
  directDelegate?(
    input: TeamCollabBotsDirectDelegateInput,
  ): Promise<TeamCollabBotsDirectDelegateOutput>;
  listBotTasks?(
    input?: Partial<TeamCollabBotsTasksListInput>,
  ): Promise<TeamCollabBotsTasksListOutput>;
  getBotTask?(input: TeamCollabBotsTaskGetInput): Promise<TeamCollabBotsTaskGetOutput>;
  fetchBotDelegation?(
    input: TeamCollabBotsDelegationFetchInput,
  ): Promise<TeamCollabBotsDelegationFetchOutput>;
  nudgeBotDelegation?(
    input: TeamCollabBotsDelegationNudgeInput,
  ): Promise<TeamCollabBotsDelegationNudgeOutput>;
  cancelBotDelegation?(
    input: TeamCollabBotsDelegationCancelInput,
  ): Promise<TeamCollabBotsDelegationCancelOutput>;
  listBotTaskDecisions?(
    input: TeamCollabBotsTaskDecisionsListInput,
  ): Promise<TeamCollabBotsTaskDecisionsListOutput>;
  confirmBotDecision?(
    input: TeamCollabBotsDecisionConfirmInput,
  ): Promise<TeamCollabBotsDecisionConfirmOutput>;
  overrideBotDecision?(
    input: TeamCollabBotsDecisionOverrideInput,
  ): Promise<TeamCollabBotsDecisionOverrideOutput>;
  createBotTask?(input: TeamCollabBotsTaskCreateInput): Promise<TeamCollabBotsTaskCreateOutput>;
  updateBotTask?(input: TeamCollabBotsTaskUpdateInput): Promise<TeamCollabBotsTaskUpdateOutput>;
  linkBotTask?(input: TeamCollabBotsTaskLinkInput): Promise<TeamCollabBotsTaskLinkOutput>;
  dispatchBotTask?(
    input: TeamCollabBotsTaskDispatchInput,
  ): Promise<TeamCollabBotsTaskDispatchOutput>;
  getAgentBots?(input: TeamCollabAgentBotsGetInput): Promise<TeamCollabAgentBotsGetOutput>;
  setAgentBots?(input: TeamCollabAgentBotsSetInput): Promise<TeamCollabAgentBotsSetOutput>;
  latestSnapshot?: TeamCollabSidebarSnapshotOutput | null;
  latestSnapshotActorKey?: string | null;
}

export interface TeamCollabHostRegistration {
  readonly instanceId: string;
  readonly entry: TeamCollabHostEntry;
  setHostId(hostId: string | null): void;
  setLatestSnapshot(
    snapshot: TeamCollabSidebarSnapshotOutput | null,
    options?: { actorMemberId?: string | null },
  ): void;
  dispose(): void;
}

export const DEFAULT_LOCAL_HOST_WAIT_MS = 2000;
export const TEAM_COLLAB_SIDEBAR_FEATURE_VERSION = 2;

export type LocalHostCollection = ReadonlySet<string> | readonly string[];

export interface PlaceTeamCollabSidebarOptions {
  getHostId: () => string | null;
  subscribeHost: (listener: () => void) => (() => void) | void;
  localHosts?: LocalHostCollection | (() => LocalHostCollection);
  addSidebar: () => (() => void) | void;
  waitMs?: number;
  featureVersion?: number;
}

interface InternalHostRecord {
  instanceId: string;
  order: number;
  entry: TeamCollabHostEntry;
  frozenEntry?: TeamCollabHostEntry;
}

interface InternalPlacementParticipant {
  id: number;
  getHostId: () => string | null;
  getLocalHostIds: () => ReadonlySet<string>;
  addSidebar: () => (() => void) | void;
  waitMs: number;
  waitExpired: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  unsubscribeHost: (() => void) | null;
  removeSidebar: (() => void) | null;
  featureVersion?: number;
}

export interface ActiveTeamCollabWorkspace {
  readonly hostId: string;
  readonly workspaceId: string;
}

export interface ActiveTeamCollabBot {
  readonly hostId: string;
  readonly botId: string;
  readonly threadId: string | null;
  readonly archived?: boolean;
}

export interface NamingCommandFeedbackEvent {
  readonly kind: "success" | "info" | "error";
  readonly message: string;
}

export interface FocusBotTaskRequest {
  readonly hostId: string;
  readonly botId: string;
  readonly taskId: string;
  readonly direction?: BotTaskListDirection;
  readonly seq: number;
}

export interface WorkbenchNavigationRequest {
  readonly hostId: string;
  readonly botId: string;
  readonly threadId?: string;
  readonly inspectorTab?: BotWorkbenchInspectorTab;
  readonly tasksDirection?: BotTaskListDirection;
  readonly focusTaskId?: string;
  readonly seq: number;
}

export interface LearningNavigationRequest {
  readonly hostId?: string | null;
  readonly botId?: string | null;
  readonly actorMemberId?: string | null;
  readonly target?: BotEvolutionTarget;
  readonly proposalId?: string | null;
  readonly mode?: "pending" | "history";
  readonly seq: number;
}

export interface OpenBotInboxRequest {
  readonly focusInterventionKey?: string | null;
}

const EMPTY_BOT_SUMMARIES: readonly BotRuntimeSummary[] = Object.freeze([]);

interface GlobalRegistryV1State {
  version: 1;
  nextSeq: number;
  instances: Map<string, InternalHostRecord>;
  listeners: Set<() => void>;
  snapshot: readonly TeamCollabHostEntry[];
  placements: Map<number, InternalPlacementParticipant>;
  initialWaitSettled: boolean;
  crossHostCapabilities: Map<string, HostCrossHostCapabilityEntry>;
  crossHostCapabilitySnapshot: ReadonlyMap<string, HostCrossHostCapabilityEntry>;
  capabilityListeners: Set<() => void>;
  inFlightHostProbes: Map<string, Promise<HostCrossHostCapabilityEntry>>;
  activeWorkspace: ActiveTeamCollabWorkspace | null;
  activeBot?: ActiveTeamCollabBot | null;
  activeBotListeners?: Set<() => void>;
  namingFeedbackListeners?: Set<(event: NamingCommandFeedbackEvent) => void>;
  botChangeListeners?: Set<() => void>;
  botTaskChangeListeners?: Set<() => void>;
  focusBotTaskListeners?: Set<(req: FocusBotTaskRequest) => void>;
  pendingFocusBotTask?: FocusBotTaskRequest | null;
  workbenchNavListeners?: Set<(req: WorkbenchNavigationRequest) => void>;
  lastWorkbenchNavByBot?: Map<string, WorkbenchNavigationRequest>;
  learningNavListeners?: Set<(req: LearningNavigationRequest) => void>;
  lastLearningNav?: LearningNavigationRequest | null;
  openBotInboxListeners?: Set<(req: OpenBotInboxRequest) => void>;
  sharedBotSummaries?: readonly BotRuntimeSummary[];
  sharedBotSummariesUpdatedAtMs?: number;
  sharedBotSummariesListeners?: Set<() => void>;
  sharedBotSummariesRefreshSeq?: number;
  sharedBotSummariesInFlight?: Promise<readonly BotRuntimeSummary[]> | null;
  preferredSnapshotActorMemberId?: string | null;
  botNameCache?: Map<string, string>;
  botNameFallbackCache?: Map<string, string>;
}

interface GlobalRegistryContainer {
  v1?: GlobalRegistryV1State;
}

const UNKNOWN_CAPABILITY_ENTRY: HostCrossHostCapabilityEntry = Object.freeze({
  status: "unknown",
  probe: null,
  checkedAtMs: 0,
  error: null,
});

function isValidV1State(candidate: unknown): candidate is GlobalRegistryV1State {
  if (!candidate || typeof candidate !== "object") {
    return false;
  }
  const obj = candidate as Partial<GlobalRegistryV1State>;
  return (
    obj.version === 1 &&
    obj.instances instanceof Map &&
    obj.listeners instanceof Set &&
    obj.placements instanceof Map &&
    Array.isArray(obj.snapshot)
  );
}

function getRegistryState(): GlobalRegistryV1State {
  const root = globalThis as { __teamCollabHostRegistry?: GlobalRegistryContainer };
  let container = root.__teamCollabHostRegistry;
  if (!container || typeof container !== "object") {
    container = {};
    root.__teamCollabHostRegistry = container;
  }
  if (!isValidV1State(container.v1)) {
    container.v1 = {
      version: 1,
      nextSeq: 0,
      instances: new Map(),
      listeners: new Set(),
      snapshot: Object.freeze([]),
      placements: new Map(),
      initialWaitSettled: false,
      crossHostCapabilities: new Map(),
      crossHostCapabilitySnapshot: new Map(),
      capabilityListeners: new Set(),
      inFlightHostProbes: new Map(),
      activeWorkspace: null,
      activeBot: null,
      activeBotListeners: new Set(),
      botChangeListeners: new Set(),
      preferredSnapshotActorMemberId: null,
      botNameCache: new Map(),
      botNameFallbackCache: new Map(),
    };
  } else {
    if (!(container.v1.botNameCache instanceof Map)) {
      container.v1.botNameCache = new Map();
    }
    if (!(container.v1.botNameFallbackCache instanceof Map)) {
      container.v1.botNameFallbackCache = new Map();
    }
    if (!(container.v1.crossHostCapabilities instanceof Map)) {
      container.v1.crossHostCapabilities = new Map();
    }
    if (!(container.v1.crossHostCapabilitySnapshot instanceof Map)) {
      container.v1.crossHostCapabilitySnapshot = new Map(container.v1.crossHostCapabilities);
    }
    if (!(container.v1.capabilityListeners instanceof Set)) {
      container.v1.capabilityListeners = new Set();
    }
    if (!(container.v1.inFlightHostProbes instanceof Map)) {
      container.v1.inFlightHostProbes = new Map();
    }
    if (container.v1.activeWorkspace === undefined) {
      container.v1.activeWorkspace = null;
    }
    if (container.v1.activeBot === undefined) {
      container.v1.activeBot = null;
    }
    if (!(container.v1.activeBotListeners instanceof Set)) {
      container.v1.activeBotListeners = new Set();
    }
    if (!(container.v1.botChangeListeners instanceof Set)) {
      container.v1.botChangeListeners = new Set();
    }
    if (!(container.v1.botTaskChangeListeners instanceof Set)) {
      container.v1.botTaskChangeListeners = new Set();
    }
    if (!(container.v1.focusBotTaskListeners instanceof Set)) {
      container.v1.focusBotTaskListeners = new Set();
    }
    if (!(container.v1.workbenchNavListeners instanceof Set)) {
      container.v1.workbenchNavListeners = new Set();
    }
    if (!(container.v1.lastWorkbenchNavByBot instanceof Map)) {
      container.v1.lastWorkbenchNavByBot = new Map();
    }
    if (!(container.v1.openBotInboxListeners instanceof Set)) {
      container.v1.openBotInboxListeners = new Set();
    }
    if (!Array.isArray(container.v1.sharedBotSummaries)) {
      container.v1.sharedBotSummaries = EMPTY_BOT_SUMMARIES;
    }
    if (typeof container.v1.sharedBotSummariesUpdatedAtMs !== "number") {
      container.v1.sharedBotSummariesUpdatedAtMs = 0;
    }
    if (!(container.v1.sharedBotSummariesListeners instanceof Set)) {
      container.v1.sharedBotSummariesListeners = new Set();
    }
    if (typeof container.v1.sharedBotSummariesRefreshSeq !== "number") {
      container.v1.sharedBotSummariesRefreshSeq = 0;
    }
  }
  return container.v1;
}

function emitCrossHostCapabilityChange(state: GlobalRegistryV1State): void {
  state.crossHostCapabilitySnapshot = new Map(state.crossHostCapabilities);
  for (const listener of state.capabilityListeners) {
    listener();
  }
}

function setHostCrossHostCapabilityEntry(
  state: GlobalRegistryV1State,
  hostId: string,
  entry: HostCrossHostCapabilityEntry,
): HostCrossHostCapabilityEntry {
  const frozen = Object.freeze({ ...entry });
  state.crossHostCapabilities.set(hostId, frozen);
  emitCrossHostCapabilityChange(state);
  return frozen;
}

function clearHostCrossHostCapability(state: GlobalRegistryV1State, hostId: string | null): void {
  if (!hostId) {
    return;
  }
  state.inFlightHostProbes.delete(hostId);
  if (state.crossHostCapabilities.delete(hostId)) {
    emitCrossHostCapabilityChange(state);
  }
}

function snapshotsEqual(
  a: TeamCollabSidebarSnapshotOutput | null,
  b: TeamCollabSidebarSnapshotOutput | null,
): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  return deepJsonEqual(a, b);
}

function freezeHostEntry(entry: TeamCollabHostEntry): TeamCollabHostEntry {
  return Object.freeze({
    hostId: entry.hostId,
    assignWorkspace: entry.assignWorkspace,
    fetchSnapshot: entry.fetchSnapshot,
    ...(entry.saveSavedViews ? { saveSavedViews: entry.saveSavedViews } : {}),
    ...(entry.saveMemberPrefs ? { saveMemberPrefs: entry.saveMemberPrefs } : {}),
    ...(entry.fetchTriageSnapshot ? { fetchTriageSnapshot: entry.fetchTriageSnapshot } : {}),
    ...(entry.markTriageRead ? { markTriageRead: entry.markTriageRead } : {}),
    ...(entry.fetchUsageLedger ? { fetchUsageLedger: entry.fetchUsageLedger } : {}),
    ...(entry.exportUsageLedger ? { exportUsageLedger: entry.exportUsageLedger } : {}),
    ...(entry.lookupModelPricing ? { lookupModelPricing: entry.lookupModelPricing } : {}),
    ...(entry.refreshModelPricing ? { refreshModelPricing: entry.refreshModelPricing } : {}),
    ...(entry.backfillUsageCost ? { backfillUsageCost: entry.backfillUsageCost } : {}),
    ...(entry.recordPermissionAudit ? { recordPermissionAudit: entry.recordPermissionAudit } : {}),
    ...(entry.fetchAuditEvents ? { fetchAuditEvents: entry.fetchAuditEvents } : {}),
    ...(entry.exportAuditEvents ? { exportAuditEvents: entry.exportAuditEvents } : {}),
    ...(entry.setNotificationFilter ? { setNotificationFilter: entry.setNotificationFilter } : {}),
    ...(entry.readNotificationFilter
      ? { readNotificationFilter: entry.readNotificationFilter }
      : {}),
    ...(entry.createHandoff ? { createHandoff: entry.createHandoff } : {}),
    ...(entry.claimHandoff ? { claimHandoff: entry.claimHandoff } : {}),
    ...(entry.fetchHandoffDetail ? { fetchHandoffDetail: entry.fetchHandoffDetail } : {}),
    ...(entry.addHandoffAnnotation ? { addHandoffAnnotation: entry.addHandoffAnnotation } : {}),
    ...(entry.resolveHandoffAnnotation
      ? { resolveHandoffAnnotation: entry.resolveHandoffAnnotation }
      : {}),
    ...(entry.probeCrossHost ? { probeCrossHost: entry.probeCrossHost } : {}),
    ...(entry.preflightCrossHost ? { preflightCrossHost: entry.preflightCrossHost } : {}),
    ...(entry.startCrossHostExport ? { startCrossHostExport: entry.startCrossHostExport } : {}),
    ...(entry.pullCrossHostArchiveChunk
      ? { pullCrossHostArchiveChunk: entry.pullCrossHostArchiveChunk }
      : {}),
    ...(entry.pullCrossHostArchiveChunkBin
      ? { pullCrossHostArchiveChunkBin: entry.pullCrossHostArchiveChunkBin }
      : {}),
    ...(entry.stageCrossHostArchiveChunk
      ? { stageCrossHostArchiveChunk: entry.stageCrossHostArchiveChunk }
      : {}),
    ...(entry.stageCrossHostArchiveChunkBin
      ? { stageCrossHostArchiveChunkBin: entry.stageCrossHostArchiveChunkBin }
      : {}),
    ...(entry.startCrossHostImport ? { startCrossHostImport: entry.startCrossHostImport } : {}),
    ...(entry.getCrossHostJobStatus ? { getCrossHostJobStatus: entry.getCrossHostJobStatus } : {}),
    ...(entry.getCrossHostStatus ? { getCrossHostStatus: entry.getCrossHostStatus } : {}),
    ...(entry.commitCrossHostSource ? { commitCrossHostSource: entry.commitCrossHostSource } : {}),
    ...(entry.unlockCrossHostWorkspace
      ? { unlockCrossHostWorkspace: entry.unlockCrossHostWorkspace }
      : {}),
    ...(entry.startCrossHostTransfer
      ? { startCrossHostTransfer: entry.startCrossHostTransfer }
      : {}),
    ...(entry.openHandoffPanel ? { openHandoffPanel: entry.openHandoffPanel } : {}),
    ...(entry.readSoundSettings ? { readSoundSettings: entry.readSoundSettings } : {}),
    ...(entry.syncSoundAlerts ? { syncSoundAlerts: entry.syncSoundAlerts } : {}),
    ...(entry.getNamingStatus ? { getNamingStatus: entry.getNamingStatus } : {}),
    ...(entry.previewNaming ? { previewNaming: entry.previewNaming } : {}),
    ...(entry.applyWorkspaceNaming ? { applyWorkspaceNaming: entry.applyWorkspaceNaming } : {}),
    ...(entry.applyAgentNaming ? { applyAgentNaming: entry.applyAgentNaming } : {}),
    ...(entry.lockWorkspaceNaming ? { lockWorkspaceNaming: entry.lockWorkspaceNaming } : {}),
    ...(entry.batchNamingWorkspaces ? { batchNamingWorkspaces: entry.batchNamingWorkspaces } : {}),
    ...(entry.syncNamingSettings ? { syncNamingSettings: entry.syncNamingSettings } : {}),
    openUsageScreen: entry.openUsageScreen,
    openSettingsScreen: entry.openSettingsScreen,
    ...(entry.listBots ? { listBots: entry.listBots } : {}),
    ...(entry.getBotInbox ? { getBotInbox: entry.getBotInbox } : {}),
    ...(entry.getBot ? { getBot: entry.getBot } : {}),
    ...(entry.createBot ? { createBot: entry.createBot } : {}),
    ...(entry.updateBot ? { updateBot: entry.updateBot } : {}),
    ...(entry.deleteBot ? { deleteBot: entry.deleteBot } : {}),
    ...(entry.ensurePrimaryBot ? { ensurePrimaryBot: entry.ensurePrimaryBot } : {}),
    ...(entry.readBotBrain ? { readBotBrain: entry.readBotBrain } : {}),
    ...(entry.saveBotBrain ? { saveBotBrain: entry.saveBotBrain } : {}),
    ...(entry.searchBotMemory ? { searchBotMemory: entry.searchBotMemory } : {}),
    ...(entry.deleteBotMemory ? { deleteBotMemory: entry.deleteBotMemory } : {}),
    ...(entry.uploadBotAvatar ? { uploadBotAvatar: entry.uploadBotAvatar } : {}),
    ...(entry.createBotThread ? { createBotThread: entry.createBotThread } : {}),
    ...(entry.sendBotMessage ? { sendBotMessage: entry.sendBotMessage } : {}),
    ...(entry.markBotRead ? { markBotRead: entry.markBotRead } : {}),
    ...(entry.listMcpRegistry ? { listMcpRegistry: entry.listMcpRegistry } : {}),
    ...(entry.upsertMcpTemplate ? { upsertMcpTemplate: entry.upsertMcpTemplate } : {}),
    ...(entry.removeMcpTemplate ? { removeMcpTemplate: entry.removeMcpTemplate } : {}),
    ...(entry.testMcpTemplate ? { testMcpTemplate: entry.testMcpTemplate } : {}),
    ...(entry.saveBotSkill ? { saveBotSkill: entry.saveBotSkill } : {}),
    ...(entry.deleteBotSkill ? { deleteBotSkill: entry.deleteBotSkill } : {}),
    ...(entry.readBotSkillFile ? { readBotSkillFile: entry.readBotSkillFile } : {}),
    ...(entry.getBuiltinSkillsStatus
      ? { getBuiltinSkillsStatus: entry.getBuiltinSkillsStatus }
      : {}),
    ...(entry.installBuiltinSkills ? { installBuiltinSkills: entry.installBuiltinSkills } : {}),
    ...(entry.saveBotSkillFile ? { saveBotSkillFile: entry.saveBotSkillFile } : {}),
    ...(entry.deleteBotSkillFile ? { deleteBotSkillFile: entry.deleteBotSkillFile } : {}),
    ...(entry.getBotProfile ? { getBotProfile: entry.getBotProfile } : {}),
    ...(entry.saveBotProfile ? { saveBotProfile: entry.saveBotProfile } : {}),
    ...(entry.readBotKnowledge ? { readBotKnowledge: entry.readBotKnowledge } : {}),
    ...(entry.readBotProgressReport ? { readBotProgressReport: entry.readBotProgressReport } : {}),
    ...(entry.saveBotKnowledge ? { saveBotKnowledge: entry.saveBotKnowledge } : {}),
    ...(entry.deleteBotKnowledge ? { deleteBotKnowledge: entry.deleteBotKnowledge } : {}),
    ...(entry.moveBotKnowledge ? { moveBotKnowledge: entry.moveBotKnowledge } : {}),
    ...(entry.foldBotMemory ? { foldBotMemory: entry.foldBotMemory } : {}),
    ...(entry.triggerBotRun ? { triggerBotRun: entry.triggerBotRun } : {}),
    ...(entry.toggleBotSchedule ? { toggleBotSchedule: entry.toggleBotSchedule } : {}),
    ...(entry.rerunBotSchedule ? { rerunBotSchedule: entry.rerunBotSchedule } : {}),
    ...(entry.cancelWorkspaceAgent ? { cancelWorkspaceAgent: entry.cancelWorkspaceAgent } : {}),
    ...(entry.resetBotGuardrail ? { resetBotGuardrail: entry.resetBotGuardrail } : {}),
    ...(entry.testBotWebhook ? { testBotWebhook: entry.testBotWebhook } : {}),
    ...(entry.updateBotThread ? { updateBotThread: entry.updateBotThread } : {}),
    ...(entry.batchArchiveBotThreads
      ? { batchArchiveBotThreads: entry.batchArchiveBotThreads }
      : {}),
    ...(entry.resolveBotEvolution ? { resolveBotEvolution: entry.resolveBotEvolution } : {}),
    ...(entry.previewHubBlueprint ? { previewHubBlueprint: entry.previewHubBlueprint } : {}),
    ...(entry.applyHubBlueprint ? { applyHubBlueprint: entry.applyHubBlueprint } : {}),
    ...(entry.detachHubBinding ? { detachHubBinding: entry.detachHubBinding } : {}),
    ...(entry.promoteHubSkill ? { promoteHubSkill: entry.promoteHubSkill } : {}),
    ...(entry.listPendingBotEvolutions
      ? { listPendingBotEvolutions: entry.listPendingBotEvolutions }
      : {}),
    ...(entry.listBotEvolutionHistory
      ? { listBotEvolutionHistory: entry.listBotEvolutionHistory }
      : {}),
    ...(entry.rollbackBotEvolution ? { rollbackBotEvolution: entry.rollbackBotEvolution } : {}),
    ...(entry.batchAcceptBotEvolutions
      ? { batchAcceptBotEvolutions: entry.batchAcceptBotEvolutions }
      : {}),
    ...(entry.batchDecideBotEvolutions
      ? { batchDecideBotEvolutions: entry.batchDecideBotEvolutions }
      : {}),
    ...(entry.optimizeText ? { optimizeText: entry.optimizeText } : {}),
    ...(entry.listProviders ? { listProviders: entry.listProviders } : {}),
    ...(entry.listProviderModels ? { listProviderModels: entry.listProviderModels } : {}),
    ...(entry.refreshProviders ? { refreshProviders: entry.refreshProviders } : {}),
    ...(entry.openBotWorkbench ? { openBotWorkbench: entry.openBotWorkbench } : {}),
    ...(entry.openBotGraph ? { openBotGraph: entry.openBotGraph } : {}),
    ...(entry.openBotLearning ? { openBotLearning: entry.openBotLearning } : {}),
    ...(entry.openBotTasks ? { openBotTasks: entry.openBotTasks } : {}),
    ...(entry.getBotTopology ? { getBotTopology: entry.getBotTopology } : {}),
    ...(entry.getBotTaskFlow ? { getBotTaskFlow: entry.getBotTaskFlow } : {}),
    ...(entry.threadReplyAndDispatch
      ? { threadReplyAndDispatch: entry.threadReplyAndDispatch }
      : {}),
    ...(entry.taskAction ? { taskAction: entry.taskAction } : {}),
    ...(entry.directDelegate ? { directDelegate: entry.directDelegate } : {}),
    ...(entry.listBotTasks ? { listBotTasks: entry.listBotTasks } : {}),
    ...(entry.getBotTask ? { getBotTask: entry.getBotTask } : {}),
    ...(entry.fetchBotDelegation ? { fetchBotDelegation: entry.fetchBotDelegation } : {}),
    ...(entry.nudgeBotDelegation ? { nudgeBotDelegation: entry.nudgeBotDelegation } : {}),
    ...(entry.cancelBotDelegation ? { cancelBotDelegation: entry.cancelBotDelegation } : {}),
    ...(entry.listBotTaskDecisions ? { listBotTaskDecisions: entry.listBotTaskDecisions } : {}),
    ...(entry.confirmBotDecision ? { confirmBotDecision: entry.confirmBotDecision } : {}),
    ...(entry.overrideBotDecision ? { overrideBotDecision: entry.overrideBotDecision } : {}),
    ...(entry.createBotTask ? { createBotTask: entry.createBotTask } : {}),
    ...(entry.updateBotTask ? { updateBotTask: entry.updateBotTask } : {}),
    ...(entry.linkBotTask ? { linkBotTask: entry.linkBotTask } : {}),
    ...(entry.dispatchBotTask ? { dispatchBotTask: entry.dispatchBotTask } : {}),
    ...(entry.getAgentBots ? { getAgentBots: entry.getAgentBots } : {}),
    ...(entry.setAgentBots ? { setAgentBots: entry.setAgentBots } : {}),
    latestSnapshot: entry.latestSnapshot,
    ...(entry.latestSnapshotActorKey !== undefined
      ? { latestSnapshotActorKey: entry.latestSnapshotActorKey }
      : {}),
  });
}

function makeBotNameCacheKey(hostId: string, botId: string): string {
  return `${hostId}\u0000${botId}`;
}

export function cacheBotName(
  hostId: string | undefined | null,
  botId: string,
  name: string | undefined | null,
): void {
  const cleanBotId = typeof botId === "string" ? botId.trim() : "";
  const cleanName = typeof name === "string" ? name.trim() : "";
  if (!cleanBotId || !cleanName) {
    return;
  }
  const state = getRegistryState();
  const cleanHostId = typeof hostId === "string" ? hostId.trim() : "";
  if (cleanHostId) {
    state.botNameCache!.set(makeBotNameCacheKey(cleanHostId, cleanBotId), cleanName);
  }
  state.botNameFallbackCache!.set(cleanBotId, cleanName);
}

export function getCachedBotName(hostId: string | undefined | null, botId: string): string | null {
  const cleanBotId = typeof botId === "string" ? botId.trim() : "";
  if (!cleanBotId) {
    return null;
  }
  const state = getRegistryState();
  const cleanHostId = typeof hostId === "string" ? hostId.trim() : "";
  if (cleanHostId) {
    const exact = state.botNameCache!.get(makeBotNameCacheKey(cleanHostId, cleanBotId));
    if (exact) {
      return exact;
    }
  }
  return state.botNameFallbackCache!.get(cleanBotId) ?? null;
}

export function clearCachedBotNames(): void {
  const state = getRegistryState();
  state.botNameCache?.clear();
  state.botNameFallbackCache?.clear();
}

export function setPreferredSnapshotActorMemberId(actorMemberId: string | null): void {
  const state = getRegistryState();
  state.preferredSnapshotActorMemberId = actorMemberId;
}

export function getPreferredSnapshotActorMemberId(): string | null {
  return getRegistryState().preferredSnapshotActorMemberId ?? null;
}

function rebuildAndEmitHostSnapshot(state: GlobalRegistryV1State): void {
  const nextList: TeamCollabHostEntry[] = [];
  for (const record of state.instances.values()) {
    const prevFrozen = record.frozenEntry;
    if (
      prevFrozen &&
      prevFrozen.hostId === record.entry.hostId &&
      prevFrozen.latestSnapshot === record.entry.latestSnapshot &&
      prevFrozen.latestSnapshotActorKey === record.entry.latestSnapshotActorKey
    ) {
      nextList.push(prevFrozen);
    } else {
      const frozen = freezeHostEntry(record.entry);
      record.frozenEntry = frozen;
      nextList.push(frozen);
    }
  }
  const prevSnapshot = state.snapshot;
  if (
    prevSnapshot.length === nextList.length &&
    prevSnapshot.every((item, idx) => item === nextList[idx])
  ) {
    return;
  }
  state.snapshot = Object.freeze(nextList);
  for (const listener of state.listeners) {
    listener();
  }
}

function mergePartialSnapshot(
  previous: TeamCollabSidebarSnapshotOutput | null,
  incoming: TeamCollabSidebarSnapshotOutput,
  workspaceIds: readonly string[] | undefined,
): TeamCollabSidebarSnapshotOutput {
  if (!previous || workspaceIds === undefined) {
    return incoming;
  }

  const updatedIds = new Set(workspaceIds);
  const usageMap = new Map(previous.workspaceUsage.map((u) => [u.workspaceId, u]));
  const interactionMap = new Map(
    (previous.workspaceInteractions ?? []).map((item) => [item.workspaceId, item]),
  );
  const guardMap = new Map(previous.workspaceGuards.map((g) => [g.workspaceId, g]));
  const handoffMap = new Map((previous.handoffs ?? []).map((h) => [h.workspaceId, h]));
  const botMap = new Map((previous.workspaceBots ?? []).map((b) => [b.workspaceId, b]));

  for (const id of updatedIds) {
    usageMap.delete(id);
    interactionMap.delete(id);
    guardMap.delete(id);
    handoffMap.delete(id);
    botMap.delete(id);
  }
  for (const u of incoming.workspaceUsage) {
    usageMap.set(u.workspaceId, u);
  }
  for (const item of incoming.workspaceInteractions ?? []) {
    interactionMap.set(item.workspaceId, item);
  }
  for (const g of incoming.workspaceGuards) {
    guardMap.set(g.workspaceId, g);
  }
  for (const h of incoming.handoffs ?? []) {
    handoffMap.set(h.workspaceId, h);
  }
  for (const b of incoming.workspaceBots ?? []) {
    botMap.set(b.workspaceId, b);
  }

  const mergedBudgetStatuses = incoming.budgetStatuses ?? previous.budgetStatuses;
  const mergedHandoffs =
    incoming.handoffs !== undefined || previous.handoffs !== undefined
      ? Array.from(handoffMap.values())
      : undefined;
  const mergedInteractions =
    incoming.workspaceInteractions !== undefined || previous.workspaceInteractions !== undefined
      ? Array.from(interactionMap.values())
      : undefined;
  const mergedWorkspaceBots =
    incoming.workspaceBots !== undefined || previous.workspaceBots !== undefined
      ? Array.from(botMap.values())
      : undefined;
  const mergedBotCatalog = incoming.botCatalog ?? previous.botCatalog;
  const mergedLabelColors = incoming.labelColors ?? previous.labelColors;
  const mergedSavedViews = incoming.savedViews ?? previous.savedViews;
  const mergedMemberPrefs = incoming.memberPrefs ?? previous.memberPrefs;

  return {
    hostId: incoming.hostId,
    members: incoming.members,
    policies: incoming.policies,
    memberToday: incoming.memberToday,
    workspaceUsage: Array.from(usageMap.values()),
    ...(mergedInteractions !== undefined ? { workspaceInteractions: mergedInteractions } : {}),
    workspaceGuards: Array.from(guardMap.values()),
    ...(mergedBudgetStatuses !== undefined ? { budgetStatuses: mergedBudgetStatuses } : {}),
    ...(mergedHandoffs !== undefined ? { handoffs: mergedHandoffs } : {}),
    ...(mergedWorkspaceBots !== undefined ? { workspaceBots: mergedWorkspaceBots } : {}),
    ...(mergedBotCatalog !== undefined ? { botCatalog: mergedBotCatalog } : {}),
    ...(mergedLabelColors !== undefined ? { labelColors: mergedLabelColors } : {}),
    ...(mergedSavedViews !== undefined ? { savedViews: mergedSavedViews } : {}),
    ...(mergedMemberPrefs !== undefined ? { memberPrefs: mergedMemberPrefs } : {}),
  };
}

export function registerTeamCollabHost(
  input: RegisterTeamCollabHostInput,
): TeamCollabHostRegistration {
  const state = getRegistryState();
  const order = ++state.nextSeq;
  const instanceId = `host_inst_${order}`;
  let disposed = false;
  let snapshotRequestSeq = 0;
  let lastAppliedSeq = 0;
  const inFlightFullSnapshots = new Map<string, Promise<TeamCollabSidebarSnapshotOutput>>();
  const inFlightPartialSnapshots = new Map<string, Promise<TeamCollabSidebarSnapshotOutput>>();

  const runFetchSnapshot = async (
    workspaceIds: string[] | undefined,
    actorMemberId: string | null,
    actorKey: string,
    passOptions: boolean,
  ): Promise<TeamCollabSidebarSnapshotOutput> => {
    const reqSeq = ++snapshotRequestSeq;
    const snap = passOptions
      ? await input.fetchSnapshot(workspaceIds, { actorMemberId })
      : await input.fetchSnapshot(workspaceIds);
    if (snap?.botCatalog) {
      const snapHostId = snap.hostId || entry.hostId;
      snap.botCatalog.forEach((item) => {
        cacheBotName(snapHostId, item.botId, item.name);
      });
    }
    if (!disposed) {
      if (reqSeq < lastAppliedSeq) {
        return snap;
      }
      lastAppliedSeq = reqSeq;
      let changed = false;
      if (entry.hostId === null && snap.hostId) {
        entry.hostId = snap.hostId;
        clearHostCrossHostCapability(state, snap.hostId);
        changed = true;
      }
      if (entry.latestSnapshotActorKey !== actorKey) {
        entry.latestSnapshotActorKey = actorKey;
        changed = true;
      }
      const nextSnapshot = mergePartialSnapshot(entry.latestSnapshot, snap, workspaceIds);
      if (!snapshotsEqual(entry.latestSnapshot, nextSnapshot)) {
        entry.latestSnapshot = nextSnapshot;
        changed = true;
      }
      if (changed) {
        rebuildAndEmitHostSnapshot(state);
      }
    }
    return snap;
  };

  let initialActorKey: string | null = null;
  if (input.latestSnapshotActorKey !== undefined) {
    initialActorKey = input.latestSnapshotActorKey;
  } else if (input.latestSnapshot) {
    initialActorKey = "";
  }
  const entry: TeamCollabHostEntry = {
    hostId: input.hostId,
    latestSnapshot: input.latestSnapshot ?? null,
    latestSnapshotActorKey: initialActorKey,
    assignWorkspace: (workspaceId, memberId) => input.assignWorkspace(workspaceId, memberId),
    fetchSnapshot: (workspaceIds, options) => {
      const preferredActor = state.preferredSnapshotActorMemberId ?? null;
      const effectiveActor =
        options?.actorMemberId !== undefined ? options.actorMemberId : preferredActor;
      const actorKey = (effectiveActor ?? "").trim().toLowerCase();
      const passOptions = options !== undefined || preferredActor !== null;

      if (workspaceIds === undefined) {
        const existingFull = inFlightFullSnapshots.get(actorKey);
        if (existingFull) {
          return existingFull;
        }
        const promise = runFetchSnapshot(undefined, effectiveActor, actorKey, passOptions).finally(
          () => {
            if (inFlightFullSnapshots.get(actorKey) === promise) {
              inFlightFullSnapshots.delete(actorKey);
            }
          },
        );
        inFlightFullSnapshots.set(actorKey, promise);
        return promise;
      }
      const key = `${actorKey}\u0001${[...workspaceIds].sort().join("\u0000")}`;
      const existing = inFlightPartialSnapshots.get(key);
      if (existing) {
        return existing;
      }
      const promise = runFetchSnapshot(workspaceIds, effectiveActor, actorKey, passOptions).finally(
        () => {
          if (inFlightPartialSnapshots.get(key) === promise) {
            inFlightPartialSnapshots.delete(key);
          }
        },
      );
      inFlightPartialSnapshots.set(key, promise);
      return promise;
    },
    ...(input.saveSavedViews
      ? {
          saveSavedViews: async (views) => {
            const res = await input.saveSavedViews!(views);
            if (
              !disposed &&
              entry.latestSnapshot &&
              !deepJsonEqual(entry.latestSnapshot.savedViews, res.savedViews)
            ) {
              entry.latestSnapshot = {
                ...entry.latestSnapshot,
                savedViews: res.savedViews,
              };
              rebuildAndEmitHostSnapshot(state);
            }
            return res;
          },
        }
      : {}),
    ...(input.saveMemberPrefs
      ? {
          saveMemberPrefs: async (prefs) => {
            const res = await input.saveMemberPrefs!(prefs);
            if (!disposed && entry.latestSnapshot) {
              const targetKey = normalizeMemberPrefsKey(res.prefs.memberId);
              const existingList = entry.latestSnapshot.memberPrefs ?? [];
              let updated = false;
              const nextList = existingList.map((item) => {
                if (normalizeMemberPrefsKey(item.memberId) === targetKey) {
                  updated = true;
                  return mergeMemberSyncedPreferences(item, res.prefs);
                }
                return item;
              });
              if (!updated && targetKey) {
                nextList.push(res.prefs);
              }
              nextList.sort((a, b) => a.memberId.localeCompare(b.memberId));
              if (!deepJsonEqual(existingList, nextList)) {
                entry.latestSnapshot = {
                  ...entry.latestSnapshot,
                  memberPrefs: nextList,
                };
                rebuildAndEmitHostSnapshot(state);
              }
            }
            return res;
          },
        }
      : {}),
    ...(input.fetchTriageSnapshot
      ? {
          fetchTriageSnapshot: async (triageInput) => {
            const snap = await input.fetchTriageSnapshot!(triageInput);
            if (!disposed && entry.hostId === null && snap.hostId) {
              entry.hostId = snap.hostId;
              rebuildAndEmitHostSnapshot(state);
            }
            return snap;
          },
        }
      : {}),
    ...(input.markTriageRead
      ? { markTriageRead: (markInput) => input.markTriageRead!(markInput) }
      : {}),
    ...(input.fetchUsageLedger
      ? { fetchUsageLedger: (usageInput) => input.fetchUsageLedger!(usageInput) }
      : {}),
    ...(input.exportUsageLedger
      ? { exportUsageLedger: (exportInput) => input.exportUsageLedger!(exportInput) }
      : {}),
    ...(input.lookupModelPricing
      ? { lookupModelPricing: (lookupInput) => input.lookupModelPricing!(lookupInput) }
      : {}),
    ...(input.refreshModelPricing
      ? { refreshModelPricing: () => input.refreshModelPricing!() }
      : {}),
    ...(input.backfillUsageCost
      ? { backfillUsageCost: (backfillInput) => input.backfillUsageCost!(backfillInput) }
      : {}),
    ...(input.recordPermissionAudit
      ? { recordPermissionAudit: (auditInput) => input.recordPermissionAudit!(auditInput) }
      : {}),
    ...(input.fetchAuditEvents
      ? { fetchAuditEvents: (auditInput) => input.fetchAuditEvents!(auditInput) }
      : {}),
    ...(input.exportAuditEvents
      ? { exportAuditEvents: (auditInput) => input.exportAuditEvents!(auditInput) }
      : {}),
    ...(input.createHandoff
      ? { createHandoff: (handoffInput) => input.createHandoff!(handoffInput) }
      : {}),
    ...(input.claimHandoff
      ? { claimHandoff: (claimInput) => input.claimHandoff!(claimInput) }
      : {}),
    ...(input.fetchHandoffDetail
      ? { fetchHandoffDetail: (detailInput) => input.fetchHandoffDetail!(detailInput) }
      : {}),
    ...(input.addHandoffAnnotation
      ? { addHandoffAnnotation: (annotateInput) => input.addHandoffAnnotation!(annotateInput) }
      : {}),
    ...(input.resolveHandoffAnnotation
      ? {
          resolveHandoffAnnotation: (resolveInput) => input.resolveHandoffAnnotation!(resolveInput),
        }
      : {}),
    ...(input.probeCrossHost
      ? { probeCrossHost: (probeInput) => input.probeCrossHost!(probeInput) }
      : {}),
    ...(input.preflightCrossHost
      ? { preflightCrossHost: (preflightInput) => input.preflightCrossHost!(preflightInput) }
      : {}),
    ...(input.startCrossHostExport
      ? { startCrossHostExport: (exportInput) => input.startCrossHostExport!(exportInput) }
      : {}),
    ...(input.pullCrossHostArchiveChunk
      ? {
          pullCrossHostArchiveChunk: (pullInput) => input.pullCrossHostArchiveChunk!(pullInput),
        }
      : {}),
    ...(input.pullCrossHostArchiveChunkBin
      ? {
          pullCrossHostArchiveChunkBin: (pullBinInput) =>
            input.pullCrossHostArchiveChunkBin!(pullBinInput),
        }
      : {}),
    ...(input.stageCrossHostArchiveChunk
      ? {
          stageCrossHostArchiveChunk: (stageInput) => input.stageCrossHostArchiveChunk!(stageInput),
        }
      : {}),
    ...(input.stageCrossHostArchiveChunkBin
      ? {
          stageCrossHostArchiveChunkBin: (frame) => input.stageCrossHostArchiveChunkBin!(frame),
        }
      : {}),
    ...(input.startCrossHostImport
      ? { startCrossHostImport: (importInput) => input.startCrossHostImport!(importInput) }
      : {}),
    ...(input.getCrossHostJobStatus
      ? { getCrossHostJobStatus: (jobInput) => input.getCrossHostJobStatus!(jobInput) }
      : {}),
    ...(input.getCrossHostStatus
      ? { getCrossHostStatus: (statusInput) => input.getCrossHostStatus!(statusInput) }
      : {}),
    ...(input.commitCrossHostSource
      ? { commitCrossHostSource: (commitInput) => input.commitCrossHostSource!(commitInput) }
      : {}),
    ...(input.unlockCrossHostWorkspace
      ? { unlockCrossHostWorkspace: (unlockInput) => input.unlockCrossHostWorkspace!(unlockInput) }
      : {}),
    ...(input.startCrossHostTransfer
      ? { startCrossHostTransfer: (transferInput) => input.startCrossHostTransfer!(transferInput) }
      : {}),
    ...(input.openHandoffPanel
      ? { openHandoffPanel: (workspaceId) => input.openHandoffPanel!(workspaceId) }
      : {}),
    ...(input.readSoundSettings ? { readSoundSettings: () => input.readSoundSettings!() } : {}),
    ...(input.syncSoundAlerts
      ? { syncSoundAlerts: (soundAlerts) => input.syncSoundAlerts!(soundAlerts) }
      : {}),
    ...(input.getNamingStatus ? { getNamingStatus: () => input.getNamingStatus!() } : {}),
    ...(input.previewNaming
      ? { previewNaming: (previewIn) => input.previewNaming!(previewIn) }
      : {}),
    ...(input.applyWorkspaceNaming
      ? { applyWorkspaceNaming: (applyIn) => input.applyWorkspaceNaming!(applyIn) }
      : {}),
    ...(input.applyAgentNaming
      ? { applyAgentNaming: (applyIn) => input.applyAgentNaming!(applyIn) }
      : {}),
    ...(input.lockWorkspaceNaming
      ? { lockWorkspaceNaming: (lockIn) => input.lockWorkspaceNaming!(lockIn) }
      : {}),
    ...(input.batchNamingWorkspaces
      ? { batchNamingWorkspaces: (batchIn) => input.batchNamingWorkspaces!(batchIn) }
      : {}),
    ...(input.syncNamingSettings
      ? { syncNamingSettings: (naming) => input.syncNamingSettings!(naming) }
      : {}),
    openUsageScreen: (params) => input.openUsageScreen(params),
    openSettingsScreen: () => input.openSettingsScreen(),
    ...(input.listBots
      ? {
          listBots: async (i) => {
            const res = await input.listBots!(i);
            (res?.bots ?? []).forEach((item) => {
              cacheBotName(item.hostId || res?.hostId || entry.hostId, item.bot.id, item.bot.name);
            });
            return res;
          },
        }
      : {}),
    ...(input.getBotInbox ? { getBotInbox: (i) => input.getBotInbox!(i) } : {}),
    ...(input.getBot
      ? {
          getBot: async (i) => {
            const res = await input.getBot!(i);
            if (res?.found && res.summary) {
              cacheBotName(
                res.summary.hostId || entry.hostId,
                res.summary.bot.id,
                res.summary.bot.name,
              );
            }
            return res;
          },
        }
      : {}),
    ...(input.createBot ? { createBot: (i) => input.createBot!(i) } : {}),
    ...(input.updateBot ? { updateBot: (i) => input.updateBot!(i) } : {}),
    ...(input.deleteBot ? { deleteBot: (i) => input.deleteBot!(i) } : {}),
    ...(input.ensurePrimaryBot ? { ensurePrimaryBot: (i) => input.ensurePrimaryBot!(i) } : {}),
    ...(input.readBotBrain ? { readBotBrain: (i) => input.readBotBrain!(i) } : {}),
    ...(input.saveBotBrain ? { saveBotBrain: (i) => input.saveBotBrain!(i) } : {}),
    ...(input.searchBotMemory ? { searchBotMemory: (i) => input.searchBotMemory!(i) } : {}),
    ...(input.deleteBotMemory ? { deleteBotMemory: (i) => input.deleteBotMemory!(i) } : {}),
    ...(input.uploadBotAvatar ? { uploadBotAvatar: (i) => input.uploadBotAvatar!(i) } : {}),
    ...(input.createBotThread ? { createBotThread: (i) => input.createBotThread!(i) } : {}),
    ...(input.sendBotMessage ? { sendBotMessage: (i) => input.sendBotMessage!(i) } : {}),
    ...(input.markBotRead ? { markBotRead: (i) => input.markBotRead!(i) } : {}),
    ...(input.listMcpRegistry ? { listMcpRegistry: () => input.listMcpRegistry!() } : {}),
    ...(input.upsertMcpTemplate ? { upsertMcpTemplate: (i) => input.upsertMcpTemplate!(i) } : {}),
    ...(input.removeMcpTemplate ? { removeMcpTemplate: (i) => input.removeMcpTemplate!(i) } : {}),
    ...(input.testMcpTemplate ? { testMcpTemplate: (i) => input.testMcpTemplate!(i) } : {}),
    ...(input.saveBotSkill ? { saveBotSkill: (i) => input.saveBotSkill!(i) } : {}),
    ...(input.deleteBotSkill ? { deleteBotSkill: (i) => input.deleteBotSkill!(i) } : {}),
    ...(input.readBotSkillFile ? { readBotSkillFile: (i) => input.readBotSkillFile!(i) } : {}),
    ...(input.getBuiltinSkillsStatus
      ? { getBuiltinSkillsStatus: (i) => input.getBuiltinSkillsStatus!(i) }
      : {}),
    ...(input.installBuiltinSkills
      ? { installBuiltinSkills: (i) => input.installBuiltinSkills!(i) }
      : {}),
    ...(input.saveBotSkillFile ? { saveBotSkillFile: (i) => input.saveBotSkillFile!(i) } : {}),
    ...(input.deleteBotSkillFile
      ? { deleteBotSkillFile: (i) => input.deleteBotSkillFile!(i) }
      : {}),
    ...(input.getBotProfile ? { getBotProfile: (i) => input.getBotProfile!(i) } : {}),
    ...(input.saveBotProfile ? { saveBotProfile: (i) => input.saveBotProfile!(i) } : {}),
    ...(input.readBotKnowledge ? { readBotKnowledge: (i) => input.readBotKnowledge!(i) } : {}),
    ...(input.readBotProgressReport
      ? { readBotProgressReport: (i) => input.readBotProgressReport!(i) }
      : {}),
    ...(input.saveBotKnowledge ? { saveBotKnowledge: (i) => input.saveBotKnowledge!(i) } : {}),
    ...(input.deleteBotKnowledge
      ? { deleteBotKnowledge: (i) => input.deleteBotKnowledge!(i) }
      : {}),
    ...(input.moveBotKnowledge ? { moveBotKnowledge: (i) => input.moveBotKnowledge!(i) } : {}),
    ...(input.foldBotMemory ? { foldBotMemory: (i) => input.foldBotMemory!(i) } : {}),
    ...(input.triggerBotRun ? { triggerBotRun: (i) => input.triggerBotRun!(i) } : {}),
    ...(input.toggleBotSchedule ? { toggleBotSchedule: (i) => input.toggleBotSchedule!(i) } : {}),
    ...(input.rerunBotSchedule ? { rerunBotSchedule: (i) => input.rerunBotSchedule!(i) } : {}),
    ...(input.cancelWorkspaceAgent
      ? { cancelWorkspaceAgent: (i) => input.cancelWorkspaceAgent!(i) }
      : {}),
    ...(input.resetBotGuardrail ? { resetBotGuardrail: (i) => input.resetBotGuardrail!(i) } : {}),
    ...(input.testBotWebhook ? { testBotWebhook: (i) => input.testBotWebhook!(i) } : {}),
    ...(input.updateBotThread ? { updateBotThread: (i) => input.updateBotThread!(i) } : {}),
    ...(input.batchArchiveBotThreads
      ? { batchArchiveBotThreads: (i) => input.batchArchiveBotThreads!(i) }
      : {}),
    ...(input.resolveBotEvolution
      ? { resolveBotEvolution: (i) => input.resolveBotEvolution!(i) }
      : {}),
    ...(input.previewHubBlueprint
      ? { previewHubBlueprint: (i) => input.previewHubBlueprint!(i) }
      : {}),
    ...(input.applyHubBlueprint ? { applyHubBlueprint: (i) => input.applyHubBlueprint!(i) } : {}),
    ...(input.detachHubBinding ? { detachHubBinding: (i) => input.detachHubBinding!(i) } : {}),
    ...(input.promoteHubSkill ? { promoteHubSkill: (i) => input.promoteHubSkill!(i) } : {}),
    ...(input.listPendingBotEvolutions
      ? { listPendingBotEvolutions: (i) => input.listPendingBotEvolutions!(i) }
      : {}),
    ...(input.listBotEvolutionHistory
      ? { listBotEvolutionHistory: (i) => input.listBotEvolutionHistory!(i) }
      : {}),
    ...(input.rollbackBotEvolution
      ? { rollbackBotEvolution: (i) => input.rollbackBotEvolution!(i) }
      : {}),
    ...(input.batchAcceptBotEvolutions
      ? { batchAcceptBotEvolutions: (i) => input.batchAcceptBotEvolutions!(i) }
      : {}),
    ...(input.batchDecideBotEvolutions
      ? { batchDecideBotEvolutions: (i) => input.batchDecideBotEvolutions!(i) }
      : {}),
    ...(input.optimizeText ? { optimizeText: (i) => input.optimizeText!(i) } : {}),
    ...(input.listProviders ? { listProviders: () => input.listProviders!() } : {}),
    ...(input.listProviderModels
      ? { listProviderModels: (provider) => input.listProviderModels!(provider) }
      : {}),
    ...(input.refreshProviders ? { refreshProviders: () => input.refreshProviders!() } : {}),
    ...(input.openBotWorkbench ? { openBotWorkbench: (p) => input.openBotWorkbench!(p) } : {}),
    ...(input.openBotGraph ? { openBotGraph: (p) => input.openBotGraph!(p) } : {}),
    ...(input.openBotLearning ? { openBotLearning: (p) => input.openBotLearning!(p) } : {}),
    ...(input.openBotTasks ? { openBotTasks: (p) => input.openBotTasks!(p) } : {}),
    ...(input.getBotTopology ? { getBotTopology: (i) => input.getBotTopology!(i) } : {}),
    ...(input.getBotTaskFlow ? { getBotTaskFlow: (i) => input.getBotTaskFlow!(i) } : {}),
    ...(input.threadReplyAndDispatch
      ? { threadReplyAndDispatch: (i) => input.threadReplyAndDispatch!(i) }
      : {}),
    ...(input.taskAction ? { taskAction: (i) => input.taskAction!(i) } : {}),
    ...(input.directDelegate ? { directDelegate: (i) => input.directDelegate!(i) } : {}),
    ...(input.listBotTasks ? { listBotTasks: (i) => input.listBotTasks!(i) } : {}),
    ...(input.getBotTask ? { getBotTask: (i) => input.getBotTask!(i) } : {}),
    ...(input.fetchBotDelegation
      ? { fetchBotDelegation: (i) => input.fetchBotDelegation!(i) }
      : {}),
    ...(input.nudgeBotDelegation
      ? { nudgeBotDelegation: (i) => input.nudgeBotDelegation!(i) }
      : {}),
    ...(input.cancelBotDelegation
      ? { cancelBotDelegation: (i) => input.cancelBotDelegation!(i) }
      : {}),
    ...(input.listBotTaskDecisions
      ? { listBotTaskDecisions: (i) => input.listBotTaskDecisions!(i) }
      : {}),
    ...(input.confirmBotDecision
      ? { confirmBotDecision: (i) => input.confirmBotDecision!(i) }
      : {}),
    ...(input.overrideBotDecision
      ? { overrideBotDecision: (i) => input.overrideBotDecision!(i) }
      : {}),
    ...(input.createBotTask ? { createBotTask: (i) => input.createBotTask!(i) } : {}),
    ...(input.updateBotTask ? { updateBotTask: (i) => input.updateBotTask!(i) } : {}),
    ...(input.linkBotTask ? { linkBotTask: (i) => input.linkBotTask!(i) } : {}),
    ...(input.dispatchBotTask ? { dispatchBotTask: (i) => input.dispatchBotTask!(i) } : {}),
    ...(input.getAgentBots ? { getAgentBots: (i) => input.getAgentBots!(i) } : {}),
    ...(input.setAgentBots ? { setAgentBots: (i) => input.setAgentBots!(i) } : {}),
    ...(input.setNotificationFilter
      ? { setNotificationFilter: (filter) => input.setNotificationFilter!(filter) }
      : {}),
    ...(input.readNotificationFilter
      ? { readNotificationFilter: () => input.readNotificationFilter!() }
      : {}),
  };

  if (entry.hostId) {
    clearHostCrossHostCapability(state, entry.hostId);
  }
  state.instances.set(instanceId, { instanceId, order, entry });
  rebuildAndEmitHostSnapshot(state);

  return {
    instanceId,
    entry,
    setHostId(nextHostId: string | null) {
      if (disposed || entry.hostId === nextHostId) {
        return;
      }
      const prevHostId = entry.hostId;
      entry.hostId = nextHostId;
      clearHostCrossHostCapability(state, prevHostId);
      clearHostCrossHostCapability(state, nextHostId);
      rebuildAndEmitHostSnapshot(state);
    },
    setLatestSnapshot(
      snapshot: TeamCollabSidebarSnapshotOutput | null,
      options?: { actorMemberId?: string | null },
    ) {
      if (snapshot?.botCatalog) {
        const snapHostId = snapshot.hostId || entry.hostId;
        snapshot.botCatalog.forEach((item) => {
          cacheBotName(snapHostId, item.botId, item.name);
        });
      }
      if (disposed) {
        return;
      }
      let changed = false;
      if (entry.hostId === null && snapshot?.hostId) {
        entry.hostId = snapshot.hostId;
        clearHostCrossHostCapability(state, snapshot.hostId);
        changed = true;
      }
      if (snapshot === null) {
        if (entry.latestSnapshotActorKey !== null) {
          entry.latestSnapshotActorKey = null;
          changed = true;
        }
      } else if (options?.actorMemberId !== undefined) {
        const nextActorKey = (options.actorMemberId ?? "").trim().toLowerCase();
        if (entry.latestSnapshotActorKey !== nextActorKey) {
          entry.latestSnapshotActorKey = nextActorKey;
          changed = true;
        }
      }
      if (!snapshotsEqual(entry.latestSnapshot, snapshot)) {
        entry.latestSnapshot = snapshot;
        changed = true;
      }
      if (changed) {
        rebuildAndEmitHostSnapshot(state);
      }
    },
    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      inFlightFullSnapshots.clear();
      inFlightPartialSnapshots.clear();
      const prevHostId = entry.hostId;
      if (state.instances.delete(instanceId)) {
        clearHostCrossHostCapability(state, prevHostId);
        rebuildAndEmitHostSnapshot(state);
      }
    },
  };
}

export function getTeamCollabHosts(): readonly TeamCollabHostEntry[] {
  return getRegistryState().snapshot;
}

export function subscribeTeamCollabHosts(listener: () => void): () => void {
  const state = getRegistryState();
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

export function useTeamCollabHosts(): readonly TeamCollabHostEntry[] {
  return useSyncExternalStore(subscribeTeamCollabHosts, getTeamCollabHosts, getTeamCollabHosts);
}

export function getTeamCollabHostEntry(hostId: string): TeamCollabHostEntry | null {
  if (!hostId) {
    return null;
  }
  const snapshot = getRegistryState().snapshot;
  let matched: TeamCollabHostEntry | null = null;
  for (const item of snapshot) {
    if (item.hostId === hostId) {
      matched = item;
    }
  }
  return matched;
}

export async function refreshHostSnapshot(
  hostId: string,
  workspaceIds?: string[],
  options?: { actorMemberId?: string | null },
): Promise<TeamCollabSidebarSnapshotOutput | null> {
  const entry = getTeamCollabHostEntry(hostId);
  if (!entry) {
    return null;
  }
  return options !== undefined
    ? entry.fetchSnapshot(workspaceIds, options)
    : entry.fetchSnapshot(workspaceIds);
}

const CROSS_HOST_PRIMARY_DEMOTE_TIMEOUT_MS = 5_000;

async function withHostOpTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out`));
        }, CROSS_HOST_PRIMARY_DEMOTE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export async function demoteOtherHostPrimaryPersonalBots(params: {
  actorMemberId: string;
  promotedHostId: string;
  knownSummaries?: readonly BotRuntimeSummary[];
  failedListHostIds?: ReadonlySet<string>;
  skipHostIds?: ReadonlySet<string>;
}): Promise<{ demoteWarning: boolean }> {
  const actorKey = params.actorMemberId.trim().toLowerCase();
  if (!actorKey) {
    return { demoteWarning: false };
  }

  let demoteWarning = Array.from(params.failedListHostIds ?? []).some(
    (hid) => hid !== params.promotedHostId && !params.skipHostIds?.has(hid),
  );

  const staleByHost = new Map<string, Set<string>>();
  const knownHostIds = new Set<string>();
  if (params.knownSummaries) {
    for (const s of params.knownSummaries) {
      knownHostIds.add(s.hostId);
      if (
        s.hostId !== params.promotedHostId &&
        !params.skipHostIds?.has(s.hostId) &&
        s.bot.scope === "personal" &&
        s.bot.isPrimaryPersonalBot &&
        s.bot.ownerMemberId.trim().toLowerCase() === actorKey
      ) {
        const set = staleByHost.get(s.hostId) ?? new Set<string>();
        set.add(s.bot.id);
        staleByHost.set(s.hostId, set);
      }
    }
  }

  const otherHosts = getTeamCollabHosts().filter(
    (h) =>
      h.hostId &&
      h.hostId !== params.promotedHostId &&
      !params.skipHostIds?.has(h.hostId) &&
      !knownHostIds.has(h.hostId),
  );
  if (otherHosts.length > 0) {
    const probes = await Promise.allSettled(
      otherHosts.map(async (host) => {
        if (!host.listBots) {
          return { hostId: host.hostId!, ids: [] as string[] };
        }
        const res = await withHostOpTimeout(
          host.listBots({ actorMemberId: params.actorMemberId }),
          `listBots(${host.hostId})`,
        );
        const ids = (res.bots ?? [])
          .filter(
            (b) =>
              b.bot.scope === "personal" &&
              b.bot.isPrimaryPersonalBot &&
              b.bot.ownerMemberId.trim().toLowerCase() === actorKey,
          )
          .map((b) => b.bot.id);
        return { hostId: host.hostId!, ids };
      }),
    );
    for (const probe of probes) {
      if (probe.status === "rejected") {
        demoteWarning = true;
        continue;
      }
      if (probe.value.ids.length > 0) {
        const set = staleByHost.get(probe.value.hostId) ?? new Set<string>();
        for (const id of probe.value.ids) {
          set.add(id);
        }
        staleByHost.set(probe.value.hostId, set);
      }
    }
  }

  const targets: Array<{ hostId: string; botId: string }> = [];
  for (const [hostId, ids] of staleByHost.entries()) {
    for (const botId of ids) {
      targets.push({ hostId, botId });
    }
  }
  if (targets.length > 0) {
    const demoteResults = await Promise.allSettled(
      targets.map(async ({ hostId, botId }) => {
        const otherEntry = getTeamCollabHostEntry(hostId);
        if (!otherEntry?.updateBot) {
          throw new Error(`Host ${hostId} unavailable`);
        }
        await withHostOpTimeout(
          otherEntry.updateBot({
            botId,
            actorMemberId: params.actorMemberId,
            isPrimaryPersonalBot: false,
          }),
          `updateBot(${hostId}:${botId})`,
        );
      }),
    );
    if (demoteResults.some((r) => r.status === "rejected")) {
      demoteWarning = true;
    }
  }

  return { demoteWarning };
}

const UNSUPPORTED_HANDOFF_RPC_PATTERNS: readonly RegExp[] = [
  /unknown\s+(?:plugin\s+)?(?:rpc|method)/i,
  /rpc\s+not\s+found/i,
  /no\s+handler/i,
  /not\s+registered/i,
  /unhandled\s+(?:rpc|method)/i,
  /method\s+not\s+found/i,
  /unsupported\s+(?:rpc|method)/i,
  /team_collab\.handoff\./i,
];

export function isHandoffRpcUnsupportedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (!message) {
    return false;
  }
  return UNSUPPORTED_HANDOFF_RPC_PATTERNS.some((re) => re.test(message));
}

export function getHostCrossHostCapability(hostId: string): HostCrossHostCapabilityEntry {
  if (!hostId) {
    return UNKNOWN_CAPABILITY_ENTRY;
  }
  return getRegistryState().crossHostCapabilities.get(hostId) ?? UNKNOWN_CAPABILITY_ENTRY;
}

function getCrossHostCapabilitiesSnapshot(): ReadonlyMap<string, HostCrossHostCapabilityEntry> {
  return getRegistryState().crossHostCapabilitySnapshot;
}

export function subscribeHostCrossHostCapabilities(listener: () => void): () => void {
  const state = getRegistryState();
  state.capabilityListeners.add(listener);
  return () => {
    state.capabilityListeners.delete(listener);
  };
}

export function useHostCrossHostCapabilities(): ReadonlyMap<string, HostCrossHostCapabilityEntry> {
  return useSyncExternalStore(
    subscribeHostCrossHostCapabilities,
    getCrossHostCapabilitiesSnapshot,
    getCrossHostCapabilitiesSnapshot,
  );
}

export function invalidateHostCrossHostCapability(hostId?: string): void {
  const state = getRegistryState();
  if (hostId) {
    clearHostCrossHostCapability(state, hostId);
    return;
  }
  state.inFlightHostProbes.clear();
  if (state.crossHostCapabilities.size > 0) {
    state.crossHostCapabilities.clear();
    emitCrossHostCapabilityChange(state);
  }
}

/**
 * Lazily probes whether a registered host supports cross-host handoff RPCs and
 * caches unsupported legacy hosts silently without surfacing error toasts.
 */
export async function probeHostCrossHost(
  hostId: string,
  options?: { workspaceId?: string; force?: boolean },
): Promise<HostCrossHostCapabilityEntry> {
  if (!hostId) {
    return Object.freeze({
      status: "unsupported",
      probe: null,
      checkedAtMs: Date.now(),
      error: null,
    });
  }

  const state = getRegistryState();
  const entry = getTeamCollabHostEntry(hostId);
  if (!entry) {
    return UNKNOWN_CAPABILITY_ENTRY;
  }

  const workspaceId = options?.workspaceId?.trim() || undefined;
  const cached = state.crossHostCapabilities.get(hostId);

  if (!options?.force && cached) {
    if (cached.status === "unsupported") {
      return cached;
    }
    if (!workspaceId && cached.status === "supported") {
      return cached;
    }
  }

  if (!entry.probeCrossHost) {
    return setHostCrossHostCapabilityEntry(state, hostId, {
      status: "unsupported",
      probe: null,
      checkedAtMs: Date.now(),
      error: null,
    });
  }

  const runProbe = async (): Promise<HostCrossHostCapabilityEntry> => {
    try {
      const res = await entry.probeCrossHost!(workspaceId ? { workspaceId } : {});
      if (res.supported === false) {
        return setHostCrossHostCapabilityEntry(state, hostId, {
          status: "unsupported",
          probe: res,
          checkedAtMs: Date.now(),
          error: null,
        });
      }
      return setHostCrossHostCapabilityEntry(state, hostId, {
        status: "supported",
        probe: res,
        checkedAtMs: Date.now(),
        error: null,
      });
    } catch (error) {
      if (isHandoffRpcUnsupportedError(error)) {
        return setHostCrossHostCapabilityEntry(state, hostId, {
          status: "unsupported",
          probe: null,
          checkedAtMs: Date.now(),
          error: null,
        });
      }
      return Object.freeze({
        status: "unknown",
        probe: null,
        checkedAtMs: Date.now(),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  if (workspaceId || options?.force) {
    return runProbe();
  }

  const inFlight = state.inFlightHostProbes.get(hostId);
  if (inFlight) {
    return inFlight;
  }

  const promise = runProbe().finally(() => {
    if (state.inFlightHostProbes.get(hostId) === promise) {
      state.inFlightHostProbes.delete(hostId);
    }
  });
  state.inFlightHostProbes.set(hostId, promise);
  return promise;
}

export type HostHandoffCallResult<T> =
  | { readonly supported: true; readonly data: T }
  | {
      readonly supported: false;
      readonly readOnly: true;
      readonly reason: string;
      readonly fallbackBrief: WorkspaceHandoffBrief | null;
    };

function findFallbackHandoffBrief(
  entry: TeamCollabHostEntry | null,
  workspaceId: string,
): WorkspaceHandoffBrief | null {
  return entry?.latestSnapshot?.handoffs?.find((h) => h.workspaceId === workspaceId) ?? null;
}

export async function callHostHandoffDetail(
  hostId: string,
  input: TeamCollabHandoffDetailInput,
): Promise<HostHandoffCallResult<TeamCollabHandoffDetailOutput>> {
  const entry = getTeamCollabHostEntry(hostId);
  const fallbackBrief = findFallbackHandoffBrief(entry, input.workspaceId);
  if (!entry?.fetchHandoffDetail) {
    return {
      supported: false,
      readOnly: true,
      reason: `Host ${hostId} does not support handoff detail RPC`,
      fallbackBrief,
    };
  }
  try {
    const data = await entry.fetchHandoffDetail(input);
    return { supported: true, data };
  } catch (error) {
    if (isHandoffRpcUnsupportedError(error)) {
      return {
        supported: false,
        readOnly: true,
        reason: error instanceof Error ? error.message : String(error),
        fallbackBrief,
      };
    }
    throw error;
  }
}

export async function callHostHandoffCreate(
  hostId: string,
  input: TeamCollabHandoffCreateInput,
): Promise<HostHandoffCallResult<TeamCollabHandoffCreateOutput>> {
  const entry = getTeamCollabHostEntry(hostId);
  const fallbackBrief = findFallbackHandoffBrief(entry, input.workspaceId);
  if (!entry?.createHandoff) {
    return {
      supported: false,
      readOnly: true,
      reason: `Host ${hostId} does not support handoff creation RPC`,
      fallbackBrief,
    };
  }
  try {
    const data = await entry.createHandoff(input);
    return { supported: true, data };
  } catch (error) {
    if (isHandoffRpcUnsupportedError(error)) {
      return {
        supported: false,
        readOnly: true,
        reason: error instanceof Error ? error.message : String(error),
        fallbackBrief,
      };
    }
    throw error;
  }
}

export async function callHostHandoffClaim(
  hostId: string,
  input: TeamCollabHandoffClaimInput,
): Promise<HostHandoffCallResult<TeamCollabHandoffClaimOutput>> {
  const entry = getTeamCollabHostEntry(hostId);
  const fallbackBrief = findFallbackHandoffBrief(entry, input.workspaceId);
  if (!entry?.claimHandoff) {
    return {
      supported: false,
      readOnly: true,
      reason: `Host ${hostId} does not support handoff claim RPC`,
      fallbackBrief,
    };
  }
  try {
    const data = await entry.claimHandoff(input);
    return { supported: true, data };
  } catch (error) {
    if (isHandoffRpcUnsupportedError(error)) {
      return {
        supported: false,
        readOnly: true,
        reason: error instanceof Error ? error.message : String(error),
        fallbackBrief,
      };
    }
    throw error;
  }
}

export async function callHostHandoffAnnotate(
  hostId: string,
  input: TeamCollabHandoffAnnotateInput,
): Promise<HostHandoffCallResult<TeamCollabHandoffAnnotateOutput>> {
  const entry = getTeamCollabHostEntry(hostId);
  const fallbackBrief = findFallbackHandoffBrief(entry, input.workspaceId);
  if (!entry?.addHandoffAnnotation) {
    return {
      supported: false,
      readOnly: true,
      reason: `Host ${hostId} does not support handoff annotation RPC`,
      fallbackBrief,
    };
  }
  try {
    const data = await entry.addHandoffAnnotation(input);
    return { supported: true, data };
  } catch (error) {
    if (isHandoffRpcUnsupportedError(error)) {
      return {
        supported: false,
        readOnly: true,
        reason: error instanceof Error ? error.message : String(error),
        fallbackBrief,
      };
    }
    throw error;
  }
}

export async function callHostHandoffResolveAnnotation(
  hostId: string,
  input: TeamCollabHandoffResolveAnnotationInput,
): Promise<HostHandoffCallResult<TeamCollabHandoffResolveAnnotationOutput>> {
  const entry = getTeamCollabHostEntry(hostId);
  const fallbackBrief = findFallbackHandoffBrief(entry, input.workspaceId);
  if (!entry?.resolveHandoffAnnotation) {
    return {
      supported: false,
      readOnly: true,
      reason: `Host ${hostId} does not support handoff resolve annotation RPC`,
      fallbackBrief,
    };
  }
  try {
    const data = await entry.resolveHandoffAnnotation(input);
    return { supported: true, data };
  } catch (error) {
    if (isHandoffRpcUnsupportedError(error)) {
      return {
        supported: false,
        readOnly: true,
        reason: error instanceof Error ? error.message : String(error),
        fallbackBrief,
      };
    }
    throw error;
  }
}

export function openHostHandoffPanel(hostId: string, workspaceId: string): boolean {
  const entry = getTeamCollabHostEntry(hostId);
  if (!entry?.openHandoffPanel) {
    return false;
  }
  entry.openHandoffPanel(workspaceId);
  return true;
}

export function notifyTeamBotsChanged(): void {
  const listeners = getRegistryState().botChangeListeners;
  if (!listeners || listeners.size === 0) return;
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors
    }
  }
}

export function subscribeTeamBotsChanged(listener: () => void): () => void {
  const state = getRegistryState();
  if (!(state.botChangeListeners instanceof Set)) {
    state.botChangeListeners = new Set();
  }
  state.botChangeListeners.add(listener);
  return () => {
    state.botChangeListeners?.delete(listener);
  };
}

export function notifyBotTasksChanged(): void {
  const listeners = getRegistryState().botTaskChangeListeners;
  if (!listeners || listeners.size === 0) return;
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors
    }
  }
}

export function subscribeBotTasksChanged(listener: () => void): () => void {
  const state = getRegistryState();
  if (!(state.botTaskChangeListeners instanceof Set)) {
    state.botTaskChangeListeners = new Set();
  }
  state.botTaskChangeListeners.add(listener);
  return () => {
    state.botTaskChangeListeners?.delete(listener);
  };
}

export function requestFocusBotTask(target: {
  hostId: string;
  botId: string;
  taskId: string;
  direction?: BotTaskListDirection;
}): void {
  const hostId = target.hostId.trim();
  const botId = target.botId.trim();
  const taskId = target.taskId.trim();
  if (!hostId || !botId || !taskId) return;
  const state = getRegistryState();
  state.nextSeq += 1;
  const req: FocusBotTaskRequest = Object.freeze({
    hostId,
    botId,
    taskId,
    ...(target.direction ? { direction: target.direction } : {}),
    seq: state.nextSeq,
  });
  state.pendingFocusBotTask = req;
  const listeners = state.focusBotTaskListeners;
  if (listeners && listeners.size > 0) {
    for (const listener of Array.from(listeners)) {
      try {
        listener(req);
      } catch {
        // Ignore focus listener errors
      }
    }
  }
}

export function consumePendingFocusBotTaskRequest(
  hostId: string,
  botId: string,
): FocusBotTaskRequest | null {
  const state = getRegistryState();
  const pending = state.pendingFocusBotTask;
  if (!pending) return null;
  if (pending.hostId === hostId && pending.botId === botId) {
    state.pendingFocusBotTask = null;
    state.preferredSnapshotActorMemberId = null;
    return pending;
  }
  return null;
}

export function consumePendingFocusBotTask(hostId: string, botId: string): string | null {
  return consumePendingFocusBotTaskRequest(hostId, botId)?.taskId ?? null;
}

export function subscribeFocusBotTask(listener: (req: FocusBotTaskRequest) => void): () => void {
  const state = getRegistryState();
  if (!(state.focusBotTaskListeners instanceof Set)) {
    state.focusBotTaskListeners = new Set();
  }
  state.focusBotTaskListeners.add(listener);
  return () => {
    state.focusBotTaskListeners?.delete(listener);
  };
}

export function notifyBotWorkbenchNavigation(params: {
  hostId?: string;
  botId: string;
  threadId?: string;
  inspectorTab?: BotWorkbenchInspectorTab;
  tasksDirection?: BotTaskListDirection;
  focusTaskId?: string;
}): WorkbenchNavigationRequest | null {
  const botId = params.botId.trim();
  if (!botId) return null;
  const hostId = (params.hostId ?? "").trim();
  const threadId = params.threadId?.trim() || undefined;
  const focusTaskId = params.focusTaskId?.trim() || undefined;
  const state = getRegistryState();
  state.nextSeq += 1;
  const req: WorkbenchNavigationRequest = Object.freeze({
    hostId,
    botId,
    ...(threadId ? { threadId } : {}),
    ...(params.inspectorTab ? { inspectorTab: params.inspectorTab } : {}),
    ...(params.tasksDirection ? { tasksDirection: params.tasksDirection } : {}),
    ...(focusTaskId ? { focusTaskId } : {}),
    seq: state.nextSeq,
  });
  if (!(state.lastWorkbenchNavByBot instanceof Map)) {
    state.lastWorkbenchNavByBot = new Map();
  }
  state.lastWorkbenchNavByBot.set(`${hostId}:${botId}`, req);
  const listeners = state.workbenchNavListeners;
  if (listeners && listeners.size > 0) {
    for (const listener of Array.from(listeners)) {
      try {
        listener(req);
      } catch {
        // Ignore workbench navigation listener errors
      }
    }
  }
  return req;
}

export function getLatestBotWorkbenchNavigation(
  hostId: string,
  botId: string,
): WorkbenchNavigationRequest | null {
  const cleanBotId = botId.trim();
  if (!cleanBotId) return null;
  const cleanHostId = hostId.trim();
  const map = getRegistryState().lastWorkbenchNavByBot;
  if (!(map instanceof Map)) return null;
  return map.get(`${cleanHostId}:${cleanBotId}`) ?? map.get(`:${cleanBotId}`) ?? null;
}

export function subscribeBotWorkbenchNavigation(
  listener: (req: WorkbenchNavigationRequest) => void,
): () => void {
  const state = getRegistryState();
  if (!(state.workbenchNavListeners instanceof Set)) {
    state.workbenchNavListeners = new Set();
  }
  state.workbenchNavListeners.add(listener);
  return () => {
    state.workbenchNavListeners?.delete(listener);
  };
}

export function notifyBotLearningNavigation(params?: {
  hostId?: string | null;
  botId?: string | null;
  actorMemberId?: string | null;
  target?: BotEvolutionTarget;
  proposalId?: string | null;
  mode?: "pending" | "history";
}): LearningNavigationRequest {
  const state = getRegistryState();
  state.nextSeq += 1;
  const hostId =
    typeof params?.hostId === "string" && params.hostId.trim() ? params.hostId.trim() : null;
  const botId =
    typeof params?.botId === "string" && params.botId.trim() ? params.botId.trim() : null;
  const actorMemberId =
    typeof params?.actorMemberId === "string" && params.actorMemberId.trim()
      ? params.actorMemberId.trim()
      : null;
  const proposalId =
    typeof params?.proposalId === "string" && params.proposalId.trim()
      ? params.proposalId.trim()
      : null;
  const req: LearningNavigationRequest = Object.freeze({
    hostId,
    botId,
    actorMemberId,
    ...(params?.target ? { target: params.target } : {}),
    ...(params?.mode ? { mode: params.mode } : {}),
    proposalId,
    seq: state.nextSeq,
  });
  state.lastLearningNav = req;
  const listeners = state.learningNavListeners;
  if (listeners && listeners.size > 0) {
    Array.from(listeners).forEach((listener) => {
      try {
        listener(req);
      } catch {
        // Ignore learning navigation listener errors
      }
    });
  }
  return req;
}

export function getLatestBotLearningNavigation(): LearningNavigationRequest | null {
  return getRegistryState().lastLearningNav ?? null;
}

export function subscribeBotLearningNavigation(
  listener: (req: LearningNavigationRequest) => void,
): () => void {
  const state = getRegistryState();
  if (!(state.learningNavListeners instanceof Set)) {
    state.learningNavListeners = new Set();
  }
  state.learningNavListeners.add(listener);
  return () => {
    state.learningNavListeners?.delete(listener);
  };
}

export function requestOpenBotInbox(req: OpenBotInboxRequest = {}): boolean {
  const listeners = getRegistryState().openBotInboxListeners;
  if (!listeners || listeners.size === 0) {
    return false;
  }
  const normalized: OpenBotInboxRequest = Object.freeze({
    focusInterventionKey:
      typeof req.focusInterventionKey === "string" && req.focusInterventionKey.trim()
        ? req.focusInterventionKey.trim()
        : null,
  });
  let handled = false;
  for (const listener of Array.from(listeners)) {
    try {
      listener(normalized);
      handled = true;
    } catch {
      // Ignore inbox listener errors
    }
  }
  return handled;
}

export function subscribeOpenBotInbox(listener: (req: OpenBotInboxRequest) => void): () => void {
  const state = getRegistryState();
  if (!(state.openBotInboxListeners instanceof Set)) {
    state.openBotInboxListeners = new Set();
  }
  state.openBotInboxListeners.add(listener);
  return () => {
    state.openBotInboxListeners?.delete(listener);
  };
}

export function getSharedBotSummaries(): readonly BotRuntimeSummary[] {
  return getRegistryState().sharedBotSummaries ?? EMPTY_BOT_SUMMARIES;
}

export function getSharedBotSummariesUpdatedAtMs(): number {
  return getRegistryState().sharedBotSummariesUpdatedAtMs ?? 0;
}

export function subscribeSharedBotSummaries(listener: () => void): () => void {
  const state = getRegistryState();
  if (!(state.sharedBotSummariesListeners instanceof Set)) {
    state.sharedBotSummariesListeners = new Set();
  }
  state.sharedBotSummariesListeners.add(listener);
  return () => {
    state.sharedBotSummariesListeners?.delete(listener);
  };
}

export function useSharedBotSummaries(): readonly BotRuntimeSummary[] {
  return useSyncExternalStore(
    subscribeSharedBotSummaries,
    getSharedBotSummaries,
    getSharedBotSummaries,
  );
}

export function publishSharedBotSummaries(summaries: readonly BotRuntimeSummary[]): void {
  summaries.forEach((item) => {
    cacheBotName(item.hostId, item.bot.id, item.bot.name);
  });
  const state = getRegistryState();
  state.sharedBotSummariesUpdatedAtMs = Date.now();
  const prev = state.sharedBotSummaries ?? EMPTY_BOT_SUMMARIES;
  if (deepJsonEqual(prev, summaries)) {
    return;
  }
  const next = summaries.length === 0 ? EMPTY_BOT_SUMMARIES : Object.freeze([...summaries]);
  state.sharedBotSummaries = next;
  const listeners = state.sharedBotSummariesListeners;
  if (listeners && listeners.size > 0) {
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch {
        // Ignore shared bot summary listener errors
      }
    }
  }
}

export function refreshSharedBotSummaries(options?: {
  actorMemberId?: string | null;
  force?: boolean;
  staleAfterMs?: number;
}): Promise<readonly BotRuntimeSummary[]> {
  const state = getRegistryState();
  const staleAfterMs = options?.staleAfterMs ?? 4_500;
  const current = state.sharedBotSummaries ?? EMPTY_BOT_SUMMARIES;
  if (
    !options?.force &&
    state.sharedBotSummariesInFlight &&
    state.sharedBotSummariesInFlight !== null
  ) {
    return state.sharedBotSummariesInFlight;
  }
  if (
    !options?.force &&
    (state.sharedBotSummariesUpdatedAtMs ?? 0) > 0 &&
    Date.now() - (state.sharedBotSummariesUpdatedAtMs ?? 0) < staleAfterMs
  ) {
    return Promise.resolve(current);
  }

  const capableHosts = getTeamCollabHosts().filter(
    (h) => h.hostId && typeof h.listBots === "function",
  );
  if (capableHosts.length === 0) {
    publishSharedBotSummaries(EMPTY_BOT_SUMMARIES);
    return Promise.resolve(EMPTY_BOT_SUMMARIES);
  }

  const seq = (state.sharedBotSummariesRefreshSeq ?? 0) + 1;
  state.sharedBotSummariesRefreshSeq = seq;
  const actorMemberId = options?.actorMemberId ?? undefined;

  const task = Promise.all(
    capableHosts.map(async (host) => {
      try {
        const res = await host.listBots!({ actorMemberId });
        return res.bots ?? [];
      } catch {
        return [] as BotRuntimeSummary[];
      }
    }),
  )
    .then((chunks) => {
      const merged = chunks.flat();
      if (state.sharedBotSummariesRefreshSeq === seq) {
        publishSharedBotSummaries(merged);
      }
      return getSharedBotSummaries();
    })
    .finally(() => {
      if (state.sharedBotSummariesRefreshSeq === seq) {
        state.sharedBotSummariesInFlight = null;
      }
    });

  state.sharedBotSummariesInFlight = task;
  return task;
}

export function ensureNavSourceRecorded(source?: NavHistoryEntryInput | null): void {
  if (isNavHistorySuppressed()) {
    return;
  }
  const history = getSharedNavHistory();
  if (source) {
    history.visit(source);
    return;
  }
  if (history.getCurrent()) {
    return;
  }
  const activeBot = getActiveTeamCollabBot();
  if (activeBot) {
    const botName = getCachedBotName(activeBot.hostId, activeBot.botId) ?? undefined;
    history.visit({
      kind: "bot-thread",
      hostId: activeBot.hostId,
      botId: activeBot.botId,
      ...(botName ? { botName } : {}),
      ...(activeBot.threadId ? { threadId: activeBot.threadId } : {}),
      ...(activeBot.archived !== undefined ? { archived: activeBot.archived } : {}),
    });
    return;
  }
  const activeWs = getActiveTeamCollabWorkspace();
  if (activeWs) {
    history.visit({
      kind: "workspace",
      hostId: activeWs.hostId,
      workspaceId: activeWs.workspaceId,
    });
  }
}

export function recordNavHistoryEntry(
  target: NavHistoryEntryInput,
  options?: { source?: NavHistoryEntryInput | null; skipHistory?: boolean },
): void {
  if (options?.skipHistory || isNavHistorySuppressed()) {
    return;
  }
  ensureNavSourceRecorded(options?.source);
  getSharedNavHistory().visit(target);
}

export function openWorkspaceWithHistory(
  navigation:
    | {
        openWorkspace(
          ref:
            | {
                kind: "workspace";
                key: string;
                hostId: string;
                id: string;
              }
            | { workspaceId: string; serverId?: string; focusHost?: boolean },
        ): void;
      }
    | null
    | undefined,
  params:
    | {
        kind: "workspace";
        key: string;
        hostId: string;
        id: string;
        label?: string;
      }
    | {
        kind?: undefined;
        workspaceId: string;
        serverId?: string;
        focusHost?: boolean;
        label?: string;
      },
  options?: { source?: NavHistoryEntryInput | null; skipHistory?: boolean },
): void {
  if (!navigation?.openWorkspace) {
    return;
  }
  if ("kind" in params && params.kind === "workspace") {
    recordNavHistoryEntry(
      {
        kind: "workspace",
        key: params.key,
        hostId: params.hostId,
        workspaceId: params.id,
        ...(params.label ? { label: params.label } : {}),
      },
      options,
    );
    navigation.openWorkspace({
      kind: "workspace",
      key: params.key,
      hostId: params.hostId,
      id: params.id,
    });
  } else {
    recordNavHistoryEntry(
      {
        kind: "workspace",
        ...(params.serverId ? { hostId: params.serverId } : {}),
        workspaceId: params.workspaceId,
        ...(params.label ? { label: params.label } : {}),
      },
      options,
    );
    navigation.openWorkspace({
      workspaceId: params.workspaceId,
      ...(params.serverId ? { serverId: params.serverId } : {}),
      ...(params.focusHost ? { focusHost: true } : {}),
    });
  }
}

export function openAgentWithHistory(
  navigation:
    | {
        openAgent(ref: { agentId: string; serverId?: string }): void;
      }
    | null
    | undefined,
  params: { agentId: string; serverId?: string; label?: string },
  options?: { source?: NavHistoryEntryInput | null; skipHistory?: boolean },
): void {
  if (!navigation?.openAgent) {
    return;
  }
  recordNavHistoryEntry(
    {
      kind: "agent",
      ...(params.serverId ? { hostId: params.serverId } : {}),
      agentId: params.agentId,
      ...(params.label ? { label: params.label } : {}),
    },
    options,
  );
  navigation.openAgent({
    agentId: params.agentId,
    ...(params.serverId ? { serverId: params.serverId } : {}),
  });
}

export function openScreenWithHistory(
  openScreen:
    | ((target: { screenId: string; params?: Record<string, string> }) => void)
    | null
    | undefined,
  target: {
    screenId: string;
    params?: Record<string, string>;
    hostId?: string;
    label?: string;
  },
  options?: { source?: NavHistoryEntryInput | null; skipHistory?: boolean },
): void {
  if (!openScreen) {
    return;
  }
  const hostId = target.hostId ?? target.params?.hostId;
  recordNavHistoryEntry(
    {
      kind: "screen",
      screenId: target.screenId,
      ...(hostId ? { hostId } : {}),
      ...(target.label ? { label: target.label } : {}),
      ...(target.params ? { params: target.params } : {}),
    },
    options,
  );
  openScreen({
    screenId: target.screenId,
    ...(target.params ? { params: target.params } : {}),
  });
}

export function isNavHistoryEntryDispatchable(
  entry: NavHistoryEntry,
  options?: {
    navigation?: {
      openWorkspace?: unknown;
      openAgent?: unknown;
    } | null;
    openScreen?: unknown;
    canNavigateBotThread?(entry: NavHistoryEntry): boolean;
    canNavigateWorkspace?(entry: NavHistoryEntry): boolean;
  },
): boolean {
  switch (entry.kind) {
    case "bot-thread": {
      if (!entry.botId) return false;
      if (options?.canNavigateBotThread?.(entry)) {
        return true;
      }
      const entryHost = entry.hostId ? getTeamCollabHostEntry(entry.hostId) : null;
      if (entryHost?.openBotWorkbench) return true;
      return getTeamCollabHosts().some((h) => typeof h.openBotWorkbench === "function");
    }
    case "agent": {
      return Boolean(entry.agentId && typeof options?.navigation?.openAgent === "function");
    }
    case "workspace": {
      if (options?.canNavigateWorkspace) {
        return options.canNavigateWorkspace(entry);
      }
      return Boolean(entry.workspaceId && typeof options?.navigation?.openWorkspace === "function");
    }
    case "screen": {
      if (!entry.screenId) return false;
      if (entry.screenId === NAV_BOT_GRAPH_SCREEN_ID) {
        const entryHost = entry.hostId
          ? getTeamCollabHostEntry(entry.hostId)
          : (getTeamCollabHosts()[0] ?? null);
        if (entryHost?.openBotGraph) return true;
        return getTeamCollabHosts().some((h) => typeof h.openBotGraph === "function");
      }
      if (entry.screenId === NAV_BOT_LEARNING_SCREEN_ID) {
        const entryHost = entry.hostId
          ? getTeamCollabHostEntry(entry.hostId)
          : (getTeamCollabHosts().find((h) => typeof h.openBotLearning === "function") ?? null);
        if (entryHost?.openBotLearning) return true;
        return getTeamCollabHosts().some((h) => typeof h.openBotLearning === "function");
      }
      if (entry.screenId === NAV_BOT_TASKS_SCREEN_ID) {
        const entryHost = entry.hostId
          ? getTeamCollabHostEntry(entry.hostId)
          : (getTeamCollabHosts().find((h) => typeof h.openBotTasks === "function") ?? null);
        if (entryHost?.openBotTasks) return true;
        return getTeamCollabHosts().some((h) => typeof h.openBotTasks === "function");
      }
      if (typeof options?.openScreen === "function") {
        return true;
      }
      if (entry.screenId === NAV_USAGE_SCREEN_ID) {
        const hostEntry =
          (entry.hostId ? getTeamCollabHostEntry(entry.hostId) : null) ??
          getTeamCollabHosts()[0] ??
          null;
        return Boolean(hostEntry?.openUsageScreen);
      }
      return false;
    }
    default:
      return false;
  }
}

export function navigateToNavHistoryEntry(
  entry: NavHistoryEntry,
  options?: {
    navigation?: {
      openWorkspace?(params: unknown): void;
      openAgent?(params: { agentId: string; serverId?: string }): void;
    } | null;
    openScreen?(target: { screenId: string; params?: Record<string, string> }): void;
    resolveWorkspaceRef?(entry: NavHistoryEntry): unknown | null;
    onNavigateBotThread?(entry: NavHistoryEntry): boolean | void;
  },
): boolean {
  return withNavHistorySuppression(() => {
    switch (entry.kind) {
      case "bot-thread": {
        if (!entry.botId) return false;
        if (options?.onNavigateBotThread?.(entry) === true) {
          return true;
        }
        return openHostBotWorkbench({
          hostId: entry.hostId ?? "",
          botId: entry.botId,
          ...(entry.botName ? { botName: entry.botName } : {}),
          ...(entry.threadId ? { threadId: entry.threadId } : {}),
          ...(entry.title ? { threadTitle: entry.title } : {}),
          ...(entry.archived !== undefined ? { archived: entry.archived } : {}),
          skipHistory: true,
        });
      }
      case "workspace": {
        if (!options?.navigation?.openWorkspace) return false;
        const resolvedRef = options.resolveWorkspaceRef?.(entry);
        if (resolvedRef) {
          options.navigation.openWorkspace(resolvedRef);
          return true;
        }
        if (!entry.workspaceId) return false;
        options.navigation.openWorkspace({
          workspaceId: entry.workspaceId,
          ...(entry.hostId ? { serverId: entry.hostId, focusHost: true } : {}),
        });
        return true;
      }
      case "agent": {
        if (!entry.agentId || !options?.navigation?.openAgent) return false;
        options.navigation.openAgent({
          agentId: entry.agentId,
          ...(entry.hostId ? { serverId: entry.hostId } : {}),
        });
        return true;
      }
      case "screen": {
        if (!entry.screenId) return false;
        if (entry.screenId === NAV_BOT_GRAPH_SCREEN_ID) {
          return openHostBotGraph({
            hostId: entry.hostId,
            tab: entry.params?.tab as BotGraphViewMode | undefined,
            rootTaskId: entry.params?.rootTaskId,
            taskId: entry.params?.taskId,
            focusBotId: entry.params?.focusBotId,
            actorMemberId: entry.params?.actorMemberId,
            skipHistory: true,
          });
        }
        if (entry.screenId === NAV_BOT_LEARNING_SCREEN_ID) {
          return openHostBotLearning({
            hostId: entry.hostId,
            botId: entry.params?.botId,
            actorMemberId: entry.params?.actorMemberId,
            target: entry.params?.target as BotEvolutionTarget | undefined,
            proposalId: entry.params?.proposalId,
            mode:
              entry.params?.mode === "history" || entry.params?.mode === "pending"
                ? entry.params.mode
                : undefined,
            skipHistory: true,
          });
        }
        if (entry.screenId === NAV_BOT_TASKS_SCREEN_ID) {
          return openHostBotTasks({
            hostId: entry.hostId,
            botId: entry.params?.botId,
            direction: entry.params?.direction as BotTaskListDirection | undefined,
            focusTaskId: entry.params?.focusTaskId,
            actorMemberId: entry.params?.actorMemberId,
            skipHistory: true,
          });
        }
        if (options?.openScreen) {
          options.openScreen({
            screenId: entry.screenId,
            ...(entry.params ? { params: { ...entry.params } } : {}),
          });
          return true;
        }
        const hostEntry =
          (entry.hostId ? getTeamCollabHostEntry(entry.hostId) : null) ??
          getTeamCollabHosts()[0] ??
          null;
        if (entry.screenId === NAV_USAGE_SCREEN_ID && hostEntry?.openUsageScreen) {
          hostEntry.openUsageScreen(entry.params ? { ...entry.params } : undefined);
          return true;
        }
        return false;
      }
    }
  });
}

export function openHostBotWorkbench(params: {
  hostId: string;
  botId: string;
  botName?: string;
  threadId?: string;
  threadTitle?: string;
  archived?: boolean;
  actorMemberId?: string;
  inspectorTab?: BotWorkbenchInspectorTab;
  tasksDirection?: BotTaskListDirection;
  focusTaskId?: string;
  source?: NavHistoryEntryInput | null;
  skipHistory?: boolean;
}): boolean {
  const entry = getTeamCollabHostEntry(params.hostId);
  const opener =
    entry?.openBotWorkbench ??
    getTeamCollabHosts().find((h) => typeof h.openBotWorkbench === "function")?.openBotWorkbench;
  if (!opener) {
    return false;
  }
  const resolvedBotName =
    params.botName?.trim() || getCachedBotName(params.hostId, params.botId) || undefined;
  if (resolvedBotName) {
    cacheBotName(params.hostId, params.botId, resolvedBotName);
  }
  recordNavHistoryEntry(
    {
      kind: "bot-thread",
      hostId: params.hostId,
      botId: params.botId,
      ...(resolvedBotName ? { botName: resolvedBotName } : {}),
      ...(params.threadId ? { threadId: params.threadId } : {}),
      ...(params.threadTitle ? { title: params.threadTitle } : {}),
      ...(params.archived !== undefined ? { archived: params.archived } : {}),
    },
    { source: params.source, skipHistory: params.skipHistory },
  );
  notifyBotWorkbenchNavigation(params);
  const cleanTaskId = params.focusTaskId?.trim();
  if (cleanTaskId) {
    requestFocusBotTask({
      hostId: params.hostId,
      botId: params.botId,
      taskId: cleanTaskId,
      ...(params.tasksDirection ? { direction: params.tasksDirection } : {}),
    });
  }
  opener(params);
  return true;
}

export function openHostBotGraph(params: {
  hostId?: string | null;
  tab?: BotGraphViewMode;
  rootTaskId?: string;
  rootTaskIds?: string[];
  taskId?: string;
  focusBotId?: string;
  actorMemberId?: string;
  label?: string;
  source?: NavHistoryEntryInput | null;
  skipHistory?: boolean;
}): boolean {
  const entry = params.hostId
    ? getTeamCollabHostEntry(params.hostId)
    : (getTeamCollabHosts()[0] ?? null);
  const opener =
    entry?.openBotGraph ??
    getTeamCollabHosts().find((h) => typeof h.openBotGraph === "function")?.openBotGraph;
  if (!opener) {
    return false;
  }
  const screenParams: Record<string, string> = {
    ...(params.hostId ? { hostId: params.hostId } : {}),
    ...(params.tab ? { tab: params.tab } : {}),
    ...(params.rootTaskId ? { rootTaskId: params.rootTaskId } : {}),
    ...(params.taskId ? { taskId: params.taskId } : {}),
    ...(params.focusBotId ? { focusBotId: params.focusBotId } : {}),
    ...(params.actorMemberId ? { actorMemberId: params.actorMemberId } : {}),
  };
  recordNavHistoryEntry(
    {
      kind: "screen",
      screenId: NAV_BOT_GRAPH_SCREEN_ID,
      ...(params.hostId ? { hostId: params.hostId } : {}),
      ...(params.label ? { label: params.label } : {}),
      ...(Object.keys(screenParams).length > 0 ? { params: screenParams } : {}),
    },
    { source: params.source, skipHistory: params.skipHistory },
  );
  opener(params);
  return true;
}

export function openHostBotLearning(params?: {
  hostId?: string | null;
  botId?: string | null;
  actorMemberId?: string | null;
  target?: BotEvolutionTarget;
  proposalId?: string | null;
  mode?: "pending" | "history";
  label?: string;
  source?: NavHistoryEntryInput | null;
  skipHistory?: boolean;
}): boolean {
  const entry = params?.hostId
    ? getTeamCollabHostEntry(params.hostId)
    : (getTeamCollabHosts().find((h) => typeof h.openBotLearning === "function") ?? null);
  const opener =
    entry?.openBotLearning ??
    getTeamCollabHosts().find((h) => typeof h.openBotLearning === "function")?.openBotLearning;
  if (!opener) {
    return false;
  }
  const screenParams: Record<string, string> = {
    ...(params?.hostId ? { hostId: params.hostId } : {}),
    ...(params?.botId ? { botId: params.botId } : {}),
    ...(params?.actorMemberId ? { actorMemberId: params.actorMemberId } : {}),
    ...(params?.target ? { target: params.target } : {}),
    ...(params?.proposalId ? { proposalId: params.proposalId } : {}),
    ...(params?.mode ? { mode: params.mode } : {}),
  };
  recordNavHistoryEntry(
    {
      kind: "screen",
      screenId: NAV_BOT_LEARNING_SCREEN_ID,
      ...(params?.hostId ? { hostId: params.hostId } : {}),
      ...(params?.label ? { label: params.label } : {}),
      ...(Object.keys(screenParams).length > 0 ? { params: screenParams } : {}),
    },
    { source: params?.source, skipHistory: params?.skipHistory },
  );
  notifyBotLearningNavigation(params);
  opener(params);
  return true;
}

export function openHostBotTasks(params?: {
  hostId?: string | null;
  botId?: string | null;
  direction?: BotTaskListDirection;
  focusTaskId?: string | null;
  actorMemberId?: string | null;
  label?: string;
  source?: NavHistoryEntryInput | null;
  skipHistory?: boolean;
}): boolean {
  const entry = params?.hostId
    ? getTeamCollabHostEntry(params.hostId)
    : (getTeamCollabHosts().find((h) => typeof h.openBotTasks === "function") ?? null);
  const opener =
    entry?.openBotTasks ??
    getTeamCollabHosts().find((h) => typeof h.openBotTasks === "function")?.openBotTasks;
  if (!opener) {
    return false;
  }
  const screenParams: Record<string, string> = {
    ...(params?.hostId ? { hostId: params.hostId } : {}),
    ...(params?.botId ? { botId: params.botId } : {}),
    ...(params?.direction ? { direction: params.direction } : {}),
    ...(params?.focusTaskId ? { focusTaskId: params.focusTaskId } : {}),
    ...(params?.actorMemberId ? { actorMemberId: params.actorMemberId } : {}),
  };
  recordNavHistoryEntry(
    {
      kind: "screen",
      screenId: NAV_BOT_TASKS_SCREEN_ID,
      ...(params?.hostId ? { hostId: params.hostId } : {}),
      ...(params?.label ? { label: params.label } : {}),
      ...(Object.keys(screenParams).length > 0 ? { params: screenParams } : {}),
    },
    { source: params?.source, skipHistory: params?.skipHistory },
  );
  opener(params);
  return true;
}

function compareHostIdThenOrder(
  a: { hostId: string; participant: InternalPlacementParticipant },
  b: { hostId: string; participant: InternalPlacementParticipant },
): number {
  if (a.hostId !== b.hostId) {
    return a.hostId < b.hostId ? -1 : 1;
  }
  return a.participant.id - b.participant.id;
}

let internalReconcileDepth = 0;

function getParticipantFeatureVersion(participant: InternalPlacementParticipant): number {
  return typeof participant.featureVersion === "number" &&
    Number.isFinite(participant.featureVersion)
    ? participant.featureVersion
    : 0;
}

function selectPlacementWinner(state: GlobalRegistryV1State): InternalPlacementParticipant | null {
  if (state.placements.size === 0) {
    return null;
  }

  const resolvedCandidates: Array<{
    hostId: string;
    isLocal: boolean;
    featureVersion: number;
    participant: InternalPlacementParticipant;
  }> = [];
  let hasLocalCandidate = false;
  let anyWaitExpired = state.initialWaitSettled;

  for (const participant of state.placements.values()) {
    if (participant.waitExpired) {
      anyWaitExpired = true;
    }
    let resolvedId: string | null = null;
    try {
      const raw = participant.getHostId();
      resolvedId = typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
    } catch {
      resolvedId = null;
    }
    if (!resolvedId) {
      continue;
    }
    const isLocal = participant.getLocalHostIds().has(resolvedId);
    if (isLocal) {
      hasLocalCandidate = true;
    }
    resolvedCandidates.push({
      hostId: resolvedId,
      isLocal,
      featureVersion: getParticipantFeatureVersion(participant),
      participant,
    });
  }

  if (resolvedCandidates.length === 0 || (!hasLocalCandidate && !anyWaitExpired)) {
    return null;
  }

  resolvedCandidates.sort((a, b) => {
    if (b.featureVersion !== a.featureVersion) {
      return b.featureVersion - a.featureVersion;
    }
    if (a.isLocal !== b.isLocal) {
      return a.isLocal ? -1 : 1;
    }
    return compareHostIdThenOrder(a, b);
  });

  return resolvedCandidates[0].participant;
}

function reconcileSidebarPlacement(state: GlobalRegistryV1State): void {
  internalReconcileDepth += 1;
  try {
    const desiredWinner = selectPlacementWinner(state);
    if (desiredWinner) {
      state.initialWaitSettled = true;
    }

    // First tear down any participant that is no longer the winner so two sidebars never coexist
    for (const participant of state.placements.values()) {
      if (participant !== desiredWinner && participant.removeSidebar !== null) {
        const cleanup = participant.removeSidebar;
        participant.removeSidebar = null;
        try {
          cleanup();
        } catch {
          // Ignore host teardown error
        }
      }
    }

    if (desiredWinner && desiredWinner.removeSidebar === null) {
      const rawCleanup = desiredWinner.addSidebar();
      const baseCleanup = typeof rawCleanup === "function" ? rawCleanup : () => {};
      let reclaimScheduled = false;
      desiredWinner.removeSidebar = () => {
        try {
          baseCleanup();
        } finally {
          if (
            internalReconcileDepth === 0 &&
            getParticipantFeatureVersion(desiredWinner) > 0 &&
            state.placements.has(desiredWinner.id) &&
            !reclaimScheduled
          ) {
            reclaimScheduled = true;
            queueMicrotask(() => {
              if (state.placements.has(desiredWinner.id)) {
                reconcileSidebarPlacement(state);
              }
            });
          }
        }
      };
    }
  } finally {
    internalReconcileDepth -= 1;
  }
}

function toReadonlyHostSet(source: LocalHostCollection): ReadonlySet<string> {
  if (source instanceof Set) {
    return source;
  }
  return new Set<string>(source);
}

function createLocalHostResolver(
  localHosts: PlaceTeamCollabSidebarOptions["localHosts"],
): () => ReadonlySet<string> {
  if (localHosts === undefined) {
    return () => readLocalHostIds();
  }
  if (typeof localHosts === "function") {
    return () => {
      try {
        return toReadonlyHostSet(localHosts());
      } catch {
        return new Set<string>();
      }
    };
  }
  const staticSet = new Set<string>(localHosts);
  return () => staticSet;
}

export function placeTeamCollabSidebar(options: PlaceTeamCollabSidebarOptions): () => void {
  const state = getRegistryState();
  const id = ++state.nextSeq;
  const waitMs =
    options.waitMs !== undefined ? Math.max(0, options.waitMs) : DEFAULT_LOCAL_HOST_WAIT_MS;
  const getLocalHostIds = createLocalHostResolver(options.localHosts);

  const participant: InternalPlacementParticipant = {
    id,
    getHostId: options.getHostId,
    getLocalHostIds,
    addSidebar: options.addSidebar,
    waitMs,
    waitExpired: waitMs === 0,
    timer: null,
    unsubscribeHost: null,
    removeSidebar: null,
    featureVersion:
      typeof options.featureVersion === "number" && Number.isFinite(options.featureVersion)
        ? options.featureVersion
        : 0,
  };

  state.placements.set(id, participant);

  if (waitMs > 0) {
    participant.timer = setTimeout(() => {
      participant.timer = null;
      participant.waitExpired = true;
      reconcileSidebarPlacement(state);
    }, waitMs);
  }

  try {
    const unsub = options.subscribeHost(() => {
      reconcileSidebarPlacement(state);
    });
    participant.unsubscribeHost = typeof unsub === "function" ? unsub : null;
  } catch {
    participant.unsubscribeHost = null;
  }

  reconcileSidebarPlacement(state);

  let cleanedUp = false;
  return () => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;

    if (participant.timer !== null) {
      clearTimeout(participant.timer);
      participant.timer = null;
    }
    if (participant.unsubscribeHost !== null) {
      const unsub = participant.unsubscribeHost;
      participant.unsubscribeHost = null;
      try {
        unsub();
      } catch {
        // Ignore unsubscribe error
      }
    }

    state.placements.delete(id);

    internalReconcileDepth += 1;
    try {
      if (participant.removeSidebar !== null) {
        const remove = participant.removeSidebar;
        participant.removeSidebar = null;
        try {
          remove();
        } catch {
          // Ignore sidebar removal error
        }
      }

      if (state.placements.size === 0) {
        state.initialWaitSettled = false;
      } else {
        reconcileSidebarPlacement(state);
      }
    } finally {
      internalReconcileDepth -= 1;
    }
  };
}

export function setActiveTeamCollabWorkspace(target: ActiveTeamCollabWorkspace | null): void {
  const state = getRegistryState();
  if (
    target &&
    typeof target.hostId === "string" &&
    target.hostId.trim() &&
    typeof target.workspaceId === "string" &&
    target.workspaceId.trim()
  ) {
    state.activeWorkspace = Object.freeze({
      hostId: target.hostId.trim(),
      workspaceId: target.workspaceId.trim(),
    });
  } else {
    state.activeWorkspace = null;
  }
}

export function getActiveTeamCollabWorkspace(): ActiveTeamCollabWorkspace | null {
  return getRegistryState().activeWorkspace;
}

export function setActiveTeamCollabBot(target: ActiveTeamCollabBot | null): void {
  const state = getRegistryState();
  const next: ActiveTeamCollabBot | null =
    target &&
    typeof target.hostId === "string" &&
    target.hostId.trim() &&
    typeof target.botId === "string" &&
    target.botId.trim()
      ? Object.freeze({
          hostId: target.hostId.trim(),
          botId: target.botId.trim(),
          threadId:
            typeof target.threadId === "string" && target.threadId.trim()
              ? target.threadId.trim()
              : null,
          ...(target.archived ? { archived: true } : {}),
        })
      : null;

  const prev = state.activeBot ?? null;
  if (
    prev?.hostId === next?.hostId &&
    prev?.botId === next?.botId &&
    prev?.threadId === next?.threadId &&
    Boolean(prev?.archived) === Boolean(next?.archived)
  ) {
    return;
  }
  state.activeBot = next;
  const listeners = state.activeBotListeners;
  if (listeners && listeners.size > 0) {
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch {
        // Ignore active-bot listener failure
      }
    }
  }
}

export function getActiveTeamCollabBot(): ActiveTeamCollabBot | null {
  return getRegistryState().activeBot ?? null;
}

export function subscribeActiveTeamCollabBot(listener: () => void): () => void {
  const state = getRegistryState();
  if (!(state.activeBotListeners instanceof Set)) {
    state.activeBotListeners = new Set();
  }
  state.activeBotListeners.add(listener);
  return () => {
    state.activeBotListeners?.delete(listener);
  };
}

export function useActiveTeamCollabBot(): ActiveTeamCollabBot | null {
  return useSyncExternalStore(
    subscribeActiveTeamCollabBot,
    getActiveTeamCollabBot,
    getActiveTeamCollabBot,
  );
}

export function emitNamingCommandFeedback(event: NamingCommandFeedbackEvent): void {
  const state = getRegistryState();
  const listeners = state.namingFeedbackListeners;
  if (!listeners || listeners.size === 0) return;
  for (const listener of Array.from(listeners)) {
    try {
      listener(event);
    } catch {
      // Ignore feedback listener failure
    }
  }
}

export function subscribeNamingCommandFeedback(
  listener: (event: NamingCommandFeedbackEvent) => void,
): () => void {
  const state = getRegistryState();
  if (!(state.namingFeedbackListeners instanceof Set)) {
    state.namingFeedbackListeners = new Set();
  }
  state.namingFeedbackListeners.add(listener);
  return () => {
    state.namingFeedbackListeners?.delete(listener);
  };
}

export function resetTeamCollabHostRegistry(): void {
  const state = getRegistryState();
  internalReconcileDepth += 1;
  try {
    for (const participant of state.placements.values()) {
      if (participant.timer !== null) {
        clearTimeout(participant.timer);
        participant.timer = null;
      }
      if (participant.unsubscribeHost !== null) {
        try {
          participant.unsubscribeHost();
        } catch {
          // Ignore unsubscribe error
        }
        participant.unsubscribeHost = null;
      }
      if (participant.removeSidebar !== null) {
        try {
          participant.removeSidebar();
        } catch {
          // Ignore sidebar teardown error
        }
        participant.removeSidebar = null;
      }
    }
    state.placements.clear();
    state.instances.clear();
    state.initialWaitSettled = false;
    state.nextSeq = 0;
    state.activeWorkspace = null;
    state.activeBot = null;
    state.activeBotListeners?.clear();
    state.inFlightHostProbes.clear();
    state.namingFeedbackListeners?.clear();
    state.botChangeListeners?.clear();
    state.botTaskChangeListeners?.clear();
    state.focusBotTaskListeners?.clear();
    state.pendingFocusBotTask = null;
    state.workbenchNavListeners?.clear();
    state.lastWorkbenchNavByBot?.clear();
    state.openBotInboxListeners?.clear();
    state.sharedBotSummaries = EMPTY_BOT_SUMMARIES;
    state.sharedBotSummariesUpdatedAtMs = 0;
    state.sharedBotSummariesRefreshSeq = (state.sharedBotSummariesRefreshSeq ?? 0) + 1;
    state.sharedBotSummariesInFlight = null;
    state.sharedBotSummariesListeners?.clear();
    state.preferredSnapshotActorMemberId = null;
    resetSharedNavHistoryForTests();
    clearCachedBotNames();
    if (state.crossHostCapabilities.size > 0) {
      state.crossHostCapabilities.clear();
      emitCrossHostCapabilityChange(state);
    }
    rebuildAndEmitHostSnapshot(state);
  } finally {
    internalReconcileDepth -= 1;
  }
}
