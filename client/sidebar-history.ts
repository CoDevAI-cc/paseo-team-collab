import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import {
  NAV_HISTORY_STORAGE_KEY,
  readSessionStorageItem,
  removeSessionStorageItem,
  writeSessionStorageItem,
} from "./web.js";

export const NAV_HISTORY_MAX_ENTRIES = 50;
const NAV_HISTORY_STORAGE_VERSION = 1;
const SHARED_NAV_HISTORY_GLOBAL_KEY = "__TEAM_COLLAB_NAV_HISTORY_V1__";
const SHARED_NAV_SUPPRESSION_GLOBAL_KEY = "__TEAM_COLLAB_NAV_HISTORY_SUPPRESS_DEPTH_V1__";

const VOLATILE_SCREEN_PARAM_KEYS = new Set(["navSeq", "actorMemberId"]);

export type NavHistoryKind = "bot-thread" | "agent" | "workspace" | "screen";

export interface NavHistoryEntry {
  readonly kind: NavHistoryKind;
  readonly key: string;
  readonly hostId?: string;
  readonly title?: string;
  readonly label?: string;
  readonly botId?: string;
  readonly botName?: string;
  readonly threadId?: string;
  readonly archived?: boolean;
  readonly agentId?: string;
  readonly workspaceId?: string;
  readonly screenId?: string;
  readonly params?: Readonly<Record<string, string>>;
  readonly timestamp?: number;
}

export type NavHistoryEntryInput = Omit<NavHistoryEntry, "key"> & {
  readonly key?: string;
};

export type NavHistoryAvailability = (entry: NavHistoryEntry) => boolean;

export interface NavHistoryStorageAdapter {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface NavHistorySnapshot {
  readonly entries: readonly NavHistoryEntry[];
  readonly index: number;
  readonly current: NavHistoryEntry | null;
}

export interface NavHistory {
  visit(entry: NavHistoryEntryInput): NavHistoryEntry | null;
  replaceCurrent(entry: NavHistoryEntryInput): NavHistoryEntry | null;
  updateEntryMeta(
    key: string,
    patch: Partial<
      Pick<NavHistoryEntry, "title" | "label" | "botName" | "threadId" | "archived" | "params">
    >,
  ): void;
  back(isAvailable?: NavHistoryAvailability): NavHistoryEntry | null;
  forward(isAvailable?: NavHistoryAvailability): NavHistoryEntry | null;
  goTo(targetIndex: number, isAvailable?: NavHistoryAvailability): NavHistoryEntry | null;
  canGoBack(isAvailable?: NavHistoryAvailability): boolean;
  canGoForward(isAvailable?: NavHistoryAvailability): boolean;
  peekBack(isAvailable?: NavHistoryAvailability): NavHistoryEntry | null;
  peekForward(isAvailable?: NavHistoryAvailability): NavHistoryEntry | null;
  peekBackIndex(isAvailable?: NavHistoryAvailability): number;
  peekForwardIndex(isAvailable?: NavHistoryAvailability): number;
  getCurrent(): NavHistoryEntry | null;
  getSnapshot(): NavHistorySnapshot;
  subscribe(listener: () => void): () => void;
  clear(): void;
}

export interface CreateNavHistoryOptions {
  maxEntries?: number;
  storageKey?: string;
  storage?: NavHistoryStorageAdapter | null;
}

interface PersistedNavHistoryPayload {
  version: number;
  entries: NavHistoryEntry[];
  index: number;
}

function getDefaultSessionStorageAdapter(): NavHistoryStorageAdapter {
  return {
    getItem: (key) => readSessionStorageItem(key),
    setItem: (key, value) => {
      writeSessionStorageItem(key, value);
    },
    removeItem: (key) => {
      removeSessionStorageItem(key);
    },
  };
}

function cleanOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeParams(raw: unknown): Readonly<Record<string, string>> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const out: Record<string, string> = {};
  let hasAny = false;
  Object.entries(raw as Record<string, unknown>).forEach(([k, v]) => {
    if (typeof v === "string" && v.trim().length > 0) {
      out[k] = v.trim();
      hasAny = true;
    }
  });
  return hasAny ? Object.freeze(out) : undefined;
}

