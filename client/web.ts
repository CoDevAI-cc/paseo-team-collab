import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import * as PaseoPluginClient from "@getpaseo/plugin/client";
import type { SettingsState } from "@getpaseo/plugin/client";
import {
  DEFAULT_DEVICE_SOUND_PREFERENCES,
  DEFAULT_SIDEBAR_CUSTOM_FIELDS,
  DEFAULT_SIDEBAR_DEVICE_PREFERENCES,
  DeviceSoundPreferencesSchema,
  SIDEBAR_SECTION_AGE_LIMIT_DAYS_MAX,
  SIDEBAR_SECTION_ROW_LIMIT_MAX,
  SidebarDevicePreferencesSchema,
  sidebarDevicePreferencesSettings,
  type DeviceSoundPreferences,
  type SidebarCustomFields,
  type SidebarDensityMode,
  type SidebarDevicePreferences,
  type SidebarLabelLimit,
  type SoundCustomScope,
  type SoundNoteSpec,
} from "../shared/contracts.js";
import type { SidebarGroupBy, SidebarSortBy } from "../shared/sidebar-model.js";

export const DEFAULT_MEMBER_STORAGE_KEY = "team-collab.default-member-id" as const;
export const SIDEBAR_PREFS_STORAGE_KEY = "team-collab.sidebar-prefs.v1" as const;
export const DEVICE_READER_ID_STORAGE_KEY = "team-collab.device-reader-id.v1" as const;

const PASEO_DAEMON_REGISTRY_STORAGE_KEY = "@paseo:daemon-registry";

export interface SidebarPreferences {
  defaultMemberId: string | null;
  groupBy: SidebarGroupBy;
  sortBy: SidebarSortBy;
  pinnedKeys: string[];
  collapsedGroups: string[];
  titleLines: 1 | 2 | 3;
  stickyHeaders: boolean;
  useBracketHistoryShortcuts: boolean;
  densityMode: SidebarDensityMode;
  densityModeUserSet: boolean;
  customFields: SidebarCustomFields;
  labelLimit: SidebarLabelLimit;
  sectionRowLimit: number;
  sectionAgeLimitDays: number;
  soundPrefs: DeviceSoundPreferences;
}

export type SoundPreferencesPatch = Partial<Omit<DeviceSoundPreferences, "customScope">> & {
  customScope?: Partial<SoundCustomScope>;
};

export type SidebarPreferencesPatch = Partial<
  Omit<SidebarPreferences, "customFields" | "soundPrefs">
> & {
  customFields?: Partial<SidebarCustomFields>;
  soundPrefs?: SoundPreferencesPatch;
};

export type SidebarPreferencesUpdater =
  | SidebarPreferencesPatch
  | ((prev: SidebarPreferences) => SidebarPreferencesPatch | SidebarPreferences);

export const DEFAULT_SIDEBAR_PREFERENCES: Readonly<SidebarPreferences> = Object.freeze({
  ...DEFAULT_SIDEBAR_DEVICE_PREFERENCES,
  defaultMemberId: DEFAULT_SIDEBAR_DEVICE_PREFERENCES.defaultMemberId ?? null,
  pinnedKeys: [...DEFAULT_SIDEBAR_DEVICE_PREFERENCES.pinnedKeys],
  collapsedGroups: [...DEFAULT_SIDEBAR_DEVICE_PREFERENCES.collapsedGroups],
  customFields: { ...DEFAULT_SIDEBAR_CUSTOM_FIELDS },
  soundPrefs: {
    ...DEFAULT_DEVICE_SOUND_PREFERENCES,
    customScope: {
      ...DEFAULT_DEVICE_SOUND_PREFERENCES.customScope,
      ownerIds: [...DEFAULT_DEVICE_SOUND_PREFERENCES.customScope.ownerIds],
    },
  },
});

export interface DevicePrefsSettingsBridge {
  getSnapshot(): {
    status: "loading" | "error" | "invalid" | "ready";
    revision?: string;
    values?: SidebarDevicePreferences;
  };
  save(values: SidebarDevicePreferences, revision: string): Promise<boolean>;
  reload(): Promise<void>;
}

interface MinimalWebStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const memberListeners = new Set<() => void>();

let memorySidebarPrefs: SidebarPreferences = cloneSidebarPreferences(DEFAULT_SIDEBAR_PREFERENCES);
let hydratedPrefsFromWebStorage = false;
const prefsListeners = new Set<() => void>();

const mountedDevicePrefsBridges = new Set<DevicePrefsSettingsBridge>();
let customUseSettingsHookForTests:
  | (() => SettingsState<typeof SidebarDevicePreferencesSchema> | null)
  | null = null;
let migratedLegacyWebPrefs = false;
let pendingLocalPatch: SidebarPreferencesPatch | null = null;
let localEditSeq = 0;
let lastSyncedDeviceRevision: string | null = null;
let pendingDevicePrefsSave = false;
let devicePrefsSaveLoopPromise: Promise<void> | null = null;

export function setSidebarDeviceSettingsHookForTests(
  hook: (() => SettingsState<typeof SidebarDevicePreferencesSchema> | null) | null,
): void {
  customUseSettingsHookForTests = hook;
}

export function getActiveDevicePrefsBridge(): DevicePrefsSettingsBridge | null {
  let latestReady: DevicePrefsSettingsBridge | null = null;
  let latestAny: DevicePrefsSettingsBridge | null = null;
  for (const candidate of mountedDevicePrefsBridges) {
    latestAny = candidate;
    if (candidate.getSnapshot().status === "ready") {
      latestReady = candidate;
    }
  }
  return latestReady ?? latestAny;
}

let memoryDeviceReaderId: string | null = null;
let hydratedDeviceReaderFromWebStorage = false;

function generateDeviceReaderId(): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === "function") {
    try {
      return `dev_${cryptoApi.randomUUID()}`;
    } catch {
      // Fall back to timestamp + Math.random when randomUUID throws
    }
  }
  const timePart = Date.now().toString(36);
  const randPart = Math.random().toString(36).slice(2, 12);
  return `dev_${timePart}_${randPart}`;
}

export function getDeviceReaderId(): string {
  const storage = getWebLocalStorage();
  if (storage && !hydratedDeviceReaderFromWebStorage) {
    hydratedDeviceReaderFromWebStorage = true;
    try {
      const existing = normalizeMemberId(storage.getItem(DEVICE_READER_ID_STORAGE_KEY));
      if (existing) {
        memoryDeviceReaderId = existing;
      }
    } catch {
      // Keep fallback in-memory ID when storage read is blocked
    }
  }
  if (!memoryDeviceReaderId) {
    memoryDeviceReaderId = generateDeviceReaderId();
    if (storage) {
      try {
        storage.setItem(DEVICE_READER_ID_STORAGE_KEY, memoryDeviceReaderId);
      } catch {
        // Keep in-memory ID when storage write is rejected
      }
    }
  }
  return memoryDeviceReaderId;
}

export function resetDeviceReaderIdForTests(): void {
  memoryDeviceReaderId = null;
  hydratedDeviceReaderFromWebStorage = false;
}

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

