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
  deriveTaskFlowBusinessStage,
  filterLiveWorkspaces,
  resolveLiveEdgeSemantic,
} from "../client/bot-graph-live-model.js";
import { BotGraphLiveView } from "../client/bot-graph-live-view.js";
import { BotGraphScreen } from "../client/bot-graph-screen.js";
import { registerTeamCollabHost } from "../client/host-registry.js";
import enLocale from "../client/locales/en.json" with { type: "json" };
import zhLocale from "../client/locales/zh-CN.json" with { type: "json" };
import { resetSidebarPreferencesForTests } from "../client/web.js";
import { buildShowcaseBotTaskFlow, buildShowcaseBotTopology } from "../preview/showcase.js";
import { collectTextContent, findByTestIdUnique, setPlatformOs } from "./helpers/rnw-test-utils.js";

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
          ? payload.bots.filter((b) => ["acme-coord", "acme-ops", "acme-eng"].includes(b.botId))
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

    // flat: parallel bots, no coordinator column
    expect(byArch.get("flat")!.inferred.archetype).toBe("flat");
    expect(byArch.get("flat")!.layout.archetype).toBe("flat");
    expect(byArch.get("flat")!.layout.columnCount).toBe(3);
    expect(byArch.get("flat")!.layout.columns.map((c) => c.role)).toEqual(["owner", "exec", "ws"]);
    expect(byArch.get("flat")!.layout.columns[1]!.labelVariant).toBe("parallel_exec");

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

    // hybrid: personal + shared team group boxes rendered
    expect(byArch.get("hybrid")!.inferred.archetype).toBe("hybrid");
    expect(byArch.get("hybrid")!.layout.archetype).toBe("hybrid");
    expect(byArch.get("hybrid")!.layout.groupBoxes.map((g) => g.kind)).toEqual([
      "personal",
      "team",
    ]);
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

    // Verify helper semantics mapping directly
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

    // Hybrid badge + personal & team bands visible
    expect(
      collectTextContent(findByTestIdUnique(tree.root, "bot-live-archetype-badge")).join(" "),
    ).toContain("botGraph.archetypeHybrid");
    expect(findByTestIdUnique(tree.root, "bot-live-group-personal")).toBeDefined();
    expect(findByTestIdUnique(tree.root, "bot-live-group-team")).toBeDefined();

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

      // Switch to office -> calm placeholder (no danger border/color)
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-graph-future-mode-office").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      const placeholder = findByTestIdUnique(tree.root, "bot-office-placeholder");
      const placeholderStyle = StyleSheet.flatten(placeholder.props.style as never) as {
        borderColor?: string;
      };
      expect(placeholderStyle.borderColor).not.toBe(TEST_THEME.colors.statusDanger);
      expect(
        collectTextContent(findByTestIdUnique(tree.root, "bot-office-phase3-badge")).join(" "),
      ).toContain("botGraph.officePlaceholderBadge");

      // Back button restores indicator immediately
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-office-back-btn").props as {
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
      expect(tree.root.findAll((n) => n.props?.testID === "bot-office-placeholder")).toHaveLength(
        0,
      );
      expect(findByTestIdUnique(tree.root, "bot-live-view")).toBeDefined();

      await act(async () => tree.unmount());
    } finally {
      reg.dispose();
    }
  });

  it("unifies 5 business stage labels across Live and Task Flow", () => {
    expect(deriveTaskFlowBusinessStage({ status: "pending" })).toBe("pending_confirm");
    expect(deriveTaskFlowBusinessStage({ status: "in_progress" })).toBe("in_progress");
    expect(deriveTaskFlowBusinessStage({ status: "waiting" })).toBe("pending_review");
    expect(deriveTaskFlowBusinessStage({ status: "in_progress", driftState: "needs_review" })).toBe(
      "pending_review",
    );
    expect(deriveTaskFlowBusinessStage({ status: "blocked" })).toBe("blocked");
    expect(deriveTaskFlowBusinessStage({ status: "done" })).toBe("done");
    expect(deriveTaskFlowBusinessStage({ status: "cancelled" })).toBe("done");

    const zh = zhLocale.botGraph;
    const en = enLocale.botGraph;
    expect([
      zh.liveStagePendingConfirm,
      zh.liveStageInProgress,
      zh.liveStagePendingReview,
      zh.liveStageBlocked,
      zh.liveStageDone,
    ]).toEqual(["待确认", "进行中", "待验收", "已阻塞", "已完成"]);
    expect([
      en.liveStagePendingConfirm,
      en.liveStageInProgress,
      en.liveStagePendingReview,
      en.liveStageBlocked,
      en.liveStageDone,
    ]).toEqual(["Pending", "In Progress", "Review", "Blocked", "Done"]);
  });

  it("enforces CMO glossary hygiene: EN has no CJK, ZH live keys have no Bot/Owner mixing, and fixtures have zero bare IDs", () => {
    const enBotGraph = enLocale.botGraph as Record<string, string>;
    Object.entries(enBotGraph).forEach(([key, val]) => {
      expect(CJK_RE.test(val), `EN key botGraph.${key} contains CJK: ${val}`).toBe(false);
    });

    const zhBotGraph = zhLocale.botGraph as Record<string, string>;
    const strictZhKeys = [
      "viewModeIndicator",
      "viewModeOffice",
      "officePlaceholderTitle",
      "officePlaceholderBadge",
      "officePlaceholderBody",
      "officeBackToIndicator",
      "archetypeSingle",
      "archetypeFlat",
      "archetypeHubSpoke",
      "archetypeHybrid",
      "liveColOwner",
      "liveColCoord",
      "liveColExec",
      "liveColParallelExec",
      "liveColSubagents",
      "liveOwnerRole",
      "liveShowIdleBots",
      "liveHideIdleBots",
      "liveFooterIdleBots",
      "liveFooterIdleBotsNamed",
      "liveFallbackBot",
      "liveBlockedDrawerOpenAll",
      "liveEdgeKindDelegate",
      "liveEdgeKindHandoff",
      "liveEdgeKindSubagent",
      "liveEdgeKindBlocked",
      "liveGroupPersonalCount",
      "liveGroupTeamCount",
      "liveChainHighlightSummary",
      "liveChainClearAction",
    ];
    strictZhKeys.forEach((key) => {
      const val = zhBotGraph[key] ?? "";
      expect(val.length, `Missing ZH key botGraph.${key}`).toBeGreaterThan(0);
      expect(/\b(Bot|Owner)\b/i.test(val), `ZH key botGraph.${key} mixes Bot/Owner: ${val}`).toBe(
        false,
      );
    });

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
});
