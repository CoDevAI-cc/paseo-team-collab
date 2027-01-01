import React from "react";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { StyleSheet } from "react-native";
import TestRenderer, { act } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as previewHost from "../preview/host.js";

const toastMocks = vi.hoisted(() => ({
  show: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));
const hostModuleBox = vi.hoisted(() => ({ current: null as typeof previewHost | null }));
hostModuleBox.current = previewHost;

vi.mock("@getpaseo/plugin/client", async () => {
  const utils = await import("./helpers/rnw-test-utils.js");
  return utils.createBotUiClientMock({ hostModuleBox });
});

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  const utils = await import("./helpers/rnw-test-utils.js");
  return {
    ...utils.createBotUiComponentsMock(ReactMod, RnMod, toastMocks),
    copyText: vi.fn(),
  };
});

import {
  BARE_TOPOLOGY_ID_REGEX,
  BARE_WORKSPACE_ID_REGEX,
  computeTopologyNeedsReplySummary,
  type BotGraphTopologyEdge,
  type BotGraphTopologyPayload,
} from "../shared/contracts.js";
import { computeContrastRatio, ensureContrastColor } from "../client/appearance.js";
import {
  computeLiveBotCornerBadges,
  computeLiveGraphLayout,
  computeP1ScrollHintInfo,
  deriveRootTaskBusinessStage,
  extractLiveP0Items,
  filterCleanUpcomingSchedules,
  filterLiveWorkspaces,
  formatOutgoingSummaryLabel,
  isSilentIdleBot,
  resolveOutgoingSummaryKind,
  shouldShowBotSubtitle,
  sortRootTasksByUrgency,
} from "../client/bot-graph-live-model.js";
import enLocale from "../client/locales/en.json" with { type: "json" };
import zhLocale from "../client/locales/zh-CN.json" with { type: "json" };
import { BotGraphDetailDrawer } from "../client/bot-graph-detail-drawer.js";
import { BotGraphScreen } from "../client/bot-graph-screen.js";
import { registerTeamCollabHost } from "../client/host-registry.js";
import { resetSidebarPreferencesForTests, updateSidebarPreferences } from "../client/web.js";
import { collectTextContent, findByTestIdUnique, setPlatformOs } from "./helpers/rnw-test-utils.js";
import { buildShowcaseBotTaskFlow, buildShowcaseBotTopology } from "../preview/showcase.js";

const TEST_THEME = previewHost.theme;

vi.mock("../client/messages.js", () => ({
  TEAM_BOT_GRAPH_SCREEN_ID: "team-collab-bot-graph",
  useTeamCollabTranslation: () => ({
    locale: "zh-CN",
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
  translateCount: (
    t: (key: string, params?: Record<string, unknown>) => string,
    count: number,
    oneKey: string,
    manyKey: string,
  ) => t(count === 1 ? oneKey : manyKey, { count }),
}));

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
  }
}

function makeProdLive(): BotGraphTopologyPayload {
  return buildShowcaseBotTopology("mac-studio-01", { density: "prod", mode: "live" });
}

