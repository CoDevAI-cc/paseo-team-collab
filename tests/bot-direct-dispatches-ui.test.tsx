import React, { act } from "react";
import { Text } from "react-native";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import zhCN from "../client/locales/zh-CN.json";
import { BotGraphDetailDrawer } from "../client/bot-graph-detail-drawer.js";
import {
  computeLiveGraphLayout,
  computeLiveWorkspaceCardHeight,
  getBotDirectDispatchCounts,
  selectWorkspaceDirectDispatchRows,
} from "../client/bot-graph-live-model.js";
import { BotGraphLiveView } from "../client/bot-graph-live-view.js";
import { buildShowcaseBotTopology } from "../preview/showcase.js";
import {
  BotGraphTopologyBotNodeSchema,
  type BotGraphTopologyBotNode,
  type BotGraphTopologyPayload,
} from "../shared/contracts.js";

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
  useHosts: () => [{ serverId: "mac-studio-01", label: "Acme Studio", status: "online" }],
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
  const MockScrollView = ReactMod.forwardRef<
    { scrollTo: () => void },
    Record<string, unknown> & { children?: React.ReactNode }
  >(({ children, ...rest }, ref) => {
    ReactMod.useImperativeHandle(ref, () => ({ scrollTo: () => {} }), []);
    return ReactMod.createElement("MockScrollView", rest, children as React.ReactNode);
  });
  return {
    Icon: ({ name }: { name?: string }) =>
      ReactMod.createElement(RnMod.View, { testID: `icon-${name ?? "svg"}` }),
    Loading: () => ReactMod.createElement(RnMod.View, { testID: "loading" }),
    ScrollView: MockScrollView,
    TextInput: (props: Record<string, unknown>) => ReactMod.createElement("MockTextInput", props),
    Modal: Object.assign(
      ({ children, open }: { open?: boolean; children?: React.ReactNode }) =>
        open ? ReactMod.createElement(RnMod.View, { testID: "mock-modal" }, children) : null,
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
  if (node.type === Text) {
    const raw = node.children
      .map((c) => (typeof c === "string" ? c : collectText(c).join(" ")))
      .join(" ")
      .trim();
    if (raw) out.push(raw);
    return out;
  }
  for (const child of node.children) {
    if (typeof child === "string") {
      if (child.trim()) out.push(child.trim());
    } else {
      out.push(...collectText(child));
    }
  }
  return out;
}

function makeTopology(mode: "live" | "full" = "live"): BotGraphTopologyPayload {
  return buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode });
}

