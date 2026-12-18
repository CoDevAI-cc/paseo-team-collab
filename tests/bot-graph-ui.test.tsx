import React, { act } from "react";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as previewHost from "../preview/host.js";

const toastMocks = vi.hoisted(() => ({
  show: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

const openExternalUrlMock = vi.hoisted(() => vi.fn());
const copyTextMock = vi.hoisted(() => vi.fn());

type PreviewHostModule = typeof import("../preview/host.js");
const hostModuleBox = vi.hoisted(() => ({ current: null as PreviewHostModule | null }));
hostModuleBox.current = previewHost;

vi.mock("@getpaseo/plugin/client", async () => {
  const utils = await import("./helpers/rnw-test-utils.js");
  return {
    ...utils.createBotUiClientMock({ hostModuleBox }),
    openExternalUrl: openExternalUrlMock,
  };
});

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  const utils = await import("./helpers/rnw-test-utils.js");
  return {
    ...utils.createBotUiComponentsMock(ReactMod, RnMod, toastMocks),
    copyText: copyTextMock,
  };
});

import { BotGraphScreen } from "../client/bot-graph-screen.js";
import { resetTeamCollabHostRegistry } from "../client/host-registry.js";
import { getSidebarPreferences, resetSidebarPreferencesForTests } from "../client/web.js";
import { buildShowcaseBotTaskFlow, buildShowcaseBotTopology } from "../preview/showcase.js";
import {
  capturePlatformAndWindow,
  collectTextContent,
  findByTestIdUnique,
  restorePlatformAndWindow,
  setPlatformOs,
  TEST_BOT_THEME as TEST_THEME,
} from "./helpers/rnw-test-utils.js";

const PLATFORM_WINDOW_SNAPSHOT = capturePlatformAndWindow();

async function flush() {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("BotGraphScreen, Topology, Task Flow DAG & Detail Drawer UI", () => {
  afterEach(() => {
    vi.clearAllMocks();
    previewHost.resetPreviewHostState();
    resetSidebarPreferencesForTests();
    resetTeamCollabHostRegistry();
    restorePlatformAndWindow(PLATFORM_WINDOW_SNAPSHOT);
  });

  it("renders 3-tier topology with Web SVG overlay, toggles 30d history persistence, opens drawer with InPlacePermissionPanel, and switches to Task Flow DAG & back", async () => {
    setPlatformOs("web");
    previewHost.initShowcaseHostRegistry();
    const layout = { compact: false, platform: "web" as const, width: 1280, height: 820 } as never;
    const host = { id: "mac-studio-01", label: "mac-studio-01" } as never;
    const navigation = { openAgent: vi.fn(), openWorkspace: vi.fn() } as never;

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphScreen
          theme={TEST_THEME}
          host={host}
          layout={layout}
          params={{ hostId: "mac-studio-01", tab: "topology", actorMemberId: "alice" }}
          navigation={navigation}
        />,
      );
      await flush();
    });

    const screenRoot = findByTestIdUnique(tree.root, "bot-graph-screen");
    await act(async () => {
      (
        screenRoot.props as {
          onLayout: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
        }
      ).onLayout({ nativeEvent: { layout: { width: 1280, height: 820 } } });
      await flush();
    });

    const topologyCanvas = findByTestIdUnique(tree.root, "bot-topology-canvas");
    expect(topologyCanvas).toBeDefined();
    expect(tree.root.findAll((n) => n.type === "svg").length).toBeGreaterThanOrEqual(1);

    // +3 archived badge exists & clicking opens archived agents in detail drawer
    const archivedBtn = findByTestIdUnique(tree.root, "graph-archived-ws:ws-apple-pay");
    expect(collectTextContent(archivedBtn).join(" ")).toContain("botGraph.archivedCountBadge");
    await act(async () => {
      (archivedBtn.props as { onPress: () => void }).onPress();
      await flush();
    });
    const drawer = findByTestIdUnique(tree.root, "bot-graph-detail-drawer");
    expect(collectTextContent(drawer).join(" ")).toContain("Pay Canary Run #417");

    // 30d History toggle hides history_30d edge & persists preference
    const histEdgeBefore = tree.root.findAll(
      (n) => n.props?.testID === "graph-edge-bot_bot_history_30d:qa-triage->release-conductor",
    );
    expect(histEdgeBefore.length).toBeGreaterThan(0);

    const histToggle = findByTestIdUnique(tree.root, "bot-graph-history-toggle");
    await act(async () => {
      (histToggle.props as { onPress: () => void }).onPress();
      await flush();
    });
    expect(getSidebarPreferences().botGraphShowHistory30d).toBe(false);
    const histEdgeAfter = tree.root.findAll(
      (n) => n.props?.testID === "graph-edge-bot_bot_history_30d:qa-triage->release-conductor",
    );
    expect(histEdgeAfter).toHaveLength(0);

    // Click active agent holding pendingPermission -> drawer renders InPlacePermissionPanel
    const permAgentBtn = findByTestIdUnique(tree.root, "graph-node-agent:ag-pay-verify");
    await act(async () => {
      (permAgentBtn.props as { onPress: () => void }).onPress();
      await flush();
    });
    const drawerWithPerm = findByTestIdUnique(tree.root, "bot-graph-detail-drawer");
    expect(collectTextContent(drawerWithPerm).join(" ")).toContain("Run Safari Pay smoke");

    // Click conductor bot -> drawer lists active root task -> click View Task Flow
    const botNodeBtn = findByTestIdUnique(tree.root, "graph-node-bot:release-conductor");
    await act(async () => {
      (botNodeBtn.props as { onPress: () => void }).onPress();
      await flush();
    });
    const flowJumpBtn = findByTestIdUnique(
      tree.root,
      "bot-graph-drawer-flow-btn-tsk_checkout_cutover",
    );
    await act(async () => {
      (flowJumpBtn.props as { onPress: () => void }).onPress();
      await flush();
    });

    const flowCanvas = findByTestIdUnique(tree.root, "bot-flow-canvas");
    expect(flowCanvas).toBeDefined();
    expect(collectTextContent(flowCanvas).join(" ")).toContain("QA Triage Bot");

    // Switch layout mode to DAG Tree and back, then Locate in Topology
    const treeTabBtn = tree.root.find(
      (n) =>
        (n.props as { accessibilityLabel?: string }).accessibilityLabel === "botGraph.layoutTree",
    );
    await act(async () => {
      (treeTabBtn.props as { onPress: () => void }).onPress();
      await flush();
    });

    const locateBtn = findByTestIdUnique(tree.root, "bot-flow-locate-tsk_cutover_sandbox");
    await act(async () => {
      (locateBtn.props as { onPress: () => void }).onPress();
      await flush();
    });

    expect(findByTestIdUnique(tree.root, "bot-topology-canvas")).toBeDefined();
    expect(findByTestIdUnique(tree.root, "bot-topology-clear-focus-btn")).toBeDefined();
  });

  it("renders valid showcase topology & task flow payloads cleanly", () => {
    const topo = buildShowcaseBotTopology("mac-studio-01");
    expect(topo.bots.length).toBeGreaterThanOrEqual(3);
    expect(topo.workspaceGroups.some((w) => w.archivedCount === 3)).toBe(true);
    const flow = buildShowcaseBotTaskFlow("mac-studio-01", "tsk_checkout_cutover");
    expect(flow.lanes.length).toBe(3);
    expect(flow.tasks.length).toBe(4);
    expect(flow.edges.some((e) => e.kind === "depends_on" && e.satisfied === false)).toBe(true);
  });
});
