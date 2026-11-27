import { useCallback, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import type { SidebarGroupBy, SidebarSortBy } from "../shared/sidebar-model.js";

export const DEFAULT_MEMBER_STORAGE_KEY = "team-collab.default-member-id" as const;
export const SIDEBAR_PREFS_STORAGE_KEY = "team-collab.sidebar-prefs.v1" as const;

const PASEO_DAEMON_REGISTRY_STORAGE_KEY = "@paseo:daemon-registry";

export interface SidebarPreferences {
  groupBy: SidebarGroupBy;
  sortBy: SidebarSortBy;
  pinnedKeys: string[];
  collapsedGroups: string[];
  titleLines: 1 | 2 | 3;
  stickyHeaders: boolean;
  useBracketHistoryShortcuts: boolean;
}

export type SidebarPreferencesUpdater =
  | Partial<SidebarPreferences>
  | ((prev: SidebarPreferences) => Partial<SidebarPreferences> | SidebarPreferences);

export const DEFAULT_SIDEBAR_PREFERENCES: Readonly<SidebarPreferences> = Object.freeze({
  groupBy: "owner",
  sortBy: "recent",
  pinnedKeys: [],
  collapsedGroups: [],
  titleLines: 1,
  stickyHeaders: true,
  useBracketHistoryShortcuts: false,
});

interface MinimalWebStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

let memoryDefaultMemberId: string | null = null;
let hydratedMemberFromWebStorage = false;
const memberListeners = new Set<() => void>();

let memorySidebarPrefs: SidebarPreferences = cloneSidebarPreferences(DEFAULT_SIDEBAR_PREFERENCES);
let hydratedPrefsFromWebStorage = false;
const prefsListeners = new Set<() => void>();

function getWebLocalStorage(): MinimalWebStorage | null {
  if (Platform.OS !== "web") {
    return null;
  }
  try {
    const candidate = (globalThis as { localStorage?: MinimalWebStorage }).localStorage;
    return candidate && typeof candidate.getItem === "function" ? candidate : null;
  } catch {
    return null;
  }
}

function normalizeMemberId(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function getDefaultMemberId(): string | null {
  const storage = getWebLocalStorage();
  if (storage && !hydratedMemberFromWebStorage) {
    hydratedMemberFromWebStorage = true;
    try {
      memoryDefaultMemberId = normalizeMemberId(storage.getItem(DEFAULT_MEMBER_STORAGE_KEY));
    } catch {
      // Keep in-memory value when web storage read is blocked
    }
  }
  return memoryDefaultMemberId;
}

export function setDefaultMemberId(nextId: string | null): void {
  const normalized = normalizeMemberId(nextId);
  const current = getDefaultMemberId();
  memoryDefaultMemberId = normalized;
  hydratedMemberFromWebStorage = true;

  const storage = getWebLocalStorage();
  if (storage) {
    try {
      if (normalized === null) {
        storage.removeItem(DEFAULT_MEMBER_STORAGE_KEY);
      } else {
        storage.setItem(DEFAULT_MEMBER_STORAGE_KEY, normalized);
      }
    } catch {
      // Keep in-memory state even if web storage quota/privacy mode rejects writes
    }
  }

  if (current !== normalized) {
    for (const listener of memberListeners) {
      listener();
    }
  }
}

export function subscribeDefaultMemberId(listener: () => void): () => void {
  memberListeners.add(listener);
  return () => {
    memberListeners.delete(listener);
  };
}

export function useDefaultMemberId(): readonly [string | null, (nextId: string | null) => void] {
  const value = useSyncExternalStore(
    subscribeDefaultMemberId,
    getDefaultMemberId,
    getDefaultMemberId,
  );
  const update = useCallback((nextId: string | null) => {
    setDefaultMemberId(nextId);
  }, []);
  return [value, update] as const;
}

function cloneSidebarPreferences(prefs: Readonly<SidebarPreferences>): SidebarPreferences {
  return {
    groupBy: prefs.groupBy,
    sortBy: prefs.sortBy,
    pinnedKeys: [...prefs.pinnedKeys],
    collapsedGroups: [...prefs.collapsedGroups],
    titleLines: prefs.titleLines,
    stickyHeaders: prefs.stickyHeaders,
    useBracketHistoryShortcuts: prefs.useBracketHistoryShortcuts,
  };
}

function isSidebarGroupBy(val: unknown): val is SidebarGroupBy {
  return val === "owner" || val === "project" || val === "status" || val === "none";
}

function isSidebarSortBy(val: unknown): val is SidebarSortBy {
  return val === "recent" || val === "name" || val === "newest";
}

function isTitleLines(val: unknown): val is 1 | 2 | 3 {
  return val === 1 || val === 2 || val === 3;
}

function sanitizeStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of val) {
    if (typeof entry === "string" && entry.length > 0 && !seen.has(entry)) {
      seen.add(entry);
      out.push(entry);
    }
  }
  return out;
}

