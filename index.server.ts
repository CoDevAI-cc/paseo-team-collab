import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { AttributionGuard } from "./server/attribution-guard.js";
import { CacheWarmthInspector } from "./server/cache-warmth.js";
import { GitConfigurator } from "./server/git-configurator.js";
import { discoverHostSshKeys, type HostDiscoveryOptions } from "./server/host-discovery.js";
import { LabelColorsReader } from "./server/label-colors.js";
import { SavedViewsStore } from "./server/saved-views-store.js";
import { SecretStore } from "./server/secret-store.js";
import { TriageMonitor } from "./server/triage-monitor.js";
import { UsageLedger } from "./server/usage-ledger.js";
import {
  DEFAULT_CLIENT_NOTIFICATION_FILTER,
  DEFAULT_TEAM_COLLAB_SETTINGS,
  parseWorkspaceOwnerMetadata,
  teamCollabMemberRemoveRpc,
  teamCollabMemberUpsertRpc,
  teamCollabNotificationFilterGetRpc,
  teamCollabNotificationFilterSetRpc,
  teamCollabRosterStatusRpc,
  teamCollabSettings,
  teamCollabSidebarSavedViewsSetRpc,
  teamCollabSidebarSnapshotRpc,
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
} from "./shared/contracts.js";
import { classifyTurnStop, extractTurnArtifacts } from "./shared/turn-classifier.js";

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
  let cachedSettings: TeamCollabSettings = { ...DEFAULT_TEAM_COLLAB_SETTINGS };
  let hasLiveSubscriptionState = false;
  let cachedHostId: string | null = null;
  let snapshotCache: { expiresAt: number; value: TeamCollabSidebarSnapshotOutput } | null = null;
  let snapshotGeneration = 0;

  const invalidateSnapshotCache = () => {
    snapshotGeneration += 1;
    snapshotCache = null;
  };

  const unsubscribeSettings = settingsHandle.subscribe((state) => {
    if (state.status === "ready") {
      hasLiveSubscriptionState = true;
      cachedSettings = { ...DEFAULT_TEAM_COLLAB_SETTINGS, ...state.values };
      invalidateSnapshotCache();
    }
  });

  const initialSettingsReady = settingsHandle
    .read()
    .then((state) => {
      if (!hasLiveSubscriptionState && state.status === "ready") {
        cachedSettings = { ...DEFAULT_TEAM_COLLAB_SETTINGS, ...state.values };
      }
    })
    .catch((error) => {
      console.error("[TeamCollab] Failed to read initial settings:", error);
    });

  const getPolicies = (): TeamCollabPolicies => ({
    enforceWorktreeOnCreate: cachedSettings.enforceWorktreeOnCreate,
    blockUnclaimedGitCommitPush: cachedSettings.blockUnclaimedGitCommitPush,
    allowSharedLocalCheckoutCommit: cachedSettings.allowSharedLocalCheckoutCommit,
    retentionDays: cachedSettings.retentionDays,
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
  const usageLedger = new UsageLedger({
    dataDir: secretStore.dataDir,
    getRetentionDays: () => cachedSettings.retentionDays,
    getRosterMembers: () => secretStore.getEffectiveRoster(cachedSettings.members),
  });
  const cacheWarmth = new CacheWarmthInspector({
    claudeProjectsDirs: options?.claudeProjectsDirs,
  });
  const triageMonitor = new TriageMonitor({
    usageLedger,
    cacheWarmth,
    getPolicies,
    notifications: server.notifications,
  });
  const resolveHostId = async (
    paseo:
      | { hosts?: { list?: () => Promise<{ self?: { serverId?: string } }> } }
      | null
      | undefined,
  ): Promise<string> => {
    let hostId = cachedHostId;
    if (!hostId && paseo?.hosts?.list) {
      try {
        const hostDir = await paseo.hosts.list();
        if (hostDir?.self?.serverId) {
          hostId = hostDir.self.serverId;
          cachedHostId = hostId;
        }
      } catch {
        // Fallback to "local" when connectedHosts is unavailable
      }
    }
    return hostId ?? "local";
  };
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
    invalidateSnapshotCache();
    return synced;
  });

  // 2. Member Upsert RPC (atomic profile + masked credentials + full workspace discovery & refresh)
  server.handle(teamCollabMemberUpsertRpc, async (input, { paseo }) => {
    const updated = secretStore.upsertMember(input.member, input.credentials);
    await attributionGuard.refreshMemberWorktrees(updated.id, paseo);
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
      } catch {
        // Ignore handoff persistence errors
      }
    }
    triageMonitor.bumpRevision();
    invalidateSnapshotCache();
    return assigned;
  });

  // 4b. Sidebar Aggregated Snapshot RPC
  server.handle(teamCollabSidebarSnapshotRpc, async (input, { paseo }) => {
    const requestedWorkspaceIds = input?.workspaceIds;
    const isUnfiltered = requestedWorkspaceIds === undefined;

    if (isUnfiltered && snapshotCache && snapshotCache.expiresAt > Date.now()) {
      return {
        ...snapshotCache.value,
        labelColors: labelColorsReader.read(),
        savedViews: savedViewsStore.list(),
      };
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
    const { memberToday, workspaceUsage } = usageLedger.querySidebarBriefs({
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
      workspaceGuards,
      budgetStatuses,
      handoffs,
    };

    if (isUnfiltered && genAtStart === snapshotGeneration) {
      snapshotCache = {
        expiresAt: Date.now() + SIDEBAR_SNAPSHOT_CACHE_TTL_MS,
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

  // 5. Usage Query RPC
  server.handle(teamCollabUsageQueryRpc, async (input, { paseo }) => {
    try {
      const entries = await listAllWorkspaces(paseo);
      for (const ws of entries) {
        if (ws.archivingAt) continue;
        const dir = ws.workspaceDirectory ?? ws.projectRootPath;
        if (dir) {
          usageLedger.registerRepoDirectory(dir);
        }
      }
    } catch {
      // Ignore workspace discovery errors during query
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

  // Lifecycle Hooks
  const removeWorkspaceCreateBefore = server.addHook("workspace.create.before", (payload, ctx) =>
    attributionGuard.handleWorkspaceCreateBefore(payload, ctx),
  );
  const removeWorkspaceCreateAfter = server.addHook(
    "workspace.create.after",
    async (payload, ctx) => {
      await attributionGuard.handleWorkspaceCreateAfter(payload, ctx);
      invalidateSnapshotCache();
    },
  );
  const removeWorkspaceArchiveAfter = server.addHook(
    "workspace.archive.after",
    async (payload, ctx) => {
      await attributionGuard.handleWorkspaceArchiveAfter(payload, ctx);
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
  const removeAgentCreateBefore = server.addHook("agent.create.before", (payload, ctx) =>
    attributionGuard.handleAgentCreateBefore(payload, ctx),
  );
  const removeAgentCreateAfter = server.addHook("agent.create.after", async ({ agent }) => {
    if (!agent) return;
    triageMonitor.markAgentLive(agent.id);
  });
  const removeAgentOpenBefore = server.addHook("agent.open.before", (payload, ctx) => {
    if (payload.request?.agentId) {
      triageMonitor.markAgentLive(payload.request.agentId);
    }
    return attributionGuard.handleAgentOpenBefore(payload, ctx);
  });
  const removeAgentPermissionBefore = server.addHook("agent.permission.before", (payload, ctx) => {
    if (payload.agent?.id) {
      triageMonitor.markAgentLive(payload.agent.id);
    }
    return attributionGuard.handleAgentPermissionBefore(payload, ctx);
  });
  const removeAgentPermissionAfter = server.addHook("agent.permission.after", async (payload) => {
    if (!payload.agent?.id) return;
    triageMonitor.recordPermissionAfter(payload.agent.id, payload.resolution);
  });

  const removeAgentTurnBefore = server.addHook("agent.turn.before", async (payload, context) => {
    const { agent, turnId } = payload;
    if (!agent) return;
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

    usageLedger.recordTurnStart({
      agentId: agent.id,
      turnId,
      baselineUsage,
    });
  });

  const removeAgentTurnAfter = server.addHook("agent.turn.after", async (payload, context) => {
    const { agent, turnId, outcome } = payload;
    if (!agent) return;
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
        const refreshed = await handle.refresh().catch(() => null);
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

        if (handle.timeline?.refetch) {
          timelinePage = await handle.timeline
            .refetch({ direction: "tail", limit: 1, wholeTurns: true })
            .catch(() => null);
        }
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

    triageMonitor.bumpRevision();
    invalidateSnapshotCache();

    // If workspace owner changed while this turn was running, reload session now for the next turn
    await attributionGuard.handleAgentTurnAfterReloadIfNeeded(agent.id, context.paseo);
  });

  const removeAgentCloseAfter = server.addHook("agent.close.after", async ({ agent }) => {
    if (!agent) return;
    triageMonitor.markAgentGone(agent.id);
    attributionGuard.forgetAgent(agent.id);
    usageLedger.forgetAgent(agent.id);
  });

  const removeAgentArchiveAfter = server.addHook("agent.archive.after", async ({ agent }) => {
    if (!agent) return;
    triageMonitor.markAgentGone(agent.id);
    attributionGuard.forgetAgent(agent.id);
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
    triageMonitor.dispose();
    cacheWarmth.clearCache();
    usageLedger.close();
  };
}