function serializeScreenParams(params: Readonly<Record<string, string>> | undefined): string {
  if (!params) return "";
  const parts = Object.keys(params)
    .filter((k) => !VOLATILE_SCREEN_PARAM_KEYS.has(k) && params[k].length > 0)
    .sort()
    .map((k) => `${k}=${params[k]}`);
  return parts.join("&");
}

export function makeNavHistoryKey(input: NavHistoryEntryInput): string {
  const hostId = cleanOptionalString(input.hostId) ?? "";
  if (input.kind === "workspace") {
    const workspaceId = cleanOptionalString(input.workspaceId) ?? "";
    if (hostId && workspaceId) {
      // Canonical workspace key ignores external ref.key (e.g. JSON-tuple keys) to prevent duplicate stack entries.
      return `ws:${hostId}:${workspaceId}`;
    }
    const explicit = cleanOptionalString(input.key);
    if (explicit) {
      return explicit;
    }
    return `ws:${hostId}:${workspaceId}`;
  }
  const explicit = cleanOptionalString(input.key);
  if (explicit) {
    return explicit;
  }
  switch (input.kind) {
    case "bot-thread": {
      const botId = cleanOptionalString(input.botId) ?? "";
      const threadId = cleanOptionalString(input.threadId) ?? "";
      return `bot:${hostId}:${botId}:${threadId}`;
    }
    case "agent": {
      const agentId = cleanOptionalString(input.agentId) ?? "";
      return `agent:${hostId}:${agentId}`;
    }
    case "screen": {
      const screenId = cleanOptionalString(input.screenId) ?? "";
      const paramPart = serializeScreenParams(input.params);
      return paramPart
        ? `screen:${hostId}:${screenId}:${paramPart}`
        : `screen:${hostId}:${screenId}`;
    }
  }
}

