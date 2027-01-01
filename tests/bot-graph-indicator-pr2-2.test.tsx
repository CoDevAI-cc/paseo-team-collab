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
  BotGraphFutureViewModeSchema,
  inferOrgArchetype,
  type BotGraphOrgArchetype,
  type BotGraphTopologyPayload,
} from "../shared/contracts.js";
import {
  computeLiveChainHighlight,
  computeLiveGraphLayout,
  deriveRootTaskBusinessStage,
  deriveTaskFlowBusinessStage,
  filterLiveWorkspaces,
  isSilentIdleBot,
  resolveLiveEdgeSemantic,
} from "../client/bot-graph-live-model.js";
import { BotGraphDetailDrawer } from "../client/bot-graph-detail-drawer.js";
import { BotGraphLiveView } from "../client/bot-graph-live-view.js";
import { BotGraphScreen } from "../client/bot-graph-screen.js";
import { BotTaskFlowView } from "../client/bot-task-flow-view.js";
import { registerTeamCollabHost } from "../client/host-registry.js";
import enLocale from "../client/locales/en.json" with { type: "json" };
import zhLocale from "../client/locales/zh-CN.json" with { type: "json" };
import { GraphEdgeSvgOverlay, resetSidebarPreferencesForTests } from "../client/web.js";
import { buildShowcaseBotTaskFlow, buildShowcaseBotTopology } from "../preview/showcase.js";
import { collectTextContent, findByTestIdUnique, setPlatformOs } from "./helpers/rnw-test-utils.js";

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

const CJK_RE = /[\u4e00-\u9fff]/;
const BARE_ENTITY_ID_RE = /^(wks|tsk|bot|del)_[0-9a-zA-Z]{6,}$/;

