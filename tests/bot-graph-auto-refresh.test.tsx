import React, { act } from "react";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer from "react-test-renderer";
import { StyleSheet } from "react-native";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as previewHost from "../preview/host.js";

const toastMocks = vi.hoisted(() => ({
  show: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

type PreviewHostModule = typeof import("../preview/host.js");
const hostModuleBox = vi.hoisted(() => ({ current: null as PreviewHostModule | null }));
const hostsOverrideBox = vi.hoisted(() => ({
  current: null as ReadonlyArray<{ serverId: string; label: string; status?: string }> | null,
}));
hostModuleBox.current = previewHost;

vi.mock("@getpaseo/plugin/client", async () => {
  const utils = await import("./helpers/rnw-test-utils.js");
  return utils.createBotUiClientMock({ hostModuleBox, hostsOverrideBox });
});

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  const utils = await import("./helpers/rnw-test-utils.js");
  return {
    ...utils.createBotUiComponentsMock(ReactMod, RnMod, toastMocks),
    copyText: vi.fn(),
  };
});

import {
  BOT_GRAPH_AUTO_REFRESH_INTERVAL_MS,
  BOT_GRAPH_REFRESH_DEBOUNCE_MS,
  BotGraphScreen,
} from "../client/bot-graph-screen.js";
import {
  notifyBotTasksChanged,
  notifyTeamBotsChanged,
  registerTeamCollabHost,
  resetTeamCollabHostRegistry,
} from "../client/host-registry.js";
import { resetSidebarPreferencesForTests } from "../client/web.js";
import { buildShowcaseBotTopology } from "../preview/showcase.js";
import type { BotGraphTopologyPayload } from "../shared/contracts.js";
import {
  capturePlatformAndWindow,
  findAllByTestIdUnique,
  findByTestIdUnique,
  restorePlatformAndWindow,
  setPlatformOs,
  TEST_BOT_THEME as TEST_THEME,
} from "./helpers/rnw-test-utils.js";

const PLATFORM_WINDOW_SNAPSHOT = capturePlatformAndWindow();

function installMockDocument() {
  const listeners = new Map<string, Set<() => void>>();
  let visibilityState: "visible" | "hidden" = "visible";
  const prevDoc = (globalThis as { document?: unknown }).document;
  const mockDoc = {
    get visibilityState() {
      return visibilityState;
    },
    addEventListener(type: string, fn: () => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
  };
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    writable: true,
    value: mockDoc,
  });
  return {
    setVisibility(next: "visible" | "hidden") {
      visibilityState = next;
      listeners.get("visibilitychange")?.forEach((fn) => fn());
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
    restore() {
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        writable: true,
        value: prevDoc,
      });
    },
  };
}

async function flushMicrotasks() {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  });
}

function makeMinimalHostEntry(
  hostId: string,
  _hostLabel: string,
  overrides: {
    getBotTopology: (input?: Record<string, unknown>) => Promise<BotGraphTopologyPayload>;
    listBots?: () => Promise<{ hostId: string; bots: unknown[] }>;
    getBotTask?: () => Promise<unknown>;
    updateBotTask?: (input?: Record<string, unknown>) => Promise<unknown>;
    dispatchBotTask?: (input?: Record<string, unknown>) => Promise<unknown>;
  },
): Parameters<typeof registerTeamCollabHost>[0] {
  return {
    hostId,
    assignWorkspace: async (ws) => ({
      workspaceId: ws,
      owner: null,
      gitConfigured: false,
      isWorktree: false,
    }),
    fetchSnapshot: async () => {
      throw new Error("unused");
    },
    openUsageScreen: () => {},
    openSettingsScreen: () => {},
    getBotTopology: overrides.getBotTopology as never,
    ...(overrides.listBots ? { listBots: overrides.listBots as never } : {}),
    ...(overrides.getBotTask ? { getBotTask: overrides.getBotTask as never } : {}),
    ...(overrides.updateBotTask ? { updateBotTask: overrides.updateBotTask as never } : {}),
    ...(overrides.dispatchBotTask ? { dispatchBotTask: overrides.dispatchBotTask as never } : {}),
  };
}