function normalizeMemberId(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readLegacyWebDefaultMemberId(): string | null {
  const storage = getWebLocalStorage();
  if (!storage) {
    return null;
  }
  try {
    return normalizeMemberId(storage.getItem(DEFAULT_MEMBER_STORAGE_KEY));
  } catch {
    return null;
  }
}

function writeDefaultMemberToWebStorage(normalized: string | null): void {
  const storage = getWebLocalStorage();
  if (!storage) {
    return;
  }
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

function emitDefaultMemberListeners(): void {
  for (const listener of memberListeners) {
    listener();
  }
}

export function getDefaultMemberId(): string | null {
  return getSidebarPreferences().defaultMemberId;
}

export function setDefaultMemberId(nextId: string | null): void {
  updateSidebarPreferences({ defaultMemberId: normalizeMemberId(nextId) });
}

export function subscribeDefaultMemberId(listener: () => void): () => void {
  memberListeners.add(listener);
  return () => {
    memberListeners.delete(listener);
  };
}

export function useDefaultMemberId(): readonly [string | null, (nextId: string | null) => void] {
  useEnsureSidebarDeviceSettingsBridge();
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

function cloneCustomFields(fields: Readonly<SidebarCustomFields>): SidebarCustomFields {
  return {
    showProjectBranch: fields.showProjectBranch,
    showProgressAndElapsed: fields.showProgressAndElapsed,
    showPrConflict: fields.showPrConflict,
    showLinkedIssues: fields.showLinkedIssues,
    showPorts: fields.showPorts,
    showSetupStatus: fields.showSetupStatus,
    showLabels: fields.showLabels,
    showModelAndMode: fields.showModelAndMode,
    showDiffStat: fields.showDiffStat,
    showBackgroundWork: fields.showBackgroundWork,
    showNote: fields.showNote,
    showResultSummary: fields.showResultSummary,
  };
}

function cloneSoundPrefs(prefs: Readonly<DeviceSoundPreferences>): DeviceSoundPreferences {
  return {
    ...prefs,
    customScope: {
      ...prefs.customScope,
      ownerIds: [...prefs.customScope.ownerIds],
    },
  };
}

function normalizeSoundPrefs(raw: unknown): DeviceSoundPreferences {
  const parsed = DeviceSoundPreferencesSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : cloneSoundPrefs(DEFAULT_DEVICE_SOUND_PREFERENCES);
}

function soundPrefsEqual(a: DeviceSoundPreferences, b: DeviceSoundPreferences): boolean {
  return (
    a.enabled === b.enabled &&
    a.volume === b.volume &&
    a.muted === b.muted &&
    a.dndUntil === b.dndUntil &&
    a.voiceMode === b.voiceMode &&
    a.focusPolicy === b.focusPolicy &&
    a.subagentPolicy === b.subagentPolicy &&
    a.cooldownMs === b.cooldownMs &&
    a.scopeMode === b.scopeMode &&
    a.customScope.mode === b.customScope.mode &&
    a.customScope.includeUnclaimed === b.customScope.includeUnclaimed &&
    a.customScope.includeSystemBot === b.customScope.includeSystemBot &&
    stringArraysEqual(a.customScope.ownerIds, b.customScope.ownerIds)
  );
}

function cloneSidebarPreferences(prefs: Readonly<SidebarPreferences>): SidebarPreferences {
  return {
    defaultMemberId: prefs.defaultMemberId,
    groupBy: prefs.groupBy,
    sortBy: prefs.sortBy,
    pinnedKeys: [...prefs.pinnedKeys],
    collapsedGroups: [...prefs.collapsedGroups],
    titleLines: prefs.titleLines,
    stickyHeaders: prefs.stickyHeaders,
    useBracketHistoryShortcuts: prefs.useBracketHistoryShortcuts,
    densityMode: prefs.densityMode,
    densityModeUserSet: prefs.densityModeUserSet,
    customFields: cloneCustomFields(prefs.customFields),
    labelLimit: prefs.labelLimit,
    sectionRowLimit: prefs.sectionRowLimit,
    sectionAgeLimitDays: prefs.sectionAgeLimitDays,
    soundPrefs: cloneSoundPrefs(prefs.soundPrefs),
  };
}

function isSidebarGroupBy(val: unknown): val is SidebarGroupBy {
  return (
    val === "owner" ||
    val === "host" ||
    val === "project" ||
    val === "pr" ||
    val === "status" ||
    val === "label" ||
    val === "none"
  );
}

function isSidebarSortBy(val: unknown): val is SidebarSortBy {
  return val === "recent" || val === "name" || val === "newest";
}

function isTitleLines(val: unknown): val is 1 | 2 | 3 {
  return val === 1 || val === 2 || val === 3;
}

function isDensityMode(val: unknown): val is SidebarDensityMode {
  return val === "compact" || val === "standard" || val === "custom";
}

function isLabelLimit(val: unknown): val is SidebarLabelLimit {
  return val === "1" || val === "2" || val === "3" || val === "all";
}

function normalizeSectionRowLimit(val: unknown): number {
  return typeof val === "number" &&
    Number.isInteger(val) &&
    val >= 0 &&
    val <= SIDEBAR_SECTION_ROW_LIMIT_MAX
    ? val
    : DEFAULT_SIDEBAR_PREFERENCES.sectionRowLimit;
}

function normalizeSectionAgeLimitDays(val: unknown): number {
  return typeof val === "number" &&
    Number.isInteger(val) &&
    val >= 0 &&
    val <= SIDEBAR_SECTION_AGE_LIMIT_DAYS_MAX
    ? val
    : DEFAULT_SIDEBAR_PREFERENCES.sectionAgeLimitDays;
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

function normalizeCustomFields(raw: unknown): SidebarCustomFields {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return cloneCustomFields(DEFAULT_SIDEBAR_CUSTOM_FIELDS);
  }
  const obj = raw as Record<string, unknown>;
  const boolOrDefault = (key: keyof SidebarCustomFields): boolean => {
    const candidate = obj[key];
    return typeof candidate === "boolean" ? candidate : DEFAULT_SIDEBAR_CUSTOM_FIELDS[key];
  };
  return {
    showProjectBranch: boolOrDefault("showProjectBranch"),
    showProgressAndElapsed: boolOrDefault("showProgressAndElapsed"),
    showPrConflict: boolOrDefault("showPrConflict"),
    showLinkedIssues: boolOrDefault("showLinkedIssues"),
    showPorts: boolOrDefault("showPorts"),
    showSetupStatus: boolOrDefault("showSetupStatus"),
    showLabels: boolOrDefault("showLabels"),
    showModelAndMode: boolOrDefault("showModelAndMode"),
    showDiffStat: boolOrDefault("showDiffStat"),
    showBackgroundWork: boolOrDefault("showBackgroundWork"),
    showNote: boolOrDefault("showNote"),
    showResultSummary: boolOrDefault("showResultSummary"),
  };
}

function normalizeSidebarPreferences(raw: unknown): SidebarPreferences {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return cloneSidebarPreferences(DEFAULT_SIDEBAR_PREFERENCES);
  }
  const obj = raw as Record<string, unknown>;
  return {
    defaultMemberId: normalizeMemberId(obj.defaultMemberId),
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
    densityMode: isDensityMode(obj.densityMode)
      ? obj.densityMode
      : DEFAULT_SIDEBAR_PREFERENCES.densityMode,
    densityModeUserSet:
      typeof obj.densityModeUserSet === "boolean"
        ? obj.densityModeUserSet
        : DEFAULT_SIDEBAR_PREFERENCES.densityModeUserSet,
    customFields: normalizeCustomFields(obj.customFields),
    labelLimit: isLabelLimit(obj.labelLimit)
      ? obj.labelLimit
      : DEFAULT_SIDEBAR_PREFERENCES.labelLimit,
    sectionRowLimit: normalizeSectionRowLimit(obj.sectionRowLimit),
    sectionAgeLimitDays: normalizeSectionAgeLimitDays(obj.sectionAgeLimitDays),
    soundPrefs: normalizeSoundPrefs(obj.soundPrefs),
  };
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function customFieldsEqual(a: SidebarCustomFields, b: SidebarCustomFields): boolean {
  return (
    a.showProjectBranch === b.showProjectBranch &&
    a.showProgressAndElapsed === b.showProgressAndElapsed &&
    a.showPrConflict === b.showPrConflict &&
    a.showLinkedIssues === b.showLinkedIssues &&
    a.showPorts === b.showPorts &&
    a.showSetupStatus === b.showSetupStatus &&
    a.showLabels === b.showLabels &&
    a.showModelAndMode === b.showModelAndMode &&
    a.showDiffStat === b.showDiffStat &&
    a.showBackgroundWork === b.showBackgroundWork &&
    a.showNote === b.showNote &&
    a.showResultSummary === b.showResultSummary
  );
}

function sidebarPreferencesEqual(a: SidebarPreferences, b: SidebarPreferences): boolean {
  return (
    a.defaultMemberId === b.defaultMemberId &&
    a.groupBy === b.groupBy &&
    a.sortBy === b.sortBy &&
    a.titleLines === b.titleLines &&
    a.stickyHeaders === b.stickyHeaders &&
    a.useBracketHistoryShortcuts === b.useBracketHistoryShortcuts &&
    a.densityMode === b.densityMode &&
    a.densityModeUserSet === b.densityModeUserSet &&
    a.labelLimit === b.labelLimit &&
    a.sectionRowLimit === b.sectionRowLimit &&
    a.sectionAgeLimitDays === b.sectionAgeLimitDays &&
    customFieldsEqual(a.customFields, b.customFields) &&
    soundPrefsEqual(a.soundPrefs, b.soundPrefs) &&
    stringArraysEqual(a.pinnedKeys, b.pinnedKeys) &&
    stringArraysEqual(a.collapsedGroups, b.collapsedGroups)
  );
}

function emitSidebarPreferencesListeners(): void {
  for (const listener of prefsListeners) {
    listener();
  }
}

function writeSidebarPrefsToWebStorage(prefs: SidebarPreferences): void {
  const storage = getWebLocalStorage();
  if (!storage) {
    return;
  }
  try {
    storage.setItem(SIDEBAR_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Keep in-memory state when web storage write is rejected
  }
}

function mergeSidebarPreferencesPatch(
  base: SidebarPreferences,
  patch: SidebarPreferencesPatch,
): SidebarPreferences {
  const mergedCustomFields = patch.customFields
    ? { ...base.customFields, ...patch.customFields }
    : base.customFields;
  const mergedSoundPrefs = patch.soundPrefs
    ? {
        ...base.soundPrefs,
        ...patch.soundPrefs,
        customScope: patch.soundPrefs.customScope
          ? { ...base.soundPrefs.customScope, ...patch.soundPrefs.customScope }
          : base.soundPrefs.customScope,
      }
    : base.soundPrefs;
  return normalizeSidebarPreferences({
    ...base,
    ...patch,
    customFields: mergedCustomFields,
    soundPrefs: mergedSoundPrefs,
  });
}

function diffSidebarPreferences(
  prev: SidebarPreferences,
  next: SidebarPreferences,
): SidebarPreferencesPatch {
  const diff: SidebarPreferencesPatch = {};
  if (prev.defaultMemberId !== next.defaultMemberId) diff.defaultMemberId = next.defaultMemberId;
  if (prev.groupBy !== next.groupBy) diff.groupBy = next.groupBy;
  if (prev.sortBy !== next.sortBy) diff.sortBy = next.sortBy;
  if (prev.titleLines !== next.titleLines) diff.titleLines = next.titleLines;
  if (prev.stickyHeaders !== next.stickyHeaders) diff.stickyHeaders = next.stickyHeaders;
  if (prev.useBracketHistoryShortcuts !== next.useBracketHistoryShortcuts) {
    diff.useBracketHistoryShortcuts = next.useBracketHistoryShortcuts;
  }
  if (prev.densityMode !== next.densityMode) diff.densityMode = next.densityMode;
  if (prev.densityModeUserSet !== next.densityModeUserSet) {
    diff.densityModeUserSet = next.densityModeUserSet;
  }
  if (prev.labelLimit !== next.labelLimit) diff.labelLimit = next.labelLimit;
  if (prev.sectionRowLimit !== next.sectionRowLimit) {
    diff.sectionRowLimit = next.sectionRowLimit;
  }
  if (prev.sectionAgeLimitDays !== next.sectionAgeLimitDays) {
    diff.sectionAgeLimitDays = next.sectionAgeLimitDays;
  }
  if (!stringArraysEqual(prev.pinnedKeys, next.pinnedKeys)) diff.pinnedKeys = [...next.pinnedKeys];
  if (!stringArraysEqual(prev.collapsedGroups, next.collapsedGroups)) {
    diff.collapsedGroups = [...next.collapsedGroups];
  }
  if (!customFieldsEqual(prev.customFields, next.customFields)) {
    const cfDiff: Partial<SidebarCustomFields> = {};
    const keys = Object.keys(next.customFields) as Array<keyof SidebarCustomFields>;
    for (const key of keys) {
      if (prev.customFields[key] !== next.customFields[key]) {
        cfDiff[key] = next.customFields[key];
      }
    }
    diff.customFields = cfDiff;
  }
  if (!soundPrefsEqual(prev.soundPrefs, next.soundPrefs)) {
    const spDiff: SoundPreferencesPatch = {};
    const scalarKeys = [
      "enabled",
      "volume",
      "muted",
      "dndUntil",
      "voiceMode",
      "focusPolicy",
      "subagentPolicy",
      "cooldownMs",
      "scopeMode",
    ] as const;
    for (const key of scalarKeys) {
      if (prev.soundPrefs[key] !== next.soundPrefs[key]) {
        (spDiff as Record<string, unknown>)[key] = next.soundPrefs[key];
      }
    }
    const prevScope = prev.soundPrefs.customScope;
    const nextScope = next.soundPrefs.customScope;
    const scopeDiff: Partial<SoundCustomScope> = {};
    if (prevScope.mode !== nextScope.mode) scopeDiff.mode = nextScope.mode;
    if (prevScope.includeUnclaimed !== nextScope.includeUnclaimed) {
      scopeDiff.includeUnclaimed = nextScope.includeUnclaimed;
    }
    if (prevScope.includeSystemBot !== nextScope.includeSystemBot) {
      scopeDiff.includeSystemBot = nextScope.includeSystemBot;
    }
    if (!stringArraysEqual(prevScope.ownerIds, nextScope.ownerIds)) {
      scopeDiff.ownerIds = [...nextScope.ownerIds];
    }
    if (Object.keys(scopeDiff).length > 0) {
      spDiff.customScope = scopeDiff;
    }
    diff.soundPrefs = spDiff;
  }
  return diff;
}

function mergePendingLocalPatch(
  existing: SidebarPreferencesPatch | null,
  incoming: SidebarPreferencesPatch,
): SidebarPreferencesPatch {
  if (!existing) {
    return {
      ...incoming,
      ...(incoming.customFields ? { customFields: { ...incoming.customFields } } : {}),
      ...(incoming.soundPrefs
        ? {
            soundPrefs: {
              ...incoming.soundPrefs,
              ...(incoming.soundPrefs.customScope
                ? { customScope: { ...incoming.soundPrefs.customScope } }
                : {}),
            },
          }
        : {}),
    };
  }
  const mergedCustomFields =
    existing.customFields || incoming.customFields
      ? { ...existing.customFields, ...incoming.customFields }
      : undefined;
  const mergedSoundPrefs =
    existing.soundPrefs || incoming.soundPrefs
      ? {
          ...existing.soundPrefs,
          ...incoming.soundPrefs,
          ...(existing.soundPrefs?.customScope || incoming.soundPrefs?.customScope
            ? {
                customScope: {
                  ...existing.soundPrefs?.customScope,
                  ...incoming.soundPrefs?.customScope,
                },
              }
            : {}),
        }
      : undefined;
  return {
    ...existing,
    ...incoming,
    ...(mergedCustomFields ? { customFields: mergedCustomFields } : {}),
    ...(mergedSoundPrefs ? { soundPrefs: mergedSoundPrefs } : {}),
  };
}

function applySidebarPreferencesState(
  next: SidebarPreferences,
  options?: { writeWebStorage?: boolean },
): void {
  const prev = memorySidebarPrefs;
  const prefsChanged = !sidebarPreferencesEqual(prev, next);
  const memberChanged = prev.defaultMemberId !== next.defaultMemberId;
  memorySidebarPrefs = cloneSidebarPreferences(next);
  hydratedPrefsFromWebStorage = true;

  if (options?.writeWebStorage !== false) {
    writeSidebarPrefsToWebStorage(memorySidebarPrefs);
    writeDefaultMemberToWebStorage(memorySidebarPrefs.defaultMemberId);
  }

  if (prefsChanged) {
    emitSidebarPreferencesListeners();
  }
  if (memberChanged) {
    emitDefaultMemberListeners();
  }
}

interface LegacyWebSidebarPreferencesRead {
  prefs: SidebarPreferences;
  hasExplicitDefaultMember: boolean;
}

function readLegacyWebSidebarPreferences(): LegacyWebSidebarPreferencesRead | null {
  const storage = getWebLocalStorage();
  if (!storage) {
    return null;
  }
  try {
    const raw = storage.getItem(SIDEBAR_PREFS_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const hasExplicitDefaultMember = Object.prototype.hasOwnProperty.call(
      parsed,
      "defaultMemberId",
    );
    return {
      prefs: normalizeSidebarPreferences(parsed),
      hasExplicitDefaultMember,
    };
  } catch {
    return null;
  }
}

function enqueueDevicePrefsSave(): Promise<void> {
  pendingDevicePrefsSave = true;
  if (devicePrefsSaveLoopPromise !== null) {
    return devicePrefsSaveLoopPromise;
  }

  devicePrefsSaveLoopPromise = (async () => {
    try {
      // Microtask yield coalesces synchronous back-to-back updatePrefs calls in the same tick
      await Promise.resolve();

      while (pendingDevicePrefsSave) {
        const bridge = getActiveDevicePrefsBridge();
        if (!bridge) {
          pendingDevicePrefsSave = false;
          break;
        }
        let snap = bridge.getSnapshot();
        if (snap.status !== "ready" || typeof snap.revision !== "string") {
          pendingDevicePrefsSave = false;
          break;
        }

        let editSeqAtAttempt = localEditSeq;
        const targetValues = cloneSidebarPreferences(memorySidebarPrefs);
        pendingDevicePrefsSave = false;

        let saved = await bridge.save(targetValues, snap.revision);
        if (!saved) {
          try {
            await bridge.reload();
          } catch {
            // Best-effort reload before single CAS retry
          }
          snap = bridge.getSnapshot();
          if (snap.status === "ready" && typeof snap.revision === "string") {
            editSeqAtAttempt = localEditSeq;
            const retryValues = cloneSidebarPreferences(memorySidebarPrefs);
            saved = await bridge.save(retryValues, snap.revision);
          }
        }

        if (saved) {
          if (localEditSeq === editSeqAtAttempt) {
            pendingLocalPatch = null;
          }
          let afterSnap = bridge.getSnapshot();
          if (afterSnap.status === "ready" && afterSnap.revision === snap.revision) {
            await Promise.resolve();
            afterSnap = bridge.getSnapshot();
          }
          if (afterSnap.status === "ready" && typeof afterSnap.revision === "string") {
            lastSyncedDeviceRevision = afterSnap.revision;
          }
        }
      }
    } finally {
      devicePrefsSaveLoopPromise = null;
    }
  })();

  return devicePrefsSaveLoopPromise;
}

export function reconcileSidebarDeviceSettingsBridge(): void {
  const bridge = getActiveDevicePrefsBridge();
  if (!bridge) {
    return;
  }
  const snap = bridge.getSnapshot();
  if (snap.status !== "ready" || typeof snap.revision !== "string") {
    return;
  }

  if (snap.revision === "missing") {
    if (!migratedLegacyWebPrefs) {
      migratedLegacyWebPrefs = true;
      const legacyRead = readLegacyWebSidebarPreferences();
      const legacyMemberId = readLegacyWebDefaultMemberId();
      if (legacyRead !== null || legacyMemberId !== null || pendingLocalPatch !== null) {
        let nextPrefs: SidebarPreferences = legacyRead
          ? legacyRead.prefs
          : cloneSidebarPreferences(DEFAULT_SIDEBAR_PREFERENCES);
        if (
          (!legacyRead || !legacyRead.hasExplicitDefaultMember) &&
          nextPrefs.defaultMemberId === null &&
          legacyMemberId !== null
        ) {
          nextPrefs = { ...nextPrefs, defaultMemberId: legacyMemberId };
        }
        if (pendingLocalPatch !== null) {
          nextPrefs = mergeSidebarPreferencesPatch(nextPrefs, pendingLocalPatch);
        }
        applySidebarPreferencesState(nextPrefs, { writeWebStorage: true });
        void enqueueDevicePrefsSave();
        return;
      }
    }

    if (pendingLocalPatch !== null) {
      const merged = mergeSidebarPreferencesPatch(
        normalizeSidebarPreferences(snap.values),
        pendingLocalPatch,
      );
      applySidebarPreferencesState(merged, { writeWebStorage: true });
      void enqueueDevicePrefsSave();
      return;
    }

    if (!pendingDevicePrefsSave && devicePrefsSaveLoopPromise === null) {
      lastSyncedDeviceRevision = "missing";
      const normalized = normalizeSidebarPreferences(snap.values);
      applySidebarPreferencesState(normalized, { writeWebStorage: false });
    }
    return;
  }

  // Device settings already persisted -> never overwrite with legacy Web localStorage
  migratedLegacyWebPrefs = true;

  if (pendingDevicePrefsSave || devicePrefsSaveLoopPromise !== null) {
    return;
  }

  const diskMissingDefaultMemberKey =
    snap.values === undefined || snap.values.defaultMemberId === undefined;

  if (pendingLocalPatch !== null) {
    let diskBase = normalizeSidebarPreferences(snap.values);
    if (diskMissingDefaultMemberKey && pendingLocalPatch.defaultMemberId === undefined) {
      const legacyMemberId = readLegacyWebDefaultMemberId();
      if (legacyMemberId !== null) {
        diskBase = { ...diskBase, defaultMemberId: legacyMemberId };
      }
    }
    const merged = mergeSidebarPreferencesPatch(diskBase, pendingLocalPatch);
    lastSyncedDeviceRevision = snap.revision;
    applySidebarPreferencesState(merged, { writeWebStorage: true });
    void enqueueDevicePrefsSave();
    return;
  }

  if (snap.revision !== lastSyncedDeviceRevision) {
    lastSyncedDeviceRevision = snap.revision;
    const normalized = normalizeSidebarPreferences(snap.values);
    if (diskMissingDefaultMemberKey) {
      const legacyMemberId = readLegacyWebDefaultMemberId();
      if (legacyMemberId !== null) {
        const migrated: SidebarPreferences = {
          ...normalized,
          defaultMemberId: legacyMemberId,
        };
        applySidebarPreferencesState(migrated, { writeWebStorage: true });
        void enqueueDevicePrefsSave();
        return;
      }
    }
    applySidebarPreferencesState(normalized, { writeWebStorage: true });
  }
}

export function bindSidebarDeviceSettingsBridge(bridge: DevicePrefsSettingsBridge | null): void {
  mountedDevicePrefsBridges.clear();
  if (bridge) {
    mountedDevicePrefsBridges.add(bridge);
    reconcileSidebarDeviceSettingsBridge();
  }
}

export async function flushSidebarPreferencesWritesForTests(): Promise<void> {
  while (devicePrefsSaveLoopPromise !== null) {
    await devicePrefsSaveLoopPromise;
  }
}

export function getSidebarPreferences(): SidebarPreferences {
  const storage = getWebLocalStorage();
  if (storage && !hydratedPrefsFromWebStorage) {
    hydratedPrefsFromWebStorage = true;
    const legacyMemberId = readLegacyWebDefaultMemberId();
    try {
      const raw = storage.getItem(SIDEBAR_PREFS_STORAGE_KEY);
      if (raw) {
        const parsedObj: unknown = JSON.parse(raw);
        if (parsedObj && typeof parsedObj === "object" && !Array.isArray(parsedObj)) {
          const hasExplicitDefaultMember = Object.prototype.hasOwnProperty.call(
            parsedObj,
            "defaultMemberId",
          );
          const normalized = normalizeSidebarPreferences(parsedObj);
          if (
            !hasExplicitDefaultMember &&
            normalized.defaultMemberId === null &&
            legacyMemberId !== null
          ) {
            memorySidebarPrefs = { ...normalized, defaultMemberId: legacyMemberId };
          } else {
            memorySidebarPrefs = normalized;
          }
        } else {
          memorySidebarPrefs = {
            ...cloneSidebarPreferences(DEFAULT_SIDEBAR_PREFERENCES),
            defaultMemberId: legacyMemberId,
          };
        }
      } else if (legacyMemberId !== null) {
        memorySidebarPrefs = {
          ...cloneSidebarPreferences(DEFAULT_SIDEBAR_PREFERENCES),
          defaultMemberId: legacyMemberId,
        };
      }
    } catch {
      memorySidebarPrefs = {
        ...cloneSidebarPreferences(DEFAULT_SIDEBAR_PREFERENCES),
        defaultMemberId: legacyMemberId,
      };
    }
  }
  return memorySidebarPrefs;
}

export function updateSidebarPreferences(
  patchOrUpdater: SidebarPreferencesUpdater,
): SidebarPreferences {
  const current = getSidebarPreferences();
  const patch = typeof patchOrUpdater === "function" ? patchOrUpdater(current) : patchOrUpdater;
  const next = mergeSidebarPreferencesPatch(current, patch);

  if (sidebarPreferencesEqual(current, next)) {
    return current;
  }

  const diff = diffSidebarPreferences(current, next);
  localEditSeq += 1;
  pendingLocalPatch = mergePendingLocalPatch(pendingLocalPatch, diff);

  applySidebarPreferencesState(next, { writeWebStorage: true });

  const activeBridge = getActiveDevicePrefsBridge();
  if (activeBridge && activeBridge.getSnapshot().status === "ready") {
    void enqueueDevicePrefsSave();
  }

  return memorySidebarPrefs;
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

function useOptionalSidebarDeviceSettings(): SettingsState<
  typeof SidebarDevicePreferencesSchema
> | null {
  if (customUseSettingsHookForTests) {
    return customUseSettingsHookForTests();
  }
  const candidateFn = (
    PaseoPluginClient as {
      useSettings?: typeof PaseoPluginClient.useSettings;
    }
  ).useSettings;
  if (typeof candidateFn !== "function") {
    return null;
  }
  try {
    return candidateFn(sidebarDevicePreferencesSettings);
  } catch {
    return null;
  }
}

function useEnsureSidebarDeviceSettingsBridge(): void {
  const deviceSettings = useOptionalSidebarDeviceSettings();
  const latestDeviceSettingsRef = useRef(deviceSettings);
  latestDeviceSettingsRef.current = deviceSettings;

  const hookBridge = useRef<DevicePrefsSettingsBridge | null>(null);
  if (deviceSettings !== null && hookBridge.current === null) {
    hookBridge.current = {
      getSnapshot() {
        const current = latestDeviceSettingsRef.current;
        if (!current) {
          return { status: "loading" };
        }
        if (current.status === "ready") {
          return {
            status: "ready",
            revision: current.revision,
            values: current.values,
          };
        }
        if (current.status === "invalid") {
          return {
            status: "invalid",
            revision: current.revision,
          };
        }
        if (current.status === "error") {
          return { status: "error" };
        }
        return { status: "loading" };
      },
      save(values, revision) {
        const current = latestDeviceSettingsRef.current;
        if (!current) {
          return Promise.resolve(false);
        }
        return current.save(values, revision);
      },
      reload() {
        const current = latestDeviceSettingsRef.current;
        if (!current) {
          return Promise.resolve();
        }
        return current.reload();
      },
    };
  }

  const deviceStatus = deviceSettings?.status ?? null;
  let deviceRevision: string | null = null;
  if (
    deviceSettings &&
    (deviceSettings.status === "ready" || deviceSettings.status === "invalid")
  ) {
    deviceRevision = deviceSettings.revision;
  }

  const hasBridge = hookBridge.current !== null;

  useEffect(() => {
    const bridge = hookBridge.current;
    if (!bridge) {
      return;
    }
    mountedDevicePrefsBridges.add(bridge);
    return () => {
      mountedDevicePrefsBridges.delete(bridge);
    };
  }, [hasBridge]);

  useEffect(() => {
    if (!hasBridge) {
      return;
    }
    reconcileSidebarDeviceSettingsBridge();
  }, [deviceRevision, deviceStatus, hasBridge]);
}

export function useSidebarPreferences(): readonly [
  SidebarPreferences,
  (patchOrUpdater: SidebarPreferencesUpdater) => SidebarPreferences,
] {
  useEnsureSidebarDeviceSettingsBridge();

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

export function getDeviceSoundPreferences(): DeviceSoundPreferences {
  return getSidebarPreferences().soundPrefs;
}

export function updateDeviceSoundPreferences(patch: SoundPreferencesPatch): DeviceSoundPreferences {
  return updateSidebarPreferences({ soundPrefs: patch }).soundPrefs;
}

export function useSoundPreferences(): readonly [
  DeviceSoundPreferences,
  (patch: SoundPreferencesPatch) => DeviceSoundPreferences,
] {
  const [prefs, updateSidebarPrefs] = useSidebarPreferences();
  const updateSoundPrefs = useCallback(
    (patch: SoundPreferencesPatch) => {
      return updateSidebarPrefs({ soundPrefs: patch }).soundPrefs;
    },
    [updateSidebarPrefs],
  );
  return [prefs.soundPrefs, updateSoundPrefs] as const;
}

export function isSoundDndActive(
  prefs: Pick<DeviceSoundPreferences, "dndUntil">,
  nowMs: number = Date.now(),
): boolean {
  return (
    typeof prefs.dndUntil === "number" && Number.isFinite(prefs.dndUntil) && prefs.dndUntil > nowMs
  );
}

export function setSoundDndMinutes(minutes: number | null): DeviceSoundPreferences {
  if (minutes === null || !Number.isFinite(minutes) || minutes <= 0) {
    return updateDeviceSoundPreferences({ dndUntil: null });
  }
  return updateDeviceSoundPreferences({
    dndUntil: Date.now() + Math.round(minutes * 60_000),
  });
}

export function toggleSoundMuted(): DeviceSoundPreferences {
  const current = getDeviceSoundPreferences();
  return updateDeviceSoundPreferences({ muted: !current.muted });
}

interface MinimalFocusDocument {
  visibilityState?: string;
  hasFocus?: () => boolean;
}

interface MinimalAudioParam {
  setValueAtTime(value: number, startTime: number): void;
  linearRampToValueAtTime(value: number, endTime: number): void;
}

interface MinimalAudioNode {
  connect(destination: unknown): void;
}

interface MinimalOscillatorNode extends MinimalAudioNode {
  type: string;
  frequency: MinimalAudioParam;
  start(when?: number): void;
  stop(when?: number): void;
}

interface MinimalGainNode extends MinimalAudioNode {
  gain: MinimalAudioParam;
}

interface MinimalAudioContext {
  currentTime: number;
  state?: string;
  destination: unknown;
  resume?: () => Promise<void>;
  createOscillator(): MinimalOscillatorNode;
  createGain(): MinimalGainNode;
}

type MinimalAudioContextConstructor = new () => MinimalAudioContext;

let sharedWebAudioContext: MinimalAudioContext | null = null;

export function resetWebAudioFallbackForTests(): void {
  sharedWebAudioContext = null;
}

/** Returns true when the Web app tab/window is visible and focused; non-Web returns false. */
export function isWebAppFocused(): boolean {
  if (Platform.OS !== "web") {
    return false;
  }
  try {
    const doc = (globalThis as { document?: MinimalFocusDocument }).document;
    if (!doc) {
      return false;
    }
    if (doc.visibilityState === "hidden") {
      return false;
    }
    if (typeof doc.hasFocus === "function") {
      return Boolean(doc.hasFocus());
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Web-only fallback tone synthesizer using Web Audio API.
 * Silently resolves when AudioContext is unavailable or autoplay is blocked.
 */
export async function playWebAudioToneFallback(
  notes: readonly SoundNoteSpec[],
  volume: number,
): Promise<void> {
  if (Platform.OS !== "web" || notes.length === 0) {
    return;
  }
  const clampedVol = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 0));
  if (clampedVol <= 0) {
    return;
  }

  try {
    const scope = globalThis as {
      AudioContext?: MinimalAudioContextConstructor;
      webkitAudioContext?: MinimalAudioContextConstructor;
      window?: {
        AudioContext?: MinimalAudioContextConstructor;
        webkitAudioContext?: MinimalAudioContextConstructor;
      };
    };
    const AudioCtx =
      scope.AudioContext ??
      scope.webkitAudioContext ??
      scope.window?.AudioContext ??
      scope.window?.webkitAudioContext;
    if (typeof AudioCtx !== "function") {
      return;
    }

    if (!sharedWebAudioContext) {
      sharedWebAudioContext = new AudioCtx();
    }
    const ctx = sharedWebAudioContext;
    if (ctx.state === "suspended" && typeof ctx.resume === "function") {
      await ctx.resume().catch(() => {});
    }

    const baseTime = Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0;
    let maxEndOffsetMs = 0;

    for (const note of notes) {
      const delayMs = Math.max(0, note.delayMs ?? 0);
      const durationMs = Math.max(20, note.durationMs);
      const startTime = baseTime + delayMs / 1000;
      const durSec = durationMs / 1000;
      const endTime = startTime + durSec;
      const attackSec = Math.min(0.01, durSec * 0.4);
      const peakGain = Math.max(0.001, Math.min(0.95, (note.gain ?? 0.25) * clampedVol));

      const osc = ctx.createOscillator();
      const gainNode = ctx.createGain();
      osc.type = note.waveform;
      osc.frequency.setValueAtTime(note.freqHz, startTime);
      if (typeof note.sweepToHz === "number" && note.sweepToHz > 0) {
        osc.frequency.linearRampToValueAtTime(note.sweepToHz, endTime);
      }

      gainNode.gain.setValueAtTime(0, startTime);
      gainNode.gain.linearRampToValueAtTime(peakGain, startTime + attackSec);
      gainNode.gain.linearRampToValueAtTime(0, endTime);

      osc.connect(gainNode);
      gainNode.connect(ctx.destination);
      osc.start(startTime);
      osc.stop(endTime + 0.01);

      maxEndOffsetMs = Math.max(maxEndOffsetMs, delayMs + durationMs);
    }

    if (maxEndOffsetMs > 0) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, Math.min(2500, Math.ceil(maxEndOffsetMs)));
      });
    }
  } catch {
    // Autoplay blocked or Web Audio unsupported — silently resolve
  }
}

export function resetSidebarPreferencesForTests(): void {
  hydratedPrefsFromWebStorage = false;
  migratedLegacyWebPrefs = false;
  pendingLocalPatch = null;
  localEditSeq = 0;
  lastSyncedDeviceRevision = null;
  pendingDevicePrefsSave = false;
  devicePrefsSaveLoopPromise = null;
  mountedDevicePrefsBridges.clear();
  customUseSettingsHookForTests = null;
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

function extractRegistryProfiles(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (parsed && typeof parsed === "object") {
    const hostsField = (parsed as { hosts?: unknown }).hosts;
    if (Array.isArray(hostsField)) {
      return hostsField;
    }
  }
  return [];
}

function extractProfileServerId(rec: Record<string, unknown>): string | null {
  if (typeof rec.serverId === "string" && rec.serverId.trim()) {
    return rec.serverId.trim();
  }
  if (typeof rec.id === "string" && rec.id.trim()) {
    return rec.id.trim();
  }
  return null;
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
    const profiles = extractRegistryProfiles(parsed);

    for (const profile of profiles) {
      if (!profile || typeof profile !== "object") continue;
      const rec = profile as Record<string, unknown>;
      const serverId = extractProfileServerId(rec);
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

interface MinimalNavigator {
  platform?: string;
  userAgent?: string;
}

interface MinimalKeyboardOrMouseEvent {
  key?: string;
  code?: string;
  button?: number;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  defaultPrevented?: boolean;
  target?: unknown;
  preventDefault(): void;
  stopPropagation?(): void;
}

interface MinimalWindow {
  innerWidth: number;
  innerHeight: number;
  addEventListener(
    type: string,
    listener: (event: MinimalKeyboardOrMouseEvent) => void,
    capture?: boolean,
  ): void;
  removeEventListener(
    type: string,
    listener: (event: MinimalKeyboardOrMouseEvent) => void,
    capture?: boolean,
  ): void;
}

interface MinimalDomNode {
  style: Record<string, string>;
  textContent: string | null;
  appendChild(child: MinimalDomNode): void;
  remove(): void;
  setAttribute(name: string, value: string): void;
  removeAttribute?(name: string): void;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  addEventListener(type: string, listener: (event?: unknown) => void): void;
  removeEventListener?(type: string, listener: (event?: unknown) => void): void;
  contains?(other: unknown): boolean;
  querySelector?(selector: string): MinimalDomNode | null;
}

interface MinimalDocument {
  body: MinimalDomNode | null;
  createElement(tag: string): MinimalDomNode;
}

export function isMacWebPlatform(): boolean {
  if (Platform.OS !== "web") {
    return false;
  }
  const nav = (globalThis as { navigator?: MinimalNavigator }).navigator;
  return /Mac|iPhone|iPad/i.test(nav?.platform || nav?.userAgent || "");
}

export function isEditableEventTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") {
    return false;
  }
  const el = target as {
    tagName?: string;
    isContentEditable?: boolean;
    getAttribute?: (attr: string) => string | null;
  };
  if (el.isContentEditable) {
    return true;
  }
  const role = el.getAttribute?.("role");
  if (role === "textbox") {
    return true;
  }
  return /^(INPUT|TEXTAREA|SELECT)$/i.test(el.tagName ?? "");
}

export function getHistoryShortcutLabels(
  useBrackets: boolean,
): { back: string; forward: string } | null {
  if (Platform.OS !== "web") {
    return null;
  }
  const mac = isMacWebPlatform();
  if (useBrackets) {
    return mac ? { back: "⌘[", forward: "⌘]" } : { back: "Ctrl+[", forward: "Ctrl+]" };
  }
  return mac ? { back: "⌘←", forward: "⌘→" } : { back: "Alt+←", forward: "Alt+→" };
}

export function getArchiveShortcutLabel(): string {
  return isMacWebPlatform() ? "⌘⇧⌫" : "Ctrl+Shift+Backspace";
}

export function subscribeSidebarKeyboardShortcuts(options: {
  useBracketShortcuts: boolean;
  onNavigateHistory(direction: -1 | 1): void;
  onTriggerArchive(): void;
}): () => void {
  if (Platform.OS !== "web") {
    return () => {};
  }
  const win = (globalThis as { window?: MinimalWindow }).window;
  if (!win || typeof win.addEventListener !== "function") {
    return () => {};
  }

  const mac = isMacWebPlatform();

  const onKeyDown = (event: MinimalKeyboardOrMouseEvent) => {
    if (event.isComposing) {
      return;
    }

    // Double-press Cmd+Shift+Backspace (macOS) / Ctrl+Shift+Backspace (Win/Linux)
    const primaryMod = mac
      ? Boolean(event.metaKey) && !event.ctrlKey
      : Boolean(event.ctrlKey) && !event.metaKey;
    const targetValue =
      event.target && typeof event.target === "object"
        ? (event.target as { value?: unknown }).value
        : undefined;
    const hasTypedTextInField =
      isEditableEventTarget(event.target) &&
      typeof targetValue === "string" &&
      targetValue.length > 0;
    if (
      event.key === "Backspace" &&
      event.shiftKey &&
      !event.altKey &&
      primaryMod &&
      !hasTypedTextInField
    ) {
      event.preventDefault();
      options.onTriggerArchive();
      return;
    }

    // Optional bracket shortcuts: Cmd+[ / Cmd+] (or Ctrl+[ / Ctrl+])
    if (options.useBracketShortcuts) {
      const isLeftBracket = event.code === "BracketLeft" || event.key === "[";
      const isRightBracket = event.code === "BracketRight" || event.key === "]";
      if (
        (isLeftBracket || isRightBracket) &&
        !event.shiftKey &&
        !event.altKey &&
        primaryMod &&
        !event.defaultPrevented
      ) {
        const targetWithClosest = event.target as { closest?: (sel: string) => unknown } | null;
        if (targetWithClosest?.closest?.(".cm-editor")) {
          return;
        }
        event.preventDefault();
        event.stopPropagation?.();
        options.onNavigateHistory(isLeftBracket ? -1 : 1);
        return;
      }
    }

    // Standard history navigation: Cmd+Left / Cmd+Right on macOS, Alt+Left / Alt+Right elsewhere
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const historyMod = mac
        ? Boolean(event.metaKey) && !event.ctrlKey && !event.altKey
        : Boolean(event.altKey) && !event.ctrlKey && !event.metaKey;
      if (
        historyMod &&
        !event.shiftKey &&
        !event.defaultPrevented &&
        !isEditableEventTarget(event.target)
      ) {
        event.preventDefault();
        options.onNavigateHistory(event.key === "ArrowLeft" ? -1 : 1);
      }
    }
  };

  const onMouseUp = (event: MinimalKeyboardOrMouseEvent) => {
    if (event.button !== 3 && event.button !== 4) {
      return;
    }
    event.preventDefault();
    options.onNavigateHistory(event.button === 3 ? -1 : 1);
  };

  win.addEventListener("keydown", onKeyDown, true);
  win.addEventListener("mouseup", onMouseUp, true);
  return () => {
    win.removeEventListener("keydown", onKeyDown, true);
    win.removeEventListener("mouseup", onMouseUp, true);
  };
}

export function prefersReducedMotionWeb(): boolean {
  if (Platform.OS !== "web") {
    return false;
  }
  const matchMediaFn = (globalThis as { matchMedia?: (query: string) => { matches: boolean } })
    .matchMedia;
  try {
    return Boolean(matchMediaFn?.("(prefers-reduced-motion: reduce)").matches);
  } catch {
    return false;
  }
}

export function canShowFloatingDetailCard(): boolean {
  if (Platform.OS !== "web") {
    return false;
  }
  const doc = (globalThis as { document?: MinimalDocument }).document;
  return Boolean(doc?.body);
}

export interface FloatingDetailRowSpec {
  label: string;
  value: string;
  subvalue?: string | null;
  valueColor?: string;
  mono?: boolean;
}

export interface FloatingDetailCardColors {
  surface1: string;
  surface2: string;
  border: string;
  foreground: string;
  foregroundMuted: string;
}

export interface FloatingDetailCardActionSpec {
  label: string;
  copiedLabel?: string;
  onPress: () => void | Promise<void>;
}

export interface FloatingDetailLabelStyleSpec {
  color: string;
  backgroundColor: string;
  borderColor: string;
}

export interface FloatingDetailCardUpdateSpec {
  title: string;
  ariaLabel: string;
  rows: readonly FloatingDetailRowSpec[];
  labels: readonly string[];
  labelStyles?: readonly (FloatingDetailLabelStyleSpec | null)[];
  labelsHeading?: string;
  actionButton?: FloatingDetailCardActionSpec | null;
  colors: FloatingDetailCardColors;
}

export interface FloatingDetailCardSpec extends FloatingDetailCardUpdateSpec {
  anchor: { x: number; y: number; width: number; height: number };
  fontSource?: unknown;
  onPointerPresence?: (inside: boolean) => void;
  onDismiss?: () => void;
}

export interface FloatingDetailCardHandle {
  update(next: FloatingDetailCardUpdateSpec): void;
  close(): void;
}

const NOOP_FLOATING_CARD_HANDLE: FloatingDetailCardHandle = {
  update: () => {},
  close: () => {},
};

const DEFAULT_WEB_FONT =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
const DEFAULT_WEB_MONO = "ui-monospace, SFMono-Regular, Menlo, monospace";

function readElementFontFamily(source: unknown): string {
  const getComputed = (
    globalThis as { getComputedStyle?: (node: unknown) => { fontFamily?: string } }
  ).getComputedStyle;
  if (!getComputed || !source || typeof source !== "object") {
    return DEFAULT_WEB_FONT;
  }
  try {
    const node = source as MinimalDomNode;
    const candidate = node.querySelector?.("[dir]") ?? node;
    return getComputed(candidate).fontFamily || DEFAULT_WEB_FONT;
  } catch {
    return DEFAULT_WEB_FONT;
  }
}

interface FloatingDetailRowDomSlot {
  blockEl: MinimalDomNode;
  labelEl: MinimalDomNode;
  valueEl: MinimalDomNode;
  subvalueEl: MinimalDomNode;
}

let activeFloatingCardDismiss: ((notifyOwner: boolean) => void) | null = null;

export function dismissActiveFloatingDetailCard(): void {
  activeFloatingCardDismiss?.(true);
}

export function subscribeWebOverlayDismiss(options: {
  getInsideNodes(): readonly unknown[];
  onDismiss(): void;
}): () => void {
  if (Platform.OS !== "web") {
    return () => {};
  }
  const win = (globalThis as { window?: MinimalWindow }).window;
  if (!win || typeof win.addEventListener !== "function") {
    return () => {};
  }

  const onPointerDown = (event: MinimalKeyboardOrMouseEvent) => {
    const target = event.target;
    const insideNodes = options.getInsideNodes();
    for (const candidate of insideNodes) {
      if (candidate && typeof candidate === "object") {
        const domCandidate = candidate as MinimalDomNode;
        if (domCandidate === target || domCandidate.contains?.(target)) {
          return;
        }
      }
    }
    options.onDismiss();
  };

  const onKeyDown = (event: MinimalKeyboardOrMouseEvent) => {
    if (event.isComposing) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation?.();
      options.onDismiss();
    }
  };

  win.addEventListener("pointerdown", onPointerDown, true);
  win.addEventListener("keydown", onKeyDown, true);
  return () => {
    win.removeEventListener("pointerdown", onPointerDown, true);
    win.removeEventListener("keydown", onKeyDown, true);
  };
}

export function showFloatingDetailCard(spec: FloatingDetailCardSpec): FloatingDetailCardHandle {
  if (!canShowFloatingDetailCard()) {
    return NOOP_FLOATING_CARD_HANDLE;
  }
  const doc = (globalThis as { document?: MinimalDocument }).document;
  const win = (globalThis as { window?: MinimalWindow }).window;
  if (!doc?.body || !win) {
    return NOOP_FLOATING_CARD_HANDLE;
  }

  // Enforce global mutual exclusion so at most one tooltip exists on screen
  activeFloatingCardDismiss?.(true);

  const makeDiv = (style: Record<string, string>, text?: string): MinimalDomNode => {
    const el = doc.createElement("div");
    Object.assign(el.style, style);
    if (text !== undefined) {
      el.textContent = text;
    }
    return el;
  };

  const bridgeGap = 8;
  const edgeMargin = 12;

  const root = makeDiv({
    position: "fixed",
    zIndex: "2147483000",
    pointerEvents: "auto",
    boxSizing: "border-box",
    visibility: "hidden",
    padding: `0 ${bridgeGap}px`,
    maxWidth: "min(360px, calc(100vw - 16px))",
    fontFamily: readElementFontFamily(spec.fontSource),
    fontSize: "12px",
    lineHeight: "1.45",
    textAlign: "left",
    fontVariantNumeric: "tabular-nums",
  });
  root.setAttribute("role", "tooltip");
  root.addEventListener("pointerenter", () => spec.onPointerPresence?.(true));
  root.addEventListener("pointerleave", () => spec.onPointerPresence?.(false));

  const card = makeDiv({
    boxSizing: "border-box",
    minWidth: "248px",
    maxWidth: "336px",
    padding: "12px",
    borderRadius: "10px",
    border: `1px solid ${spec.colors.border}`,
    backgroundColor: spec.colors.surface1,
    color: spec.colors.foreground,
    boxShadow: "0 8px 24px rgba(0, 0, 0, 0.22)",
    display: "flex",
    flexDirection: "column",
    gap: "8px",
  });
  root.appendChild(card);

  const titleEl = makeDiv({
    fontSize: "13px",
    fontWeight: "500",
    color: spec.colors.foreground,
    overflowWrap: "anywhere",
    paddingBottom: "4px",
    borderBottom: `1px solid ${spec.colors.border}`,
  });
  card.appendChild(titleEl);

  const rowsContainer = makeDiv({
    display: "flex",
    flexDirection: "column",
    gap: "8px",
  });
  card.appendChild(rowsContainer);

  const labelsBlock = makeDiv({
    display: "none",
    flexDirection: "column",
    gap: "4px",
    paddingTop: "4px",
    borderTop: `1px solid ${spec.colors.border}`,
  });
  const labelsHeadingEl = makeDiv({
    display: "none",
    fontSize: "11px",
    fontWeight: "500",
    color: spec.colors.foregroundMuted,
  });
  const chipsWrap = makeDiv({
    display: "flex",
    flexWrap: "wrap",
    gap: "4px",
  });
  labelsBlock.appendChild(labelsHeadingEl);
  labelsBlock.appendChild(chipsWrap);
  card.appendChild(labelsBlock);

  const actionFooter = makeDiv({
    display: "none",
    paddingTop: "8px",
    borderTop: `1px solid ${spec.colors.border}`,
  });
  const actionBtnEl = doc.createElement("button");
  actionBtnEl.setAttribute("type", "button");
  Object.assign(actionBtnEl.style, {
    width: "100%",
    padding: "6px 10px",
    borderRadius: "6px",
    fontSize: "11px",
    fontWeight: "500",
    cursor: "pointer",
    textAlign: "center",
    fontFamily: "inherit",
    outline: "none",
  });
  let currentActionSpec: FloatingDetailCardActionSpec | null = null;
  let actionFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
  actionBtnEl.addEventListener("click", () => {
    const activeAction = currentActionSpec;
    if (!activeAction) {
      return;
    }
    void Promise.resolve(activeAction.onPress())
      .then(() => {
        if (activeAction.copiedLabel) {
          actionBtnEl.textContent = activeAction.copiedLabel;
          if (actionFeedbackTimer !== null) {
            clearTimeout(actionFeedbackTimer);
          }
          actionFeedbackTimer = setTimeout(() => {
            actionFeedbackTimer = null;
            if (currentActionSpec) {
              actionBtnEl.textContent = currentActionSpec.label;
            }
          }, 1800);
        }
      })
      .catch(() => {});
  });
  actionFooter.appendChild(actionBtnEl);
  card.appendChild(actionFooter);

  const rowSlots: FloatingDetailRowDomSlot[] = [];
  const chipSlots: MinimalDomNode[] = [];

  const applyContent = (payload: FloatingDetailCardUpdateSpec) => {
    root.setAttribute("aria-label", payload.ariaLabel);
    Object.assign(card.style, {
      border: `1px solid ${payload.colors.border}`,
      backgroundColor: payload.colors.surface1,
      color: payload.colors.foreground,
    });

    titleEl.textContent = payload.title;
    Object.assign(titleEl.style, {
      color: payload.colors.foreground,
      borderBottom: `1px solid ${payload.colors.border}`,
    });

    for (let i = 0; i < payload.rows.length; i += 1) {
      const row = payload.rows[i];
      let slot = rowSlots[i];
      if (!slot) {
        const blockEl = makeDiv({
          display: "flex",
          flexDirection: "column",
          gap: "2px",
        });
        const labelEl = makeDiv({
          fontSize: "11px",
          fontWeight: "500",
          color: payload.colors.foregroundMuted,
        });
        const valueEl = makeDiv({
          fontSize: "12px",
          fontWeight: "400",
          overflowWrap: "anywhere",
        });
        const subvalueEl = makeDiv({
          display: "none",
          fontSize: "11px",
          fontWeight: "400",
          overflowWrap: "anywhere",
        });
        blockEl.appendChild(labelEl);
        blockEl.appendChild(valueEl);
        blockEl.appendChild(subvalueEl);
        rowsContainer.appendChild(blockEl);
        slot = { blockEl, labelEl, valueEl, subvalueEl };
        rowSlots.push(slot);
      }

      slot.labelEl.textContent = row.label;
      slot.labelEl.style.color = payload.colors.foregroundMuted;

      slot.valueEl.textContent = row.value;
      Object.assign(slot.valueEl.style, {
        color: row.valueColor ?? payload.colors.foreground,
        fontFamily: row.mono ? DEFAULT_WEB_MONO : "inherit",
      });

      if (row.subvalue) {
        slot.subvalueEl.textContent = row.subvalue;
        Object.assign(slot.subvalueEl.style, {
          display: "block",
          color: payload.colors.foregroundMuted,
          fontFamily: row.mono ? DEFAULT_WEB_MONO : "inherit",
        });
      } else {
        slot.subvalueEl.textContent = "";
        slot.subvalueEl.style.display = "none";
      }
    }

    while (rowSlots.length > payload.rows.length) {
      const removed = rowSlots.pop();
      removed?.blockEl.remove();
    }

    if (payload.labels.length > 0) {
      Object.assign(labelsBlock.style, {
        display: "flex",
        borderTop: `1px solid ${payload.colors.border}`,
      });
      if (payload.labelsHeading) {
        labelsHeadingEl.textContent = payload.labelsHeading;
        Object.assign(labelsHeadingEl.style, {
          display: "block",
          color: payload.colors.foregroundMuted,
        });
      } else {
        labelsHeadingEl.textContent = "";
        labelsHeadingEl.style.display = "none";
      }

      for (let i = 0; i < payload.labels.length; i += 1) {
        let chipEl = chipSlots[i];
        if (!chipEl) {
          chipEl = makeDiv({
            fontSize: "11px",
            fontWeight: "400",
            borderRadius: "6px",
            padding: "2px 6px",
          });
          chipsWrap.appendChild(chipEl);
          chipSlots.push(chipEl);
        }
        chipEl.textContent = payload.labels[i];
        const customChipStyle = payload.labelStyles?.[i] ?? null;
        Object.assign(chipEl.style, {
          color: customChipStyle ? customChipStyle.color : payload.colors.foregroundMuted,
          backgroundColor: customChipStyle
            ? customChipStyle.backgroundColor
            : payload.colors.surface2,
          border: `1px solid ${customChipStyle ? customChipStyle.borderColor : payload.colors.border}`,
        });
      }

      while (chipSlots.length > payload.labels.length) {
        const removedChip = chipSlots.pop();
        removedChip?.remove();
      }
    } else {
      labelsBlock.style.display = "none";
    }

    currentActionSpec = payload.actionButton ?? null;
    if (currentActionSpec) {
      Object.assign(actionFooter.style, {
        display: "block",
        borderTop: `1px solid ${payload.colors.border}`,
      });
      actionBtnEl.textContent = currentActionSpec.label;
      Object.assign(actionBtnEl.style, {
        color: payload.colors.foreground,
        backgroundColor: payload.colors.surface2,
        border: `1px solid ${payload.colors.border}`,
      });
    } else {
      actionFooter.style.display = "none";
      actionBtnEl.textContent = "";
    }
  };

  applyContent(spec);
  doc.body.appendChild(root);

  const computeAndApplyPosition = () => {
    const rect = root.getBoundingClientRect();
    let left = spec.anchor.x + spec.anchor.width;
    if (left + rect.width > win.innerWidth - edgeMargin + bridgeGap) {
      const leftCandidate = spec.anchor.x - rect.width;
      if (leftCandidate >= edgeMargin - bridgeGap) {
        left = leftCandidate;
      } else {
        left = Math.max(edgeMargin - bridgeGap, win.innerWidth - edgeMargin - rect.width);
      }
    }
    const top = Math.max(
      edgeMargin,
      Math.min(spec.anchor.y, win.innerHeight - edgeMargin - rect.height),
    );
    Object.assign(root.style, {
      left: `${Math.round(left)}px`,
      top: `${Math.round(top)}px`,
      visibility: "visible",
    });
  };

  computeAndApplyPosition();

  let closed = false;
  const teardown = (notifyOwner: boolean) => {
    if (closed) {
      return;
    }
    closed = true;
    if (actionFeedbackTimer !== null) {
      clearTimeout(actionFeedbackTimer);
      actionFeedbackTimer = null;
    }
    if (activeFloatingCardDismiss === teardown) {
      activeFloatingCardDismiss = null;
    }
    win.removeEventListener("scroll", onGlobalDismiss, true);
    win.removeEventListener("blur", onGlobalDismiss);
    win.removeEventListener("keydown", onGlobalKeyDown, true);
    root.remove();
    if (notifyOwner) {
      spec.onDismiss?.();
    }
  };

  const onGlobalDismiss = () => {
    teardown(true);
  };

  const onGlobalKeyDown = (event: MinimalKeyboardOrMouseEvent) => {
    if (!event.isComposing && event.key === "Escape") {
      teardown(true);
    }
  };

  win.addEventListener("scroll", onGlobalDismiss, true);
  win.addEventListener("blur", onGlobalDismiss);
  win.addEventListener("keydown", onGlobalKeyDown, true);
  activeFloatingCardDismiss = teardown;

  return {
    update(next: FloatingDetailCardUpdateSpec) {
      if (closed) {
        return;
      }
      applyContent(next);
      computeAndApplyPosition();
    },
    close() {
      teardown(false);
    },
  };
}

export interface SidebarWorkspaceDragPayload {
  key: string;
  hostId: string;
  workspaceId: string;
  ownerId: string | null;
}

interface MinimalDragEvent {
  preventDefault(): void;
  stopPropagation(): void;
  relatedTarget?: unknown;
  dataTransfer?: {
    effectAllowed?: string;
    dropEffect?: string;
    setData?(format: string, data: string): void;
  } | null;
}

let activeWorkspaceDrag: SidebarWorkspaceDragPayload | null = null;
let hoveredOwnerGroupId: string | null = null;
let dragHoverClearTimer: ReturnType<typeof setTimeout> | null = null;
const dragListeners = new Set<() => void>();

function notifyDragListeners(): void {
  for (const listener of dragListeners) {
    listener();
  }
}

function setActiveWorkspaceDrag(next: SidebarWorkspaceDragPayload | null): void {
  activeWorkspaceDrag = next;
  if (!next) {
    if (dragHoverClearTimer !== null) {
      clearTimeout(dragHoverClearTimer);
      dragHoverClearTimer = null;
    }
    hoveredOwnerGroupId = null;
  }
  notifyDragListeners();
}

function setHoveredOwnerGroupId(groupId: string | null): void {
  if (dragHoverClearTimer !== null) {
    clearTimeout(dragHoverClearTimer);
    dragHoverClearTimer = null;
  }
  if (groupId !== null) {
    if (hoveredOwnerGroupId !== groupId) {
      hoveredOwnerGroupId = groupId;
      notifyDragListeners();
    }
    return;
  }
  dragHoverClearTimer = setTimeout(() => {
    dragHoverClearTimer = null;
    if (hoveredOwnerGroupId !== null) {
      hoveredOwnerGroupId = null;
      notifyDragListeners();
    }
  }, 80);
}

function subscribeDragStore(listener: () => void): () => void {
  dragListeners.add(listener);
  return () => {
    dragListeners.delete(listener);
  };
}

export function useActiveWorkspaceDrag(): SidebarWorkspaceDragPayload | null {
  return useSyncExternalStore(
    subscribeDragStore,
    () => activeWorkspaceDrag,
    () => null,
  );
}

export function useHoveredOwnerDropGroup(): string | null {
  return useSyncExternalStore(
    subscribeDragStore,
    () => hoveredOwnerGroupId,
    () => null,
  );
}

export function useWebWorkspaceDragSource(options: {
  enabled: boolean;
  payload: SidebarWorkspaceDragPayload;
  label: string;
}): (node: unknown) => void {
  const [domNode, setDomNode] = useState<MinimalDomNode | null>(null);
  const latestRef = useRef(options);
  latestRef.current = options;

  useEffect(() => {
    if (Platform.OS !== "web" || !options.enabled || !domNode) {
      return;
    }
    if (typeof domNode.setAttribute !== "function") {
      return;
    }
    domNode.setAttribute("draggable", "true");

    let dragStartTimer: ReturnType<typeof setTimeout> | null = null;
    const clearDragStartTimer = () => {
      if (dragStartTimer !== null) {
        clearTimeout(dragStartTimer);
        dragStartTimer = null;
      }
    };

    const onDragStart = (rawEvent?: unknown) => {
      const event = rawEvent as MinimalDragEvent | undefined;
      event?.stopPropagation();
      if (event?.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData?.("text/plain", latestRef.current.label);
      }
      const captured = latestRef.current.payload;
      clearDragStartTimer();
      dragStartTimer = setTimeout(() => {
        dragStartTimer = null;
        setActiveWorkspaceDrag(captured);
      }, 0);
    };

    const onDragEnd = () => {
      clearDragStartTimer();
      setActiveWorkspaceDrag(null);
    };

    domNode.addEventListener("dragstart", onDragStart);
    domNode.addEventListener("dragend", onDragEnd);
    return () => {
      clearDragStartTimer();
      if (activeWorkspaceDrag?.key === latestRef.current.payload.key) {
        setActiveWorkspaceDrag(null);
      }
      domNode.removeAttribute?.("draggable");
      domNode.removeEventListener?.("dragstart", onDragStart);
      domNode.removeEventListener?.("dragend", onDragEnd);
    };
  }, [domNode, options.enabled]);

  return useCallback((node: unknown) => {
    setDomNode((node as MinimalDomNode | null) ?? null);
  }, []);
}

export function useWebOwnerDropTarget(options: {
  enabled: boolean;
  groupId: string;
  canAccept(payload: SidebarWorkspaceDragPayload): boolean;
  onDrop(payload: SidebarWorkspaceDragPayload): void;
}): {
  dropRef: (node: unknown) => void;
  isDropHovered: boolean;
} {
  const [domNode, setDomNode] = useState<MinimalDomNode | null>(null);
  const hoveredGroup = useHoveredOwnerDropGroup();
  const latestRef = useRef(options);
  latestRef.current = options;

  useEffect(() => {
    if (Platform.OS !== "web" || !options.enabled || !domNode) {
      return;
    }
    if (typeof domNode.addEventListener !== "function") {
      return;
    }

    const onDragOver = (rawEvent?: unknown) => {
      const currentDrag = activeWorkspaceDrag;
      if (!currentDrag || !latestRef.current.canAccept(currentDrag)) {
        return;
      }
      const event = rawEvent as MinimalDragEvent | undefined;
      event?.preventDefault();
      event?.stopPropagation();
      if (event?.dataTransfer) {
        event.dataTransfer.dropEffect = "move";
      }
      setHoveredOwnerGroupId(latestRef.current.groupId);
    };

    const onDragLeave = (rawEvent?: unknown) => {
      const event = rawEvent as MinimalDragEvent | undefined;
      if (event?.relatedTarget && domNode.contains?.(event.relatedTarget)) {
        return;
      }
      setHoveredOwnerGroupId(null);
    };

    const onDrop = (rawEvent?: unknown) => {
      const currentDrag = activeWorkspaceDrag;
      if (!currentDrag || !latestRef.current.canAccept(currentDrag)) {
        setHoveredOwnerGroupId(null);
        return;
      }
      const event = rawEvent as MinimalDragEvent | undefined;
      event?.preventDefault();
      event?.stopPropagation();
      setActiveWorkspaceDrag(null);
      latestRef.current.onDrop(currentDrag);
    };

    domNode.addEventListener("dragover", onDragOver);
    domNode.addEventListener("dragleave", onDragLeave);
    domNode.addEventListener("drop", onDrop);
    return () => {
      domNode.removeEventListener?.("dragover", onDragOver);
      domNode.removeEventListener?.("dragleave", onDragLeave);
      domNode.removeEventListener?.("drop", onDrop);
    };
  }, [domNode, options.enabled]);

  const dropRef = useCallback((node: unknown) => {
    setDomNode((node as MinimalDomNode | null) ?? null);
  }, []);

  return {
    dropRef,
    isDropHovered: options.enabled && hoveredGroup === options.groupId,
  };
}

export interface SidebarProjectDragPayload {
  projectKey: string;
  sourceGroupId: string | null;
  title: string;
}

let activeProjectDrag: SidebarProjectDragPayload | null = null;
let hoveredProjectDropTargetId: string | null = null;
let projectDragHoverClearTimer: ReturnType<typeof setTimeout> | null = null;
const projectDragListeners = new Set<() => void>();

function notifyProjectDragListeners(): void {
  for (const listener of projectDragListeners) {
    listener();
  }
}

function setActiveProjectDrag(next: SidebarProjectDragPayload | null): void {
  activeProjectDrag = next;
  if (!next) {
    if (projectDragHoverClearTimer !== null) {
      clearTimeout(projectDragHoverClearTimer);
      projectDragHoverClearTimer = null;
    }
    hoveredProjectDropTargetId = null;
  }
  notifyProjectDragListeners();
}

function setHoveredProjectDropTargetId(targetId: string | null): void {
  if (projectDragHoverClearTimer !== null) {
    clearTimeout(projectDragHoverClearTimer);
    projectDragHoverClearTimer = null;
  }
  if (targetId !== null) {
    if (hoveredProjectDropTargetId !== targetId) {
      hoveredProjectDropTargetId = targetId;
      notifyProjectDragListeners();
    }
    return;
  }
  projectDragHoverClearTimer = setTimeout(() => {
    projectDragHoverClearTimer = null;
    if (hoveredProjectDropTargetId !== null) {
      hoveredProjectDropTargetId = null;
      notifyProjectDragListeners();
    }
  }, 80);
}

function subscribeProjectDragStore(listener: () => void): () => void {
  projectDragListeners.add(listener);
  return () => {
    projectDragListeners.delete(listener);
  };
}

export function useActiveProjectDrag(): SidebarProjectDragPayload | null {
  return useSyncExternalStore(
    subscribeProjectDragStore,
    () => activeProjectDrag,
    () => null,
  );
}

export function useHoveredProjectDropTarget(): string | null {
  return useSyncExternalStore(
    subscribeProjectDragStore,
    () => hoveredProjectDropTargetId,
    () => null,
  );
}

export function useWebProjectDragSource(options: {
  enabled: boolean;
  payload: SidebarProjectDragPayload;
}): (node: unknown) => void {
  const [domNode, setDomNode] = useState<MinimalDomNode | null>(null);
  const latestRef = useRef(options);
  latestRef.current = options;

  useEffect(() => {
    if (Platform.OS !== "web" || !options.enabled || !domNode) {
      return;
    }
    if (typeof domNode.setAttribute !== "function") {
      return;
    }
    domNode.setAttribute("draggable", "true");

    let dragStartTimer: ReturnType<typeof setTimeout> | null = null;
    const clearDragStartTimer = () => {
      if (dragStartTimer !== null) {
        clearTimeout(dragStartTimer);
        dragStartTimer = null;
      }
    };

    const onDragStart = (rawEvent?: unknown) => {
      const event = rawEvent as MinimalDragEvent | undefined;
      event?.stopPropagation();
      if (event?.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData?.("text/plain", latestRef.current.payload.title);
      }
      const captured = latestRef.current.payload;
      clearDragStartTimer();
      dragStartTimer = setTimeout(() => {
        dragStartTimer = null;
        setActiveProjectDrag(captured);
      }, 0);
    };

    const onDragEnd = () => {
      clearDragStartTimer();
      setActiveProjectDrag(null);
    };

    domNode.addEventListener("dragstart", onDragStart);
    domNode.addEventListener("dragend", onDragEnd);
    return () => {
      clearDragStartTimer();
      if (activeProjectDrag?.projectKey === latestRef.current.payload.projectKey) {
        setActiveProjectDrag(null);
      }
      domNode.removeAttribute?.("draggable");
      domNode.removeEventListener?.("dragstart", onDragStart);
      domNode.removeEventListener?.("dragend", onDragEnd);
    };
  }, [domNode, options.enabled]);

  return useCallback((node: unknown) => {
    setDomNode((node as MinimalDomNode | null) ?? null);
  }, []);
}

export function useWebProjectDropTarget(options: {
  enabled: boolean;
  targetId: string;
  canAccept(payload: SidebarProjectDragPayload): boolean;
  onDrop(payload: SidebarProjectDragPayload): void;
}): {
  dropRef: (node: unknown) => void;
  isDropHovered: boolean;
} {
  const [domNode, setDomNode] = useState<MinimalDomNode | null>(null);
  const hoveredTarget = useHoveredProjectDropTarget();
  const latestRef = useRef(options);
  latestRef.current = options;

  useEffect(() => {
    if (Platform.OS !== "web" || !options.enabled || !domNode) {
      return;
    }
    if (typeof domNode.addEventListener !== "function") {
      return;
    }

    const onDragOver = (rawEvent?: unknown) => {
      const currentDrag = activeProjectDrag;
      if (!currentDrag || !latestRef.current.canAccept(currentDrag)) {
        return;
      }
      const event = rawEvent as MinimalDragEvent | undefined;
      event?.preventDefault();
      event?.stopPropagation();
      if (event?.dataTransfer) {
        event.dataTransfer.dropEffect = "move";
      }
      setHoveredProjectDropTargetId(latestRef.current.targetId);
    };

    const onDragLeave = (rawEvent?: unknown) => {
      const event = rawEvent as MinimalDragEvent | undefined;
      if (event?.relatedTarget && domNode.contains?.(event.relatedTarget)) {
        return;
      }
      setHoveredProjectDropTargetId(null);
    };

    const onDrop = (rawEvent?: unknown) => {
      const currentDrag = activeProjectDrag;
      if (!currentDrag || !latestRef.current.canAccept(currentDrag)) {
        setHoveredProjectDropTargetId(null);
        return;
      }
      const event = rawEvent as MinimalDragEvent | undefined;
      event?.preventDefault();
      event?.stopPropagation();
      setActiveProjectDrag(null);
      latestRef.current.onDrop(currentDrag);
    };

    domNode.addEventListener("dragover", onDragOver);
    domNode.addEventListener("dragleave", onDragLeave);
    domNode.addEventListener("drop", onDrop);
    return () => {
      domNode.removeEventListener?.("dragover", onDragOver);
      domNode.removeEventListener?.("dragleave", onDragLeave);
      domNode.removeEventListener?.("drop", onDrop);
    };
  }, [domNode, options.enabled]);

  const dropRef = useCallback((node: unknown) => {
    setDomNode((node as MinimalDomNode | null) ?? null);
  }, []);

  return {
    dropRef,
    isDropHovered: options.enabled && hoveredTarget === options.targetId,
  };
}
