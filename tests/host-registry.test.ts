import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import React, { act } from "react";
import TestRenderer from "react-test-renderer";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contributeServer from "../index.server.js";
import {
  DEFAULT_DEVICE_SOUND_PREFERENCES,
  DEFAULT_SIDEBAR_CUSTOM_FIELDS,
  DEFAULT_SIDEBAR_FIELD_PLACEMENTS,
  DEFAULT_TEAM_COLLAB_SETTINGS,
  teamCollabMemberUpsertRpc,
  teamCollabSidebarSnapshotRpc,
  teamCollabUsageQueryRpc,
  type SavedSidebarView,
  type SidebarDevicePreferences,
  type TeamCollabAuditQueryOutput,
  type TeamCollabSettings,
  type TeamCollabSidebarSnapshotOutput,
  type TeamCollabTriageSnapshotOutput,
  type TeamCollabUsageExportOutput,
  type TeamCollabUsageQueryOutput,
} from "../shared/contracts.js";
import {
  exportFederatedAuditEvents,
  exportFederatedUsageLedger,
  fetchFederatedAuditEvents,
  fetchFederatedTriageSnapshot,
  fetchFederatedUsageLedger,
  formatFederatedUsageExport,
  isUnsupportedRpcError,
} from "../client/federated-observability.js";
import {
  cacheBotName,
  callHostHandoffAnnotate,
  callHostHandoffClaim,
  callHostHandoffCreate,
  callHostHandoffDetail,
  callHostHandoffResolveAnnotation,
  clearCachedBotNames,
  getCachedBotName,
  getTeamCollabHostEntry,
  getTeamCollabHosts,
  isHandoffRpcUnsupportedError,
  notifyTeamBotsChanged,
  openHostBotGraph,
  openHostBotTasks,
  openHostBotWorkbench,
  openHostHandoffPanel,
  placeTeamCollabSidebar,
  refreshHostSnapshot,
  registerTeamCollabHost,
  resetTeamCollabHostRegistry,
  subscribeTeamBotsChanged,
  subscribeTeamCollabHosts,
  TEAM_COLLAB_SIDEBAR_FEATURE_VERSION,
} from "../client/host-registry.js";
import {
  resetRemoteWorkspacesForTests,
  usePeriodicHostSnapshotRefresh,
} from "../client/remote-workspaces.js";
import { notifyRosterUpdated } from "../client/workspace-store.js";
import { createWorkspaceHistory } from "../client/sidebar-history.js";
import {
  bindSidebarDeviceSettingsBridge,
  DEFAULT_MEMBER_STORAGE_KEY,
  DEVICE_READER_ID_STORAGE_KEY,
  flushSidebarPreferencesWritesForTests,
  getDefaultMemberId,
  getDeviceReaderId,
  getSidebarPreferences,
  readLocalHostIds,
  reorderPinnedWorkspaces,
  reorderSectionWorkspaces,
  reorderSidebarSections,
  resetSidebarSectionOrder,
  resetDeviceReaderIdForTests,
  resetSidebarPreferencesForTests,
  setDefaultMemberId,
  setSidebarDeviceSettingsHookForTests,
  SIDEBAR_PREFS_STORAGE_KEY,
  toggleCollapsedGroup,
  togglePinnedWorkspace,
  updateBotWorkbenchShowHiddenBots,
  updateSidebarPreferences,
  useDefaultMemberId,
  useSidebarPreferenceSelector,
  useSidebarPreferences,
  useSoundPreferences,
} from "../client/web.js";

function makeSnapshot(hostId: string): TeamCollabSidebarSnapshotOutput {
  return {
    hostId,
    members: [{ id: "alice", name: "Alice", email: "alice@team.local", enabled: true }],
    policies: {
      enforceWorktreeOnCreate: true,
      blockUnclaimedGitCommitPush: true,
      allowSharedLocalCheckoutCommit: false,
      retentionDays: DEFAULT_TEAM_COLLAB_SETTINGS.retentionDays,
    },
    memberToday: [{ ownerId: "alice", turnsToday: 2, costTodayUsd: 0.45 }],
    workspaceUsage: [],
    workspaceGuards: [],
  };
}

function createFakeLocalStorage() {
  const store = new Map<string, string>();
  return {
    store,
    storage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    },
  };
}

