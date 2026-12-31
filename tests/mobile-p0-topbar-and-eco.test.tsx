import React, { act } from "react";
import { StyleSheet } from "react-native";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import zhCN from "../client/locales/zh-CN.json";
import {
  BotCommandCenterEcoView,
  CommandCenterEcoListView,
  computeEcoFitScale,
  ECO_DESKTOP_MIN_SCALE,
  ECO_MOBILE_MIN_SCALE,
  ECO_NARROW_BREAKPOINT,
} from "../client/bot-command-center-eco-view.js";
import {
  buildCommandCenterGroups,
  computeEcosystemGalaxyLayout,
} from "../client/bot-command-center-model.js";
import { buildCommandCenterPalette } from "../client/bot-command-center-theme.js";
import { filterLiveWorkspaces } from "../client/bot-graph-live-model.js";
import { BotGraphLiveView } from "../client/bot-graph-live-view.js";
import { BotGraphScreen } from "../client/bot-graph-screen.js";
import { NavHistoryControls } from "../client/nav-history-controls.js";
import { registerTeamCollabHost, resetTeamCollabHostRegistry } from "../client/host-registry.js";
import { getSharedNavHistory } from "../client/sidebar-history.js";
import { buildShowcaseBotTopology } from "../preview/showcase.js";
import {
  capturePlatformAndWindow,
  restorePlatformAndWindow,
  setPlatformOs,
} from "./helpers/rnw-test-utils.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const localeBox = vi.hoisted(() => ({ current: "en" as "en" | "zh-CN" }));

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