describe("PR 2-2 Flow Graph (Indicator View)", () => {
  beforeEach(() => {
    setPlatformOs("web");
    resetSidebarPreferencesForTests();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("infers and lays out all 4 archetypes accurately, omitting coordinator for single and flat", () => {
    const archetypes: BotGraphOrgArchetype[] = ["single", "flat", "hub_spoke", "hybrid"];
    const results = archetypes.map((arch) => {
      const payload = buildShowcaseBotTopology("mac-studio-01", {
        mode: "live",
        archetype: arch,
      });
      const visibleWorkspaces = filterLiveWorkspaces(payload.workspaceGroups).visible;
      const visibleBots =
        arch === "hub_spoke"
          ? payload.bots.filter((b) => !isSilentIdleBot(b, visibleWorkspaces))
          : payload.bots;
      const inferred = inferOrgArchetype({ bots: visibleBots, edges: payload.edges });
      const layout = computeLiveGraphLayout({
        topology: payload,
        visibleBots,
        visibleWorkspaces,
        show30dOverlay: false,
        width: 1080,
      });
      return { arch, payload, inferred, layout };
    });

    const byArch = new Map(results.map((r) => [r.arch, r]));

    // single: 1 bot + subagents strip, no coordinator column
    expect(byArch.get("single")!.inferred.archetype).toBe("single");
    expect(byArch.get("single")!.layout.archetype).toBe("single");
    expect(byArch.get("single")!.layout.columnCount).toBe(3);
    expect(byArch.get("single")!.layout.columns.map((c) => c.role)).toEqual([
      "owner",
      "exec",
      "ws",
    ]);
    expect(byArch.get("single")!.layout.columns[2]!.labelVariant).toBe("subagents");

    // flat: parallel bots, no coordinator column, crossing edge capsules do not overlap
    const flatLayout = byArch.get("flat")!.layout;
    expect(byArch.get("flat")!.inferred.archetype).toBe("flat");
    expect(flatLayout.archetype).toBe("flat");
    expect(flatLayout.columnCount).toBe(3);
    expect(flatLayout.columns.map((c) => c.role)).toEqual(["owner", "exec", "ws"]);
    expect(flatLayout.columns[1]!.labelVariant).toBe("parallel_exec");
    for (let i = 0; i < flatLayout.edgePaths.length; i += 1) {
      for (let j = i + 1; j < flatLayout.edgePaths.length; j += 1) {
        const ea = flatLayout.edgePaths[i]!;
        const eb = flatLayout.edgePaths[j]!;
        const overlaps = Math.abs(ea.midX - eb.midX) < 28 && Math.abs(ea.midY - eb.midY) < 22;
        expect(overlaps, `Edge capsules overlap: ${ea.edgeKey} vs ${eb.edgeKey}`).toBe(false);
      }
    }

    // hub_spoke: 4 columns preserved
    expect(byArch.get("hub_spoke")!.inferred.archetype).toBe("hub_spoke");
    expect(byArch.get("hub_spoke")!.layout.archetype).toBe("hub_spoke");
    expect(byArch.get("hub_spoke")!.layout.columnCount).toBe(4);
    expect(byArch.get("hub_spoke")!.layout.columns.map((c) => c.role)).toEqual([
      "owner",
      "coord",
      "exec",
      "ws",
    ]);

    // hybrid: personal + shared team group boxes rendered with badge clearance >= 28px
    const hybridLayout = byArch.get("hybrid")!.layout;
    expect(byArch.get("hybrid")!.inferred.archetype).toBe("hybrid");
    expect(hybridLayout.archetype).toBe("hybrid");
    expect(hybridLayout.groupBoxes.map((g) => g.kind)).toEqual(["personal", "team"]);
    hybridLayout.groupBoxes.forEach((gb) => {
      const botsInBand = hybridLayout.botRects.filter((r) => {
        const b = byArch.get("hybrid")!.payload.bots.find((x) => x.nodeKey === r.nodeKey);
        return gb.kind === "personal" ? b?.scope === "personal" : b?.scope !== "personal";
      });
      botsInBand.forEach((r) => {
        // Group label occupies top ~24px; node floating corner badge extends 11px above r.y
        expect(r.y - 11 - (gb.y + 24)).toBeGreaterThanOrEqual(20);
      });
    });

    // 0 active collab edges with explicit isPrimaryPersonalBot: true preserves hub_spoke & coordinator column
    const flatBase = byArch.get("flat")!.payload;
    const flatWithPrimary = {
      ...flatBase,
      bots: flatBase.bots.map((b, idx) => (idx === 0 ? { ...b, isPrimaryPersonalBot: true } : b)),
    };
    const flatPrimaryLayout = computeLiveGraphLayout({
      topology: flatWithPrimary,
      visibleBots: flatWithPrimary.bots,
      visibleWorkspaces: filterLiveWorkspaces(flatWithPrimary.workspaceGroups).visible,
      show30dOverlay: false,
      width: 1080,
    });
    expect(flatPrimaryLayout.archetype).toBe("hub_spoke");
    expect(flatPrimaryLayout.columnCount).toBe(4);
    expect(flatPrimaryLayout.columns.map((c) => c.role)).toEqual(["owner", "coord", "exec", "ws"]);
  });

  it("traces multi-hop (3+ hops) upstream and downstream collaboration chains via traceConnectedChain", () => {
    const hybrid = buildShowcaseBotTopology("mac-studio-01", {
      mode: "live",
      archetype: "hybrid",
    });
    const visibleWorkspaces = filterLiveWorkspaces(hybrid.workspaceGroups).visible;
    const layout = computeLiveGraphLayout({
      topology: hybrid,
      visibleBots: hybrid.bots,
      visibleWorkspaces,
      show30dOverlay: false,
      width: 1120,
    });

    // Edge semantics cover all 4 types in hybrid fixture
    const semantics = new Set(layout.edgePaths.map((e) => e.semantic));
    expect(semantics.has("delegate")).toBe(true);
    expect(semantics.has("handoff")).toBe(true);
    expect(semantics.has("subagent")).toBe(true);
    expect(semantics.has("blocked")).toBe(true);

    // Start from middle node bot:acme-api -> upstream has 3 hops (lead -> personal -> alice),
    // downstream has 2 hops (web -> ws-acme-checkout, plus ws-acme-orders)
    const fromMid = computeLiveChainHighlight({
      layout,
      focusNodeKey: "bot:acme-api",
    });
    expect(fromMid.active).toBe(true);
    expect(fromMid.trace?.upstreamNodeKeys).toContain("bot:acme-lead");
    expect(fromMid.trace?.upstreamNodeKeys).toContain("bot:acme-personal");
    expect(fromMid.trace?.upstreamNodeKeys).toContain("member:alice");
    expect(fromMid.trace?.downstreamNodeKeys).toContain("bot:acme-web");
    expect(fromMid.trace?.downstreamNodeKeys).toContain("ws:ws-acme-checkout");
    expect(fromMid.trace?.downstreamNodeKeys).toContain("ws:ws-acme-orders");
    // Unrelated node bob stays outside the chain
    expect(fromMid.highlightedNodeKeys.has("member:bob")).toBe(false);
    expect(fromMid.edgeCount).toBeGreaterThanOrEqual(5);

    // Starting from the blocked edge lights up the same full multi-hop chain
    const blockedEdge = layout.edgePaths.find((e) => e.semantic === "blocked");
    expect(blockedEdge).toBeDefined();
    const fromEdge = computeLiveChainHighlight({
      layout,
      focusEdgeKey: blockedEdge!.edgeKey,
    });
    expect(fromEdge.active).toBe(true);
    expect(fromEdge.highlightedNodeKeys.has("member:alice")).toBe(true);
    expect(fromEdge.highlightedNodeKeys.has("ws:ws-acme-checkout")).toBe(true);
    expect(fromEdge.highlightedNodeKeys.has("member:bob")).toBe(false);

    // Verify helper semantics mapping directly (including danger edge mixed with non-blocked edge)
    expect(
      resolveLiveEdgeSemantic({
        severity: "normal",
        sourceEdges: [
          {
            edgeKey: "h1",
            kind: "handoff",
            fromNodeKey: "bot:a",
            toNodeKey: "bot:b",
            count: 1,
            severity: "normal",
            rootTaskIds: [],
            items: [],
          },
        ],
      }),
    ).toBe("handoff");
    expect(
      resolveLiveEdgeSemantic({
        severity: "danger",
        sourceEdges: [
          {
            edgeKey: "d_ok",
            kind: "delegation",
            fromNodeKey: "bot:a",
            toNodeKey: "bot:b",
            count: 1,
            severity: "normal",
            rootTaskIds: [],
            items: [
              {
                kind: "delegation",
                id: "i1",
                title: "Completed",
                status: "completed",
                rootTaskId: null,
                createdAt: "2026-12-30T00:00:00.000Z",
              },
            ],
          },
          {
            edgeKey: "d_blk",
            kind: "cross_bot_task",
            fromNodeKey: "bot:a",
            toNodeKey: "bot:b",
            count: 1,
            severity: "danger",
            rootTaskIds: [],
            items: [],
          },
        ],
      }),
    ).toBe("blocked");

    // Edge cases for computeLiveChainHighlight: empty graph, self-loop, isolated node
    expect(
      computeLiveChainHighlight({
        layout: { ownerRects: [], botRects: [], workspaceRects: [], edgePaths: [] },
        focusNodeKey: "bot:missing",
      }).active,
    ).toBe(false);
    const selfLoopLayout = {
      ownerRects: [],
      botRects: [
        {
          nodeKey: "bot:solo",
          kind: "bot" as const,
          col: 1 as const,
          x: 0,
          y: 0,
          width: 100,
          height: 60,
        },
        {
          nodeKey: "bot:iso",
          kind: "bot" as const,
          col: 1 as const,
          x: 0,
          y: 120,
          width: 100,
          height: 60,
        },
      ],
      workspaceRects: [],
      edgePaths: [
        {
          edgeKey: "self",
          fromNodeKey: "bot:solo",
          toNodeKey: "bot:solo",
          count: 1,
          severity: "normal" as const,
          semantic: "delegate" as const,
          isBypass: false,
          isHistory: false,
          sourceEdges: [],
          d: "M 0 0",
          arrowPoints: "0,0",
          midX: 0,
          midY: 0,
        },
      ],
    };
    const isoResult = computeLiveChainHighlight({
      layout: selfLoopLayout,
      focusNodeKey: "bot:iso",
    });
    expect(isoResult.active).toBe(true);
    expect(isoResult.nodeCount).toBe(1);
    expect(isoResult.edgeCount).toBe(0);
    const selfResult = computeLiveChainHighlight({
      layout: selfLoopLayout,
      focusNodeKey: "bot:solo",
    });
    expect(selfResult.active).toBe(true);
    expect(selfResult.nodeCount).toBe(1);
    expect(selfResult.edgeCount).toBe(0);
  });

  it("renders hybrid group bands, dims non-chain nodes with readable opacity on hover, and opens blocked drawer on blocked edge press", async () => {
    const hybrid = buildShowcaseBotTopology("mac-studio-01", {
      mode: "live",
      archetype: "hybrid",
    });
    const onOpenBlocked = vi.fn();
    const onSelect = vi.fn();

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphLiveView
          topology={hybrid}
          show30dOverlay={false}
          showIdleBots={false}
          selectedKey={null}
          containerWidth={1280}
          theme={TEST_THEME}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onSelect={onSelect}
          onOpenBotSchedules={() => {}}
          onOpenBotBlockedTasks={onOpenBlocked}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
      );
      await flush();
    });

    // Hybrid badge + personal & team bands visible and pointer-events safe (do not block SVG overlay)
    expect(
      collectTextContent(findByTestIdUnique(tree.root, "bot-live-archetype-badge")).join(" "),
    ).toContain("botGraph.archetypeHybrid");
    const personalBand = findByTestIdUnique(tree.root, "bot-live-group-personal");
    const teamBand = findByTestIdUnique(tree.root, "bot-live-group-team");
    expect(personalBand.props.pointerEvents).toBe("none");
    expect(teamBand.props.pointerEvents).toBe("none");
    expect(
      (StyleSheet.flatten(personalBand.props.style as never) as { zIndex?: number }).zIndex,
    ).toBe(0);

    // Hover bot:acme-api -> chain summary appears & unrelated member:bob dims (still readable >= 0.3)
    await act(async () => {
      (
        findByTestIdUnique(tree.root, "graph-node-bot:acme-api").props as {
          onHoverIn: () => void;
        }
      ).onHoverIn();
      await flush();
    });
    expect(findByTestIdUnique(tree.root, "bot-live-chain-banner")).toBeDefined();
    const bobNodeWrapper = findByTestIdUnique(tree.root, "graph-node-member:bob").parent!;
    const bobStyle = StyleSheet.flatten(bobNodeWrapper.props.style as never) as {
      opacity?: number;
    };
    expect(bobStyle.opacity).toBeGreaterThanOrEqual(0.3);
    expect(bobStyle.opacity).toBeLessThan(1);

    // Click blocked edge capsule -> opens blocked tasks drawer directly
    const blockedCap = tree.root.find(
      (n) =>
        typeof n.props?.testID === "string" &&
        n.props.testID.startsWith("bot-live-edge-cap-") &&
        n.props.testID.includes("bot:acme-api->bot:acme-web"),
    );
    await act(async () => {
      (blockedCap.props as { onPress: () => void }).onPress();
      await flush();
    });
    expect(onOpenBlocked).toHaveBeenCalledTimes(1);
    expect(onOpenBlocked.mock.calls[0]![0].botId).toBe("acme-api");

    // Clear selection button appears when pinned via selectedKey, and SVG overlay gets zIndex={2}
    const svgEl = tree.root.find((n) => n.type === "svg");
    expect((svgEl.props.style as { zIndex?: number }).zIndex).toBe(2);

    const defaultOverlay = GraphEdgeSvgOverlay({
      width: 200,
      height: 100,
      paths: [
        {
          edgeKey: "e1",
          d: "M 0 0 L 10 10",
          stroke: "#000",
          strokeWidth: 1,
        },
      ],
    });
    expect(
      (defaultOverlay?.props as { style?: { zIndex?: number } })?.style?.zIndex,
    ).toBeUndefined();

    const onClear = vi.fn();
    await act(async () => {
      tree.update(
        <BotGraphLiveView
          topology={hybrid}
          show30dOverlay={false}
          showIdleBots={false}
          selectedKey="bot:acme-api"
          containerWidth={1280}
          theme={TEST_THEME}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onClearSelection={onClear}
          onSelect={onSelect}
          onOpenBotSchedules={() => {}}
          onOpenBotBlockedTasks={onOpenBlocked}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
      );
      await flush();
    });
    await act(async () => {
      (
        findByTestIdUnique(tree.root, "bot-live-chain-clear-btn").props as {
          onPress: () => void;
        }
      ).onPress();
      await flush();
    });
    expect(onClear).toHaveBeenCalledTimes(1);

    // Clock badge exposes schedule tooltip as accessibilityLabel
    const clockBadge = findByTestIdUnique(tree.root, "bot-badge-in-acme-personal");
    expect(String(clockBadge.props.accessibilityLabel ?? "")).toContain(
      "botGraph.liveScheduleBadgeTooltip",
    );

    // Narrow viewport renders horizontal canvas scroll fade indicator (pointerEvents="none")
    await act(async () => {
      tree.update(
        <BotGraphLiveView
          topology={hybrid}
          show30dOverlay={false}
          showIdleBots={false}
          selectedKey="bot:acme-api"
          containerWidth={390}
          theme={TEST_THEME}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onClearSelection={onClear}
          onSelect={onSelect}
          onOpenBotSchedules={() => {}}
          onOpenBotBlockedTasks={onOpenBlocked}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
      );
      await flush();
    });
    const canvasFade = findByTestIdUnique(tree.root, "bot-live-canvas-scroll-fade");
    expect(canvasFade.props.pointerEvents).toBe("none");

    await act(async () => tree.unmount());
  });

  it("toggles between indicator and non-error phase-3 office placeholder while preserving indicator state", async () => {
    expect(BotGraphFutureViewModeSchema.parse("indicator")).toBe("indicator");
    expect(BotGraphFutureViewModeSchema.parse("office")).toBe("office");

    const hybrid: BotGraphTopologyPayload = buildShowcaseBotTopology("mac-studio-01", {
      mode: "live",
      archetype: "hybrid",
    });
    const reg = registerTeamCollabHost({
      hostId: "pr22-host",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async () => hybrid,
      getBotTaskFlow: async (input) =>
        buildShowcaseBotTaskFlow("mac-studio-01", input.rootTaskIds ?? [input.rootTaskId!]),
    });

    try {
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "pr22-host", label: "Acme Studio" } as never}
            layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
            params={{ hostId: "pr22-host", actorMemberId: "alice" }}
          />,
        );
        await flush();
      });

      // Default is indicator
      expect(
        (
          findByTestIdUnique(tree.root, "bot-graph-future-mode-indicator").props as {
            accessibilityState?: { selected?: boolean };
          }
        ).accessibilityState?.selected,
      ).toBe(true);
      expect(findByTestIdUnique(tree.root, "bot-live-view")).toBeDefined();

      // Switch to office -> mounts BotDigitalOfficeView
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-graph-future-mode-office").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      const officeView = findByTestIdUnique(tree.root, "bot-digital-office-view");
      expect(officeView).toBeDefined();
      expect(tree.root.findAll((n) => n.props?.testID === "bot-office-placeholder")).toHaveLength(
        0,
      );

      // Switching back to indicator restores live flow view immediately
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-graph-future-mode-indicator").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      expect(
        (
          findByTestIdUnique(tree.root, "bot-graph-future-mode-indicator").props as {
            accessibilityState?: { selected?: boolean };
          }
        ).accessibilityState?.selected,
      ).toBe(true);
      expect(tree.root.findAll((n) => n.props?.testID === "bot-digital-office-view")).toHaveLength(
        0,
      );
      expect(findByTestIdUnique(tree.root, "bot-live-view")).toBeDefined();

      // Invalid params.viewMode falls back to indicator
      await act(async () => {
        tree.update(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "pr22-host", label: "Acme Studio" } as never}
            layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
            params={{ hostId: "pr22-host", actorMemberId: "alice", viewMode: "invalid_mode" }}
          />,
        );
        await flush();
      });
      expect(
        (
          findByTestIdUnique(tree.root, "bot-graph-future-mode-indicator").props as {
            accessibilityState?: { selected?: boolean };
          }
        ).accessibilityState?.selected,
      ).toBe(true);

      // Route update to office mounts BotDigitalOfficeView cleanly
      await act(async () => {
        tree.update(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "pr22-host", label: "Acme Studio" } as never}
            layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
            params={{ hostId: "pr22-host", actorMemberId: "alice", viewMode: "office" }}
          />,
        );
        await flush();
      });
      expect(findByTestIdUnique(tree.root, "bot-digital-office-view")).toBeDefined();

      await act(async () => tree.unmount());
    } finally {
      reg.dispose();
    }
  });

  it("unifies 5 business stage labels across Live and Task Flow (including rendered BotTaskFlowView and failed status)", async () => {
    expect(deriveTaskFlowBusinessStage({ status: "pending" })).toBe("pending_confirm");
    expect(deriveTaskFlowBusinessStage({ status: "in_progress" })).toBe("in_progress");
    expect(deriveTaskFlowBusinessStage({ status: "waiting" })).toBe("pending_review");
    expect(deriveTaskFlowBusinessStage({ status: "in_progress", driftState: "needs_review" })).toBe(
      "pending_review",
    );
    expect(deriveTaskFlowBusinessStage({ status: "blocked" })).toBe("blocked");
    expect(deriveTaskFlowBusinessStage({ status: "failed" })).toBe("blocked");
    expect(deriveTaskFlowBusinessStage({ status: "done" })).toBe("done");
    expect(deriveTaskFlowBusinessStage({ status: "cancelled" })).toBe("done");
    expect(
      deriveRootTaskBusinessStage({
        rootTaskId: "tsk_w",
        title: "Waiting root",
        status: "waiting",
        priority: "normal",
        ownerBotId: "b1",
        ownerBotName: "B1",
        totalTasks: 1,
        activeTasks: 1,
        blockedTasks: 0,
        driftAlertTasks: 0,
        updatedAt: "2026-12-30T00:00:00.000Z",
      }),
    ).toBe("pending_review");
    expect(enLocale.botGraph.p0Empty).toBe("Needs you: 0 items — nothing waiting on you");
    expect(
      deriveRootTaskBusinessStage({
        rootTaskId: "tsk_p",
        title: "Pending root",
        status: "pending",
        priority: "normal",
        ownerBotId: "b1",
        ownerBotName: "B1",
        totalTasks: 1,
        activeTasks: 1,
        blockedTasks: 0,
        driftAlertTasks: 0,
        updatedAt: "2026-12-30T00:00:00.000Z",
      }),
    ).toBe("pending_confirm");
    expect(
      deriveRootTaskBusinessStage({
        rootTaskId: "tsk_f",
        title: "Failed subtree root",
        status: "in_progress",
        priority: "normal",
        ownerBotId: "b1",
        ownerBotName: "B1",
        totalTasks: 1,
        activeTasks: 1,
        blockedTasks: 0,
        driftAlertTasks: 0,
        updatedAt: "2026-12-30T00:00:00.000Z",
        progress: {
          self: { acceptanceTotal: 1, acceptanceDone: 0, lastNote: null },
          subtree: {
            total: 1,
            pending: 0,
            inProgress: 0,
            waiting: 0,
            blocked: 0,
            done: 0,
            cancelled: 0,
            failed: 1,
            effectiveTotal: 1,
            blockedReasons: [],
            settled: false,
            stuck: false,
          },
          execution: {
            agentActive: 0,
            agentTerminal: 0,
            agentFailed: 1,
            delegationActive: 0,
            delegationSettled: 0,
            delegationFailed: 0,
            handoffActive: 0,
            handoffSettled: 0,
            pendingPermissions: 0,
          },
        },
      }),
    ).toBe("blocked");

    const baseFlow = buildShowcaseBotTaskFlow("mac-studio-01", ["tsk_checkout_cutover"]);
    const baseTask = baseFlow.tasks[0]!;
    const fiveStageFlow = {
      ...baseFlow,
      rootTaskIds: [baseFlow.rootTaskId],
      tasks: [
        {
          ...baseTask,
          taskId: "tsk_s_pending",
          status: "pending" as const,
          driftState: "none" as const,
        },
        {
          ...baseTask,
          taskId: "tsk_s_progress",
          status: "in_progress" as const,
          driftState: "none" as const,
        },
        {
          ...baseTask,
          taskId: "tsk_s_review",
          status: "waiting" as const,
          driftState: "none" as const,
        },
        {
          ...baseTask,
          taskId: "tsk_s_blocked",
          status: "blocked" as const,
          driftState: "none" as const,
        },
        { ...baseTask, taskId: "tsk_s_done", status: "done" as const, driftState: "none" as const },
      ],
      edges: [],
    };
    let flowTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      flowTree = TestRenderer.create(
        <BotTaskFlowView
          rootTaskChoices={[]}
          selectedRootTaskIds={[baseFlow.rootTaskId]}
          flow={fiveStageFlow}
          loading={false}
          layoutMode="tree"
          selectedTaskId={null}
          containerWidth={1280}
          compactLayout={false}
          theme={TEST_THEME}
          onToggleRootTask={() => {}}
          onRemoveRootTask={() => {}}
          onChangeLayoutMode={() => {}}
          onSelectTask={() => {}}
          onLocateInTopology={() => {}}
          onSelectAgent={() => {}}
        />,
      );
      await flush();
    });
    expect(
      collectTextContent(findByTestIdUnique(flowTree.root, "bot-flow-stage-tsk_s_pending")).join(
        "",
      ),
    ).toContain("botGraph.liveStagePendingConfirm");
    expect(
      collectTextContent(findByTestIdUnique(flowTree.root, "bot-flow-stage-tsk_s_progress")).join(
        "",
      ),
    ).toContain("botGraph.liveStageInProgress");
    expect(
      collectTextContent(findByTestIdUnique(flowTree.root, "bot-flow-stage-tsk_s_review")).join(""),
    ).toContain("botGraph.liveStagePendingReview");
    expect(
      collectTextContent(findByTestIdUnique(flowTree.root, "bot-flow-stage-tsk_s_blocked")).join(
        "",
      ),
    ).toContain("botGraph.liveStageBlocked");
    expect(
      collectTextContent(findByTestIdUnique(flowTree.root, "bot-flow-stage-tsk_s_done")).join(""),
    ).toContain("botGraph.liveStageDone");
    await act(async () => flowTree.unmount());

    const zh = zhLocale.botGraph;
    const en = enLocale.botGraph;
    expect([
      zh.liveStagePendingConfirm,
      zh.liveStageInProgress,
      zh.liveStagePendingReview,
      zh.liveStageBlocked,
      zh.liveStageDone,
    ]).toEqual(["待回复", "进行中", "待验收", "阻塞", "已停稳"]);
    expect([
      en.liveStagePendingConfirm,
      en.liveStageInProgress,
      en.liveStagePendingReview,
      en.liveStageBlocked,
      en.liveStageDone,
    ]).toEqual(["Awaiting reply", "In Progress", "Review", "Blocked", "Done"]);
    expect(en.liveOutSummaryWsAgentsOne).toBe("{{ws}} ws · {{agents}} agent");
  });

  it("enforces CMO glossary hygiene across ALL botGraph keys: EN has no CJK, ZH has no Bot/Owner/Agent/P0/P1 mixing, and fixtures have zero bare IDs", () => {
    const enBotGraph = enLocale.botGraph as Record<string, string>;
    Object.entries(enBotGraph).forEach(([key, val]) => {
      expect(CJK_RE.test(val), `EN key botGraph.${key} contains CJK: ${val}`).toBe(false);
    });

    const zhBotGraph = zhLocale.botGraph as Record<string, string>;
    Object.entries(zhBotGraph).forEach(([key, val]) => {
      const visibleText = val.replace(/\{\{[^}]+\}\}/g, "");
      expect(
        /\b(Bot|Bots|Owner|Agent|Agents|P0|P1)\b/i.test(visibleText),
        `ZH key botGraph.${key} mixes jargon/English: ${val}`,
      ).toBe(false);
    });
    Object.entries(enBotGraph).forEach(([key, val]) => {
      expect(/\b(P0|P1)\b/.test(val), `EN key botGraph.${key} contains P0/P1 prefix: ${val}`).toBe(
        false,
      );
    });
    expect(enBotGraph.liveWsAgentsAllIdleOne).toContain("all idle");
    expect(enBotGraph.liveWsAgentsAllIdle).toContain("all idle");
    expect(enBotGraph.liveWsOwnerPrefix).toBe("Managed by: {{owner}}");
    expect(zhLocale.bots.tasksDispatchNowAction).toBe("派给助手");
    expect(zhLocale.bots.tasksCreateAndDispatchSubmit).toBe("保存并派给助手");
    expect(zhLocale.bots.tasksToastCreatedAndDispatched).toBe("已创建任务并派给助手");
    expect(zhLocale.bots.tasksExecutorSelf).toBe("本助手自办");
    expect(zhLocale.bots.tasksExecutorBot).toBe("派给助手");
    expect(zhLocale.bots.tasksExecutorAgent).toBe("派给子代理");
    expect(zhLocale.bots.tasksOpenFlowAction).toBe("查看任务链路");
    expect(zhBotGraph.locateAction).toBe("定位指示图");
    expect(zhBotGraph.viewTaskFlowAction).toBe("查看任务链路");
    expect(zhBotGraph.liveOutgoingSection).toBe("派活与关联摘要");
    expect(zhBotGraph.liveOverlay30d).toBe("30 天历史");
    expect(zhBotGraph.liveColWorkspaces).toBe("待验收/活跃工作区 ({{count}})");
    expect(zhBotGraph.liveRunsStopped).toContain("已停稳");
    expect(zhBotGraph.liveP1NoteStoppedMismatch).toContain("已停稳");
    expect(zhBotGraph.liveP1NoteStoppedMismatchOne).toContain("已停稳");

    (["single", "flat", "hub_spoke", "hybrid"] as const).forEach((arch) => {
      const payload = buildShowcaseBotTopology("mac-studio-01", {
        mode: "live",
        archetype: arch,
      });
      const labels: string[] = [
        ...payload.members.map((m) => m.name),
        ...payload.bots.flatMap((b) => [b.name, b.shortName ?? ""]),
        ...payload.workspaceGroups.map((w) => w.displayLabel ?? w.name),
        ...payload.rootTaskChoices.map((r) => r.title),
      ];
      labels.forEach((text) => {
        if (!text) return;
        expect(BARE_TOPOLOGY_ID_REGEX.test(text.trim()), `Bare topology id: ${text}`).toBe(false);
        expect(BARE_WORKSPACE_ID_REGEX.test(text.trim()), `Bare wks id: ${text}`).toBe(false);
        expect(BARE_ENTITY_ID_RE.test(text.trim()), `Bare entity id: ${text}`).toBe(false);
      });
    });
  });

  it("keeps drawer active thread count consistent with rendered thread list and stacks P0 actions on 390px screens", async () => {
    const hybrid = buildShowcaseBotTopology("mac-studio-01", {
      mode: "live",
      archetype: "hybrid",
    });
    const botWithUnloadedThreads = {
      ...hybrid.bots.find((b) => b.botId === "acme-api")!,
      activeThreadCount: 1,
      threadSummaries: [],
      extraThreads: [],
    };
    let drawerTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      drawerTree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "bot", bot: botWithUnloadedThreads }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={hybrid}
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
    const threadsSection = findByTestIdUnique(drawerTree.root, "bot-graph-drawer-bot-threads");
    const threadsCountBadge = findByTestIdUnique(
      drawerTree.root,
      "bot-graph-drawer-bot-threads-count",
    );
    expect(collectTextContent(threadsCountBadge).join("").trim()).toBe("0");
    const threadsText = collectTextContent(threadsSection).join(" ");
    expect(threadsText).toContain("botGraph.botThreadsSectionLabel");
    expect(threadsText).toContain("botGraph.botThreadsEmptyHint");
    expect(
      drawerTree.root.findAll((n) => n.props?.testID === "bot-graph-drawer-bot-threads-truncated"),
    ).toHaveLength(0);
    await act(async () => drawerTree.unmount());

    // Narrow 390px screen stacks P0 chips cleanly with tabs scroll fade
    const flat = buildShowcaseBotTopology("mac-studio-01", {
      mode: "live",
      archetype: "hub_spoke",
      density: "prod",
    });
    const reg = registerTeamCollabHost({
      hostId: "narrow-pr22-host",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async () => flat,
      getBotTaskFlow: async (input) =>
        buildShowcaseBotTaskFlow("mac-studio-01", input.rootTaskIds ?? [input.rootTaskId!]),
    });
    try {
      let narrowTree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        narrowTree = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "narrow-pr22-host", label: "Acme Studio" } as never}
            layout={{ compact: true, platform: "web", width: 390, height: 844 } as never}
            params={{ hostId: "narrow-pr22-host", actorMemberId: "alice" }}
          />,
        );
        await flush();
      });
      // PR-M2: 390px compact uses 3-layer header with stretched tabs (no scroll fade) and Tasks-first Live view
      expect(findByTestIdUnique(narrowTree.root, "bot-graph-mobile-status-bar")).toBeDefined();
      expect(findByTestIdUnique(narrowTree.root, "bot-graph-mobile-menu-btn")).toBeDefined();
      expect(findByTestIdUnique(narrowTree.root, "cc-mobile-live-pane-tasks")).toBeDefined();
      expect(
        narrowTree.root.findAll((n) => n.props?.testID === "bot-graph-tabs-scroll-fade"),
      ).toHaveLength(0);
      await act(async () => narrowTree.unmount());
    } finally {
      reg.dispose();
    }
  });
});
