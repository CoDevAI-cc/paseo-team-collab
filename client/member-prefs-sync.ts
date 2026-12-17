import {
  cloneMemberOrderRecord,
  computeMemberPrefsUpdatedAt,
  hasNonEmptyBotDockOrder,
  hasNonEmptyWorkspaceOrder,
  isIncomingTimestampStrictlyNewer,
  mergeMemberSyncedPreferences,
  mergeMemberSyncedPreferencesAcrossHosts,
  nextMonotonicIsoTimestamp,
  normalizeMemberPrefsKey,
  normalizeMemberSyncedPreferences,
  normalizePrimaryBotKey,
  removeOfflineMemberPrefsStashEntry,
  resolvePreferredPrimaryBotKey,
  upsertOfflineMemberPrefsStash,
  type MemberSyncedPreferences,
  type OfflineMemberPrefsStashEntry,
} from "../shared/contracts.js";
import {
  getTeamCollabHosts,
  notifyTeamBotsChanged,
  type TeamCollabHostEntry,
} from "./host-registry.js";
import {
  applyRemoteMemberSyncedPrefs,
  getSidebarPreferences,
  isSidebarDevicePreferencesReady,
  subscribeLocalMemberPrefsEdit,
  type RemoteMemberSyncedPrefsPatch,
  type SidebarPreferences,
} from "./web.js";

const BROADCAST_DEBOUNCE_MS = 150;

let lastObservedMemberKey: string | null = null;
let latestOnlineHostIds: ReadonlySet<string> | null = null;
let subscriptionCleanup: (() => void) | null = null;

const debounceTimersByMember = new Map<string, ReturnType<typeof setTimeout>>();
const latestSeqByMember = new Map<string, number>();
const lastPushedKeyByMember = new Map<string, string>();
const inFlightPromises = new Set<Promise<unknown>>();

function trackInFlight<T>(promise: Promise<T>): Promise<T> {
  inFlightPromises.add(promise);
  return promise.finally(() => {
    inFlightPromises.delete(promise);
  });
}

function getCapableOnlineHosts(
  hostEntries: readonly TeamCollabHostEntry[] = getTeamCollabHosts(),
  onlineHostIds: ReadonlySet<string> | null = latestOnlineHostIds,
): TeamCollabHostEntry[] {
  return hostEntries.filter((host) => {
    if (!host.hostId || typeof host.saveMemberPrefs !== "function") {
      return false;
    }
    if (onlineHostIds !== null) {
      return onlineHostIds.has(host.hostId);
    }
    return true;
  });
}

function buildCapableHostKey(hosts: readonly TeamCollabHostEntry[]): string {
  return hosts
    .map((host) => host.hostId ?? "")
    .filter(Boolean)
    .sort()
    .join(",");
}

export interface SaveCrossHostMemberPrefsResult {
  reconciled: MemberSyncedPreferences | null;
  succeededHostIds: Set<string>;
  failedHostIds: Set<string>;
}

function hasAnySyncedDomainTimestamp(
  prefs: Pick<
    MemberSyncedPreferences,
    "botDockUpdatedAt" | "workspaceOrderUpdatedAt" | "primaryBotUpdatedAt"
  >,
): boolean {
  return Boolean(
    prefs.botDockUpdatedAt || prefs.workspaceOrderUpdatedAt || prefs.primaryBotUpdatedAt,
  );
}

function buildMemberPrefsLagSig(
  prefs: Pick<
    MemberSyncedPreferences,
    "botDockUpdatedAt" | "workspaceOrderUpdatedAt" | "primaryBotUpdatedAt"
  >,
  hostKey: string,
): string {
  return `${prefs.botDockUpdatedAt ?? ""}|${prefs.workspaceOrderUpdatedAt ?? ""}|${prefs.primaryBotUpdatedAt ?? ""}|${hostKey}`;
}