const openExternalUrlMock = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("@getpaseo/plugin/client", () => ({
  openExternalUrl: openExternalUrlMock,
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
  return {
    Icon: ({ name }: { name?: string }) =>
      ReactMod.createElement(RnMod.View, { testID: `icon-${name ?? "svg"}` }),
    Loading: () => ReactMod.createElement(RnMod.View, { testID: "loading" }),
    ScrollView: ({ children, ...rest }: { children?: React.ReactNode }) =>
      ReactMod.createElement(RnMod.View, rest, children),
    TextInput: (props: Record<string, unknown>) => ReactMod.createElement("MockTextInput", props),
    Modal: Object.assign(
      ({ children, open }: { open?: boolean; children?: React.ReactNode }) =>
        open ? ReactMod.createElement(RnMod.View, { testID: "cc-mock-modal" }, children) : null,
      {
        Content: ({ children }: { children?: React.ReactNode }) =>
          ReactMod.createElement(RnMod.View, null, children),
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

const SNAPSHOT = capturePlatformAndWindow();

function findByTestId(root: ReactTestInstance, testID: string): ReactTestInstance {
  return root.find((node) => node.props?.testID === testID);
}

function findAllByTestId(root: ReactTestInstance, testID: string): ReactTestInstance[] {
  return root.findAll((node) => node.props?.testID === testID);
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

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function buildEcoFixture() {
  const topology = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
  const { visible: visibleWorkspaces } = filterLiveWorkspaces(topology.workspaceGroups);
  const { groups } = buildCommandCenterGroups({
    topology,
    visibleBots: topology.bots,
    visibleWorkspaces,
    groupBy: "status",
    fallbackWorkspaceLabel: "workspace",
    statusGroupLabels: {
      bad: "Blocked",
      warn: "Reply / Review",
      run: "In progress",
      ok: "Settled",
    },
  });
  return { topology, visibleBots: topology.bots, groups };
}

describe("PR-M1 mobile P0 topbar & Ecosystem fixes", () => {
  afterEach(() => {
    vi.clearAllMocks();
    localeBox.current = "en";
    resetTeamCollabHostRegistry();
    getSharedNavHistory().clear();
    restorePlatformAndWindow(SNAPSHOT);
  });

  it("computeEcoFitScale relaxes narrow Web floor (<640) while preserving desktop (>=640) and native behavior", () => {
    // Native always returns 1 (renders native list view)
    expect(
      computeEcoFitScale({
        platformOs: "ios",
        containerWidth: 375,
        canvasWidth: 1260,
        canvasHeight: 784,
        groupBy: "status",
      }),
    ).toBe(1);
    expect(
      computeEcoFitScale({
        platformOs: "android",
        containerWidth: 390,
        canvasWidth: 1260,
        canvasHeight: 784,
        groupBy: "project",
      }),
    ).toBe(1);

    // Narrow Web (< 640): relaxes floor below 0.68 down to 0.24
    const web375 = computeEcoFitScale({
      platformOs: "web",
      containerWidth: 351,
      canvasWidth: 1260,
      canvasHeight: 784,
      groupBy: "status",
    });
    expect(web375).toBeLessThan(ECO_DESKTOP_MIN_SCALE);
    expect(web375).toBeGreaterThanOrEqual(ECO_MOBILE_MIN_SCALE);
    expect(Math.round(1260 * web375)).toBeLessThanOrEqual(345);

    const webTiny = computeEcoFitScale({
      platformOs: "web",
      containerWidth: 200,
      canvasWidth: 1260,
      canvasHeight: 784,
      groupBy: "status",
    });
    expect(webTiny).toBe(ECO_MOBILE_MIN_SCALE);

    // Desktop/Tablet Web (>= 640): keeps 0.68 floor and frame-1 conservative caps
    expect(
      computeEcoFitScale({
        platformOs: "web",
        containerWidth: ECO_NARROW_BREAKPOINT,
        canvasWidth: 1260,
        canvasHeight: 784,
        groupBy: "status",
      }),
    ).toBe(ECO_DESKTOP_MIN_SCALE);

    expect(
      computeEcoFitScale({
        platformOs: "web",
        containerWidth: 1440,
        canvasWidth: 1260,
        canvasHeight: 784,
        groupBy: "status",
      }),
    ).toBe(0.78);

    expect(
      computeEcoFitScale({
        platformOs: "web",
        containerWidth: 1440,
        canvasWidth: 1260,
        canvasHeight: 780,
        groupBy: "project",
      }),
    ).toBe(0.74);
  });

  it("renders CommandCenterEcoListView on native platforms instead of empty 1260x784 canvas and fires all callbacks", async () => {
    setPlatformOs("ios");
    const { topology, visibleBots, groups } = buildEcoFixture();
    const palette = buildCommandCenterPalette(true);
    const onSelect = vi.fn();
    const onOpenBotSchedules = vi.fn();
    const onOpenBotBlockedTasks = vi.fn();

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotCommandCenterEcoView
          topology={topology}
          visibleBots={visibleBots}
          groups={groups}
          groupBy="status"
          show30dOverlay={false}
          motionEnabled={false}
          selectedKey={null}
          containerWidth={366}
          palette={palette}
          theme={DARK_THEME}
          onSelect={onSelect}
          onOpenBotSchedules={onOpenBotSchedules}
          onOpenBotBlockedTasks={onOpenBotBlockedTasks}
        />,
      );
      await flush();
    });

    // Must render native grouped card list, never empty 1260x784 canvas or SVG layer
    expect(findByTestId(tree.root, "cc-eco-list-view")).toBeDefined();
    expect(findAllByTestId(tree.root, "bot-live-canvas")).toHaveLength(0);
    expect(findAllByTestId(tree.root, "cc-eco-svg-layer")).toHaveLength(0);
    expect(findAllByTestId(tree.root, "cc-eco-view-mode-toggle")).toHaveLength(0);

    // Owner click
    const ownerNode = findByTestId(tree.root, `cc-eco-list-owner-${topology.members[0]!.memberId}`);
    act(() => ownerNode.props.onPress());
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "member", member: topology.members[0] }),
    );

    // Bot click, schedule pill, and blocked badge
    const opsBot = visibleBots.find((b) => b.botId === "acme-ops") ?? visibleBots[0]!;
    const botCard = findByTestId(tree.root, `cc-eco-list-bot-${opsBot.botId}`);
    const botMainPress = botCard.findAll((n) => typeof n.props?.onPress === "function")[0]!;
    act(() => botMainPress.props.onPress());
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ kind: "bot", bot: opsBot }));

    const schedBtn = findByTestId(tree.root, `cc-eco-list-bot-schedule-${opsBot.botId}`);
    expect(schedBtn).toBeDefined();
    act(() => schedBtn.props.onPress());
    expect(onOpenBotSchedules).toHaveBeenCalledWith(opsBot);

    expect(opsBot.outgoingSummary?.blockedCount ?? 0).toBeGreaterThan(0);
    const blockedBtn = findByTestId(tree.root, `cc-eco-list-bot-blocked-${opsBot.botId}`);
    expect(blockedBtn).toBeDefined();
    act(() => blockedBtn.props.onPress());
    expect(onOpenBotBlockedTasks).toHaveBeenCalledWith(opsBot);

    // Blocked OPS row still shows right-aligned ChevronRight to the right of the red blocked badge
    const opsOrder = botCard.findAll(
      (n) =>
        n.props?.testID === `cc-eco-list-bot-blocked-${opsBot.botId}` ||
        n.props?.testID === `cc-eco-list-bot-chevron-${opsBot.botId}`,
    );
    const opsBlockedIdx = opsOrder.findIndex(
      (n) => n.props?.testID === `cc-eco-list-bot-blocked-${opsBot.botId}`,
    );
    const opsChevronIdx = opsOrder.findIndex(
      (n) => n.props?.testID === `cc-eco-list-bot-chevron-${opsBot.botId}`,
    );
    expect(opsBlockedIdx).toBeGreaterThanOrEqual(0);
    expect(opsChevronIdx).toBeGreaterThan(opsBlockedIdx);

    // ChevronRight sits to the right of the schedule pill on non-blocked bot rows (never nested)
    const nonBlockedBot = visibleBots.find((b) => (b.outgoingSummary?.blockedCount ?? 0) === 0)!;
    expect(nonBlockedBot).toBeDefined();
    const nonBlockedCard = findByTestId(tree.root, `cc-eco-list-bot-${nonBlockedBot.botId}`);
    const chevronPress = findByTestId(tree.root, `cc-eco-list-bot-chevron-${nonBlockedBot.botId}`);
    expect(findAllByTestId(chevronPress, "icon-ChevronRight")).toHaveLength(1);
    act(() => chevronPress.props.onPress());
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "bot", bot: nonBlockedBot }),
    );
    const childIds = nonBlockedCard.findAll(
      (n) =>
        n.props?.testID === `cc-eco-list-bot-schedule-${nonBlockedBot.botId}` ||
        n.props?.testID === `cc-eco-list-bot-chevron-${nonBlockedBot.botId}`,
    );
    const schedIdx = childIds.findIndex(
      (n) => n.props?.testID === `cc-eco-list-bot-schedule-${nonBlockedBot.botId}`,
    );
    const chevIdx = childIds.findIndex(
      (n) => n.props?.testID === `cc-eco-list-bot-chevron-${nonBlockedBot.botId}`,
    );
    expect(schedIdx).toBeGreaterThanOrEqual(0);
    expect(chevIdx).toBeGreaterThan(schedIdx);

    // Workspace & agent click
    const firstWs = groups[0]!.workspaces[0]!;
    const wsCard = findByTestId(
      tree.root,
      `cc-eco-list-ws-${firstWs.workspace.workspaceId ?? firstWs.workspace.nodeKey}`,
    );
    const wsPress = wsCard.findAll((n) => typeof n.props?.onPress === "function")[0]!;
    act(() => wsPress.props.onPress());
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "workspace", workspace: firstWs.workspace }),
    );

    const firstAgent = firstWs.agents[0]!;
    expect(firstAgent).toBeDefined();
    const agBtn = findByTestId(tree.root, `cc-eco-list-agent-${firstAgent.agent.agentId}`);
    act(() => agBtn.props.onPress());
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "agent", agent: firstAgent.agent }),
    );

    await act(async () => tree.unmount());

    // show30dOverlay surfaces 30d history pills inside CommandCenterEcoListView
    let histListTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      histListTree = TestRenderer.create(
        <CommandCenterEcoListView
          topology={topology}
          visibleBots={visibleBots}
          groups={groups}
          groupBy="status"
          show30dOverlay
          historyCountsByBot={new Map([[opsBot.botId, 7]])}
          selectedKey={null}
          palette={palette}
          theme={DARK_THEME}
          onSelect={vi.fn()}
          onOpenBotSchedules={vi.fn()}
        />,
      );
      await flush();
    });
    const histBadge = findByTestId(histListTree.root, `cc-eco-list-bot-hist-${opsBot.botId}`);
    expect(collectText(histBadge).join(" ")).toContain("7");
    await act(async () => histListTree.unmount());

    // Standalone CommandCenterEcoListView empty state check
    let emptyTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      emptyTree = TestRenderer.create(
        <CommandCenterEcoListView
          topology={{ ...topology, members: [] }}
          visibleBots={[]}
          groups={[]}
          groupBy="status"
          selectedKey={null}
          palette={palette}
          theme={DARK_THEME}
          onSelect={vi.fn()}
          onOpenBotSchedules={vi.fn()}
        />,
      );
      await flush();
    });
    expect(findByTestId(emptyTree.root, "cc-eco-list-empty")).toBeDefined();
    await act(async () => emptyTree.unmount());
  });

  it("defaults narrow Web (<640) to List, supports explicit Map mode with clean scaling, and enforces desktop clearance", async () => {
    setPlatformOs("web");
    const { topology, visibleBots, groups } = buildEcoFixture();
    const palette = buildCommandCenterPalette(true);

    // Narrow Web (<640) defaults to List mode
    let narrowTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      narrowTree = TestRenderer.create(
        <BotGraphLiveView
          topology={topology}
          show30dOverlay={false}
          showIdleBots={false}
          diagramMode="eco"
          selectedKey={null}
          containerWidth={390}
          theme={DARK_THEME}
          palette={palette}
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

    expect(findByTestId(narrowTree.root, "cc-eco-view-mode-toggle")).toBeDefined();
    expect(findByTestId(narrowTree.root, "cc-eco-list-view")).toBeDefined();
    expect(findAllByTestId(narrowTree.root, "bot-live-canvas")).toHaveLength(0);
    expect(findAllByTestId(narrowTree.root, "bot-live-canvas-scroll-fade")).toHaveLength(0);

    // Switch to Map mode -> scaled canvas fits cleanly inside 390px
    await act(async () => {
      findByTestId(narrowTree.root, "cc-eco-view-mode-map").props.onPress();
      await flush();
    });
    const canvasFrame = findByTestId(narrowTree.root, "bot-live-canvas");
    const frameStyle = StyleSheet.flatten(canvasFrame.props.style) as { width?: number };
    expect(frameStyle.width).toBeLessThanOrEqual(390);
    expect(findAllByTestId(narrowTree.root, "bot-live-canvas-scroll-fade")).toHaveLength(0);
    await act(async () => narrowTree.unmount());

    // Explicit ecoViewMode="map" on narrow Web opens Map immediately
    let explicitMapTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      explicitMapTree = TestRenderer.create(
        <BotGraphLiveView
          topology={topology}
          show30dOverlay={false}
          showIdleBots={false}
          diagramMode="eco"
          ecoViewMode="map"
          selectedKey={null}
          containerWidth={390}
          theme={DARK_THEME}
          palette={palette}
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
    expect(findByTestId(explicitMapTree.root, "bot-live-canvas")).toBeDefined();
    await act(async () => explicitMapTree.unmount());

    // Desktop (>=640): no List/Map switcher button and owner/badges satisfy clearance geometry
    let deskTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      deskTree = TestRenderer.create(
        <BotCommandCenterEcoView
          topology={topology}
          visibleBots={visibleBots}
          groups={groups}
          groupBy="status"
          show30dOverlay={false}
          motionEnabled={false}
          selectedKey={null}
          containerWidth={1440}
          palette={palette}
          theme={DARK_THEME}
          onSelect={() => {}}
          onOpenBotSchedules={() => {}}
          onOpenBotBlockedTasks={() => {}}
        />,
      );
      await flush();
    });

    expect(findAllByTestId(deskTree.root, "cc-eco-view-mode-toggle")).toHaveLength(0);
    const ownerNode = findByTestId(deskTree.root, `graph-node-${topology.members[0]!.nodeKey}`);
    const ownerStyle = StyleSheet.flatten(ownerNode.props.style) as {
      width?: number;
      height?: number;
      borderRadius?: number;
    };
    expect(ownerStyle.width).toBe(84);
    expect(ownerStyle.height).toBe(84);

    // Verify OPS blocked corner sits cleanly outside top-right of the 52px ring
    const opsBlocked = findByTestId(deskTree.root, "bot-badge-out-acme-ops");
    const blockedStyle = StyleSheet.flatten(opsBlocked.props.style) as {
      top?: number;
      left?: number;
    };
    expect(blockedStyle.top).toBe(-2);
    expect(blockedStyle.left).toBe(54);

    // Verify schedule pill wrapper sits strictly above ring top with wide non-truncating width
    const opsSchedWrap = findByTestId(deskTree.root, "bot-schedule-wrap-acme-ops");
    const schedWrapStyle = StyleSheet.flatten(opsSchedWrap.props.style) as {
      top?: number;
      width?: number;
    };
    expect(schedWrapStyle.top).toBe(-29);
    expect(schedWrapStyle.width).toBeGreaterThanOrEqual(136);

    // Verify bot caption wrapper is wide enough for "Awaiting upstream"
    const anyCaptionWrap = deskTree.root.findAll((n) =>
      String(n.props?.testID ?? "").startsWith("bot-caption-wrap-"),
    )[0]!;
    expect(anyCaptionWrap).toBeDefined();
    const captionStyle = StyleSheet.flatten(anyCaptionWrap.props.style) as { width?: number };
    expect(captionStyle.width).toBeGreaterThanOrEqual(148);

    await act(async () => deskTree.unmount());

    // show30dOverlay with 5 bots: top-center bot places history pill strictly above the orb
    const fiveBots = visibleBots.slice(0, 5);
    const topEco = computeEcosystemGalaxyLayout({
      topology,
      visibleBots: fiveBots,
      groups,
      show30dOverlay: true,
      palette,
      width: 1260,
      height: 784,
    });
    const topBot = topEco.bots.find(
      (b) => Math.abs(b.cx - topEco.orbitCenterX) < 30 && b.cy < topEco.orbitCenterY,
    )!;
    expect(topBot).toBeDefined();
    let overlayTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      overlayTree = TestRenderer.create(
        <BotCommandCenterEcoView
          topology={topology}
          visibleBots={fiveBots}
          groups={groups}
          groupBy="status"
          show30dOverlay
          motionEnabled={false}
          selectedKey={null}
          containerWidth={1440}
          palette={palette}
          theme={DARK_THEME}
          onSelect={() => {}}
          onOpenBotSchedules={() => {}}
          onOpenBotBlockedTasks={() => {}}
        />,
      );
      await flush();
    });
    const topHistWrap = findByTestId(overlayTree.root, `bot-hist-wrap-${topBot.bot.botId}`);
    const topHistStyle = StyleSheet.flatten(topHistWrap.props.style) as { top?: number };
    expect(topHistStyle.top).toBeLessThanOrEqual(-29);
    await act(async () => overlayTree.unmount());

    // Geometry check: owner.r synced to 42, status clusters separated >= 8px and inside 784px,
    // workspace orbs >= 52px diameter ("3 agents" fits), and CTO/OPS non-overlapping in 4-bot orbit.
    const statusLayout = computeEcosystemGalaxyLayout({
      topology,
      visibleBots: visibleBots.slice(0, 4),
      groups,
      show30dOverlay: false,
      palette,
      width: 1260,
      height: 784,
    });
    expect(statusLayout.owner?.r).toBe(42);
    for (const wn of statusLayout.workspaceNodes) {
      expect(wn.r).toBeGreaterThanOrEqual(26);
    }
    for (let i = 0; i < statusLayout.clusters.length - 1; i += 1) {
      const cur = statusLayout.clusters[i]!;
      const next = statusLayout.clusters[i + 1]!;
      const curBottom = cur.cy + cur.ry;
      const nextHeaderTop = Math.max(8, next.cy - next.ry - 11);
      expect(nextHeaderTop - curBottom).toBeGreaterThanOrEqual(8);
    }
    const lastCluster = statusLayout.clusters[statusLayout.clusters.length - 1]!;
    expect(lastCluster.cy + lastCluster.ry).toBeLessThanOrEqual(784);

    // Every pair of bot bounding boxes (orb + schedule above + caption below) in 4-bot orbit clears >= 8px
    const botBoxes = statusLayout.bots.map((b) => ({
      id: b.bot.botId,
      left: b.cx - 70,
      right: b.cx + 70,
      top: b.cy - b.r - 29,
      bottom: b.cy + b.r + 53,
    }));
    for (let i = 0; i < botBoxes.length; i += 1) {
      for (let j = i + 1; j < botBoxes.length; j += 1) {
        const a = botBoxes[i]!;
        const b = botBoxes[j]!;
        const xGap = Math.max(a.left - b.right, b.left - a.right);
        const yGap = Math.max(a.top - b.bottom, b.top - a.bottom);
        expect(Math.max(xGap, yGap)).toBeGreaterThanOrEqual(8);
      }
    }
  });

  it("hides duplicate back button and row-1 browser link on compact native topbar, compacts truncated pill to numeric badge, and moves browser link into filter popover", async () => {
    setPlatformOs("ios");
    localeBox.current = "en";
    const nav = getSharedNavHistory();
    nav.clear();
    nav.visit({ kind: "screen", screenId: "team-usage", title: "Usage" });
    nav.visit({ kind: "screen", screenId: "team-bot-graph", title: "Collaboration" });

    const baseTopo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const truncatedTopo = {
      ...baseTopo,
      truncated: {
        tasks: true,
        dispatches: true,
        delegations: true,
        triggerRuns: false,
        taskEvents: false,
      },
      droppedCounts: {
        tasks: 12,
        dispatches: 24,
        delegations: 36,
        triggerRuns: 0,
        taskEvents: 0,
      },
    };
    const reg = registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async () => truncatedTopo,
    });

    try {
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={DARK_THEME}
            host={{ id: "mac-studio-01", label: "Acme Studio" } as never}
            layout={{ compact: true, platform: "ios", width: 375, height: 812 } as never}
            params={{ hostId: "mac-studio-01", ecoView: "list" }}
            navigation={{ openAgent: vi.fn(), openWorkspace: vi.fn() } as never}
          />,
        );
        await flush();
        await flush();
      });

      // Native compact hides plugin's duplicate back button and removes external link icon from header
      expect(findAllByTestId(tree.root, "bot-graph-compact-nav-back-btn")).toHaveLength(0);
      expect(findAllByTestId(tree.root, "bot-graph-open-browser-btn")).toHaveLength(0);

      // PR-M2: 3-layer header shows ⋯ menu button with truncation badge dot
      const menuBtn = findByTestId(tree.root, "bot-graph-mobile-menu-btn");
      expect(findByTestId(menuBtn, "bot-graph-mobile-menu-badge")).toBeDefined();

      // Open ⋯ menu drawer -> truncation pill (with hitSlop), details, and Open in browser action
      await act(async () => {
        menuBtn.props.onPress();
        await flush();
      });
      const truncPill = findByTestId(tree.root, "bot-graph-truncated-pill");
      expect(truncPill.props.accessibilityLabel).toContain("3 history caps reached");
      expect(truncPill.props.hitSlop).toEqual({ top: 9, bottom: 9, left: 4, right: 4 });
      expect(findByTestId(tree.root, "bot-graph-truncated-popover")).toBeDefined();

      const popoverBrowserBtn = findByTestId(tree.root, "bot-graph-open-browser-btn");
      expect(popoverBrowserBtn).toBeDefined();
      await act(async () => {
        popoverBrowserBtn.props.onPress();
        await flush();
      });
      expect(openExternalUrlMock).toHaveBeenCalledTimes(1);

      // Native compact Ecosystem view renders grouped card list directly (ecoView="list")
      expect(findByTestId(tree.root, "cc-eco-list-view")).toBeDefined();
      expect(findAllByTestId(tree.root, "bot-live-canvas")).toHaveLength(0);

      // Switching to Tasks tab keeps ⋯ menu reachable (short mobile label "Tasks")
      const taskFlowTab = tree.root.find(
        (n) =>
          typeof n.props?.accessibilityLabel === "string" &&
          n.props.accessibilityLabel.startsWith("Tasks"),
      );
      await act(async () => {
        taskFlowTab.props.onPress();
        await flush();
      });
      expect(findByTestId(tree.root, "bot-graph-mobile-menu-btn")).toBeDefined();

      await act(async () => tree.unmount());
    } finally {
      reg.dispose();
    }
  });

  it("NavHistoryControls hideBackButton suppresses back arrow while keeping forward when available", async () => {
    setPlatformOs("ios");
    let backOnlyTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      backOnlyTree = TestRenderer.create(
        <NavHistoryControls
          canGoBack
          canGoForward={false}
          backEntry={{ kind: "screen", key: "screen:a", screenId: "a", title: "A" } as never}
          forwardEntry={null}
          theme={DARK_THEME}
          compact
          hideBackButton
          testIDPrefix="test-nav"
          onBack={vi.fn()}
          onForward={vi.fn()}
        />,
      );
      await flush();
    });
    expect(backOnlyTree.toJSON()).toBeNull();
    await act(async () => backOnlyTree.unmount());

    let forwardTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      forwardTree = TestRenderer.create(
        <NavHistoryControls
          canGoBack
          canGoForward
          backEntry={{ kind: "screen", key: "screen:a", screenId: "a", title: "A" } as never}
          forwardEntry={{ kind: "screen", key: "screen:b", screenId: "b", title: "B" } as never}
          theme={DARK_THEME}
          compact
          hideBackButton
          testIDPrefix="test-nav"
          onBack={vi.fn()}
          onForward={vi.fn()}
        />,
      );
      await flush();
    });
    expect(findAllByTestId(forwardTree.root, "test-nav-back-btn")).toHaveLength(0);
    expect(findByTestId(forwardTree.root, "test-nav-forward-btn")).toBeDefined();
    await act(async () => forwardTree.unmount());
  });
});