describe("multi-host coordinator, sidebar placement election, history stack & web preferences", () => {
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

  beforeEach(() => {
    vi.useFakeTimers();
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
  });

  afterEach(() => {
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
    if (originalLocalStorage) {
      Object.defineProperty(globalThis, "localStorage", originalLocalStorage);
    } else {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
    vi.useRealTimers();
  });

  it("registers multiple hosts on globalThis.__teamCollabHostRegistry.v1, refreshes snapshots, and routes cross-host assignWorkspace calls", async () => {
    const assignCalls: Array<{ host: string; workspaceId: string; memberId: string | null }> = [];

    const regLocal = registerTeamCollabHost({
      hostId: null,
      assignWorkspace: async (workspaceId, memberId) => {
        assignCalls.push({ host: "srv_local", workspaceId, memberId });
        return { workspaceId, owner: null, gitConfigured: true, isWorktree: true };
      },
      fetchSnapshot: async () => makeSnapshot("srv_local"),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const regRemote = registerTeamCollabHost({
      hostId: "srv_gpu",
      assignWorkspace: async (workspaceId, memberId) => {
        assignCalls.push({ host: "srv_gpu", workspaceId, memberId });
        return {
          workspaceId,
          owner: {
            id: "alice",
            name: "Alice",
            email: "alice@team.local",
            kind: "member",
            assignedAt: "2026-11-27T10:00:00.000Z",
          },
          gitConfigured: true,
          isWorktree: true,
        };
      },
      fetchSnapshot: async () => makeSnapshot("srv_gpu"),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    // Verify globalThis.__teamCollabHostRegistry.v1 exists
    const globalBag = (globalThis as { __teamCollabHostRegistry?: { v1?: { version: number } } })
      .__teamCollabHostRegistry;
    expect(globalBag?.v1?.version).toBe(1);

    // Async hostId resolution via setHostId + refreshHostSnapshot
    expect(getTeamCollabHostEntry("srv_local")).toBeNull();
    regLocal.setHostId("srv_local");
    expect(getTeamCollabHostEntry("srv_local")?.hostId).toBe("srv_local");

    const refreshed = await refreshHostSnapshot("srv_local");
    expect(refreshed?.hostId).toBe("srv_local");
    expect(getTeamCollabHostEntry("srv_local")?.latestSnapshot?.memberToday[0].costTodayUsd).toBe(
      0.45,
    );

    // Cross-host assignWorkspace routing
    const gpuEntry = getTeamCollabHostEntry("srv_gpu");
    expect(gpuEntry).not.toBeNull();
    const res = await gpuEntry!.assignWorkspace("ws_remote_9", "alice");
    expect(res.owner?.id).toBe("alice");
    expect(assignCalls).toEqual([
      { host: "srv_gpu", workspaceId: "ws_remote_9", memberId: "alice" },
    ]);

    expect(getTeamCollabHosts()).toHaveLength(2);
    regRemote.dispose();
    expect(getTeamCollabHostEntry("srv_gpu")).toBeNull();
    expect(getTeamCollabHosts()).toHaveLength(1);
    regLocal.dispose();
  });

  it("elects the local host immediately when present and transfers sidebar ownership cleanly on unmount", () => {
    let activeSidebars = 0;
    const events: string[] = [];

    let localHostId: string | null = null;
    const localListeners = new Set<() => void>();

    const cleanupRemote = placeTeamCollabSidebar({
      getHostId: () => "srv_alpha_remote",
      subscribeHost: () => () => {},
      localHosts: new Set(["srv_z_local"]),
      addSidebar: () => {
        activeSidebars += 1;
        events.push("mount:remote");
        return () => {
          activeSidebars -= 1;
          events.push("unmount:remote");
        };
      },
    });

    // Remote waits for up to default 2000ms window for a local host
    expect(activeSidebars).toBe(0);

    const cleanupLocal = placeTeamCollabSidebar({
      getHostId: () => localHostId,
      subscribeHost: (cb) => {
        localListeners.add(cb);
        return () => localListeners.delete(cb);
      },
      localHosts: new Set(["srv_z_local"]),
      addSidebar: () => {
        activeSidebars += 1;
        events.push("mount:local");
        return () => {
          activeSidebars -= 1;
          events.push("unmount:local");
        };
      },
    });

    // Local resolves its hostId at 300ms (before 2000ms timeout) -> wins immediately!
    vi.advanceTimersByTime(300);
    localHostId = "srv_z_local";
    for (const cb of localListeners) cb();

    expect(activeSidebars).toBe(1);
    expect(events).toEqual(["mount:local"]);

    // Advancing past waitMs does NOT mount a second sidebar
    vi.advanceTimersByTime(2500);
    expect(activeSidebars).toBe(1);
    expect(events).toEqual(["mount:local"]);

    // Unmounting local transfers ownership immediately to srv_alpha_remote
    cleanupLocal();
    expect(activeSidebars).toBe(1);
    expect(events).toEqual(["mount:local", "unmount:local", "mount:remote"]);

    cleanupRemote();
    expect(activeSidebars).toBe(0);
    expect(events).toEqual(["mount:local", "unmount:local", "mount:remote", "unmount:remote"]);
  });

  it("falls back to lexicographically first non-null remote host after default 2000ms wait window when no local host exists", () => {
    const mounted: string[] = [];

    const cleanupZ = placeTeamCollabSidebar({
      getHostId: () => "srv_z_remote",
      subscribeHost: () => () => {},
      localHosts: new Set(["srv_local_absent"]),
      addSidebar: () => {
        mounted.push("srv_z_remote");
        return () => {
          const idx = mounted.indexOf("srv_z_remote");
          if (idx >= 0) mounted.splice(idx, 1);
        };
      },
    });

    const cleanupB = placeTeamCollabSidebar({
      getHostId: () => "srv_b_remote",
      subscribeHost: () => () => {},
      localHosts: new Set(["srv_local_absent"]),
      addSidebar: () => {
        mounted.push("srv_b_remote");
        return () => {
          const idx = mounted.indexOf("srv_b_remote");
          if (idx >= 0) mounted.splice(idx, 1);
        };
      },
    });

    const cleanupNull = placeTeamCollabSidebar({
      getHostId: () => null,
      subscribeHost: () => () => {},
      localHosts: new Set(["srv_local_absent"]),
      addSidebar: () => {
        mounted.push("null_host");
        return () => {};
      },
    });

    vi.advanceTimersByTime(1999);
    expect(mounted).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(mounted).toEqual(["srv_b_remote"]);

    // Unmounting srv_b_remote transfers ownership to srv_z_remote (ignoring null hostId)
    cleanupB();
    expect(mounted).toEqual(["srv_z_remote"]);

    cleanupZ();
    cleanupNull();
    expect(mounted).toEqual([]);
  });

  it("evaluates functional localHosts dynamically on each election when @paseo:daemon-registry populates after registration", () => {
    const { store, storage } = createFakeLocalStorage();
    Object.defineProperty(globalThis, "localStorage", {
      value: storage,
      configurable: true,
    });

    const mounted: string[] = [];
    let localHostId: string | null = null;
    const localListeners = new Set<() => void>();

    // At registration time (t = 0ms), @paseo:daemon-registry is not yet written
    expect(readLocalHostIds().size).toBe(0);

    const cleanupRemote = placeTeamCollabSidebar({
      getHostId: () => "srv_alpha_remote",
      subscribeHost: () => () => {},
      localHosts: () => readLocalHostIds(),
      addSidebar: () => {
        mounted.push("srv_alpha_remote");
        return () => {
          const idx = mounted.indexOf("srv_alpha_remote");
          if (idx >= 0) mounted.splice(idx, 1);
        };
      },
    });

    const cleanupLocal = placeTeamCollabSidebar({
      getHostId: () => localHostId,
      subscribeHost: (cb) => {
        localListeners.add(cb);
        return () => localListeners.delete(cb);
      },
      localHosts: () => readLocalHostIds(),
      addSidebar: () => {
        mounted.push("srv_z_local");
        return () => {
          const idx = mounted.indexOf("srv_z_local");
          if (idx >= 0) mounted.splice(idx, 1);
        };
      },
    });

    expect(mounted).toEqual([]);

    // Daemon registry populates at t = 400ms, before local hostId finishes resolving
    vi.advanceTimersByTime(400);
    store.set(
      "@paseo:daemon-registry",
      JSON.stringify([
        {
          serverId: "srv_z_local",
          connections: [{ id: "c1", type: "directTcp", endpoint: "127.0.0.1:6767" }],
        },
      ]),
    );

    // Local hostId resolves at t = 500ms -> dynamic localHosts() recognizes srv_z_local immediately
    vi.advanceTimersByTime(100);
    localHostId = "srv_z_local";
    for (const cb of localListeners) cb();

    expect(mounted).toEqual(["srv_z_local"]);

    // Advancing past the 2000ms window keeps srv_z_local as sole winner over srv_alpha_remote
    vi.advanceTimersByTime(2000);
    expect(mounted).toEqual(["srv_z_local"]);

    cleanupLocal();
    expect(mounted).toEqual(["srv_alpha_remote"]);
    cleanupRemote();
    expect(mounted).toEqual([]);
  });

  it("elects a higher featureVersion host over legacy local and smaller remote hosts", () => {
    const mounted: string[] = [];
    const localSet = new Set(["srv_a_local"]);

    const makeAdder = (label: string) => () => {
      mounted.push(`mount:${label}`);
      return () => {
        mounted.push(`unmount:${label}`);
      };
    };

    const cleanupLocalLegacy = placeTeamCollabSidebar({
      getHostId: () => "srv_a_local",
      subscribeHost: () => () => {},
      localHosts: localSet,
      addSidebar: makeAdder("local_v0"),
    });
    const cleanupRemoteLegacy = placeTeamCollabSidebar({
      getHostId: () => "srv_b_remote",
      subscribeHost: () => () => {},
      localHosts: localSet,
      addSidebar: makeAdder("remote_v0"),
    });
    const cleanupRemoteV2 = placeTeamCollabSidebar({
      getHostId: () => "srv_z_remote",
      subscribeHost: () => () => {},
      localHosts: localSet,
      featureVersion: TEAM_COLLAB_SIDEBAR_FEATURE_VERSION,
      addSidebar: makeAdder("remote_v2"),
    });

    expect(mounted).toEqual(["mount:local_v0", "unmount:local_v0", "mount:remote_v2"]);
    cleanupRemoteV2();
    expect(mounted).toEqual([
      "mount:local_v0",
      "unmount:local_v0",
      "mount:remote_v2",
      "unmount:remote_v2",
      "mount:local_v0",
    ]);

    cleanupRemoteLegacy();
    cleanupLocalLegacy();
  });

  it("reclaims sidebar ownership in a microtask when evicted by a legacy bundle reconciler", async () => {
    let activeSidebars = 0;
    const events: string[] = [];
    const localSet = new Set(["srv_a_local"]);

    const makeAdder = (label: string) => () => {
      activeSidebars += 1;
      events.push(`mount:${label}`);
      return () => {
        activeSidebars -= 1;
        events.push(`unmount:${label}`);
      };
    };

    const cleanupLocalLegacy = placeTeamCollabSidebar({
      getHostId: () => "srv_a_local",
      subscribeHost: () => () => {},
      localHosts: localSet,
      addSidebar: makeAdder("legacy"),
    });
    const cleanupRemoteV2 = placeTeamCollabSidebar({
      getHostId: () => "srv_x_remote",
      subscribeHost: () => () => {},
      localHosts: localSet,
      featureVersion: TEAM_COLLAB_SIDEBAR_FEATURE_VERSION,
      addSidebar: makeAdder("v2"),
    });

    expect(activeSidebars).toBe(1);
    expect(events).toEqual(["mount:legacy", "unmount:legacy", "mount:v2"]);

    // Simulate a legacy bundle reconciler running in globalThis and evicting v2 in favor of legacy
    const registryRoot = globalThis as {
      __teamCollabHostRegistry?: {
        v1?: {
          placements: Map<
            number,
            {
              featureVersion?: number;
              addSidebar: () => (() => void) | void;
              removeSidebar: (() => void) | null;
            }
          >;
        };
      };
    };
    const participants = Array.from(
      registryRoot.__teamCollabHostRegistry?.v1?.placements.values() ?? [],
    );
    const legacyParticipant = participants.find((p) => (p.featureVersion ?? 0) === 0);
    const v2Participant = participants.find(
      (p) => (p.featureVersion ?? 0) === TEAM_COLLAB_SIDEBAR_FEATURE_VERSION,
    );
    expect(legacyParticipant).toBeDefined();
    expect(v2Participant?.removeSidebar).toBeTruthy();

    const evictV2 = v2Participant!.removeSidebar!;
    v2Participant!.removeSidebar = null;
    evictV2();
    const legacyCleanup = legacyParticipant!.addSidebar();
    legacyParticipant!.removeSidebar =
      typeof legacyCleanup === "function" ? legacyCleanup : () => {};

    // Microtask reclaim puts v2 back in charge cleanly without looping
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(100);

    expect(activeSidebars).toBe(1);
    expect(events).toEqual([
      "mount:legacy",
      "unmount:legacy",
      "mount:v2",
      "unmount:v2",
      "mount:legacy",
      "unmount:legacy",
      "mount:v2",
    ]);

    cleanupRemoteV2();
    cleanupLocalLegacy();
    expect(activeSidebars).toBe(0);
  });

  it("routes notifyTeamBotsChanged and subscribeTeamBotsChanged via globalThis registry", () => {
    let count = 0;
    const unsub = subscribeTeamBotsChanged(() => {
      count += 1;
    });

    const registryRoot = globalThis as {
      __teamCollabHostRegistry?: {
        v1?: {
          botChangeListeners?: Set<() => void>;
        };
      };
    };
    expect(registryRoot.__teamCollabHostRegistry?.v1?.botChangeListeners?.size).toBe(1);

    notifyTeamBotsChanged();
    expect(count).toBe(1);

    // Simulating another host bundle reading directly from globalThis triggers the same subscriber
    for (const listener of registryRoot.__teamCollabHostRegistry!.v1!.botChangeListeners!) {
      listener();
    }
    expect(count).toBe(2);

    unsub();
    notifyTeamBotsChanged();
    expect(count).toBe(2);

    subscribeTeamBotsChanged(() => {
      count += 1;
    });
    resetTeamCollabHostRegistry();
    notifyTeamBotsChanged();
    expect(count).toBe(2);
  });

  it("navigates workspace history back and forward, skips archived workspaces, and enforces maxEntries = 50", () => {
    const history = createWorkspaceHistory(50);
    const activeSet = new Set(["k1", "k2", "k3", "k4"]);
    const isAvailable = (key: string) => activeSet.has(key);

    expect(history.canGoBack(isAvailable)).toBe(false);
    expect(history.canGoForward(isAvailable)).toBe(false);

    history.visit("k1");
    history.visit("k2");
    history.visit("k2"); // consecutive duplicate ignored
    history.visit("k3");
    history.visit("k4");

    // Archive k3 -> back from k4 skips k3 and lands on k2!
    activeSet.delete("k3");
    expect(history.peekBack(isAvailable)).toBe("k2");
    expect(history.canGoBack(isAvailable)).toBe(true);
    expect(history.back(isAvailable)).toBe("k2");

    // Forward from k2 skips archived k3 and lands back on k4!
    expect(history.peekForward(isAvailable)).toBe("k4");
    expect(history.canGoForward(isAvailable)).toBe(true);
    expect(history.forward(isAvailable)).toBe("k4");

    // Back to k2, then visit k1 -> truncates forward stack
    expect(history.back(isAvailable)).toBe("k2");
    history.visit("k1");
    expect(history.canGoForward(isAvailable)).toBe(false);

    // Enforce maxEntries = 50 capacity cap
    for (let i = 0; i < 60; i += 1) {
      history.visit(`cap_${i}`);
    }
    expect(history.getSnapshot().entries).toHaveLength(50);
    expect(history.getSnapshot().entries[0]).toBe("cap_10");
    expect(history.getSnapshot().current).toBe("cap_59");
  });

  it("persists sidebar preferences, recovers from corrupted JSON, and detects localhost host IDs safely", () => {
    const { store, storage } = createFakeLocalStorage();
    Object.defineProperty(globalThis, "localStorage", {
      value: storage,
      configurable: true,
    });

    // Corrupted JSON falls back cleanly to defaults
    store.set(SIDEBAR_PREFS_STORAGE_KEY, "{broken-json");
    resetSidebarPreferencesForTests();
    expect(getSidebarPreferences()).toEqual({
      defaultMemberId: null,
      groupBy: "owner",
      sortBy: "recent",
      sortDirection: "asc",
      pinnedKeys: [],
      pinnedOrder: [],
      manualOrder: false,
      workspaceOrder: {},
      sectionOrder: {},
      collapsedGroups: [],
      titleLines: 1,
      stickyHeaders: true,
      collapsedByDefault: false,
      openTopWorkspaceOn: "off",
      useBracketHistoryShortcuts: false,
      densityMode: "standard",
      densityModeUserSet: false,
      customFields: { ...DEFAULT_SIDEBAR_CUSTOM_FIELDS },
      textSize: "standard",
      rowHeight: "standard",
      indentation: "standard",
      fieldPlacements: { ...DEFAULT_SIDEBAR_FIELD_PLACEMENTS },
      labelLimit: "2",
      sectionRowLimit: 6,
      sectionAgeLimitDays: 0,
      soundPrefs: {
        ...DEFAULT_DEVICE_SOUND_PREFERENCES,
        customScope: {
          ...DEFAULT_DEVICE_SOUND_PREFERENCES.customScope,
          ownerIds: [...DEFAULT_DEVICE_SOUND_PREFERENCES.customScope.ownerIds],
        },
      },
      botDockCollapsed: false,
      botDockDismissed: false,
      botDockScopeFilter: "all",
      botWorkbenchInspectorOpen: false,
      botWorkbenchUi: {
        lastThreadByBot: {},
        draftByThread: {},
        inspectorTabByBot: {},
        splitWidth: 1200,
        showHiddenBots: false,
      },
      pinnedBotKeys: [],
      botOrder: [],
      botDockUpdatedAt: null,
      workspaceOrderUpdatedAt: null,
      primaryBotKey: null,
      primaryBotUpdatedAt: null,
      syncedPrefsMemberId: null,
      offlineMemberPrefsStash: {},
      botGraphShowHistory30d: false,
      botGraphLastRootTaskIdsByHost: {},
      showTasksHeaderButton: false,
      languageOverride: "auto",
    });

    updateSidebarPreferences({
      groupBy: "project",
      titleLines: 2,
      densityMode: "compact",
      densityModeUserSet: true,
      openTopWorkspaceOn: "single",
      collapsedByDefault: true,
    });
    togglePinnedWorkspace('["srv_local","ws_1"]');
    togglePinnedWorkspace('["srv_local","ws_2"]');
    toggleCollapsedGroup("owner:bot");

    expect(getSidebarPreferences()).toMatchObject({
      groupBy: "project",
      titleLines: 2,
      densityMode: "compact",
      densityModeUserSet: true,
      openTopWorkspaceOn: "single",
      collapsedByDefault: true,
      pinnedKeys: ['["srv_local","ws_1"]', '["srv_local","ws_2"]'],
      pinnedOrder: ['["srv_local","ws_1"]', '["srv_local","ws_2"]'],
      collapsedGroups: ["owner:bot"],
    });

    reorderPinnedWorkspaces({
      allPinnedKeys: ['["srv_local","ws_1"]', '["srv_local","ws_2"]'],
      visibleKeys: ['["srv_local","ws_1"]', '["srv_local","ws_2"]'],
      fromKey: '["srv_local","ws_2"]',
      toKey: '["srv_local","ws_1"]',
      position: "before",
    });
    expect(getSidebarPreferences().pinnedOrder).toEqual([
      '["srv_local","ws_2"]',
      '["srv_local","ws_1"]',
    ]);

    reorderSectionWorkspaces({
      sectionId: "project:alpha",
      allSectionKeys: ['["srv_local","ws_8"]', '["srv_local","ws_9"]'],
      visibleKeys: ['["srv_local","ws_8"]', '["srv_local","ws_9"]'],
      fromKey: '["srv_local","ws_9"]',
      toKey: '["srv_local","ws_8"]',
      position: "before",
    });
    expect(getSidebarPreferences().workspaceOrder["project:alpha"]).toEqual([
      '["srv_local","ws_9"]',
      '["srv_local","ws_8"]',
    ]);

    reorderSidebarSections({
      groupBy: "status",
      allSectionIds: ["status:running", "status:error", "status:idle"],
      fromId: "status:idle",
      toId: "status:running",
      position: "before",
    });
    expect(getSidebarPreferences().sectionOrder.status).toEqual([
      "status:idle",
      "status:running",
      "status:error",
    ]);
    resetSidebarSectionOrder("status");
    expect(getSidebarPreferences().sectionOrder.status).toBeUndefined();

    togglePinnedWorkspace('["srv_local","ws_1"]');
    togglePinnedWorkspace('["srv_local","ws_2"]');
    expect(getSidebarPreferences().pinnedKeys).toEqual([]);
    expect(getSidebarPreferences().pinnedOrder).toEqual([]);

    // Invalid persisted values fall back cleanly on normalize
    store.set(
      SIDEBAR_PREFS_STORAGE_KEY,
      JSON.stringify({
        openTopWorkspaceOn: "double",
        collapsedByDefault: "invalid",
        collapsedGroups: ["project:paseo"],
      }),
    );
    resetSidebarPreferencesForTests();
    expect(getSidebarPreferences()).toMatchObject({
      openTopWorkspaceOn: "off",
      collapsedByDefault: false,
      collapsedGroups: ["project:paseo"],
    });

    // Detect local host IDs from @paseo:daemon-registry
    store.set(
      "@paseo:daemon-registry",
      JSON.stringify([
        {
          serverId: "srv_mac_local",
          connections: [{ id: "c1", type: "directTcp", endpoint: "127.0.0.1:6767" }],
        },
        {
          serverId: "srv_unix_sock",
          connections: [{ id: "c2", type: "directSocket", path: "/tmp/paseo.sock" }],
        },
        {
          serverId: "srv_remote_box",
          connections: [{ id: "c3", type: "remoteSsh", host: "dev.internal" }],
        },
      ]),
    );
    const localIds = readLocalHostIds();
    expect(Array.from(localIds).sort()).toEqual(["srv_mac_local", "srv_unix_sock"]);

    // Malformed @paseo:daemon-registry returns empty Set without throwing
    store.set("@paseo:daemon-registry", "not-valid-json");
    expect(readLocalHostIds().size).toBe(0);
  });

  it("preserves labelColors and savedViews across partial mergePartialSnapshot refreshes and updates savedViews via saveSavedViews", async () => {
    const initialViews: SavedSidebarView[] = [
      {
        id: "v_open_m4",
        name: "m4 Open PRs",
        query: "",
        facets: {
          statuses: [],
          hostIds: ["srv_m4"],
          projectKeys: [],
          labels: [],
          prStates: ["open"],
          botIds: [],
        },
        updatedAt: "2026-11-28T10:00:00.000Z",
      },
    ];

    let callIndex = 0;
    const reg = registerTeamCollabHost({
      hostId: "srv_m4",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async (workspaceIds) => {
        callIndex += 1;
        if (!workspaceIds || callIndex === 1) {
          return {
            ...makeSnapshot("srv_m4"),
            workspaceGuards: [
              {
                workspaceId: "ws_1",
                isWorktree: true,
                isSharedMainCheckout: false,
                commitPushBlocked: false,
                blockReason: "none",
              },
            ],
            labelColors: [{ name: "WT", color: "emerald" }],
            savedViews: initialViews,
            workspaceInteractions: [
              { workspaceId: "ws_1", lastPermissionAt: "2026-11-28T09:00:00.000Z" },
            ],
          };
        }
        // Partial snapshot omitting labelColors and savedViews
        return {
          ...makeSnapshot("srv_m4"),
          workspaceGuards: [
            {
              workspaceId: "ws_2",
              isWorktree: true,
              isSharedMainCheckout: false,
              commitPushBlocked: false,
              blockReason: "none",
            },
          ],
          workspaceInteractions: [
            { workspaceId: "ws_2", lastPermissionAt: "2026-11-28T10:30:00.000Z" },
          ],
        };
      },
      saveSavedViews: async (views) => ({
        savedViews: [...views],
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    await refreshHostSnapshot("srv_m4");
    expect(getTeamCollabHostEntry("srv_m4")?.latestSnapshot?.labelColors).toEqual([
      { name: "WT", color: "emerald" },
    ]);
    expect(getTeamCollabHostEntry("srv_m4")?.latestSnapshot?.savedViews).toEqual(initialViews);

    await refreshHostSnapshot("srv_m4", ["ws_2"]);
    const afterPartial = getTeamCollabHostEntry("srv_m4")?.latestSnapshot;
    expect(afterPartial?.workspaceGuards.map((g) => g.workspaceId).sort()).toEqual([
      "ws_1",
      "ws_2",
    ]);
    expect(afterPartial?.workspaceInteractions).toEqual([
      { workspaceId: "ws_1", lastPermissionAt: "2026-11-28T09:00:00.000Z" },
      { workspaceId: "ws_2", lastPermissionAt: "2026-11-28T10:30:00.000Z" },
    ]);
    expect(afterPartial?.labelColors).toEqual([{ name: "WT", color: "emerald" }]);
    expect(afterPartial?.savedViews).toEqual(initialViews);

    const updatedViews: SavedSidebarView[] = [
      ...initialViews,
      {
        id: "v_urgent",
        name: "Urgent",
        query: "",
        facets: {
          statuses: ["attention"],
          hostIds: [],
          projectKeys: [],
          labels: ["=urgent"],
          prStates: [],
          botIds: [],
        },
        updatedAt: "2026-11-28T11:00:00.000Z",
      },
    ];
    await getTeamCollabHostEntry("srv_m4")?.saveSavedViews?.(updatedViews);
    expect(getTeamCollabHostEntry("srv_m4")?.latestSnapshot?.savedViews).toHaveLength(2);

    reg.dispose();
  });

  it("migrates legacy Web localStorage only when device settings revision is missing and serializes back-to-back CAS writes without conflict", async () => {
    const { store, storage } = createFakeLocalStorage();
    Object.defineProperty(globalThis, "localStorage", {
      value: storage,
      configurable: true,
    });

    store.set(
      SIDEBAR_PREFS_STORAGE_KEY,
      JSON.stringify({
        groupBy: "pr",
        sortBy: "newest",
        titleLines: 3,
        stickyHeaders: false,
        densityMode: "compact",
      }),
    );

    let casRevision = "missing";
    let casValues: SidebarDevicePreferences = {
      ...getSidebarPreferences(),
    };
    const casWriteLog: Array<{ expectedRevision: string; ok: boolean }> = [];

    const mockCasBridge = {
      getSnapshot: () => ({
        status: "ready" as const,
        revision: casRevision,
        values: casValues,
      }),
      save: async (values: SidebarDevicePreferences, expectedRevision: string) => {
        if (expectedRevision !== casRevision) {
          casWriteLog.push({ expectedRevision, ok: false });
          return false;
        }
        casValues = values;
        casRevision = `rev_${casWriteLog.length + 1}`;
        casWriteLog.push({ expectedRevision, ok: true });
        return true;
      },
      reload: async () => {},
    };

    // 1. One-time migration when revision === "missing"
    resetSidebarPreferencesForTests();
    bindSidebarDeviceSettingsBridge(mockCasBridge);
    await flushSidebarPreferencesWritesForTests();

    expect(casWriteLog).toEqual([{ expectedRevision: "missing", ok: true }]);
    expect(casValues.groupBy).toBe("pr");
    expect(casValues.densityMode).toBe("compact");
    expect(casValues.stickyHeaders).toBe(false);

    // 2. When revision !== "missing", legacy localStorage must NOT overwrite device settings
    resetSidebarPreferencesForTests();
    store.set(
      SIDEBAR_PREFS_STORAGE_KEY,
      JSON.stringify({
        groupBy: "none",
        densityMode: "standard",
      }),
    );
    bindSidebarDeviceSettingsBridge(mockCasBridge);
    await flushSidebarPreferencesWritesForTests();

    expect(casWriteLog).toHaveLength(1);
    expect(getSidebarPreferences().groupBy).toBe("pr");
    expect(getSidebarPreferences().densityMode).toBe("compact");

    // 3. Back-to-back updateSidebarPreferences in the same tick serialize CAS writes with zero conflicts
    updateSidebarPreferences({
      densityMode: "custom",
      densityModeUserSet: true,
      labelLimit: "3",
      openTopWorkspaceOn: "single",
      collapsedByDefault: true,
    });
    updateSidebarPreferences({
      stickyHeaders: true,
      customFields: { showDiffStat: true, showBackgroundWork: true },
    });
    await flushSidebarPreferencesWritesForTests();

    expect(casWriteLog.every((entry) => entry.ok)).toBe(true);
    expect(casValues).toMatchObject({
      groupBy: "pr",
      densityMode: "custom",
      densityModeUserSet: true,
      labelLimit: "3",
      stickyHeaders: true,
      openTopWorkspaceOn: "single",
      collapsedByDefault: true,
      customFields: {
        ...DEFAULT_SIDEBAR_CUSTOM_FIELDS,
        showDiffStat: true,
        showBackgroundWork: true,
      },
    });
  });

  it("persists defaultMemberId in device settings, migrates legacy web storage, and hydrates standalone useDefaultMemberId consumers", async () => {
    vi.useRealTimers();
    const { store, storage } = createFakeLocalStorage();
    Object.defineProperty(globalThis, "localStorage", {
      value: storage,
      configurable: true,
    });

    // 1. Legacy Web localStorage defaultMemberId migrates into device settings when revision === "missing"
    store.set(DEFAULT_MEMBER_STORAGE_KEY, "jerry");
    let casRevision = "missing";
    let casValues: SidebarDevicePreferences = {
      ...getSidebarPreferences(),
      defaultMemberId: null,
    };

    const bridge = {
      getSnapshot: () => ({
        status: "ready" as const,
        revision: casRevision,
        values: casValues,
      }),
      save: async (values: SidebarDevicePreferences, expectedRevision: string) => {
        if (expectedRevision !== casRevision) {
          return false;
        }
        casValues = values;
        casRevision = "rev_1";
        return true;
      },
      reload: async () => {},
    };

    resetSidebarPreferencesForTests();
    bindSidebarDeviceSettingsBridge(bridge);
    await flushSidebarPreferencesWritesForTests();

    expect(casRevision).toBe("rev_1");
    expect(casValues.defaultMemberId).toBe("jerry");
    expect(getDefaultMemberId()).toBe("jerry");

    // 2. Cold restart with no web localStorage hydrates defaultMemberId via standalone useDefaultMemberId()
    delete (globalThis as { localStorage?: unknown }).localStorage;
    resetSidebarPreferencesForTests();
    expect(getDefaultMemberId()).toBeNull();

    setSidebarDeviceSettingsHookForTests(() => ({
      status: "ready" as const,
      revision: casRevision,
      values: casValues,
      saving: false,
      saveError: null,
      save: async (vals: SidebarDevicePreferences, rev: string) => {
        if (rev !== casRevision) {
          return false;
        }
        casValues = vals;
        casRevision = "rev_2";
        return true;
      },
      reset: async () => true,
      reload: async () => {},
    }));

    const observedMembers: Array<string | null> = [];
    function StandaloneMemberConsumer() {
      const [memberId] = useDefaultMemberId();
      observedMembers.push(memberId);
      return null;
    }

    const origConsoleError = console.error;
    const errorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      const first = typeof args[0] === "string" ? args[0] : "";
      if (first.includes("react-test-renderer is deprecated")) {
        return;
      }
      origConsoleError(...args);
    });
    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    try {
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(StandaloneMemberConsumer));
      });
      expect(getDefaultMemberId()).toBe("jerry");
      expect(observedMembers.at(-1)).toBe("jerry");

      // 3. Updating via setDefaultMemberId persists back through device settings CAS
      await act(async () => {
        setDefaultMemberId("alice");
      });
      await flushSidebarPreferencesWritesForTests();

      expect(casRevision).toBe("rev_2");
      expect(casValues.defaultMemberId).toBe("alice");
      expect(observedMembers.at(-1)).toBe("alice");

      await act(async () => {
        renderer.unmount();
      });
    } finally {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
      errorSpy.mockRestore();
    }
  });

  it("migrates legacy DEFAULT_MEMBER_STORAGE_KEY when upgrading an existing rev_1 device document without defaultMemberId, preserves pre-ready/unmounted edits, and keeps single-source web storage in sync", async () => {
    vi.useRealTimers();
    const { store, storage } = createFakeLocalStorage();
    Object.defineProperty(globalThis, "localStorage", {
      value: storage,
      configurable: true,
    });

    // 1. Existing pre-upgrade device document (revision !== "missing", defaultMemberId === undefined)
    // must migrate legacy DEFAULT_MEMBER_STORAGE_KEY rather than wiping it to null
    store.set(DEFAULT_MEMBER_STORAGE_KEY, "jerry");
    let casRevision = "rev_1";
    let casValues: SidebarDevicePreferences = {
      groupBy: "pr",
      sortBy: "recent",
      sortDirection: "asc",
      pinnedKeys: [],
      pinnedOrder: [],
      manualOrder: false,
      workspaceOrder: {},
      sectionOrder: {},
      collapsedGroups: [],
      titleLines: 1,
      stickyHeaders: true,
      collapsedByDefault: false,
      openTopWorkspaceOn: "off",
      useBracketHistoryShortcuts: false,
      densityMode: "compact",
      densityModeUserSet: true,
      customFields: { ...DEFAULT_SIDEBAR_CUSTOM_FIELDS },
      textSize: "standard",
      rowHeight: "standard",
      indentation: "standard",
      fieldPlacements: { ...DEFAULT_SIDEBAR_FIELD_PLACEMENTS },
      labelLimit: "2",
      sectionRowLimit: 10,
      sectionAgeLimitDays: 0,
      soundPrefs: {
        ...DEFAULT_DEVICE_SOUND_PREFERENCES,
        customScope: {
          ...DEFAULT_DEVICE_SOUND_PREFERENCES.customScope,
          ownerIds: [...DEFAULT_DEVICE_SOUND_PREFERENCES.customScope.ownerIds],
        },
      },
      botDockCollapsed: false,
      botDockDismissed: false,
      botDockScopeFilter: "all",
      botWorkbenchInspectorOpen: false,
      botWorkbenchUi: {
        lastThreadByBot: {},
        draftByThread: {},
        inspectorTabByBot: {},
        splitWidth: 1200,
        showHiddenBots: false,
      },
      pinnedBotKeys: [],
      botOrder: [],
      botDockUpdatedAt: null,
      workspaceOrderUpdatedAt: null,
      primaryBotKey: null,
      primaryBotUpdatedAt: null,
      syncedPrefsMemberId: null,
      offlineMemberPrefsStash: {},
      botGraphShowHistory30d: false,
      botGraphLastRootTaskIdsByHost: {},
      showTasksHeaderButton: false,
      languageOverride: "auto",
    };
    const saveHistory: Array<{ revision: string; memberId: string | null | undefined }> = [];

    const makeBridge = () => ({
      getSnapshot: () => ({
        status: "ready" as const,
        revision: casRevision,
        values: casValues,
      }),
      save: async (values: SidebarDevicePreferences, expectedRevision: string) => {
        if (expectedRevision !== casRevision) {
          return false;
        }
        casValues = values;
        casRevision = `rev_${saveHistory.length + 2}`;
        saveHistory.push({ revision: casRevision, memberId: values.defaultMemberId });
        return true;
      },
      reload: async () => {},
    });

    resetSidebarPreferencesForTests();
    bindSidebarDeviceSettingsBridge(makeBridge());
    await flushSidebarPreferencesWritesForTests();

    expect(getDefaultMemberId()).toBe("jerry");
    expect(casValues.defaultMemberId).toBe("jerry");
    expect(casValues.groupBy).toBe("pr");
    expect(store.get(DEFAULT_MEMBER_STORAGE_KEY)).toBe("jerry");

    // 2. Explicitly clearing defaultMemberId writes null to device settings and stays null on reload
    setDefaultMemberId(null);
    await flushSidebarPreferencesWritesForTests();
    expect(casValues.defaultMemberId).toBeNull();
    expect(store.has(DEFAULT_MEMBER_STORAGE_KEY)).toBe(false);

    resetSidebarPreferencesForTests();
    bindSidebarDeviceSettingsBridge(makeBridge());
    await flushSidebarPreferencesWritesForTests();
    expect(getDefaultMemberId()).toBeNull();
    expect(casValues.defaultMemberId).toBeNull();

    // 3. Pre-ready local edit before existing device bridge mounts merges cleanly onto persisted fields
    delete (globalThis as { localStorage?: unknown }).localStorage;
    resetSidebarPreferencesForTests();
    setDefaultMemberId("alice");
    expect(getDefaultMemberId()).toBe("alice");

    bindSidebarDeviceSettingsBridge(makeBridge());
    await flushSidebarPreferencesWritesForTests();

    expect(getDefaultMemberId()).toBe("alice");
    expect(getSidebarPreferences().groupBy).toBe("pr");
    expect(casValues.defaultMemberId).toBe("alice");
    expect(casValues.groupBy).toBe("pr");

    // 4. Synchronous unmount right after setDefaultMemberId (before microtask flush) keeps pending patch
    // and flushes it once the next bridge becomes ready
    setDefaultMemberId("bob");
    bindSidebarDeviceSettingsBridge(null);
    await flushSidebarPreferencesWritesForTests();
    expect(casValues.defaultMemberId).toBe("alice"); // not saved yet while unmounted
    expect(getDefaultMemberId()).toBe("bob");

    bindSidebarDeviceSettingsBridge(makeBridge());
    await flushSidebarPreferencesWritesForTests();
    expect(casValues.defaultMemberId).toBe("bob");
    expect(getDefaultMemberId()).toBe("bob");

    // 5. Corrupted SIDEBAR_PREFS_STORAGE_KEY still preserves DEFAULT_MEMBER_STORAGE_KEY,
    // and direct updateSidebarPreferences({ defaultMemberId: null }) clears both storages atomically
    Object.defineProperty(globalThis, "localStorage", {
      value: storage,
      configurable: true,
    });
    store.set(SIDEBAR_PREFS_STORAGE_KEY, "{broken-json");
    store.set(DEFAULT_MEMBER_STORAGE_KEY, "carol");
    resetSidebarPreferencesForTests();
    expect(getDefaultMemberId()).toBe("carol");
    expect(getSidebarPreferences().defaultMemberId).toBe("carol");

    updateSidebarPreferences({ defaultMemberId: null });
    expect(getDefaultMemberId()).toBeNull();
    expect(store.has(DEFAULT_MEMBER_STORAGE_KEY)).toBe(false);
  });

  it("preserves persisted botWorkbenchUi fields when reconciling a pre-hydration showHiddenBots patch", async () => {
    vi.useRealTimers();
    delete (globalThis as { localStorage?: unknown }).localStorage;
    resetSidebarPreferencesForTests();

    // Queue sparse showHiddenBots patch pre-hydration, then merge an unrelated patch
    // so mergePendingLocalPatch executes with existing !== null.
    updateBotWorkbenchShowHiddenBots(true);
    updateSidebarPreferences({ stickyHeaders: false });

    let casRevision = "rev_disk_1";
    let casValues: SidebarDevicePreferences = {
      ...getSidebarPreferences(),
      stickyHeaders: true,
      botWorkbenchUi: {
        lastThreadByBot: { "srv-a:bot-1": "thr-42" },
        draftByThread: { "srv-a:bot-1:thr-42": "unsent draft" },
        inspectorTabByBot: { "srv-a:bot-1": "runtime" },
        splitWidth: 920,
        showHiddenBots: false,
      },
    };

    const bridge = {
      getSnapshot: () => ({
        status: "ready" as const,
        revision: casRevision,
        values: casValues,
      }),
      save: async (values: SidebarDevicePreferences, expectedRevision: string) => {
        if (expectedRevision !== casRevision) {
          return false;
        }
        casValues = values;
        casRevision = "rev_disk_2";
        return true;
      },
      reload: async () => {},
    };

    bindSidebarDeviceSettingsBridge(bridge);
    await flushSidebarPreferencesWritesForTests();

    const expectedWorkbenchUi = {
      lastThreadByBot: { "srv-a:bot-1": "thr-42" },
      draftByThread: { "srv-a:bot-1:thr-42": "unsent draft" },
      inspectorTabByBot: { "srv-a:bot-1": "runtime" },
      splitWidth: 920,
      showHiddenBots: true,
    };
    expect(getSidebarPreferences().stickyHeaders).toBe(false);
    expect(casValues.stickyHeaders).toBe(false);
    expect(getSidebarPreferences().botWorkbenchUi).toEqual(expectedWorkbenchUi);
    expect(casValues.botWorkbenchUi).toEqual(expectedWorkbenchUi);
  });

  it("cleans up unmounted useSidebarPreferences bridges so remaining mounted component continues CAS saving with its live revision", async () => {
    vi.useRealTimers();
    resetSidebarPreferencesForTests();

    let liveStorageRevision = "rev_1";
    let liveStorageValues: SidebarDevicePreferences = {
      ...getSidebarPreferences(),
    };
    const saveCalls: Array<{ component: "A" | "B"; expectedRevision: string; ok: boolean }> = [];

    let mountedConsumer: "A" | "B" = "A";
    // Component B's snapshot freezes at rev_1 once unmounted, while Component A updates with liveStorageRevision!
    let frozenBRevision = "rev_1";

    setSidebarDeviceSettingsHookForTests(() => {
      const who = mountedConsumer;
      if (who === "B") {
        return {
          status: "ready" as const,
          revision: frozenBRevision,
          values: liveStorageValues,
          saving: false,
          saveError: null,
          save: async (vals: SidebarDevicePreferences, rev: string) => {
            const ok = rev === liveStorageRevision;
            saveCalls.push({ component: "B", expectedRevision: rev, ok });
            if (ok) {
              liveStorageValues = vals;
              liveStorageRevision = `rev_${saveCalls.length + 1}`;
            }
            return ok;
          },
          reset: async () => true,
          reload: async () => {},
        };
      }
      return {
        status: "ready" as const,
        revision: liveStorageRevision,
        values: liveStorageValues,
        saving: false,
        saveError: null,
        save: async (vals: SidebarDevicePreferences, rev: string) => {
          const ok = rev === liveStorageRevision;
          saveCalls.push({ component: "A", expectedRevision: rev, ok });
          if (ok) {
            liveStorageValues = vals;
            liveStorageRevision = `rev_${saveCalls.length + 1}`;
          }
          return ok;
        },
        reset: async () => true,
        reload: async () => {},
      };
    });

    function ConsumerA() {
      mountedConsumer = "A";
      useSidebarPreferences();
      return null;
    }
    function ConsumerB() {
      mountedConsumer = "B";
      useSidebarPreferences();
      return null;
    }

    const origConsoleError = console.error;
    const errorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      const first = typeof args[0] === "string" ? args[0] : "";
      if (first.includes("react-test-renderer is deprecated")) {
        return;
      }
      origConsoleError(...args);
    });
    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    try {
      let rendererA!: TestRenderer.ReactTestRenderer;
      let rendererB!: TestRenderer.ReactTestRenderer;

      // 1. Mount Component A (Sidebar)
      await act(async () => {
        rendererA = TestRenderer.create(React.createElement(ConsumerA));
      });

      // 2. Mount Component B (Settings / Links Screen)
      frozenBRevision = liveStorageRevision;
      await act(async () => {
        rendererB = TestRenderer.create(React.createElement(ConsumerB));
      });

      // 3. Unmount Component B -> its frozen hookBridge MUST be removed from mountedDevicePrefsBridges!
      await act(async () => {
        rendererB.unmount();
      });

      // 4. Advance liveStorageRevision externally and re-render Component A so A holds rev_live_9
      liveStorageRevision = "rev_live_9";
      await act(async () => {
        rendererA.update(React.createElement(ConsumerA));
      });

      // 5. Save via updateSidebarPreferences -> must route through live Component A with "rev_live_9", NOT dead B with "rev_1"!
      await act(async () => {
        updateSidebarPreferences({ densityMode: "compact", stickyHeaders: false });
        await flushSidebarPreferencesWritesForTests();
      });

      expect(saveCalls).toEqual([{ component: "A", expectedRevision: "rev_live_9", ok: true }]);
      expect(liveStorageValues.densityMode).toBe("compact");
      expect(liveStorageValues.stickyHeaders).toBe(false);

      await act(async () => {
        rendererA.unmount();
      });
    } finally {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
      setSidebarDeviceSettingsHookForTests(null);
      errorSpy.mockRestore();
    }
  });
});

describe("server workspace pagination across >200 daemon entries", () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-pagination-"));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("paginates paseo.workspaces.list across multiple 200-item pages, deduplicates entries, and caps runaway cursors at 20 pages", async () => {
    const page2RepoDir = path.join(tempRoot, "page2-repo");
    fs.mkdirSync(page2RepoDir, { recursive: true });
    const runGit = (args: string[]) =>
      execFileSync("git", args, {
        cwd: page2RepoDir,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_NAME: "Alice",
          GIT_AUTHOR_EMAIL: "alice@team.local",
          GIT_COMMITTER_NAME: "Alice",
          GIT_COMMITTER_EMAIL: "alice@team.local",
        },
      }).trim();
    runGit(["init", "-b", "main"]);
    runGit(["config", "user.name", "Alice"]);
    runGit(["config", "user.email", "alice@team.local"]);
    fs.writeFileSync(path.join(page2RepoDir, "README.md"), "# Page 2 Repo\n");
    runGit(["add", "README.md"]);
    runGit(["commit", "-m", "commit on page 2 workspace"]);

    const rpcHandlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const currentSettings: TeamCollabSettings = { ...DEFAULT_TEAM_COLLAB_SETTINGS };

    const fakeServer = {
      registerSettings: () => ({
        read: async () => ({
          status: "ready" as const,
          revision: "rev_1",
          values: currentSettings,
        }),
        subscribe: () => () => {},
      }),
      handle: (
        contract: { name: string },
        handler: (input: unknown, ctx: unknown) => Promise<unknown>,
      ) => {
        rpcHandlers.set(contract.name, handler);
      },
      addHook: () => () => {},
    } as unknown as PluginServerContext;

    const cleanup = contributeServer(fakeServer, {
      dataDir: path.join(tempRoot, "plugin-data"),
      hostDiscovery: {
        homeDir: path.join(tempRoot, "empty-home"),
        hostTeaConfigPaths: [],
      },
    });

    const page1Entries = Array.from({ length: 200 }, (_, idx) => ({
      id: `ws_p1_${idx}`,
      workspaceDirectory: null,
      projectRootPath: null,
      workspaceKind: "worktree",
      archivingAt: null,
      background: false,
      metadata: {},
    }));

    const page2Entries = [
      // Duplicate ID from page 1 to verify deduplication
      {
        id: "ws_p1_0",
        workspaceDirectory: null,
        projectRootPath: null,
        workspaceKind: "worktree",
        archivingAt: null,
        background: false,
        metadata: {},
      },
      ...Array.from({ length: 4 }, (_, idx) => ({
        id: `ws_p2_${idx}`,
        workspaceDirectory: null,
        projectRootPath: null,
        workspaceKind: "worktree",
        archivingAt: null,
        background: false,
        metadata: {},
      })),
      {
        id: "ws_p2_git",
        workspaceDirectory: page2RepoDir,
        projectRootPath: page2RepoDir,
        workspaceKind: "worktree",
        archivingAt: null,
        background: false,
        metadata: {},
      },
    ];

    const recordedListOptions: unknown[] = [];
    const paginatedPaseo = {
      hosts: {
        list: async () => ({
          self: { serverId: "srv_paginated", label: "Paginated Host" },
          hosts: [],
        }),
      },
      workspaces: {
        list: async (opts?: { page?: { limit: number; cursor?: string } }) => {
          recordedListOptions.push(opts);
          const cursor = opts?.page?.cursor;
          if (!cursor) {
            return {
              entries: page1Entries,
              pageInfo: { hasMore: true, nextCursor: "cur_page_2", prevCursor: null },
            };
          }
          if (cursor === "cur_page_2") {
            return {
              entries: page2Entries,
              pageInfo: { hasMore: false, nextCursor: null, prevCursor: "cur_page_1" },
            };
          }
          return {
            entries: [],
            pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
          };
        },
      },
      agents: {
        list: async () => ({ entries: [] }),
      },
    };

    const callRpc = async <TOut>(
      contract: {
        name: string;
        input: { parse: (v: unknown) => unknown };
        output: { parse: (v: unknown) => TOut };
      },
      rawInput: unknown,
      paseoCtx: unknown = paginatedPaseo,
    ): Promise<TOut> => {
      const handler = rpcHandlers.get(contract.name);
      expect(handler).toBeTypeOf("function");
      const parsedIn = contract.input.parse(rawInput);
      const rawOut = await handler!(parsedIn, { paseo: paseoCtx });
      return contract.output.parse(rawOut);
    };

    await callRpc(teamCollabMemberUpsertRpc, {
      member: { id: "alice", name: "Alice", email: "alice@team.local", enabled: true },
    });
    recordedListOptions.length = 0;

    // 1. teamCollabUsageQueryRpc discovers page2RepoDir on page 2 and attributes Alice's commit
    const usageOut = await callRpc(teamCollabUsageQueryRpc, undefined);
    expect(recordedListOptions).toEqual([
      { page: { limit: 200 } },
      { page: { limit: 200, cursor: "cur_page_2" } },
    ]);
    expect(usageOut.totals.commitCount).toBe(1);

    // 2. teamCollabSidebarSnapshotRpc fetches all 205 deduplicated workspaces across pages
    recordedListOptions.length = 0;
    const snapOut = await callRpc(teamCollabSidebarSnapshotRpc, undefined);
    expect(recordedListOptions).toEqual([
      { page: { limit: 200 } },
      { page: { limit: 200, cursor: "cur_page_2" } },
    ]);
    expect(snapOut.workspaceGuards).toHaveLength(205);
    expect(snapOut.workspaceGuards.some((g) => g.workspaceId === "ws_p2_git")).toBe(true);

    // 3. Safety cap prevents infinite loops when daemon returns runaway cursors (max 20 pages)
    let runawayCalls = 0;
    const runawayPaseo = {
      workspaces: {
        list: async () => {
          runawayCalls += 1;
          return {
            entries: [
              {
                id: `ws_inf_${runawayCalls}`,
                workspaceDirectory: null,
                projectRootPath: null,
                workspaceKind: "worktree",
                archivingAt: null,
                background: false,
                metadata: {},
              },
            ],
            pageInfo: {
              hasMore: true,
              nextCursor: `cur_inf_${runawayCalls}`,
              prevCursor: null,
            },
          };
        },
      },
    };
    const cappedSnap = await callRpc(
      teamCollabSidebarSnapshotRpc,
      { workspaceIds: ["ws_inf_1", "ws_inf_20", "ws_inf_21"] },
      runawayPaseo,
    );
    expect(runawayCalls).toBe(20);
    expect(cappedSnap.workspaceGuards.map((g) => g.workspaceId)).toEqual(["ws_inf_1", "ws_inf_20"]);

    if (typeof cleanup === "function") {
      await cleanup();
    }
  });
});