describe("BotGraphScreen auto-refresh lifecycle and draft preservation", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    hostsOverrideBox.current = null;
    previewHost.resetPreviewHostState();
    resetSidebarPreferencesForTests();
    resetTeamCollabHostRegistry();
    restorePlatformAndWindow(PLATFORM_WINDOW_SNAPSHOT);
  });

  it("debounces task/bot events at 400ms, disables periodic polling when auto-refresh is off, polls strictly every 30s when on, catches up on visible, and cleans up on unmount", async () => {
    setPlatformOs("web");
    vi.useFakeTimers();
    const mockDoc = installMockDocument();

    const baseTopo = buildShowcaseBotTopology("host-a", {
      mode: "live",
      includeHistory30d: false,
    });
    const topoWithPresence: BotGraphTopologyPayload = {
      ...baseTopo,
      roomPresence: [
        {
          roomKey: "member:bob",
          memberDisplayName: "Bob",
          activeCount: 1,
          blockedCount: 0,
          hasPendingReply: false,
        },
      ],
    };

    const getBotTopology = vi.fn(async (_input?: Record<string, unknown>) => topoWithPresence);
    hostsOverrideBox.current = [{ serverId: "host-a", label: "Host A", status: "online" }];
    const reg = registerTeamCollabHost(
      makeMinimalHostEntry("host-a", "Host A", {
        getBotTopology,
      }),
    );

    let tree!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "host-a", label: "Host A" } as never}
            layout={{ compact: false, platform: "web", width: 1280, height: 820 } as never}
            params={{ hostId: "host-a", actorMemberId: "alice" }}
          />,
        );
      });
      await flushMicrotasks();

      expect(getBotTopology).toHaveBeenCalledTimes(1);
      // Privacy zero-regression: viewerHostId, actorMemberId, and 5-key roomPresence preserved
      expect(getBotTopology.mock.calls[0]?.[0]).toMatchObject({
        viewerHostId: "host-a",
        actorMemberId: "alice",
        mode: "live",
      });

      // Burst of task + bot events coalesces into 1 refresh after 400ms
      act(() => {
        notifyBotTasksChanged();
        notifyTeamBotsChanged();
        notifyBotTasksChanged();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(BOT_GRAPH_REFRESH_DEBOUNCE_MS - 1);
      });
      expect(getBotTopology).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      await flushMicrotasks();
      expect(getBotTopology).toHaveBeenCalledTimes(2);
      expect(getBotTopology.mock.calls[1]?.[0]).toMatchObject({
        viewerHostId: "host-a",
        actorMemberId: "alice",
      });

      // Single gate: with auto-refresh OFF (default), advancing 60s triggers ZERO periodic polls.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(getBotTopology).toHaveBeenCalledTimes(2);

      // Enable auto-refresh (30s): advancing 60s fires strictly 2 periodic polls (no 20s+30s overlap).
      await act(async () => {
        findByTestIdUnique(tree.root, "bot-live-auto-refresh-toggle").props.onPress?.();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(BOT_GRAPH_AUTO_REFRESH_INTERVAL_MS * 2);
      });
      await flushMicrotasks();
      expect(getBotTopology).toHaveBeenCalledTimes(4);

      // Hidden tab pauses periodic polling and ignores incoming events
      act(() => {
        mockDoc.setVisibility("hidden");
        notifyBotTasksChanged();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(getBotTopology).toHaveBeenCalledTimes(4);

      // Returning visible triggers immediate catch-up refresh once and restarts 30s timer
      act(() => {
        mockDoc.setVisibility("visible");
      });
      await flushMicrotasks();
      expect(getBotTopology).toHaveBeenCalledTimes(5);
      expect(getBotTopology.mock.calls[4]?.[0]).toMatchObject({
        viewerHostId: "host-a",
        actorMemberId: "alice",
      });

      // Unmount cleans up visibility listeners and all timers
      await act(async () => {
        tree.unmount();
      });
      expect(mockDoc.listenerCount("visibilitychange")).toBe(0);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(getBotTopology).toHaveBeenCalledTimes(5);
    } finally {
      mockDoc.restore();
      reg.dispose();
    }
  });

  it("drops stale topology responses across host switch and preserves roomPresence 5-field contract", async () => {
    setPlatformOs("web");
    vi.useFakeTimers();

    let resolveSlowHostA!: (payload: BotGraphTopologyPayload) => void;
    const hostATopo = buildShowcaseBotTopology("host-a", {
      mode: "live",
      includeHistory30d: false,
    });
    const hostBTopo: BotGraphTopologyPayload = {
      ...buildShowcaseBotTopology("host-b", {
        mode: "live",
        includeHistory30d: false,
      }),
      roomPresence: [
        {
          roomKey: "member:carol",
          memberDisplayName: "Carol",
          activeCount: 1,
          blockedCount: 1,
          hasPendingReply: true,
        },
      ],
    };

    const getTopoA = vi.fn(
      (_input?: Record<string, unknown>) =>
        new Promise<BotGraphTopologyPayload>((res) => {
          resolveSlowHostA = res;
        }),
    );
    const getTopoB = vi.fn(async (_input?: Record<string, unknown>) => hostBTopo);
    hostsOverrideBox.current = [
      { serverId: "host-a", label: "Host A", status: "online" },
      { serverId: "host-b", label: "Host B", status: "online" },
    ];
    const regA = registerTeamCollabHost(
      makeMinimalHostEntry("host-a", "Host A", {
        getBotTopology: getTopoA,
      }),
    );
    const regB = registerTeamCollabHost(
      makeMinimalHostEntry("host-b", "Host B", {
        getBotTopology: getTopoB,
      }),
    );

    let tree!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "host-a", label: "Host A" } as never}
            layout={{ compact: false, platform: "web", width: 1280, height: 820 } as never}
            params={{ hostId: "host-a", actorMemberId: "alice" }}
          />,
        );
      });
      await flushMicrotasks();
      expect(getTopoA).toHaveBeenCalledTimes(1);

      // Switch host before host-a resolves
      await act(async () => {
        tree.update(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "host-b", label: "Host B" } as never}
            layout={{ compact: false, platform: "web", width: 1280, height: 820 } as never}
            params={{ hostId: "host-b", actorMemberId: "alice" }}
          />,
        );
      });
      await flushMicrotasks();
      expect(getTopoB).toHaveBeenCalledTimes(1);
      expect(getTopoB.mock.calls[0]?.[0]).toMatchObject({
        viewerHostId: "host-b",
        actorMemberId: "alice",
      });
      expect(Object.keys(hostBTopo.roomPresence![0]!).sort()).toEqual([
        "activeCount",
        "blockedCount",
        "hasPendingReply",
        "memberDisplayName",
        "roomKey",
      ]);

      // Resolve slow host-a response after switch: must not clobber host-b UI or trigger error
      await act(async () => {
        resolveSlowHostA(hostATopo);
      });
      await flushMicrotasks();
      expect(findAllByTestIdUnique(tree.root, "bot-live-graph-panel")).toHaveLength(1);

      await act(async () => {
        tree.unmount();
      });
    } finally {
      regA.dispose();
      regB.dispose();
    }
  });

  it("preserves open bot_blocked drawer, handoffNote draft, and stale snapshot during background auto-refresh", async () => {
    setPlatformOs("web");
    vi.useFakeTimers();

    const baseTopo = buildShowcaseBotTopology("host-d", {
      mode: "live",
      includeHistory30d: false,
    });
    const bot = baseTopo.bots[0]!;
    const altBot = baseTopo.bots[1]!;
    const blockedTask: NonNullable<BotGraphTopologyPayload["tasks"]>[number] = {
      nodeKey: "task:tsk_blocked_draft",
      taskId: "tsk_blocked_draft",
      rootTaskId: "tsk_blocked_draft",
      threadId: null,
      ownerBotId: bot.botId,
      title: "Fix flaky CI gate",
      status: "blocked",
      driftState: "none",
      executorKind: "self",
      delegationDepth: 0,
      delegationDepthLimitReached: false,
      delegationRunCount: 0,
      reopenCount: 0,
      blockedReason: "Waiting on test fixture",
      isExpanded: true,
    };
    const topo1: BotGraphTopologyPayload = {
      ...baseTopo,
      bots: baseTopo.bots.map((b, idx) =>
        idx === 0
          ? {
              ...b,
              blockedTaskCount: 1,
              outgoingSummary: {
                activeCount: 1,
                runningCount: 0,
                blockedCount: 1,
                queuedCount: 0,
                totalCount: 1,
              },
            }
          : b,
      ),
      tasks: [blockedTask],
      generatedAt: "2026-12-30T00:00:01.000Z",
    };
    const topo2: BotGraphTopologyPayload = {
      ...topo1,
      generatedAt: "2026-12-30T00:00:25.000Z",
    };
    let callIdx = 0;
    const getBotTopology = vi.fn(async () => {
      callIdx += 1;
      return callIdx === 1 ? topo1 : topo2;
    });
    hostsOverrideBox.current = [{ serverId: "host-d", label: "Host D", status: "online" }];
    const reg = registerTeamCollabHost(
      makeMinimalHostEntry("host-d", "Host D", {
        getBotTopology,
        listBots: async () => ({
          hostId: "host-d",
          bots: [
            {
              bot: {
                id: bot.botId,
                name: bot.name,
                shortName: null,
                scope: "team",
              },
              canEdit: true,
            },
            {
              bot: {
                id: altBot.botId,
                name: altBot.name,
                shortName: null,
                scope: "team",
              },
              canEdit: true,
            },
          ],
        }),
        getBotTask: async () => ({
          task: {
            taskId: blockedTask.taskId,
            rootTaskId: blockedTask.rootTaskId,
            parentTaskId: null,
            title: blockedTask.title,
            status: "blocked",
            ownerBotId: bot.botId,
            requesterKind: "member",
            requesterId: "alice",
            blockedReason: blockedTask.blockedReason,
            autoCreated: false,
            createdAt: "2026-12-30T00:00:00.000Z",
            updatedAt: "2026-12-30T00:00:00.000Z",
          },
          events: [],
          links: [],
        }),
        updateBotTask: async () => ({ ok: true }),
        dispatchBotTask: async () => ({ ok: true }),
      }),
    );

    let tree!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "host-d", label: "Host D" } as never}
            layout={{ compact: false, platform: "web", width: 1280, height: 820 } as never}
            params={{
              hostId: "host-d",
              actorMemberId: "alice",
              focusBotId: bot.botId,
            }}
          />,
        );
      });
      await flushMicrotasks();

      const blockedBadge = findByTestIdUnique(tree.root, `bot-badge-out-${bot.botId}`);
      await act(async () => {
        blockedBadge.props.onPress?.({ stopPropagation: () => {} });
      });
      await flushMicrotasks();

      expect(findByTestIdUnique(tree.root, `bot-graph-blocked-drawer-${bot.botId}`)).toBeTruthy();

      const handoffBtn = findByTestIdUnique(
        tree.root,
        `bot-graph-blocked-handoff-btn-${blockedTask.taskId}`,
      );
      await act(async () => {
        handoffBtn.props.onPress?.();
      });
      await flushMicrotasks();

      const altTargetBtn = findByTestIdUnique(
        tree.root,
        `bot-graph-blocked-handoff-target-${blockedTask.taskId}-${altBot.botId}`,
      );
      await act(async () => {
        altTargetBtn.props.onPress?.();
      });

      const noteInput = findByTestIdUnique(
        tree.root,
        `bot-graph-blocked-handoff-note-${blockedTask.taskId}`,
      );
      await act(async () => {
        noteInput.props.onChangeText("Please rerun with isolated fixtures");
      });

      // Trigger background refresh: canvas stays mounted, drawer stays open, and target + note drafts stay intact
      act(() => {
        notifyBotTasksChanged();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(BOT_GRAPH_REFRESH_DEBOUNCE_MS);
      });
      await flushMicrotasks();
      expect(getBotTopology).toHaveBeenCalledTimes(2);
      expect(findByTestIdUnique(tree.root, "bot-live-graph-panel")).toBeTruthy();
      expect(findByTestIdUnique(tree.root, `bot-graph-blocked-drawer-${bot.botId}`)).toBeTruthy();
      expect(
        StyleSheet.flatten(
          findByTestIdUnique(
            tree.root,
            `bot-graph-blocked-handoff-target-${blockedTask.taskId}-${altBot.botId}`,
          ).props.style,
        )?.borderColor,
      ).toBe(TEST_THEME.colors.accent);
      expect(
        findByTestIdUnique(tree.root, `bot-graph-blocked-handoff-note-${blockedTask.taskId}`).props
          .value,
      ).toBe("Please rerun with isolated fixtures");
    } finally {
      await act(async () => {
        tree?.unmount();
      });
      reg.dispose();
    }
  });

  it("queues a catch-up refresh when returning visible while an older request is still in flight", async () => {
    setPlatformOs("web");
    vi.useFakeTimers();
    const mockDoc = installMockDocument();

    const baseTopo = buildShowcaseBotTopology("host-v", {
      mode: "live",
      includeHistory30d: false,
    });
    const resolvers: Array<(payload: BotGraphTopologyPayload) => void> = [];
    const getBotTopology = vi.fn(
      () =>
        new Promise<BotGraphTopologyPayload>((res) => {
          resolvers.push(res);
        }),
    );
    hostsOverrideBox.current = [{ serverId: "host-v", label: "Host V", status: "online" }];
    const reg = registerTeamCollabHost(
      makeMinimalHostEntry("host-v", "Host V", { getBotTopology }),
    );

    let tree!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "host-v", label: "Host V" } as never}
            layout={{ compact: false, platform: "web", width: 1280, height: 820 } as never}
            params={{ hostId: "host-v", actorMemberId: "alice" }}
          />,
        );
      });
      await flushMicrotasks();
      expect(getBotTopology).toHaveBeenCalledTimes(1);

      // Tab goes hidden and returns visible while request #1 is still in flight
      act(() => {
        mockDoc.setVisibility("hidden");
        mockDoc.setVisibility("visible");
      });
      // Must not fire duplicate request while #1 is in flight
      expect(getBotTopology).toHaveBeenCalledTimes(1);

      // When request #1 settles, pending catch-up immediately triggers request #2
      await act(async () => {
        resolvers[0]!(baseTopo);
      });
      await flushMicrotasks();
      expect(getBotTopology).toHaveBeenCalledTimes(2);

      await act(async () => {
        resolvers[1]!(baseTopo);
      });
      await flushMicrotasks();
      expect(getBotTopology).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => {
        tree?.unmount();
      });
      mockDoc.restore();
      reg.dispose();
    }
  });

  it("keeps stale history_30d snapshot visible when a background refresh fails", async () => {
    setPlatformOs("web");
    vi.useFakeTimers();

    const liveTopo = buildShowcaseBotTopology("host-h", {
      mode: "live",
      includeHistory30d: false,
    });
    const historyTopo = buildShowcaseBotTopology("host-h", {
      mode: "history_30d",
      includeHistory30d: true,
    });
    let historyCalls = 0;
    const getBotTopology = vi.fn(async (input?: Record<string, unknown>) => {
      if (input?.mode === "history_30d") {
        historyCalls += 1;
        if (historyCalls === 1) {
          return historyTopo;
        }
        throw new Error("history temporary failure");
      }
      return liveTopo;
    });
    hostsOverrideBox.current = [{ serverId: "host-h", label: "Host H", status: "online" }];
    const reg = registerTeamCollabHost(
      makeMinimalHostEntry("host-h", "Host H", { getBotTopology }),
    );

    let tree!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "host-h", label: "Host H" } as never}
            layout={{ compact: false, platform: "web", width: 1280, height: 820 } as never}
            params={{ hostId: "host-h", actorMemberId: "alice", tab: "history" }}
          />,
        );
      });
      await flushMicrotasks();
      expect(historyCalls).toBe(1);
      const textBefore = JSON.stringify(tree.toJSON());
      expect(textBefore).toContain("v2.3.8 changelog broadcast");

      // Event refresh fails for history_30d: stale snapshot remains and error message appears
      act(() => {
        notifyBotTasksChanged();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(BOT_GRAPH_REFRESH_DEBOUNCE_MS);
      });
      await flushMicrotasks();
      expect(historyCalls).toBe(2);
      const textAfter = JSON.stringify(tree.toJSON());
      expect(textAfter).toContain("history temporary failure");
      expect(textAfter).toContain("v2.3.8 changelog broadcast");
    } finally {
      await act(async () => {
        tree?.unmount();
      });
      reg.dispose();
    }
  });
});
