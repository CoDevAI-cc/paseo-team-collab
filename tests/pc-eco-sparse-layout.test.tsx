import React, { act } from "react";
import { StyleSheet } from "react-native";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import zhCN from "../client/locales/zh-CN.json";
import {
  BotCommandCenterEcoView,
  computeEcoFitScale,
  ECO_DESKTOP_MAX_UPSCALE,
} from "../client/bot-command-center-eco-view.js";
import {
  buildCommandCenterGroups,
  computeEcosystemGalaxyLayout,
} from "../client/bot-command-center-model.js";
import { buildCommandCenterPalette } from "../client/bot-command-center-theme.js";
import { filterLiveWorkspaces } from "../client/bot-graph-live-model.js";
import { buildShowcaseBotTopology } from "../preview/showcase.js";
import { setPlatformOs } from "./helpers/rnw-test-utils.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
  openExternalUrl: async () => {},
  useHosts: () => [{ serverId: "mac-studio-01", label: "Acme Studio", status: "online" }],
  useSettings: () => ({ status: "ready", values: {}, revision: "1" }),
  useTranslation: () => ({
    locale: "zh-CN",
    t: (key: string, params?: Record<string, string | number>) =>
      lookupLocale(zhCN as Record<string, unknown>, key, params),
  }),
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
  const matches = root.findAll((node) => node.props?.testID === testID);
  if (matches.length === 0) {
    throw new Error(`Missing testID: ${testID}`);
  }
  return matches[0]!;
}

function findAllByTestIdPrefix(root: ReactTestInstance, prefix: string): ReactTestInstance[] {
  return root.findAll((node) => String(node.props?.testID ?? "").startsWith(prefix));
}

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
  }
}

