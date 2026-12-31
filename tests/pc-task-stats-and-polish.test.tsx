import React, { act } from "react";
import { StyleSheet } from "react-native";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import zhCN from "../client/locales/zh-CN.json";
import type { BotGraphTopologyPayload } from "../shared/contracts.js";
import { BotCommandCenterDelegateModal } from "../client/bot-command-center-delegate-modal.js";
import { BotCommandCenterTaskPanel } from "../client/bot-command-center-task-panel.js";
import { buildCommandCenterPalette } from "../client/bot-command-center-theme.js";
import { BotGraphBlockedDrawerBody } from "../client/bot-graph-blocked-drawer-body.js";
import { BotGraphLiveView } from "../client/bot-graph-live-view.js";
import { BotGraphScreen } from "../client/bot-graph-screen.js";
import { registerTeamCollabHost, resetTeamCollabHostRegistry } from "../client/host-registry.js";
import { buildShowcaseBotTopology } from "../preview/showcase.js";
import {
  capturePlatformAndWindow,
  restorePlatformAndWindow,
  setPlatformOs,
} from "./helpers/rnw-test-utils.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const localeBox = vi.hoisted(() => ({ current: "zh-CN" as "en" | "zh-CN" }));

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
  openExternalUrl: vi.fn(async () => {}),
  useHosts: () => [{ serverId: "mac-studio-01", label: "m4", status: "online" }],
  useSettings: () => ({
    status: "ready",
    values: { webBaseUrl: "https://paseo.example.com" },
    revision: "1",
  }),
  useTranslation: () => {
    const dict = localeBox.current === "zh-CN" ? zhCN : enMessages;
    return {
      locale: localeBox.current,
      t: (key: string, params?: Record<string, string | number>) =>
        lookupLocale(dict as Record<string, unknown>, key, params),
    };
  },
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
      ReactMod.createElement("MockScrollView", rest, children),
    TextInput: (props: Record<string, unknown>) => ReactMod.createElement("MockTextInput", props),
    Modal: Object.assign(
      ({ children, open }: { open?: boolean; children?: React.ReactNode }) =>
        open ? ReactMod.createElement(RnMod.View, { testID: "cc-mock-modal" }, children) : null,
      {
        Content: ({ children, ...rest }: { children?: React.ReactNode }) =>
          ReactMod.createElement(RnMod.View, rest, children),
      },
    ),
    copyText: () => {},
    useToast: () => ({ show: vi.fn() }),
  };
});

const DARK_THEME: PluginTheme = {
  isDark: true,
  colors: {
    surface0: "#0D1117",
    surface1: "#161B22",
    surface2: "#21262D",
    foreground: "#F0F6FC",
    foregroundMuted: "#8B949E",
    border: "#30363D",
    accent: "#58A6FF",
    accentForeground: "#0D1117",
    statusSuccess: "#3FB950",
    statusWarning: "#D29922",
    statusDanger: "#F85149",
  },
} as PluginTheme;

function collectText(node: ReactTestInstance): string[] {
  return node
    .findAll(
      (n) =>
        typeof n.type === "string" &&
        (typeof n.props?.children === "string" || typeof n.props?.children === "number"),
    )
    .map((n) => String(n.props.children));
}

function findAllByTestId(root: ReactTestInstance, testID: string): ReactTestInstance[] {
  return root.findAll((n) => n.props?.testID === testID);
}

function findByTestId(root: ReactTestInstance, testID: string): ReactTestInstance {
  const match = findAllByTestId(root, testID)[0];
  if (!match) {
    throw new Error(`Unable to find testID=${testID}`);
  }
  return match;
}

function countUniqueButtonsByTestId(root: ReactTestInstance, testID: string): number {
  const matches = findAllByTestId(root, testID).filter(
    (n) => typeof n.props?.onPress === "function" && n.props?.accessibilityRole === "button",
  );
  return new Set(matches.map((n) => n.props.onPress)).size;
}

