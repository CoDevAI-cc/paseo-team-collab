import React, { act } from "react";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import zhCN from "../client/locales/zh-CN.json";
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

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("PR-M1 mobile P0 topbar fixes", () => {
  afterEach(() => {
    vi.clearAllMocks();
    localeBox.current = "en";
    resetTeamCollabHostRegistry();
    getSharedNavHistory().clear();
    restorePlatformAndWindow(SNAPSHOT);
  });

  it("hides duplicate back button and row-1 browser link on compact native topbar, compacts truncated pill to numeric badge, and moves browser link into menu drawer", async () => {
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
            params={{ hostId: "mac-studio-01", livePane: "indicator" }}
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

      // Native compact indicator view renders grouped native list directly (no complex SVG canvas)
      expect(findByTestId(tree.root, "cc-indicator-list-view")).toBeDefined();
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
