import { execFile } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { AttributionGuard } from "./server/attribution-guard.js";
import { CacheWarmthInspector } from "./server/cache-warmth.js";
import { collectBranchChangedFiles } from "./server/cross-host-git.js";
import { CrossHostHandoffCoordinator } from "./server/cross-host-handoff.js";
import { GitConfigurator } from "./server/git-configurator.js";
import {
  HANDOFF_MIRROR_RELATIVE_PATH,
  syncHandoffFileMirror,
} from "./server/handoff-file-mirror.js";
import { discoverHostSshKeys, type HostDiscoveryOptions } from "./server/host-discovery.js";
import { LabelColorsReader } from "./server/label-colors.js";
import { ModelsDevPricingService } from "./server/models-dev-pricing.js";
import { NamingManager } from "./server/naming-manager.js";
import { SavedViewsStore } from "./server/saved-views-store.js";
import { SecretStore } from "./server/secret-store.js";
import { SoundAlertHub } from "./server/sound-alert-hub.js";
import { TriageMonitor } from "./server/triage-monitor.js";
import { UsageLedger } from "./server/usage-ledger.js";
import {
  appearanceSettings,
  DEFAULT_CLIENT_NOTIFICATION_FILTER,
  DEFAULT_TEAM_COLLAB_SETTINGS,
  groupsSettings,
  normalizeTeamSlug,
  parseWorkspaceOwnerMetadata,
  parseWorkspacePendingTeamMetadata,
  parseWorkspaceSoundOverrideMetadata,
  resolveEffectiveAgentTitle,
  teamCollabAuditExportRpc,
  teamCollabAuditQueryRpc,
  teamCollabAuditRecordPermissionRpc,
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
  teamCollabMemberRemoveRpc,
  teamCollabMemberUpsertRpc,
  teamCollabModelPricingLookupRpc,
  teamCollabModelPricingRefreshRpc,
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
  type TeamCollabPolicies,
  type TeamCollabSettings,
  type TeamCollabSidebarSnapshotOutput,
  type WorkspaceOwnerMetadata,
  type WorkspaceSoundOverride,
} from "./shared/contracts.js";
import { extractAgentHarnessSnapshot } from "./shared/flow-board-model.js";
import {
  buildTriagePermissionSummary,
  isPersistentPermissionAction,
  type PermissionRequestLike,
} from "./shared/permission-view.js";
import { classifyTurnStop, extractTurnArtifacts } from "./shared/turn-classifier.js";

const execFileAsync = promisify(execFile);

const SIDEBAR_SNAPSHOT_CACHE_TTL_MS = 5_000;
const WORKSPACE_LIST_PAGE_LIMIT = 200;
const MAX_WORKSPACE_LIST_PAGES = 20;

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

function mergeWorkspacePageEntries<TEntry extends { id?: unknown }>(
  entries: readonly TEntry[] | null | undefined,
  merged: TEntry[],
  indexById: Map<string, number>,
): void {
  if (!entries) {
    return;
  }
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    if (typeof entry.id === "string" && entry.id.length > 0) {
      const existingIndex = indexById.get(entry.id);
      if (existingIndex === undefined) {
        indexById.set(entry.id, merged.length);
        merged.push(entry);
      } else {
        merged[existingIndex] = entry;
      }
    } else {
      merged.push(entry);
    }
  }
}

