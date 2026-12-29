import type { PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import {
  DELEGATION_FOOTER_STATE_MAX_IDS,
  DelegationFooterStateSnapshotSchema,
  isDelegationSupersededByFooterState,
  normalizeFooterCutoffAtMs,
} from "../shared/delegation-card-model.js";

const EMPTY_STRING_SET: ReadonlySet<string> = new Set<string>();
const DEFAULT_FOOTER_RPC_TIMEOUT_MS = 10_000;
const DEFAULT_FOOTER_RECONNECT_DELAY_MS = 400;

export interface DelegationFooterHostSnapshot {
  readonly footerCutoffAtMs: number | null;
  readonly footerDelegationIds: ReadonlySet<string>;
  readonly footerCallIds: ReadonlySet<string>;
  readonly footerTaskKeys: ReadonlySet<string>;
}

const EMPTY_HOST_SNAPSHOT: DelegationFooterHostSnapshot = {
  footerCutoffAtMs: null,
  footerDelegationIds: EMPTY_STRING_SET,
  footerCallIds: EMPTY_STRING_SET,
  footerTaskKeys: EMPTY_STRING_SET,
};

interface MutableHostFooterEntry {
  footerCutoffAtMs: number | null;
  delegationIds: Set<string>;
  callIds: Set<string>;
  taskKeys: Set<string>;
  snapshot: DelegationFooterHostSnapshot;
}

const hostEntries = new Map<string, MutableHostFooterEntry>();
const registryListeners = new Set<() => void>();

function normalizeHostKey(hostId: string | null | undefined): string {
  const clean = typeof hostId === "string" ? hostId.trim() : "";
  return clean || "local";
}

function addBoundedFifoSet(target: Set<string>, rawValue: string, maxSize: number): boolean {
  const clean = rawValue.trim();
  if (!clean) {
    return false;
  }
  if (target.has(clean)) {
    return false;
  }
  target.add(clean);
  while (target.size > maxSize) {
    const oldest = target.values().next().value;
    if (oldest === undefined) {
      break;
    }
    target.delete(oldest);
  }
  return true;
}

function ensureHostEntry(hostId: string | null | undefined): MutableHostFooterEntry {
  const key = normalizeHostKey(hostId);
  const existing = hostEntries.get(key);
  if (existing) {
    return existing;
  }
  const created: MutableHostFooterEntry = {
    footerCutoffAtMs: null,
    delegationIds: new Set<string>(),
    callIds: new Set<string>(),
    taskKeys: new Set<string>(),
    snapshot: EMPTY_HOST_SNAPSHOT,
  };
  hostEntries.set(key, created);
  return created;
}

function rebuildHostSnapshot(entry: MutableHostFooterEntry): void {
  entry.snapshot = {
    footerCutoffAtMs: entry.footerCutoffAtMs,
    footerDelegationIds:
      entry.delegationIds.size === 0 ? EMPTY_STRING_SET : new Set<string>(entry.delegationIds),
    footerCallIds: entry.callIds.size === 0 ? EMPTY_STRING_SET : new Set<string>(entry.callIds),
    footerTaskKeys: entry.taskKeys.size === 0 ? EMPTY_STRING_SET : new Set<string>(entry.taskKeys),
  };
}

function notifyRegistryListeners(): void {
  registryListeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // Ignore subscriber error
    }
  });
}

function buildFallbackTaskKey(
  agentId: string | null | undefined,
  taskId: string | null | undefined,
): string | null {
  const cleanAgent = typeof agentId === "string" ? agentId.trim() : "";
  const cleanTask = typeof taskId === "string" ? taskId.trim() : "";
  if (!cleanAgent || !cleanTask) {
    return null;
  }
  return `${cleanAgent}:${cleanTask}`;
}

export function getDelegationFooterRegistrySnapshot(
  hostId?: string | null,
): DelegationFooterHostSnapshot {
  const entry = hostEntries.get(normalizeHostKey(hostId));
  return entry ? entry.snapshot : EMPTY_HOST_SNAPSHOT;
}

export function subscribeDelegationFooterRegistry(listener: () => void): () => void {
  registryListeners.add(listener);
  return () => {
    registryListeners.delete(listener);
  };
}

