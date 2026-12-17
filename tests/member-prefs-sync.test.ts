import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contributeServer from "../index.server.js";
import {
  getTeamCollabHosts,
  registerTeamCollabHost,
  resetTeamCollabHostRegistry,
  type TeamCollabHostEntry,
} from "../client/host-registry.js";
import {
  flushMemberPrefsSyncForTests,
  publishPrimaryBotPreference,
  reconcileMemberPrefsForSession,
  resetMemberPrefsSyncForTests,
  saveCrossHostMemberPrefs,
} from "../client/member-prefs-sync.js";
import {
  bindSidebarDeviceSettingsBridge,
  flushSidebarPreferencesWritesForTests,
  getSidebarPreferences,
  resetSidebarPreferencesForTests,
  setDefaultMemberId,
  togglePinnedBot,
  togglePinnedWorkspace,
  updateBotDockOrder,
  updateSidebarPreferences,
} from "../client/web.js";
import { MemberPrefsStore } from "../server/member-prefs-store.js";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  isIncomingTimestampStrictlyNewer,
  mergeMemberSyncedPreferences,
  mergeMemberSyncedPreferencesAcrossHosts,
  nextMonotonicIsoTimestamp,
  OFFLINE_MEMBER_PREFS_STASH_MAX_ENTRIES,
  teamCollabSidebarMemberPrefsSetRpc,
  teamCollabSidebarSnapshotRpc,
  upsertOfflineMemberPrefsStash,
  type MemberSyncedPreferences,
  type OfflineMemberPrefsStashEntry,
  type SidebarDevicePreferences,
  type TeamCollabSettings,
  type TeamCollabSidebarSnapshotOutput,
} from "../shared/contracts.js";

function makeMemberPrefs(
  overrides: Partial<MemberSyncedPreferences> & { memberId: string },
): MemberSyncedPreferences {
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
    updatedAt: overrides.updatedAt ?? "2026-12-17T00:00:00.000Z",
    ...overrides,
  };
}

