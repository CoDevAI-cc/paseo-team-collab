import React, { act } from "react";
import { KeyboardAvoidingView, StyleSheet } from "react-native";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import zhCN from "../client/locales/zh-CN.json";
import { BotCommandCenterDelegateModal } from "../client/bot-command-center-delegate-modal.js";
import {
  BotCommandCenterEcoView,
  CommandCenterEcoListView,
} from "../client/bot-command-center-eco-view.js";
import { BotCommandCenterFlowView } from "../client/bot-command-center-flow-view.js";
import { buildCommandCenterGroups } from "../client/bot-command-center-model.js";
import { buildCommandCenterPalette } from "../client/bot-command-center-theme.js";
import { BotDigitalOfficeView } from "../client/bot-digital-office-view.js";
import { BotGraphDetailDrawer } from "../client/bot-graph-detail-drawer.js";
import { filterLiveWorkspaces } from "../client/bot-graph-live-model.js";
import { BotGraphScreen } from "../client/bot-graph-screen.js";
import { registerTeamCollabHost, resetTeamCollabHostRegistry } from "../client/host-registry.js";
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
  useHosts: () => [
    { serverId: "mac-studio-01", label: "m4", status: "online" },
    { serverId: "ez-nuc1", label: "ez-nuc1", status: "online" },
  ],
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

const SNAPSHOT = capturePlatformAndWindow();

function findByTestId(root: ReactTestInstance, testID: string): ReactTestInstance {
  return root.find((node) => node.props?.testID === testID);
}

