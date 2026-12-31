import React from "react";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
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

vi.mock("../client/messages.js", async () => {
  const zhMod = await import("../client/locales/zh-CN.json", { with: { type: "json" } });
  const dict = zhMod.default as unknown as Record<string, Record<string, string>>;
  const lookup = (key: string, params?: Record<string, unknown>): string => {
    const [ns, name] = key.split(".");
    const raw = (ns && name ? dict[ns]?.[name] : undefined) ?? key;
    if (!params) return raw;
    return raw.replace(/\{\{(\w+)\}\}/g, (_m, k: string) =>
      params[k] !== undefined ? String(params[k]) : "",
    );
  };
  return {
    TEAM_BOT_GRAPH_SCREEN_ID: "team-collab-bot-graph",
    useTeamCollabTranslation: () => ({ locale: "zh-CN", t: lookup }),
    translateCount: (
      t: (key: string, params?: Record<string, unknown>) => string,
      count: number,
      oneKey: string,
      manyKey: string,
    ) => t(count === 1 ? oneKey : manyKey, { count }),
  };
});

import { BotCommandCenterDelegateModal } from "../client/bot-command-center-delegate-modal.js";
import {
  computeEcosystemGalaxyLayout,
  buildCommandCenterGroups,
} from "../client/bot-command-center-model.js";
import { buildCommandCenterPalette } from "../client/bot-command-center-theme.js";
import { BotDigitalOfficeView } from "../client/bot-digital-office-view.js";
import { filterLiveWorkspaces } from "../client/bot-graph-live-model.js";
import { BotGraphLiveView } from "../client/bot-graph-live-view.js";
import enMessages from "../client/locales/en.json" with { type: "json" };
import zhMessages from "../client/locales/zh-CN.json" with { type: "json" };
import { resetSidebarPreferencesForTests } from "../client/web.js";
import { buildShowcaseBotTopology } from "../preview/showcase.js";
import type { BotGraphTopologyPayload } from "../shared/contracts.js";
import { collectTextContent, findByTestIdUnique, setPlatformOs } from "./helpers/rnw-test-utils.js";

const DARK_THEME = previewHost.theme;
const LIGHT_THEME = {
  ...previewHost.theme,
  colors: {
    ...previewHost.theme.colors,
    surface0: "#f1f4f9",
    surface1: "#fcfdff",
    surface2: "#edf1f6",
    foreground: "#0f172a",
    foregroundMuted: "#475569",
    border: "#d5dde8",
  },
};

const EMOJI_RE = /[\p{Extended_Pictographic}]/u;

function buildFourStateOfficeTopology(): BotGraphTopologyPayload {
  const base = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
  const ws = base.workspaceGroups.map((wg, wgIdx) => {
    if (wgIdx !== 0) return wg;
    const agents = [
      {
        ...wg.activeAgents[0]!,
        agentId: "ag-st-running",
        nodeKey: "agent:ag-st-running",
        title: "Running Worker",
        ownerBotId: "acme-cto",
        runtimeStatus: "running" as const,
        pendingPermissions: [],
      },
      {
        ...wg.activeAgents[0]!,
        agentId: "ag-st-blocked",
        nodeKey: "agent:ag-st-blocked",
        title: "Blocked Worker",
        ownerBotId: "acme-ops",
        runtimeStatus: "failed" as const,
        pendingPermissions: [],
      },
      {
        ...wg.activeAgents[0]!,
        agentId: "ag-st-waiting",
        nodeKey: "agent:ag-st-waiting",
        title: "Waiting Worker",
        ownerBotId: "acme-coo",
        runtimeStatus: "waiting_permission" as const,
        pendingPermissions: [],
      },
      {
        ...wg.activeAgents[0]!,
        agentId: "ag-st-settled",
        nodeKey: "agent:ag-st-settled",
        title: "Settled Worker",
        ownerBotId: "acme-curator",
        runtimeStatus: "idle" as const,
        pendingPermissions: [],
      },
    ];
    return { ...wg, activeAgents: agents };
  });
  return {
    ...base,
    workspaceGroups: ws,
    roomPresence: [
      {
        roomKey: "member:private-vault",
        memberDisplayName: "Private Desk",
        activeCount: 2,
        blockedCount: 1,
        hasPendingReply: false,
        secretTaskTitle: "SUPER_SECRET_PRIVATE_TITLE_XYZ",
      } as never,
    ],
  };
}

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
  }
}

