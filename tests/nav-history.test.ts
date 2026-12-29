// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  navigateToNavHistoryEntry,
  openAgentWithHistory,
  openHostBotGraph,
  openHostBotLearning,
  openHostBotTasks,
  openHostBotWorkbench,
  openScreenWithHistory,
  openWorkspaceWithHistory,
  registerTeamCollabHost,
  resetTeamCollabHostRegistry,
  setActiveTeamCollabBot,
  setActiveTeamCollabWorkspace,
} from "../client/host-registry.js";
import {
  TEAM_BOT_GRAPH_SCREEN_ID,
  TEAM_BOT_LEARNING_SCREEN_ID,
  TEAM_BOT_TASKS_SCREEN_ID,
  TEAM_LINKS_SCREEN_ID,
} from "../client/messages.js";
import {
  createNavHistory,
  createWorkspaceHistory,
  getNavHistoryEntryLabel,
  getSharedNavHistory,
  makeNavHistoryKey,
  NAV_HISTORY_MAX_ENTRIES,
  resetSharedNavHistoryForTests,
  withNavHistorySuppression,
  type NavHistoryEntry,
  type NavHistoryStorageAdapter,
} from "../client/sidebar-history.js";
import { isEditableEventTarget, resolveNavHistoryShortcutDirection } from "../client/web.js";

function createMemoryStorage(): NavHistoryStorageAdapter & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