function buildSyncedPrefsFromSidebar(
  memberKey: string,
  prefs: SidebarPreferences,
  stampLegacyNonEmptyNowIso?: string,
): MemberSyncedPreferences {
  const botDockUpdatedAt =
    prefs.botDockUpdatedAt ??
    (stampLegacyNonEmptyNowIso && hasNonEmptyBotDockOrder(prefs)
      ? stampLegacyNonEmptyNowIso
      : null);
  const workspaceOrderUpdatedAt =
    prefs.workspaceOrderUpdatedAt ??
    (stampLegacyNonEmptyNowIso && hasNonEmptyWorkspaceOrder(prefs)
      ? stampLegacyNonEmptyNowIso
      : null);

  return normalizeMemberSyncedPreferences({
    memberId: memberKey,
    pinnedBotKeys: prefs.pinnedBotKeys,
    botOrder: prefs.botOrder,
    botDockUpdatedAt,
    pinnedKeys: prefs.pinnedKeys,
    pinnedOrder: prefs.pinnedOrder,
    workspaceOrder: prefs.workspaceOrder,
    sectionOrder: prefs.sectionOrder,
    workspaceOrderUpdatedAt,
    primaryBotKey: prefs.primaryBotKey,
    primaryBotUpdatedAt: prefs.primaryBotUpdatedAt,
    updatedAt: computeMemberPrefsUpdatedAt(
      botDockUpdatedAt,
      workspaceOrderUpdatedAt,
      undefined,
      prefs.primaryBotUpdatedAt,
    ),
  });
}

function toDomainPatch(
  source: MemberSyncedPreferences | null,
  activeKey: string | null,
): RemoteMemberSyncedPrefsPatch {
  if (!source) {
    return {
      pinnedBotKeys: [],
      botOrder: [],
      botDockUpdatedAt: null,
      pinnedKeys: [],
      pinnedOrder: [],
      workspaceOrder: {},
      sectionOrder: {},
      workspaceOrderUpdatedAt: null,
      primaryBotKey: null,
      primaryBotUpdatedAt: null,
      syncedPrefsMemberId: activeKey,
    };
  }
  return {
    pinnedBotKeys: [...source.pinnedBotKeys],
    botOrder: [...source.botOrder],
    botDockUpdatedAt: source.botDockUpdatedAt,
    pinnedKeys: [...source.pinnedKeys],
    pinnedOrder: [...source.pinnedOrder],
    workspaceOrder: cloneMemberOrderRecord(source.workspaceOrder),
    sectionOrder: cloneMemberOrderRecord(source.sectionOrder),
    workspaceOrderUpdatedAt: source.workspaceOrderUpdatedAt,
    primaryBotKey: source.primaryBotKey ?? null,
    primaryBotUpdatedAt: source.primaryBotUpdatedAt ?? null,
    syncedPrefsMemberId: activeKey,
  };
}

function hostMatchesOrExceeds(
  hostRecord: MemberSyncedPreferences | null,
  target: Pick<
    MemberSyncedPreferences,
    "botDockUpdatedAt" | "workspaceOrderUpdatedAt" | "primaryBotUpdatedAt"
  >,
): boolean {
  return (
    !isIncomingTimestampStrictlyNewer(
      hostRecord?.botDockUpdatedAt ?? null,
      target.botDockUpdatedAt,
    ) &&
    !isIncomingTimestampStrictlyNewer(
      hostRecord?.workspaceOrderUpdatedAt ?? null,
      target.workspaceOrderUpdatedAt,
    ) &&
    !isIncomingTimestampStrictlyNewer(
      hostRecord?.primaryBotUpdatedAt ?? null,
      target.primaryBotUpdatedAt,
    )
  );
}