function normalizeSidebarPreferences(raw: unknown): SidebarPreferences {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return cloneSidebarPreferences(DEFAULT_SIDEBAR_PREFERENCES);
  }
  const obj = raw as Record<string, unknown>;
  return {
    groupBy: isSidebarGroupBy(obj.groupBy) ? obj.groupBy : DEFAULT_SIDEBAR_PREFERENCES.groupBy,
    sortBy: isSidebarSortBy(obj.sortBy) ? obj.sortBy : DEFAULT_SIDEBAR_PREFERENCES.sortBy,
    pinnedKeys: sanitizeStringArray(obj.pinnedKeys),
    collapsedGroups: sanitizeStringArray(obj.collapsedGroups),
    titleLines: isTitleLines(obj.titleLines)
      ? obj.titleLines
      : DEFAULT_SIDEBAR_PREFERENCES.titleLines,
    stickyHeaders:
      typeof obj.stickyHeaders === "boolean"
        ? obj.stickyHeaders
        : DEFAULT_SIDEBAR_PREFERENCES.stickyHeaders,
    useBracketHistoryShortcuts:
      typeof obj.useBracketHistoryShortcuts === "boolean"
        ? obj.useBracketHistoryShortcuts
        : DEFAULT_SIDEBAR_PREFERENCES.useBracketHistoryShortcuts,
  };
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sidebarPreferencesEqual(a: SidebarPreferences, b: SidebarPreferences): boolean {
  return (
    a.groupBy === b.groupBy &&
    a.sortBy === b.sortBy &&
    a.titleLines === b.titleLines &&
    a.stickyHeaders === b.stickyHeaders &&
    a.useBracketHistoryShortcuts === b.useBracketHistoryShortcuts &&
    stringArraysEqual(a.pinnedKeys, b.pinnedKeys) &&
    stringArraysEqual(a.collapsedGroups, b.collapsedGroups)
  );
}

export function getSidebarPreferences(): SidebarPreferences {
  const storage = getWebLocalStorage();
  if (storage && !hydratedPrefsFromWebStorage) {
    hydratedPrefsFromWebStorage = true;
    try {
      const raw = storage.getItem(SIDEBAR_PREFS_STORAGE_KEY);
      if (raw) {
        memorySidebarPrefs = normalizeSidebarPreferences(JSON.parse(raw));
      }
    } catch {
      memorySidebarPrefs = cloneSidebarPreferences(DEFAULT_SIDEBAR_PREFERENCES);
    }
  }
  return memorySidebarPrefs;
}