function makeShowcaseWithSilentIdleBot(): BotGraphTopologyPayload {
  const raw = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
  const idleTemplate = raw.bots[raw.bots.length - 1]!;
  return {
    ...raw,
    bots: [
      ...raw.bots.filter((b) => b.botId !== "acme-curator"),
      {
        ...idleTemplate,
        nodeKey: "bot:acme-curator",
        botId: "acme-curator",
        name: "Curator",
        shortName: "Curator",
        status: "idle",
        activeTaskCount: 0,
        blockedByCalleeCount: 0,
        delegationWaitingCount: 0,
        waitingPermissionCount: 0,
        needsReplyThreadCount: 0,
        unreadThreadCount: 0,
        driftAlertTaskCount: 0,
        pendingConfirmTaskCount: 0,
        relatedTaskIds: [],
        threadSummaries: [],
        extraThreads: [],
        upcomingSchedules: [],
        outgoingSummary: undefined,
      },
    ],
    workspaceGroups: raw.workspaceGroups.map((ws) =>
      ws.ownerId === "acme-curator" || ws.ownerId === "bot:acme-curator"
        ? { ...ws, activeAgents: [] }
        : ws,
    ),
  };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

describe("PR-P2: PC task stats copy, stage button gating, deduplication, and M3 desktop handoffs", () => {
  const snap = capturePlatformAndWindow();

  afterEach(() => {
    localeBox.current = "zh-CN";
    resetTeamCollabHostRegistry();
    restorePlatformAndWindow(snap);
  });

  it("separates top-bar rootThreads/subtasks copy from card runs/tasks copy and removes dead alertSummary keys", () => {
    const zhBg = zhCN.botGraph as Record<string, string>;
    const enBg = enMessages.botGraph as Record<string, string>;

    expect(zhBg.taskPanelGlobalSummary).toBe(
      "根线程可归档 {{rootDone}}/{{rootTotal}} · 子任务 {{subDone}}/{{subTotal}} 已结束",
    );
    expect(zhBg.taskPanelRootSubCaption).toBe(
      "执行 {{rootDone}}/{{rootTotal}} 已结束 · 任务 {{subDone}}/{{subTotal}}",
    );
    expect(enBg.taskPanelGlobalSummary).toBe(
      "Root threads ready {{rootDone}}/{{rootTotal}} · Subtasks {{subDone}}/{{subTotal}} done",
    );
    expect(enBg.taskPanelRootSubCaption).toBe(
      "Runs {{rootDone}}/{{rootTotal}} done · Tasks {{subDone}}/{{subTotal}}",
    );

    expect(enBg.needsReplySummary).toBe("{{bots}} assistants · {{threads}} awaiting reply");
    expect(enBg.needsReplySummaryOneBot).toBe("{{bots}} assistant · {{threads}} awaiting reply");
    expect(enBg.needsReplySummary).not.toContain("needs reply");
    expect(enBg.needsReplySummaryOneBot).not.toContain("needs reply");

    expect(enBg.liveStagePendingConfirm).toBe("Awaiting reply");
    expect(enBg.taskPanelFilterPendingReply).toBe("Awaiting reply");
    expect(enBg.memberNeedsReplyCount).toBe("{{count}} awaiting reply");
    expect(enBg.botThreadsNeedsReplyOne).toBe("{{count}} awaiting reply");
    expect(enBg.botThreadsNeedsReply).toBe("{{count}} awaiting reply");
    expect(enBg.liveStatusWaitingReply).toBe("{{count}} awaiting reply");
    expect(enBg.officeRoomPrivatePendingReply).toBe("Awaiting reply");
    for (const [k, v] of Object.entries(enBg)) {
      if (typeof v === "string") {
        expect(v.toLowerCase(), `en botGraph.${k} still contains "needs reply"`).not.toContain(
          "needs reply",
        );
      }
    }

    for (const deadKey of [
      "alertSummaryBlockedAndReply",
      "alertSummaryBlockedOnly",
      "alertSummaryReplyOnly",
    ]) {
      expect(zhBg[deadKey], `zh botGraph.${deadKey} should be deleted`).toBeUndefined();
      expect(enBg[deadKey], `en botGraph.${deadKey} should be deleted`).toBeUndefined();
    }
    expect(zhBg.alertSummaryComposedBlocked).toBeDefined();
    expect(zhBg.alertSummaryComposedReply).toBeDefined();
    expect(zhBg.alertSummaryComposedBoth).toBeDefined();
    expect(enBg.alertSummaryComposedBlocked).toBeDefined();
    expect(enBg.alertSummaryComposedReply).toBeDefined();
    expect(enBg.alertSummaryComposedBoth).toBeDefined();

    expect(zhBg.closeActionA11y).toBe("关闭");
    expect(enBg.closeActionA11y).toBe("Close");
    expect(zhBg.taskPanelBadgePendingConfirm).toBe("待确认");
    expect(enBg.taskPanelBadgePendingConfirm).toBe("Confirm");
    expect(enBg.ccEcoHintProject).toBe("Project → Workspace → Agents");
  });

  it("gates primary task card buttons strictly by stage (blocked, pending_confirm, pending_review, in_progress)", async () => {
    setPlatformOs("web");
    localeBox.current = "zh-CN";
    const base = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const now = "2027-01-01T00:00:00.000Z";
    const topo: BotGraphTopologyPayload = {
      ...base,
      commandCenterSummary: {
        ...base.commandCenterSummary!,
        rootThreads: { total: 77, settled: 0, active: 77, needsReply: 0 },
        subtasks: {
          total: 10,
          done: 0,
          inProgress: 8,
          pendingConfirm: 1,
          blocked: 1,
          cancelled: 0,
        },
      },
      rootTaskChoices: [
        {
          rootTaskId: "r_blocked",
          title: "Blocked root task",
          status: "blocked",
          priority: "urgent",
          ownerBotId: "acme-ops",
          ownerBotName: "OPS",
          totalTasks: 2,
          activeTasks: 2,
          blockedTasks: 1,
          driftAlertTasks: 0,
          updatedAt: now,
        },
        {
          rootTaskId: "r_reply",
          title: "Awaiting reply root task",
          status: "pending",
          priority: "high",
          ownerBotId: "acme-coo",
          ownerBotName: "COO",
          totalTasks: 1,
          activeTasks: 1,
          blockedTasks: 0,
          driftAlertTasks: 0,
          updatedAt: now,
          progress: {
            self: { acceptanceTotal: 0, acceptanceDone: 0, lastNote: null },
            execution: {
              agentActive: 0,
              agentTerminal: 1,
              agentFailed: 0,
              delegationActive: 0,
              delegationSettled: 0,
              delegationFailed: 0,
              handoffActive: 0,
              handoffSettled: 0,
              pendingPermissions: 0,
            },
            subtree: {
              total: 1,
              done: 0,
              inProgress: 0,
              pending: 1,
              waiting: 0,
              blocked: 0,
              cancelled: 0,
              failed: 0,
              effectiveTotal: 1,
              blockedReasons: [],
              settled: false,
              stuck: false,
            },
          },
        },
        {
          rootTaskId: "r_review",
          title: "Review root task",
          status: "waiting",
          priority: "normal",
          ownerBotId: "acme-cto",
          ownerBotName: "CTO",
          totalTasks: 1,
          activeTasks: 1,
          blockedTasks: 0,
          driftAlertTasks: 0,
          updatedAt: now,
        },
        {
          rootTaskId: "r_prog",
          title: "In progress root task",
          status: "in_progress",
          priority: "normal",
          ownerBotId: "acme-cto",
          ownerBotName: "CTO",
          totalTasks: 2,
          activeTasks: 1,
          blockedTasks: 0,
          driftAlertTasks: 0,
          updatedAt: now,
        },
        {
          rootTaskId: "r_rollup",
          title: "Pending rollup acceptance root task",
          status: "in_progress",
          priority: "normal",
          ownerBotId: "acme-cto",
          ownerBotName: "CTO",
          totalTasks: 2,
          activeTasks: 1,
          blockedTasks: 0,
          driftAlertTasks: 0,
          subtreePendingRollupTasks: 1,
          updatedAt: now,
        },
        {
          rootTaskId: "r_not_started",
          title: "Not started pending root task",
          status: "pending",
          priority: "low",
          ownerBotId: "acme-coo",
          ownerBotName: "COO",
          totalTasks: 1,
          activeTasks: 1,
          blockedTasks: 0,
          driftAlertTasks: 0,
          updatedAt: now,
        },
      ],
      threads: [
        ...(base.threads ?? []),
        {
          nodeKey: "thread:thr_r_reply",
          threadId: "thr_r_reply",
          botId: "acme-coo",
          agentId: "ag-coo-main",
          title: "Confirm deployment window",
          kind: "human",
          isPrimary: true,
          lifecycleState: "active",
          runtimeStatus: "needs_input",
          needsReply: true,
          triggerSource: "member",
          waitingSince: now,
          waitingDurationMs: 60_000,
          lastActivityAt: now,
          taskCount: 1,
          outboundCount: 0,
          foldedTaskCount: 0,
          isExpanded: false,
          relatedRootTaskIds: ["r_reply"],
        },
      ],
      tasks: [
        {
          nodeKey: "task:r_reply_sub",
          taskId: "r_reply_sub",
          rootTaskId: "r_reply",
          threadId: null,
          ownerBotId: "acme-coo",
          title: "这是一个比较长且需要两行完整展示而不被过早腰斩的子任务标题内容",
          status: "waiting",
          driftState: "none",
          executorKind: "bot",
          delegationDepth: 1,
          delegationDepthLimitReached: false,
          delegationRunCount: 0,
          reopenCount: 0,
          isExpanded: false,
        },
      ],
    };

    const onOpenBlockedForRoot = vi.fn();
    const onOpenRootTask = vi.fn();
    const palette = buildCommandCenterPalette(true);
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotCommandCenterTaskPanel
          topology={topo}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          palette={palette}
          theme={DARK_THEME}
          width={372}
          onOpenRootTask={onOpenRootTask}
          onOpenBlockedForRoot={onOpenBlockedForRoot}
          onTaskMutated={() => {}}
        />,
      );
      await flush();
    });

    expect(collectText(findByTestId(tree.root, "cc-task-panel-summary")).join(" ")).toBe(
      "根线程可归档 0/77 · 子任务 0/10 已结束",
    );
    expect(collectText(findByTestId(tree.root, "bot-live-root-runs-r_reply")).join(" ")).toBe(
      "执行 1/1 已结束 · 任务 0/1",
    );
    expect(collectText(findByTestId(tree.root, "bot-live-root-tasks-r_reply")).join(" ")).toBe(
      "0%",
    );

    expect(findByTestId(tree.root, "bot-live-root-handle-blocked-r_blocked")).toBeDefined();
    expect(findAllByTestId(tree.root, "cc-task-accept-r_blocked")).toHaveLength(0);

    const replyBtn = findByTestId(tree.root, "cc-task-reply-r_reply");
    expect(collectText(findByTestId(tree.root, "bot-live-root-stage-r_reply")).join("")).toBe(
      "待回复",
    );
    expect(collectText(replyBtn).join("")).toBe("去回复");
    expect(findAllByTestId(tree.root, "cc-task-accept-r_reply")).toHaveLength(0);
    await act(async () => {
      replyBtn.props.onPress();
      await flush();
    });
    expect(onOpenBlockedForRoot).toHaveBeenCalledWith(
      expect.objectContaining({ rootTaskId: "r_reply" }),
    );

    const reviewAcceptStyle = StyleSheet.flatten(
      findByTestId(tree.root, "cc-task-accept-r_review").props.style,
    ) as { backgroundColor?: string };
    expect(reviewAcceptStyle.backgroundColor).toBe(palette.okSoft);

    const progAcceptStyle = StyleSheet.flatten(
      findByTestId(tree.root, "cc-task-accept-r_prog").props.style,
    ) as { backgroundColor?: string };
    expect(progAcceptStyle.backgroundColor).toBe(palette.surface2);

    // subtreePendingRollupTasks > 0 without reply thread keeps green Accept and uses "待确认" badge (never "待回复")
    expect(collectText(findByTestId(tree.root, "bot-live-root-stage-r_rollup")).join("")).toBe(
      "待确认",
    );
    expect(findAllByTestId(tree.root, "cc-task-reply-r_rollup")).toHaveLength(0);
    const rollupAcceptStyle = StyleSheet.flatten(
      findByTestId(tree.root, "cc-task-accept-r_rollup").props.style,
    ) as { backgroundColor?: string };
    expect(rollupAcceptStyle.backgroundColor).toBe(palette.okSoft);

    // Not-started status="pending" without reply thread keeps neutral secondary Accept (no Reply button)
    expect(findAllByTestId(tree.root, "cc-task-reply-r_not_started")).toHaveLength(0);
    const notStartedAcceptStyle = StyleSheet.flatten(
      findByTestId(tree.root, "cc-task-accept-r_not_started").props.style,
    ) as { backgroundColor?: string };
    expect(notStartedAcceptStyle.backgroundColor).toBe(palette.surface2);

    await act(async () => {
      findByTestId(tree.root, "cc-task-expand-r_reply").props.onPress();
      await flush();
    });
    const subtaskTitleNode = findByTestId(tree.root, "cc-subtask-row-r_reply_sub").find(
      (n) =>
        typeof n.props?.numberOfLines === "number" &&
        typeof n.props?.children === "string" &&
        n.props.children.includes("不被过早腰斩"),
    );
    expect(subtaskTitleNode.props.numberOfLines).toBe(2);

    await act(async () => tree.unmount());
  });

  it("shows upstream-waiting qualifier beside green p0Empty bar when bots are in delegation_waiting", async () => {
    setPlatformOs("web");
    localeBox.current = "zh-CN";
    const base = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const quietWithUpstream: BotGraphTopologyPayload = {
      ...base,
      needsReplyBotCount: 0,
      needsReplyThreadCount: 0,
      bots: base.bots.map((b) => ({
        ...b,
        status: b.botId === "acme-ops" ? "delegation_waiting" : "idle",
        waitingPermissionCount: 0,
        needsReplyThreadCount: 0,
        driftAlertTaskCount: 0,
        unreadThreadCount: 0,
        delegationWaitingCount: b.botId === "acme-ops" ? 1 : 0,
        threadSummaries: [],
        extraThreads: [],
      })),
      tasks: [],
      threads: [],
    };
    const reg = registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async () => quietWithUpstream,
    });
    try {
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={DARK_THEME}
            host={{ id: "mac-studio-01", label: "m4" } as never}
            layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
            params={{ hostId: "mac-studio-01", actorMemberId: "acme-owner" }}
            navigation={{ openAgent: vi.fn(), openWorkspace: vi.fn() } as never}
          />,
        );
        await flush();
        await flush();
      });
      await act(async () => {
        findByTestId(tree.root, "bot-graph-screen").props.onLayout?.({
          nativeEvent: { layout: { width: 1440, height: 900 } },
        });
        await flush();
      });
      expect(collectText(findByTestId(tree.root, "bot-graph-p0-empty")).join("")).toBe(
        "等我处理：0 条，当前无需你拍板",
      );
      expect(collectText(findByTestId(tree.root, "bot-graph-p0-upstream-note")).join("")).toBe(
        "· 另有 1 位助手等上游确认",
      );
      await act(async () => tree.unmount());

      // Verify EN singular & plural upstream-waiting qualifier and compact wrapping
      localeBox.current = "en";
      let enOneTree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        enOneTree = TestRenderer.create(
          <BotGraphScreen
            theme={DARK_THEME}
            host={{ id: "mac-studio-01", label: "m4" } as never}
            layout={{ compact: false, platform: "web", width: 720, height: 900 } as never}
            params={{ hostId: "mac-studio-01", actorMemberId: "acme-owner" }}
            navigation={{ openAgent: vi.fn(), openWorkspace: vi.fn() } as never}
          />,
        );
        await flush();
        await flush();
      });
      await act(async () => {
        findByTestId(enOneTree.root, "bot-graph-screen").props.onLayout?.({
          nativeEvent: { layout: { width: 720, height: 900 } },
        });
        await flush();
      });
      const compactStripStyle = StyleSheet.flatten(
        findByTestId(enOneTree.root, "bot-graph-p0-strip").props.style,
      ) as { flexWrap?: string };
      expect(compactStripStyle.flexWrap).toBe("wrap");
      expect(collectText(findByTestId(enOneTree.root, "bot-graph-p0-upstream-note")).join("")).toBe(
        "· 1 assistant awaiting upstream",
      );
      await act(async () => enOneTree.unmount());

      const twoUpstreamTopo: BotGraphTopologyPayload = {
        ...quietWithUpstream,
        bots: quietWithUpstream.bots.map((b, idx) => ({
          ...b,
          status: idx < 2 ? ("delegation_waiting" as const) : ("idle" as const),
          delegationWaitingCount: idx < 2 ? 1 : 0,
        })),
      };
      reg.dispose();
      const regTwo = registerTeamCollabHost({
        hostId: "mac-studio-01",
        assignWorkspace: vi.fn(),
        fetchSnapshot: vi.fn(),
        openUsageScreen: vi.fn(),
        openSettingsScreen: vi.fn(),
        getBotTopology: async () => twoUpstreamTopo,
      });
      try {
        let enTwoTree!: TestRenderer.ReactTestRenderer;
        await act(async () => {
          enTwoTree = TestRenderer.create(
            <BotGraphScreen
              theme={DARK_THEME}
              host={{ id: "mac-studio-01", label: "m4" } as never}
              layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
              params={{ hostId: "mac-studio-01", actorMemberId: "acme-owner" }}
              navigation={{ openAgent: vi.fn(), openWorkspace: vi.fn() } as never}
            />,
          );
          await flush();
          await flush();
        });
        expect(
          collectText(findByTestId(enTwoTree.root, "bot-graph-p0-upstream-note")).join(""),
        ).toBe("· 2 assistants awaiting upstream");
        await act(async () => enTwoTree.unmount());
      } finally {
        regTwo.dispose();
      }
    } finally {
      reg.dispose();
    }
  });

  it("filters BotGraphBlockedDrawerBody reply threads by focusRootId without falling back to unrelated bots", async () => {
    setPlatformOs("web");
    localeBox.current = "zh-CN";
    const base = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const targetBot = base.bots.find((b) => b.botId === "acme-coo") ?? base.bots[0]!;
    const topo: BotGraphTopologyPayload = {
      ...base,
      threads: [
        {
          nodeKey: "thread:thr_target",
          threadId: "thr_target",
          botId: targetBot.botId,
          agentId: "ag-target",
          title: "Target root question",
          kind: "human",
          isPrimary: true,
          lifecycleState: "active",
          runtimeStatus: "needs_input",
          needsReply: true,
          triggerSource: "member",
          waitingSince: "2027-01-01T00:00:00.000Z",
          waitingDurationMs: 60_000,
          lastActivityAt: "2027-01-01T00:00:00.000Z",
          taskCount: 1,
          outboundCount: 0,
          foldedTaskCount: 0,
          isExpanded: false,
          relatedRootTaskIds: ["root_target"],
        },
        {
          nodeKey: "thread:thr_unrelated",
          threadId: "thr_unrelated",
          botId: "acme-ops",
          agentId: "ag-ops",
          title: "Unrelated bot question",
          kind: "human",
          isPrimary: true,
          lifecycleState: "active",
          runtimeStatus: "needs_input",
          needsReply: true,
          triggerSource: "member",
          waitingSince: "2027-01-01T00:00:00.000Z",
          waitingDurationMs: 60_000,
          lastActivityAt: "2027-01-01T00:00:00.000Z",
          taskCount: 1,
          outboundCount: 0,
          foldedTaskCount: 0,
          isExpanded: false,
          relatedRootTaskIds: ["root_other"],
        },
      ],
      tasks: [],
    };

    let matchedTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      matchedTree = TestRenderer.create(
        <BotGraphBlockedDrawerBody
          bot={targetBot}
          focusRootTaskId="root_target"
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          topology={topo}
          theme={DARK_THEME}
          pendingBlockedRetries={{}}
          onChangePendingBlockedRetries={vi.fn()}
          dispatchedBlockedThreads={{}}
          onChangeDispatchedBlockedThreads={vi.fn()}
          resolveBotName={(id) => id}
          onOpenTaskFlow={vi.fn()}
          onTaskMutated={vi.fn()}
        />,
      );
      await flush();
    });
    const matchedText = collectText(matchedTree.root).join(" ");
    expect(matchedText).toContain("Target root question");
    expect(matchedText).not.toContain("Unrelated bot question");
    await act(async () => matchedTree.unmount());

    let unmatchedTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      unmatchedTree = TestRenderer.create(
        <BotGraphBlockedDrawerBody
          bot={targetBot}
          focusRootTaskId="root_with_no_reply"
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          topology={topo}
          theme={DARK_THEME}
          pendingBlockedRetries={{}}
          onChangePendingBlockedRetries={vi.fn()}
          dispatchedBlockedThreads={{}}
          onChangeDispatchedBlockedThreads={vi.fn()}
          resolveBotName={(id) => id}
          onOpenTaskFlow={vi.fn()}
          onTaskMutated={vi.fn()}
        />,
      );
      await flush();
    });
    const unmatchedText = collectText(unmatchedTree.root).join(" ");
    expect(unmatchedText).not.toContain("Target root question");
    expect(unmatchedText).not.toContain("Unrelated bot question");
    await act(async () => unmatchedTree.unmount());
  });

  it("removes duplicate idle-bots toggle from desktop live toolbar and flips footer pill copy when expanded", async () => {
    setPlatformOs("web");
    localeBox.current = "zh-CN";
    const base = makeShowcaseWithSilentIdleBot();
    const onToggleIdleBots = vi.fn();

    let collapsedTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      collapsedTree = TestRenderer.create(
        <BotGraphLiveView
          topology={base}
          show30dOverlay={false}
          showIdleBots={false}
          selectedKey={null}
          containerWidth={1440}
          theme={DARK_THEME}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={onToggleIdleBots}
          onSelect={() => {}}
          onOpenBotSchedules={() => {}}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
      );
      await flush();
    });
    expect(findAllByTestId(collapsedTree.root, "bot-live-idle-bots-toggle")).toHaveLength(0);
    expect(countUniqueButtonsByTestId(collapsedTree.root, "bot-live-overlay-30d-toggle")).toBe(1);
    const footerBtn = findByTestId(collapsedTree.root, "bot-live-footer-idle-bots");
    expect(footerBtn.props.accessibilityState).toEqual({ expanded: false });
    expect(collectText(footerBtn).join("")).toContain("空闲助手");
    await act(async () => {
      footerBtn.props.onPress();
      await flush();
    });
    expect(onToggleIdleBots).toHaveBeenCalledTimes(1);
    await act(async () => collapsedTree.unmount());

    let expandedTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      expandedTree = TestRenderer.create(
        <BotGraphLiveView
          topology={base}
          show30dOverlay={false}
          showIdleBots
          selectedKey={null}
          containerWidth={1440}
          theme={DARK_THEME}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={onToggleIdleBots}
          onSelect={() => {}}
          onOpenBotSchedules={() => {}}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
      );
      await flush();
    });
    const expandedFooterBtn = findByTestId(expandedTree.root, "bot-live-footer-idle-bots");
    expect(expandedFooterBtn.props.accessibilityState).toEqual({ expanded: true });
    expect(collectText(expandedFooterBtn).join("")).toBe("收起空闲助手 (1)");
    await act(async () => expandedTree.unmount());
  });

  it("adds desktop vertical scroll fade hint on delegate modal workspaces without re-adding compact strip fade", async () => {
    setPlatformOs("web");
    const base = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const manyWorkspaces = Array.from({ length: 6 }, (_, i) => ({
      ...base.workspaceGroups[0]!,
      nodeKey: `ws:w-${i}`,
      workspaceId: `w-${i}`,
      name: `workspace-${i}`,
      branch: `feat/item-${i}`,
    }));
    const palette = buildCommandCenterPalette(true);

    let desktopTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      desktopTree = TestRenderer.create(
        <BotCommandCenterDelegateModal
          open
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          bots={base.bots}
          workspaces={manyWorkspaces}
          palette={palette}
          theme={DARK_THEME}
          compact={false}
          onClose={() => {}}
          onDelegated={() => {}}
        />,
      );
      await flush();
    });
    expect(findAllByTestId(desktopTree.root, "cc-delegate-workspace-strip-fade")).toHaveLength(0);
    // Not overflowing yet -> no scroll fade rendered
    expect(findAllByTestId(desktopTree.root, "cc-delegate-workspace-scroll-fade")).toHaveLength(0);
    const wsScroll = findByTestId(desktopTree.root, "cc-delegate-workspace-scroll");
    await act(async () => {
      wsScroll.props.onLayout({ nativeEvent: { layout: { height: 96 } } });
      wsScroll.props.onContentSizeChange(320, 96);
      await flush();
    });
    expect(findAllByTestId(desktopTree.root, "cc-delegate-workspace-scroll-fade")).toHaveLength(0);
    // Genuine overflow -> render bottom scroll fade
    await act(async () => {
      wsScroll.props.onContentSizeChange(320, 148);
      await flush();
    });
    const fade = findByTestId(desktopTree.root, "cc-delegate-workspace-scroll-fade");
    expect(fade.props.pointerEvents).toBe("none");
    await act(async () => desktopTree.unmount());

    // Compact mode keeps horizontal strip fade intact
    let compactTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      compactTree = TestRenderer.create(
        <BotCommandCenterDelegateModal
          open
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          bots={base.bots}
          workspaces={manyWorkspaces}
          palette={palette}
          theme={DARK_THEME}
          compact
          onClose={() => {}}
          onDelegated={() => {}}
        />,
      );
      await flush();
    });
    expect(findByTestId(compactTree.root, "cc-delegate-workspace-strip-fade")).toBeDefined();
    await act(async () => compactTree.unmount());
  });
});
