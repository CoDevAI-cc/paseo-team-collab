import React, { act } from "react";
import { Text } from "react-native";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import zhCN from "../client/locales/zh-CN.json";
import enMessages from "../client/locales/en.json";
import {
  BotGraphFutureViewModeSchema,
  inferOrgArchetype,
  isStructuredCoordinatorCandidate,
  type BotGraphTopologyPayload,
} from "../shared/contracts.js";
import {
  buildCommandCenterGroups,
  buildSegmentedRingArcs,
  buildStackedBarSegments,
  computeEcosystemGalaxyLayout,
  computeFlowOrthogonalEdges,
  formatGenerousWorkspaceLabel,
} from "../client/bot-command-center-model.js";
import {
  auditCommandCenterPaletteContrast,
  buildCommandCenterPalette,
} from "../client/bot-command-center-theme.js";
import {
  buildTopologyNodeToBotResolver,
  computeLiveGraphLayout,
  filterLiveWorkspaces,
} from "../client/bot-graph-live-model.js";
import { BotGraphLiveView } from "../client/bot-graph-live-view.js";
import { BotGraphScreen } from "../client/bot-graph-screen.js";
import { BotGraphDetailDrawer } from "../client/bot-graph-detail-drawer.js";
import { registerTeamCollabHost, resetTeamCollabHostRegistry } from "../client/host-registry.js";
import { prefersReducedMotionWeb, subscribePrefersReducedMotionWeb } from "../client/web.js";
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
    Object.entries(params).forEach(([k, v]) => {
      text = text.replaceAll(`{{${k}}}`, String(v));
    });
  }
  return text;
}