function findAllByTestId(root: ReactTestInstance, testID: string): ReactTestInstance[] {
  return root.findAll((node) => node.props?.testID === testID);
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

describe("PR-M2 mobile IA reorg, drawers, modals, and touch targets", () => {
  afterEach(() => {
    vi.clearAllMocks();
    localeBox.current = "en";
    resetTeamCollabHostRegistry();
    restorePlatformAndWindow(SNAPSHOT);
  });

  it("renders 3-layer mobile topbar on native compact, defaults Live to Tasks, and exposes all controls in ⋯ menu drawer with truncation badge", async () => {
    setPlatformOs("ios");
    localeBox.current = "en";
    const baseTopo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const truncatedTopo = {
      ...baseTopo,
      truncated: {
        tasks: true,
        dispatches: true,
        delegations: false,
        triggerRuns: false,
        taskEvents: false,
      },
      droppedCounts: {
        tasks: 12,
        dispatches: 24,
        delegations: 0,
        triggerRuns: 0,
        taskEvents: 0,
      },
    };
    const regMac = registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async () => truncatedTopo,
    });
    const regNuc = registerTeamCollabHost({
      hostId: "ez-nuc1",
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
            host={{ id: "mac-studio-01", label: "m4" } as never}
            layout={{ compact: true, platform: "ios", width: 375, height: 812 } as never}
            params={{ hostId: "mac-studio-01" }}
            navigation={{ openAgent: vi.fn(), openWorkspace: vi.fn() } as never}
          />,
        );
        await flush();
        await flush();
      });

      // Layer 1 suppressed on native compact (host draws CompactHeader)
      expect(findAllByTestId(tree.root, "bot-graph-mobile-title-row")).toHaveLength(0);
      expect(findAllByTestId(tree.root, "bot-graph-compact-nav-back-btn")).toHaveLength(0);

      // Layer 2: full-width 4 tabs; Layer 3: merged status bar + ⋯ menu with truncation dot
      expect(findByTestId(tree.root, "bot-graph-controls-row")).toBeDefined();
      expect(findByTestId(tree.root, "bot-graph-mobile-status-bar")).toBeDefined();
      const menuBtn = findByTestId(tree.root, "bot-graph-mobile-menu-btn");
      expect(findByTestId(menuBtn, "bot-graph-mobile-menu-badge")).toBeDefined();
      const menuBtnStyle = StyleSheet.flatten(menuBtn.props.style) as {
        minWidth?: number;
        minHeight?: number;
      };
      expect(menuBtnStyle.minWidth).toBeGreaterThanOrEqual(36);
      expect(menuBtnStyle.minHeight).toBeGreaterThanOrEqual(36);

      // FAB rendered bottom-right
      const fab = findByTestId(tree.root, "cc-delegate-open-btn");
      const fabStyle = StyleSheet.flatten(fab.props.style) as {
        position?: string;
        width?: number;
        height?: number;
      };
      expect(fabStyle.position).toBe("absolute");
      expect(fabStyle.width).toBeGreaterThanOrEqual(48);
      expect(fabStyle.height).toBeGreaterThanOrEqual(48);

      // Live defaults to Tasks pane with NO canvas toolbar
      const tasksTab = findByTestId(tree.root, "cc-mobile-live-pane-tasks");
      expect(tasksTab.props.accessibilityState?.selected).toBe(true);
      expect(findByTestId(tree.root, "bot-live-p1-panel")).toBeDefined();
      expect(findAllByTestId(tree.root, "bot-live-canvas-header")).toHaveLength(0);
      expect(findAllByTestId(tree.root, "cc-eco-list-view")).toHaveLength(0);

      // Task panel touch targets >= 36px minHeight + hitSlop
      const filterAll = findByTestId(tree.root, "cc-task-filter-all");
      const filterStyle = StyleSheet.flatten(filterAll.props.style) as { minHeight?: number };
      expect(filterStyle.minHeight).toBeGreaterThanOrEqual(36);
      expect(filterAll.props.hitSlop).toEqual({ top: 4, bottom: 4, left: 2, right: 2 });

      // Switch to Eco -> list view on native, still zero canvas toolbar
      await act(async () => {
        findByTestId(tree.root, "cc-mobile-live-pane-eco").props.onPress();
        await flush();
      });
      expect(findByTestId(tree.root, "cc-eco-list-view")).toBeDefined();
      expect(findAllByTestId(tree.root, "bot-live-canvas-header")).toHaveLength(0);

      // Switch to Office -> fallback list inline with zero nested ScrollView & no canvas toolbar
      await act(async () => {
        findByTestId(tree.root, "cc-mobile-live-pane-office").props.onPress();
        await flush();
      });
      expect(findByTestId(tree.root, "office-fallback-inline")).toBeDefined();
      expect(findAllByTestId(tree.root, "bot-live-canvas-header")).toHaveLength(0);

      // Open ⋯ menu drawer -> hosts, refresh (hitSlop === 5), theme, browser link, truncations, toggles
      await act(async () => {
        menuBtn.props.onPress();
        await flush();
      });
      const sheet = findByTestId(tree.root, "bot-graph-mobile-menu-sheet");
      expect(sheet).toBeDefined();
      expect(findAllByTestId(tree.root, "cc-delegate-open-btn")).toHaveLength(0);

      expect(findByTestId(sheet, "bot-graph-host-pill-mac-studio-01").props.hitSlop).toEqual({
        top: 10,
        bottom: 10,
        left: 4,
        right: 4,
      });
      expect(findByTestId(sheet, "bot-graph-host-pill-ez-nuc1")).toBeDefined();
      const refreshBtn = sheet.find(
        (n) => n.props?.accessibilityLabel === "Refresh" && typeof n.props?.onPress === "function",
      );
      expect(refreshBtn.props.hitSlop).toBe(5);
      expect(findByTestId(sheet, "cc-theme-toggle-btn")).toBeDefined();
      expect(findByTestId(sheet, "bot-graph-truncated-popover")).toBeDefined();
      expect(findByTestId(sheet, "bot-graph-hidden-toggle")).toBeDefined();
      expect(findByTestId(sheet, "bot-graph-overlay-30d-toggle").props.hitSlop).toEqual({
        top: 9,
        bottom: 9,
        left: 4,
        right: 4,
      });
      expect(findByTestId(sheet, "cc-groupby-status")).toBeDefined();
      expect(findByTestId(sheet, "cc-groupby-project")).toBeDefined();
      expect(findByTestId(sheet, "cc-motion-toggle")).toBeDefined();
      expect(findByTestId(sheet, "cc-legend-toggle")).toBeDefined();

      // Open in browser is reachable inside ⋯ menu on native
      const browserBtn = findByTestId(sheet, "bot-graph-open-browser-btn");
      await act(async () => {
        browserBtn.props.onPress();
        await flush();
      });
      expect(openExternalUrlMock).toHaveBeenCalledTimes(1);

      await act(async () => tree.unmount());
    } finally {
      regMac.dispose();
      regNuc.dispose();
    }
  });

  it("renders minimal 1-line title on narrow Web, hides map edge note pill on <640px Map with readable hint, and preserves desktop topbar >=1020px", async () => {
    setPlatformOs("web");
    const { topology, visibleBots, groups } = buildEcoFixture();
    const palette = buildCommandCenterPalette(true);
    const reg = registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async () => topology,
    });

    try {
      // Narrow Web compact: minimal 1-line title row with zero buttons inside it
      let webCompactTree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        webCompactTree = TestRenderer.create(
          <BotGraphScreen
            theme={DARK_THEME}
            host={{ id: "mac-studio-01", label: "m4" } as never}
            layout={{ compact: true, platform: "web", width: 390, height: 844 } as never}
            params={{ hostId: "mac-studio-01" }}
            navigation={{ openAgent: vi.fn(), openWorkspace: vi.fn() } as never}
          />,
        );
        await flush();
        await flush();
      });
      const titleRow = findByTestId(webCompactTree.root, "bot-graph-mobile-title-row");
      expect(titleRow.findAll((n) => typeof n.props?.onPress === "function")).toHaveLength(0);
      await act(async () => webCompactTree.unmount());

      // Narrow Web explicit Map mode hides micro edge-count note & shows readable tap hint
      let narrowMapTree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        narrowMapTree = TestRenderer.create(
          <BotCommandCenterEcoView
            topology={topology}
            visibleBots={visibleBots}
            groups={groups}
            groupBy="status"
            show30dOverlay={false}
            motionEnabled={false}
            ecoViewMode="map"
            selectedKey={null}
            containerWidth={366}
            palette={palette}
            theme={DARK_THEME}
            onSelect={vi.fn()}
            onOpenBotSchedules={vi.fn()}
          />,
        );
        await flush();
      });
      expect(findAllByTestId(narrowMapTree.root, "cc-eco-edge-count-note")).toHaveLength(0);
      expect(findByTestId(narrowMapTree.root, "cc-eco-map-tap-hint")).toBeDefined();
      await act(async () => narrowMapTree.unmount());

      // Desktop >= 1020px preserves existing edge-count note and removes redundant outer <View>
      let deskEcoTree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        deskEcoTree = TestRenderer.create(
          <BotCommandCenterEcoView
            topology={topology}
            visibleBots={visibleBots}
            groups={groups}
            groupBy="status"
            show30dOverlay={false}
            motionEnabled={false}
            selectedKey={null}
            containerWidth={1280}
            palette={palette}
            theme={DARK_THEME}
            onSelect={vi.fn()}
            onOpenBotSchedules={vi.fn()}
          />,
        );
        await flush();
      });
      expect(findByTestId(deskEcoTree.root, "cc-eco-edge-count-note")).toBeDefined();
      expect(findAllByTestId(deskEcoTree.root, "cc-eco-map-tap-hint")).toHaveLength(0);
      expect(findAllByTestId(deskEcoTree.root, "cc-eco-view-mode-toggle")).toHaveLength(0);
      expect(findByTestId(deskEcoTree.root, "bot-live-canvas")).toBeDefined();
      // Confirm no redundant wrapper <View> above BotCommandCenterEcoMapView on desktop
      const directChild = deskEcoTree.root.children[0] as ReactTestInstance;
      expect(directChild.type).not.toBe("View");
      await act(async () => deskEcoTree.unmount());

      // Desktop BotGraphScreen keeps full desktop topbar without mobile menu button
      let deskScreenTree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        deskScreenTree = TestRenderer.create(
          <BotGraphScreen
            theme={DARK_THEME}
            host={{ id: "mac-studio-01", label: "m4" } as never}
            layout={{ compact: false, platform: "web", width: 1280, height: 820 } as never}
            params={{ hostId: "mac-studio-01" }}
            navigation={{ openAgent: vi.fn(), openWorkspace: vi.fn() } as never}
          />,
        );
        await flush();
        await flush();
      });
      expect(findAllByTestId(deskScreenTree.root, "bot-graph-mobile-menu-btn")).toHaveLength(0);
      expect(findAllByTestId(deskScreenTree.root, "cc-mobile-live-pane-toggle")).toHaveLength(0);
      expect(findByTestId(deskScreenTree.root, "bot-live-canvas-header")).toBeDefined();
      await act(async () => deskScreenTree.unmount());
    } finally {
      reg.dispose();
    }
  });

  it("hardens delegate modal, detail drawer, office fallback, and flow/eco compact paddings", async () => {
    setPlatformOs("ios");
    const { topology, visibleBots, groups } = buildEcoFixture();
    const palette = buildCommandCenterPalette(true);

    // Delegate modal compact: no autoFocus, horizontal icon ScrollView, KeyboardAvoidingView
    let delTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      delTree = TestRenderer.create(
        <BotCommandCenterDelegateModal
          open
          compact
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          bots={topology.bots}
          workspaces={topology.workspaceGroups}
          palette={palette}
          theme={DARK_THEME}
          onClose={vi.fn()}
          onDelegated={vi.fn()}
        />,
      );
      await flush();
    });
    expect(findByTestId(delTree.root, "cc-delegate-title-input").props.autoFocus).toBe(false);
    const iconStrip = findByTestId(delTree.root, "cc-delegate-icon-grid");
    expect(iconStrip.props.horizontal).toBe(true);
    expect(delTree.root.findAllByType(KeyboardAvoidingView).length).toBeGreaterThanOrEqual(1);
    const cancelStyle = StyleSheet.flatten(
      findByTestId(delTree.root, "cc-delegate-cancel-btn").props.style,
    ) as { minHeight?: number };
    expect(cancelStyle.minHeight).toBeGreaterThanOrEqual(40);
    await act(async () => delTree.unmount());

    // Detail drawer mobile modal: KeyboardAvoidingView + no hard maxHeight: 480
    let drawerTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      drawerTree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "bot", bot: topology.bots[0]! }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={topology}
          flow={null}
          wideDesktop={false}
          theme={DARK_THEME}
          layout={{ compact: true, platform: "ios", width: 375, height: 812 } as never}
          onClose={vi.fn()}
          onOpenTaskFlow={vi.fn()}
          onLocateInTopology={vi.fn()}
          onPermissionCompleted={vi.fn()}
        />,
      );
      await flush();
    });
    expect(drawerTree.root.findAllByType(KeyboardAvoidingView).length).toBeGreaterThanOrEqual(1);
    const scrollNodes = drawerTree.root.findAll((n) => String(n.type) === "MockScrollView");
    for (const sc of scrollNodes) {
      const st = StyleSheet.flatten(sc.props.style) as { maxHeight?: number | string } | undefined;
      expect(st?.maxHeight).not.toBe(480);
    }
    await act(async () => drawerTree.unmount());

    // EcoListView compact padding halved
    let ecoListTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      ecoListTree = TestRenderer.create(
        <CommandCenterEcoListView
          topology={topology}
          visibleBots={visibleBots}
          groups={groups}
          groupBy="status"
          compactPadding
          selectedKey={null}
          palette={palette}
          theme={DARK_THEME}
          onSelect={vi.fn()}
          onOpenBotSchedules={vi.fn()}
        />,
      );
      await flush();
    });
    const listRootStyle = StyleSheet.flatten(
      findByTestId(ecoListTree.root, "cc-eco-list-view").props.style,
    ) as { paddingHorizontal?: number };
    expect(listRootStyle.paddingHorizontal).toBe(6);
    await act(async () => ecoListTree.unmount());

    // FlowView compact padding halved
    let flowTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      flowTree = TestRenderer.create(
        <BotCommandCenterFlowView
          topology={topology}
          visibleBots={visibleBots}
          groups={groups}
          groupBy="status"
          selectedKey={null}
          containerWidth={366}
          palette={palette}
          theme={DARK_THEME}
          onSelect={vi.fn()}
        />,
      );
      await flush();
    });
    const flowRootStyle = StyleSheet.flatten(
      findByTestId(flowTree.root, "bot-live-canvas").props.style,
    ) as { paddingHorizontal?: number };
    expect(flowRootStyle.paddingHorizontal).toBe(4);
    await act(async () => flowTree.unmount());

    // Digital office embedded fallback renders inline without nested ScrollView
    let officeTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      officeTree = TestRenderer.create(
        <BotDigitalOfficeView
          topology={topology}
          selectedKey={null}
          containerWidth={366}
          theme={DARK_THEME}
          palette={palette}
          motionEnabled={false}
          embeddedInLiveView
          onSelect={vi.fn()}
          onOpenBotSchedules={vi.fn()}
        />,
      );
      await flush();
    });
    expect(findByTestId(officeTree.root, "office-fallback-inline")).toBeDefined();
    expect(officeTree.root.findAll((n) => String(n.type) === "MockScrollView")).toHaveLength(0);
    await act(async () => officeTree.unmount());
  });
});
