import React, { act } from "react";
import { KeyboardAvoidingView, StyleSheet } from "react-native";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import zhCN from "../client/locales/zh-CN.json";
import { BotGraphDetailDrawer } from "../client/bot-graph-detail-drawer.js";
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

describe("PR-M2 mobile IA reorg, drawers, and touch targets", () => {
  afterEach(() => {
    vi.clearAllMocks();
    localeBox.current = "en";
    resetTeamCollabHostRegistry();
    restorePlatformAndWindow(SNAPSHOT);
  });

  it("renders 3-layer mobile topbar on native compact, defaults Live to Tasks, switches to native Indicator list and Office, and exposes controls in ⋯ menu drawer", async () => {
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
            layout={{ compact: true, platform: "ios", width: 390, height: 844 } as never}
            params={{ hostId: "mac-studio-01" }}
            navigation={{ openAgent: vi.fn(), openWorkspace: vi.fn() } as never}
          />,
        );
        await flush();
        await flush();
      });

      // Layer 1 mobile title row is hidden on native compact (uses host CompactHeader)
      expect(findAllByTestId(tree.root, "bot-graph-mobile-title-row")).toHaveLength(0);
      const controlsRowStyle = StyleSheet.flatten(
        findByTestId(tree.root, "bot-graph-controls-row").props.style,
      ) as { flexDirection?: string; width?: string | number };
      expect(controlsRowStyle.flexDirection).toBe("row");
      expect(controlsRowStyle.width).toBe("100%");
      expect(findByTestId(tree.root, "bot-graph-mobile-status-bar")).toBeDefined();
      const menuBtn = findByTestId(tree.root, "bot-graph-mobile-menu-btn");
      expect(findByTestId(menuBtn, "bot-graph-mobile-menu-badge")).toBeDefined();
      const menuBtnStyle = StyleSheet.flatten(menuBtn.props.style) as {
        minWidth?: number;
        minHeight?: number;
      };
      expect(menuBtnStyle.minWidth).toBeGreaterThanOrEqual(36);
      expect(menuBtnStyle.minHeight).toBeGreaterThanOrEqual(36);

      // Live defaults to Tasks pane with NO canvas toolbar
      const tasksTab = findByTestId(tree.root, "cc-mobile-live-pane-tasks");
      expect(tasksTab.props.accessibilityState?.selected).toBe(true);
      expect(findByTestId(tree.root, "bot-live-p1-panel")).toBeDefined();
      expect(findAllByTestId(tree.root, "bot-live-canvas-header")).toHaveLength(0);
      expect(findAllByTestId(tree.root, "cc-indicator-list-view")).toHaveLength(0);

      // Switch to Indicator -> native list view on mobile, zero complex SVG
      await act(async () => {
        findByTestId(tree.root, "cc-mobile-live-pane-indicator").props.onPress();
        await flush();
      });
      expect(findByTestId(tree.root, "cc-indicator-list-view")).toBeDefined();
      expect(findAllByTestId(tree.root, "bot-live-canvas")).toHaveLength(0);

      // Switch to Office -> clean rooms/fallback view
      await act(async () => {
        findByTestId(tree.root, "cc-mobile-live-pane-office").props.onPress();
        await flush();
      });
      expect(findByTestId(tree.root, "bot-digital-office-view")).toBeDefined();

      // Open ⋯ menu drawer -> hosts, refresh (hitSlop === 5), browser link, truncations, toggles
      await act(async () => {
        menuBtn.props.onPress();
        await flush();
      });
      const sheet = findByTestId(tree.root, "bot-graph-mobile-menu-sheet");
      expect(sheet).toBeDefined();
      const truncPill = findByTestId(sheet, "bot-graph-truncated-pill");
      expect(findByTestId(sheet, "bot-graph-truncated-popover")).toBeDefined();
      await act(async () => {
        truncPill.props.onPress();
        await flush();
      });
      expect(findAllByTestId(tree.root, "bot-graph-truncated-backdrop")).toHaveLength(0);
      expect(findAllByTestId(sheet, "bot-graph-truncated-popover")).toHaveLength(0);
      await act(async () => {
        truncPill.props.onPress();
        await flush();
      });
      expect(findByTestId(sheet, "bot-graph-truncated-popover")).toBeDefined();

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
      expect(findByTestId(sheet, "bot-graph-hidden-toggle")).toBeDefined();
      expect(findByTestId(sheet, "bot-graph-overlay-30d-toggle").props.hitSlop).toEqual({
        top: 9,
        bottom: 9,
        left: 4,
        right: 4,
      });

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

  it("wraps BotGraphDetailDrawer content in KeyboardAvoidingView on compact iOS", async () => {
    setPlatformOs("ios");
    const topology = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const bot = topology.bots[0]!;
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "bot_blocked", bot }}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          topology={topology}
          flow={null}
          wideDesktop={false}
          theme={DARK_THEME}
          layout={{ compact: true, platform: "ios", width: 390, height: 844 } as never}
          navigation={{ openAgent: vi.fn(), openWorkspace: vi.fn() } as never}
          onClose={vi.fn()}
          onOpenTaskFlow={vi.fn()}
          onLocateInTopology={vi.fn()}
          onPermissionCompleted={vi.fn()}
        />,
      );
      await flush();
    });
    expect(tree.root.findAllByType(KeyboardAvoidingView).length).toBeGreaterThanOrEqual(1);
    await act(async () => tree.unmount());
  });

  it("opens bot permission drawer when only waiting-permission alerts exist and handles no-host neutral dot", async () => {
    setPlatformOs("ios");
    const baseTopo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const permBot = {
      ...baseTopo.bots[0]!,
      waitingPermissionCount: 1,
      status: "waiting_permission" as const,
      pendingPermissions: [
        {
          requestId: "perm_r2_1",
          kind: "tool" as const,
          name: "Bash",
          title: "Run deploy",
          description: "Approve step",
          command: "echo ok",
          filePath: null,
          canApproveInPlace: true,
          actions: [
            {
              id: "allow",
              label: "Allow",
              behavior: "allow" as const,
              variant: "primary" as const,
              isPersistent: false,
            },
          ],
        },
      ],
    };
    const permOnlyTopo = {
      ...baseTopo,
      bots: [
        permBot,
        ...baseTopo.bots.slice(1).map((b) => ({
          ...b,
          waitingPermissionCount: 0,
          pendingPermissions: [],
          status: "idle" as const,
        })),
      ],
      tasks: (baseTopo.tasks ?? []).map((tk) => ({ ...tk, status: "in_progress" as const })),
      threads: (baseTopo.threads ?? []).map((thr) => ({
        ...thr,
        needsReply: false,
        runtimeStatus: "running" as const,
      })),
      needsReplyBotCount: 0,
      needsReplyThreadCount: 0,
      waitingPermissionBotCount: 1,
      waitingPermissionCount: 1,
    };

    const reg = registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async () => permOnlyTopo,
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

      const statusSummary = findByTestId(tree.root, "bot-graph-mobile-status-summary");
      await act(async () => {
        statusSummary.props.onPress();
        await flush();
      });
      expect(findAllByTestId(tree.root, `bot-graph-blocked-drawer-${permBot.botId}`)).toHaveLength(
        0,
      );
      expect(findByTestId(tree.root, "cc-mock-modal")).toBeDefined();
      await act(async () => tree.unmount());

      // Tablet/non-mobile keeps indicator graph canvas header
      let tabletTree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tabletTree = TestRenderer.create(
          <BotGraphScreen
            theme={DARK_THEME}
            host={{ id: "mac-studio-01", label: "m4" } as never}
            layout={{ compact: false, platform: "ios", width: 820, height: 1024 } as never}
            params={{ hostId: "mac-studio-01" }}
            navigation={{ openAgent: vi.fn(), openWorkspace: vi.fn() } as never}
          />,
        );
        await flush();
        await flush();
      });
      expect(findByTestId(tabletTree.root, "bot-live-canvas-header")).toBeDefined();
      await act(async () => tabletTree.unmount());
    } finally {
      reg.dispose();
    }

    // No-host mobile state displays neutral dot, never green "All clear"
    let noHostTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      noHostTree = TestRenderer.create(
        <BotGraphScreen
          theme={DARK_THEME}
          host={{ id: "missing-host", label: "missing" } as never}
          layout={{ compact: true, platform: "ios", width: 375, height: 812 } as never}
          params={{ hostId: "missing-host" }}
          navigation={{ openAgent: vi.fn(), openWorkspace: vi.fn() } as never}
        />,
      );
      await flush();
    });
    const noHostBtn = findByTestId(noHostTree.root, "bot-graph-mobile-status-summary");
    const noHostDot = noHostBtn.findAll((n) => StyleSheet.flatten(n.props?.style)?.width === 6)[0];
    expect(StyleSheet.flatten(noHostDot?.props.style)?.backgroundColor).toBe(
      DARK_THEME.colors.foregroundMuted,
    );
    await act(async () => noHostTree.unmount());
  });

  it("keeps mobile ?view=office inside BotGraphLiveView with 3-pane switcher and fallback card list", async () => {
    setPlatformOs("web");
    const topology = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const reg = registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async () => topology,
    });
    try {
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={DARK_THEME}
            host={{ id: "mac-studio-01", label: "m4" } as never}
            layout={{ compact: true, platform: "web", width: 390, height: 844 } as never}
            params={{ hostId: "mac-studio-01", viewMode: "office" }}
            navigation={{ openAgent: vi.fn(), openWorkspace: vi.fn() } as never}
          />,
        );
        await flush();
        await flush();
      });
      expect(findByTestId(tree.root, "cc-mobile-live-pane-toggle")).toBeDefined();
      expect(
        findByTestId(tree.root, "cc-mobile-live-pane-office").props.accessibilityState?.selected,
      ).toBe(true);
      expect(findByTestId(tree.root, "office-fallback-list")).toBeDefined();
      expect(findAllByTestId(tree.root, "office-iso-stage")).toHaveLength(0);

      // Update params to viewMode="indicator" without livePane -> switches back out of office cleanly
      await act(async () => {
        tree.update(
          <BotGraphScreen
            theme={DARK_THEME}
            host={{ id: "mac-studio-01", label: "m4" } as never}
            layout={{ compact: true, platform: "web", width: 390, height: 844 } as never}
            params={{ hostId: "mac-studio-01", viewMode: "indicator" }}
            navigation={{ openAgent: vi.fn(), openWorkspace: vi.fn() } as never}
          />,
        );
        await flush();
      });
      expect(
        findByTestId(tree.root, "cc-mobile-live-pane-indicator").props.accessibilityState?.selected,
      ).toBe(true);
      await act(async () => tree.unmount());
    } finally {
      reg.dispose();
    }
  });
});