describe("PR-B Live Redesign", () => {
  beforeEach(() => {
    previewHost.resetPreviewHostState();
    resetSidebarPreferencesForTests();
    updateSidebarPreferences({ botGraphShowHistory30d: false });
    setPlatformOs("web");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps topbar <= 2 rows with 3+ P0 items in horizontal scroll, renders empty state, and opens bot drawer via Handle button", async () => {
    const prodLive = makeProdLive();
    const threePendingLive: BotGraphTopologyPayload = {
      ...prodLive,
      needsReplyBotCount: 3,
      needsReplyThreadCount: 7,
      bots: prodLive.bots.map((b) =>
        b.botId === "acme-eng"
          ? { ...b, status: "needs_input" as const, needsReplyThreadCount: 1 }
          : b,
      ),
    };
    const zeroPendingLive: BotGraphTopologyPayload = {
      ...prodLive,
      needsReplyBotCount: 0,
      needsReplyThreadCount: 0,
      tasks: (prodLive.tasks ?? []).map((tk) => ({ ...tk, status: "done" as const })),
      bots: prodLive.bots.map((b) => ({
        ...b,
        status: "idle" as const,
        needsReplyThreadCount: 0,
        waitingPermissionCount: 0,
        driftAlertTaskCount: 0,
      })),
    };

    let currentPayload = threePendingLive;
    const reg = registerTeamCollabHost({
      hostId: "prb-p0-host",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async () => currentPayload,
      getBotTaskFlow: async (input) =>
        buildShowcaseBotTaskFlow("mac-studio-01", input.rootTaskIds ?? [input.rootTaskId!]),
    });

    try {
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "prb-p0-host", label: "Acme Studio" } as never}
            layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
            params={{ hostId: "prb-p0-host", actorMemberId: "alice" }}
          />,
        );
        await flush();
      });

      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-graph-screen").props as {
            onLayout: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
          }
        ).onLayout({ nativeEvent: { layout: { width: 1440, height: 900 } } });
        await flush();
      });

      // Strictly 2 topbar rows: row-1 + single-line non-wrapping controls-row (P0 strip)
      expect(findByTestIdUnique(tree.root, "bot-graph-topbar-row-1")).toBeDefined();
      expect(findByTestIdUnique(tree.root, "bot-graph-controls-row")).toBeDefined();
      const p0Strip = findByTestIdUnique(tree.root, "bot-graph-p0-strip");
      expect(p0Strip).toBeDefined();
      expect(
        (StyleSheet.flatten(p0Strip.props.style as never) as { flexWrap?: string }).flexWrap,
      ).toBe("nowrap");
      expect(findByTestIdUnique(tree.root, "bot-graph-p0-item-acme-ops")).toBeDefined();
      expect(findByTestIdUnique(tree.root, "bot-graph-p0-item-acme-coord")).toBeDefined();
      expect(findByTestIdUnique(tree.root, "bot-graph-p0-item-acme-eng")).toBeDefined();
      expect(
        collectTextContent(findByTestIdUnique(tree.root, "bot-graph-running-summary")).join(" "),
      ).toContain("botGraph.runningSummary");

      // Clicking P0 Handle opens bot drawer
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-graph-p0-action-acme-ops").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      expect(
        collectTextContent(findByTestIdUnique(tree.root, "bot-graph-detail-drawer")).join(" "),
      ).toContain("Acme Ops");

      // Empty P0 state renders calm green line
      currentPayload = zeroPendingLive;
      await act(async () => {
        (
          tree.root.find((n) => n.props?.accessibilityLabel === "botGraph.refreshAction").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      expect(findByTestIdUnique(tree.root, "bot-graph-p0-empty")).toBeDefined();
      expect(
        tree.root.findAll((n) => n.props?.testID === "bot-graph-p0-action-acme-ops"),
      ).toHaveLength(0);

      await act(async () => tree.unmount());
    } finally {
      reg.dispose();
    }
  });

  it("decouples 4-column layout from edges > 120 / autoFolded, adapts to 3 columns without coordinator, and emits bypass arcs with zero trigger nodes", () => {
    const prodLive = makeProdLive();
    const extraEdges: BotGraphTopologyEdge[] = Array.from({ length: 135 }, (_, idx) => ({
      edgeKey: `delegation:active:stress:${idx}`,
      kind: "delegation",
      layer: "active",
      fromNodeKey: "bot:acme-coord",
      toNodeKey: "bot:acme-eng",
      count: 1,
      severity: "normal",
      rootTaskIds: [],
      items: [],
    }));
    const stressed: BotGraphTopologyPayload = {
      ...prodLive,
      autoFolded: true,
      edges: [...prodLive.edges, ...extraEdges],
      triggers: [
        {
          nodeKey: "trig:schedule:acme-ops:should-never-render",
          kind: "schedule",
          label: "should-never-render",
          activeTaskCount: 0,
          recentRunCount: 5,
        },
      ],
    };

    const visibleBots = stressed.bots.filter((b) =>
      ["acme-coord", "acme-ops", "acme-eng"].includes(b.botId),
    );
    const layout4 = computeLiveGraphLayout({
      topology: stressed,
      visibleBots,
      visibleWorkspaces: stressed.workspaceGroups,
      show30dOverlay: false,
      width: 960,
    });
    expect(layout4.columnCount).toBe(4);
    expect(layout4.columns.map((c) => c.role)).toEqual(["owner", "coord", "exec", "ws"]);
    // Owner -> OPS bypasses Coordinator column with a quadratic bypass arc
    const bypass = layout4.edgePaths.find(
      (ep) => ep.fromNodeKey === "member:acme-owner" && ep.toNodeKey === "bot:acme-ops",
    );
    expect(bypass?.isBypass).toBe(true);
    expect(bypass?.d).toContain(" Q ");
    // Zero trigger edges/nodes ever leak into Live layout
    expect(layout4.edgePaths.some((ep) => ep.fromNodeKey.startsWith("trig:"))).toBe(false);

    // Without coordinator bot, cleanly adapts to 3 columns
    const noCoordBots = stressed.bots.filter((b) => ["acme-ops", "acme-eng"].includes(b.botId));
    const layout3 = computeLiveGraphLayout({
      topology: { ...stressed, edges: [] },
      visibleBots: noCoordBots,
      visibleWorkspaces: stressed.workspaceGroups,
      show30dOverlay: false,
      width: 960,
    });
    expect(layout3.columnCount).toBe(3);
    expect(layout3.columns.map((c) => c.role)).toEqual(["owner", "exec", "ws"]);
  });

  it("retains real wks_* workspaces with metadata while dropping bare wks_* and empty groups", () => {
    const prodLive = makeProdLive();
    const realWks = {
      ...prodLive.workspaceGroups[0]!,
      nodeKey: "ws:wks_real1234",
      workspaceId: "wks_real1234",
      name: "acme-hub",
      projectName: "acme-hub",
      branch: "feat/keep-me",
      displayLabel: "acme-hub / feat/keep-me",
    };
    const bareWks = {
      nodeKey: "ws:wks_71fdb1b75a6d8425",
      workspaceId: "wks_71fdb1b75a6d8425",
      name: "wks_71fdb1b75a6d8425",
      projectName: null,
      branch: null,
      displayLabel: "wks_71fdb1b75a6d8425",
      ownerId: null,
      ownerName: null,
      activeAgents: [...prodLive.workspaceGroups[0]!.activeAgents],
      archivedAgents: [],
      archivedCount: 0,
    };
    const emptyNamed = {
      ...prodLive.workspaceGroups[0]!,
      nodeKey: "ws:ws-empty",
      workspaceId: "ws-empty",
      activeAgents: [],
    };
    const res = filterLiveWorkspaces([realWks, bareWks, emptyNamed]);
    expect(res.visible.map((w) => w.workspaceId)).toEqual(["wks_real1234"]);
    expect(res.omittedCount).toBe(2);
  });

  it("handles NaN width, top/bottom bypass arc bounds, and rightmost same-column curve-left", () => {
    const prodLive = makeProdLive();
    const visibleBots = prodLive.bots.filter((b) =>
      ["acme-coord", "acme-ops", "acme-eng"].includes(b.botId),
    );
    const nanLayout = computeLiveGraphLayout({
      topology: prodLive,
      visibleBots,
      visibleWorkspaces: prodLive.workspaceGroups,
      show30dOverlay: false,
      width: Number.NaN,
    });
    expect(Number.isFinite(nanLayout.width)).toBe(true);
    expect(nanLayout.width).toBeGreaterThanOrEqual(760);

    // Same-column edge on rightmost workspace column curves left without exceeding stage width
    const wsSameColEdge: BotGraphTopologyEdge = {
      edgeKey: "workspace_link:active:ws0->ws1",
      kind: "workspace_link",
      layer: "active",
      fromNodeKey: prodLive.workspaceGroups[0]!.nodeKey,
      toNodeKey: prodLive.workspaceGroups[1]!.nodeKey,
      count: 1,
      severity: "normal",
      rootTaskIds: [],
      items: [],
    };
    // Bottom bypass arc from Owner to CTO (below Coordinator)
    const bottomBypass: BotGraphTopologyEdge = {
      edgeKey: "member_thread:active:owner->eng",
      kind: "member_thread",
      layer: "active",
      fromNodeKey: "member:acme-owner",
      toNodeKey: "bot:acme-eng",
      count: 2,
      severity: "normal",
      rootTaskIds: [],
      items: [],
    };
    const bounded = computeLiveGraphLayout({
      topology: { ...prodLive, edges: [...prodLive.edges, wsSameColEdge, bottomBypass] },
      visibleBots,
      visibleWorkspaces: prodLive.workspaceGroups,
      show30dOverlay: false,
      width: 960,
    });
    const wsEdgePath = bounded.edgePaths.find((e) =>
      e.edgeKey.includes("ws-acme-funnel->ws:ws-acme-recipes"),
    );
    expect(wsEdgePath).toBeDefined();
    expect(wsEdgePath!.midX).toBeLessThan(bounded.workspaceRects[0]!.x);
    expect(bounded.edgePaths.every((e) => e.midY > 0 && e.midY < bounded.height)).toBe(true);
    // Verify top bypass arc control Y is never clipped above column headers (minArcTopY = 36)
    const topArc = bounded.edgePaths.find(
      (e) => e.fromNodeKey === "member:acme-owner" && e.toNodeKey === "bot:acme-ops",
    );
    const qMatch = topArc?.d.match(/Q\s+[\d.-]+\s+([\d.-]+)/);
    expect(Number(qMatch?.[1])).toBeGreaterThanOrEqual(36);
    expect(topArc?.d).toMatch(/\s+Q\s+/);
  });

  it("renders four-corner badges, fetches history_30d lazily for single 30d overlay toggle without zeroing hiddenSummary, uses i18n outgoing labels, and prevents bare-ID fallbacks in drawer", async () => {
    const prodFull = buildShowcaseBotTopology("mac-studio-01", { density: "prod", mode: "full" });
    const prodLive = makeProdLive();
    const histPayload: BotGraphTopologyPayload = {
      ...prodFull,
      mode: "history_30d",
      edges: [
        ...prodFull.edges,
        {
          edgeKey: "hist:bot:acme-ops->bot:acme-eng",
          kind: "bot_bot_history_30d",
          layer: "history_30d",
          fromNodeKey: "bot:acme-ops",
          toNodeKey: "bot:acme-eng",
          count: 14,
          severity: "normal",
          rootTaskIds: [],
          items: [],
        },
      ],
    };

    const requestedModes: string[] = [];
    const reg = registerTeamCollabHost({
      hostId: "prb-prod-host",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async (input) => {
        const mode = input?.mode ?? "full";
        requestedModes.push(mode);
        if (mode === "live") return prodLive;
        if (mode === "history_30d") return histPayload;
        return prodFull;
      },
      getBotTaskFlow: async (input) =>
        buildShowcaseBotTaskFlow("mac-studio-01", input.rootTaskIds ?? [input.rootTaskId!]),
    });

    try {
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "prb-prod-host", label: "Acme Studio" } as never}
            layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
            params={{ hostId: "prb-prod-host", actorMemberId: "alice" }}
          />,
        );
        await flush();
      });

      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-graph-screen").props as {
            onLayout: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
          }
        ).onLayout({ nativeEvent: { layout: { width: 1440, height: 900 } } });
        await flush();
      });

      // 4-column headers visible
      expect(findByTestIdUnique(tree.root, "bot-live-col-header-0")).toBeDefined();
      expect(findByTestIdUnique(tree.root, "bot-live-col-header-1")).toBeDefined();
      expect(findByTestIdUnique(tree.root, "bot-live-col-header-2")).toBeDefined();
      expect(findByTestIdUnique(tree.root, "bot-live-col-header-3")).toBeDefined();

      // Four-corner badges on OPS
      expect(findByTestIdUnique(tree.root, "bot-badge-in-acme-ops")).toBeDefined();
      expect(findByTestIdUnique(tree.root, "bot-badge-status-acme-ops")).toBeDefined();
      expect(findByTestIdUnique(tree.root, "bot-badge-out-acme-ops")).toBeDefined();
      // 30d history badge HIDDEN by default
      expect(tree.root.findAll((n) => n.props?.testID === "bot-badge-hist-acme-ops")).toHaveLength(
        0,
      );

      // Silent idle bots (CMO, Curator) collapsed by default
      expect(
        tree.root.findAll((n) => n.props?.testID === "graph-node-bot:acme-growth"),
      ).toHaveLength(0);
      expect(
        tree.root.findAll((n) => n.props?.testID === "graph-node-bot:acme-curator"),
      ).toHaveLength(0);

      // Toggle 30d overlay -> lazily fetches history_30d, renders 30d:14 badge, and KEEPS hiddenSummary intact
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-live-overlay-30d-toggle").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      expect(requestedModes).toContain("history_30d");
      // 10 (coord->ops) + 2 (ops->eng) from prodFull history_30d + 14 custom hist edge = 26
      expect(
        collectTextContent(findByTestIdUnique(tree.root, "bot-badge-hist-acme-ops")).join(" "),
      ).toContain("26");
      expect(
        collectTextContent(findByTestIdUnique(tree.root, "bot-live-footer-triggers")).join(" "),
      ).toContain("20");
      expect(
        collectTextContent(findByTestIdUnique(tree.root, "bot-live-footer-empty-ws")).join(" "),
      ).toContain("10");

      // Schedule badge uses HH:mm (+N) format and structured outgoingSummary prefers i18n over raw label
      expect(
        collectTextContent(findByTestIdUnique(tree.root, "bot-badge-in-acme-ops")).join(" "),
      ).toContain("liveScheduleMoreCount");
      expect(
        collectTextContent(findByTestIdUnique(tree.root, "bot-badge-out-acme-eng")).join(" "),
      ).toContain("liveOutSummaryWsAgents");
      expect(
        collectTextContent(findByTestIdUnique(tree.root, "bot-badge-out-acme-eng")).join(" "),
      ).not.toContain("3 工作区 · 7 代理");
      expect(
        formatOutgoingSummaryLabel(
          { label: "guardrail:budget", workspaceCount: 0, agentCount: 0, blockedCount: 0 },
          {
            wsAgents: (w, a) => `${w}/${a}`,
            agents: (a) => `${a}`,
            blocked: (c) => `${c}`,
          },
        ),
      ).toBeNull();
      expect(
        filterCleanUpcomingSchedules([
          {
            id: "wks_1234abcd",
            label: "Bad",
            nextRunAt: "2026-12-30T20:00:00.000Z",
            scheduleSummary: "0 * * * *",
          },
        ]),
      ).toEqual([]);

      // Click top-left schedule badge -> opens ONLY that bot's schedules drawer
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-badge-in-acme-ops").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      const schDrawer = findByTestIdUnique(tree.root, "bot-graph-schedules-drawer-acme-ops");
      const schText = collectTextContent(schDrawer).join(" ");
      expect(schText).toContain("Error sentinel check");
      expect(schText).not.toContain("Nightly retro digest");
      // Right rail is hidden while drawer is open at 1440px (< 1720px) so 4-column canvas is not clipped
      expect(tree.root.findAll((n) => n.props?.testID === "bot-live-right-rail")).toHaveLength(0);
      // Close drawer -> right rail reappears
      await act(async () => {
        (
          tree.root.find((n) => n.props?.accessibilityLabel === "botGraph.closeDrawerA11y")
            .props as { onPress: () => void }
        ).onPress();
        await flush();
      });
      expect(findByTestIdUnique(tree.root, "bot-live-right-rail")).toBeDefined();

      // Zero bare IDs anywhere in Live view DOM text
      const liveTextTokens = collectTextContent(findByTestIdUnique(tree.root, "bot-live-view"));
      liveTextTokens.forEach((token) => {
        expect(BARE_TOPOLOGY_ID_REGEX.test(token.trim())).toBe(false);
        expect(BARE_WORKSPACE_ID_REGEX.test(token.trim())).toBe(false);
      });

      // P1 urgency sorting & honest Runs vs Tasks separation
      const sorted = sortRootTasksByUrgency(prodLive.rootTaskChoices);
      expect(sorted.map((item) => item.choice.rootTaskId)).toEqual([
        "tsk_acme_funnel", // blocked
        "tsk_acme_recipes", // pending_confirm
        "tsk_acme_batch_a2a", // pending_review (Runs 24/24 stopped vs Tasks 12/15)
      ]);
      expect(deriveRootTaskBusinessStage(prodLive.rootTaskChoices[1]!)).toBe("pending_review");
      const runsText = collectTextContent(
        findByTestIdUnique(tree.root, "bot-live-root-runs-tsk_acme_batch_a2a"),
      ).join(" ");
      const tasksText = collectTextContent(
        findByTestIdUnique(tree.root, "bot-live-root-tasks-tsk_acme_batch_a2a"),
      ).join(" ");
      expect(runsText).toContain("liveRunsStopped");
      expect(runsText).toContain("24");
      expect(tasksText).toContain("liveTasksProgress");
      expect(tasksText).toContain("12");
      expect(tasksText).toContain("15");

      // Footer hiddenSummary pills (duplicate idle-bots entry removed; top-right toggle is canonical)
      expect(findByTestIdUnique(tree.root, "bot-live-footer-triggers")).toBeDefined();
      expect(findByTestIdUnique(tree.root, "bot-live-footer-empty-ws")).toBeDefined();
      expect(
        tree.root.findAll((n) => n.props?.testID === "bot-live-footer-idle-bots"),
      ).toHaveLength(0);
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-live-idle-bots-toggle").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      expect(findByTestIdUnique(tree.root, "graph-node-bot:acme-growth")).toBeDefined();
      expect(findByTestIdUnique(tree.root, "graph-node-bot:acme-curator")).toBeDefined();

      // Clicking footer triggers pill jumps to Triggers tab
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-live-footer-triggers").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      expect(findByTestIdUnique(tree.root, "bot-triggers-tab")).toBeDefined();

      // Jump back to Live, then click P1 root card -> jumps to Task Flow tab
      await act(async () => {
        (
          tree.root.find(
            (n) =>
              typeof n.props?.accessibilityLabel === "string" &&
              n.props.accessibilityLabel.startsWith("botGraph.tabTopology"),
          ).props as { onPress: () => void }
        ).onPress();
        await flush();
      });
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-live-root-card-tsk_acme_batch_a2a").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      expect(findByTestIdUnique(tree.root, "bot-flow-canvas")).toBeDefined();

      // Check 390x844 narrow layout stacks canvas header cleanly without overlapping flex:1 row
      await act(async () => {
        (
          tree.root.find(
            (n) =>
              typeof n.props?.accessibilityLabel === "string" &&
              n.props.accessibilityLabel.startsWith("botGraph.tabTopology"),
          ).props as { onPress: () => void }
        ).onPress();
        await flush();
      });
      // Tablet width (700px) stacks canvas header cleanly without overlapping flex:1 row
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-graph-screen").props as {
            onLayout: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
          }
        ).onLayout({ nativeEvent: { layout: { width: 700, height: 844 } } });
        await flush();
      });
      const narrowHeaderStyle = StyleSheet.flatten(
        findByTestIdUnique(tree.root, "bot-live-canvas-header").props.style as never,
      ) as { flexDirection?: string };
      expect(narrowHeaderStyle.flexDirection).toBe("column");

      // Phone width (390px) switches to PR-M2 mobile compact layout and hides canvas toolbar
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-graph-screen").props as {
            onLayout: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
          }
        ).onLayout({ nativeEvent: { layout: { width: 390, height: 844 } } });
        await flush();
      });
      expect(findByTestIdUnique(tree.root, "bot-graph-mobile-menu-btn")).toBeDefined();
      expect(tree.root.findAll((n) => n.props?.testID === "bot-live-canvas-header")).toHaveLength(
        0,
      );

      await act(async () => tree.unmount());
    } finally {
      reg.dispose();
    }
  });

  it("omits bare outgoingSummary in bot drawer, falls back safely on bare schedule label, and avoids SYSTEM_BOT_DEFAULT_EMAIL for human workspace owners", async () => {
    const prodLive = makeProdLive();
    const badBot = {
      ...prodLive.bots[0]!,
      outgoingSummary: { label: "guardrail:budget" },
      upcomingSchedules: [
        {
          id: "sch_clean",
          label: "sch 89415736",
          nextRunAt: "2026-12-30T20:00:00.000Z",
          scheduleSummary: "0 * * * *",
        },
      ],
    };
    const humanWs = {
      ...prodLive.workspaceGroups[0]!,
      ownerId: "alice",
      ownerName: "Alice",
      activeAgents: [
        {
          ...prodLive.workspaceGroups[0]!.activeAgents[0]!,
          ownerBotId: null,
          pendingPermissions: [
            {
              requestId: "perm_h_1",
              kind: "tool" as const,
              name: "Bash",
              title: "Run check",
              description: "desc",
              command: "ls",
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
        },
      ],
    };

    let botDrawer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      botDrawer = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "bot", bot: badBot }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={prodLive}
          flow={null}
          wideDesktop
          theme={TEST_THEME}
          layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });
    expect(
      botDrawer.root.findAll(
        (n) => n.props?.testID === `bot-graph-drawer-outgoing-${badBot.botId}`,
      ),
    ).toHaveLength(0);
    await act(async () => botDrawer.unmount());

    let schDrawer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      schDrawer = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "bot_schedules", bot: badBot }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={prodLive}
          flow={null}
          wideDesktop
          theme={TEST_THEME}
          layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });
    expect(collectTextContent(schDrawer.root).join(" ")).not.toContain("sch 89415736");
    await act(async () => schDrawer.unmount());

    let wsDrawer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      wsDrawer = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "workspace", workspace: humanWs }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={prodLive}
          flow={null}
          wideDesktop
          theme={TEST_THEME}
          layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });
    // Human workspace owner (bob vs acting alice) preserves cross-member guard and omits fake bot email
    const bobWs = {
      ...humanWs,
      ownerId: "bob",
      ownerName: "Bob",
    };
    await act(async () => {
      wsDrawer.update(
        <BotGraphDetailDrawer
          selection={{ kind: "workspace", workspace: bobWs }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={prodLive}
          flow={null}
          wideDesktop
          theme={TEST_THEME}
          layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });
    const bobWsText = collectTextContent(wsDrawer.root).join(" ");
    expect(bobWsText).not.toContain("system-bot@paseo.local");
    // Pressing Allow on Bob's workspace while acting as Alice must trigger cross-member confirm prompt
    const allowBtn = wsDrawer.root.find((n) => n.props?.accessibilityLabel === "Allow");
    await act(async () => {
      (allowBtn.props as { onPress: () => void }).onPress();
      await flush();
    });
    expect(collectTextContent(wsDrawer.root).join(" ")).toContain("crossMember");
    await act(async () => wsDrawer.unmount());
  });

  it("opens detail drawer when clicking a 30d overlay edge, clears stale overlay on includeHidden change and fetch failure, and swaps right rail with drawer at 1440px", async () => {
    const prodLive = makeProdLive();
    const makeHistEdge = (id: string, count: number): BotGraphTopologyEdge => ({
      edgeKey: `hist:${id}`,
      kind: "bot_bot_history_30d",
      layer: "history_30d",
      fromNodeKey: "bot:acme-ops",
      toNodeKey: "bot:acme-eng",
      count,
      severity: "normal",
      rootTaskIds: [],
      items: [],
    });

    let failNextHistory = false;
    const reg = registerTeamCollabHost({
      hostId: "prb-r2-overlay-host",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async (input) => {
        if (input?.mode === "history_30d") {
          if (failNextHistory) {
            failNextHistory = false;
            throw new Error("overlay-fetch-failed");
          }
          return {
            ...prodLive,
            mode: "history_30d",
            edges: [
              ...prodLive.edges,
              makeHistEdge(
                input.includeHidden ? "with-hidden" : "visible-only",
                input.includeHidden ? 99 : 14,
              ),
            ],
          };
        }
        return prodLive;
      },
    });

    try {
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "prb-r2-overlay-host", label: "Acme Studio" } as never}
            layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
            params={{ hostId: "prb-r2-overlay-host", actorMemberId: "alice" }}
          />,
        );
        await flush();
      });
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-graph-screen").props as {
            onLayout: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
          }
        ).onLayout({ nativeEvent: { layout: { width: 1440, height: 900 } } });
        await flush();
      });

      // Enable 30d overlay (assert starting state is false)
      const overlayToggle = findByTestIdUnique(tree.root, "bot-live-overlay-30d-toggle");
      expect(
        (overlayToggle.props as { accessibilityState?: { selected?: boolean } }).accessibilityState
          ?.selected,
      ).toBe(false);
      await act(async () => {
        (overlayToggle.props as { onPress: () => void }).onPress();
        await flush();
      });
      expect(
        collectTextContent(findByTestIdUnique(tree.root, "bot-badge-hist-acme-ops")).join(" "),
      ).toContain("14");

      // Clicking 30d overlay edge capsule opens detail drawer AND hides right rail at 1440px
      const histCap = findByTestIdUnique(
        tree.root,
        "bot-live-edge-cap-bot:acme-ops->bot:acme-eng:h",
      );
      await act(async () => {
        (histCap.props as { onPress: () => void }).onPress();
        await flush();
      });
      expect(findByTestIdUnique(tree.root, "bot-graph-detail-drawer")).toBeDefined();
      expect(tree.root.findAll((n) => n.props?.testID === "bot-live-right-rail")).toHaveLength(0);

      // Toggle includeHidden -> failure must NOT leave stale 14 edge and must show inline error banner
      failNextHistory = true;
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-graph-filter-btn").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-graph-hidden-toggle").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      expect(findByTestIdUnique(tree.root, "bot-graph-overlay-error")).toBeDefined();
      expect(
        collectTextContent(findByTestIdUnique(tree.root, "bot-badge-hist-acme-ops")).join(" "),
      ).toContain("0");
      expect(
        tree.root.findAll(
          (n) => n.props?.testID === "bot-live-edge-cap-bot:acme-ops->bot:acme-eng:h",
        ),
      ).toHaveLength(0);

      await act(async () => tree.unmount());
    } finally {
      reg.dispose();
    }
  });

  it("PR-B2 regressions: needsReplyBotCount fallback, EN activeTaskCount with zero CJK, duplicate subtitle suppression, workspace single status & no duplicate agents, clickable blocked badge, singular/plural locales, P1 scroll hint, edge stagger, and WCAG AA contrast", async () => {
    const prodLive = makeProdLive();

    // 1. computeTopologyNeedsReplySummary guards stale payload needsReplyBotCount=0 when needsReplyThreadCount>0
    const preemptedPayload: BotGraphTopologyPayload = {
      ...prodLive,
      needsReplyBotCount: 0,
      needsReplyThreadCount: 5,
      bots: prodLive.bots.map((b) =>
        b.botId === "acme-ops"
          ? { ...b, status: "running" as const, needsReplyThreadCount: 5 }
          : { ...b, status: "idle" as const, needsReplyThreadCount: 0 },
      ),
    };
    expect(computeTopologyNeedsReplySummary(preemptedPayload)).toEqual({
      botCount: 1,
      threadCount: 5,
    });
    // Also catches partial stale undercount (e.g. payloadBotCount: 1 when 2 bots have pending threads)
    expect(
      computeTopologyNeedsReplySummary({
        ...prodLive,
        needsReplyBotCount: 1,
        needsReplyThreadCount: 3,
        bots: prodLive.bots.map((b) =>
          b.botId === "acme-ops" || b.botId === "acme-coord"
            ? { ...b, status: "running" as const, needsReplyThreadCount: 1 }
            : { ...b, status: "idle" as const, needsReplyThreadCount: 0 },
        ),
      }),
    ).toEqual({ botCount: 2, threadCount: 3 });

    // 2. EN activeTaskCount formats without CJK (both structured and legacy fallback)
    const enFmt = {
      wsAgents: (ws: number, agents: number) => `${ws} ws · ${agents} agents`,
      agents: (agents: number) => `${agents} agents`,
      blocked: (count: number) => `${count} blocked`,
      activeTasks: (count: number) => (count === 1 ? "1 active task" : `${count} active tasks`),
    };
    expect(
      formatOutgoingSummaryLabel(
        {
          label: "8 进行中任务",
          activeTaskCount: 8,
          workspaceCount: 0,
          agentCount: 0,
          blockedCount: 0,
        },
        enFmt,
      ),
    ).toBe("8 active tasks");
    expect(
      formatOutgoingSummaryLabel(
        { label: "8 进行中任务", workspaceCount: 0, agentCount: 0, blockedCount: 0 },
        enFmt,
      ),
    ).toBe("8 active tasks");
    expect(resolveOutgoingSummaryKind({ workspaceCount: 0, agentCount: 0, blockedCount: 3 })).toBe(
      "blocked",
    );

    // 3. Duplicate bot subtitle helper ignores case & surrounding whitespace
    expect(shouldShowBotSubtitle({ name: "OPS", shortName: "OPS" })).toBe(false);
    expect(shouldShowBotSubtitle({ name: " cto ", shortName: "CTO" })).toBe(false);
    expect(shouldShowBotSubtitle({ name: "Acme Ops", shortName: "OPS" })).toBe(true);

    // 4. Locale checks: no (s), singular/plural keys exist symmetrically, no bare wks_* or coordinate words
    const enBotGraph = enLocale.botGraph;
    const zhBotGraph = zhLocale.botGraph;
    expect(enBotGraph.liveP1NoteStoppedMismatchOne).toContain("root task");
    expect(enBotGraph.liveP1NoteStoppedMismatchOne).not.toContain("(s)");
    expect(enBotGraph.liveP1NoteStoppedMismatch).toContain("root tasks");
    expect(enBotGraph.liveP1NoteStoppedMismatch).not.toContain("(s)");
    expect(enBotGraph.liveFooterEmptyWs).not.toContain("wks_*");
    expect(zhBotGraph.liveFooterEmptyWs).not.toContain("wks_*");
    expect(enBotGraph.liveP1NoteActiveOne).toBeDefined();
    expect(zhBotGraph.liveP1NoteActiveOne).toBeDefined();
    expect(enBotGraph.liveOutSummaryActiveTasksOne).toBeDefined();
    expect(zhBotGraph.liveOutSummaryActiveTasksOne).toBeDefined();
    expect(enBotGraph.liveP1ScrollHint).toBeDefined();
    expect(zhBotGraph.liveP1ScrollHint).toBeDefined();
    expect(enBotGraph.runningSummary).toContain("bots");
    expect(enBotGraph.runningSummary).toContain("agents");
    expect(zhBotGraph.liveRunsEmpty).toBe("执行 —");
    expect(zhBotGraph.liveTasksProgress).toBe("任务 {{done}}/{{total}}");
    expect(zhBotGraph.liveTasksEmpty).toBe("任务 —");
    expect(zhBotGraph.liveWsAgentsAllIdleOne).toContain("全空闲");
    expect(zhBotGraph.liveWsAgentsAllIdle).toContain("全空闲");

    // 5. P1 scroll hint helper
    expect(
      computeP1ScrollHintInfo({ total: 1, containerHeight: 50, contentHeight: 200 }),
    ).toBeNull();
    expect(computeP1ScrollHintInfo({ total: 3, containerHeight: 0, contentHeight: 0 })).toBeNull();
    expect(computeP1ScrollHintInfo({ total: 13, containerHeight: 0, contentHeight: 0 })).toEqual({
      shown: 4,
      total: 13,
    });
    expect(
      computeP1ScrollHintInfo({ total: 13, containerHeight: 360, contentHeight: 980 }),
    ).toMatchObject({ total: 13 });
    expect(
      computeP1ScrollHintInfo({ total: 13, containerHeight: 1000, contentHeight: 980 }),
    ).toBeNull();

    // 6. WCAG AA contrast boost for dim green accent on dark, light, and mid-gray surfaces (with rounding check)
    const boostedDark = ensureContrastColor("#16a34a", "#181a1b", 4.5);
    expect(computeContrastRatio(boostedDark, "#181a1b")).toBeGreaterThanOrEqual(4.5);
    const boostedLight = ensureContrastColor("#22c55e", "#ffffff", 4.5);
    expect(computeContrastRatio(boostedLight, "#ffffff")).toBeGreaterThanOrEqual(4.5);
    const boostedMidGray = ensureContrastColor("#777777", "#999999", 4.5);
    expect(computeContrastRatio(boostedMidGray, "#999999")).toBeGreaterThanOrEqual(4.5);
    const boostedMidDarkBg = ensureContrastColor("#555555", "#767676", 4.5);
    expect(computeContrastRatio(boostedMidDarkBg, "#767676")).toBeGreaterThanOrEqual(4.5);

    // 7. Adjacent sibling edge capsules stagger horizontally & clear node borders
    const dualFanPayload: BotGraphTopologyPayload = {
      ...prodLive,
      edges: [
        ...prodLive.edges,
        {
          edgeKey: "delegation:active:bot:acme-coord->bot:acme-ops",
          kind: "delegation",
          layer: "active",
          fromNodeKey: "bot:acme-coord",
          toNodeKey: "bot:acme-ops",
          count: 10,
          severity: "normal",
          rootTaskIds: [],
          items: [],
        },
        {
          edgeKey: "delegation:active:bot:acme-coord->bot:acme-eng",
          kind: "delegation",
          layer: "active",
          fromNodeKey: "bot:acme-coord",
          toNodeKey: "bot:acme-eng",
          count: 12,
          severity: "normal",
          rootTaskIds: [],
          items: [],
        },
      ],
    };
    const fanVisibleBots = dualFanPayload.bots.filter((b) =>
      ["acme-coord", "acme-ops", "acme-eng"].includes(b.botId),
    );
    const fanLayout = computeLiveGraphLayout({
      topology: dualFanPayload,
      visibleBots: fanVisibleBots,
      visibleWorkspaces: dualFanPayload.workspaceGroups,
      show30dOverlay: false,
      width: 960,
    });
    const cooRect = fanLayout.botRects.find((r) => r.nodeKey === "bot:acme-coord")!;
    const eOps = fanLayout.edgePaths.find(
      (e) => e.fromNodeKey === "bot:acme-coord" && e.toNodeKey === "bot:acme-ops",
    )!;
    const eEng = fanLayout.edgePaths.find(
      (e) => e.fromNodeKey === "bot:acme-coord" && e.toNodeKey === "bot:acme-eng",
    )!;
    expect(eOps.midX).not.toBe(eEng.midX);
    expect(eOps.midX).toBeGreaterThanOrEqual(cooRect.x + cooRect.width + 20);
    expect(eEng.midX).toBeGreaterThanOrEqual(cooRect.x + cooRect.width + 20);

    // 8. Live UI integration: duplicate subtitle hidden, workspace deduplicated, clickable blocked badge, truncated neutral pill, P1 overflow hint
    const uiPayload: BotGraphTopologyPayload = {
      ...preemptedPayload,
      truncated: {
        tasks: true,
        dispatches: true,
        delegations: true,
        triggerRuns: false,
        taskEvents: false,
      },
      bots: prodLive.bots.map((b) => {
        if (b.botId === "acme-ops") {
          return {
            ...b,
            name: "OPS",
            shortName: "OPS",
            status: "running" as const,
            needsReplyThreadCount: 5,
            outgoingSummary: { workspaceCount: 0, agentCount: 0, blockedCount: 3 },
          };
        }
        if (b.botId === "acme-coord") {
          return {
            ...b,
            name: " cto ",
            shortName: "CTO",
            outgoingSummary: {
              label: "8 进行中任务",
              activeTaskCount: 8,
              workspaceCount: 0,
              agentCount: 0,
              blockedCount: 0,
            },
          };
        }
        return b;
      }),
      tasks: [
        {
          nodeKey: "task:tsk_ops_blk_1",
          taskId: "tsk_ops_blk_1",
          rootTaskId: "tsk_acme_funnel",
          threadId: null,
          ownerBotId: "acme-ops",
          title: "Fix blocked deploy token",
          status: "blocked",
          driftState: "none",
          executorKind: "self",
          delegationDepth: 0,
          delegationDepthLimitReached: false,
          delegationRunCount: 0,
          reopenCount: 0,
          isExpanded: true,
        },
        {
          nodeKey: "task:tsk_ops_dup_child",
          taskId: "tsk_ops_dup_child",
          rootTaskId: "tsk_ops_dup_root",
          threadId: null,
          ownerBotId: "acme-ops",
          title: "OPS child task under own root",
          status: "blocked",
          driftState: "none",
          executorKind: "self",
          delegationDepth: 0,
          delegationDepthLimitReached: false,
          delegationRunCount: 0,
          reopenCount: 0,
          isExpanded: true,
        },
      ],
      rootTaskChoices: [
        ...prodLive.rootTaskChoices,
        {
          ...prodLive.rootTaskChoices[0]!,
          rootTaskId: "tsk_ops_own_zero_count",
          ownerBotId: "acme-ops",
          title: "OPS own blocked root (zero count)",
          status: "blocked",
          blockedTasks: 0,
        },
        {
          ...prodLive.rootTaskChoices[0]!,
          rootTaskId: "tsk_ops_own_counted",
          ownerBotId: "acme-ops",
          title: "OPS own blocked root (2 blocked)",
          status: "blocked",
          blockedTasks: 2,
        },
        {
          ...prodLive.rootTaskChoices[0]!,
          rootTaskId: "tsk_ops_dup_root",
          ownerBotId: "acme-ops",
          title: "OPS duplicate root should be hidden",
          status: "blocked",
          blockedTasks: 1,
        },
        { ...prodLive.rootTaskChoices[0]!, rootTaskId: "tsk_extra_4", title: "Extra task 4" },
        { ...prodLive.rootTaskChoices[0]!, rootTaskId: "tsk_extra_5", title: "Extra task 5" },
      ],
    };

    const reg = registerTeamCollabHost({
      hostId: "prb2-host",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async () => uiPayload,
      getBotTaskFlow: async (input) =>
        buildShowcaseBotTaskFlow("mac-studio-01", input.rootTaskIds ?? [input.rootTaskId!]),
    });

    try {
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "prb2-host", label: "Acme Studio" } as never}
            layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
            params={{ hostId: "prb2-host", actorMemberId: "alice" }}
          />,
        );
        await flush();
      });
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-graph-screen").props as {
            onLayout: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
          }
        ).onLayout({ nativeEvent: { layout: { width: 1440, height: 900 } } });
        await flush();
      });

      // Duplicate subtitles suppressed on OPS/OPS and " cto "/CTO
      expect(tree.root.findAll((n) => n.props?.testID === "bot-node-sub-acme-ops")).toHaveLength(0);
      expect(tree.root.findAll((n) => n.props?.testID === "bot-node-sub-acme-coord")).toHaveLength(
        0,
      );

      // Workspace card has no duplicate bottom-right agents badge and does not mix Idle + Settled
      expect(
        tree.root.findAll((n) => n.props?.testID === "ws-badge-out-ws-acme-funnel"),
      ).toHaveLength(0);
      const wsCardTokens = collectTextContent(
        findByTestIdUnique(tree.root, "graph-node-ws:ws-acme-funnel"),
      ).join(" ");
      expect(wsCardTokens).not.toContain("liveStatusSettled");
      const wsStatusBadgeTokens = collectTextContent(
        findByTestIdUnique(tree.root, "ws-badge-status-ws-acme-funnel"),
      ).join(" ");
      expect(wsStatusBadgeTokens).toContain("liveStatusSettled");

      // Truncated pill uses quiet neutral border (not bright amber statusWarning)
      const truncStyle = StyleSheet.flatten(
        findByTestIdUnique(tree.root, "bot-graph-truncated-pill").props.style as never,
      ) as { borderColor?: string };
      expect(truncStyle.borderColor).toBe(TEST_THEME.colors.border);

      // P1 overflow scroll hint visible for 5 root tasks
      expect(findByTestIdUnique(tree.root, "bot-live-p1-scroll-hint")).toBeDefined();

      // Clicking OPS's blocked badge opens the dedicated blocked drawer with blocked task
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-badge-out-acme-ops").props as {
            onPress: (ev?: { stopPropagation?: () => void }) => void;
          }
        ).onPress({ stopPropagation: vi.fn() });
        await flush();
      });
      const blockedDrawer = findByTestIdUnique(tree.root, "bot-graph-blocked-drawer-acme-ops");
      const blockedDrawerText = collectTextContent(blockedDrawer).join(" ");
      expect(blockedDrawerText).toContain("Fix blocked deploy token");
      // Cross-bot parent root (acme-eng's tsk_acme_funnel) must NOT leak into OPS's blocked drawer
      expect(blockedDrawerText).not.toContain("Acme Web checkout funnel migration");
      expect(
        blockedDrawer.findAll((n) => n.props?.testID === "bot-graph-blocked-root-tsk_acme_funnel"),
      ).toHaveLength(0);
      // Own root whose blocked child task is already shown must be deduplicated
      expect(
        blockedDrawer.findAll((n) => n.props?.testID === "bot-graph-blocked-root-tsk_ops_dup_root"),
      ).toHaveLength(0);
      // Own root with blockedTasks === 0 must not render bare "· 0"
      const zeroRootText = collectTextContent(
        findByTestIdUnique(blockedDrawer, "bot-graph-blocked-root-tsk_ops_own_zero_count"),
      ).join(" ");
      expect(zeroRootText).not.toContain("· 0");
      // Own root with blockedTasks > 0 renders localized unit
      const countedRootText = collectTextContent(
        findByTestIdUnique(blockedDrawer, "bot-graph-blocked-root-tsk_ops_own_counted"),
      ).join(" ");
      expect(countedRootText).toContain("liveOutSummaryBlocked");
      expect(countedRootText).toContain('"count":2');

      await act(async () => tree.unmount());
    } finally {
      reg.dispose();
    }
  });

  it("handles delegation_waiting, blockedByCalleeCount priority, and unread in live helpers", () => {
    const baseTopo = buildShowcaseBotTopology("mac-studio-01", { density: "prod", mode: "live" });
    const baseBot = baseTopo.bots[0]!;
    const calleeBot = {
      ...baseBot,
      botId: "bot-callee",
      nodeKey: "bot:bot-callee",
      status: "delegation_waiting" as const,
      waitingPermissionCount: 0,
      driftAlertTaskCount: 0,
      needsReplyThreadCount: 0,
      delegationWaitingCount: 1,
      blockedByCalleeCount: 0,
      unreadThreadCount: 0,
      activeTaskCount: 0,
      threadSummaries: [
        {
          threadId: "thr-del-1",
          botId: "bot-callee",
          agentId: "ag-del-1",
          title: "Delegated task",
          kind: "delegation" as const,
          lifecycleState: "active" as const,
          runtimeStatus: "delegation_waiting" as const,
          isPrimary: false,
          needsReply: false,
          waitingSince: "2026-12-01T10:00:00.000Z",
          waitingDurationMs: 60_000,
          lastActivityAt: "2026-12-01T10:01:00.000Z",
        },
      ],
      extraThreads: [],
    };
    const midHopBot = {
      ...calleeBot,
      botId: "bot-mid",
      nodeKey: "bot:bot-mid",
      blockedByCalleeCount: 1,
    };
    const unreadBot = {
      ...calleeBot,
      botId: "bot-unread",
      nodeKey: "bot:bot-unread",
      status: "unread" as const,
      delegationWaitingCount: 0,
      unreadThreadCount: 2,
      threadSummaries: [],
    };

    expect(
      extractLiveP0Items({ ...baseTopo, bots: [calleeBot, midHopBot, unreadBot] }),
    ).toHaveLength(0);
    expect(isSilentIdleBot(calleeBot, [])).toBe(false);
    expect(isSilentIdleBot(unreadBot, [])).toBe(false);
    expect(computeLiveBotCornerBadges({ bot: calleeBot, historyCount: 0 }).status).toEqual({
      kind: "upstream",
      count: 1,
    });
    expect(computeLiveBotCornerBadges({ bot: midHopBot, historyCount: 0 }).status).toEqual({
      kind: "downstream",
      count: 1,
    });
    const permBot = {
      ...calleeBot,
      botId: "bot-perm",
      nodeKey: "bot:bot-perm",
      status: "waiting_permission" as const,
      waitingPermissionCount: 1,
      delegationWaitingCount: 0,
      unreadThreadCount: 0,
      threadSummaries: [],
    };
    expect(computeLiveBotCornerBadges({ bot: permBot, historyCount: 0 }).status).toEqual({
      kind: "waiting_permission",
      count: 1,
    });
    expect(computeLiveBotCornerBadges({ bot: unreadBot, historyCount: 0 }).status).toEqual({
      kind: "unread",
      count: 2,
    });
  });
});