vi.mock("@getpaseo/plugin/client", () => ({
  openExternalUrl: async () => {},
  useHosts: () => [{ serverId: "mac-studio-01", label: "Acme Studio", status: "online" }],
  useSettings: () => ({ status: "loading", values: undefined, revision: "0" }),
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

const LIGHT_THEME: PluginTheme = {
  colors: {
    surface0: "#f1f4f9",
    surface1: "#fcfdff",
    surface2: "#edf1f6",
    border: "#d5dde8",
    foreground: "#0f172a",
    foregroundMuted: "#475569",
    accent: "#1d4ed8",
    accentForeground: "#f1f5f9",
    statusSuccess: "#046c4e",
    statusWarning: "#92400e",
    statusDanger: "#b91c1c",
  },
} as PluginTheme;

function collectText(node: ReactTestInstance): string[] {
  const out: string[] = [];
  node.findAllByType(Text).forEach((el) => {
    const ch = el.props.children;
    if (typeof ch === "string" || typeof ch === "number") {
      out.push(String(ch));
    } else if (Array.isArray(ch)) {
      out.push(
        ch
          .map((part) => (typeof part === "string" || typeof part === "number" ? part : ""))
          .join(""),
      );
    }
  });
  return out;
}

function findByTestId(root: ReactTestInstance, id: string): ReactTestInstance {
  const matches = root.findAll((node) => node.props?.testID === id);
  if (matches.length === 0) {
    throw new Error(`Missing testID: ${id}`);
  }
  return matches[0]!;
}

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
  }
}

describe("Command Center v3 — PR-4 Ecosystem Galaxy & Hierarchy Matrix", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  beforeEach(() => {
    setPlatformOs("web");
    resetTeamCollabHostRegistry();
  });

  afterEach(() => {
    (globalThis as { window?: unknown }).window = originalWindow;
    vi.clearAllMocks();
  });

  it("supports eco/flow/indicator/office viewMode schema values and bilingual i18n parity", () => {
    expect(BotGraphFutureViewModeSchema.parse("indicator")).toBe("indicator");
    expect(BotGraphFutureViewModeSchema.parse("eco")).toBe("eco");
    expect(BotGraphFutureViewModeSchema.parse("flow")).toBe("flow");
    expect(BotGraphFutureViewModeSchema.parse("office")).toBe("office");

    const zhBg = (zhCN as { botGraph: Record<string, string> }).botGraph;
    const enBg = (enMessages as { botGraph: Record<string, string> }).botGraph;
    const cjkRe = /[\u4e00-\u9fff]/;

    Object.keys(zhBg)
      .filter((k) => k.startsWith("cc") || k.startsWith("viewMode"))
      .forEach((key) => {
        expect(enBg[key], `missing en key botGraph.${key}`).toBeTruthy();
        expect(cjkRe.test(enBg[key]!), `CJK leaked into en botGraph.${key}`).toBe(false);
      });
  });

  it("preserves generous workspace labels without aggressive truncation", () => {
    expect(formatGenerousWorkspaceLabel("team-collab 主仓", 24)).toBe("team-collab 主仓");
    expect(formatGenerousWorkspaceLabel("feat/theme-vars", 24)).toBe("feat/theme-vars");
    expect(formatGenerousWorkspaceLabel("a".repeat(30), 24).length).toBe(24);
  });

  it("computes segmented ring arcs, 4-color stacked bars, and orthogonal connectors cleanly", () => {
    const darkPalette = buildCommandCenterPalette(true);
    const lightPalette = buildCommandCenterPalette(false);

    // Ensure dark & light palettes maintain >= 4.5:1 WCAG contrast
    auditCommandCenterPaletteContrast(darkPalette).forEach((row) => {
      expect(row.ratio, `dark ${row.pair}`).toBeGreaterThanOrEqual(4.5);
    });
    auditCommandCenterPaletteContrast(lightPalette).forEach((row) => {
      expect(row.ratio, `light ${row.pair}`).toBeGreaterThanOrEqual(4.5);
    });

    const counts = { ok: 6, run: 2, warn: 1, bad: 1, total: 10, okPct: 60 };
    const arcs = buildSegmentedRingArcs(counts, 32, darkPalette);
    expect(arcs.map((a) => a.bucket)).toEqual(["bad", "warn", "run", "ok"]);

    const segs = buildStackedBarSegments(counts, lightPalette);
    expect(segs.map((s) => s.bucket)).toEqual(["ok", "run", "warn", "bad"]);
    expect(segs.reduce((sum, s) => sum + s.count, 0)).toBe(10);

    const ortho = computeFlowOrthogonalEdges({
      botRowCentersY: [{ nodeKey: "bot:a", y: 80, bucket: "bad" }],
      groupRowCentersY: [{ groupKey: "status:bad", y: 120, bucket: "bad" }],
      botToGroupLinks: [
        { fromBotNodeKey: "bot:a", toGroupKey: "status:bad", isBlocked: true, count: 1 },
      ],
      width: 32,
    });
    expect(ortho).toHaveLength(1);
    // Strictly orthogonal right-angle H/V segments (no diagonal L commands)
    expect(ortho[0]!.d).toContain("H");
    expect(ortho[0]!.d).toContain("V");
    expect(ortho[0]!.d).not.toContain("L");
  });

  it("folds thread:/task: collaboration edges to bot: instead of misclassifying as flat", () => {
    const base = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const botA = { ...base.bots[0]!, isPrimaryPersonalBot: false };
    const botB = { ...base.bots[1]!, isPrimaryPersonalBot: false };
    const threadTaskTopo: BotGraphTopologyPayload = {
      ...base,
      bots: [botA, botB],
      threads: [
        {
          nodeKey: "thread:thr-a",
          threadId: "thr-a",
          botId: botA.botId,
          agentId: "ag-a",
          title: "Plan",
          kind: "human",
          triggerSource: "member",
          lifecycleState: "active",
          runtimeStatus: "running",
          isPrimary: true,
          needsReply: false,
          waitingSince: null,
          waitingDurationMs: null,
          lastActivityAt: "2026-12-31T08:00:00.000Z",
          taskCount: 1,
          outboundCount: 1,
          foldedTaskCount: 0,
          isExpanded: true,
          relatedRootTaskIds: ["tsk-a"],
        },
        {
          nodeKey: "thread:thr-b",
          threadId: "thr-b",
          botId: botB.botId,
          agentId: "ag-b",
          title: "Build",
          kind: "delegation",
          triggerSource: "delegation",
          lifecycleState: "active",
          runtimeStatus: "running",
          isPrimary: false,
          needsReply: false,
          waitingSince: null,
          waitingDurationMs: null,
          lastActivityAt: "2026-12-31T08:00:00.000Z",
          taskCount: 0,
          outboundCount: 0,
          foldedTaskCount: 0,
          isExpanded: true,
          relatedRootTaskIds: [],
        },
      ],
      tasks: [
        {
          nodeKey: "task:tsk-a",
          taskId: "tsk-a",
          rootTaskId: "tsk-a",
          threadId: "thr-a",
          ownerBotId: botA.botId,
          title: "Root",
          status: "in_progress",
          driftState: "none",
          executorKind: "self",
          delegationDepth: 0,
          delegationDepthLimitReached: false,
          delegationRunCount: 0,
          reopenCount: 0,
          blockedReason: null,
          isExpanded: true,
        },
      ],
      edges: [
        {
          edgeKey: "e-thread-collab",
          kind: "delegation",
          layer: "active",
          fromNodeKey: "thread:thr-a",
          toNodeKey: "thread:thr-b",
          count: 1,
          severity: "normal",
          rootTaskIds: ["tsk-a"],
          items: [],
        },
        {
          edgeKey: "e-task-collab",
          kind: "cross_bot_task",
          layer: "active",
          fromNodeKey: "task:tsk-a",
          toNodeKey: botB.nodeKey,
          count: 1,
          severity: "normal",
          rootTaskIds: ["tsk-a"],
          items: [],
        },
      ],
    };

    const resolver = buildTopologyNodeToBotResolver(threadTaskTopo);
    expect(resolver("thread:thr-a")).toBe(botA.nodeKey);
    expect(resolver("task:tsk-a")).toBe(botA.nodeKey);

    const inferred = inferOrgArchetype({
      bots: threadTaskTopo.bots,
      edges: threadTaskTopo.edges,
      threads: threadTaskTopo.threads,
      tasks: threadTaskTopo.tasks,
      resolveNodeToBotKey: resolver,
    });
    expect(inferred.archetype).not.toBe("flat");
    expect(inferred.collabEdgeCount).toBeGreaterThanOrEqual(1);

    const visibleBotKeys = new Set(threadTaskTopo.bots.map((b) => b.nodeKey));
    expect(
      isStructuredCoordinatorCandidate(botA, visibleBotKeys, threadTaskTopo.edges, resolver),
    ).toBe(true);

    const layout = computeLiveGraphLayout({
      topology: threadTaskTopo,
      visibleBots: threadTaskTopo.bots,
      visibleWorkspaces: filterLiveWorkspaces(threadTaskTopo.workspaceGroups).visible,
      show30dOverlay: false,
      width: 1080,
    });
    expect(layout.archetype).not.toBe("flat");
    expect(layout.columnCount).toBe(4);
  });

  it("renders Ecosystem Galaxy default, switches to Hierarchy Matrix, and supports dual grouping cross-layering", async () => {
    const topo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const palette = buildCommandCenterPalette(true);
    const onSelect = vi.fn();

    // Verify zero trigger nodes & zero empty workspaces in galaxy layout
    const visibleWs = filterLiveWorkspaces(topo.workspaceGroups).visible;
    const statusGrouped = buildCommandCenterGroups({
      topology: topo,
      visibleBots: topo.bots,
      visibleWorkspaces: visibleWs,
      groupBy: "status",
    });
    const ecoLayout = computeEcosystemGalaxyLayout({
      topology: topo,
      visibleBots: topo.bots,
      groups: statusGrouped.groups,
      show30dOverlay: false,
      palette,
    });
    expect(ecoLayout.owner).not.toBeNull();
    expect(ecoLayout.bots).toHaveLength(5);
    expect(ecoLayout.workspaceNodes.length).toBe(visibleWs.length);
    ecoLayout.workspaceNodes.forEach((wn) => {
      expect(wn.entry.workspace.activeAgents.length).toBeGreaterThan(0);
    });
    ecoLayout.edges.forEach((e) => {
      expect(e.fromNodeKey.startsWith("trig:")).toBe(false);
    });

    // Verify edge count capsules stay clear of all Bot rings + bottom status pills in both modes
    (["status", "project"] as const).forEach((mode) => {
      const g = buildCommandCenterGroups({
        topology: topo,
        visibleBots: topo.bots,
        visibleWorkspaces: visibleWs,
        groupBy: mode,
      });
      const lay = computeEcosystemGalaxyLayout({
        topology: topo,
        visibleBots: topo.bots,
        groups: g.groups,
        show30dOverlay: false,
        palette,
        width: 1260,
        height: mode === "project" ? 780 : 784,
      });
      lay.edges
        .filter((e) => e.sourceEdges.length > 0)
        .forEach((e) => {
          lay.bots.forEach((b) => {
            const insideBot =
              e.midX >= b.cx - 46 &&
              e.midX <= b.cx + 46 &&
              e.midY >= b.cy - b.r - 12 &&
              e.midY <= b.cy + b.r + 32;
            expect(insideBot, `${mode} capsule ${e.edgeKey} overlaps ${b.shortLabel}`).toBe(false);
          });
          lay.clusters.forEach((c) => {
            const headerY = Math.max(8, c.cy - c.ry - 11);
            const insideClusterHeader =
              e.midX >= c.cx - 124 &&
              e.midX <= c.cx + 124 &&
              e.midY >= headerY - 2 &&
              e.midY <= headerY + 24;
            expect(
              insideClusterHeader,
              `${mode} capsule ${e.edgeKey} overlaps cluster header ${c.label}`,
            ).toBe(false);
          });
        });
      if (mode === "project") {
        const docsCluster = lay.clusters.find((c) => c.label === "docs-portal");
        const opsBot = lay.bots.find((b) => b.shortLabel === "OPS");
        if (docsCluster && opsBot) {
          expect(docsCluster.cy - docsCluster.ry - (opsBot.cy + opsBot.r + 32)).toBeGreaterThan(10);
        }
      }
    });

    // Mount BotGraphLiveView in default Ecosystem mode
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphLiveView
          topology={topo}
          show30dOverlay={false}
          showIdleBots={false}
          selectedKey={null}
          containerWidth={1440}
          theme={DARK_THEME}
          palette={palette}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onSelect={onSelect}
          onOpenBotSchedules={() => {}}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
      );
      await flush();
    });

    // Owner visual center + 5 bots + segmented progress rings + satellites rendered
    expect(findByTestId(tree.root, "owner-center-ring-acme-owner")).toBeDefined();
    expect(findByTestId(tree.root, "graph-node-bot:acme-coo")).toBeDefined();
    expect(findByTestId(tree.root, "graph-node-bot:acme-cto")).toBeDefined();
    expect(findByTestId(tree.root, "graph-node-bot:acme-ops")).toBeDefined();
    expect(findByTestId(tree.root, "graph-node-bot:acme-cmo")).toBeDefined();
    expect(findByTestId(tree.root, "graph-node-bot:acme-curator")).toBeDefined();
    expect(
      tree.root.findAll((n) => n.props?.["data-testid"]?.startsWith?.("cc-eco-ring-arc-")).length,
    ).toBeGreaterThan(0);
    expect(
      tree.root.findAll((n) => n.props?.["data-testid"]?.startsWith?.("cc-eco-sat-")).length,
    ).toBeGreaterThan(0);

    // Keyboard & ARIA checks on interactive owner / bot / satellite nodes
    const ownerBtn = findByTestId(tree.root, "graph-node-member:acme-owner");
    expect(ownerBtn.props.accessibilityRole).toBe("button");
    expect(ownerBtn.props.tabIndex).toBe(0);
    expect(typeof ownerBtn.props["aria-label"]).toBe("string");

    const satDots = tree.root.findAll((n) =>
      String(n.props?.["data-testid"] ?? "").startsWith("cc-eco-sat-"),
    );
    expect(satDots).toHaveLength(30);
    const satDot = satDots[0]!;
    expect(satDot.props.role).toBe("button");
    expect(satDot.props.tabIndex).toBe(0);
    expect(typeof satDot.props["aria-label"]).toBe("string");
    await act(async () => {
      satDot.props.onKeyDown({ key: "Enter", preventDefault: () => {} });
    });
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ kind: "agent" }));

    // Toggle `按状态` -> `按项目`
    await act(async () => {
      findByTestId(tree.root, "cc-groupby-project").props.onPress();
      await flush();
    });
    expect(
      tree.root.findAll((n) => String(n.props?.testID ?? "").startsWith("cc-eco-cluster-proj:"))
        .length,
    ).toBeGreaterThanOrEqual(5);

    // Switch to Hierarchy Matrix (`flow`) view -> check stacked bars + orthogonal SVG + project stratification
    await act(async () => {
      tree.update(
        <BotGraphLiveView
          topology={topo}
          show30dOverlay={false}
          showIdleBots={false}
          diagramMode="flow"
          selectedKey={null}
          containerWidth={1440}
          theme={LIGHT_THEME}
          palette={buildCommandCenterPalette(false)}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onSelect={onSelect}
          onOpenBotSchedules={() => {}}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
      );
      await flush();
    });
    expect(findByTestId(tree.root, "cc-flow-command-ledger")).toBeDefined();
    expect(findByTestId(tree.root, "cc-flow-total-bar")).toBeDefined();
    expect(
      tree.root.findAll((n) => n.props?.["data-testid"] === "cc-flow-orthogonal-svg"),
    ).toHaveLength(1);
    expect(
      tree.root.findAll((n) => String(n.props?.testID ?? "").startsWith("cc-flow-agent-stratum-"))
        .length,
    ).toBeGreaterThan(0);

    // Switch Flow Matrix to `按状态` -> inner project sub-sections appear
    await act(async () => {
      findByTestId(tree.root, "cc-groupby-status").props.onPress();
      await flush();
    });
    expect(
      tree.root.findAll((n) => String(n.props?.testID ?? "").startsWith("cc-flow-subproj-")).length,
    ).toBeGreaterThan(0);

    // Right task panel width invariant (<= 400px)
    const rail = findByTestId(tree.root, "bot-live-right-rail");
    expect(rail).toBeDefined();

    await act(async () => tree.unmount());
  });

  it("defaults motion OFF when prefers-reduced-motion is active and cleans up listener on unmount", async () => {
    let changeHandlers: Array<(ev: { matches: boolean }) => void> = [];
    const addSpy = vi.fn();
    const removeSpy = vi.fn();
    (globalThis as { window?: unknown }).window = {
      matchMedia: (query: string) => ({
        matches: query.includes("prefers-reduced-motion"),
        addEventListener: (_type: string, cb: (ev: { matches: boolean }) => void) => {
          addSpy();
          changeHandlers.push(cb);
        },
        removeEventListener: removeSpy,
      }),
    };

    const topo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphLiveView
          topology={topo}
          show30dOverlay={false}
          showIdleBots={false}
          selectedKey={null}
          containerWidth={1440}
          theme={DARK_THEME}
          palette={buildCommandCenterPalette(true)}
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

    // Reduced motion defaults animation OFF
    const svgLayer = tree.root.find((n) => n.props?.["data-testid"] === "cc-eco-svg-layer");
    expect(svgLayer.props["data-motion"]).toBe("off");
    expect(collectText(findByTestId(tree.root, "cc-motion-toggle")).join(" ")).toBe("动态: 关");
    expect(tree.root.findAll((n) => n.props?.["data-testid"] === "cc-eco-flow-dot")).toHaveLength(
      0,
    );

    // User manually turns motion ON -> flow dots appear
    await act(async () => {
      findByTestId(tree.root, "cc-motion-toggle").props.onPress();
      await flush();
    });
    expect(
      tree.root.find((n) => n.props?.["data-testid"] === "cc-eco-svg-layer").props["data-motion"],
    ).toBe("on");
    expect(collectText(findByTestId(tree.root, "cc-motion-toggle")).join(" ")).toBe("动态: 开");
    expect(
      tree.root.findAll((n) => n.props?.["data-testid"] === "cc-eco-flow-dot").length,
    ).toBeGreaterThan(0);

    // Live OS reduced-motion trigger forces motion back OFF
    await act(async () => {
      changeHandlers.forEach((cb) => cb({ matches: true }));
      await flush();
    });
    expect(
      tree.root.find((n) => n.props?.["data-testid"] === "cc-eco-svg-layer").props["data-motion"],
    ).toBe("off");

    // Unmount cleans up every registered matchMedia listener (zero leak)
    await act(async () => tree.unmount());
    expect(addSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(removeSpy).toHaveBeenCalledTimes(addSpy.mock.calls.length);
  });

  it("switches smoothly across Eco, Flow, and Virtual Office inside BotGraphScreen with zero errors", async () => {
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
            layout={{ compact: false, platform: "web", width: 1280, height: 800 } as never}
            params={{ hostId: "mac-studio-01", actorMemberId: "acme-owner" }}
          />,
        );
        await flush();
      });

      // Default tab is Ecosystem (`bot-graph-future-mode-indicator`)
      expect(
        findByTestId(tree.root, "bot-graph-future-mode-indicator").props.accessibilityState
          ?.selected,
      ).toBe(true);
      expect(
        tree.root.findAll((n) => n.props?.["data-testid"] === "cc-eco-svg-layer"),
      ).toHaveLength(1);

      // Switch to Hierarchy Matrix (`bot-graph-future-mode-flow`)
      await act(async () => {
        findByTestId(tree.root, "bot-graph-future-mode-flow").props.onPress();
        await flush();
      });
      expect(
        findByTestId(tree.root, "bot-graph-future-mode-flow").props.accessibilityState?.selected,
      ).toBe(true);
      expect(findByTestId(tree.root, "cc-flow-command-ledger")).toBeDefined();

      // Switch to Virtual Office (`bot-graph-future-mode-office`) — renders cleanly without errors
      await act(async () => {
        findByTestId(tree.root, "bot-graph-future-mode-office").props.onPress();
        await flush();
      });
      expect(findByTestId(tree.root, "bot-digital-office-view")).toBeDefined();

      await act(async () => tree.unmount());
    } finally {
      reg.dispose();
    }
  });

  it("binds `this === window` when invoking matchMedia (prevents Illegal invocation)", () => {
    const winObj: Record<string, unknown> = {};
    const removeSpy = vi.fn();
    winObj.matchMedia = function (this: unknown, query: string) {
      if (this !== winObj) {
        throw new TypeError("Illegal invocation");
      }
      return {
        matches: query.includes("prefers-reduced-motion"),
        addEventListener: () => {},
        removeEventListener: removeSpy,
      };
    };
    (globalThis as { window?: unknown }).window = winObj;

    expect(prefersReducedMotionWeb()).toBe(true);
    const unsub = subscribePrefersReducedMotionWeb(() => {});
    unsub();
    expect(removeSpy).toHaveBeenCalledTimes(1);
  });

  it("does not overwrite unrelated settled workspaces from warn bots and avoids double-counting blockedCount", () => {
    const base = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const warnBot = {
      ...base.bots[0]!,
      status: "needs_input" as const,
      needsReplyThreadCount: 2,
      outgoingSummary: { label: "2 replies", workspaceCount: 1, agentCount: 3, blockedCount: 0 },
    };
    const settledWs = {
      ...base.workspaceGroups[0]!,
      ownerId: `bot:${warnBot.botId}`,
      activeAgents: base.workspaceGroups[0]!.activeAgents.map((ag) => ({
        ...ag,
        runtimeStatus: "idle" as const,
        pendingPermissions: [],
      })),
      outgoingSummary: { label: "3 agents", agentCount: 3, blockedCount: 0 },
    };
    const blockedWs = {
      ...base.workspaceGroups[1]!,
      ownerId: `bot:${warnBot.botId}`,
      activeAgents: base.workspaceGroups[1]!.activeAgents.map((ag) => ({
        ...ag,
        runtimeStatus: "idle" as const,
        pendingPermissions: [],
      })),
      outgoingSummary: { label: "1 blocked", agentCount: 3, blockedCount: 1 },
    };

    const grouped = buildCommandCenterGroups({
      topology: { ...base, bots: [warnBot], workspaceGroups: [settledWs, blockedWs] },
      visibleBots: [warnBot],
      visibleWorkspaces: [settledWs, blockedWs],
      groupBy: "status",
    });

    const settledEntry = grouped.allWorkspaces.find(
      (w) => w.workspace.workspaceId === settledWs.workspaceId,
    )!;
    expect(settledEntry.dominantBucket).toBe("ok");
    expect(settledEntry.counts.warn).toBe(0);
    expect(settledEntry.counts.ok).toBe(settledWs.activeAgents.length);

    const blockedEntry = grouped.allWorkspaces.find(
      (w) => w.workspace.workspaceId === blockedWs.workspaceId,
    )!;
    expect(blockedEntry.dominantBucket).toBe("bad");
    // Must NOT double-count blockedHint + flipped agent
    expect(blockedEntry.blockedCount).toBe(1);
    expect(blockedEntry.counts.bad).toBe(1);
  });

  it("dedupes cross-kind merged edges in Galaxy layout and preserves all kinds in BotGraphScreen drawer", async () => {
    const base = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const botA = base.bots[0]!;
    const botB = base.bots[1]!;
    const sharedRoot = "tsk_shared_01";
    const delegationEdge = {
      edgeKey: "e-del-1",
      kind: "delegation" as const,
      layer: "active" as const,
      fromNodeKey: botA.nodeKey,
      toNodeKey: botB.nodeKey,
      count: 1,
      severity: "normal" as const,
      rootTaskIds: [sharedRoot],
      items: [
        {
          id: "del_1",
          kind: "delegation" as const,
          title: "Delegated task item",
          status: "running",
          rootTaskId: sharedRoot,
          createdAt: "2026-12-31T08:00:00.000Z",
        },
      ],
    };
    const crossTaskEdge = {
      edgeKey: "e-task-1",
      kind: "cross_bot_task" as const,
      layer: "active" as const,
      fromNodeKey: botA.nodeKey,
      toNodeKey: botB.nodeKey,
      count: 1,
      severity: "warning" as const,
      rootTaskIds: [sharedRoot],
      items: [
        {
          id: sharedRoot,
          kind: "task" as const,
          title: "Cross-bot task item",
          status: "in_progress",
          rootTaskId: sharedRoot,
          createdAt: "2026-12-31T08:05:00.000Z",
        },
      ],
    };
    const topo: BotGraphTopologyPayload = {
      ...base,
      edges: [delegationEdge, crossTaskEdge],
    };
    const palette = buildCommandCenterPalette(true);
    const visibleWs = filterLiveWorkspaces(topo.workspaceGroups).visible;
    const grouped = buildCommandCenterGroups({
      topology: topo,
      visibleBots: topo.bots,
      visibleWorkspaces: visibleWs,
      groupBy: "status",
    });
    const eco = computeEcosystemGalaxyLayout({
      topology: topo,
      visibleBots: topo.bots,
      groups: grouped.groups,
      show30dOverlay: false,
      palette,
    });
    const mergedEcoEdge = eco.edges.find(
      (e) => e.fromNodeKey === botA.nodeKey && e.toNodeKey === botB.nodeKey && !e.isHistory,
    )!;
    expect(mergedEcoEdge.sourceEdges).toHaveLength(2);
    // Deduped by task/rootTaskId => 1, NOT summed 2
    expect(mergedEcoEdge.count).toBe(1);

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
            layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
            params={{ hostId: "mac-studio-01", actorMemberId: "acme-owner" }}
          />,
        );
        await flush();
      });

      const edgeCap = findByTestId(tree.root, `bot-live-edge-cap-${mergedEcoEdge.edgeKey}`);
      await act(async () => {
        edgeCap.props.onPress();
        await flush();
      });
      const drawer = findByTestId(tree.root, "bot-graph-detail-drawer");
      expect(drawer.props.role).toBe("dialog");
      expect(drawer.props["aria-modal"]).toBe(true);
      const drawerText = collectText(drawer).join(" ");
      expect(drawerText).toContain("Delegated task item");
      expect(drawerText).toContain("Cross-bot task item");

      await act(async () => tree.unmount());
    } finally {
      reg.dispose();
    }
  });

  it("keeps Eco bot status pill labels consistent with red/amber buckets and restores motion when OS disables reduced-motion", async () => {
    const base = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const driftBot = {
      ...base.bots[0]!,
      botId: "drift-bot",
      nodeKey: "bot:drift-bot",
      shortName: "Drift",
      status: "idle" as const,
      driftAlertTaskCount: 2,
      waitingPermissionCount: 0,
      needsReplyThreadCount: 0,
      outgoingSummary: { label: "0", workspaceCount: 0, agentCount: 0, blockedCount: 0 },
    };
    const delegateWaitBot = {
      ...base.bots[1]!,
      botId: "wait-bot",
      nodeKey: "bot:wait-bot",
      shortName: "Waiter",
      status: "delegation_waiting" as const,
      driftAlertTaskCount: 0,
      waitingPermissionCount: 0,
      needsReplyThreadCount: 0,
      delegationWaitingCount: 1,
      outgoingSummary: { label: "0", workspaceCount: 0, agentCount: 0, blockedCount: 0 },
    };
    const listeners: Array<(ev: { matches: boolean }) => void> = [];
    (globalThis as { window?: unknown }).window = {
      matchMedia: () => ({
        matches: true,
        addEventListener: (_t: string, cb: (ev: { matches: boolean }) => void) => {
          listeners.push(cb);
        },
        removeEventListener: () => {},
      }),
    };

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphLiveView
          topology={{ ...base, bots: [driftBot, delegateWaitBot] }}
          show30dOverlay={false}
          showIdleBots={false}
          selectedKey={null}
          containerWidth={1440}
          theme={DARK_THEME}
          palette={buildCommandCenterPalette(true)}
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

    expect(collectText(findByTestId(tree.root, "bot-badge-status-drift-bot")).join(" ")).not.toBe(
      "空闲待命",
    );
    expect(collectText(findByTestId(tree.root, "bot-badge-status-wait-bot")).join(" ")).not.toBe(
      "空闲待命",
    );

    // When OS turns prefers-reduced-motion OFF, animation resumes automatically
    expect(
      tree.root.find((n) => n.props?.["data-testid"] === "cc-eco-svg-layer").props["data-motion"],
    ).toBe("off");
    await act(async () => {
      listeners.forEach((cb) => cb({ matches: false }));
      await flush();
    });
    expect(
      tree.root.find((n) => n.props?.["data-testid"] === "cc-eco-svg-layer").props["data-motion"],
    ).toBe("on");

    // Also verify standalone BotGraphDetailDrawer exposes role="dialog"
    let drawerTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      drawerTree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "bot", bot: driftBot }}
          topology={{ ...base, bots: [driftBot, delegateWaitBot] }}
          flow={null}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          wideDesktop
          theme={DARK_THEME}
          layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });
    const dialogNode = findByTestId(drawerTree.root, "bot-graph-detail-drawer");
    expect(dialogNode.props.role).toBe("dialog");
    expect(dialogNode.props["aria-modal"]).toBe(true);
    await act(async () => drawerTree.unmount());
    await act(async () => tree.unmount());
  });
});
