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
  sortRootTasksByUrgency,
} from "../client/bot-graph-live-model.js";
import { BotGraphScreen } from "../client/bot-graph-screen.js";
import { registerTeamCollabHost } from "../client/host-registry.js";
import { resetSidebarPreferencesForTests } from "../client/web.js";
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
    resetSidebarPreferencesForTests();
    setPlatformOs("web");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps topbar <= 2 rows, renders P0 action strip in non-empty and empty states, and opens bot drawer via Handle button", async () => {
    const prodLive = makeProdLive();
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

    let currentPayload = prodLive;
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

      // Strictly 2 topbar rows: row-1 + controls-row (P0 strip)
      expect(findByTestIdUnique(tree.root, "bot-graph-topbar-row-1")).toBeDefined();
      expect(findByTestIdUnique(tree.root, "bot-graph-controls-row")).toBeDefined();
      expect(findByTestIdUnique(tree.root, "bot-graph-p0-strip")).toBeDefined();
      expect(findByTestIdUnique(tree.root, "bot-graph-p0-item-acme-ops")).toBeDefined();
      expect(findByTestIdUnique(tree.root, "bot-graph-p0-item-acme-coord")).toBeDefined();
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

  it("renders four-corner badges, hides 30d badge by default, opens bot schedules drawer, sorts P1 honestly, and wires hiddenSummary footer jumps", async () => {
    const prodFull = buildShowcaseBotTopology("mac-studio-01", { density: "prod", mode: "full" });
    const prodLive = makeProdLive();
    // Feed prodLive (with 30d edge count on acme-ops so toggling 30d overlay shows badge)
    const liveWithHist: BotGraphTopologyPayload = {
      ...prodLive,
      edges: [
        ...prodLive.edges,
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

    const reg = registerTeamCollabHost({
      hostId: "prb-prod-host",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async (input) => (input?.mode === "live" ? liveWithHist : prodFull),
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

      // Toggle 30d overlay -> bot-badge-hist appears
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-live-overlay-30d-toggle").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      expect(
        collectTextContent(findByTestIdUnique(tree.root, "bot-badge-hist-acme-ops")).join(" "),
      ).toContain("14");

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
          tree.root.find((n) => n.props?.accessibilityLabel === "botGraph.tabTopology").props as {
            onPress: () => void;
          }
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
          tree.root.find((n) => n.props?.accessibilityLabel === "botGraph.tabTopology").props as {
            onPress: () => void;
          }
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
});