function stashUnsyncedPayload(payload: MemberSyncedPreferences): void {
  const local = getSidebarPreferences();
  const currentActiveKey = normalizeMemberPrefsKey(local.defaultMemberId);
  const entry: OfflineMemberPrefsStashEntry = {
    ...payload,
    stashedAt: new Date().toISOString(),
  };
  applyRemoteMemberSyncedPrefs({
    offlineMemberPrefsStash: upsertOfflineMemberPrefsStash(
      local.offlineMemberPrefsStash,
      entry,
      currentActiveKey,
    ),
  });
}

export function ensureMemberPrefsSyncSubscription(): void {
  if (subscriptionCleanup !== null) {
    return;
  }
  subscriptionCleanup = subscribeLocalMemberPrefsEdit(() => {
    const local = getSidebarPreferences();
    const activeKey = normalizeMemberPrefsKey(local.defaultMemberId);
    if (!activeKey) {
      return;
    }
    lastPushedKeyByMember.delete(activeKey);
    scheduleLocalMemberPrefsBroadcast(activeKey);
  });
}

export async function saveCrossHostMemberPrefsDetailed(
  targetPrefs: MemberSyncedPreferences,
): Promise<SaveCrossHostMemberPrefsResult> {
  const succeededHostIds = new Set<string>();
  const failedHostIds = new Set<string>();
  const memberKey = normalizeMemberPrefsKey(targetPrefs.memberId);
  if (!memberKey) {
    return { reconciled: null, succeededHostIds, failedHostIds };
  }
  const payload = normalizeMemberSyncedPreferences({
    ...targetPrefs,
    memberId: memberKey,
  });
  if (!hasAnySyncedDomainTimestamp(payload)) {
    return { reconciled: null, succeededHostIds, failedHostIds };
  }

  const seq = (latestSeqByMember.get(memberKey) ?? 0) + 1;
  latestSeqByMember.set(memberKey, seq);

  const runPromise = (async (): Promise<SaveCrossHostMemberPrefsResult> => {
    const capableHosts = getCapableOnlineHosts();
    if (capableHosts.length === 0) {
      lastPushedKeyByMember.delete(memberKey);
      stashUnsyncedPayload(payload);
      return { reconciled: null, succeededHostIds, failedHostIds };
    }

    const settled = await Promise.allSettled(
      capableHosts.map(async (host) => {
        const res = await host.saveMemberPrefs!(payload);
        return { hostId: host.hostId!, prefs: res.prefs };
      }),
    );
    const serverResults: MemberSyncedPreferences[] = [];
    for (let idx = 0; idx < settled.length; idx += 1) {
      const res = settled[idx]!;
      const hostId = capableHosts[idx]?.hostId;
      if (res.status === "fulfilled") {
        if (hostId) succeededHostIds.add(hostId);
        serverResults.push(res.value.prefs);
      } else if (hostId) {
        failedHostIds.add(hostId);
      }
    }

    if (serverResults.length === 0) {
      lastPushedKeyByMember.delete(memberKey);
      stashUnsyncedPayload(payload);
      return { reconciled: null, succeededHostIds, failedHostIds };
    }

    const reconciled =
      mergeMemberSyncedPreferencesAcrossHosts([payload, ...serverResults]) ?? payload;

    const latestLocal = getSidebarPreferences();
    const currentActiveKey = normalizeMemberPrefsKey(latestLocal.defaultMemberId);
    const isSeqCurrent = seq === latestSeqByMember.get(memberKey);
    const isMemberActive = currentActiveKey === memberKey;
    const patch: RemoteMemberSyncedPrefsPatch = {};
    let primaryPulledBack = false;

    // Dual stale guard (R4): apply domain pull-backs only when both request seq and active member match
    if (isSeqCurrent && isMemberActive) {
      if (
        isIncomingTimestampStrictlyNewer(latestLocal.botDockUpdatedAt, reconciled.botDockUpdatedAt)
      ) {
        patch.pinnedBotKeys = [...reconciled.pinnedBotKeys];
        patch.botOrder = [...reconciled.botOrder];
        patch.botDockUpdatedAt = reconciled.botDockUpdatedAt;
        patch.syncedPrefsMemberId = memberKey;
      }
      if (
        isIncomingTimestampStrictlyNewer(
          latestLocal.workspaceOrderUpdatedAt,
          reconciled.workspaceOrderUpdatedAt,
        )
      ) {
        patch.pinnedKeys = [...reconciled.pinnedKeys];
        patch.pinnedOrder = [...reconciled.pinnedOrder];
        patch.workspaceOrder = cloneMemberOrderRecord(reconciled.workspaceOrder);
        patch.sectionOrder = cloneMemberOrderRecord(reconciled.sectionOrder);
        patch.workspaceOrderUpdatedAt = reconciled.workspaceOrderUpdatedAt;
        patch.syncedPrefsMemberId = memberKey;
      }
      if (
        isIncomingTimestampStrictlyNewer(
          latestLocal.primaryBotUpdatedAt,
          reconciled.primaryBotUpdatedAt,
        )
      ) {
        patch.primaryBotKey = reconciled.primaryBotKey;
        patch.primaryBotUpdatedAt = reconciled.primaryBotUpdatedAt;
        patch.syncedPrefsMemberId = memberKey;
        primaryPulledBack = true;
      }
    }

    const existingStashed = latestLocal.offlineMemberPrefsStash[memberKey];
    if (serverResults.length < capableHosts.length) {
      lastPushedKeyByMember.delete(memberKey);
      patch.offlineMemberPrefsStash = upsertOfflineMemberPrefsStash(
        latestLocal.offlineMemberPrefsStash,
        {
          ...reconciled,
          stashedAt: new Date().toISOString(),
        },
        currentActiveKey,
      );
    } else if (
      isSeqCurrent &&
      existingStashed &&
      hostMatchesOrExceeds(reconciled, existingStashed)
    ) {
      patch.offlineMemberPrefsStash = removeOfflineMemberPrefsStashEntry(
        latestLocal.offlineMemberPrefsStash,
        memberKey,
      );
    }

    if (Object.keys(patch).length > 0) {
      applyRemoteMemberSyncedPrefs(patch);
    }

    if (succeededHostIds.size > 0 && (payload.primaryBotUpdatedAt !== null || primaryPulledBack)) {
      notifyTeamBotsChanged();
    }

    return { reconciled, succeededHostIds, failedHostIds };
  })();

  return trackInFlight(runPromise);
}

