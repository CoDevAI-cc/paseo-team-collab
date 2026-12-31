import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import * as PaseoPluginClient from "@getpaseo/plugin/client";
import type { SettingsState } from "@getpaseo/plugin/client";
import {
  BOT_WORKBENCH_DRAFT_MAX_ENTRIES,
  cloneDefaultBotWorkbenchUiPreferences,
  cloneOfflineMemberPrefsStash,
  DEFAULT_DEVICE_SOUND_PREFERENCES,
  DEFAULT_SIDEBAR_CUSTOM_FIELDS,
  DEFAULT_SIDEBAR_DEVICE_PREFERENCES,
  DEFAULT_SIDEBAR_FIELD_PLACEMENTS,
  DeviceSoundPreferencesSchema,
  nextMonotonicIsoTimestamp,
  normalizeIsoTimestampOrNull,
  normalizeMemberPrefsKey,
  normalizePrimaryBotKey,
  OfflineMemberPrefsStashSchema,
  SIDEBAR_SECTION_AGE_LIMIT_DAYS_MAX,
  SIDEBAR_SECTION_ROW_LIMIT_MAX,
  SidebarDevicePreferencesSchema,
  sidebarDevicePreferencesSettings,
  type BotDockScopeFilter,
  type BotWorkbenchUiInspectorTab,
  type BotWorkbenchUiPreferences,
  type DeviceSoundPreferences,
  type LanguageOverride,
  type OfflineMemberPrefsStashEntry,
  type SidebarCustomFields,
  type SidebarDensityMode,
  type SidebarDevicePreferences,
  type SidebarFieldPlacement,
  type SidebarFieldPlacements,
  type SidebarIndentation,
  type SidebarLabelLimit,
  type SidebarOpenTopWorkspaceOn,
  type SidebarRowHeight,
  type SidebarTextSize,
  type SoundCustomScope,
  type SoundNoteSpec,
} from "../shared/contracts.js";
import {
  deepJsonEqual,
  mergeVisibleOrder,
  moveKey,
  type SidebarGroupBy,
  type SidebarSortBy,
  type SidebarSortDirection,
} from "../shared/sidebar-model.js";

export const DEFAULT_MEMBER_STORAGE_KEY = "team-collab.default-member-id" as const;
export const SIDEBAR_PREFS_STORAGE_KEY = "team-collab.sidebar-prefs.v1" as const;
export const DEVICE_READER_ID_STORAGE_KEY = "team-collab.device-reader-id.v1" as const;
export const NAV_HISTORY_STORAGE_KEY = "team-collab.nav-history.v1" as const;

const PASEO_DAEMON_REGISTRY_STORAGE_KEY = "@paseo:daemon-registry";

export interface SidebarPreferences {
  defaultMemberId: string | null;
  groupBy: SidebarGroupBy;
  sortBy: SidebarSortBy;
  sortDirection: SidebarSortDirection;
  pinnedKeys: string[];
  pinnedOrder: string[];
  manualOrder: boolean;
  workspaceOrder: Record<string, string[]>;
  sectionOrder: Record<string, string[]>;
  collapsedGroups: string[];
  titleLines: 1 | 2 | 3;
  stickyHeaders: boolean;
  collapsedByDefault: boolean;
  openTopWorkspaceOn: SidebarOpenTopWorkspaceOn;
  useBracketHistoryShortcuts: boolean;
  densityMode: SidebarDensityMode;
  densityModeUserSet: boolean;
  textSize: SidebarTextSize;
  rowHeight: SidebarRowHeight;
  indentation: SidebarIndentation;
  customFields: SidebarCustomFields;
  fieldPlacements: SidebarFieldPlacements;
  labelLimit: SidebarLabelLimit;
  sectionRowLimit: number;
  sectionAgeLimitDays: number;
  soundPrefs: DeviceSoundPreferences;
  botDockCollapsed: boolean;
  botDockDismissed: boolean;
  botDockScopeFilter: BotDockScopeFilter;
  botWorkbenchInspectorOpen: boolean;
  botWorkbenchUi: BotWorkbenchUiPreferences;
  pinnedBotKeys: string[];
  botOrder: string[];
  botDockUpdatedAt: string | null;
  workspaceOrderUpdatedAt: string | null;
  primaryBotKey: string | null;
  primaryBotUpdatedAt: string | null;
  syncedPrefsMemberId: string | null;
  offlineMemberPrefsStash: Record<string, OfflineMemberPrefsStashEntry>;
  botGraphShowHistory30d: boolean;
  botGraphLastRootTaskIdsByHost: Record<string, string[]>;
  showTasksHeaderButton: boolean;
  languageOverride: LanguageOverride;
}

export type SoundPreferencesPatch = Partial<Omit<DeviceSoundPreferences, "customScope">> & {
  customScope?: Partial<SoundCustomScope>;
};

export type SidebarPreferencesPatch = Partial<
  Omit<
    SidebarPreferences,
    | "customFields"
    | "fieldPlacements"
    | "workspaceOrder"
    | "sectionOrder"
    | "soundPrefs"
    | "offlineMemberPrefsStash"
    | "botWorkbenchUi"
    | "botGraphLastRootTaskIdsByHost"
  >
> & {
  customFields?: Partial<SidebarCustomFields>;
  fieldPlacements?: Partial<SidebarFieldPlacements>;
  workspaceOrder?: Record<string, string[]>;
  sectionOrder?: Record<string, string[]>;
  soundPrefs?: SoundPreferencesPatch;
  offlineMemberPrefsStash?: Record<string, OfflineMemberPrefsStashEntry>;
  botWorkbenchUi?: Partial<BotWorkbenchUiPreferences>;
  botGraphLastRootTaskIdsByHost?: Record<string, string[]>;
};

export type SidebarPreferencesUpdater =
  | SidebarPreferencesPatch
  | ((prev: SidebarPreferences) => SidebarPreferencesPatch | SidebarPreferences);

export interface UpdateSidebarPreferencesOptions {
  skipAutoStamp?: boolean;
  skipMemberSyncNotify?: boolean;
}

export interface LocalMemberPrefsEditInfo {
  botDomainChanged: boolean;
  wsDomainChanged: boolean;
  primaryDomainChanged: boolean;
}

