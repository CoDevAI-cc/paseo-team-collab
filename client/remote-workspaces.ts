import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { PluginAgentSnapshot, PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import {
  getPaseoClient,
  useAgents,
  useHosts,
  useProjects,
  useWorkspaces,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import {
  parseWorkspaceOwnerMetadata,
  type MemberTodayBrief,
  type TeamCollabPolicies,
  type TeamCollabWorkspaceAssignOutput,
  type TeamMemberProfile,
  type WorkspaceGuardState,
  type WorkspaceOwnerMetadata,
  type WorkspaceUsageBrief,
} from "../shared/contracts.js";
import {
  makeWorkspaceKey,
  type SidebarAgentStatus,
  type SidebarWorkspaceItem,
} from "../shared/sidebar-model.js";
import {
  getTeamCollabHostEntry,
  refreshHostSnapshot,
  useTeamCollabHosts,
  type TeamCollabHostEntry,
} from "./host-registry.js";
import { readLocalHostIds, useSidebarPreferences } from "./web.js";
import { useRosterRefreshVersion } from "./workspace-store.js";

type PaseoClientInstance = ReturnType<typeof getPaseoClient>;
type PaseoWorkspaceEntry = Awaited<
  ReturnType<PaseoClientInstance["workspaces"]["list"]>
>["entries"][number];

interface ProviderOptionEntry {
  id: string;
  label: string;
}

interface ProviderModelEntry {
  id: string;
  label: string;
  aliases?: string[];
  thinkingOptions?: ProviderOptionEntry[];
  thinkingSet?: number;
}

interface ProviderDescriptorEntry {
  provider: string;
  label?: string;
  models?: ProviderModelEntry[];
}

interface ProviderSnapshotShape {
  entries?: ProviderDescriptorEntry[];
  compactSnapshot?: {
    entries?: ProviderDescriptorEntry[];
    thinkingSets?: Array<{ options?: ProviderOptionEntry[] }>;
  };
}

interface ResolvedProviderCatalog {
  label: string | null;
  models: Map<string, { label: string; thinking: Map<string, string> }>;
}

interface ProjectedWorkspaceMeta {
  id: string;
  hostId: string;
  title: string;
  defaultName: string;
  projectId: string;
  projectName: string;
  projectKind: PluginWorkspaceSnapshot["projectKind"];
  branch: string | null;
  directory: string;
  kind: PluginWorkspaceSnapshot["kind"];
  indicator: PluginWorkspaceSnapshot["indicator"];
  labels: readonly string[];
  createdAt: string | null;
  lastPromptAt: string | null;
  statusEnteredAt: string | null;
}

interface ProjectedAgentMeta {
  id: string;
  parentAgentId: string | null;
  provider: string;
  model: string | null;
  thinkingOptionId: string | null;
  status: PluginAgentSnapshot["status"];
  attentionReason: PluginAgentSnapshot["attentionReason"];
  lastActivityAt: string;
  updatedAt: string;
  createdAt: string;
  owner: WorkspaceOwnerMetadata | null;
}

interface AggregatedAgentInfo {
  agentStatus: SidebarAgentStatus;
  runningAgentCount: number;
  provider: string | null;
  model: string | null;
  thinkingOptionId: string | null;
  lastActivityAtMs: number;
  fallbackOwner: WorkspaceOwnerMetadata | null;
}

interface OptimisticOwnerEntry {
  owner: WorkspaceOwnerMetadata | null;
  isWorktree?: boolean;
  updatedAtMs: number;
}

const optimisticOwnersByKey = new Map<string, OptimisticOwnerEntry>();
const optimisticListeners = new Set<() => void>();
let optimisticVersion = 0;

function emitOptimisticChange(): void {
  optimisticVersion += 1;
  for (const listener of optimisticListeners) {
    listener();
  }
}

function subscribeOptimisticOwners(listener: () => void): () => void {
  optimisticListeners.add(listener);
  return () => {
    optimisticListeners.delete(listener);
  };
}

export function setOptimisticCrossHostOwner(
  hostId: string,
  workspaceId: string,
  owner: WorkspaceOwnerMetadata | null,
  isWorktree?: boolean,
): void {
  const key = makeWorkspaceKey(hostId, workspaceId);
  optimisticOwnersByKey.set(key, {
    owner,
    isWorktree,
    updatedAtMs: Date.now(),
  });
  emitOptimisticChange();
}

export async function assignCrossHostWorkspace(
  hostId: string,
  workspaceId: string,
  memberId: string | null,
): Promise<TeamCollabWorkspaceAssignOutput> {
  const entry = getTeamCollabHostEntry(hostId);
  if (!entry) {
    throw new Error(`Team Collab is not active on host ${hostId}`);
  }
  const result = await entry.assignWorkspace(workspaceId, memberId);
  setOptimisticCrossHostOwner(hostId, workspaceId, result.owner, result.isWorktree);
  void refreshHostSnapshot(hostId, [workspaceId]).catch(() => {
    // Snapshot will reconcile on next periodic tick if immediate refresh fails
  });
  return result;
}

interface HostWorkspaceSubscriptionState {
  workspaces: Map<string, PaseoWorkspaceEntry>;
  stop: () => void;
}

const remoteHostStates = new Map<string, HostWorkspaceSubscriptionState>();
const remoteWorkspaceListeners = new Set<() => void>();
let remoteWorkspaceVersion = 0;

function notifyRemoteWorkspaces(): void {
  remoteWorkspaceVersion += 1;
  for (const listener of remoteWorkspaceListeners) {
    listener();
  }
}

function subscribeRemoteWorkspaces(listener: () => void): () => void {
  remoteWorkspaceListeners.add(listener);
  return () => {
    remoteWorkspaceListeners.delete(listener);
  };
}

function watchHostWorkspaces(hostId: string): void {
  const state: HostWorkspaceSubscriptionState = {
    workspaces: new Map(),
    stop: () => {},
  };
  remoteHostStates.set(hostId, state);

  let client: PaseoClientInstance;
  try {
    client = getPaseoClient(hostId);
  } catch {
    remoteHostStates.delete(hostId);
    return;
  }

  void client.workspaces.list({ subscribe: {}, page: { limit: 300 } }).then(
    (result) => {
      if (remoteHostStates.get(hostId) !== state) {
        void result.subscription.release();
        return;
      }
      state.workspaces = new Map(result.entries.map((ws) => [ws.id, ws]));
      reconcileOptimisticWithAuthoritative(hostId, state.workspaces);
      notifyRemoteWorkspaces();

      const unobserve = result.subscription.subscribe({
        snapshot: ({ entries }) => {
          state.workspaces = new Map(entries.map((ws) => [ws.id, ws]));
          reconcileOptimisticWithAuthoritative(hostId, state.workspaces);
          notifyRemoteWorkspaces();
        },
        update: (message) => {
          if (message.type !== "workspace_update") {
            return;
          }
          if (message.payload.kind === "upsert") {
            const ws = message.payload.workspace;
            state.workspaces.set(ws.id, ws);
            reconcileSingleOptimistic(hostId, ws);
          } else {
            state.workspaces.delete(message.payload.id);
            optimisticOwnersByKey.delete(makeWorkspaceKey(hostId, message.payload.id));
          }
          notifyRemoteWorkspaces();
        },
        error: () => {
          if (remoteHostStates.get(hostId) === state) {
            state.stop();
            remoteHostStates.delete(hostId);
            notifyRemoteWorkspaces();
          }
        },
      });

      state.stop = () => {
        unobserve();
        void result.subscription.release();
      };
    },
    () => {
      if (remoteHostStates.get(hostId) === state) {
        remoteHostStates.delete(hostId);
      }
    },
  );
}

function reconcileSingleOptimistic(hostId: string, ws: PaseoWorkspaceEntry): void {
  const key = makeWorkspaceKey(hostId, ws.id);
  const optimistic = optimisticOwnersByKey.get(key);
  if (!optimistic) {
    return;
  }
  const authoritative = parseWorkspaceOwnerMetadata(ws.metadata);
  const sameId = (authoritative?.id ?? null) === (optimistic.owner?.id ?? null);
  if (sameId || Date.now() - optimistic.updatedAtMs > 15_000) {
    optimisticOwnersByKey.delete(key);
  }
}

function reconcileOptimisticWithAuthoritative(
  hostId: string,
  map: ReadonlyMap<string, PaseoWorkspaceEntry>,
): void {
  for (const ws of map.values()) {
    reconcileSingleOptimistic(hostId, ws);
  }
}

function syncWatchedHostIds(onlineHostIds: readonly string[]): void {
  const activeSet = new Set(onlineHostIds);
  for (const [hostId, state] of remoteHostStates.entries()) {
    if (!activeSet.has(hostId)) {
      state.stop();
      remoteHostStates.delete(hostId);
    }
  }
  for (const hostId of onlineHostIds) {
    if (!remoteHostStates.has(hostId)) {
      watchHostWorkspaces(hostId);
    }
  }
}

const providerCatalogsByHost = new Map<string, Map<string, ResolvedProviderCatalog>>();
const providerUnsubByHost = new Map<string, () => void>();
const providerListeners = new Set<() => void>();
let providerCatalogVersion = 0;

function notifyProviderCatalogs(): void {
  providerCatalogVersion += 1;
  for (const listener of providerListeners) {
    listener();
  }
}

function subscribeProviderCatalogs(listener: () => void): () => void {
  providerListeners.add(listener);
  return () => {
    providerListeners.delete(listener);
  };
}

function parseProviderCatalog(raw: ProviderSnapshotShape): Map<string, ResolvedProviderCatalog> {
  const map = new Map<string, ResolvedProviderCatalog>();
  const thinkingSets = raw.compactSnapshot?.thinkingSets ?? [];
  const combined = [...(raw.compactSnapshot?.entries ?? []), ...(raw.entries ?? [])];
  for (const entry of combined) {
    if (!entry?.provider) continue;
    const existing = map.get(entry.provider) ?? {
      label: null,
      models: new Map(),
    };
    if (entry.label) {
      existing.label = entry.label;
    }
    for (const model of entry.models ?? []) {
      const options =
        model.thinkingOptions ??
        (model.thinkingSet !== undefined ? thinkingSets[model.thinkingSet]?.options : undefined) ??
        [];
      const modelEntry = {
        label: model.label,
        thinking: new Map(options.map((opt) => [opt.id, opt.label])),
      };
      existing.models.set(model.id, modelEntry);
      for (const alias of model.aliases ?? []) {
        existing.models.set(alias, modelEntry);
      }
    }
    map.set(entry.provider, existing);
  }
  return map;
}

function ensureProviderCatalogLoaded(hostId: string): void {
  if (providerUnsubByHost.has(hostId)) {
    return;
  }
  let client: PaseoClientInstance;
  try {
    client = getPaseoClient(hostId);
  } catch {
    return;
  }

  const loadSnapshot = () => {
    void client.providers.snapshot().then(
      (snap) => {
        providerCatalogsByHost.set(
          hostId,
          parseProviderCatalog(snap as unknown as ProviderSnapshotShape),
        );
        notifyProviderCatalogs();
      },
      () => {
        // Provider catalog is optional enrichment
      },
    );
  };

  let unsub = () => {};
  try {
    unsub = client.providers.subscribe(loadSnapshot);
  } catch {
    // Snapshot-only fallback
  }
  providerUnsubByHost.set(hostId, unsub);
  loadSnapshot();
}

function formatFallbackIdentifier(raw: string): string {
  return raw.replace(/[-_]+/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function resolveAgentReadableLabels(
  hostId: string,
  provider: string | null,
  model: string | null,
  thinkingOptionId: string | null,
): {
  agentLabel: string | null;
  modelLabel: string | null;
  thinkingLabel: string | null;
} {
  if (!provider) {
    return { agentLabel: null, modelLabel: null, thinkingLabel: null };
  }
  const hostCatalog = providerCatalogsByHost.get(hostId);
  const prov = hostCatalog?.get(provider);
  const modelMeta = model ? prov?.models.get(model) : undefined;
  return {
    agentLabel: prov?.label ?? formatFallbackIdentifier(provider),
    modelLabel: modelMeta?.label ?? model,
    thinkingLabel: thinkingOptionId
      ? (modelMeta?.thinking.get(thinkingOptionId) ?? formatFallbackIdentifier(thinkingOptionId))
      : null,
  };
}

function parseIsoMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function maxTimestampMs(candidates: readonly (string | number | null | undefined)[]): number {
  let best = 0;
  for (const val of candidates) {
    const ms = typeof val === "number" ? val : parseIsoMs(val);
    if (ms > best) {
      best = ms;
    }
  }
  return best;
}

function deriveFallbackGuardState(params: {
  workspaceId: string;
  isWorktree: boolean;
  projectKind: PluginWorkspaceSnapshot["projectKind"];
  owner: WorkspaceOwnerMetadata | null;
  policies: TeamCollabPolicies | null;
}): WorkspaceGuardState | null {
  const { workspaceId, isWorktree, projectKind, owner, policies } = params;
  if (!policies) {
    return null;
  }
  const isSharedMainCheckout = projectKind === "git" && !isWorktree;
  if (!owner && policies.blockUnclaimedGitCommitPush) {
    return {
      workspaceId,
      isWorktree,
      isSharedMainCheckout,
      commitPushBlocked: true,
      blockReason: "unclaimed_workspace",
    };
  }
  if (isSharedMainCheckout && !policies.allowSharedLocalCheckoutCommit) {
    return {
      workspaceId,
      isWorktree,
      isSharedMainCheckout: true,
      commitPushBlocked: true,
      blockReason: "shared_main_checkout",
    };
  }
  return {
    workspaceId,
    isWorktree,
    isSharedMainCheckout,
    commitPushBlocked: false,
    blockReason: "none",
  };
}

export function usePeriodicHostSnapshotRefresh(intervalMs = 30_000): void {
  const teamHosts = useTeamCollabHosts();
  const rosterRefreshVersion = useRosterRefreshVersion();

  const hostIdsKey = useMemo(
    () =>
      teamHosts
        .map((h) => h.hostId ?? "")
        .filter(Boolean)
        .sort()
        .join(","),
    [teamHosts],
  );

  useEffect(() => {
    for (const entry of teamHosts) {
      if (entry.latestSnapshot === null) {
        void entry.fetchSnapshot().catch(() => {});
      }
    }
  }, [teamHosts]);

  useEffect(() => {
    if (rosterRefreshVersion === 0) {
      return;
    }
    for (const entry of teamHosts) {
      void entry.fetchSnapshot().catch(() => {});
    }
  }, [rosterRefreshVersion, teamHosts]);

  useEffect(() => {
    if (intervalMs <= 0) {
      return;
    }
    const timer = setInterval(() => {
      const ids = hostIdsKey ? hostIdsKey.split(",") : [];
      for (const id of ids) {
        void refreshHostSnapshot(id).catch(() => {});
      }
    }, intervalMs);
    return () => {
      clearInterval(timer);
    };
  }, [hostIdsKey, intervalMs]);
}

export interface AggregatedSidebarData {
  readonly items: readonly SidebarWorkspaceItem[];
  readonly workspaceRefsByKey: ReadonlyMap<string, WorkspaceRef>;
  readonly membersByHost: ReadonlyMap<string, readonly TeamMemberProfile[]>;
  readonly memberTodayByHost: ReadonlyMap<string, ReadonlyMap<string, MemberTodayBrief>>;
  readonly allEnabledMembers: readonly TeamMemberProfile[];
  readonly primaryHostEntry: TeamCollabHostEntry | null;
  readonly connectedHostCount: number;
  readonly localHostIds: ReadonlySet<string>;
}

const visibleWorkspacePredicate = (ws: PluginWorkspaceSnapshot): boolean =>
  !ws.background && !ws.archivingAt;

const projectWorkspaceGroup = (ws: PluginWorkspaceSnapshot) => {
  const payload: ProjectedWorkspaceMeta = {
    id: ws.id,
    hostId: ws.hostId,
    title: ws.title ?? ws.name,
    defaultName: ws.name,
    projectId: ws.projectId,
    projectName: ws.projectDisplayName,
    projectKind: ws.projectKind,
    branch: ws.branch,
    directory: ws.directory,
    kind: ws.kind,
    indicator: ws.indicator,
    labels: ws.labels,
    createdAt: ws.createdAt,
    lastPromptAt: ws.lastPromptAt,
    statusEnteredAt: ws.statusEnteredAt,
  };
  return {
    key: ws.ref.key,
    title: JSON.stringify(payload),
  };
};

const visibleAgentPredicate = (ag: PluginAgentSnapshot): boolean =>
  !ag.background && ag.status !== "closed";

const projectAgentGroup = (ag: PluginAgentSnapshot) => {
  const payload: ProjectedAgentMeta = {
    id: ag.id,
    parentAgentId: ag.parentAgentId,
    provider: ag.provider,
    model: ag.model,
    thinkingOptionId: ag.thinkingOptionId,
    status: ag.status,
    attentionReason: ag.attentionReason,
    lastActivityAt: ag.lastActivityAt,
    updatedAt: ag.updatedAt,
    createdAt: ag.createdAt,
    owner: parseWorkspaceOwnerMetadata(ag.metadata),
  };
  return {
    key: `${ag.workspace.key}\u0000${ag.id}`,
    title: JSON.stringify(payload),
  };
};

export function useAggregatedSidebarWorkspaces(refreshIntervalMs = 30_000): AggregatedSidebarData {
  usePeriodicHostSnapshotRefresh(refreshIntervalMs);

  const hosts = useHosts();
  const teamHosts = useTeamCollabHosts();
  const [prefs] = useSidebarPreferences();

  const onlineHostIds = useMemo(
    () => hosts.filter((h) => h.status === "online").map((h) => h.serverId),
    [hosts],
  );
  const onlineHostKey = useMemo(() => [...onlineHostIds].sort().join(","), [onlineHostIds]);

  const remoteVersion = useSyncExternalStore(
    subscribeRemoteWorkspaces,
    () => remoteWorkspaceVersion,
    () => remoteWorkspaceVersion,
  );
  const catalogVersion = useSyncExternalStore(
    subscribeProviderCatalogs,
    () => providerCatalogVersion,
    () => providerCatalogVersion,
  );
  const optimisticVer = useSyncExternalStore(
    subscribeOptimisticOwners,
    () => optimisticVersion,
    () => optimisticVersion,
  );

  useEffect(() => {
    const list = onlineHostKey ? onlineHostKey.split(",") : [];
    syncWatchedHostIds(list);
    for (const hostId of list) {
      ensureProviderCatalogLoaded(hostId);
    }
  }, [onlineHostKey]);

  const projectGroups = useProjects({
    groupBy: (proj) => ({ key: proj.ref.key, title: proj.displayName }),
  });

  const workspaceGroups = useWorkspaces({
    where: visibleWorkspacePredicate,
    groupBy: projectWorkspaceGroup,
  });

  const agentGroups = useAgents({
    where: visibleAgentPredicate,
    orderBy: ["lastActivityAt", "desc"],
    groupBy: projectAgentGroup,
  });

  const localHostIds = useMemo(() => readLocalHostIds(), [onlineHostKey]);

  const hostLabelMap = useMemo(() => new Map(hosts.map((h) => [h.serverId, h.label])), [hosts]);

  const projectNameByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const grp of projectGroups) {
      if (grp.title) {
        map.set(grp.key, grp.title);
      }
    }
    return map;
  }, [projectGroups]);

  const agentsByWorkspaceKey = useMemo(() => {
    const buckets = new Map<string, ProjectedAgentMeta[]>();
    for (const grp of agentGroups) {
      if (!grp.title) continue;
      const sepIdx = grp.key.indexOf("\u0000");
      if (sepIdx <= 0) continue;
      const wsKey = grp.key.slice(0, sepIdx);
      try {
        const parsed = JSON.parse(grp.title) as ProjectedAgentMeta;
        let list = buckets.get(wsKey);
        if (!list) {
          list = [];
          buckets.set(wsKey, list);
        }
        list.push(parsed);
      } catch {
        // Ignore malformed projection
      }
    }

    const result = new Map<string, AggregatedAgentInfo>();
    for (const [wsKey, list] of buckets.entries()) {
      let runningCount = 0;
      let hasPermissionWait = false;
      let mainAgent: ProjectedAgentMeta | null = null;
      let fallbackOwner: WorkspaceOwnerMetadata | null = null;

      for (const ag of list) {
        if (ag.status === "running" || ag.status === "initializing") {
          runningCount += 1;
        }
        if (ag.attentionReason === "permission") {
          hasPermissionWait = true;
        }
        if (!mainAgent && !ag.parentAgentId) {
          mainAgent = ag;
        }
        if (!fallbackOwner && ag.owner) {
          fallbackOwner = ag.owner;
        }
      }
      if (!mainAgent && list.length > 0) {
        mainAgent = list[0];
      }

      let agentStatus: SidebarAgentStatus = "idle";
      if (hasPermissionWait) {
        agentStatus = "needs_input";
      } else if (
        runningCount > 0 ||
        mainAgent?.status === "running" ||
        mainAgent?.status === "initializing"
      ) {
        agentStatus = "running";
      } else if (mainAgent?.status === "error" || mainAgent?.attentionReason === "error") {
        agentStatus = "error";
      }

      result.set(wsKey, {
        agentStatus,
        runningAgentCount: runningCount,
        provider: mainAgent?.provider ?? null,
        model: mainAgent?.model ?? null,
        thinkingOptionId: mainAgent?.thinkingOptionId ?? null,
        lastActivityAtMs: maxTimestampMs([
          mainAgent?.lastActivityAt,
          mainAgent?.updatedAt,
          mainAgent?.createdAt,
        ]),
        fallbackOwner,
      });
    }
    return result;
  }, [agentGroups]);

  const {
    teamHostById,
    membersByHost,
    memberTodayByHost,
    usageByHostAndWs,
    guardByHostAndWs,
    policiesByHost,
    allEnabledMembers,
    primaryHostEntry,
  } = useMemo(() => {
    const hostMap = new Map<string, TeamCollabHostEntry>();
    const membersMap = new Map<string, readonly TeamMemberProfile[]>();
    const todayMap = new Map<string, ReadonlyMap<string, MemberTodayBrief>>();
    const usageMap = new Map<string, ReadonlyMap<string, WorkspaceUsageBrief>>();
    const guardMap = new Map<string, ReadonlyMap<string, WorkspaceGuardState>>();
    const policyMap = new Map<string, TeamCollabPolicies>();
    const dedupedMembers = new Map<string, TeamMemberProfile>();

    let primary: TeamCollabHostEntry | null = null;

    for (const entry of teamHosts) {
      if (!primary) {
        primary = entry;
      }
      if (entry.hostId && localHostIds.has(entry.hostId)) {
        primary = entry;
      }
      if (!entry.hostId) {
        continue;
      }
      hostMap.set(entry.hostId, entry);
      const snap = entry.latestSnapshot;
      if (!snap) {
        continue;
      }
      membersMap.set(entry.hostId, snap.members);
      policyMap.set(entry.hostId, snap.policies);
      todayMap.set(entry.hostId, new Map(snap.memberToday.map((item) => [item.ownerId, item])));
      usageMap.set(
        entry.hostId,
        new Map(snap.workspaceUsage.map((item) => [item.workspaceId, item])),
      );
      guardMap.set(
        entry.hostId,
        new Map(snap.workspaceGuards.map((item) => [item.workspaceId, item])),
      );
      for (const m of snap.members) {
        if (m.enabled !== false && !dedupedMembers.has(m.id)) {
          dedupedMembers.set(m.id, m);
        }
      }
    }

    const sortedEnabledMembers = Array.from(dedupedMembers.values()).sort(
      (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
    );

    return {
      teamHostById: hostMap,
      membersByHost: membersMap,
      memberTodayByHost: todayMap,
      usageByHostAndWs: usageMap,
      guardByHostAndWs: guardMap,
      policiesByHost: policyMap,
      allEnabledMembers: sortedEnabledMembers,
      primaryHostEntry: primary,
    };
  }, [localHostIds, teamHosts]);

  const pinnedSet = useMemo(() => new Set(prefs.pinnedKeys), [prefs.pinnedKeys]);

  const { items, workspaceRefsByKey } = useMemo(() => {
    void remoteVersion;
    void catalogVersion;
    void optimisticVer;

    const refsMap = new Map<string, WorkspaceRef>();
    const projectedByKey = new Map<string, ProjectedWorkspaceMeta>();

    for (const grp of workspaceGroups) {
      const ref = grp.items[0];
      if (ref) {
        refsMap.set(grp.key, ref);
      }
      if (grp.title) {
        try {
          projectedByKey.set(grp.key, JSON.parse(grp.title) as ProjectedWorkspaceMeta);
        } catch {
          // Ignore malformed entry
        }
      }
    }

    // Include any remote workspaces discovered directly via getPaseoClient(hostId).workspaces.list
    for (const [hostId, hostState] of remoteHostStates.entries()) {
      for (const ws of hostState.workspaces.values()) {
        if (ws.background || ws.archivingAt) {
          continue;
        }
        const key = makeWorkspaceKey(hostId, ws.id);
        if (!refsMap.has(key)) {
          refsMap.set(key, {
            kind: "workspace",
            key,
            hostId,
            id: ws.id,
          });
        }
      }
    }

    const builtItems: SidebarWorkspaceItem[] = [];

    for (const [key, ref] of refsMap.entries()) {
      const { hostId, id: workspaceId } = ref;
      const projected = projectedByKey.get(key) ?? null;
      const liveRemote = remoteHostStates.get(hostId)?.workspaces.get(workspaceId) ?? null;

      if (liveRemote?.background || liveRemote?.archivingAt) {
        continue;
      }

      const teamCollabEnabledOnHost = teamHostById.has(hostId);
      const hostName = hostLabelMap.get(hostId) ?? hostId;

      const rawKind = liveRemote?.workspaceKind ?? projected?.kind ?? "directory";
      const optimistic = optimisticOwnersByKey.get(key);
      const isWorktree = optimistic?.isWorktree ?? rawKind === "worktree";

      const git = liveRemote?.gitRuntime ?? null;
      const gitExtended = git as {
        hasUncommittedChanges?: boolean | null;
      } | null;
      const gitDirty = Boolean(git?.isDirty ?? gitExtended?.hasUncommittedChanges ?? false);
      const gitAhead = git?.aheadOfOrigin ?? git?.aheadBehind?.ahead ?? 0;
      const gitBehind = git?.behindOfOrigin ?? git?.aheadBehind?.behind ?? 0;
      const branch = git?.currentBranch ?? projected?.branch ?? null;

      const projectRefKey = makeWorkspaceKey(
        hostId,
        liveRemote?.projectId ?? projected?.projectId ?? "",
      );
      const projectName =
        projectNameByKey.get(projectRefKey) ??
        liveRemote?.projectDisplayName ??
        projected?.projectName ??
        null;

      const cwd = liveRemote?.workspaceDirectory ?? projected?.directory ?? null;
      const title = liveRemote?.title ?? liveRemote?.name ?? projected?.title ?? workspaceId;
      const labels = liveRemote?.labels ?? projected?.labels ?? [];

      const agentInfo = agentsByWorkspaceKey.get(key) ?? null;

      let owner: WorkspaceOwnerMetadata | null = null;
      if (optimistic !== undefined) {
        owner = optimistic.owner;
      } else if (liveRemote) {
        owner = parseWorkspaceOwnerMetadata(liveRemote.metadata);
      } else if (agentInfo?.fallbackOwner) {
        owner = agentInfo.fallbackOwner;
      }

      const usage = usageByHostAndWs.get(hostId)?.get(workspaceId) ?? null;
      const hostPolicies = policiesByHost.get(hostId) ?? null;
      let guard = guardByHostAndWs.get(hostId)?.get(workspaceId) ?? null;

      // Reconcile guard immediately if workspace was just claimed or unclaimed optimistically
      if (teamCollabEnabledOnHost) {
        if (!guard) {
          guard = deriveFallbackGuardState({
            workspaceId,
            isWorktree,
            projectKind: liveRemote?.projectKind ?? projected?.projectKind ?? "git",
            owner,
            policies: hostPolicies,
          });
        } else if (owner !== null && guard.blockReason === "unclaimed_workspace") {
          guard = deriveFallbackGuardState({
            workspaceId,
            isWorktree,
            projectKind: liveRemote?.projectKind ?? projected?.projectKind ?? "git",
            owner,
            policies: hostPolicies,
          });
        } else if (
          owner === null &&
          hostPolicies?.blockUnclaimedGitCommitPush &&
          !guard.commitPushBlocked
        ) {
          guard = {
            workspaceId,
            isWorktree,
            isSharedMainCheckout: guard.isSharedMainCheckout,
            commitPushBlocked: true,
            blockReason: "unclaimed_workspace",
          };
        }
      }

      let agentStatus: SidebarAgentStatus = agentInfo?.agentStatus ?? "idle";
      if (agentStatus === "idle" && projected) {
        if (projected.indicator === "needs_input") {
          agentStatus = "needs_input";
        } else if (projected.indicator === "running") {
          agentStatus = "running";
        } else if (projected.indicator === "failed") {
          agentStatus = "error";
        }
      }

      const runningAgentCount = agentInfo?.runningAgentCount ?? (agentStatus === "running" ? 1 : 0);

      const { agentLabel, modelLabel, thinkingLabel } = resolveAgentReadableLabels(
        hostId,
        agentInfo?.provider ?? null,
        agentInfo?.model ?? null,
        agentInfo?.thinkingOptionId ?? null,
      );

      const createdAtMs = maxTimestampMs([liveRemote?.createdAt, projected?.createdAt]);
      const lastActivityAtMs = maxTimestampMs([
        liveRemote?.activityAt,
        liveRemote?.lastUserMessageAt,
        projected?.lastPromptAt,
        projected?.statusEnteredAt,
        agentInfo?.lastActivityAtMs,
        usage?.lastTurnAt,
        createdAtMs,
      ]);

      builtItems.push({
        key,
        hostId,
        workspaceId,
        hostName,
        teamCollabEnabledOnHost,
        title,
        projectId: liveRemote?.projectId ?? projected?.projectId ?? null,
        projectName,
        branch,
        cwd,
        isWorktree,
        gitDirty,
        gitAhead: gitAhead > 0 ? gitAhead : 0,
        gitBehind: gitBehind > 0 ? gitBehind : 0,
        owner,
        guard,
        usage,
        agentStatus,
        runningAgentCount,
        agentLabel,
        modelLabel,
        thinkingLabel,
        labels,
        createdAtMs,
        lastActivityAtMs,
        pinned: pinnedSet.has(key),
      });
    }

    return {
      items: builtItems,
      workspaceRefsByKey: refsMap,
    };
  }, [
    agentsByWorkspaceKey,
    catalogVersion,
    guardByHostAndWs,
    hostLabelMap,
    optimisticVer,
    pinnedSet,
    policiesByHost,
    projectNameByKey,
    remoteVersion,
    teamHostById,
    usageByHostAndWs,
    workspaceGroups,
  ]);

  const connectedHostCount = useMemo(
    () => Math.max(onlineHostIds.length, hosts.length),
    [hosts.length, onlineHostIds.length],
  );

  return {
    items,
    workspaceRefsByKey,
    membersByHost,
    memberTodayByHost,
    allEnabledMembers,
    primaryHostEntry,
    connectedHostCount,
    localHostIds,
  };
}