describe("nav-history unified stack", () => {
  beforeEach(() => {
    resetTeamCollabHostRegistry();
    resetSharedNavHistoryForTests({ storage: null });
    setActiveTeamCollabBot(null);
    setActiveTeamCollabWorkspace(null);
  });

  afterEach(() => {
    resetTeamCollabHostRegistry();
    setActiveTeamCollabBot(null);
    setActiveTeamCollabWorkspace(null);
  });

  it("supports multi-level visit/back/forward/goTo and truncates forward only on new visit", () => {
    const history = createNavHistory({ maxEntries: 50, storage: null });

    history.visit({
      kind: "workspace",
      hostId: "host-a",
      workspaceId: "ws-1",
      label: "Checkout flow",
    });
    history.visit({
      kind: "bot-thread",
      hostId: "host-a",
      botId: "bot-1",
      botName: "Release Conductor",
      threadId: "thr-1",
      title: "Release check",
    });
    history.visit({
      kind: "bot-thread",
      hostId: "host-b",
      botId: "bot-2",
      botName: "QA Sentinel",
      threadId: "thr-2",
      title: "Webhook retry",
      archived: true,
    });
    history.visit({
      kind: "agent",
      hostId: "host-b",
      agentId: "ag-9",
      label: "Payment debugger",
    });

    expect(history.getSnapshot().entries).toHaveLength(4);
    expect(history.canGoBack()).toBe(true);
    expect(history.canGoForward()).toBe(false);
    expect(getNavHistoryEntryLabel(history.peekBack())).toBe("QA Sentinel · Webhook retry");

    // Step back twice — forward stack must remain intact.
    const step1 = history.back();
    expect(step1?.threadId).toBe("thr-2");
    expect(step1?.archived).toBe(true);
    expect(history.canGoForward()).toBe(true);
    expect(history.peekForward()?.agentId).toBe("ag-9");

    const step2 = history.back();
    expect(step2?.threadId).toBe("thr-1");
    expect(history.getSnapshot().entries).toHaveLength(4);
    expect(history.getSnapshot().index).toBe(1);

    // Multi-level jump via goTo preserves forward entries too.
    const jumped = history.goTo(3);
    expect(jumped?.agentId).toBe("ag-9");
    expect(history.canGoForward()).toBe(false);
    expect(history.getSnapshot().entries).toHaveLength(4);

    // Back to index 1, then visit a brand new screen -> truncates forward branch (indices 2..3).
    history.goTo(1);
    expect(history.canGoForward()).toBe(true);
    history.visit({
      kind: "screen",
      hostId: "host-a",
      screenId: "team-bot-graph",
      label: "Bot graph",
      params: { tab: "topology" },
    });
    expect(history.getSnapshot().entries).toHaveLength(3);
    expect(history.canGoForward()).toBe(false);
    expect(history.getCurrent()?.screenId).toBe("team-bot-graph");
  });

  it("deduplicates consecutive identical targets and refreshes metadata in place", () => {
    const history = createNavHistory({ maxEntries: 50, storage: null });

    history.visit({
      kind: "bot-thread",
      hostId: "host-a",
      botId: "bot-1",
      threadId: "thr-1",
    });
    history.visit({
      kind: "bot-thread",
      hostId: "host-a",
      botId: "bot-1",
      botName: "Conductor",
      threadId: "thr-1",
      title: "Morning Check",
      archived: false,
    });
    expect(history.getSnapshot().entries).toHaveLength(1);
    expect(history.getCurrent()?.botName).toBe("Conductor");
    expect(history.getCurrent()?.title).toBe("Morning Check");

    // Initial entry without threadId enriched in place using explicit key.
    history.visit({
      kind: "bot-thread",
      hostId: "host-b",
      botId: "bot-2",
      botName: "QA",
    });
    const currentKey = history.getCurrent()!.key;
    history.visit({
      kind: "bot-thread",
      key: currentKey,
      hostId: "host-b",
      botId: "bot-2",
      botName: "QA",
      threadId: "thr-99",
      title: "Retry Audit",
      archived: true,
    });
    expect(history.getSnapshot().entries).toHaveLength(2);
    expect(history.getCurrent()?.threadId).toBe("thr-99");
    expect(history.getCurrent()?.archived).toBe(true);
  });

  it("enforces maxEntries = 50 capacity cap", () => {
    const history = createNavHistory({ maxEntries: NAV_HISTORY_MAX_ENTRIES, storage: null });
    for (let i = 0; i < 65; i += 1) {
      history.visit({
        kind: "workspace",
        hostId: "host-a",
        workspaceId: `ws-${i}`,
        label: `Workspace ${i}`,
      });
    }
    const snap = history.getSnapshot();
    expect(snap.entries).toHaveLength(50);
    expect(snap.entries[0].workspaceId).toBe("ws-15");
    expect(snap.current?.workspaceId).toBe("ws-64");
  });

  it("skips unavailable/deleted entries via isAvailable when going back and forward", () => {
    const history = createNavHistory({ maxEntries: 50, storage: null });
    history.visit({ kind: "workspace", hostId: "h1", workspaceId: "ws-1", label: "One" });
    history.visit({ kind: "workspace", hostId: "h1", workspaceId: "ws-2", label: "Two" });
    history.visit({ kind: "workspace", hostId: "h1", workspaceId: "ws-3", label: "Three" });
    history.visit({ kind: "workspace", hostId: "h1", workspaceId: "ws-4", label: "Four" });

    const alive = new Set(["ws-1", "ws-4"]);
    const isAvailable = (entry: NavHistoryEntry) =>
      Boolean(entry.workspaceId && alive.has(entry.workspaceId));

    expect(history.peekBack(isAvailable)?.workspaceId).toBe("ws-1");
    expect(history.peekBackIndex(isAvailable)).toBe(0);
    expect(history.back(isAvailable)?.workspaceId).toBe("ws-1");

    expect(history.peekForward(isAvailable)?.workspaceId).toBe("ws-4");
    expect(history.peekForwardIndex(isAvailable)).toBe(3);
    expect(history.forward(isAvailable)?.workspaceId).toBe("ws-4");

    // goTo rejects unavailable entry without mutating index.
    expect(history.goTo(1, isAvailable)).toBeNull();
    expect(history.getCurrent()?.workspaceId).toBe("ws-4");
  });

  it("persists to sessionStorage per window and degrades smoothly when storage fails", () => {
    const windowAStorage = createMemoryStorage();
    const windowBStorage = createMemoryStorage();

    const histA = createNavHistory({
      storageKey: "team-collab.nav-history.v1",
      storage: windowAStorage,
    });
    histA.visit({
      kind: "bot-thread",
      hostId: "host-a",
      botId: "bot-1",
      botName: "Conductor",
      threadId: "thr-1",
      title: "Release",
    });
    histA.visit({
      kind: "workspace",
      hostId: "host-b",
      workspaceId: "ws-cross",
      label: "Cross-host WS",
    });
    histA.back();

    // Reloading window A restores entries and exact cursor index.
    const reloadedA = createNavHistory({
      storageKey: "team-collab.nav-history.v1",
      storage: windowAStorage,
    });
    expect(reloadedA.getSnapshot().entries).toHaveLength(2);
    expect(reloadedA.getSnapshot().index).toBe(0);
    expect(reloadedA.canGoForward()).toBe(true);
    expect(reloadedA.peekForward()?.hostId).toBe("host-b");

    // Window B remains isolated.
    const histB = createNavHistory({
      storageKey: "team-collab.nav-history.v1",
      storage: windowBStorage,
    });
    expect(histB.getSnapshot().entries).toHaveLength(0);

    // Corrupt JSON does not crash hydration.
    windowBStorage.setItem("team-collab.nav-history.v1", "{bad-json");
    const recoveredB = createNavHistory({
      storageKey: "team-collab.nav-history.v1",
      storage: windowBStorage,
    });
    expect(recoveredB.getSnapshot().entries).toHaveLength(0);

    // Throwing storage (quota/SecurityError) smoothly falls back to memory.
    const throwingStorage: NavHistoryStorageAdapter = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };
    const fallbackHist = createNavHistory({
      storageKey: "team-collab.nav-history.v1",
      storage: throwingStorage,
    });
    fallbackHist.visit({ kind: "workspace", hostId: "h1", workspaceId: "ws-mem", label: "Mem" });
    fallbackHist.visit({ kind: "screen", hostId: "h1", screenId: "team-usage", label: "Usage" });
    expect(fallbackHist.back()?.workspaceId).toBe("ws-mem");
    expect(fallbackHist.forward()?.screenId).toBe("team-usage");
    fallbackHist.clear();
    expect(fallbackHist.getSnapshot().entries).toHaveLength(0);
  });

  it("keeps createWorkspaceHistory string-key wrapper backward compatible", () => {
    const wsHist = createWorkspaceHistory(3);
    wsHist.visit("a");
    wsHist.visit("b");
    wsHist.visit("c");
    wsHist.visit("d");
    expect(wsHist.getSnapshot().entries).toEqual(["b", "c", "d"]);
    expect(wsHist.back()).toBe("c");
    expect(wsHist.forward()).toBe("d");
    wsHist.clear();
    expect(wsHist.getSnapshot().current).toBeNull();
  });

  it("records source and target across openHostBot*/open*WithHistory without double-writing", () => {
    const openedWorkbench: Array<Record<string, unknown>> = [];
    const openedGraph: Array<Record<string, unknown>> = [];
    const openedLearning: Array<Record<string, unknown>> = [];
    const openedTasks: Array<Record<string, unknown>> = [];

    registerTeamCollabHost({
      hostId: "host-a",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: false,
        isWorktree: false,
      }),
      fetchSnapshot: async () => ({}) as never,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      openBotWorkbench: (p) => {
        openedWorkbench.push(p as unknown as Record<string, unknown>);
      },
      openBotGraph: (p) => {
        openedGraph.push(p as unknown as Record<string, unknown>);
      },
      openBotLearning: (p) => {
        openedLearning.push(p as unknown as Record<string, unknown>);
      },
      openBotTasks: (p) => {
        openedTasks.push(p as unknown as Record<string, unknown>);
      },
    });
    registerTeamCollabHost({
      hostId: "host-b",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: false,
        isWorktree: false,
      }),
      fetchSnapshot: async () => ({}) as never,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      openBotWorkbench: (p) => {
        openedWorkbench.push(p as unknown as Record<string, unknown>);
      },
    });

    // Seed active bot context before first cross-bot jump.
    setActiveTeamCollabBot({ hostId: "host-a", botId: "bot-src", threadId: "thr-src" });

    openHostBotWorkbench({
      hostId: "host-b",
      botId: "bot-dst",
      botName: "QA Sentinel",
      threadId: "thr-dst",
      threadTitle: "Archived audit",
      archived: true,
    });

    const nav = getSharedNavHistory();
    expect(nav.getSnapshot().entries).toHaveLength(2);
    expect(nav.getSnapshot().entries[0]).toMatchObject({
      kind: "bot-thread",
      hostId: "host-a",
      botId: "bot-src",
      threadId: "thr-src",
    });
    expect(nav.getCurrent()).toMatchObject({
      kind: "bot-thread",
      hostId: "host-b",
      botId: "bot-dst",
      threadId: "thr-dst",
      archived: true,
    });

    // Navigate back via unified dispatcher -> routes to host-a and does NOT append/truncate.
    const backEntry = nav.back()!;
    const dispatched = navigateToNavHistoryEntry(backEntry);
    expect(dispatched).toBe(true);
    expect(nav.getSnapshot().entries).toHaveLength(2);
    expect(nav.canGoForward()).toBe(true);
    expect(openedWorkbench[openedWorkbench.length - 1]).toMatchObject({
      hostId: "host-a",
      botId: "bot-src",
      threadId: "thr-src",
    });

    // Forward to archived bot thread preserves archived flag.
    const fwdEntry = nav.forward()!;
    const onNavigateBotThread = vi.fn(() => true);
    navigateToNavHistoryEntry(fwdEntry, { onNavigateBotThread });
    expect(onNavigateBotThread).toHaveBeenCalledWith(
      expect.objectContaining({
        hostId: "host-b",
        botId: "bot-dst",
        threadId: "thr-dst",
        archived: true,
      }),
    );

    // Suppression blocks passive writes.
    withNavHistorySuppression(() => {
      openHostBotGraph({ hostId: "host-a", tab: "topology" });
    });
    expect(nav.getSnapshot().entries).toHaveLength(2);

    // Explicit screen/workspace/agent wrappers push cleanly.
    const openWorkspace = vi.fn();
    const openAgent = vi.fn();
    const openScreen = vi.fn();
    openWorkspaceWithHistory({ openWorkspace }, { workspaceId: "ws-x", serverId: "host-b" });
    openAgentWithHistory({ openAgent }, { agentId: "ag-x", serverId: "host-a" });
    openScreenWithHistory(openScreen, { screenId: "team-usage", hostId: "host-a" });
    openHostBotLearning({ hostId: "host-a", botId: "bot-src" });
    openHostBotTasks({ hostId: "host-a", botId: "bot-src" });

    expect(openWorkspace).toHaveBeenCalledTimes(1);
    expect(openAgent).toHaveBeenCalledTimes(1);
    expect(openScreen).toHaveBeenCalledTimes(1);
    expect(openedLearning).toHaveLength(1);
    expect(openedTasks).toHaveLength(1);
    expect(nav.getSnapshot().entries.map((e) => e.kind)).toEqual([
      "bot-thread",
      "bot-thread",
      "workspace",
      "agent",
      "screen",
      "screen",
      "screen",
    ]);
  });

  it("handles Web keyboard shortcut matching and blocks editable/editor targets", () => {
    // Editable elements blocked.
    expect(isEditableEventTarget({ tagName: "INPUT" })).toBe(true);
    expect(isEditableEventTarget({ tagName: "textarea" })).toBe(true);
    expect(isEditableEventTarget({ tagName: "SELECT" })).toBe(true);
    expect(isEditableEventTarget({ isContentEditable: true })).toBe(true);
    expect(
      isEditableEventTarget({ getAttribute: (a: string) => (a === "role" ? "textbox" : null) }),
    ).toBe(true);
    expect(
      isEditableEventTarget({
        closest: (sel: string) => (sel.includes(".cm-editor") ? {} : null),
      }),
    ).toBe(true);
    expect(isEditableEventTarget({ tagName: "DIV" })).toBe(false);

    // macOS Cmd+ArrowLeft / ArrowRight & Cmd+[ / Cmd+]
    expect(
      resolveNavHistoryShortcutDirection(
        { key: "ArrowLeft", metaKey: true, target: { tagName: "DIV" } },
        { mac: true, useBracketShortcuts: true },
      ),
    ).toBe(-1);
    expect(
      resolveNavHistoryShortcutDirection(
        { key: "ArrowRight", metaKey: true, target: { tagName: "DIV" } },
        { mac: true, useBracketShortcuts: true },
      ),
    ).toBe(1);
    expect(
      resolveNavHistoryShortcutDirection(
        { key: "[", code: "BracketLeft", metaKey: true, target: { tagName: "DIV" } },
        { mac: true, useBracketShortcuts: true },
      ),
    ).toBe(-1);
    expect(
      resolveNavHistoryShortcutDirection(
        { key: "]", code: "BracketRight", metaKey: true, target: { tagName: "DIV" } },
        { mac: true, useBracketShortcuts: true },
      ),
    ).toBe(1);

    // Blocked inside input / textarea / select / contenteditable / activeElement / composing / defaultPrevented
    expect(
      resolveNavHistoryShortcutDirection(
        { key: "ArrowLeft", metaKey: true, target: { tagName: "INPUT" } },
        { mac: true },
      ),
    ).toBeNull();
    expect(
      resolveNavHistoryShortcutDirection(
        { key: "[", metaKey: true, target: { tagName: "TEXTAREA" } },
        { mac: true },
      ),
    ).toBeNull();
    expect(
      resolveNavHistoryShortcutDirection(
        { key: "]", metaKey: true, target: { isContentEditable: true } },
        { mac: true },
      ),
    ).toBeNull();
    expect(
      resolveNavHistoryShortcutDirection(
        { key: "ArrowLeft", metaKey: true, target: { tagName: "DIV" } },
        { mac: true, activeElement: { tagName: "SELECT" } },
      ),
    ).toBeNull();
    expect(
      resolveNavHistoryShortcutDirection(
        { key: "ArrowLeft", metaKey: true, isComposing: true, target: { tagName: "DIV" } },
        { mac: true },
      ),
    ).toBeNull();
    expect(
      resolveNavHistoryShortcutDirection(
        { key: "ArrowLeft", metaKey: true, defaultPrevented: true, target: { tagName: "DIV" } },
        { mac: true },
      ),
    ).toBeNull();
    expect(
      resolveNavHistoryShortcutDirection(
        { key: "ArrowLeft", metaKey: true, shiftKey: true, target: { tagName: "DIV" } },
        { mac: true },
      ),
    ).toBeNull();

    // Non-mac Alt+Arrow & Ctrl+Bracket
    expect(
      resolveNavHistoryShortcutDirection(
        { key: "ArrowLeft", altKey: true, target: { tagName: "DIV" } },
        { mac: false },
      ),
    ).toBe(-1);
    expect(
      resolveNavHistoryShortcutDirection(
        { key: "]", ctrlKey: true, target: { tagName: "DIV" } },
        { mac: false },
      ),
    ).toBe(1);
  });

  it("P0-1: replaceCurrent writes back canonical key and threadId without truncating forward entries", () => {
    const history = createNavHistory({ maxEntries: 50, storage: null });
    history.visit({ kind: "bot-thread", hostId: "h1", botId: "b1", botName: "Conductor" });
    history.visit({ kind: "bot-thread", hostId: "h2", botId: "b2", threadId: "t2", title: "T2" });

    // Back to empty-thread slot 0 and enrich it with real threadId + canonical key.
    history.back();
    expect(history.getCurrent()?.key).toBe("bot:h1:b1:");
    const replaced = history.replaceCurrent({
      kind: "bot-thread",
      hostId: "h1",
      botId: "b1",
      botName: "Conductor",
      threadId: "t1",
      title: "Main Thread",
      archived: false,
    });
    expect(replaced?.key).toBe("bot:h1:b1:t1");
    expect(history.getCurrent()?.threadId).toBe("t1");
    expect(history.getSnapshot().entries).toHaveLength(2);
    expect(history.canGoForward()).toBe(true);
    expect(history.peekForward()?.threadId).toBe("t2");

    // Replacing when new key matches previous slot collapses duplicate while keeping forward stack intact.
    history.visit({ kind: "bot-thread", hostId: "h1", botId: "b1" });
    history.visit({ kind: "workspace", hostId: "h1", workspaceId: "ws-tail" });
    history.back();
    const collapsed = history.replaceCurrent({
      kind: "bot-thread",
      hostId: "h1",
      botId: "b1",
      threadId: "t1",
    });
    expect(collapsed?.threadId).toBe("t1");
    expect(history.getCurrent()?.key).toBe("bot:h1:b1:t1");
    expect(history.peekForward()?.workspaceId).toBe("ws-tail");
  });

  it("P0-2: canonicalizes workspace keys across JSON tuple refs and hostId/workspaceId entries", () => {
    const k1 = makeNavHistoryKey({
      kind: "workspace",
      key: JSON.stringify(["srv_1", "ws_1"]),
      hostId: "srv_1",
      workspaceId: "ws_1",
    });
    const k2 = makeNavHistoryKey({
      kind: "workspace",
      hostId: "srv_1",
      workspaceId: "ws_1",
    });
    expect(k1).toBe("ws:srv_1:ws_1");
    expect(k2).toBe("ws:srv_1:ws_1");

    const history = createNavHistory({ maxEntries: 50, storage: null });
    history.visit({
      kind: "workspace",
      key: JSON.stringify(["srv_1", "ws_1"]),
      hostId: "srv_1",
      workspaceId: "ws_1",
      label: "Checkout",
    });
    history.visit({
      kind: "workspace",
      hostId: "srv_1",
      workspaceId: "ws_1",
    });
    expect(history.getSnapshot().entries).toHaveLength(1);
    expect(history.getCurrent()?.label).toBe("Checkout");
  });

  it("P1-1 & P1-2: resetTeamCollabHostRegistry clears shared stack, openScreen routes team-collab-links, and screen entries omit hardcoded English labels", () => {
    const nav = getSharedNavHistory();
    nav.visit({ kind: "workspace", hostId: "h1", workspaceId: "ws-1" });
    expect(nav.getSnapshot().entries).toHaveLength(1);

    resetTeamCollabHostRegistry();
    expect(getSharedNavHistory().getSnapshot().entries).toHaveLength(0);

    // No hardcoded English fallback labels when caller omits label.
    openHostBotGraph({ hostId: "h1", tab: "task_flow" });
    openHostBotLearning({ hostId: "h1" });
    openHostBotTasks({ hostId: "h1" });
    const entries = getSharedNavHistory().getSnapshot().entries;
    expect(entries.map((e) => e.screenId)).toEqual([
      TEAM_BOT_GRAPH_SCREEN_ID,
      TEAM_BOT_LEARNING_SCREEN_ID,
      TEAM_BOT_TASKS_SCREEN_ID,
    ]);
    entries.forEach((entry) => {
      expect(entry.label).toBeUndefined();
    });

    // openScreen routes team-collab-links cleanly on Back.
    const openScreen = vi.fn();
    nav.visit({ kind: "screen", screenId: TEAM_LINKS_SCREEN_ID, hostId: "h1" });
    nav.visit({ kind: "bot-thread", hostId: "h1", botId: "b1", threadId: "t1" });
    const backToLinks = nav.back()!;
    expect(navigateToNavHistoryEntry(backToLinks, { openScreen })).toBe(true);
    expect(openScreen).toHaveBeenCalledWith({ screenId: TEAM_LINKS_SCREEN_ID });
  });
});
