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
  type BotGraphTopologyEdge,
  type BotGraphTopologyPayload,
} from "../shared/contracts.js";
import {
  computeLiveGraphLayout,
  deriveRootTaskBusinessStage,
  filterCleanUpcomingSchedules,
  filterLiveWorkspaces,
  formatOutgoingSummaryLabel,
  sortRootTasksByUrgency,
} from "../client/bot-graph-live-model.js";
import { BotGraphDetailDrawer } from "../client/bot-graph-detail-drawer.js";
import { BotGraphScreen } from "../client/bot-graph-screen.js";
import { registerTeamCollabHost } from "../client/host-registry.js";
import { resetSidebarPreferencesForTests, updateSidebarPreferences } from "../client/web.js";
import { collectTextContent, findByTestIdUnique, setPlatformOs } from "./helpers/rnw-test-utils.js";
import { buildShowcaseBotTaskFlow, buildShowcaseBotTopology } from "../preview/showcase.js";

const TEST_THEME = previewHost.theme;

vi.mock("../client/messages.js", () => ({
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

      // Footer hiddenSummary pills: expand idle bots -> CMO & Curator appear
      expect(findByTestIdUnique(tree.root, "bot-live-footer-triggers")).toBeDefined();
      expect(findByTestIdUnique(tree.root, "bot-live-footer-empty-ws")).toBeDefined();
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-live-footer-idle-bots").props as {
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
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-graph-screen").props as {
            onLayout: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
          }
        ).onLayout({ nativeEvent: { layout: { width: 390, height: 844 } } });
        await flush();
      });
      const narrowHeaderStyle = StyleSheet.flatten(
        findByTestIdUnique(tree.root, "bot-live-canvas-header").props.style as never,
      ) as { flexDirection?: string };
      expect(narrowHeaderStyle.flexDirection).toBe("column");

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
});