describe("PC Ecosystem sparse layout & collision guards", () => {
  beforeEach(() => {
    setPlatformOs("web");
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("exposes sparse, normal, and dense showcase fixtures with expected counts", () => {
    const sparse = buildShowcaseBotTopology("mac-studio-01", {
      graphScale: "sparse",
      mode: "live",
      includeHistory30d: true,
    });
    const normal = buildShowcaseBotTopology("mac-studio-01", {
      graphScale: "normal",
      mode: "live",
    });
    const dense = buildShowcaseBotTopology("mac-studio-01", {
      graphScale: "dense",
      mode: "live",
    });

    expect(sparse.workspaceGroups.filter((w) => w.activeAgents.length > 0)).toHaveLength(1);
    expect(sparse.bots.filter((b) => b.hidden !== true)).toHaveLength(5);
    expect(sparse.workspaceGroups[0]!.branch).toBe("fix/mobile-p0-topbar-and-eco");
    expect(sparse.edges.some((e) => e.layer === "history_30d" && e.count === 10)).toBe(true);

    expect(normal.workspaceGroups.filter((w) => w.activeAgents.length > 0)).toHaveLength(6);
    expect(dense.workspaceGroups.filter((w) => w.activeAgents.length > 0)).toHaveLength(14);
  });

  it("keeps 4-bot inner orbit clear of owner orb and pairwise bot boxes in both status and project modes", () => {
    const topo = buildShowcaseBotTopology("mac-studio-01", {
      graphScale: "sparse",
      mode: "live",
      includeHistory30d: true,
    });
    const activeBots = topo.bots.slice(0, 4);
    const palette = buildCommandCenterPalette(true);
    const visibleWs = filterLiveWorkspaces(topo.workspaceGroups).visible;

    (["status", "project"] as const).forEach((groupBy) => {
      const grouped = buildCommandCenterGroups({
        topology: topo,
        visibleBots: activeBots,
        visibleWorkspaces: visibleWs,
        groupBy,
      });
      const layout = computeEcosystemGalaxyLayout({
        topology: topo,
        visibleBots: activeBots,
        groups: grouped.groups,
        show30dOverlay: true,
        palette,
        width: 1260,
        height: groupBy === "project" ? 780 : 784,
      });

      expect(layout.orbitRadius, groupBy).toBeGreaterThanOrEqual(158);
      expect(layout.owner).not.toBeNull();
      const owner = layout.owner!;

      // Every bot's visual box (orb + schedule/out above + caption below) stays strictly outside owner orb
      for (const b of layout.bots) {
        const isUpper = b.cy < layout.orbitCenterY - 12;
        const box = {
          left: b.cx - 78,
          right: b.cx + 78,
          top: b.cy - b.r - (isUpper ? 52 : 29),
          bottom: b.cy + b.r + (isUpper ? 36 : 58),
        };
        const xGap = Math.max(box.left - (owner.cx + owner.r), owner.cx - owner.r - box.right);
        const yGap = Math.max(box.top - (owner.cy + owner.r), owner.cy - owner.r - box.bottom);
        expect(Math.max(xGap, yGap), `${groupBy} ${b.shortLabel} vs owner`).toBeGreaterThanOrEqual(
          8,
        );
      }

      // Pairwise bot separation >= 8px
      for (let i = 0; i < layout.bots.length; i += 1) {
        for (let j = i + 1; j < layout.bots.length; j += 1) {
          const a = layout.bots[i]!;
          const b = layout.bots[j]!;
          const aUpper = a.cy < layout.orbitCenterY - 12;
          const bUpper = b.cy < layout.orbitCenterY - 12;
          const ba = {
            left: a.cx - 78,
            right: a.cx + 78,
            top: a.cy - a.r - (aUpper ? 52 : 29),
            bottom: a.cy + a.r + (aUpper ? 36 : 58),
          };
          const bb = {
            left: b.cx - 78,
            right: b.cx + 78,
            top: b.cy - b.r - (bUpper ? 52 : 29),
            bottom: b.cy + b.r + (bUpper ? 36 : 58),
          };
          const xGap = Math.max(ba.left - bb.right, bb.left - ba.right);
          const yGap = Math.max(ba.top - bb.bottom, bb.top - ba.bottom);
          expect(
            Math.max(xGap, yGap),
            `${groupBy} ${a.shortLabel} vs ${b.shortLabel}`,
          ).toBeGreaterThanOrEqual(8);
        }
      }
    });
  });

  it("adapts status cluster rx across sparse (1 ws), normal (6 ws), and dense (14 ws)", () => {
    const palette = buildCommandCenterPalette(true);
    const run = (scale: "sparse" | "normal" | "dense") => {
      const topo = buildShowcaseBotTopology("mac-studio-01", { graphScale: scale, mode: "live" });
      const activeBots = scale === "sparse" ? topo.bots.slice(0, 4) : topo.bots;
      const visibleWs = filterLiveWorkspaces(topo.workspaceGroups).visible;
      const grouped = buildCommandCenterGroups({
        topology: topo,
        visibleBots: activeBots,
        visibleWorkspaces: visibleWs,
        groupBy: "status",
      });
      return computeEcosystemGalaxyLayout({
        topology: topo,
        visibleBots: activeBots,
        groups: grouped.groups,
        show30dOverlay: false,
        palette,
        width: 1260,
        height: 784,
      });
    };

    const sparseLayout = run("sparse");
    const normalLayout = run("normal");
    const denseLayout = run("dense");

    expect(sparseLayout.clusters).toHaveLength(1);
    const sparseCluster = sparseLayout.clusters[0]!;
    expect(sparseCluster.rx).toBeLessThanOrEqual(145);
    expect(sparseCluster.rx).toBeGreaterThanOrEqual(110);
    // Vertically aligned with command orbit center
    expect(Math.abs(sparseCluster.cy - sparseLayout.orbitCenterY)).toBeLessThanOrEqual(16);

    const normalMaxRx = Math.max(...normalLayout.clusters.map((c) => c.rx));
    const denseMaxRx = Math.max(...denseLayout.clusters.map((c) => c.rx));
    expect(normalMaxRx).toBeGreaterThan(sparseCluster.rx);
    expect(denseMaxRx).toBeGreaterThanOrEqual(normalMaxRx);
    expect(denseMaxRx).toBeLessThanOrEqual(400);
  });

  it("frames sparse project view with gentle upscale (<= 1.24) and keeps dense view <= 1 without clipping", () => {
    const palette = buildCommandCenterPalette(true);

    const sparseTopo = buildShowcaseBotTopology("mac-studio-01", {
      graphScale: "sparse",
      mode: "live",
    });
    const sparseGrouped = buildCommandCenterGroups({
      topology: sparseTopo,
      visibleBots: sparseTopo.bots.slice(0, 4),
      visibleWorkspaces: filterLiveWorkspaces(sparseTopo.workspaceGroups).visible,
      groupBy: "project",
    });
    const sparseLayout = computeEcosystemGalaxyLayout({
      topology: sparseTopo,
      visibleBots: sparseTopo.bots.slice(0, 4),
      groups: sparseGrouped.groups,
      show30dOverlay: false,
      palette,
      width: 1260,
      height: 780,
    });

    const sparseScale = computeEcoFitScale({
      platformOs: "web",
      containerWidth: 1000,
      availableHeight: 680,
      canvasWidth: sparseLayout.width,
      canvasHeight: sparseLayout.height,
      groupBy: "project",
      contentWidth: sparseLayout.contentBounds.width,
      contentHeight: sparseLayout.contentBounds.height,
      maxScale: ECO_DESKTOP_MAX_UPSCALE,
    });
    expect(sparseScale).toBeGreaterThan(1);
    expect(sparseScale).toBeLessThanOrEqual(ECO_DESKTOP_MAX_UPSCALE);

    const denseTopo = buildShowcaseBotTopology("mac-studio-01", {
      graphScale: "dense",
      mode: "live",
    });
    const denseGrouped = buildCommandCenterGroups({
      topology: denseTopo,
      visibleBots: denseTopo.bots,
      visibleWorkspaces: filterLiveWorkspaces(denseTopo.workspaceGroups).visible,
      groupBy: "project",
    });
    const denseLayout = computeEcosystemGalaxyLayout({
      topology: denseTopo,
      visibleBots: denseTopo.bots,
      groups: denseGrouped.groups,
      show30dOverlay: false,
      palette,
      width: 1260,
      height: 780,
    });
    const denseScale = computeEcoFitScale({
      platformOs: "web",
      containerWidth: 1000,
      availableHeight: 680,
      canvasWidth: denseLayout.width,
      canvasHeight: denseLayout.height,
      groupBy: "project",
      maxScale: 1,
    });
    expect(denseScale).toBeLessThanOrEqual(1);
    expect(Math.round(denseLayout.width * denseScale)).toBeLessThanOrEqual(994);
  });

  it("renders upper-half schedule/out pills separated, generous branch label, visible 30d edge, and drops dangling edge caps", async () => {
    const topo = buildShowcaseBotTopology("mac-studio-01", {
      graphScale: "sparse",
      mode: "live",
      includeHistory30d: true,
    });
    const danglingEdge = {
      edgeKey: "eh:dangling-ghost",
      kind: "bot_bot_history_30d" as const,
      layer: "history_30d" as const,
      fromNodeKey: "bot:acme-cto",
      toNodeKey: "bot:nonexistent-ghost",
      count: 99,
      dedupedTaskCount: 99,
      dedupedCount: 99,
      severity: "normal" as const,
      rootTaskIds: [],
      items: [],
    };
    const activeBots = topo.bots.slice(0, 4);
    const visibleWs = filterLiveWorkspaces(topo.workspaceGroups).visible;
    const grouped = buildCommandCenterGroups({
      topology: topo,
      visibleBots: activeBots,
      visibleWorkspaces: visibleWs,
      groupBy: "project",
    });
    const palette = buildCommandCenterPalette(true);

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotCommandCenterEcoView
          topology={{ ...topo, edges: [...topo.edges, danglingEdge] }}
          visibleBots={activeBots}
          groups={grouped.groups}
          groupBy="project"
          show30dOverlay
          motionEnabled={false}
          selectedKey={null}
          containerWidth={1020}
          availableHeight={680}
          palette={palette}
          theme={DARK_THEME}
          onSelect={() => {}}
          onOpenBotSchedules={() => {}}
          onOpenBotBlockedTasks={() => {}}
        />,
      );
      await flush();
    });

    // Dangling edge capsule must NOT render
    expect(findAllByTestIdPrefix(tree.root, "bot-live-edge-cap-eh:dangling-ghost")).toHaveLength(0);

    // Real 30d CTO -> COO edge capsule renders with count 10
    const realCap = findByTestId(tree.root, "bot-live-edge-cap-bot:acme-cto->bot:acme-coo:h");
    expect(realCap).toBeDefined();

    // Long branch name stays intact without premature truncation
    const wsLabel = findByTestId(tree.root, "cc-eco-ws-label-ws-sparse-01");
    expect(wsLabel.props.children).toBe("fix/mobile-p0-topbar-and-eco");

    // OPS (upper-half bot in 4-bot layout) stacks outLabel cleanly above schedule pill
    const opsSchedWrap = findByTestId(tree.root, "bot-schedule-wrap-acme-ops");
    const opsOutTopWrap = findByTestId(tree.root, "bot-out-top-wrap-acme-ops");
    const schedTop = (StyleSheet.flatten(opsSchedWrap.props.style) as { top?: number }).top!;
    const outTop = (StyleSheet.flatten(opsOutTopWrap.props.style) as { top?: number }).top!;
    expect(schedTop).toBe(-29);
    expect(outTop).toBeLessThanOrEqual(-50);

    // Inner decorative ring stays outside owner orb radius
    const svgLayer = tree.root.find((n) => n.props?.["data-testid"] === "cc-eco-svg-layer");
    expect(svgLayer).toBeDefined();
    const circles = svgLayer.findAll((n) => n.type === "circle");
    const innerRing = circles.find((c) => c.props.opacity === 0.55);
    expect(innerRing).toBeDefined();
    expect(innerRing!.props.r).toBeGreaterThanOrEqual(42 + 18);

    // 30d history dashed line uses readable opacity (>= 0.68)
    const paths = svgLayer.findAll((n) => n.type === "path" && n.props.strokeDasharray === "4 4");
    expect(paths.length).toBeGreaterThanOrEqual(1);
    expect(paths[0]!.props.opacity).toBeGreaterThanOrEqual(0.68);
  });
});
