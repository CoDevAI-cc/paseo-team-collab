import { execFile } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import type { PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import { createAgentTurnAfterHandler } from "./server/agent-turn-after.js";
import { AttributionGuard } from "./server/attribution-guard.js";
import { BotDelegationCoordinator } from "./server/bot-delegation.js";
import { BotGraphService } from "./server/bot-graph-service.js";
import { BotMemoryDreamer } from "./server/bot-memory-dreamer.js";
import { BotMemoryStore } from "./server/bot-memory.js";
import { BotNotifier } from "./server/bot-notifier.js";
import { BotRuntime } from "./server/bot-runtime.js";
import { BotScheduler } from "./server/bot-scheduler.js";
import { BotStore } from "./server/bot-store.js";
import { BotTaskService, pickTaskIdFromMetaAndLabels } from "./server/bot-task-service.js";
import { BotTextOptimizer } from "./server/bot-text-optimizer.js";
import { CacheWarmthInspector } from "./server/cache-warmth.js";
import {
  BoundedIdempotencyCache,
  CommandCenterWritesService,
} from "./server/command-center-writes.js";
import { executeWorkspaceAgentCancel } from "./server/workspace-agent-cancel.js";
import { collectBranchChangedFiles } from "./server/cross-host-git.js";
import { CrossHostHandoffCoordinator } from "./server/cross-host-handoff.js";
import {
  DecisionProxyService,
  resolveEffectiveDecisionProxyMode,
} from "./server/decision-proxy.js";
import {
  applyDispatchOpenBeforeGuard,
  beginDispatchToolCallTurn,
  clearDispatchToolCallBudget,
  clearReadonlyViolationDedup,
  evaluateReadonlyDispatchPermissionGuard,
  extractObservedToolCallCountFromSnapshot,
  recordObservedTurnToolCalls,
  verifyReadonlyWorkingTree,
} from "./server/dispatch-guards.js";
import { createDispatchSettlementGuard } from "./server/dispatch-settlement-guard.js";
import { GitConfigurator } from "./server/git-configurator.js";
import {
  cleanupLegacyGiteaWorktrees,
  runLegacyGiteaLocalCleanup,
  type LegacyWorktreeSweepEntry,
} from "./server/gitea-legacy-cleanup.js";
import { handleScopedLeaseMissing } from "./server/gitea-session-bootstrap.js";
import { createGiteaLeaseVerifier, GiteaUdsServer } from "./server/gitea-uds-server.js";
import {
  addWorkspaceHandoffAnnotation,
  executeWorkspaceHandoff,
  type ExecuteWorkspaceHandoffInput,
} from "./server/handoff-executor.js";
import {
  HANDOFF_MIRROR_RELATIVE_PATH,
  syncHandoffFileMirror,
} from "./server/handoff-file-mirror.js";
import { discoverHostSshKeys, type HostDiscoveryOptions } from "./server/host-discovery.js";
import { loadHubCredentials } from "./server/hub-credentials.js";
import { HubLeaseBroker, maskLeaseIdForLog } from "./server/hub-lease-broker.js";
import { doesHubMatchBinding } from "./server/hub-baseline-client.js";
import { HubRecipeRunsReporter } from "./server/hub-recipe-runs-reporter.js";
import {
  HubTelemetryReporter,
  TELEMETRY_INGEST_INTERVAL_MS,
} from "./server/hub-telemetry-reporter.js";
import { createTopologyReporter } from "./server/hub-topology-reporter.js";
import { LabelColorsReader } from "./server/label-colors.js";
import { MemberPrefsStore } from "./server/member-prefs-store.js";
import { recommendModelPool } from "./server/model-pool-recommender.js";
import { ModelRouter } from "./server/model-router.js";
import { RoutingExecutionKernel } from "./server/routing-execution-kernel.js";
import { RoutingEscalationService } from "./server/routing-escalation.js";
import {
  buildChildRelayKey,
  ProviderCircuitBreaker,
  RoutingFailoverManager,
} from "./server/routing-failover.js";
import { RoutingQualityMonitor } from "./server/routing-quality-signal.js";
import { ModelsDevPricingService } from "./server/models-dev-pricing.js";
import { NamingManager } from "./server/naming-manager.js";
import { readBotProgressReport } from "./server/progress-report.js";
import { handleRemoteDispatchAuthzProbe } from "./server/remote-dispatch-authz.js";
import { RemoteDispatchReconciler } from "./server/remote-dispatch-reconciler.js";
import {
  cleanupResultOverflowDir,
  resolveResultOverflowDir,
} from "./server/result-overflow-store.js";
import {
  buildCanonicalRpcCacheKey,
  normalizeSortedUniqueStrings,
  RpcReadCache,
  type RpcReadCacheBucket,
} from "./server/rpc-read-cache.js";
import {
  DEFAULT_HOST_LIST_MAX_PAGES,
  HOST_LIST_MAX_PAGE_LIMIT,
  HostSnapshotService,
  paginateHostList,
} from "./server/host-snapshot-service.js";
import { SavedViewsStore } from "./server/saved-views-store.js";
import { SecretStore } from "./server/secret-store.js";
import { SoundAlertHub } from "./server/sound-alert-hub.js";
import { TriageMonitor } from "./server/triage-monitor.js";
import { UsageLedger } from "./server/usage-ledger.js";
import {
  createProviderModeCapabilitiesReader,
  readProviderCatalogFromApi,
} from "./shared/bot-model-picker.js";
import {
  appearanceSettings,
  BotDefinitionSchema,
  canMemberEditBot,
  canMemberViewBot,
  DEFAULT_CLIENT_NOTIFICATION_FILTER,
  DEFAULT_TEAM_COLLAB_SETTINGS,
  DEFAULT_HOST_MODEL_ROUTING_SETTINGS,
  DEFAULT_ROUTING_PRESETS,
  evaluateUnattendedChildModeGuard,
  getBotModePermissivenessRank,
  groupsSettings,
  isInternalBotWorkspaceRecord,
  isInternalDecisionProxyAgentRecord,
  isInternalOptimizerAgentRecord,
  isManagedBotDirectory,
  isManagedBotMetadata,
  nextMonotonicIsoTimestamp,
  normalizeMemberPrefsKey,
  normalizeTeamSlug,
  parseManagedBotMetadata,
  parseAgentRoutingMetadata,
  parseWorkspaceOwnerMetadata,
  parseWorkspacePendingTeamMetadata,
  parseWorkspaceSoundOverrideMetadata,
  pickLatestReadonlyBaseline,
  resolveEffectiveAgentTitle,
  TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY,
  TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY,
  TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY,
  TEAM_COLLAB_MODE_GUARD_META_KEY,
  TEAM_COLLAB_OWNER_META_KEY,
  teamBotsSettings,
  teamCollabAuditExportRpc,
  teamCollabAuditQueryRpc,
  teamCollabAuditRecordPermissionRpc,
  teamCollabBotsAvatarUploadRpc,
  teamCollabBotsBrainReadRpc,
  teamCollabBotsBrainSaveRpc,
  teamCollabBotsBuiltinSkillsInstallRpc,
  teamCollabBotsBuiltinSkillsStatusRpc,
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
  teamCollabBotsKnowledgeListRpc,
  teamCollabBotsKnowledgeMoveRpc,
  teamCollabBotsKnowledgeReadRpc,
  teamCollabBotsKnowledgeSaveRpc,
  teamCollabBotsListRpc,
  teamCollabBotsMarkReadRpc,
  teamCollabBotsMemoryDeleteRpc,
  teamCollabBotsMemoryDreamApplyRpc,
  teamCollabBotsMemoryDreamListRpc,
  teamCollabBotsMemoryDreamRunRpc,
  teamCollabBotsMemoryFoldRpc,
  teamCollabBotsMemorySearchRpc,
  teamCollabBotsProfileGetRpc,
  teamCollabBotsProfileSaveRpc,
  teamCollabBotsProgressReportReadRpc,
  teamCollabBotsSendRpc,
  teamCollabBotsSkillDeleteRpc,
  teamCollabBotsSkillFileDeleteRpc,
  teamCollabBotsSkillFileReadRpc,
  teamCollabBotsSkillFileSaveRpc,
  teamCollabBotsSkillSaveRpc,
  teamCollabBotsThreadCreateRpc,
  teamCollabBotsThreadsBatchArchiveRpc,
  teamCollabBotsThreadUpdateRpc,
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
  teamCollabBotsScheduleRerunRpc,
  teamCollabBotsScheduleToggleRpc,
  teamCollabBotsTopologyRpc,
  teamCollabWorkspacesAgentCancelRpc,
  teamCollabBotsTriggerRunRpc,
  teamCollabBotsUpdateRpc,
  teamCollabBotsWebhookTestRpc,
  teamCollabAgentBotsGetRpc,
  teamCollabAgentBotsSetRpc,
  teamCollabTextOptimizeRpc,
  teamCollabMcpRegistryListRpc,
  teamCollabMcpRegistryRemoveRpc,
  teamCollabMcpRegistryTestRpc,
  teamCollabMcpRegistryUpsertRpc,
  teamMcpRegistrySettings,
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
  teamCollabDispatchRemoteAuthzProbeRpc,
  teamCollabHandoffDetailRpc,
  teamCollabHandoffResolveAnnotationRpc,
  teamCollabMemberRemoveRpc,
  teamCollabMemberUpsertRpc,
  teamCollabModelPricingLookupRpc,
  teamCollabModelPricingRefreshRpc,
  teamCollabModelRoutingPoolInspectRpc,
  teamCollabModelRoutingPreviewRpc,
  teamCollabNamingApplyAgentRpc,
  teamCollabNamingApplyWorkspaceRpc,
  teamCollabNamingBatchWorkspacesRpc,
  teamCollabNamingLockWorkspaceRpc,
  teamCollabNamingPreviewRpc,
  teamCollabNamingStatusRpc,
  teamCollabNotificationFilterGetRpc,
  teamCollabNotificationFilterSetRpc,
  teamCollabRosterStatusRpc,
  teamCollabSettings,
  teamCollabSidebarMemberPrefsSetRpc,
  teamCollabSidebarSavedViewsSetRpc,
  teamCollabUsageBackfillCostRpc,
  teamCollabSidebarSnapshotRpc,
  teamCollabSoundEventsSubscription,
  teamCollabSyncHostAccountsRpc,
  teamCollabTriageMarkReadRpc,
  teamCollabTriageSnapshotRpc,
  teamCollabUsageExportRpc,
  teamCollabUsageQueryRpc,
  teamCollabWorkspaceAssignRpc,
  TEAM_COLLAB_TASK_ID_META_KEY,
  type TeamCollabPolicies,
  type TeamCollabSettings,
  type TeamCollabSidebarSnapshotOutput,
  type WorkspaceOwnerMetadata,
  type WorkspaceSoundOverride,
} from "./shared/contracts.js";
import { isReadonlyModeId } from "./shared/bots.js";
import { extractAgentHarnessSnapshot } from "./shared/flow-board-model.js";
import {
  buildTriagePermissionSummary,
  isPersistentPermissionAction,
  type PermissionRequestLike,
} from "./shared/permission-view.js";
import {
  extractTurnArtifacts,
  hasTurnIdInTimeline,
  readTimelineEntries,
  redactSecrets,
} from "./shared/turn-classifier.js";

const TIMELINE_TURN_FALLBACK_LIMITS = [20, 50] as const;

async function fetchTimelineForTurn(
  handle: {
    timeline?: {
      refetch?: (opts: {
        direction: "tail";
        limit: number;
        wholeTurns: boolean;
      }) => Promise<unknown>;
    };
  },
  turnId: string | null | undefined,
  fallbackLimits: readonly number[] = TIMELINE_TURN_FALLBACK_LIMITS,
): Promise<unknown> {
  if (typeof handle.timeline?.refetch !== "function") {
    return null;
  }
  const cleanTurnId = typeof turnId === "string" ? turnId.trim() : "";
  let page = await handle.timeline
    .refetch({ direction: "tail", limit: 1, wholeTurns: true })
    .catch(() => null);
  if (!cleanTurnId || hasTurnIdInTimeline(page, cleanTurnId)) {
    return page;
  }
  let prevCount = readTimelineEntries(page).length;
  const hasMore = Boolean((page as { pageInfo?: { hasMore?: boolean } } | null)?.pageInfo?.hasMore);
  if (prevCount === 0 && !hasMore) {
    return page;
  }
  for (const limit of fallbackLimits) {
    const nextPage = await handle.timeline
      .refetch({ direction: "tail", limit, wholeTurns: true })
      .catch(() => null);
    if (!nextPage) {
      break;
    }
    page = nextPage;
    if (hasTurnIdInTimeline(page, cleanTurnId)) {
      return page;
    }
    const nextCount = readTimelineEntries(page).length;
    if (nextCount <= prevCount) {
      break;
    }
    prevCount = nextCount;
  }
  return page;
}

const execFileAsync = promisify(execFile);

const SIDEBAR_SNAPSHOT_CACHE_TTL_MS = 5_000;

export interface WorkspaceListPageInput {
  page?: {
    limit: number;
    cursor?: string;
  };
}

export interface WorkspaceListPageResult<TEntry> {
  entries?: readonly TEntry[] | null;
  pageInfo?: {
    hasMore?: boolean;
    nextCursor?: string | null;
  } | null;
}

export interface WorkspaceListSource<TEntry> {
  workspaces?: {
    list?: (options?: WorkspaceListPageInput) => Promise<WorkspaceListPageResult<TEntry>>;
  } | null;
}

export async function listAllWorkspaces<TEntry extends { id?: unknown }>(
  paseo: WorkspaceListSource<TEntry> | null | undefined,
): Promise<TEntry[]> {
  const workspacesApi = paseo?.workspaces;
  const listFn = workspacesApi?.list;
  if (typeof listFn !== "function") {
    return [];
  }

  const paginated = await paginateHostList<TEntry>({
    pageLimit: HOST_LIST_MAX_PAGE_LIMIT,
    maxPages: DEFAULT_HOST_LIST_MAX_PAGES,
    dedupePolicy: "last_wins",
    getKey: (entry) =>
      entry && typeof entry === "object" && typeof entry.id === "string" && entry.id.length > 0
        ? entry.id
        : null,
    fetchPage: async (page) => await listFn.call(workspacesApi, { page }),
  });

  return paginated.entries;
}

export interface ContributeTeamCollabOptions {
  dataDir?: string;
  paseoHome?: string;
  hostDiscovery?: HostDiscoveryOptions;
  claudeProjectsDirs?: readonly string[];
}

export default function contribute(
  server: PluginServerContext,
  options?: ContributeTeamCollabOptions,
) {
  const hostServicePaseo =
    (server as { readonly paseo?: PluginHookContext["paseo"] }).paseo ?? null;
  const supportsBlockingPermissionHook =
    typeof (server as { registerAccessAuthenticator?: unknown }).registerAccessAuthenticator ===
    "function";
  const settingsHandle = server.registerSettings(teamCollabSettings);
  server.registerSettings(groupsSettings);
  server.registerSettings(appearanceSettings);
  const botsSettingsHandle = server.registerSettings(teamBotsSettings);
  const mcpRegistrySettingsHandle = server.registerSettings(teamMcpRegistrySettings);
  let cachedSettings: TeamCollabSettings = { ...DEFAULT_TEAM_COLLAB_SETTINGS };
  let cachedSoundSettingsRevision: string | null = null;
  let hasLiveSubscriptionState = false;
  let hasBaselineSettings = false;
  let cachedHostId: string | null = null;
  let cachedHostLabel: string | null = null;
  let hostIdentityResolved = false;
  let reconciledInitialPrimaryPrefs = false;
  const hostLabelsById = new Map<string, string>();
  let snapshotCache: {
    expiresAt: number;
    briefsDirty: boolean;
    briefsVersion: number;
    activeWorkspaces: Array<{
      id: string;
      workspaceDirectory?: string | null;
      projectRootPath?: string | null;
      workspaceKind?: string | null;
      branch?: string | null;
      metadata?: unknown;
    }>;
    value: TeamCollabSidebarSnapshotOutput;
  } | null = null;
  let snapshotGeneration = 0;
  let briefsEpoch = 0;
  const SNAPSHOT_CACHE_BUCKETS: readonly RpcReadCacheBucket[] = [
    "sidebar.snapshot",
    "triage.snapshot",
  ];
  const BRAIN_READ_CACHE_BUCKETS: readonly RpcReadCacheBucket[] = ["bots.brain_read"];
  const BOT_PROFILE_CACHE_BUCKETS: readonly RpcReadCacheBucket[] = [
    "bots.list",
    "bots.get",
    "bots.brain_read",
    "sidebar.snapshot",
  ];
  const BOT_AND_SNAPSHOT_CACHE_BUCKETS: readonly RpcReadCacheBucket[] = [
    "bots.list",
    "bots.get",
    "sidebar.snapshot",
    "triage.snapshot",
  ];
  const PROFILE_AND_SNAPSHOT_CACHE_BUCKETS: readonly RpcReadCacheBucket[] = [
    "bots.list",
    "bots.get",
    "bots.brain_read",
    "sidebar.snapshot",
    "triage.snapshot",
  ];
  const rpcReadCache = new RpcReadCache();
  const invalidateRpcReadCache = (buckets: readonly RpcReadCacheBucket[]) => {
    rpcReadCache.invalidateBuckets(buckets);
  };
  const hostSnapshotService = new HostSnapshotService();
  const botTaskCacheAbort = new AbortController();

  let botGraphServiceRef: BotGraphService | null = null;
  const invalidateSnapshotCache = () => {
    snapshotGeneration += 1;
    snapshotCache = null;
    hostSnapshotService.invalidateWorkspaces();
    botGraphServiceRef?.invalidateTopologyCache();
    invalidateRpcReadCache(SNAPSHOT_CACHE_BUCKETS);
  };

  const markSnapshotBriefsDirty = () => {
    briefsEpoch += 1;
    if (snapshotCache) {
      snapshotCache.briefsDirty = true;
      snapshotCache.briefsVersion = briefsEpoch;
    }
    invalidateRpcReadCache(SNAPSHOT_CACHE_BUCKETS);
  };

  const getPolicies = (): TeamCollabPolicies => ({
    enforceWorktreeOnCreate: cachedSettings.enforceWorktreeOnCreate,
    blockUnclaimedGitCommitPush: cachedSettings.blockUnclaimedGitCommitPush,
    allowSharedLocalCheckoutCommit: cachedSettings.allowSharedLocalCheckoutCommit,
    retentionDays: cachedSettings.retentionDays,
    hubRetentionDays: cachedSettings.hubRetentionDays,
    requireHubAckBeforePrune: cachedSettings.requireHubAckBeforePrune,
    requireHubAckStreams: cachedSettings.requireHubAckStreams,
    hubTelemetrySyncEnabled: cachedSettings.hubTelemetrySyncEnabled,
    auditRetentionDays: cachedSettings.auditRetentionDays,
    dailyMemberBudgetUsd: cachedSettings.dailyMemberBudgetUsd,
    dailyWorkspaceBudgetUsd: cachedSettings.dailyWorkspaceBudgetUsd,
    decisionProxy: cachedSettings.decisionProxy,
    botThreadTaskAutoArchiveHours: cachedSettings.botThreadTaskAutoArchiveHours,
    hostAdminMemberIds: cachedSettings.hostAdminMemberIds,
  });

  const secretStore = new SecretStore({
    dataDir: options?.dataDir,
    hostDiscovery: options?.hostDiscovery,
  });
  const labelColorsReader = new LabelColorsReader({
    paseoHome: options?.paseoHome,
    dataDir: secretStore.dataDir,
  });
  const savedViewsStore = new SavedViewsStore({
    dataDir: secretStore.dataDir,
  });
  const memberPrefsStore = new MemberPrefsStore({
    dataDir: secretStore.dataDir,
  });
  const botStore = new BotStore({
    dataDir: secretStore.dataDir,
  });
  const botMemoryStore = new BotMemoryStore(botStore);
  let latestPaseo: PluginHookContext["paseo"] | null = hostServicePaseo;
  function resolveServicePaseo(callerPaseo: PluginHookContext["paseo"]): PluginHookContext["paseo"];
  function resolveServicePaseo(
    callerPaseo?: PluginHookContext["paseo"] | null,
  ): PluginHookContext["paseo"] | null;
  function resolveServicePaseo(
    callerPaseo?: PluginHookContext["paseo"] | null,
  ): PluginHookContext["paseo"] | null {
    return hostServicePaseo ?? callerPaseo ?? latestPaseo;
  }
  let botScheduler: BotScheduler | null = null;
  const botTaskService = new BotTaskService({
    botStore,
    memoryStore: botMemoryStore,
    getHostId: () => cachedHostId ?? "local",
    getRosterMembers: () => secretStore.getEffectiveRoster(cachedSettings.members),
    getPaseo: () => latestPaseo,
    getHostTaskAutoArchiveHours: () => cachedSettings.botThreadTaskAutoArchiveHours,
    getRemoteUrlsForCwd: (cwd) => gitConfigurator.listRemoteUrls(cwd),
    getPrActivityWatchEnabled: () => cachedSettings.prActivityWatchEnabled,
    excludeDataDir: secretStore.dataDir,
    hostSnapshotService,
  });
  const isAgentTaskAssociated = (
    agent:
      | {
          id?: string | null;
          metadata?: Record<string, unknown> | null;
          labels?: Record<string, unknown> | null;
        }
      | null
      | undefined,
  ): boolean => {
    if (!agent) return false;
    try {
      if (agent.metadata?.[TEAM_COLLAB_TASK_ID_META_KEY] != null) return true;
      const labels = agent.labels;
      if (labels && typeof labels === "object" && !Array.isArray(labels)) {
        if (labels[TEAM_COLLAB_TASK_ID_META_KEY] != null) return true;
        for (const [rawKey, rawVal] of Object.entries(labels)) {
          const normalizedKey = rawKey
            .trim()
            .replace(/^["']+|["']+$/g, "")
            .trim();
          if (normalizedKey === TEAM_COLLAB_TASK_ID_META_KEY && rawVal != null) {
            return true;
          }
        }
      }
      const agentId = agent.id?.trim();
      if (!agentId) return false;
      return botMemoryStore.hasTaskAssociationForAgent(agentId);
    } catch {
      // Fail-safe: conservatively treat as task-associated if lookup fails.
      return true;
    }
  };

  // Invariant: bots.list / bots.get / bots.brain_read do not embed unmanaged non-task-linked agent state, so !isManaged && !isTaskLinked only invalidates SNAPSHOT_CACHE_BUCKETS.
  const invalidateAgentLifecycleCaches = (isManaged: boolean, isTaskLinked: boolean): void => {
    if (isManaged || isTaskLinked) {
      botTaskService.invalidateTaskCountsCache();
      botGraphServiceRef?.invalidateTopologyCache();
      invalidateRpcReadCache(
        isManaged ? PROFILE_AND_SNAPSHOT_CACHE_BUCKETS : BOT_AND_SNAPSHOT_CACHE_BUCKETS,
      );
      return;
    }
    invalidateRpcReadCache(SNAPSHOT_CACHE_BUCKETS);
  };

  botTaskService.addSubscriber(() => {
    botTaskService.invalidateTaskCountsCache();
    botGraphServiceRef?.invalidateTopologyCache();
    invalidateRpcReadCache(BOT_AND_SNAPSHOT_CACHE_BUCKETS);
  }, botTaskCacheAbort.signal);
  let serverDisposed = false;
  botMemoryStore.deliveryGate.setOnStateChange(() => {
    if (serverDisposed) return;
    botTaskService.notifyGraphSync({ eventKind: "sync" });
  });
  const daemonStartedAtMs = Date.now();
  let botDelegationRef: BotDelegationCoordinator | null = null;
  let botRuntimeRef: BotRuntime | null = null;
  let routingEscalationRef: RoutingEscalationService | null = null;
  const capturePaseo = (paseo: PluginHookContext["paseo"] | null | undefined) => {
    if (hostServicePaseo) return;
    if (!paseo) return;
    const wasMissing = !latestPaseo;
    latestPaseo = paseo;
    if (wasMissing && botScheduler) {
      void botScheduler.flushBufferedEvents(paseo).catch(() => {});
    }
    if (wasMissing && botRuntimeRef) {
      botRuntimeRef.startDispatchCallbackRetry(paseo);
    }
    if (wasMissing && botDelegationRef) {
      botDelegationRef.startCallbackRetry(paseo);
      void botDelegationRef.sweepActiveDelegations(paseo).catch((err) => {
        console.warn("[TeamCollab] Startup delegation sweep failed:", err);
      });
    }
  };
  let cachedOfficeSharePresenceSummary = true;
  let hasOfficeSharePresenceBaseline = false;
  let hasLiveBotsSettingsState = false;
  const unsubscribeBotsSettings = botsSettingsHandle.subscribe((state) => {
    if (state.status === "ready") {
      const nextShare = state.values?.office?.sharePresenceSummary !== false;
      const changed =
        hasOfficeSharePresenceBaseline && nextShare !== cachedOfficeSharePresenceSummary;
      hasOfficeSharePresenceBaseline = true;
      hasLiveBotsSettingsState = true;
      cachedOfficeSharePresenceSummary = nextShare;
      if (changed && !serverDisposed) {
        botTaskService.notifyGraphSync({ eventKind: "sync" });
      }
    }
  });
  const initialBotsSettingsReady = botsSettingsHandle
    .read()
    .then((botsState) => {
      if (serverDisposed) return botsState;
      if (!hasLiveBotsSettingsState && botsState.status === "ready") {
        hasOfficeSharePresenceBaseline = true;
        cachedOfficeSharePresenceSummary = botsState.values?.office?.sharePresenceSummary !== false;
      }
      return botsState;
    })
    .catch((err) => {
      console.warn("[TeamCollab] Failed to read initial team bots settings:", err);
      return null;
    });
  void Promise.allSettled([initialBotsSettingsReady, mcpRegistrySettingsHandle.read()]).then(
    ([botsState, mcpState]) => {
      if (serverDisposed) return;
      const rawBots =
        botsState.status === "fulfilled" && botsState.value?.status === "ready"
          ? botsState.value.values?.bots
          : undefined;
      const rawTemplates =
        mcpState.status === "fulfilled" && mcpState.value.status === "ready"
          ? mcpState.value.values?.templates
          : undefined;
      const seedBots = Array.isArray(rawBots) ? rawBots : [];
      const seedTemplates = Array.isArray(rawTemplates) ? rawTemplates : [];
      botStore.seedRegistryIfEmpty(seedBots, seedTemplates);
      try {
        botRuntime.refreshLegacyLearningSchedules();
      } catch (err) {
        console.warn("[TeamCollab] Failed to refresh legacy bot learning schedules:", err);
      }
      try {
        botRuntime.reconcileBotPrimaryAgentIds();
      } catch (err) {
        console.warn("[TeamCollab] Failed to reconcile bot primary agent ids:", err);
      }
    },
  );
  const gitConfigurator = new GitConfigurator({
    secretStore,
    hostGtConfigDirs: options?.hostDiscovery?.hostGtConfigDirs
      ? [...options.hostDiscovery.hostGtConfigDirs]
      : undefined,
    hostTeaConfigPaths: options?.hostDiscovery?.hostTeaConfigPaths
      ? [...options.hostDiscovery.hostTeaConfigPaths]
      : undefined,
    realGtBin: options?.hostDiscovery?.realGtBin,
  });
  const modelsDevPricing = new ModelsDevPricingService({
    dataDir: secretStore.dataDir,
    getEnabled: () => cachedSettings.modelsDevEnabled,
    getEndpointUrl: () => cachedSettings.modelsDevEndpointUrl,
    getOverrides: () => cachedSettings.modelsDevPriceOverrides,
  });

  const usageLedger = new UsageLedger({
    dataDir: secretStore.dataDir,
    getRetentionDays: () => cachedSettings.retentionDays,
    getHubRetentionDays: () => cachedSettings.hubRetentionDays,
    getAuditRetentionDays: () => cachedSettings.auditRetentionDays,
    getRequireHubAckBeforePrune: () => cachedSettings.requireHubAckBeforePrune,
    getRequireHubAckStreams: () => cachedSettings.requireHubAckStreams,
    // Phase 0/2: keep live host retention in standalone floor (90d) until Phase 3 enables
    // 30d/7d shrinking after 7-day Hub reconciliation.
    getHubBindingState: () => "standalone",
    getRosterMembers: () => secretStore.getEffectiveRoster(cachedSettings.members),
    estimateTurnCost: (input) => modelsDevPricing.estimateTurnCost(input),
  });
  botTaskService.setUsageLedger(usageLedger);

  const recordPolicyDiffAudit = (prev: TeamCollabSettings, next: TeamCollabSettings): void => {
    const policyKeys = [
      "enforceWorktreeOnCreate",
      "blockUnclaimedGitCommitPush",
      "allowSharedLocalCheckoutCommit",
      "retentionDays",
      "hubRetentionDays",
      "requireHubAckBeforePrune",
      "hubTelemetrySyncEnabled",
      "auditRetentionDays",
      "dailyMemberBudgetUsd",
      "dailyWorkspaceBudgetUsd",
      "botThreadTaskAutoArchiveHours",
      "prActivityWatchEnabled",
      "topologySyncEnabled",
      "topologySyncPaseoUrl",
    ] as const;

    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const key of policyKeys) {
      if (prev[key] !== next[key]) {
        changes[key] = { from: prev[key], to: next[key] };
      }
    }
    const prevDp = prev.decisionProxy;
    const nextDp = next.decisionProxy;
    const decisionProxyChanged = JSON.stringify(prevDp) !== JSON.stringify(nextDp);
    if (decisionProxyChanged) {
      changes.decisionProxy = { from: prevDp, to: nextDp };
    }
    const prevAckStreams = prev.requireHubAckStreams;
    const nextAckStreams = next.requireHubAckStreams;
    if (JSON.stringify(prevAckStreams) !== JSON.stringify(nextAckStreams)) {
      changes.requireHubAckStreams = { from: prevAckStreams, to: nextAckStreams };
    }
    const changedKeys = Object.keys(changes);
    if (changedKeys.length === 0) {
      return;
    }

    const prevActiveAuto = prevDp.enabled && resolveEffectiveDecisionProxyMode(prevDp) !== "shadow";
    const nextActiveAuto = nextDp.enabled && resolveEffectiveDecisionProxyMode(nextDp) !== "shadow";
    const decisionProxyLeftShadow = decisionProxyChanged && !prevActiveAuto && nextActiveAuto;
    const highRiskWeakened =
      (prev.blockUnclaimedGitCommitPush && !next.blockUnclaimedGitCommitPush) ||
      (!prev.allowSharedLocalCheckoutCommit && next.allowSharedLocalCheckoutCommit) ||
      decisionProxyLeftShadow;
    const riskLevel = highRiskWeakened ? "high" : "medium";
    const summaryParts = changedKeys.map((k) => {
      if (k === "decisionProxy") {
        const fromLabel = prevDp.enabled ? prevDp.mode : "off";
        const toLabel = nextDp.enabled ? nextDp.mode : "off";
        return `decisionProxy: ${fromLabel} -> ${toLabel}`;
      }
      return `${k}: ${String(changes[k].from)} -> ${String(changes[k].to)}`;
    });

    try {
      usageLedger.recordAuditEvent({
        category: "policy_change",
        action: "policy.update",
        riskLevel,
        actorSource: "settings_sync",
        summary: `Updated policy settings: ${summaryParts.join(", ")}`,
        detail: JSON.stringify(changes),
      });
    } catch {
      // Ignore audit persistence failures during settings sync
    }
  };

  let giteaUdsServerRef: GiteaUdsServer | null = null;
  const unsubscribeSettings = settingsHandle.subscribe((state) => {
    if (state.status === "ready") {
      const prevSettings = cachedSettings;
      const nextSettings: TeamCollabSettings = {
        ...DEFAULT_TEAM_COLLAB_SETTINGS,
        ...state.values,
      };
      hasLiveSubscriptionState = true;
      cachedSettings = nextSettings;
      cachedSoundSettingsRevision = state.revision;
      if (hasBaselineSettings) {
        recordPolicyDiffAudit(prevSettings, nextSettings);
        if (giteaUdsServerRef) {
          const prevById = new Map(prevSettings.members.map((m) => [m.id, m]));
          const nextById = new Map(nextSettings.members.map((m) => [m.id, m]));
          for (const [memberId, prevMember] of prevById) {
            const nextMember = nextById.get(memberId);
            if (
              !nextMember ||
              nextMember.enabled === false ||
              nextMember.hubUserId !== prevMember.hubUserId
            ) {
              giteaUdsServerRef.invalidateScopedSessionsForMember(memberId);
            }
          }
        }
      } else {
        hasBaselineSettings = true;
      }
      invalidateSnapshotCache();
      invalidateRpcReadCache(BRAIN_READ_CACHE_BUCKETS);
    }
  });

  const initialSettingsReady = settingsHandle
    .read()
    .then((state) => {
      if (!hasLiveSubscriptionState && state.status === "ready") {
        cachedSettings = { ...DEFAULT_TEAM_COLLAB_SETTINGS, ...state.values };
        cachedSoundSettingsRevision = state.revision;
        hasBaselineSettings = true;
      }
    })
    .catch((error) => {
      console.error("[TeamCollab] Failed to read initial settings:", error);
    });
  void initialSettingsReady.then(() => modelsDevPricing.ensureWarm());
  const cacheWarmth = new CacheWarmthInspector({
    claudeProjectsDirs: options?.claudeProjectsDirs,
  });
  const soundAlertHub = new SoundAlertHub();
  const turnStartedAtMsByKey = new Map<string, number>();
  const blockedPermissionRequestIds = new Set<string>();
  const workspaceSoundMetaCache = new Map<
    string,
    {
      workspaceName: string | null;
      projectName: string | null;
      workspaceDir: string | null;
      branch: string | null;
      workspaceLabels: string[];
      owner: WorkspaceOwnerMetadata | null;
      workspaceOverride: WorkspaceSoundOverride | null;
    }
  >();

  const rememberWorkspaceSoundMeta = (ws: {
    id: string;
    name?: string | null;
    title?: string | null;
    projectDisplayName?: string | null;
    workspaceDirectory?: string | null;
    projectRootPath?: string | null;
    branch?: string | null;
    labels?: readonly string[] | null;
    metadata?: unknown;
  }) => {
    if (!ws?.id) return;
    if (workspaceSoundMetaCache.size >= 500 && !workspaceSoundMetaCache.has(ws.id)) {
      const oldest = workspaceSoundMetaCache.keys().next().value;
      if (oldest !== undefined) {
        workspaceSoundMetaCache.delete(oldest);
      }
    }
    let projectName: string | null = null;
    if (typeof ws.projectDisplayName === "string" && ws.projectDisplayName.trim()) {
      projectName = ws.projectDisplayName.trim();
    } else if (typeof ws.projectRootPath === "string" && ws.projectRootPath.trim()) {
      projectName = path.basename(ws.projectRootPath.trim());
    }
    const workspaceDir = ws.workspaceDirectory?.trim() || ws.projectRootPath?.trim() || null;
    const workspaceLabels = Array.isArray(ws.labels)
      ? ws.labels.filter((l): l is string => typeof l === "string" && l.trim().length > 0)
      : [];
    workspaceSoundMetaCache.set(ws.id, {
      workspaceName: ws.name?.trim() || ws.title?.trim() || null,
      projectName,
      workspaceDir,
      branch: ws.branch ?? null,
      workspaceLabels,
      owner: parseWorkspaceOwnerMetadata(ws.metadata),
      workspaceOverride: parseWorkspaceSoundOverrideMetadata(ws.metadata),
    });
  };

  const resolveHostIdentity = async (
    paseo:
      | {
          hosts?: {
            list?: () => Promise<{
              self?: { serverId?: string; label?: string };
              hosts?: Array<{ serverId?: string | null; label?: string | null; status?: string }>;
            }>;
          };
        }
      | null
      | undefined,
  ): Promise<{ hostId: string; hostLabel: string; connectedHostIds: string[] }> => {
    const connectedHostIds: string[] = [];
    if (paseo?.hosts?.list) {
      try {
        const hostDir = await paseo.hosts.list();
        if (hostDir?.self?.serverId) {
          cachedHostId = hostDir.self.serverId;
          hostIdentityResolved = true;
        }
        if (hostDir?.self?.label) {
          cachedHostLabel = hostDir.self.label;
        }
        for (const h of hostDir?.hosts ?? []) {
          if (h?.serverId) {
            if (h.label) {
              hostLabelsById.set(h.serverId, h.label);
            }
            if (h.status === "online") {
              connectedHostIds.push(h.serverId);
            }
          }
        }
      } catch {
        // Fallback when connectedHosts is unavailable
      }
    } else if (paseo) {
      hostIdentityResolved = true;
    }
    return {
      hostId: cachedHostId ?? "local",
      hostLabel: cachedHostLabel ?? cachedHostId ?? "local",
      connectedHostIds,
    };
  };
  const resolveHostId = async (
    paseo: Parameters<typeof resolveHostIdentity>[0],
  ): Promise<string> => {
    if (cachedHostId) {
      return cachedHostId;
    }
    return (await resolveHostIdentity(paseo)).hostId;
  };
  const ensureHostIdentity = async (
    paseo: Parameters<typeof resolveHostIdentity>[0],
  ): Promise<{ hostId: string; hostLabel: string }> => {
    if (cachedHostId) {
      return {
        hostId: cachedHostId,
        hostLabel: cachedHostLabel ?? cachedHostId,
      };
    }
    const resolved = await resolveHostIdentity(paseo);
    return {
      hostId: resolved.hostId,
      hostLabel: resolved.hostLabel,
    };
  };

  const triageMonitor = new TriageMonitor({
    usageLedger,
    cacheWarmth,
    getPolicies,
    getRosterMembers: () => secretStore.getEffectiveRoster(cachedSettings.members),
    notifications: server.notifications,
    hostSnapshotService,
    queryWorkspaceBots: ({ workspaceIds, workspacesById, actorMemberId, paseo, nowMs }) =>
      botTaskService.buildWorkspaceBotBriefs({
        workspaceIds,
        workspacesById,
        actorMemberId,
        paseo,
        nowMs,
      }),
    onLiveIssueDetected: ({ agent, liveIssue, paseo }) => {
      capturePaseo(paseo);
      const servicePaseo = resolveServicePaseo(paseo);
      void routingEscalationRef
        ?.handleLiveIssue({
          agent,
          liveIssue,
          paseo: servicePaseo,
        })
        .catch(() => {});
      void (async () => {
        try {
          if (isManagedBotMetadata(agent.metadata)) {
            return;
          }
          const host = await ensureHostIdentity(servicePaseo);
          const wsId = agent.workspaceId ?? null;
          let wsMeta = wsId ? workspaceSoundMetaCache.get(wsId) : undefined;
          if (wsId) {
            const wsSnap = await fetchWorkspaceSnapshot(wsId, servicePaseo);
            if (wsSnap) {
              wsMeta = workspaceSoundMetaCache.get(wsId);
            }
          }
          const owner = wsMeta?.owner ?? parseWorkspaceOwnerMetadata(agent.metadata) ?? null;
          const harness = extractAgentHarnessSnapshot(agent.metadata);
          const parentAgentId =
            agent.parentAgentId?.trim() || agent.labels?.["paseo.parent-agent-id"]?.trim() || null;
          soundAlertHub.emitLiveIssueAlert({
            agentId: agent.id,
            liveIssue,
            hostId: host.hostId,
            hostLabel: host.hostLabel,
            workspaceId: wsId,
            workspaceName: wsMeta?.workspaceName ?? null,
            projectName: wsMeta?.projectName ?? null,
            branch: wsMeta?.branch ?? null,
            workspaceLabels: wsMeta?.workspaceLabels ?? [],
            workspaceOverride: wsMeta?.workspaceOverride ?? null,
            hostSettingsRevision: cachedSoundSettingsRevision,
            agentTitle: resolveEffectiveAgentTitle(agent.title, agent.metadata),
            isSubagent: Boolean(parentAgentId),
            isBackground: Boolean(agent.background),
            agentHarnessRole: harness?.role ?? null,
            owner,
          });
          void botScheduler
            ?.handlePluginEvent(
              {
                kind: "triage.live_issue",
                hostId: host.hostId,
                projectKey: wsMeta?.projectName ?? wsId,
                projectName: wsMeta?.projectName ?? null,
                workspaceId: wsId,
                workspaceName: wsMeta?.workspaceName ?? null,
                workspaceDir: wsMeta?.workspaceDir ?? agent.cwd ?? null,
                agentId: agent.id,
                memberId: owner?.id ?? null,
                summary: liveIssue.summary || liveIssue.kind,
                isBotOrigin: false,
              },
              servicePaseo,
            )
            .catch(() => {});
        } catch {
          // Ignore live issue sound alert failures
        }
      })();
    },
    onHandoffNotified: ({
      workspaceId,
      workspaceTitle,
      event,
      hostId,
      hostLabel,
      workspaceMetadata,
      originBotId,
    }) => {
      const wsMeta = workspaceSoundMetaCache.get(workspaceId);
      const effectiveHostId = hostId?.trim() || cachedHostId || "local";
      const effectiveHostLabel = hostLabel?.trim() || cachedHostLabel || effectiveHostId;
      const workspaceOverride =
        parseWorkspaceSoundOverrideMetadata(workspaceMetadata) ?? wsMeta?.workspaceOverride ?? null;
      soundAlertHub.emitHandoffAlert({
        workspaceId,
        workspaceName: workspaceTitle?.trim() || wsMeta?.workspaceName || workspaceId,
        projectName: wsMeta?.projectName ?? null,
        branch: wsMeta?.branch ?? event.gitBranch ?? null,
        workspaceLabels: wsMeta?.workspaceLabels ?? [],
        workspaceOverride,
        hostSettingsRevision: cachedSoundSettingsRevision,
        event,
        owner: parseWorkspaceOwnerMetadata(workspaceMetadata) ?? wsMeta?.owner ?? null,
        hostId: effectiveHostId,
        hostLabel: effectiveHostLabel,
      });
      const resolvedOriginBotId =
        originBotId?.trim() ||
        (event.fromOwnerId?.startsWith("bot:") ? event.fromOwnerId.slice(4) : null);
      void botScheduler
        ?.handlePluginEvent(
          {
            kind: event.actionKind === "return_changes" ? "handoff.returned" : "handoff.created",
            hostId: effectiveHostId,
            projectKey: wsMeta?.projectName ?? workspaceId,
            projectName: wsMeta?.projectName ?? null,
            workspaceId,
            workspaceName: workspaceTitle?.trim() || wsMeta?.workspaceName || workspaceId,
            workspaceDir: wsMeta?.workspaceDir ?? null,
            memberId: event.toMemberId ?? event.toTeamId ?? null,
            summary: event.note || `${event.actionKind} (${workspaceId})`,
            isBotOrigin: false,
            originBotId: resolvedOriginBotId,
          },
          latestPaseo,
        )
        .catch(() => {});
    },
    onBudgetAlert: (alertInfo) => {
      if (alertInfo.scopeId.startsWith("bot:")) {
        return;
      }
      void botScheduler
        ?.handlePluginEvent(
          {
            kind: "budget.alert",
            hostId: cachedHostId ?? "local",
            projectKey: alertInfo.scopeKind === "workspace" ? alertInfo.scopeId : null,
            workspaceId: alertInfo.scopeKind === "workspace" ? alertInfo.scopeId : null,
            memberId: alertInfo.scopeKind === "member" ? alertInfo.scopeId : null,
            summary: `${alertInfo.scopeKind} ${alertInfo.scopeId} spent $${alertInfo.spentUsd.toFixed(2)} >= $${alertInfo.limitUsd.toFixed(2)}`,
            isBotOrigin: false,
          },
          latestPaseo,
        )
        .catch(() => {});
    },
  });
  botTaskService.setOnTaskChange((event) => {
    invalidateSnapshotCache();
    triageMonitor.bumpRevision();
    if (event.taskId) {
      const taskRow = botMemoryStore.getTask(event.taskId);
      if (!taskRow || taskRow.status === "done" || taskRow.status === "cancelled") {
        routingEscalationRef?.clearTaskState(event.taskId);
      }
    }
  });
  const knownRepoDirs = new Set<string>();
  const trackRepoDir = (cwd: string) => {
    if (cwd) {
      knownRepoDirs.add(cwd);
      usageLedger.registerRepoDirectory(cwd);
    }
  };
  const hubLeaseBroker = new HubLeaseBroker();
  const resolveHostHubUrl = (): string | null => {
    const creds = loadHubCredentials();
    return creds.ok ? creds.hub.hubUrl : null;
  };
  const giteaUdsServer = new GiteaUdsServer({
    dataDir: secretStore.dataDir,
    hubLeaseBroker,
    getRoster: () => secretStore.getEffectiveRoster(cachedSettings.members),
    getHubUrl: resolveHostHubUrl,
    getHostId: () => cachedHostId ?? "local",
    onAuditLog: (entry) => {
      try {
        usageLedger.recordAuditEvent({
          timestamp: new Date().toISOString(),
          category: "policy_guard",
          action: `gitea.lease.${entry.event}`,
          riskLevel: entry.ok === false || entry.event === "revoke" ? "medium" : "info",
          actorSource: "system",
          actorId: entry.actorMemberId ?? null,
          summary: `Gitea lease ${entry.event} (${entry.repoSlug ?? "unknown"})`,
          detail: JSON.stringify({
            leaseKind: entry.leaseKind,
            ...(entry.leaseId ? { maskedLeaseId: maskLeaseIdForLog(entry.leaseId) } : {}),
            ...(entry.approvalId ? { maskedApprovalId: maskLeaseIdForLog(entry.approvalId) } : {}),
            ...(entry.botId ? { botId: entry.botId } : {}),
            ...(entry.actorMemberId ? { actorMemberId: entry.actorMemberId } : {}),
            ...(entry.sessionMode ? { sessionMode: entry.sessionMode } : {}),
            ...(entry.repoSlug ? { repoSlug: entry.repoSlug } : {}),
            ...(entry.ttlSec !== undefined ? { ttlSec: entry.ttlSec } : {}),
            ...(entry.code ? { code: entry.code } : {}),
            ...(entry.source ? { source: entry.source } : {}),
          }),
        });
      } catch {
        // Never allow audit persistence failures to disrupt UDS credential mediation
      }
    },
  });
  giteaUdsServerRef = giteaUdsServer;
  try {
    gitConfigurator.ensureStaticUdsHelpers();
  } catch (err) {
    console.warn("[TeamCollab] Failed to refresh static Gitea UDS helper scripts:", err);
  }
  void giteaUdsServer.start().catch((err) => {
    console.warn("[TeamCollab] Failed to start Gitea UDS credential server:", err);
  });
  const giteaLeaseVerifier = createGiteaLeaseVerifier({
    hubLeaseBroker,
    getSessionByAgentId: (agentId) => giteaUdsServer.getSessionByAgentId(agentId),
    getHubUrl: resolveHostHubUrl,
    onScopedLeaseMissing: (ctx) =>
      handleScopedLeaseMissing(
        {
          hubLeaseBroker,
          trackScopedHandle: (agentId, handleId) =>
            giteaUdsServer.trackOrRevokeScopedHandle(agentId, handleId),
          getHostId: () => cachedHostId ?? "local",
        },
        ctx,
      ),
  });
  const attributionGuard: AttributionGuard = new AttributionGuard({
    secretStore,
    gitConfigurator,
    getPolicies,
    getSettingsMembers: () => cachedSettings.members,
    onKnownRepoDirectory: (cwd) => trackRepoDir(cwd),
    resolveManagedBotActor: (params) => botRuntime.resolvePermissionActorInfo(params),
    hubLeaseBroker,
    giteaUdsServer,
    giteaLeaseVerifier,
    getHostId: () => cachedHostId ?? "local",
    getHubUrl: resolveHostHubUrl,
    onPermissionBlocked: (info) => {
      if (info.requestId) {
        if (blockedPermissionRequestIds.size >= 500) {
          const oldest = blockedPermissionRequestIds.values().next().value;
          if (oldest !== undefined) {
            blockedPermissionRequestIds.delete(oldest);
          }
        }
        blockedPermissionRequestIds.add(info.requestId);
      }
      try {
        usageLedger.recordPermissionAudit({
          requestId: info.requestId,
          agentId: info.agentId,
          workspaceId: info.workspaceId,
          behavior: "deny",
          actorSource: "policy_guard",
          targetOwnerId: info.ownerId,
          targetOwnerName: info.ownerName,
          command: info.command,
          reason: info.denyReason,
        });
      } catch {
        // Ignore audit write errors in permission hook
      }
    },
  });
  const botNotifier = new BotNotifier({
    secretStore,
    notifications: server.notifications,
    soundAlertHub,
  });
  const botTextOptimizer = new BotTextOptimizer({
    botStore,
    getRosterMembers: () => secretStore.getEffectiveRoster(cachedSettings.members),
  });
  const runWorkspaceHandoff = (
    input: ExecuteWorkspaceHandoffInput,
    paseo: PluginHookContext["paseo"],
  ) =>
    executeWorkspaceHandoff(input, {
      paseo,
      attributionGuard,
      usageLedger,
      triageMonitor,
      namingManager,
      getRosterMembers: () => secretStore.getEffectiveRoster(cachedSettings.members),
      resolveHostIdentity: ensureHostIdentity,
      onWorkspaceSnapshot: (s) =>
        rememberWorkspaceSoundMeta({
          ...s,
          projectDisplayName: s.projectName ?? s.projectDisplayName,
        }),
      onWorkspaceMutated: () => {
        invalidateSnapshotCache();
      },
    });
  const runWorkspaceHandoffAnnotation = (
    input: Parameters<typeof addWorkspaceHandoffAnnotation>[0],
    paseo: PluginHookContext["paseo"],
  ) =>
    addWorkspaceHandoffAnnotation(input, {
      paseo,
      attributionGuard,
      usageLedger,
      triageMonitor,
      getRosterMembers: () => secretStore.getEffectiveRoster(cachedSettings.members),
      onWorkspaceSnapshot: (s) =>
        rememberWorkspaceSoundMeta({
          ...s,
          projectDisplayName: s.projectName ?? s.projectDisplayName,
        }),
      onWorkspaceMutated: () => {
        invalidateSnapshotCache();
      },
    });
  const botGraphService = new BotGraphService({
    botStore,
    memoryStore: botMemoryStore,
    taskService: botTaskService,
    usageLedger,
    getHostId: () => cachedHostId ?? "local",
    getHostName: () => cachedHostLabel ?? cachedHostId ?? null,
    getSharePresenceSummary: () => cachedOfficeSharePresenceSummary,
    getRosterMembers: () => secretStore.getEffectiveRoster(cachedSettings.members),
    getPaseo: () => latestPaseo,
    hostSnapshotService,
  });
  botGraphServiceRef = botGraphService;
  const circuitBreaker = new ProviderCircuitBreaker({
    getSettings: () => cachedSettings.modelRouting?.circuitBreaker,
  });
  const routingQualityMonitor = new RoutingQualityMonitor({
    memoryStore: botMemoryStore,
    usageLedger,
  });
  const routingQualityTimer = setInterval(
    () => {
      if (serverDisposed) return;
      try {
        routingQualityMonitor.evaluateAndAlert("24h");
      } catch (err) {
        console.warn("[TeamCollab] Routing quality background check failed:", err);
      }
    },
    10 * 60 * 1000,
  );
  (routingQualityTimer as unknown as { unref?: () => void }).unref?.();
  const routingFailover = new RoutingFailoverManager({
    circuitBreaker,
    getCircuitBreakerSettings: () => cachedSettings.modelRouting?.circuitBreaker,
    getProviderConcurrencyLimits: () => cachedSettings.modelRouting?.providerConcurrencyLimits,
    getCatalog: () => cachedSettings.modelRouting?.catalog,
  });
  const modelRouter = new ModelRouter({
    getHostModelRoutingSettings: () => cachedSettings.modelRouting,
    circuitBreaker,
    routingFailover,
    modelsDevPricing,
  });
  const routingEscalation = new RoutingEscalationService({
    botStore,
    memoryStore: botMemoryStore,
    modelRouter,
    usageLedger,
    botNotifier,
    botTaskService,
    getScheduler: () => botScheduler ?? null,
    getHostModelRoutingSettings: () => cachedSettings.modelRouting,
    getHostId: () => cachedHostId ?? "local",
  });
  routingEscalationRef = routingEscalation;
  const settlementGuard = createDispatchSettlementGuard();
  const routingKernel = new RoutingExecutionKernel({
    botStore,
    memoryStore: botMemoryStore,
    modelRouter,
    routingFailover,
    usageLedger,
    botTaskService,
    settlementGuard,
    getHostModelRoutingSettings: () => cachedSettings.modelRouting,
    getHostId: () => cachedHostId ?? "local",
  });
  const botRuntime: BotRuntime = new BotRuntime({
    botStore,
    memoryStore: botMemoryStore,
    secretStore,
    gitConfigurator,
    hubLeaseBroker,
    giteaUdsServer,
    getHubUrl: resolveHostHubUrl,
    modelRouter,
    routingFailover,
    routingEscalation,
    routingKernel,
    settlementGuard,
    getHostModelRoutingSettings: () => cachedSettings.modelRouting,
    getOriginSharedGroupId: (teamSlug) => {
      if (!teamSlug) return null;
      const entry = cachedSettings.teamMetadata?.[teamSlug.trim().toLowerCase()];
      return typeof entry?.hubGroupId === "number" && entry.hubGroupId > 0
        ? entry.hubGroupId
        : null;
    },
    onRemoteDispatchCreated: (dispatchId) => {
      remoteDispatchReconciler.notifyHint(dispatchId);
    },
    getHostId: () => cachedHostId ?? "local",
    getRosterMembers: () => secretStore.getEffectiveRoster(cachedSettings.members),
    usageLedger,
    botTaskService,
    triageMonitor,
    hostSnapshotService,
    attributionGuard,
    botNotifier,
    daemonStartedAtMs,
    getPaseo: () => resolveServicePaseo(),
    getScheduler: () => botScheduler ?? null,
    getPolicies,
    onWorkspaceAssigned: (workspaceId, paseo) => {
      triageMonitor.bumpRevision();
      invalidateSnapshotCache();
      void namingManager
        .syncWorkspaceOwnershipTitle(workspaceId, resolveServicePaseo(paseo) ?? undefined)
        .catch(() => {});
    },
    onPrimaryPersonalBotChanged: ({ memberId, primaryBotKey, updatedAt, clearedBotKey }) => {
      const memberKey = normalizeMemberPrefsKey(memberId);
      if (!memberKey) {
        return;
      }
      const existing = memberPrefsStore.get(memberKey);
      if (
        primaryBotKey === null &&
        clearedBotKey &&
        existing?.primaryBotKey &&
        existing.primaryBotKey !== clearedBotKey
      ) {
        // Keep authoritative primary already elected on another host
        return;
      }
      const nextTs = nextMonotonicIsoTimestamp(existing?.primaryBotUpdatedAt ?? null, updatedAt);
      memberPrefsStore.save({
        memberId: memberKey,
        pinnedBotKeys: [],
        botOrder: [],
        botDockUpdatedAt: null,
        pinnedKeys: [],
        pinnedOrder: [],
        workspaceOrder: {},
        sectionOrder: {},
        workspaceOrderUpdatedAt: null,
        primaryBotKey,
        primaryBotUpdatedAt: nextTs,
        updatedAt: nextTs,
      });
    },
    onBrainStateChanged: () => {
      invalidateRpcReadCache(BRAIN_READ_CACHE_BUCKETS);
    },
    executeWorkspaceHandoff: runWorkspaceHandoff,
    addWorkspaceHandoffAnnotation: runWorkspaceHandoffAnnotation,
  });
  try {
    botRuntime.refreshLegacyLearningSchedules();
  } catch (err) {
    console.warn("[TeamCollab] Failed to refresh legacy bot learning schedules:", err);
  }
  try {
    botRuntime.reconcileBotPrimaryAgentIds();
  } catch (err) {
    console.warn("[TeamCollab] Failed to reconcile bot primary agent ids:", err);
  }
  const reconcileInitialMemberPrimaryBotsIfReady = () => {
    if (reconciledInitialPrimaryPrefs || !hostIdentityResolved) {
      return;
    }
    reconciledInitialPrimaryPrefs = true;
    for (const pref of memberPrefsStore.list()) {
      if (pref.primaryBotUpdatedAt) {
        botRuntime.reconcilePrimaryPersonalBotFromPrefs(
          pref.memberId,
          pref.primaryBotKey,
          pref.primaryBotUpdatedAt,
        );
      }
    }
  };
  const STALE_DELEGATION_SWEEP_INTERVAL_MS = 30 * 60_000;
  const TASK_COMPLETED_SWEEP_INTERVAL_MS = 15 * 60_000;
  const HOST_ARCHIVE_SYNC_INTERVAL_MS = 15 * 60_000;
  const HOST_ARCHIVE_SYNC_INITIAL_DELAY_MS = 60_000;
  const WAITING_PR_RECONCILE_INTERVAL_MS = 30 * 60_000;
  const WAITING_PR_RECONCILE_INITIAL_DELAY_MS = 2 * 60_000;
  const ORPHAN_DELEGATION_RECONCILE_INTERVAL_MS = 15 * 60_000;
  const ORPHAN_DELEGATION_RECONCILE_INITIAL_DELAY_MS = 2 * 60_000;
  const RESULT_OVERFLOW_GC_INTERVAL_MS = 60 * 60_000;
  const RESULT_OVERFLOW_GC_INITIAL_DELAY_MS = 2 * 60_000;
  const DAILY_MEMORY_FOLD_INTERVAL_MS = 6 * 60 * 60_000;
  const DAILY_MEMORY_FOLD_INITIAL_DELAY_MS = 5 * 60_000;
  const MEMORY_DREAM_INTERVAL_MS = 6 * 60 * 60_000;
  const MEMORY_DREAM_INITIAL_DELAY_MS = 10 * 60_000;
  const botMemoryDreamer = new BotMemoryDreamer({
    botStore,
    memoryStore: botMemoryStore,
    modelRouter,
    usageLedger,
    getRosterMembers: () => secretStore.getEffectiveRoster(cachedSettings.members),
  });
  const RECIPE_RUNS_INGEST_INTERVAL_MS = 60_000;
  const RECIPE_RUNS_INGEST_INITIAL_DELAY_MS = 60_000;
  const hubRecipeRunsReporter = new HubRecipeRunsReporter({
    botStore,
    memoryStore: botMemoryStore,
    usageLedger,
    loadCredentials: loadHubCredentials,
  });
  const TELEMETRY_INGEST_INITIAL_DELAY_MS = 60_000;
  const hubTelemetryReporter = new HubTelemetryReporter({
    botStore,
    memoryStore: botMemoryStore,
    usageLedger,
    getEnabled: () => cachedSettings.hubTelemetrySyncEnabled === true,
    loadCredentials: loadHubCredentials,
  });
  let lastStaleSweepMs = 0;
  let lastTaskCompletedSweepMs = 0;
  let lastHostArchiveSyncMs = 0;
  let lastWaitingPrReconcileMs = 0;
  let lastOrphanDelegationReconcileMs = 0;
  let lastResultOverflowGcMs = 0;
  let lastDailyMemoryFoldMs = 0;
  let lastMemoryDreamMs = 0;
  let lastRecipeRunsIngestMs = 0;
  let lastTelemetryIngestMs = 0;
  let staleDelegationSweepInFlight = false;
  let taskCompletedSweepInFlight = false;
  let hostArchiveSyncInFlight = false;
  let waitingPrReconcileInFlight = false;
  let orphanDelegationReconcileInFlight = false;
  let resultOverflowGcInFlight = false;
  let dailyMemoryFoldInFlight = false;
  let memoryDreamInFlight = false;
  botScheduler = new BotScheduler({
    botStore,
    memoryStore: botMemoryStore,
    botRuntime,
    botTaskService,
    usageLedger,
    botNotifier,
    routingFailover,
    getHostId: () => cachedHostId ?? "local",
    onTick: async (paseo, nowMs) => {
      await checkPendingPermissionWaiting(paseo, nowMs);
      try {
        await botDelegation.sweepActiveDelegations(paseo, nowMs);
      } catch (err) {
        console.warn("[TeamCollab] Delegation active sweep failed:", err);
      }
      const hostArchiveBackfillAllowed =
        nowMs - daemonStartedAtMs >= HOST_ARCHIVE_SYNC_INITIAL_DELAY_MS;
      if (
        !staleDelegationSweepInFlight &&
        (lastStaleSweepMs === 0 || nowMs - lastStaleSweepMs >= STALE_DELEGATION_SWEEP_INTERVAL_MS)
      ) {
        staleDelegationSweepInFlight = true;
        lastStaleSweepMs = nowMs;
        try {
          try {
            await botRuntime.sweepStaleDelegationThreads(paseo, nowMs, {
              backfillHostArchivePending: hostArchiveBackfillAllowed,
            });
          } catch (err) {
            console.warn("[TeamCollab] Stale delegation sweep failed:", err);
          }
          try {
            await botRuntime.sweepStaleScheduleThreads(paseo, nowMs, {
              backfillHostArchivePending: hostArchiveBackfillAllowed,
            });
          } catch (err) {
            console.warn("[TeamCollab] Stale schedule sweep failed:", err);
          }
        } finally {
          staleDelegationSweepInFlight = false;
        }
      }
      if (
        !taskCompletedSweepInFlight &&
        (lastTaskCompletedSweepMs === 0 ||
          nowMs - lastTaskCompletedSweepMs >= TASK_COMPLETED_SWEEP_INTERVAL_MS)
      ) {
        taskCompletedSweepInFlight = true;
        lastTaskCompletedSweepMs = nowMs;
        try {
          await botRuntime.sweepTaskCompletedHumanThreads(paseo, nowMs, {
            backfillHostArchivePending: hostArchiveBackfillAllowed,
          });
        } catch (err) {
          console.warn("[TeamCollab] Task-completed human thread sweep failed:", err);
        } finally {
          taskCompletedSweepInFlight = false;
        }
      }
      const hostArchiveSyncDue =
        lastHostArchiveSyncMs === 0
          ? hostArchiveBackfillAllowed
          : nowMs - lastHostArchiveSyncMs >= HOST_ARCHIVE_SYNC_INTERVAL_MS;
      if (!hostArchiveSyncInFlight && hostArchiveSyncDue) {
        hostArchiveSyncInFlight = true;
        lastHostArchiveSyncMs = nowMs;
        try {
          await botRuntime.syncSoftArchivedThreadsToHost(paseo, { nowMs });
        } catch (err) {
          console.warn("[TeamCollab] Soft-archived thread host sync failed:", err);
        } finally {
          hostArchiveSyncInFlight = false;
        }
      }
      const waitingPrDue =
        lastWaitingPrReconcileMs === 0
          ? nowMs - daemonStartedAtMs >= WAITING_PR_RECONCILE_INITIAL_DELAY_MS
          : nowMs - lastWaitingPrReconcileMs >= WAITING_PR_RECONCILE_INTERVAL_MS;
      if (paseo && !waitingPrReconcileInFlight && waitingPrDue) {
        waitingPrReconcileInFlight = true;
        lastWaitingPrReconcileMs = nowMs;
        try {
          await botTaskService.reconcileWaitingPrTasks({ paseo, nowMs });
        } catch (err) {
          console.warn("[TeamCollab] Waiting PR task reconciliation failed:", err);
        } finally {
          waitingPrReconcileInFlight = false;
        }
      }
      const orphanDelegationDue =
        lastOrphanDelegationReconcileMs === 0
          ? nowMs - daemonStartedAtMs >= ORPHAN_DELEGATION_RECONCILE_INITIAL_DELAY_MS
          : nowMs - lastOrphanDelegationReconcileMs >= ORPHAN_DELEGATION_RECONCILE_INTERVAL_MS;
      if (paseo && !orphanDelegationReconcileInFlight && orphanDelegationDue) {
        orphanDelegationReconcileInFlight = true;
        lastOrphanDelegationReconcileMs = nowMs;
        try {
          await botTaskService.reconcileOrphanDelegationTasks({ paseo, nowMs });
        } catch (err) {
          console.warn("[TeamCollab] Orphan delegation task reconciliation failed:", err);
        } finally {
          orphanDelegationReconcileInFlight = false;
        }
      }
      const resultOverflowGcDue =
        lastResultOverflowGcMs === 0
          ? nowMs - daemonStartedAtMs >= RESULT_OVERFLOW_GC_INITIAL_DELAY_MS
          : nowMs - lastResultOverflowGcMs >= RESULT_OVERFLOW_GC_INTERVAL_MS;
      if (!resultOverflowGcInFlight && resultOverflowGcDue) {
        resultOverflowGcInFlight = true;
        lastResultOverflowGcMs = nowMs;
        try {
          cleanupResultOverflowDir({
            overflowDir: resolveResultOverflowDir(botStore.botsRootDir),
            nowMs,
          });
        } catch (err) {
          console.warn("[TeamCollab] Result overflow GC failed:", err);
        } finally {
          resultOverflowGcInFlight = false;
        }
      }
      const dailyMemoryFoldDue =
        lastDailyMemoryFoldMs === 0
          ? nowMs - daemonStartedAtMs >= DAILY_MEMORY_FOLD_INITIAL_DELAY_MS
          : nowMs - lastDailyMemoryFoldMs >= DAILY_MEMORY_FOLD_INTERVAL_MS;
      if (!dailyMemoryFoldInFlight && dailyMemoryFoldDue) {
        dailyMemoryFoldInFlight = true;
        lastDailyMemoryFoldMs = nowMs;
        try {
          const foldRes = botRuntime.foldExpiredDailyMemoriesForAllBots({
            olderThanDays: 7,
            nowMs,
          });
          if (foldRes.foldedFiles.length > 0) {
            invalidateRpcReadCache(BRAIN_READ_CACHE_BUCKETS);
          }
        } catch (err) {
          console.warn("[TeamCollab] Auto daily memory fold failed:", err);
        } finally {
          dailyMemoryFoldInFlight = false;
        }
      }
      const memoryDreamDue =
        lastMemoryDreamMs === 0
          ? nowMs - daemonStartedAtMs >= MEMORY_DREAM_INITIAL_DELAY_MS
          : nowMs - lastMemoryDreamMs >= MEMORY_DREAM_INTERVAL_MS;
      if (paseo && !memoryDreamInFlight && memoryDreamDue) {
        memoryDreamInFlight = true;
        lastMemoryDreamMs = nowMs;
        void botMemoryDreamer
          .runForAllEligibleBots({ paseo, nowMs })
          .then((dreamRes) => {
            if (dreamRes.results.some((r) => r.metrics.opsApplied > 0)) {
              invalidateRpcReadCache(BRAIN_READ_CACHE_BUCKETS);
            }
          })
          .catch((err) => {
            console.warn("[TeamCollab] Offline memory dreaming tick failed:", err);
          })
          .finally(() => {
            memoryDreamInFlight = false;
          });
      }
      const recipeRunsIngestDue =
        lastRecipeRunsIngestMs === 0
          ? nowMs - daemonStartedAtMs >= RECIPE_RUNS_INGEST_INITIAL_DELAY_MS
          : nowMs - lastRecipeRunsIngestMs >= RECIPE_RUNS_INGEST_INTERVAL_MS;
      if (recipeRunsIngestDue) {
        lastRecipeRunsIngestMs = nowMs;
        void hubRecipeRunsReporter.flush(nowMs).catch((err) => {
          console.warn(
            "[TeamCollab] Hub recipe runs ingest tick failed:",
            err instanceof Error ? err.name : "unknown_error",
          );
        });
      }
      const telemetryIngestDue =
        lastTelemetryIngestMs === 0
          ? nowMs - daemonStartedAtMs >= TELEMETRY_INGEST_INITIAL_DELAY_MS
          : nowMs - lastTelemetryIngestMs >= TELEMETRY_INGEST_INTERVAL_MS;
      if (telemetryIngestDue) {
        lastTelemetryIngestMs = nowMs;
        void hubTelemetryReporter.flush(nowMs).catch((err) => {
          console.warn(
            "[TeamCollab] Hub telemetry ingest tick failed:",
            err instanceof Error ? err.name : "unknown_error",
          );
        });
      }
    },
  });
  botTaskService.setPrActivityWatchHandler((params) => botScheduler!.wakeWaitingPrWatch(params));
  botScheduler.start(() => latestPaseo);
  const decisionProxyService = new DecisionProxyService({
    botStore,
    memoryStore: botMemoryStore,
    usageLedger,
    getPolicies,
    getRosterMembers: () => secretStore.getEffectiveRoster(cachedSettings.members),
    botNotifier,
    getHostId: () => cachedHostId ?? "local",
    notifyDecisionUpdated: (taskId, botId, eventKind, updatedAt) => {
      botTaskService.notifyDecisionUpdated(taskId, botId, eventKind, updatedAt);
    },
    appendOverrideTimelineCard: (params) =>
      botTaskService.appendDecisionOverrideTimelineCard(params),
    sendThreadCorrection: (params, paseo) =>
      botRuntime.sendMessage(
        {
          ...params,
          strictThreadId: true,
          allowArchivedFallback: false,
        },
        paseo,
      ),
  });
  const botDelegation = new BotDelegationCoordinator({
    botStore,
    memoryStore: botMemoryStore,
    botRuntime,
    botTaskService,
    decisionProxy: decisionProxyService,
    getScheduler: () => botScheduler ?? null,
    usageLedger,
    attributionGuard,
    botNotifier,
    modelRouter,
    getHostModelRoutingSettings: () => cachedSettings.modelRouting,
    overflowDir: resolveResultOverflowDir(botStore.botsRootDir),
    daemonStartedAtMs,
    getPaseo: () => resolveServicePaseo(),
    getHostId: () => cachedHostId ?? "local",
    getRosterMembers: () => secretStore.getEffectiveRoster(cachedSettings.members),
    hostSnapshotService,
  });
  botDelegationRef = botDelegation;
  botRuntimeRef = botRuntime;
  const initialCallbackPaseo = resolveServicePaseo();
  if (initialCallbackPaseo) {
    botRuntime.startDispatchCallbackRetry(initialCallbackPaseo);
    botDelegation.startCallbackRetry(initialCallbackPaseo);
  }
  botRuntime.setBeforeDeleteBotHook((botId, paseo) => {
    giteaUdsServer.invalidateScopedSessionsForBot(botId);
    botDelegation.cancelDelegationsForBot(botId, paseo);
  });
  botRuntime.setDispatchWakeupHooks({
    onQueued: (threadId, dispatchId, nowIso) => {
      botDelegation.notifyDispatchWakeupQueued(threadId, dispatchId, nowIso);
    },
    onCleared: (threadId, dispatchId) => {
      botDelegation.clearDispatchWakeupQueued(threadId, dispatchId);
    },
    onPaused: (dispatch, note, paseo, nowIso) =>
      botDelegation.handleDispatchPaused(dispatch, note, paseo, nowIso),
    onUnavailable: (dispatch, reason, paseo, nowIso) =>
      botDelegation.handleDispatchWakeupUnavailable(dispatch, reason, paseo, nowIso),
  });
  botTaskService.setDelegationTaskTransitionHook(async (params) => {
    await botDelegation.handleDelegatedTaskStatusChanged({
      ...params,
      paseo: resolveServicePaseo(params.paseo as PluginHookContext["paseo"] | null | undefined),
    });
  });
  botTaskService.setDispatchSender(
    ({
      botId,
      threadId,
      actorMemberId,
      message,
      paseo,
      allowArchivedFallback,
      fallbackThreadTitle,
    }) =>
      botRuntime.sendMessage(
        {
          botId,
          ...(threadId ? { threadId } : {}),
          actorMemberId,
          text: message,
          ...(allowArchivedFallback !== undefined ? { allowArchivedFallback } : {}),
          ...(fallbackThreadTitle ? { fallbackThreadTitle } : {}),
        },
        resolveServicePaseo(
          paseo as PluginHookContext["paseo"] | null | undefined,
        ) as PluginHookContext["paseo"],
      ),
  );
  const commandCenterWrites = new CommandCenterWritesService({
    botStore,
    memoryStore: botMemoryStore,
    taskService: botTaskService,
    getHostId: () => cachedHostId ?? "local",
    getRosterMembers: () => secretStore.getEffectiveRoster(cachedSettings.members),
    listWorkspaces: async (paseo) => {
      const api = resolveServicePaseo(paseo);
      if (!api?.workspaces?.list) return [];
      const snapshot = await hostSnapshotService.getWorkspacesSnapshot(api);
      return (snapshot?.entries ?? []).map((ws) => {
        const metaOwner = (ws.metadata as Record<string, unknown> | undefined)?.[
          TEAM_COLLAB_OWNER_META_KEY
        ] as { kind?: string; id?: string } | undefined;
        return {
          id: ws.id,
          ownerKind: typeof metaOwner?.kind === "string" ? metaOwner.kind : null,
          ownerId: typeof metaOwner?.id === "string" ? metaOwner.id : null,
        };
      });
    },
    dispatchSender: ({ botId, threadId, actorMemberId, message, fallbackThreadTitle, paseo }) =>
      botRuntime.sendMessage(
        {
          botId,
          ...(threadId ? { threadId } : {}),
          actorMemberId,
          text: message,
          allowArchivedFallback: true,
          ...(fallbackThreadTitle ? { fallbackThreadTitle } : {}),
        },
        resolveServicePaseo(
          paseo as PluginHookContext["paseo"] | null | undefined,
        ) as PluginHookContext["paseo"],
      ),
    onGraphMutated: ({ botIds, taskId, eventKind }) => {
      botTaskService.invalidateTaskCountsCache();
      botTaskService.notifyGraphSync({
        botIds,
        taskId: taskId ?? null,
        eventKind: "sync",
      });
      botGraphServiceRef?.invalidateTopologyCache();
      invalidateRpcReadCache(BOT_AND_SNAPSHOT_CACHE_BUCKETS);
      void eventKind;
    },
  });
  botTaskService.setThreadReopener(
    ({ threadIds, expectedBotId, allowedReasons, mode, probeOnly, skipProbe, paseo }) =>
      botRuntime.reopenThreadIfSoftArchived({
        threadIds,
        expectedBotId,
        allowedReasons,
        mode,
        probeOnly,
        skipProbe,
        paseo: resolveServicePaseo(
          paseo as PluginHookContext["paseo"] | null | undefined,
        ) as PluginHookContext["paseo"],
      }),
  );
  if (hostServicePaseo) {
    void botScheduler.flushBufferedEvents(hostServicePaseo).catch(() => {});
    void botDelegation.sweepActiveDelegations(hostServicePaseo).catch((err) => {
      console.warn("[TeamCollab] Startup delegation sweep failed:", err);
    });
  }
  const crossHostHandoff = new CrossHostHandoffCoordinator({
    secretStore,
    usageLedger,
    attributionGuard,
    triageMonitor,
    hostSnapshotService,
    getPolicies,
    getRosterMembers: () => secretStore.getEffectiveRoster(cachedSettings.members),
    resolveHostIdentity,
    onWorkspaceMutated: () => {
      triageMonitor.bumpRevision();
      invalidateSnapshotCache();
    },
  });
  const namingManager = new NamingManager({
    getNamingSettings: () => cachedSettings.naming,
    getRoster: () => secretStore.getEffectiveRoster(cachedSettings.members),
    runWorkspaceMutation: (workspaceId, fn) =>
      attributionGuard.runWorkspaceMutation(workspaceId, fn),
    paseoHome: options?.paseoHome,
    hostSnapshotService,
    onWorkspaceMutated: () => {
      triageMonitor.bumpRevision();
      invalidateSnapshotCache();
    },
  });

  // Idempotent legacy Gitea PAT migration + dataDir cleanup on startup (runs before host account seeding)
  const startupGiteaHosts = new Set<string>();
  const initialLegacyCleanupReady = initialSettingsReady
    .then(() => {
      if (serverDisposed) return;
      const summary = runLegacyGiteaLocalCleanup({
        secretStore,
        gitConfigurator,
        settingsMembers: cachedSettings.members,
      });
      for (const host of summary.detectedGiteaHosts) {
        startupGiteaHosts.add(host);
      }
    })
    .catch((err) => {
      console.warn("[TeamCollab] Startup legacy Gitea local cleanup failed:", err);
    });

  let legacyWorktreeSweepStarted = false;
  const triggerStartupLegacyWorktreeSweepFromList = (
    listWorkspaces: () => Promise<readonly LegacyWorktreeSweepEntry[]>,
  ) => {
    if (legacyWorktreeSweepStarted || serverDisposed) {
      return;
    }
    legacyWorktreeSweepStarted = true;
    void initialLegacyCleanupReady
      .then(() => {
        if (serverDisposed) return;
        return cleanupLegacyGiteaWorktrees({
          gitConfigurator,
          listWorkspaces,
          configuredGiteaHosts: [...startupGiteaHosts],
          isDisposed: () => serverDisposed,
        });
      })
      .catch((err) => {
        console.warn("[TeamCollab] Startup legacy Gitea worktree sweep failed:", err);
      });
  };
  if (hostServicePaseo) {
    triggerStartupLegacyWorktreeSweepFromList(
      async () =>
        (await hostSnapshotService.getWorkspacesSnapshot(hostServicePaseo))?.entries ?? [],
    );
  }

  // Background auto-seed on startup so host gt / tea / Git accounts are pre-populated before first UI open
  const initialSeedReady = initialLegacyCleanupReady
    .then(() => {
      if (serverDisposed) return;
      return secretStore.seedHostAccountsIfNeeded(cachedSettings.members);
    })
    .catch(() => {});

  const resolveTopologySyncDefaultEnabled = (
    hubOverride?: ReturnType<typeof loadHubCredentials>,
  ): boolean => {
    const credResult = hubOverride ?? loadHubCredentials();
    if (!credResult.ok) {
      return false;
    }
    return botStore
      .listBots()
      .some(
        (bot) =>
          bot.hubBinding?.state === "attached" &&
          doesHubMatchBinding(credResult.hub, bot.hubBinding),
      );
  };

  // 1. Roster & Policy Status RPC (auto-seeds host gt / tea logins when roster is empty and not removed)
  server.handle(teamCollabRosterStatusRpc, async () => {
    await Promise.allSettled([initialLegacyCleanupReady, initialSettingsReady]);
    const { discoveredAccounts } = await secretStore.seedHostAccountsIfNeeded(
      cachedSettings.members,
    );
    const members = secretStore.getRosterStatuses(cachedSettings.members);
    const discoveredSshKeys = discoverHostSshKeys(
      options?.hostDiscovery?.homeDir
        ? path.join(options.hostDiscovery.homeDir, ".ssh")
        : undefined,
    );
    let detectedServerHint = secretStore.detectServerHint(discoveredAccounts, members);
    if (!detectedServerHint) {
      for (const repoDir of knownRepoDirs) {
        detectedServerHint = await gitConfigurator.detectServerHintFromRepo(repoDir);
        if (detectedServerHint) {
          break;
        }
      }
    }
    return {
      members,
      policies: getPolicies(),
      discoveredAccounts,
      discoveredSshKeys,
      detectedServerHint,
      topologySyncDefaultEnabled: resolveTopologySyncDefaultEnabled(),
    };
  });

  // 1b. Sync Host Accounts RPC (imports selected or all unimported host gt / tea / git-global accounts)
  server.handle(teamCollabSyncHostAccountsRpc, async (input, { paseo }) => {
    const servicePaseo = resolveServicePaseo(paseo);
    await initialLegacyCleanupReady;
    const synced = await secretStore.syncHostAccounts(input, cachedSettings.members);
    for (const importedId of synced.importedIds) {
      await attributionGuard.refreshMemberWorktrees(importedId, servicePaseo);
    }
    if (synced.importedIds.length > 0) {
      try {
        usageLedger.recordAuditEvent({
          category: "member_admin",
          action: "member.sync_host",
          riskLevel: "medium",
          actorSource: "plugin_rpc",
          actorId: input?.actorMemberId ?? null,
          deviceReaderId: input?.deviceReaderId ?? null,
          targetOwnerId: input?.targetMemberId ?? synced.importedIds[0] ?? null,
          summary: `Synced ${synced.importedIds.length} host CLI account(s): ${synced.importedIds.join(", ")}`,
          detail: JSON.stringify({
            importedIds: synced.importedIds,
            overwriteExistingCredentials: Boolean(input?.overwriteExistingCredentials),
          }),
        });
      } catch {
        // Ignore audit persistence failure
      }
    }
    invalidateSnapshotCache();
    botTaskService.invalidateTaskCountsCache();
    invalidateRpcReadCache(PROFILE_AND_SNAPSHOT_CACHE_BUCKETS);
    return synced;
  });

  // 2. Member Upsert RPC (atomic profile + masked credentials + full workspace discovery & refresh)
  server.handle(teamCollabMemberUpsertRpc, async (input, { paseo }) => {
    const servicePaseo = resolveServicePaseo(paseo);
    const updated = await secretStore.upsertMemberAsync(input.member, input.credentials);
    await attributionGuard.refreshMemberWorktrees(updated.id, servicePaseo);
    const credFields: string[] = [];
    if (input.credentials) {
      for (const [k, v] of Object.entries(input.credentials)) {
        if (v !== undefined && v !== null && (!Array.isArray(v) || v.length > 0)) {
          credFields.push(k);
        }
      }
    }
    try {
      usageLedger.recordAuditEvent({
        category: "member_admin",
        action: "member.upsert",
        riskLevel: credFields.length > 0 ? "medium" : "info",
        actorSource: "plugin_rpc",
        actorId: input.actorMemberId ?? null,
        deviceReaderId: input.deviceReaderId ?? null,
        targetOwnerId: updated.id,
        targetOwnerName: updated.name,
        summary: `Saved member @${updated.id}${credFields.length > 0 ? ` (credentials: ${credFields.join(", ")})` : ""}`,
        detail: credFields.length > 0 ? JSON.stringify({ credentialFields: credFields }) : null,
      });
    } catch {
      // Ignore audit persistence failure
    }
    invalidateSnapshotCache();
    botTaskService.invalidateTaskCountsCache();
    invalidateRpcReadCache(PROFILE_AND_SNAPSHOT_CACHE_BUCKETS);
    return {
      member: updated,
      success: true,
    };
  });

  // 3. Member Remove RPC (removes roster entry, secrets, and shims)
  server.handle(teamCollabMemberRemoveRpc, async (input) => {
    const removed = secretStore.removeMember(input.memberId);
    gitConfigurator.removeMemberShims(input.memberId);
    if (removed) {
      try {
        usageLedger.recordAuditEvent({
          category: "member_admin",
          action: "member.remove",
          riskLevel: "high",
          actorSource: "plugin_rpc",
          actorId: input.actorMemberId ?? null,
          deviceReaderId: input.deviceReaderId ?? null,
          targetOwnerId: input.memberId,
          summary: `Removed member @${input.memberId} and cleared stored credentials`,
        });
      } catch {
        // Ignore audit persistence failure
      }
    }
    invalidateSnapshotCache();
    botTaskService.invalidateTaskCountsCache();
    invalidateRpcReadCache(PROFILE_AND_SNAPSHOT_CACHE_BUCKETS);
    return {
      memberId: input.memberId,
      removed,
    };
  });

  // 4. Workspace Owner Assignment RPC
  server.handle(teamCollabWorkspaceAssignRpc, async (input, { paseo }) => {
    const servicePaseo = resolveServicePaseo(paseo);
    let previousOwner: WorkspaceOwnerMetadata | null = null;
    if (servicePaseo?.workspaces?.ref) {
      try {
        const wsHandle = servicePaseo.workspaces.ref(input.workspaceId);
        const prevSnap =
          wsHandle.current?.() ?? (await wsHandle.refresh().catch(() => null)) ?? null;
        previousOwner = parseWorkspaceOwnerMetadata(prevSnap?.metadata);
      } catch {
        // Ignore pre-assign owner lookup errors
      }
    }
    const assigned = await attributionGuard.assignWorkspaceOwner(input, servicePaseo);
    const prevId = previousOwner?.id ?? null;
    const nextId = assigned.owner?.id ?? null;
    if (prevId !== nextId) {
      const isExplicitHandoff = Boolean(
        previousOwner?.kind === "member" &&
        input.handoffFromMemberId?.trim() === previousOwner.id &&
        input.confirmed === true,
      );
      const handoffSuffix = isExplicitHandoff
        ? ` (confirmed handoff from @${previousOwner!.id})`
        : "";
      try {
        usageLedger.recordWorkspaceHandoff({
          workspaceId: input.workspaceId,
          previousOwner: previousOwner ? { id: previousOwner.id, name: previousOwner.name } : null,
          currentOwner: assigned.owner
            ? { id: assigned.owner.id, name: assigned.owner.name }
            : null,
          assignedAt: assigned.owner?.assignedAt ?? new Date().toISOString(),
        });
        usageLedger.recordAuditEvent({
          category: "workspace_lifecycle",
          action: nextId ? "workspace.assign" : "workspace.release",
          riskLevel: isExplicitHandoff ? "medium" : "info",
          actorSource: "plugin_rpc",
          actorId: input.actorMemberId ?? null,
          deviceReaderId: input.deviceReaderId ?? null,
          targetOwnerId: nextId,
          targetOwnerName: assigned.owner?.name ?? null,
          workspaceId: input.workspaceId,
          summary: nextId
            ? `Assigned workspace ${input.workspaceId} from ${prevId ? `@${prevId}` : "unclaimed"} to @${nextId}${handoffSuffix}`
            : `Released workspace ${input.workspaceId} owner (was ${prevId ? `@${prevId}` : "unclaimed"})${handoffSuffix}`,
        });
      } catch {
        // Ignore handoff persistence errors
      }
    }
    triageMonitor.bumpRevision();
    invalidateSnapshotCache();
    if (prevId !== nextId) {
      void namingManager
        .syncWorkspaceOwnershipTitle(input.workspaceId, servicePaseo)
        .catch(() => {});
    }
    return assigned;
  });

  // 4b. Sidebar Aggregated Snapshot RPC
  server.handle(teamCollabSidebarSnapshotRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    const requestedWorkspaceIds = input?.workspaceIds;
    const cacheKey = buildCanonicalRpcCacheKey({
      actorMemberId: input?.actorMemberId ?? null,
      workspaceIds: normalizeSortedUniqueStrings(requestedWorkspaceIds),
    });
    return rpcReadCache.getOrLoad("sidebar.snapshot", cacheKey, async () => {
      const isUnfiltered = requestedWorkspaceIds === undefined;

      if (isUnfiltered && snapshotCache && snapshotCache.expiresAt > Date.now()) {
        const genAtCacheRead = snapshotGeneration;
        let refreshedValue: TeamCollabSidebarSnapshotOutput | null = null;
        for (
          let attempt = 0;
          attempt < 2 && snapshotCache && snapshotCache.briefsDirty;
          attempt += 1
        ) {
          const versionAtRead = snapshotCache.briefsVersion;
          const { memberToday, workspaceUsage, workspaceInteractions } =
            usageLedger.querySidebarBriefs();
          const budgetStatuses = triageMonitor.computeBudgetStatuses();
          const handoffs = await triageMonitor.buildWorkspaceHandoffBriefs(
            snapshotCache.activeWorkspaces,
          );
          if (!snapshotCache || snapshotGeneration !== genAtCacheRead) {
            break;
          }
          refreshedValue = {
            ...snapshotCache.value,
            memberToday,
            workspaceUsage,
            workspaceInteractions,
            budgetStatuses,
            handoffs,
          };
          if (snapshotCache.briefsVersion === versionAtRead) {
            snapshotCache.value = refreshedValue;
            snapshotCache.briefsDirty = false;
            break;
          }
        }
        if (snapshotCache && snapshotGeneration === genAtCacheRead) {
          await resolveHostId(servicePaseo);
          reconcileInitialMemberPrimaryBotsIfReady();
          const cachedWorkspacesById = new Map(
            snapshotCache.activeWorkspaces.map((ws) => [ws.id, ws] as const),
          );
          let botBriefs: {
            workspaceBots: NonNullable<TeamCollabSidebarSnapshotOutput["workspaceBots"]>;
            botCatalog: NonNullable<TeamCollabSidebarSnapshotOutput["botCatalog"]>;
          } | null = null;
          try {
            botBriefs = await botTaskService.buildWorkspaceBotBriefs({
              workspaceIds: requestedWorkspaceIds,
              workspacesById: cachedWorkspacesById,
              actorMemberId: input?.actorMemberId ?? null,
              paseo: servicePaseo,
            });
          } catch {
            botBriefs = null;
          }
          return {
            ...(refreshedValue ?? snapshotCache.value),
            ...(botBriefs
              ? {
                  workspaceBots: botBriefs.workspaceBots,
                  botCatalog: botBriefs.botCatalog,
                }
              : {}),
            labelColors: labelColorsReader.read(),
            savedViews: savedViewsStore.list(),
            memberPrefs: memberPrefsStore.list(),
          };
        }
      }

      const genAtStart = snapshotGeneration;
      await initialSeedReady;

      const effectiveHostId = await resolveHostId(servicePaseo);
      reconcileInitialMemberPrimaryBotsIfReady();

      const filterSet = requestedWorkspaceIds !== undefined ? new Set(requestedWorkspaceIds) : null;
      const activeWorkspaces: Array<{
        id: string;
        workspaceDirectory?: string | null;
        projectRootPath?: string | null;
        workspaceKind?: string | null;
        branch?: string | null;
        metadata?: unknown;
      }> = [];

      try {
        const entries =
          (await hostSnapshotService.getWorkspacesSnapshot(servicePaseo))?.entries ?? [];
        if (!legacyWorktreeSweepStarted) {
          triggerStartupLegacyWorktreeSweepFromList(async () => entries);
        }
        for (const ws of entries) {
          if (!ws || typeof ws.id !== "string") continue;
          if (ws.archivingAt) continue;
          const dir = ws.workspaceDirectory ?? ws.projectRootPath;
          if (
            isInternalBotWorkspaceRecord({
              background: (ws as { background?: boolean }).background,
              metadata: ws.metadata,
              labels: (ws as { labels?: unknown }).labels,
              workspaceDirectory: ws.workspaceDirectory,
              projectRootPath: ws.projectRootPath,
            })
          ) {
            continue;
          }
          if (dir) {
            trackRepoDir(dir);
          }
          if (filterSet && !filterSet.has(ws.id)) {
            continue;
          }
          activeWorkspaces.push(ws);
        }
      } catch {
        // Degrade gracefully if workspace listing fails
      }

      const policies = getPolicies();
      const members = secretStore.getEffectiveRoster(cachedSettings.members);
      const briefsEpochAtQuery = briefsEpoch;
      const { memberToday, workspaceUsage, workspaceInteractions } = usageLedger.querySidebarBriefs(
        {
          workspaceIds: requestedWorkspaceIds,
        },
      );
      const workspaceGuards = await Promise.all(
        activeWorkspaces.map((ws) => attributionGuard.evaluateWorkspaceGuardState(ws, policies)),
      );
      const budgetStatuses = triageMonitor.computeBudgetStatuses();
      const handoffs = await triageMonitor.buildWorkspaceHandoffBriefs(activeWorkspaces);
      const labelColors = labelColorsReader.read();
      const savedViews = savedViewsStore.list();
      const memberPrefs = memberPrefsStore.list();

      const baseSnapshot: TeamCollabSidebarSnapshotOutput = {
        hostId: effectiveHostId,
        members,
        policies,
        memberToday,
        workspaceUsage,
        workspaceInteractions,
        workspaceGuards,
        budgetStatuses,
        handoffs,
      };

      if (isUnfiltered && genAtStart === snapshotGeneration) {
        snapshotCache = {
          expiresAt: Date.now() + SIDEBAR_SNAPSHOT_CACHE_TTL_MS,
          briefsDirty: briefsEpoch !== briefsEpochAtQuery,
          briefsVersion: briefsEpoch,
          activeWorkspaces,
          value: baseSnapshot,
        };
      }

      return {
        ...baseSnapshot,
        ...(await (async () => {
          try {
            const workspacesById = new Map(activeWorkspaces.map((ws) => [ws.id, ws] as const));
            const botBriefs = await botTaskService.buildWorkspaceBotBriefs({
              workspaceIds: requestedWorkspaceIds,
              workspacesById,
              actorMemberId: input?.actorMemberId ?? null,
              paseo: servicePaseo,
            });
            return {
              workspaceBots: botBriefs.workspaceBots,
              botCatalog: botBriefs.botCatalog,
            };
          } catch {
            return {};
          }
        })()),
        labelColors,
        savedViews,
        memberPrefs,
      };
    });
  });

  // 4b-ii. Saved Sidebar Views Persistence RPC
  server.handle(teamCollabSidebarSavedViewsSetRpc, async (input) => {
    const savedViews = savedViewsStore.save(input.views);
    invalidateRpcReadCache(["sidebar.snapshot"]);
    return { savedViews };
  });

  // 4b-iii. Member-Scoped Synced Preferences Persistence RPC
  server.handle(teamCollabSidebarMemberPrefsSetRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(paseo);
    reconcileInitialMemberPrimaryBotsIfReady();
    const prefs = memberPrefsStore.save(input.prefs);
    if (hostIdentityResolved && prefs.primaryBotUpdatedAt) {
      botRuntime.reconcilePrimaryPersonalBotFromPrefs(
        prefs.memberId,
        prefs.primaryBotKey,
        prefs.primaryBotUpdatedAt,
      );
      botTaskService.invalidateTaskCountsCache();
      invalidateRpcReadCache(BOT_AND_SNAPSHOT_CACHE_BUCKETS);
    } else {
      invalidateRpcReadCache(["sidebar.snapshot"]);
    }
    return { prefs };
  });

  // 4c. Real-Time Triage Snapshot RPC
  server.handle(teamCollabTriageSnapshotRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    const normalizedWorkspaceIds = normalizeSortedUniqueStrings(input?.workspaceIds);
    const cacheKey = buildCanonicalRpcCacheKey({
      readerKey: input?.readerKey ?? null,
      memberId: input?.memberId ?? null,
      deviceReaderId: input?.deviceReaderId ?? null,
      sinceRevision: input?.sinceRevision ?? null,
      includeIdle: input?.includeIdle ?? false,
      workspaceIds: normalizedWorkspaceIds,
    });
    return rpcReadCache.getOrLoad("triage.snapshot", cacheKey, async () => {
      await initialSettingsReady;
      const effectiveHostId = await resolveHostId(servicePaseo);
      return triageMonitor.getSnapshot(
        normalizedWorkspaceIds !== null
          ? { ...input, workspaceIds: normalizedWorkspaceIds }
          : input,
        servicePaseo,
        effectiveHostId,
      );
    });
  });

  // 4d. Member-Scoped Read Receipt / Ack / Snooze RPC
  server.handle(teamCollabTriageMarkReadRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    const res = await triageMonitor.markRead(input, resolveServicePaseo(paseo));
    invalidateRpcReadCache(["triage.snapshot"]);
    return res;
  });

  // Handoff helpers
  const inspectWorkspaceGitWorkingTree = async (
    workspaceDir: string | null | undefined,
  ): Promise<{
    branch: string | null;
    isDirty: boolean | null;
    dirtyFileCount: number | null;
    dirtyFiles: string[];
  }> => {
    if (!workspaceDir) {
      return { branch: null, isDirty: null, dirtyFileCount: null, dirtyFiles: [] };
    }
    try {
      const [statusOut, branchOut] = await Promise.all([
        execFileAsync("git", ["status", "--porcelain"], {
          cwd: workspaceDir,
          timeout: 1_500,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        }),
        execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
          cwd: workspaceDir,
          timeout: 1_500,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        }).catch(() => ({ stdout: "" })),
      ]);
      const dirtyFiles: string[] = [];
      const rawLines = statusOut.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
      for (const line of rawLines) {
        const filePart = line.length >= 4 ? line.slice(3).trim() : line.trim();
        const normalized = filePart.includes(" -> ")
          ? filePart.split(" -> ").pop()!.trim()
          : filePart;
        if (normalized) {
          dirtyFiles.push(normalized);
        }
      }
      const rawBranch = branchOut.stdout.trim();
      return {
        branch: rawBranch && rawBranch !== "HEAD" ? rawBranch : null,
        isDirty: rawLines.length > 0,
        dirtyFileCount: rawLines.length,
        dirtyFiles,
      };
    } catch {
      return { branch: null, isDirty: null, dirtyFileCount: null, dirtyFiles: [] };
    }
  };

  const fetchWorkspaceSnapshot = async (
    workspaceId: string,
    paseo:
      | {
          workspaces?: {
            ref?: (id: string) => {
              refresh?: () => Promise<Record<string, unknown> | null>;
              current?: () => Record<string, unknown> | null;
            };
          };
        }
      | null
      | undefined,
  ): Promise<{
    id: string;
    name: string | null;
    title: string | null;
    projectName: string | null;
    labels: string[];
    workspaceDirectory: string | null;
    projectRootPath: string | null;
    branch: string | null;
    metadata: unknown;
  } | null> => {
    if (!paseo?.workspaces?.ref) {
      return null;
    }
    try {
      const wsHandle = paseo.workspaces.ref(workspaceId);
      const raw = (await wsHandle.refresh?.().catch(() => null)) ?? wsHandle.current?.() ?? null;
      if (!raw || typeof raw !== "object") {
        return null;
      }
      const projectRootPath = typeof raw.projectRootPath === "string" ? raw.projectRootPath : null;
      const projectDisplayName =
        typeof raw.projectDisplayName === "string" ? raw.projectDisplayName : null;
      const projectName =
        projectDisplayName?.trim() ||
        (projectRootPath?.trim() ? path.basename(projectRootPath.trim()) : null);
      const labels = Array.isArray(raw.labels)
        ? raw.labels.filter((l): l is string => typeof l === "string" && l.trim().length > 0)
        : [];
      const snap = {
        id: workspaceId,
        name: typeof raw.name === "string" ? raw.name : null,
        title: typeof raw.title === "string" ? raw.title : null,
        projectName,
        labels,
        workspaceDirectory:
          typeof raw.workspaceDirectory === "string" ? raw.workspaceDirectory : null,
        projectRootPath,
        branch: typeof raw.branch === "string" ? raw.branch : null,
        metadata: raw.metadata,
      };
      rememberWorkspaceSoundMeta({
        ...snap,
        projectDisplayName: projectName,
      });
      return snap;
    } catch {
      return null;
    }
  };

  const syncWorkspaceHandoffMirror = async (
    workspaceId: string,
    paseo: Parameters<typeof fetchWorkspaceSnapshot>[1],
    override?: { workspaceDir?: string | null },
  ) => {
    const wsSnap = await fetchWorkspaceSnapshot(workspaceId, paseo);
    const workspaceDir =
      override?.workspaceDir ?? wsSnap?.workspaceDirectory ?? wsSnap?.projectRootPath ?? null;
    const owner = parseWorkspaceOwnerMetadata(wsSnap?.metadata);
    const pendingTeam = parseWorkspacePendingTeamMetadata(wsSnap?.metadata);
    const events = usageLedger.listWorkspaceHandoffEvents(workspaceId, { limit: 20 });
    const annotations = usageLedger.listWorkspaceAnnotations(workspaceId);
    const briefs = wsSnap
      ? await triageMonitor.buildWorkspaceHandoffBriefs([wsSnap])
      : await triageMonitor.buildWorkspaceHandoffBriefs([
          {
            id: workspaceId,
            workspaceDirectory: workspaceDir,
            projectRootPath: workspaceDir,
            metadata: undefined,
          },
        ]);
    const brief = briefs[0] ?? null;

    const mirrorResult = await syncHandoffFileMirror({
      workspaceId,
      workspaceDir,
      owner,
      pendingTeam,
      brief,
      events,
      annotations,
    });
    if (!mirrorResult.synced && mirrorResult.reason && workspaceDir) {
      console.warn(
        `[TeamCollab] Handoff mirror sync skipped for workspace ${workspaceId}: ${mirrorResult.reason}`,
      );
    }

    return {
      wsSnap,
      owner,
      pendingTeam,
      brief,
      events,
      annotations,
      mirrorResult,
    };
  };

  // 4e. Handoff Create RPC (direct member handoff or @team:<slug> pending pool / return_changes)
  server.handle(teamCollabHandoffCreateRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    await initialSettingsReady;
    return runWorkspaceHandoff(
      {
        workspaceId: input.workspaceId,
        targetKind: input.targetKind,
        targetMemberId: input.targetMemberId ?? null,
        targetTeamId: input.targetTeamId ?? null,
        actionKind: input.actionKind,
        note: input.note ?? null,
        checklist: input.checklist,
        actorMemberId: input.actorMemberId ?? null,
        actorTeamId: input.actorTeamId ?? null,
        handoffFromMemberId: input.handoffFromMemberId ?? null,
        confirmed: input.confirmed,
        expectedHandoffId: input.expectedHandoffId ?? null,
        interruptRunning: input.interruptRunning,
        auditActorSource: "plugin_rpc",
      },
      resolveServicePaseo(paseo),
    );
  });

  // 4f. Handoff Claim RPC (claim workspace from @team:<slug> pending pool)
  server.handle(teamCollabHandoffClaimRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    return attributionGuard.runWorkspaceMutation(input.workspaceId, async () => {
      const roster = secretStore.getEffectiveRoster(cachedSettings.members);
      const claimHandoffId = `hof_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const latestBefore = usageLedger.getLatestHandoffEvent(input.workspaceId);
      const assignedAt = new Date().toISOString();

      const claimResult = await attributionGuard.claimWorkspaceHandoffUnlocked(
        {
          workspaceId: input.workspaceId,
          memberId: input.memberId,
          handoffId: claimHandoffId,
          expectedHandoffId: input.expectedHandoffId ?? null,
          currentHandoffId: latestBefore?.handoffId ?? null,
          assignedAt,
        },
        servicePaseo,
      );

      if (!claimResult.claimed) {
        return {
          workspaceId: input.workspaceId,
          claimed: false,
          event: null,
          owner: claimResult.owner,
          pendingTeam: claimResult.pendingTeam,
          brief: null,
          gitConfigured: false,
          isWorktree: claimResult.isWorktree,
          mirrorSynced: false,
          mirrorPath: null,
          conflict: claimResult.conflict,
        };
      }

      const member = roster.find((m) => m.id === input.memberId) ?? null;
      const fromTeamId = claimResult.previousPendingTeam?.teamId ?? null;
      let toTeamId: string | null = fromTeamId;
      if (!toTeamId && member?.teams?.length) {
        toTeamId = normalizeTeamSlug(member.teams[0]);
      }
      const [gitTree, branchChangedFiles] = await Promise.all([
        inspectWorkspaceGitWorkingTree(claimResult.workspaceCwd),
        collectBranchChangedFiles(claimResult.workspaceCwd),
      ]);
      const latestTurn =
        usageLedger.getLatestTurnByWorkspaceIds([input.workspaceId]).get(input.workspaceId) ?? null;
      const changedFileSet = new Set<string>();
      for (const f of gitTree.dirtyFiles) changedFileSet.add(f);
      for (const f of branchChangedFiles) changedFileSet.add(f);
      for (const f of latestTurn?.changedFiles?.files ?? []) changedFileSet.add(f);

      const event = usageLedger.appendHandoffEvent({
        handoffId: claimHandoffId,
        workspaceId: input.workspaceId,
        actionKind: "claim",
        status: "claimed",
        fromOwnerId: claimResult.previousPendingTeam?.fromOwnerId ?? null,
        fromOwnerName: claimResult.previousPendingTeam?.fromOwnerName ?? null,
        fromTeamId,
        toTargetKind: "member",
        toMemberId: claimResult.owner?.id ?? input.memberId,
        toMemberName: claimResult.owner?.name ?? member?.name ?? input.memberId,
        toTeamId,
        note: input.note ?? null,
        gitBranch: gitTree.branch ?? latestTurn?.branch ?? null,
        isDirty: gitTree.isDirty,
        dirtyFileCount: gitTree.dirtyFileCount,
        prUrl: latestTurn?.prUrl ?? null,
        resultSummarySnapshot: latestTurn?.resultSummary ?? null,
        changedFiles: Array.from(changedFileSet),
        createdAt: assignedAt,
      });

      const synced = await syncWorkspaceHandoffMirror(input.workspaceId, servicePaseo, {
        workspaceDir: claimResult.workspaceCwd,
      });

      try {
        usageLedger.recordAuditEvent({
          category: "handoff",
          action: "handoff.claim",
          riskLevel: "info",
          actorSource: "plugin_rpc",
          actorId: input.memberId,
          actorName: claimResult.owner?.name ?? member?.name ?? input.memberId,
          targetOwnerId: claimResult.owner?.id ?? input.memberId,
          targetOwnerName: claimResult.owner?.name ?? member?.name ?? input.memberId,
          workspaceId: input.workspaceId,
          summary: `@${input.memberId} claimed workspace ${input.workspaceId}`,
          detail: input.note ?? null,
        });
      } catch {
        // Ignore audit persistence failure
      }

      triageMonitor.bumpRevision();
      invalidateSnapshotCache();
      void namingManager
        .syncWorkspaceOwnershipTitle(input.workspaceId, servicePaseo)
        .catch(() => {});
      const claimWsMeta = workspaceSoundMetaCache.get(input.workspaceId);
      const claimProjectName = synced.wsSnap?.projectName ?? claimWsMeta?.projectName ?? null;
      const claimWorkspaceName =
        synced.wsSnap?.name ??
        synced.wsSnap?.title ??
        claimWsMeta?.workspaceName ??
        input.workspaceId;
      const claimWorkspaceDir =
        synced.wsSnap?.workspaceDirectory ??
        synced.wsSnap?.projectRootPath ??
        claimWsMeta?.workspaceDir ??
        claimResult.workspaceCwd ??
        null;
      void botScheduler
        ?.handlePluginEvent(
          {
            kind: "handoff.claim",
            hostId: cachedHostId ?? "local",
            projectKey: claimProjectName ?? input.workspaceId,
            projectName: claimProjectName,
            workspaceId: input.workspaceId,
            workspaceName: claimWorkspaceName,
            workspaceDir: claimWorkspaceDir,
            memberId: input.memberId,
            summary: input.note?.trim()
              ? `@${input.memberId} claimed ${claimWorkspaceName}: ${input.note.trim()}`
              : `@${input.memberId} claimed workspace ${claimWorkspaceName}`,
            isBotOrigin: false,
          },
          servicePaseo,
        )
        .catch(() => {});

      return {
        workspaceId: input.workspaceId,
        claimed: true,
        event,
        owner: claimResult.owner,
        pendingTeam: claimResult.pendingTeam,
        brief: synced.brief,
        gitConfigured: claimResult.gitConfigured,
        isWorktree: claimResult.isWorktree,
        mirrorSynced: synced.mirrorResult.synced,
        mirrorPath: synced.mirrorResult.mirrorPath,
        conflict: null,
      };
    });
  });

  // 4g. Handoff Detail RPC (events, annotations, suggestedReturnTarget, changedFiles)
  server.handle(teamCollabHandoffDetailRpc, async (input, { paseo }) => {
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    const wsSnap = await fetchWorkspaceSnapshot(input.workspaceId, servicePaseo);
    const workspaceDir = wsSnap?.workspaceDirectory ?? wsSnap?.projectRootPath ?? null;
    const owner = parseWorkspaceOwnerMetadata(wsSnap?.metadata);
    const pendingTeam = parseWorkspacePendingTeamMetadata(wsSnap?.metadata);
    const events = usageLedger.listWorkspaceHandoffEvents(input.workspaceId, {
      limit: input.limitEvents,
    });
    const annotations = usageLedger.listWorkspaceAnnotations(input.workspaceId);
    const annCounts = usageLedger
      .getAnnotationCountsByWorkspaceIds([input.workspaceId])
      .get(input.workspaceId) ?? { openAnnotationCount: 0, openActionRequiredCount: 0 };
    const effectiveHostId = await resolveHostId(servicePaseo);
    const suggestedReturnTarget = usageLedger.deriveSuggestedReturnTarget(input.workspaceId, {
      actorMemberId: input.actorMemberId ?? null,
      currentHostId: effectiveHostId,
      resolveHostLabel: (id) => hostLabelsById.get(id) ?? null,
    });

    const [briefs, gitTree, branchChangedFiles] = await Promise.all([
      wsSnap ? triageMonitor.buildWorkspaceHandoffBriefs([wsSnap]) : Promise.resolve([]),
      inspectWorkspaceGitWorkingTree(workspaceDir),
      collectBranchChangedFiles(workspaceDir),
    ]);
    const brief = briefs[0] ?? null;

    const changedFileSet = new Set<string>();
    for (const f of gitTree.dirtyFiles) changedFileSet.add(f);
    for (const f of branchChangedFiles) changedFileSet.add(f);
    for (const f of events[0]?.changedFiles ?? []) changedFileSet.add(f);
    for (const f of brief?.changedFiles?.files ?? []) changedFileSet.add(f);

    return {
      workspaceId: input.workspaceId,
      owner,
      pendingTeam,
      brief,
      events,
      annotations,
      suggestedReturnTarget,
      mirrorRelativePath: HANDOFF_MIRROR_RELATIVE_PATH,
      changedFiles: Array.from(changedFileSet),
      openAnnotationCount: annCounts.openAnnotationCount,
      openActionRequiredCount: annCounts.openActionRequiredCount,
    };
  });

  // 4h. Handoff Annotate RPC (add section/file/general annotation without requiring personal claim)
  server.handle(teamCollabHandoffAnnotateRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    await initialSettingsReady;
    const res = await runWorkspaceHandoffAnnotation(
      {
        workspaceId: input.workspaceId,
        handoffId: input.handoffId ?? null,
        anchorType: input.anchorType,
        anchorKey: input.anchorKey,
        kind: input.kind,
        body: input.body,
        authorId: input.authorId,
        authorName: input.authorName ?? null,
        authorTeamId: input.authorTeamId ?? null,
        auditActorSource: "plugin_rpc",
      },
      resolveServicePaseo(paseo),
    );
    invalidateRpcReadCache(SNAPSHOT_CACHE_BUCKETS);
    return res;
  });

  // 4i. Handoff Resolve / Reopen Annotation RPC
  server.handle(teamCollabHandoffResolveAnnotationRpc, async (input, { paseo }) => {
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    return attributionGuard.runWorkspaceMutation(input.workspaceId, async () => {
      const roster = secretStore.getEffectiveRoster(cachedSettings.members);
      const actorMember = roster.find((m) => m.id === input.actorId) ?? null;
      const actorName = input.actorName?.trim() || actorMember?.name || input.actorId;

      const updated = usageLedger.resolveHandoffAnnotation({
        workspaceId: input.workspaceId,
        annotationId: input.annotationId,
        status: input.status,
        actorId: input.actorId,
        actorName,
        resolutionNote: input.resolutionNote ?? null,
      });
      if (!updated) {
        throw new Error(`Handoff annotation not found: ${input.annotationId}`);
      }

      const annCounts = usageLedger
        .getAnnotationCountsByWorkspaceIds([input.workspaceId])
        .get(input.workspaceId) ?? { openAnnotationCount: 0, openActionRequiredCount: 0 };

      const synced = await syncWorkspaceHandoffMirror(input.workspaceId, servicePaseo);
      triageMonitor.bumpRevision();
      invalidateSnapshotCache();

      return {
        workspaceId: input.workspaceId,
        annotation: updated,
        openAnnotationCount: annCounts.openAnnotationCount,
        openActionRequiredCount: annCounts.openActionRequiredCount,
        mirrorSynced: synced.mirrorResult.synced,
      };
    });
  });

  const remoteDispatchReconciler = new RemoteDispatchReconciler({
    memoryStore: botMemoryStore,
    usageLedger,
    getPaseo: () => resolveServicePaseo(),
    evaluateTimelineForDispatch: (dsp, timelinePage, lastActivityAt) =>
      botRuntime.evaluateRemoteDispatchTimeline(dsp, timelinePage, lastActivityAt),
    isWithinClosedGrace: (dsp, lastActivityAt, nowMs) =>
      botRuntime.isRemoteDispatchWithinClosedGrace(dsp, lastActivityAt, nowMs),
    markDispatchPaused: (dispatchId) => botRuntime.markRemoteDispatchPaused(dispatchId),
    clearDispatchPaused: (dispatchId) => botRuntime.clearRemoteDispatchPaused(dispatchId),
    onVerifiedCompleted: async (params) => {
      await botRuntime.handleDispatchedAgentTurnAfter({
        agentId: params.dispatch.targetAgentId,
        dispatchId: params.dispatch.dispatchId,
        workspaceId: params.dispatch.workspaceId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultSummary: params.resultSummary,
        prUrl: params.prUrl,
        changedFiles: params.changedFiles,
        turnId: params.turnId,
        paseo: params.paseo,
        nowMs: params.nowMs,
      });
    },
    onVerifiedTerminal: async (params) => {
      await botRuntime.settleRemoteDispatchTerminal(params);
    },
  });
  remoteDispatchReconciler.start();

  const topologyReporter = createTopologyReporter({
    getSettings: () => ({
      topologySyncEnabled: cachedSettings.topologySyncEnabled,
      topologySyncPaseoUrl: cachedSettings.topologySyncPaseoUrl,
    }),
    waitForReady: async () => {
      await Promise.allSettled([initialSettingsReady, initialBotsSettingsReady]);
    },
    hasAttachedHubBinding: async (hub) => {
      await Promise.allSettled([initialSettingsReady, initialBotsSettingsReady]);
      return resolveTopologySyncDefaultEnabled({ ok: true, hub });
    },
    getRoster: async () => {
      await Promise.allSettled([initialSettingsReady, initialBotsSettingsReady]);
      return secretStore.getEffectiveRoster(cachedSettings.members);
    },
    getTopology: async (_signal, context) => {
      const servicePaseo = resolveServicePaseo();
      await Promise.allSettled([initialSettingsReady, initialBotsSettingsReady]);
      await resolveHostIdentity(servicePaseo);
      return botGraphService.getTopology({
        actorMemberId: context?.actorMemberId ?? null,
        includeHistory30d: true,
        mode: "full",
        includeHidden: false,
        paseo: servicePaseo,
      });
    },
    loadCredentials: loadHubCredentials,
  });
  topologyReporter.start();

  // 4j. Cross-Host Handoff RPCs
  server.handle(teamCollabDispatchRemoteAuthzProbeRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    return handleRemoteDispatchAuthzProbe(input, resolveServicePaseo(paseo), {
      getRosterMembers: () => secretStore.getEffectiveRoster(cachedSettings.members),
      getTrustedRemoteSharedGroupId: ({ teamSlug }) => {
        if (!teamSlug) return null;
        const entry = cachedSettings.teamMetadata?.[teamSlug.trim().toLowerCase()];
        return typeof entry?.hubGroupId === "number" && entry.hubGroupId > 0
          ? entry.hubGroupId
          : null;
      },
    });
  });
  server.handle(teamCollabHandoffCrossHostProbeRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    return crossHostHandoff.probe(input, resolveServicePaseo(paseo));
  });
  server.handle(teamCollabHandoffCrossHostPreflightRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    return crossHostHandoff.preflight(input, resolveServicePaseo(paseo));
  });
  server.handle(teamCollabHandoffCrossHostExportStartRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    return crossHostHandoff.startExport(input, resolveServicePaseo(paseo));
  });
  server.handle(teamCollabHandoffCrossHostArchiveChunkPullRpc, async (input) => {
    await initialSettingsReady;
    return crossHostHandoff.pullArchiveChunk(input);
  });
  server.handle(teamCollabHandoffCrossHostArchiveChunkPullBinRpc, async (input) => {
    await initialSettingsReady;
    return crossHostHandoff.pullArchiveChunkBin(input);
  });
  server.handle(teamCollabHandoffCrossHostArchiveChunkStageRpc, async (input) => {
    await initialSettingsReady;
    return crossHostHandoff.stageArchiveChunk(input);
  });
  server.handle(teamCollabHandoffCrossHostArchiveChunkStageBinRpc, async (input) => {
    await initialSettingsReady;
    return crossHostHandoff.stageArchiveChunkBin(input);
  });
  server.handle(teamCollabHandoffCrossHostImportStartRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    return crossHostHandoff.startImport(input, resolveServicePaseo(paseo));
  });
  server.handle(teamCollabHandoffCrossHostJobStatusRpc, async (input) => {
    await initialSettingsReady;
    return crossHostHandoff.getJobStatus(input);
  });
  server.handle(teamCollabHandoffCrossHostStatusRpc, async (input) => {
    await initialSettingsReady;
    return crossHostHandoff.getTransferStatus(input);
  });
  server.handle(teamCollabHandoffCrossHostCommitSourceRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    return crossHostHandoff.commitSource(input, resolveServicePaseo(paseo));
  });
  server.handle(teamCollabHandoffCrossHostUnlockRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    const res = await crossHostHandoff.unlock(input, resolveServicePaseo(paseo));
    if (res.unlocked) {
      try {
        usageLedger.recordAuditEvent({
          category: "workspace_lifecycle",
          action: "workspace.cross_host_unlock",
          riskLevel: "high",
          actorSource: "plugin_rpc",
          actorId: input.actorMemberId ?? null,
          deviceReaderId: input.deviceReaderId ?? null,
          workspaceId: input.workspaceId,
          summary: `Force-unlocked migrated workspace ${input.workspaceId}`,
          detail: input.reason ?? null,
        });
      } catch {
        // Ignore audit persistence failure
      }
    }
    return res;
  });
  server.handle(teamCollabHandoffCrossHostTransferStartRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    return crossHostHandoff.startTransfer(input, resolveServicePaseo(paseo));
  });

  let lastUsageRepoSyncAtMs = 0;
  let inFlightUsageRepoSync: Promise<void> | null = null;

  // 5. Usage Query RPC
  server.handle(teamCollabUsageQueryRpc, async (input, { paseo }) => {
    const now = Date.now();
    if (inFlightUsageRepoSync) {
      await inFlightUsageRepoSync;
    } else if (now - lastUsageRepoSyncAtMs >= 30_000) {
      let syncTask: Promise<void> | null = null;
      syncTask = (async () => {
        try {
          const entries =
            (await hostSnapshotService.getWorkspacesSnapshot(resolveServicePaseo(paseo)))
              ?.entries ?? [];
          for (const ws of entries) {
            if (ws.archivingAt || isInternalBotWorkspaceRecord(ws)) continue;
            const dir = ws.workspaceDirectory ?? ws.projectRootPath;
            if (dir) {
              usageLedger.registerRepoDirectory(dir);
            }
          }
          lastUsageRepoSyncAtMs = Date.now();
        } catch {
          // Ignore workspace discovery errors during query
        } finally {
          if (inFlightUsageRepoSync === syncTask) {
            inFlightUsageRepoSync = null;
          }
        }
      })();
      inFlightUsageRepoSync = syncTask;
      await syncTask;
    }
    const result = await usageLedger.queryUsage(input);
    return {
      ...result,
      budgetStatuses: triageMonitor.computeBudgetStatuses(),
    };
  });

  // 6. Usage Export RPC
  server.handle(teamCollabUsageExportRpc, async (input) => {
    return usageLedger.exportUsage(input);
  });

  // 6a. Model Pricing (models.dev) & Backfill RPCs
  server.handle(teamCollabModelPricingLookupRpc, async (input) => {
    await initialSettingsReady;
    return modelsDevPricing.lookup(input);
  });

  server.handle(teamCollabModelPricingRefreshRpc, async () => {
    await initialSettingsReady;
    return modelsDevPricing.refresh();
  });

  server.handle(teamCollabUsageBackfillCostRpc, async (input) => {
    await initialSettingsReady;
    if (!input.dryRun) {
      await modelsDevPricing.ensureWarm();
    }
    return usageLedger.backfillZeroCostTurns({ dryRun: input.dryRun });
  });

  // 6a-2. Model Routing Pool Inspection & Dry-Run Preview RPCs (read-only, zero side effects)
  server.handle(teamCollabModelRoutingPoolInspectRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    const servicePaseo = resolveServicePaseo(paseo);
    const shouldRefresh = Boolean(input?.refresh);
    const warmPricingBounded = async () => {
      if (!shouldRefresh) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          modelsDevPricing.ensureWarm().catch(() => {}),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 4_500);
            const maybeTimer = timer as unknown as { unref?: () => void };
            if (typeof maybeTimer?.unref === "function") {
              maybeTimer.unref();
            }
          }),
        ]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    };
    const [providers] = await Promise.all([
      readProviderCatalogFromApi(
        servicePaseo?.providers as Parameters<typeof readProviderCatalogFromApi>[0],
        {
          refresh: shouldRefresh,
          refreshTimeoutMs: 5_000,
          snapshotTimeoutMs: 6_000,
          waitForReadyTimeoutMs: 3_500,
          listAvailableTimeoutMs: 5_000,
        },
      ),
      warmPricingBounded(),
    ]);
    const rec = recommendModelPool({
      snapshotCatalog: providers,
      pricingResolver: modelsDevPricing,
      existingCatalog: cachedSettings.modelRouting?.catalog,
    });
    const liveSnap = routingFailover.getConcurrencySnapshot();
    return {
      fetchedAt: new Date().toISOString(),
      pricingStatus: modelsDevPricing.getStatus(),
      providers: providers.map((entry) => ({
        provider: entry.provider,
        models: [...entry.models],
        available: entry.available,
        ...(entry.label !== undefined ? { label: entry.label } : {}),
        ...(entry.description !== undefined ? { description: entry.description } : {}),
        ...(entry.error !== undefined ? { error: entry.error } : {}),
        ...(entry.shownModels ? { shownModels: [...entry.shownModels] } : {}),
        ...(entry.modelOptions
          ? {
              modelOptions: entry.modelOptions.map((opt) => ({
                id: opt.id,
                ...(opt.label !== undefined ? { label: opt.label } : {}),
                ...(opt.description !== undefined ? { description: opt.description } : {}),
                ...(opt.isDefault !== undefined ? { isDefault: opt.isDefault } : {}),
                ...(opt.legacy !== undefined ? { legacy: opt.legacy } : {}),
                ...(opt.isSelectable !== undefined ? { isSelectable: opt.isSelectable } : {}),
                ...(opt.defaultThinkingOptionId !== undefined
                  ? { defaultThinkingOptionId: opt.defaultThinkingOptionId }
                  : {}),
                ...(opt.thinkingOptions
                  ? {
                      thinkingOptions: opt.thinkingOptions.map((t) => ({
                        id: t.id,
                        label: t.label,
                        ...(t.description !== undefined ? { description: t.description } : {}),
                        ...(t.isDefault !== undefined ? { isDefault: t.isDefault } : {}),
                      })),
                    }
                  : {}),
              })),
            }
          : {}),
      })),
      discoveredModels: rec.discoveredModels,
      recommendedCatalog: rec.catalog,
      recommendedTierModels: rec.tierModels,
      concurrencyByProvider: liveSnap.concurrencyByProvider,
      concurrencyByModel: liveSnap.concurrencyByModel,
      circuitStates: liveSnap.circuitStates,
      ...(() => {
        try {
          return {
            qualityHealth: {
              window24h: routingQualityMonitor.inspect("24h"),
              window7d: routingQualityMonitor.inspect("7d"),
            },
          };
        } catch (err) {
          console.warn("[TeamCollab] Failed to inspect routing quality health:", err);
          return {};
        }
      })(),
    };
  });

  server.handle(teamCollabModelRoutingPreviewRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    const servicePaseo = resolveServicePaseo(paseo);
    const requestedBotId = input.botId?.trim();
    let targetBot: ReturnType<typeof BotDefinitionSchema.parse>;
    if (requestedBotId) {
      const foundBot = botStore.getBot(requestedBotId);
      if (!foundBot) {
        const effectiveSettings =
          input.draftSettings ?? cachedSettings.modelRouting ?? DEFAULT_HOST_MODEL_ROUTING_SETTINGS;
        const preset =
          effectiveSettings.presets?.[input.presetId] ?? DEFAULT_ROUTING_PRESETS[input.presetId];
        return {
          ok: false,
          failureReason: "bot_not_found" as const,
          failureMessage: `Bot "${requestedBotId}" was not found on this host.`,
          loadBalanceMode: preset?.loadBalanceMode ?? "priority",
          trace: [],
        };
      }
      targetBot = foundBot;
    } else {
      targetBot = BotDefinitionSchema.parse({
        id: "routing-preview",
        name: "Routing Preview",
        ownerMemberId: "preview",
        createdAt: "1970-01-01T00:00:00.000Z",
        updatedAt: "1970-01-01T00:00:00.000Z",
      });
    }
    return modelRouter.resolvePreview({
      bot: targetBot,
      paseo: servicePaseo as never,
      draftSettings: input.draftSettings,
      profile: input.presetId,
      scenario: input.scenario,
      recipeId: input.recipeId,
      tags: input.tags,
      risk: input.risk,
      triggerSource: input.triggerSource,
      producerProvider: input.producerProvider,
      producerFamily: input.producerFamily,
      requiredCaps: input.requiredCaps,
    });
  });

  // 6b. Audit Trail RPCs
  server.handle(teamCollabAuditRecordPermissionRpc, async (input) => {
    const isCrossMember = Boolean(input.crossMemberChoice);
    const actorId = input.actorMemberId?.trim() || null;
    const roster = secretStore.getEffectiveRoster(cachedSettings.members);
    const matchedActor = actorId ? roster.find((member) => member.id === actorId) : undefined;
    const event = usageLedger.recordPermissionAudit({
      requestId: input.requestId,
      agentId: input.agentId,
      workspaceId: input.workspaceId ?? null,
      behavior: input.behavior,
      actionLabel: input.actionLabel ?? null,
      isPersistent: input.isPersistent,
      actorSource: "in_place_ui",
      actorId,
      actorName: matchedActor?.name ?? actorId ?? null,
      deviceReaderId: input.deviceReaderId ?? null,
      isCrossMember,
      crossMemberChoice: input.crossMemberChoice ?? null,
      targetOwnerId: input.targetOwnerId ?? null,
      targetOwnerName: input.targetOwnerName ?? null,
      command: input.command ?? null,
      filePath: input.filePath ?? null,
      toolName: input.toolName ?? null,
    });
    if (event.category === "permission") {
      markSnapshotBriefsDirty();
      triageMonitor.bumpRevision();
    }
    return {
      recorded: true,
      auditId: event.auditId,
    };
  });

  server.handle(teamCollabAuditQueryRpc, async (input) => {
    return usageLedger.queryAuditEvents(input);
  });

  server.handle(teamCollabAuditExportRpc, async (input) => {
    return usageLedger.exportAuditEvents(input);
  });

  // 7. Device Notification Filter Fallbacks (active daemon intercepts these RPCs in Session)
  server.handle(teamCollabNotificationFilterGetRpc, async () => ({
    supported: false,
    clientId: null,
    filter: DEFAULT_CLIENT_NOTIFICATION_FILTER,
  }));
  server.handle(teamCollabNotificationFilterSetRpc, async () => ({
    supported: false,
    clientId: null,
    filter: DEFAULT_CLIENT_NOTIFICATION_FILTER,
  }));

  // 8. Real-Time Sound Alert Subscription
  server.handle(teamCollabSoundEventsSubscription, (_input, { push, signal }) => {
    soundAlertHub.addSubscriber(push, signal);
  });

  // 9. Rule-Based Naming RPCs
  server.handle(teamCollabNamingStatusRpc, async (_input, { paseo }) => {
    await initialSettingsReady;
    return namingManager.getStatus(resolveServicePaseo(paseo));
  });
  server.handle(teamCollabNamingPreviewRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    return namingManager.previewNaming(input, resolveServicePaseo(paseo));
  });
  server.handle(teamCollabNamingApplyWorkspaceRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    const res = await namingManager.applyWorkspaceNaming(
      input.workspaceId,
      resolveServicePaseo(paseo),
      {
        prompt: input.prompt ?? null,
        forceOverwriteLocked: input.forceOverwriteLocked,
        unlock: input.unlock,
        ignoreEnabledFlags: true,
      },
    );
    if (res.applied) {
      triageMonitor.bumpRevision();
      invalidateSnapshotCache();
    }
    return res;
  });
  server.handle(teamCollabNamingApplyAgentRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    const res = await namingManager.applyAgentNaming(input.agentId, resolveServicePaseo(paseo), {
      prompt: input.prompt ?? null,
      forceOverwriteLocked: input.forceOverwriteLocked,
      unlock: input.unlock,
      ignoreEnabledFlags: true,
    });
    if (res.applied) {
      triageMonitor.bumpRevision();
      invalidateSnapshotCache();
    }
    return res;
  });
  server.handle(teamCollabNamingLockWorkspaceRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    return namingManager.lockWorkspaceTitle({
      workspaceId: input.workspaceId,
      locked: input.locked,
      title: input.title ?? null,
      reason: input.reason,
      paseo: resolveServicePaseo(paseo),
    });
  });
  server.handle(teamCollabNamingBatchWorkspacesRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    const res = await namingManager.batchApplyWorkspaceNaming({
      workspaceIds: input.workspaceIds,
      forceOverwriteLocked: input.forceOverwriteLocked,
      paseo: resolveServicePaseo(paseo),
    });
    if (res.succeededCount > 0) {
      triageMonitor.bumpRevision();
      invalidateSnapshotCache();
    }
    return res;
  });

  // 10. Team Bots & MCP Registry RPCs
  server.handle(teamCollabBotsListRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    const actorMemberId = input?.actorMemberId ?? null;
    const cacheKey = buildCanonicalRpcCacheKey({ actorMemberId });
    return rpcReadCache.getOrLoad("bots.list", cacheKey, async () => {
      await initialSettingsReady;
      await resolveHostIdentity(servicePaseo);
      reconcileInitialMemberPrimaryBotsIfReady();
      return botRuntime.listBots(actorMemberId, servicePaseo);
    });
  });
  server.handle(teamCollabBotsInboxRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    reconcileInitialMemberPrimaryBotsIfReady();
    return botRuntime.getBotInbox(input, servicePaseo);
  });
  server.handle(teamCollabBotsGetRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    const actorMemberId = input.actorMemberId ?? null;
    const cacheKey = buildCanonicalRpcCacheKey({ botId: input.botId, actorMemberId });
    return rpcReadCache.getOrLoad("bots.get", cacheKey, async () => {
      await initialSettingsReady;
      await resolveHostIdentity(servicePaseo);
      reconcileInitialMemberPrimaryBotsIfReady();
      return botRuntime.getBot(input.botId, actorMemberId, servicePaseo);
    });
  });
  server.handle(teamCollabBotsCreateRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    reconcileInitialMemberPrimaryBotsIfReady();
    const res = await botRuntime.createBot(input, servicePaseo);
    invalidateSnapshotCache();
    botTaskService.notifyGraphSync({
      botIds:
        res.summary?.bot?.scope === "team" && res.summary?.bot?.id ? [res.summary.bot.id] : [],
      eventKind: "sync",
    });
    invalidateRpcReadCache(PROFILE_AND_SNAPSHOT_CACHE_BUCKETS);
    triageMonitor.bumpRevision();
    return res;
  });
  server.handle(teamCollabBotsUpdateRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    reconcileInitialMemberPrimaryBotsIfReady();
    const prevBot = botStore.getBot(input.botId);
    const res = await botRuntime.updateBot(input, servicePaseo);
    const nextBot = botStore.getBot(input.botId);
    const prevKeys = (prevBot?.guardrails?.allowedProjectKeys ?? []).join("\0");
    const nextKeys = (nextBot?.guardrails?.allowedProjectKeys ?? []).join("\0");
    if (prevBot && prevKeys !== nextKeys) {
      giteaUdsServer.invalidateScopedSessionsForBot(input.botId);
    }
    invalidateSnapshotCache();
    const isPersonalTransition = prevBot?.scope === "personal" || nextBot?.scope === "personal";
    const isTeamBot = !isPersonalTransition && nextBot?.scope === "team";
    botTaskService.notifyGraphSync({
      botIds: isTeamBot ? [input.botId] : [],
      eventKind: "sync",
    });
    invalidateRpcReadCache(PROFILE_AND_SNAPSHOT_CACHE_BUCKETS);
    triageMonitor.bumpRevision();
    return res;
  });
  server.handle(teamCollabBotsDeleteRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    reconcileInitialMemberPrimaryBotsIfReady();
    const prevBot = botStore.getBot(input.botId);
    const res = await botRuntime.deleteBot(input, servicePaseo);
    giteaUdsServer.invalidateScopedSessionsForBot(input.botId);
    invalidateSnapshotCache();
    botTaskService.notifyGraphSync({
      botIds: prevBot?.scope === "team" ? [input.botId] : [],
      eventKind: "sync",
    });
    invalidateRpcReadCache(PROFILE_AND_SNAPSHOT_CACHE_BUCKETS);
    triageMonitor.bumpRevision();
    return res;
  });
  server.handle(teamCollabBotsEnsurePrimaryRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    reconcileInitialMemberPrimaryBotsIfReady();
    const res = await botRuntime.ensurePrimaryBot(input, servicePaseo);
    botTaskService.notifyGraphSync({
      botIds:
        res.summary?.bot?.scope === "team" && res.summary?.bot?.id ? [res.summary.bot.id] : [],
      eventKind: "sync",
    });
    invalidateRpcReadCache(PROFILE_AND_SNAPSHOT_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsBrainReadRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    const actorMemberId = input.actorMemberId ?? null;
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    botRuntime.assertCanViewById(input.botId, actorMemberId);
    const cacheKey = buildCanonicalRpcCacheKey({
      botId: input.botId,
      actorMemberId,
    });
    return rpcReadCache.getOrLoad("bots.brain_read", cacheKey, async () => {
      const liveMap = await botRuntime.reconcileArchivedThreads(input.botId, servicePaseo, {
        mode: "throttled_background",
      });
      return botRuntime.readBrain(input, liveMap);
    });
  });
  server.handle(teamCollabBotsMarkReadRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    const res = await botRuntime.markRead(input, servicePaseo);
    invalidateRpcReadCache(PROFILE_AND_SNAPSHOT_CACHE_BUCKETS);
    botGraphServiceRef?.invalidateTopologyCache();
    return res;
  });
  server.handle(teamCollabBotsBrainSaveRpc, async (input) => {
    await initialSettingsReady;
    const res = await botRuntime.saveBrain(input);
    invalidateRpcReadCache(BOT_PROFILE_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsMemorySearchRpc, async (input) => {
    await initialSettingsReady;
    return botRuntime.searchMemory(input);
  });
  server.handle(teamCollabBotsMemoryDeleteRpc, async (input) => {
    await initialSettingsReady;
    const res = await botRuntime.deleteMemory(input);
    invalidateRpcReadCache(BRAIN_READ_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsAvatarUploadRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    const res = await botRuntime.uploadAvatar(input, servicePaseo);
    invalidateRpcReadCache(BOT_PROFILE_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsThreadCreateRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    const res = await botRuntime.createThread(input, servicePaseo);
    botTaskService.invalidateTaskCountsCache();
    invalidateRpcReadCache(PROFILE_AND_SNAPSHOT_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsSendRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    const res = await botRuntime.sendMessage(input, servicePaseo);
    botTaskService.invalidateTaskCountsCache();
    invalidateRpcReadCache(PROFILE_AND_SNAPSHOT_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabMcpRegistryListRpc, async () => {
    await initialSettingsReady;
    return botRuntime.listMcpRegistry();
  });
  server.handle(teamCollabMcpRegistryUpsertRpc, async (input) => {
    await initialSettingsReady;
    const res = await botRuntime.upsertMcpTemplate(input);
    invalidateRpcReadCache(BRAIN_READ_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabMcpRegistryRemoveRpc, async (input) => {
    await initialSettingsReady;
    const res = await botRuntime.removeMcpTemplate(input);
    invalidateRpcReadCache(BRAIN_READ_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabMcpRegistryTestRpc, async (input) => {
    await initialSettingsReady;
    return botRuntime.testMcpTemplate(input);
  });
  server.handle(teamCollabBotsSkillSaveRpc, async (input) => {
    await initialSettingsReady;
    const res = await botRuntime.savePrivateSkill(input);
    invalidateRpcReadCache(BOT_PROFILE_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsSkillDeleteRpc, async (input) => {
    await initialSettingsReady;
    const res = await botRuntime.deletePrivateSkill(input);
    invalidateRpcReadCache(BOT_PROFILE_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsSkillFileReadRpc, async (input) => {
    await initialSettingsReady;
    return botRuntime.readPrivateSkillFile(input);
  });
  server.handle(teamCollabBotsBuiltinSkillsStatusRpc, async (input) => {
    await initialSettingsReady;
    return botRuntime.getBuiltinSkillsStatus(input);
  });
  server.handle(teamCollabBotsBuiltinSkillsInstallRpc, async (input) => {
    await initialSettingsReady;
    const res = botRuntime.installBuiltinSkills(input);
    invalidateRpcReadCache(BOT_PROFILE_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsSkillFileSaveRpc, async (input) => {
    await initialSettingsReady;
    const res = await botRuntime.savePrivateSkillFile(input);
    invalidateRpcReadCache(BRAIN_READ_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsSkillFileDeleteRpc, async (input) => {
    await initialSettingsReady;
    const res = await botRuntime.deletePrivateSkillFile(input);
    invalidateRpcReadCache(BRAIN_READ_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsProfileGetRpc, async (input) => {
    await initialSettingsReady;
    return botRuntime.getProfile(input);
  });
  server.handle(teamCollabBotsProfileSaveRpc, async (input) => {
    await initialSettingsReady;
    const res = await botRuntime.saveProfile(input);
    botTaskService.invalidateTaskCountsCache();
    invalidateRpcReadCache(BOT_PROFILE_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsKnowledgeListRpc, async (input) => {
    await initialSettingsReady;
    return botRuntime.listKnowledge(input);
  });
  server.handle(teamCollabBotsKnowledgeReadRpc, async (input) => {
    await initialSettingsReady;
    return botRuntime.readKnowledge(input);
  });
  server.handle(teamCollabBotsKnowledgeSaveRpc, async (input) => {
    await initialSettingsReady;
    const res = await botRuntime.saveKnowledge(input);
    invalidateRpcReadCache(BRAIN_READ_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsKnowledgeDeleteRpc, async (input) => {
    await initialSettingsReady;
    const res = await botRuntime.deleteKnowledge(input);
    invalidateRpcReadCache(BRAIN_READ_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsKnowledgeMoveRpc, async (input) => {
    await initialSettingsReady;
    const res = await botRuntime.moveKnowledge(input);
    invalidateRpcReadCache(BRAIN_READ_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsMemoryFoldRpc, async (input) => {
    await initialSettingsReady;
    const res = await botRuntime.foldDailyMemories(input);
    invalidateRpcReadCache(BRAIN_READ_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsMemoryDreamRunRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    const bot = botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    if (!canMemberEditBot(bot, input.actorMemberId)) {
      throw new Error(`Permission denied: member cannot run dreaming for bot '${bot.id}'`);
    }
    const res = await botMemoryDreamer.runForBot(bot.id, {
      paseo: servicePaseo,
      source: "manual",
      bypassEnabled: true,
      bypassCooldown: input.bypassCooldown,
      ignoreFingerprint: input.ignoreFingerprint,
    });
    if (res.metrics.opsApplied > 0) {
      invalidateRpcReadCache(BRAIN_READ_CACHE_BUCKETS);
    }
    return res;
  });
  server.handle(teamCollabBotsMemoryDreamListRpc, async (input) => {
    await initialSettingsReady;
    const bot = botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    const roster = secretStore.getEffectiveRoster(cachedSettings.members);
    const actorKey = input.actorMemberId.trim().toLowerCase();
    const memberTeams = roster.find((m) => m.id.trim().toLowerCase() === actorKey)?.teams ?? [];
    if (!canMemberViewBot(bot, input.actorMemberId, memberTeams)) {
      throw new Error(`Permission denied: member cannot view dream proposals for bot '${bot.id}'`);
    }
    return {
      ok: true,
      botId: bot.id,
      proposals: botMemoryDreamer.listProposals(bot.id, input.limit),
    };
  });
  server.handle(teamCollabBotsMemoryDreamApplyRpc, async (input) => {
    await initialSettingsReady;
    const bot = botStore.getBot(input.botId);
    if (!bot) {
      throw new Error(`Bot '${input.botId}' not found`);
    }
    if (!canMemberEditBot(bot, input.actorMemberId)) {
      throw new Error(`Permission denied: member cannot apply dream proposal for bot '${bot.id}'`);
    }
    const res = botMemoryDreamer.applyProposal(bot.id, input.proposalId);
    if (res.opsApplied > 0) {
      invalidateRpcReadCache(BRAIN_READ_CACHE_BUCKETS);
    }
    return res;
  });
  server.handle(teamCollabBotsTriggerRunRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    const res = await botScheduler.triggerManualRun(input, servicePaseo);
    botTaskService.invalidateTaskCountsCache();
    invalidateRpcReadCache(PROFILE_AND_SNAPSHOT_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsScheduleToggleRpc, async (input) => {
    await initialSettingsReady;
    const res = botScheduler.toggleSchedule(input);
    botGraphService.invalidateTopologyCache();
    botTaskService.invalidateTaskCountsCache();
    invalidateRpcReadCache(PROFILE_AND_SNAPSHOT_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsScheduleRerunRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    const res = await botScheduler.rerunFailedSchedule(input, servicePaseo);
    botGraphService.invalidateTopologyCache();
    botTaskService.invalidateTaskCountsCache();
    invalidateRpcReadCache(PROFILE_AND_SNAPSHOT_CACHE_BUCKETS);
    return res;
  });
  const workspaceAgentCancelIdempotencyCache = new BoundedIdempotencyCache();
  server.handle(teamCollabWorkspacesAgentCancelRpc, async (input, ctx) => {
    await initialSettingsReady;
    // Security redline: use request-scoped ctx.paseo ONLY — never fall back to background server.paseo.
    const requestPaseo = ctx?.paseo ?? null;
    return executeWorkspaceAgentCancel(input, requestPaseo, {
      botStore,
      usageLedger,
      getSelfHostId: () => cachedHostId,
      idempotencyCache: workspaceAgentCancelIdempotencyCache,
      onCancelSuccess: () => {
        botGraphService.invalidateTopologyCache();
        botTaskService.invalidateTaskCountsCache();
        invalidateRpcReadCache(PROFILE_AND_SNAPSHOT_CACHE_BUCKETS);
      },
    });
  });
  server.handle(teamCollabBotsGuardrailResetRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    const res = await botScheduler.resetGuardrailPause(
      input.botId,
      input.actorMemberId,
      servicePaseo,
    );
    botTaskService.invalidateTaskCountsCache();
    invalidateRpcReadCache(PROFILE_AND_SNAPSHOT_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsWebhookTestRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    return botRuntime.testWebhookChannel(input);
  });
  server.handle(teamCollabBotsThreadUpdateRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    const res = await botRuntime.updateThread(input, servicePaseo);
    botTaskService.invalidateTaskCountsCache();
    invalidateRpcReadCache(PROFILE_AND_SNAPSHOT_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsThreadsBatchArchiveRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    const res = await botRuntime.batchArchiveThreads(input, servicePaseo);
    botTaskService.invalidateTaskCountsCache();
    invalidateRpcReadCache(PROFILE_AND_SNAPSHOT_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsEvolutionListPendingRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    reconcileInitialMemberPrimaryBotsIfReady();
    return botRuntime.listPendingEvolutionProposals(input);
  });
  server.handle(teamCollabBotsEvolutionBatchAcceptRpc, async (input) => {
    await initialSettingsReady;
    const res = await botRuntime.batchAcceptEvolutionProposals(input);
    invalidateRpcReadCache(BOT_PROFILE_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsEvolutionBatchDecideRpc, async (input) => {
    await initialSettingsReady;
    const res = await botRuntime.batchDecideEvolutionProposals(input);
    invalidateRpcReadCache(BOT_PROFILE_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsEvolutionListHistoryRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    reconcileInitialMemberPrimaryBotsIfReady();
    return botRuntime.listEvolutionHistory(input);
  });
  server.handle(teamCollabBotsEvolutionRollbackRpc, async (input) => {
    await initialSettingsReady;
    const res = await botRuntime.rollbackEvolutionProposal(input);
    invalidateRpcReadCache(BOT_PROFILE_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsEvolutionResolveRpc, async (input) => {
    await initialSettingsReady;
    const res = await botRuntime.resolveEvolutionProposal(input);
    invalidateRpcReadCache(BOT_PROFILE_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsHubBlueprintPreviewRpc, async (input) => {
    await initialSettingsReady;
    return botRuntime.previewHubBlueprint(input);
  });
  server.handle(teamCollabBotsHubBlueprintApplyRpc, async (input) => {
    await initialSettingsReady;
    const res = await botRuntime.applyHubBlueprint(input);
    invalidateRpcReadCache(BOT_PROFILE_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsHubDetachRpc, async (input) => {
    await initialSettingsReady;
    const res = await botRuntime.detachHubBinding(input);
    giteaUdsServer.invalidateScopedSessionsForBot(input.botId);
    invalidateRpcReadCache(BOT_PROFILE_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsHubPromoteSkillRpc, async (input) => {
    await initialSettingsReady;
    return botRuntime.promoteHubSkill(input);
  });
  server.handle(teamCollabTextOptimizeRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    return botTextOptimizer.optimize(input, servicePaseo);
  });
  server.handle(teamCollabAgentBotsGetRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    return botDelegation.getAgentBots(input, servicePaseo);
  });
  server.handle(teamCollabAgentBotsSetRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    const res = await botDelegation.setAgentBots(input, servicePaseo);
    invalidateRpcReadCache(BOT_AND_SNAPSHOT_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsTasksListRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    return botTaskService.listTasksForMember({ ...input, paseo: servicePaseo });
  });
  server.handle(teamCollabBotsTaskGetRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    return botTaskService.getTaskForMember({ ...input, paseo: servicePaseo });
  });
  server.handle(teamCollabBotsTaskCreateRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    const res = await botTaskService.createTaskForMember({ ...input, paseo: servicePaseo });
    botTaskService.invalidateTaskCountsCache();
    invalidateRpcReadCache(BOT_AND_SNAPSHOT_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsTaskUpdateRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    const res = await botTaskService.updateTaskForMember({ ...input, paseo: servicePaseo });
    botTaskService.invalidateTaskCountsCache();
    invalidateRpcReadCache(BOT_AND_SNAPSHOT_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsTaskLinkRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    const res = await botTaskService.linkTaskForMember({ ...input, paseo: servicePaseo });
    botTaskService.invalidateTaskCountsCache();
    invalidateRpcReadCache(BOT_AND_SNAPSHOT_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsTaskDispatchRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    const res = await botTaskService.dispatchTaskToBot({ ...input, paseo: servicePaseo });
    botTaskService.invalidateTaskCountsCache();
    invalidateRpcReadCache(BOT_AND_SNAPSHOT_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsThreadReplyAndDispatchRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await Promise.allSettled([initialSettingsReady, initialBotsSettingsReady]);
    await resolveHostIdentity(servicePaseo);
    return commandCenterWrites.threadReplyAndDispatch(input, servicePaseo);
  });
  server.handle(teamCollabBotsTaskActionRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await Promise.allSettled([initialSettingsReady, initialBotsSettingsReady]);
    await resolveHostIdentity(servicePaseo);
    return commandCenterWrites.taskAction(input, servicePaseo);
  });
  server.handle(teamCollabBotsDirectDelegateRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await Promise.allSettled([initialSettingsReady, initialBotsSettingsReady]);
    await resolveHostIdentity(servicePaseo);
    return commandCenterWrites.directDelegate(input, servicePaseo);
  });
  server.handle(teamCollabBotsTaskDecisionsListRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    return decisionProxyService.listTaskDecisionsForMember(input);
  });
  server.handle(teamCollabBotsDecisionConfirmRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    const res = await decisionProxyService.confirmDecision(input);
    botTaskService.invalidateTaskCountsCache();
    invalidateRpcReadCache(BOT_AND_SNAPSHOT_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsDecisionOverrideRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    const res = await decisionProxyService.overrideDecision(input, servicePaseo);
    botTaskService.invalidateTaskCountsCache();
    invalidateRpcReadCache(BOT_AND_SNAPSHOT_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsProgressReportReadRpc, async (input) => {
    await initialSettingsReady;
    return readBotProgressReport({
      botStore,
      botId: input.botId,
      actorMemberId: input.actorMemberId ?? null,
      fileName: input.fileName,
      getRosterMembers: () => secretStore.getEffectiveRoster(cachedSettings.members),
    });
  });
  server.handle(teamCollabBotsDelegationFetchRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    return botDelegation.fetchDelegationForMember(input);
  });
  server.handle(teamCollabBotsDelegationCancelRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    const res = botDelegation.cancelDelegationForMember(input, servicePaseo);
    botTaskService.invalidateTaskCountsCache();
    invalidateRpcReadCache(BOT_AND_SNAPSHOT_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsDelegationNudgeRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    const res = await botDelegation.nudgeDelegationForMember(input, servicePaseo);
    invalidateRpcReadCache(BOT_AND_SNAPSHOT_CACHE_BUCKETS);
    return res;
  });
  server.handle(teamCollabBotsDelegationFooterStateRpc, async (_input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    return botDelegation.getDelegationFooterState();
  });
  server.handle(teamCollabBotsDelegationFooterEventsSubscription, (_input, { push, signal }) => {
    botDelegation.subscribeDelegationFooterState(push, signal);
  });
  server.handle(teamCollabBotsTasksEventsSubscription, (input, { push, signal }) => {
    botTaskService.addSubscriber(push, signal, input?.botId);
  });
  server.handle(teamCollabBotsTopologyRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await Promise.allSettled([initialSettingsReady, initialBotsSettingsReady]);
    await resolveHostIdentity(servicePaseo);
    return botGraphService.getTopology({
      actorMemberId: input.actorMemberId ?? null,
      viewerHostId: input.viewerHostId ?? null,
      includeHistory30d: input.includeHistory30d,
      mode: input.mode,
      includeHidden: input.includeHidden,
      focusRootTaskId: input.focusRootTaskId ?? null,
      focusRootTaskIds: input.focusRootTaskIds,
      paseo: servicePaseo,
    });
  });
  server.handle(teamCollabBotsTaskFlowRpc, async (input, { paseo }) => {
    capturePaseo(paseo);
    const servicePaseo = resolveServicePaseo(paseo);
    await initialSettingsReady;
    await resolveHostIdentity(servicePaseo);
    return botGraphService.getTaskFlow({
      actorMemberId: input.actorMemberId ?? null,
      rootTaskId: input.rootTaskId,
      rootTaskIds: input.rootTaskIds,
      paseo: servicePaseo,
    });
  });

  const PERMISSION_WAITING_THRESHOLD_MS = 180_000;
  const pendingPermissionMetaByRequestId = new Map<
    string,
    {
      agentId: string;
      requestedAtMs: number;
      workspaceId: string | null;
      ownerId: string | null;
      ownerName: string | null;
      toolName: string;
      command: string | null;
      filePath: string | null;
      projectName: string | null;
      workspaceName: string | null;
      workspaceDir: string | null;
      summaryText: string;
      waitingEventEmitted: boolean;
      actionLabelsById: Map<string, string>;
    }
  >();

  const clearPendingPermissionsForAgent = (agentId: string) => {
    for (const [reqId, entry] of Array.from(pendingPermissionMetaByRequestId.entries())) {
      if (entry.agentId === agentId) {
        pendingPermissionMetaByRequestId.delete(reqId);
      }
    }
  };

  const checkPendingPermissionWaiting = async (
    paseo: PluginHookContext["paseo"] | null,
    nowMs: number = Date.now(),
  ) => {
    if (!paseo || !botScheduler) return;
    for (const entry of pendingPermissionMetaByRequestId.values()) {
      if (entry.waitingEventEmitted) continue;
      if (nowMs - entry.requestedAtMs < PERMISSION_WAITING_THRESHOLD_MS) continue;
      entry.waitingEventEmitted = true;
      await botScheduler
        .handlePluginEvent(
          {
            kind: "permission.waiting",
            hostId: cachedHostId ?? "local",
            projectKey: entry.projectName ?? entry.workspaceId ?? entry.workspaceDir,
            projectName: entry.projectName,
            workspaceId: entry.workspaceId,
            workspaceName: entry.workspaceName,
            workspaceDir: entry.workspaceDir,
            agentId: entry.agentId,
            memberId: entry.ownerId,
            summary: entry.summaryText,
            isBotOrigin: false,
          },
          paseo,
          nowMs,
        )
        .catch(() => {});
    }
  };

  // Lifecycle Hooks
  const removeWorkspaceCreateBefore = server.addHook(
    "workspace.create.before",
    async (payload, ctx) => {
      capturePaseo(ctx?.paseo);
      const reqRec = payload.request as { labels?: unknown; metadata?: unknown };
      const reqSource = payload.request.source as { path?: string; cwd?: string } | undefined;
      const reqAgentCwd = (payload.request.agent as { cwd?: string; labels?: unknown } | undefined)
        ?.cwd;
      const candidateDir = reqSource?.path ?? reqSource?.cwd ?? reqAgentCwd;
      if (
        isManagedBotMetadata(payload.request.metadata) ||
        isManagedBotMetadata(payload.request.agent?.metadata) ||
        isManagedBotDirectory(candidateDir) ||
        isInternalOptimizerAgentRecord({
          labels:
            reqRec.labels ?? (payload.request.agent as { labels?: unknown } | undefined)?.labels,
          metadata: payload.request.metadata ?? payload.request.agent?.metadata,
          cwd: candidateDir,
        }) ||
        isInternalDecisionProxyAgentRecord({
          labels:
            reqRec.labels ?? (payload.request.agent as { labels?: unknown } | undefined)?.labels,
          metadata: payload.request.metadata ?? payload.request.agent?.metadata,
          cwd: candidateDir,
        })
      ) {
        return;
      }
      const guardResult = await attributionGuard.handleWorkspaceCreateBefore(payload, ctx);
      const effectiveRequest = guardResult ?? payload.request;
      const namingResult = namingManager.handleWorkspaceCreateBefore(
        { request: effectiveRequest },
        ctx,
      );
      return namingResult ?? guardResult;
    },
  );
  const removeWorkspaceCreateAfter = server.addHook(
    "workspace.create.after",
    async (payload, ctx) => {
      capturePaseo(ctx?.paseo);
      hostSnapshotService.invalidateWorkspaces();
      const wsObj = payload.workspace as
        | {
            background?: boolean | null;
            labels?: unknown;
            metadata?: unknown;
            workspaceDirectory?: string | null;
            projectRootPath?: string | null;
            cwd?: string | null;
          }
        | undefined;
      if (isInternalBotWorkspaceRecord(wsObj)) {
        return;
      }
      await attributionGuard.handleWorkspaceCreateAfter(payload, ctx);
      namingManager.handleWorkspaceCreateAfter(payload, ctx);
      invalidateSnapshotCache();
    },
  );
  const removeWorkspaceArchiveAfter = server.addHook(
    "workspace.archive.after",
    async (payload, ctx) => {
      if (payload.workspace?.id) {
        namingManager.handleWorkspaceArchiveAfter(payload.workspace.id);
      }
      await attributionGuard.handleWorkspaceArchiveAfter(payload, ctx);
      try {
        const ws = payload.workspace;
        const owner = parseWorkspaceOwnerMetadata(ws?.metadata);
        if (owner?.kind === "member") {
          giteaUdsServer.invalidateScopedSessionsForMember(owner.id);
        }
        if (ws?.id) {
          usageLedger.recordAuditEvent({
            category: "workspace_lifecycle",
            action: "workspace.archive",
            riskLevel: "medium",
            actorSource: "system",
            targetOwnerId: owner?.id ?? null,
            targetOwnerName: owner?.name ?? null,
            workspaceId: ws.id,
            summary: `Archived workspace ${ws.name || ws.id}${owner ? ` (owner @${owner.id})` : ""}`,
          });
        }
      } catch {
        // Ignore audit persistence failure
      }
      invalidateSnapshotCache();
    },
  );
  const removeWorktreeCreateAfter = server.addHook(
    "worktree.create.after",
    async (payload, ctx) => {
      await attributionGuard.handleWorktreeCreateAfter(payload, ctx);
      invalidateSnapshotCache();
    },
  );
  const MANAGED_BOT_CHILD_CACHE_MAX = 500;
  const managedBotChildAgentToBotId = new Map<string, string>();
  const providerModeCapsReader = createProviderModeCapabilitiesReader();

  const rememberManagedBotChild = (agentId: string | null | undefined, botId: string) => {
    const cleanAgent = agentId?.trim();
    const cleanBot = botId.trim();
    if (!cleanAgent || !cleanBot) return;
    if (managedBotChildAgentToBotId.has(cleanAgent)) {
      managedBotChildAgentToBotId.delete(cleanAgent);
    } else if (managedBotChildAgentToBotId.size >= MANAGED_BOT_CHILD_CACHE_MAX) {
      const oldest = managedBotChildAgentToBotId.keys().next().value;
      if (oldest) {
        managedBotChildAgentToBotId.delete(oldest);
      }
    }
    managedBotChildAgentToBotId.set(cleanAgent, cleanBot);
  };

  const isAllowInteractiveOverride = (
    labels: unknown,
    metadata: Record<string, unknown> | null | undefined,
  ): boolean => {
    const isTruthy = (val: unknown): boolean =>
      val === true || val === "true" || val === "1" || val === 1;
    if (metadata && isTruthy(metadata[TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY])) {
      return true;
    }
    if (labels && typeof labels === "object") {
      const rec = labels as Record<string, unknown>;
      if (
        isTruthy(rec[TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY]) ||
        isTruthy(rec[`"${TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY}"`])
      ) {
        return true;
      }
    }
    return false;
  };

  const isReadonlyDispatchRequest = (
    labels: unknown,
    metadata: Record<string, unknown> | null | undefined,
  ): boolean => {
    if (parseAgentRoutingMetadata(metadata)?.readonly === true) {
      return true;
    }
    if (metadata?.[TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY] === "true") {
      return true;
    }
    if (labels && typeof labels === "object") {
      const rec = labels as Record<string, unknown>;
      if (
        rec[TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY] === "true" ||
        rec[`"${TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY}"`] === "true"
      ) {
        return true;
      }
    }
    return false;
  };

  const resolveSpawningManagedBot = (
    reqRec: Record<string, unknown>,
    metadata: Record<string, unknown> | null | undefined,
    paseo: PluginHookContext["paseo"] | null | undefined,
  ) => {
    const labels =
      reqRec.labels && typeof reqRec.labels === "object"
        ? (reqRec.labels as Record<string, unknown>)
        : null;
    const directCandidates: string[] = [];
    for (const rawId of [
      reqRec.parentAgentId,
      reqRec.callerAgentId,
      labels?.["paseo.parent-agent-id"],
      labels?.['"paseo.parent-agent-id"'],
    ]) {
      if (typeof rawId === "string" && rawId.trim() && !directCandidates.includes(rawId.trim())) {
        directCandidates.push(rawId.trim());
      }
    }

    const resolveDirectBotId = (agentId: string): string | null => {
      const thr = botMemoryStore.getThreadByAgentId(agentId);
      if (thr?.botId) {
        return thr.botId;
      }
      const primaryMatch = botStore.listBots().find((b) => b.primaryAgentId === agentId);
      return primaryMatch?.id ?? null;
    };

    // Signal A: direct parent is a managed bot thread / primary agent
    for (const cand of directCandidates) {
      const botId = resolveDirectBotId(cand);
      if (botId) {
        const bot = botStore.getBot(botId);
        if (bot) return bot;
      }
    }

    // Signal B: multi-hop <= 4 via bot_dispatches, managedBotChildAgentToBotId, or live parent chain
    const queue: Array<{ agentId: string; depth: number }> = directCandidates.map((agentId) => ({
      agentId,
      depth: 0,
    }));
    const visited = new Set<string>(directCandidates);
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current.depth >= 4) continue;
      const directBotId = resolveDirectBotId(current.agentId);
      if (directBotId) {
        const bot = botStore.getBot(directBotId);
        if (bot) return bot;
      }
      const cachedBotId = managedBotChildAgentToBotId.get(current.agentId);
      if (cachedBotId) {
        const bot = botStore.getBot(cachedBotId);
        if (bot) return bot;
      }
      const dispatch = botMemoryStore
        .listLatestDispatchesByTargetAgentIds([current.agentId])
        .get(current.agentId);
      if (dispatch?.sourceBotId) {
        const bot = botStore.getBot(dispatch.sourceBotId);
        if (bot) return bot;
      }
      try {
        const snapCurrent = paseo?.agents?.ref?.(current.agentId)?.current?.() as
          | { parentAgentId?: unknown }
          | null
          | undefined;
        const snapParent = snapCurrent?.parentAgentId;
        const nextParent = typeof snapParent === "string" ? snapParent.trim() : "";
        if (nextParent && !visited.has(nextParent)) {
          visited.add(nextParent);
          queue.push({ agentId: nextParent, depth: current.depth + 1 });
        }
      } catch {
        // Ignore unavailable agent handle
      }
    }

    // Signal C: explicit bot-origin dispatch metadata (never workspace ownership/history metadata)
    const metaBotId = metadata?.[TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY];
    if (typeof metaBotId === "string" && metaBotId.trim()) {
      return botStore.getBot(metaBotId.trim()) ?? null;
    }
    return null;
  };

  const removeAgentCreateBefore = server.addHook("agent.create.before", async (payload, ctx) => {
    capturePaseo(ctx?.paseo);
    const servicePaseo = resolveServicePaseo(ctx?.paseo) ?? ctx?.paseo;
    const reqRec = payload.request as Record<string, unknown>;
    if (
      reqRec.internal === true ||
      isInternalOptimizerAgentRecord({
        labels: reqRec.labels,
        metadata: payload.request.metadata,
      }) ||
      isInternalDecisionProxyAgentRecord({
        labels: reqRec.labels,
        metadata: payload.request.metadata,
      }) ||
      isManagedBotMetadata(payload.request.metadata) ||
      namingManager.isInternalAgent({
        id: typeof reqRec.agentId === "string" ? reqRec.agentId : null,
        labels:
          reqRec.labels && typeof reqRec.labels === "object"
            ? (reqRec.labels as Record<string, unknown>)
            : null,
        metadata: payload.request.metadata,
      })
    ) {
      if (typeof reqRec.agentId === "string" && reqRec.agentId.trim()) {
        namingManager.registerInternalAgent(reqRec.agentId);
      }
      return;
    }

    // Unattended child modeId guardrail runs BEFORE background early return.
    let effectiveConfig = payload.request.config;
    let configCoerced = false;
    let guardMetaPatch: Record<string, string> | null = null;
    const spawningBot = resolveSpawningManagedBot(
      reqRec,
      payload.request.metadata as Record<string, unknown> | null | undefined,
      servicePaseo,
    );
    if (spawningBot) {
      const configRec = (payload.request.config ?? {}) as unknown as Record<string, unknown>;
      const rawConfigProvider =
        typeof configRec.provider === "string" ? configRec.provider.trim() : "";
      const providerSpec = rawConfigProvider || spawningBot.provider?.trim() || "";
      const requestedModeId = typeof configRec.modeId === "string" ? configRec.modeId : null;
      const alreadyGuarded = Boolean(
        payload.request.metadata &&
        typeof payload.request.metadata === "object" &&
        (payload.request.metadata as Record<string, unknown>)[TEAM_COLLAB_MODE_GUARD_META_KEY],
      );
      if (!alreadyGuarded) {
        const capabilities = await providerModeCapsReader.get(servicePaseo, providerSpec);
        const guardEval = evaluateUnattendedChildModeGuard({
          writePolicy: spawningBot.guardrails.writePolicy,
          guardAction: spawningBot.guardrails.unattendedChildModeGuard ?? "coerce",
          requestedModeId,
          capabilities,
          allowInteractiveOverride: isAllowInteractiveOverride(
            reqRec.labels,
            payload.request.metadata as Record<string, unknown> | null | undefined,
          ),
          readonly: isReadonlyDispatchRequest(
            reqRec.labels,
            payload.request.metadata as Record<string, unknown> | null | undefined,
          ),
        });
        if (guardEval.outcome === "block") {
          try {
            usageLedger.recordAuditEvent({
              category: "policy_guard",
              action: "bot.child_mode_guard.blocked",
              riskLevel: "medium",
              actorSource: "policy_guard",
              actorId: `bot:${spawningBot.id}`,
              workspaceId: payload.request.workspaceId ?? null,
              summary: `Blocked interactive mode '${guardEval.requestedModeId ?? "default"}' for bot '${spawningBot.id}' child (${guardEval.reason})`,
            });
          } catch {
            // Ignore audit persistence failure
          }
          throw new Error(
            `Blocked interactive mode '${guardEval.requestedModeId ?? "default"}' for unattended child spawned by bot '${spawningBot.id}' (${guardEval.reason}). Supported unattended candidates: ${guardEval.candidates.join(", ") || "none"}. Set labels["${TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY}"]="true" only when human confirmation is required.`,
          );
        }
        if (guardEval.outcome === "coerce" && guardEval.effectiveModeId) {
          effectiveConfig = {
            ...payload.request.config,
            modeId: guardEval.effectiveModeId,
          };
          configCoerced = true;
          guardMetaPatch = {
            [TEAM_COLLAB_MODE_GUARD_META_KEY]: JSON.stringify({
              action: "coerced",
              from: guardEval.requestedModeId ?? "default",
              to: guardEval.effectiveModeId,
              botId: spawningBot.id,
            }),
          };
          try {
            usageLedger.recordAuditEvent({
              category: "policy_guard",
              action: "bot.child_mode_guard.coerced",
              riskLevel: "medium",
              actorSource: "policy_guard",
              actorId: `bot:${spawningBot.id}`,
              workspaceId: payload.request.workspaceId ?? null,
              summary: `Coerced child mode '${guardEval.requestedModeId ?? "default"}' -> '${guardEval.effectiveModeId}' for bot '${spawningBot.id}'`,
            });
          } catch {
            // Ignore audit persistence failure
          }
        } else if (guardEval.outcome === "warn") {
          console.warn(
            `[TeamCollab] Unattended child mode warning for bot '${spawningBot.id}': mode='${guardEval.requestedModeId ?? "default"}' (${guardEval.reason})`,
          );
          guardMetaPatch = {
            [TEAM_COLLAB_MODE_GUARD_META_KEY]: JSON.stringify({
              action: "warned",
              modeId: guardEval.requestedModeId ?? "default",
              botId: spawningBot.id,
            }),
          };
          try {
            usageLedger.recordAuditEvent({
              category: "policy_guard",
              action: "bot.child_mode_guard.warned",
              riskLevel: "medium",
              actorSource: "policy_guard",
              actorId: `bot:${spawningBot.id}`,
              workspaceId: payload.request.workspaceId ?? null,
              summary: `Warned on interactive child mode '${guardEval.requestedModeId ?? "default"}' for bot '${spawningBot.id}' (${guardEval.reason})`,
            });
          } catch {
            // Ignore audit persistence failure
          }
        }
      }
    }

    const bridgedTaskId = pickTaskIdFromMetaAndLabels(payload.request.metadata, reqRec.labels);
    const rawMetaTaskId =
      payload.request.metadata && typeof payload.request.metadata === "object"
        ? (payload.request.metadata as Record<string, unknown>)[TEAM_COLLAB_TASK_ID_META_KEY]
        : undefined;
    const needsTaskIdBridge = Boolean(bridgedTaskId && rawMetaTaskId !== bridgedTaskId);
    const mergedExtraMeta: Record<string, string> | null =
      needsTaskIdBridge || guardMetaPatch
        ? {
            ...guardMetaPatch,
            ...(needsTaskIdBridge && bridgedTaskId
              ? { [TEAM_COLLAB_TASK_ID_META_KEY]: bridgedTaskId }
              : {}),
          }
        : null;

    if (reqRec.background === true) {
      if (configCoerced || mergedExtraMeta) {
        return {
          config: effectiveConfig,
          ...(payload.request.env ? { env: payload.request.env } : {}),
          ...(mergedExtraMeta
            ? {
                metadata: {
                  ...payload.request.metadata,
                  ...mergedExtraMeta,
                },
              }
            : {}),
        };
      }
      return;
    }

    const payloadForGuards = configCoerced
      ? {
          ...payload,
          request: {
            ...payload.request,
            config: effectiveConfig,
          },
        }
      : payload;
    const guardResult = await attributionGuard.handleAgentCreateBefore(payloadForGuards, ctx);
    const effectiveRequest = guardResult
      ? {
          ...guardResult,
          workspaceId: guardResult.workspaceId ?? payload.request.workspaceId,
        }
      : payloadForGuards.request;
    const namingResult = namingManager.handleAgentCreateBefore({ request: effectiveRequest }, ctx);
    const afterNamingRequest = namingResult
      ? {
          ...effectiveRequest,
          ...namingResult,
          metadata: namingResult.metadata ?? effectiveRequest.metadata,
        }
      : effectiveRequest;
    const delegationResult = await botDelegation.handleAgentCreateBefore(
      { request: afterNamingRequest },
      { ...ctx, paseo: servicePaseo },
    );
    const baseResult = delegationResult ?? namingResult ?? guardResult;
    if (baseResult) {
      if (configCoerced || mergedExtraMeta) {
        return {
          ...baseResult,
          ...(configCoerced ? { config: baseResult.config ?? effectiveConfig } : {}),
          ...(mergedExtraMeta
            ? {
                metadata: {
                  ...payload.request.metadata,
                  ...baseResult.metadata,
                  ...mergedExtraMeta,
                },
              }
            : {}),
        };
      }
      return baseResult;
    }
    if (configCoerced || mergedExtraMeta) {
      return {
        config: effectiveConfig,
        ...(payload.request.env ? { env: payload.request.env } : {}),
        ...(mergedExtraMeta
          ? {
              metadata: {
                ...payload.request.metadata,
                ...mergedExtraMeta,
              },
            }
          : {}),
      };
    }
    return undefined;
  });
  const removeAgentCreateAfter = server.addHook("agent.create.after", async (payload, ctx) => {
    capturePaseo(ctx?.paseo);
    const servicePaseo = resolveServicePaseo(ctx?.paseo) ?? ctx?.paseo;
    if (!payload.agent) return;
    const rawLabels = (payload.agent as { labels?: Record<string, unknown> }).labels;
    const hasParentAgentId = Boolean(
      payload.agent.parentAgentId?.trim() ||
      (typeof rawLabels?.["paseo.parent-agent-id"] === "string" &&
        rawLabels["paseo.parent-agent-id"].trim()),
    );
    if (
      isInternalOptimizerAgentRecord(payload.agent) ||
      isInternalDecisionProxyAgentRecord(payload.agent) ||
      namingManager.isInternalAgent(payload.agent) ||
      (isManagedBotMetadata(payload.agent.metadata) && !hasParentAgentId)
    ) {
      return;
    }
    let capturedTask = false;
    try {
      const captureRes = await botTaskService.handleNativeCreateAgentAfter(
        payload.agent as unknown as {
          id: string;
          title?: string | null;
          workspaceId?: string | null;
          parentAgentId?: string | null;
          background?: boolean | null;
          metadata?: Record<string, unknown> | null;
          labels?: Record<string, unknown> | null;
        },
        servicePaseo,
      );
      if (captureRes.captured && captureRes.taskId) {
        capturedTask = true;
        const capturedTaskRow = botMemoryStore.getTask(captureRes.taskId);
        if (capturedTaskRow?.ownerBotId) {
          rememberManagedBotChild(payload.agent.id, capturedTaskRow.ownerBotId);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[TeamCollab] agent.create.after task capture failed (${payload.agent.id}): ${msg}`,
      );
    }
    const postSpawningBot = resolveSpawningManagedBot(
      payload.agent as unknown as Record<string, unknown>,
      payload.agent.metadata as Record<string, unknown> | null | undefined,
      servicePaseo,
    );
    if (postSpawningBot) {
      rememberManagedBotChild(payload.agent.id, postSpawningBot.id);
      const agentRec = payload.agent as unknown as {
        currentModeId?: unknown;
        runtimeInfo?: { modeId?: unknown };
      };
      let postModeId: string | null = null;
      if (typeof agentRec.currentModeId === "string") {
        postModeId = agentRec.currentModeId;
      } else if (typeof agentRec.runtimeInfo?.modeId === "string") {
        postModeId = agentRec.runtimeInfo.modeId;
      }
      const postRank = getBotModePermissivenessRank(postModeId);
      const hasGuardMeta = Boolean(payload.agent.metadata?.[TEAM_COLLAB_MODE_GUARD_META_KEY]);
      const isPreservedReadonly =
        isReadonlyDispatchRequest(rawLabels, payload.agent.metadata) &&
        Boolean(postModeId && isReadonlyModeId(postModeId));
      if (
        (postSpawningBot.guardrails.unattendedChildModeGuard ?? "coerce") !== "off" &&
        postSpawningBot.guardrails.writePolicy !== "confirm" &&
        (postRank === 0 || postRank === 1) &&
        !hasGuardMeta &&
        !isAllowInteractiveOverride(rawLabels, payload.agent.metadata) &&
        !isPreservedReadonly
      ) {
        console.warn(
          `[TeamCollab] Unattended child agent '${payload.agent.id}' spawned by bot '${postSpawningBot.id}' started in interactive mode '${postModeId}' (agent.create.before may have been bypassed).`,
        );
      }
    }
    const isTaskLinkedCreate =
      capturedTask ||
      isAgentTaskAssociated(
        payload.agent as {
          id?: string | null;
          metadata?: Record<string, unknown> | null;
          labels?: Record<string, unknown> | null;
        },
      );
    const isManagedCreate = isManagedBotMetadata(payload.agent.metadata);
    if (payload.agent.background || isManagedCreate) {
      hostSnapshotService.invalidateAgents();
      invalidateAgentLifecycleCaches(isManagedCreate, isTaskLinkedCreate);
      return;
    }
    triageMonitor.markAgentLive(payload.agent.id);
    hostSnapshotService.invalidateAgents();
    invalidateAgentLifecycleCaches(isManagedCreate, isTaskLinkedCreate);
    await attributionGuard.handleAgentCreateAfter(payload, ctx);
    namingManager.handleAgentCreateAfter(payload, { ...ctx, paseo: servicePaseo });
  });
  const removeAgentOpenBefore = server.addHook("agent.open.before", async (payload, ctx) => {
    capturePaseo(ctx?.paseo);
    const servicePaseo = resolveServicePaseo(ctx?.paseo) ?? ctx?.paseo;
    const serviceCtx = { ...ctx, paseo: servicePaseo };
    if (
      isInternalOptimizerAgentRecord(payload.request) ||
      isInternalDecisionProxyAgentRecord(payload.request)
    ) {
      return;
    }
    if (isManagedBotMetadata(payload.request?.metadata)) {
      const runtimeResult = await botRuntime.handleAgentOpenBefore(payload, serviceCtx);
      const delegationResult = await botDelegation.handleManagedBotOpenBefore(
        payload,
        runtimeResult,
        serviceCtx,
      );
      return delegationResult ?? runtimeResult;
    }
    if (payload.request?.background || namingManager.isInternalAgent(payload.request)) {
      return;
    }
    if (payload.request?.agentId) {
      triageMonitor.markAgentLive(payload.request.agentId);
    }
    const guardResult = await attributionGuard.handleAgentOpenBefore(payload, ctx);
    const mergedOpenRequest = guardResult
      ? {
          ...payload.request,
          ...guardResult,
          metadata: guardResult.metadata ?? payload.request.metadata,
        }
      : payload.request;
    const delegationResult = await botDelegation.handleAgentOpenBefore(
      { request: mergedOpenRequest },
      serviceCtx,
    );
    const postDelegationRequest = delegationResult
      ? {
          ...mergedOpenRequest,
          ...delegationResult,
          env: delegationResult.env ?? mergedOpenRequest.env,
          tools: delegationResult.tools ?? mergedOpenRequest.tools,
          appendSystemPrompt:
            delegationResult.appendSystemPrompt ?? mergedOpenRequest.appendSystemPrompt,
          metadata: delegationResult.metadata ?? mergedOpenRequest.metadata,
        }
      : mergedOpenRequest;
    const dispatchGuardResult = applyDispatchOpenBeforeGuard({
      request: postDelegationRequest,
      modelRouter,
      usageLedger,
    });
    return (dispatchGuardResult as typeof delegationResult) ?? delegationResult ?? guardResult;
  });
  const removeAgentPermissionBefore = server.addHook(
    "agent.permission.before",
    async (payload, ctx) => {
      capturePaseo(ctx?.paseo);
      if (payload.agent?.id) {
        routingFailover.markProgress(payload.agent.id);
        hostSnapshotService.invalidateAgents();
      }
      const isManagedBot =
        isManagedBotMetadata(payload.agent?.metadata) || isManagedBotDirectory(payload.agent?.cwd);
      if (isManagedBot && payload.agent?.id) {
        botDelegation.handleBotPermissionRequested(payload.agent.id);
        botTaskService.notifyGraphSync({ eventKind: "sync" });
        const permSummary = payload.request
          ? buildTriagePermissionSummary(payload.request as PermissionRequestLike)
          : null;
        const permDetail = permSummary
          ? `Permission '${permSummary.name}' requested (${permSummary.command ?? permSummary.filePath ?? permSummary.title ?? permSummary.name})`
          : null;
        void botRuntime
          .handleScheduledRunPermissionRequested(payload.agent.id, permDetail)
          .catch(() => {});
      } else if (payload.agent?.id && isAgentTaskAssociated(payload.agent)) {
        botTaskService.notifyGraphSync({ eventKind: "sync" });
      }
      if (
        !isManagedBot &&
        (payload.agent?.background ||
          isInternalOptimizerAgentRecord(payload.agent) ||
          isInternalDecisionProxyAgentRecord(payload.agent) ||
          namingManager.isInternalAgent(payload.agent))
      ) {
        return;
      }
      if (isManagedBot) {
        botTaskService.invalidateTaskCountsCache();
        invalidateRpcReadCache(BRAIN_READ_CACHE_BUCKETS);
        const effectivePaseo = resolveServicePaseo(ctx?.paseo) ?? ctx.paseo;
        const guardDecision = await attributionGuard.handleAgentPermissionBefore(
          payload,
          { ...ctx, paseo: effectivePaseo },
          { blockingDecision: supportsBlockingPermissionHook },
        );
        if (payload.request?.id) {
          blockedPermissionRequestIds.delete(payload.request.id);
        }
        if (supportsBlockingPermissionHook && guardDecision) {
          return guardDecision as unknown as void;
        }
        return;
      }
      if (payload.agent?.id) {
        triageMonitor.markAgentLive(payload.agent.id);
        const isTaskLinkedPerm = isAgentTaskAssociated(
          payload.agent as {
            id?: string | null;
            metadata?: Record<string, unknown> | null;
            labels?: Record<string, unknown> | null;
          },
        );
        if (isTaskLinkedPerm) {
          botTaskService.invalidateTaskCountsCache();
        }
        invalidateRpcReadCache(BOT_AND_SNAPSHOT_CACHE_BUCKETS);
      }
      if (payload.request?.id && payload.agent?.id) {
        const summary = buildTriagePermissionSummary(payload.request as PermissionRequestLike);
        const actionLabelsById = new Map<string, string>();
        for (const act of summary.actions) {
          actionLabelsById.set(act.id, act.label);
        }
        const immediateOwner = parseWorkspaceOwnerMetadata(payload.agent.metadata);
        if (pendingPermissionMetaByRequestId.size >= 500) {
          const oldestKey = pendingPermissionMetaByRequestId.keys().next().value;
          if (oldestKey !== undefined) {
            pendingPermissionMetaByRequestId.delete(oldestKey);
          }
        }
        const cachedWsMeta = payload.agent.workspaceId
          ? workspaceSoundMetaCache.get(payload.agent.workspaceId)
          : undefined;
        const summaryTarget = summary.command ?? summary.filePath ?? summary.title ?? summary.name;
        pendingPermissionMetaByRequestId.set(payload.request.id, {
          agentId: payload.agent.id,
          requestedAtMs: Date.now(),
          workspaceId: payload.agent.workspaceId ?? null,
          ownerId: immediateOwner?.id ?? null,
          ownerName: immediateOwner?.name ?? null,
          toolName: summary.name,
          command: summary.command,
          filePath: summary.filePath,
          projectName: cachedWsMeta?.projectName ?? null,
          workspaceName: cachedWsMeta?.workspaceName ?? payload.agent.title ?? null,
          workspaceDir: cachedWsMeta?.workspaceDir ?? payload.agent.cwd ?? null,
          summaryText: `Permission '${summary.name}' waiting >3m (${summaryTarget})`,
          waitingEventEmitted: false,
          actionLabelsById,
        });
      }
      const effectivePaseo = resolveServicePaseo(ctx?.paseo) ?? ctx.paseo;
      const guardDecision = await attributionGuard.handleAgentPermissionBefore(
        payload,
        { ...ctx, paseo: effectivePaseo },
        { blockingDecision: supportsBlockingPermissionHook },
      );

      const deletedFromBlocked = payload.request?.id
        ? blockedPermissionRequestIds.delete(payload.request.id)
        : false;
      let blockedByGuard = deletedFromBlocked || Boolean(guardDecision);
      let finalGuardDecision = guardDecision;
      if (!blockedByGuard && payload.request && payload.agent?.id) {
        let agentMeta: unknown = payload.agent.metadata;
        let agentLabels: Readonly<Record<string, string | undefined>> | null =
          (payload.agent as { labels?: Readonly<Record<string, string | undefined>> }).labels ??
          null;
        let observedToolCallCount: number | undefined;
        if (effectivePaseo?.agents?.ref) {
          try {
            const snap = effectivePaseo.agents.ref(payload.agent.id).current?.() ?? null;
            if (snap?.metadata && (!agentMeta || Object.keys(agentMeta as object).length === 0)) {
              agentMeta = snap.metadata;
            }
            if (!agentLabels && snap?.labels) {
              agentLabels = snap.labels;
            }
            observedToolCallCount = extractObservedToolCallCountFromSnapshot(snap);
          } catch {
            // Ignore optional cached snapshot read
          }
        }
        const readonlyDecision = evaluateReadonlyDispatchPermissionGuard({
          payload,
          modelRouter,
          usageLedger,
          agentMetadata: agentMeta,
          agentLabels,
          observedToolCallCount,
        });
        if (readonlyDecision) {
          blockedByGuard = true;
          finalGuardDecision = readonlyDecision;
          if (
            !supportsBlockingPermissionHook &&
            payload.request.id &&
            effectivePaseo?.agents?.ref
          ) {
            try {
              await effectivePaseo.agents.ref(payload.agent.id).respondToPermission({
                requestId: payload.request.id,
                response: {
                  behavior: "deny",
                  message: readonlyDecision.message,
                },
              });
            } catch {
              // Ignore permission race if already resolved
            }
          }
        }
      }
      if (blockedByGuard && payload.request?.id) {
        pendingPermissionMetaByRequestId.delete(payload.request.id);
      }

      if (payload.request?.id && payload.agent?.id) {
        const request = payload.request;
        const agent = payload.agent;
        void (async () => {
          try {
            let snapLabels: Readonly<Record<string, string>> | null = null;
            let snapMetadata: Readonly<Record<string, unknown>> | null = agent.metadata;
            let snapTitle: string | null = agent.title;
            if (effectivePaseo?.agents?.ref) {
              try {
                const handle = effectivePaseo.agents.ref(agent.id);
                const snap =
                  handle.current?.() ?? (await handle.refresh().catch(() => null))?.agent ?? null;
                if (snap?.labels && Object.keys(snap.labels).length > 0) {
                  snapLabels = snap.labels;
                }
                if (
                  (!snapMetadata || Object.keys(snapMetadata).length === 0) &&
                  snap?.metadata &&
                  Object.keys(snap.metadata).length > 0
                ) {
                  snapMetadata = snap.metadata;
                }
                if (snap?.title) {
                  snapTitle = snap.title;
                }
              } catch {
                // Ignore optional agent snapshot lookup error
              }
            }
            const resolvedOwner = await attributionGuard
              .resolveAgentEffectiveOwner(
                {
                  id: agent.id,
                  workspaceId: agent.workspaceId,
                  cwd: agent.cwd,
                  title: snapTitle,
                  metadata: snapMetadata,
                  labels: snapLabels,
                },
                effectivePaseo,
              )
              .catch(() => null);
            const effectiveWsId = resolvedOwner?.workspaceId ?? agent.workspaceId ?? null;
            const [host, wsSnap] = await Promise.all([
              ensureHostIdentity(effectivePaseo),
              effectiveWsId
                ? fetchWorkspaceSnapshot(effectiveWsId, effectivePaseo)
                : Promise.resolve(null),
            ]);
            const pendingMeta = pendingPermissionMetaByRequestId.get(request.id);
            if (pendingMeta) {
              const refreshedMeta = effectiveWsId
                ? workspaceSoundMetaCache.get(effectiveWsId)
                : undefined;
              pendingMeta.workspaceId = effectiveWsId;
              pendingMeta.ownerId =
                resolvedOwner?.owner?.id ??
                parseWorkspaceOwnerMetadata(snapMetadata)?.id ??
                pendingMeta.ownerId;
              pendingMeta.ownerName =
                resolvedOwner?.owner?.name ??
                parseWorkspaceOwnerMetadata(snapMetadata)?.name ??
                pendingMeta.ownerName;
              pendingMeta.projectName =
                wsSnap?.projectName ?? refreshedMeta?.projectName ?? pendingMeta.projectName;
              pendingMeta.workspaceName =
                wsSnap?.name ??
                wsSnap?.title ??
                refreshedMeta?.workspaceName ??
                pendingMeta.workspaceName;
              pendingMeta.workspaceDir =
                wsSnap?.workspaceDirectory ??
                wsSnap?.projectRootPath ??
                refreshedMeta?.workspaceDir ??
                pendingMeta.workspaceDir;
            }
            const harness = extractAgentHarnessSnapshot(snapMetadata);
            const parentAgentId =
              agent.parentAgentId?.trim() || snapLabels?.["paseo.parent-agent-id"]?.trim() || null;
            let wsSoundOverride: WorkspaceSoundOverride | null = null;
            if (wsSnap) {
              wsSoundOverride = parseWorkspaceSoundOverrideMetadata(wsSnap.metadata);
            } else if (effectiveWsId) {
              wsSoundOverride =
                workspaceSoundMetaCache.get(effectiveWsId)?.workspaceOverride ?? null;
            }
            soundAlertHub.emitPermissionAlert({
              agentId: agent.id,
              request: request as PermissionRequestLike,
              blockedByGuard,
              hostId: host.hostId,
              hostLabel: host.hostLabel,
              workspaceId: effectiveWsId,
              workspaceName: wsSnap?.name ?? wsSnap?.title ?? null,
              projectName: wsSnap?.projectName ?? null,
              branch: wsSnap?.branch ?? null,
              workspaceLabels: wsSnap?.labels ?? [],
              workspaceOverride: wsSoundOverride,
              hostSettingsRevision: cachedSoundSettingsRevision,
              agentTitle: resolveEffectiveAgentTitle(snapTitle, snapMetadata),
              isSubagent: Boolean(parentAgentId),
              isBackground: Boolean(agent.background),
              agentHarnessRole: harness?.role ?? null,
              owner: resolvedOwner?.owner ?? parseWorkspaceOwnerMetadata(snapMetadata),
            });
            if (!blockedByGuard) {
              void botDelegation
                .handleCallerPermissionBefore({
                  agent: {
                    id: agent.id,
                    workspaceId: effectiveWsId,
                    cwd: agent.cwd,
                    title: snapTitle,
                    metadata: snapMetadata,
                  },
                  request: request as PermissionRequestLike,
                  paseo: effectivePaseo,
                  blockedByGuard,
                })
                .catch(() => {});
            }
          } catch {
            // Ignore sound alert emission errors in permission hook
          }
        })();
      }

      if (supportsBlockingPermissionHook && finalGuardDecision) {
        // Paseo 0.22.2+ accepts a blocking decision return from `agent.permission.before`; @getpaseo/plugin@0.18.x declares Promise<void>.
        return finalGuardDecision as unknown as void;
      }
    },
  );
  const removeAgentPermissionAfter = server.addHook(
    "agent.permission.after",
    async (payload, ctx) => {
      capturePaseo(ctx?.paseo);
      if (!payload.agent?.id) return;
      hostSnapshotService.invalidateAgents();
      if (
        isManagedBotMetadata(payload.agent.metadata) ||
        isManagedBotDirectory(payload.agent.cwd)
      ) {
        botDelegation.handleBotPermissionResolved(payload.agent.id);
        botTaskService.notifyGraphSync({ eventKind: "sync" });
        invalidateRpcReadCache(BRAIN_READ_CACHE_BUCKETS);
        return;
      }
      if (isAgentTaskAssociated(payload.agent)) {
        botTaskService.notifyGraphSync({ eventKind: "sync" });
      }
      if (
        payload.agent.background ||
        isInternalOptimizerAgentRecord(payload.agent) ||
        isInternalDecisionProxyAgentRecord(payload.agent) ||
        isManagedBotMetadata(payload.agent.metadata) ||
        namingManager.isInternalAgent(payload.agent)
      ) {
        return;
      }
      triageMonitor.recordPermissionAfter(payload.agent.id, payload.resolution);
      botDelegation.handleCallerPermissionResolved(payload.requestId);
      const handledByPlanGate = botDelegation.consumePlanGateRespondedRequest(payload.requestId);
      try {
        const meta = pendingPermissionMetaByRequestId.get(payload.requestId);
        if (meta) {
          pendingPermissionMetaByRequestId.delete(payload.requestId);
        }
        if (handledByPlanGate) {
          markSnapshotBriefsDirty();
          triageMonitor.bumpRevision();
          return;
        }
        let ownerId = meta?.ownerId ?? null;
        let ownerName = meta?.ownerName ?? null;
        let workspaceId = meta?.workspaceId ?? payload.agent.workspaceId ?? null;
        if (!ownerId) {
          const resolved = await attributionGuard
            .resolveAgentEffectiveOwner(
              {
                id: payload.agent.id,
                workspaceId: payload.agent.workspaceId,
                cwd: payload.agent.cwd,
                title: payload.agent.title,
                parentAgentId: payload.agent.parentAgentId,
                metadata: payload.agent.metadata,
              },
              ctx.paseo,
            )
            .catch(() => null);
          if (resolved) {
            ownerId = resolved.owner?.id ?? null;
            ownerName = resolved.owner?.name ?? null;
            workspaceId = resolved.workspaceId ?? workspaceId;
          }
        }

        const resolution = payload.resolution;
        const behavior = resolution.behavior === "deny" ? "deny" : "allow";
        const selectedActionId = resolution.selectedActionId;
        const actionLabel = selectedActionId
          ? (meta?.actionLabelsById.get(selectedActionId) ?? selectedActionId)
          : undefined;
        const isPersistent =
          resolution.behavior === "allow" &&
          ((Array.isArray(resolution.updatedPermissions) &&
            resolution.updatedPermissions.length > 0) ||
            isPersistentPermissionAction({
              id: selectedActionId,
              label: actionLabel,
              behavior: "allow",
            }));

        const event = usageLedger.recordPermissionAudit({
          requestId: payload.requestId,
          agentId: payload.agent.id,
          workspaceId,
          behavior,
          actionLabel,
          isPersistent,
          actorSource: "native_session",
          actorId: ownerId,
          actorName: ownerName,
          targetOwnerId: ownerId,
          targetOwnerName: ownerName,
          command: meta?.command ?? null,
          filePath: meta?.filePath ?? null,
          toolName: meta?.toolName ?? null,
        });
        if (event.category === "permission") {
          markSnapshotBriefsDirty();
          triageMonitor.bumpRevision();
        }
      } catch (error) {
        console.warn("[TeamCollab] Failed to record agent.permission.after audit:", error);
      }
    },
  );

  const removeAgentTurnBefore = server.addHook("agent.turn.before", async (payload, context) => {
    capturePaseo(context?.paseo);
    const { agent, turnId } = payload;
    if (!agent) return;
    if (
      isInternalOptimizerAgentRecord(agent) ||
      isInternalDecisionProxyAgentRecord(agent) ||
      namingManager.isInternalAgent(agent)
    ) {
      return;
    }
    const isManagedBot = isManagedBotMetadata(agent.metadata) || isManagedBotDirectory(agent.cwd);
    if (!isManagedBot && agent.background) {
      if (botTaskService.hasLinkedTaskForAgent(agent.id)) {
        botTaskService.invalidateLiveAgentCache();
        botTaskService.notifyGraphSync({ eventKind: "sync" });
      }
      return;
    }
    if (isManagedBot) {
      const beforeLabels = (agent as { labels?: Readonly<Record<string, string>> }).labels;
      const isChildSubagent = Boolean(
        agent.parentAgentId?.trim() || beforeLabels?.["paseo.parent-agent-id"]?.trim(),
      );
      const managedBotMeta = parseManagedBotMetadata(agent.metadata);
      const threadByAgent = botMemoryStore.getThreadByAgentId(agent.id);
      const resolvedBotId = threadByAgent?.botId ?? managedBotMeta?.botId ?? null;
      const managedBot = resolvedBotId ? botStore.getBot(resolvedBotId) : null;
      botTaskService.notifyGraphSync({
        botIds: managedBot?.scope === "team" ? [managedBot.id] : [],
        eventKind: "sync",
      });
      const activeThreadId =
        threadByAgent?.threadId ??
        (!isChildSubagent ? managedBotMeta?.threadId : null) ??
        (!isChildSubagent && managedBot
          ? botMemoryStore.listThreads(managedBot.id).find((t) => t.agentId === agent.id)?.threadId
          : null) ??
        null;
      const isAutomatedSend = botRuntime.consumeRecentAutomatedSend(agent.id);
      if (managedBot && !isChildSubagent) {
        botDelegation.bindTurnToPendingDelegation(agent.id, turnId ?? null, isAutomatedSend);
        botDelegation.beginTurnMutatedTaskTracking(agent.id);
        if (activeThreadId) {
          botDelegation.handleBotTurnBefore(activeThreadId);
          try {
            const targetThread = threadByAgent ?? botMemoryStore.getThread(activeThreadId);
            if (
              !isAutomatedSend &&
              targetThread?.archivedAt &&
              targetThread.archivedReason !== "paseo_archived"
            ) {
              botRuntime.reopenSoftArchivedThreadOnLiveTurn(managedBot.id, activeThreadId);
            }
            botMemoryStore.clearThreadTurnStop(activeThreadId);
            if (!isAutomatedSend && managedBot.scope === "personal") {
              botMemoryStore.markThreadRead(
                managedBot.id,
                managedBot.ownerMemberId,
                activeThreadId,
              );
            }
            botGraphServiceRef?.invalidateTopologyCache();
          } catch {
            // Ignore thread turn-start state update errors
          }
        }
      }
    } else {
      triageMonitor.markAgentLive(agent.id);
      triageMonitor.clearLiveIssueForAgent(agent.id);
      if (typeof turnId === "string" && turnId.trim()) {
        botMemoryStore.bindNextActiveDispatchToTurn(agent.id, turnId.trim());
      }
      if (botTaskService.hasLinkedTaskForAgent(agent.id)) {
        botTaskService.notifyGraphSync({ eventKind: "sync" });
      }
    }
    if (agent.cwd) {
      usageLedger.registerRepoDirectory(agent.cwd);
    }
    beginDispatchToolCallTurn(agent.id);
    const turnRoutingMeta =
      modelRouter.getActiveRouting(agent.id) ?? parseAgentRoutingMetadata(agent.metadata);
    let turnProviderSpec = turnRoutingMeta?.actualProvider?.trim() || "";
    if (!turnProviderSpec || !turnProviderSpec.includes("/")) {
      const currentSnap = context.paseo?.agents?.ref?.(agent.id)?.current?.() as
        | { provider?: string; model?: string; runtimeInfo?: { model?: string } }
        | null
        | undefined;
      const fallbackProv =
        turnProviderSpec ||
        (typeof currentSnap?.provider === "string" ? currentSnap.provider.trim() : "") ||
        (typeof agent.provider === "string" ? agent.provider.trim() : "");
      const fallbackModel =
        (typeof currentSnap?.model === "string" ? currentSnap.model.trim() : "") ||
        (typeof currentSnap?.runtimeInfo?.model === "string"
          ? currentSnap.runtimeInfo.model.trim()
          : "");
      if (fallbackProv) {
        turnProviderSpec =
          fallbackModel && !fallbackProv.includes("/")
            ? `${fallbackProv}/${fallbackModel}`
            : fallbackProv;
      }
    }
    routingFailover.onTurnStart(agent.id, turnProviderSpec || undefined);

    let baselineUsage = undefined;
    if (context.paseo?.agents?.ref) {
      try {
        const handle = context.paseo.agents.ref(agent.id);
        const snap = handle.current?.() ?? (await handle.refresh().catch(() => null))?.agent;
        baselineUsage = snap?.lastUsage ?? undefined;
      } catch {
        // Ignore snapshot lookup error
      }
    }

    const startedAtMs = Date.now();
    turnStartedAtMsByKey.set(`${agent.id}:${turnId ?? "__active__"}`, startedAtMs);
    turnStartedAtMsByKey.set(`${agent.id}:__active__`, startedAtMs);

    usageLedger.recordTurnStart({
      agentId: agent.id,
      turnId,
      startedAtMs,
      baselineUsage,
    });

    const servicePaseo = resolveServicePaseo(context?.paseo) ?? context.paseo;
    if (
      !isManagedBot &&
      (cachedSettings.naming.enabled || cachedSettings.naming.projectOverrides.length > 0) &&
      servicePaseo?.agents?.ref
    ) {
      void (async () => {
        try {
          const handle = servicePaseo.agents.ref(agent.id);
          const tl = await fetchTimelineForTurn(handle, turnId);
          const turnArtifacts = extractTurnArtifacts(tl, turnId, agent.cwd);
          if (turnArtifacts.promptPreview) {
            namingManager.handleAgentTurnPrompt({
              agent: {
                id: agent.id,
                workspaceId: agent.workspaceId,
                parentAgentId: agent.parentAgentId,
                cwd: agent.cwd,
                title: agent.title,
                background: Boolean(agent.background),
                metadata: (agent.metadata ?? {}) as Record<string, unknown>,
              },
              prompt: turnArtifacts.promptPreview,
              paseo: servicePaseo,
            });
          }
        } catch {
          // Ignore early turn-before naming lookup failure
        }
      })();
    }
  });

  const handleAgentTurnAfter = createAgentTurnAfterHandler({
    resolveServicePaseo,
    capturePaseo,
    fetchTimelineForTurn,
    fetchWorkspaceSnapshot,
    ensureHostIdentity,
    getCachedHostId: () => cachedHostId,
    getCachedSettings: () => cachedSettings,
    getCachedSoundSettingsRevision: () => cachedSoundSettingsRevision,
    getWorkspaceSoundMeta: (workspaceId) => workspaceSoundMetaCache.get(workspaceId),
    turnStartedAtMsByKey,
    markSnapshotBriefsDirty,
    invalidateSnapshotCache,
    recordObservedTurnToolCalls: (params) =>
      recordObservedTurnToolCalls({ ...params, usageLedger }),
    routingFailover,
    botTaskService,
    triageMonitor,
    attributionGuard,
    botMemoryStore,
    botStore,
    secretStore,
    usageLedger,
    gitConfigurator,
    modelRouter,
    circuitBreaker,
    botRuntime,
    botDelegation,
    botScheduler,
    soundAlertHub,
    namingManager,
    routingEscalation,
  });

  const removeAgentTurnAfter = server.addHook("agent.turn.after", async (payload, context) => {
    try {
      const turnAgentId = payload.agent?.id;
      if (turnAgentId) {
        return await botRuntime.settlementGuard.trackTurnAfter(turnAgentId, () =>
          handleAgentTurnAfter(payload, context),
        );
      }
      return await handleAgentTurnAfter(payload, context);
    } finally {
      hostSnapshotService.invalidateAgents();
      if (
        payload.agent &&
        (isManagedBotMetadata(payload.agent.metadata) || isManagedBotDirectory(payload.agent.cwd))
      ) {
        invalidateRpcReadCache(BRAIN_READ_CACHE_BUCKETS);
      }
    }
  });

  const clearAgentTurnTiming = (agentId: string) => {
    const prefix = `${agentId}:`;
    for (const key of Array.from(turnStartedAtMsByKey.keys())) {
      if (key.startsWith(prefix)) {
        turnStartedAtMsByKey.delete(key);
      }
    }
  };

  const removeAgentCloseAfter = server.addHook("agent.close.after", async ({ agent }, ctx) => {
    capturePaseo(ctx?.paseo);
    if (!agent) return;
    // Read readonly baseline and verify working tree BEFORE clearing any runtime/routing state.
    const metaRouting = parseAgentRoutingMetadata(agent.metadata);
    const registryRouting = modelRouter.getActiveRouting(agent.id);
    const isReadonlyClose =
      metaRouting?.readonly === true ||
      registryRouting?.readonly === true ||
      (agent as { labels?: Readonly<Record<string, string>> }).labels?.[
        TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY
      ] === "true";
    const readonlyBaseline = pickLatestReadonlyBaseline(
      metaRouting?.readonlyBaseline,
      registryRouting?.readonlyBaseline,
    );
    const closeCwd =
      agent.cwd?.trim() ||
      (agent.workspaceId ? workspaceSoundMetaCache.get(agent.workspaceId)?.workspaceDir : null) ||
      null;
    if (isReadonlyClose && readonlyBaseline) {
      await verifyReadonlyWorkingTree({
        agentId: agent.id,
        workspaceId: agent.workspaceId ?? null,
        cwd: closeCwd,
        baseline: readonlyBaseline,
        source: "close_after",
        usageLedger,
      }).catch((err) => {
        console.warn(
          `[TeamCollab] Readonly close_after dirty check failed for agent '${agent.id}':`,
          redactSecrets(err instanceof Error ? err.message : String(err)),
        );
      });
    }
    clearAgentTurnTiming(agent.id);
    clearPendingPermissionsForAgent(agent.id);
    hostSnapshotService.invalidateAgents();
    triageMonitor.markAgentGone(agent.id);
    attributionGuard.forgetAgent(agent.id);
    giteaUdsServer.forgetAgent(agent.id);
    namingManager.forgetAgent(agent.id);
    usageLedger.forgetAgent(agent.id);
    const relayInFlight = routingFailover.isRelayInFlight(buildChildRelayKey(agent.id));
    routingFailover.forgetAgent(agent.id);
    clearDispatchToolCallBudget(agent.id);
    botDelegation.releaseAgentRuntimeState(agent.id);
    const isManagedClose = isManagedBotMetadata(agent.metadata) || isManagedBotDirectory(agent.cwd);
    const isTaskLinkedClose =
      isManagedClose ||
      isAgentTaskAssociated(
        agent as {
          id?: string | null;
          metadata?: Record<string, unknown> | null;
          labels?: Record<string, unknown> | null;
        },
      );
    void Promise.allSettled([
      botRuntime.handleDispatchedAgentClosedOrArchived(
        agent.id,
        resolveServicePaseo(ctx?.paseo),
        Date.now(),
        { reason: "close", relayInFlight },
      ),
      botRuntime.handleScheduledRunAgentClosedOrArchived(agent.id),
    ]).finally(() => invalidateAgentLifecycleCaches(isManagedClose, isTaskLinkedClose));
    botTaskService.handleLinkedAgentClosedOrArchived(agent.id, "closed");
    invalidateAgentLifecycleCaches(isManagedClose, isTaskLinkedClose);
  });

  const removeAgentArchiveAfter = server.addHook(
    "agent.archive.after",
    async ({ agent, archivedAt }, ctx) => {
      capturePaseo(ctx?.paseo);
      if (!agent) return;
      clearAgentTurnTiming(agent.id);
      clearPendingPermissionsForAgent(agent.id);
      hostSnapshotService.invalidateAgents();
      triageMonitor.markAgentGone(agent.id);
      attributionGuard.markAgentGone(agent.id);
      giteaUdsServer.forgetAgent(agent.id);
      namingManager.forgetAgent(agent.id);
      usageLedger.forgetAgent(agent.id);
      const relayInFlight = routingFailover.isRelayInFlight(buildChildRelayKey(agent.id));
      routingFailover.forgetAgent(agent.id);
      clearDispatchToolCallBudget(agent.id);
      clearReadonlyViolationDedup(agent.id);
      modelRouter.forgetActiveRouting(agent.id);
      botRuntime.handleManagedAgentArchived(agent.id, archivedAt);
      const servicePaseo = resolveServicePaseo(ctx?.paseo);
      botDelegation.handleAgentArchived(agent.id, servicePaseo);
      const isManagedArchive =
        isManagedBotMetadata(agent.metadata) || isManagedBotDirectory(agent.cwd);
      const isTaskLinkedArchive =
        isManagedArchive ||
        isAgentTaskAssociated(
          agent as {
            id?: string | null;
            metadata?: Record<string, unknown> | null;
            labels?: Record<string, unknown> | null;
          },
        );
      void Promise.allSettled([
        botRuntime.handleDispatchedAgentClosedOrArchived(agent.id, servicePaseo, Date.now(), {
          reason: "archive",
          relayInFlight,
        }),
        botRuntime.handleScheduledRunAgentClosedOrArchived(agent.id),
      ]).finally(() => invalidateAgentLifecycleCaches(isManagedArchive, isTaskLinkedArchive));
      botTaskService.handleLinkedAgentClosedOrArchived(agent.id, "archived");
      invalidateAgentLifecycleCaches(isManagedArchive, isTaskLinkedArchive);
    },
  );

  return () => {
    serverDisposed = true;
    botMemoryStore.deliveryGate.setOnStateChange(null);
    clearInterval(routingQualityTimer);
    botTaskCacheAbort.abort();
    remoteDispatchReconciler.dispose();
    botRuntime.dispose();
    rpcReadCache.dispose();
    hostSnapshotService.dispose();
    unsubscribeSettings();
    unsubscribeBotsSettings();
    removeWorkspaceCreateBefore();
    removeWorkspaceCreateAfter();
    removeWorkspaceArchiveAfter();
    removeWorktreeCreateAfter();
    removeAgentCreateBefore();
    removeAgentCreateAfter();
    removeAgentOpenBefore();
    removeAgentPermissionBefore();
    removeAgentPermissionAfter();
    removeAgentTurnBefore();
    removeAgentTurnAfter();
    removeAgentCloseAfter();
    removeAgentArchiveAfter();
    namingManager.dispose();
    soundAlertHub.dispose();
    turnStartedAtMsByKey.clear();
    blockedPermissionRequestIds.clear();
    pendingPermissionMetaByRequestId.clear();
    workspaceSoundMetaCache.clear();
    managedBotChildAgentToBotId.clear();
    providerModeCapsReader.clear();
    routingEscalation.dispose();
    routingFailover.dispose();
    modelRouter.clear();
    triageMonitor.dispose();
    cacheWarmth.clearCache();
    botDelegation.dispose();
    botScheduler.dispose();
    botTaskService.dispose();
    void giteaUdsServer.dispose();
    void hubLeaseBroker.dispose();
    hubRecipeRunsReporter.dispose();
    hubTelemetryReporter.dispose();
    topologyReporter.dispose();
    botMemoryStore.close();
    usageLedger.close();
  };
}