function normalizeEntry(input: NavHistoryEntryInput): NavHistoryEntry | null {
  if (!input || typeof input !== "object") {
    return null;
  }
  const kind = input.kind;
  if (kind !== "bot-thread" && kind !== "agent" && kind !== "workspace" && kind !== "screen") {
    return null;
  }
  const hostId = cleanOptionalString(input.hostId);
  const title = cleanOptionalString(input.title);
  const label = cleanOptionalString(input.label);
  const botId = cleanOptionalString(input.botId);
  const botName = cleanOptionalString(input.botName);
  const threadId = cleanOptionalString(input.threadId);
  const agentId = cleanOptionalString(input.agentId);
  const workspaceId = cleanOptionalString(input.workspaceId);
  const screenId = cleanOptionalString(input.screenId);
  const params = normalizeParams(input.params);
  const archived = typeof input.archived === "boolean" ? input.archived : undefined;
  const timestamp =
    typeof input.timestamp === "number" && Number.isFinite(input.timestamp)
      ? input.timestamp
      : Date.now();

  if (kind === "bot-thread" && !botId) return null;
  if (kind === "agent" && !agentId) return null;
  if (kind === "workspace" && !workspaceId && !cleanOptionalString(input.key)) return null;
  if (kind === "screen" && !screenId) return null;

  const key = makeNavHistoryKey({
    kind,
    key: input.key,
    hostId,
    botId,
    threadId,
    agentId,
    workspaceId,
    screenId,
    params,
  });
  if (!key) return null;

  return Object.freeze({
    kind,
    key,
    ...(hostId ? { hostId } : {}),
    ...(title ? { title } : {}),
    ...(label ? { label } : {}),
    ...(botId ? { botId } : {}),
    ...(botName ? { botName } : {}),
    ...(threadId ? { threadId } : {}),
    ...(archived !== undefined ? { archived } : {}),
    ...(agentId ? { agentId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(screenId ? { screenId } : {}),
    ...(params ? { params } : {}),
    timestamp,
  });
}

function mergeEntryMeta(
  prev: NavHistoryEntry,
  patch: Partial<
    Pick<NavHistoryEntry, "title" | "label" | "botName" | "threadId" | "archived" | "params">
  >,
): NavHistoryEntry | null {
  const title = patch.title !== undefined ? cleanOptionalString(patch.title) : prev.title;
  const label = patch.label !== undefined ? cleanOptionalString(patch.label) : prev.label;
  const botName = patch.botName !== undefined ? cleanOptionalString(patch.botName) : prev.botName;
  const threadId =
    patch.threadId !== undefined ? cleanOptionalString(patch.threadId) : prev.threadId;
  const archived = patch.archived !== undefined ? patch.archived : prev.archived;
  const params = patch.params !== undefined ? normalizeParams(patch.params) : prev.params;

  if (
    title === prev.title &&
    label === prev.label &&
    botName === prev.botName &&
    threadId === prev.threadId &&
    archived === prev.archived &&
    JSON.stringify(params ?? null) === JSON.stringify(prev.params ?? null)
  ) {
    return null;
  }

  return Object.freeze({
    ...prev,
    ...(title ? { title } : { title: undefined }),
    ...(label ? { label } : { label: undefined }),
    ...(botName ? { botName } : { botName: undefined }),
    ...(threadId ? { threadId } : { threadId: undefined }),
    ...(archived !== undefined ? { archived } : { archived: undefined }),
    ...(params ? { params } : { params: undefined }),
  });
}

function stripUndefinedFields(entry: NavHistoryEntry): NavHistoryEntry {
  const out: Record<string, unknown> = {
    kind: entry.kind,
    key: entry.key,
  };
  if (entry.hostId) out.hostId = entry.hostId;
  if (entry.title) out.title = entry.title;
  if (entry.label) out.label = entry.label;
  if (entry.botId) out.botId = entry.botId;
  if (entry.botName) out.botName = entry.botName;
  if (entry.threadId) out.threadId = entry.threadId;
  if (entry.archived !== undefined) out.archived = entry.archived;
  if (entry.agentId) out.agentId = entry.agentId;
  if (entry.workspaceId) out.workspaceId = entry.workspaceId;
  if (entry.screenId) out.screenId = entry.screenId;
  if (entry.params) out.params = entry.params;
  if (typeof entry.timestamp === "number") out.timestamp = entry.timestamp;
  return Object.freeze(out as unknown as NavHistoryEntry);
}

export function stripBotPrefix(title: string, botName: string): string {
  const cleanBot = botName.trim();
  let result = title.trim();
  if (!result || !cleanBot) {
    return result;
  }
  const escapedBot = cleanBot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const prefixRe = new RegExp(`^${escapedBot}\\s*[·:：—\\-/]\\s*`, "i");
  while (prefixRe.test(result)) {
    const next = result.replace(prefixRe, "").trim();
    if (!next || next === result) {
      return next;
    }
    result = next;
  }
  return result;
}

export function getNavHistoryEntryLabel(
  entry: NavHistoryEntry | null,
  options?: { omitBotPrefix?: boolean },
): string | null {
  if (!entry) return null;
  const title = cleanOptionalString(entry.title);
  const label = cleanOptionalString(entry.label);
  const botName = cleanOptionalString(entry.botName);

  if (entry.kind === "bot-thread") {
    const cleanedTitle = title && botName ? stripBotPrefix(title, botName) : title;
    const effectiveTitle = cleanedTitle ? cleanedTitle : undefined;
    if (options?.omitBotPrefix) {
      return effectiveTitle ?? label ?? botName ?? entry.threadId ?? entry.botId ?? null;
    }
    if (botName && effectiveTitle && effectiveTitle !== botName) {
      return `${botName} · ${effectiveTitle}`;
    }
    if (botName && !effectiveTitle) {
      return label ?? botName;
    }
    return effectiveTitle ?? label ?? botName ?? entry.threadId ?? entry.botId ?? null;
  }
  return label ?? title ?? botName ?? entry.workspaceId ?? entry.agentId ?? entry.screenId ?? null;
}

function hydratePersistedState(
  storage: NavHistoryStorageAdapter | null,
  storageKey: string | undefined,
  capacity: number,
): { entries: NavHistoryEntry[]; index: number } {
  if (!storage || !storageKey) {
    return { entries: [], index: -1 };
  }
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) {
      return { entries: [], index: -1 };
    }
    const parsed = JSON.parse(raw) as Partial<PersistedNavHistoryPayload> | null;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.version !== NAV_HISTORY_STORAGE_VERSION ||
      !Array.isArray(parsed.entries)
    ) {
      return { entries: [], index: -1 };
    }
    const validEntries: NavHistoryEntry[] = [];
    parsed.entries.forEach((rawEntry) => {
      const normalized = normalizeEntry(rawEntry as NavHistoryEntryInput);
      if (normalized) {
        validEntries.push(stripUndefinedFields(normalized));
      }
    });
    if (validEntries.length === 0) {
      return { entries: [], index: -1 };
    }
    const rawIndex =
      typeof parsed.index === "number" && Number.isFinite(parsed.index)
        ? Math.trunc(parsed.index)
        : validEntries.length - 1;
    let clampedIndex = Math.max(0, Math.min(rawIndex, validEntries.length - 1));
    let sliced = validEntries;
    if (sliced.length > capacity) {
      const trim = sliced.length - capacity;
      sliced = sliced.slice(trim);
      clampedIndex = Math.max(0, clampedIndex - trim);
    }
    return { entries: sliced, index: clampedIndex };
  } catch {
    return { entries: [], index: -1 };
  }
}