describe("federated cross-host observability aggregation & mixed-version fallback", () => {
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

  beforeEach(() => {
    resetTeamCollabHostRegistry();
    resetDeviceReaderIdForTests();
  });

  afterEach(() => {
    resetTeamCollabHostRegistry();
    resetDeviceReaderIdForTests();
    if (originalLocalStorage) {
      Object.defineProperty(globalThis, "localStorage", originalLocalStorage);
    } else {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });

  it("persists a stable device reader ID on web localStorage and reuses it across calls", () => {
    const { store, storage } = createFakeLocalStorage();
    Object.defineProperty(globalThis, "localStorage", {
      value: storage,
      configurable: true,
    });

    const firstId = getDeviceReaderId();
    expect(firstId.startsWith("dev_")).toBe(true);
    expect(store.get(DEVICE_READER_ID_STORAGE_KEY)).toBe(firstId);
    expect(getDeviceReaderId()).toBe(firstId);

    resetDeviceReaderIdForTests();
    expect(getDeviceReaderId()).toBe(firstId);
  });

  it("merges federated triage snapshots across hosts, supports single-host filter, and degrades legacy nodes to basic mode", async () => {
    expect(
      isUnsupportedRpcError(new Error("Unknown plugin RPC: team_collab.triage.snapshot.request")),
    ).toBe(true);
    expect(isUnsupportedRpcError(new Error("Connection reset by peer"))).toBe(false);

    const upgradedSnap: TeamCollabTriageSnapshotOutput = {
      hostId: "srv_local",
      revision: "rev_10",
      unchanged: false,
      generatedAt: "2026-11-28T10:00:00.000Z",
      readerKey: "member:alice",
      monitorActive: true,
      items: [
        {
          agentId: "ag_local_perm",
          workspaceId: "ws_1",
          parentAgentId: null,
          isSubagent: false,
          activeChildCount: 0,
          title: "Run tests",
          provider: "claude",
          model: "claude-sonnet-4",
          branch: "feat/hub",
          status: "running",
          owner: {
            id: "alice",
            name: "Alice",
            email: "alice@team.local",
            kind: "member",
            assignedAt: "2026-11-28T09:00:00.000Z",
          },
          stage: "permission",
          priority: 10,
          attentionReason: "permission",
          requiresAttention: true,
          stopKind: null,
          asksUser: false,
          nudgeKind: null,
          nudgeQuote: null,
          quotaResetAt: null,
          liveIssue: null,
          todoProgress: null,
          pendingPermissions: [
            {
              requestId: "perm_1",
              kind: "tool",
              name: "Bash",
              title: "Run vitest",
              description: null,
              command: "npx vitest run",
              filePath: null,
              canApproveInPlace: true,
              actions: [
                { id: "allow", label: "Allow", behavior: "allow", isPersistent: false },
                { id: "deny", label: "Deny", behavior: "deny", isPersistent: false },
              ],
            },
          ],
          promptPreview: "Run the unit tests",
          resultSummary: null,
          changedFiles: null,
          toolCallCount: 2,
          prUrl: null,
          cacheWarmth: null,
          lastActivityAt: "2026-11-28T10:00:00.000Z",
          lastTurnEndedAt: null,
          lastUserMessageAt: "2026-11-28T09:59:00.000Z",
          activeTurnId: "turn_1",
          isRead: false,
          isSnoozed: false,
          snoozeUntil: null,
          acknowledgedIssueKey: null,
        },
      ],
      handoffs: [],
      cacheWarmth: [],
      budgetStatuses: [],
      counts: {
        permission: 1,
        question: 0,
        error: 0,
        liveIssue: 0,
        unread: 0,
        running: 0,
        delegatedRunning: 0,
        totalActionable: 1,
      },
    };

    const regLocal = registerTeamCollabHost({
      hostId: "srv_local",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: false,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_local"),
      fetchTriageSnapshot: async (input) => {
        if (input?.sinceRevision === "rev_10") {
          return {
            ...upgradedSnap,
            unchanged: true,
            items: [],
            counts: {
              permission: 0,
              question: 0,
              error: 0,
              liveIssue: 0,
              unread: 0,
              running: 0,
              delegatedRunning: 0,
              totalActionable: 0,
            },
          };
        }
        return upgradedSnap;
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const regLegacy = registerTeamCollabHost({
      hostId: "srv_legacy_gpu",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: false,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_legacy_gpu"),
      fetchTriageSnapshot: async () => {
        throw new Error("Unknown plugin RPC: team_collab.triage.snapshot.request");
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const hosts = getTeamCollabHosts();
    const hostLabels = new Map([
      ["srv_local", "Mac Studio"],
      ["srv_legacy_gpu", "Linux GPU"],
    ]);

    const res = await fetchFederatedTriageSnapshot({
      hosts,
      hostLabels,
      memberId: "alice",
      clientResolver: (hostId) => {
        if (hostId !== "srv_legacy_gpu") return null;
        return {
          agents: {
            list: async () => ({
              entries: [
                {
                  agent: {
                    id: "ag_legacy_err",
                    workspaceId: "ws_gpu_1",
                    title: "Legacy training job",
                    provider: "codex",
                    status: "error",
                    attentionReason: "error",
                    requiresAttention: true,
                    lastActivityAt: "2026-11-28T09:50:00.000Z",
                  },
                },
              ],
            }),
          },
          workspaces: {
            list: async () => ({
              entries: [{ id: "ws_gpu_1", branch: "train/v2", metadata: {} }],
            }),
          },
        };
      },
    });

    expect(res.items).toHaveLength(2);
    expect(res.items[0].hostId).toBe("srv_local");
    expect(res.items[0].basicMode).toBe(false);
    expect(res.items[1].hostId).toBe("srv_legacy_gpu");
    expect(res.items[1].basicMode).toBe(true);
    expect(res.items[1].stage).toBe("error");
    expect(res.counts.permission).toBe(1);
    expect(res.counts.error).toBe(1);
    expect(res.counts.totalActionable).toBe(2);
    expect(res.degradedHosts).toHaveLength(1);
    expect(res.degradedHosts[0]).toMatchObject({
      hostId: "srv_legacy_gpu",
      hostLabel: "Linux GPU",
      mode: "basic",
    });

    // Reusing previousByHost with unchanged revision preserves items
    const cachedRes = await fetchFederatedTriageSnapshot({
      hosts,
      hostLabels,
      selectedHostId: "srv_local",
      memberId: "alice",
      previousByHost: res.snapshotsByHost,
    });
    expect(cachedRes.items).toHaveLength(1);
    expect(cachedRes.items[0].agentId).toBe("ag_local_perm");
    expect(cachedRes.degradedHosts).toHaveLength(0);

    regLocal.dispose();
    regLegacy.dispose();
  });

  it("merges federated usage ledgers across multiple hosts and reports offline hosts without throwing", async () => {
    const ledgerA: TeamCollabUsageQueryOutput = {
      totals: {
        turns: 3,
        completedTurns: 2,
        failedTurns: 1,
        inputTokens: 1000,
        cachedInputTokens: 400,
        outputTokens: 300,
        totalCostUsd: 1.25,
        durationMs: 12000,
        commitCount: 2,
      },
      byMember: [
        {
          ownerId: "alice",
          ownerName: "Alice",
          ownerEmail: "alice@team.local",
          kind: "member",
          turns: 3,
          completedTurns: 2,
          failedTurns: 1,
          inputTokens: 1000,
          cachedInputTokens: 400,
          outputTokens: 300,
          totalCostUsd: 1.25,
          durationMs: 12000,
          commitCount: 2,
          models: [
            {
              provider: "claude",
              model: "sonnet-4",
              turns: 3,
              inputTokens: 1000,
              cachedInputTokens: 400,
              outputTokens: 300,
              totalCostUsd: 1.25,
            },
          ],
        },
      ],
      dailySeries: [
        {
          date: "2026-11-28",
          ownerId: "alice",
          ownerName: "Alice",
          kind: "member",
          turns: 3,
          completedTurns: 2,
          failedTurns: 1,
          inputTokens: 1000,
          cachedInputTokens: 400,
          outputTokens: 300,
          totalCostUsd: 1.25,
          durationMs: 12000,
        },
      ],
      recentTurns: [
        {
          turnId: "t_a1",
          timestamp: "2026-11-28T09:00:00.000Z",
          ownerId: "alice",
          ownerName: "Alice",
          workspaceId: "ws_a",
          branch: "main",
          agentId: "ag_a",
          provider: "claude",
          model: "sonnet-4",
          durationMs: 4000,
          inputTokens: 400,
          cachedInputTokens: 100,
          outputTokens: 100,
          costUsd: 0.5,
          outcome: "completed",
          promptPreview: "Fix login",
          resultSummary: "Fixed login race condition",
        },
      ],
    };

    const ledgerB: TeamCollabUsageQueryOutput = {
      totals: {
        turns: 2,
        completedTurns: 2,
        failedTurns: 0,
        inputTokens: 500,
        cachedInputTokens: 200,
        outputTokens: 150,
        totalCostUsd: 0.75,
        durationMs: 8000,
        commitCount: 1,
      },
      byMember: [
        {
          ownerId: "alice",
          ownerName: "Alice",
          ownerEmail: "alice@team.local",
          kind: "member",
          turns: 2,
          completedTurns: 2,
          failedTurns: 0,
          inputTokens: 500,
          cachedInputTokens: 200,
          outputTokens: 150,
          totalCostUsd: 0.75,
          durationMs: 8000,
          commitCount: 1,
          models: [
            {
              provider: "claude",
              model: "sonnet-4",
              turns: 2,
              inputTokens: 500,
              cachedInputTokens: 200,
              outputTokens: 150,
              totalCostUsd: 0.75,
            },
          ],
        },
      ],
      dailySeries: [
        {
          date: "2026-11-28",
          ownerId: "alice",
          ownerName: "Alice",
          kind: "member",
          turns: 2,
          completedTurns: 2,
          failedTurns: 0,
          inputTokens: 500,
          cachedInputTokens: 200,
          outputTokens: 150,
          totalCostUsd: 0.75,
          durationMs: 8000,
        },
      ],
      recentTurns: [
        {
          turnId: "t_b1",
          timestamp: "2026-11-28T10:30:00.000Z",
          ownerId: "alice",
          ownerName: "Alice",
          workspaceId: "ws_b",
          branch: "feat/gpu",
          agentId: "ag_b",
          provider: "claude",
          model: "sonnet-4",
          durationMs: 3000,
          inputTokens: 250,
          cachedInputTokens: 100,
          outputTokens: 75,
          costUsd: 0.35,
          outcome: "completed",
          promptPreview: "Optimize kernel",
          resultSummary: "Reduced memory footprint",
        },
      ],
    };

    const regA = registerTeamCollabHost({
      hostId: "srv_a",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: false,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_a"),
      fetchUsageLedger: async () => ledgerA,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });
    const regB = registerTeamCollabHost({
      hostId: "srv_b",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: false,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_b"),
      fetchUsageLedger: async () => ledgerB,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });
    const regOffline = registerTeamCollabHost({
      hostId: "srv_offline",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: false,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_offline"),
      fetchUsageLedger: async () => {
        throw new Error("Host offline");
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const merged = await fetchFederatedUsageLedger({
      hosts: getTeamCollabHosts(),
      hostLabels: new Map([
        ["srv_a", "Node A"],
        ["srv_b", "Node B"],
        ["srv_offline", "Node Offline"],
      ]),
    });

    expect(merged.totals.turns).toBe(5);
    expect(merged.totals.totalCostUsd).toBe(2);
    expect(merged.totals.commitCount).toBe(3);
    expect(merged.byMember).toHaveLength(1);
    expect(merged.byMember[0].models).toHaveLength(1);
    expect(merged.byMember[0].models[0].turns).toBe(5);
    expect(merged.recentTurns.map((t) => `${t.hostId}:${t.turnId}`)).toEqual([
      "srv_b:t_b1",
      "srv_a:t_a1",
    ]);
    expect(merged.degradedHosts).toHaveLength(1);
    expect(merged.degradedHosts[0].mode).toBe("offline");

    regA.dispose();
    regB.dispose();
    regOffline.dispose();
  });

  it("neutralizes spreadsheet formula triggers (=, +, -, @) in federated CSV exports", () => {
    const exported = formatFederatedUsageExport(
      {
        totals: {
          turns: 1,
          completedTurns: 1,
          failedTurns: 0,
          inputTokens: 100,
          cachedInputTokens: 0,
          outputTokens: 50,
          totalCostUsd: 0.05,
          durationMs: 1200,
          commitCount: 0,
        },
        byMember: [],
        dailySeries: [],
        recentTurns: [
          {
            hostId: "srv_a",
            hostLabel: "Node A",
            turnId: "t_csv",
            timestamp: "2026-11-28T10:00:00.000Z",
            ownerId: "@evil",
            ownerName: "+cmd",
            workspaceId: "ws_1",
            branch: "-branch",
            agentId: "ag_1",
            provider: "claude",
            model: "sonnet-4",
            durationMs: 1200,
            inputTokens: 100,
            cachedInputTokens: 0,
            outputTokens: 50,
            costUsd: 0.05,
            outcome: "completed",
            promptPreview: "=SUM(A1)",
            resultSummary: "+cmd,arg",
          },
        ],
        budgetStatuses: [],
        hostStatuses: [],
        degradedHosts: [],
      },
      "csv",
    );

    expect(exported.rowCount).toBe(1);
    const dataLine = exported.content.split("\n")[1];
    expect(dataLine).toContain("'@evil");
    expect(dataLine).toContain("'+cmd");
    expect(dataLine).toContain("'-branch");
    expect(dataLine).toContain("'=SUM(A1)");
    expect(dataLine).toContain('"\'+cmd,arg"');
  });

  it("routes cross-host handoff methods and gracefully degrades legacy remote hosts to read-only fallback", async () => {
    const opened: string[] = [];
    const sampleBrief = {
      workspaceId: "ws_1",
      previousOwnerId: "alice",
      previousOwnerName: "Alice",
      currentOwnerId: null,
      currentOwnerName: null,
      assignedAt: "2026-11-29T08:00:00.000Z",
      branch: "feat/login",
      isDirty: false,
      dirtyFileCount: 0,
      lastTurnAt: "2026-11-29T07:55:00.000Z",
      lastTurnOwnerName: "Alice",
      promptPreview: "Implement login flow",
      resultSummary: "Implemented login flow",
      changedFiles: { files: ["src/login.tsx"], totalFiles: 1, editCount: 1, shellCount: 0 },
      toolCallCount: 3,
      prUrl: null,
      stopKind: "completed" as const,
      asksUser: false,
      blockingSummary: null,
      handoffId: "ho_1",
      status: "handed_off" as const,
      pendingTeamId: "qa",
      pendingTeamStatus: "handed_off" as const,
      fromTeamId: "fe",
      toTeamId: "qa",
      note: "Check login flow",
      openAnnotationCount: 0,
      openActionRequiredCount: 0,
      hopCount: 1,
    };

    const regModern = registerTeamCollabHost({
      hostId: "srv_modern",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_modern"),
      fetchHandoffDetail: async (input) => ({
        workspaceId: input.workspaceId,
        owner: null,
        pendingTeam: {
          teamId: "qa",
          handoffId: "ho_1",
          status: "handed_off",
          fromOwnerId: "alice",
          fromOwnerName: "Alice",
          fromTeamId: "fe",
          assignedAt: "2026-11-29T08:00:00.000Z",
          note: "Check login flow",
        },
        brief: { ...sampleBrief, workspaceId: input.workspaceId },
        events: [],
        annotations: [],
        suggestedReturnTarget: {
          targetKind: "member",
          memberId: "alice",
          memberName: "Alice",
          teamId: null,
          sourceHandoffId: "ho_1",
        },
        mirrorRelativePath: ".paseo/HANDOFF.md",
        changedFiles: ["src/login.tsx"],
        openAnnotationCount: 0,
        openActionRequiredCount: 0,
      }),
      createHandoff: async (input) => ({
        workspaceId: input.workspaceId,
        ok: true,
        owner: null,
        pendingTeam: null,
        event: {
          handoffId: "ho_2",
          workspaceId: input.workspaceId,
          seq: 2,
          actionKind: input.actionKind ?? "handoff",
          status: "handed_off",
          fromOwnerId: "alice",
          fromOwnerName: "Alice",
          fromTeamId: "fe",
          toTargetKind: input.targetKind,
          toMemberId: input.targetMemberId ?? null,
          toMemberName: null,
          toTeamId: input.targetTeamId ?? null,
          note: input.note ?? null,
          checklist: [],
          gitBranch: "feat/login",
          isDirty: false,
          dirtyFileCount: 0,
          prUrl: null,
          resultSummarySnapshot: "Handed off",
          changedFiles: [],
          createdAt: "2026-11-29T08:10:00.000Z",
        },
        brief: { ...sampleBrief, workspaceId: input.workspaceId, handoffId: "ho_2" },
        gitConfigured: true,
        isWorktree: true,
        mirrorSynced: true,
        mirrorPath: ".paseo/HANDOFF.md",
        blockedByRunningAgents: [],
        conflict: null,
      }),
      claimHandoff: async (input) => ({
        workspaceId: input.workspaceId,
        claimed: true,
        event: null,
        owner: {
          id: input.memberId,
          name: "Bob",
          email: "bob@team.local",
          kind: "member",
          assignedAt: "2026-11-29T08:12:00.000Z",
        },
        pendingTeam: null,
        brief: { ...sampleBrief, workspaceId: input.workspaceId },
        gitConfigured: true,
        isWorktree: true,
        mirrorSynced: true,
        mirrorPath: ".paseo/HANDOFF.md",
        conflict: null,
      }),
      addHandoffAnnotation: async (input) => ({
        workspaceId: input.workspaceId,
        annotation: {
          annotationId: "ann_1",
          workspaceId: input.workspaceId,
          handoffId: null,
          anchorType: input.anchorType,
          anchorKey: input.anchorKey,
          kind: input.kind ?? "note",
          status: "open",
          authorId: input.authorId,
          authorName: input.authorName ?? "Bob",
          authorTeamId: input.authorTeamId ?? null,
          body: input.body,
          resolutionNote: null,
          resolvedById: null,
          resolvedByName: null,
          createdAt: "2026-11-29T08:15:00.000Z",
          resolvedAt: null,
        },
        openAnnotationCount: 1,
        openActionRequiredCount: 1,
        mirrorSynced: true,
      }),
      resolveHandoffAnnotation: async (input) => ({
        workspaceId: input.workspaceId,
        annotation: {
          annotationId: input.annotationId,
          workspaceId: input.workspaceId,
          handoffId: null,
          anchorType: "file",
          anchorKey: "src/login.tsx",
          kind: "action_required",
          status: input.status,
          authorId: "bob",
          authorName: "Bob",
          authorTeamId: "qa",
          body: "Check empty state",
          resolutionNote: null,
          resolvedById: input.status === "resolved" ? input.actorId : null,
          resolvedByName: input.status === "resolved" ? (input.actorName ?? "Alice") : null,
          createdAt: "2026-11-29T08:15:00.000Z",
          resolvedAt: input.status === "resolved" ? "2026-11-29T08:20:00.000Z" : null,
        },
        openAnnotationCount: 0,
        openActionRequiredCount: 0,
        mirrorSynced: true,
      }),
      openHandoffPanel: (workspaceId) => {
        opened.push(workspaceId);
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const regLegacyNoMethods = registerTeamCollabHost({
      hostId: "srv_legacy_omitted",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: false,
        isWorktree: true,
      }),
      fetchSnapshot: async () => ({
        ...makeSnapshot("srv_legacy_omitted"),
        handoffs: [
          {
            ...sampleBrief,
            workspaceId: "ws_old",
            branch: "main",
            resultSummary: "Legacy summary",
            note: "Legacy brief note",
          },
        ],
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });
    await refreshHostSnapshot("srv_legacy_omitted");

    const regLegacyRpcError = registerTeamCollabHost({
      hostId: "srv_legacy_rpc_err",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: false,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_legacy_rpc_err"),
      fetchHandoffDetail: async () => {
        throw new Error("Unknown plugin RPC: team_collab.handoff.detail.request");
      },
      createHandoff: async () => {
        throw new Error("Method not found: team_collab.handoff.create");
      },
      claimHandoff: async () => {
        throw new Error("RPC not registered: team_collab.handoff.claim");
      },
      addHandoffAnnotation: async () => {
        throw new Error("Unknown plugin RPC: team_collab.handoff.annotate");
      },
      resolveHandoffAnnotation: async () => {
        throw new Error("Unknown plugin RPC: team_collab.handoff.resolve_annotation");
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    // Modern host routes all 6 handoff methods cleanly
    const detailOk = await callHostHandoffDetail("srv_modern", {
      workspaceId: "ws_1",
      limitEvents: 20,
    });
    expect(detailOk.supported).toBe(true);
    if (detailOk.supported) {
      expect(detailOk.data.pendingTeam?.teamId).toBe("qa");
    }

    const createOk = await callHostHandoffCreate("srv_modern", {
      workspaceId: "ws_1",
      targetKind: "team",
      targetTeamId: "qa",
      actionKind: "handoff",
      interruptRunning: false,
    });
    expect(createOk.supported).toBe(true);
    if (createOk.supported) {
      expect(createOk.data.event?.handoffId).toBe("ho_2");
    }

    const claimOk = await callHostHandoffClaim("srv_modern", {
      workspaceId: "ws_1",
      memberId: "bob",
    });
    expect(claimOk.supported).toBe(true);
    if (claimOk.supported) {
      expect(claimOk.data.owner?.id).toBe("bob");
    }

    const annOk = await callHostHandoffAnnotate("srv_modern", {
      workspaceId: "ws_1",
      anchorType: "file",
      anchorKey: "src/login.tsx",
      kind: "action_required",
      body: "Check empty state",
      authorId: "bob",
    });
    expect(annOk.supported).toBe(true);
    if (annOk.supported) {
      expect(annOk.data.annotation.annotationId).toBe("ann_1");
    }

    const resolveOk = await callHostHandoffResolveAnnotation("srv_modern", {
      workspaceId: "ws_1",
      annotationId: "ann_1",
      status: "resolved",
      actorId: "alice",
    });
    expect(resolveOk.supported).toBe(true);
    if (resolveOk.supported) {
      expect(resolveOk.data.annotation.status).toBe("resolved");
    }

    expect(openHostHandoffPanel("srv_modern", "ws_1")).toBe(true);
    expect(opened).toEqual(["ws_1"]);

    // Legacy host without handoff methods falls back to read-only brief
    const legacyOmitted = await callHostHandoffDetail("srv_legacy_omitted", {
      workspaceId: "ws_old",
      limitEvents: 20,
    });
    expect(legacyOmitted.supported).toBe(false);
    if (!legacyOmitted.supported) {
      expect(legacyOmitted.readOnly).toBe(true);
      expect(legacyOmitted.fallbackBrief?.resultSummary).toBe("Legacy summary");
    }
    expect(openHostHandoffPanel("srv_legacy_omitted", "ws_old")).toBe(false);

    // Legacy host returning unknown RPC errors degrades gracefully without throwing
    expect(
      isHandoffRpcUnsupportedError(new Error("Unknown plugin RPC: team_collab.handoff.detail")),
    ).toBe(true);
    const legacyDetailErr = await callHostHandoffDetail("srv_legacy_rpc_err", {
      workspaceId: "ws_old_2",
      limitEvents: 20,
    });
    expect(legacyDetailErr.supported).toBe(false);
    if (!legacyDetailErr.supported) {
      expect(legacyDetailErr.readOnly).toBe(true);
    }

    const legacyCreateErr = await callHostHandoffCreate("srv_legacy_rpc_err", {
      workspaceId: "ws_old_2",
      targetKind: "team",
      targetTeamId: "qa",
      actionKind: "handoff",
      interruptRunning: false,
    });
    expect(legacyCreateErr.supported).toBe(false);
    if (!legacyCreateErr.supported) {
      expect(legacyCreateErr.readOnly).toBe(true);
    }

    const legacyClaimErr = await callHostHandoffClaim("srv_legacy_rpc_err", {
      workspaceId: "ws_old_2",
      memberId: "bob",
    });
    expect(legacyClaimErr.supported).toBe(false);
    if (!legacyClaimErr.supported) {
      expect(legacyClaimErr.readOnly).toBe(true);
    }

    const legacyAnnErr = await callHostHandoffAnnotate("srv_legacy_rpc_err", {
      workspaceId: "ws_old_2",
      anchorType: "general",
      anchorKey: "general",
      kind: "note",
      body: "Note",
      authorId: "bob",
    });
    expect(legacyAnnErr.supported).toBe(false);
    if (!legacyAnnErr.supported) {
      expect(legacyAnnErr.readOnly).toBe(true);
    }

    const legacyResolveErr = await callHostHandoffResolveAnnotation("srv_legacy_rpc_err", {
      workspaceId: "ws_old_2",
      annotationId: "ann_1",
      status: "resolved",
      actorId: "bob",
    });
    expect(legacyResolveErr.supported).toBe(false);
    if (!legacyResolveErr.supported) {
      expect(legacyResolveErr.readOnly).toBe(true);
    }

    regModern.dispose();
    regLegacyNoMethods.dispose();
    regLegacyRpcError.dispose();
  });

  it("prioritizes stage='handoff' at priority 25 between question (20) and error (30) in federated triage", async () => {
    const baseItem = {
      parentAgentId: null,
      isSubagent: false,
      activeChildCount: 0,
      model: null,
      owner: null,
      attentionReason: null,
      requiresAttention: true,
      stopKind: null,
      asksUser: false,
      nudgeKind: null,
      nudgeQuote: null,
      quotaResetAt: null,
      liveIssue: null,
      todoProgress: null,
      pendingPermissions: [],
      promptPreview: null,
      resultSummary: null,
      changedFiles: null,
      toolCallCount: 0,
      prUrl: null,
      cacheWarmth: null,
      lastTurnEndedAt: null,
      lastUserMessageAt: null,
      activeTurnId: null,
      isRead: false,
      isSnoozed: false,
      snoozeUntil: null,
      acknowledgedIssueKey: null,
    };

    const triageSnapshot: TeamCollabTriageSnapshotOutput = {
      hostId: "srv_triage_handoff",
      revision: "rev_ho_1",
      unchanged: false,
      generatedAt: "2026-11-29T09:00:00.000Z",
      readerKey: "member:alice",
      monitorActive: true,
      handoffs: [],
      cacheWarmth: [],
      budgetStatuses: [],
      counts: {
        permission: 0,
        question: 1,
        handoff: 1,
        error: 1,
        liveIssue: 0,
        unread: 0,
        running: 0,
        delegatedRunning: 0,
        totalActionable: 3,
      },
      items: [
        {
          ...baseItem,
          agentId: "ag_err",
          workspaceId: "ws_err",
          branch: "fix/err",
          title: "Build failed",
          provider: "claude",
          status: "error",
          stage: "error",
          priority: 30,
          lastActivityAt: "2026-11-29T08:59:00.000Z",
        },
        {
          ...baseItem,
          agentId: "handoff:ws_ho",
          workspaceId: "ws_ho",
          branch: "feat/handoff",
          title: "Pending @team:qa handoff",
          provider: "system",
          status: "idle",
          stage: "handoff",
          priority: 25,
          pendingTeam: {
            teamId: "qa",
            handoffId: "ho_9",
            status: "handed_off",
            fromOwnerId: "alice",
            fromOwnerName: "Alice",
            fromTeamId: "fe",
            assignedAt: "2026-11-29T08:55:00.000Z",
          },
          handoffStatus: "handed_off",
          openAnnotationCount: 2,
          openActionRequiredCount: 1,
          lastActivityAt: "2026-11-29T08:55:00.000Z",
        },
        {
          ...baseItem,
          agentId: "ag_q",
          workspaceId: "ws_q",
          branch: "feat/q",
          title: "Need schema confirmation",
          provider: "claude",
          status: "idle",
          stage: "question",
          priority: 20,
          asksUser: true,
          lastActivityAt: "2026-11-29T08:50:00.000Z",
        },
      ],
    };

    const reg = registerTeamCollabHost({
      hostId: "srv_triage_handoff",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_triage_handoff"),
      fetchTriageSnapshot: async () => triageSnapshot,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const res = await fetchFederatedTriageSnapshot({
      hosts: getTeamCollabHosts(),
      hostLabels: new Map([["srv_triage_handoff", "Local Node"]]),
      memberId: "alice",
    });

    expect(res.items.map((item) => item.stage)).toEqual(["question", "handoff", "error"]);
    expect(res.counts.question).toBe(1);
    expect(res.counts.handoff).toBe(1);
    expect(res.counts.error).toBe(1);
    expect(res.counts.totalActionable).toBe(3);

    reg.dispose();
  });

  it("merges byWorkspace, byModel, hourlySeries, efficiency, and scoped exports across federated hosts", async () => {
    const usageA: TeamCollabUsageQueryOutput = {
      totals: {
        turns: 2,
        completedTurns: 1,
        failedTurns: 1,
        inputTokens: 1000,
        cachedInputTokens: 400,
        outputTokens: 200,
        totalCostUsd: 0.2,
        durationMs: 4000,
        commitCount: 1,
      },
      byMember: [
        {
          ownerId: "alice",
          ownerName: "Alice",
          ownerEmail: "alice@team.local",
          kind: "member",
          turns: 2,
          completedTurns: 1,
          failedTurns: 1,
          inputTokens: 1000,
          cachedInputTokens: 400,
          outputTokens: 200,
          totalCostUsd: 0.2,
          durationMs: 4000,
          commitCount: 1,
          models: [],
        },
      ],
      dailySeries: [
        {
          date: "2026-11-30",
          ownerId: "alice",
          ownerName: "Alice",
          kind: "member",
          turns: 2,
          completedTurns: 1,
          failedTurns: 1,
          inputTokens: 1000,
          cachedInputTokens: 400,
          outputTokens: 200,
          totalCostUsd: 0.2,
          durationMs: 4000,
        },
      ],
      hourlySeries: Array.from({ length: 24 }, (_, hour) => ({
        hour,
        turns: hour === 9 ? 2 : 0,
        completedTurns: hour === 9 ? 1 : 0,
        failedTurns: hour === 9 ? 1 : 0,
        inputTokens: hour === 9 ? 1000 : 0,
        cachedInputTokens: hour === 9 ? 400 : 0,
        outputTokens: hour === 9 ? 200 : 0,
        totalCostUsd: hour === 9 ? 0.2 : 0,
        durationMs: hour === 9 ? 4000 : 0,
      })),
      byWorkspace: [
        {
          workspaceId: "ws_shared",
          branch: "feat/shared",
          ownerId: "alice",
          ownerName: "Alice",
          turns: 2,
          completedTurns: 1,
          failedTurns: 1,
          inputTokens: 1000,
          cachedInputTokens: 400,
          outputTokens: 200,
          totalCostUsd: 0.2,
          durationMs: 4000,
          zeroChangeTurns: 1,
        },
      ],
      byModel: [
        {
          provider: "claude",
          model: "claude-sonnet-4-5",
          turns: 2,
          completedTurns: 1,
          failedTurns: 1,
          inputTokens: 1000,
          cachedInputTokens: 400,
          outputTokens: 200,
          totalCostUsd: 0.2,
          durationMs: 4000,
        },
      ],
      efficiency: {
        cacheEligibleInputTokens: 1000,
        cachedInputTokens: 400,
        cacheHitRatePct: 40,
        failedTurns: 1,
        failedCostUsd: 0.1,
        canceledTurns: 0,
        zeroChangeHighCostTurns: 1,
        zeroChangeCostUsd: 0.1,
      },
      recentTurns: [],
      hasMoreTurns: true,
      totalMatchingTurns: 25,
    };

    const usageB: TeamCollabUsageQueryOutput = {
      totals: {
        turns: 1,
        completedTurns: 1,
        failedTurns: 0,
        inputTokens: 500,
        cachedInputTokens: 400,
        outputTokens: 100,
        totalCostUsd: 0,
        durationMs: 1500,
        commitCount: 2,
      },
      byMember: [],
      dailySeries: [],
      hourlySeries: Array.from({ length: 24 }, (_, hour) => ({
        hour,
        turns: hour === 9 ? 1 : 0,
        completedTurns: hour === 9 ? 1 : 0,
        failedTurns: 0,
        inputTokens: hour === 9 ? 500 : 0,
        cachedInputTokens: hour === 9 ? 400 : 0,
        outputTokens: hour === 9 ? 100 : 0,
        totalCostUsd: 0,
        durationMs: hour === 9 ? 1500 : 0,
      })),
      byWorkspace: [
        {
          workspaceId: "ws_shared",
          branch: "feat/shared",
          ownerId: "bob",
          ownerName: "Bob",
          turns: 1,
          completedTurns: 1,
          failedTurns: 0,
          inputTokens: 500,
          cachedInputTokens: 400,
          outputTokens: 100,
          totalCostUsd: 0,
          durationMs: 1500,
          zeroChangeTurns: 0,
        },
      ],
      byModel: [
        {
          provider: "codex",
          model: "gpt-5.3-sub",
          turns: 1,
          completedTurns: 1,
          failedTurns: 0,
          inputTokens: 500,
          cachedInputTokens: 400,
          outputTokens: 100,
          totalCostUsd: 0,
          durationMs: 1500,
        },
      ],
      efficiency: {
        cacheEligibleInputTokens: 500,
        cachedInputTokens: 400,
        cacheHitRatePct: 80,
        failedTurns: 0,
        failedCostUsd: 0,
        canceledTurns: 0,
        zeroChangeHighCostTurns: 0,
        zeroChangeCostUsd: 0,
      },
      recentTurns: [],
      hasMoreTurns: false,
      totalMatchingTurns: 1,
    };

    const exportJsonB: TeamCollabUsageExportOutput = {
      format: "json",
      filename: "b.json",
      rowCount: 1,
      content: JSON.stringify({
        turns: [
          {
            turnId: "t_b1",
            timestamp: "2026-11-30T01:10:00.000Z",
            ownerId: "bob",
            ownerName: "Bob",
            workspaceId: "ws_shared",
            branch: "feat/shared",
            agentId: "ag_b1",
            provider: "codex",
            model: "gpt-5.3-sub",
            durationMs: 1500,
            inputTokens: 500,
            cachedInputTokens: 400,
            outputTokens: 100,
            costUsd: 0,
            outcome: "completed",
            promptPreview: "Sub prompt B",
          },
        ],
      }),
      truncated: false,
    };

    const regA = registerTeamCollabHost({
      hostId: "srv_u_a",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_u_a"),
      fetchUsageLedger: async () => usageA,
      exportUsageLedger: async (input) => ({
        format: input?.format ?? "csv",
        filename: `a-${input?.scope ?? "rollups"}.${input?.format ?? "csv"}`,
        rowCount: 1,
        content: JSON.stringify({
          turns: [
            {
              turnId: "t_a1",
              timestamp: "2026-11-30T01:20:00.000Z",
              ownerId: "alice",
              ownerName: "Alice",
              workspaceId: "ws_shared",
              branch: "feat/shared",
              agentId: "ag_a1",
              provider: "claude",
              model: "claude-sonnet-4-5",
              durationMs: 4000,
              inputTokens: 1000,
              cachedInputTokens: 400,
              outputTokens: 200,
              costUsd: 0.2,
              outcome: "completed",
              promptPreview: "Prompt A",
            },
          ],
        }),
        truncated: false,
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });
    const regB = registerTeamCollabHost({
      hostId: "srv_u_b",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_u_b"),
      fetchUsageLedger: async () => usageB,
      exportUsageLedger: async () => exportJsonB,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const merged = await fetchFederatedUsageLedger({
      hosts: getTeamCollabHosts(),
      hostLabels: new Map([
        ["srv_u_a", "Node A"],
        ["srv_u_b", "Node B"],
      ]),
      query: { fromDate: "2026-11-30", toDate: "2026-11-30" },
    });

    expect(merged.totals.turns).toBe(3);
    expect(merged.hasMoreTurns).toBe(true);
    expect(merged.totalMatchingTurns).toBe(26);
    expect(merged.hourlySeries?.[9]?.turns).toBe(3);
    expect(merged.byWorkspace).toHaveLength(2);
    expect(merged.byModel).toHaveLength(2);
    expect(merged.efficiency?.cacheHitRatePct).toBeCloseTo((800 / 1500) * 100, 1);

    const exportedTurnsCsv = await exportFederatedUsageLedger({
      hosts: getTeamCollabHosts(),
      hostLabels: new Map([
        ["srv_u_a", "Node A"],
        ["srv_u_b", "Node B"],
      ]),
      query: { fromDate: "2026-11-30", toDate: "2026-11-30" },
      scope: "turns",
      format: "csv",
    });
    expect(exportedTurnsCsv.rowCount).toBe(2);
    expect(exportedTurnsCsv.content).toContain("Prompt A");
    expect(exportedTurnsCsv.content).toContain("Sub prompt B");

    const exportedTurnsJson = await exportFederatedUsageLedger({
      hosts: getTeamCollabHosts(),
      hostLabels: new Map([
        ["srv_u_a", "Node A"],
        ["srv_u_b", "Node B"],
      ]),
      query: { fromDate: "2026-11-30", toDate: "2026-11-30" },
      scope: "turns",
      format: "json",
    });
    expect(exportedTurnsJson.rowCount).toBe(2);
    expect(exportedTurnsJson.content).toContain("t_a1");
    expect(exportedTurnsJson.content).toContain("t_b1");

    regA.dispose();
    regB.dispose();
  });

  it("merges federated audit events across upgraded hosts and gracefully degrades legacy hosts without audit RPC", async () => {
    const auditOut: TeamCollabAuditQueryOutput = {
      events: [
        {
          auditId: "aud_1",
          timestamp: "2026-11-30T08:00:00.000Z",
          date: "2026-11-30",
          category: "permission",
          action: "permission.approved",
          riskLevel: "high",
          actorSource: "in_place_ui",
          actorId: "alice",
          actorName: "Alice",
          deviceReaderId: null,
          targetOwnerId: null,
          targetOwnerName: null,
          workspaceId: null,
          agentId: null,
          requestId: null,
          isCrossMember: false,
          isPersistent: true,
          summary: "Approved Bash permanently",
          detail: null,
        },
      ],
      totalCount: 1,
      hasMore: false,
      countsByRisk: { high: 1, medium: 0, info: 0 },
    };

    const regFull = registerTeamCollabHost({
      hostId: "srv_aud_full",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_aud_full"),
      fetchAuditEvents: async () => auditOut,
      exportAuditEvents: async (input) => ({
        format: input?.format ?? "json",
        filename: "audit.json",
        rowCount: 1,
        content: JSON.stringify({ events: auditOut.events }),
        truncated: false,
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });
    const regLegacy = registerTeamCollabHost({
      hostId: "srv_aud_legacy",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_aud_legacy"),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });
    const regOffline = registerTeamCollabHost({
      hostId: "srv_aud_offline",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_aud_offline"),
      fetchAuditEvents: async () => {
        throw new Error("connect ECONNREFUSED");
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const hostLabels = new Map([
      ["srv_aud_full", "Upgraded Node"],
      ["srv_aud_legacy", "Legacy Node"],
      ["srv_aud_offline", "Offline Node"],
    ]);

    const res = await fetchFederatedAuditEvents({
      hosts: getTeamCollabHosts(),
      hostLabels,
      query: { limit: 20 },
    });
    expect(res.events).toHaveLength(1);
    expect(res.events[0]?.hostLabel).toBe("Upgraded Node");
    expect(res.countsByRisk.high).toBe(1);
    expect(res.hostStatuses.find((h) => h.hostId === "srv_aud_legacy")?.mode).toBe("basic");
    expect(res.hostStatuses.find((h) => h.hostId === "srv_aud_legacy")?.error).toBeNull();
    expect(res.hostStatuses.find((h) => h.hostId === "srv_aud_offline")?.error).toContain(
      "ECONNREFUSED",
    );

    const exportedCsv = await exportFederatedAuditEvents({
      hosts: getTeamCollabHosts(),
      hostLabels,
      query: {},
      format: "csv",
    });
    expect(exportedCsv.rowCount).toBe(1);
    expect(exportedCsv.content).toContain("aud_1");
    expect(exportedCsv.content).toContain("srv_aud_full");

    regFull.dispose();
    regLegacy.dispose();
    regOffline.dispose();
  });

  it("coalesces concurrent fetchSnapshot calls per host and suppresses emits when snapshot content is unchanged", async () => {
    let fetchCount = 0;
    let resolveFetch: ((snap: TeamCollabSidebarSnapshotOutput) => void) | null = null;
    const reg = registerTeamCollabHost({
      hostId: "srv_dedup",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: () => {
        fetchCount += 1;
        return new Promise<TeamCollabSidebarSnapshotOutput>((resolve) => {
          resolveFetch = resolve;
        });
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const listener = vi.fn();
    const unsub = subscribeTeamCollabHosts(listener);

    // Concurrent calls share one in-flight RPC
    const p1 = refreshHostSnapshot("srv_dedup");
    const p2 = refreshHostSnapshot("srv_dedup");
    expect(fetchCount).toBe(1);

    resolveFetch!(makeSnapshot("srv_dedup"));
    await Promise.all([p1, p2]);
    const snapAfterFirst = getTeamCollabHosts();
    expect(listener).toHaveBeenCalledTimes(1);

    // Second fetch with identical content does NOT emit or change array reference
    const p3 = refreshHostSnapshot("srv_dedup");
    expect(fetchCount).toBe(2);
    resolveFetch!(makeSnapshot("srv_dedup"));
    await p3;
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getTeamCollabHosts()).toBe(snapAfterFirst);

    // Third fetch with different content DOES emit
    const p4 = refreshHostSnapshot("srv_dedup");
    resolveFetch!({
      ...makeSnapshot("srv_dedup"),
      memberToday: [{ ownerId: "alice", turnsToday: 3, costTodayUsd: 0.75 }],
    });
    await p4;
    expect(listener).toHaveBeenCalledTimes(2);
    expect(getTeamCollabHosts()).not.toBe(snapAfterFirst);

    unsub();
    reg.dispose();
  });

  it("does not re-enter fetch loop when notifyRosterUpdated fires with usePeriodicHostSnapshotRefresh", async () => {
    vi.useFakeTimers();
    resetRemoteWorkspacesForTests();
    let fetchCountA = 0;
    let fetchCountB = 0;

    const regA = registerTeamCollabHost({
      hostId: "srv_r1",
      latestSnapshot: makeSnapshot("srv_r1"),
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => {
        fetchCountA += 1;
        return {
          ...makeSnapshot("srv_r1"),
          memberToday: [{ ownerId: "alice", turnsToday: fetchCountA, costTodayUsd: 0.1 }],
        };
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const regB = registerTeamCollabHost({
      hostId: "srv_r2",
      latestSnapshot: makeSnapshot("srv_r2"),
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => {
        fetchCountB += 1;
        return {
          ...makeSnapshot("srv_r2"),
          memberToday: [{ ownerId: "alice", turnsToday: fetchCountB, costTodayUsd: 0.2 }],
        };
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    function ProbeHarness() {
      usePeriodicHostSnapshotRefresh(30_000);
      return null;
    }

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(ProbeHarness));
      });
      expect(fetchCountA).toBe(0);
      expect(fetchCountB).toBe(0);

      await act(async () => {
        notifyRosterUpdated();
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });

      expect(fetchCountA).toBe(1);
      expect(fetchCountB).toBe(1);
    } finally {
      await act(async () => {
        renderer?.unmount();
      });
      regA.dispose();
      regB.dispose();
      resetRemoteWorkspacesForTests();
      vi.useRealTimers();
    }
  });

  it("shares a single periodic snapshot polling timer across multiple mounted consumers", async () => {
    vi.useFakeTimers();
    resetRemoteWorkspacesForTests();
    let fetchCount = 0;

    const reg = registerTeamCollabHost({
      hostId: "srv_shared_poll",
      latestSnapshot: makeSnapshot("srv_shared_poll"),
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => {
        fetchCount += 1;
        return makeSnapshot("srv_shared_poll");
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    function Consumer() {
      usePeriodicHostSnapshotRefresh(30_000);
      return null;
    }

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(
            React.Fragment,
            null,
            React.createElement(Consumer),
            React.createElement(Consumer),
            React.createElement(Consumer),
          ),
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(fetchCount).toBe(1);
    } finally {
      await act(async () => {
        renderer?.unmount();
      });
      reg.dispose();
      resetRemoteWorkspacesForTests();
      vi.useRealTimers();
    }
  });

  it("useSidebarPreferenceSelector ignores unrelated preference updates", async () => {
    resetSidebarPreferencesForTests();
    let groupByRenderCount = 0;
    let soundRenderCount = 0;
    let lastGroupBy = "";

    function GroupByOnlyConsumer() {
      groupByRenderCount += 1;
      lastGroupBy = useSidebarPreferenceSelector((p) => p.groupBy);
      return null;
    }

    function SoundOnlyConsumer() {
      soundRenderCount += 1;
      useSoundPreferences();
      return null;
    }

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(
            React.Fragment,
            null,
            React.createElement(GroupByOnlyConsumer),
            React.createElement(SoundOnlyConsumer),
          ),
        );
      });
      const initialGroupByRenders = groupByRenderCount;
      const initialSoundRenders = soundRenderCount;
      expect(lastGroupBy).toBe("owner");

      // Changing soundPrefs must NOT re-render a consumer subscribed only to groupBy
      await act(async () => {
        updateSidebarPreferences({
          soundPrefs: {
            ...getSidebarPreferences().soundPrefs,
            muted: true,
          },
        });
      });
      expect(groupByRenderCount).toBe(initialGroupByRenders);
      expect(soundRenderCount).toBeGreaterThan(initialSoundRenders);
      const afterSoundUpdateRenders = soundRenderCount;

      // Changing groupBy SHOULD re-render GroupByOnlyConsumer but MUST NOT re-render SoundOnlyConsumer
      await act(async () => {
        updateSidebarPreferences({ groupBy: "project" });
      });
      expect(groupByRenderCount).toBeGreaterThan(initialGroupByRenders);
      expect(lastGroupBy).toBe("project");
      expect(soundRenderCount).toBe(afterSoundUpdateRenders);
    } finally {
      await act(async () => {
        renderer?.unmount();
      });
      resetSidebarPreferencesForTests();
    }
  });

  it("forwards getBotInbox, batchArchiveBotThreads, and openHostBotWorkbench inspectorTab through host registry", async () => {
    const inboxCalls: Array<Record<string, unknown>> = [];
    const batchCalls: Array<Record<string, unknown>> = [];
    const openCalls: Array<Record<string, unknown>> = [];

    const reg = registerTeamCollabHost({
      hostId: "srv_bot_reg",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_bot_reg"),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      getBotInbox: async (input) => {
        inboxCalls.push((input ?? {}) as Record<string, unknown>);
        return {
          hostId: "srv_bot_reg",
          pendingEvolution: [],
          needsInput: [],
          activities: [],
        };
      },
      batchArchiveBotThreads: async (input) => {
        batchCalls.push(input as unknown as Record<string, unknown>);
        return {
          ok: true,
          archivedThreadIds: ["thr_1"],
          failed: [],
          activeThreads: [],
          archivedThreads: [],
        };
      },
      openBotWorkbench: (params) => {
        openCalls.push(params as unknown as Record<string, unknown>);
      },
      getBotTopology: async () => ({
        hostId: "srv_bot_reg",
        generatedAt: "2026-12-18T12:00:00.000Z",
        members: [],
        triggers: [],
        bots: [],
        workspaceGroups: [],
        edges: [],
        rootTaskChoices: [],
      }),
      getBotTaskFlow: async (input) => ({
        hostId: "srv_bot_reg",
        generatedAt: "2026-12-18T12:00:00.000Z",
        rootTaskId: input.rootTaskId ?? input.rootTaskIds?.[0] ?? "",
        rootTask: null,
        tasks: [],
        edges: [],
        lanes: [],
        rootTaskIds: input.rootTaskIds ?? (input.rootTaskId ? [input.rootTaskId] : []),
      }),
      listBotTasks: async (input) => {
        openCalls.push({ kind: "listTasks", ...input });
        return {
          hostId: "srv_bot_reg",
          tasks: [],
          counts: {
            total: 0,
            active: 0,
            pending: 0,
            inProgress: 0,
            waiting: 0,
            blocked: 0,
            done: 0,
            cancelled: 0,
            driftAlert: 0,
            pendingConfirm: 0,
            waitingPermission: 0,
            receivedActive: 0,
            outboundActive: 0,
          },
          legacyUnlinkedDelegations: [],
        };
      },
      openBotGraph: (params) => {
        openCalls.push({ kind: "graph", ...params });
      },
      openBotTasks: (params) => {
        openCalls.push({ kind: "tasks", ...params });
      },
    });

    try {
      const entry = getTeamCollabHostEntry("srv_bot_reg");
      expect(entry).not.toBeNull();

      const inboxRes = await entry!.getBotInbox?.({ actorMemberId: "jerry", sinceHours: 12 });
      expect(inboxRes?.hostId).toBe("srv_bot_reg");
      expect(inboxCalls).toEqual([{ actorMemberId: "jerry", sinceHours: 12 }]);

      const batchRes = await entry!.batchArchiveBotThreads?.({
        botId: "ops-bot",
        actorMemberId: "jerry",
        mode: { kind: "settled" },
        reason: "user",
      });
      expect(batchRes?.archivedThreadIds).toEqual(["thr_1"]);
      expect(batchCalls).toEqual([
        {
          botId: "ops-bot",
          actorMemberId: "jerry",
          mode: { kind: "settled" },
          reason: "user",
        },
      ]);

      const opened = openHostBotWorkbench({
        hostId: "srv_bot_reg",
        botId: "ops-bot",
        threadId: "thr_main",
        actorMemberId: "jerry",
        inspectorTab: "soul",
        tasksDirection: "outbound",
        focusTaskId: "tsk_1",
      });
      expect(opened).toBe(true);
      expect(openCalls).toEqual([
        {
          hostId: "srv_bot_reg",
          botId: "ops-bot",
          threadId: "thr_main",
          actorMemberId: "jerry",
          inspectorTab: "soul",
          tasksDirection: "outbound",
          focusTaskId: "tsk_1",
        },
      ]);

      const graphTopo = await entry!.getBotTopology?.({ actorMemberId: "jerry" });
      expect(graphTopo?.hostId).toBe("srv_bot_reg");
      const graphFlow = await entry!.getBotTaskFlow?.({
        actorMemberId: "jerry",
        rootTaskId: "tsk_root",
      });
      expect(graphFlow?.rootTaskId).toBe("tsk_root");
      const multiFlow = await entry!.getBotTaskFlow?.({
        actorMemberId: "jerry",
        rootTaskIds: ["tsk_r1", "tsk_r2"],
      });
      expect(multiFlow?.rootTaskIds).toEqual(["tsk_r1", "tsk_r2"]);
      await entry!.listBotTasks?.({
        actorMemberId: "jerry",
        direction: "outbound",
      });
      expect(openCalls[1]).toEqual({
        kind: "listTasks",
        actorMemberId: "jerry",
        direction: "outbound",
      });
      const openedGraph = openHostBotGraph({
        hostId: "srv_bot_reg",
        tab: "task_flow",
        rootTaskId: "tsk_root",
        rootTaskIds: ["tsk_r1", "tsk_r2"],
        actorMemberId: "jerry",
      });
      expect(openedGraph).toBe(true);
      expect(openCalls[2]).toEqual({
        kind: "graph",
        hostId: "srv_bot_reg",
        tab: "task_flow",
        rootTaskId: "tsk_root",
        rootTaskIds: ["tsk_r1", "tsk_r2"],
        actorMemberId: "jerry",
      });

      const openedTasks = openHostBotTasks({
        hostId: "srv_bot_reg",
        botId: "ops-bot",
        direction: "outbound",
        focusTaskId: "tsk_42",
        actorMemberId: "jerry",
      });
      expect(openedTasks).toBe(true);
      expect(openCalls[3]).toEqual({
        kind: "tasks",
        hostId: "srv_bot_reg",
        botId: "ops-bot",
        direction: "outbound",
        focusTaskId: "tsk_42",
        actorMemberId: "jerry",
      });

      // Fallback when hostId omitted or target lacks openBotTasks
      expect(openHostBotTasks()).toBe(true);
      expect(openCalls[4]).toEqual({ kind: "tasks" });
      expect(openHostBotTasks({ hostId: "srv_missing", actorMemberId: "alice" })).toBe(true);
      expect(openCalls[5]).toEqual({
        kind: "tasks",
        hostId: "srv_missing",
        actorMemberId: "alice",
      });
    } finally {
      reg.dispose();
    }
    expect(openHostBotTasks({ hostId: "srv_bot_reg" })).toBe(false);
  });

  it("caches bot names per host with botId fallback via listBots, getBot, and openHostBotWorkbench", async () => {
    clearCachedBotNames();
    const reg = registerTeamCollabHost({
      hostId: "srv_cache_a",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => {
        throw new Error("unused");
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      listBots: async () => ({
        hostId: "srv_cache_a",
        bots: [
          {
            hostId: "srv_cache_a",
            bot: { id: "bot-1", name: "Alpha on A" },
          } as never,
        ],
      }),
      getBot: async () => ({
        found: true,
        summary: {
          hostId: "srv_cache_b",
          bot: { id: "bot-1", name: "Alpha on B" },
        } as never,
      }),
      openBotWorkbench: () => {},
    });

    try {
      const entry = getTeamCollabHostEntry("srv_cache_a")!;
      await entry.listBots!({});
      expect(getCachedBotName("srv_cache_a", "bot-1")).toBe("Alpha on A");
      expect(getCachedBotName(undefined, "bot-1")).toBe("Alpha on A");
      expect(getCachedBotName("srv_unknown", "bot-1")).toBe("Alpha on A");

      await entry.getBot!({ botId: "bot-1" });
      expect(getCachedBotName("srv_cache_a", "bot-1")).toBe("Alpha on A");
      expect(getCachedBotName("srv_cache_b", "bot-1")).toBe("Alpha on B");
      expect(getCachedBotName(null, "bot-1")).toBe("Alpha on B");

      openHostBotWorkbench({
        hostId: "srv_cache_c",
        botId: "bot-2",
        botName: "  Gamma  ",
      });
      expect(getCachedBotName("srv_cache_c", "bot-2")).toBe("Gamma");
      expect(getCachedBotName("other", "bot-2")).toBe("Gamma");

      cacheBotName("srv_cache_c", "bot-2", "Gamma Updated");
      expect(getCachedBotName("srv_cache_c", "bot-2")).toBe("Gamma Updated");

      clearCachedBotNames();
      expect(getCachedBotName("srv_cache_a", "bot-1")).toBeNull();
      expect(getCachedBotName("srv_cache_c", "bot-2")).toBeNull();
    } finally {
      reg.dispose();
    }
  });

  it("merges partial workspaceBots, keys in-flight full snapshots by actor, and drops out-of-order responses", async () => {
    const makeBaseSnap = (
      workspaceBots: TeamCollabSidebarSnapshotOutput["workspaceBots"],
      botCatalog?: TeamCollabSidebarSnapshotOutput["botCatalog"],
    ): TeamCollabSidebarSnapshotOutput => ({
      hostId: "srv_bot_race",
      members: [],
      policies: { ...DEFAULT_TEAM_COLLAB_SETTINGS },
      memberToday: [],
      workspaceUsage: [],
      workspaceGuards: [],
      workspaceBots,
      ...(botCatalog !== undefined ? { botCatalog } : {}),
      labelColors: [],
      savedViews: [],
      memberPrefs: [],
    });

    let resolveAlice!: (snap: TeamCollabSidebarSnapshotOutput) => void;
    let resolveBob!: (snap: TeamCollabSidebarSnapshotOutput) => void;
    const callActors: Array<string | null | undefined> = [];

    const reg = registerTeamCollabHost({
      hostId: "srv_bot_race",
      latestSnapshot: makeBaseSnap(
        [
          {
            workspaceId: "ws_keep",
            participants: [
              {
                botId: "keep-bot",
                hasActiveAgent: false,
                activeAgentLastActivityAt: null,
                hasActiveTask: true,
                activeTaskUpdatedAt: "2026-12-01T10:00:00.000Z",
                firstSeenAt: "2026-12-01T09:00:00.000Z",
                lastActivityAt: "2026-12-01T10:00:00.000Z",
                isDeleted: false,
              },
            ],
          },
          {
            workspaceId: "ws_replace",
            participants: [
              {
                botId: "old-bot",
                hasActiveAgent: false,
                activeAgentLastActivityAt: null,
                hasActiveTask: false,
                activeTaskUpdatedAt: null,
                firstSeenAt: "2026-12-01T08:00:00.000Z",
                lastActivityAt: "2026-12-01T08:00:00.000Z",
                isDeleted: false,
              },
            ],
          },
        ],
        [
          {
            botId: "keep-bot",
            name: "Keep Bot",
            scope: "team",
            ownerMemberId: "alice",
          },
        ],
      ),
      latestSnapshotActorKey: "alice",
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      assignWorkspace: async (wsId) => ({
        workspaceId: wsId,
        owner: null,
        gitConfigured: false,
        isWorktree: false,
      }),
      fetchSnapshot: async (wsIds, options) => {
        callActors.push(options?.actorMemberId);
        if (wsIds && wsIds.length > 0) {
          return makeBaseSnap([
            {
              workspaceId: "ws_replace",
              participants: [
                {
                  botId: "new-bot",
                  hasActiveAgent: true,
                  activeAgentLastActivityAt: "2026-12-01T12:00:00.000Z",
                  hasActiveTask: false,
                  activeTaskUpdatedAt: null,
                  firstSeenAt: "2026-12-01T11:00:00.000Z",
                  lastActivityAt: "2026-12-01T12:00:00.000Z",
                  isDeleted: false,
                },
              ],
            },
          ]);
        }
        return new Promise<TeamCollabSidebarSnapshotOutput>((resolve) => {
          if (options?.actorMemberId === "alice") {
            resolveAlice = resolve;
          } else {
            resolveBob = resolve;
          }
        });
      },
    });

    try {
      // 1. Partial snapshot merges workspaceBots by workspaceId and preserves botCatalog
      await reg.entry.fetchSnapshot(["ws_replace"], { actorMemberId: "alice" });
      const afterPartial = getTeamCollabHostEntry("srv_bot_race")?.latestSnapshot;
      expect(
        afterPartial?.workspaceBots?.map((w) => [w.workspaceId, w.participants[0]?.botId]),
      ).toEqual([
        ["ws_keep", "keep-bot"],
        ["ws_replace", "new-bot"],
      ]);
      expect(afterPartial?.botCatalog?.map((b) => b.botId)).toEqual(["keep-bot"]);

      // 2. Concurrent fetches for alice and bob do NOT coalesce, and out-of-order alice reply is dropped
      const pAlice = reg.entry.fetchSnapshot(undefined, { actorMemberId: "alice" });
      const pBob = reg.entry.fetchSnapshot(undefined, { actorMemberId: "bob" });
      expect(pAlice).not.toBe(pBob);
      expect(callActors).toEqual(["alice", "alice", "bob"]);

      // Bob finishes first (newer seq), then Alice finishes later (older seq)
      resolveBob(
        makeBaseSnap(
          [
            {
              workspaceId: "ws_bob",
              participants: [],
            },
          ],
          [],
        ),
      );
      await pBob;
      expect(getTeamCollabHostEntry("srv_bot_race")?.latestSnapshotActorKey).toBe("bob");
      expect(
        getTeamCollabHostEntry("srv_bot_race")?.latestSnapshot?.workspaceBots?.map(
          (w) => w.workspaceId,
        ),
      ).toEqual(["ws_bob"]);

      resolveAlice(
        makeBaseSnap(
          [
            {
              workspaceId: "ws_stale_alice",
              participants: [],
            },
          ],
          [
            {
              botId: "alice-secret",
              name: "Alice Secret",
              scope: "personal",
              ownerMemberId: "alice",
            },
          ],
        ),
      );
      await pAlice;
      expect(getTeamCollabHostEntry("srv_bot_race")?.latestSnapshotActorKey).toBe("bob");
      expect(getTeamCollabHostEntry("srv_bot_race")?.latestSnapshot?.botCatalog).toEqual([]);
    } finally {
      reg.dispose();
    }
  });
});
