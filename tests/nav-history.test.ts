// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import enLocale from "../client/locales/en.json";
import zhCNLocale from "../client/locales/zh-CN.json";
import {
  isNavHistoryEntryDispatchable,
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
  TEAM_USAGE_SCREEN_ID,
} from "../client/messages.js";
import {
  createNavHistory,
  createWorkspaceHistory,
  getNavHistoryEntryLabel,
  getSharedNavHistory,
  makeNavHistoryKey,
  NAV_HISTORY_MAX_ENTRIES,
  resetSharedNavHistoryForTests,
  stripBotPrefix,
  withNavHistorySuppression,
  type NavHistoryEntry,
  type NavHistoryStorageAdapter,
} from "../client/sidebar-history.js";
import {
  isEditableEventTarget,
  isMacWebPlatform,
  resolveNavHistoryShortcutDirection,
  subscribeNavHistoryShortcuts,
} from "../client/web.js";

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

    // Register host openers so openHostBot* dispatches and records history.
    registerTeamCollabHost({
      hostId: "h1",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: false,
        isWorktree: false,
      }),
      fetchSnapshot: async () => ({}) as never,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      openBotGraph: vi.fn(),
      openBotLearning: vi.fn(),
      openBotTasks: vi.fn(),
    });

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

  it("collapses right-adjacent and both-sides duplicates in replaceCurrent while preserving forward entries", () => {
    const history = createNavHistory({ maxEntries: 50, storage: null });
    history.visit({ kind: "bot-thread", hostId: "h1", botId: "b1" });
    history.visit({
      kind: "bot-thread",
      hostId: "h1",
      botId: "b1",
      threadId: "t1",
      botName: "Conductor",
      title: "Original title",
    });
    history.visit({ kind: "workspace", hostId: "h1", workspaceId: "ws-tail" });

    // Back to slot 0 (unresolved bot-thread without threadId), then resolve to t1 (matches slot 1).
    history.back();
    history.back();
    const rightCollapsed = history.replaceCurrent({
      kind: "bot-thread",
      hostId: "h1",
      botId: "b1",
      threadId: "t1",
      title: "Updated title",
    });
    expect(rightCollapsed?.key).toBe("bot:h1:b1:t1");
    expect(rightCollapsed?.botName).toBe("Conductor");
    expect(rightCollapsed?.title).toBe("Updated title");
    expect(history.getSnapshot().entries.map((e) => e.key)).toEqual([
      "bot:h1:b1:t1",
      "ws:h1:ws-tail",
    ]);
    expect(history.getSnapshot().index).toBe(0);
    expect(history.peekForward()?.workspaceId).toBe("ws-tail");

    // Both-sides collapse: [A, B, A, tail] replacing B with A -> [A, tail] at index 0.
    const h2 = createNavHistory({ maxEntries: 50, storage: null });
    h2.visit({ kind: "bot-thread", hostId: "h1", botId: "b1", threadId: "t1", botName: "Alpha" });
    h2.visit({ kind: "bot-thread", hostId: "h1", botId: "b2" });
    h2.visit({ kind: "bot-thread", hostId: "h1", botId: "b1", threadId: "t1", title: "Release" });
    h2.visit({ kind: "workspace", hostId: "h1", workspaceId: "ws-end" });
    h2.back();
    h2.back();
    const bothCollapsed = h2.replaceCurrent({
      kind: "bot-thread",
      hostId: "h1",
      botId: "b1",
      threadId: "t1",
    });
    expect(bothCollapsed?.botName).toBe("Alpha");
    expect(bothCollapsed?.title).toBe("Release");
    expect(h2.getSnapshot().entries.map((e) => e.key)).toEqual(["bot:h1:b1:t1", "ws:h1:ws-end"]);
    expect(h2.getSnapshot().index).toBe(0);
    expect(h2.peekForward()?.workspaceId).toBe("ws-end");
  });

  it("returns true on void openHostBot* dispatch and records history", () => {
    const openBotWorkbench = vi.fn(() => undefined);
    const openBotGraph = vi.fn(() => undefined);
    const openBotLearning = vi.fn(() => undefined);
    const openBotTasks = vi.fn(() => undefined);

    registerTeamCollabHost({
      hostId: "h1",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: false,
        isWorktree: false,
      }),
      fetchSnapshot: async () => ({}) as never,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      openBotWorkbench,
      openBotGraph,
      openBotLearning,
      openBotTasks,
    });

    const nav = getSharedNavHistory();
    expect(nav.getSnapshot().entries).toHaveLength(0);

    expect(openHostBotWorkbench({ hostId: "h1", botId: "b1", threadId: "t1" })).toBe(true);
    expect(openHostBotGraph({ hostId: "h1", tab: "task_flow" })).toBe(true);
    expect(openHostBotLearning({ hostId: "h1", botId: "b1" })).toBe(true);
    expect(openHostBotTasks({ hostId: "h1", botId: "b1" })).toBe(true);

    expect(openBotWorkbench).toHaveBeenCalledTimes(1);
    expect(openBotGraph).toHaveBeenCalledTimes(1);
    expect(openBotLearning).toHaveBeenCalledTimes(1);
    expect(openBotTasks).toHaveBeenCalledTimes(1);

    const entries = nav.getSnapshot().entries;
    expect(entries).toHaveLength(4);
    expect(entries.map((e) => e.kind)).toEqual(["bot-thread", "screen", "screen", "screen"]);
    expect(entries.slice(1).map((e) => e.screenId)).toEqual([
      TEAM_BOT_GRAPH_SCREEN_ID,
      TEAM_BOT_LEARNING_SCREEN_ID,
      TEAM_BOT_TASKS_SCREEN_ID,
    ]);

    // navigateToNavHistoryEntry returns true for each void-opener branch without appending history.
    for (const entry of entries) {
      expect(navigateToNavHistoryEntry(entry)).toBe(true);
    }
    expect(nav.getSnapshot().entries).toHaveLength(4);
    expect(openBotWorkbench).toHaveBeenCalledTimes(2);
    expect(openBotGraph).toHaveBeenCalledTimes(2);
    expect(openBotLearning).toHaveBeenCalledTimes(2);
    expect(openBotTasks).toHaveBeenCalledTimes(2);
  });

  it("does not push to history stack when openHostBot* lacks an opener", () => {
    const nav = getSharedNavHistory();
    expect(nav.getSnapshot().entries).toHaveLength(0);

    expect(openHostBotWorkbench({ hostId: "missing-host", botId: "b1", threadId: "t1" })).toBe(
      false,
    );
    expect(openHostBotGraph({ hostId: "missing-host", tab: "task_flow" })).toBe(false);
    expect(openHostBotLearning({ hostId: "missing-host", botId: "b1" })).toBe(false);
    expect(openHostBotTasks({ hostId: "missing-host", botId: "b1" })).toBe(false);
    expect(nav.getSnapshot().entries).toHaveLength(0);

    // Seed an existing entry with forward slot and verify failed openHostBot* does not truncate forward.
    nav.visit({ kind: "workspace", hostId: "h1", workspaceId: "ws-1" });
    nav.visit({ kind: "workspace", hostId: "h1", workspaceId: "ws-2" });
    nav.back();
    expect(openHostBotWorkbench({ hostId: "missing-host", botId: "b1" })).toBe(false);
    expect(nav.getSnapshot().entries).toHaveLength(2);
    expect(nav.peekForward()?.workspaceId).toBe("ws-2");
  });

  it("preserves archived thread source metadata from setActiveTeamCollabBot on cold start", () => {
    const openAgent = vi.fn();
    setActiveTeamCollabBot({
      hostId: "h1",
      botId: "b1",
      threadId: "thr-archived-1",
      archived: true,
    });

    openAgentWithHistory({ openAgent }, { agentId: "ag-1", serverId: "h1", label: "Worker" });

    const snap = getSharedNavHistory().getSnapshot();
    expect(snap.entries).toHaveLength(2);
    expect(snap.entries[0]).toMatchObject({
      kind: "bot-thread",
      hostId: "h1",
      botId: "b1",
      threadId: "thr-archived-1",
      archived: true,
    });
    expect(snap.entries[1]).toMatchObject({
      kind: "agent",
      hostId: "h1",
      agentId: "ag-1",
      label: "Worker",
    });
    expect(openAgent).toHaveBeenCalledWith({ agentId: "ag-1", serverId: "h1" });
  });

  it("evaluates isNavHistoryEntryDispatchable consistently and skips unavailable team-collab-links entries", () => {
    const linksEntry: NavHistoryEntry = {
      kind: "screen",
      key: `screen:${TEAM_LINKS_SCREEN_ID}`,
      screenId: TEAM_LINKS_SCREEN_ID,
      hostId: "h1",
    };
    const usageEntry: NavHistoryEntry = {
      kind: "screen",
      key: `screen:${TEAM_USAGE_SCREEN_ID}`,
      screenId: TEAM_USAGE_SCREEN_ID,
      hostId: "h1",
    };
    const graphEntry: NavHistoryEntry = {
      kind: "screen",
      key: `screen:${TEAM_BOT_GRAPH_SCREEN_ID}`,
      screenId: TEAM_BOT_GRAPH_SCREEN_ID,
      hostId: "h1",
    };
    const wsEntry: NavHistoryEntry = {
      kind: "workspace",
      key: "ws:h1:ws-1",
      hostId: "h1",
      workspaceId: "ws-1",
    };
    const agentEntry: NavHistoryEntry = {
      kind: "agent",
      key: "agent:h1:ag-1",
      hostId: "h1",
      agentId: "ag-1",
    };
    const botEntry: NavHistoryEntry = {
      kind: "bot-thread",
      key: "bot:h1:b1:t1",
      hostId: "h1",
      botId: "b1",
      threadId: "t1",
    };

    // Without openScreen or host openers.
    expect(isNavHistoryEntryDispatchable(linksEntry)).toBe(false);
    expect(isNavHistoryEntryDispatchable(usageEntry)).toBe(false);
    expect(isNavHistoryEntryDispatchable(graphEntry)).toBe(false);
    expect(isNavHistoryEntryDispatchable(wsEntry)).toBe(false);
    expect(isNavHistoryEntryDispatchable(agentEntry)).toBe(false);
    expect(isNavHistoryEntryDispatchable(botEntry)).toBe(false);

    // With openScreen and navigation overrides.
    const openScreen = vi.fn();
    const openAgent = vi.fn();
    const openWorkspace = vi.fn();
    expect(isNavHistoryEntryDispatchable(linksEntry, { openScreen })).toBe(true);
    expect(isNavHistoryEntryDispatchable(agentEntry, { navigation: { openAgent } })).toBe(true);
    expect(isNavHistoryEntryDispatchable(wsEntry, { navigation: { openWorkspace } })).toBe(true);
    expect(isNavHistoryEntryDispatchable(wsEntry, { navigation: {} })).toBe(false);
    expect(navigateToNavHistoryEntry(wsEntry, { navigation: {} })).toBe(false);
    expect(
      isNavHistoryEntryDispatchable(wsEntry, {
        navigation: { openWorkspace },
        canNavigateWorkspace: () => false,
      }),
    ).toBe(false);
    expect(isNavHistoryEntryDispatchable(botEntry, { canNavigateBotThread: () => true })).toBe(
      true,
    );

    // Host openers satisfy graph/usage without openScreen.
    const openUsageScreen = vi.fn();
    const openBotGraph = vi.fn();
    registerTeamCollabHost({
      hostId: "h1",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: false,
        isWorktree: false,
      }),
      fetchSnapshot: async () => ({}) as never,
      openUsageScreen,
      openSettingsScreen: () => {},
      openBotGraph,
    });
    expect(isNavHistoryEntryDispatchable(usageEntry)).toBe(true);
    expect(isNavHistoryEntryDispatchable(graphEntry)).toBe(true);
    expect(isNavHistoryEntryDispatchable(linksEntry)).toBe(false);

    // History stack skips unavailable team-collab-links when openScreen is absent.
    const history = createNavHistory({ maxEntries: 50, storage: null });
    history.visit(wsEntry);
    history.visit(linksEntry);
    history.visit(agentEntry);
    const skipped = history.back((entry) =>
      isNavHistoryEntryDispatchable(entry, { navigation: { openWorkspace, openAgent } }),
    );
    expect(skipped?.key).toBe(wsEntry.key);

    // With openScreen present, back navigates straight to team-collab-links.
    history.forward();
    history.forward();
    const toLinks = history.back((entry) =>
      isNavHistoryEntryDispatchable(entry, {
        navigation: { openWorkspace, openAgent },
        openScreen,
      }),
    );
    expect(toLinks?.key).toBe(linksEntry.key);
    expect(
      navigateToNavHistoryEntry(toLinks!, {
        navigation: { openWorkspace, openAgent },
        openScreen,
      }),
    ).toBe(true);
    expect(openScreen).toHaveBeenCalledWith({ screenId: TEAM_LINKS_SCREEN_ID });
  });

  it("dispatches subscribeNavHistoryShortcuts by priority (20/15/10) and detaches on cleanup", () => {
    const g = globalThis as {
      window?: {
        addEventListener(type: string, listener: (e: unknown) => void, capture?: boolean): void;
        removeEventListener(type: string, listener: (e: unknown) => void, capture?: boolean): void;
      };
      document?: { activeElement?: unknown };
    };
    const prevWindow = g.window;
    const prevDocument = g.document;
    const listeners = new Map<string, Array<(e: unknown) => void>>();
    const addSpy = vi.fn((type: string, listener: (e: unknown) => void) => {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    });
    const removeSpy = vi.fn((type: string, listener: (e: unknown) => void) => {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(listener);
      if (idx >= 0) list.splice(idx, 1);
    });

    g.window = { addEventListener: addSpy, removeEventListener: removeSpy };
    g.document = { activeElement: null };

    const mac = isMacWebPlatform();
    const fireKey = (key: string) => {
      const event = {
        key,
        metaKey: mac,
        ctrlKey: !mac,
        altKey: false,
        shiftKey: false,
        target: null,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      };
      (listeners.get("keydown") ?? []).forEach((fn) => fn(event));
      return event;
    };

    try {
      const calls: string[] = [];
      const off10 = subscribeNavHistoryShortcuts({
        priority: 10,
        useBracketShortcuts: true,
        onNavigateHistory: (dir) => calls.push(`p10:${dir}`),
      });
      const off15 = subscribeNavHistoryShortcuts({
        priority: 15,
        useBracketShortcuts: true,
        onNavigateHistory: (dir) => calls.push(`p15:${dir}`),
      });
      const off20 = subscribeNavHistoryShortcuts({
        priority: 20,
        useBracketShortcuts: true,
        onNavigateHistory: (dir) => calls.push(`p20:${dir}`),
      });

      const ev1 = fireKey("[");
      expect(ev1.preventDefault).toHaveBeenCalledTimes(1);
      expect(calls).toEqual(["p20:-1"]);

      // Unsubscribe priority 20 -> priority 15 becomes active.
      off20();
      fireKey("]");
      expect(calls).toEqual(["p20:-1", "p15:1"]);

      // Unsubscribe priority 15 -> priority 10 becomes active.
      off15();
      fireKey("[");
      expect(calls).toEqual(["p20:-1", "p15:1", "p10:-1"]);

      // Unsubscribe last listener -> detaches DOM listeners cleanly.
      off10();
      expect(removeSpy).toHaveBeenCalledWith("keydown", expect.any(Function), true);
      expect(removeSpy).toHaveBeenCalledWith("mouseup", expect.any(Function), true);
      expect(listeners.get("keydown") ?? []).toHaveLength(0);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });

  it("supports omitBotPrefix option in getNavHistoryEntryLabel without altering cross-bot labels", () => {
    const entry: NavHistoryEntry = {
      kind: "bot-thread",
      key: "bot:srv_m4:bot-coo:thr-1",
      hostId: "srv_m4",
      botId: "bot-coo",
      botName: "COO",
      threadId: "thr-1",
      title: "Release checklist",
    };
    expect(getNavHistoryEntryLabel(entry)).toBe("COO · Release checklist");
    expect(getNavHistoryEntryLabel(entry, { omitBotPrefix: true })).toBe("Release checklist");
    expect(getNavHistoryEntryLabel(entry, { omitBotPrefix: false })).toBe(
      "COO · Release checklist",
    );

    const titlelessEntry: NavHistoryEntry = {
      kind: "bot-thread",
      key: "bot:srv_m4:bot-coo:thr-2",
      hostId: "srv_m4",
      botId: "bot-coo",
      botName: "COO",
      threadId: "thr-2",
    };
    expect(getNavHistoryEntryLabel(titlelessEntry, { omitBotPrefix: true })).toBe("COO");

    // Embedded "<BotName> · #N" and "<BotName>: ..." titles must strip cleanly without double prefix.
    expect(stripBotPrefix("COO · #3", "COO")).toBe("#3");
    expect(stripBotPrefix("COO: Webhook", "COO")).toBe("Webhook");
    expect(stripBotPrefix("coo：日报", "COO")).toBe("日报");
    expect(stripBotPrefix("Ops Sentinel · Ops Sentinel · #3", "Ops Sentinel")).toBe("#3");

    const embeddedHash: NavHistoryEntry = {
      kind: "bot-thread",
      key: "bot:srv_m4:bot-coo:thr-3",
      hostId: "srv_m4",
      botId: "bot-coo",
      botName: "COO",
      threadId: "thr-3",
      title: "COO · #3",
    };
    const embeddedColon: NavHistoryEntry = {
      kind: "bot-thread",
      key: "bot:srv_m4:bot-coo:thr-4",
      hostId: "srv_m4",
      botId: "bot-coo",
      botName: "COO",
      threadId: "thr-4",
      title: "COO: Webhook",
    };
    expect(getNavHistoryEntryLabel(embeddedHash, { omitBotPrefix: true })).toBe("#3");
    expect(getNavHistoryEntryLabel(embeddedHash, { omitBotPrefix: false })).toBe("COO · #3");
    expect(getNavHistoryEntryLabel(embeddedColon, { omitBotPrefix: true })).toBe("Webhook");
    expect(getNavHistoryEntryLabel(embeddedColon, { omitBotPrefix: false })).toBe("COO · Webhook");
  });

  it("defines required nav history and linked tasks i18n keys in both en and zh-CN locales", () => {
    const sidebarKeys = [
      "navBack",
      "navBackPlain",
      "navForward",
      "navForwardPlain",
      "navBackTo",
      "navBackToPlain",
      "navForwardTo",
      "navForwardToPlain",
      "navReturnToSource",
      "navReturnShort",
      "navArchivedSuffix",
      "navHistoryListLabel",
      "navHistoryTitle",
      "navHistoryCurrent",
      "navHistoryArchived",
      "navHistoryEmpty",
      "navFallbackBotThread",
      "navFallbackAgent",
      "navFallbackWorkspace",
      "navFallbackScreen",
      "navScreenBotGraph",
      "navScreenTaskFlow",
      "navScreenBotLearning",
      "navScreenBotTasks",
      "navScreenUsage",
      "navScreenLinks",
    ] as const;
    sidebarKeys.forEach((key) => {
      expect(enLocale.sidebarView[key], `Missing en sidebarView.${key}`).toBeTruthy();
      expect(zhCNLocale.sidebarView[key], `Missing zh-CN sidebarView.${key}`).toBeTruthy();
    });
    expect(enLocale.bots.threadLinkedTasksLabel).toBeTruthy();
    expect(zhCNLocale.bots.threadLinkedTasksLabel).toBeTruthy();
  });

  it("keeps header bars stacked above content and wraps Modal children in Modal.Content", () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const controlsSrc = readFileSync(
      path.join(repoRoot, "client/nav-history-controls.tsx"),
      "utf8",
    );
    const modalIdx = controlsSrc.indexOf("<Modal ");
    expect(modalIdx).toBeGreaterThan(-1);
    const modalCloseIdx = controlsSrc.indexOf("</Modal>", modalIdx);
    expect(controlsSrc.slice(modalIdx, modalCloseIdx)).toContain("<Modal.Content");
    expect(controlsSrc).toMatch(/menuPopover:\s*\{[\s\S]*?position:\s*"absolute"/);

    for (const [file, styleRe] of [
      ["client/bot-workbench-screen.tsx", /headerBar:\s*\{[\s\S]*?zIndex:\s*\d+/],
      ["client/bot-workbench-screen.tsx", /headerLeftCluster:\s*\{[\s\S]*?zIndex:\s*\d+/],
      ["client/bot-graph-screen.tsx", /topBar:\s*\{[\s\S]*?zIndex:\s*\d+/],
      ["client/bot-graph-screen.tsx", /titleBlock:\s*\{[\s\S]*?zIndex:\s*\d+/],
      ["client/bot-tasks-screen.tsx", /topBar:\s*\{[\s\S]*?zIndex:\s*\d+/],
      ["client/bot-tasks-screen.tsx", /titleBlock:\s*\{[\s\S]*?zIndex:\s*\d+/],
      ["client/bot-learning-tab.tsx", /header:\s*\{[\s\S]*?zIndex:\s*\d+/],
      ["client/bot-learning-tab.tsx", /titleRow:\s*\{[\s\S]*?zIndex:\s*\d+/],
    ] as const) {
      const src = readFileSync(path.join(repoRoot, file), "utf8");
      expect(src, `${file} header style must declare numeric zIndex`).toMatch(styleRe);
    }
  });
});