export function createNavHistory(options?: CreateNavHistoryOptions): NavHistory {
  const capacity = Math.max(1, Math.trunc(options?.maxEntries ?? NAV_HISTORY_MAX_ENTRIES));
  const storageKey = options?.storageKey;
  let storage: NavHistoryStorageAdapter | null = null;
  if (options?.storage !== undefined) {
    storage = options.storage;
  } else if (storageKey) {
    storage = getDefaultSessionStorageAdapter();
  }

  const initial = hydratePersistedState(storage, storageKey, capacity);
  let entries: NavHistoryEntry[] = initial.entries;
  let index = initial.index;
  const listeners = new Set<() => void>();

  const buildSnapshot = (nextEntries: NavHistoryEntry[], nextIndex: number): NavHistorySnapshot =>
    Object.freeze({
      entries: Object.freeze([...nextEntries]),
      index: nextIndex,
      current: nextIndex >= 0 && nextIndex < nextEntries.length ? nextEntries[nextIndex] : null,
    });

  let snapshot: NavHistorySnapshot = buildSnapshot(entries, index);

  const persist = () => {
    if (!storage || !storageKey) return;
    try {
      if (entries.length === 0) {
        storage.removeItem(storageKey);
        return;
      }
      const payload: PersistedNavHistoryPayload = {
        version: NAV_HISTORY_STORAGE_VERSION,
        entries,
        index,
      };
      storage.setItem(storageKey, JSON.stringify(payload));
    } catch {
      // Smoothly degrade to in-memory state when sessionStorage throws (quota, privacy mode, etc.)
    }
  };

  const commit = (
    nextEntries: NavHistoryEntry[],
    nextIndex: number,
    opts?: { skipPersist?: boolean },
  ) => {
    entries = nextEntries;
    index = nextIndex;
    snapshot = buildSnapshot(entries, index);
    if (!opts?.skipPersist) {
      persist();
    }
    listeners.forEach((listener) => {
      listener();
    });
  };

  const findBackIndex = (isAvailable?: NavHistoryAvailability): number => {
    for (let i = index - 1; i >= 0; i -= 1) {
      const candidate = entries[i];
      if (!isAvailable || isAvailable(candidate)) {
        return i;
      }
    }
    return -1;
  };

  const findForwardIndex = (isAvailable?: NavHistoryAvailability): number => {
    for (let i = index + 1; i < entries.length; i += 1) {
      const candidate = entries[i];
      if (!isAvailable || isAvailable(candidate)) {
        return i;
      }
    }
    return -1;
  };

  return {
    visit(input: NavHistoryEntryInput): NavHistoryEntry | null {
      const normalized = normalizeEntry(input);
      if (!normalized) {
        return null;
      }

      if (index >= 0 && entries[index]?.key === normalized.key) {
        const merged = mergeEntryMeta(entries[index], normalized);
        if (!merged) {
          return entries[index];
        }
        const updated = [...entries];
        updated[index] = stripUndefinedFields(merged);
        commit(updated, index);
        return updated[index];
      }

      let nextEntries = entries.slice(0, index + 1);
      if (nextEntries.length > 0 && nextEntries[nextEntries.length - 1].key === normalized.key) {
        const prev = nextEntries[nextEntries.length - 1];
        const merged = mergeEntryMeta(prev, normalized);
        nextEntries[nextEntries.length - 1] = stripUndefinedFields(merged ?? normalized);
        commit(nextEntries, nextEntries.length - 1);
        return nextEntries[nextEntries.length - 1];
      }

      const cleanEntry = stripUndefinedFields(normalized);
      nextEntries.push(cleanEntry);
      if (nextEntries.length > capacity) {
        nextEntries = nextEntries.slice(nextEntries.length - capacity);
      }
      commit(nextEntries, nextEntries.length - 1);
      return cleanEntry;
    },

    replaceCurrent(input: NavHistoryEntryInput): NavHistoryEntry | null {
      const normalized = normalizeEntry(input);
      if (!normalized) {
        return null;
      }
      const cleanEntry = stripUndefinedFields(normalized);
      if (index < 0 || index >= entries.length) {
        commit([cleanEntry], 0);
        return cleanEntry;
      }
      const prev = entries[index];
      const matchesLeft = index > 0 && entries[index - 1].key === cleanEntry.key;
      const matchesRight = index + 1 < entries.length && entries[index + 1].key === cleanEntry.key;
      // Collapse adjacent duplicates on either (or both) sides while keeping remaining back/forward entries intact.
      if (matchesLeft || matchesRight) {
        let merged = cleanEntry;
        let headEnd = index;
        let tailStart = index + 1;
        if (matchesLeft) {
          const left = entries[index - 1];
          merged = stripUndefinedFields(mergeEntryMeta(left, merged) ?? left);
          headEnd = index - 1;
        }
        if (matchesRight) {
          const right = entries[index + 1];
          merged = stripUndefinedFields(mergeEntryMeta(right, merged) ?? right);
          tailStart = index + 2;
        }
        const collapsed = [...entries.slice(0, headEnd), merged, ...entries.slice(tailStart)];
        commit(collapsed, headEnd);
        return collapsed[headEnd];
      }
      if (prev.key === cleanEntry.key) {
        const merged = mergeEntryMeta(prev, cleanEntry);
        if (!merged) {
          return prev;
        }
        const updated = [...entries];
        updated[index] = stripUndefinedFields(merged);
        commit(updated, index);
        return updated[index];
      }
      const updated = [...entries];
      updated[index] = cleanEntry;
      commit(updated, index);
      return cleanEntry;
    },

    updateEntryMeta(key, patch) {
      const cleanKey = cleanOptionalString(key);
      if (!cleanKey) return;
      let changed = false;
      const nextEntries = entries.map((entry) => {
        if (entry.key !== cleanKey) {
          return entry;
        }
        const merged = mergeEntryMeta(entry, patch);
        if (!merged) {
          return entry;
        }
        changed = true;
        return stripUndefinedFields(merged);
      });
      if (changed) {
        commit(nextEntries, index);
      }
    },

    back(isAvailable?: NavHistoryAvailability): NavHistoryEntry | null {
      const targetIdx = findBackIndex(isAvailable);
      if (targetIdx < 0) {
        return null;
      }
      commit(entries, targetIdx);
      return entries[targetIdx];
    },

    forward(isAvailable?: NavHistoryAvailability): NavHistoryEntry | null {
      const targetIdx = findForwardIndex(isAvailable);
      if (targetIdx < 0) {
        return null;
      }
      commit(entries, targetIdx);
      return entries[targetIdx];
    },

    goTo(targetIndex: number, isAvailable?: NavHistoryAvailability): NavHistoryEntry | null {
      if (!Number.isFinite(targetIndex)) {
        return null;
      }
      const idx = Math.trunc(targetIndex);
      if (idx < 0 || idx >= entries.length) {
        return null;
      }
      const candidate = entries[idx];
      if (isAvailable && !isAvailable(candidate)) {
        return null;
      }
      if (idx === index) {
        return candidate;
      }
      commit(entries, idx);
      return candidate;
    },

    canGoBack(isAvailable?: NavHistoryAvailability): boolean {
      return findBackIndex(isAvailable) >= 0;
    },

    canGoForward(isAvailable?: NavHistoryAvailability): boolean {
      return findForwardIndex(isAvailable) >= 0;
    },

    peekBack(isAvailable?: NavHistoryAvailability): NavHistoryEntry | null {
      const targetIdx = findBackIndex(isAvailable);
      return targetIdx >= 0 ? entries[targetIdx] : null;
    },

    peekForward(isAvailable?: NavHistoryAvailability): NavHistoryEntry | null {
      const targetIdx = findForwardIndex(isAvailable);
      return targetIdx >= 0 ? entries[targetIdx] : null;
    },

    peekBackIndex(isAvailable?: NavHistoryAvailability): number {
      return findBackIndex(isAvailable);
    },

    peekForwardIndex(isAvailable?: NavHistoryAvailability): number {
      return findForwardIndex(isAvailable);
    },

    getCurrent(): NavHistoryEntry | null {
      return snapshot.current;
    },

    getSnapshot(): NavHistorySnapshot {
      return snapshot;
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    clear(): void {
      if (entries.length === 0 && index === -1) {
        return;
      }
      commit([], -1);
    },
  };
}

export function getSharedNavHistory(): NavHistory {
  const g = globalThis as Record<string, unknown>;
  const existing = g[SHARED_NAV_HISTORY_GLOBAL_KEY] as NavHistory | undefined;
  if (existing && typeof existing.visit === "function") {
    return existing;
  }
  const created = createNavHistory({
    maxEntries: NAV_HISTORY_MAX_ENTRIES,
    storageKey: NAV_HISTORY_STORAGE_KEY,
  });
  g[SHARED_NAV_HISTORY_GLOBAL_KEY] = created;
  return created;
}

export function resetSharedNavHistoryForTests(options?: CreateNavHistoryOptions): NavHistory {
  const g = globalThis as Record<string, unknown>;
  g[SHARED_NAV_SUPPRESSION_GLOBAL_KEY] = 0;
  const created = createNavHistory({
    maxEntries: options?.maxEntries ?? NAV_HISTORY_MAX_ENTRIES,
    storageKey: options?.storageKey,
    storage: options?.storage ?? null,
  });
  g[SHARED_NAV_HISTORY_GLOBAL_KEY] = created;
  return created;
}

export function isNavHistorySuppressed(): boolean {
  const g = globalThis as Record<string, unknown>;
  const depth = g[SHARED_NAV_SUPPRESSION_GLOBAL_KEY];
  return typeof depth === "number" && depth > 0;
}

export function withNavHistorySuppression<T>(fn: () => T): T {
  const g = globalThis as Record<string, unknown>;
  const prev =
    typeof g[SHARED_NAV_SUPPRESSION_GLOBAL_KEY] === "number"
      ? (g[SHARED_NAV_SUPPRESSION_GLOBAL_KEY] as number)
      : 0;
  g[SHARED_NAV_SUPPRESSION_GLOBAL_KEY] = prev + 1;
  try {
    return fn();
  } finally {
    g[SHARED_NAV_SUPPRESSION_GLOBAL_KEY] = prev;
  }
}

export interface UseNavHistoryOptions {
  history?: NavHistory;
  isAvailable?: NavHistoryAvailability;
}

export interface UseNavHistoryResult {
  readonly history: NavHistory;
  readonly snapshot: NavHistorySnapshot;
  readonly current: NavHistoryEntry | null;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly peekBack: NavHistoryEntry | null;
  readonly peekForward: NavHistoryEntry | null;
  readonly backLabel: string | null;
  readonly forwardLabel: string | null;
  visit(entry: NavHistoryEntryInput): NavHistoryEntry | null;
  back(): NavHistoryEntry | null;
  forward(): NavHistoryEntry | null;
  goTo(index: number): NavHistoryEntry | null;
  clear(): void;
}

export function useNavHistory(options?: UseNavHistoryOptions): UseNavHistoryResult {
  const history = options?.history ?? getSharedNavHistory();
  const isAvailable = options?.isAvailable;
  const snapshot = useSyncExternalStore(
    history.subscribe,
    history.getSnapshot,
    history.getSnapshot,
  );

  const visit = useCallback((entry: NavHistoryEntryInput) => history.visit(entry), [history]);
  const back = useCallback(() => history.back(isAvailable), [history, isAvailable]);
  const forward = useCallback(() => history.forward(isAvailable), [history, isAvailable]);
  const goTo = useCallback(
    (targetIndex: number) => history.goTo(targetIndex, isAvailable),
    [history, isAvailable],
  );
  const clear = useCallback(() => history.clear(), [history]);

  const peekBack = history.peekBack(isAvailable);
  const peekForward = history.peekForward(isAvailable);

  return {
    history,
    snapshot,
    current: snapshot.current,
    canGoBack: peekBack !== null,
    canGoForward: peekForward !== null,
    peekBack,
    peekForward,
    backLabel: getNavHistoryEntryLabel(peekBack),
    forwardLabel: getNavHistoryEntryLabel(peekForward),
    visit,
    back,
    forward,
    goTo,
    clear,
  };
}

// --- Backward-compatible string-key workspace history wrapper ---

export type WorkspaceHistoryAvailability = (key: string) => boolean;

export interface WorkspaceHistorySnapshot {
  readonly entries: readonly string[];
  readonly index: number;
  readonly current: string | null;
}

export interface WorkspaceHistory {
  visit(key: string): void;
  back(isAvailable?: WorkspaceHistoryAvailability): string | null;
  forward(isAvailable?: WorkspaceHistoryAvailability): string | null;
  canGoBack(isAvailable?: WorkspaceHistoryAvailability): boolean;
  canGoForward(isAvailable?: WorkspaceHistoryAvailability): boolean;
  peekBack(isAvailable?: WorkspaceHistoryAvailability): string | null;
  peekForward(isAvailable?: WorkspaceHistoryAvailability): string | null;
  getSnapshot(): WorkspaceHistorySnapshot;
  subscribe(listener: () => void): () => void;
  clear(): void;
}

export function createWorkspaceHistory(maxEntries = NAV_HISTORY_MAX_ENTRIES): WorkspaceHistory {
  const nav = createNavHistory({ maxEntries, storage: null });
  let cachedNavSnap: NavHistorySnapshot | null = null;
  let cachedWsSnap: WorkspaceHistorySnapshot = Object.freeze({
    entries: Object.freeze([]),
    index: -1,
    current: null,
  });

  const projectSnapshot = (): WorkspaceHistorySnapshot => {
    const snap = nav.getSnapshot();
    if (snap === cachedNavSnap) {
      return cachedWsSnap;
    }
    cachedNavSnap = snap;
    cachedWsSnap = Object.freeze({
      entries: Object.freeze(snap.entries.map((e) => e.key)),
      index: snap.index,
      current: snap.current?.key ?? null,
    });
    return cachedWsSnap;
  };

  const wrapAvailability = (
    isAvailable?: WorkspaceHistoryAvailability,
  ): NavHistoryAvailability | undefined =>
    isAvailable ? (entry) => isAvailable(entry.key) : undefined;

  return {
    visit(key: string) {
      if (typeof key !== "string" || key.length === 0) {
        return;
      }
      nav.visit({ kind: "workspace", key, workspaceId: key });
    },
    back(isAvailable?: WorkspaceHistoryAvailability): string | null {
      return nav.back(wrapAvailability(isAvailable))?.key ?? null;
    },
    forward(isAvailable?: WorkspaceHistoryAvailability): string | null {
      return nav.forward(wrapAvailability(isAvailable))?.key ?? null;
    },
    canGoBack(isAvailable?: WorkspaceHistoryAvailability): boolean {
      return nav.canGoBack(wrapAvailability(isAvailable));
    },
    canGoForward(isAvailable?: WorkspaceHistoryAvailability): boolean {
      return nav.canGoForward(wrapAvailability(isAvailable));
    },
    peekBack(isAvailable?: WorkspaceHistoryAvailability): string | null {
      return nav.peekBack(wrapAvailability(isAvailable))?.key ?? null;
    },
    peekForward(isAvailable?: WorkspaceHistoryAvailability): string | null {
      return nav.peekForward(wrapAvailability(isAvailable))?.key ?? null;
    },
    getSnapshot(): WorkspaceHistorySnapshot {
      return projectSnapshot();
    },
    subscribe(listener: () => void): () => void {
      return nav.subscribe(listener);
    },
    clear(): void {
      nav.clear();
    },
  };
}

export interface UseWorkspaceHistoryOptions {
  activeWorkspaceKey?: string | null;
  isAvailable?: WorkspaceHistoryAvailability;
  maxEntries?: number;
  history?: WorkspaceHistory;
}

export interface UseWorkspaceHistoryResult {
  readonly history: WorkspaceHistory;
  readonly currentKey: string | null;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly peekBack: string | null;
  readonly peekForward: string | null;
  visit(key: string): void;
  back(): string | null;
  forward(): string | null;
}

export function useWorkspaceHistory(
  options?: UseWorkspaceHistoryOptions,
): UseWorkspaceHistoryResult {
  const internalRef = useRef<WorkspaceHistory | null>(null);
  if (!internalRef.current) {
    internalRef.current = createWorkspaceHistory(options?.maxEntries ?? NAV_HISTORY_MAX_ENTRIES);
  }
  const history = options?.history ?? internalRef.current;
  const activeWorkspaceKey = options?.activeWorkspaceKey ?? null;
  const isAvailable = options?.isAvailable;

  const snap = useSyncExternalStore(history.subscribe, history.getSnapshot, history.getSnapshot);

  useEffect(() => {
    if (activeWorkspaceKey) {
      history.visit(activeWorkspaceKey);
    }
  }, [history, activeWorkspaceKey]);

  const visit = useCallback(
    (key: string) => {
      history.visit(key);
    },
    [history],
  );

  const back = useCallback(() => history.back(isAvailable), [history, isAvailable]);
  const forward = useCallback(() => history.forward(isAvailable), [history, isAvailable]);

  return {
    history,
    currentKey: snap.current,
    canGoBack: history.canGoBack(isAvailable),
    canGoForward: history.canGoForward(isAvailable),
    peekBack: history.peekBack(isAvailable),
    peekForward: history.peekForward(isAvailable),
    visit,
    back,
    forward,
  };
}