describe("Plan A: direct dispatches model, live view, detail drawer, and cc_v3 showcase", () => {
  afterEach(() => {
    localeBox.current = "zh-CN";
  });

  it("keeps BotGraphTopologyBotNodeSchema backward-compatible without recentDispatches", () => {
    const legacy = BotGraphTopologyBotNodeSchema.parse({
      nodeKey: "bot:legacy",
      botId: "legacy",
      name: "Legacy Bot",
    });
    expect(legacy.recentDispatches).toBeUndefined();
    expect(getBotDirectDispatchCounts(legacy)).toEqual({ items: [], total: 0, running: 0 });
  });

  it("verifies cc_v3 showcase covers 10 mixed dispatches, >3 overflow workspace, long title, and empty state", () => {
    const topo = makeTopology("live");
    const cto = topo.bots.find((b) => b.botId === "acme-cto")!;
    const curator = topo.bots.find((b) => b.botId === "acme-curator")!;
    const ws2 = topo.workspaceGroups.find((w) => w.workspaceId === "ws-cc-02")!;

    expect(cto.recentDispatches).toHaveLength(10);
    expect(cto.recentDispatchesTotal).toBe(14);
    expect(cto.runningDispatchCount).toBe(2);
    const statuses = new Set((cto.recentDispatches ?? []).map((d) => d.status));
    expect(statuses).toEqual(new Set(["running", "completed", "failed", "aborted", "closed"]));
    expect((cto.recentDispatches ?? []).some((d) => (d.taskTitle?.length ?? 0) > 120)).toBe(true);
    expect(curator.recentDispatches).toEqual([]);
    expect(curator.recentDispatchesTotal).toBe(0);

    const preview = selectWorkspaceDirectDispatchRows(ws2, topo.bots, 3);
    expect(preview.rows).toHaveLength(3);
    expect(preview.overflowCount).toBe(2);
    expect(preview.totalCount).toBe(5);
    expect(preview.rows[0]?.status).toBe("running");
    expect(preview.rows[1]?.status).toBe("waiting_permission");
    expect(preview.rows[2]?.status).toBe("failed");

    expect(computeLiveWorkspaceCardHeight({ rowCount: 0, overflowCount: 0 })).toBe(116);
    expect(computeLiveWorkspaceCardHeight({ rowCount: 3, overflowCount: 2 })).toBe(224);

    const layout = computeLiveGraphLayout({
      topology: topo,
      visibleBots: topo.bots.filter((b) => !b.hidden),
      visibleWorkspaces: topo.workspaceGroups.filter((w) => w.activeAgents.length > 0),
      show30dOverlay: false,
      width: 1100,
    });
    const ws2Rect = layout.workspaceRects.find((r) => r.nodeKey === "ws:ws-cc-02")!;
    expect(ws2Rect.height).toBe(224);

    // Stale running dispatch is overridden to failed when live activeAgent reports failed
    const staleRunningBot: BotGraphTopologyBotNode = {
      ...cto,
      recentDispatches: [
        {
          dispatchId: "dsp-stale-run",
          targetAgentId: "ag-ws-cc-05-1",
          action: "send",
          status: "running",
          workspaceId: "ws-cc-05",
          taskId: null,
          agentTitle: "Stale runner",
          createdAt: "2026-12-31T07:00:00.000Z",
        },
      ],
    };
    const ws5 = topo.workspaceGroups.find((w) => w.workspaceId === "ws-cc-05")!;
    const ws5Preview = selectWorkspaceDirectDispatchRows(ws5, [staleRunningBot], 3);
    const failedRow = ws5Preview.rows.find((r) => r.targetAgentId === "ag-ws-cc-05-1");
    expect(failedRow?.status).toBe("failed");
  });

  it("renders max 3 direct-dispatch rows + clickable +N overflow and terminal-only bot badge in Live view", async () => {
    const topo = makeTopology("live");
    const cmoOnly: BotGraphTopologyBotNode = {
      ...topo.bots.find((b) => b.botId === "acme-cmo")!,
      outgoingSummary: { workspaceCount: 0, agentCount: 0, blockedCount: 0, activeTaskCount: 0 },
    };
    const patchedTopo: BotGraphTopologyPayload = {
      ...topo,
      bots: topo.bots.map((b) => (b.botId === "acme-cmo" ? cmoOnly : b)),
    };
    const onOpenBotWorkspaces = vi.fn();
    const onSelect = vi.fn();

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphLiveView
          topology={patchedTopo}
          show30dOverlay={false}
          showIdleBots={true}
          selectedKey={null}
          containerWidth={1280}
          theme={DARK_THEME}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onSelect={onSelect}
          onOpenBotSchedules={() => {}}
          onOpenBotWorkspaces={onOpenBotWorkspaces}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
      );
    });

    const ws2Dispatches = findByTestId(tree.root, "ws-dispatches-ws-cc-02");
    const uniqueRowTestIds = new Set(
      ws2Dispatches
        .findAll(
          (n) =>
            typeof n.props?.testID === "string" &&
            n.props.testID.startsWith("ws-dispatch-row-ws-cc-02-"),
        )
        .map((n) => String(n.props.testID)),
    );
    expect(uniqueRowTestIds.size).toBe(3);

    const moreBtn = findByTestId(tree.root, "ws-dispatches-more-ws-cc-02");
    expect(collectText(moreBtn).join(" ")).toContain("+2");
    await act(async () => {
      (moreBtn.props as { onPress: () => void }).onPress();
    });
    expect(onOpenBotWorkspaces).toHaveBeenCalledWith(
      expect.objectContaining({ botId: "acme-cto" }),
    );

    // Terminal-only bot still exposes a clickable corner badge opening workspaces tab
    onOpenBotWorkspaces.mockClear();
    const cmoBadge = findByTestId(tree.root, "bot-badge-out-acme-cmo");
    expect(collectText(cmoBadge).join(" ")).toContain("1 条直派");
    await act(async () => {
      (cmoBadge.props as { onPress: () => void }).onPress();
    });
    expect(onOpenBotWorkspaces).toHaveBeenCalledWith(
      expect.objectContaining({ botId: "acme-cmo" }),
    );

    // Pure activeTaskCount badge does NOT jump to workspaces tab; blocked-only calls onOpenBotBlockedTasks
    const tasksOnlyBot: BotGraphTopologyBotNode = {
      ...topo.bots.find((b) => b.botId === "acme-curator")!,
      outgoingSummary: {
        workspaceCount: 0,
        agentCount: 0,
        blockedCount: 0,
        activeTaskCount: 3,
      },
    };
    const blockedOnlyBot: BotGraphTopologyBotNode = {
      ...topo.bots.find((b) => b.botId === "acme-ops")!,
      outgoingSummary: {
        workspaceCount: 0,
        agentCount: 0,
        blockedCount: 2,
        activeTaskCount: 0,
      },
    };
    const patchedTopo2: BotGraphTopologyPayload = {
      ...topo,
      bots: topo.bots.map((b) => {
        if (b.botId === "acme-curator") return tasksOnlyBot;
        if (b.botId === "acme-ops") return blockedOnlyBot;
        return b;
      }),
    };
    const onOpenBotBlockedTasks = vi.fn();
    onOpenBotWorkspaces.mockClear();
    onSelect.mockClear();
    let mobileTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      mobileTree = TestRenderer.create(
        <BotGraphLiveView
          topology={patchedTopo2}
          show30dOverlay={false}
          showIdleBots={true}
          mobileCompact={true}
          mobileLivePane="indicator"
          selectedKey={null}
          containerWidth={390}
          theme={DARK_THEME}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onSelect={onSelect}
          onOpenBotSchedules={() => {}}
          onOpenBotWorkspaces={onOpenBotWorkspaces}
          onOpenBotBlockedTasks={onOpenBotBlockedTasks}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
      );
    });
    const compactDispatches = findByTestId(mobileTree.root, "bot-live-ws-dispatches-ws-cc-02");
    const compactRowIds = new Set(
      compactDispatches
        .findAll(
          (n) =>
            typeof n.props?.testID === "string" &&
            n.props.testID.startsWith("bot-live-ws-dispatch-row-ws-cc-02-"),
        )
        .map((n) => String(n.props.testID)),
    );
    expect(compactRowIds.size).toBe(3);
    expect(
      collectText(findByTestId(mobileTree.root, "bot-live-ws-dispatches-more-ws-cc-02")).join(" "),
    ).toContain("+2");
    await act(async () => mobileTree.unmount());

    let badgeTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      badgeTree = TestRenderer.create(
        <BotGraphLiveView
          topology={patchedTopo2}
          show30dOverlay={false}
          showIdleBots={true}
          selectedKey={null}
          containerWidth={1280}
          theme={DARK_THEME}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onSelect={onSelect}
          onOpenBotSchedules={() => {}}
          onOpenBotWorkspaces={onOpenBotWorkspaces}
          onOpenBotBlockedTasks={onOpenBotBlockedTasks}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
      );
    });
    await act(async () => {
      (
        findByTestId(badgeTree.root, "bot-badge-out-acme-curator").props as { onPress: () => void }
      ).onPress();
      (
        findByTestId(badgeTree.root, "bot-badge-out-acme-ops").props as { onPress: () => void }
      ).onPress();
    });
    expect(onOpenBotWorkspaces).not.toHaveBeenCalled();
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "bot",
        bot: expect.objectContaining({ botId: "acme-curator" }),
      }),
    );
    expect(onOpenBotBlockedTasks).toHaveBeenCalledWith(
      expect.objectContaining({ botId: "acme-ops" }),
    );
    await act(async () => badgeTree.unmount());

    await act(async () => tree.unmount());
  });

  it("renders pinned direct dispatches section with terminal records in mode=live, ownership divider, empty state, and both locales", async () => {
    const topo = makeTopology("live");
    const cto = topo.bots.find((b) => b.botId === "acme-cto")!;
    const curator = topo.bots.find((b) => b.botId === "acme-curator")!;

    let zhTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      zhTree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "bot", bot: cto, initialTab: "workspaces" }}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          topology={topo}
          flow={null}
          wideDesktop={true}
          theme={DARK_THEME}
          layout={{ compact: false, platform: "web" }}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
    });

    const directSection = findByTestId(zhTree.root, "bot-graph-direct-dispatches-acme-cto");
    const countBadge = findByTestId(zhTree.root, "bot-graph-direct-dispatches-count-acme-cto");
    const ownershipSection = findByTestId(zhTree.root, "bot-graph-ws-ownership-section-acme-cto");

    const directText = collectText(directSection).join(" ");
    expect(directText).toContain("直接分派的代理");
    expect(collectText(countBadge).join(" ")).toContain("2 运行中");
    expect(collectText(countBadge).join(" ")).toContain("近期 14 条");
    expect(directText).toContain("运行中");
    expect(directText).toContain("已完成");
    expect(directText).toContain("失败");
    expect(directText).toContain("已中止");
    expect(directText).toContain("已关闭");
    expect(directText).toContain("待审批");
    expect(
      collectText(findByTestId(zhTree.root, "bot-graph-direct-dispatches-truncated-acme-cto")).join(
        " ",
      ),
    ).toContain("仅显示最近 10 条，共 14 条");
    expect(collectText(ownershipSection).join(" ")).toContain("工作区归属");

    const items = directSection.findAll(
      (n) =>
        typeof n.props?.testID === "string" &&
        n.props.testID.startsWith("bot-graph-direct-dispatch-item-"),
    );
    expect(items).toHaveLength(10);
    await act(async () => zhTree.unmount());

    // Switch to English & empty state bot
    localeBox.current = "en";
    let enTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      enTree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "bot", bot: curator, initialTab: "workspaces" }}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          topology={topo}
          flow={null}
          wideDesktop={true}
          theme={DARK_THEME}
          layout={{ compact: false, platform: "web" }}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
    });

    const emptySection = findByTestId(enTree.root, "bot-graph-direct-dispatches-acme-curator");
    const emptyText = collectText(emptySection).join(" ");
    expect(emptyText).toContain("Directly dispatched agents");
    expect(emptyText).toContain("0 recent");
    expect(emptyText).toContain("No recent direct dispatches");
    expect(
      collectText(findByTestId(enTree.root, "bot-graph-ws-ownership-section-acme-curator")).join(
        " ",
      ),
    ).toContain("Workspace ownership");
    await act(async () => enTree.unmount());

    // When a bot has 0 owned workspaces but >0 recent dispatches, workspaces tab badge falls back to dispatch total
    const dispatchOnlyBot: BotGraphTopologyBotNode = {
      ...curator,
      recentDispatches: cto.recentDispatches,
      recentDispatchesTotal: 14,
      runningDispatchCount: 2,
    };
    const dispatchOnlyTopo: BotGraphTopologyPayload = {
      ...topo,
      workspaceGroups: [],
      bots: topo.bots.map((b) => (b.botId === "acme-curator" ? dispatchOnlyBot : b)),
    };
    let badgeDrawer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      badgeDrawer = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "bot", bot: dispatchOnlyBot, initialTab: "workspaces" }}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          topology={dispatchOnlyTopo}
          flow={null}
          wideDesktop={true}
          theme={DARK_THEME}
          layout={{ compact: false, platform: "web" }}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
    });
    expect(
      collectText(findByTestId(badgeDrawer.root, "bot-graph-drawer-tab-workspaces-badge")).join(
        " ",
      ),
    ).toBe("14");
    expect(
      collectText(
        findByTestId(badgeDrawer.root, "bot-graph-direct-dispatches-truncated-acme-curator"),
      ).join(" "),
    ).toContain("Showing latest 10 of 14");
    await act(async () => badgeDrawer.unmount());
  });
});