export function applyDelegationFooterServerState(
  hostId: string | null | undefined,
  rawState: unknown,
): boolean {
  if (!rawState || typeof rawState !== "object" || Array.isArray(rawState)) {
    return false;
  }
  const rec = rawState as Record<string, unknown>;
  if (!("cutoffAtMs" in rec) && !("delegationIds" in rec) && !("callIds" in rec)) {
    return false;
  }
  const parsed = DelegationFooterStateSnapshotSchema.safeParse(rawState);
  if (!parsed.success) {
    return false;
  }
  const entry = ensureHostEntry(hostId);
  let changed = false;

  const nextCutoff = normalizeFooterCutoffAtMs(parsed.data.cutoffAtMs);
  if (nextCutoff !== null && nextCutoff !== entry.footerCutoffAtMs) {
    entry.footerCutoffAtMs = nextCutoff;
    changed = true;
  }

  parsed.data.delegationIds.forEach((id) => {
    if (addBoundedFifoSet(entry.delegationIds, id, DELEGATION_FOOTER_STATE_MAX_IDS)) {
      changed = true;
    }
  });

  parsed.data.callIds.forEach((id) => {
    const clean = id.trim();
    if (clean && clean !== "unknown-call") {
      if (addBoundedFifoSet(entry.callIds, clean, DELEGATION_FOOTER_STATE_MAX_IDS)) {
        changed = true;
      }
    }
  });

  if (changed) {
    rebuildHostSnapshot(entry);
    notifyRegistryListeners();
  }
  return changed;
}

export function registerMountedDelegationFooterCard(params: {
  hostId?: string | null;
  agentId?: string | null;
  delegationId?: string | null;
  callId?: string | null;
  taskId?: string | null;
}): boolean {
  const entry = ensureHostEntry(params.hostId);
  let changed = false;

  const cleanDelId = typeof params.delegationId === "string" ? params.delegationId.trim() : "";
  if (cleanDelId) {
    if (addBoundedFifoSet(entry.delegationIds, cleanDelId, DELEGATION_FOOTER_STATE_MAX_IDS)) {
      changed = true;
    }
  }

  const cleanCallId = typeof params.callId === "string" ? params.callId.trim() : "";
  if (cleanCallId && cleanCallId !== "unknown-call") {
    if (addBoundedFifoSet(entry.callIds, cleanCallId, DELEGATION_FOOTER_STATE_MAX_IDS)) {
      changed = true;
    }
  }

  if (!cleanDelId && (!cleanCallId || cleanCallId === "unknown-call")) {
    const fallbackKey = buildFallbackTaskKey(params.agentId, params.taskId);
    if (fallbackKey) {
      if (addBoundedFifoSet(entry.taskKeys, fallbackKey, DELEGATION_FOOTER_STATE_MAX_IDS)) {
        changed = true;
      }
    }
  }

  if (changed) {
    rebuildHostSnapshot(entry);
    notifyRegistryListeners();
  }
  return changed;
}

export function isInlineDelegationCardSuperseded(params: {
  hostId?: string | null;
  agentId?: string | null;
  delegationId?: string | null;
  callId?: string | null;
  taskId?: string | null;
}): boolean {
  const snap = getDelegationFooterRegistrySnapshot(params.hostId);
  if (
    isDelegationSupersededByFooterState({
      delegationId: params.delegationId,
      callId: params.callId,
      footerDelegationIds: snap.footerDelegationIds,
      footerCallIds: snap.footerCallIds,
    })
  ) {
    return true;
  }
  const cleanDelId = typeof params.delegationId === "string" ? params.delegationId.trim() : "";
  const cleanCallId = typeof params.callId === "string" ? params.callId.trim() : "";
  if (!cleanDelId && (!cleanCallId || cleanCallId === "unknown-call")) {
    const fallbackKey = buildFallbackTaskKey(params.agentId, params.taskId);
    if (fallbackKey && snap.footerTaskKeys.has(fallbackKey)) {
      return true;
    }
  }
  return false;
}