export async function listAllWorkspaces<TEntry extends { id?: unknown }>(
  paseo: WorkspaceListSource<TEntry> | null | undefined,
): Promise<TEntry[]> {
  const workspacesApi = paseo?.workspaces;
  const listFn = workspacesApi?.list;
  if (typeof listFn !== "function") {
    return [];
  }

  const merged: TEntry[] = [];
  const indexById = new Map<string, number>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  for (let pageIndex = 0; pageIndex < MAX_WORKSPACE_LIST_PAGES; pageIndex += 1) {
    const page = cursor
      ? { limit: WORKSPACE_LIST_PAGE_LIMIT, cursor }
      : { limit: WORKSPACE_LIST_PAGE_LIMIT };
    const result = await listFn.call(workspacesApi, { page });
    mergeWorkspacePageEntries(result?.entries, merged, indexById);

    const hasMore = result?.pageInfo?.hasMore === true;
    const rawNextCursor = result?.pageInfo?.nextCursor;
    const nextCursor =
      typeof rawNextCursor === "string" && rawNextCursor.length > 0 ? rawNextCursor : undefined;
    if (!hasMore || !nextCursor || seenCursors.has(nextCursor)) {
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return merged;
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
  const settingsHandle = server.registerSettings(teamCollabSettings);
  server.registerSettings(groupsSettings);
  server.registerSettings(appearanceSettings);
  let cachedSettings: TeamCollabSettings = { ...DEFAULT_TEAM_COLLAB_SETTINGS };
  let cachedSoundSettingsRevision: string | null = null;
  let hasLiveSubscriptionState = false;
  let hasBaselineSettings = false;
  let cachedHostId: string | null = null;
  let cachedHostLabel: string | null = null;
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

  const invalidateSnapshotCache = () => {
    snapshotGeneration += 1;
    snapshotCache = null;
  };

  const markSnapshotBriefsDirty = () => {
    briefsEpoch += 1;
    if (snapshotCache) {
      snapshotCache.briefsDirty = true;
      snapshotCache.briefsVersion = briefsEpoch;
    }
  };

  const getPolicies = (): TeamCollabPolicies => ({
    enforceWorktreeOnCreate: cachedSettings.enforceWorktreeOnCreate,
    blockUnclaimedGitCommitPush: cachedSettings.blockUnclaimedGitCommitPush,
    allowSharedLocalCheckoutCommit: cachedSettings.allowSharedLocalCheckoutCommit,
    retentionDays: cachedSettings.retentionDays,
    auditRetentionDays: cachedSettings.auditRetentionDays,
    dailyMemberBudgetUsd: cachedSettings.dailyMemberBudgetUsd,
    dailyWorkspaceBudgetUsd: cachedSettings.dailyWorkspaceBudgetUsd,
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
  const gitConfigurator = new GitConfigurator({
    secretStore,
    hostTeaConfigPaths: options?.hostDiscovery?.hostTeaConfigPaths
      ? [...options.hostDiscovery.hostTeaConfigPaths]
      : undefined,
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
    getAuditRetentionDays: () => cachedSettings.auditRetentionDays,
    getRosterMembers: () => secretStore.getEffectiveRoster(cachedSettings.members),
    estimateTurnCost: (input) => modelsDevPricing.estimateTurnCost(input),
  });

  const recordPolicyDiffAudit = (prev: TeamCollabSettings, next: TeamCollabSettings): void => {
    const policyKeys = [
      "enforceWorktreeOnCreate",
      "blockUnclaimedGitCommitPush",
      "allowSharedLocalCheckoutCommit",
      "retentionDays",
      "auditRetentionDays",
      "dailyMemberBudgetUsd",
      "dailyWorkspaceBudgetUsd",
    ] as const;

    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const key of policyKeys) {
      if (prev[key] !== next[key]) {
        changes[key] = { from: prev[key], to: next[key] };
      }
    }
    const changedKeys = Object.keys(changes);
    if (changedKeys.length === 0) {
      return;
    }

    const highRiskWeakened =
      (prev.blockUnclaimedGitCommitPush && !next.blockUnclaimedGitCommitPush) ||
      (!prev.allowSharedLocalCheckoutCommit && next.allowSharedLocalCheckoutCommit);
    const riskLevel = highRiskWeakened ? "high" : "medium";
    const summaryParts = changedKeys.map(
      (k) => `${k}: ${String(changes[k].from)} -> ${String(changes[k].to)}`,
    );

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
      } else {
        hasBaselineSettings = true;
      }
      invalidateSnapshotCache();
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
    const projectName =
      typeof ws.projectDisplayName === "string" && ws.projectDisplayName.trim()
        ? ws.projectDisplayName.trim()
        : typeof ws.projectRootPath === "string" && ws.projectRootPath.trim()
          ? path.basename(ws.projectRootPath.trim())
          : null;
    const workspaceLabels = Array.isArray(ws.labels)
      ? ws.labels.filter((l): l is string => typeof l === "string" && l.trim().length > 0)
      : [];
    workspaceSoundMetaCache.set(ws.id, {
      workspaceName: ws.name?.trim() || ws.title?.trim() || null,
      projectName,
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
    onLiveIssueDetected: ({ agent, liveIssue, paseo }) => {
      void (async () => {
        try {
          const host = await ensureHostIdentity(paseo);
          const wsId = agent.workspaceId ?? null;
          let wsMeta = wsId ? workspaceSoundMetaCache.get(wsId) : undefined;
          if (wsId) {
            const wsSnap = await fetchWorkspaceSnapshot(wsId, paseo);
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
    },
  });
  const knownRepoDirs = new Set<string>();
  const trackRepoDir = (cwd: string) => {
    if (cwd) {
      knownRepoDirs.add(cwd);
      usageLedger.registerRepoDirectory(cwd);
    }
  };
  const attributionGuard = new AttributionGuard({
    secretStore,
    gitConfigurator,
    getPolicies,
    getSettingsMembers: () => cachedSettings.members,
    onKnownRepoDirectory: (cwd) => trackRepoDir(cwd),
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
  const crossHostHandoff = new CrossHostHandoffCoordinator({
    secretStore,
    usageLedger,
    attributionGuard,
    triageMonitor,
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
    onWorkspaceMutated: () => {
      triageMonitor.bumpRevision();
      invalidateSnapshotCache();
    },
  });

  // Background auto-seed on startup so host tea / Git accounts are pre-populated before first UI open
  const initialSeedReady = initialSettingsReady
    .then(() => secretStore.seedHostAccountsIfNeeded(cachedSettings.members))
    .catch(() => {});

  // 1. Roster & Policy Status RPC (auto-seeds host tea logins when roster is empty and not removed)
  server.handle(teamCollabRosterStatusRpc, async () => {
    await initialSettingsReady;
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
    };
  });

  // 1b. Sync Host Accounts RPC (imports selected or all unimported host tea / git-global accounts)
  server.handle(teamCollabSyncHostAccountsRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    const synced = await secretStore.syncHostAccounts(input, cachedSettings.members);
    for (const importedId of synced.importedIds) {
      await attributionGuard.refreshMemberWorktrees(importedId, paseo);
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
    return synced;
  });

  // 2. Member Upsert RPC (atomic profile + masked credentials + full workspace discovery & refresh)
  server.handle(teamCollabMemberUpsertRpc, async (input, { paseo }) => {
    const updated = secretStore.upsertMember(input.member, input.credentials);
    await attributionGuard.refreshMemberWorktrees(updated.id, paseo);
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
    return {
      memberId: input.memberId,
      removed,
    };
  });

  // 4. Workspace Owner Assignment RPC
  server.handle(teamCollabWorkspaceAssignRpc, async (input, { paseo }) => {
    let previousOwner: WorkspaceOwnerMetadata | null = null;
    if (paseo?.workspaces?.ref) {
      try {
        const wsHandle = paseo.workspaces.ref(input.workspaceId);
        const prevSnap =
          wsHandle.current?.() ?? (await wsHandle.refresh().catch(() => null)) ?? null;
        previousOwner = parseWorkspaceOwnerMetadata(prevSnap?.metadata);
      } catch {
        // Ignore pre-assign owner lookup errors
      }
    }
    const assigned = await attributionGuard.assignWorkspaceOwner(input, paseo);
    const prevId = previousOwner?.id ?? null;
    const nextId = assigned.owner?.id ?? null;
    if (prevId !== nextId) {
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
          riskLevel: "info",
          actorSource: "plugin_rpc",
          actorId: input.actorMemberId ?? null,
          deviceReaderId: input.deviceReaderId ?? null,
          targetOwnerId: nextId,
          targetOwnerName: assigned.owner?.name ?? null,
          workspaceId: input.workspaceId,
          summary: nextId
            ? `Assigned workspace ${input.workspaceId} from ${prevId ? `@${prevId}` : "unclaimed"} to @${nextId}`
            : `Released workspace ${input.workspaceId} owner (was ${prevId ? `@${prevId}` : "unclaimed"})`,
        });
      } catch {
        // Ignore handoff persistence errors
      }
    }
    triageMonitor.bumpRevision();
    invalidateSnapshotCache();
    if (prevId !== nextId) {
      void namingManager.syncWorkspaceOwnershipTitle(input.workspaceId, paseo).catch(() => {});
    }
    return assigned;
  });

  // 4b. Sidebar Aggregated Snapshot RPC
  server.handle(teamCollabSidebarSnapshotRpc, async (input, { paseo }) => {
    const requestedWorkspaceIds = input?.workspaceIds;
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
        return {
          ...(refreshedValue ?? snapshotCache.value),
          labelColors: labelColorsReader.read(),
          savedViews: savedViewsStore.list(),
        };
      }
    }

    const genAtStart = snapshotGeneration;
    await initialSeedReady;

    const effectiveHostId = await resolveHostId(paseo);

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
      const entries = await listAllWorkspaces(paseo);
      for (const ws of entries) {
        if (!ws || typeof ws.id !== "string") continue;
        if (ws.archivingAt) continue;
        if ((ws as { background?: boolean }).background) continue;
        const dir = ws.workspaceDirectory ?? ws.projectRootPath;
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
    const { memberToday, workspaceUsage, workspaceInteractions } = usageLedger.querySidebarBriefs({
      workspaceIds: requestedWorkspaceIds,
    });
    const workspaceGuards = await Promise.all(
      activeWorkspaces.map((ws) => attributionGuard.evaluateWorkspaceGuardState(ws, policies)),
    );
    const budgetStatuses = triageMonitor.computeBudgetStatuses();
    const handoffs = await triageMonitor.buildWorkspaceHandoffBriefs(activeWorkspaces);
    const labelColors = labelColorsReader.read();
    const savedViews = savedViewsStore.list();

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
      labelColors,
      savedViews,
    };
  });

  // 4b-ii. Saved Sidebar Views Persistence RPC
  server.handle(teamCollabSidebarSavedViewsSetRpc, async (input) => {
    const savedViews = savedViewsStore.save(input.views);
    return { savedViews };
  });

  // 4c. Real-Time Triage Snapshot RPC
  server.handle(teamCollabTriageSnapshotRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    const effectiveHostId = await resolveHostId(paseo);
    return triageMonitor.getSnapshot(input, paseo, effectiveHostId);
  });

  // 4d. Member-Scoped Read Receipt / Ack / Snooze RPC
  server.handle(teamCollabTriageMarkReadRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    return triageMonitor.markRead(input, paseo);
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
    await initialSettingsReady;
    return attributionGuard.runWorkspaceMutation(input.workspaceId, async () => {
      const roster = secretStore.getEffectiveRoster(cachedSettings.members);
      const handoffId = `hof_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const preSnap = await fetchWorkspaceSnapshot(input.workspaceId, paseo);
      const preOwner = parseWorkspaceOwnerMetadata(preSnap?.metadata);
      const prePendingTeam = parseWorkspacePendingTeamMetadata(preSnap?.metadata);
      const latestBefore = usageLedger.getLatestHandoffEvent(input.workspaceId);
      const annCounts = usageLedger
        .getAnnotationCountsByWorkspaceIds([input.workspaceId])
        .get(input.workspaceId) ?? { openAnnotationCount: 0, openActionRequiredCount: 0 };

      const effectiveActionKind =
        input.actionKind === "return_changes" || annCounts.openActionRequiredCount > 0
          ? "return_changes"
          : "handoff";
      const effectiveStatus =
        effectiveActionKind === "return_changes" ? "changes_requested" : "handed_off";

      const actorId = input.actorMemberId?.trim() || preOwner?.id || null;
      const actorMember = actorId ? (roster.find((m) => m.id === actorId) ?? null) : null;
      const fromOwnerId = actorMember?.id ?? actorId ?? preOwner?.id ?? null;
      const fromOwnerName = actorMember?.name ?? preOwner?.name ?? fromOwnerId;
      const fromTeamId =
        normalizeTeamSlug(input.actorTeamId) ??
        (actorMember?.teams?.length ? normalizeTeamSlug(actorMember.teams[0]) : null) ??
        prePendingTeam?.teamId ??
        null;

      const assignedAt = new Date().toISOString();
      const guardResult = await attributionGuard.handoffWorkspaceUnlocked(
        {
          workspaceId: input.workspaceId,
          targetKind: input.targetKind,
          targetMemberId: input.targetMemberId ?? null,
          targetTeamId: input.targetTeamId ?? null,
          status: effectiveStatus,
          handoffId,
          fromOwnerId,
          fromOwnerName,
          fromTeamId,
          expectedHandoffId: input.expectedHandoffId ?? null,
          currentHandoffId: prePendingTeam?.handoffId ?? latestBefore?.handoffId ?? null,
          interruptRunning: input.interruptRunning,
          assignedAt,
        },
        paseo,
      );

      if (!guardResult.ok) {
        return {
          workspaceId: input.workspaceId,
          ok: false,
          event: null,
          owner: guardResult.owner,
          pendingTeam: guardResult.pendingTeam,
          brief: null,
          gitConfigured: false,
          isWorktree: guardResult.isWorktree,
          mirrorSynced: false,
          mirrorPath: null,
          blockedByRunningAgents: guardResult.blockedByRunningAgents,
          conflict: guardResult.conflict,
        };
      }

      const [gitTree, branchChangedFiles] = await Promise.all([
        inspectWorkspaceGitWorkingTree(guardResult.workspaceCwd),
        collectBranchChangedFiles(guardResult.workspaceCwd),
      ]);
      const latestTurn =
        usageLedger.getLatestTurnByWorkspaceIds([input.workspaceId]).get(input.workspaceId) ?? null;
      const changedFileSet = new Set<string>();
      for (const f of gitTree.dirtyFiles) changedFileSet.add(f);
      for (const f of branchChangedFiles) changedFileSet.add(f);
      for (const f of latestTurn?.changedFiles?.files ?? []) changedFileSet.add(f);

      const targetMember =
        input.targetKind === "member" && guardResult.owner
          ? (roster.find((m) => m.id === guardResult.owner!.id) ?? null)
          : null;
      let toTeamId: string | null = null;
      if (input.targetKind === "team") {
        toTeamId = normalizeTeamSlug(input.targetTeamId);
      } else if (targetMember?.teams?.length) {
        toTeamId = normalizeTeamSlug(targetMember.teams[0]);
      }

      const event = usageLedger.appendHandoffEvent({
        handoffId,
        workspaceId: input.workspaceId,
        actionKind: effectiveActionKind,
        status: effectiveStatus,
        fromOwnerId,
        fromOwnerName,
        fromTeamId,
        toTargetKind: input.targetKind,
        toMemberId: input.targetKind === "member" ? (guardResult.owner?.id ?? null) : null,
        toMemberName: input.targetKind === "member" ? (guardResult.owner?.name ?? null) : null,
        toTeamId,
        note: input.note ?? null,
        checklist: input.checklist,
        gitBranch: gitTree.branch ?? preSnap?.branch ?? latestTurn?.branch ?? null,
        isDirty: gitTree.isDirty,
        dirtyFileCount: gitTree.dirtyFileCount,
        prUrl: latestTurn?.prUrl ?? null,
        resultSummarySnapshot: latestTurn?.resultSummary ?? null,
        changedFiles: Array.from(changedFileSet),
        createdAt: assignedAt,
      });

      const synced = await syncWorkspaceHandoffMirror(input.workspaceId, paseo, {
        workspaceDir: guardResult.workspaceCwd,
      });

      try {
        const targetLabel =
          input.targetKind === "team"
            ? `@team:${toTeamId ?? input.targetTeamId ?? ""}`
            : `@${guardResult.owner?.id ?? input.targetMemberId ?? ""}`;
        usageLedger.recordAuditEvent({
          category: "handoff",
          action:
            effectiveActionKind === "return_changes" ? "handoff.return_changes" : "handoff.create",
          riskLevel: input.interruptRunning ? "medium" : "info",
          actorSource: "plugin_rpc",
          actorId: fromOwnerId,
          actorName: fromOwnerName,
          targetOwnerId: input.targetKind === "member" ? (guardResult.owner?.id ?? null) : null,
          targetOwnerName: input.targetKind === "member" ? (guardResult.owner?.name ?? null) : null,
          workspaceId: input.workspaceId,
          summary: `${effectiveActionKind === "return_changes" ? "Returned" : "Handed off"} workspace ${input.workspaceId} to ${targetLabel}`,
          detail: input.note ?? null,
        });
      } catch {
        // Ignore audit persistence failure
      }

      const handoffHost = await ensureHostIdentity(paseo);
      triageMonitor.notifyHandoffEvent({
        workspaceId: input.workspaceId,
        workspaceTitle: preSnap?.name ?? preSnap?.branch ?? input.workspaceId,
        event,
        openActionRequiredCount: annCounts.openActionRequiredCount,
        hostId: handoffHost.hostId,
        hostLabel: handoffHost.hostLabel,
        workspaceMetadata: synced.wsSnap?.metadata ?? preSnap?.metadata,
      });
      triageMonitor.bumpRevision();
      invalidateSnapshotCache();
      void namingManager.syncWorkspaceOwnershipTitle(input.workspaceId, paseo).catch(() => {});

      return {
        workspaceId: input.workspaceId,
        ok: true,
        event,
        owner: guardResult.owner,
        pendingTeam: guardResult.pendingTeam,
        brief: synced.brief,
        gitConfigured: guardResult.gitConfigured,
        isWorktree: guardResult.isWorktree,
        mirrorSynced: synced.mirrorResult.synced,
        mirrorPath: synced.mirrorResult.mirrorPath,
        blockedByRunningAgents: [],
        conflict: null,
      };
    });
  });

  // 4f. Handoff Claim RPC (claim workspace from @team:<slug> pending pool)
  server.handle(teamCollabHandoffClaimRpc, async (input, { paseo }) => {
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
        paseo,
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

      const synced = await syncWorkspaceHandoffMirror(input.workspaceId, paseo, {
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
      void namingManager.syncWorkspaceOwnershipTitle(input.workspaceId, paseo).catch(() => {});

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
    await initialSettingsReady;
    const wsSnap = await fetchWorkspaceSnapshot(input.workspaceId, paseo);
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
    const effectiveHostId = await resolveHostId(paseo);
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
    await initialSettingsReady;
    return attributionGuard.runWorkspaceMutation(input.workspaceId, async () => {
      const roster = secretStore.getEffectiveRoster(cachedSettings.members);
      const authorMember = roster.find((m) => m.id === input.authorId) ?? null;
      const authorName = input.authorName?.trim() || authorMember?.name || input.authorId;
      const authorTeamId =
        normalizeTeamSlug(input.authorTeamId) ??
        (authorMember?.teams?.length ? normalizeTeamSlug(authorMember.teams[0]) : null);
      const handoffId =
        input.handoffId?.trim() ||
        usageLedger.getLatestHandoffEvent(input.workspaceId)?.handoffId ||
        null;

      const annotation = usageLedger.addHandoffAnnotation({
        workspaceId: input.workspaceId,
        handoffId,
        anchorType: input.anchorType,
        anchorKey: input.anchorKey,
        kind: input.kind,
        authorId: input.authorId,
        authorName,
        authorTeamId,
        body: input.body,
      });

      const annCounts = usageLedger
        .getAnnotationCountsByWorkspaceIds([input.workspaceId])
        .get(input.workspaceId) ?? { openAnnotationCount: 0, openActionRequiredCount: 0 };

      const synced = await syncWorkspaceHandoffMirror(input.workspaceId, paseo);
      triageMonitor.bumpRevision();
      invalidateSnapshotCache();

      return {
        workspaceId: input.workspaceId,
        annotation,
        openAnnotationCount: annCounts.openAnnotationCount,
        openActionRequiredCount: annCounts.openActionRequiredCount,
        mirrorSynced: synced.mirrorResult.synced,
      };
    });
  });

  // 4i. Handoff Resolve / Reopen Annotation RPC
  server.handle(teamCollabHandoffResolveAnnotationRpc, async (input, { paseo }) => {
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

      const synced = await syncWorkspaceHandoffMirror(input.workspaceId, paseo);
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

  // 4j. Cross-Host Handoff RPCs
  server.handle(teamCollabHandoffCrossHostProbeRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    return crossHostHandoff.probe(input, paseo);
  });
  server.handle(teamCollabHandoffCrossHostPreflightRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    return crossHostHandoff.preflight(input, paseo);
  });
  server.handle(teamCollabHandoffCrossHostExportStartRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    return crossHostHandoff.startExport(input, paseo);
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
    return crossHostHandoff.startImport(input, paseo);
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
    return crossHostHandoff.commitSource(input, paseo);
  });
  server.handle(teamCollabHandoffCrossHostUnlockRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    const res = await crossHostHandoff.unlock(input, paseo);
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
    return crossHostHandoff.startTransfer(input, paseo);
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
          const entries = await listAllWorkspaces(paseo);
          for (const ws of entries) {
            if (ws.archivingAt) continue;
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
    return namingManager.getStatus(paseo);
  });
  server.handle(teamCollabNamingPreviewRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    return namingManager.previewNaming(input, paseo);
  });
  server.handle(teamCollabNamingApplyWorkspaceRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    const res = await namingManager.applyWorkspaceNaming(input.workspaceId, paseo, {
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
  server.handle(teamCollabNamingApplyAgentRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    const res = await namingManager.applyAgentNaming(input.agentId, paseo, {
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
      paseo,
    });
  });
  server.handle(teamCollabNamingBatchWorkspacesRpc, async (input, { paseo }) => {
    await initialSettingsReady;
    const res = await namingManager.batchApplyWorkspaceNaming({
      workspaceIds: input.workspaceIds,
      forceOverwriteLocked: input.forceOverwriteLocked,
      paseo,
    });
    if (res.succeededCount > 0) {
      triageMonitor.bumpRevision();
      invalidateSnapshotCache();
    }
    return res;
  });

  const pendingPermissionMetaByRequestId = new Map<
    string,
    {
      workspaceId: string | null;
      ownerId: string | null;
      ownerName: string | null;
      toolName: string;
      command: string | null;
      filePath: string | null;
      actionLabelsById: Map<string, string>;
    }
  >();

  // Lifecycle Hooks
  const removeWorkspaceCreateBefore = server.addHook(
    "workspace.create.before",
    async (payload, ctx) => {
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
  const removeAgentCreateBefore = server.addHook("agent.create.before", async (payload, ctx) => {
    const reqRec = payload.request as Record<string, unknown>;
    if (
      reqRec.background === true ||
      reqRec.internal === true ||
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
    const guardResult = await attributionGuard.handleAgentCreateBefore(payload, ctx);
    const effectiveRequest = guardResult
      ? {
          ...guardResult,
          workspaceId: guardResult.workspaceId ?? payload.request.workspaceId,
        }
      : payload.request;
    const namingResult = namingManager.handleAgentCreateBefore({ request: effectiveRequest }, ctx);
    return namingResult ?? guardResult;
  });
  const removeAgentCreateAfter = server.addHook("agent.create.after", async (payload, ctx) => {
    if (!payload.agent) return;
    if (payload.agent.background || namingManager.isInternalAgent(payload.agent)) {
      return;
    }
    triageMonitor.markAgentLive(payload.agent.id);
    await attributionGuard.handleAgentCreateAfter(payload, ctx);
    namingManager.handleAgentCreateAfter(payload, ctx);
  });
  const removeAgentOpenBefore = server.addHook("agent.open.before", (payload, ctx) => {
    if (payload.request?.background || namingManager.isInternalAgent(payload.request)) {
      return Promise.resolve();
    }
    if (payload.request?.agentId) {
      triageMonitor.markAgentLive(payload.request.agentId);
    }
    return attributionGuard.handleAgentOpenBefore(payload, ctx);
  });
  const removeAgentPermissionBefore = server.addHook(
    "agent.permission.before",
    async (payload, ctx) => {
      if (payload.agent?.background || namingManager.isInternalAgent(payload.agent)) {
        return;
      }
      if (payload.agent?.id) {
        triageMonitor.markAgentLive(payload.agent.id);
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
        pendingPermissionMetaByRequestId.set(payload.request.id, {
          workspaceId: payload.agent.workspaceId ?? null,
          ownerId: immediateOwner?.id ?? null,
          ownerName: immediateOwner?.name ?? null,
          toolName: summary.name,
          command: summary.command,
          filePath: summary.filePath,
          actionLabelsById,
        });
      }
      await attributionGuard.handleAgentPermissionBefore(payload, ctx);

      if (payload.request?.id && payload.agent?.id) {
        const blockedByGuard = blockedPermissionRequestIds.delete(payload.request.id);
        try {
          const agent = payload.agent;
          let snapLabels: Readonly<Record<string, string>> | null = null;
          let snapMetadata: Readonly<Record<string, unknown>> | null = agent.metadata;
          let snapTitle: string | null = agent.title;
          if (ctx.paseo?.agents?.ref) {
            try {
              const handle = ctx.paseo.agents.ref(agent.id);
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
              ctx.paseo,
            )
            .catch(() => null);
          const effectiveWsId = resolvedOwner?.workspaceId ?? agent.workspaceId ?? null;
          const [host, wsSnap] = await Promise.all([
            ensureHostIdentity(ctx.paseo),
            effectiveWsId
              ? fetchWorkspaceSnapshot(effectiveWsId, ctx.paseo)
              : Promise.resolve(null),
          ]);
          const harness = extractAgentHarnessSnapshot(snapMetadata);
          const parentAgentId =
            agent.parentAgentId?.trim() || snapLabels?.["paseo.parent-agent-id"]?.trim() || null;
          const wsSoundOverride = wsSnap
            ? parseWorkspaceSoundOverrideMetadata(wsSnap.metadata)
            : effectiveWsId
              ? (workspaceSoundMetaCache.get(effectiveWsId)?.workspaceOverride ?? null)
              : null;
          soundAlertHub.emitPermissionAlert({
            agentId: agent.id,
            request: payload.request as PermissionRequestLike,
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
        } catch {
          // Ignore sound alert emission errors in permission hook
        }
      }
    },
  );
  const removeAgentPermissionAfter = server.addHook(
    "agent.permission.after",
    async (payload, ctx) => {
      if (!payload.agent?.id) return;
      if (payload.agent.background || namingManager.isInternalAgent(payload.agent)) {
        return;
      }
      triageMonitor.recordPermissionAfter(payload.agent.id, payload.resolution);
      try {
        const meta = pendingPermissionMetaByRequestId.get(payload.requestId);
        if (meta) {
          pendingPermissionMetaByRequestId.delete(payload.requestId);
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
    const { agent, turnId } = payload;
    if (!agent) return;
    if (agent.background || namingManager.isInternalAgent(agent)) {
      return;
    }
    triageMonitor.markAgentLive(agent.id);
    triageMonitor.clearLiveIssueForAgent(agent.id);
    if (agent.cwd) {
      usageLedger.registerRepoDirectory(agent.cwd);
    }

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

    if (
      (cachedSettings.naming.enabled || cachedSettings.naming.projectOverrides.length > 0) &&
      context.paseo?.agents?.ref
    ) {
      void (async () => {
        try {
          const handle = context.paseo.agents.ref(agent.id);
          const tl = await handle.timeline
            ?.refetch?.({ direction: "tail", limit: 1, wholeTurns: true })
            .catch(() => null);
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
              paseo: context.paseo,
            });
          }
        } catch {
          // Ignore early turn-before naming lookup failure
        }
      })();
    }
  });

  const removeAgentTurnAfter = server.addHook("agent.turn.after", async (payload, context) => {
    const { agent, turnId, outcome } = payload;
    if (!agent) return;
    if (agent.background || namingManager.isInternalAgent(agent)) {
      return;
    }
    const exactStartKey = `${agent.id}:${turnId ?? "__active__"}`;
    const activeStartKey = `${agent.id}:__active__`;
    const recordedStartMs =
      turnStartedAtMsByKey.get(exactStartKey) ?? turnStartedAtMsByKey.get(activeStartKey);
    turnStartedAtMsByKey.delete(exactStartKey);
    turnStartedAtMsByKey.delete(activeStartKey);
    const turnDurationMs =
      recordedStartMs !== undefined ? Math.max(0, Date.now() - recordedStartMs) : null;

    triageMonitor.markAgentLive(agent.id);
    triageMonitor.clearLiveIssueForAgent(agent.id);
    const userInterrupted = triageMonitor.consumeRecentUserInterrupt(agent.id);

    let currentUsage = undefined;
    let model: string | null = null;
    let timelinePage: unknown = null;
    let snapLabels: Readonly<Record<string, string>> | null = null;
    let snapMetadata: Readonly<Record<string, unknown>> | null = agent.metadata;
    let snapTitle: string | null = agent.title;

    if (context.paseo?.agents?.ref) {
      try {
        const handle = context.paseo.agents.ref(agent.id);
        const [refreshed, fetchedTimeline] = await Promise.all([
          handle.refresh().catch(() => null),
          handle.timeline?.refetch
            ? handle.timeline
                .refetch({ direction: "tail", limit: 1, wholeTurns: true })
                .catch(() => null)
            : Promise.resolve(null),
        ]);
        const snap = refreshed?.agent ?? handle.current?.() ?? null;
        currentUsage = snap?.lastUsage ?? undefined;
        model = snap?.model ?? snap?.runtimeInfo?.model ?? null;
        if (snap?.labels && Object.keys(snap.labels).length > 0) {
          snapLabels = snap.labels;
        }
        if (snap?.metadata && Object.keys(snap.metadata).length > 0) {
          snapMetadata = snap.metadata;
        }
        if (snap?.title) {
          snapTitle = snap.title;
        }
        timelinePage = fetchedTimeline;
      } catch {
        // Ignore snapshot/timeline inspection errors
      }
    }

    const { owner, workspaceId, cwd } = await attributionGuard.resolveAgentEffectiveOwner(
      {
        id: agent.id,
        workspaceId: agent.workspaceId,
        cwd: agent.cwd,
        title: snapTitle,
        parentAgentId: agent.parentAgentId,
        metadata: snapMetadata,
        labels: snapLabels,
      },
      context.paseo,
    );

    const effectiveCwd = cwd || agent.cwd;
    const effectiveWorkspaceId = workspaceId ?? agent.workspaceId;
    let branch: string | null = null;
    if (effectiveCwd) {
      usageLedger.registerRepoDirectory(effectiveCwd);
      const gitInfo = await gitConfigurator.inspectGitDirectory(effectiveCwd);
      branch = gitInfo.currentBranch;
    }

    const artifacts = extractTurnArtifacts(timelinePage, turnId, effectiveCwd);
    const outcomeKind = outcome?.kind ?? "completed";
    const outcomeErrorMessage =
      outcome && outcome.kind === "failed"
        ? (outcome.error?.message ?? null)
        : artifacts.errorMessage;
    const classification = classifyTurnStop({
      outcomeKind,
      errorMessage: outcomeErrorMessage,
      assistantText: artifacts.assistantText,
      toolCallCount: artifacts.toolCallCount,
      hasAssistantMessage: artifacts.hasAssistantMessage,
      userInterrupted,
    });

    try {
      usageLedger.recordTurnEnd({
        agentId: agent.id,
        turnId,
        owner,
        workspaceId: effectiveWorkspaceId,
        branch,
        provider: agent.provider,
        model,
        currentUsage,
        outcome: outcomeKind,
        promptPreview: artifacts.promptPreview,
        resultSummary: artifacts.resultSummary,
        changedFiles: artifacts.changedFiles,
        toolCallCount: artifacts.toolCallCount,
        prUrl: artifacts.prUrl,
        stopKind: classification.stopKind,
        asksUser: classification.asksUser,
        nudgeKind: classification.nudgeKind,
        nudgeQuote: classification.nudgeQuote,
        quotaResetAt: classification.quotaResetAt,
      });
    } catch (error) {
      console.error("[TeamCollab] Failed to record turn usage:", error);
    }

    // Async budget threshold evaluation (non-blocking)
    try {
      triageMonitor.evaluateAndNotifyBudgets({
        ownerId: owner?.id ?? null,
        ownerName: owner?.name ?? null,
        workspaceId: effectiveWorkspaceId ?? null,
      });
    } catch {
      // Ignore budget alert evaluation failure
    }

    // Real-time sound alert emission
    try {
      const [host, wsSnap] = await Promise.all([
        ensureHostIdentity(context.paseo),
        effectiveWorkspaceId
          ? fetchWorkspaceSnapshot(effectiveWorkspaceId, context.paseo)
          : Promise.resolve(null),
      ]);
      const harness = extractAgentHarnessSnapshot(snapMetadata);
      const parentAgentId =
        agent.parentAgentId?.trim() || snapLabels?.["paseo.parent-agent-id"]?.trim() || null;
      const wsSoundOverride = wsSnap
        ? parseWorkspaceSoundOverrideMetadata(wsSnap.metadata)
        : effectiveWorkspaceId
          ? (workspaceSoundMetaCache.get(effectiveWorkspaceId)?.workspaceOverride ?? null)
          : null;
      soundAlertHub.emitTurnStopAlert({
        agentId: agent.id,
        turnId,
        stopKind: classification.stopKind,
        prUrl: artifacts.prUrl,
        nudgeKind: classification.nudgeKind,
        durationMs: turnDurationMs,
        hostId: host.hostId,
        hostLabel: host.hostLabel,
        workspaceId: effectiveWorkspaceId ?? null,
        workspaceName: wsSnap?.name ?? wsSnap?.title ?? null,
        projectName: wsSnap?.projectName ?? null,
        branch: branch ?? wsSnap?.branch ?? null,
        workspaceLabels: wsSnap?.labels ?? [],
        workspaceOverride: wsSoundOverride,
        hostSettingsRevision: cachedSoundSettingsRevision,
        agentTitle: resolveEffectiveAgentTitle(snapTitle, snapMetadata),
        isSubagent: Boolean(parentAgentId),
        isBackground: Boolean(agent.background),
        agentHarnessRole: harness?.role ?? null,
        owner,
      });
    } catch {
      // Ignore sound alert emission failure
    }

    triageMonitor.bumpRevision();
    markSnapshotBriefsDirty();

    // If workspace owner changed while this turn was running, reload session now for the next turn
    await attributionGuard.handleAgentTurnAfterReloadIfNeeded(agent.id, context.paseo);

    // Trigger deferred naming for blank-created workspace/agent on first captured user prompt
    namingManager.handleAgentTurnPrompt({
      agent: {
        id: agent.id,
        workspaceId: effectiveWorkspaceId ?? null,
        parentAgentId: agent.parentAgentId,
        cwd: effectiveCwd || agent.cwd,
        title: snapTitle,
        background: Boolean(agent.background),
        metadata: (snapMetadata ?? {}) as Record<string, unknown>,
      },
      prompt: artifacts.promptPreview,
      paseo: context.paseo,
    });
  });

  const clearAgentTurnTiming = (agentId: string) => {
    const prefix = `${agentId}:`;
    for (const key of Array.from(turnStartedAtMsByKey.keys())) {
      if (key.startsWith(prefix)) {
        turnStartedAtMsByKey.delete(key);
      }
    }
  };

  const removeAgentCloseAfter = server.addHook("agent.close.after", async ({ agent }) => {
    if (!agent) return;
    clearAgentTurnTiming(agent.id);
    triageMonitor.markAgentGone(agent.id);
    attributionGuard.forgetAgent(agent.id);
    namingManager.forgetAgent(agent.id);
    usageLedger.forgetAgent(agent.id);
  });

  const removeAgentArchiveAfter = server.addHook("agent.archive.after", async ({ agent }) => {
    if (!agent) return;
    clearAgentTurnTiming(agent.id);
    triageMonitor.markAgentGone(agent.id);
    attributionGuard.markAgentGone(agent.id);
    namingManager.forgetAgent(agent.id);
    usageLedger.forgetAgent(agent.id);
  });

  return () => {
    unsubscribeSettings();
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
    workspaceSoundMetaCache.clear();
    triageMonitor.dispose();
    cacheWarmth.clearCache();
    usageLedger.close();
  };
}