export const DEFAULT_SIDEBAR_PREFERENCES: Readonly<SidebarPreferences> = Object.freeze({
  ...DEFAULT_SIDEBAR_DEVICE_PREFERENCES,
  defaultMemberId: DEFAULT_SIDEBAR_DEVICE_PREFERENCES.defaultMemberId ?? null,
  pinnedKeys: [...DEFAULT_SIDEBAR_DEVICE_PREFERENCES.pinnedKeys],
  pinnedOrder: [...DEFAULT_SIDEBAR_DEVICE_PREFERENCES.pinnedOrder],
  workspaceOrder: {},
  sectionOrder: {},
  collapsedGroups: [...DEFAULT_SIDEBAR_DEVICE_PREFERENCES.collapsedGroups],
  customFields: { ...DEFAULT_SIDEBAR_CUSTOM_FIELDS },
  fieldPlacements: { ...DEFAULT_SIDEBAR_FIELD_PLACEMENTS },
  soundPrefs: {
    ...DEFAULT_DEVICE_SOUND_PREFERENCES,
    customScope: {
      ...DEFAULT_DEVICE_SOUND_PREFERENCES.customScope,
      ownerIds: [...DEFAULT_DEVICE_SOUND_PREFERENCES.customScope.ownerIds],
    },
  },
  botDockCollapsed: DEFAULT_SIDEBAR_DEVICE_PREFERENCES.botDockCollapsed,
  botDockDismissed: DEFAULT_SIDEBAR_DEVICE_PREFERENCES.botDockDismissed,
  botDockScopeFilter: DEFAULT_SIDEBAR_DEVICE_PREFERENCES.botDockScopeFilter,
  botWorkbenchInspectorOpen: DEFAULT_SIDEBAR_DEVICE_PREFERENCES.botWorkbenchInspectorOpen,
  botWorkbenchUi: cloneDefaultBotWorkbenchUiPreferences(),
  pinnedBotKeys: [...DEFAULT_SIDEBAR_DEVICE_PREFERENCES.pinnedBotKeys],
  botOrder: [...DEFAULT_SIDEBAR_DEVICE_PREFERENCES.botOrder],
  botDockUpdatedAt: DEFAULT_SIDEBAR_DEVICE_PREFERENCES.botDockUpdatedAt,
  workspaceOrderUpdatedAt: DEFAULT_SIDEBAR_DEVICE_PREFERENCES.workspaceOrderUpdatedAt,
  primaryBotKey: DEFAULT_SIDEBAR_DEVICE_PREFERENCES.primaryBotKey,
  primaryBotUpdatedAt: DEFAULT_SIDEBAR_DEVICE_PREFERENCES.primaryBotUpdatedAt,
  syncedPrefsMemberId: DEFAULT_SIDEBAR_DEVICE_PREFERENCES.syncedPrefsMemberId,
  offlineMemberPrefsStash: {},
  botGraphShowHistory30d: DEFAULT_SIDEBAR_DEVICE_PREFERENCES.botGraphShowHistory30d,
  botGraphLastRootTaskIdsByHost: {},
  showTasksHeaderButton: DEFAULT_SIDEBAR_DEVICE_PREFERENCES.showTasksHeaderButton,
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
const devicePrefsReadyListeners = new Set<() => void>();
const localMemberPrefsEditListeners = new Set<(info: LocalMemberPrefsEditInfo) => void>();

function emitDevicePrefsReadyListeners(): void {
  for (const listener of devicePrefsReadyListeners) {
    listener();
  }
}

export function subscribeDevicePrefsReady(listener: () => void): () => void {
  devicePrefsReadyListeners.add(listener);
  return () => {
    devicePrefsReadyListeners.delete(listener);
  };
}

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

export function getWebSessionStorage(): MinimalWebStorage | null {
  if (Platform.OS !== "web") {
    return null;
  }
  try {
    const candidate = (globalThis as { sessionStorage?: MinimalWebStorage }).sessionStorage;
    return candidate &&
      typeof candidate.getItem === "function" &&
      typeof candidate.setItem === "function"
      ? candidate
      : null;
  } catch {
    return null;
  }
}

export function readSessionStorageItem(key: string): string | null {
  const storage = getWebSessionStorage();
  if (!storage) {
    return null;
  }
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

export function writeSessionStorageItem(key: string, value: string): boolean {
  const storage = getWebSessionStorage();
  if (!storage) {
    return false;
  }
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function removeSessionStorageItem(key: string): void {
  const storage = getWebSessionStorage();
  if (!storage) {
    return;
  }
  try {
    storage.removeItem(key);
  } catch {
    // Ignore storage removal errors in restricted webviews/sandboxes
  }
}

export function normalizeMemberId(raw: unknown): string | null {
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

function cloneFieldPlacements(
  placements: Readonly<SidebarFieldPlacements>,
): SidebarFieldPlacements {
  return {
    projectBranch: placements.projectBranch,
    host: placements.host,
    owner: placements.owner,
    urgency: placements.urgency,
    guardSetup: placements.guardSetup,
    labels: placements.labels,
    prLinks: placements.prLinks,
    linkedIssues: placements.linkedIssues,
    ports: placements.ports,
    modelAndMode: placements.modelAndMode,
    diffStat: placements.diffStat,
    backgroundWork: placements.backgroundWork,
    note: placements.note,
    resultSummary: placements.resultSummary,
  };
}

const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function cloneWorkspaceOrder(
  order: Readonly<Record<string, readonly string[]>>,
): Record<string, string[]> {
  const copy: Record<string, string[]> = {};
  for (const [key, list] of Object.entries(order)) {
    if (!key || FORBIDDEN_RECORD_KEYS.has(key)) continue;
    copy[key] = [...list];
  }
  return copy;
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
    sortDirection: prefs.sortDirection,
    pinnedKeys: [...prefs.pinnedKeys],
    pinnedOrder: [...prefs.pinnedOrder],
    manualOrder: prefs.manualOrder,
    workspaceOrder: cloneWorkspaceOrder(prefs.workspaceOrder),
    sectionOrder: cloneWorkspaceOrder(prefs.sectionOrder),
    collapsedGroups: [...prefs.collapsedGroups],
    titleLines: prefs.titleLines,
    stickyHeaders: prefs.stickyHeaders,
    collapsedByDefault: prefs.collapsedByDefault,
    openTopWorkspaceOn: prefs.openTopWorkspaceOn,
    useBracketHistoryShortcuts: prefs.useBracketHistoryShortcuts,
    densityMode: prefs.densityMode,
    densityModeUserSet: prefs.densityModeUserSet,
    textSize: prefs.textSize,
    rowHeight: prefs.rowHeight,
    indentation: prefs.indentation,
    customFields: cloneCustomFields(prefs.customFields),
    fieldPlacements: cloneFieldPlacements(prefs.fieldPlacements),
    labelLimit: prefs.labelLimit,
    sectionRowLimit: prefs.sectionRowLimit,
    sectionAgeLimitDays: prefs.sectionAgeLimitDays,
    soundPrefs: cloneSoundPrefs(prefs.soundPrefs),
    botDockCollapsed: prefs.botDockCollapsed,
    botDockDismissed: prefs.botDockDismissed,
    botDockScopeFilter: prefs.botDockScopeFilter,
    botWorkbenchInspectorOpen: prefs.botWorkbenchInspectorOpen,
    botWorkbenchUi: cloneBotWorkbenchUi(prefs.botWorkbenchUi),
    pinnedBotKeys: [...prefs.pinnedBotKeys],
    botOrder: [...prefs.botOrder],
    botDockUpdatedAt: prefs.botDockUpdatedAt,
    workspaceOrderUpdatedAt: prefs.workspaceOrderUpdatedAt,
    primaryBotKey: prefs.primaryBotKey,
    primaryBotUpdatedAt: prefs.primaryBotUpdatedAt,
    syncedPrefsMemberId: prefs.syncedPrefsMemberId,
    offlineMemberPrefsStash: cloneOfflineMemberPrefsStash(prefs.offlineMemberPrefsStash),
    botGraphShowHistory30d: prefs.botGraphShowHistory30d,
    botGraphLastRootTaskIdsByHost: cloneWorkspaceOrder(prefs.botGraphLastRootTaskIdsByHost),
    showTasksHeaderButton: prefs.showTasksHeaderButton,
    languageOverride: prefs.languageOverride,
  };
}

function cloneBotWorkbenchUi(ui: BotWorkbenchUiPreferences): BotWorkbenchUiPreferences {
  return {
    lastThreadByBot: { ...ui.lastThreadByBot },
    draftByThread: { ...ui.draftByThread },
    inspectorTabByBot: { ...ui.inspectorTabByBot },
    splitWidth: ui.splitWidth,
    showHiddenBots: Boolean(ui.showHiddenBots),
  };
}

function isBotWorkbenchInspectorTab(val: unknown): val is BotWorkbenchUiInspectorTab {
  return (
    val === "tasks" ||
    val === "setup" ||
    val === "knowledge" ||
    val === "memory" ||
    val === "capabilities" ||
    val === "runtime"
  );
}

function normalizeBotWorkbenchSplitWidth(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return 1200;
  }
  const rounded = Math.round(raw);
  return Math.max(240, Math.min(4096, rounded));
}

function normalizeBotWorkbenchUi(raw: unknown): BotWorkbenchUiPreferences {
  const defaults = cloneDefaultBotWorkbenchUiPreferences();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return defaults;
  }
  const obj = raw as Record<string, unknown>;

  const lastThreadByBot: Record<string, string> = {};
  if (
    obj.lastThreadByBot &&
    typeof obj.lastThreadByBot === "object" &&
    !Array.isArray(obj.lastThreadByBot)
  ) {
    for (const [key, val] of Object.entries(obj.lastThreadByBot as Record<string, unknown>)) {
      if (key.trim() && typeof val === "string" && val.trim()) {
        lastThreadByBot[key] = val;
      }
    }
  }

  const draftEntries: Array<[string, string]> = [];
  if (
    obj.draftByThread &&
    typeof obj.draftByThread === "object" &&
    !Array.isArray(obj.draftByThread)
  ) {
    for (const [key, val] of Object.entries(obj.draftByThread as Record<string, unknown>)) {
      if (key.trim() && typeof val === "string" && val.length > 0) {
        draftEntries.push([key, val]);
      }
    }
  }
  const trimmedDraftEntries =
    draftEntries.length > BOT_WORKBENCH_DRAFT_MAX_ENTRIES
      ? draftEntries.slice(draftEntries.length - BOT_WORKBENCH_DRAFT_MAX_ENTRIES)
      : draftEntries;
  const draftByThread: Record<string, string> = {};
  for (const [key, val] of trimmedDraftEntries) {
    draftByThread[key] = val;
  }

  const inspectorTabByBot: Record<string, BotWorkbenchUiInspectorTab> = {};
  if (
    obj.inspectorTabByBot &&
    typeof obj.inspectorTabByBot === "object" &&
    !Array.isArray(obj.inspectorTabByBot)
  ) {
    for (const [key, val] of Object.entries(obj.inspectorTabByBot as Record<string, unknown>)) {
      if (key.trim() && isBotWorkbenchInspectorTab(val)) {
        inspectorTabByBot[key] = val;
      }
    }
  }

  return {
    lastThreadByBot,
    draftByThread,
    inspectorTabByBot,
    splitWidth: normalizeBotWorkbenchSplitWidth(obj.splitWidth),
    showHiddenBots:
      typeof obj.showHiddenBots === "boolean" ? obj.showHiddenBots : defaults.showHiddenBots,
  };
}

function isSidebarGroupBy(val: unknown): val is SidebarGroupBy {
  return (
    val === "owner" ||
    val === "bot" ||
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

function isSidebarSortDirection(val: unknown): val is SidebarSortDirection {
  return val === "asc" || val === "desc";
}

function isTitleLines(val: unknown): val is 1 | 2 | 3 {
  return val === 1 || val === 2 || val === 3;
}

function isDensityMode(val: unknown): val is SidebarDensityMode {
  return val === "compact" || val === "standard" || val === "custom";
}

function isTextSize(val: unknown): val is SidebarTextSize {
  return val === "compact" || val === "standard" || val === "large";
}

function isRowHeight(val: unknown): val is SidebarRowHeight {
  return val === "compact" || val === "standard" || val === "comfortable";
}

function isIndentation(val: unknown): val is SidebarIndentation {
  return val === "compact" || val === "standard" || val === "wide";
}

function isFieldPlacement(val: unknown): val is SidebarFieldPlacement {
  return val === "line2" || val === "line3" || val === "hidden";
}

function isLabelLimit(val: unknown): val is SidebarLabelLimit {
  return val === "1" || val === "2" || val === "3" || val === "all";
}

function isOpenTopWorkspaceOn(val: unknown): val is SidebarOpenTopWorkspaceOn {
  return val === "off" || val === "single";
}

function isBotDockScopeFilter(val: unknown): val is BotDockScopeFilter {
  return val === "all" || val === "team" || val === "mine";
}

function isLanguageOverride(val: unknown): val is LanguageOverride {
  return val === "auto" || val === "zh-CN" || val === "en";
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

function normalizeWorkspaceOrder(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, string[]> = {};
  for (const [sectionId, keys] of Object.entries(raw as Record<string, unknown>)) {
    if (!sectionId || FORBIDDEN_RECORD_KEYS.has(sectionId)) continue;
    const cleaned = sanitizeStringArray(keys);
    if (cleaned.length > 0) {
      out[sectionId] = cleaned;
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

function normalizeFieldPlacements(raw: unknown): SidebarFieldPlacements {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return cloneFieldPlacements(DEFAULT_SIDEBAR_FIELD_PLACEMENTS);
  }
  const obj = raw as Record<string, unknown>;
  const placementOrDefault = (key: keyof SidebarFieldPlacements): SidebarFieldPlacement => {
    const candidate = obj[key];
    return isFieldPlacement(candidate) ? candidate : DEFAULT_SIDEBAR_FIELD_PLACEMENTS[key];
  };
  return {
    projectBranch: placementOrDefault("projectBranch"),
    host: placementOrDefault("host"),
    owner: placementOrDefault("owner"),
    urgency: placementOrDefault("urgency"),
    guardSetup: placementOrDefault("guardSetup"),
    labels: placementOrDefault("labels"),
    prLinks: placementOrDefault("prLinks"),
    linkedIssues: placementOrDefault("linkedIssues"),
    ports: placementOrDefault("ports"),
    modelAndMode: placementOrDefault("modelAndMode"),
    diffStat: placementOrDefault("diffStat"),
    backgroundWork: placementOrDefault("backgroundWork"),
    note: placementOrDefault("note"),
    resultSummary: placementOrDefault("resultSummary"),
  };
}

function normalizeOfflineMemberPrefsStash(
  raw: unknown,
): Record<string, OfflineMemberPrefsStashEntry> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const parsed = OfflineMemberPrefsStashSchema.safeParse(raw);
  return parsed.success ? cloneOfflineMemberPrefsStash(parsed.data) : {};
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
    sortDirection: isSidebarSortDirection(obj.sortDirection)
      ? obj.sortDirection
      : DEFAULT_SIDEBAR_PREFERENCES.sortDirection,
    pinnedKeys: sanitizeStringArray(obj.pinnedKeys),
    pinnedOrder: sanitizeStringArray(obj.pinnedOrder),
    manualOrder:
      typeof obj.manualOrder === "boolean"
        ? obj.manualOrder
        : DEFAULT_SIDEBAR_PREFERENCES.manualOrder,
    workspaceOrder: normalizeWorkspaceOrder(obj.workspaceOrder),
    sectionOrder: normalizeWorkspaceOrder(obj.sectionOrder),
    collapsedGroups: sanitizeStringArray(obj.collapsedGroups),
    titleLines: isTitleLines(obj.titleLines)
      ? obj.titleLines
      : DEFAULT_SIDEBAR_PREFERENCES.titleLines,
    stickyHeaders:
      typeof obj.stickyHeaders === "boolean"
        ? obj.stickyHeaders
        : DEFAULT_SIDEBAR_PREFERENCES.stickyHeaders,
    collapsedByDefault:
      typeof obj.collapsedByDefault === "boolean"
        ? obj.collapsedByDefault
        : DEFAULT_SIDEBAR_PREFERENCES.collapsedByDefault,
    openTopWorkspaceOn: isOpenTopWorkspaceOn(obj.openTopWorkspaceOn)
      ? obj.openTopWorkspaceOn
      : DEFAULT_SIDEBAR_PREFERENCES.openTopWorkspaceOn,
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
    textSize: isTextSize(obj.textSize) ? obj.textSize : DEFAULT_SIDEBAR_PREFERENCES.textSize,
    rowHeight: isRowHeight(obj.rowHeight) ? obj.rowHeight : DEFAULT_SIDEBAR_PREFERENCES.rowHeight,
    indentation: isIndentation(obj.indentation)
      ? obj.indentation
      : DEFAULT_SIDEBAR_PREFERENCES.indentation,
    customFields: normalizeCustomFields(obj.customFields),
    fieldPlacements: normalizeFieldPlacements(obj.fieldPlacements),
    labelLimit: isLabelLimit(obj.labelLimit)
      ? obj.labelLimit
      : DEFAULT_SIDEBAR_PREFERENCES.labelLimit,
    sectionRowLimit: normalizeSectionRowLimit(obj.sectionRowLimit),
    sectionAgeLimitDays: normalizeSectionAgeLimitDays(obj.sectionAgeLimitDays),
    soundPrefs: normalizeSoundPrefs(obj.soundPrefs),
    botDockCollapsed:
      typeof obj.botDockCollapsed === "boolean"
        ? obj.botDockCollapsed
        : DEFAULT_SIDEBAR_PREFERENCES.botDockCollapsed,
    botDockDismissed:
      typeof obj.botDockDismissed === "boolean"
        ? obj.botDockDismissed
        : DEFAULT_SIDEBAR_PREFERENCES.botDockDismissed,
    botDockScopeFilter: isBotDockScopeFilter(obj.botDockScopeFilter)
      ? obj.botDockScopeFilter
      : DEFAULT_SIDEBAR_PREFERENCES.botDockScopeFilter,
    botWorkbenchInspectorOpen:
      typeof obj.botWorkbenchInspectorOpen === "boolean"
        ? obj.botWorkbenchInspectorOpen
        : DEFAULT_SIDEBAR_PREFERENCES.botWorkbenchInspectorOpen,
    botWorkbenchUi: normalizeBotWorkbenchUi(obj.botWorkbenchUi),
    pinnedBotKeys: sanitizeStringArray(obj.pinnedBotKeys),
    botOrder: sanitizeStringArray(obj.botOrder),
    botDockUpdatedAt: normalizeIsoTimestampOrNull(obj.botDockUpdatedAt),
    workspaceOrderUpdatedAt: normalizeIsoTimestampOrNull(obj.workspaceOrderUpdatedAt),
    primaryBotKey: normalizePrimaryBotKey(obj.primaryBotKey),
    primaryBotUpdatedAt: normalizeIsoTimestampOrNull(obj.primaryBotUpdatedAt),
    syncedPrefsMemberId: normalizeMemberPrefsKey(obj.syncedPrefsMemberId),
    offlineMemberPrefsStash: normalizeOfflineMemberPrefsStash(obj.offlineMemberPrefsStash),
    botGraphShowHistory30d:
      typeof obj.botGraphShowHistory30d === "boolean"
        ? obj.botGraphShowHistory30d
        : DEFAULT_SIDEBAR_PREFERENCES.botGraphShowHistory30d,
    botGraphLastRootTaskIdsByHost: normalizeBotGraphLastRootTaskIdsByHost(
      obj.botGraphLastRootTaskIdsByHost,
    ),
    showTasksHeaderButton:
      typeof obj.showTasksHeaderButton === "boolean"
        ? obj.showTasksHeaderButton
        : DEFAULT_SIDEBAR_PREFERENCES.showTasksHeaderButton,
    languageOverride: isLanguageOverride(obj.languageOverride)
      ? obj.languageOverride
      : DEFAULT_SIDEBAR_PREFERENCES.languageOverride,
  };
}

function normalizeBotGraphLastRootTaskIdsByHost(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, string[]> = {};
  const entries = Object.entries(raw as Record<string, unknown>);
  for (let i = 0; i < entries.length; i += 1) {
    const [rawHostKey, rawList] = entries[i]!;
    const hostKey = rawHostKey.trim();
    if (!hostKey || !Array.isArray(rawList)) continue;
    const seen = new Set<string>();
    const ids: string[] = [];
    for (let j = 0; j < rawList.length && ids.length < 6; j += 1) {
      const item = rawList[j];
      if (typeof item !== "string") continue;
      const clean = item.trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      ids.push(clean);
    }
    if (ids.length > 0) {
      out[hostKey] = ids;
    }
  }
  return out;
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function workspaceOrderEqual(
  a: Readonly<Record<string, readonly string[]>>,
  b: Readonly<Record<string, readonly string[]>>,
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    const listA = a[key];
    const listB = b[key];
    if (!listA || !listB || !stringArraysEqual(listA, listB)) {
      return false;
    }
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

function fieldPlacementsEqual(a: SidebarFieldPlacements, b: SidebarFieldPlacements): boolean {
  return (
    a.projectBranch === b.projectBranch &&
    a.host === b.host &&
    a.owner === b.owner &&
    a.urgency === b.urgency &&
    a.guardSetup === b.guardSetup &&
    a.labels === b.labels &&
    a.prLinks === b.prLinks &&
    a.linkedIssues === b.linkedIssues &&
    a.ports === b.ports &&
    a.modelAndMode === b.modelAndMode &&
    a.diffStat === b.diffStat &&
    a.backgroundWork === b.backgroundWork &&
    a.note === b.note &&
    a.resultSummary === b.resultSummary
  );
}

function sidebarPreferencesEqual(a: SidebarPreferences, b: SidebarPreferences): boolean {
  return (
    a.defaultMemberId === b.defaultMemberId &&
    a.groupBy === b.groupBy &&
    a.sortBy === b.sortBy &&
    a.sortDirection === b.sortDirection &&
    a.manualOrder === b.manualOrder &&
    a.titleLines === b.titleLines &&
    a.stickyHeaders === b.stickyHeaders &&
    a.collapsedByDefault === b.collapsedByDefault &&
    a.openTopWorkspaceOn === b.openTopWorkspaceOn &&
    a.useBracketHistoryShortcuts === b.useBracketHistoryShortcuts &&
    a.densityMode === b.densityMode &&
    a.densityModeUserSet === b.densityModeUserSet &&
    a.textSize === b.textSize &&
    a.rowHeight === b.rowHeight &&
    a.indentation === b.indentation &&
    a.labelLimit === b.labelLimit &&
    a.sectionRowLimit === b.sectionRowLimit &&
    a.sectionAgeLimitDays === b.sectionAgeLimitDays &&
    customFieldsEqual(a.customFields, b.customFields) &&
    fieldPlacementsEqual(a.fieldPlacements, b.fieldPlacements) &&
    soundPrefsEqual(a.soundPrefs, b.soundPrefs) &&
    stringArraysEqual(a.pinnedKeys, b.pinnedKeys) &&
    stringArraysEqual(a.pinnedOrder, b.pinnedOrder) &&
    workspaceOrderEqual(a.workspaceOrder, b.workspaceOrder) &&
    workspaceOrderEqual(a.sectionOrder, b.sectionOrder) &&
    stringArraysEqual(a.collapsedGroups, b.collapsedGroups) &&
    a.botDockCollapsed === b.botDockCollapsed &&
    a.botDockDismissed === b.botDockDismissed &&
    a.botDockScopeFilter === b.botDockScopeFilter &&
    a.botWorkbenchInspectorOpen === b.botWorkbenchInspectorOpen &&
    deepJsonEqual(a.botWorkbenchUi, b.botWorkbenchUi) &&
    stringArraysEqual(a.pinnedBotKeys, b.pinnedBotKeys) &&
    stringArraysEqual(a.botOrder, b.botOrder) &&
    a.botDockUpdatedAt === b.botDockUpdatedAt &&
    a.workspaceOrderUpdatedAt === b.workspaceOrderUpdatedAt &&
    a.primaryBotKey === b.primaryBotKey &&
    a.primaryBotUpdatedAt === b.primaryBotUpdatedAt &&
    a.syncedPrefsMemberId === b.syncedPrefsMemberId &&
    deepJsonEqual(a.offlineMemberPrefsStash, b.offlineMemberPrefsStash) &&
    a.botGraphShowHistory30d === b.botGraphShowHistory30d &&
    workspaceOrderEqual(a.botGraphLastRootTaskIdsByHost, b.botGraphLastRootTaskIdsByHost) &&
    a.showTasksHeaderButton === b.showTasksHeaderButton &&
    a.languageOverride === b.languageOverride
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
  const mergedFieldPlacements = patch.fieldPlacements
    ? { ...base.fieldPlacements, ...patch.fieldPlacements }
    : base.fieldPlacements;
  const mergedSoundPrefs = patch.soundPrefs
    ? {
        ...base.soundPrefs,
        ...patch.soundPrefs,
        customScope: patch.soundPrefs.customScope
          ? { ...base.soundPrefs.customScope, ...patch.soundPrefs.customScope }
          : base.soundPrefs.customScope,
      }
    : base.soundPrefs;
  const mergedBotWorkbenchUi = patch.botWorkbenchUi
    ? { ...base.botWorkbenchUi, ...patch.botWorkbenchUi }
    : base.botWorkbenchUi;
  return normalizeSidebarPreferences({
    ...base,
    ...patch,
    customFields: mergedCustomFields,
    fieldPlacements: mergedFieldPlacements,
    soundPrefs: mergedSoundPrefs,
    botWorkbenchUi: mergedBotWorkbenchUi,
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
  if (prev.sortDirection !== next.sortDirection) diff.sortDirection = next.sortDirection;
  if (prev.manualOrder !== next.manualOrder) diff.manualOrder = next.manualOrder;
  if (prev.titleLines !== next.titleLines) diff.titleLines = next.titleLines;
  if (prev.stickyHeaders !== next.stickyHeaders) diff.stickyHeaders = next.stickyHeaders;
  if (prev.collapsedByDefault !== next.collapsedByDefault) {
    diff.collapsedByDefault = next.collapsedByDefault;
  }
  if (prev.openTopWorkspaceOn !== next.openTopWorkspaceOn) {
    diff.openTopWorkspaceOn = next.openTopWorkspaceOn;
  }
  if (prev.useBracketHistoryShortcuts !== next.useBracketHistoryShortcuts) {
    diff.useBracketHistoryShortcuts = next.useBracketHistoryShortcuts;
  }
  if (prev.densityMode !== next.densityMode) diff.densityMode = next.densityMode;
  if (prev.densityModeUserSet !== next.densityModeUserSet) {
    diff.densityModeUserSet = next.densityModeUserSet;
  }
  if (prev.textSize !== next.textSize) diff.textSize = next.textSize;
  if (prev.rowHeight !== next.rowHeight) diff.rowHeight = next.rowHeight;
  if (prev.indentation !== next.indentation) diff.indentation = next.indentation;
  if (prev.labelLimit !== next.labelLimit) diff.labelLimit = next.labelLimit;
  if (prev.sectionRowLimit !== next.sectionRowLimit) {
    diff.sectionRowLimit = next.sectionRowLimit;
  }
  if (prev.sectionAgeLimitDays !== next.sectionAgeLimitDays) {
    diff.sectionAgeLimitDays = next.sectionAgeLimitDays;
  }
  if (!stringArraysEqual(prev.pinnedKeys, next.pinnedKeys)) diff.pinnedKeys = [...next.pinnedKeys];
  if (!stringArraysEqual(prev.pinnedOrder, next.pinnedOrder)) {
    diff.pinnedOrder = [...next.pinnedOrder];
  }
  if (!workspaceOrderEqual(prev.workspaceOrder, next.workspaceOrder)) {
    diff.workspaceOrder = cloneWorkspaceOrder(next.workspaceOrder);
  }
  if (!workspaceOrderEqual(prev.sectionOrder, next.sectionOrder)) {
    diff.sectionOrder = cloneWorkspaceOrder(next.sectionOrder);
  }
  if (!stringArraysEqual(prev.collapsedGroups, next.collapsedGroups)) {
    diff.collapsedGroups = [...next.collapsedGroups];
  }
  if (prev.botDockCollapsed !== next.botDockCollapsed) {
    diff.botDockCollapsed = next.botDockCollapsed;
  }
  if (prev.botDockDismissed !== next.botDockDismissed) {
    diff.botDockDismissed = next.botDockDismissed;
  }
  if (prev.botDockScopeFilter !== next.botDockScopeFilter) {
    diff.botDockScopeFilter = next.botDockScopeFilter;
  }
  if (prev.botWorkbenchInspectorOpen !== next.botWorkbenchInspectorOpen) {
    diff.botWorkbenchInspectorOpen = next.botWorkbenchInspectorOpen;
  }
  if (!deepJsonEqual(prev.botWorkbenchUi, next.botWorkbenchUi)) {
    const bwDiff: Partial<BotWorkbenchUiPreferences> = {};
    if (!deepJsonEqual(prev.botWorkbenchUi.lastThreadByBot, next.botWorkbenchUi.lastThreadByBot)) {
      bwDiff.lastThreadByBot = { ...next.botWorkbenchUi.lastThreadByBot };
    }
    if (!deepJsonEqual(prev.botWorkbenchUi.draftByThread, next.botWorkbenchUi.draftByThread)) {
      bwDiff.draftByThread = { ...next.botWorkbenchUi.draftByThread };
    }
    if (
      !deepJsonEqual(prev.botWorkbenchUi.inspectorTabByBot, next.botWorkbenchUi.inspectorTabByBot)
    ) {
      bwDiff.inspectorTabByBot = { ...next.botWorkbenchUi.inspectorTabByBot };
    }
    if (prev.botWorkbenchUi.splitWidth !== next.botWorkbenchUi.splitWidth) {
      bwDiff.splitWidth = next.botWorkbenchUi.splitWidth;
    }
    if (prev.botWorkbenchUi.showHiddenBots !== next.botWorkbenchUi.showHiddenBots) {
      bwDiff.showHiddenBots = next.botWorkbenchUi.showHiddenBots;
    }
    if (Object.keys(bwDiff).length > 0) {
      diff.botWorkbenchUi = bwDiff;
    }
  }
  if (!stringArraysEqual(prev.pinnedBotKeys, next.pinnedBotKeys)) {
    diff.pinnedBotKeys = [...next.pinnedBotKeys];
  }
  if (!stringArraysEqual(prev.botOrder, next.botOrder)) {
    diff.botOrder = [...next.botOrder];
  }
  if (prev.botDockUpdatedAt !== next.botDockUpdatedAt) {
    diff.botDockUpdatedAt = next.botDockUpdatedAt;
  }
  if (prev.workspaceOrderUpdatedAt !== next.workspaceOrderUpdatedAt) {
    diff.workspaceOrderUpdatedAt = next.workspaceOrderUpdatedAt;
  }
  if (prev.primaryBotKey !== next.primaryBotKey) {
    diff.primaryBotKey = next.primaryBotKey;
  }
  if (prev.primaryBotUpdatedAt !== next.primaryBotUpdatedAt) {
    diff.primaryBotUpdatedAt = next.primaryBotUpdatedAt;
  }
  if (prev.syncedPrefsMemberId !== next.syncedPrefsMemberId) {
    diff.syncedPrefsMemberId = next.syncedPrefsMemberId;
  }
  if (!deepJsonEqual(prev.offlineMemberPrefsStash, next.offlineMemberPrefsStash)) {
    diff.offlineMemberPrefsStash = cloneOfflineMemberPrefsStash(next.offlineMemberPrefsStash);
  }
  if (prev.botGraphShowHistory30d !== next.botGraphShowHistory30d) {
    diff.botGraphShowHistory30d = next.botGraphShowHistory30d;
  }
  if (
    !workspaceOrderEqual(prev.botGraphLastRootTaskIdsByHost, next.botGraphLastRootTaskIdsByHost)
  ) {
    diff.botGraphLastRootTaskIdsByHost = cloneWorkspaceOrder(next.botGraphLastRootTaskIdsByHost);
  }
  if (prev.showTasksHeaderButton !== next.showTasksHeaderButton) {
    diff.showTasksHeaderButton = next.showTasksHeaderButton;
  }
  if (prev.languageOverride !== next.languageOverride) {
    diff.languageOverride = next.languageOverride;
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
  if (!fieldPlacementsEqual(prev.fieldPlacements, next.fieldPlacements)) {
    const fpDiff: Partial<SidebarFieldPlacements> = {};
    const keys = Object.keys(next.fieldPlacements) as Array<keyof SidebarFieldPlacements>;
    for (const key of keys) {
      if (prev.fieldPlacements[key] !== next.fieldPlacements[key]) {
        fpDiff[key] = next.fieldPlacements[key];
      }
    }
    diff.fieldPlacements = fpDiff;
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

function clonePartialBotWorkbenchUi(
  ui: Partial<BotWorkbenchUiPreferences>,
): Partial<BotWorkbenchUiPreferences> {
  const cloned: Partial<BotWorkbenchUiPreferences> = {};
  if (ui.lastThreadByBot !== undefined) {
    cloned.lastThreadByBot = { ...ui.lastThreadByBot };
  }
  if (ui.draftByThread !== undefined) {
    cloned.draftByThread = { ...ui.draftByThread };
  }
  if (ui.inspectorTabByBot !== undefined) {
    cloned.inspectorTabByBot = { ...ui.inspectorTabByBot };
  }
  if (ui.splitWidth !== undefined) {
    cloned.splitWidth = ui.splitWidth;
  }
  if (ui.showHiddenBots !== undefined) {
    cloned.showHiddenBots = Boolean(ui.showHiddenBots);
  }
  return cloned;
}

function mergePendingLocalPatch(
  existing: SidebarPreferencesPatch | null,
  incoming: SidebarPreferencesPatch,
): SidebarPreferencesPatch {
  if (!existing) {
    return {
      ...incoming,
      ...(incoming.customFields ? { customFields: { ...incoming.customFields } } : {}),
      ...(incoming.fieldPlacements ? { fieldPlacements: { ...incoming.fieldPlacements } } : {}),
      ...(incoming.workspaceOrder
        ? { workspaceOrder: cloneWorkspaceOrder(incoming.workspaceOrder) }
        : {}),
      ...(incoming.sectionOrder
        ? { sectionOrder: cloneWorkspaceOrder(incoming.sectionOrder) }
        : {}),
      ...(incoming.botGraphLastRootTaskIdsByHost
        ? {
            botGraphLastRootTaskIdsByHost: cloneWorkspaceOrder(
              incoming.botGraphLastRootTaskIdsByHost,
            ),
          }
        : {}),
      ...(incoming.offlineMemberPrefsStash
        ? {
            offlineMemberPrefsStash: cloneOfflineMemberPrefsStash(incoming.offlineMemberPrefsStash),
          }
        : {}),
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
      ...(incoming.botWorkbenchUi
        ? { botWorkbenchUi: clonePartialBotWorkbenchUi(incoming.botWorkbenchUi) }
        : {}),
    };
  }
  const mergedCustomFields =
    existing.customFields || incoming.customFields
      ? { ...existing.customFields, ...incoming.customFields }
      : undefined;
  const mergedFieldPlacements =
    existing.fieldPlacements || incoming.fieldPlacements
      ? { ...existing.fieldPlacements, ...incoming.fieldPlacements }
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
  const nextWorkspaceOrder = incoming.workspaceOrder ?? existing.workspaceOrder;
  const nextSectionOrder = incoming.sectionOrder ?? existing.sectionOrder;
  const nextBotGraphLastRootTaskIdsByHost =
    incoming.botGraphLastRootTaskIdsByHost ?? existing.botGraphLastRootTaskIdsByHost;
  const nextOfflineStash = incoming.offlineMemberPrefsStash ?? existing.offlineMemberPrefsStash;
  const mergedBotWorkbenchUi: Partial<BotWorkbenchUiPreferences> | undefined =
    existing.botWorkbenchUi || incoming.botWorkbenchUi
      ? {
          ...(existing.botWorkbenchUi ? clonePartialBotWorkbenchUi(existing.botWorkbenchUi) : {}),
          ...(incoming.botWorkbenchUi ? clonePartialBotWorkbenchUi(incoming.botWorkbenchUi) : {}),
        }
      : undefined;
  return {
    ...existing,
    ...incoming,
    ...(mergedCustomFields ? { customFields: mergedCustomFields } : {}),
    ...(mergedFieldPlacements ? { fieldPlacements: mergedFieldPlacements } : {}),
    ...(nextWorkspaceOrder ? { workspaceOrder: cloneWorkspaceOrder(nextWorkspaceOrder) } : {}),
    ...(nextSectionOrder ? { sectionOrder: cloneWorkspaceOrder(nextSectionOrder) } : {}),
    ...(nextBotGraphLastRootTaskIdsByHost
      ? {
          botGraphLastRootTaskIdsByHost: cloneWorkspaceOrder(nextBotGraphLastRootTaskIdsByHost),
        }
      : {}),
    ...(nextOfflineStash
      ? { offlineMemberPrefsStash: cloneOfflineMemberPrefsStash(nextOfflineStash) }
      : {}),
    ...(mergedSoundPrefs ? { soundPrefs: mergedSoundPrefs } : {}),
    ...(mergedBotWorkbenchUi ? { botWorkbenchUi: mergedBotWorkbenchUi } : {}),
  };
}

function applySidebarPreferencesState(
  next: SidebarPreferences,
  options?: { writeWebStorage?: boolean },
): void {
  const prev = memorySidebarPrefs;
  const prefsChanged = !sidebarPreferencesEqual(prev, next);
  const memberChanged = prev.defaultMemberId !== next.defaultMemberId;
  const becameHydrated = !hydratedPrefsFromWebStorage;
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
  if (becameHydrated) {
    emitDevicePrefsReadyListeners();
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

  try {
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
  } finally {
    emitDevicePrefsReadyListeners();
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

export function isSidebarDevicePreferencesReady(): boolean {
  const bridge = getActiveDevicePrefsBridge();
  if (bridge) {
    return bridge.getSnapshot().status === "ready";
  }
  if (!hydratedPrefsFromWebStorage && Platform.OS === "web") {
    getSidebarPreferences();
  }
  return hydratedPrefsFromWebStorage;
}

export function subscribeLocalMemberPrefsEdit(
  listener: (info: LocalMemberPrefsEditInfo) => void,
): () => void {
  localMemberPrefsEditListeners.add(listener);
  return () => {
    localMemberPrefsEditListeners.delete(listener);
  };
}

export type RemoteMemberSyncedPrefsPatch = Partial<
  Pick<
    SidebarPreferences,
    | "pinnedBotKeys"
    | "botOrder"
    | "botDockUpdatedAt"
    | "pinnedKeys"
    | "pinnedOrder"
    | "workspaceOrder"
    | "sectionOrder"
    | "workspaceOrderUpdatedAt"
    | "primaryBotKey"
    | "primaryBotUpdatedAt"
    | "syncedPrefsMemberId"
    | "offlineMemberPrefsStash"
  >
>;

export function applyRemoteMemberSyncedPrefs(
  patch: RemoteMemberSyncedPrefsPatch,
): SidebarPreferences {
  return updateSidebarPreferences(patch, {
    skipAutoStamp: true,
    skipMemberSyncNotify: true,
  });
}

export function updateSidebarPreferences(
  patchOrUpdater: SidebarPreferencesUpdater,
  options?: UpdateSidebarPreferencesOptions,
): SidebarPreferences {
  const current = getSidebarPreferences();
  const patch = typeof patchOrUpdater === "function" ? patchOrUpdater(current) : patchOrUpdater;
  const preliminaryNext = mergeSidebarPreferencesPatch(current, patch);
  const prelimDiff = diffSidebarPreferences(current, preliminaryNext);
  const botDomainChanged =
    prelimDiff.pinnedBotKeys !== undefined || prelimDiff.botOrder !== undefined;
  const wsDomainChanged =
    prelimDiff.pinnedKeys !== undefined ||
    prelimDiff.pinnedOrder !== undefined ||
    prelimDiff.workspaceOrder !== undefined ||
    prelimDiff.sectionOrder !== undefined;
  const primaryDomainChanged = prelimDiff.primaryBotKey !== undefined;

  let next = preliminaryNext;
  const stampedMemberKey = normalizeMemberPrefsKey(preliminaryNext.defaultMemberId);
  if (
    !options?.skipAutoStamp &&
    stampedMemberKey &&
    (botDomainChanged || wsDomainChanged || primaryDomainChanged)
  ) {
    next = {
      ...next,
      ...(botDomainChanged
        ? { botDockUpdatedAt: nextMonotonicIsoTimestamp(preliminaryNext.botDockUpdatedAt) }
        : {}),
      ...(wsDomainChanged
        ? {
            workspaceOrderUpdatedAt: nextMonotonicIsoTimestamp(
              preliminaryNext.workspaceOrderUpdatedAt,
            ),
          }
        : {}),
      ...(primaryDomainChanged
        ? {
            primaryBotUpdatedAt: nextMonotonicIsoTimestamp(preliminaryNext.primaryBotUpdatedAt),
          }
        : {}),
      syncedPrefsMemberId: stampedMemberKey,
    };
  }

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

  if (
    !options?.skipMemberSyncNotify &&
    (botDomainChanged || wsDomainChanged || primaryDomainChanged)
  ) {
    const info: LocalMemberPrefsEditInfo = {
      botDomainChanged,
      wsDomainChanged,
      primaryDomainChanged,
    };
    for (const listener of localMemberPrefsEditListeners) {
      listener(info);
    }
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
    let pinnedOrder: string[];
    if (exists) {
      pinnedOrder = prev.pinnedOrder.filter((k) => k !== key);
    } else if (prev.pinnedOrder.includes(key)) {
      pinnedOrder = prev.pinnedOrder;
    } else {
      pinnedOrder = [...prev.pinnedOrder, key];
    }
    return { pinnedKeys, pinnedOrder };
  });
}

export function reorderPinnedWorkspaces(params: {
  allPinnedKeys: readonly string[];
  visibleKeys: readonly string[];
  fromKey: string;
  toKey: string;
  position?: "before" | "after";
}): SidebarPreferences {
  const { allPinnedKeys, visibleKeys, fromKey, toKey, position } = params;
  return updateSidebarPreferences((prev) => {
    const reorderedVisible = moveKey(visibleKeys, fromKey, toKey, position);
    const baseline =
      prev.pinnedOrder.length > 0
        ? mergeVisibleOrder(prev.pinnedOrder, allPinnedKeys)
        : [...allPinnedKeys];
    return {
      pinnedOrder: mergeVisibleOrder(baseline, reorderedVisible),
    };
  });
}

export function reorderSectionWorkspaces(params: {
  sectionId: string;
  allSectionKeys: readonly string[];
  visibleKeys: readonly string[];
  fromKey: string;
  toKey: string;
  position?: "before" | "after";
}): SidebarPreferences {
  const { sectionId, allSectionKeys, visibleKeys, fromKey, toKey, position } = params;
  return updateSidebarPreferences((prev) => {
    const prevSectionOrder = prev.workspaceOrder[sectionId] ?? [];
    const reorderedVisible = moveKey(visibleKeys, fromKey, toKey, position);
    const baseline =
      prevSectionOrder.length > 0
        ? mergeVisibleOrder(prevSectionOrder, allSectionKeys)
        : [...allSectionKeys];
    return {
      workspaceOrder: {
        ...prev.workspaceOrder,
        [sectionId]: mergeVisibleOrder(baseline, reorderedVisible),
      },
    };
  });
}

export function reorderSidebarSections(params: {
  groupBy: string;
  allSectionIds: readonly string[];
  fromId: string;
  toId: string;
  position?: "before" | "after";
}): SidebarPreferences {
  const { groupBy, allSectionIds, fromId, toId, position } = params;
  return updateSidebarPreferences((prev) => {
    if (fromId === toId || !allSectionIds.includes(fromId) || !allSectionIds.includes(toId)) {
      return {};
    }
    const prevOrder = prev.sectionOrder[groupBy] ?? [];
    const baseline =
      prevOrder.length > 0 ? mergeVisibleOrder(prevOrder, allSectionIds) : [...allSectionIds];
    const reordered = moveKey(baseline, fromId, toId, position);
    return {
      sectionOrder: {
        ...prev.sectionOrder,
        [groupBy]: reordered,
      },
    };
  });
}

export function resetSidebarSectionOrder(groupBy: string): SidebarPreferences {
  return updateSidebarPreferences((prev) => {
    if (!Object.prototype.hasOwnProperty.call(prev.sectionOrder, groupBy)) {
      return {};
    }
    const nextSectionOrder = { ...prev.sectionOrder };
    delete nextSectionOrder[groupBy];
    return { sectionOrder: nextSectionOrder };
  });
}

/**
 * Toggles a section ID inside `collapsedGroups`.
 * In standard mode (`collapsedByDefault === false`), `collapsedGroups` stores manually
 * collapsed section IDs; when `collapsedByDefault === true`, it stores manually expanded IDs.
 */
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

export function useEnsureSidebarDeviceSettingsBridge(): void {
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

export function useSidebarPreferenceSelector<T>(
  selector: (prefs: SidebarPreferences) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  useEnsureSidebarDeviceSettingsBridge();

  const selectorRef = useRef(selector);
  selectorRef.current = selector;
  const isEqualRef = useRef(isEqual);
  isEqualRef.current = isEqual;
  const cachedRef = useRef<{ hasValue: boolean; value: T }>({
    hasValue: false,
    value: undefined as T,
  });

  const getSelectedSnapshot = useCallback(() => {
    const next = selectorRef.current(getSidebarPreferences());
    if (cachedRef.current.hasValue && isEqualRef.current(cachedRef.current.value, next)) {
      return cachedRef.current.value;
    }
    cachedRef.current = { hasValue: true, value: next };
    return next;
  }, []);

  return useSyncExternalStore(
    subscribeSidebarPreferences,
    getSelectedSnapshot,
    getSelectedSnapshot,
  );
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

export function getLanguageOverride(): LanguageOverride {
  return getSidebarPreferences().languageOverride;
}

export function setLanguageOverride(next: LanguageOverride): SidebarPreferences {
  return updateSidebarPreferences({ languageOverride: next });
}

export function useLanguageOverride(): LanguageOverride {
  return useSyncExternalStore(
    subscribeSidebarPreferences,
    getLanguageOverride,
    getLanguageOverride,
  );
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
  const soundPrefs = useSidebarPreferenceSelector((p) => p.soundPrefs, deepJsonEqual);
  const updateSoundPrefs = useCallback((patch: SoundPreferencesPatch) => {
    return updateSidebarPreferences({ soundPrefs: patch }).soundPrefs;
  }, []);
  return [soundPrefs, updateSoundPrefs] as const;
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
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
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

/** Returns true only on Web when the document tab is currently hidden. */
export function isWebDocumentHidden(): boolean {
  if (Platform.OS !== "web") {
    return false;
  }
  try {
    const doc = (globalThis as { document?: MinimalFocusDocument }).document;
    return doc?.visibilityState === "hidden";
  } catch {
    return false;
  }
}

/** Subscribes to Web tab visibility transitions (visible and optional hidden). No-op on non-Web platforms. */
export function subscribeWebVisibilityChange(
  onVisible: () => void,
  onHidden?: () => void,
): () => void {
  if (Platform.OS !== "web") {
    return () => {};
  }
  try {
    const doc = (globalThis as { document?: MinimalFocusDocument }).document;
    if (
      !doc ||
      typeof doc.addEventListener !== "function" ||
      typeof doc.removeEventListener !== "function"
    ) {
      return () => {};
    }
    const handleVisibility = () => {
      if (doc.visibilityState === "hidden") {
        onHidden?.();
      } else {
        onVisible();
      }
    };
    doc.addEventListener("visibilitychange", handleVisibility);
    return () => {
      try {
        doc.removeEventListener?.("visibilitychange", handleVisibility);
      } catch {
        // Ignore teardown errors
      }
    };
  } catch {
    return () => {};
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
  setActiveReorderDrag(null);
  setActiveSectionDrag(null);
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

const EDITABLE_ANCESTOR_SELECTOR =
  "input, textarea, select, [contenteditable='true'], [contenteditable=''], [contenteditable='plaintext-only'], [role='textbox'], .cm-editor, .monaco-editor, .ProseMirror";

export function isEditableEventTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") {
    return false;
  }
  const el = target as {
    tagName?: string;
    isContentEditable?: boolean;
    getAttribute?: (attr: string) => string | null;
    closest?: (selector: string) => unknown;
  };
  if (el.isContentEditable) {
    return true;
  }
  const role = el.getAttribute?.("role");
  if (role === "textbox") {
    return true;
  }
  if (/^(INPUT|TEXTAREA|SELECT)$/i.test(el.tagName ?? "")) {
    return true;
  }
  const contentEditable = el.getAttribute?.("contenteditable");
  if (
    contentEditable === "" ||
    contentEditable === "true" ||
    contentEditable === "plaintext-only"
  ) {
    return true;
  }
  if (typeof el.closest === "function") {
    try {
      if (el.closest(EDITABLE_ANCESTOR_SELECTOR)) {
        return true;
      }
    } catch {
      // Ignore invalid selector engine implementations in lightweight stubs
    }
  }
  return false;
}

export function resolveNavHistoryShortcutDirection(
  event: Omit<MinimalKeyboardOrMouseEvent, "preventDefault"> & { preventDefault?: () => void },
  options: {
    mac?: boolean;
    useBracketShortcuts?: boolean;
    allowArrowShortcuts?: boolean;
    activeElement?: unknown;
  } = {},
): -1 | 1 | null {
  if (event.isComposing || event.defaultPrevented) {
    return null;
  }
  if (isEditableEventTarget(event.target) || isEditableEventTarget(options.activeElement)) {
    return null;
  }
  const mac = options.mac ?? isMacWebPlatform();
  const useBrackets = options.useBracketShortcuts ?? true;
  const allowArrows = options.allowArrowShortcuts ?? true;

  if (useBrackets) {
    const isLeftBracket = event.code === "BracketLeft" || event.key === "[";
    const isRightBracket = event.code === "BracketRight" || event.key === "]";
    const bracketMod = mac
      ? Boolean(event.metaKey) && !event.ctrlKey
      : Boolean(event.ctrlKey) && !event.metaKey;
    if ((isLeftBracket || isRightBracket) && !event.shiftKey && !event.altKey && bracketMod) {
      return isLeftBracket ? -1 : 1;
    }
  }

  if (allowArrows && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
    const historyMod = mac
      ? Boolean(event.metaKey) && !event.ctrlKey && !event.altKey
      : Boolean(event.altKey) && !event.ctrlKey && !event.metaKey;
    if (historyMod && !event.shiftKey) {
      return event.key === "ArrowLeft" ? -1 : 1;
    }
  }

  return null;
}

interface NavHistoryShortcutEntry {
  id: number;
  priority: number;
  useBracketShortcuts: boolean;
  onNavigateHistory(direction: -1 | 1): void;
}

const NAV_SHORTCUT_DISPATCHER_KEY = "__TEAM_COLLAB_NAV_SHORTCUT_DISPATCHER_V1__";

interface NavShortcutDispatcherState {
  nextId: number;
  entries: NavHistoryShortcutEntry[];
  detach: (() => void) | null;
}

function getNavShortcutDispatcher(): NavShortcutDispatcherState {
  const g = globalThis as Record<string, unknown>;
  const existing = g[NAV_SHORTCUT_DISPATCHER_KEY] as NavShortcutDispatcherState | undefined;
  if (existing && Array.isArray(existing.entries)) {
    return existing;
  }
  const created: NavShortcutDispatcherState = {
    nextId: 1,
    entries: [],
    detach: null,
  };
  g[NAV_SHORTCUT_DISPATCHER_KEY] = created;
  return created;
}

function ensureNavShortcutListenersAttached(dispatcher: NavShortcutDispatcherState): void {
  if (dispatcher.detach || Platform.OS !== "web") {
    return;
  }
  const win = (globalThis as { window?: MinimalWindow }).window;
  if (!win || typeof win.addEventListener !== "function") {
    return;
  }
  const doc = (globalThis as { document?: { activeElement?: unknown } }).document;

  const getActiveHandler = (): NavHistoryShortcutEntry | null => {
    if (dispatcher.entries.length === 0) return null;
    let best = dispatcher.entries[0];
    dispatcher.entries.forEach((entry) => {
      if (
        entry.priority > best.priority ||
        (entry.priority === best.priority && entry.id > best.id)
      ) {
        best = entry;
      }
    });
    return best;
  };

  const onKeyDown = (event: MinimalKeyboardOrMouseEvent) => {
    const active = getActiveHandler();
    if (!active) return;
    const direction = resolveNavHistoryShortcutDirection(event, {
      useBracketShortcuts: active.useBracketShortcuts,
      allowArrowShortcuts: true,
      activeElement: doc?.activeElement,
    });
    if (direction === null) return;
    event.preventDefault();
    event.stopPropagation?.();
    active.onNavigateHistory(direction);
  };

  const onMouseUp = (event: MinimalKeyboardOrMouseEvent) => {
    if (event.button !== 3 && event.button !== 4) {
      return;
    }
    const active = getActiveHandler();
    if (!active) return;
    event.preventDefault();
    active.onNavigateHistory(event.button === 3 ? -1 : 1);
  };

  win.addEventListener("keydown", onKeyDown, true);
  win.addEventListener("mouseup", onMouseUp, true);
  dispatcher.detach = () => {
    win.removeEventListener("keydown", onKeyDown, true);
    win.removeEventListener("mouseup", onMouseUp, true);
  };
}

export function subscribeNavHistoryShortcuts(options: {
  useBracketShortcuts?: boolean;
  priority?: number;
  onNavigateHistory(direction: -1 | 1): void;
}): () => void {
  if (Platform.OS !== "web") {
    return () => {};
  }
  const win = (globalThis as { window?: MinimalWindow }).window;
  if (!win || typeof win.addEventListener !== "function") {
    return () => {};
  }
  const dispatcher = getNavShortcutDispatcher();
  const entry: NavHistoryShortcutEntry = {
    id: dispatcher.nextId++,
    priority: options.priority ?? 10,
    useBracketShortcuts: options.useBracketShortcuts ?? true,
    onNavigateHistory: options.onNavigateHistory,
  };
  dispatcher.entries.push(entry);
  ensureNavShortcutListenersAttached(dispatcher);
  return () => {
    const idx = dispatcher.entries.indexOf(entry);
    if (idx >= 0) {
      dispatcher.entries.splice(idx, 1);
    }
    if (dispatcher.entries.length === 0 && dispatcher.detach) {
      dispatcher.detach();
      dispatcher.detach = null;
    }
  };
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
    }
  };

  win.addEventListener("keydown", onKeyDown, true);
  const detachNav = subscribeNavHistoryShortcuts({
    useBracketShortcuts: options.useBracketShortcuts,
    priority: 10,
    onNavigateHistory: options.onNavigateHistory,
  });
  return () => {
    win.removeEventListener("keydown", onKeyDown, true);
    detachNav();
  };
}

function callWindowMatchMedia(query: string): {
  matches: boolean;
  addEventListener?: (type: string, cb: (ev: { matches: boolean }) => void) => void;
  removeEventListener?: (type: string, cb: (ev: { matches: boolean }) => void) => void;
  addListener?: (cb: (ev: { matches: boolean }) => void) => void;
  removeListener?: (cb: (ev: { matches: boolean }) => void) => void;
} | null {
  if (Platform.OS !== "web") {
    return null;
  }
  const host = globalThis as {
    window?: {
      matchMedia?: (q: string) => {
        matches: boolean;
        addEventListener?: (type: string, cb: (ev: { matches: boolean }) => void) => void;
        removeEventListener?: (type: string, cb: (ev: { matches: boolean }) => void) => void;
        addListener?: (cb: (ev: { matches: boolean }) => void) => void;
        removeListener?: (cb: (ev: { matches: boolean }) => void) => void;
      };
    };
    matchMedia?: (q: string) => {
      matches: boolean;
      addEventListener?: (type: string, cb: (ev: { matches: boolean }) => void) => void;
      removeEventListener?: (type: string, cb: (ev: { matches: boolean }) => void) => void;
      addListener?: (cb: (ev: { matches: boolean }) => void) => void;
      removeListener?: (cb: (ev: { matches: boolean }) => void) => void;
    };
  };
  try {
    if (host.window && typeof host.window.matchMedia === "function") {
      // Must keep `this === window` so native browser `Window.prototype.matchMedia` never throws Illegal invocation
      return host.window.matchMedia(query) ?? null;
    }
    if (typeof host.matchMedia === "function") {
      return host.matchMedia.call(globalThis, query) ?? null;
    }
    return null;
  } catch {
    return null;
  }
}

export function prefersReducedMotionWeb(): boolean {
  if (Platform.OS !== "web") {
    return false;
  }
  return Boolean(callWindowMatchMedia("(prefers-reduced-motion: reduce)")?.matches);
}

/**
 * Subscribe to Web `prefers-reduced-motion: reduce` changes with guaranteed unmount cleanup.
 * Returns a no-op unsubscribe on native platforms or environments without `matchMedia`.
 */
export function subscribePrefersReducedMotionWeb(onChange: (reduced: boolean) => void): () => void {
  if (Platform.OS !== "web") {
    return () => {};
  }
  const mql = callWindowMatchMedia("(prefers-reduced-motion: reduce)");
  if (!mql) {
    return () => {};
  }
  const listener = (ev: { matches: boolean }) => {
    onChange(Boolean(ev.matches));
  };
  if (typeof mql.addEventListener === "function") {
    mql.addEventListener("change", listener);
    return () => {
      mql.removeEventListener?.("change", listener);
    };
  }
  if (typeof mql.addListener === "function") {
    mql.addListener(listener);
    return () => {
      mql.removeListener?.(listener);
    };
  }
  return () => {};
}

export function canShowFloatingDetailCard(): boolean {
  if (Platform.OS !== "web") {
    return false;
  }
  const doc = (globalThis as { document?: MinimalDocument }).document;
  return Boolean(doc?.body);
}

export interface FloatingDetailRowCopyActionSpec {
  label: string;
  copiedLabel?: string;
  onPress: () => void | boolean | Promise<void | boolean>;
}

export interface FloatingDetailRowLinkSpec {
  label: string;
  color?: string;
  mono?: boolean;
  onPress: () => void | Promise<void>;
}

export interface FloatingDetailRowSpec {
  label: string;
  value?: string;
  subvalue?: string | null;
  valueColor?: string;
  mono?: boolean;
  copyAction?: FloatingDetailRowCopyActionSpec | null;
  links?: readonly FloatingDetailRowLinkSpec[];
}

export interface FloatingDetailAlertSpec {
  text: string;
  severity: "warning" | "danger";
  actionLabel?: string;
  onAction?: () => void | Promise<void>;
}

export interface FloatingDetailCardColors {
  surface1: string;
  surface2: string;
  border: string;
  foreground: string;
  foregroundMuted: string;
  statusWarning?: string;
  statusDanger?: string;
  accent?: string;
}

export interface FloatingDetailCardActionSpec {
  label: string;
  copiedLabel?: string;
  onPress: () => void | boolean | Promise<void | boolean>;
}

export interface FloatingDetailLabelStyleSpec {
  color: string;
  backgroundColor: string;
  borderColor: string;
}

export interface FloatingDetailCardUpdateSpec {
  title: string;
  subtitle?: string | null;
  subtitleColor?: string;
  ariaLabel: string;
  closeAriaLabel?: string;
  alerts?: readonly FloatingDetailAlertSpec[];
  rows: readonly FloatingDetailRowSpec[];
  labels: readonly string[];
  labelStyles?: readonly (FloatingDetailLabelStyleSpec | null)[];
  labelsHeading?: string;
  emptyHint?: string | null;
  actionButton?: FloatingDetailCardActionSpec | null;
  secondaryActionButton?: FloatingDetailCardActionSpec | null;
  colors: FloatingDetailCardColors;
}

export interface FloatingDetailCardSpec extends FloatingDetailCardUpdateSpec {
  anchor: { x: number; y: number; width: number; height: number };
  fontSource?: unknown;
  ignorePointerDownNodes?: readonly unknown[];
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
  labelRowEl: MinimalDomNode;
  labelEl: MinimalDomNode;
  copyBtnEl: MinimalDomNode;
  valueEl: MinimalDomNode;
  subvalueEl: MinimalDomNode;
  linksWrapEl: MinimalDomNode;
  linkBtnSlots: Array<{
    btnEl: MinimalDomNode;
    currentSpec: FloatingDetailRowLinkSpec | null;
  }>;
  currentCopyAction: FloatingDetailRowCopyActionSpec | null;
  copyFeedbackTimer: ReturnType<typeof setTimeout> | null;
}

interface FloatingDetailAlertDomSlot {
  boxEl: MinimalDomNode;
  textEl: MinimalDomNode;
  actionBtnEl: MinimalDomNode;
  currentAction: (() => void | Promise<void>) | null;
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

  // Enforce global mutual exclusion so at most one detail card exists on screen
  activeFloatingCardDismiss?.(true);

  const makeDiv = (style: Record<string, string>, text?: string): MinimalDomNode => {
    const el = doc.createElement("div");
    Object.assign(el.style, style);
    if (text !== undefined) {
      el.textContent = text;
    }
    return el;
  };

  const makeButton = (style: Record<string, string>, text?: string): MinimalDomNode => {
    const el = doc.createElement("button");
    el.setAttribute("type", "button");
    Object.assign(el.style, style);
    if (text !== undefined) {
      el.textContent = text;
    }
    return el;
  };

  const anchorGap = 6;
  const edgeMargin = 12;

  const root = makeDiv({
    position: "fixed",
    zIndex: "2147483000",
    pointerEvents: "auto",
    boxSizing: "border-box",
    visibility: "hidden",
    maxWidth: "min(380px, calc(100vw - 16px))",
    fontFamily: readElementFontFamily(spec.fontSource),
    fontSize: "12px",
    lineHeight: "1.45",
    textAlign: "left",
    fontVariantNumeric: "tabular-nums",
  });
  root.setAttribute("role", "dialog");

  const card = makeDiv({
    boxSizing: "border-box",
    minWidth: "260px",
    maxWidth: "364px",
    maxHeight: "min(76vh, 520px)",
    overflowY: "auto",
    padding: "12px",
    borderRadius: "10px",
    border: `1px solid ${spec.colors.border}`,
    backgroundColor: spec.colors.surface1,
    color: spec.colors.foreground,
    boxShadow: "0 10px 28px rgba(0, 0, 0, 0.24)",
    display: "flex",
    flexDirection: "column",
    gap: "8px",
  });
  root.appendChild(card);

  // card.children[0]: headerRowEl (titleEl + closeBtnEl)
  const headerRowEl = makeDiv({
    display: "flex",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: "8px",
    paddingBottom: "6px",
    borderBottom: `1px solid ${spec.colors.border}`,
  });
  const titleEl = makeDiv({
    flex: "1",
    minWidth: "0",
    fontSize: "13px",
    fontWeight: "600",
    color: spec.colors.foreground,
    overflowWrap: "anywhere",
  });
  const closeBtnEl = makeButton(
    {
      flexShrink: "0",
      width: "20px",
      height: "20px",
      padding: "0",
      border: "none",
      borderRadius: "4px",
      backgroundColor: "transparent",
      color: spec.colors.foregroundMuted,
      fontSize: "15px",
      lineHeight: "20px",
      textAlign: "center",
      cursor: "pointer",
      fontFamily: "inherit",
      outline: "none",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
    },
    "×",
  );
  closeBtnEl.setAttribute("aria-label", spec.closeAriaLabel ?? "Close");
  headerRowEl.appendChild(titleEl);
  headerRowEl.appendChild(closeBtnEl);
  card.appendChild(headerRowEl);

  const subtitleEl = makeDiv({
    display: "none",
    fontSize: "11px",
    fontWeight: "400",
    lineHeight: "1.4",
    color: spec.colors.foregroundMuted,
    paddingBottom: "6px",
    borderBottom: `1px solid ${spec.colors.border}`,
    overflowWrap: "anywhere",
  });
  card.appendChild(subtitleEl);

  const alertsContainer = makeDiv({
    display: "none",
    flexDirection: "column",
    gap: "6px",
  });
  card.appendChild(alertsContainer);

  const rowsContainer = makeDiv({
    display: "none",
    flexDirection: "column",
    gap: "8px",
  });
  card.appendChild(rowsContainer);

  const emptyHintEl = makeDiv({
    display: "none",
    fontSize: "11px",
    color: spec.colors.foregroundMuted,
    padding: "2px 0",
  });
  card.appendChild(emptyHintEl);

  const labelsBlock = makeDiv({
    display: "none",
    flexDirection: "column",
    gap: "4px",
    paddingTop: "6px",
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
    gap: "6px",
    paddingTop: "8px",
    borderTop: `1px solid ${spec.colors.border}`,
  });

  const makeFooterActionSlot = () => {
    const btnEl = makeButton({
      flex: "1",
      minWidth: "0",
      padding: "6px 10px",
      borderRadius: "6px",
      fontSize: "11px",
      fontWeight: "500",
      cursor: "pointer",
      textAlign: "center",
      fontFamily: "inherit",
      outline: "none",
    });
    const slot: {
      btnEl: MinimalDomNode;
      spec: FloatingDetailCardActionSpec | null;
      timer: ReturnType<typeof setTimeout> | null;
    } = {
      btnEl,
      spec: null,
      timer: null,
    };
    btnEl.addEventListener("click", (event) => {
      (event as MinimalKeyboardOrMouseEvent | undefined)?.stopPropagation?.();
      const activeAction = slot.spec;
      if (!activeAction) {
        return;
      }
      void Promise.resolve(activeAction.onPress())
        .then((result) => {
          if (closed || result === false) {
            return;
          }
          if (activeAction.copiedLabel) {
            btnEl.textContent = activeAction.copiedLabel;
            if (slot.timer !== null) {
              clearTimeout(slot.timer);
            }
            slot.timer = setTimeout(() => {
              slot.timer = null;
              if (!closed && slot.spec) {
                btnEl.textContent = slot.spec.label;
              }
            }, 1800);
          }
        })
        .catch(() => {});
    });
    actionFooter.appendChild(btnEl);
    return slot;
  };

  const primaryActionSlot = makeFooterActionSlot();
  const secondaryActionSlot = makeFooterActionSlot();
  card.appendChild(actionFooter);

  const alertSlots: FloatingDetailAlertDomSlot[] = [];
  const rowSlots: FloatingDetailRowDomSlot[] = [];
  const chipSlots: MinimalDomNode[] = [];

  const applyFooterSlot = (
    slot: ReturnType<typeof makeFooterActionSlot>,
    nextSpec: FloatingDetailCardActionSpec | null | undefined,
    colors: FloatingDetailCardColors,
  ): boolean => {
    slot.spec = nextSpec ?? null;
    if (!nextSpec) {
      slot.btnEl.style.display = "none";
      slot.btnEl.textContent = "";
      return false;
    }
    slot.btnEl.style.display = "block";
    slot.btnEl.textContent = nextSpec.label;
    Object.assign(slot.btnEl.style, {
      color: colors.foreground,
      backgroundColor: colors.surface2,
      border: `1px solid ${colors.border}`,
    });
    return true;
  };

  const applyContent = (payload: FloatingDetailCardUpdateSpec) => {
    root.setAttribute("aria-label", payload.ariaLabel);
    Object.assign(card.style, {
      border: `1px solid ${payload.colors.border}`,
      backgroundColor: payload.colors.surface1,
      color: payload.colors.foreground,
    });

    titleEl.textContent = payload.title;
    closeBtnEl.setAttribute("aria-label", payload.closeAriaLabel ?? "Close");
    Object.assign(titleEl.style, {
      color: payload.colors.foreground,
    });
    closeBtnEl.style.color = payload.colors.foregroundMuted;

    const hasSubtitle = Boolean(payload.subtitle && payload.subtitle.trim());
    if (hasSubtitle) {
      headerRowEl.style.paddingBottom = "2px";
      headerRowEl.style.borderBottom = "none";
      subtitleEl.textContent = payload.subtitle ?? "";
      Object.assign(subtitleEl.style, {
        display: "block",
        color: payload.subtitleColor ?? payload.colors.foregroundMuted,
        borderBottom: `1px solid ${payload.colors.border}`,
      });
    } else {
      headerRowEl.style.paddingBottom = "6px";
      headerRowEl.style.borderBottom = `1px solid ${payload.colors.border}`;
      subtitleEl.textContent = "";
      subtitleEl.style.display = "none";
    }

    const alerts = payload.alerts ?? [];
    if (alerts.length > 0) {
      alertsContainer.style.display = "flex";
      for (let i = 0; i < alerts.length; i += 1) {
        const alert = alerts[i];
        let aSlot = alertSlots[i];
        if (!aSlot) {
          const boxEl = makeDiv({
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "8px",
            padding: "6px 8px",
            borderRadius: "6px",
            border: `1px solid ${payload.colors.border}`,
            backgroundColor: payload.colors.surface2,
          });
          const textEl = makeDiv({
            flex: "1",
            minWidth: "0",
            fontSize: "11px",
            fontWeight: "500",
            overflowWrap: "anywhere",
          });
          const actionBtnEl = makeButton({
            flexShrink: "0",
            padding: "2px 6px",
            borderRadius: "4px",
            fontSize: "10px",
            fontWeight: "500",
            cursor: "pointer",
            fontFamily: "inherit",
            outline: "none",
          });
          const createdSlot: FloatingDetailAlertDomSlot = {
            boxEl,
            textEl,
            actionBtnEl,
            currentAction: null,
          };
          actionBtnEl.addEventListener("click", (event) => {
            (event as MinimalKeyboardOrMouseEvent | undefined)?.stopPropagation?.();
            if (createdSlot.currentAction) {
              void Promise.resolve(createdSlot.currentAction()).catch(() => {});
            }
          });
          boxEl.appendChild(textEl);
          boxEl.appendChild(actionBtnEl);
          alertsContainer.appendChild(boxEl);
          aSlot = createdSlot;
          alertSlots.push(aSlot);
        }

        const dangerColor = payload.colors.statusDanger ?? "#ef4444";
        const warnColor = payload.colors.statusWarning ?? "#f59e0b";
        const sevColor = alert.severity === "danger" ? dangerColor : warnColor;
        Object.assign(aSlot.boxEl.style, {
          backgroundColor: payload.colors.surface2,
          border: `1px solid ${sevColor}`,
        });
        aSlot.textEl.textContent = alert.text;
        aSlot.textEl.style.color = sevColor;

        if (alert.actionLabel && alert.onAction) {
          aSlot.currentAction = alert.onAction;
          aSlot.actionBtnEl.textContent = alert.actionLabel;
          Object.assign(aSlot.actionBtnEl.style, {
            display: "inline-flex",
            color: payload.colors.foreground,
            backgroundColor: payload.colors.surface1,
            border: `1px solid ${payload.colors.border}`,
          });
        } else {
          aSlot.currentAction = null;
          aSlot.actionBtnEl.textContent = "";
          aSlot.actionBtnEl.style.display = "none";
        }
      }
      while (alertSlots.length > alerts.length) {
        const removed = alertSlots.pop();
        removed?.boxEl.remove();
      }
    } else {
      alertsContainer.style.display = "none";
      while (alertSlots.length > 0) {
        const removed = alertSlots.pop();
        removed?.boxEl.remove();
      }
    }

    if (payload.rows.length > 0) {
      rowsContainer.style.display = "flex";
    } else {
      rowsContainer.style.display = "none";
    }

    for (let i = 0; i < payload.rows.length; i += 1) {
      const row = payload.rows[i];
      let slot = rowSlots[i];
      if (!slot) {
        const blockEl = makeDiv({
          display: "flex",
          flexDirection: "column",
          gap: "2px",
        });
        const labelRowEl = makeDiv({
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
        });
        const labelEl = makeDiv({
          fontSize: "11px",
          fontWeight: "500",
          color: payload.colors.foregroundMuted,
        });
        const copyBtnEl = makeButton({
          display: "none",
          flexShrink: "0",
          padding: "1px 6px",
          borderRadius: "4px",
          fontSize: "10px",
          fontWeight: "500",
          cursor: "pointer",
          fontFamily: "inherit",
          outline: "none",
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
        const linksWrapEl = makeDiv({
          display: "none",
          flexWrap: "wrap",
          gap: "4px",
          paddingTop: "2px",
        });
        labelRowEl.appendChild(labelEl);
        labelRowEl.appendChild(copyBtnEl);
        blockEl.appendChild(labelRowEl);
        blockEl.appendChild(valueEl);
        blockEl.appendChild(subvalueEl);
        blockEl.appendChild(linksWrapEl);
        rowsContainer.appendChild(blockEl);

        const createdSlot: FloatingDetailRowDomSlot = {
          blockEl,
          labelRowEl,
          labelEl,
          copyBtnEl,
          valueEl,
          subvalueEl,
          linksWrapEl,
          linkBtnSlots: [],
          currentCopyAction: null,
          copyFeedbackTimer: null,
        };
        copyBtnEl.addEventListener("click", (event) => {
          (event as MinimalKeyboardOrMouseEvent | undefined)?.stopPropagation?.();
          const action = createdSlot.currentCopyAction;
          if (!action) {
            return;
          }
          void Promise.resolve(action.onPress())
            .then((result) => {
              if (closed || result === false) {
                return;
              }
              if (action.copiedLabel) {
                copyBtnEl.textContent = action.copiedLabel;
                if (createdSlot.copyFeedbackTimer !== null) {
                  clearTimeout(createdSlot.copyFeedbackTimer);
                }
                createdSlot.copyFeedbackTimer = setTimeout(() => {
                  createdSlot.copyFeedbackTimer = null;
                  if (!closed && createdSlot.currentCopyAction) {
                    copyBtnEl.textContent = createdSlot.currentCopyAction.label;
                  }
                }, 1500);
              }
            })
            .catch(() => {});
        });
        slot = createdSlot;
        rowSlots.push(slot);
      }

      slot.labelEl.textContent = row.label;
      slot.labelEl.style.color = payload.colors.foregroundMuted;

      slot.currentCopyAction = row.copyAction ?? null;
      if (row.copyAction) {
        if (slot.copyFeedbackTimer === null) {
          slot.copyBtnEl.textContent = row.copyAction.label;
        }
        Object.assign(slot.copyBtnEl.style, {
          display: "inline-flex",
          color: payload.colors.foregroundMuted,
          backgroundColor: payload.colors.surface2,
          border: `1px solid ${payload.colors.border}`,
        });
      } else {
        if (slot.copyFeedbackTimer !== null) {
          clearTimeout(slot.copyFeedbackTimer);
          slot.copyFeedbackTimer = null;
        }
        slot.copyBtnEl.textContent = "";
        slot.copyBtnEl.style.display = "none";
      }

      if (row.value) {
        slot.valueEl.textContent = row.value;
        Object.assign(slot.valueEl.style, {
          display: "block",
          color: row.valueColor ?? payload.colors.foreground,
          fontFamily: row.mono ? DEFAULT_WEB_MONO : "inherit",
        });
      } else {
        slot.valueEl.textContent = "";
        slot.valueEl.style.display = "none";
      }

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

      const rowLinks = row.links ?? [];
      if (rowLinks.length > 0) {
        slot.linksWrapEl.style.display = "flex";
        for (let lIdx = 0; lIdx < rowLinks.length; lIdx += 1) {
          const linkSpec = rowLinks[lIdx];
          let linkSlot = slot.linkBtnSlots[lIdx];
          if (!linkSlot) {
            const btnEl = makeButton({
              padding: "2px 7px",
              borderRadius: "6px",
              fontSize: "11px",
              fontWeight: "500",
              cursor: "pointer",
              textAlign: "left",
              fontFamily: "inherit",
              outline: "none",
              maxWidth: "100%",
              overflowWrap: "anywhere",
            });
            const createdLinkSlot: {
              btnEl: MinimalDomNode;
              currentSpec: FloatingDetailRowLinkSpec | null;
            } = {
              btnEl,
              currentSpec: null,
            };
            btnEl.addEventListener("click", (event) => {
              (event as MinimalKeyboardOrMouseEvent | undefined)?.stopPropagation?.();
              if (createdLinkSlot.currentSpec) {
                void Promise.resolve(createdLinkSlot.currentSpec.onPress()).catch(() => {});
              }
            });
            slot.linksWrapEl.appendChild(btnEl);
            linkSlot = createdLinkSlot;
            slot.linkBtnSlots.push(linkSlot);
          }
          linkSlot.currentSpec = linkSpec;
          linkSlot.btnEl.textContent = `${linkSpec.label} ↗`;
          Object.assign(linkSlot.btnEl.style, {
            color: linkSpec.color ?? payload.colors.accent ?? payload.colors.foreground,
            backgroundColor: payload.colors.surface2,
            border: `1px solid ${payload.colors.border}`,
            fontFamily: linkSpec.mono ? DEFAULT_WEB_MONO : "inherit",
          });
        }
        while (slot.linkBtnSlots.length > rowLinks.length) {
          const removedLink = slot.linkBtnSlots.pop();
          removedLink?.btnEl.remove();
        }
      } else {
        slot.linksWrapEl.style.display = "none";
        while (slot.linkBtnSlots.length > 0) {
          const removedLink = slot.linkBtnSlots.pop();
          removedLink?.btnEl.remove();
        }
      }
    }

    while (rowSlots.length > payload.rows.length) {
      const removed = rowSlots.pop();
      if (removed) {
        if (removed.copyFeedbackTimer !== null) {
          clearTimeout(removed.copyFeedbackTimer);
          removed.copyFeedbackTimer = null;
        }
        removed.blockEl.remove();
      }
    }

    if (payload.emptyHint && payload.rows.length === 0 && alerts.length === 0) {
      emptyHintEl.textContent = payload.emptyHint;
      emptyHintEl.style.display = "block";
      emptyHintEl.style.color = payload.colors.foregroundMuted;
    } else {
      emptyHintEl.textContent = "";
      emptyHintEl.style.display = "none";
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

    const hasPrimary = applyFooterSlot(primaryActionSlot, payload.actionButton, payload.colors);
    const hasSecondary = applyFooterSlot(
      secondaryActionSlot,
      payload.secondaryActionButton,
      payload.colors,
    );
    if (hasPrimary || hasSecondary) {
      Object.assign(actionFooter.style, {
        display: "flex",
        borderTop: `1px solid ${payload.colors.border}`,
      });
    } else {
      actionFooter.style.display = "none";
    }
  };

  applyContent(spec);
  doc.body.appendChild(root);

  const computeAndApplyPosition = () => {
    const rect = root.getBoundingClientRect();
    let left = spec.anchor.x + spec.anchor.width + anchorGap;
    if (left + rect.width > win.innerWidth - edgeMargin) {
      const leftCandidate = spec.anchor.x - rect.width - anchorGap;
      if (leftCandidate >= edgeMargin) {
        left = leftCandidate;
      } else {
        left = Math.max(edgeMargin, win.innerWidth - edgeMargin - rect.width);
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
    if (primaryActionSlot.timer !== null) {
      clearTimeout(primaryActionSlot.timer);
      primaryActionSlot.timer = null;
    }
    if (secondaryActionSlot.timer !== null) {
      clearTimeout(secondaryActionSlot.timer);
      secondaryActionSlot.timer = null;
    }
    for (const rSlot of rowSlots) {
      if (rSlot.copyFeedbackTimer !== null) {
        clearTimeout(rSlot.copyFeedbackTimer);
        rSlot.copyFeedbackTimer = null;
      }
    }
    if (activeFloatingCardDismiss === teardown) {
      activeFloatingCardDismiss = null;
    }
    win.removeEventListener("scroll", onGlobalScroll, true);
    win.removeEventListener("blur", onGlobalDismiss);
    win.removeEventListener("resize", onGlobalDismiss);
    win.removeEventListener("pointerdown", onGlobalPointerDown, true);
    win.removeEventListener("keydown", onGlobalKeyDown, true);
    root.remove();
    if (notifyOwner) {
      spec.onDismiss?.();
    }
  };

  const onGlobalDismiss = () => {
    teardown(true);
  };

  const onGlobalScroll = (event: MinimalKeyboardOrMouseEvent) => {
    const target = event?.target;
    if (target && (target === root || root.contains?.(target))) {
      return;
    }
    teardown(true);
  };

  const onGlobalPointerDown = (event: MinimalKeyboardOrMouseEvent) => {
    const target = event.target;
    if (target && (target === root || root.contains?.(target))) {
      return;
    }
    if (target && spec.ignorePointerDownNodes) {
      for (const candidate of spec.ignorePointerDownNodes) {
        if (candidate && typeof candidate === "object") {
          const domCandidate = candidate as MinimalDomNode;
          if (domCandidate === target || domCandidate.contains?.(target)) {
            return;
          }
        }
      }
    }
    teardown(true);
  };

  const onGlobalKeyDown = (event: MinimalKeyboardOrMouseEvent) => {
    if (!event.isComposing && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation?.();
      teardown(true);
    }
  };

  closeBtnEl.addEventListener("click", (event) => {
    (event as MinimalKeyboardOrMouseEvent | undefined)?.stopPropagation?.();
    teardown(true);
  });
  closeBtnEl.addEventListener("pointerenter", () => {
    closeBtnEl.style.backgroundColor = spec.colors.surface2;
    closeBtnEl.style.color = spec.colors.foreground;
  });
  closeBtnEl.addEventListener("pointerleave", () => {
    closeBtnEl.style.backgroundColor = "transparent";
    closeBtnEl.style.color = spec.colors.foregroundMuted;
  });

  win.addEventListener("scroll", onGlobalScroll, true);
  win.addEventListener("blur", onGlobalDismiss);
  win.addEventListener("resize", onGlobalDismiss);
  win.addEventListener("pointerdown", onGlobalPointerDown, true);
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
  clientX?: number;
  clientY?: number;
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
      setActiveWorkspaceDrag(null);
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

export interface SidebarReorderDragPayload {
  sectionId: string;
  key: string;
}

export interface ReorderDropIndicator {
  sectionId: string;
  targetKey: string;
  position: "before" | "after";
}

let activeReorderDrag: SidebarReorderDragPayload | null = null;
let reorderDropIndicator: ReorderDropIndicator | null = null;
let reorderDropClearTimer: ReturnType<typeof setTimeout> | null = null;
const reorderDragListeners = new Set<() => void>();

function notifyReorderDragListeners(): void {
  for (const listener of reorderDragListeners) {
    listener();
  }
}

function setActiveReorderDrag(next: SidebarReorderDragPayload | null): void {
  activeReorderDrag = next;
  if (!next) {
    if (reorderDropClearTimer !== null) {
      clearTimeout(reorderDropClearTimer);
      reorderDropClearTimer = null;
    }
    reorderDropIndicator = null;
  }
  notifyReorderDragListeners();
}

function setReorderDropIndicator(next: ReorderDropIndicator | null): void {
  if (reorderDropClearTimer !== null) {
    clearTimeout(reorderDropClearTimer);
    reorderDropClearTimer = null;
  }
  if (next !== null) {
    if (
      reorderDropIndicator?.sectionId !== next.sectionId ||
      reorderDropIndicator?.targetKey !== next.targetKey ||
      reorderDropIndicator?.position !== next.position
    ) {
      reorderDropIndicator = next;
      notifyReorderDragListeners();
    }
    return;
  }
  reorderDropClearTimer = setTimeout(() => {
    reorderDropClearTimer = null;
    if (reorderDropIndicator !== null) {
      reorderDropIndicator = null;
      notifyReorderDragListeners();
    }
  }, 80);
}

function subscribeReorderDragStore(listener: () => void): () => void {
  reorderDragListeners.add(listener);
  return () => {
    reorderDragListeners.delete(listener);
  };
}

export function useActiveReorderDrag(): SidebarReorderDragPayload | null {
  return useSyncExternalStore(
    subscribeReorderDragStore,
    () => activeReorderDrag,
    () => null,
  );
}

export function useReorderDropIndicator(): ReorderDropIndicator | null {
  return useSyncExternalStore(
    subscribeReorderDragStore,
    () => reorderDropIndicator,
    () => null,
  );
}

function resolveDropPositionFromEvent(
  domNode: MinimalDomNode,
  event: MinimalDragEvent | undefined,
): "before" | "after" {
  if (typeof event?.clientY === "number" && typeof domNode.getBoundingClientRect === "function") {
    try {
      const rect = domNode.getBoundingClientRect();
      if (rect.height > 0) {
        return event.clientY < rect.top + rect.height / 2 ? "before" : "after";
      }
    } catch {
      // Fall back to "after"
    }
  }
  return "after";
}

export function useWebReorderDragHandle(options: {
  enabled: boolean;
  payload: SidebarReorderDragPayload;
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
      setActiveWorkspaceDrag(null);
      if (event?.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData?.("text/plain", latestRef.current.label);
      }
      // Clear any active owner drag so owner-assignment and manual-order drag never overlap
      setActiveWorkspaceDrag(null);
      const captured = latestRef.current.payload;
      clearDragStartTimer();
      dragStartTimer = setTimeout(() => {
        dragStartTimer = null;
        setActiveReorderDrag(captured);
      }, 0);
    };

    const onDragEnd = () => {
      clearDragStartTimer();
      setActiveReorderDrag(null);
    };

    domNode.addEventListener("dragstart", onDragStart);
    domNode.addEventListener("dragend", onDragEnd);
    return () => {
      clearDragStartTimer();
      if (
        activeReorderDrag?.sectionId === latestRef.current.payload.sectionId &&
        activeReorderDrag?.key === latestRef.current.payload.key
      ) {
        setActiveReorderDrag(null);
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

export function useWebReorderDropTarget(options: {
  enabled: boolean;
  sectionId: string;
  targetKey: string;
  onDrop(fromKey: string, position: "before" | "after"): void;
}): {
  dropRef: (node: unknown) => void;
  dropIndicatorPosition: "before" | "after" | null;
} {
  const [domNode, setDomNode] = useState<MinimalDomNode | null>(null);
  const indicator = useReorderDropIndicator();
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
      const current = activeReorderDrag;
      if (
        !current ||
        current.sectionId !== latestRef.current.sectionId ||
        current.key === latestRef.current.targetKey
      ) {
        return;
      }
      const event = rawEvent as MinimalDragEvent | undefined;
      event?.preventDefault();
      event?.stopPropagation();
      if (event?.dataTransfer) {
        event.dataTransfer.dropEffect = "move";
      }
      const position = resolveDropPositionFromEvent(domNode, event);
      setReorderDropIndicator({
        sectionId: latestRef.current.sectionId,
        targetKey: latestRef.current.targetKey,
        position,
      });
    };

    const onDragLeave = (rawEvent?: unknown) => {
      const event = rawEvent as MinimalDragEvent | undefined;
      if (event?.relatedTarget && domNode.contains?.(event.relatedTarget)) {
        return;
      }
      setReorderDropIndicator(null);
    };

    const onDrop = (rawEvent?: unknown) => {
      const current = activeReorderDrag;
      if (
        !current ||
        current.sectionId !== latestRef.current.sectionId ||
        current.key === latestRef.current.targetKey
      ) {
        setReorderDropIndicator(null);
        return;
      }
      const event = rawEvent as MinimalDragEvent | undefined;
      event?.preventDefault();
      event?.stopPropagation();
      const position = resolveDropPositionFromEvent(domNode, event);
      setActiveReorderDrag(null);
      latestRef.current.onDrop(current.key, position);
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

  const dropIndicatorPosition =
    options.enabled &&
    indicator?.sectionId === options.sectionId &&
    indicator?.targetKey === options.targetKey
      ? indicator.position
      : null;

  return {
    dropRef,
    dropIndicatorPosition,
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
      setActiveWorkspaceDrag(null);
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

export interface SidebarSectionDragPayload {
  groupBy: string;
  sectionId: string;
  title: string;
}

interface SectionDropIndicator {
  groupBy: string;
  targetSectionId: string;
  position: "before" | "after";
}

let activeSectionDrag: SidebarSectionDragPayload | null = null;
let sectionDropIndicator: SectionDropIndicator | null = null;
let sectionDragClearTimer: ReturnType<typeof setTimeout> | null = null;
const sectionDragListeners = new Set<() => void>();

function notifySectionDragListeners(): void {
  for (const listener of sectionDragListeners) {
    listener();
  }
}

function setActiveSectionDrag(next: SidebarSectionDragPayload | null): void {
  activeSectionDrag = next;
  if (!next) {
    if (sectionDragClearTimer !== null) {
      clearTimeout(sectionDragClearTimer);
      sectionDragClearTimer = null;
    }
    sectionDropIndicator = null;
  }
  notifySectionDragListeners();
}

function setSectionDropIndicator(next: SectionDropIndicator | null): void {
  if (sectionDragClearTimer !== null) {
    clearTimeout(sectionDragClearTimer);
    sectionDragClearTimer = null;
  }
  if (next !== null) {
    if (
      sectionDropIndicator?.groupBy !== next.groupBy ||
      sectionDropIndicator?.targetSectionId !== next.targetSectionId ||
      sectionDropIndicator?.position !== next.position
    ) {
      sectionDropIndicator = next;
      notifySectionDragListeners();
    }
    return;
  }
  sectionDragClearTimer = setTimeout(() => {
    sectionDragClearTimer = null;
    if (sectionDropIndicator !== null) {
      sectionDropIndicator = null;
      notifySectionDragListeners();
    }
  }, 80);
}

function subscribeSectionDragStore(listener: () => void): () => void {
  sectionDragListeners.add(listener);
  return () => {
    sectionDragListeners.delete(listener);
  };
}

export function useActiveSectionDrag(): SidebarSectionDragPayload | null {
  return useSyncExternalStore(
    subscribeSectionDragStore,
    () => activeSectionDrag,
    () => null,
  );
}

export function useWebSectionDragSource(options: {
  enabled: boolean;
  payload: SidebarSectionDragPayload;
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
      setActiveWorkspaceDrag(null);
      if (event?.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData?.("text/plain", latestRef.current.payload.title);
      }
      const captured = latestRef.current.payload;
      clearDragStartTimer();
      dragStartTimer = setTimeout(() => {
        dragStartTimer = null;
        setActiveSectionDrag(captured);
      }, 0);
    };

    const onDragEnd = () => {
      clearDragStartTimer();
      setActiveSectionDrag(null);
    };

    domNode.addEventListener("dragstart", onDragStart);
    domNode.addEventListener("dragend", onDragEnd);
    return () => {
      clearDragStartTimer();
      if (
        activeSectionDrag?.sectionId === latestRef.current.payload.sectionId &&
        activeSectionDrag?.groupBy === latestRef.current.payload.groupBy
      ) {
        setActiveSectionDrag(null);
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

export function useWebSectionDropTarget(options: {
  enabled: boolean;
  groupBy: string;
  targetSectionId: string;
  onDrop(fromSectionId: string, position: "before" | "after"): void;
}): {
  dropRef: (node: unknown) => void;
  dropIndicatorPosition: "before" | "after" | null;
} {
  const [domNode, setDomNode] = useState<MinimalDomNode | null>(null);
  const indicator = useSyncExternalStore(
    subscribeSectionDragStore,
    () => sectionDropIndicator,
    () => null,
  );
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
      const current = activeSectionDrag;
      if (
        !current ||
        current.groupBy !== latestRef.current.groupBy ||
        current.sectionId === latestRef.current.targetSectionId
      ) {
        return;
      }
      const event = rawEvent as MinimalDragEvent | undefined;
      event?.preventDefault();
      event?.stopPropagation();
      if (event?.dataTransfer) {
        event.dataTransfer.dropEffect = "move";
      }
      const position = resolveDropPositionFromEvent(domNode, event);
      setSectionDropIndicator({
        groupBy: latestRef.current.groupBy,
        targetSectionId: latestRef.current.targetSectionId,
        position,
      });
    };

    const onDragLeave = (rawEvent?: unknown) => {
      const event = rawEvent as MinimalDragEvent | undefined;
      if (event?.relatedTarget && domNode.contains?.(event.relatedTarget)) {
        return;
      }
      setSectionDropIndicator(null);
    };

    const onDrop = (rawEvent?: unknown) => {
      const current = activeSectionDrag;
      if (
        !current ||
        current.groupBy !== latestRef.current.groupBy ||
        current.sectionId === latestRef.current.targetSectionId
      ) {
        setSectionDropIndicator(null);
        return;
      }
      const event = rawEvent as MinimalDragEvent | undefined;
      event?.preventDefault();
      event?.stopPropagation();
      const position = resolveDropPositionFromEvent(domNode, event);
      setActiveSectionDrag(null);
      latestRef.current.onDrop(current.sectionId, position);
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

  const dropIndicatorPosition =
    options.enabled &&
    indicator &&
    indicator.groupBy === options.groupBy &&
    indicator.targetSectionId === options.targetSectionId
      ? indicator.position
      : null;

  return {
    dropRef,
    dropIndicatorPosition,
  };
}

export function togglePinnedBot(botKey: string): void {
  updateSidebarPreferences((prev) => {
    const exists = prev.pinnedBotKeys.includes(botKey);
    const nextPinned = exists
      ? prev.pinnedBotKeys.filter((k) => k !== botKey)
      : [botKey, ...prev.pinnedBotKeys];
    const nextOrder = exists ? prev.botOrder : Array.from(new Set([botKey, ...prev.botOrder]));
    return { pinnedBotKeys: nextPinned, botOrder: nextOrder };
  });
}

export function reorderBotKeys(orderedKeys: readonly string[]): void {
  updateSidebarPreferences({
    botOrder: Array.from(new Set(orderedKeys.filter((k) => k.length > 0))),
  });
}

export function updateBotDockOrder(
  pinnedBotKeys: readonly string[],
  botOrder: readonly string[],
): void {
  const dedupedPinned = Array.from(new Set(pinnedBotKeys.filter((k) => k.length > 0)));
  const dedupedOrder = Array.from(
    new Set([...botOrder.filter((k) => k.length > 0), ...dedupedPinned]),
  );
  updateSidebarPreferences({
    pinnedBotKeys: dedupedPinned,
    botOrder: dedupedOrder,
  });
}

interface BotDockDropIndicator {
  targetKey: string;
  position: "before" | "after";
}

let activeBotDockDragKey: string | null = null;
let botDockDropIndicator: BotDockDropIndicator | null = null;
const botDockDragListeners = new Set<() => void>();

function notifyBotDockDragListeners(): void {
  for (const listener of botDockDragListeners) {
    listener();
  }
}

function setActiveBotDockDragState(nextKey: string | null): void {
  activeBotDockDragKey = nextKey;
  if (!nextKey) {
    botDockDropIndicator = null;
  }
  notifyBotDockDragListeners();
}

function setBotDockDropIndicatorState(next: BotDockDropIndicator | null): void {
  if (
    botDockDropIndicator?.targetKey === next?.targetKey &&
    botDockDropIndicator?.position === next?.position
  ) {
    return;
  }
  botDockDropIndicator = next;
  notifyBotDockDragListeners();
}

function subscribeBotDockDragStore(listener: () => void): () => void {
  botDockDragListeners.add(listener);
  return () => {
    botDockDragListeners.delete(listener);
  };
}

function resolveHorizontalDropPosition(
  domNode: MinimalDomNode,
  event: MinimalDragEvent | undefined,
): "before" | "after" {
  const rect = domNode.getBoundingClientRect();
  const clientX = typeof event?.clientX === "number" ? event.clientX : rect.left + rect.width / 2;
  return clientX < rect.left + rect.width / 2 ? "before" : "after";
}

export function useWebBotDockDragItem(options: {
  enabled: boolean;
  dockKey: string;
  label: string;
  onDrop(fromDockKey: string, position: "before" | "after"): void;
}): {
  ref: (node: unknown) => void;
  isDragging: boolean;
  isRevealed: boolean;
  dropIndicatorPosition: "before" | "after" | null;
} {
  const [domNode, setDomNode] = useState<MinimalDomNode | null>(null);
  const [isHovered, setIsHovered] = useState(false);
  const [isFocused, setIsFocused] = useState(false);
  const draggingKey = useSyncExternalStore(
    subscribeBotDockDragStore,
    () => activeBotDockDragKey,
    () => null,
  );
  const indicator = useSyncExternalStore(
    subscribeBotDockDragStore,
    () => botDockDropIndicator,
    () => null,
  );
  const latestRef = useRef(options);
  latestRef.current = options;

  useEffect(() => {
    if (Platform.OS !== "web" || !domNode || typeof domNode.addEventListener !== "function") {
      setIsHovered(false);
      setIsFocused(false);
      return;
    }

    const onPointerEnter = () => {
      setIsHovered(true);
    };
    const onPointerLeave = (rawEvent?: unknown) => {
      const event = rawEvent as MinimalDragEvent | undefined;
      if (event?.relatedTarget && domNode.contains?.(event.relatedTarget)) {
        return;
      }
      setIsHovered(false);
    };
    const onFocusIn = () => {
      setIsFocused(true);
    };
    const onFocusOut = (rawEvent?: unknown) => {
      const event = rawEvent as MinimalDragEvent | undefined;
      if (event?.relatedTarget && domNode.contains?.(event.relatedTarget)) {
        return;
      }
      setIsFocused(false);
    };

    domNode.addEventListener("pointerenter", onPointerEnter);
    domNode.addEventListener("pointerleave", onPointerLeave);
    domNode.addEventListener("focusin", onFocusIn);
    domNode.addEventListener("focusout", onFocusOut);
    return () => {
      setIsHovered(false);
      setIsFocused(false);
      domNode.removeEventListener?.("pointerenter", onPointerEnter);
      domNode.removeEventListener?.("pointerleave", onPointerLeave);
      domNode.removeEventListener?.("focusin", onFocusIn);
      domNode.removeEventListener?.("focusout", onFocusOut);
    };
  }, [domNode]);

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
      setActiveWorkspaceDrag(null);
      if (event?.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData?.("text/plain", latestRef.current.label);
      }
      const capturedKey = latestRef.current.dockKey;
      clearDragStartTimer();
      dragStartTimer = setTimeout(() => {
        dragStartTimer = null;
        setActiveBotDockDragState(capturedKey);
      }, 0);
    };

    const onDragEnd = () => {
      clearDragStartTimer();
      setActiveBotDockDragState(null);
    };

    const onDragOver = (rawEvent?: unknown) => {
      const sourceKey = activeBotDockDragKey;
      if (!sourceKey || sourceKey === latestRef.current.dockKey) {
        return;
      }
      const event = rawEvent as MinimalDragEvent | undefined;
      event?.preventDefault();
      event?.stopPropagation();
      if (event?.dataTransfer) {
        event.dataTransfer.dropEffect = "move";
      }
      const position = resolveHorizontalDropPosition(domNode, event);
      setBotDockDropIndicatorState({
        targetKey: latestRef.current.dockKey,
        position,
      });
    };

    const onDragLeave = (rawEvent?: unknown) => {
      const event = rawEvent as MinimalDragEvent | undefined;
      if (event?.relatedTarget && domNode.contains?.(event.relatedTarget)) {
        return;
      }
      if (botDockDropIndicator?.targetKey === latestRef.current.dockKey) {
        setBotDockDropIndicatorState(null);
      }
    };

    const onDrop = (rawEvent?: unknown) => {
      const sourceKey = activeBotDockDragKey;
      if (!sourceKey || sourceKey === latestRef.current.dockKey) {
        setBotDockDropIndicatorState(null);
        return;
      }
      const event = rawEvent as MinimalDragEvent | undefined;
      event?.preventDefault();
      event?.stopPropagation();
      const position = resolveHorizontalDropPosition(domNode, event);
      setActiveBotDockDragState(null);
      latestRef.current.onDrop(sourceKey, position);
    };

    domNode.addEventListener("dragstart", onDragStart);
    domNode.addEventListener("dragend", onDragEnd);
    domNode.addEventListener("dragover", onDragOver);
    domNode.addEventListener("dragleave", onDragLeave);
    domNode.addEventListener("drop", onDrop);
    return () => {
      clearDragStartTimer();
      if (activeBotDockDragKey === latestRef.current.dockKey) {
        setActiveBotDockDragState(null);
      } else if (botDockDropIndicator?.targetKey === latestRef.current.dockKey) {
        setBotDockDropIndicatorState(null);
      }
      domNode.removeAttribute?.("draggable");
      domNode.removeEventListener?.("dragstart", onDragStart);
      domNode.removeEventListener?.("dragend", onDragEnd);
      domNode.removeEventListener?.("dragover", onDragOver);
      domNode.removeEventListener?.("dragleave", onDragLeave);
      domNode.removeEventListener?.("drop", onDrop);
    };
  }, [domNode, options.enabled]);

  return {
    ref: useCallback((node: unknown) => {
      setDomNode((node as MinimalDomNode | null) ?? null);
    }, []),
    isDragging: options.enabled && draggingKey === options.dockKey,
    isRevealed: Platform.OS === "web" ? isHovered || isFocused : false,
    dropIndicatorPosition:
      options.enabled && indicator && indicator.targetKey === options.dockKey
        ? indicator.position
        : null,
  };
}

interface MinimalWebFile {
  size: number;
}

interface MinimalWebFileInput {
  type: string;
  accept: string;
  files?: { [index: number]: MinimalWebFile | undefined } | null;
  onchange: (() => void) | null;
  oncancel: (() => void) | null;
  click(): void;
  remove(): void;
}

interface MinimalWebFileReader {
  result: string | ArrayBuffer | null;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  readAsDataURL(file: MinimalWebFile): void;
}

export function makeBotWorkbenchThreadDraftKey(
  hostId: string,
  botId: string,
  threadId: string,
): string {
  return `${hostId.trim()}:${botId.trim()}:${threadId.trim()}`;
}

export function updateBotWorkbenchLastThread(botKey: string, threadId: string): void {
  const key = botKey.trim();
  const nextThreadId = threadId.trim();
  if (!key || !nextThreadId) return;
  updateSidebarPreferences(
    (prev) => {
      if (prev.botWorkbenchUi.lastThreadByBot[key] === nextThreadId) {
        return prev;
      }
      return {
        botWorkbenchUi: {
          ...prev.botWorkbenchUi,
          lastThreadByBot: {
            ...prev.botWorkbenchUi.lastThreadByBot,
            [key]: nextThreadId,
          },
        },
      };
    },
    { skipAutoStamp: true, skipMemberSyncNotify: true },
  );
}

export function updateBotWorkbenchDraft(draftKey: string, text: string): void {
  const key = draftKey.trim();
  if (!key) return;
  updateSidebarPreferences(
    (prev) => {
      const current = prev.botWorkbenchUi.draftByThread;
      const existingVal = current[key];
      if (!text) {
        if (!(key in current)) return prev;
        const nextMap = { ...current };
        delete nextMap[key];
        return {
          botWorkbenchUi: {
            ...prev.botWorkbenchUi,
            draftByThread: nextMap,
          },
        };
      }
      const nextEntries = Object.entries(current).filter(([k]) => k !== key);
      nextEntries.push([key, text]);
      const trimmed =
        nextEntries.length > BOT_WORKBENCH_DRAFT_MAX_ENTRIES
          ? nextEntries.slice(nextEntries.length - BOT_WORKBENCH_DRAFT_MAX_ENTRIES)
          : nextEntries;
      if (existingVal === text && Object.keys(current).length === trimmed.length) {
        const lastEntry = trimmed[trimmed.length - 1];
        if (lastEntry && lastEntry[0] === key && lastEntry[1] === text) {
          return prev;
        }
      }
      const nextMap: Record<string, string> = {};
      for (const [entryKey, entryVal] of trimmed) {
        nextMap[entryKey] = entryVal;
      }
      return {
        botWorkbenchUi: {
          ...prev.botWorkbenchUi,
          draftByThread: nextMap,
        },
      };
    },
    { skipAutoStamp: true, skipMemberSyncNotify: true },
  );
}

export function updateBotWorkbenchInspectorTab(
  botKey: string,
  tab: BotWorkbenchUiInspectorTab,
): void {
  const key = botKey.trim();
  if (!key) return;
  updateSidebarPreferences(
    (prev) => {
      if (prev.botWorkbenchUi.inspectorTabByBot[key] === tab) {
        return prev;
      }
      return {
        botWorkbenchUi: {
          ...prev.botWorkbenchUi,
          inspectorTabByBot: {
            ...prev.botWorkbenchUi.inspectorTabByBot,
            [key]: tab,
          },
        },
      };
    },
    { skipAutoStamp: true, skipMemberSyncNotify: true },
  );
}

export function updateBotWorkbenchSplitWidth(width: number): void {
  const normalized = normalizeBotWorkbenchSplitWidth(width);
  updateSidebarPreferences(
    (prev) => {
      if (prev.botWorkbenchUi.splitWidth === normalized) {
        return prev;
      }
      return {
        botWorkbenchUi: {
          ...prev.botWorkbenchUi,
          splitWidth: normalized,
        },
      };
    },
    { skipAutoStamp: true, skipMemberSyncNotify: true },
  );
}

export function updateBotWorkbenchShowHiddenBots(showHiddenBots: boolean): void {
  const normalized = Boolean(showHiddenBots);
  updateSidebarPreferences(
    (prev) => {
      if (prev.botWorkbenchUi.showHiddenBots === normalized) {
        return prev;
      }
      return {
        botWorkbenchUi: {
          ...prev.botWorkbenchUi,
          showHiddenBots: normalized,
        },
      };
    },
    { skipAutoStamp: true, skipMemberSyncNotify: true },
  );
}

export async function pickImageFileAsDataUri(
  maxBytes: number = 256 * 1024,
): Promise<string | null> {
  if (Platform.OS !== "web") {
    return null;
  }
  const webGlobals = globalThis as {
    document?: { createElement?: (tag: string) => MinimalWebFileInput };
    FileReader?: new () => MinimalWebFileReader;
  };
  if (
    !webGlobals.document ||
    typeof webGlobals.document.createElement !== "function" ||
    typeof webGlobals.FileReader !== "function"
  ) {
    return null;
  }
  const createInput = webGlobals.document.createElement.bind(webGlobals.document);
  const FileReaderCtor = webGlobals.FileReader;
  return new Promise<string | null>((resolve) => {
    const input = createInput("input");
    input.type = "file";
    input.accept = "image/png,image/jpeg,image/webp,image/gif";
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(value);
    };
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file || file.size > maxBytes) {
        finish(null);
        return;
      }
      const reader = new FileReaderCtor();
      reader.onload = () => {
        finish(typeof reader.result === "string" ? reader.result : null);
      };
      reader.onerror = () => finish(null);
      reader.readAsDataURL(file);
    };
    input.oncancel = () => finish(null);
    input.click();
  });
}

export interface GraphSvgPathSpec {
  readonly edgeKey: string;
  readonly d: string;
  readonly stroke: string;
  readonly strokeWidth: number;
  readonly dashed?: boolean;
  readonly strokeDasharray?: string;
  readonly opacity?: number;
  readonly arrowPoints?: string;
  readonly onPress?: () => void;
  readonly onHoverIn?: () => void;
  readonly onHoverOut?: () => void;
}

export function GraphEdgeSvgOverlay({
  width,
  height,
  paths,
  zIndex,
}: {
  width: number;
  height: number;
  paths: readonly GraphSvgPathSpec[];
  zIndex?: number;
}): React.ReactElement | null {
  if (Platform.OS !== "web" || paths.length === 0) {
    return null;
  }
  return React.createElement(
    "svg",
    {
      width,
      height,
      viewBox: `0 0 ${Math.max(1, width)} ${Math.max(1, height)}`,
      style: {
        position: "absolute",
        top: 0,
        left: 0,
        width,
        height,
        pointerEvents: "none",
        overflow: "visible",
        ...(zIndex !== undefined ? { zIndex } : {}),
      },
    },
    ...paths.flatMap((p) => {
      const elements: React.ReactElement[] = [];
      if (p.onPress || p.onHoverIn || p.onHoverOut) {
        elements.push(
          React.createElement("path", {
            key: `hit:${p.edgeKey}`,
            d: p.d,
            fill: "none",
            stroke: "transparent",
            strokeWidth: 14,
            style: { pointerEvents: "stroke", cursor: p.onPress ? "pointer" : "default" },
            ...(p.onPress ? { onClick: p.onPress } : {}),
            ...(p.onHoverIn ? { onMouseEnter: p.onHoverIn } : {}),
            ...(p.onHoverOut ? { onMouseLeave: p.onHoverOut } : {}),
          }),
        );
      }
      let dashArray: string | undefined;
      if (p.strokeDasharray) {
        dashArray = p.strokeDasharray;
      } else if (p.dashed) {
        dashArray = "5 4";
      }
      elements.push(
        React.createElement("path", {
          key: `path:${p.edgeKey}`,
          d: p.d,
          fill: "none",
          stroke: p.stroke,
          strokeWidth: p.strokeWidth,
          strokeLinecap: "round",
          opacity: p.opacity ?? 1,
          ...(dashArray ? { strokeDasharray: dashArray } : {}),
        }),
      );
      if (p.arrowPoints) {
        elements.push(
          React.createElement("polygon", {
            key: `arrow:${p.edgeKey}`,
            points: p.arrowPoints,
            fill: p.stroke,
            opacity: p.opacity ?? 1,
          }),
        );
      }
      return elements;
    }),
  );
}

export function subscribeWebEscapeKey(onEscape: () => void): () => void {
  if (Platform.OS !== "web") {
    return () => {};
  }
  const win = globalThis as {
    addEventListener?: (
      type: string,
      listener: (ev: { key?: string; isComposing?: boolean; keyCode?: number }) => void,
    ) => void;
    removeEventListener?: (
      type: string,
      listener: (ev: { key?: string; isComposing?: boolean; keyCode?: number }) => void,
    ) => void;
  };
  if (typeof win.addEventListener !== "function" || typeof win.removeEventListener !== "function") {
    return () => {};
  }
  const handleKeyDown = (ev: { key?: string; isComposing?: boolean; keyCode?: number }) => {
    if (ev.isComposing || ev.keyCode === 229) return;
    if (ev.key === "Escape") {
      onEscape();
    }
  };
  win.addEventListener("keydown", handleKeyDown);
  return () => {
    win.removeEventListener?.("keydown", handleKeyDown);
  };
}

export function setWebElementTitle(node: unknown, title?: string): void {
  if (Platform.OS !== "web" || !node || typeof node !== "object") {
    return;
  }
  const el = node as {
    setAttribute?: (name: string, value: string) => void;
    removeAttribute?: (name: string) => void;
  };
  if (typeof el.setAttribute !== "function") {
    return;
  }
  if (title) {
    el.setAttribute("title", title);
  } else if (typeof el.removeAttribute === "function") {
    el.removeAttribute("title");
  }
}

export function isInteractiveDomElement(target: unknown): boolean {
  if (!target || typeof target !== "object") {
    return false;
  }
  const el = target as {
    tagName?: string;
    getAttribute?: (attr: string) => string | null;
    closest?: (selector: string) => unknown;
  };
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "BUTTON" || tag === "A" || tag === "SELECT") {
    return true;
  }
  const role = el.getAttribute?.("role")?.toLowerCase();
  if (
    role === "button" ||
    role === "link" ||
    role === "checkbox" ||
    role === "switch" ||
    role === "tab"
  ) {
    return true;
  }
  if (typeof el.closest === "function") {
    return Boolean(
      el.closest(
        'button,a,[role="button"],[role="link"],[role="checkbox"],[role="switch"],[role="tab"]',
      ),
    );
  }
  return false;
}

export function subscribeEvolutionCenterShortcuts(options: {
  disabled?: boolean;
  onNext: () => void;
  onPrev: () => void;
  onToggleSelect: () => void;
  onEdit: () => void;
  onAccept: () => void;
  onReject: () => void;
}): () => void {
  if (Platform.OS !== "web") {
    return () => {};
  }
  const win = (globalThis as { window?: MinimalWindow }).window;
  if (!win || typeof win.addEventListener !== "function") {
    return () => {};
  }

  const onKeyDown = (event: MinimalKeyboardOrMouseEvent) => {
    if (options.disabled || event.isComposing) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const doc = (globalThis as { document?: { activeElement?: unknown } }).document;
    if (isEditableEventTarget(event.target) || isEditableEventTarget(doc?.activeElement)) {
      return;
    }
    if (event.key === "j" || event.key === "ArrowDown") {
      event.preventDefault();
      options.onNext();
      return;
    }
    if (event.key === "k" || event.key === "ArrowUp") {
      event.preventDefault();
      options.onPrev();
      return;
    }
    if (event.key === " ") {
      if (isInteractiveDomElement(event.target) || isInteractiveDomElement(doc?.activeElement)) {
        return;
      }
      event.preventDefault();
      options.onToggleSelect();
      return;
    }
    if (event.key === "e") {
      event.preventDefault();
      options.onEdit();
      return;
    }
    if (event.key === "a") {
      event.preventDefault();
      options.onAccept();
      return;
    }
    if (event.key === "r") {
      event.preventDefault();
      options.onReject();
    }
  };

  win.addEventListener("keydown", onKeyDown, false);
  return () => {
    win.removeEventListener("keydown", onKeyDown, false);
  };
}
/**
 * Apply CSS custom properties onto a Web DOM element without using `filter: invert()`.
 * Safe no-op on native platforms and test stubs.
 */
export function applyCommandCenterCssVars(
  element: unknown,
  vars: Readonly<Record<string, string>>,
  isDark?: boolean,
): void {
  if (Platform.OS !== "web" || !element || typeof element !== "object") {
    return;
  }
  const el = element as {
    style?: { setProperty?: (name: string, value: string) => void };
    setAttribute?: (name: string, value: string) => void;
  };
  if (typeof isDark === "boolean" && typeof el.setAttribute === "function") {
    try {
      el.setAttribute("data-cc-theme", isDark ? "dark" : "light");
    } catch {
      // Ignore host stub failures
    }
  }
  if (!el.style || typeof el.style.setProperty !== "function") {
    return;
  }
  Object.entries(vars).forEach(([key, value]) => {
    try {
      el.style!.setProperty!(key, value);
    } catch {
      // Ignore unsupported property writes in lightweight DOM shims
    }
  });
}

/**
 * Subscribe to a single-key global Web shortcut (e.g. "n").
 * Strictly ignores IME composition (`isComposing` / `keyCode === 229`), modifier chords,
 * and editable inputs (`input`, `textarea`, `select`, `contentEditable`, `textbox`).
 */
export function subscribeWebKeyShortcut(
  key: string,
  handler: () => void,
  options?: { disabled?: boolean },
): () => void {
  if (Platform.OS !== "web") {
    return () => {};
  }
  const win = (globalThis as { window?: MinimalWindow }).window;
  if (!win || typeof win.addEventListener !== "function") {
    return () => {};
  }
  const expectedLower = key.toLowerCase();

  const onKeyDown = (event: MinimalKeyboardOrMouseEvent & { keyCode?: number }) => {
    if (options?.disabled) return;
    if (event.isComposing || event.keyCode === 229) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const pressed = typeof event.key === "string" ? event.key.toLowerCase() : "";
    if (pressed !== expectedLower) return;
    const doc = (globalThis as { document?: { activeElement?: unknown } }).document;
    if (isEditableEventTarget(event.target) || isEditableEventTarget(doc?.activeElement)) {
      return;
    }
    event.preventDefault();
    handler();
  };

  win.addEventListener("keydown", onKeyDown, false);
  return () => {
    win.removeEventListener("keydown", onKeyDown, false);
  };
}

export interface CommandCenterEcoSvgClusterSpec {
  readonly clusterKey: string;
  readonly cx: number;
  readonly cy: number;
  readonly rx: number;
  readonly ry: number;
  readonly stroke: string;
  readonly fill: string;
  readonly subClusters: readonly {
    readonly subKey: string;
    readonly cx: number;
    readonly cy: number;
    readonly rx: number;
    readonly ry: number;
    readonly stroke: string;
  }[];
}

export interface CommandCenterEcoSvgEdgeSpec {
  readonly edgeKey: string;
  readonly d: string;
  readonly stroke: string;
  readonly strokeWidth: number;
  readonly dashArray?: string;
  readonly opacity: number;
  readonly animated: boolean;
  readonly pulseDurationSec: number;
  readonly ariaLabel?: string;
  readonly onPress?: () => void;
  readonly onHoverIn?: () => void;
  readonly onHoverOut?: () => void;
}

export interface CommandCenterEcoSvgRingSpec {
  readonly ringKey: string;
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
  readonly trackColor: string;
  readonly arcs: readonly {
    readonly key: string;
    readonly stroke: string;
    readonly dashArray: string;
    readonly dashOffset: number;
  }[];
}

export interface CommandCenterEcoSvgSatelliteSpec {
  readonly nodeKey: string;
  readonly x: number;
  readonly y: number;
  readonly r: number;
  readonly fill: string;
  readonly stroke: string;
  readonly ariaLabel: string;
  readonly onPress?: () => void;
}

/**
 * Web-only SVG layer for the Command Center v3 Ecosystem (Galaxy) View.
 * Renders organic nebula ellipses, orbit rings, animated Bezier links (strictly gated by `motionEnabled`),
 * circular segmented workspace progress rings, and keyboard-accessible 4-quadrant satellite dots.
 * Zero `filter: invert()`, zero external CDN assets, returns `null` on native platforms.
 */
export function CommandCenterEcoSvgLayer({
  width,
  height,
  orbitCenterX,
  orbitCenterY,
  orbitRadius,
  ownerRadius = 42,
  orbitStroke,
  accentColor,
  clusters,
  edges,
  rings,
  satellites,
  motionEnabled,
  isDark,
}: {
  width: number;
  height: number;
  orbitCenterX: number;
  orbitCenterY: number;
  orbitRadius: number;
  ownerRadius?: number;
  orbitStroke: string;
  accentColor: string;
  clusters: readonly CommandCenterEcoSvgClusterSpec[];
  edges: readonly CommandCenterEcoSvgEdgeSpec[];
  rings: readonly CommandCenterEcoSvgRingSpec[];
  satellites: readonly CommandCenterEcoSvgSatelliteSpec[];
  motionEnabled: boolean;
  isDark: boolean;
}): React.ReactElement | null {
  if (Platform.OS !== "web") {
    return null;
  }
  const safeW = Math.max(1, width);
  const safeH = Math.max(1, height);
  const handleKeyActivate =
    (onPress?: () => void) => (ev: { key?: string; preventDefault?: () => void }) => {
      if (!onPress) return;
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault?.();
        onPress();
      }
    };
  return React.createElement(
    "svg",
    {
      width: safeW,
      height: safeH,
      viewBox: `0 0 ${safeW} ${safeH}`,
      "data-testid": "cc-eco-svg-layer",
      "data-motion": motionEnabled ? "on" : "off",
      style: {
        position: "absolute",
        top: 0,
        left: 0,
        width: "100%",
        height: "100%",
        pointerEvents: "none",
        overflow: "visible",
        zIndex: 1,
      },
    },
    React.createElement(
      "defs",
      null,
      React.createElement(
        "radialGradient",
        { id: "cc-eco-core-glow", cx: "50%", cy: "50%", r: "50%" },
        React.createElement("stop", {
          offset: "0%",
          stopColor: accentColor,
          stopOpacity: isDark ? 0.16 : 0.1,
        }),
        React.createElement("stop", {
          offset: "100%",
          stopColor: accentColor,
          stopOpacity: 0,
        }),
      ),
    ),
    // Subtle nebula glow behind the command orbit
    React.createElement("circle", {
      cx: orbitCenterX,
      cy: orbitCenterY,
      r: orbitRadius + 82,
      fill: "url(#cc-eco-core-glow)",
    }),
    // Organic nebula cluster bubbles (zero sharp rectangular boxes)
    ...clusters.flatMap((c) => [
      React.createElement("ellipse", {
        key: `cluster:${c.clusterKey}`,
        cx: c.cx,
        cy: c.cy,
        rx: c.rx,
        ry: c.ry,
        fill: c.fill,
        stroke: c.stroke,
        strokeWidth: 1.4,
        strokeDasharray: "6 5",
      }),
      ...c.subClusters.map((sc) =>
        React.createElement("ellipse", {
          key: `sub:${sc.subKey}`,
          cx: sc.cx,
          cy: sc.cy,
          rx: sc.rx,
          ry: sc.ry,
          fill: "none",
          stroke: sc.stroke,
          strokeWidth: 1,
          strokeDasharray: "3 4",
          opacity: 0.72,
        }),
      ),
    ]),
    // Command orbit rings
    React.createElement("circle", {
      cx: orbitCenterX,
      cy: orbitCenterY,
      r: orbitRadius,
      fill: "none",
      stroke: orbitStroke,
      strokeWidth: 1.25,
      strokeDasharray: "4 4",
    }),
    React.createElement("circle", {
      cx: orbitCenterX,
      cy: orbitCenterY,
      r: Math.max(ownerRadius + 18, Math.round(orbitRadius * 0.58)),
      fill: "none",
      stroke: orbitStroke,
      strokeWidth: 1,
      opacity: 0.55,
    }),
    // Curved galaxy links + optional flowing light dot (only when motionEnabled === true)
    ...edges.flatMap((e) => {
      const items: React.ReactElement[] = [];
      if (e.onPress) {
        items.push(
          React.createElement("path", {
            key: `ehit:${e.edgeKey}`,
            d: e.d,
            fill: "none",
            stroke: "transparent",
            strokeWidth: 14,
            tabIndex: 0,
            role: "button",
            "aria-label": e.ariaLabel ?? e.edgeKey,
            style: { pointerEvents: "stroke", cursor: "pointer" },
            onClick: e.onPress,
            onKeyDown: handleKeyActivate(e.onPress),
            onMouseEnter: e.onHoverIn,
            onMouseLeave: e.onHoverOut,
          }),
        );
      }
      items.push(
        React.createElement("path", {
          key: `epath:${e.edgeKey}`,
          d: e.d,
          fill: "none",
          stroke: e.stroke,
          strokeWidth: e.strokeWidth,
          strokeLinecap: "round",
          opacity: e.opacity,
          ...(e.dashArray ? { strokeDasharray: e.dashArray } : {}),
        }),
      );
      if (motionEnabled && e.animated) {
        items.push(
          React.createElement(
            "circle",
            {
              key: `epulse:${e.edgeKey}:${e.d}`,
              r: 2.8,
              fill: e.stroke,
              opacity: 0.92,
              "data-testid": "cc-eco-flow-dot",
            },
            React.createElement("animateMotion", {
              key: `amotion:${e.edgeKey}:${e.d}`,
              dur: `${e.pulseDurationSec}s`,
              repeatCount: "indefinite",
              path: e.d,
            }),
          ),
        );
      }
      return items;
    }),
    // Circular segmented progress rings around each workspace node
    ...rings.flatMap((ring) => [
      React.createElement("circle", {
        key: `rtrack:${ring.ringKey}`,
        cx: ring.cx,
        cy: ring.cy,
        r: ring.r,
        fill: "none",
        stroke: ring.trackColor,
        strokeWidth: 4.5,
      }),
      ...ring.arcs.map((arc) =>
        React.createElement("circle", {
          key: `rarc:${ring.ringKey}:${arc.key}`,
          cx: ring.cx,
          cy: ring.cy,
          r: ring.r,
          fill: "none",
          stroke: arc.stroke,
          strokeWidth: 4.5,
          strokeLinecap: "round",
          strokeDasharray: arc.dashArray,
          strokeDashoffset: arc.dashOffset,
          transform: `rotate(-90 ${ring.cx} ${ring.cy})`,
          "data-testid": `cc-eco-ring-arc-${arc.key}`,
        }),
      ),
    ]),
    // 4-quadrant satellite agent dots (keyboard reachable with ARIA labels)
    ...satellites.map((sat) =>
      React.createElement("circle", {
        key: `sat:${sat.nodeKey}`,
        cx: sat.x,
        cy: sat.y,
        r: sat.r,
        fill: sat.fill,
        stroke: sat.stroke,
        strokeWidth: 1.5,
        tabIndex: 0,
        role: "button",
        "aria-label": sat.ariaLabel,
        "data-testid": `cc-eco-sat-${sat.nodeKey}`,
        style: { pointerEvents: "auto", cursor: sat.onPress ? "pointer" : "default" },
        onClick: sat.onPress,
        onKeyDown: handleKeyActivate(sat.onPress),
      }),
    ),
  );
}

export interface CommandCenterFlowSvgEdgeSpec {
  readonly edgeKey: string;
  readonly d: string;
  readonly stroke: string;
  readonly strokeWidth: number;
  readonly dashed?: boolean;
  readonly opacity?: number;
}

/**
 * Web-only SVG orthogonal connector rail for the Hierarchy / Flow Matrix View.
 */
export function CommandCenterFlowOrthogonalSvg({
  width,
  height,
  edges,
}: {
  width: number;
  height: number;
  edges: readonly CommandCenterFlowSvgEdgeSpec[];
}): React.ReactElement | null {
  if (Platform.OS !== "web" || edges.length === 0) {
    return null;
  }
  const safeW = Math.max(1, width);
  const safeH = Math.max(1, height);
  return React.createElement(
    "svg",
    {
      width: safeW,
      height: safeH,
      viewBox: `0 0 ${safeW} ${safeH}`,
      "data-testid": "cc-flow-orthogonal-svg",
      style: {
        width: safeW,
        height: safeH,
        pointerEvents: "none",
        overflow: "visible",
      },
    },
    ...edges.map((e) =>
      React.createElement("path", {
        key: e.edgeKey,
        d: e.d,
        fill: "none",
        stroke: e.stroke,
        strokeWidth: e.strokeWidth,
        strokeLinejoin: "round",
        strokeLinecap: "round",
        opacity: e.opacity ?? 0.72,
        ...(e.dashed ? { strokeDasharray: "4 3" } : {}),
      }),
    ),
  );
}
