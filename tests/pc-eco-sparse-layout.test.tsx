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
import { CommandCenterEcoSvgLayer } from "../client/web.js";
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

    // Dangling edge capsule must NOT render; rendered set contains only valid edges
    const uniqueRenderedCaps = Array.from(
      new Set(
        findAllByTestIdPrefix(tree.root, "bot-live-edge-cap-").map((n) =>
          String(n.props?.testID ?? ""),
        ),
      ),
    ).sort();
    expect(uniqueRenderedCaps.some((id) => id.includes("nonexistent-ghost"))).toBe(false);
    expect(uniqueRenderedCaps).toEqual([
      "bot-live-edge-cap-bot:acme-cto->bot:acme-coo:h",
      "bot-live-edge-cap-bot:acme-cto->ws:ws-sparse-01:a",
    ]);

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

  it("prevents project-mode bot-vs-cluster overlap across 5-bot, 6-bot, 1/2-project 3ws, normal, and dense layouts", () => {
    const palette = buildCommandCenterPalette(true);
    const assertNoBotClusterOverlap = (
      label: string,
      layout: ReturnType<typeof computeEcosystemGalaxyLayout>,
      show30dOverlay: boolean,
    ) => {
      for (const b of layout.bots) {
        const isUpper = b.cy < layout.orbitCenterY - 12;
        const hasSched = (b.bot.upcomingSchedules?.length ?? 0) > 0;
        let topPad = 12;
        if (isUpper) {
          topPad = hasSched ? 56 : 32;
        } else if (hasSched) {
          topPad = 32;
        }
        if (isUpper && show30dOverlay) topPad += 24;
        let bottomPad = isUpper ? 40 : 66;
        if (!isUpper && show30dOverlay) bottomPad += 24;
        const bb = {
          left: b.cx - 82,
          right: b.cx + 82,
          top: b.cy - b.r - topPad,
          bottom: b.cy + b.r + bottomPad,
        };
        for (const c of layout.clusters) {
          const cb = {
            left: Math.min(c.cx - c.rx, c.cx - 128),
            right: Math.max(c.cx + c.rx, c.cx + 128),
            top: c.cy - c.ry - 16,
            bottom: c.cy + c.ry + 6,
          };
          const xGap = Math.max(bb.left - cb.right, cb.left - bb.right);
          const yGap = Math.max(bb.top - cb.bottom, cb.top - bb.bottom);
          expect(
            Math.max(xGap, yGap),
            `${label} bot ${b.shortLabel} vs cluster ${c.label}`,
          ).toBeGreaterThanOrEqual(12);
        }
      }
      for (const c of layout.clusters) {
        expect(c.cx - c.rx, `${label} ${c.label} left`).toBeGreaterThanOrEqual(0);
        expect(c.cx + c.rx, `${label} ${c.label} right`).toBeLessThanOrEqual(layout.width);
        expect(c.cy - c.ry - 16, `${label} ${c.label} top`).toBeGreaterThanOrEqual(0);
        expect(c.cy + c.ry, `${label} ${c.label} bottom`).toBeLessThanOrEqual(layout.height);
      }
    };

    (["normal", "dense"] as const).forEach((scale) => {
      const topo = buildShowcaseBotTopology("mac-studio-01", { graphScale: scale, mode: "live" });
      const visibleWs = filterLiveWorkspaces(topo.workspaceGroups).visible;
      const grouped = buildCommandCenterGroups({
        topology: topo,
        visibleBots: topo.bots,
        visibleWorkspaces: visibleWs,
        groupBy: "project",
      });
      [false, true].forEach((show30d) => {
        const lay = computeEcosystemGalaxyLayout({
          topology: topo,
          visibleBots: topo.bots,
          groups: grouped.groups,
          show30dOverlay: show30d,
          palette,
          width: 1260,
          height: 780,
        });
        assertNoBotClusterOverlap(`${scale}-5bot-30d:${show30d}`, lay, show30d);
      });

      // 6-bot case (append one active bot)
      const sixthBot = {
        ...topo.bots[0]!,
        nodeKey: "bot:acme-qa",
        botId: "acme-qa",
        shortName: "QA",
        hidden: false,
      };
      const lay6 = computeEcosystemGalaxyLayout({
        topology: { ...topo, bots: [...topo.bots, sixthBot] },
        visibleBots: [...topo.bots, sixthBot],
        groups: grouped.groups,
        show30dOverlay: false,
        palette,
        width: 1260,
        height: 780,
      });
      assertNoBotClusterOverlap(`${scale}-6bot`, lay6, false);
    });

    // 1-project 3ws and 2-project 3ws cases
    const denseTopo = buildShowcaseBotTopology("mac-studio-01", {
      graphScale: "dense",
      mode: "live",
    });
    const denseWs = filterLiveWorkspaces(denseTopo.workspaceGroups).visible;
    const denseGrouped = buildCommandCenterGroups({
      topology: denseTopo,
      visibleBots: denseTopo.bots,
      visibleWorkspaces: denseWs,
      groupBy: "project",
    });
    const threeWsGroups = denseGrouped.groups.filter((g) => g.workspaceCount >= 3);
    expect(threeWsGroups.length).toBeGreaterThanOrEqual(2);
    [threeWsGroups.slice(0, 1), threeWsGroups.slice(0, 2)].forEach((subset, idx) => {
      const lay = computeEcosystemGalaxyLayout({
        topology: denseTopo,
        visibleBots: denseTopo.bots.slice(0, 4),
        groups: subset,
        show30dOverlay: false,
        palette,
        width: 1260,
        height: 780,
      });
      assertNoBotClusterOverlap(`${idx + 1}proj-3ws`, lay, false);
    });
  });

  it("guards computeEcoFitScale against 0, negative, NaN, and Infinity inputs", () => {
    const base = { platformOs: "web" as const, groupBy: "project" as const };
    const cases = [
      { ...base, containerWidth: 0, canvasWidth: 0, canvasHeight: 0, maxScale: 0 },
      { ...base, containerWidth: -100, canvasWidth: -10, canvasHeight: -10, maxScale: -2 },
      { ...base, containerWidth: Number.NaN, canvasWidth: Number.NaN, canvasHeight: Number.NaN },
      {
        ...base,
        containerWidth: Number.POSITIVE_INFINITY,
        availableHeight: Number.POSITIVE_INFINITY,
        canvasWidth: Number.POSITIVE_INFINITY,
        canvasHeight: Number.POSITIVE_INFINITY,
        contentWidth: Number.NaN,
        contentHeight: Number.POSITIVE_INFINITY,
        maxScale: Number.POSITIVE_INFINITY,
      },
    ];
    for (const input of cases) {
      const scale = computeEcoFitScale(input);
      expect(Number.isFinite(scale)).toBe(true);
      expect(scale).toBeGreaterThan(0);
    }
  });

  it("keys SMIL animateMotion flow dots by edge path so group switches rebuild animations", () => {
    const el1 = CommandCenterEcoSvgLayer({
      width: 400,
      height: 300,
      orbitCenterX: 200,
      orbitCenterY: 150,
      orbitRadius: 100,
      orbitStroke: "#fff",
      accentColor: "#00f",
      clusters: [],
      rings: [],
      satellites: [],
      motionEnabled: true,
      isDark: true,
      edges: [
        {
          edgeKey: "e1",
          d: "M 0 0 Q 10 10 20 20",
          stroke: "#0f0",
          strokeWidth: 2,
          opacity: 0.9,
          animated: true,
          pulseDurationSec: 2,
        },
      ],
    });
    const el2 = CommandCenterEcoSvgLayer({
      width: 400,
      height: 300,
      orbitCenterX: 200,
      orbitCenterY: 150,
      orbitRadius: 100,
      orbitStroke: "#fff",
      accentColor: "#00f",
      clusters: [],
      rings: [],
      satellites: [],
      motionEnabled: true,
      isDark: true,
      edges: [
        {
          edgeKey: "e1",
          d: "M 0 0 Q 50 10 120 40",
          stroke: "#0f0",
          strokeWidth: 2,
          opacity: 0.9,
          animated: true,
          pulseDurationSec: 2,
        },
      ],
    });

    const findFlowKey = (node: React.ReactElement | null): string | null => {
      const children = React.Children.toArray(
        (node?.props as { children?: React.ReactNode } | undefined)?.children,
      );
      for (const ch of children) {
        if (
          React.isValidElement(ch) &&
          (ch.props as Record<string, unknown>)["data-testid"] === "cc-eco-flow-dot"
        ) {
          return String(ch.key ?? "");
        }
      }
      return null;
    };
    const k1 = findFlowKey(el1);
    const k2 = findFlowKey(el2);
    expect(k1).toBeTruthy();
    expect(k2).toBeTruthy();
    expect(k1).not.toBe(k2);
  });

  it("keeps dense project-mode edge count capsules clear of all bot upper and lower pills (>= 4px)", () => {
    const palette = buildCommandCenterPalette(true);
    const denseTopo = buildShowcaseBotTopology("mac-studio-01", {
      graphScale: "dense",
      mode: "live",
    });
    const denseWs = filterLiveWorkspaces(denseTopo.workspaceGroups).visible;
    const denseGrouped = buildCommandCenterGroups({
      topology: denseTopo,
      visibleBots: denseTopo.bots,
      visibleWorkspaces: denseWs,
      groupBy: "project",
    });
    [false, true].forEach((show30d) => {
      const lay = computeEcosystemGalaxyLayout({
        topology: denseTopo,
        visibleBots: denseTopo.bots,
        groups: denseGrouped.groups,
        show30dOverlay: show30d,
        palette,
        width: 1260,
        height: 780,
      });
      const capEdges = lay.edges.filter((e) => e.sourceEdges.length > 0 && e.d.trim().length > 0);
      expect(capEdges.length).toBeGreaterThan(0);

      for (const edge of capEdges) {
        const capBox = {
          left: edge.midX - 11,
          right: edge.midX + 11,
          top: edge.midY - 9,
          bottom: edge.midY + 9,
        };
        for (const bn of lay.bots) {
          const isUpper = bn.cy < lay.orbitCenterY - 12;
          const hasSched = (bn.bot.upcomingSchedules?.length ?? 0) > 0;
          let topPad = 12;
          if (isUpper) {
            topPad = hasSched ? 58 : 34;
          } else if (hasSched) {
            topPad = 34;
          }
          if (isUpper && show30d) topPad += 24;
          let bottomPad = isUpper ? 42 : 68;
          if (!isUpper && show30d) bottomPad += 24;
          const botBox = {
            left: bn.cx - 82,
            right: bn.cx + 82,
            top: bn.cy - bn.r - topPad,
            bottom: bn.cy + bn.r + bottomPad,
          };
          const xGap = Math.max(capBox.left - botBox.right, botBox.left - capBox.right);
          const yGap = Math.max(capBox.top - botBox.bottom, botBox.top - capBox.bottom);
          expect(
            Math.max(xGap, yGap),
            `dense 30d:${show30d} edge ${edge.edgeKey} vs bot ${bn.shortLabel}`,
          ).toBeGreaterThanOrEqual(4);
        }
      }
    });
  });

  it("anchors every rendered edge capsule within 16px of its own SVG quadratic curve across sparse/normal/dense", () => {
    const palette = buildCommandCenterPalette(true);
    const distanceToQuadratic = (px: number, py: number, d: string): number => {
      const m =
        /^M\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+Q\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)$/.exec(
          d.trim(),
        );
      if (!m) return Number.POSITIVE_INFINITY;
      const [sx, sy, cx, cy, ex, ey] = m.slice(1).map(Number) as [
        number,
        number,
        number,
        number,
        number,
        number,
      ];
      let minDist = Number.POSITIVE_INFINITY;
      const steps = 80;
      for (let i = 0; i <= steps; i += 1) {
        const t = i / steps;
        const u = 1 - t;
        const qx = u * u * sx + 2 * u * t * cx + t * t * ex;
        const qy = u * u * sy + 2 * u * t * cy + t * t * ey;
        const dist = Math.hypot(px - qx, py - qy);
        if (dist < minDist) minDist = dist;
      }
      return minDist;
    };

    (["sparse", "normal", "dense"] as const).forEach((scale) => {
      const topo = buildShowcaseBotTopology("mac-studio-01", {
        graphScale: scale,
        mode: "live",
        includeHistory30d: true,
      });
      const activeBots = scale === "sparse" ? topo.bots.slice(0, 4) : topo.bots;
      const visibleWs = filterLiveWorkspaces(topo.workspaceGroups).visible;
      (["status", "project"] as const).forEach((groupBy) => {
        const grouped = buildCommandCenterGroups({
          topology: topo,
          visibleBots: activeBots,
          visibleWorkspaces: visibleWs,
          groupBy,
        });
        [false, true].forEach((show30d) => {
          const lay = computeEcosystemGalaxyLayout({
            topology: topo,
            visibleBots: activeBots,
            groups: grouped.groups,
            show30dOverlay: show30d,
            palette,
            width: 1260,
            height: groupBy === "project" ? 780 : 784,
          });
          const capEdges = lay.edges.filter(
            (e) => e.sourceEdges.length > 0 && e.d.trim().length > 0,
          );
          capEdges.forEach((e) => {
            const dist = distanceToQuadratic(e.midX, e.midY, e.d);
            expect(
              dist,
              `${scale} ${groupBy} 30d:${show30d} edge ${e.edgeKey} detached (${dist.toFixed(1)}px)`,
            ).toBeLessThanOrEqual(16);
          });
          for (let i = 0; i < capEdges.length; i += 1) {
            for (let j = i + 1; j < capEdges.length; j += 1) {
              const a = capEdges[i]!;
              const b = capEdges[j]!;
              const centerDist = Math.hypot(a.midX - b.midX, a.midY - b.midY);
              expect(
                centerDist,
                `${scale} ${groupBy} 30d:${show30d} cap ${a.edgeKey} vs ${b.edgeKey} (${centerDist.toFixed(1)}px)`,
              ).toBeGreaterThanOrEqual(20);
            }
          }
        });
      });
    });
  });
});