export async function saveCrossHostMemberPrefs(
  targetPrefs: MemberSyncedPreferences,
): Promise<MemberSyncedPreferences | null> {
  const result = await saveCrossHostMemberPrefsDetailed(targetPrefs);
  return result.reconciled;
}

export async function publishPrimaryBotPreference(
  memberId: string,
  primaryBotKey: string | null,
  preferredUpdatedAt?: string | null,
  options?: { clearOnlyIfMatchesKey?: string },
): Promise<SaveCrossHostMemberPrefsResult> {
  const memberKey = normalizeMemberPrefsKey(memberId);
  if (!memberKey) {
    return {
      reconciled: null,
      succeededHostIds: new Set(),
      failedHostIds: new Set(),
    };
  }
  const normalizedKey = normalizePrimaryBotKey(primaryBotKey);
  const local = getSidebarPreferences();
  const activeKey = normalizeMemberPrefsKey(local.defaultMemberId);
  const matchGuard = normalizePrimaryBotKey(options?.clearOnlyIfMatchesKey);
  if (normalizedKey === null && matchGuard) {
    const currentSynced =
      activeKey === memberKey ? local : (local.offlineMemberPrefsStash[memberKey] ?? null);
    const currentPreferred = currentSynced
      ? resolvePreferredPrimaryBotKey({
          primaryBotKey: currentSynced.primaryBotKey,
          primaryBotUpdatedAt: currentSynced.primaryBotUpdatedAt,
        })
      : undefined;
    const onlineSyncedList = getTeamCollabHosts()
      .map((host) =>
        host.latestSnapshot?.memberPrefs?.find(
          (p) => normalizeMemberPrefsKey(p.memberId) === memberKey,
        ),
      )
      .filter((p): p is MemberSyncedPreferences => Boolean(p));
    const remoteMerged = mergeMemberSyncedPreferencesAcrossHosts(onlineSyncedList);
    const remotePreferred = remoteMerged
      ? resolvePreferredPrimaryBotKey({
          primaryBotKey: remoteMerged.primaryBotKey,
          primaryBotUpdatedAt: remoteMerged.primaryBotUpdatedAt,
        })
      : undefined;
    const effectivePreferred = remotePreferred !== undefined ? remotePreferred : currentPreferred;
    if (effectivePreferred !== undefined && effectivePreferred !== matchGuard) {
      return {
        reconciled: null,
        succeededHostIds: new Set(),
        failedHostIds: new Set(),
      };
    }
  }
  const prevTs =
    activeKey === memberKey
      ? local.primaryBotUpdatedAt
      : (local.offlineMemberPrefsStash[memberKey]?.primaryBotUpdatedAt ?? null);
  const nextTs = nextMonotonicIsoTimestamp(prevTs, preferredUpdatedAt ?? null);
  lastPushedKeyByMember.delete(memberKey);

  if (activeKey === memberKey) {
    applyRemoteMemberSyncedPrefs({
      primaryBotKey: normalizedKey,
      primaryBotUpdatedAt: nextTs,
      syncedPrefsMemberId: memberKey,
    });
    const fullPayload = buildSyncedPrefsFromSidebar(memberKey, getSidebarPreferences());
    return saveCrossHostMemberPrefsDetailed(fullPayload);
  }

  const primaryOnlyPayload = normalizeMemberSyncedPreferences({
    memberId: memberKey,
    pinnedBotKeys: [],
    botOrder: [],
    botDockUpdatedAt: null,
    pinnedKeys: [],
    pinnedOrder: [],
    workspaceOrder: {},
    sectionOrder: {},
    workspaceOrderUpdatedAt: null,
    primaryBotKey: normalizedKey,
    primaryBotUpdatedAt: nextTs,
    updatedAt: nextTs,
  });
  return saveCrossHostMemberPrefsDetailed(primaryOnlyPayload);
}

