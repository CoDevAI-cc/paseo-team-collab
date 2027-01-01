import React, { act } from "react";
import { StyleSheet } from "react-native";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import zhCN from "../client/locales/zh-CN.json";
import type { BotGraphTopologyPayload } from "../shared/contracts.js";
import { BotGraphDetailDrawer } from "../client/bot-graph-detail-drawer.js";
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
const scrollToSpy = vi.hoisted(() => vi.fn());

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
    { scrollTo: typeof scrollToSpy },
    Record<string, unknown> & { children?: React.ReactNode }
  >(({ children, ...rest }, ref) => {
    ReactMod.useImperativeHandle(ref, () => ({ scrollTo: scrollToSpy }), []);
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
      if (cur.trim()) out.push(cur);
      return;
    }
    if (!cur || !cur.children) return;
    cur.children.forEach((child) => walk(child as ReactTestInstance | string));
  };
  walk(node);
  return out;
}

async function flush() {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("PR-A collab graph bleed fix, copy alignment, trigger summary & showcase scale", () => {
  const snap = capturePlatformAndWindow();

  afterEach(() => {
    localeBox.current = "zh-CN";
    scrollToSpy.mockClear();
    resetTeamCollabHostRegistry();
    restorePlatformAndWindow(snap);
  });

  it("verifies sanitized cc_v3 showcase scale: >=96 threads (5 pending), 13 edges, 29 triggers, 2 ws / 2 running agents, droppedCounts=4120", () => {
    const topo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const threads = topo.threads ?? [];
    expect(threads.length).toBeGreaterThanOrEqual(96);
    expect(threads.filter((thr) => thr.needsReply).length).toBe(5);
    expect(topo.edges.length).toBe(13);
    expect(topo.triggers.length).toBe(29);
    expect(
      topo.triggers.some((tr) => tr.status === "warning" || tr.lastRunStatus === "failed"),
    ).toBe(true);
    expect(topo.triggerRunSummary?.failed).toBeGreaterThan(0);

    const opsWorkspaces = topo.workspaceGroups.filter((wg) => wg.ownerId === "bot:acme-ops");
    expect(opsWorkspaces.length).toBe(2);
    const totalRunningAgents = topo.workspaceGroups.reduce(
      (sum, wg) => sum + wg.activeAgents.filter((ag) => ag.runtimeStatus === "running").length,
      0,
    );
    expect(totalRunningAgents).toBe(2);

    const dropped = topo.droppedCounts!;
    const nonZeroCategories = Object.values(dropped).filter((v) => typeof v === "number" && v > 0);
    expect(nonZeroCategories).toHaveLength(3);
    const droppedSum =
      dropped.tasks +
      dropped.dispatches +
      dropped.delegations +
      dropped.triggerRuns +
      dropped.taskEvents;
    expect(droppedSum).toBe(4120);
  });

  it("resets drawer ScrollView offset on selection switch, guards clipping styles, and renders muted unarchived thread badge + orange dot", async () => {
    setPlatformOs("web");
    localeBox.current = "zh-CN";
    const topo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const opsBot = topo.bots.find((b) => b.botId === "acme-ops")!;
    const ctoBot = topo.bots.find((b) => b.botId === "acme-cto")!;

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "bot", bot: opsBot }}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          topology={topo}
          flow={null}
          wideDesktop
          theme={DARK_THEME}
          layout={{ compact: false, platform: "web" }}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });

    expect(scrollToSpy).toHaveBeenCalledWith({ y: 0, animated: false });

    const drawerStyle = StyleSheet.flatten(
      findByTestId(tree.root, "bot-graph-detail-drawer").props.style,
    ) as { minHeight?: number; overflow?: string };
    expect(drawerStyle.minHeight).toBe(0);
    expect(drawerStyle.overflow).toBe("hidden");

    const threadsSection = findByTestId(tree.root, "bot-graph-drawer-bot-threads");
    const threadsText = collectText(threadsSection).join(" ");
    expect(threadsText).toContain("未归档线程");
    expect(threadsText).not.toContain("活跃线程");
    expect(findByTestId(tree.root, "bot-graph-drawer-bot-threads-pending-dot")).toBeDefined();

    const countBadgeStyle = StyleSheet.flatten(
      findByTestId(tree.root, "bot-graph-drawer-bot-threads-count").props.style,
    ) as { backgroundColor?: string };
    expect(countBadgeStyle.backgroundColor).toBe(DARK_THEME.colors.surface2);

    scrollToSpy.mockClear();
    await act(async () => {
      tree.update(
        <BotGraphDetailDrawer
          selection={{ kind: "bot", bot: ctoBot }}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          topology={topo}
          flow={null}
          wideDesktop
          theme={DARK_THEME}
          layout={{ compact: false, platform: "web" }}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });
    expect(scrollToSpy).toHaveBeenCalledWith({ y: 0, animated: false });

    // Mobile modal path preserves paddingTop clearance and overflow hidden
    await act(async () => {
      tree.update(
        <BotGraphDetailDrawer
          selection={{ kind: "bot", bot: opsBot }}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          topology={topo}
          flow={null}
          wideDesktop={false}
          theme={DARK_THEME}
          layout={{ compact: true, platform: "ios" }}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });
    const scrollNode = tree.root.find((n) => n.type === ("MockScrollView" as never));
    const contentStyle = StyleSheet.flatten(scrollNode.props.contentContainerStyle) as {
      paddingTop?: number;
    };
    expect(contentStyle.paddingTop).toBeGreaterThanOrEqual(16);

    await act(async () => tree.unmount());
  });

  it("renders merged topbar status pill, 30d omitted 4120 popover with live-safe note, 30d history legend, and triggerRunSummary breakdown", async () => {
    setPlatformOs("web");
    localeBox.current = "zh-CN";
    const topo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const reg = registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async () => topo,
    });

    try {
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={DARK_THEME}
            host={{ id: "mac-studio-01", label: "Acme Studio" } as never}
            layout={{ compact: false, platform: "web" }}
            params={{ hostId: "mac-studio-01", actorMemberId: "acme-owner" }}
          />,
        );
        await flush();
      });

      const mergedPill = findByTestId(tree.root, "bot-graph-running-summary");
      const mergedText = collectText(mergedPill).join(" ");
      expect(mergedText).toContain("助手运行 2");
      expect(mergedText).toContain("等确认 5");
      expect(mergedText).toContain("代理 2/30");
      expect(mergedPill.props.accessibilityHint).toContain("30");

      const truncPill = findByTestId(tree.root, "bot-graph-truncated-pill");
      expect(collectText(truncPill).join("")).toBe("近 30 天省略 4120 条");
      await act(async () => {
        truncPill.props.onPress();
        await flush();
      });
      const safeNote = findByTestId(tree.root, "bot-graph-truncated-safe-note");
      expect(collectText(safeNote).join("")).toBe("不影响实时运行态与连线");

      // 30d history toggle + micro legend
      expect(collectText(findByTestId(tree.root, "bot-live-overlay-30d-toggle")).join("")).toBe(
        "30 天历史",
      );
      const layerLegend = findByTestId(tree.root, "bot-live-layer-legend");
      expect(layerLegend.props.accessibilityLabel).toBe("实线 实时 · 虚线 历史");

      // OPS node displays 2 工作区 · 2 代理运行
      expect(collectText(findByTestId(tree.root, "bot-badge-out-acme-ops")).join("")).toBe(
        "2 工作区 · 2 代理运行",
      );

      // Duplicate footer idle button removed
      expect(
        tree.root.findAll((n) => n.props?.testID === "bot-live-footer-idle-bots"),
      ).toHaveLength(0);

      // Trigger footer renders 定时 29 · 异常 13 and expands to distinguish failed vs fallback
      expect(collectText(findByTestId(tree.root, "bot-live-footer-triggers")).join("")).toBe(
        "定时 29",
      );
      const anomalyBtn = findByTestId(tree.root, "bot-live-footer-trigger-anomalies");
      expect(collectText(anomalyBtn).join("")).toBe("异常 13");
      await act(async () => {
        anomalyBtn.props.onPress();
        await flush();
      });
      const detail = findByTestId(tree.root, "bot-live-trigger-summary-detail");
      const detailText = collectText(detail).join(" ");
      expect(detailText).toContain("触发失败 9");
      expect(detailText).toContain("规则触发回退 4");
      expect(detailText).toContain("rate_limit_backoff ×3");

      await act(async () => tree.unmount());
    } finally {
      reg.dispose();
    }
  });

  it("hides trigger anomaly segment when failed=0 and fallbackCount=0", async () => {
    setPlatformOs("web");
    localeBox.current = "zh-CN";
    const base = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const cleanTopo: BotGraphTopologyPayload = {
      ...base,
      triggerRunSummary: {
        total: 40,
        succeeded: 40,
        failed: 0,
        unsettled: 0,
        fallbackCount: 0,
        topFallbackReasons: [],
      },
    };
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphLiveView
          topology={cleanTopo}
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
      tree.root.findAll((n) => n.props?.testID === "bot-live-footer-trigger-anomalies"),
    ).toHaveLength(0);
    await act(async () => tree.unmount());
  });
});
