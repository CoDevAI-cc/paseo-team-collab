import { settingsRpc } from "@getpaseo/plugin";
import type {
  PluginButtonRegistration,
  PluginClientContext,
  PluginSubscriptionHandle,
  PluginText,
} from "@getpaseo/plugin/client";
import {
  BotTaskTimelineCardDataSchema,
  computeBotDockAlertSummary,
  CrossHostAgentCarryoverTimelineDataSchema,
  DECISION_PROXY_LIMITS,
  HostSoundAlertSettingsSchema,
  ProgressReportTimelineCardDataSchema,
  isBotFrontstageVisible,
  isInternalBotAgentRecord,
  isInternalBotWorkspaceRecord,
  parseWorkspaceMigratedToMetadata,
  parseBotSlashArgs,
  parseWorkspaceOwnerMetadata,
  parseWorkspaceSoundOverrideMetadata,
  partitionBotsByVisibility,
  serializeWorkspaceSoundOverrideMetadata,
  SOUND_PACK_IDS,
  SYSTEM_BOT_MEMBER_ID,
  TEAM_COLLAB_AGENT_BOTS_PANEL_ID,
  TEAM_COLLAB_AGENT_CARRYOVER_TIMELINE_KIND,
  TEAM_COLLAB_AGENT_CARRYOVER_TIMELINE_VERSION,
  TEAM_COLLAB_BOT_TASK_TIMELINE_KIND,
  TEAM_COLLAB_BOT_TASK_TIMELINE_VERSION,
  TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_KIND,
  TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_VERSION,
  TEAM_COLLAB_SOUND_META_KEY,
  TeamCollabSettingsSchema,
  teamCollabAgentBotsGetRpc,
  teamCollabAgentBotsSetRpc,
  teamCollabAuditExportRpc,
  teamCollabAuditQueryRpc,
  teamCollabAuditRecordPermissionRpc,
  teamCollabBotsAvatarUploadRpc,
  teamCollabBotsBrainReadRpc,
  teamCollabBotsBrainSaveRpc,
  teamCollabBotsCreateRpc,
  teamCollabBotsDelegationCancelRpc,
  teamCollabBotsDelegationFetchRpc,
  teamCollabBotsDelegationFooterEventsSubscription,
  teamCollabBotsDelegationFooterStateRpc,
  teamCollabBotsDelegationNudgeRpc,
  teamCollabBotsDeleteRpc,
  teamCollabBotsEnsurePrimaryRpc,
  teamCollabBotsEvolutionBatchAcceptRpc,
  teamCollabBotsEvolutionBatchDecideRpc,
  teamCollabBotsEvolutionListHistoryRpc,
  teamCollabBotsEvolutionListPendingRpc,
  teamCollabBotsEvolutionResolveRpc,
  teamCollabBotsEvolutionRollbackRpc,
  teamCollabBotsGetRpc,
  teamCollabBotsGuardrailResetRpc,
  teamCollabBotsHubBlueprintApplyRpc,
  teamCollabBotsHubBlueprintPreviewRpc,
  teamCollabBotsHubDetachRpc,
  teamCollabBotsHubPromoteSkillRpc,
  teamCollabBotsInboxRpc,
  teamCollabBotsKnowledgeDeleteRpc,
  teamCollabBotsKnowledgeMoveRpc,
  teamCollabBotsKnowledgeReadRpc,
  teamCollabBotsKnowledgeSaveRpc,
  teamCollabBotsListRpc,
  teamCollabBotsMarkReadRpc,
  teamCollabBotsMemoryDeleteRpc,
  teamCollabBotsMemoryFoldRpc,
  teamCollabBotsMemorySearchRpc,
  teamCollabBotsProfileGetRpc,
  teamCollabBotsProfileSaveRpc,
  teamCollabBotsProgressReportReadRpc,
  teamCollabBotsSendRpc,
  teamCollabBotsSkillDeleteRpc,
  teamCollabBotsSkillFileDeleteRpc,
  teamCollabBotsBuiltinSkillsInstallRpc,
  teamCollabBotsBuiltinSkillsStatusRpc,
  teamCollabBotsSkillFileReadRpc,
  teamCollabBotsSkillFileSaveRpc,
  teamCollabBotsSkillSaveRpc,
  teamCollabBotsDecisionConfirmRpc,
  teamCollabBotsDecisionOverrideRpc,
  teamCollabBotsDirectDelegateRpc,
  teamCollabBotsTaskActionRpc,
  teamCollabBotsTaskCreateRpc,
  teamCollabBotsTaskDecisionsListRpc,
  teamCollabBotsTaskDispatchRpc,
  teamCollabBotsTaskGetRpc,
  teamCollabBotsTaskLinkRpc,
  teamCollabBotsTasksEventsSubscription,
  teamCollabBotsTasksListRpc,
  teamCollabBotsTaskFlowRpc,
  teamCollabBotsTaskUpdateRpc,
  teamCollabBotsThreadReplyAndDispatchRpc,
  teamCollabBotsTopologyRpc,
  teamCollabBotsThreadCreateRpc,
  teamCollabBotsThreadsBatchArchiveRpc,
  teamCollabBotsThreadUpdateRpc,
  teamCollabBotsScheduleRerunRpc,
  teamCollabBotsScheduleToggleRpc,
  teamCollabBotsTriggerRunRpc,
  teamCollabWorkspacesAgentCancelRpc,
  teamCollabBotsUpdateRpc,
  teamCollabBotsWebhookTestRpc,
  teamCollabHandoffAnnotateRpc,
  teamCollabHandoffClaimRpc,
  teamCollabHandoffCreateRpc,
  teamCollabHandoffCrossHostArchiveChunkPullBinRpc,
  teamCollabHandoffCrossHostArchiveChunkPullRpc,
  teamCollabHandoffCrossHostArchiveChunkStageBinRpc,
  teamCollabHandoffCrossHostArchiveChunkStageRpc,
  teamCollabHandoffCrossHostCommitSourceRpc,
  teamCollabHandoffCrossHostExportStartRpc,
  teamCollabHandoffCrossHostImportStartRpc,
  teamCollabHandoffCrossHostJobStatusRpc,
  teamCollabHandoffCrossHostPreflightRpc,
  teamCollabHandoffCrossHostProbeRpc,
  teamCollabHandoffCrossHostStatusRpc,
  teamCollabHandoffCrossHostTransferStartRpc,
  teamCollabHandoffCrossHostUnlockRpc,
  teamCollabHandoffDetailRpc,
  teamCollabHandoffResolveAnnotationRpc,
  teamCollabMcpRegistryListRpc,
  teamCollabMcpRegistryRemoveRpc,
  teamCollabMcpRegistryTestRpc,
  teamCollabMcpRegistryUpsertRpc,
  teamCollabNamingApplyAgentRpc,
  teamCollabNamingApplyWorkspaceRpc,
  teamCollabNamingBatchWorkspacesRpc,
  teamCollabModelPricingLookupRpc,
  teamCollabModelPricingRefreshRpc,
  teamCollabNamingLockWorkspaceRpc,
  teamCollabNamingPreviewRpc,
  teamCollabNamingStatusRpc,
  teamCollabNotificationFilterGetRpc,
  teamCollabNotificationFilterSetRpc,
  teamCollabSidebarMemberPrefsSetRpc,
  teamCollabSidebarSavedViewsSetRpc,
  teamCollabSidebarSnapshotRpc,
  teamCollabSoundEventsSubscription,
  teamCollabTextOptimizeRpc,
  teamCollabTriageMarkReadRpc,
  teamCollabTriageSnapshotRpc,
  teamCollabUsageBackfillCostRpc,
  teamCollabUsageExportRpc,
  teamCollabUsageQueryRpc,
  teamCollabWorkspaceAssignRpc,
  type BotRuntimeSummary,
  type ClientNotificationFilter,
  type HostSoundAlertSettings,
  type SoundPackId,
  type WorkspaceSoundOverride,
} from "./shared/contracts.js";
import {
  mapRawProviderModels,
  normalizeProviderModelOptions,
  readProviderCatalogFromApi,
} from "./shared/bot-model-picker.js";
import { AgentBotComposerItem } from "./client/agent-bot-composer.js";
import { AgentBotsPanel } from "./client/agent-bots-panel.js";
import { AgentCarryoverCard } from "./client/agent-carryover-card.js";
import {
  DelegationCardTimelineDataSchema,
  TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND,
  TEAM_COLLAB_DELEGATION_CARD_TIMELINE_VERSION,
  TEAM_COLLAB_DELEGATION_CARD_TRANSFORMER_ID,
  transformDelegationToolCallItem,
} from "./shared/delegation-card-model.js";
import { BotTaskTimelineCard } from "./client/bot-task-timeline-card.js";
import { ProgressReportCard } from "./client/progress-report-card.js";
import { BotGraphScreen } from "./client/bot-graph-screen.js";
import { BotDelegationTimelineCard } from "./client/bot-delegation-timeline-card.js";
import {
  adoptLocalDelegationFooterState,
  createDelegationFooterSyncSession,
  getDelegationFooterRegistrySnapshot,
} from "./client/delegation-footer-registry.js";
import { BotLearningTab } from "./client/bot-learning-tab.js";
import { BotTasksScreen } from "./client/bot-tasks-screen.js";
import { BotWorkbenchScreen } from "./client/bot-workbench-screen.js";
import {
  HandoffFilePanelHost,
  HandoffWorkspacePanelHost,
  parseHandoffSlashArgs,
  publishHandoffSlashFeedback,
} from "./client/handoff-panel.js";
import {
  cacheBotName,
  emitNamingCommandFeedback,
  getCachedBotName,
  getSharedBotSummaries,
  getSharedBotSummariesUpdatedAtMs,
  getTeamCollabHostEntry,
  getTeamCollabHosts,
  notifyBotTasksChanged,
  notifyBotWorkbenchNavigation,
  notifyTeamBotsChanged,
  openAgentWithHistory,
  openScreenWithHistory,
  openWorkspaceWithHistory,
  placeTeamCollabSidebar,
  recordNavHistoryEntry,
  refreshSharedBotSummaries,
  registerTeamCollabHost,
  requestFocusBotTask,
  subscribeBotTasksChanged,
  subscribeSharedBotSummaries,
  subscribeTeamBotsChanged,
  subscribeTeamCollabHosts,
  TEAM_COLLAB_SIDEBAR_FEATURE_VERSION,
} from "./client/host-registry.js";
import {
  messages,
  TEAM_BOT_GRAPH_SCREEN_ID,
  TEAM_BOT_LEARNING_SCREEN_ID,
  TEAM_BOT_TASKS_SCREEN_ID,
  TEAM_BOT_WORKBENCH_SCREEN_ID,
  TEAM_HANDOFF_FILE_PANEL_ID,
  TEAM_HANDOFF_PANEL_ID,
  TEAM_LINKS_SCREEN_ID,
  TEAM_SETTINGS_SCREEN_ID,
  TEAM_USAGE_SCREEN_ID,
  translateWithLanguageOverride,
} from "./client/messages.js";
import { NewWorkspaceOwnerItem } from "./client/new-workspace-owner.js";
import { WorkspaceOwnerPopover } from "./client/owner-popover.js";
import { PrLinksScreen } from "./client/pr-links-screen.js";
import {
  saveCrossHostWorkspaceSoundOverride,
  setOptimisticCrossHostMigratedTo,
  setOptimisticCrossHostOwner,
} from "./client/remote-workspaces.js";
import { TeamCollabSettingsScreen } from "./client/settings-screen.js";
import { TeamCollabSidebar } from "./client/sidebar-view.js";
import {
  computeTasksHeaderBadgeCount,
  createTasksHeaderButtonController,
} from "./client/tasks-header-badge.js";
import { TasksHeaderButtonIcon, TasksHeaderPopover } from "./client/tasks-header-popover.js";
import {
  handleIncomingSoundAlertEvent,
  registerHostSoundRuntime,
  setHostNotificationFilterCache,
  setHostSoundAlertSettingsCache,
} from "./client/sound-engine.js";
import { TeamSidebarFooterItem, TeamUsageScreen } from "./client/usage-screen.js";
import {
  getDefaultMemberId,
  getDeviceReaderId,
  getSidebarPreferences,
  isWebDocumentHidden,
  readLocalHostIds,
  setDefaultMemberId,
  setSoundDndMinutes,
  subscribeSidebarPreferences,
  toggleSoundMuted,
  updateDeviceSoundPreferences,
} from "./client/web.js";
import { WorkspaceOwnerBadge } from "./client/workspace-indicators.js";
import {
  getLiveWorkspaceRecord,
  removeLiveWorkspace,
  replaceAllLiveWorkspaces,
  setLiveWorkspaceOwner,
  subscribeLiveWorkspaces,
  upsertLiveWorkspace,
} from "./client/workspace-store.js";

interface ObservedWorkspace {
  id: string;
  metadata?: unknown;
  workspaceKind?: string | null;
  gitRuntime?: { currentBranch?: string | null } | null;
  directory?: string | null;
  workspaceDirectory?: string | null;
  projectRootPath?: string | null;
  background?: boolean;
  archivingAt?: string | null;
}

interface ObservedAgent {
  id: string;
  workspaceId?: string | null;
  cwd?: string | null;
  background?: boolean;
  archivedAt?: unknown;
  metadata?: unknown;
}

const TASKS_EVENT_PULSE_DEBOUNCE_MS = 200;
const TASKS_EVENT_PULSE_MAX_WAIT_MS = 1_000;
const TASKS_EVENT_RECONNECT_BASE_MS = 1_000;
const TASKS_EVENT_RECONNECT_MAX_MS = 30_000;

