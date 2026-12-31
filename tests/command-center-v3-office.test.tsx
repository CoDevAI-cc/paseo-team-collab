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
  buildCommandCenterGroups,
  classifyBotStatusBucket,
  computeEcosystemGalaxyLayout,
} from "../client/bot-command-center-model.js";
import { buildCommandCenterPalette } from "../client/bot-command-center-theme.js";
import { BotDigitalOfficeView } from "../client/bot-digital-office-view.js";
import { extractLiveP0Items, filterLiveWorkspaces } from "../client/bot-graph-live-model.js";
import { BotGraphBlockedDrawerBody } from "../client/bot-graph-blocked-drawer-body.js";
import { BotGraphLiveView } from "../client/bot-graph-live-view.js";
import { registerTeamCollabHost } from "../client/host-registry.js";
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
    expect(zhBg.taskPanelGlobalSummary).toContain("根线程可归档");
    expect(zhBg.taskPanelGlobalSummary).toContain("子任务");
    expect(zhBg.taskPanelGlobalSummary).not.toContain("主任务");
    expect(zhBg.taskPanelGlobalSummary).not.toContain("根会话");
    expect(zhBg.taskPanelRootSubCaption).toContain("执行");
    expect(zhBg.taskPanelRootSubCaption).toContain("任务");
    expect(zhBg.taskPanelRootSubCaption).not.toBe(zhBg.taskPanelGlobalSummary);
    expect(zhBg.liveP1Title).toBe("主任务进展");

    // P1-2: Explicit dimensions in live composed alert summary keys (dead legacy keys removed)
    expect(zhBg.alertSummaryBlockedAndReply).toBeUndefined();
    expect(zhBg.alertSummaryBlockedOnly).toBeUndefined();
    expect(zhBg.alertSummaryReplyOnly).toBeUndefined();
    expect(zhBg.alertPartMainTasks).toContain("主任务");
    expect(zhBg.alertPartAssistants).toContain("位助手待回复");
    expect(zhBg.alertPartReplyThreads).toContain("条线程");
    expect(zhBg.alertSummaryComposedReply).toContain("{{assistants}}");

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

  it("handles R1 regressions: single-bot unassigned zone, guardrail-paused visibility, empty/multi roomPresence, cc_v3 red-flag worker, fontSize>=10, alertSummaryBlockedOnly, and reply toast", async () => {
    const base = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });

    // 1. Single bot + unassigned workspace must NOT throw (H1)
    const singleBot = base.bots.find((b) => !b.hidden)!;
    const singleTopo: BotGraphTopologyPayload = {
      ...base,
      bots: [singleBot],
      workspaceGroups: base.workspaceGroups.slice(0, 2).map((wg) => ({
        ...wg,
        ownerId: null,
        activeAgents: wg.activeAgents.map((ag) => ({ ...ag, ownerBotId: null })),
      })),
    };
    let singleTree!: TestRenderer.ReactTestRenderer;
    act(() => {
      singleTree = TestRenderer.create(
        <BotDigitalOfficeView
          topology={singleTopo}
          selectedKey={null}
          containerWidth={1440}
          theme={DARK_THEME}
          palette={buildCommandCenterPalette(true)}
          motionEnabled={false}
          onSelect={vi.fn()}
        />,
      );
    });
    expect(
      singleTree.root.findAll((n) => n.props?.["data-testid"] === "office-zone-other-projects"),
    ).toHaveLength(1);
    act(() => singleTree.unmount());

    // 2. Guardrail-paused bot (`hidden: false && status: "paused"`) stays in Eco orbit & 1F desks (H2)
    const guardrailBot = {
      ...singleBot,
      botId: "acme-guardrail",
      nodeKey: "bot:acme-guardrail",
      shortName: "GRD",
      hidden: false,
      status: "paused" as const,
      waitingPermissionCount: 1,
      driftAlertTaskCount: 0,
    };
    const guardrailTopo: BotGraphTopologyPayload = {
      ...base,
      bots: [...base.bots, guardrailBot],
    };
    const grdEco = computeEcosystemGalaxyLayout({
      topology: guardrailTopo,
      visibleBots: guardrailTopo.bots,
      groups: buildCommandCenterGroups({
        topology: guardrailTopo,
        visibleBots: guardrailTopo.bots,
        visibleWorkspaces: filterLiveWorkspaces(guardrailTopo.workspaceGroups).visible,
        groupBy: "status",
      }).groups,
      show30dOverlay: false,
      palette: buildCommandCenterPalette(true),
    });
    expect(grdEco.bots.some((b) => b.bot.botId === "acme-guardrail")).toBe(true);

    // 3. Empty roomPresence shows empty frosted frame (NO fake public counts!), and 3+ rooms aggregate + show hasPendingReply (H3)
    let emptyPrivTree!: TestRenderer.ReactTestRenderer;
    act(() => {
      emptyPrivTree = TestRenderer.create(
        <BotDigitalOfficeView
          topology={{ ...base, roomPresence: [] }}
          selectedKey={null}
          containerWidth={1440}
          theme={DARK_THEME}
          palette={buildCommandCenterPalette(true)}
          motionEnabled={false}
          onSelect={vi.fn()}
        />,
      );
    });
    expect(
      emptyPrivTree.root.findAll((n) => n.props?.["data-testid"] === "office-private-room-empty"),
    ).toHaveLength(1);
    expect(
      collectTextContent(
        emptyPrivTree.root.findAll(
          (n) => n.props?.["data-testid"] === "office-private-room-empty",
        )[0]!,
      ).join(" "),
    ).toContain("暂无闭门房间");
    act(() => emptyPrivTree.unmount());

    const multiPrivTopo: BotGraphTopologyPayload = {
      ...base,
      roomPresence: [
        {
          roomKey: "m:1",
          memberDisplayName: "SecretOne",
          activeCount: 0,
          blockedCount: 0,
          hasPendingReply: true,
        },
        {
          roomKey: "m:2",
          memberDisplayName: "SecretTwo",
          activeCount: 2,
          blockedCount: 0,
          hasPendingReply: false,
        },
        {
          roomKey: "m:3",
          memberDisplayName: "SecretThree",
          activeCount: 1,
          blockedCount: 1,
          hasPendingReply: false,
        },
      ],
    };
    let multiPrivTree!: TestRenderer.ReactTestRenderer;
    act(() => {
      multiPrivTree = TestRenderer.create(
        <BotDigitalOfficeView
          topology={multiPrivTopo}
          selectedKey={null}
          containerWidth={1440}
          theme={DARK_THEME}
          palette={buildCommandCenterPalette(true)}
          motionEnabled={false}
          onSelect={vi.fn()}
        />,
      );
    });
    const aggNode = multiPrivTree.root.findAll(
      (n) => n.props?.["data-testid"] === "office-private-room-aggregate-private",
    )[0]!;
    const aggText = collectTextContent(aggNode).join(" ");
    expect(aggText).toContain("3");
    expect(aggText).toContain("待你回复");
    expect(aggText).not.toContain("SecretOne");
    expect(aggText).not.toContain("SecretTwo");
    expect(aggText).not.toContain("SecretThree");
    // Verify EVERY SVG text fontSize >= 10 (including ternary outputs)
    const allSvgText = multiPrivTree.root.findAll((n) => n.type === "text");
    allSvgText.forEach((tn) => {
      const fs = Number(tn.props?.fontSize);
      if (Number.isFinite(fs)) {
        expect(fs).toBeGreaterThanOrEqual(10);
      }
    });
    // cc_v3 fixture renders at least 1 real blocked red-flag worker on 3F
    const blockedWorkers = multiPrivTree.root.findAll(
      (n) =>
        typeof n.props?.["data-testid"] === "string" &&
        n.props["data-testid"].startsWith("office-worker-") &&
        n.props["data-status"] === "bad",
    );
    expect(blockedWorkers.length).toBeGreaterThanOrEqual(1);
    act(() => multiPrivTree.unmount());

    // 4. alertSummaryComposedBlocked has no redundant 0-reply suffix (legacy dead key removed)
    const zhBg = zhMessages.botGraph as Record<string, string>;
    expect(zhBg.alertSummaryBlockedOnly).toBeUndefined();
    expect(zhBg.alertSummaryComposedBlocked).toBeDefined();
    expect(zhBg.alertSummaryComposedBlocked).not.toContain("待回复");

    // 5. BotGraphBlockedDrawerBody fires onToast on reply-and-dispatch success (P1-4b)
    const onToast = vi.fn();
    const threadReplyAndDispatch = vi.fn(async () => ({
      threadId: "thr-cc-ops-1",
      dispatched: true,
    }));
    const reg = registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      threadReplyAndDispatch: threadReplyAndDispatch as never,
    });
    try {
      const opsBot = base.bots.find((b) => b.botId === "acme-ops")!;
      let drawerTree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        drawerTree = TestRenderer.create(
          <BotGraphBlockedDrawerBody
            bot={opsBot}
            hostId="mac-studio-01"
            actorMemberId="acme-owner"
            topology={base}
            theme={DARK_THEME}
            pendingBlockedRetries={{}}
            onChangePendingBlockedRetries={vi.fn()}
            dispatchedBlockedThreads={{}}
            onChangeDispatchedBlockedThreads={vi.fn()}
            resolveBotName={() => "OPS"}
            onOpenTaskFlow={vi.fn()}
            onTaskMutated={vi.fn()}
            onToast={onToast}
          />,
        );
        await flush();
      });
      const input = drawerTree.root.findAll(
        (n) => n.props?.testID === "cc-feedback-input-thr-cc-ops-1",
      )[0];
      const btn = drawerTree.root.findAll(
        (n) => n.props?.testID === "cc-feedback-submit-thr-cc-ops-1",
      )[0];
      expect(input).toBeDefined();
      expect(btn).toBeDefined();
      await act(async () => {
        input!.props.onChangeText("Approved, proceed now");
        await flush();
      });
      await act(async () => {
        btn!.props.onPress();
        await flush();
      });
      expect(onToast).toHaveBeenCalledTimes(1);
      expect(onToast.mock.calls[0]![0].tone).toBe("ok");
      await act(async () => drawerTree.unmount());
    } finally {
      reg.dispose();
    }

    // 6. L3: Guardrail-paused bot classifies as "warn" in Eco/Flow bucket helper
    expect(
      classifyBotStatusBucket({
        status: "paused",
        waitingPermissionCount: 0,
        needsReplyThreadCount: 0,
        driftAlertTaskCount: 0,
        blockedByCalleeCount: 0,
        delegationWaitingCount: 0,
      }),
    ).toBe("warn");

    // 7. M2 boundary: 5 uneven-weight zones stay <= rightColX (1076) and 3 bots × 3 projects never overflow 2F rmY+rmH
    const makeWs = (id: string, project: string, ownerBotId: string) => ({
      ...base.workspaceGroups[0]!,
      nodeKey: `ws:${id}`,
      workspaceId: id,
      name: project,
      projectName: project,
      ownerId: `bot:${ownerBotId}`,
      activeAgents: [
        {
          ...base.workspaceGroups[0]!.activeAgents[0]!,
          agentId: `ag-${id}`,
          nodeKey: `agent:ag-${id}`,
          workspaceId: id,
          ownerBotId,
        },
      ],
    });
    const fiveBots = base.bots.filter((b) => !b.hidden).slice(0, 5);
    const unevenTopo: BotGraphTopologyPayload = {
      ...base,
      bots: fiveBots,
      workspaceGroups: [
        makeWs("u1", "proj-a1", fiveBots[0]!.botId),
        makeWs("u2", "proj-a2", fiveBots[0]!.botId),
        makeWs("u3", "proj-a3", fiveBots[0]!.botId),
        makeWs("u4", "proj-a4", fiveBots[0]!.botId),
        makeWs("u5", "proj-b1", fiveBots[1]!.botId),
        makeWs("u6", "proj-c1", fiveBots[2]!.botId),
        makeWs("u7", "proj-d1", fiveBots[3]!.botId),
        makeWs("u8", "proj-e1", fiveBots[4]!.botId),
      ],
    };
    const rightColX = 1320 - 40 - 204;
    let unevenTree!: TestRenderer.ReactTestRenderer;
    act(() => {
      unevenTree = TestRenderer.create(
        <BotDigitalOfficeView
          topology={unevenTopo}
          selectedKey={null}
          containerWidth={1440}
          theme={DARK_THEME}
          palette={buildCommandCenterPalette(true)}
          motionEnabled={false}
          onSelect={vi.fn()}
        />,
      );
    });
    const zoneNodes = unevenTree.root.findAll(
      (n) =>
        typeof n.props?.["data-testid"] === "string" &&
        n.props["data-testid"].startsWith("office-zone-") &&
        !n.props["data-testid"].startsWith("office-zone-overflow-"),
    );
    expect(zoneNodes).toHaveLength(5);
    zoneNodes.forEach((zn) => {
      const rect = zn.findAll((c) => c.type === "rect")[0]!;
      expect(Number(rect.props.x) + Number(rect.props.width)).toBeLessThanOrEqual(rightColX);
    });
    act(() => unevenTree.unmount());

    const threeBots = base.bots.filter((b) => !b.hidden).slice(0, 3);
    const threeByThreeTopo: BotGraphTopologyPayload = {
      ...base,
      bots: threeBots,
      workspaceGroups: threeBots.flatMap((b, bIdx) =>
        [1, 2, 3].map((pIdx) => makeWs(`t-${bIdx}-${pIdx}`, `p-${bIdx}-${pIdx}`, b.botId)),
      ),
    };
    let t3Tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      t3Tree = TestRenderer.create(
        <BotDigitalOfficeView
          topology={threeByThreeTopo}
          selectedKey={null}
          containerWidth={1440}
          theme={DARK_THEME}
          palette={buildCommandCenterPalette(true)}
          motionEnabled={false}
          onSelect={vi.fn()}
        />,
      );
    });
    const f2Zones = t3Tree.root.findAll(
      (n) =>
        typeof n.props?.["data-testid"] === "string" &&
        n.props["data-testid"].startsWith("office-zone-") &&
        !n.props["data-testid"].startsWith("office-zone-overflow-"),
    );
    expect(f2Zones).toHaveLength(3);
    f2Zones.forEach((zn) => {
      const zoneRect = zn.findAll((c) => c.type === "rect")[0]!;
      const zoneBottom = Number(zoneRect.props.y) + Number(zoneRect.props.height);
      const projCards = zn.findAll(
        (c) =>
          typeof c.props?.["data-testid"] === "string" &&
          c.props["data-testid"].startsWith("office-project-room-"),
      );
      projCards.forEach((pc) => {
        const pr = pc.findAll((r) => r.type === "rect")[0]!;
        expect(Number(pr.props.y) + Number(pr.props.height)).toBeLessThanOrEqual(zoneBottom);
      });
    });
    act(() => t3Tree.unmount());
  });

  it("keeps pending-reply counts strictly single-sourced across header, alert bar, and per-bot buttons before and after reply dispatch", () => {
    const base = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const countFromThreads = (topo: BotGraphTopologyPayload) => {
      const threads = (topo.threads ?? []).filter(
        (thr) => thr.needsReply || thr.runtimeStatus === "needs_input",
      );
      const botIds = new Set(threads.map((thr) => thr.botId));
      return { bots: botIds.size, threads: threads.length };
    };

    const beforeThreads = countFromThreads(base);
    const beforeItems = extractLiveP0Items(base).filter((i) => i.kind === "reply");
    const beforeItemSum = beforeItems.reduce((sum, i) => sum + i.count, 0);
    expect(beforeThreads).toEqual({ bots: 2, threads: 3 });
    expect(beforeItemSum).toBe(beforeThreads.threads);
    expect(base.needsReplyBotCount).toBe(beforeThreads.bots);
    expect(base.needsReplyThreadCount).toBe(beforeThreads.threads);

    // Simulate server / preview host refreshing after settling 1 OPS thread via threadReplyAndDispatch:
    // both `threads` AND bot/top-level authoritative counters drop in lockstep (single source of truth).
    const afterThreadsList = (base.threads ?? []).map((thr) =>
      thr.threadId === "thr-cc-ops-1"
        ? { ...thr, needsReply: false, runtimeStatus: "idle" as const }
        : thr,
    );
    const afterReplyCounts = new Map<string, number>();
    afterThreadsList.forEach((thr) => {
      if (thr.needsReply || thr.runtimeStatus === "needs_input") {
        afterReplyCounts.set(thr.botId, (afterReplyCounts.get(thr.botId) ?? 0) + 1);
      }
    });
    const afterSettled: BotGraphTopologyPayload = {
      ...base,
      needsReplyBotCount: afterReplyCounts.size,
      needsReplyThreadCount: Array.from(afterReplyCounts.values()).reduce((a, b) => a + b, 0),
      threads: afterThreadsList,
      bots: base.bots.map((b) => ({
        ...b,
        needsReplyThreadCount: afterReplyCounts.get(b.botId) ?? 0,
      })),
    };
    const afterThreads = countFromThreads(afterSettled);
    const afterItems = extractLiveP0Items(afterSettled).filter((i) => i.kind === "reply");
    expect(afterThreads).toEqual({ bots: 2, threads: 2 });
    expect(afterSettled.needsReplyBotCount).toBe(afterThreads.bots);
    expect(afterSettled.needsReplyThreadCount).toBe(afterThreads.threads);
    expect(afterItems.reduce((sum, i) => sum + i.count, 0)).toBe(afterThreads.threads);
  });
});