export function adoptLocalDelegationFooterState(targetHostId: string | null | undefined): boolean {
  const cleanTarget = normalizeHostKey(targetHostId);
  if (cleanTarget === "local") {
    return false;
  }
  const localEntry = hostEntries.get("local");
  if (!localEntry) {
    return false;
  }
  const targetEntry = ensureHostEntry(cleanTarget);
  let changed = false;
  if (localEntry.footerCutoffAtMs !== null && targetEntry.footerCutoffAtMs === null) {
    targetEntry.footerCutoffAtMs = localEntry.footerCutoffAtMs;
    changed = true;
  }
  localEntry.delegationIds.forEach((id) => {
    if (addBoundedFifoSet(targetEntry.delegationIds, id, DELEGATION_FOOTER_STATE_MAX_IDS)) {
      changed = true;
    }
  });
  localEntry.callIds.forEach((id) => {
    if (addBoundedFifoSet(targetEntry.callIds, id, DELEGATION_FOOTER_STATE_MAX_IDS)) {
      changed = true;
    }
  });
  localEntry.taskKeys.forEach((key) => {
    if (addBoundedFifoSet(targetEntry.taskKeys, key, DELEGATION_FOOTER_STATE_MAX_IDS)) {
      changed = true;
    }
  });
  if (changed) {
    rebuildHostSnapshot(targetEntry);
    notifyRegistryListeners();
  }
  return changed;
}

export function resetDelegationFooterRegistryForTests(): void {
  hostEntries.clear();
  registryListeners.clear();
}

export interface CreateDelegationFooterSyncSessionOptions {
  getHostId: () => string | null | undefined;
  fetchFooterState?: () => Promise<unknown>;
  subscribeFooterEvents?: (
    onEvent: (event: unknown) => void,
    options: { signal: AbortSignal; onClosed: () => void },
  ) => PluginSubscriptionHandle | null | undefined;
  onStateChanged?: () => void;
  rpcTimeoutMs?: number;
  reconnectRefetchDelayMs?: number;
}

export interface DelegationFooterSyncSession {
  refresh: () => Promise<void>;
  dispose: () => void;
}

export function createDelegationFooterSyncSession(
  options: CreateDelegationFooterSyncSessionOptions,
): DelegationFooterSyncSession {
  const rpcTimeoutMs = Math.max(100, options.rpcTimeoutMs ?? DEFAULT_FOOTER_RPC_TIMEOUT_MS);
  const reconnectDelayMs = Math.max(
    20,
    options.reconnectRefetchDelayMs ?? DEFAULT_FOOTER_RECONNECT_DELAY_MS,
  );

  let disposed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let subscriptionHandle: PluginSubscriptionHandle | null = null;
  const activeRpcTimers = new Set<ReturnType<typeof setTimeout>>();
  const abortController = new AbortController();

  const handleIncoming = (raw: unknown) => {
    if (disposed) {
      return;
    }
    const changed = applyDelegationFooterServerState(options.getHostId(), raw);
    if (changed && !disposed) {
      options.onStateChanged?.();
    }
  };

  const refresh = async (): Promise<void> => {
    if (disposed || typeof options.fetchFooterState !== "function") {
      return;
    }
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      const result = await Promise.race([
        options.fetchFooterState(),
        new Promise<never>((_, reject) => {
          timeoutTimer = setTimeout(() => {
            reject(new Error("Delegation footer state RPC timed out"));
          }, rpcTimeoutMs);
          activeRpcTimers.add(timeoutTimer);
        }),
      ]);
      handleIncoming(result);
    } catch {
      // Silently degrade on older hosts lacking teamCollabBotsDelegationFooterStateRpc
    } finally {
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        activeRpcTimers.delete(timeoutTimer);
      }
    }
  };

  const scheduleReconnectRefresh = () => {
    if (disposed || reconnectTimer !== null || typeof options.fetchFooterState !== "function") {
      return;
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!disposed) {
        void refresh();
      }
    }, reconnectDelayMs);
  };

  if (typeof options.subscribeFooterEvents === "function") {
    try {
      subscriptionHandle =
        options.subscribeFooterEvents(
          (event) => {
            handleIncoming(event);
          },
          {
            signal: abortController.signal,
            onClosed: () => {
              scheduleReconnectRefresh();
            },
          },
        ) ?? null;
      void subscriptionHandle?.ready?.catch(() => {
        scheduleReconnectRefresh();
      });
    } catch {
      subscriptionHandle = null;
    }
  }

  void refresh();

  const dispose = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    abortController.abort();
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    activeRpcTimers.forEach((timer) => {
      clearTimeout(timer);
    });
    activeRpcTimers.clear();
    if (subscriptionHandle) {
      try {
        subscriptionHandle();
      } catch {
        // Ignore unsubscribe error on closed stream
      }
      subscriptionHandle = null;
    }
  };

  return {
    refresh,
    dispose,
  };
}