export function scheduleLocalMemberPrefsBroadcast(memberKey: string): void {
  const key = normalizeMemberPrefsKey(memberKey);
  if (!key) {
    return;
  }
  const existingTimer = debounceTimersByMember.get(key);
  if (existingTimer !== undefined) {
    clearTimeout(existingTimer);
  }
  const timer = setTimeout(() => {
    debounceTimersByMember.delete(key);
    const local = getSidebarPreferences();
    const currentActiveKey = normalizeMemberPrefsKey(local.defaultMemberId);
    if (currentActiveKey === key) {
      const payload = buildSyncedPrefsFromSidebar(key, local);
      if (hasAnySyncedDomainTimestamp(payload)) {
        void saveCrossHostMemberPrefs(payload);
      }
      return;
    }
    // R8: if member switched before debounce fired, broadcast from stashed member snapshot
    const stashed = local.offlineMemberPrefsStash[key];
    if (stashed) {
      void saveCrossHostMemberPrefs(stashed);
    }
  }, BROADCAST_DEBOUNCE_MS);
  debounceTimersByMember.set(key, timer);
}

export function reconcileMemberPrefsForSession(params: {
  actingMemberId: string | null;
  onlineHostIds: ReadonlySet<string>;
  hostEntries?: readonly TeamCollabHostEntry[];
}): void {
  ensureMemberPrefsSyncSubscription();
  latestOnlineHostIds = new Set(params.onlineHostIds);

  if (!isSidebarDevicePreferencesReady()) {
    return;
  }

  const hostEntries = params.hostEntries ?? getTeamCollabHosts();
  const activeKey = normalizeMemberPrefsKey(params.actingMemberId);
  let local = getSidebarPreferences();
  const localOwnerKey = normalizeMemberPrefsKey(local.syncedPrefsMemberId);

  const remoteMapByMember = new Map<string, MemberSyncedPreferences[]>();
  for (const entry of hostEntries) {
    if (!entry.hostId || !params.onlineHostIds.has(entry.hostId)) {
      continue;
    }
    for (const rawPref of entry.latestSnapshot?.memberPrefs ?? []) {
      const key = normalizeMemberPrefsKey(rawPref.memberId);
      if (!key) {
        continue;
      }
      const list = remoteMapByMember.get(key) ?? [];
      list.push(rawPref);
      remoteMapByMember.set(key, list);
    }
  }

  const capableHosts = getCapableOnlineHosts(hostEntries, params.onlineHostIds);
  const hostKey = buildCapableHostKey(capableHosts);
  const canMigrateLegacy =
    capableHosts.length > 0 && capableHosts.every((host) => host.latestSnapshot !== null);

  // R1: Member switch guard (stash & attempt upload for outgoing member before loading incoming)
  const memberSwitched =
    (lastObservedMemberKey !== null && lastObservedMemberKey !== activeKey) ||
    (localOwnerKey !== null && localOwnerKey !== activeKey);

  if (memberSwitched) {
    const outgoingKey = localOwnerKey ?? lastObservedMemberKey;
    let hadPendingDebounce = false;
    if (outgoingKey) {
      const pendingTimer = debounceTimersByMember.get(outgoingKey);
      if (pendingTimer !== undefined) {
        clearTimeout(pendingTimer);
        debounceTimersByMember.delete(outgoingKey);
        hadPendingDebounce = true;
      }
    }

    let nextStash = local.offlineMemberPrefsStash;
    let outgoingPayload: MemberSyncedPreferences | null = null;
    if (outgoingKey && (localOwnerKey === null || localOwnerKey === outgoingKey)) {
      const hasOutgoingData =
        hasNonEmptyBotDockOrder(local) ||
        hasNonEmptyWorkspaceOrder(local) ||
        hasAnySyncedDomainTimestamp(local) ||
        local.primaryBotKey !== null;
      if (hasOutgoingData) {
        const nowIso = new Date().toISOString();
        const candidatePayload = buildSyncedPrefsFromSidebar(outgoingKey, local, nowIso);
        const alreadyStashed = Boolean(nextStash[outgoingKey]);
        const allOnlineHostsAligned =
          capableHosts.length > 0 &&
          capableHosts.every((host) => {
            if (!host.latestSnapshot) {
              return false;
            }
            const hostRec =
              host.latestSnapshot.memberPrefs?.find(
                (p) => normalizeMemberPrefsKey(p.memberId) === outgoingKey,
              ) ?? null;
            return hostMatchesOrExceeds(hostRec, candidatePayload);
          });
        if (hadPendingDebounce || alreadyStashed || !allOnlineHostsAligned) {
          outgoingPayload = candidatePayload;
          nextStash = upsertOfflineMemberPrefsStash(
            nextStash,
            { ...candidatePayload, stashedAt: nowIso },
            activeKey,
          );
        }
      }
    }

    if (activeKey) {
      const remoteForActive = mergeMemberSyncedPreferencesAcrossHosts(
        remoteMapByMember.get(activeKey) ?? [],
      );
      const stashedForActive = nextStash[activeKey] ?? null;
      const mergedForActive =
        stashedForActive && remoteForActive
          ? mergeMemberSyncedPreferences(remoteForActive, stashedForActive)
          : (stashedForActive ?? remoteForActive);
      applyRemoteMemberSyncedPrefs({
        ...toDomainPatch(mergedForActive, activeKey),
        offlineMemberPrefsStash: nextStash,
      });
    } else {
      applyRemoteMemberSyncedPrefs({
        ...toDomainPatch(null, null),
        offlineMemberPrefsStash: nextStash,
      });
    }

    lastObservedMemberKey = activeKey;
    if (outgoingKey && outgoingPayload) {
      lastPushedKeyByMember.delete(outgoingKey);
      void saveCrossHostMemberPrefs(outgoingPayload);
    }
    local = getSidebarPreferences();
  } else {
    lastObservedMemberKey = activeKey;
  }

  if (activeKey) {
    const remoteEntriesForActive = remoteMapByMember.get(activeKey) ?? [];
    const remoteMerged = mergeMemberSyncedPreferencesAcrossHosts(remoteEntriesForActive);
    const stashedForActive = local.offlineMemberPrefsStash[activeKey] ?? null;
    const effectiveRemote =
      stashedForActive && remoteMerged
        ? mergeMemberSyncedPreferences(remoteMerged, stashedForActive)
        : (remoteMerged ?? stashedForActive);

    const patch: RemoteMemberSyncedPrefsPatch = {};
    let needsPush = false;
    const migrationIso = new Date().toISOString();

    if (
      effectiveRemote &&
      isIncomingTimestampStrictlyNewer(local.botDockUpdatedAt, effectiveRemote.botDockUpdatedAt)
    ) {
      patch.pinnedBotKeys = [...effectiveRemote.pinnedBotKeys];
      patch.botOrder = [...effectiveRemote.botOrder];
      patch.botDockUpdatedAt = effectiveRemote.botDockUpdatedAt;
      patch.syncedPrefsMemberId = activeKey;
    } else if (
      canMigrateLegacy &&
      (!remoteMerged || !remoteMerged.botDockUpdatedAt) &&
      !local.botDockUpdatedAt &&
      hasNonEmptyBotDockOrder(local)
    ) {
      patch.botDockUpdatedAt = migrationIso;
      patch.syncedPrefsMemberId = activeKey;
      needsPush = true;
    }

    if (
      effectiveRemote &&
      isIncomingTimestampStrictlyNewer(
        local.workspaceOrderUpdatedAt,
        effectiveRemote.workspaceOrderUpdatedAt,
      )
    ) {
      patch.pinnedKeys = [...effectiveRemote.pinnedKeys];
      patch.pinnedOrder = [...effectiveRemote.pinnedOrder];
      patch.workspaceOrder = cloneMemberOrderRecord(effectiveRemote.workspaceOrder);
      patch.sectionOrder = cloneMemberOrderRecord(effectiveRemote.sectionOrder);
      patch.workspaceOrderUpdatedAt = effectiveRemote.workspaceOrderUpdatedAt;
      patch.syncedPrefsMemberId = activeKey;
    } else if (
      canMigrateLegacy &&
      (!remoteMerged || !remoteMerged.workspaceOrderUpdatedAt) &&
      !local.workspaceOrderUpdatedAt &&
      hasNonEmptyWorkspaceOrder(local)
    ) {
      patch.workspaceOrderUpdatedAt = migrationIso;
      patch.syncedPrefsMemberId = activeKey;
      needsPush = true;
    }

    if (
      effectiveRemote &&
      isIncomingTimestampStrictlyNewer(
        local.primaryBotUpdatedAt,
        effectiveRemote.primaryBotUpdatedAt,
      )
    ) {
      patch.primaryBotKey = effectiveRemote.primaryBotKey;
      patch.primaryBotUpdatedAt = effectiveRemote.primaryBotUpdatedAt;
      patch.syncedPrefsMemberId = activeKey;
    }

    if (Object.keys(patch).length > 0) {
      local = applyRemoteMemberSyncedPrefs(patch);
    }

    if (capableHosts.length > 0 && hasAnySyncedDomainTimestamp(local)) {
      let anyHostLags = needsPush;
      if (!anyHostLags) {
        for (const host of capableHosts) {
          const hostRec =
            host.latestSnapshot?.memberPrefs?.find(
              (p) => normalizeMemberPrefsKey(p.memberId) === activeKey,
            ) ?? null;
          if (!hostMatchesOrExceeds(hostRec, local)) {
            anyHostLags = true;
            break;
          }
        }
      }
      if (anyHostLags) {
        const sig = buildMemberPrefsLagSig(local, hostKey);
        if (lastPushedKeyByMember.get(activeKey) !== sig) {
          lastPushedKeyByMember.set(activeKey, sig);
          void saveCrossHostMemberPrefs(buildSyncedPrefsFromSidebar(activeKey, local));
        }
      } else if (local.offlineMemberPrefsStash[activeKey]) {
        const activeStash = local.offlineMemberPrefsStash[activeKey];
        if (hostMatchesOrExceeds(remoteMerged, activeStash)) {
          local = applyRemoteMemberSyncedPrefs({
            offlineMemberPrefsStash: removeOfflineMemberPrefsStashEntry(
              local.offlineMemberPrefsStash,
              activeKey,
            ),
          });
        }
      }
    }
  }

  // Flush any stashed offline member entries once capable hosts are online
  if (capableHosts.length > 0) {
    let cleanedStash: Record<string, OfflineMemberPrefsStashEntry> | null = null;
    for (const [stashedKey, stashedEntry] of Object.entries(local.offlineMemberPrefsStash)) {
      if (stashedKey === activeKey) {
        continue;
      }
      const allHostsSynced = capableHosts.every((host) => {
        const hostRec =
          host.latestSnapshot?.memberPrefs?.find(
            (p) => normalizeMemberPrefsKey(p.memberId) === stashedKey,
          ) ?? null;
        return hostMatchesOrExceeds(hostRec, stashedEntry);
      });
      if (allHostsSynced) {
        cleanedStash = removeOfflineMemberPrefsStashEntry(
          cleanedStash ?? local.offlineMemberPrefsStash,
          stashedKey,
        );
      } else {
        const sig = buildMemberPrefsLagSig(stashedEntry, hostKey);
        if (lastPushedKeyByMember.get(stashedKey) !== sig) {
          lastPushedKeyByMember.set(stashedKey, sig);
          void saveCrossHostMemberPrefs(stashedEntry);
        }
      }
    }
    if (cleanedStash !== null) {
      applyRemoteMemberSyncedPrefs({ offlineMemberPrefsStash: cleanedStash });
    }
  }
}