export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void> = [];

  const openUsageScreenWithParams = (params?: Record<string, string>) => {
    openScreenWithHistory(client.openScreen, {
      screenId: TEAM_USAGE_SCREEN_ID,
      ...(params ? { params } : {}),
    });
  };
  const openUsageScreen = () => {
    openUsageScreenWithParams();
  };
  const openSettingsScreen = () => {
    client.openSettings?.(TEAM_SETTINGS_SCREEN_ID);
  };
  const openHandoffPanelForWorkspace = (workspaceId: string) => {
    client.openPanel?.(TEAM_HANDOFF_PANEL_ID, { workspaceId });
  };
  const openBotWorkbench = (
    params: {
      hostId?: string;
      botId: string;
      botName?: string;
      threadId?: string;
      actorMemberId?: string;
      inspectorTab?: string;
      tasksDirection?: string;
      focusTaskId?: string;
    },
    options?: { skipNavSignal?: boolean; skipHistory?: boolean },
  ) => {
    if (!options?.skipNavSignal) {
      notifyBotWorkbenchNavigation({
        hostId: params.hostId ?? resolvedHostId ?? undefined,
        botId: params.botId,
        ...(params.threadId ? { threadId: params.threadId } : {}),
        ...(params.inspectorTab ? { inspectorTab: params.inspectorTab as never } : {}),
        ...(params.tasksDirection ? { tasksDirection: params.tasksDirection as never } : {}),
        ...(params.focusTaskId ? { focusTaskId: params.focusTaskId } : {}),
      });
    }
    const cacheHostId = params.hostId || resolvedHostId || undefined;
    const resolvedBotName =
      params.botName?.trim() || getCachedBotName(cacheHostId, params.botId) || undefined;
    if (resolvedBotName) {
      cacheBotName(cacheHostId, params.botId, resolvedBotName);
    }
    recordNavHistoryEntry(
      {
        kind: "bot-thread",
        ...(cacheHostId ? { hostId: cacheHostId } : {}),
        botId: params.botId,
        ...(resolvedBotName ? { botName: resolvedBotName } : {}),
        ...(params.threadId ? { threadId: params.threadId } : {}),
      },
      { skipHistory: options?.skipHistory },
    );
    client.openScreen?.({
      screenId: TEAM_BOT_WORKBENCH_SCREEN_ID,
      params: {
        ...(params.hostId ? { hostId: params.hostId } : {}),
        botId: params.botId,
        ...(resolvedBotName ? { botName: resolvedBotName } : {}),
        ...(params.threadId ? { threadId: params.threadId } : {}),
        ...(params.actorMemberId ? { actorMemberId: params.actorMemberId } : {}),
        ...(params.inspectorTab ? { inspectorTab: params.inspectorTab } : {}),
        ...(params.tasksDirection ? { tasksDirection: params.tasksDirection } : {}),
        ...(params.focusTaskId ? { focusTaskId: params.focusTaskId } : {}),
      },
    });
  };

  const openBotGraph = (
    params: {
      hostId?: string | null;
      tab?: string;
      rootTaskId?: string;
      taskId?: string;
      focusBotId?: string;
      actorMemberId?: string;
    },
    options?: { skipHistory?: boolean },
  ) => {
    const screenParams: Record<string, string> = {
      ...(params.hostId ? { hostId: params.hostId } : {}),
      ...(params.tab ? { tab: params.tab } : {}),
      ...(params.rootTaskId ? { rootTaskId: params.rootTaskId } : {}),
      ...(params.taskId ? { taskId: params.taskId } : {}),
      ...(params.focusBotId ? { focusBotId: params.focusBotId } : {}),
      ...(params.actorMemberId ? { actorMemberId: params.actorMemberId } : {}),
    };
    openScreenWithHistory(
      client.openScreen,
      {
        screenId: TEAM_BOT_GRAPH_SCREEN_ID,
        ...(params.hostId ? { hostId: params.hostId } : {}),
        ...(Object.keys(screenParams).length > 0 ? { params: screenParams } : {}),
      },
      { skipHistory: options?.skipHistory },
    );
  };

  const openBotLearning = (
    params?: {
      hostId?: string | null;
      botId?: string | null;
      actorMemberId?: string | null;
      target?: string;
      proposalId?: string | null;
      mode?: "pending" | "history";
    },
    options?: { skipHistory?: boolean },
  ) => {
    const cleanHostId = typeof params?.hostId === "string" ? params.hostId.trim() : "";
    const cleanBotId = typeof params?.botId === "string" ? params.botId.trim() : "";
    const cleanActorMemberId =
      typeof params?.actorMemberId === "string" ? params.actorMemberId.trim() : "";
    const cleanTarget = typeof params?.target === "string" ? params.target.trim() : "";
    const cleanProposalId = typeof params?.proposalId === "string" ? params.proposalId.trim() : "";
    const cleanMode = params?.mode === "history" || params?.mode === "pending" ? params.mode : "";
    const nextParams: Record<string, string> = {
      ...(cleanHostId ? { hostId: cleanHostId } : {}),
      ...(cleanBotId ? { botId: cleanBotId } : {}),
      ...(cleanActorMemberId ? { actorMemberId: cleanActorMemberId } : {}),
      ...(cleanTarget ? { target: cleanTarget } : {}),
      ...(cleanProposalId ? { proposalId: cleanProposalId } : {}),
      ...(cleanMode ? { mode: cleanMode } : {}),
    };
    openScreenWithHistory(
      client.openScreen,
      {
        screenId: TEAM_BOT_LEARNING_SCREEN_ID,
        ...(cleanHostId ? { hostId: cleanHostId } : {}),
        ...(Object.keys(nextParams).length > 0 ? { params: nextParams } : {}),
      },
      { skipHistory: options?.skipHistory },
    );
  };

  const openBotTasks = (
    params?: {
      hostId?: string | null;
      botId?: string | null;
      direction?: string;
      focusTaskId?: string | null;
      actorMemberId?: string | null;
    },
    options?: { skipHistory?: boolean },
  ) => {
    const cleanHostId = typeof params?.hostId === "string" ? params.hostId.trim() : "";
    const cleanBotId = typeof params?.botId === "string" ? params.botId.trim() : "";
    const cleanDirection = typeof params?.direction === "string" ? params.direction.trim() : "";
    const cleanFocusTaskId =
      typeof params?.focusTaskId === "string" ? params.focusTaskId.trim() : "";
    const cleanActorMemberId =
      typeof params?.actorMemberId === "string" ? params.actorMemberId.trim() : "";
    const nextParams: Record<string, string> = {
      ...(cleanHostId ? { hostId: cleanHostId } : {}),
      ...(cleanBotId ? { botId: cleanBotId } : {}),
      ...(cleanDirection ? { direction: cleanDirection } : {}),
      ...(cleanFocusTaskId ? { focusTaskId: cleanFocusTaskId } : {}),
      ...(cleanActorMemberId ? { actorMemberId: cleanActorMemberId } : {}),
    };
    openScreenWithHistory(
      client.openScreen,
      {
        screenId: TEAM_BOT_TASKS_SCREEN_ID,
        ...(cleanHostId ? { hostId: cleanHostId } : {}),
        ...(Object.keys(nextParams).length > 0 ? { params: nextParams } : {}),
      },
      { skipHistory: options?.skipHistory },
    );
  };

  // 0. Cross-Host Coordinator Registration & Single-Instance Sidebar Election
  const teamCollabSettingsRpc = settingsRpc("team-collab");
  let resolvedHostId: string | null = null;
  let latestSoundAlerts: HostSoundAlertSettings | null = null;
  let latestSoundSettingsRevision: string | null = null;
  let latestNotifyFilter: ClientNotificationFilter | null = null;
  let notifyFilterSeq = 0;
  const hostIdListeners = new Set<() => void>();

  const readAndCacheHostSoundSettings = async (): Promise<HostSoundAlertSettings | null> => {
    if (typeof client.rpc !== "function") {
      return null;
    }
    try {
      const res = await client.rpc(teamCollabSettingsRpc.read, {});
      if (res.status === "ready") {
        const parsedSettings = TeamCollabSettingsSchema.safeParse(res.values);
        const rawAlerts = parsedSettings.success
          ? parsedSettings.data.soundAlerts
          : (res.values as { soundAlerts?: unknown } | undefined)?.soundAlerts;
        const parsedAlerts = HostSoundAlertSettingsSchema.safeParse(rawAlerts ?? {});
        if (parsedAlerts.success) {
          latestSoundAlerts = parsedAlerts.data;
          latestSoundSettingsRevision = res.revision;
          if (resolvedHostId) {
            setHostSoundAlertSettingsCache(resolvedHostId, parsedAlerts.data, res.revision);
          }
          return parsedAlerts.data;
        }
      }
    } catch {
      // Older hosts or transient RPC failures degrade to defaults
    }
    return null;
  };

  const readAndCacheNotificationFilter = async (): Promise<ClientNotificationFilter | null> => {
    if (typeof client.rpc !== "function") {
      return null;
    }
    const seq = ++notifyFilterSeq;
    try {
      const res = await client.rpc(teamCollabNotificationFilterGetRpc, {});
      if (res?.supported === false) {
        return null;
      }
      if (res?.filter) {
        if (seq !== notifyFilterSeq) {
          return latestNotifyFilter ?? res.filter;
        }
        latestNotifyFilter = res.filter;
        if (resolvedHostId) {
          setHostNotificationFilterCache(resolvedHostId, res.filter);
        }
        return res.filter;
      }
    } catch {
      // Older hosts may not expose notification filter RPC
    }
    return null;
  };

  const soundRuntime = registerHostSoundRuntime({
    hostId: null,
    playAudio: typeof client.playAudio === "function" ? (source) => client.playAudio(source) : null,
    readSoundSettings: readAndCacheHostSoundSettings,
    readNotificationFilter: readAndCacheNotificationFilter,
  });

  const publishResolvedHostId = (nextId: string | null | undefined) => {
    const trimmed = typeof nextId === "string" ? nextId.trim() : "";
    if (!trimmed || resolvedHostId === trimmed) {
      return;
    }
    resolvedHostId = trimmed;
    soundRuntime.setHostId(trimmed);
    if (latestSoundAlerts) {
      setHostSoundAlertSettingsCache(trimmed, latestSoundAlerts, latestSoundSettingsRevision);
    }
    if (latestNotifyFilter) {
      setHostNotificationFilterCache(trimmed, latestNotifyFilter);
    } else {
      void readAndCacheNotificationFilter();
    }
    hostRegistration.setHostId(trimmed);
    for (const listener of hostIdListeners) {
      listener();
    }
  };

  const hostRegistration = registerTeamCollabHost({
    hostId: null,
    assignWorkspace: async (workspaceId, memberId) => {
      const res = await client.rpc(teamCollabWorkspaceAssignRpc, {
        workspaceId,
        memberId,
        actorMemberId: getDefaultMemberId(),
        deviceReaderId: getDeviceReaderId(),
      });
      setLiveWorkspaceOwner(workspaceId, res.owner, {
        isWorktree: res.isWorktree,
        pendingTeam: null,
      });
      if (resolvedHostId) {
        setOptimisticCrossHostOwner(resolvedHostId, workspaceId, res.owner, res.isWorktree, null);
      }
      return res;
    },
    fetchSnapshot: async (workspaceIds, options) => {
      const snap = await client.rpc(teamCollabSidebarSnapshotRpc, {
        ...(workspaceIds ? { workspaceIds } : {}),
        ...(options?.actorMemberId !== undefined ? { actorMemberId: options.actorMemberId } : {}),
      });
      if (snap.hostId) {
        publishResolvedHostId(snap.hostId);
      }
      return snap;
    },
    fetchTriageSnapshot: async (input) => {
      const snap = await client.rpc(teamCollabTriageSnapshotRpc, {
        includeIdle: false,
        ...input,
      });
      if (snap.hostId) {
        publishResolvedHostId(snap.hostId);
      }
      return snap;
    },
    markTriageRead: (input) => client.rpc(teamCollabTriageMarkReadRpc, input),
    fetchUsageLedger: (input) =>
      client.rpc(teamCollabUsageQueryRpc, {
        limitTurns: 60,
        ...input,
      }),
    exportUsageLedger: (input) =>
      client.rpc(teamCollabUsageExportRpc, {
        format: "csv",
        ...input,
      }),
    lookupModelPricing: (input) =>
      client.rpc(teamCollabModelPricingLookupRpc, {
        query: "",
        limit: 20,
        ...input,
      }),
    refreshModelPricing: () => client.rpc(teamCollabModelPricingRefreshRpc, {}),
    backfillUsageCost: (input) =>
      client.rpc(teamCollabUsageBackfillCostRpc, {
        dryRun: false,
        ...input,
      }),
    recordPermissionAudit: (input) => client.rpc(teamCollabAuditRecordPermissionRpc, input),
    fetchAuditEvents: (input) =>
      client.rpc(teamCollabAuditQueryRpc, {
        limit: 60,
        offset: 0,
        ...input,
      }),
    exportAuditEvents: (input) =>
      client.rpc(teamCollabAuditExportRpc, {
        format: "csv",
        limitRows: 10_000,
        ...input,
      }),
    setNotificationFilter: async (filter) => {
      const seq = ++notifyFilterSeq;
      const res = await client.rpc(teamCollabNotificationFilterSetRpc, filter);
      if (res?.filter && seq === notifyFilterSeq) {
        latestNotifyFilter = res.filter;
        if (resolvedHostId) {
          setHostNotificationFilterCache(resolvedHostId, res.filter);
        }
      }
      return res;
    },
    readNotificationFilter: readAndCacheNotificationFilter,
    saveSavedViews: (views) => client.rpc(teamCollabSidebarSavedViewsSetRpc, { views: [...views] }),
    saveMemberPrefs: (prefs) => client.rpc(teamCollabSidebarMemberPrefsSetRpc, { prefs }),
    createHandoff: async (input) => {
      const res = await client.rpc(teamCollabHandoffCreateRpc, input);
      if (res.ok) {
        setLiveWorkspaceOwner(input.workspaceId, res.owner, {
          isWorktree: res.isWorktree,
          pendingTeam: res.pendingTeam,
        });
        if (resolvedHostId) {
          setOptimisticCrossHostOwner(
            resolvedHostId,
            input.workspaceId,
            res.owner,
            res.isWorktree,
            res.pendingTeam,
          );
        }
      }
      return res;
    },
    claimHandoff: async (input) => {
      const res = await client.rpc(teamCollabHandoffClaimRpc, input);
      if (res.claimed) {
        setLiveWorkspaceOwner(input.workspaceId, res.owner, {
          isWorktree: res.isWorktree,
          pendingTeam: res.pendingTeam,
        });
        if (resolvedHostId) {
          setOptimisticCrossHostOwner(
            resolvedHostId,
            input.workspaceId,
            res.owner,
            res.isWorktree,
            res.pendingTeam,
          );
        }
      }
      return res;
    },
    fetchHandoffDetail: (input) => client.rpc(teamCollabHandoffDetailRpc, input),
    addHandoffAnnotation: (input) => client.rpc(teamCollabHandoffAnnotateRpc, input),
    resolveHandoffAnnotation: (input) => client.rpc(teamCollabHandoffResolveAnnotationRpc, input),
    probeCrossHost: (input) => client.rpc(teamCollabHandoffCrossHostProbeRpc, input ?? {}),
    preflightCrossHost: (input) => client.rpc(teamCollabHandoffCrossHostPreflightRpc, input),
    startCrossHostExport: (input) => client.rpc(teamCollabHandoffCrossHostExportStartRpc, input),
    pullCrossHostArchiveChunk: (input) =>
      client.rpc(teamCollabHandoffCrossHostArchiveChunkPullRpc, input),
    pullCrossHostArchiveChunkBin: (input) =>
      client.rpc(teamCollabHandoffCrossHostArchiveChunkPullBinRpc, input),
    stageCrossHostArchiveChunk: (input) =>
      client.rpc(teamCollabHandoffCrossHostArchiveChunkStageRpc, input),
    stageCrossHostArchiveChunkBin: (frame) =>
      client.rpc(teamCollabHandoffCrossHostArchiveChunkStageBinRpc, frame),
    startCrossHostImport: (input) => client.rpc(teamCollabHandoffCrossHostImportStartRpc, input),
    getCrossHostJobStatus: (input) => client.rpc(teamCollabHandoffCrossHostJobStatusRpc, input),
    getCrossHostStatus: (input) => client.rpc(teamCollabHandoffCrossHostStatusRpc, input),
    commitCrossHostSource: async (input) => {
      const res = await client.rpc(teamCollabHandoffCrossHostCommitSourceRpc, input);
      if (res.ok && res.migratedTo && !res.archived) {
        setLiveWorkspaceOwner(input.workspaceId, null, {
          pendingTeam: null,
          migratedTo: res.migratedTo,
        });
        if (resolvedHostId) {
          setOptimisticCrossHostMigratedTo(
            resolvedHostId,
            input.workspaceId,
            res.migratedTo,
            res.migratedTo.lineageId,
          );
        }
      }
      return res;
    },
    unlockCrossHostWorkspace: async (input) => {
      const res = await client.rpc(teamCollabHandoffCrossHostUnlockRpc, {
        actorMemberId: getDefaultMemberId(),
        deviceReaderId: getDeviceReaderId(),
        ...input,
      });
      if (res.ok && res.unlocked) {
        const prevLive = getLiveWorkspaceRecord(input.workspaceId);
        setLiveWorkspaceOwner(input.workspaceId, prevLive?.owner ?? null, {
          pendingTeam: prevLive?.pendingTeam ?? null,
          migratedTo: null,
        });
        if (resolvedHostId) {
          setOptimisticCrossHostMigratedTo(resolvedHostId, input.workspaceId, null);
        }
      }
      return res;
    },
    startCrossHostTransfer: (input) =>
      client.rpc(teamCollabHandoffCrossHostTransferStartRpc, input),
    openHandoffPanel: openHandoffPanelForWorkspace,
    readSoundSettings: readAndCacheHostSoundSettings,
    syncSoundAlerts: async (soundAlerts) => {
      if (typeof client.rpc !== "function") {
        return false;
      }
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const readRes = await client.rpc(teamCollabSettingsRpc.read, {});
        if (readRes.status !== "ready") {
          return false;
        }
        const baseParsed = TeamCollabSettingsSchema.safeParse(readRes.values);
        const baseValues = baseParsed.success
          ? baseParsed.data
          : TeamCollabSettingsSchema.parse({});
        const nextValues = {
          ...baseValues,
          soundAlerts,
        };
        const writeRes = await client.rpc(teamCollabSettingsRpc.write, {
          revision: readRes.revision,
          values: nextValues as unknown as Record<string, never>,
        });
        if (writeRes.status === "saved") {
          latestSoundAlerts = soundAlerts;
          latestSoundSettingsRevision = writeRes.revision;
          if (resolvedHostId) {
            setHostSoundAlertSettingsCache(resolvedHostId, soundAlerts, writeRes.revision);
          }
          return true;
        }
        if (writeRes.status !== "conflict") {
          return false;
        }
      }
      return false;
    },
    getNamingStatus: () => client.rpc(teamCollabNamingStatusRpc, {}),
    previewNaming: (input) => client.rpc(teamCollabNamingPreviewRpc, input),
    applyWorkspaceNaming: (input) => client.rpc(teamCollabNamingApplyWorkspaceRpc, input),
    applyAgentNaming: (input) => client.rpc(teamCollabNamingApplyAgentRpc, input),
    lockWorkspaceNaming: (input) => client.rpc(teamCollabNamingLockWorkspaceRpc, input),
    batchNamingWorkspaces: (input) => client.rpc(teamCollabNamingBatchWorkspacesRpc, input),
    syncNamingSettings: async (naming) => {
      if (typeof client.rpc !== "function") {
        return false;
      }
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const readRes = await client.rpc(teamCollabSettingsRpc.read, {});
        if (readRes.status !== "ready") {
          return false;
        }
        const baseParsed = TeamCollabSettingsSchema.safeParse(readRes.values);
        const baseValues = baseParsed.success
          ? baseParsed.data
          : TeamCollabSettingsSchema.parse({});
        const nextValues = {
          ...baseValues,
          naming,
        };
        const writeRes = await client.rpc(teamCollabSettingsRpc.write, {
          revision: readRes.revision,
          values: nextValues as unknown as Record<string, never>,
        });
        if (writeRes.status === "saved") {
          return true;
        }
        if (writeRes.status !== "conflict") {
          return false;
        }
      }
      return false;
    },
    openUsageScreen: openUsageScreenWithParams,
    openSettingsScreen,
    listBots: (input) => client.rpc(teamCollabBotsListRpc, input ?? {}),
    getBotInbox: (input) => client.rpc(teamCollabBotsInboxRpc, input ?? {}),
    getBot: (input) => client.rpc(teamCollabBotsGetRpc, input),
    createBot: (input) => client.rpc(teamCollabBotsCreateRpc, input),
    updateBot: (input) => client.rpc(teamCollabBotsUpdateRpc, input),
    deleteBot: (input) => client.rpc(teamCollabBotsDeleteRpc, input),
    ensurePrimaryBot: (input) => client.rpc(teamCollabBotsEnsurePrimaryRpc, input),
    readBotBrain: (input) => client.rpc(teamCollabBotsBrainReadRpc, input),
    saveBotBrain: (input) => client.rpc(teamCollabBotsBrainSaveRpc, input),
    searchBotMemory: (input) => client.rpc(teamCollabBotsMemorySearchRpc, input),
    deleteBotMemory: (input) => client.rpc(teamCollabBotsMemoryDeleteRpc, input),
    uploadBotAvatar: (input) => client.rpc(teamCollabBotsAvatarUploadRpc, input),
    createBotThread: (input) => client.rpc(teamCollabBotsThreadCreateRpc, input),
    sendBotMessage: (input) => client.rpc(teamCollabBotsSendRpc, input),
    markBotRead: (input) => client.rpc(teamCollabBotsMarkReadRpc, input),
    getAgentBots: (input) => client.rpc(teamCollabAgentBotsGetRpc, input),
    setAgentBots: (input) => client.rpc(teamCollabAgentBotsSetRpc, input),
    listMcpRegistry: () => client.rpc(teamCollabMcpRegistryListRpc, {}),
    upsertMcpTemplate: (input) => client.rpc(teamCollabMcpRegistryUpsertRpc, input),
    removeMcpTemplate: (input) => client.rpc(teamCollabMcpRegistryRemoveRpc, input),
    testMcpTemplate: (input) => client.rpc(teamCollabMcpRegistryTestRpc, input),
    saveBotSkill: (input) => client.rpc(teamCollabBotsSkillSaveRpc, input),
    deleteBotSkill: (input) => client.rpc(teamCollabBotsSkillDeleteRpc, input),
    readBotSkillFile: (input) => client.rpc(teamCollabBotsSkillFileReadRpc, input),
    getBuiltinSkillsStatus: (input) => client.rpc(teamCollabBotsBuiltinSkillsStatusRpc, input),
    installBuiltinSkills: (input) => client.rpc(teamCollabBotsBuiltinSkillsInstallRpc, input),
    saveBotSkillFile: (input) => client.rpc(teamCollabBotsSkillFileSaveRpc, input),
    deleteBotSkillFile: (input) => client.rpc(teamCollabBotsSkillFileDeleteRpc, input),
    getBotProfile: (input) => client.rpc(teamCollabBotsProfileGetRpc, input),
    saveBotProfile: (input) => client.rpc(teamCollabBotsProfileSaveRpc, input),
    readBotKnowledge: (input) => client.rpc(teamCollabBotsKnowledgeReadRpc, input),
    readBotProgressReport: (input) => client.rpc(teamCollabBotsProgressReportReadRpc, input),
    saveBotKnowledge: (input) => client.rpc(teamCollabBotsKnowledgeSaveRpc, input),
    deleteBotKnowledge: (input) => client.rpc(teamCollabBotsKnowledgeDeleteRpc, input),
    moveBotKnowledge: (input) => client.rpc(teamCollabBotsKnowledgeMoveRpc, input),
    foldBotMemory: (input) => client.rpc(teamCollabBotsMemoryFoldRpc, input),
    triggerBotRun: (input) => client.rpc(teamCollabBotsTriggerRunRpc, input),
    toggleBotSchedule: (input) => client.rpc(teamCollabBotsScheduleToggleRpc, input),
    rerunBotSchedule: (input) => client.rpc(teamCollabBotsScheduleRerunRpc, input),
    cancelWorkspaceAgent: (input) => client.rpc(teamCollabWorkspacesAgentCancelRpc, input),
    resetBotGuardrail: (input) => client.rpc(teamCollabBotsGuardrailResetRpc, input),
    testBotWebhook: (input) => client.rpc(teamCollabBotsWebhookTestRpc, input),
    updateBotThread: (input) => client.rpc(teamCollabBotsThreadUpdateRpc, input),
    batchArchiveBotThreads: (input) => client.rpc(teamCollabBotsThreadsBatchArchiveRpc, input),
    resolveBotEvolution: (input) => client.rpc(teamCollabBotsEvolutionResolveRpc, input),
    listPendingBotEvolutions: (input) =>
      client.rpc(teamCollabBotsEvolutionListPendingRpc, input ?? {}),
    listBotEvolutionHistory: (input) =>
      client.rpc(teamCollabBotsEvolutionListHistoryRpc, input ?? {}),
    rollbackBotEvolution: (input) => client.rpc(teamCollabBotsEvolutionRollbackRpc, input),
    batchAcceptBotEvolutions: (input) => client.rpc(teamCollabBotsEvolutionBatchAcceptRpc, input),
    batchDecideBotEvolutions: (input) => client.rpc(teamCollabBotsEvolutionBatchDecideRpc, input),
    previewHubBlueprint: (input) => client.rpc(teamCollabBotsHubBlueprintPreviewRpc, input),
    applyHubBlueprint: (input) => client.rpc(teamCollabBotsHubBlueprintApplyRpc, input),
    detachHubBinding: (input) => client.rpc(teamCollabBotsHubDetachRpc, input),
    promoteHubSkill: (input) => client.rpc(teamCollabBotsHubPromoteSkillRpc, input),
    optimizeText: (input) => client.rpc(teamCollabTextOptimizeRpc, input),
    listBotTasks: (input) => client.rpc(teamCollabBotsTasksListRpc, input ?? {}),
    getBotTask: (input) => client.rpc(teamCollabBotsTaskGetRpc, input),
    fetchBotDelegation: (input) => client.rpc(teamCollabBotsDelegationFetchRpc, input),
    nudgeBotDelegation: (input) => client.rpc(teamCollabBotsDelegationNudgeRpc, input),
    cancelBotDelegation: (input) => client.rpc(teamCollabBotsDelegationCancelRpc, input),
    listBotTaskDecisions: (input) =>
      client.rpc(teamCollabBotsTaskDecisionsListRpc, {
        limit: DECISION_PROXY_LIMITS.DETAIL_DECISIONS_DEFAULT_LIMIT,
        ...input,
      }),
    confirmBotDecision: (input) => client.rpc(teamCollabBotsDecisionConfirmRpc, input),
    overrideBotDecision: (input) => client.rpc(teamCollabBotsDecisionOverrideRpc, input),
    createBotTask: (input) => client.rpc(teamCollabBotsTaskCreateRpc, input),
    updateBotTask: (input) => client.rpc(teamCollabBotsTaskUpdateRpc, input),
    linkBotTask: (input) => client.rpc(teamCollabBotsTaskLinkRpc, input),
    dispatchBotTask: (input) => client.rpc(teamCollabBotsTaskDispatchRpc, input),
    getBotTopology: (input) => client.rpc(teamCollabBotsTopologyRpc, input ?? {}),
    getBotTaskFlow: (input) => client.rpc(teamCollabBotsTaskFlowRpc, input),
    threadReplyAndDispatch: (input) => client.rpc(teamCollabBotsThreadReplyAndDispatchRpc, input),
    taskAction: (input) => client.rpc(teamCollabBotsTaskActionRpc, input),
    directDelegate: (input) => client.rpc(teamCollabBotsDirectDelegateRpc, input),
    openBotGraph: (p) => openBotGraph(p, { skipHistory: true }),
    openBotLearning: (p) => openBotLearning(p, { skipHistory: true }),
    openBotTasks: (p) => openBotTasks(p, { skipHistory: true }),
    listProviders: () =>
      readProviderCatalogFromApi(
        client.paseo?.providers as Parameters<typeof readProviderCatalogFromApi>[0],
        {
          refresh: false,
          onWarning: (msg) => console.warn(`[TeamCollab] ${msg}`),
        },
      ),
    refreshProviders: () =>
      readProviderCatalogFromApi(
        client.paseo?.providers as Parameters<typeof readProviderCatalogFromApi>[0],
        {
          refresh: true,
          onWarning: (msg) => console.warn(`[TeamCollab] ${msg}`),
        },
      ),
    listProviderModels: async (provider) => {
      const listModels = client.paseo?.providers?.listModels;
      if (typeof listModels !== "function") {
        return [];
      }
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let res: Awaited<ReturnType<typeof listModels>>;
      try {
        res = await Promise.race([
          listModels(provider as never),
          new Promise<never>((_, reject) => {
            timeoutTimer = setTimeout(() => {
              reject(new Error("Timed out loading provider models"));
            }, 20_000);
          }),
        ]);
      } finally {
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
        }
      }
      if (res?.error) {
        throw new Error(res.error);
      }
      const normalized = normalizeProviderModelOptions({
        provider,
        models: [],
        available: true,
        modelOptions: mapRawProviderModels(res?.models),
      });
      return normalized;
    },
    openBotWorkbench: (p) => openBotWorkbench(p, { skipNavSignal: true, skipHistory: true }),
  });
  cleanups.push(() => {
    soundRuntime.dispose();
    hostRegistration.dispose();
    hostIdListeners.clear();
  });

  if (typeof client.addSidebarView === "function") {
    cleanups.push(
      placeTeamCollabSidebar({
        getHostId: () => resolvedHostId,
        subscribeHost: (listener) => {
          hostIdListeners.add(listener);
          return () => {
            hostIdListeners.delete(listener);
          };
        },
        localHosts: () => readLocalHostIds(),
        featureVersion: TEAM_COLLAB_SIDEBAR_FEATURE_VERSION,
        addSidebar: () =>
          client.addSidebarView({
            id: "team-collab-workspaces",
            title: messages.message("sidebarView.title"),
            description: messages.message("sidebarView.description"),
            Component: (props) => <TeamCollabSidebar {...props} onOpenScreen={client.openScreen} />,
          }),
      }),
    );
  }

  void hostRegistration.entry.fetchSnapshot().catch((error) => {
    console.error("[TeamCollab] Initial sidebar snapshot failed:", error);
  });

  // 1. New Workspace Owner Picker & Worktree Guidance
  if (typeof client.addNewWorkspaceItem === "function") {
    cleanups.push(
      client.addNewWorkspaceItem({
        id: "team-collab-owner",
        Component: (props) => <NewWorkspaceOwnerItem {...props} />,
      }),
    );
  }

  // 2. Sidebar Workspace Row Attribution Badge
  if (typeof client.addWorkspaceRowBadgeItem === "function") {
    cleanups.push(
      client.addWorkspaceRowBadgeItem({
        id: "team-collab-owner-badge",
        title: messages.message("badge.title"),
        icon: "UserCheck",
        Component: (props) => <WorkspaceOwnerBadge {...props} />,
      }),
    );
  }

  // 3. Team Usage & Audit Ledger Screen + PR/Issue Links Screen + Sidebar Footer Entry
  if (typeof client.addScreen === "function") {
    cleanups.push(
      client.addScreen({
        id: TEAM_USAGE_SCREEN_ID,
        title: messages.message("screen.usageTitle"),
        Component: (props) => <TeamUsageScreen {...props} onOpenSettings={openSettingsScreen} />,
      }),
    );
    cleanups.push(
      client.addScreen({
        id: TEAM_LINKS_SCREEN_ID,
        title: messages.message("screen.linksTitle"),
        Component: (props) => <PrLinksScreen {...props} />,
      }),
    );
    cleanups.push(
      client.addScreen({
        id: TEAM_BOT_WORKBENCH_SCREEN_ID,
        title: (params) =>
          params.botName?.trim() ||
          getCachedBotName(params.hostId || resolvedHostId || undefined, params.botId ?? "") ||
          messages.message("bots.workbenchTitle"),
        Component: (props) => <BotWorkbenchScreen {...props} onOpenScreen={client.openScreen} />,
      }),
    );
    cleanups.push(
      client.addScreen({
        id: TEAM_BOT_GRAPH_SCREEN_ID,
        title: messages.message("botGraph.screenTitle"),
        Component: (props) => <BotGraphScreen {...props} onOpenScreen={client.openScreen} />,
      }),
    );
    cleanups.push(
      client.addScreen({
        id: TEAM_BOT_TASKS_SCREEN_ID,
        title: messages.message("screen.botTasksTitle"),
        Component: (props) => <BotTasksScreen {...props} onOpenScreen={client.openScreen} />,
      }),
    );
    cleanups.push(
      client.addScreen({
        id: TEAM_BOT_LEARNING_SCREEN_ID,
        title: messages.message("bots.learningTabTitle"),
        Component: (props) => <BotLearningTab {...props} onOpenScreen={client.openScreen} />,
      }),
    );
  }

  if (typeof client.addSidebarFooterItem === "function") {
    cleanups.push(
      client.addSidebarFooterItem({
        id: "team-collab-usage-footer",
        title: messages.message("sidebar.teamUsage"),
        Component: (props) => <TeamSidebarFooterItem {...props} />,
      }),
    );
  }

  // 4. Plugin Settings & Write-Only Credential Management Screen
  if (typeof client.addSettingsScreen === "function") {
    cleanups.push(
      client.addSettingsScreen({
        id: TEAM_SETTINGS_SCREEN_ID,
        title: messages.message("settings.title"),
        icon: "Users",
        Component: (props) => <TeamCollabSettingsScreen {...props} onOpenUsage={openUsageScreen} />,
      }),
    );
  }

  let removeDelegationTransformer: (() => void) | null = null;
  let delegationFooterDisposed = false;
  const getDelegationFooterCutoffAtMs = (): number | null =>
    getDelegationFooterRegistrySnapshot(resolvedHostId).footerCutoffAtMs;

  const registerDelegationTransformer = (): (() => void) | null => {
    if (delegationFooterDisposed || typeof client.addTimelineTransformer !== "function") {
      return null;
    }
    return client.addTimelineTransformer({
      id: TEAM_COLLAB_DELEGATION_CARD_TRANSFORMER_ID,
      query: { itemType: "tool_call" },
      transform: ({ item }) => {
        const footerSnap = getDelegationFooterRegistrySnapshot(resolvedHostId);
        return transformDelegationToolCallItem(item, {
          footerCutoffAtMs: getDelegationFooterCutoffAtMs(),
          footerDelegationIds: footerSnap.footerDelegationIds,
          footerCallIds: footerSnap.footerCallIds,
        });
      },
    });
  };

  const reregisterDelegationTransformer = (): void => {
    const prevCleanup = removeDelegationTransformer;
    removeDelegationTransformer = null;
    prevCleanup?.();
    if (delegationFooterDisposed || typeof client.addTimelineTransformer !== "function") {
      return;
    }
    removeDelegationTransformer = registerDelegationTransformer();
  };

  // Register before starting sync session so synchronous initial subscription callbacks
  // cleanly replace the initial handle without leaking or colliding on duplicate IDs.
  reregisterDelegationTransformer();

  const delegationFooterSync = createDelegationFooterSyncSession({
    getHostId: () => resolvedHostId,
    fetchFooterState:
      typeof client.rpc === "function"
        ? () => client.rpc(teamCollabBotsDelegationFooterStateRpc, {})
        : undefined,
    subscribeFooterEvents:
      typeof client.subscribe === "function"
        ? (onEvent, subOptions) =>
            client.subscribe(
              teamCollabBotsDelegationFooterEventsSubscription,
              {},
              onEvent,
              subOptions,
            )
        : undefined,
    onStateChanged: () => {
      reregisterDelegationTransformer();
    },
  });

  const unsubscribeFooterHostChange = (() => {
    let lastFooterHostId: string | null = resolvedHostId;
    const listener = () => {
      if (!delegationFooterDisposed && resolvedHostId && resolvedHostId !== lastFooterHostId) {
        const previousHostId = lastFooterHostId;
        lastFooterHostId = resolvedHostId;
        if (previousHostId === null) {
          if (adoptLocalDelegationFooterState(resolvedHostId)) {
            reregisterDelegationTransformer();
          }
        } else {
          void delegationFooterSync.refresh();
        }
      }
    };
    hostIdListeners.add(listener);
    return () => {
      hostIdListeners.delete(listener);
    };
  })();

  cleanups.push(() => {
    delegationFooterDisposed = true;
    unsubscribeFooterHostChange();
    delegationFooterSync.dispose();
    const prevCleanup = removeDelegationTransformer;
    removeDelegationTransformer = null;
    prevCleanup?.();
  });

  if (typeof client.addTimelineRenderer === "function") {
    cleanups.push(
      client.addTimelineRenderer({
        kind: TEAM_COLLAB_AGENT_CARRYOVER_TIMELINE_KIND,
        version: TEAM_COLLAB_AGENT_CARRYOVER_TIMELINE_VERSION,
        schema: CrossHostAgentCarryoverTimelineDataSchema,
        Component: (props) => <AgentCarryoverCard {...props} />,
      }),
    );
    cleanups.push(
      client.addTimelineRenderer({
        kind: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND,
        version: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_VERSION,
        schema: DelegationCardTimelineDataSchema,
        Component: (props) => (
          <BotDelegationTimelineCard
            {...props}
            hostId={resolvedHostId}
            getBotTask={(input) => client.rpc(teamCollabBotsTaskGetRpc, input)}
            fetchDelegation={(input) => client.rpc(teamCollabBotsDelegationFetchRpc, input)}
            nudgeDelegation={(input) => client.rpc(teamCollabBotsDelegationNudgeRpc, input)}
            cancelDelegation={(input) => client.rpc(teamCollabBotsDelegationCancelRpc, input)}
            subscribeTaskEvents={
              typeof client.subscribe === "function"
                ? (listener) => {
                    try {
                      const sub = client.subscribe(
                        teamCollabBotsTasksEventsSubscription,
                        {},
                        (event) => {
                          listener(event);
                        },
                      );
                      void sub?.ready?.catch(() => {});
                      return () => {
                        try {
                          sub?.();
                        } catch {
                          // Ignore unsubscribe error on closed stream
                        }
                      };
                    } catch {
                      return () => {};
                    }
                  }
                : undefined
            }
          />
        ),
      }),
    );
    cleanups.push(
      client.addTimelineRenderer({
        kind: TEAM_COLLAB_BOT_TASK_TIMELINE_KIND,
        version: TEAM_COLLAB_BOT_TASK_TIMELINE_VERSION,
        schema: BotTaskTimelineCardDataSchema,
        Component: (props) => (
          <BotTaskTimelineCard
            {...props}
            hostId={resolvedHostId}
            onLocateTask={(targetBotId, targetTaskId) => {
              const targetHost = resolvedHostId || getTeamCollabHosts()[0]?.hostId || "local";
              requestFocusBotTask({
                hostId: targetHost,
                botId: targetBotId,
                taskId: targetTaskId,
              });
              openBotWorkbench({
                hostId: resolvedHostId ?? undefined,
                botId: targetBotId,
                inspectorTab: "tasks",
                focusTaskId: targetTaskId,
              });
            }}
          />
        ),
      }),
    );
    cleanups.push(
      client.addTimelineRenderer({
        kind: TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_KIND,
        version: TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_VERSION,
        schema: ProgressReportTimelineCardDataSchema,
        Component: (props) => (
          <ProgressReportCard
            {...props}
            hostId={resolvedHostId}
            onOpenTasksBoard={(targetBotId, targetTaskId) => {
              const targetHost = resolvedHostId || getTeamCollabHosts()[0]?.hostId || "local";
              if (targetTaskId) {
                requestFocusBotTask({
                  hostId: targetHost,
                  botId: targetBotId,
                  taskId: targetTaskId,
                });
              }
              openBotWorkbench({
                hostId: resolvedHostId ?? undefined,
                botId: targetBotId,
                inspectorTab: "tasks",
                ...(targetTaskId ? { focusTaskId: targetTaskId } : {}),
              });
            }}
          />
        ),
      }),
    );
  }

  // 4b. Workspace Handoff Panel, Agent Bots Panel, Composer Bots Item & HANDOFF.md File Panel
  if (typeof client.addComposerItem === "function") {
    cleanups.push(
      client.addComposerItem({
        id: "team-collab-agent-bots-composer",
        Component: (props) => <AgentBotComposerItem {...props} />,
      }),
    );
  }

  if (typeof client.addAgentPanel === "function") {
    cleanups.push(
      client.addAgentPanel({
        id: TEAM_COLLAB_AGENT_BOTS_PANEL_ID,
        title: messages.message("bots.agentPanelTitle"),
        icon: "Bot",
        locations: ["workspace", "explorer"],
        Component: (props) => <AgentBotsPanel {...props} />,
      }),
    );
  }

  if (typeof client.addWorkspacePanel === "function") {
    cleanups.push(
      client.addWorkspacePanel({
        id: TEAM_HANDOFF_PANEL_ID,
        title: messages.message("screen.handoffPanelTitle"),
        icon: "ArrowRightLeft",
        locations: ["workspace", "explorer"],
        Component: (props) => <HandoffWorkspacePanelHost {...props} />,
      }),
    );
  }

  if (typeof client.addFilePanel === "function") {
    cleanups.push(
      client.addFilePanel({
        id: TEAM_HANDOFF_FILE_PANEL_ID,
        title: messages.message("screen.handoffPanelTitle"),
        icon: "ArrowRightLeft",
        files: {
          extensions: [],
          filenames: ["HANDOFF.md"],
        },
        Component: (props) => <HandoffFilePanelHost {...props} />,
      }),
    );
  }

  // 5. Command Center Shortcuts
  const translateNaming = (
    key:
      | "naming.commandApplied"
      | "naming.commandUnlocked"
      | "naming.commandNoAgent"
      | "naming.commandSkipped"
      | "naming.commandFailed",
    params?: Record<string, string>,
  ): string => {
    const hostTranslate =
      typeof client.i18n?.t === "function"
        ? (k: string, p?: Record<string, string | number>) =>
            client.i18n.t(messages, k as never, p as never)
        : null;
    return translateWithLanguageOverride(hostTranslate, key, params);
  };

  if (typeof client.addCommandCenterItem === "function") {
    cleanups.push(
      client.addCommandCenterItem({
        id: "team-collab-open-usage",
        title: messages.message("command.openUsage"),
        icon: "BarChart3",
        context: "global",
        keywords: ["team", "usage", "tokens", "ledger", "commits", "audit"],
        onSelect({ openScreen }) {
          openScreenWithHistory(openScreen, { screenId: TEAM_USAGE_SCREEN_ID });
        },
      }),
    );
    cleanups.push(
      client.addCommandCenterItem({
        id: "team-collab-open-board",
        title: messages.message("command.openBoard"),
        icon: "Columns3",
        context: "global",
        keywords: ["team", "board", "flow", "handoff", "kanban", "review"],
        onSelect({ openScreen }) {
          openScreenWithHistory(openScreen, {
            screenId: TEAM_USAGE_SCREEN_ID,
            params: { tab: "board" },
          });
        },
      }),
    );
    cleanups.push(
      client.addCommandCenterItem({
        id: "team-collab-open-audit",
        title: messages.message("command.openAudit"),
        icon: "ShieldAlert",
        context: "global",
        keywords: ["team", "audit", "security", "permission", "log", "guard"],
        onSelect({ openScreen }) {
          openScreenWithHistory(openScreen, {
            screenId: TEAM_USAGE_SCREEN_ID,
            params: { tab: "audit" },
          });
        },
      }),
    );
    cleanups.push(
      client.addCommandCenterItem({
        id: "team-collab-open-handoff",
        title: messages.message("command.openHandoff"),
        icon: "ArrowRightLeft",
        context: "workspace",
        keywords: ["handoff", "review", "annotate", "team", "return"],
        onSelect({ openPanel }) {
          openPanel?.(TEAM_HANDOFF_PANEL_ID);
        },
      }),
    );
    cleanups.push(
      client.addCommandCenterItem({
        id: "team-collab-find-links",
        title: messages.message("command.findLinks"),
        icon: "GitPullRequest",
        context: "global",
        keywords: ["pr", "mr", "issue", "pull", "merge", "port", "link", "workspace"],
        onSelect({ openScreen }) {
          openScreenWithHistory(openScreen, { screenId: TEAM_LINKS_SCREEN_ID });
        },
      }),
    );
    cleanups.push(
      client.addCommandCenterItem({
        id: "team-collab-open-settings",
        title: messages.message("command.openSettings"),
        icon: "KeyRound",
        context: "global",
        keywords: ["team", "members", "gitea", "github", "ssh", "credentials"],
        onSelect({ openSettings }) {
          openSettings(TEAM_SETTINGS_SCREEN_ID);
        },
      }),
    );
    cleanups.push(
      client.addCommandCenterItem({
        id: "team-collab-sound-toggle-mute",
        title: messages.message("command.soundToggleMute"),
        icon: "VolumeX",
        context: "global",
        keywords: ["sound", "audio", "mute", "unmute", "alert"],
        onSelect() {
          toggleSoundMuted();
        },
      }),
    );
    cleanups.push(
      client.addCommandCenterItem({
        id: "team-collab-sound-dnd-30m",
        title: messages.message("command.soundDnd30m"),
        icon: "BellOff",
        context: "global",
        keywords: ["sound", "dnd", "quiet", "30m", "snooze"],
        onSelect() {
          setSoundDndMinutes(30);
        },
      }),
    );
    cleanups.push(
      client.addCommandCenterItem({
        id: "team-collab-sound-dnd-1h",
        title: messages.message("command.soundDnd1h"),
        icon: "BellOff",
        context: "global",
        keywords: ["sound", "dnd", "quiet", "1h", "60m", "snooze"],
        onSelect() {
          setSoundDndMinutes(60);
        },
      }),
    );
    cleanups.push(
      client.addCommandCenterItem({
        id: "team-collab-sound-dnd-clear",
        title: messages.message("command.soundDndClear"),
        icon: "Volume2",
        context: "global",
        keywords: ["sound", "dnd", "clear", "resume", "alert"],
        onSelect() {
          setSoundDndMinutes(null);
        },
      }),
    );
    cleanups.push(
      client.addCommandCenterItem({
        id: "team-collab-sound-open-settings",
        title: messages.message("command.soundSettings"),
        icon: "Volume2",
        context: "global",
        keywords: ["sound", "audio", "tone", "pack", "voice", "settings"],
        onSelect({ openSettings }) {
          openSettings(TEAM_SETTINGS_SCREEN_ID);
        },
      }),
    );
    cleanups.push(
      client.addCommandCenterItem({
        id: "team-collab-naming-workspace",
        title: messages.message("command.namingWorkspace"),
        icon: "Sparkles",
        context: "workspace",
        keywords: ["naming", "rename", "title", "autoname", "rule", "workspace"],
        async onSelect({ workspace, rpc }) {
          try {
            const res = await rpc(teamCollabNamingApplyWorkspaceRpc, {
              workspaceId: workspace.id,
              forceOverwriteLocked: true,
              unlock: true,
              actorMemberId: getDefaultMemberId(),
            });
            if (res.applied) {
              void hostRegistration.entry.fetchSnapshot([workspace.id]).catch(() => {});
              emitNamingCommandFeedback({
                kind: "success",
                message: translateNaming("naming.commandApplied", {
                  title: res.title ?? workspace.id,
                }),
              });
            } else {
              const reason = res.skippedReason ?? "unknown";
              console.warn(`[TeamCollab] Workspace naming skipped (${reason})`);
              emitNamingCommandFeedback({
                kind: "info",
                message: translateNaming("naming.commandSkipped", { reason }),
              });
            }
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            console.warn(`[TeamCollab] Workspace naming failed: ${msg}`);
            emitNamingCommandFeedback({
              kind: "error",
              message: translateNaming("naming.commandFailed", { error: msg }),
            });
          }
        },
      }),
    );
    cleanups.push(
      client.addCommandCenterItem({
        id: "team-collab-naming-agent",
        title: messages.message("command.namingAgent"),
        icon: "Sparkles",
        context: "agent",
        keywords: ["naming", "rename", "title", "autoname", "rule", "agent"],
        async onSelect({ agent, workspace, rpc }) {
          try {
            const res = await rpc(teamCollabNamingApplyAgentRpc, {
              agentId: agent.id,
              forceOverwriteLocked: true,
              unlock: true,
              actorMemberId: getDefaultMemberId(),
            });
            if (res.applied) {
              if (workspace?.id) {
                void hostRegistration.entry.fetchSnapshot([workspace.id]).catch(() => {});
              }
              emitNamingCommandFeedback({
                kind: "success",
                message: translateNaming("naming.commandApplied", {
                  title: res.title ?? agent.id,
                }),
              });
            } else {
              const reason = res.skippedReason ?? "unknown";
              console.warn(`[TeamCollab] Agent naming skipped (${reason})`);
              emitNamingCommandFeedback({
                kind: "info",
                message: translateNaming("naming.commandSkipped", { reason }),
              });
            }
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            console.warn(`[TeamCollab] Agent naming failed: ${msg}`);
            emitNamingCommandFeedback({
              kind: "error",
              message: translateNaming("naming.commandFailed", { error: msg }),
            });
          }
        },
      }),
    );
    cleanups.push(
      client.addCommandCenterItem({
        id: "team-collab-naming-open-settings",
        title: messages.message("command.namingSettings"),
        icon: "Sparkles",
        context: "global",
        keywords: ["naming", "rule", "template", "title", "autoname", "settings"],
        onSelect({ openSettings }) {
          openSettings(TEAM_SETTINGS_SCREEN_ID);
        },
      }),
    );
    cleanups.push(
      client.addCommandCenterItem({
        id: "team-collab-open-bots",
        title: messages.message("command.openBots"),
        icon: "Bot",
        context: "global",
        keywords: ["bot", "bots", "orchestrator", "ops", "messenger", "schedule"],
        async onSelect({ openScreen }) {
          const actorMemberId = getDefaultMemberId();
          const hosts = getTeamCollabHosts().filter((h) => h.hostId && h.listBots);
          let fallbackFirst: BotRuntimeSummary | null = null;
          for (const h of hosts) {
            try {
              const res = await h.listBots!({ actorMemberId: actorMemberId ?? undefined });
              const bots = res.bots ?? [];
              const { visible } = partitionBotsByVisibility(bots);
              const firstVisible = visible[0];
              if (firstVisible) {
                const firstName = firstVisible.bot.name?.trim() || undefined;
                if (firstName) {
                  cacheBotName(firstVisible.hostId, firstVisible.bot.id, firstName);
                }
                notifyBotWorkbenchNavigation({
                  hostId: firstVisible.hostId,
                  botId: firstVisible.bot.id,
                });
                recordNavHistoryEntry({
                  kind: "bot-thread",
                  hostId: firstVisible.hostId,
                  botId: firstVisible.bot.id,
                  ...(firstName ? { botName: firstName } : {}),
                });
                openScreen({
                  screenId: TEAM_BOT_WORKBENCH_SCREEN_ID,
                  params: {
                    hostId: firstVisible.hostId,
                    botId: firstVisible.bot.id,
                    ...(firstName ? { botName: firstName } : {}),
                    ...(actorMemberId ? { actorMemberId } : {}),
                  },
                });
                return;
              }
              if (!fallbackFirst && bots[0]) {
                fallbackFirst = bots[0];
              }
            } catch {
              // Try next host
            }
          }
          if (fallbackFirst) {
            const fallbackName = fallbackFirst.bot.name?.trim() || undefined;
            if (fallbackName) {
              cacheBotName(fallbackFirst.hostId, fallbackFirst.bot.id, fallbackName);
            }
            notifyBotWorkbenchNavigation({
              hostId: fallbackFirst.hostId,
              botId: fallbackFirst.bot.id,
            });
            recordNavHistoryEntry({
              kind: "bot-thread",
              hostId: fallbackFirst.hostId,
              botId: fallbackFirst.bot.id,
              ...(fallbackName ? { botName: fallbackName } : {}),
            });
            openScreen({
              screenId: TEAM_BOT_WORKBENCH_SCREEN_ID,
              params: {
                hostId: fallbackFirst.hostId,
                botId: fallbackFirst.bot.id,
                ...(fallbackName ? { botName: fallbackName } : {}),
                ...(actorMemberId ? { actorMemberId } : {}),
              },
            });
            return;
          }
          try {
            const localRes = await client.rpc(teamCollabBotsListRpc, {
              actorMemberId: actorMemberId ?? undefined,
            });
            const localBots = localRes.bots ?? [];
            const { visible: localVisible } = partitionBotsByVisibility(localBots);
            const firstLocal = localVisible[0] ?? localBots[0];
            if (firstLocal) {
              const localName = firstLocal.bot.name?.trim() || undefined;
              if (localName) {
                cacheBotName(firstLocal.hostId, firstLocal.bot.id, localName);
              }
              notifyBotWorkbenchNavigation({
                hostId: firstLocal.hostId,
                botId: firstLocal.bot.id,
              });
              recordNavHistoryEntry({
                kind: "bot-thread",
                hostId: firstLocal.hostId,
                botId: firstLocal.bot.id,
                ...(localName ? { botName: localName } : {}),
              });
              openScreen({
                screenId: TEAM_BOT_WORKBENCH_SCREEN_ID,
                params: {
                  hostId: firstLocal.hostId,
                  botId: firstLocal.bot.id,
                  ...(localName ? { botName: localName } : {}),
                  ...(actorMemberId ? { actorMemberId } : {}),
                },
              });
              return;
            }
          } catch {
            // Fall through to usage screen if no bots configured
          }
          openScreenWithHistory(openScreen, { screenId: TEAM_USAGE_SCREEN_ID });
        },
      }),
    );
    cleanups.push(
      client.addCommandCenterItem({
        id: "team-collab-open-bot-graph",
        title: messages.message("command.openBotGraph"),
        icon: "GitMerge",
        context: "global",
        keywords: ["bot", "bots", "graph", "topology", "flow", "dag", "collaboration"],
        onSelect({ openScreen }) {
          const actorMemberId = getDefaultMemberId();
          const firstHost = getTeamCollabHosts().find((h) => h.hostId);
          openScreenWithHistory(openScreen, {
            screenId: TEAM_BOT_GRAPH_SCREEN_ID,
            ...(firstHost?.hostId ? { hostId: firstHost.hostId } : {}),
            params: {
              ...(firstHost?.hostId ? { hostId: firstHost.hostId } : {}),
              tab: "topology",
              ...(actorMemberId ? { actorMemberId } : {}),
            },
          });
        },
      }),
    );
    cleanups.push(
      client.addCommandCenterItem({
        id: "team-collab-open-bot-tasks",
        title: messages.message("command.openBotTasks"),
        icon: "ListChecks",
        context: "global",
        keywords: ["bot", "bots", "task", "tasks", "queue", "drift", "任务", "全部任务"],
        onSelect({ openScreen }) {
          const actorMemberId = getDefaultMemberId();
          const teamHosts = getTeamCollabHosts();
          const targetHost =
            teamHosts.find((h) => h.hostId && typeof h.listBots === "function") ??
            teamHosts.find((h) => h.hostId);
          const nextParams: Record<string, string> = {
            ...(targetHost?.hostId ? { hostId: targetHost.hostId } : {}),
            ...(actorMemberId ? { actorMemberId } : {}),
          };
          openScreenWithHistory(openScreen, {
            screenId: TEAM_BOT_TASKS_SCREEN_ID,
            ...(targetHost?.hostId ? { hostId: targetHost.hostId } : {}),
            ...(Object.keys(nextParams).length > 0 ? { params: nextParams } : {}),
          });
        },
      }),
    );
    cleanups.push(
      client.addCommandCenterItem({
        id: "team-collab-open-bot-learning",
        title: messages.message("command.openBotLearning"),
        icon: "Sparkles",
        context: "global",
        keywords: [
          "bot",
          "bots",
          "learning",
          "evolution",
          "proposal",
          "proposals",
          "review",
          "学习",
          "提案",
          "进化",
        ],
        onSelect({ openScreen }) {
          const actorMemberId = getDefaultMemberId();
          openScreenWithHistory(openScreen, {
            screenId: TEAM_BOT_LEARNING_SCREEN_ID,
            ...(actorMemberId ? { params: { actorMemberId } } : {}),
          });
        },
      }),
    );
  }

  // 6. /iam & /handoff Workspace Slash Commands
  if (typeof client.addSlashCommand === "function") {
    cleanups.push(
      client.addSlashCommand({
        name: "handoff",
        description: messages.message("slash.handoffDescription"),
        argumentHint: messages.message("slash.handoffHint"),
        context: "workspace",
        async onSubmit(context) {
          const parsed = parseHandoffSlashArgs(context.args);
          if (parsed.kind === "open_panel") {
            context.openPanel?.(TEAM_HANDOFF_PANEL_ID);
            return;
          }

          const actorMemberId = getDefaultMemberId();
          try {
            const res = await context.rpc(teamCollabHandoffCreateRpc, {
              workspaceId: context.workspace.id,
              targetKind: parsed.kind,
              targetMemberId: parsed.kind === "member" ? parsed.memberId : null,
              targetTeamId: parsed.kind === "team" ? parsed.teamId : null,
              actionKind: "handoff",
              note: parsed.note,
              actorMemberId,
              interruptRunning: false,
            });

            if (!res.ok && res.blockedByRunningAgents.length > 0) {
              publishHandoffSlashFeedback(context.workspace.id, {
                kind: "conflict",
                conflict: {
                  reason: "running_agents",
                  currentHandoffId: null,
                  currentOwner: res.owner,
                  currentPendingTeam: res.pendingTeam,
                  message: null,
                },
              });
              context.openPanel?.(TEAM_HANDOFF_PANEL_ID);
              return;
            }

            if (res.conflict || !res.ok) {
              publishHandoffSlashFeedback(context.workspace.id, {
                kind: "conflict",
                conflict: res.conflict,
              });
              void hostRegistration.entry.fetchSnapshot([context.workspace.id]).catch(() => {});
              context.openPanel?.(TEAM_HANDOFF_PANEL_ID);
              return;
            }

            setLiveWorkspaceOwner(context.workspace.id, res.owner, {
              isWorktree: res.isWorktree,
              pendingTeam: res.pendingTeam,
            });
            if (resolvedHostId) {
              setOptimisticCrossHostOwner(
                resolvedHostId,
                context.workspace.id,
                res.owner,
                res.isWorktree,
                res.pendingTeam,
              );
            }
            void hostRegistration.entry.fetchSnapshot([context.workspace.id]).catch(() => {});
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            publishHandoffSlashFeedback(context.workspace.id, {
              kind: "error",
              error: msg,
            });
            context.openPanel?.(TEAM_HANDOFF_PANEL_ID);
          }
        },
      }),
    );
    cleanups.push(
      client.addSlashCommand({
        name: "iam",
        description: messages.message("slash.iamDescription"),
        argumentHint: messages.message("slash.iamHint"),
        context: "workspace",
        async onSubmit(context) {
          const rawArg = context.args.trim();
          const cleaned = rawArg.replace(/^@/, "");

          if (cleaned.toLowerCase() === "clear" || cleaned.toLowerCase() === "none") {
            const res = await context.rpc(teamCollabWorkspaceAssignRpc, {
              workspaceId: context.workspace.id,
              memberId: null,
              actorMemberId: getDefaultMemberId(),
              deviceReaderId: getDeviceReaderId(),
            });
            setLiveWorkspaceOwner(context.workspace.id, res.owner, {
              isWorktree: res.isWorktree,
              pendingTeam: null,
            });
            if (resolvedHostId) {
              setOptimisticCrossHostOwner(
                resolvedHostId,
                context.workspace.id,
                res.owner,
                res.isWorktree,
                null,
              );
            }
            void hostRegistration.entry.fetchSnapshot([context.workspace.id]).catch(() => {});
            return;
          }

          if (cleaned.length > 0) {
            const res = await context.rpc(teamCollabWorkspaceAssignRpc, {
              workspaceId: context.workspace.id,
              memberId: cleaned,
              actorMemberId: getDefaultMemberId(),
              deviceReaderId: getDeviceReaderId(),
            });
            setLiveWorkspaceOwner(context.workspace.id, res.owner, {
              isWorktree: res.isWorktree,
              pendingTeam: null,
            });
            if (resolvedHostId) {
              setOptimisticCrossHostOwner(
                resolvedHostId,
                context.workspace.id,
                res.owner,
                res.isWorktree,
                null,
              );
            }
            const prevDefaultMember = getDefaultMemberId();
            if (
              cleaned !== SYSTEM_BOT_MEMBER_ID &&
              (!prevDefaultMember || prevDefaultMember === cleaned)
            ) {
              setDefaultMemberId(cleaned);
            }
            void hostRegistration.entry.fetchSnapshot([context.workspace.id]).catch(() => {});
            return;
          }

          const defaultMember = getDefaultMemberId();
          if (defaultMember) {
            const res = await context.rpc(teamCollabWorkspaceAssignRpc, {
              workspaceId: context.workspace.id,
              memberId: defaultMember,
              actorMemberId: defaultMember,
              deviceReaderId: getDeviceReaderId(),
            });
            setLiveWorkspaceOwner(context.workspace.id, res.owner, {
              isWorktree: res.isWorktree,
            });
            if (resolvedHostId) {
              setOptimisticCrossHostOwner(
                resolvedHostId,
                context.workspace.id,
                res.owner,
                res.isWorktree,
              );
            }
            void hostRegistration.entry.fetchSnapshot([context.workspace.id]).catch(() => {});
          } else {
            context.openSettings(TEAM_SETTINGS_SCREEN_ID);
          }
        },
      }),
    );
    cleanups.push(
      client.addSlashCommand({
        name: "sound",
        description: messages.message("slash.soundDescription"),
        argumentHint: messages.message("slash.soundHint"),
        context: "workspace",
        async onSubmit(context) {
          const raw = context.args.trim();
          const tokens = raw ? raw.split(/\s+/) : [];
          const cmd = (tokens[0] ?? "").toLowerCase();
          const arg = (tokens[1] ?? "").toLowerCase();

          if (!cmd) {
            context.openSettings(TEAM_SETTINGS_SCREEN_ID);
            return;
          }
          if (cmd === "mute") {
            updateDeviceSoundPreferences({ muted: true });
            return;
          }
          if (cmd === "unmute") {
            updateDeviceSoundPreferences({ muted: false });
            return;
          }
          if (cmd === "dnd") {
            if (arg === "off" || arg === "clear" || arg === "0") {
              setSoundDndMinutes(null);
              return;
            }
            if (arg === "1h" || arg === "60" || arg === "60m") {
              setSoundDndMinutes(60);
              return;
            }
            if (arg === "30m" || arg === "30" || !arg) {
              setSoundDndMinutes(30);
              return;
            }
            const parsedMinMatch = /^(\d+)m?$/.exec(arg);
            if (parsedMinMatch) {
              const mins = Number.parseInt(parsedMinMatch[1]!, 10);
              if (Number.isFinite(mins) && mins > 0) {
                setSoundDndMinutes(mins);
                return;
              }
            }
          }
          if (cmd === "ws") {
            const current =
              parseWorkspaceSoundOverrideMetadata(
                (context.workspace as { metadata?: unknown }).metadata,
              ) ??
              getLiveWorkspaceRecord(context.workspace.id)?.soundOverride ??
              null;
            let nextOverride: WorkspaceSoundOverride | null | undefined;
            if (arg === "mute") {
              nextOverride = { ...current, muted: true };
            } else if (arg === "unmute") {
              const { muted: _ignored, ...rest } = current ?? {};
              nextOverride = serializeWorkspaceSoundOverrideMetadata(rest);
            } else if (arg === "reset" || arg === "default" || arg === "clear") {
              nextOverride = null;
            } else if (SOUND_PACK_IDS.includes(arg as SoundPackId)) {
              const { muted: _ignored, ...rest } = current ?? {};
              nextOverride = { ...rest, packId: arg as SoundPackId };
            }

            if (nextOverride !== undefined) {
              const serialized = serializeWorkspaceSoundOverrideMetadata(nextOverride);
              try {
                if (resolvedHostId) {
                  await saveCrossHostWorkspaceSoundOverride(
                    resolvedHostId,
                    context.workspace.id,
                    serialized,
                  );
                } else {
                  await context.paseo?.workspaces?.ref?.(context.workspace.id)?.setMetadata({
                    [TEAM_COLLAB_SOUND_META_KEY]: serialized ? { ...serialized } : null,
                  } as Parameters<
                    ReturnType<
                      NonNullable<typeof context.paseo>["workspaces"]["ref"]
                    >["setMetadata"]
                  >[0]);
                }
              } catch (error) {
                console.warn("[TeamCollab] Failed to update workspace sound override:", error);
              }
              return;
            }
          }

          context.openSettings(TEAM_SETTINGS_SCREEN_ID);
        },
      }),
    );
    cleanups.push(
      client.addSlashCommand({
        name: "autoname",
        description: messages.message("slash.autonameDescription"),
        argumentHint: messages.message("slash.autonameHint"),
        context: "workspace",
        async onSubmit(context) {
          const rawArgs = context.args.trim();
          const tokenMatch = /^(\S+)(?:\s+([\s\S]*))?$/.exec(rawArgs);
          const subCmd = tokenMatch?.[1]?.toLowerCase() ?? "";
          const trailingArgs = tokenMatch?.[2]?.trim() ?? "";

          if (subCmd === "settings" || subCmd === "config") {
            context.openSettings(TEAM_SETTINGS_SCREEN_ID);
            return;
          }

          const findPrimaryWorkspaceAgentId = async (): Promise<string | null> => {
            if (!context.paseo?.agents?.list) {
              return null;
            }
            let fallbackId: string | null = null;
            let cursor: string | undefined;
            for (let pageIdx = 0; pageIdx < 5; pageIdx += 1) {
              const listed = await context.paseo.agents
                .list(cursor ? { page: { limit: 200, cursor } } : { page: { limit: 200 } })
                .catch(() => null);
              if (!listed) break;
              for (const entry of listed.entries ?? []) {
                const ag = (
                  entry as {
                    agent?: {
                      id?: string;
                      workspaceId?: string | null;
                      background?: boolean;
                      archivedAt?: unknown;
                      parentAgentId?: string | null;
                    };
                  }
                ).agent;
                if (
                  !ag?.id ||
                  ag.workspaceId !== context.workspace.id ||
                  ag.background ||
                  ag.archivedAt
                ) {
                  continue;
                }
                if (!ag.parentAgentId) {
                  return ag.id;
                }
                if (!fallbackId) {
                  fallbackId = ag.id;
                }
              }
              const nextCursor =
                listed.pageInfo?.hasMore && listed.pageInfo?.nextCursor
                  ? listed.pageInfo.nextCursor
                  : null;
              if (!nextCursor || nextCursor === cursor) {
                break;
              }
              cursor = nextCursor;
            }
            return fallbackId;
          };

          const actorMemberId = getDefaultMemberId();
          try {
            if (subCmd === "agent" || subCmd === "both") {
              const customPrompt = trailingArgs || null;
              let appliedTitle: string | null = null;
              if (subCmd === "both") {
                const wsRes = await context.rpc(teamCollabNamingApplyWorkspaceRpc, {
                  workspaceId: context.workspace.id,
                  prompt: customPrompt,
                  forceOverwriteLocked: true,
                  unlock: true,
                  actorMemberId,
                });
                if (wsRes.applied) {
                  appliedTitle = wsRes.title;
                }
              }
              const primaryAgentId = await findPrimaryWorkspaceAgentId();
              if (!primaryAgentId) {
                if (appliedTitle) {
                  void hostRegistration.entry.fetchSnapshot([context.workspace.id]).catch(() => {});
                }
                console.warn("[TeamCollab] /autoname: no active agent found in workspace");
                emitNamingCommandFeedback({
                  kind: "info",
                  message: translateNaming("naming.commandNoAgent"),
                });
                return;
              }
              const agRes = await context.rpc(teamCollabNamingApplyAgentRpc, {
                agentId: primaryAgentId,
                prompt: customPrompt,
                forceOverwriteLocked: true,
                unlock: true,
                actorMemberId,
              });
              void hostRegistration.entry.fetchSnapshot([context.workspace.id]).catch(() => {});
              if (agRes.applied) {
                emitNamingCommandFeedback({
                  kind: "success",
                  message: translateNaming("naming.commandApplied", {
                    title: agRes.title ?? appliedTitle ?? primaryAgentId,
                  }),
                });
              } else {
                const reason = agRes.skippedReason ?? "unknown";
                console.warn(`[TeamCollab] /autoname agent skipped (${reason})`);
                emitNamingCommandFeedback({
                  kind: "info",
                  message: translateNaming("naming.commandSkipped", { reason }),
                });
              }
              return;
            }

            if (subCmd === "unlock") {
              await context.rpc(teamCollabNamingLockWorkspaceRpc, {
                workspaceId: context.workspace.id,
                locked: false,
                reason: "manual_rename",
              });
            }

            const customPrompt = subCmd === "unlock" ? trailingArgs || null : rawArgs || null;
            const wsRes = await context.rpc(teamCollabNamingApplyWorkspaceRpc, {
              workspaceId: context.workspace.id,
              prompt: customPrompt,
              forceOverwriteLocked: true,
              unlock: true,
              actorMemberId,
            });
            void hostRegistration.entry.fetchSnapshot([context.workspace.id]).catch(() => {});
            if (wsRes.applied) {
              emitNamingCommandFeedback({
                kind: "success",
                message: translateNaming("naming.commandApplied", {
                  title: wsRes.title ?? context.workspace.id,
                }),
              });
            } else if (subCmd === "unlock") {
              emitNamingCommandFeedback({
                kind: "success",
                message: translateNaming("naming.commandUnlocked"),
              });
            } else {
              const reason = wsRes.skippedReason ?? "unknown";
              console.warn(`[TeamCollab] /autoname skipped (${reason})`);
              emitNamingCommandFeedback({
                kind: "info",
                message: translateNaming("naming.commandSkipped", { reason }),
              });
            }
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            console.warn(`[TeamCollab] /autoname failed: ${msg}`);
            emitNamingCommandFeedback({
              kind: "error",
              message: translateNaming("naming.commandFailed", { error: msg }),
            });
          }
        },
      }),
    );
    cleanups.push(
      client.addSlashCommand({
        name: "bot",
        description: messages.message("slash.botDescription"),
        argumentHint: messages.message("slash.botHint"),
        context: "workspace",
        async onSubmit(context) {
          const parsed = parseBotSlashArgs(context.args);
          const actorMemberId = getDefaultMemberId();

          const allSummaries: Array<{
            hostId: string;
            id: string;
            name: string;
            shortName?: string;
            primaryAgentId: string | null;
          }> = [];
          const capable = getTeamCollabHosts().filter((h) => h.hostId && h.listBots);
          for (const h of capable) {
            try {
              const res = await h.listBots!({ actorMemberId: actorMemberId ?? undefined });
              for (const item of (res.bots ?? []).filter(isBotFrontstageVisible)) {
                allSummaries.push({
                  hostId: item.hostId,
                  id: item.bot.id,
                  name: item.bot.name,
                  shortName: item.bot.shortName,
                  primaryAgentId: item.bot.primaryAgentId,
                });
              }
            } catch {
              // Ignore offline host error
            }
          }
          if (allSummaries.length === 0) {
            try {
              const res = await context.rpc(teamCollabBotsListRpc, {
                actorMemberId: actorMemberId ?? undefined,
              });
              for (const item of (res.bots ?? []).filter(isBotFrontstageVisible)) {
                allSummaries.push({
                  hostId: item.hostId,
                  id: item.bot.id,
                  name: item.bot.name,
                  shortName: item.bot.shortName,
                  primaryAgentId: item.bot.primaryAgentId,
                });
              }
            } catch {
              // Ignore error
            }
          }

          if (parsed.kind === "open_first" || parsed.kind === "list") {
            const first = allSummaries[0];
            if (first) {
              openBotWorkbench({
                hostId: first.hostId,
                botId: first.id,
                ...(first.name?.trim() ? { botName: first.name.trim() } : {}),
                ...(actorMemberId ? { actorMemberId } : {}),
              });
            } else {
              openUsageScreenWithParams();
            }
            return;
          }

          const needle = parsed.botQuery.trim().toLowerCase();
          const matchBot =
            allSummaries.find(
              (b) =>
                b.id.toLowerCase() === needle ||
                b.shortName?.toLowerCase() === needle ||
                b.name.toLowerCase() === needle,
            ) ??
            allSummaries.find(
              (b) =>
                b.id.toLowerCase().startsWith(needle) ||
                b.shortName?.toLowerCase().startsWith(needle) ||
                b.name.toLowerCase().startsWith(needle),
            ) ??
            allSummaries.find(
              (b) =>
                b.id.toLowerCase().includes(needle) ||
                b.shortName?.toLowerCase().includes(needle) ||
                b.name.toLowerCase().includes(needle),
            );

          if (!matchBot) {
            console.warn(`[TeamCollab] /bot target '${parsed.botQuery}' not found`);
            return;
          }

          if (parsed.kind === "open") {
            openBotWorkbench({
              hostId: matchBot.hostId,
              botId: matchBot.id,
              ...(matchBot.name?.trim() ? { botName: matchBot.name.trim() } : {}),
              ...(actorMemberId ? { actorMemberId } : {}),
            });
            return;
          }

          const wsLabel = context.workspace.name?.trim() || context.workspace.id;
          const composed = `[workspace: ${wsLabel} (${context.workspace.id})] ${parsed.text}`;
          const targetEntry = getTeamCollabHostEntry(matchBot.hostId);
          if (targetEntry?.sendBotMessage) {
            await targetEntry.sendBotMessage({
              botId: matchBot.id,
              actorMemberId: actorMemberId ?? undefined,
              text: composed,
            });
          } else {
            await context.rpc(teamCollabBotsSendRpc, {
              botId: matchBot.id,
              actorMemberId: actorMemberId ?? undefined,
              text: composed,
            });
          }
          notifyTeamBotsChanged();
          openBotWorkbench({
            hostId: matchBot.hostId,
            botId: matchBot.id,
            ...(matchBot.name?.trim() ? { botName: matchBot.name.trim() } : {}),
            ...(actorMemberId ? { actorMemberId } : {}),
          });
        },
      }),
    );
  }

  if (typeof client.onNotificationOpen === "function") {
    cleanups.push(
      client.onNotificationOpen(({ event, openScreen, navigation }) => {
        const data = event.data;
        if (!data || data.kind !== "bot_notify") {
          return;
        }
        const botId = typeof data.botId === "string" ? data.botId : "";
        const hostId = typeof data.hostId === "string" ? data.hostId : "";
        const threadId = typeof data.threadId === "string" ? data.threadId.trim() : "";
        const agentId = typeof data.agentId === "string" ? data.agentId.trim() : "";
        const workspaceId = typeof data.workspaceId === "string" ? data.workspaceId.trim() : "";
        if (agentId && typeof navigation?.openAgent === "function") {
          openAgentWithHistory(navigation, {
            agentId,
            ...(hostId ? { serverId: hostId } : {}),
          });
          return;
        }
        if (workspaceId && typeof navigation?.openWorkspace === "function") {
          openWorkspaceWithHistory(navigation, {
            workspaceId,
            ...(hostId ? { serverId: hostId } : {}),
          });
          return;
        }
        if (!botId) {
          return;
        }
        const actorMemberId = getDefaultMemberId();
        const botName =
          (typeof data.botName === "string" && data.botName.trim()) ||
          getCachedBotName(hostId || resolvedHostId || undefined, botId) ||
          "";
        notifyBotWorkbenchNavigation({
          ...(hostId || resolvedHostId ? { hostId: hostId || resolvedHostId || undefined } : {}),
          botId,
          ...(threadId ? { threadId } : {}),
        });
        recordNavHistoryEntry({
          kind: "bot-thread",
          ...(hostId || resolvedHostId ? { hostId: hostId || resolvedHostId || undefined } : {}),
          botId,
          ...(botName ? { botName } : {}),
          ...(threadId ? { threadId } : {}),
        });
        openScreen({
          screenId: TEAM_BOT_WORKBENCH_SCREEN_ID,
          params: {
            ...(hostId ? { hostId } : {}),
            botId,
            ...(botName ? { botName } : {}),
            ...(threadId ? { threadId } : {}),
            ...(actorMemberId ? { actorMemberId } : {}),
          },
        });
      }),
    );
  }

  // 7. Live Workspace & Agent Observation for Header Button + Unclaimed-Only Composer Pill
  let stopped = false;
  const lifetime = new AbortController();

  const knownWorkspaceIds = new Set<string>();
  const knownAgents = new Map<string, ObservedAgent>();

  let tasksEventsDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let tasksEventsMaxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  const clearTasksEventsDebounceTimer = () => {
    if (tasksEventsDebounceTimer !== null) {
      clearTimeout(tasksEventsDebounceTimer);
      tasksEventsDebounceTimer = null;
    }
    if (tasksEventsMaxWaitTimer !== null) {
      clearTimeout(tasksEventsMaxWaitTimer);
      tasksEventsMaxWaitTimer = null;
    }
  };
  const flushTasksEventBroadcast = () => {
    clearTasksEventsDebounceTimer();
    if (stopped || lifetime.signal.aborted) return;
    notifyBotTasksChanged();
    notifyTeamBotsChanged();
  };
  const scheduleTasksEventBroadcast = () => {
    if (stopped || lifetime.signal.aborted) return;
    if (tasksEventsDebounceTimer !== null) {
      clearTimeout(tasksEventsDebounceTimer);
    }
    tasksEventsDebounceTimer = setTimeout(flushTasksEventBroadcast, TASKS_EVENT_PULSE_DEBOUNCE_MS);
    if (tasksEventsMaxWaitTimer === null) {
      tasksEventsMaxWaitTimer = setTimeout(flushTasksEventBroadcast, TASKS_EVENT_PULSE_MAX_WAIT_MS);
    }
  };
  lifetime.signal.addEventListener("abort", clearTasksEventsDebounceTimer, { once: true });

  let soundEventsSub: PluginSubscriptionHandle | null = null;
  let tasksEventsSub: PluginSubscriptionHandle | null = null;
  let tasksEventsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let tasksEventsReconnectAttempts = 0;

  const clearTasksEventsReconnectTimer = () => {
    if (tasksEventsReconnectTimer !== null) {
      clearTimeout(tasksEventsReconnectTimer);
      tasksEventsReconnectTimer = null;
    }
  };
  lifetime.signal.addEventListener("abort", clearTasksEventsReconnectTimer, { once: true });

  const scheduleTasksEventsReconnect = () => {
    if (stopped || lifetime.signal.aborted || tasksEventsReconnectTimer !== null) {
      return;
    }
    const delayMs = Math.min(
      TASKS_EVENT_RECONNECT_MAX_MS,
      TASKS_EVENT_RECONNECT_BASE_MS * 2 ** Math.min(tasksEventsReconnectAttempts, 5),
    );
    tasksEventsReconnectAttempts += 1;
    tasksEventsReconnectTimer = setTimeout(() => {
      tasksEventsReconnectTimer = null;
      connectTasksEventsSubscription(true);
    }, delayMs);
  };

  const connectTasksEventsSubscription = (isReconnect: boolean) => {
    if (stopped || lifetime.signal.aborted || typeof client.subscribe !== "function") {
      return;
    }
    const prevSub = tasksEventsSub;
    tasksEventsSub = null;
    if (prevSub) {
      try {
        prevSub();
      } catch {
        // Ignore teardown error for previous closed stream
      }
    }
    let attemptClosed = false;
    let activeSub: PluginSubscriptionHandle | null = null;
    const handleAttemptDisconnect = () => {
      if (attemptClosed || stopped || lifetime.signal.aborted) {
        return;
      }
      attemptClosed = true;
      if (activeSub) {
        try {
          activeSub();
        } catch {
          // Ignore teardown error for rejected/disconnected stream
        }
      }
      if (tasksEventsSub === activeSub) {
        tasksEventsSub = null;
      }
      scheduleTasksEventsReconnect();
    };
    const handleAttemptConnected = () => {
      if (attemptClosed || stopped || lifetime.signal.aborted) {
        return;
      }
      tasksEventsReconnectAttempts = 0;
      if (isReconnect) {
        notifyBotTasksChanged();
        notifyTeamBotsChanged();
      }
    };
    try {
      activeSub = client.subscribe(
        teamCollabBotsTasksEventsSubscription,
        {},
        (event) => {
          if (stopped || lifetime.signal.aborted || attemptClosed) return;
          if (event.hostId && !resolvedHostId) {
            publishResolvedHostId(event.hostId);
          }
          scheduleTasksEventBroadcast();
        },
        {
          signal: lifetime.signal,
          onClosed: () => {
            handleAttemptDisconnect();
          },
        },
      );
      if (attemptClosed) {
        try {
          activeSub?.();
        } catch {
          // Ignore teardown error if closed synchronously during subscribe
        }
      } else {
        tasksEventsSub = activeSub;
      }
      if (activeSub?.ready) {
        void activeSub.ready.then(handleAttemptConnected, handleAttemptDisconnect);
      } else {
        handleAttemptConnected();
      }
    } catch {
      tasksEventsSub = null;
      scheduleTasksEventsReconnect();
    }
  };

  if (typeof client.subscribe === "function") {
    try {
      soundEventsSub = client.subscribe(
        teamCollabSoundEventsSubscription,
        {},
        (event) => {
          if (stopped) return;
          if (event.hostId && !resolvedHostId) {
            publishResolvedHostId(event.hostId);
          }
          void handleIncomingSoundAlertEvent(event);
        },
        { signal: lifetime.signal },
      );
      void soundEventsSub?.ready?.catch(() => {});
    } catch {
      soundEventsSub = null;
    }
    connectTasksEventsSubscription(false);
  }

  void readAndCacheHostSoundSettings();
  void readAndCacheNotificationFilter();

  const headerButtons = new Map<
    string,
    {
      signature: string;
      registration: PluginButtonRegistration<PluginText>;
    }
  >();
  const unclaimedPills = new Map<
    string,
    {
      workspaceId: string;
      registration: PluginButtonRegistration<PluginText>;
    }
  >();
  // Defer initial pill mount slightly past quick-tools (0ms) and agent-harness (120ms)
  // so team-collab's unclaimed warning pill always sits third in the composer pill bar.
  const PILL_REGISTRATION_DELAY_MS = 220;
  const pendingPills = new Map<
    string,
    {
      timer: ReturnType<typeof setTimeout>;
      agent: ObservedAgent;
    }
  >();

  const hasWorkspaceStream = Boolean(client.paseo?.workspaces?.list);
  let workspacesHydrated = !hasWorkspaceStream;

  const removeHeaderButton = (workspaceId: string) => {
    const existing = headerButtons.get(workspaceId);
    if (existing) {
      existing.registration.remove();
      headerButtons.delete(workspaceId);
    }
  };

  const cancelPendingPill = (agentId: string) => {
    const pending = pendingPills.get(agentId);
    if (pending) {
      clearTimeout(pending.timer);
      pendingPills.delete(agentId);
    }
  };

  const removeAgentPill = (agentId: string) => {
    cancelPendingPill(agentId);
    const existing = unclaimedPills.get(agentId);
    if (existing) {
      existing.registration.remove();
      unclaimedPills.delete(agentId);
    }
  };

  const resolveHeaderOwnerIcon = (
    owner: ReturnType<typeof parseWorkspaceOwnerMetadata>,
    hasPendingTeam: boolean,
    isMigratedOut: boolean,
  ): "Bot" | "UserCheck" | "Users" | "ArrowRightLeft" | "AlertTriangle" => {
    if (isMigratedOut && !owner && !hasPendingTeam) {
      return "ArrowRightLeft";
    }
    if (!owner) {
      return hasPendingTeam ? "Users" : "AlertTriangle";
    }
    if (owner.kind === "bot") {
      return "Bot";
    }
    return "UserCheck";
  };

  const syncHeaderButton = (workspaceId: string) => {
    if (stopped || typeof client.addHeaderButton !== "function") {
      return;
    }
    if (!knownWorkspaceIds.has(workspaceId)) {
      removeHeaderButton(workspaceId);
      return;
    }

    const liveRec = getLiveWorkspaceRecord(workspaceId);
    const owner = liveRec?.owner ?? null;
    const pendingTeam = owner ? null : (liveRec?.pendingTeam ?? null);
    const migratedTo = owner || pendingTeam ? null : (liveRec?.migratedTo ?? null);

    let signature = "unclaimed";
    let title: PluginText = messages.message("header.unclaimedTitle");
    let label: PluginText = messages.message("header.unclaimedLabel");
    if (owner) {
      signature = `claimed:${owner.kind}:${owner.id}:${owner.name}`;
      title = messages.message("header.claimedTitle", {
        name: owner.name,
        id: owner.id,
      });
      label = owner.name;
    } else if (pendingTeam) {
      signature = `pending:${pendingTeam.teamId}:${pendingTeam.status}`;
      title = messages.message("header.pendingTeamTitle", { team: pendingTeam.teamId });
      label = messages.message("header.pendingTeamLabel", { team: pendingTeam.teamId });
    } else if (migratedTo) {
      signature = `migrated:${migratedTo.targetHostId}:${migratedTo.targetHostLabel}:${migratedTo.targetWorkspaceId}`;
      title = messages.message("header.migratedOutTitle", {
        host: migratedTo.targetHostLabel,
      });
      label = messages.message("header.migratedOutLabel", {
        host: migratedTo.targetHostLabel,
      });
    }

    const icon = resolveHeaderOwnerIcon(owner, Boolean(pendingTeam), Boolean(migratedTo));

    const existing = headerButtons.get(workspaceId);
    if (existing) {
      if (existing.signature !== signature) {
        existing.signature = signature;
        existing.registration.update({
          icon,
          title,
          label,
        });
      }
      return;
    }

    const registration = client.addHeaderButton({
      id: "team-collab-owner",
      workspaceId,
      button: {
        title,
        label,
        icon,
        behavior: {
          kind: "popover",
          Content: (props) => (
            <WorkspaceOwnerPopover
              {...props}
              workspaceId={workspaceId}
              onOpenSettings={openSettingsScreen}
              onOpenUsage={openUsageScreen}
              onOpenHandoff={() => openHandoffPanelForWorkspace(workspaceId)}
            />
          ),
        },
      },
    });
    headerButtons.set(workspaceId, { signature, registration });
  };

  const syncAgentPill = (agent: ObservedAgent) => {
    if (stopped || typeof client.addComposerPill !== "function") {
      return;
    }
    if (!workspacesHydrated) {
      return;
    }
    if (
      !agent.workspaceId ||
      agent.archivedAt ||
      isInternalBotAgentRecord(agent) ||
      (hasWorkspaceStream && !knownWorkspaceIds.has(agent.workspaceId))
    ) {
      removeAgentPill(agent.id);
      return;
    }

    const workspaceId = agent.workspaceId;
    const liveWs = getLiveWorkspaceRecord(workspaceId);
    const effectiveOwner =
      liveWs !== undefined ? liveWs.owner : parseWorkspaceOwnerMetadata(agent.metadata);
    const effectiveMigratedTo =
      liveWs !== undefined ? liveWs.migratedTo : parseWorkspaceMigratedToMetadata(agent.metadata);

    // Strictly mount the warning pill ONLY when the workspace is unclaimed and not migrated out;
    // remove immediately as soon as any member/system-bot owns it or it is migrated out.
    if (effectiveOwner !== null || effectiveMigratedTo !== null) {
      removeAgentPill(agent.id);
      return;
    }

    const existing = unclaimedPills.get(agent.id);
    if (existing) {
      if (existing.workspaceId === workspaceId) {
        cancelPendingPill(agent.id);
        return;
      }
      existing.registration.remove();
      unclaimedPills.delete(agent.id);
    }

    const pending = pendingPills.get(agent.id);
    if (pending) {
      pending.agent = agent;
      return;
    }

    const timer = setTimeout(() => {
      pendingPills.delete(agent.id);
      if (stopped) return;
      const latestWs = getLiveWorkspaceRecord(workspaceId);
      const latestOwner =
        latestWs !== undefined ? latestWs.owner : parseWorkspaceOwnerMetadata(agent.metadata);
      const latestMigratedTo =
        latestWs !== undefined
          ? latestWs.migratedTo
          : parseWorkspaceMigratedToMetadata(agent.metadata);
      if (latestOwner !== null || latestMigratedTo !== null) {
        return;
      }
      const registration = client.addComposerPill({
        id: "team-collab-claim",
        workspaceId,
        agentId: agent.id,
        button: {
          title: messages.message("composer.claimTitle"),
          label: messages.message("composer.claimLabel"),
          icon: "AlertTriangle",
          behavior: {
            kind: "popover",
            Content: (props) => (
              <WorkspaceOwnerPopover
                {...props}
                workspaceId={workspaceId}
                onOpenSettings={openSettingsScreen}
                onOpenUsage={openUsageScreen}
                onOpenHandoff={() => openHandoffPanelForWorkspace(workspaceId)}
              />
            ),
          },
        },
      });
      unclaimedPills.set(agent.id, { workspaceId, registration });
    }, PILL_REGISTRATION_DELAY_MS);
    pendingPills.set(agent.id, { timer, agent });
  };

  const resolveTasksHeaderTitleAndSignature = (): { title: PluginText; signature: string } => {
    const languageOverride = getSidebarPreferences().languageOverride;
    const alertSummary = computeBotDockAlertSummary(getSharedBotSummaries());
    const badgeCount = computeTasksHeaderBadgeCount(alertSummary);
    const signature = `${badgeCount}:${languageOverride}`;

    let key:
      | "header.tasksButtonTitle"
      | "header.tasksButtonTitleWithCountOne"
      | "header.tasksButtonTitleWithCount" = "header.tasksButtonTitleWithCount";
    if (badgeCount <= 0) {
      key = "header.tasksButtonTitle";
    } else if (badgeCount === 1) {
      key = "header.tasksButtonTitleWithCountOne";
    }
    const params = badgeCount > 0 ? { count: badgeCount } : undefined;

    if (languageOverride === "auto") {
      let title: PluginText;
      if (badgeCount <= 0) {
        title = messages.message("header.tasksButtonTitle");
      } else if (badgeCount === 1) {
        title = messages.message("header.tasksButtonTitleWithCountOne", { count: 1 });
      } else {
        title = messages.message("header.tasksButtonTitleWithCount", { count: badgeCount });
      }
      return {
        title,
        signature,
      };
    }

    const hostTranslate =
      typeof client.i18n?.t === "function"
        ? (k: string, p?: Record<string, string | number>) =>
            client.i18n.t(messages, k as never, p as never)
        : null;
    return {
      title: translateWithLanguageOverride(hostTranslate, key, params, languageOverride),
      signature,
    };
  };

  const tasksHeaderController = createTasksHeaderButtonController({
    addHeaderButton:
      typeof client.addHeaderButton === "function"
        ? (contribution) => client.addHeaderButton(contribution)
        : undefined,
    isEnabled: () => getSidebarPreferences().showTasksHeaderButton === true,
    getTitleAndSignature: resolveTasksHeaderTitleAndSignature,
    icon: TasksHeaderButtonIcon,
    Content: TasksHeaderPopover,
  });

  const TASKS_HEADER_POLL_MS = 10_000;
  const TASKS_HEADER_FRESH_MS = 4_500;
  const TASKS_HEADER_EVENT_DEBOUNCE_MS = 150;
  let lastTasksHeaderActorMemberId = getDefaultMemberId();
  let tasksHeaderPollTimer: ReturnType<typeof setInterval> | null = null;
  let tasksHeaderDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTasksHeaderTimers = () => {
    if (tasksHeaderPollTimer !== null) {
      clearInterval(tasksHeaderPollTimer);
      tasksHeaderPollTimer = null;
    }
    if (tasksHeaderDebounceTimer !== null) {
      clearTimeout(tasksHeaderDebounceTimer);
      tasksHeaderDebounceTimer = null;
    }
  };

  const refreshTasksHeaderSummaries = (force: boolean) => {
    if (stopped || getSidebarPreferences().showTasksHeaderButton !== true) {
      return;
    }
    if (!force && Date.now() - getSharedBotSummariesUpdatedAtMs() < TASKS_HEADER_FRESH_MS) {
      return;
    }
    void refreshSharedBotSummaries({
      actorMemberId: getDefaultMemberId(),
      force,
      staleAfterMs: TASKS_HEADER_FRESH_MS,
    });
  };

  const scheduleTasksHeaderRefresh = () => {
    if (stopped || getSidebarPreferences().showTasksHeaderButton !== true) {
      return;
    }
    if (tasksHeaderDebounceTimer !== null) {
      clearTimeout(tasksHeaderDebounceTimer);
    }
    tasksHeaderDebounceTimer = setTimeout(() => {
      tasksHeaderDebounceTimer = null;
      refreshTasksHeaderSummaries(true);
    }, TASKS_HEADER_EVENT_DEBOUNCE_MS);
  };

  const syncTasksHeaderButton = () => {
    if (stopped) {
      return;
    }
    const enabled = getSidebarPreferences().showTasksHeaderButton === true;
    tasksHeaderController.syncAll(knownWorkspaceIds);
    const shouldPoll = enabled && knownWorkspaceIds.size > 0;
    if (shouldPoll && tasksHeaderPollTimer === null) {
      refreshTasksHeaderSummaries(false);
      tasksHeaderPollTimer = setInterval(() => {
        if (isWebDocumentHidden()) {
          return;
        }
        refreshTasksHeaderSummaries(false);
      }, TASKS_HEADER_POLL_MS);
    } else if (!shouldPoll) {
      clearTasksHeaderTimers();
    }
  };

  const reconcileAll = () => {
    if (stopped) return;
    for (const wsId of Array.from(headerButtons.keys())) {
      if (!knownWorkspaceIds.has(wsId)) {
        removeHeaderButton(wsId);
      }
    }
    for (const wsId of knownWorkspaceIds) {
      syncHeaderButton(wsId);
    }
    syncTasksHeaderButton();
    for (const agentId of Array.from(unclaimedPills.keys())) {
      if (!knownAgents.has(agentId)) {
        removeAgentPill(agentId);
      }
    }
    for (const agent of knownAgents.values()) {
      syncAgentPill(agent);
    }
  };

  const unsubLiveStore = subscribeLiveWorkspaces(() => {
    reconcileAll();
  });
  const unsubSidebarPrefs = subscribeSidebarPreferences(() => {
    syncTasksHeaderButton();
    const nextActor = getDefaultMemberId();
    if (nextActor !== lastTasksHeaderActorMemberId) {
      lastTasksHeaderActorMemberId = nextActor;
      scheduleTasksHeaderRefresh();
    }
  });
  const unsubSharedBotSummaries = subscribeSharedBotSummaries(() => {
    syncTasksHeaderButton();
  });
  const unsubHostsForTasksHeader = subscribeTeamCollabHosts(() => {
    syncTasksHeaderButton();
    if (getSidebarPreferences().showTasksHeaderButton === true && knownWorkspaceIds.size > 0) {
      scheduleTasksHeaderRefresh();
    }
  });
  const unsubBotChangesForTasksHeader = subscribeTeamBotsChanged(() => {
    scheduleTasksHeaderRefresh();
  });
  const unsubTaskChangesForTasksHeader = subscribeBotTasksChanged(() => {
    scheduleTasksHeaderRefresh();
  });

  type SubscriptionHandle = { close?: () => unknown; release?: () => unknown };
  const releaseSubscriptionHandle = (sub: SubscriptionHandle | null) => {
    if (!sub) return;
    if (typeof sub.close === "function") {
      void Promise.resolve(sub.close()).catch(() => {});
    } else if (typeof sub.release === "function") {
      void Promise.resolve(sub.release()).catch(() => {});
    }
  };

  let workspaceSubHandle: SubscriptionHandle | null = null;
  let workspaceUnsub: (() => void) | undefined;

  if (client.paseo?.workspaces?.list) {
    type WorkspaceSubscribeArgs = Parameters<typeof client.paseo.workspaces.list>[0] & {
      subscribe: Record<string, never>;
      signal?: AbortSignal;
    };
    const workspaceListArgs: WorkspaceSubscribeArgs = {
      subscribe: {},
      signal: lifetime.signal,
    };
    void client.paseo.workspaces
      .list(workspaceListArgs)
      .then(({ entries, subscription }) => {
        const sub = subscription as unknown as SubscriptionHandle;
        if (stopped) {
          releaseSubscriptionHandle(sub);
          return undefined;
        }
        workspaceSubHandle = sub;

        const applyWorkspaceSnapshot = (list: readonly ObservedWorkspace[]) => {
          knownWorkspaceIds.clear();
          const activeList: ObservedWorkspace[] = [];
          for (const ws of list) {
            if (!ws || !ws.id || ws.archivingAt || isInternalBotWorkspaceRecord(ws)) continue;
            knownWorkspaceIds.add(ws.id);
            activeList.push(ws);
          }
          workspacesHydrated = true;
          // replaceAllLiveWorkspaces broadcasts to subscribeLiveWorkspaces -> reconcileAll()
          replaceAllLiveWorkspaces(activeList);
        };

        applyWorkspaceSnapshot((entries ?? []) as readonly ObservedWorkspace[]);

        if (typeof subscription.subscribe === "function") {
          workspaceUnsub = subscription.subscribe({
            snapshot: ({ entries: snapEntries }) => {
              applyWorkspaceSnapshot((snapEntries ?? []) as readonly ObservedWorkspace[]);
            },
            update: (message) => {
              if (message.type !== "workspace_update") return;
              const payload = message.payload;
              if (payload.kind === "remove") {
                knownWorkspaceIds.delete(payload.id);
                if (!removeLiveWorkspace(payload.id)) {
                  reconcileAll();
                }
              } else if (payload.kind === "upsert") {
                const ws = payload.workspace as ObservedWorkspace;
                if (ws.archivingAt || isInternalBotWorkspaceRecord(ws)) {
                  knownWorkspaceIds.delete(ws.id);
                  if (!removeLiveWorkspace(ws.id)) {
                    reconcileAll();
                  }
                } else {
                  const wasKnown = knownWorkspaceIds.has(ws.id);
                  knownWorkspaceIds.add(ws.id);
                  const changed = upsertLiveWorkspace(ws);
                  if (!changed && !wasKnown) {
                    reconcileAll();
                  }
                }
              }
            },
          });
        }

        return undefined;
      })
      .catch((error) => {
        if (!stopped) {
          workspacesHydrated = true;
          reconcileAll();
          console.error("[TeamCollab] Workspace observation failed:", error);
        }
      });
  }

  let agentSubHandle: SubscriptionHandle | null = null;
  let agentUnsub: (() => void) | undefined;

  if (client.paseo?.agents?.list) {
    void client.paseo.agents
      .list({ subscribe: {}, signal: lifetime.signal })
      .then(({ entries, subscription }) => {
        const sub = subscription as unknown as SubscriptionHandle;
        if (stopped) {
          releaseSubscriptionHandle(sub);
          return undefined;
        }
        agentSubHandle = sub;

        const applyAgentSnapshot = (list: readonly { agent: ObservedAgent }[]) => {
          knownAgents.clear();
          for (const item of list) {
            if (item?.agent?.id) {
              knownAgents.set(item.agent.id, item.agent);
            }
          }
          reconcileAll();
        };

        applyAgentSnapshot((entries ?? []) as readonly { agent: ObservedAgent }[]);

        if (typeof subscription.subscribe === "function") {
          agentUnsub = subscription.subscribe({
            snapshot: ({ entries: snapEntries }) => {
              applyAgentSnapshot((snapEntries ?? []) as readonly { agent: ObservedAgent }[]);
            },
            update: (message) => {
              if (message.type !== "agent_update") return;
              const payload = message.payload;
              if (payload.kind === "remove") {
                knownAgents.delete(payload.agentId);
                removeAgentPill(payload.agentId);
              } else {
                const ag = payload.agent as ObservedAgent;
                knownAgents.set(ag.id, ag);
                syncAgentPill(ag);
              }
            },
          });
        }

        return undefined;
      })
      .catch((error) => {
        if (!stopped) {
          console.error("[TeamCollab] Agent observation failed:", error);
        }
      });
  }

  cleanups.push(() => {
    stopped = true;
    lifetime.signal.removeEventListener("abort", clearTasksEventsDebounceTimer);
    lifetime.signal.removeEventListener("abort", clearTasksEventsReconnectTimer);
    clearTasksEventsDebounceTimer();
    clearTasksEventsReconnectTimer();
    lifetime.abort();
    soundEventsSub?.();
    tasksEventsSub?.();
    unsubLiveStore();
    unsubSidebarPrefs();
    unsubSharedBotSummaries();
    unsubHostsForTasksHeader();
    unsubBotChangesForTasksHeader();
    unsubTaskChangesForTasksHeader();
    clearTasksHeaderTimers();
    tasksHeaderController.dispose();
    workspaceUnsub?.();
    agentUnsub?.();
    releaseSubscriptionHandle(workspaceSubHandle);
    releaseSubscriptionHandle(agentSubHandle);

    for (const { registration } of headerButtons.values()) {
      registration.remove();
    }
    headerButtons.clear();

    for (const { timer } of pendingPills.values()) {
      clearTimeout(timer);
    }
    pendingPills.clear();

    for (const { registration } of unclaimedPills.values()) {
      registration.remove();
    }
    unclaimedPills.clear();
    knownWorkspaceIds.clear();
    knownAgents.clear();
  });

  return () => {
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}
