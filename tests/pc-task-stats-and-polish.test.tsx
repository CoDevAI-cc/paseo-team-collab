import React, { act } from "react";
import { StyleSheet } from "react-native";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import zhCN from "../client/locales/zh-CN.json";
import type { BotGraphTopologyPayload } from "../shared/contracts.js";
import { BotGraphBlockedDrawerBody } from "../client/bot-graph-blocked-drawer-body.js";
import { BotGraphLiveView } from "../client/bot-graph-live-view.js";
import { BotGraphScreen } from "../client/bot-graph-screen.js";
import { registerTeamCollabHost, resetTeamCollabHostRegistry } from "../client/host-registry.js";
import { buildShowcaseBotTopology } from "../preview/showcase.js";
import {
  capturePlatformAndWindow,
  restorePlatformAndWindow,
  setPlatformOs,
} from "./helpers/rnw-test-utils.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const localeBox = vi.hoisted(() => ({ current: "zh-CN" as "en" | "zh-CN" }));

function lookupLocale(
  dict: Record<string, unknown>,
  key: string,
  params?: Record<string, string | number>,
): string {
  const parts = key.split(".");
  let cursor: unknown = dict;
  for (const part of parts) {
    if (cursor && typeof cursor === "object" && part in (cursor as Record<string, unknown>)) {
      cursor = (cursor as Record<string, unknown>)[part];
    } else {
      return key;
    }
  }
  let text = typeof cursor === "string" ? cursor : key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{{${k}}}`, String(v));
    }
  }
  return text;
}

vi.mock("@getpaseo/plugin/client", () => ({
  openExternalUrl: vi.fn(async () => {}),
  useHosts: () => [{ serverId: "mac-studio-01", label: "m4", status: "online" }],
  useSettings: () => ({
    status: "ready",
    values: { webBaseUrl: "https://paseo.example.com" },
    revision: "1",
  }),
  useTranslation: () => {
    const dict = localeBox.current === "zh-CN" ? zhCN : enMessages;
    return {
      locale: localeBox.current,
      t: (key: string, params?: Record<string, string | number>) =>
        lookupLocale(dict as Record<string, unknown>, key, params),
    };
  },
  defineTranslations: <T,>(cfg: T) => cfg,
}));

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  return {
    Icon: ({ name }: { name?: string }) =>
      ReactMod.createElement(RnMod.View, { testID: `icon-${name ?? "svg"}` }),
    Loading: () => ReactMod.createElement(RnMod.View, { testID: "loading" }),
    ScrollView: ({ children, ...rest }: { children?: React.ReactNode }) =>
      ReactMod.createElement("MockScrollView", rest, children),
    TextInput: (props: Record<string, unknown>) => ReactMod.createElement("MockTextInput", props),
    Modal: Object.assign(
      ({ children, open }: { open?: boolean; children?: React.ReactNode }) =>
        open ? ReactMod.createElement(RnMod.View, { testID: "cc-mock-modal" }, children) : null,
      {
        Content: ({ children, ...rest }: { children?: React.ReactNode }) =>
          ReactMod.createElement(RnMod.View, rest, children),
      },
    ),
    copyText: () => {},
    useToast: () => ({ show: vi.fn() }),
  };
});

const DARK_THEME: PluginTheme = {
  colors: {
    surface0: "#0e1116",
    surface1: "#151a22",
    surface2: "#1d2430",
    border: "#2a3342",
    foreground: "#f1f5f9",
    foregroundMuted: "#94a3b8",
    accent: "#58a6ff",
    accentForeground: "#0b1220",
    statusSuccess: "#34d399",
    statusWarning: "#fbbf24",
    statusDanger: "#f87171",
  },
} as PluginTheme;

function findByTestId(root: ReactTestInstance, testID: string): ReactTestInstance {
  const match = root.findAll((n) => n.props?.testID === testID)[0];
  if (!match) {
    throw new Error(`Unable to find testID=${testID}`);
  }
  return match;
}

function collectText(node: ReactTestInstance): string[] {
  const out: string[] = [];
  const walk = (cur: ReactTestInstance | string) => {
    if (typeof cur === "string") {
      out.push(cur);
      return;
    }
    if (!cur.children) return;
    for (const child of cur.children) {
      walk(child);
    }
  };
  walk(node);
  return out;
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("PR-P2 & Phase 1 slim: PC task stats copy, runtime-vs-queue clarity, and upstream qualifier", () => {
  const snap = capturePlatformAndWindow();

  afterEach(() => {
    localeBox.current = "zh-CN";
    resetTeamCollabHostRegistry();
    restorePlatformAndWindow(snap);
  });

  it("separates Agent runtime state (空闲/Idle) from task queue count (项待办/open task) in locales", () => {
    const zhBg = zhCN.botGraph as Record<string, string>;
    const enBg = enMessages.botGraph as Record<string, string>;

    expect(zhBg.liveStatusRunning).toBe("运行中");
    expect(zhBg.liveStatusIdle).toBe("待命");
    expect(zhBg.liveOutSummaryActiveTasksOne).toBe("{{count}} 项待办");
    expect(zhBg.liveOutSummaryActiveTasks).toBe("{{count}} 项待办");
    expect(zhBg.liveP1NoteActiveOne).toContain("运行中");
    expect(zhBg.liveWsPanelSubRunning).toContain("运行中");

    expect(enBg.liveStatusRunning).toBe("Running");
    expect(enBg.liveStatusIdle).toBe("Standby");
    expect(enBg.liveOutSummaryActiveTasksOne).toBe("{{count}} open task");
    expect(enBg.liveOutSummaryActiveTasks).toBe("{{count}} open tasks");

    expect(zhBg.viewModeIndicator).toBe("指示图");
    expect(enBg.viewModeIndicator).toBe("Indicator");
  });

  it("renders idle bot status badge alongside queued open task count without contradiction on 3-column indicator graph", async () => {
    setPlatformOs("web");
    localeBox.current = "zh-CN";
    const base = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const targetBot = base.bots[0]!;
    const topo: BotGraphTopologyPayload = {
      ...base,
      bots: [
        {
          ...targetBot,
          status: "idle",
          waitingPermissionCount: 0,
          needsReplyThreadCount: 0,
          driftAlertTaskCount: 0,
          unreadThreadCount: 0,
          delegationWaitingCount: 0,
          activeTaskCount: 3,
          outgoingSummary: {
            workspaceCount: 0,
            agentCount: 0,
            blockedCount: 0,
            activeTaskCount: 3,
          },
        },
        ...base.bots.slice(1),
      ],
    };

    let zhTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      zhTree = TestRenderer.create(
        <BotGraphLiveView
          topology={topo}
          show30dOverlay={false}
          showIdleBots
          selectedKey={null}
          containerWidth={1440}
          theme={DARK_THEME}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onSelect={() => {}}
          onOpenBotSchedules={() => {}}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
      );
      await flush();
    });
    expect(
      collectText(findByTestId(zhTree.root, `bot-badge-status-${targetBot.botId}`)).join(""),
    ).toBe("待命");
    expect(
      collectText(findByTestId(zhTree.root, `bot-badge-out-${targetBot.botId}`)).join(""),
    ).toBe("3 项待办");
    await act(async () => zhTree.unmount());

    localeBox.current = "en";
    let enTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      enTree = TestRenderer.create(
        <BotGraphLiveView
          topology={topo}
          show30dOverlay={false}
          showIdleBots
          selectedKey={null}
          containerWidth={1440}
          theme={DARK_THEME}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onSelect={() => {}}
          onOpenBotSchedules={() => {}}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
      );
      await flush();
    });
    expect(
      collectText(findByTestId(enTree.root, `bot-badge-status-${targetBot.botId}`)).join(""),
    ).toBe("Standby");
    expect(
      collectText(findByTestId(enTree.root, `bot-badge-out-${targetBot.botId}`)).join(""),
    ).toBe("3 open tasks");
    await act(async () => enTree.unmount());
  });

  it("shows upstream-waiting qualifier beside green p0Empty bar when bots are in delegation_waiting", async () => {
    setPlatformOs("web");
    localeBox.current = "zh-CN";
    const base = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const quietWithUpstream: BotGraphTopologyPayload = {
      ...base,
      needsReplyBotCount: 0,
      needsReplyThreadCount: 0,
      bots: base.bots.map((b) => ({
        ...b,
        status: b.botId === "acme-ops" ? "delegation_waiting" : "idle",
        waitingPermissionCount: 0,
        needsReplyThreadCount: 0,
        driftAlertTaskCount: 0,
        unreadThreadCount: 0,
        delegationWaitingCount: b.botId === "acme-ops" ? 1 : 0,
        threadSummaries: [],
        extraThreads: [],
      })),
      tasks: [],
      threads: [],
    };
    const reg = registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async () => quietWithUpstream,
    });
    try {
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={DARK_THEME}
            host={{ id: "mac-studio-01", label: "m4" } as never}
            layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
            params={{ hostId: "mac-studio-01", actorMemberId: "acme-owner" }}
            navigation={{ openAgent: vi.fn(), openWorkspace: vi.fn() } as never}
          />,
        );
        await flush();
        await flush();
      });
      await act(async () => {
        findByTestId(tree.root, "bot-graph-screen").props.onLayout?.({
          nativeEvent: { layout: { width: 1440, height: 900 } },
        });
        await flush();
      });
      expect(collectText(findByTestId(tree.root, "bot-graph-p0-empty")).join("")).toBe(
        "等我处理：0 条，当前无需你拍板",
      );
      expect(collectText(findByTestId(tree.root, "bot-graph-p0-upstream-note")).join("")).toBe(
        "· 另有 1 位助手等上游确认",
      );
      await act(async () => tree.unmount());

      localeBox.current = "en";
      let enOneTree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        enOneTree = TestRenderer.create(
          <BotGraphScreen
            theme={DARK_THEME}
            host={{ id: "mac-studio-01", label: "m4" } as never}
            layout={{ compact: false, platform: "web", width: 720, height: 900 } as never}
            params={{ hostId: "mac-studio-01", actorMemberId: "acme-owner" }}
            navigation={{ openAgent: vi.fn(), openWorkspace: vi.fn() } as never}
          />,
        );
        await flush();
        await flush();
      });
      await act(async () => {
        findByTestId(enOneTree.root, "bot-graph-screen").props.onLayout?.({
          nativeEvent: { layout: { width: 720, height: 900 } },
        });
        await flush();
      });
      const compactStripStyle = StyleSheet.flatten(
        findByTestId(enOneTree.root, "bot-graph-p0-strip").props.style,
      ) as { flexWrap?: string };
      expect(compactStripStyle.flexWrap).toBe("wrap");
      expect(collectText(findByTestId(enOneTree.root, "bot-graph-p0-upstream-note")).join("")).toBe(
        "· 1 assistant awaiting upstream",
      );
      await act(async () => enOneTree.unmount());
    } finally {
      reg.dispose();
    }
  });

  it("filters BotGraphBlockedDrawerBody reply threads by focusRootId without falling back to unrelated bots", async () => {
    setPlatformOs("web");
    localeBox.current = "zh-CN";
    const base = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const targetBot = base.bots.find((b) => b.botId === "acme-coo") ?? base.bots[0]!;
    const topo: BotGraphTopologyPayload = {
      ...base,
      threads: [
        {
          nodeKey: "thread:thr_target",
          threadId: "thr_target",
          botId: targetBot.botId,
          agentId: "ag-target",
          title: "Target root question",
          kind: "human",
          isPrimary: true,
          lifecycleState: "active",
          runtimeStatus: "needs_input",
          needsReply: true,
          triggerSource: "member",
          waitingSince: "2027-01-01T00:00:00.000Z",
          waitingDurationMs: 60_000,
          lastActivityAt: "2027-01-01T00:00:00.000Z",
          taskCount: 1,
          outboundCount: 0,
          foldedTaskCount: 0,
          isExpanded: false,
          relatedRootTaskIds: ["root_target"],
        },
        {
          nodeKey: "thread:thr_unrelated",
          threadId: "thr_unrelated",
          botId: "acme-ops",
          agentId: "ag-ops",
          title: "Unrelated bot question",
          kind: "human",
          isPrimary: true,
          lifecycleState: "active",
          runtimeStatus: "needs_input",
          needsReply: true,
          triggerSource: "member",
          waitingSince: "2027-01-01T00:00:00.000Z",
          waitingDurationMs: 60_000,
          lastActivityAt: "2027-01-01T00:00:00.000Z",
          taskCount: 1,
          outboundCount: 0,
          foldedTaskCount: 0,
          isExpanded: false,
          relatedRootTaskIds: ["root_other"],
        },
      ],
      tasks: [],
    };

    let matchedTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      matchedTree = TestRenderer.create(
        <BotGraphBlockedDrawerBody
          bot={targetBot}
          focusRootTaskId="root_target"
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          topology={topo}
          theme={DARK_THEME}
          pendingBlockedRetries={{}}
          onChangePendingBlockedRetries={vi.fn()}
          dispatchedBlockedThreads={{}}
          onChangeDispatchedBlockedThreads={vi.fn()}
          resolveBotName={(id) => id}
          onOpenTaskFlow={vi.fn()}
          onTaskMutated={vi.fn()}
        />,
      );
      await flush();
    });
    const matchedText = collectText(matchedTree.root).join(" ");
    expect(matchedText).toContain("Target root question");
    expect(matchedText).not.toContain("Unrelated bot question");
    await act(async () => matchedTree.unmount());

    let unmatchedTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      unmatchedTree = TestRenderer.create(
        <BotGraphBlockedDrawerBody
          bot={targetBot}
          focusRootTaskId="root_with_no_reply"
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          topology={topo}
          theme={DARK_THEME}
          pendingBlockedRetries={{}}
          onChangePendingBlockedRetries={vi.fn()}
          dispatchedBlockedThreads={{}}
          onChangeDispatchedBlockedThreads={vi.fn()}
          resolveBotName={(id) => id}
          onOpenTaskFlow={vi.fn()}
          onTaskMutated={vi.fn()}
        />,
      );
      await flush();
    });
    const unmatchedText = collectText(unmatchedTree.root).join(" ");
    expect(unmatchedText).not.toContain("Target root question");
    expect(unmatchedText).not.toContain("Unrelated bot question");
    await act(async () => unmatchedTree.unmount());
  });

  it("filters hidden bots consistently across desktop and mobile, expands footer idle pill cleanly, and distinguishes mobile empty filter state", async () => {
    setPlatformOs("web");
    localeBox.current = "zh-CN";
    const base = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const hiddenBot = {
      ...base.bots[0]!,
      botId: "hidden-bot-guard",
      nodeKey: "bot:hidden-bot-guard",
      shortName: "Hidden",
      name: "Hidden Bot",
      hidden: true,
      status: "idle" as const,
      waitingPermissionCount: 0,
      needsReplyThreadCount: 0,
      driftAlertTaskCount: 0,
      unreadThreadCount: 0,
      activeTaskCount: 0,
      outgoingSummary: { workspaceCount: 0, agentCount: 0, blockedCount: 0 },
    };
    const idleBot = {
      ...base.bots[0]!,
      botId: "silent-idle-guard",
      nodeKey: "bot:silent-idle-guard",
      shortName: "IdleG",
      name: "Silent Idle Bot",
      hidden: false,
      status: "idle" as const,
      waitingPermissionCount: 0,
      needsReplyThreadCount: 0,
      driftAlertTaskCount: 0,
      unreadThreadCount: 0,
      activeTaskCount: 0,
      activeThreadCount: 0,
      upcomingSchedules: [],
      relatedTaskIds: [],
      outgoingSummary: { workspaceCount: 0, agentCount: 0, blockedCount: 0 },
    };
    const topo: BotGraphTopologyPayload = {
      ...base,
      bots: [...base.bots.filter((b) => !b.hidden), hiddenBot, idleBot],
      rootTaskChoices: base.rootTaskChoices.map((rc) => ({
        ...rc,
        status: "in_progress" as const,
        blockedTasks: 0,
        pendingConfirmTasks: 0,
        progress: rc.progress
          ? {
              ...rc.progress,
              ...(rc.progress.subtree
                ? {
                    subtree: {
                      ...rc.progress.subtree,
                      blocked: 0,
                      failed: 0,
                      stuck: false,
                    },
                  }
                : {}),
            }
          : undefined,
      })),
    };

    // Desktop collapsed -> hidden excluded, footer idle pill has expanded: false
    let deskCollapsed!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      deskCollapsed = TestRenderer.create(
        <BotGraphLiveView
          topology={topo}
          show30dOverlay={false}
          showIdleBots={false}
          selectedKey={null}
          containerWidth={1440}
          theme={DARK_THEME}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onSelect={() => {}}
          onOpenBotSchedules={() => {}}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
      );
      await flush();
    });
    expect(
      deskCollapsed.root.findAll((n) => n.props?.testID === "graph-node-bot:hidden-bot-guard"),
    ).toHaveLength(0);
    expect(
      deskCollapsed.root.findAll((n) => n.props?.testID === "bot-live-footer-idle-bots"),
    ).toHaveLength(0);
    const toggleCollapsed = findByTestId(deskCollapsed.root, "bot-live-idle-bots-toggle");
    expect(toggleCollapsed.props.accessibilityState).toEqual({ selected: false });
    await act(async () => deskCollapsed.unmount());

    // Desktop expanded -> hidden STILL excluded, top-right toggle flips to 收起闲置
    let deskExpanded!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      deskExpanded = TestRenderer.create(
        <BotGraphLiveView
          topology={topo}
          show30dOverlay={false}
          showIdleBots
          selectedKey={null}
          containerWidth={1440}
          theme={DARK_THEME}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onSelect={() => {}}
          onOpenBotSchedules={() => {}}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
      );
      await flush();
    });
    expect(
      deskExpanded.root.findAll((n) => n.props?.testID === "graph-node-bot:hidden-bot-guard"),
    ).toHaveLength(0);
    expect(
      deskExpanded.root.findAll((n) => n.props?.testID === "bot-live-footer-idle-bots"),
    ).toHaveLength(0);
    const toggleExpanded = findByTestId(deskExpanded.root, "bot-live-idle-bots-toggle");
    expect(toggleExpanded.props.accessibilityState).toEqual({ selected: true });
    expect(collectText(toggleExpanded).join("")).toContain("收起闲置");
    await act(async () => deskExpanded.unmount());

    // Mobile -> hidden excluded on indicator list & empty filter shows mobileTaskFilterEmpty
    let mobileTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      mobileTree = TestRenderer.create(
        <BotGraphLiveView
          topology={topo}
          show30dOverlay={false}
          showIdleBots
          mobileCompact
          mobileLivePane="indicator"
          selectedKey={null}
          containerWidth={390}
          theme={DARK_THEME}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onSelect={() => {}}
          onOpenBotSchedules={() => {}}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
      );
      await flush();
    });
    expect(
      mobileTree.root.findAll((n) => n.props?.testID === "mobile-indicator-bot-hidden-bot-guard"),
    ).toHaveLength(0);
    await act(async () => mobileTree.unmount());

    let mobileTasks!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      mobileTasks = TestRenderer.create(
        <BotGraphLiveView
          topology={topo}
          show30dOverlay={false}
          showIdleBots={false}
          mobileCompact
          mobileLivePane="tasks"
          selectedKey={null}
          containerWidth={390}
          theme={DARK_THEME}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onSelect={() => {}}
          onOpenBotSchedules={() => {}}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
      );
      await flush();
    });
    await act(async () => {
      findByTestId(mobileTasks.root, "cc-task-filter-blocked").props.onPress();
      await flush();
    });
    expect(collectText(findByTestId(mobileTasks.root, "mobile-task-empty-hint")).join("")).toBe(
      "当前筛选下无主任务",
    );
    await act(async () => mobileTasks.unmount());
  });
});