export async function flushMemberPrefsSyncForTests(): Promise<void> {
  const pendingTimers = Array.from(debounceTimersByMember.entries());
  debounceTimersByMember.clear();
  for (const [key, timer] of pendingTimers) {
    clearTimeout(timer);
    const local = getSidebarPreferences();
    const currentActiveKey = normalizeMemberPrefsKey(local.defaultMemberId);
    if (currentActiveKey === key) {
      const payload = buildSyncedPrefsFromSidebar(key, local);
      if (hasAnySyncedDomainTimestamp(payload)) {
        await saveCrossHostMemberPrefs(payload);
      }
    } else if (local.offlineMemberPrefsStash[key]) {
      await saveCrossHostMemberPrefs(local.offlineMemberPrefsStash[key]);
    }
  }
  while (inFlightPromises.size > 0) {
    await Promise.allSettled(Array.from(inFlightPromises));
  }
}

export function resetMemberPrefsSyncForTests(): void {
  for (const timer of debounceTimersByMember.values()) {
    clearTimeout(timer);
  }
  debounceTimersByMember.clear();
  latestSeqByMember.clear();
  lastPushedKeyByMember.clear();
  inFlightPromises.clear();
  lastObservedMemberKey = null;
  latestOnlineHostIds = null;
  if (subscriptionCleanup !== null) {
    subscriptionCleanup();
    subscriptionCleanup = null;
  }
}