describe("Command Center v3 PR-5 — Cartoon 3-Floor Digital Office & CMO Copy", () => {
  beforeEach(() => {
    setPlatformOs("web");
    resetSidebarPreferencesForTests();
  });

  afterEach(() => {
    vi.clearAllMocks();
    delete (globalThis as { window?: unknown }).window;
  });

  it("renders 1F archive wall, 2F frosted privacy room without leaks, and 3F 4-state cartoon SVG workers with zero emoji", () => {
    const topo = buildFourStateOfficeTopology();
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(
        <BotDigitalOfficeView
          topology={topo}
          selectedKey={null}
          containerWidth={1440}
          theme={DARK_THEME}
          palette={buildCommandCenterPalette(true)}
          motionEnabled
          onSelect={vi.fn()}
        />,
      );
    });

    // 3 floors + 1F owner pedestal + archive wall with legacy paused bot
    expect(tree.root.findAll((n) => n.props?.["data-testid"] === "office-floor-1f")).toHaveLength(
      1,
    );
    expect(tree.root.findAll((n) => n.props?.["data-testid"] === "office-floor-2f")).toHaveLength(
      1,
    );
    expect(tree.root.findAll((n) => n.props?.["data-testid"] === "office-floor-3f")).toHaveLength(
      1,
    );
    expect(tree.root.findAll((n) => n.props?.["data-testid"] === "office-owner-desk")).toHaveLength(
      1,
    );
    expect(
      tree.root.findAll((n) => n.props?.["data-testid"] === "office-archive-wall"),
    ).toHaveLength(1);
    expect(
      tree.root.findAll((n) => n.props?.["data-testid"] === "office-archive-bot-acme-legacy-watch"),
    ).toHaveLength(1);

    // 2F frosted closed-door room is strictly non-interactive and leaks zero private fields
    const frosted = tree.root.findAll(
      (n) => n.props?.["data-testid"] === "office-private-room-member:private-vault",
    )[0]!;
    expect(frosted.props["aria-disabled"]).toBe("true");
    expect(frosted.props.style?.pointerEvents).toBe("none");
    expect(frosted.props.onClick).toBeUndefined();

    // All 4 worker states present on 3F
    const wRun = tree.root.findAll(
      (n) => n.props?.["data-testid"] === "office-worker-ag-st-running",
    )[0]!;
    const wBad = tree.root.findAll(
      (n) => n.props?.["data-testid"] === "office-worker-ag-st-blocked",
    )[0]!;
    const wWarn = tree.root.findAll(
      (n) => n.props?.["data-testid"] === "office-worker-ag-st-waiting",
    )[0]!;
    const wOk = tree.root.findAll(
      (n) => n.props?.["data-testid"] === "office-worker-ag-st-settled",
    )[0]!;
    expect(wRun.props["data-status"]).toBe("run");
    expect(wBad.props["data-status"]).toBe("bad");
    expect(wWarn.props["data-status"]).toBe("warn");
    expect(wOk.props["data-status"]).toBe("ok");

    // Zero secret leaks & zero Emoji anywhere in the entire rendered tree
    const allText = collectTextContent(tree.root).join(" ");
    expect(allText).not.toContain("SUPER_SECRET_PRIVATE_TITLE_XYZ");
    expect(EMOJI_RE.test(allText)).toBe(false);

    // Zero external CDN / filter: invert
    const allImgs = tree.root.findAll((n) => n.type === "image");
    allImgs.forEach((img) => {
      expect(String(img.props?.href ?? "")).not.toMatch(/^https?:\/\//);
    });

    act(() => tree.unmount());
  });

  it("shows clamped tooltip on hover and keyboard focus, and routes blocked worker click to blocker drawer", () => {
    const topo = buildFourStateOfficeTopology();
    const onOpenBotBlockedTasks = vi.fn();
    const onSelect = vi.fn();

    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(
        <BotDigitalOfficeView
          topology={topo}
          selectedKey={null}
          containerWidth={1440}
          theme={LIGHT_THEME}
          palette={buildCommandCenterPalette(false)}
          motionEnabled
          onSelect={onSelect}
          onOpenBotBlockedTasks={onOpenBotBlockedTasks}
        />,
      );
    });

    const wBad = tree.root.findAll(
      (n) => n.props?.["data-testid"] === "office-worker-ag-st-blocked",
    )[0]!;

    // Hover triggers tooltip
    act(() => {
      wBad.props.onMouseEnter();
    });
    const tip = tree.root.findAll((n) => n.props?.["data-testid"] === "office-tooltip")[0]!;
    expect(tip).toBeDefined();
    expect(collectTextContent(tip).join(" ")).toContain("Blocked Worker");

    // Leave clears tooltip, keyboard Focus restores it
    act(() => {
      wBad.props.onMouseLeave();
    });
    expect(tree.root.findAll((n) => n.props?.["data-testid"] === "office-tooltip")).toHaveLength(0);
    act(() => {
      wBad.props.onFocus();
    });
    expect(tree.root.findAll((n) => n.props?.["data-testid"] === "office-tooltip")).toHaveLength(1);

    // Click blocked worker opens blocker drawer for its owner bot (`acme-ops`)
    act(() => {
      wBad.props.onClick();
    });
    expect(onOpenBotBlockedTasks).toHaveBeenCalledTimes(1);
    expect(onOpenBotBlockedTasks.mock.calls[0]![0].botId).toBe("acme-ops");
    expect(onSelect).not.toHaveBeenCalled();

    // Keyboard Enter also triggers
    const preventDefault = vi.fn();
    act(() => {
      wBad.props.onKeyDown({ key: "Enter", preventDefault });
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onOpenBotBlockedTasks).toHaveBeenCalledTimes(2);

    act(() => tree.unmount());
  });

  it("wires motion toggle and prefers-reduced-motion to office SVG data-motion and keeps persistent task panel mounted", async () => {
    const listeners: Array<(ev: { matches: boolean }) => void> = [];
    const removeSpy = vi.fn();
    (globalThis as { window?: unknown }).window = {
      matchMedia: function (this: unknown, query: string) {
        return {
          matches: query.includes("prefers-reduced-motion"),
          addEventListener: (_t: string, cb: (ev: { matches: boolean }) => void) => {
            listeners.push(cb);
          },
          removeEventListener: removeSpy,
        };
      },
    };

    const topo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphLiveView
          topology={topo}
          show30dOverlay={false}
          showIdleBots={false}
          diagramMode="office"
          selectedKey={null}
          containerWidth={1440}
          theme={DARK_THEME}
          palette={buildCommandCenterPalette(true)}
          onToggle30dOverlay={vi.fn()}
          onToggleIdleBots={vi.fn()}
          onSelect={vi.fn()}
          onOpenBotSchedules={vi.fn()}
          onOpenBotBlockedTasks={vi.fn()}
          onOpenRootTask={vi.fn()}
          onJumpToTriggers={vi.fn()}
          onJumpToArchivedWorkspaces={vi.fn()}
        />,
      );
      await flush();
    });

    // Office SVG mounted with data-motion="off" under prefers-reduced-motion
    const svg = tree.root.findAll((n) => n.props?.["data-testid"] === "office-iso-svg")[0]!;
    expect(svg.props["data-motion"]).toBe("off");

    // Persistent right task panel stays visible alongside Digital Office!
    expect(findByTestIdUnique(tree.root, "cc-task-panel-summary")).toBeDefined();

    // Toggling motion button switches SVG data-motion to "on"
    await act(async () => {
      findByTestIdUnique(tree.root, "cc-motion-toggle").props.onPress();
      await flush();
    });
    expect(
      tree.root.findAll((n) => n.props?.["data-testid"] === "office-iso-svg")[0]!.props[
        "data-motion"
      ],
    ).toBe("on");

    await act(async () => tree.unmount());
    expect(removeSpy).toHaveBeenCalled();
  });

  it("enforces CMO 4 P1 + P2 copy alignment and zero CJK leak in en.json", () => {
    const zhBg = zhMessages.botGraph as Record<string, string>;
    const enBg = enMessages.botGraph as Record<string, string>;

    // P1-1: Unified status vocabulary & 主任务
    expect(zhBg.liveStageBlocked).toBe("阻塞");
    expect(zhBg.liveStageDone).toBe("已停稳");
    expect(zhBg.liveStagePendingConfirm).toBe("待回复");
    expect(zhBg.ccGroupRunning).toBe("进行中");
    expect(zhBg.ccBotIdle).toBe("空闲");
    expect(zhBg.ccBotRunning).toBe("进行中");
    expect(zhBg.ccBotReplyCount).toBe("待回复 {{count}}");
    expect(zhBg.taskPanelGlobalSummary).toContain("主任务");
    expect(zhBg.taskPanelGlobalSummary).not.toContain("根会话");
    expect(zhBg.liveP1Title).toBe("主任务进展");

    // P1-2: Explicit dimensions in alert bar summary
    expect(zhBg.alertSummaryBlockedAndReply).toContain("主任务");
    expect(zhBg.alertSummaryBlockedAndReply).toContain("位助手待回复");
    expect(zhBg.alertSummaryBlockedAndReply).toContain("条线程");
    expect(zhBg.alertSummaryReplyOnly).toContain("位助手待回复");

    // P1-3: Remove awkward / abstract phrases
    expect(zhBg.ccGroupSettled).toBe("已停稳");
    expect(zhBg.ccEcoHintStatus).toBe("生态图：状态 → 项目 → 工作区");
    expect(zhBg.ccEcoHintProject).toBe("生态图：项目 → 工作区 → 代理（4 象限）");
    expect(zhBg.ccFlowHintStatus).toBe("分层图：状态 → 项目 → 工作区 → 代理");
    expect(zhBg.ccFlowHintProject).toBe("分层图：项目 → 工作区 → 代理（按状态）");
    expect(zhBg.liveFooterPrefix).toBe("画布外已折叠：");

    // P1-4: Delegate modal workspace label has no double parentheses
    expect(zhBg.delegateWorkspaceLabel).not.toMatch(/\)\s*\(/);
    expect(zhBg.delegateWorkspaceLabelPartial).not.toMatch(/\)\s*\(/);

    // P2: Drawer title, readonly copy, and eco edge count legend
    expect(zhBg.liveBlockedDrawerTitle).toBe("{{name}} · 待回复与阻塞");
    expect(zhBg.liveBlockedReadonlyHint).toBe("当前只读，无法直接处理");
    expect(zhBg.ccEdgeCountNote).toContain("近 30 天");

    // en.json must contain zero CJK characters across botGraph
    Object.entries(enBg).forEach(([key, val]) => {
      if (typeof val === "string") {
        expect(/[\u4e00-\u9fff]/.test(val), `en botGraph.${key} leaked CJK`).toBe(false);
      }
    });

    // Delegate modal renders clean single-parenthesis label in DOM
    const topo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "full" });
    let modalTree!: TestRenderer.ReactTestRenderer;
    act(() => {
      modalTree = TestRenderer.create(
        <BotCommandCenterDelegateModal
          open
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          bots={topo.bots}
          workspaces={topo.workspaceGroups}
          palette={buildCommandCenterPalette(true)}
          theme={DARK_THEME}
          onClose={vi.fn()}
          onDelegated={vi.fn()}
        />,
      );
    });
    const modalText = collectTextContent(modalTree.root).join(" ");
    expect(modalText).toContain("关联工作区（可选，共 13 个）");
    expect(modalText).not.toContain("）（");
    act(() => modalTree.unmount());

    // Project-mode eco layout preserves blocked link separation
    const liveWs = filterLiveWorkspaces(topo.workspaceGroups).visible;
    const grouped = buildCommandCenterGroups({
      topology: topo,
      visibleBots: topo.bots,
      visibleWorkspaces: liveWs,
      groupBy: "project",
    });
    const eco = computeEcosystemGalaxyLayout({
      topology: topo,
      visibleBots: topo.bots,
      groups: grouped.groups,
      show30dOverlay: false,
      palette: buildCommandCenterPalette(true),
    });
    expect(eco.edges.some((e) => e.isBlocked)).toBe(true);
  });
});
