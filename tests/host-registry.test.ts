import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contributeServer from "../index.server.js";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  teamCollabMemberUpsertRpc,
  teamCollabSidebarSnapshotRpc,
  teamCollabUsageQueryRpc,
  type TeamCollabSettings,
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