function makeSnapshot(
  hostId: string,
  memberPrefs: MemberSyncedPreferences[] = [],
): TeamCollabSidebarSnapshotOutput {
  return {
    hostId,
    members: [
      { id: "alice", name: "Alice", email: "alice@team.local", enabled: true },
      { id: "bob", name: "Bob", email: "bob@team.local", enabled: true },
    ],
    policies: {
      enforceWorktreeOnCreate: true,
      blockUnclaimedGitCommitPush: true,
      allowSharedLocalCheckoutCommit: false,
      retentionDays: DEFAULT_TEAM_COLLAB_SETTINGS.retentionDays,
    },
    memberToday: [],
    workspaceUsage: [],
    workspaceGuards: [],
    labelColors: [],
    savedViews: [],
    memberPrefs,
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

describe("member-scoped cross-device preference sync", () => {
  const tempDirs: string[] = [];
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T10:00:00.000Z"));
    resetMemberPrefsSyncForTests();
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
  });

  afterEach(() => {
    resetMemberPrefsSyncForTests();
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
    if (originalLocalStorage) {
      Object.defineProperty(globalThis, "localStorage", originalLocalStorage);
    } else {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
    vi.useRealTimers();
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-member-prefs-"));
    tempDirs.push(dir);
    return dir;
  }

  describe("shared per-domain LWW merge and stash eviction", () => {
    it("merges Bot Dock and Workspace domains independently without clobbering concurrent edits", () => {
      const base = makeMemberPrefs({
        memberId: "alice",
        pinnedBotKeys: ["m4:ops"],
        botOrder: ["m4:ops", "m4:cto"],
        botDockUpdatedAt: "2026-12-17T10:00:00.000Z",
        pinnedKeys: ['["m4","ws_1"]'],
        pinnedOrder: ['["m4","ws_1"]'],
        workspaceOrder: { "owner:mine:alice": ['["m4","ws_1"]'] },
        sectionOrder: { owner: ["owner:mine:alice"] },
        workspaceOrderUpdatedAt: "2026-12-17T10:00:00.000Z",
      });

      const mobileWsEdit = makeMemberPrefs({
        memberId: "alice",
        pinnedBotKeys: [],
        botOrder: [],
        botDockUpdatedAt: "2026-12-17T09:59:00.000Z",
        pinnedKeys: ['["m4","ws_1"]', '["m4","ws_2"]'],
        pinnedOrder: ['["m4","ws_2"]', '["m4","ws_1"]'],
        workspaceOrder: { "owner:mine:alice": ['["m4","ws_2"]', '["m4","ws_1"]'] },
        sectionOrder: { owner: ["owner:mine:alice"] },
        workspaceOrderUpdatedAt: "2026-12-17T10:05:00.000Z",
      });

      const merged = mergeMemberSyncedPreferences(base, mobileWsEdit);
      expect(merged.pinnedBotKeys).toEqual(["m4:ops"]);
      expect(merged.botOrder).toEqual(["m4:ops", "m4:cto"]);
      expect(merged.botDockUpdatedAt).toBe("2026-12-17T10:00:00.000Z");
      expect(merged.pinnedKeys).toEqual(['["m4","ws_1"]', '["m4","ws_2"]']);
      expect(merged.pinnedOrder).toEqual(['["m4","ws_2"]', '["m4","ws_1"]']);
      expect(merged.workspaceOrderUpdatedAt).toBe("2026-12-17T10:05:00.000Z");
      expect(merged.updatedAt).toBe("2026-12-17T10:05:00.000Z");
    });

    it("enforces strict > timestamp comparison (ties keep base, null loses to non-null)", () => {
      expect(isIncomingTimestampStrictlyNewer(null, null)).toBe(false);
      expect(isIncomingTimestampStrictlyNewer("2026-12-17T10:00:00.000Z", null)).toBe(false);
      expect(isIncomingTimestampStrictlyNewer(null, "2026-12-17T10:00:00.000Z")).toBe(true);
      expect(
        isIncomingTimestampStrictlyNewer("2026-12-17T10:00:00.000Z", "2026-12-17T10:00:00.000Z"),
      ).toBe(false);
      expect(
        isIncomingTimestampStrictlyNewer("2026-12-17T10:00:00.000Z", "2026-12-17T10:00:00.001Z"),
      ).toBe(true);

      const base = makeMemberPrefs({
        memberId: "alice",
        pinnedBotKeys: ["m4:ops"],
        botOrder: ["m4:ops"],
        botDockUpdatedAt: "2026-12-17T10:00:00.000Z",
      });
      const equalIncoming = makeMemberPrefs({
        memberId: "alice",
        pinnedBotKeys: ["m4:cto"],
        botOrder: ["m4:cto"],
        botDockUpdatedAt: "2026-12-17T10:00:00.000Z",
      });
      const merged = mergeMemberSyncedPreferences(base, equalIncoming);
      expect(merged.pinnedBotKeys).toEqual(["m4:ops"]);
      expect(merged.botOrder).toEqual(["m4:ops"]);
    });

    it("propagates explicit empty-array clear when timestamp is strictly newer", () => {
      const olderWithPins = makeMemberPrefs({
        memberId: "alice",
        pinnedBotKeys: ["m4:ops", "m4:cto"],
        botOrder: ["m4:ops", "m4:cto"],
        botDockUpdatedAt: "2026-12-17T10:00:00.000Z",
      });
      const newerCleared = makeMemberPrefs({
        memberId: "alice",
        pinnedBotKeys: [],
        botOrder: [],
        botDockUpdatedAt: "2026-12-17T10:01:00.000Z",
      });
      const merged = mergeMemberSyncedPreferences(olderWithPins, newerCleared);
      expect(merged.pinnedBotKeys).toEqual([]);
      expect(merged.botOrder).toEqual([]);
      expect(merged.botDockUpdatedAt).toBe("2026-12-17T10:01:00.000Z");

      const across = mergeMemberSyncedPreferencesAcrossHosts([olderWithPins, newerCleared]);
      expect(across?.pinnedBotKeys).toEqual([]);
      expect(across?.botOrder).toEqual([]);
    });

    it("evicts oldest stashed member entries by stashedAt while protecting active member", () => {
      let stash: Record<string, OfflineMemberPrefsStashEntry> = {};
      for (let i = 0; i < OFFLINE_MEMBER_PREFS_STASH_MAX_ENTRIES; i += 1) {
        const minute = String(i).padStart(2, "0");
        const memberId = `m${i}`;
        stash = upsertOfflineMemberPrefsStash(
          stash,
          {
            ...makeMemberPrefs({
              memberId,
              pinnedBotKeys: [`h:${memberId}`],
              botDockUpdatedAt: `2026-12-17T10:${minute}:00.000Z`,
            }),
            stashedAt: `2026-12-17T10:${minute}:00.000Z`,
          },
          "m0",
        );
      }
      expect(Object.keys(stash)).toHaveLength(OFFLINE_MEMBER_PREFS_STASH_MAX_ENTRIES);

      // Adding 17th entry must evict m1 (oldest non-protected) and keep protected m0!
      stash = upsertOfflineMemberPrefsStash(
        stash,
        {
          ...makeMemberPrefs({
            memberId: "m16",
            pinnedBotKeys: ["h:m16"],
            botDockUpdatedAt: "2026-12-17T10:30:00.000Z",
          }),
          stashedAt: "2026-12-17T10:30:00.000Z",
        },
        "m0",
      );
      expect(Object.keys(stash)).toHaveLength(OFFLINE_MEMBER_PREFS_STASH_MAX_ENTRIES);
      expect(stash["m0"]).toBeDefined();
      expect(stash["m1"]).toBeUndefined();
      expect(stash["m16"]).toBeDefined();
    });
  });

  describe("MemberPrefsStore and server RPCs", () => {
    it("persists 0o600 atomic JSON, rejects stale writes, invalidates mtime cache, and reflects immediately in cached sidebar snapshot", async () => {
      const dataDir = makeTempDir();
      const store = new MemberPrefsStore({ dataDir });

      const first = store.save(
        makeMemberPrefs({
          memberId: "Alice",
          pinnedBotKeys: ["m4:ops"],
          botOrder: ["m4:ops", "m4:cto"],
          botDockUpdatedAt: "2026-12-17T10:00:00.000Z",
        }),
      );
      expect(first.memberId).toBe("alice");
      expect(store.get("ALICE")?.pinnedBotKeys).toEqual(["m4:ops"]);
      const stat = fs.statSync(store.filePath);
      expect(stat.mode & 0o777).toBe(0o600);

      // Equal or older timestamp is ignored
      const stale = store.save(
        makeMemberPrefs({
          memberId: "alice",
          pinnedBotKeys: ["m4:stale"],
          botOrder: ["m4:stale"],
          botDockUpdatedAt: "2026-12-17T10:00:00.000Z",
        }),
      );
      expect(stale.pinnedBotKeys).toEqual(["m4:ops"]);

      // Newer clear propagates cleanly
      const cleared = store.save(
        makeMemberPrefs({
          memberId: "alice",
          pinnedBotKeys: [],
          botOrder: [],
          botDockUpdatedAt: "2026-12-17T10:02:00.000Z",
        }),
      );
      expect(cleared.pinnedBotKeys).toEqual([]);
      expect(cleared.botOrder).toEqual([]);

      // Full server plugin integration: snapshot cache hit still returns fresh memberPrefs
      const serverDataDir = makeTempDir();
      const rpcHandlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      const currentSettings: TeamCollabSettings = { ...DEFAULT_TEAM_COLLAB_SETTINGS };
      const fakeServer = {
        registerSettings: () => ({
          read: async () => ({ status: "ready", revision: "rev_1", values: currentSettings }),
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
        dataDir: serverDataDir,
        paseoHome: makeTempDir(),
        hostDiscovery: { homeDir: makeTempDir(), hostTeaConfigPaths: [] },
      });

      const fakePaseo = {
        hosts: { list: async () => ({ self: { serverId: "m4" }, hosts: [] }) },
        workspaces: { list: async () => ({ entries: [] }) },
        agents: { list: async () => ({ entries: [] }) },
      };

      const callRpc = async <TOut>(
        contract: {
          name: string;
          input: { parse: (v: unknown) => unknown };
          output: { parse: (v: unknown) => TOut };
        },
        rawInput: unknown,
      ): Promise<TOut> => {
        const handler = rpcHandlers.get(contract.name);
        expect(handler).toBeTypeOf("function");
        const parsedIn = contract.input.parse(rawInput);
        const rawOut = await handler!(parsedIn, { paseo: fakePaseo });
        return contract.output.parse(rawOut);
      };

      const snap1 = await callRpc(teamCollabSidebarSnapshotRpc, undefined);
      expect(snap1.memberPrefs).toEqual([]);

      await callRpc(teamCollabSidebarMemberPrefsSetRpc, {
        prefs: makeMemberPrefs({
          memberId: "alice",
          pinnedBotKeys: ["m4:ops"],
          botOrder: ["m4:ops"],
          botDockUpdatedAt: "2026-12-17T10:05:00.000Z",
        }),
      });

      // Immediately hit cached snapshot within 5s TTL
      const snap2 = await callRpc(teamCollabSidebarSnapshotRpc, undefined);
      expect(snap2.memberPrefs).toHaveLength(1);
      expect(snap2.memberPrefs[0]?.pinnedBotKeys).toEqual(["m4:ops"]);

      if (typeof cleanup === "function") {
        await cleanup();
      }
    });
  });

  describe("client sync engine, R1 offline member-switch, R4 stale guard & R5 plumbing", () => {
    function setupHostMock(
      hostId: string,
      initialPrefs: MemberSyncedPreferences[] = [],
      options?: { failSaves?: boolean },
    ) {
      const serverStore = new Map<string, MemberSyncedPreferences>();
      for (const p of initialPrefs) {
        serverStore.set(p.memberId.toLowerCase(), p);
      }
      const savedCalls: MemberSyncedPreferences[] = [];
      let failSaves = options?.failSaves ?? false;

      const reg = registerTeamCollabHost({
        hostId,
        latestSnapshot: makeSnapshot(hostId, Array.from(serverStore.values())),
        assignWorkspace: async (wsId) => ({
          workspaceId: wsId,
          owner: null,
          gitConfigured: true,
          isWorktree: true,
        }),
        fetchSnapshot: async () => makeSnapshot(hostId, Array.from(serverStore.values())),
        openUsageScreen: () => {},
        openSettingsScreen: () => {},
        saveMemberPrefs: async (prefs) => {
          savedCalls.push(prefs);
          if (failSaves) {
            throw new Error("Host unavailable");
          }
          const key = prefs.memberId.toLowerCase();
          const merged = mergeMemberSyncedPreferences(serverStore.get(key) ?? null, {
            ...prefs,
            memberId: key,
          });
          serverStore.set(key, merged);
          return { prefs: merged };
        },
      });

      return {
        reg,
        serverStore,
        savedCalls,
        setFailSaves: (next: boolean) => {
          failSaves = next;
        },
      };
    }

    it("exposes saveMemberPrefs through freezeHostEntry and preserves memberPrefs in mergePartialSnapshot (R5)", async () => {
      let fetchCount = 0;
      const reg = registerTeamCollabHost({
        hostId: "srv_1",
        latestSnapshot: makeSnapshot("srv_1", [
          makeMemberPrefs({
            memberId: "alice",
            pinnedBotKeys: ["srv_1:ops"],
            botDockUpdatedAt: "2026-12-17T10:00:00.000Z",
          }),
        ]),
        assignWorkspace: async (wsId) => ({
          workspaceId: wsId,
          owner: null,
          gitConfigured: true,
          isWorktree: true,
        }),
        fetchSnapshot: async (workspaceIds) => {
          fetchCount += 1;
          if (workspaceIds && workspaceIds.length > 0) {
            return {
              ...makeSnapshot("srv_1"),
              memberPrefs: undefined,
            };
          }
          return makeSnapshot("srv_1");
        },
        openUsageScreen: () => {},
        openSettingsScreen: () => {},
        saveMemberPrefs: async (prefs) => ({ prefs }),
      });

      const hosts = getTeamCollabHosts();
      expect(hosts).toHaveLength(1);
      expect(hosts[0]?.saveMemberPrefs).toBeTypeOf("function");

      await hosts[0]!.fetchSnapshot(["ws_1"]);
      expect(fetchCount).toBe(1);
      expect(getTeamCollabHosts()[0]?.latestSnapshot?.memberPrefs?.[0]?.pinnedBotKeys).toEqual([
        "srv_1:ops",
      ]);
      reg.dispose();
    });

    it("migrates legacy desktop order once, pulls onto fresh mobile, preserves device-local fields, and never stamps on defaultMemberId switch", async () => {
      const { storage } = createFakeLocalStorage();
      Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });

      const desktopMock = setupHostMock("m4", []);

      // Legacy desktop already has local pins & order (timestamps null)
      updateSidebarPreferences(
        {
          defaultMemberId: "alice",
          pinnedBotKeys: ["m4:ops"],
          botOrder: ["m4:ops", "m4:cto"],
          botDockCollapsed: true,
          botDockScopeFilter: "team",
          densityMode: "compact",
        },
        { skipAutoStamp: true, skipMemberSyncNotify: true },
      );

      reconcileMemberPrefsForSession({
        actingMemberId: "alice",
        onlineHostIds: new Set(["m4"]),
        hostEntries: getTeamCollabHosts(),
      });
      await flushMemberPrefsSyncForTests();

      expect(desktopMock.savedCalls).toHaveLength(1);
      expect(desktopMock.serverStore.get("alice")?.pinnedBotKeys).toEqual(["m4:ops"]);
      expect(desktopMock.serverStore.get("alice")?.botOrder).toEqual(["m4:ops", "m4:cto"]);
      expect(getSidebarPreferences().botDockUpdatedAt).not.toBeNull();

      // Now simulate fresh Mobile device with its own local storage & device-local settings
      const mobileStorage = createFakeLocalStorage();
      Object.defineProperty(globalThis, "localStorage", {
        value: mobileStorage.storage,
        configurable: true,
      });
      resetMemberPrefsSyncForTests();
      resetSidebarPreferencesForTests();
      updateSidebarPreferences(
        {
          defaultMemberId: "alice",
          botDockCollapsed: false,
          botDockScopeFilter: "mine",
          densityMode: "custom",
        },
        { skipAutoStamp: true, skipMemberSyncNotify: true },
      );

      // Pure member switch or setup alone did not stamp timestamps
      expect(getSidebarPreferences().botDockUpdatedAt).toBeNull();
      expect(getSidebarPreferences().workspaceOrderUpdatedAt).toBeNull();

      // Refresh host snapshot on Mobile & reconcile -> Mobile pulls Desktop order without wiping server or local UI prefs
      await getTeamCollabHosts()[0]!.fetchSnapshot();
      reconcileMemberPrefsForSession({
        actingMemberId: "alice",
        onlineHostIds: new Set(["m4"]),
        hostEntries: getTeamCollabHosts(),
      });
      await flushMemberPrefsSyncForTests();

      const mobilePrefs = getSidebarPreferences();
      expect(mobilePrefs.pinnedBotKeys).toEqual(["m4:ops"]);
      expect(mobilePrefs.botOrder).toEqual(["m4:ops", "m4:cto"]);
      expect(mobilePrefs.botDockCollapsed).toBe(false);
      expect(mobilePrefs.botDockScopeFilter).toBe("mine");
      expect(mobilePrefs.densityMode).toBe("custom");

      // Changing defaultMemberId alone must NOT auto-stamp timestamps
      setDefaultMemberId("bob");
      expect(getSidebarPreferences().workspaceOrderUpdatedAt).toBeNull();
    });

    it("propagates explicit empty-clear from Desktop to Mobile", async () => {
      const { storage } = createFakeLocalStorage();
      Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });

      const hostMock = setupHostMock("m4", [
        makeMemberPrefs({
          memberId: "alice",
          pinnedBotKeys: ["m4:ops"],
          botOrder: ["m4:ops"],
          botDockUpdatedAt: "2026-12-17T10:00:00.000Z",
        }),
      ]);

      updateSidebarPreferences(
        {
          defaultMemberId: "alice",
          pinnedBotKeys: ["m4:ops"],
          botOrder: ["m4:ops"],
          botDockUpdatedAt: "2026-12-17T10:00:00.000Z",
          syncedPrefsMemberId: "alice",
        },
        { skipAutoStamp: true, skipMemberSyncNotify: true },
      );

      reconcileMemberPrefsForSession({
        actingMemberId: "alice",
        onlineHostIds: new Set(["m4"]),
        hostEntries: getTeamCollabHosts(),
      });

      // Desktop user clears all bot pins
      vi.advanceTimersByTime(5_000);
      updateBotDockOrder([], []);
      await vi.advanceTimersByTimeAsync(200);
      await flushMemberPrefsSyncForTests();

      expect(hostMock.serverStore.get("alice")?.pinnedBotKeys).toEqual([]);
      expect(hostMock.serverStore.get("alice")?.botOrder).toEqual([]);

      // Mobile had older pins at 10:00 and pulls cleared state
      const mobileClearStorage = createFakeLocalStorage();
      Object.defineProperty(globalThis, "localStorage", {
        value: mobileClearStorage.storage,
        configurable: true,
      });
      resetMemberPrefsSyncForTests();
      resetSidebarPreferencesForTests();
      updateSidebarPreferences(
        {
          defaultMemberId: "alice",
          pinnedBotKeys: ["m4:ops"],
          botOrder: ["m4:ops"],
          botDockUpdatedAt: "2026-12-17T10:00:00.000Z",
          syncedPrefsMemberId: "alice",
        },
        { skipAutoStamp: true, skipMemberSyncNotify: true },
      );

      reconcileMemberPrefsForSession({
        actingMemberId: "alice",
        onlineHostIds: new Set(["m4"]),
        hostEntries: [
          {
            ...getTeamCollabHosts()[0]!,
            latestSnapshot: makeSnapshot("m4", [hostMock.serverStore.get("alice")!]),
          } as TeamCollabHostEntry,
        ],
      });

      expect(getSidebarPreferences().pinnedBotKeys).toEqual([]);
      expect(getSidebarPreferences().botOrder).toEqual([]);
    });

    it("preserves never-migrated legacy pins across offline member switches and uploads once online (R1)", async () => {
      let bridgeValues: SidebarDevicePreferences | undefined;
      let bridgeRevision = "missing";
      const bridge = {
        getSnapshot: () => ({
          status: "ready" as const,
          revision: bridgeRevision,
          values: bridgeValues,
        }),
        save: async (values: SidebarDevicePreferences) => {
          bridgeValues = values;
          bridgeRevision = "rev_2";
          return true;
        },
        reload: async () => {},
      };
      bindSidebarDeviceSettingsBridge(bridge);

      const hostMock = setupHostMock("m4", []);

      // Member A has legacy pins while all hosts are offline (onlineHostIds = empty)
      updateSidebarPreferences(
        {
          defaultMemberId: "alice",
          pinnedBotKeys: ["m4:ops"],
          botOrder: ["m4:ops", "m4:cto"],
        },
        { skipAutoStamp: true, skipMemberSyncNotify: true },
      );

      reconcileMemberPrefsForSession({
        actingMemberId: "alice",
        onlineHostIds: new Set(),
        hostEntries: getTeamCollabHosts(),
      });

      // Switch to Bob while still offline -> Alice's legacy pins must be stashed & Bob starts clean
      setDefaultMemberId("bob");
      reconcileMemberPrefsForSession({
        actingMemberId: "bob",
        onlineHostIds: new Set(),
        hostEntries: getTeamCollabHosts(),
      });
      await flushMemberPrefsSyncForTests();

      expect(getSidebarPreferences().pinnedBotKeys).toEqual([]);
      expect(getSidebarPreferences().syncedPrefsMemberId).toBe("bob");
      expect(getSidebarPreferences().offlineMemberPrefsStash["alice"]?.pinnedBotKeys).toEqual([
        "m4:ops",
      ]);

      // Switch back to Alice while still offline -> restored from stash!
      setDefaultMemberId("alice");
      reconcileMemberPrefsForSession({
        actingMemberId: "alice",
        onlineHostIds: new Set(),
        hostEntries: getTeamCollabHosts(),
      });
      expect(getSidebarPreferences().pinnedBotKeys).toEqual(["m4:ops"]);
      expect(getSidebarPreferences().botOrder).toEqual(["m4:ops", "m4:cto"]);

      // Now host comes online -> stashed/reconciled Alice pins upload automatically!
      reconcileMemberPrefsForSession({
        actingMemberId: "alice",
        onlineHostIds: new Set(["m4"]),
        hostEntries: getTeamCollabHosts(),
      });
      await flushMemberPrefsSyncForTests();

      expect(hostMock.serverStore.get("alice")?.pinnedBotKeys).toEqual(["m4:ops"]);
      expect(getSidebarPreferences().offlineMemberPrefsStash["alice"]).toBeUndefined();
      await flushSidebarPreferencesWritesForTests();
      expect(bridgeValues?.pinnedBotKeys).toEqual(["m4:ops"]);
    });

    it("guards against slow stale responses on rapid A -> B -> A member switching (R4)", async () => {
      const { storage } = createFakeLocalStorage();
      Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });

      let resolveFirstSave!: (res: { prefs: MemberSyncedPreferences }) => void;
      let saveIndex = 0;

      registerTeamCollabHost({
        hostId: "m4",
        latestSnapshot: makeSnapshot("m4", []),
        assignWorkspace: async (wsId) => ({
          workspaceId: wsId,
          owner: null,
          gitConfigured: true,
          isWorktree: true,
        }),
        fetchSnapshot: async () => makeSnapshot("m4", []),
        openUsageScreen: () => {},
        openSettingsScreen: () => {},
        saveMemberPrefs: async (prefs) => {
          saveIndex += 1;
          if (saveIndex === 1) {
            return new Promise((resolve) => {
              resolveFirstSave = resolve;
            });
          }
          return { prefs };
        },
      });

      updateSidebarPreferences(
        {
          defaultMemberId: "alice",
          syncedPrefsMemberId: "alice",
        },
        { skipAutoStamp: true, skipMemberSyncNotify: true },
      );

      reconcileMemberPrefsForSession({
        actingMemberId: "alice",
        onlineHostIds: new Set(["m4"]),
        hostEntries: getTeamCollabHosts(),
      });

      // Trigger first slow save for Alice at T1
      const firstPromise = saveCrossHostMemberPrefs(
        makeMemberPrefs({
          memberId: "alice",
          pinnedBotKeys: ["m4:old-bot"],
          botOrder: ["m4:old-bot"],
          botDockUpdatedAt: "2026-12-17T10:01:00.000Z",
        }),
      );

      // Rapidly switch Alice -> Bob -> Alice and make a newer edit at T2
      setDefaultMemberId("bob");
      setDefaultMemberId("alice");
      vi.advanceTimersByTime(10_000);
      togglePinnedBot("m4:new-bot");
      await vi.advanceTimersByTimeAsync(200);
      await Promise.resolve();

      // Now slow first RPC resolves carrying an artificially newer remote timestamp for an old seq
      resolveFirstSave({
        prefs: makeMemberPrefs({
          memberId: "alice",
          pinnedBotKeys: ["m4:stale-overwrite"],
          botOrder: ["m4:stale-overwrite"],
          botDockUpdatedAt: "2026-12-17T10:05:00.000Z",
        }),
      });
      await firstPromise;
      await flushMemberPrefsSyncForTests();

      // Active local state MUST NOT be overwritten by the stale request sequence
      expect(getSidebarPreferences().pinnedBotKeys).toEqual(["m4:new-bot"]);
    });

    it("broadcasts across multiple online hosts and retains stash on partial failure", async () => {
      const { storage } = createFakeLocalStorage();
      Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });

      const host1 = setupHostMock("m4", []);
      const host2 = setupHostMock("ez-dev1", [], { failSaves: true });

      updateSidebarPreferences(
        {
          defaultMemberId: "alice",
          syncedPrefsMemberId: "alice",
        },
        { skipAutoStamp: true, skipMemberSyncNotify: true },
      );

      reconcileMemberPrefsForSession({
        actingMemberId: "alice",
        onlineHostIds: new Set(["m4", "ez-dev1"]),
        hostEntries: getTeamCollabHosts(),
      });

      togglePinnedWorkspace('["m4","ws_1"]');
      await vi.advanceTimersByTimeAsync(200);
      await flushMemberPrefsSyncForTests();

      // Host 1 saved, Host 2 failed -> optimistic local preserved + stashed for retry on heal
      expect(host1.serverStore.get("alice")?.pinnedKeys).toEqual(['["m4","ws_1"]']);
      expect(getSidebarPreferences().pinnedKeys).toEqual(['["m4","ws_1"]']);
      expect(getSidebarPreferences().offlineMemberPrefsStash["alice"]?.pinnedKeys).toEqual([
        '["m4","ws_1"]',
      ]);

      // Host 2 recovers -> next reconcile pushes to Host 2 and clears stash
      host2.setFailSaves(false);
      reconcileMemberPrefsForSession({
        actingMemberId: "alice",
        onlineHostIds: new Set(["m4", "ez-dev1"]),
        hostEntries: getTeamCollabHosts(),
      });
      await flushMemberPrefsSyncForTests();

      expect(host2.serverStore.get("alice")?.pinnedKeys).toEqual(['["m4","ws_1"]']);
      expect(getSidebarPreferences().offlineMemberPrefsStash["alice"]).toBeUndefined();
    });

    it("does not stamp timestamps when editing with defaultMemberId=null so switching into an existing member pulls their cloud prefs", async () => {
      const { storage } = createFakeLocalStorage();
      Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });

      const bobServerPrefs = makeMemberPrefs({
        memberId: "bob",
        pinnedBotKeys: ["m4:cto"],
        botOrder: ["m4:cto", "m4:ops"],
        botDockUpdatedAt: "2026-12-17T09:00:00.000Z",
        pinnedKeys: ['["m4","ws_bob"]'],
        pinnedOrder: ['["m4","ws_bob"]'],
        workspaceOrder: { "owner:mine:bob": ['["m4","ws_bob"]'] },
        sectionOrder: { owner: ["owner:mine:bob"] },
        workspaceOrderUpdatedAt: "2026-12-17T09:00:00.000Z",
      });
      const hostMock = setupHostMock("m4", [bobServerPrefs]);

      // Start on unassigned ("All members") view at a LATER clock time T_now > 09:00
      updateSidebarPreferences({ defaultMemberId: null }, { skipAutoStamp: true });
      togglePinnedBot("m4:temp-unassigned");
      togglePinnedWorkspace('["m4","ws_temp"]');

      expect(getSidebarPreferences().botDockUpdatedAt).toBeNull();
      expect(getSidebarPreferences().workspaceOrderUpdatedAt).toBeNull();

      // Switch into @bob -> must pull Bob's 09:00 cloud prefs and NOT overwrite Bob on server
      setDefaultMemberId("bob");
      reconcileMemberPrefsForSession({
        actingMemberId: "bob",
        onlineHostIds: new Set(["m4"]),
        hostEntries: getTeamCollabHosts(),
      });
      await flushMemberPrefsSyncForTests();

      expect(getSidebarPreferences().pinnedBotKeys).toEqual(["m4:cto"]);
      expect(getSidebarPreferences().pinnedKeys).toEqual(['["m4","ws_bob"]']);
      expect(hostMock.serverStore.get("bob")?.pinnedBotKeys).toEqual(["m4:cto"]);
      expect(hostMock.serverStore.get("bob")?.pinnedKeys).toEqual(['["m4","ws_bob"]']);
    });

    it("does not clear a newer seq's offline stash when an older seq with fewer online hosts finishes later", async () => {
      const { storage } = createFakeLocalStorage();
      Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });

      let resolveSlowHost1!: (res: { prefs: MemberSyncedPreferences }) => void;
      let host1Call = 0;

      registerTeamCollabHost({
        hostId: "m4",
        latestSnapshot: makeSnapshot("m4", []),
        assignWorkspace: async (wsId) => ({
          workspaceId: wsId,
          owner: null,
          gitConfigured: true,
          isWorktree: true,
        }),
        fetchSnapshot: async () => makeSnapshot("m4", []),
        openUsageScreen: () => {},
        openSettingsScreen: () => {},
        saveMemberPrefs: async (prefs) => {
          host1Call += 1;
          if (host1Call === 1) {
            return new Promise((resolve) => {
              resolveSlowHost1 = resolve;
            });
          }
          return { prefs };
        },
      });

      updateSidebarPreferences(
        {
          defaultMemberId: "alice",
          syncedPrefsMemberId: "alice",
        },
        { skipAutoStamp: true, skipMemberSyncNotify: true },
      );

      // Step 1: only m4 online -> seq=1 save starts and stalls
      reconcileMemberPrefsForSession({
        actingMemberId: "alice",
        onlineHostIds: new Set(["m4"]),
        hostEntries: getTeamCollabHosts(),
      });
      const seq1Prefs = makeMemberPrefs({
        memberId: "alice",
        pinnedBotKeys: ["m4:ops"],
        botOrder: ["m4:ops"],
        botDockUpdatedAt: "2026-12-17T10:01:00.000Z",
      });
      const seq1Promise = saveCrossHostMemberPrefs(seq1Prefs);

      // Step 2: host2 comes online (but fails saves), then user switches alice -> bob triggering seq=2
      registerTeamCollabHost({
        hostId: "ez-dev1",
        latestSnapshot: makeSnapshot("ez-dev1", []),
        assignWorkspace: async (wsId) => ({
          workspaceId: wsId,
          owner: null,
          gitConfigured: true,
          isWorktree: true,
        }),
        fetchSnapshot: async () => makeSnapshot("ez-dev1", []),
        openUsageScreen: () => {},
        openSettingsScreen: () => {},
        saveMemberPrefs: async () => {
          throw new Error("ez-dev1 save failed");
        },
      });

      vi.advanceTimersByTime(1_000);
      updateSidebarPreferences({
        pinnedBotKeys: ["m4:ops", "m4:cto"],
        botOrder: ["m4:ops", "m4:cto"],
      });
      setDefaultMemberId("bob");
      reconcileMemberPrefsForSession({
        actingMemberId: "bob",
        onlineHostIds: new Set(["m4", "ez-dev1"]),
        hostEntries: getTeamCollabHosts(),
      });

      // Let seq=2 complete (m4 ok, ez-dev1 failed) -> stash for alice must exist for ez-dev1 retry
      await Promise.resolve();
      await Promise.resolve();
      expect(getSidebarPreferences().offlineMemberPrefsStash["alice"]).toBeDefined();

      // Step 3: slow seq=1 finally completes (1/1 host on its old host list) -> MUST NOT wipe seq=2's stash!
      resolveSlowHost1({
        prefs: makeMemberPrefs({
          memberId: "alice",
          pinnedBotKeys: ["m4:ops", "m4:cto"],
          botOrder: ["m4:ops", "m4:cto"],
          botDockUpdatedAt: "2026-12-17T10:05:00.000Z",
        }),
      });
      await seq1Promise;
      await flushMemberPrefsSyncForTests();

      expect(getSidebarPreferences().offlineMemberPrefsStash["alice"]).toBeDefined();
    });
  });

  describe("3rd LWW Domain: Cross-Host Primary Bot Sync & Convergence", () => {
    it("handles nextMonotonicIsoTimestamp, independent 3rd-domain LWW merge, and explicit null clear", () => {
      // nextMonotonicIsoTimestamp invariants
      expect(nextMonotonicIsoTimestamp(null, null, Date.parse("2026-12-17T10:00:00.000Z"))).toBe(
        "2026-12-17T10:00:00.000Z",
      );
      // Strictly > previousIso even if nowMs is behind or equal
      expect(
        nextMonotonicIsoTimestamp(
          "2026-12-17T10:00:05.000Z",
          null,
          Date.parse("2026-12-17T10:00:05.000Z"),
        ),
      ).toBe("2026-12-17T10:00:05.001Z");
      // Respects >= floorIso
      expect(
        nextMonotonicIsoTimestamp(
          "2026-12-17T10:00:00.000Z",
          "2026-12-17T10:00:10.000Z",
          Date.parse("2026-12-17T10:00:01.000Z"),
        ),
      ).toBe("2026-12-17T10:00:10.000Z");

      const base = makeMemberPrefs({
        memberId: "alice",
        pinnedBotKeys: ["m4:ops"],
        botDockUpdatedAt: "2026-12-17T10:00:00.000Z",
        primaryBotKey: "m4:chief",
        primaryBotUpdatedAt: "2026-12-17T10:00:00.000Z",
      });

      // Stale primary update cannot override newer primaryBotKey, while newer wsOrder still merges
      const newerWsOlderPrimary = makeMemberPrefs({
        memberId: "alice",
        workspaceOrder: { "owner:alice": ["m4:ws1"] },
        workspaceOrderUpdatedAt: "2026-12-17T10:05:00.000Z",
        primaryBotKey: "ez-dev1:old-chief",
        primaryBotUpdatedAt: "2026-12-17T09:55:00.000Z",
      });
      const merged1 = mergeMemberSyncedPreferences(base, newerWsOlderPrimary);
      expect(merged1.primaryBotKey).toBe("m4:chief");
      expect(merged1.workspaceOrder["owner:alice"]).toEqual(["m4:ws1"]);

      // Equal primaryBotUpdatedAt keeps base
      const tiePrimary = makeMemberPrefs({
        memberId: "alice",
        primaryBotKey: "ez-dev1:other",
        primaryBotUpdatedAt: "2026-12-17T10:00:00.000Z",
      });
      expect(mergeMemberSyncedPreferences(base, tiePrimary).primaryBotKey).toBe("m4:chief");

      // Explicit null clear with strictly newer timestamp clears primaryBotKey
      const explicitClear = makeMemberPrefs({
        memberId: "alice",
        primaryBotKey: null,
        primaryBotUpdatedAt: "2026-12-17T10:08:00.000Z",
      });
      const cleared = mergeMemberSyncedPreferences(base, explicitClear);
      expect(cleared.primaryBotKey).toBeNull();
      expect(cleared.primaryBotUpdatedAt).toBe("2026-12-17T10:08:00.000Z");
      expect(cleared.pinnedBotKeys).toEqual(["m4:ops"]);
    });

    it("CTO Trap B: pushes primary-only payload (empty botDock/wsOrder), flushes from offline stash, and detects lag", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-17T11:00:00.000Z"));
      const { storage } = createFakeLocalStorage();
      Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
      updateSidebarPreferences(
        { defaultMemberId: "alice" },
        { skipAutoStamp: true, skipMemberSyncNotify: true },
      );

      // Publish primary when offline -> stashed in offlineMemberPrefsStash without botDock/wsOrder
      const offlineRes = await publishPrimaryBotPreference("alice", "m4:alice-chief");
      expect(offlineRes.reconciled).toBeNull();
      const afterOffline = getSidebarPreferences();
      expect(afterOffline.primaryBotKey).toBe("m4:alice-chief");
      expect(afterOffline.primaryBotUpdatedAt).not.toBeNull();
      expect(afterOffline.botDockUpdatedAt).toBeNull();
      expect(afterOffline.workspaceOrderUpdatedAt).toBeNull();
      expect(afterOffline.offlineMemberPrefsStash["alice"]?.primaryBotKey).toBe("m4:alice-chief");

      // Bring host ez-dev1 online lagging (empty memberPrefs) -> reconcile detects 3rd-domain lag & pushes primary
      const pushedToDev1: MemberSyncedPreferences[] = [];
      const dev1Snap = makeSnapshot("ez-dev1", []);
      registerTeamCollabHost({
        hostId: "ez-dev1",
        latestSnapshot: dev1Snap,
        assignWorkspace: async (wsId) => ({
          workspaceId: wsId,
          owner: null,
          gitConfigured: true,
          isWorktree: true,
        }),
        fetchSnapshot: async () => dev1Snap,
        openUsageScreen: () => {},
        openSettingsScreen: () => {},
        saveMemberPrefs: async (prefs) => {
          pushedToDev1.push(prefs);
          return { prefs };
        },
      });

      reconcileMemberPrefsForSession({
        actingMemberId: "alice",
        onlineHostIds: new Set(["ez-dev1"]),
        hostEntries: getTeamCollabHosts(),
      });
      await flushMemberPrefsSyncForTests();

      expect(pushedToDev1.length).toBeGreaterThanOrEqual(1);
      expect(pushedToDev1[0]!.primaryBotKey).toBe("m4:alice-chief");
      expect(getSidebarPreferences().offlineMemberPrefsStash["alice"]).toBeUndefined();

      // Switch alice -> bob while primary-only set, verify stashed for bob & flushed when online
      setDefaultMemberId("bob");
      reconcileMemberPrefsForSession({
        actingMemberId: "bob",
        onlineHostIds: new Set(),
        hostEntries: getTeamCollabHosts(),
      });
      await publishPrimaryBotPreference("bob", "m4:bob-chief");
      setDefaultMemberId("alice");
      reconcileMemberPrefsForSession({
        actingMemberId: "alice",
        onlineHostIds: new Set(["ez-dev1"]),
        hostEntries: getTeamCollabHosts(),
      });
      await flushMemberPrefsSyncForTests();
      expect(
        pushedToDev1.some((p) => p.memberId === "bob" && p.primaryBotKey === "m4:bob-chief"),
      ).toBe(true);
    });

    it("server member_prefs.set reconciles local primary atomically without feedback loop, and old-host demote does not clobber", async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-member-prefs-reconcile-"));
      let cleanupServer: (() => void) | undefined;
      try {
        const currentSettings: TeamCollabSettings = { ...DEFAULT_TEAM_COLLAB_SETTINGS };
        const registeredRpcs = new Map<
          string,
          (input: unknown, ctx: unknown) => Promise<unknown>
        >();
        const mockServerCtx = {
          registerSettings: () => ({
            read: async () => ({ status: "ready", revision: "rev_1", values: currentSettings }),
            subscribe: () => () => {},
          }),
          handle: (
            rpc: { name: string },
            handler: (input: unknown, ctx: unknown) => Promise<unknown>,
          ) => {
            registeredRpcs.set(rpc.name, handler);
          },
          addHook: () => () => {},
        } as unknown as PluginServerContext;

        cleanupServer = contributeServer(mockServerCtx, {
          dataDir: tempDir,
          paseoHome: tempDir,
          hostDiscovery: { homeDir: tempDir, hostTeaConfigPaths: [] },
        });

        const paseoA = {
          hosts: {
            list: async () => ({ self: { serverId: "host-a", label: "Host A" }, hosts: [] }),
          },
          workspaces: { list: async () => ({ records: [], pageInfo: { hasNextPage: false } }) },
          agents: { list: async () => ({ entries: [], pageInfo: { hasNextPage: false } }) },
        };

        const createBotHandler = registeredRpcs.get("team_collab.bots.create.request")!;
        const listBotsHandler = registeredRpcs.get("team_collab.bots.list.request")!;
        const setMemberPrefsHandler = registeredRpcs.get(teamCollabSidebarMemberPrefsSetRpc.name)!;
        const updateBotHandler = registeredRpcs.get("team_collab.bots.update.request")!;

        await createBotHandler(
          {
            id: "a-chief",
            name: "Host A Chief",
            templateId: "conductor",
            scope: "personal",
            actorMemberId: "alice",
            isPrimaryPersonalBot: true,
          },
          { paseo: paseoA },
        );

        const beforeList = (await listBotsHandler(
          { actorMemberId: "alice" },
          { paseo: paseoA },
        )) as { bots: Array<{ bot: { id: string; isPrimaryPersonalBot?: boolean } }> };
        expect(beforeList.bots.find((b) => b.bot.id === "a-chief")?.bot.isPrimaryPersonalBot).toBe(
          true,
        );

        // Save newer primaryBotKey pointing to host-b:b-chief -> Host A demotes a-chief silently
        const tsB = "2099-01-01T10:00:00.000Z";
        const setRes = (await setMemberPrefsHandler(
          {
            prefs: makeMemberPrefs({
              memberId: "alice",
              primaryBotKey: "host-b:b-chief",
              primaryBotUpdatedAt: tsB,
              updatedAt: tsB,
            }),
          },
          { paseo: paseoA },
        )) as { prefs: MemberSyncedPreferences };

        // Must NOT bump primaryBotUpdatedAt back or flip primaryBotKey to null
        expect(setRes.prefs.primaryBotKey).toBe("host-b:b-chief");
        expect(setRes.prefs.primaryBotUpdatedAt).toBe(tsB);

        const afterDemoteList = (await listBotsHandler(
          { actorMemberId: "alice" },
          { paseo: paseoA },
        )) as { bots: Array<{ bot: { id: string; isPrimaryPersonalBot?: boolean } }> };
        expect(
          afterDemoteList.bots.find((b) => b.bot.id === "a-chief")?.bot.isPrimaryPersonalBot,
        ).toBe(false);

        // Legacy fallback demote updateBot({ isPrimaryPersonalBot: false }) MUST NOT overwrite host-b:b-chief
        await updateBotHandler(
          {
            botId: "a-chief",
            actorMemberId: "alice",
            isPrimaryPersonalBot: false,
          },
          { paseo: paseoA },
        );
        const prefsAfterOldDemote = new MemberPrefsStore({ dataDir: tempDir }).get("alice");
        expect(prefsAfterOldDemote?.primaryBotKey).toBe("host-b:b-chief");

        // Reconcile promotion back to host-a:a-chief
        const tsA2 = "2099-01-01T10:05:00.000Z";
        await setMemberPrefsHandler(
          {
            prefs: makeMemberPrefs({
              memberId: "alice",
              primaryBotKey: "host-a:a-chief",
              primaryBotUpdatedAt: tsA2,
              updatedAt: tsA2,
            }),
          },
          { paseo: paseoA },
        );
        const afterPromoteList = (await listBotsHandler(
          { actorMemberId: "alice" },
          { paseo: paseoA },
        )) as { bots: Array<{ bot: { id: string; isPrimaryPersonalBot?: boolean } }> };
        expect(
          afterPromoteList.bots.find((b) => b.bot.id === "a-chief")?.bot.isPrimaryPersonalBot,
        ).toBe(true);
      } finally {
        cleanupServer?.();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
