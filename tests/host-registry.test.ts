import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  type TeamCollabSidebarSnapshotOutput,
} from "../shared/contracts.js";
import {
  getTeamCollabHostEntry,
  getTeamCollabHosts,
  placeTeamCollabSidebar,
  refreshHostSnapshot,
  registerTeamCollabHost,
  resetTeamCollabHostRegistry,
} from "../client/host-registry.js";
import { createWorkspaceHistory } from "../client/sidebar-history.js";
import {
  getSidebarPreferences,
  readLocalHostIds,
  resetSidebarPreferencesForTests,
  SIDEBAR_PREFS_STORAGE_KEY,
  toggleCollapsedGroup,
  togglePinnedWorkspace,
  updateSidebarPreferences,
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
      waitMs: 1500,
      addSidebar: () => {
        activeSidebars += 1;
        events.push("mount:remote");
        return () => {
          activeSidebars -= 1;
          events.push("unmount:remote");
        };
      },
    });

    // Remote waits for up to waitMs for a local host
    expect(activeSidebars).toBe(0);

    const cleanupLocal = placeTeamCollabSidebar({
      getHostId: () => localHostId,
      subscribeHost: (cb) => {
        localListeners.add(cb);
        return () => localListeners.delete(cb);
      },
      localHosts: new Set(["srv_z_local"]),
      waitMs: 1500,
      addSidebar: () => {
        activeSidebars += 1;
        events.push("mount:local");
        return () => {
          activeSidebars -= 1;
          events.push("unmount:local");
        };
      },
    });

    // Local resolves its hostId at 300ms (before 1500ms timeout) -> wins immediately!
    vi.advanceTimersByTime(300);
    localHostId = "srv_z_local";
    for (const cb of localListeners) cb();

    expect(activeSidebars).toBe(1);
    expect(events).toEqual(["mount:local"]);

    // Advancing past waitMs does NOT mount a second sidebar
    vi.advanceTimersByTime(2000);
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

  it("falls back to lexicographically first non-null remote host after waitMs when no local host exists", () => {
    const mounted: string[] = [];

    const cleanupZ = placeTeamCollabSidebar({
      getHostId: () => "srv_z_remote",
      subscribeHost: () => () => {},
      localHosts: new Set(["srv_local_absent"]),
      waitMs: 1500,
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
      waitMs: 1500,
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
      waitMs: 1500,
      addSidebar: () => {
        mounted.push("null_host");
        return () => {};
      },
    });

    vi.advanceTimersByTime(1499);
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
      groupBy: "owner",
      sortBy: "recent",
      pinnedKeys: [],
      collapsedGroups: [],
      titleLines: 1,
      stickyHeaders: true,
      useBracketHistoryShortcuts: false,
    });

    updateSidebarPreferences({ groupBy: "project", titleLines: 2 });
    togglePinnedWorkspace('["srv_local","ws_1"]');
    toggleCollapsedGroup("owner:bot");

    expect(getSidebarPreferences()).toMatchObject({
      groupBy: "project",
      titleLines: 2,
      pinnedKeys: ['["srv_local","ws_1"]'],
      collapsedGroups: ["owner:bot"],
    });

    togglePinnedWorkspace('["srv_local","ws_1"]');
    expect(getSidebarPreferences().pinnedKeys).toEqual([]);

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
});