export function updateSidebarPreferences(
  patchOrUpdater: SidebarPreferencesUpdater,
): SidebarPreferences {
  const current = getSidebarPreferences();
  const patch = typeof patchOrUpdater === "function" ? patchOrUpdater(current) : patchOrUpdater;
  const next = normalizeSidebarPreferences({
    ...current,
    ...patch,
  });

  if (sidebarPreferencesEqual(current, next)) {
    return current;
  }

  memorySidebarPrefs = next;
  hydratedPrefsFromWebStorage = true;

  const storage = getWebLocalStorage();
  if (storage) {
    try {
      storage.setItem(SIDEBAR_PREFS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Keep in-memory state when web storage write is rejected
    }
  }

  for (const listener of prefsListeners) {
    listener();
  }
  return next;
}

export function togglePinnedWorkspace(key: string): SidebarPreferences {
  if (!key) {
    return getSidebarPreferences();
  }
  return updateSidebarPreferences((prev) => {
    const exists = prev.pinnedKeys.includes(key);
    const pinnedKeys = exists
      ? prev.pinnedKeys.filter((k) => k !== key)
      : [...prev.pinnedKeys, key];
    return { pinnedKeys };
  });
}

export function toggleCollapsedGroup(groupId: string): SidebarPreferences {
  if (!groupId) {
    return getSidebarPreferences();
  }
  return updateSidebarPreferences((prev) => {
    const exists = prev.collapsedGroups.includes(groupId);
    const collapsedGroups = exists
      ? prev.collapsedGroups.filter((id) => id !== groupId)
      : [...prev.collapsedGroups, groupId];
    return { collapsedGroups };
  });
}

export function subscribeSidebarPreferences(listener: () => void): () => void {
  prefsListeners.add(listener);
  return () => {
    prefsListeners.delete(listener);
  };
}

export function useSidebarPreferences(): readonly [
  SidebarPreferences,
  (patchOrUpdater: SidebarPreferencesUpdater) => SidebarPreferences,
] {
  const prefs = useSyncExternalStore(
    subscribeSidebarPreferences,
    getSidebarPreferences,
    getSidebarPreferences,
  );
  const update = useCallback((patchOrUpdater: SidebarPreferencesUpdater) => {
    return updateSidebarPreferences(patchOrUpdater);
  }, []);
  return [prefs, update] as const;
}

export function resetSidebarPreferencesForTests(): void {
  hydratedPrefsFromWebStorage = false;
  memorySidebarPrefs = cloneSidebarPreferences(DEFAULT_SIDEBAR_PREFERENCES);
}

function isLoopbackEndpoint(rawTarget: string): boolean {
  const trimmed = rawTarget.trim().toLowerCase();
  if (!trimmed) {
    return false;
  }

  let hostPart = trimmed;
  if (trimmed.includes("://")) {
    try {
      const parsed = new URL(trimmed);
      hostPart = parsed.hostname.toLowerCase();
    } catch {
      return false;
    }
  } else if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    hostPart = closeIdx > 0 ? trimmed.slice(1, closeIdx) : trimmed;
  } else {
    const firstColon = trimmed.indexOf(":");
    const lastColon = trimmed.lastIndexOf(":");
    if (firstColon > 0 && firstColon === lastColon) {
      hostPart = trimmed.slice(0, firstColon);
    }
  }

  return (
    hostPart === "localhost" ||
    hostPart === "127.0.0.1" ||
    hostPart === "::1" ||
    hostPart === "[::1]" ||
    hostPart === "0.0.0.0"
  );
}

function isLocalConnectionRecord(conn: unknown): boolean {
  if (!conn || typeof conn !== "object") {
    return false;
  }
  const obj = conn as Record<string, unknown>;
  const type = obj.type;
  if (type === "directSocket" || type === "directPipe") {
    return true;
  }
  if (type === "directTcp" && typeof obj.endpoint === "string") {
    return isLoopbackEndpoint(obj.endpoint);
  }
  for (const field of ["endpoint", "url", "host"] as const) {
    if (type !== "remoteSsh" && typeof obj[field] === "string" && isLoopbackEndpoint(obj[field])) {
      return true;
    }
  }
  return false;
}

export function readLocalHostIds(): ReadonlySet<string> {
  const localIds = new Set<string>();
  const storage = getWebLocalStorage();
  if (!storage) {
    return localIds;
  }

  try {
    const raw = storage.getItem(PASEO_DAEMON_REGISTRY_STORAGE_KEY);
    if (!raw) {
      return localIds;
    }
    const parsed: unknown = JSON.parse(raw);
    const profiles: unknown[] = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { hosts?: unknown }).hosts)
        ? (parsed as { hosts: unknown[] }).hosts
        : [];

    for (const profile of profiles) {
      if (!profile || typeof profile !== "object") continue;
      const rec = profile as Record<string, unknown>;
      const serverId =
        typeof rec.serverId === "string" && rec.serverId.trim()
          ? rec.serverId.trim()
          : typeof rec.id === "string" && rec.id.trim()
            ? rec.id.trim()
            : null;
      if (!serverId) continue;

      if (Array.isArray(rec.connections)) {
        if (rec.connections.some((c) => isLocalConnectionRecord(c))) {
          localIds.add(serverId);
          continue;
        }
      }
      if (isLocalConnectionRecord(rec)) {
        localIds.add(serverId);
      }
    }
  } catch {
    // Degrade gracefully to empty Set when storage format is unreadable or unavailable
  }

  return localIds;
}
