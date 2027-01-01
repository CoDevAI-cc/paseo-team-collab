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
const hostsOverrideBox = vi.hoisted(() => ({
  current: null as ReadonlyArray<{ serverId: string; label: string; status?: string }> | null,
}));
hostModuleBox.current = previewHost;

vi.mock("@getpaseo/plugin/client", async () => {
  const utils = await import("./helpers/rnw-test-utils.js");
  return {
    ...utils.createBotUiClientMock({ hostModuleBox, hostsOverrideBox }),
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

import { BotGraphDetailDrawer, type BotGraphSelection } from "../client/bot-graph-detail-drawer.js";
import { BotGraphScreen } from "../client/bot-graph-screen.js";
import {
  buildHistoryEventsFromTopology,
  groupArchivedWorkspacesByRepo,
  resolveTriggerNextRunLabel,
} from "../client/bot-graph-tabs.js";
import { BotTaskFlowView, groupFlowTasksByBot } from "../client/bot-task-flow-view.js";
import {
  BotTopologyView,
  formatTriggerDisplayTitle,
  resolveTopologyEdgeCapsulePositions,
} from "../client/bot-topology-view.js";
import { withColorAlpha } from "../client/appearance.js";
import {
  notifyBotTasksChanged,
  registerTeamCollabHost,
  resetTeamCollabHostRegistry,
} from "../client/host-registry.js";
import * as messagesModule from "../client/messages.js";
import {
  getSidebarPreferences,
  resetSidebarPreferencesForTests,
  updateSidebarPreferences,
} from "../client/web.js";
import { Pressable, StyleSheet } from "react-native";
import { ActionButton } from "../client/ui-primitives.js";
import { buildShowcaseBotTaskFlow, buildShowcaseBotTopology } from "../preview/showcase.js";
import {
  capturePlatformAndWindow,
  collectTextContent,
  findAllByTestIdUnique,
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
    vi.restoreAllMocks();
    vi.clearAllMocks();
    hostsOverrideBox.current = null;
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
    const focusBannerCalls: Array<Record<string, unknown> | undefined> = [];
    const origUseTranslation = messagesModule.useTeamCollabTranslation;
    vi.spyOn(messagesModule, "useTeamCollabTranslation").mockImplementation(() => {
      const res = origUseTranslation();
      const wrappedT = ((key: string, params?: Record<string, unknown>) => {
        if (key === "botGraph.focusActiveBanner") {
          focusBannerCalls.push(params);
        }
        return (res.t as (k: string, p?: Record<string, unknown>) => string)(key, params);
      }) as typeof res.t;
      return { ...res, t: wrappedT };
    });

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

    const liveCanvas = findByTestIdUnique(tree.root, "bot-live-canvas");
    expect(liveCanvas).toBeDefined();
    expect(tree.root.findAll((n) => n.type === "svg").length).toBeGreaterThanOrEqual(1);
    const liveText = collectTextContent(liveCanvas).join(" ");
    expect(liveText).not.toContain("waiting_permission");
    expect(liveText).not.toContain("in_progress");
    expect(liveText).not.toContain("needs_input");

    // Workspace card opens drawer with archived agents & localized runtime statuses
    const wsBtn = findByTestIdUnique(tree.root, "graph-node-ws:ws-apple-pay");
    await act(async () => {
      (wsBtn.props as { onPress: () => void }).onPress();
      await flush();
    });
    const drawer = findByTestIdUnique(tree.root, "bot-graph-detail-drawer");
    const wsDrawerText = collectTextContent(drawer).join(" ");
    expect(wsDrawerText).toContain("Pay Canary Run #417");
    expect(wsDrawerText).not.toContain("waiting_permission");
    expect(wsDrawerText).not.toContain("in_progress");

    // 30d History overlay toggle (single unified toggle inside Filter popover) persists preference
    const filterBtn = findByTestIdUnique(tree.root, "bot-graph-filter-btn");
    await act(async () => {
      (filterBtn.props as { onPress: () => void }).onPress();
      await flush();
    });
    const histToggle = findByTestIdUnique(tree.root, "bot-graph-overlay-30d-toggle");
    await act(async () => {
      (histToggle.props as { onPress: () => void }).onPress();
      await flush();
    });
    expect(getSidebarPreferences().botGraphShowHistory30d).toBe(true);

    await act(async () => {
      (histToggle.props as { onPress: () => void }).onPress();
      await flush();
    });
    expect(getSidebarPreferences().botGraphShowHistory30d).toBe(false);
    await act(async () => {
      (
        findByTestIdUnique(tree.root, "bot-graph-filter-btn").props as { onPress: () => void }
      ).onPress();
      await flush();
    });

    // Click edge capsule -> drawer localizes edge item kind and status
    const activeEdgeBtn = tree.root.find(
      (n) =>
        typeof n.props?.testID === "string" &&
        n.props.testID.startsWith("bot-live-edge-cap-bot:release-conductor->bot:qa-triage"),
    );
    await act(async () => {
      (activeEdgeBtn.props as { onPress: () => void }).onPress();
      await flush();
    });
    const edgeDrawerText = collectTextContent(
      findByTestIdUnique(tree.root, "bot-graph-detail-drawer"),
    ).join(" ");
    expect(edgeDrawerText).not.toContain("in_progress");
    expect(edgeDrawerText).not.toContain("waiting_permission");

    // Click qa-triage bot -> drawer renders InPlacePermissionPanel & localized status
    const qaBotBtn = findByTestIdUnique(tree.root, "graph-node-bot:qa-triage");
    await act(async () => {
      (qaBotBtn.props as { onPress: () => void }).onPress();
      await flush();
    });
    const qaDrawerText = collectTextContent(
      findByTestIdUnique(tree.root, "bot-graph-detail-drawer"),
    ).join(" ");
    expect(qaDrawerText).not.toContain("waiting_permission");
    expect(qaDrawerText).toContain("botGraph.runtimeStatusWaitingPermission");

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

    expect(findByTestIdUnique(tree.root, "bot-live-canvas")).toBeDefined();
    const screenTextAfterLocate = collectTextContent(
      findByTestIdUnique(tree.root, "bot-graph-screen"),
    ).join(" ");
    expect(screenTextAfterLocate).not.toContain("tsk_checkout_cutover");
    await act(async () => {
      tree.unmount();
    });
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

  it("routes non-primary pendingPermissionEntries to their real agentId even when primaryAgentId is null (HIGH #3)", async () => {
    setPlatformOs("web");
    const respondCalls: Array<{ agentId: string; requestId: string }> = [];
    let drawerApproved = false;
    vi.spyOn(previewHost, "getPaseoClient").mockReturnValue({
      agents: {
        ref: (agentId: string) => ({
          refresh: async () => ({
            agent: {
              id: agentId,
              pendingPermissions: drawerApproved
                ? []
                : [{ id: "perm_side_thread_1", kind: "tool", name: "Bash", title: "Run check" }],
            },
          }),
          respondToPermission: async (opts: { requestId: string }) => {
            respondCalls.push({ agentId, requestId: opts.requestId });
            drawerApproved = true;
          },
          send: async () => {},
        }),
      },
    } as never);

    const topo = buildShowcaseBotTopology("mac-studio-01");
    const baseBot = topo.bots[0]!;
    const sidePerm = {
      requestId: "perm_side_thread_1",
      kind: "tool" as const,
      name: "Bash",
      title: "Approve side thread execution",
      description: "Run non-primary worker check",
      command: "npm test",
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
    };

    const layout = { compact: false, platform: "web" as const, width: 1280, height: 820 } as never;
    const onPermDone = vi.fn();
    let drawerTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      drawerTree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{
            kind: "bot",
            bot: {
              ...baseBot,
              primaryAgentId: null,
              waitingPermissionCount: 1,
              pendingPermissions: [sidePerm],
              pendingPermissionEntries: [{ agentId: "ag_side_thread_99", permission: sidePerm }],
            },
          }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={topo}
          flow={null}
          wideDesktop
          theme={TEST_THEME}
          layout={layout}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={onPermDone}
        />,
      );
      await flush();
    });

    const allowBtn = drawerTree.root.find(
      (n) => (n.props as { accessibilityLabel?: string }).accessibilityLabel === "Allow",
    );
    await act(async () => {
      await (allowBtn.props as { onPress: () => Promise<void> }).onPress();
      await flush();
    });

    expect(respondCalls).toEqual([
      { agentId: "ag_side_thread_99", requestId: "perm_side_thread_1" },
    ]);
    expect(onPermDone).toHaveBeenCalledTimes(1);
    await act(async () => {
      drawerTree.unmount();
    });
  });

  it("resets state on host change, syncs drawer after permission approval, highlights params.taskId, and guards against unmount setState (MEDIUM #6)", async () => {
    setPlatformOs("web");
    const topoHost1 = buildShowcaseBotTopology("host-1");
    const flowHost1 = buildShowcaseBotTaskFlow("host-1", "tsk_checkout_cutover");
    const topoHost2 = buildShowcaseBotTopology("host-2");

    let resolvedPerm = false;
    const respondCalls: string[] = [];
    vi.spyOn(previewHost, "getPaseoClient").mockReturnValue({
      agents: {
        ref: (agentId: string) => ({
          refresh: async () => ({
            agent: {
              id: agentId,
              pendingPermissions: resolvedPerm
                ? []
                : [
                    {
                      id: "perm_showcase_pay_1",
                      kind: "tool",
                      name: "Bash",
                      title: "Run Safari Pay smoke verification script",
                    },
                  ],
            },
          }),
          respondToPermission: async () => {
            respondCalls.push(agentId);
            resolvedPerm = true;
          },
          send: async () => {},
        }),
      },
    } as never);

    let resolveSlowHost2!: (val: ReturnType<typeof buildShowcaseBotTopology>) => void;
    const slowHost2Promise = new Promise<ReturnType<typeof buildShowcaseBotTopology>>((resolve) => {
      resolveSlowHost2 = resolve;
    });

    const reg1 = registerTeamCollabHost({
      hostId: "host-1",
      assignWorkspace: async (ws) => ({
        workspaceId: ws,
        owner: null,
        gitConfigured: false,
        isWorktree: false,
      }),
      fetchSnapshot: async () => {
        throw new Error("unused");
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      getBotTopology: async () => {
        if (!resolvedPerm) return topoHost1;
        return {
          ...topoHost1,
          workspaceGroups: topoHost1.workspaceGroups.map((wg) => ({
            ...wg,
            activeAgents: wg.activeAgents.map((ag) => ({ ...ag, pendingPermissions: [] })),
          })),
        };
      },
      getBotTaskFlow: async () => flowHost1,
    });
    const reg2 = registerTeamCollabHost({
      hostId: "host-2",
      assignWorkspace: async (ws) => ({
        workspaceId: ws,
        owner: null,
        gitConfigured: false,
        isWorktree: false,
      }),
      fetchSnapshot: async () => {
        throw new Error("unused");
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      getBotTopology: async () => slowHost2Promise,
      getBotTaskFlow: async () => buildShowcaseBotTaskFlow("host-2", "tsk_checkout_cutover"),
    });

    const layout = { compact: false, platform: "web" as const, width: 1280, height: 820 } as never;
    const hosts = [
      { id: "host-1", serverId: "host-1", label: "Host 1" },
      { id: "host-2", serverId: "host-2", label: "Host 2" },
    ];

    // 1. params.taskId highlights specific child task node on initial Task Flow open
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphScreen
          theme={TEST_THEME}
          host={hosts[0] as never}
          layout={layout}
          params={{
            hostId: "host-1",
            tab: "task_flow",
            rootTaskId: "tsk_checkout_cutover",
            taskId: "tsk_cutover_ledger",
            actorMemberId: "alice",
          }}
        />,
      );
      await flush();
    });

    const drawerSelectedChild = findByTestIdUnique(tree.root, "bot-graph-detail-drawer");
    expect(collectTextContent(drawerSelectedChild).join(" ")).toContain(
      "Reconcile webhook settlement ledger balance",
    );

    // 2. Switch to Live, select workspace containing agent with pending permission, approve -> drawer immediately clears stale permission
    const topoTab = tree.root.find(
      (n) =>
        typeof n.props?.accessibilityLabel === "string" &&
        n.props.accessibilityLabel.startsWith("botGraph.tabTopology"),
    );
    await act(async () => {
      (topoTab.props as { onPress: () => void }).onPress();
      await flush();
    });
    const permWsBtn = findByTestIdUnique(tree.root, "graph-node-ws:ws-apple-pay");
    await act(async () => {
      (permWsBtn.props as { onPress: () => void }).onPress();
      await flush();
    });
    const allowBtn = tree.root.find(
      (n) => (n.props as { accessibilityLabel?: string }).accessibilityLabel === "Allow",
    );
    await act(async () => {
      await (allowBtn.props as { onPress: () => Promise<void> }).onPress();
      await flush();
    });
    expect(respondCalls).toEqual(["ag-pay-verify"]);
    const syncedDrawer = findByTestIdUnique(tree.root, "bot-graph-detail-drawer");
    expect(
      syncedDrawer.findAll(
        (n) => (n.props as { accessibilityLabel?: string }).accessibilityLabel === "Allow",
      ),
    ).toHaveLength(0);

    // 3. Switch host pill -> clears drawer selection immediately, and unmount before slow fetch settles causes no errors
    const host2Pill = findByTestIdUnique(tree.root, "bot-graph-host-pill-host-2");
    await act(async () => {
      (host2Pill.props as { onPress: () => void }).onPress();
      await flush();
    });
    expect(tree.root.findAll((n) => n.props?.testID === "bot-graph-detail-drawer")).toHaveLength(0);

    const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await act(async () => {
      tree.unmount();
    });
    await act(async () => {
      resolveSlowHost2(topoHost2);
      await flush();
    });
    expect(consoleErrSpy).not.toHaveBeenCalled();

    reg1.dispose();
    reg2.dispose();
  });

  it("resolves Agent focus labels, uses localized fallback without raw IDs, and translates trigger run statuses in drawer", async () => {
    setPlatformOs("web");
    const topo = buildShowcaseBotTopology("mac-studio-01");
    const focusTargets: Array<string | undefined> = [];
    const origUseTranslation = messagesModule.useTeamCollabTranslation;
    vi.spyOn(messagesModule, "useTeamCollabTranslation").mockImplementation(() => {
      const res = origUseTranslation();
      const wrappedT = ((key: string, params?: Record<string, unknown>) => {
        if (key === "botGraph.focusActiveBanner") {
          focusTargets.push(String(params?.target ?? ""));
        }
        return (res.t as (k: string, p?: Record<string, unknown>) => string)(key, params);
      }) as typeof res.t;
      return { ...res, t: wrappedT };
    });

    // 1. Focus on an Agent node resolves its human title
    let topoTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      topoTree = TestRenderer.create(
        <BotTopologyView
          topology={topo}
          showHistory30d
          focusRootTaskId={null}
          focusNodeKey="agent:ag-pay-verify"
          selectedKey={null}
          containerWidth={1280}
          theme={TEST_THEME}
          onSelect={() => {}}
          onClearFocus={() => {}}
        />,
      );
      await flush();
    });
    expect(focusTargets.at(-1)).toBe("Safari Pay Approval Gate");
    expect(collectTextContent(topoTree.root).join(" ")).not.toContain("agent:ag-pay-verify");

    // 2. Unknown root task / agent ID falls back to localized label, never raw tsk_ or agent: IDs
    await act(async () => {
      topoTree.update(
        <BotTopologyView
          topology={topo}
          showHistory30d
          focusRootTaskId="tsk_unknown_999"
          focusNodeKey="agent:missing"
          selectedKey={null}
          containerWidth={1280}
          theme={TEST_THEME}
          onSelect={() => {}}
          onClearFocus={() => {}}
        />,
      );
      await flush();
    });
    expect(focusTargets.at(-1)).toBe("botGraph.focusFallbackTarget");
    const fallbackText = collectTextContent(topoTree.root).join(" ");
    expect(fallbackText).not.toContain("tsk_unknown_999");
    expect(fallbackText).not.toContain("agent:missing");
    await act(async () => {
      topoTree.unmount();
    });

    // 3. Edge drawer localizes BotTriggerRunStatus values instead of exposing raw snake_case
    const layout = { compact: false, platform: "web" as const, width: 1280, height: 820 } as never;
    let drawerTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      drawerTree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{
            kind: "edge",
            edge: {
              edgeKey: "trigger_bot:sched:morning->bot:release-conductor",
              kind: "trigger_bot",
              fromNodeKey: "trigger:sched:morning",
              toNodeKey: "bot:release-conductor",
              count: 5,
              severity: "normal",
              rootTaskIds: [],
              items: [
                {
                  kind: "event",
                  id: "run_1",
                  title: "Morning Run Queued",
                  status: "queued",
                  rootTaskId: null,
                  createdAt: "2026-12-18T08:00:00.000Z",
                },
                {
                  kind: "event",
                  id: "run_2",
                  title: "Quiet Hours Check",
                  status: "skipped_quiet_hours",
                  rootTaskId: null,
                  createdAt: "2026-12-18T07:00:00.000Z",
                },
                {
                  kind: "event",
                  id: "run_3",
                  title: "Budget Guardrail Check",
                  status: "blocked_budget",
                  rootTaskId: null,
                  createdAt: "2026-12-18T06:00:00.000Z",
                },
                {
                  kind: "event",
                  id: "run_4",
                  title: "Rate Limit Check",
                  status: "blocked_rate_limit",
                  rootTaskId: null,
                  createdAt: "2026-12-18T05:00:00.000Z",
                },
                {
                  kind: "event",
                  id: "run_5",
                  title: "Cooldown Check",
                  status: "skipped_cooldown",
                  rootTaskId: null,
                  createdAt: "2026-12-18T04:00:00.000Z",
                },
              ],
            },
          }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={topo}
          flow={null}
          wideDesktop
          theme={TEST_THEME}
          layout={layout}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });

    const drawerText = collectTextContent(drawerTree.root).join(" ");
    expect(drawerText).toContain("botGraph.triggerStatusQueued");
    expect(drawerText).toContain("botGraph.triggerStatusSkippedQuietHours");
    expect(drawerText).toContain("botGraph.triggerStatusBlockedBudget");
    expect(drawerText).toContain("botGraph.triggerStatusBlockedRateLimit");
    expect(drawerText).toContain("botGraph.triggerStatusSkippedCooldown");
    expect(drawerText).not.toContain("skipped_quiet_hours");
    expect(drawerText).not.toContain("blocked_budget");
    expect(drawerText).not.toContain("blocked_rate_limit");
    expect(drawerText).not.toContain("skipped_cooldown");
    await act(async () => {
      drawerTree.unmount();
    });
  });

  it("renders compact linked-thread pills on Task Flow cards and clickable thread rows in Detail Drawer", async () => {
    setPlatformOs("web");
    const openWorkbenchMock = vi.fn();
    const reg = registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: async () => ({ ok: true, workspaceId: "ws", owner: null }) as never,
      fetchSnapshot: async () => ({}) as never,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      openBotWorkbench: openWorkbenchMock,
    });
    const layout = { compact: false, platform: "web" as const };
    const topo = buildShowcaseBotTopology("mac-studio-01");
    const baseFlow = buildShowcaseBotTaskFlow("mac-studio-01");
    const firstTask = baseFlow.tasks[0]!;
    const linkedThreads = [
      {
        threadId: "thr_flow_ui_1",
        botId: firstTask.ownerBotId,
        title: "v2.5 Cutover",
        kind: "human" as const,
        isPrimary: false,
        pinned: false,
        lifecycleState: "ready_to_archive" as const,
        archivedAt: null,
        archivedReason: null,
        autoArchiveAt: "2026-12-19T12:00:00.000Z",
        relation: "source" as const,
      },
      {
        threadId: "thr_flow_ui_2",
        botId: firstTask.ownerBotId,
        title: "Old Thread",
        kind: "human" as const,
        isPrimary: false,
        pinned: false,
        lifecycleState: "archived" as const,
        archivedAt: "2026-12-18T12:00:00.000Z",
        archivedReason: "tasks_completed" as const,
        autoArchiveAt: null,
        relation: "link" as const,
      },
    ];
    const enrichedTask = {
      ...firstTask,
      sourceThreadId: "thr_flow_ui_1",
      linkedThreads,
    };
    const enrichedFlow = {
      ...baseFlow,
      tasks: [enrichedTask, ...baseFlow.tasks.slice(1)],
    };

    let flowTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      flowTree = TestRenderer.create(
        <BotTaskFlowView
          rootTaskChoices={topo.rootTaskChoices}
          selectedRootTaskId={enrichedFlow.rootTaskId}
          flow={enrichedFlow}
          loading={false}
          layoutMode="swimlane"
          selectedTaskId={enrichedTask.taskId}
          containerWidth={1280}
          compactLayout={false}
          theme={TEST_THEME}
          onSelectRootTask={() => {}}
          onChangeLayoutMode={() => {}}
          onSelectTask={() => {}}
          onLocateInTopology={() => {}}
          onSelectAgent={() => {}}
        />,
      );
      await flush();
    });

    const pill = findByTestIdUnique(flowTree.root, `bot-flow-thread-pill-${enrichedTask.taskId}`);
    expect(collectTextContent(pill).join(" ")).toContain("v2.5 Cutover +1");
    await act(async () => flowTree.unmount());

    let drawerTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      drawerTree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "task_node", task: enrichedTask }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={topo}
          flow={enrichedFlow}
          wideDesktop
          theme={TEST_THEME}
          layout={layout}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });

    const section = findByTestIdUnique(drawerTree.root, "bot-graph-drawer-linked-threads");
    const sectionText = collectTextContent(section).join(" ");
    expect(sectionText).toContain("v2.5 Cutover");
    expect(sectionText).toContain("bots.threadKindHuman");
    expect(sectionText).toContain("bots.threadLifecycleReady");
    expect(sectionText).toContain("Old Thread");
    expect(sectionText).toContain("bots.threadLifecycleArchived");

    const openBtn = findByTestIdUnique(
      drawerTree.root,
      "bot-graph-drawer-open-thread-thr_flow_ui_1",
    );
    await act(async () => {
      (openBtn.props as { onPress: () => void }).onPress();
    });
    expect(openWorkbenchMock).toHaveBeenCalledWith({
      hostId: "mac-studio-01",
      botId: enrichedTask.ownerBotId,
      botName: enrichedTask.ownerBotName,
      threadId: "thr_flow_ui_1",
      actorMemberId: "alice",
    });

    await act(async () => drawerTree.unmount());
    reg.dispose();
  });

  it("renders unified member lifecycle summary without activeTaskCount on topology cards and member detail drawer", async () => {
    setPlatformOs("web");
    const topo = buildShowcaseBotTopology("mac-studio-01");
    const layout = { compact: false, platform: "web" as const, width: 1280, height: 820 } as never;

    let topoTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      topoTree = TestRenderer.create(
        <BotTopologyView
          topology={topo}
          showHistory30d
          focusRootTaskId={null}
          focusNodeKey={null}
          selectedKey={null}
          containerWidth={1280}
          theme={TEST_THEME}
          onSelect={() => {}}
          onClearFocus={() => {}}
        />,
      );
      await flush();
    });

    const aliceCard = findByTestIdUnique(topoTree.root, "graph-node-member:alice");
    const aliceText = collectTextContent(aliceCard).join(" ");
    expect(aliceText).toContain("botGraph.memberBotsCount");
    expect(aliceText).toContain("botGraph.memberRunningCount");
    expect(aliceText).toContain("botGraph.runtimeStatusDelegationWaiting");
    expect(aliceText).not.toContain("botGraph.memberNeedsReplyCount");
    expect(aliceText).not.toContain("botGraph.activeTasksCount");
    expect(aliceText).not.toContain("botGraph.activeTasksCountOne");

    const bobCard = findByTestIdUnique(topoTree.root, "graph-node-member:bob");
    const bobText = collectTextContent(bobCard).join(" ");
    expect(bobText).toContain("botGraph.memberBotsCountOne");
    expect(bobText).toContain("botGraph.memberAwaitingApprovalCount");
    expect(bobText).not.toContain("botGraph.activeTasksCount");

    await act(async () => topoTree.unmount());

    const aliceMember = topo.members.find((m) => m.memberId === "alice")!;
    let drawerTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      drawerTree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "member", member: aliceMember }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={topo}
          flow={null}
          wideDesktop
          theme={TEST_THEME}
          layout={layout}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });

    const drawerText = collectTextContent(drawerTree.root).join(" ");
    expect(drawerText).toContain("botGraph.memberBotsCount");
    expect(drawerText).toContain("botGraph.memberRunningCount");
    expect(drawerText).toContain("botGraph.runtimeStatusDelegationWaiting");
    expect(drawerText).not.toContain("botGraph.memberNeedsReplyCount");
    expect(drawerText).not.toContain("botGraph.activeTasksCount");
    expect(drawerText).not.toContain("botGraph.activeTasksCountOne");
    await act(async () => drawerTree.unmount());
  });

  it("renders bot thread summary, expands subrows with kind/lifecycle/waiting duration, routes Needs reply click, and expands +N overflow in detail drawer", async () => {
    setPlatformOs("web");
    const openWorkbenchMock = vi.fn();
    const reg = registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: async () => ({ ok: true, workspaceId: "ws", owner: null }) as never,
      fetchSnapshot: async () => ({}) as never,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      openBotWorkbench: openWorkbenchMock,
    });

    const topo = buildShowcaseBotTopology("mac-studio-01");
    const mkExtra = (id: string, title: string, idx: number) => ({
      threadId: id,
      botId: "release-conductor",
      agentId: `ag-${id}`,
      title,
      kind: "human" as const,
      lifecycleState: "active" as const,
      runtimeStatus: "idle" as const,
      isPrimary: false,
      needsReply: false,
      waitingSince: null,
      waitingDurationMs: null,
      lastActivityAt: `2026-12-18T10:0${idx}:00.000Z`,
    });
    const baseBot = topo.bots.find((b) => b.botId === "release-conductor")!;
    const expandedTopo = {
      ...topo,
      threads: [],
      tasks: [],
      handoffTargets: [],
      bots: topo.bots.map((b) =>
        b.botId !== "release-conductor"
          ? b
          : {
              ...baseBot,
              activeThreadCount: 7,
              needsReplyThreadCount: 1,
              threadSummaries: [
                ...baseBot.threadSummaries.slice(0, 3),
                {
                  ...mkExtra("thr-cond-4", "Canary Metrics Check", 4),
                  lifecycleState: "ready_to_archive" as const,
                },
                mkExtra("thr-cond-5", "EU Rollout Sync", 5),
              ],
              extraThreads: [
                mkExtra("thr-cond-6", "Post-Deploy Audit", 2),
                mkExtra("thr-cond-7", "Rollback Runbook Review", 1),
              ],
            },
      ),
    };

    const layout = { compact: false, platform: "web" as const, width: 1280, height: 820 } as never;
    let screenTree!: TestRenderer.ReactTestRenderer;
    const regTopo = registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: async () => ({ ok: true, workspaceId: "ws", owner: null }) as never,
      fetchSnapshot: async () => ({}) as never,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      openBotWorkbench: openWorkbenchMock,
      getBotTopology: async () => expandedTopo,
    });

    const TestThreadHarness = () => {
      const [sel, setSel] = React.useState<BotGraphSelection | null>(null);
      return (
        <>
          <BotTopologyView
            topology={expandedTopo}
            showHistory30d={false}
            focusRootTaskId={null}
            focusNodeKey={null}
            selectedKey={null}
            containerWidth={1280}
            theme={TEST_THEME}
            onSelect={(next) => setSel(next)}
            onOpenThread={(botId, threadId, botName) =>
              openWorkbenchMock({
                hostId: "mac-studio-01",
                botId,
                ...(botName ? { botName } : {}),
                threadId,
                actorMemberId: "alice",
              })
            }
            onClearFocus={() => {}}
          />
          <BotGraphDetailDrawer
            selection={sel}
            hostId="mac-studio-01"
            actorMemberId="alice"
            topology={expandedTopo}
            flow={null}
            wideDesktop
            theme={TEST_THEME}
            layout={layout}
            onClose={() => setSel(null)}
            onOpenTaskFlow={() => {}}
            onLocateInTopology={() => {}}
            onPermissionCompleted={() => {}}
          />
        </>
      );
    };

    await act(async () => {
      screenTree = TestRenderer.create(<TestThreadHarness />);
      await flush();
    });

    const toggleBtn = findByTestIdUnique(
      screenTree.root,
      "bot-card-threads-toggle-release-conductor",
    );
    expect(collectTextContent(toggleBtn).join(" ")).toContain("botGraph.botThreadsCount");

    // Needs reply pill opens the waiting thread directly
    const needsReplyBtn = findByTestIdUnique(
      screenTree.root,
      "bot-card-needs-reply-release-conductor",
    );
    expect(collectTextContent(needsReplyBtn).join(" ")).toContain(
      "botGraph.botThreadsNeedsReplyOne",
    );
    await act(async () => {
      (needsReplyBtn.props as { onPress: () => void }).onPress();
    });
    expect(openWorkbenchMock).toHaveBeenCalledWith({
      hostId: "mac-studio-01",
      botId: "release-conductor",
      botName: "Release Conductor",
      threadId: "thr-conductor-apple-pay",
      actorMemberId: "alice",
    });

    // Expand thread subrows
    await act(async () => {
      (toggleBtn.props as { onPress: () => void }).onPress();
      await flush();
    });
    const subList = findByTestIdUnique(screenTree.root, "bot-card-threads-list-release-conductor");
    const subText = collectTextContent(subList).join(" ");
    expect(subText).toContain("v2.4 Checkout Cutover");
    expect(subText).toContain("bots.threadKindHuman");
    expect(subText).toContain("bots.threadLifecycleActive");
    expect(subText).toContain("18m");
    expect(subText).toContain("bots.threadLifecycleReady");

    // Overflow +2 button opens Bot detail drawer listing all 7 threads
    const overflowBtn = findByTestIdUnique(
      screenTree.root,
      "bot-card-threads-overflow-release-conductor",
    );
    expect(collectTextContent(overflowBtn).join(" ")).toContain("botGraph.botThreadsOverflow");
    await act(async () => {
      (overflowBtn.props as { onPress: () => void }).onPress();
      await flush();
    });

    const drawerThreads = findByTestIdUnique(screenTree.root, "bot-graph-drawer-bot-threads");
    const drawerThreadsText = collectTextContent(drawerThreads).join(" ");
    expect(drawerThreadsText).toContain("v2.4 Checkout Cutover");
    expect(drawerThreadsText).toContain("Post-Deploy Audit");
    expect(drawerThreadsText).toContain("Rollback Runbook Review");

    openWorkbenchMock.mockClear();
    const openExtraBtn = findByTestIdUnique(
      screenTree.root,
      "bot-graph-drawer-open-bot-thread-thr-cond-7",
    );
    await act(async () => {
      (openExtraBtn.props as { onPress: () => void }).onPress();
    });
    expect(openWorkbenchMock).toHaveBeenCalledWith({
      hostId: "mac-studio-01",
      botId: "release-conductor",
      botName: "Release Conductor",
      threadId: "thr-cond-7",
      actorMemberId: "alice",
    });

    await act(async () => screenTree.unmount());
    regTopo.dispose();
    reg.dispose();
  });

  it("handles legacy empty lifecycleSummary without Idle, 0-thread static card/empty drawer, >50 thread truncation notice, and host-scoped expansion reset", async () => {
    setPlatformOs("web");
    const layout = { compact: false, platform: "web" as const, width: 1280, height: 820 } as never;
    const baseTopo = buildShowcaseBotTopology("mac-studio-01");

    // 1. Legacy member with activeBotCount: 2 and lifecycleSummary.totalBots === 0 skips Idle
    const legacyTopo = {
      ...baseTopo,
      threads: [],
      tasks: [],
      handoffTargets: [],
      members: [
        {
          nodeKey: "member:legacy",
          memberId: "legacy",
          name: "Legacy Owner",
          activeBotCount: 2,
          lifecycleSummary: {
            totalBots: 0,
            runningBots: 0,
            needsReplyBots: 0,
            waitingPermissionBots: 0,
            errorBots: 0,
            pausedBots: 0,
            idleBots: 0,
          },
        },
      ],
      bots: baseTopo.bots.map((b) =>
        b.botId !== "alice-messenger"
          ? b
          : {
              ...b,
              activeThreadCount: 0,
              needsReplyThreadCount: 0,
              threadSummaries: [],
              extraThreads: [],
            },
      ),
    };

    let topoTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      topoTree = TestRenderer.create(
        <BotTopologyView
          topology={legacyTopo}
          showHistory30d
          focusRootTaskId={null}
          focusNodeKey={null}
          selectedKey={null}
          containerWidth={1280}
          theme={TEST_THEME}
          onSelect={() => {}}
          onClearFocus={() => {}}
        />,
      );
      await flush();
    });

    const legacyMemberCard = findByTestIdUnique(topoTree.root, "graph-node-member:legacy");
    const legacyMemberText = collectTextContent(legacyMemberCard).join(" ");
    expect(legacyMemberText).toContain("botGraph.memberBotsCount");
    expect(legacyMemberText).not.toContain("botGraph.runtimeStatusIdle");

    // 2. 0-thread bot card is static (no toggle or needs-reply button)
    expect(
      topoTree.root.findAll((n) => n.props?.testID === "bot-card-threads-toggle-alice-messenger"),
    ).toHaveLength(0);
    expect(
      topoTree.root.findAll((n) => n.props?.testID === "bot-card-needs-reply-alice-messenger"),
    ).toHaveLength(0);

    // 3. Expanding release-conductor on host A then switching topology.hostId collapses it cleanly
    const toggleBtn = findByTestIdUnique(
      topoTree.root,
      "bot-card-threads-toggle-release-conductor",
    );
    await act(async () => {
      (toggleBtn.props as { onPress: () => void }).onPress();
      await flush();
    });
    expect(
      findByTestIdUnique(topoTree.root, "bot-card-threads-list-release-conductor"),
    ).toBeDefined();

    await act(async () => {
      topoTree.update(
        <BotTopologyView
          topology={{ ...legacyTopo, hostId: "linux-runner-eu" }}
          showHistory30d
          focusRootTaskId={null}
          focusNodeKey={null}
          selectedKey={null}
          containerWidth={1280}
          theme={TEST_THEME}
          onSelect={() => {}}
          onClearFocus={() => {}}
        />,
      );
      await flush();
    });
    expect(
      topoTree.root.findAll((n) => n.props?.testID === "bot-card-threads-list-release-conductor"),
    ).toHaveLength(0);
    await act(async () => topoTree.unmount());

    // 4. Bot detail drawer shows empty hint for 0 threads
    const emptyBot = legacyTopo.bots.find((b) => b.botId === "alice-messenger")!;
    let emptyDrawer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      emptyDrawer = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "bot", bot: emptyBot }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={legacyTopo}
          flow={null}
          wideDesktop
          theme={TEST_THEME}
          layout={layout}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });
    expect(collectTextContent(emptyDrawer.root).join(" ")).toContain(
      "botGraph.botThreadsEmptyHint",
    );
    await act(async () => emptyDrawer.unmount());

    // 5. Bot detail drawer displays truncation notice when activeThreadCount > shown threads (e.g. 55 > 50)
    const mkThread = (id: string) => ({
      threadId: id,
      botId: "release-conductor",
      agentId: `ag-${id}`,
      title: `Thread ${id}`,
      kind: "human" as const,
      lifecycleState: "active" as const,
      runtimeStatus: "idle" as const,
      isPrimary: false,
      needsReply: false,
      waitingSince: null,
      waitingDurationMs: null,
      lastActivityAt: "2026-12-18T10:00:00.000Z",
    });
    const baseBot = baseTopo.bots.find((b) => b.botId === "release-conductor")!;
    const truncatedBot = {
      ...baseBot,
      activeThreadCount: 55,
      threadSummaries: Array.from({ length: 5 }, (_, idx) => mkThread(`s-${idx}`)),
      extraThreads: Array.from({ length: 45 }, (_, idx) => mkThread(`e-${idx}`)),
    };
    let truncDrawer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      truncDrawer = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "bot", bot: truncatedBot }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={baseTopo}
          flow={null}
          wideDesktop
          theme={TEST_THEME}
          layout={layout}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });
    const truncHint = findByTestIdUnique(
      truncDrawer.root,
      "bot-graph-drawer-bot-threads-truncated",
    );
    expect(collectTextContent(truncHint).join(" ")).toContain("botGraph.botThreadsTruncatedHint");
    await act(async () => truncDrawer.unmount());
  });

  it("retains hidden bots in BotTopologyView (wide and compact) and BotGraphDetailDrawer with Background badge", async () => {
    const baseTopo = buildShowcaseBotTopology("mac-studio-01");
    const hiddenNode = {
      ...baseTopo.bots[0]!,
      nodeKey: "bot:bg-curator-ui",
      botId: "bg-curator-ui",
      name: "Nightly Curator",
      hidden: true,
    };
    const topoWithHidden = {
      ...baseTopo,
      bots: [...baseTopo.bots, hiddenNode],
    };

    for (const width of [1200, 360]) {
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <BotTopologyView
            topology={topoWithHidden}
            showHistory30d={false}
            focusRootTaskId={null}
            focusNodeKey={null}
            selectedKey={null}
            containerWidth={width}
            theme={TEST_THEME}
            onSelect={() => {}}
            onClearFocus={() => {}}
          />,
        );
        await flush();
      });
      const badge = findByTestIdUnique(tree.root, "graph-bot-hidden-badge-bg-curator-ui");
      expect(collectTextContent(badge).join(" ")).toContain("bots.hiddenBadge");
      await act(async () => tree.unmount());
    }

    let drawerTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      drawerTree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "bot", bot: hiddenNode }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={topoWithHidden}
          flow={null}
          wideDesktop
          theme={TEST_THEME}
          layout={{ compact: false, width: 1280, height: 820, platform: "web" } as never}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });
    const drawerBadge = findByTestIdUnique(
      drawerTree.root,
      "bot-graph-drawer-hidden-bg-curator-ui",
    );
    expect(collectTextContent(drawerBadge).join(" ")).toContain("bots.hiddenBadge");
    await act(async () => drawerTree.unmount());
  });

  it("defaults BotGraphScreen to live topology with mode=live/includeHidden=false, and Task Flow auto-selects <=3 active roots with per-host persistence (5.1)", async () => {
    setPlatformOs("web");
    const makeRootChoice = (id: string, title: string, activeTasks: number, updatedAt: string) => ({
      rootTaskId: id,
      title,
      status: activeTasks > 0 ? ("in_progress" as const) : ("done" as const),
      priority: "normal" as const,
      ownerBotId: "release-conductor",
      ownerBotName: "Release Conductor",
      totalTasks: 2,
      activeTasks,
      blockedTasks: 0,
      driftAlertTasks: 0,
      pendingConfirmTasks: 0,
      updatedAt,
    });
    const baseTopo = buildShowcaseBotTopology("host-a");
    const topoA = {
      ...baseTopo,
      hostId: "host-a",
      rootTaskChoices: [
        makeRootChoice("r_a1", "Alpha Root 1", 2, "2026-12-20T12:00:00.000Z"),
        makeRootChoice("r_a2", "Alpha Root 2", 1, "2026-12-20T11:00:00.000Z"),
        makeRootChoice("r_a3", "Alpha Root 3", 1, "2026-12-20T10:00:00.000Z"),
        makeRootChoice("r_a4", "Alpha Root 4", 1, "2026-12-20T09:00:00.000Z"),
        makeRootChoice("r_a_closed", "Closed Root", 0, "2026-12-20T13:00:00.000Z"),
      ],
    };
    const topoB = {
      ...baseTopo,
      hostId: "host-b",
      rootTaskChoices: [
        makeRootChoice("r_b1", "Beta Root 1", 1, "2026-12-20T12:00:00.000Z"),
        makeRootChoice("r_b2", "Beta Root 2", 1, "2026-12-20T11:00:00.000Z"),
      ],
    };
    updateSidebarPreferences({
      botGraphLastRootTaskIdsByHost: {
        "host-b": ["r_b2"],
      },
    });

    const flowCallsA: Array<readonly string[] | undefined> = [];
    const flowCallsB: Array<readonly string[] | undefined> = [];
    const mkFlow = (hostId: string, rootIds: readonly string[]) => {
      const base = buildShowcaseBotTaskFlow(hostId);
      const nodes = rootIds.map((rid) => ({
        ...base.tasks[0]!,
        taskId: rid,
        rootTaskId: rid,
        parentTaskId: null,
        title: `Title ${rid}`,
      }));
      return {
        ...base,
        hostId,
        rootTaskId: rootIds[0] ?? "",
        rootTask: nodes[0] ?? null,
        rootTaskIds: [...rootIds],
        tasks: nodes,
        edges: [],
        rootGroups: nodes.map((n) => ({
          rootTaskId: n.rootTaskId,
          rootTask: n,
          tasks: [n],
          lanes: [base.lanes[0]!],
          edges: [],
        })),
        crossRootEdges: [],
        truncatedTaskCount: 0,
      };
    };

    const topoCallsA: Array<Record<string, unknown> | undefined> = [];
    const regA = registerTeamCollabHost({
      hostId: "host-a",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async (input) => {
        topoCallsA.push(input as Record<string, unknown> | undefined);
        return topoA;
      },
      getBotTaskFlow: async (input) => {
        flowCallsA.push(input.rootTaskIds);
        return mkFlow("host-a", input.rootTaskIds ?? (input.rootTaskId ? [input.rootTaskId] : []));
      },
    });
    const regB = registerTeamCollabHost({
      hostId: "host-b",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async () => topoB,
      getBotTaskFlow: async (input) => {
        flowCallsB.push(input.rootTaskIds);
        return mkFlow("host-b", input.rootTaskIds ?? (input.rootTaskId ? [input.rootTaskId] : []));
      },
    });

    const layout = { compact: false, platform: "web" as const, width: 1280, height: 820 } as never;
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphScreen
          theme={TEST_THEME}
          host={{ id: "host-a", label: "Host A" } as never}
          layout={layout}
          params={{ hostId: "host-a", actorMemberId: "alice" }}
        />,
      );
      await flush();
    });
    await act(async () => {
      (
        findByTestIdUnique(tree.root, "bot-graph-screen").props as {
          onLayout: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
        }
      ).onLayout({ nativeEvent: { layout: { width: 1280, height: 820 } } });
      await flush();
    });

    // Opens on live view by default with mode: "live" and includeHidden: false
    expect(findByTestIdUnique(tree.root, "bot-live-canvas")).toBeDefined();
    expect(topoCallsA[0]).toMatchObject({ mode: "live", includeHidden: false });

    // Switch to task_flow tab and verify auto-selected first 3 active roots (excluding closed root)
    const flowTabBtn = tree.root.find(
      (n) =>
        typeof n.props?.accessibilityLabel === "string" &&
        n.props.accessibilityLabel.startsWith("botGraph.tabTaskFlow"),
    );
    await act(async () => {
      (flowTabBtn.props as { onPress: () => void }).onPress();
      await flush();
    });
    expect(findByTestIdUnique(tree.root, "bot-flow-canvas")).toBeDefined();
    expect(flowCallsA.at(-1)).toEqual(["r_a1", "r_a2", "r_a3"]);
    expect(findByTestIdUnique(tree.root, "bot-flow-root-block-header-r_a1")).toBeDefined();
    expect(findByTestIdUnique(tree.root, "bot-flow-root-block-header-r_a2")).toBeDefined();
    expect(findByTestIdUnique(tree.root, "bot-flow-root-block-header-r_a3")).toBeDefined();

    // Toggling r_a4 adds it and persists per host
    await act(async () => {
      (
        findByTestIdUnique(tree.root, "bot-flow-root-choice-r_a4").props as {
          onPress: () => void;
        }
      ).onPress();
      await flush();
    });
    expect(getSidebarPreferences().botGraphLastRootTaskIdsByHost["host-a"]).toEqual([
      "r_a1",
      "r_a2",
      "r_a3",
      "r_a4",
    ]);

    // Switching to host-b restores host-b's saved roots ["r_b2"]
    await act(async () => {
      (
        findByTestIdUnique(tree.root, "bot-graph-host-pill-host-b").props as {
          onPress: () => void;
        }
      ).onPress();
      await flush();
    });
    expect(flowCallsB.at(-1)).toEqual(["r_b2"]);
    // Single root degrades cleanly without root block header chrome
    expect(
      tree.root.findAll((n) => n.props?.testID === "bot-flow-root-block-header-r_b2"),
    ).toHaveLength(0);

    await act(async () => tree.unmount());
    regA.dispose();
    regB.dispose();
  });

  it("renders multi-root stacked blocks, cross-root edges, cap-6 hint, truncation hint, badges, neutral pending rollup vs red drift, and zero standalone Thread nodes (5.2)", async () => {
    setPlatformOs("web");
    const topo = buildShowcaseBotTopology("mac-studio-01");
    const baseFlow = buildShowcaseBotTaskFlow("mac-studio-01");
    const mkNode = (
      id: string,
      rootId: string,
      over: Partial<(typeof baseFlow.tasks)[number]>,
    ) => ({
      ...baseFlow.tasks[0]!,
      taskId: id,
      rootTaskId: rootId,
      parentTaskId: null,
      title: `Node ${id}`,
      blockedReason: null,
      unmetDependencies: [],
      deliverables: [],
      mountedAgents: [],
      linkedThreads: [],
      ...over,
    });

    const r1 = mkNode("r1", "r1", {
      title: "Root One Demand",
      executorKind: "bot",
      executorKinds: ["bot", "agent"],
      delegationRunCount: 3,
      reopenCount: 2,
      delegationDepth: 2,
      delegationDepthLimitReached: true,
      driftState: "pending_confirm",
      driftReason: "subtree_finished_unconfirmed",
      linkedThreads: [
        {
          threadId: "thr_compact_1",
          botId: "release-conductor",
          title: "Alpha Thread",
          kind: "human",
          isPrimary: true,
          pinned: false,
          lifecycleState: "active",
          archivedAt: null,
          archivedReason: null,
          autoArchiveAt: null,
          relation: "source",
        },
        {
          threadId: "thr_compact_2",
          botId: "release-conductor",
          title: "Beta Thread",
          kind: "human",
          isPrimary: false,
          pinned: false,
          lifecycleState: "active",
          archivedAt: null,
          archivedReason: null,
          autoArchiveAt: null,
          relation: "link",
        },
      ],
      progress: {
        self: { acceptanceTotal: 3, acceptanceDone: 2, lastNote: null },
        subtree: {
          total: 4,
          pending: 0,
          inProgress: 0,
          waiting: 0,
          blocked: 0,
          done: 3,
          cancelled: 1,
          failed: 0,
          effectiveTotal: 3,
          blockedReasons: [],
          settled: true,
          stuck: false,
        },
        execution: {
          agentActive: 0,
          agentTerminal: 2,
          agentFailed: 0,
          delegationActive: 0,
          delegationSettled: 1,
          delegationFailed: 0,
          handoffActive: 0,
          handoffSettled: 0,
          pendingPermissions: 0,
        },
      },
    });
    const r2 = mkNode("r2", "r2", {
      title: "Root Two Demand",
      driftState: "needs_review",
      driftReason: "execution_failed_or_closed",
      progress: {
        self: { acceptanceTotal: 0, acceptanceDone: 0, lastNote: null },
        subtree: {
          total: 2,
          pending: 1,
          inProgress: 0,
          waiting: 0,
          blocked: 1,
          done: 0,
          cancelled: 0,
          failed: 0,
          effectiveTotal: 2,
          blockedReasons: [],
          settled: false,
          stuck: true,
        },
        execution: {
          agentActive: 1,
          agentTerminal: 0,
          agentFailed: 0,
          delegationActive: 0,
          delegationSettled: 0,
          delegationFailed: 0,
          handoffActive: 0,
          handoffSettled: 0,
          pendingPermissions: 0,
        },
      },
    });

    const multiFlow = {
      ...baseFlow,
      rootTaskId: "r1",
      rootTask: r1,
      rootTaskIds: ["r1", "r2"],
      tasks: [r1, r2],
      edges: [
        {
          edgeKey: "depends_on:r1->r2",
          kind: "depends_on" as const,
          fromTaskId: "r1",
          toTaskId: "r2",
          satisfied: false,
          crossBot: false,
        },
      ],
      rootGroups: [
        { rootTaskId: "r1", rootTask: r1, tasks: [r1], lanes: [baseFlow.lanes[0]!], edges: [] },
        { rootTaskId: "r2", rootTask: r2, tasks: [r2], lanes: [baseFlow.lanes[0]!], edges: [] },
      ],
      crossRootEdges: [
        {
          edgeKey: "depends_on:r1->r2",
          kind: "depends_on" as const,
          fromTaskId: "r1",
          toTaskId: "r2",
          satisfied: false,
          crossBot: false,
        },
      ],
      truncatedTaskCount: 5,
    };

    const choices = Array.from({ length: 7 }, (_, i) => ({
      rootTaskId: `r${i + 1}`,
      title: `Choice ${i + 1}`,
      status: "in_progress" as const,
      priority: "normal" as const,
      ownerBotId: "release-conductor",
      ownerBotName: "Release Conductor",
      totalTasks: 1,
      activeTasks: 1,
      blockedTasks: 0,
      driftAlertTasks: 0,
      pendingConfirmTasks: i === 0 ? 1 : 0,
      subtreePendingRollupTasks: i === 0 ? 1 : 0,
      updatedAt: "2026-12-20T10:00:00.000Z",
    }));

    const onToggleMock = vi.fn();
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotTaskFlowView
          rootTaskChoices={choices}
          selectedRootTaskIds={["r1", "r2", "r3", "r4", "r5", "r6"]}
          flow={multiFlow}
          loading={false}
          layoutMode="swimlane"
          selectedTaskId={null}
          containerWidth={1280}
          compactLayout={false}
          theme={TEST_THEME}
          onToggleRootTask={onToggleMock}
          onChangeLayoutMode={() => {}}
          onSelectTask={() => {}}
          onLocateInTopology={() => {}}
          onSelectAgent={() => {}}
        />,
      );
      await flush();
    });

    // Cross-root legend, truncated hint, root blocks with independent progress
    expect(findByTestIdUnique(tree.root, "bot-flow-cross-root-legend")).toBeDefined();
    expect(
      collectTextContent(findByTestIdUnique(tree.root, "bot-flow-truncated-hint")).join(" "),
    ).toContain("botGraph.flowTruncatedNodesHint");
    expect(findByTestIdUnique(tree.root, "bot-flow-root-block-header-r1")).toBeDefined();
    expect(findByTestIdUnique(tree.root, "bot-flow-root-block-header-r2")).toBeDefined();
    expect(
      collectTextContent(findByTestIdUnique(tree.root, "bot-flow-progress-r1")).join(" "),
    ).toContain("bots.tasksProgressSummary");
    expect(
      collectTextContent(findByTestIdUnique(tree.root, "bot-flow-progress-r2")).join(" "),
    ).toContain("bots.tasksProgressSummary");

    // Card badges on r1
    expect(
      collectTextContent(findByTestIdUnique(tree.root, "bot-flow-executor-r1")).join(" "),
    ).toContain("bots.tasksExecutorBot");
    expect(
      collectTextContent(findByTestIdUnique(tree.root, "bot-flow-delegation-runs-r1")).join(" "),
    ).toContain("bots.tasksDelegationRunCountBadge");
    expect(
      collectTextContent(findByTestIdUnique(tree.root, "bot-flow-reopen-count-r1")).join(" "),
    ).toContain("bots.tasksReopenHistoryCount");
    expect(
      collectTextContent(findByTestIdUnique(tree.root, "bot-flow-depth-limit-r1")).join(" "),
    ).toContain("botGraph.flowDepthLimitShort");
    expect(
      collectTextContent(findByTestIdUnique(tree.root, "bot-flow-pending-confirm-r1")).join(" "),
    ).toContain("botGraph.subtreePendingConfirmBadge");
    expect(
      collectTextContent(findByTestIdUnique(tree.root, "bot-flow-root-choice-pending-r1")).join(
        " ",
      ),
    ).toContain("botGraph.subtreePendingConfirmBadge");

    // Pending Rollup keeps default border (NOT red), while needs_review keeps red border
    const r1FrameStyle = StyleSheet.flatten(
      findByTestIdUnique(tree.root, "bot-flow-card-frame-r1").props.style as never,
    ) as { borderColor?: string };
    const r2FrameStyle = StyleSheet.flatten(
      findByTestIdUnique(tree.root, "bot-flow-card-frame-r2").props.style as never,
    ) as { borderColor?: string };
    expect(r1FrameStyle.borderColor).toBe(TEST_THEME.colors.border);
    expect(r2FrameStyle.borderColor).toBe(TEST_THEME.colors.statusDanger);

    // PR #69 R1 LOW redaction: subtree.blocked > 0 with empty blockedReasons renders generic count only
    const r2BlockedText = collectTextContent(
      findByTestIdUnique(tree.root, "bot-flow-subtree-blocked-r2"),
    ).join(" ");
    expect(r2BlockedText).toContain("bots.tasksSubtreeBlockedCount");
    expect(r2BlockedText).not.toContain("Secret");

    // Compact thread pill rendered, zero standalone Thread nodes
    expect(
      collectTextContent(findByTestIdUnique(tree.root, "bot-flow-thread-pill-r1")).join(" "),
    ).toContain("Alpha Thread +1");
    expect(
      tree.root.findAll(
        (n) =>
          typeof n.props?.testID === "string" && n.props.testID.startsWith("bot-flow-node-thread:"),
      ),
    ).toHaveLength(0);
    expect(
      tree.root.findAll(
        (n) =>
          typeof n.props?.testID === "string" && n.props.testID.startsWith("graph-node-thread:"),
      ),
    ).toHaveLength(0);

    // Clicking 7th root when at cap 6 shows flowMaxRootsHint and does not invoke toggle
    await act(async () => {
      (
        findByTestIdUnique(tree.root, "bot-flow-root-choice-r7").props as {
          onPress: () => void;
        }
      ).onPress();
      await flush();
    });
    expect(onToggleMock).not.toHaveBeenCalled();
    expect(findByTestIdUnique(tree.root, "bot-flow-max-roots-hint")).toBeDefined();

    // Collapse r1 root block hides r1 card while keeping header
    await act(async () => {
      (
        findByTestIdUnique(tree.root, "bot-flow-root-block-toggle-r1").props as {
          onPress: () => void;
        }
      ).onPress();
      await flush();
    });
    expect(tree.root.findAll((n) => n.props?.testID === "bot-flow-node-r1")).toHaveLength(0);
    expect(findByTestIdUnique(tree.root, "bot-flow-root-block-header-r1")).toBeDefined();

    await act(async () => tree.unmount());
    void topo;
  });

  it("supports LRU replacement at 6 roots, multi-root focusRootTaskIds linking, 3-section drawer with PR #69 R1 LOW redaction, and stale async response guards (5.3)", async () => {
    setPlatformOs("web");
    const topo = buildShowcaseBotTopology("mac-studio-01");
    const baseFlow = buildShowcaseBotTaskFlow("mac-studio-01");
    const choices = [
      {
        rootTaskId: "r7",
        title: "Root 7",
        status: "in_progress" as const,
        priority: "normal" as const,
        ownerBotId: "release-conductor",
        ownerBotName: "Release Conductor",
        totalTasks: 1,
        activeTasks: 1,
        blockedTasks: 0,
        driftAlertTasks: 0,
        updatedAt: "2026-12-20T11:00:00.000Z",
      },
      ...Array.from({ length: 6 }, (_, i) => ({
        rootTaskId: `r${i + 1}`,
        title: `Root ${i + 1}`,
        status: "in_progress" as const,
        priority: "normal" as const,
        ownerBotId: "release-conductor",
        ownerBotName: "Release Conductor",
        totalTasks: 1,
        activeTasks: 1,
        blockedTasks: 0,
        driftAlertTasks: 0,
        updatedAt: "2026-12-20T10:00:00.000Z",
      })),
    ];
    const fullTopo = {
      ...topo,
      hostId: "lru-host",
      rootTaskChoices: choices,
    };
    updateSidebarPreferences({
      botGraphLastRootTaskIdsByHost: {
        "lru-host": ["r1", "r2", "r3", "r4", "r5", "r6"],
      },
    });

    let resolveFirstFlow!: (val: ReturnType<typeof buildShowcaseBotTaskFlow>) => void;
    const firstFlowPromise = new Promise<ReturnType<typeof buildShowcaseBotTaskFlow>>((resolve) => {
      resolveFirstFlow = resolve;
    });
    let flowCallIdx = 0;
    const topoFocusHistory: Array<readonly string[] | undefined> = [];

    const reg = registerTeamCollabHost({
      hostId: "lru-host",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async (input) => {
        topoFocusHistory.push(input?.focusRootTaskIds);
        return fullTopo;
      },
      getBotTaskFlow: async (input) => {
        flowCallIdx += 1;
        if (flowCallIdx === 1) {
          return firstFlowPromise;
        }
        const ids = input.rootTaskIds ?? [];
        const nodes = ids.map((rid) => ({
          ...baseFlow.tasks[0]!,
          taskId: rid,
          rootTaskId: rid,
          parentTaskId: null,
          title: `Task ${rid}`,
        }));
        return {
          ...baseFlow,
          hostId: "lru-host",
          rootTaskId: ids[0] ?? "",
          rootTask: nodes[0] ?? null,
          rootTaskIds: ids,
          tasks: nodes,
          edges: [],
          rootGroups: nodes.map((n) => ({
            rootTaskId: n.rootTaskId,
            rootTask: n,
            tasks: [n],
            lanes: [baseFlow.lanes[0]!],
            edges: [],
          })),
          crossRootEdges: [],
          truncatedTaskCount: 0,
        };
      },
    });

    const layout = { compact: false, platform: "web" as const, width: 1280, height: 820 } as never;
    let screenTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      screenTree = TestRenderer.create(
        <BotGraphScreen
          theme={TEST_THEME}
          host={{ id: "lru-host", label: "LRU Host" } as never}
          layout={layout}
          params={{ hostId: "lru-host", tab: "topology", actorMemberId: "alice" }}
        />,
      );
      await flush();
    });
    await act(async () => {
      (
        findByTestIdUnique(screenTree.root, "bot-graph-screen").props as {
          onLayout: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
        }
      ).onLayout({ nativeEvent: { layout: { width: 1280, height: 820 } } });
      await flush();
    });

    // Open release-conductor drawer and click r7 -> evicts least-recently-focused r1
    await act(async () => {
      (
        findByTestIdUnique(screenTree.root, "graph-node-bot:release-conductor").props as {
          onPress: () => void;
        }
      ).onPress();
      await flush();
    });
    await act(async () => {
      (
        findByTestIdUnique(screenTree.root, "bot-graph-drawer-flow-btn-r7").props as {
          onPress: () => void;
        }
      ).onPress();
      await flush();
    });

    expect(getSidebarPreferences().botGraphLastRootTaskIdsByHost["lru-host"]).toEqual([
      "r2",
      "r3",
      "r4",
      "r5",
      "r6",
      "r7",
    ]);

    // Trigger a newer refresh request while request #1 is still in flight
    const refreshBtn = screenTree.root.find(
      (n) =>
        (n.props as { accessibilityLabel?: string }).accessibilityLabel ===
        "botGraph.refreshAction",
    );
    await act(async () => {
      (refreshBtn.props as { onPress: () => void }).onPress();
      await flush();
    });

    // Stale earlier flow resolving with bogus node must NOT overwrite newer r2..r7 state
    await act(async () => {
      resolveFirstFlow({
        ...baseFlow,
        hostId: "lru-host",
        tasks: [
          {
            ...baseFlow.tasks[0]!,
            taskId: "stale_task_999",
            rootTaskId: "stale_task_999",
            title: "STALE FLOW RESPONSE",
          },
        ],
      });
      await flush();
    });
    expect(
      collectTextContent(findByTestIdUnique(screenTree.root, "bot-flow-canvas")).join(" "),
    ).not.toContain("STALE FLOW RESPONSE");

    // Click Locate in Topology from multi-root toolbar -> passes all focusRootTaskIds
    await act(async () => {
      (
        findByTestIdUnique(screenTree.root, "bot-flow-locate-roots-btn").props as {
          onPress: () => void;
        }
      ).onPress();
      await flush();
    });
    expect(topoFocusHistory.at(-1)).toEqual(["r2", "r3", "r4", "r5", "r6", "r7"]);
    await act(async () => screenTree.unmount());
    reg.dispose();

    // Detail drawer fixed 3-section layout + PR #69 R1 LOW redaction + stale getBotTask guard
    let resolveSlowDetail!: (val: { found: boolean; detail: never; canEdit: boolean }) => void;
    const slowDetailPromise = new Promise<{ found: boolean; detail: never; canEdit: boolean }>(
      (resolve) => {
        resolveSlowDetail = resolve;
      },
    );
    const getBotTaskMock = vi.fn(async (input: { taskId: string }) => {
      if (input.taskId === "tsk_slow") {
        return slowDetailPromise;
      }
      return {
        found: true,
        canEdit: false,
        detail: {
          task: {
            ...baseFlow.tasks[0]!,
            acceptanceCriteria: [
              { id: "ac_1", text: "Smoke checks pass", done: true, doneAt: null, doneBy: null },
              { id: "ac_2", text: "Rollout signed off", done: false, doneAt: null, doneBy: null },
            ],
            dependsOn: [],
            autoCreated: false,
            autoCreateSource: null,
            requesterKind: "member" as const,
            requesterId: "alice",
            sourceAgentId: null,
            sourceThreadId: null,
            sourceScheduleId: null,
            sourceTriggerRunId: null,
            openspecRef: null,
            progress: {
              self: { acceptanceTotal: 2, acceptanceDone: 1, lastNote: null },
              subtree: {
                total: 2,
                pending: 0,
                inProgress: 1,
                waiting: 0,
                blocked: 1,
                done: 0,
                cancelled: 0,
                failed: 0,
                effectiveTotal: 2,
                blockedReasons: [],
                settled: false,
                stuck: true,
              },
              execution: {
                agentActive: 1,
                agentTerminal: 0,
                agentFailed: 0,
                delegationActive: 0,
                delegationSettled: 0,
                delegationFailed: 0,
                handoffActive: 0,
                handoffSettled: 0,
                pendingPermissions: 0,
              },
            },
          },
          events: [
            {
              eventId: "ev_note_1",
              taskId: "tsk_fast",
              eventKind: "progress_note" as const,
              actorKind: "bot" as const,
              actorId: "release-conductor",
              fromStatus: null,
              toStatus: null,
              fromBotId: null,
              toBotId: null,
              summary: "Waiting on redacted downstream check",
              detailJson: null,
              createdAt: "2026-12-20T10:15:00.000Z",
            },
          ],
          parentTask: null,
          childTasks: [],
          delegations: [],
          outboundDelegations: [],
          completedItems: [
            {
              id: "deliv:prior_1",
              source: "deliverable" as const,
              kind: "pr",
              label: "PR #410 · Earlier attempt",
              ref: "https://git.acme.example/acme/checkout/pull/410",
              taskId: "tsk_fast",
              createdAt: "2026-12-20T09:00:00.000Z",
              isPriorAttempt: true,
            },
          ],
        },
      };
    });
    const drawerReg = registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTask: getBotTaskMock as never,
    });

    const slowTask = { ...baseFlow.tasks[0]!, taskId: "tsk_slow", title: "Slow Task" };
    const fastTask = {
      ...baseFlow.tasks[0]!,
      taskId: "tsk_fast",
      title: "Fast Task",
      linkedThreads: [
        {
          threadId: "thr_drawer_keep",
          botId: "release-conductor",
          title: "Drawer Linked Thread",
          kind: "human" as const,
          isPrimary: true,
          pinned: false,
          lifecycleState: "active" as const,
          archivedAt: null,
          archivedReason: null,
          autoArchiveAt: null,
          relation: "source" as const,
        },
      ],
    };

    let drawerTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      drawerTree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "task_node", task: slowTask }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={topo}
          flow={{
            ...baseFlow,
            tasks: [
              fastTask,
              {
                ...baseFlow.tasks[0]!,
                taskId: "tsk_secret_child",
                parentTaskId: "tsk_fast",
                status: "blocked",
                title: "TOP SECRET BLOCKED SUBTASK",
                blockedReason: "TOP SECRET REASON",
              },
            ],
          }}
          wideDesktop
          theme={TEST_THEME}
          layout={layout}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });

    await act(async () => {
      drawerTree.update(
        <BotGraphDetailDrawer
          selection={{ kind: "task_node", task: fastTask }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={topo}
          flow={{
            ...baseFlow,
            tasks: [
              fastTask,
              {
                ...baseFlow.tasks[0]!,
                taskId: "tsk_secret_child",
                parentTaskId: "tsk_fast",
                status: "blocked",
                title: "TOP SECRET BLOCKED SUBTASK",
                blockedReason: "TOP SECRET REASON",
              },
            ],
          }}
          wideDesktop
          theme={TEST_THEME}
          layout={layout}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });

    // Resolve slow request after switching to fastTask -> must be ignored
    await act(async () => {
      resolveSlowDetail({
        found: true,
        canEdit: false,
        detail: {
          task: {
            ...slowTask,
            acceptanceCriteria: [
              {
                id: "ac_stale",
                text: "STALE SLOW CHECKLIST",
                done: false,
                doneAt: null,
                doneBy: null,
              },
            ],
          },
          events: [],
          parentTask: null,
          childTasks: [],
          delegations: [],
          outboundDelegations: [],
          completedItems: [],
        } as never,
      });
      await flush();
    });

    const selfSec = collectTextContent(
      findByTestIdUnique(drawerTree.root, "bot-graph-drawer-section-self"),
    ).join(" ");
    expect(selfSec).toContain("botGraph.drawerSectionSelf");
    expect(selfSec).toContain("Smoke checks pass");
    expect(selfSec).toContain("Waiting on redacted downstream check");
    expect(selfSec).not.toContain("STALE SLOW CHECKLIST");

    const subtreeSec = collectTextContent(
      findByTestIdUnique(drawerTree.root, "bot-graph-drawer-section-subtree"),
    ).join(" ");
    expect(subtreeSec).toContain("botGraph.drawerSectionSubtree");
    expect(subtreeSec).toContain("bots.tasksSubtreeBlockedCount");
    // PR #69 R1 LOW: must NOT reverse-lookup private blocked child titles/reasons from flow.tasks
    expect(subtreeSec).not.toContain("TOP SECRET BLOCKED SUBTASK");
    expect(subtreeSec).not.toContain("TOP SECRET REASON");

    const completedSec = collectTextContent(
      findByTestIdUnique(drawerTree.root, "bot-graph-drawer-section-completed"),
    ).join(" ");
    expect(completedSec).toContain("botGraph.drawerSectionCompleted");
    expect(completedSec).toContain("PR #410 · Earlier attempt");
    expect(completedSec).toContain("bots.tasksPriorDeliveryBadge");

    expect(
      findByTestIdUnique(drawerTree.root, "bot-graph-drawer-open-thread-thr_drawer_keep"),
    ).toBeDefined();

    await act(async () => drawerTree.unmount());
    drawerReg.dispose();
  });

  it("renders 4-stage first-class topology with Thread/Task/Handoff nodes, 9 semantic edges, filter chips, hidden 30d history hint, and zero static allowedDelegateBotIds edges (6.1/6.2)", async () => {
    setPlatformOs("web");
    const baseTopo = buildShowcaseBotTopology("mac-studio-01");
    const firstClassTopo = {
      ...baseTopo,
      hostId: "topo-v2",
      bots: baseTopo.bots.slice(0, 2).map((b, idx) => ({
        ...b,
        // Even if allowedDelegateBotIds were present on a bot record, topology must never draw static edges from it
        allowedDelegateBotIds: idx === 0 ? ["qa-triage"] : [],
      })) as typeof baseTopo.bots,
      threads: [
        {
          nodeKey: "thread:thr_rel_1",
          threadId: "thr_rel_1",
          botId: "release-conductor",
          agentId: "ag_rel_1",
          title: "Release Cutover Thread",
          kind: "human" as const,
          triggerSource: "member" as const,
          lifecycleState: "active" as const,
          runtimeStatus: "running" as const,
          isPrimary: true,
          needsReply: false,
          waitingSince: null,
          waitingDurationMs: null,
          lastActivityAt: "2026-12-21T10:00:00.000Z",
          taskCount: 1,
          outboundCount: 2,
          foldedTaskCount: 0,
          isExpanded: true,
          relatedRootTaskIds: ["root_1"],
        },
        {
          nodeKey: "thread:thr_qa_1",
          threadId: "thr_qa_1",
          botId: "qa-triage",
          agentId: "ag_qa_1",
          title: "QA Verify Thread",
          kind: "delegation" as const,
          triggerSource: "delegation" as const,
          lifecycleState: "active" as const,
          runtimeStatus: "needs_input" as const,
          isPrimary: false,
          needsReply: true,
          waitingSince: "2026-12-21T09:50:00.000Z",
          waitingDurationMs: 600_000,
          lastActivityAt: "2026-12-21T10:01:00.000Z",
          taskCount: 1,
          outboundCount: 1,
          foldedTaskCount: 0,
          isExpanded: true,
          relatedRootTaskIds: ["root_2"],
        },
      ],
      tasks: [
        {
          nodeKey: "task:tsk_1",
          taskId: "tsk_1",
          rootTaskId: "root_1",
          threadId: "thr_rel_1",
          ownerBotId: "release-conductor",
          title: "Cutover Release Task",
          status: "in_progress" as const,
          driftState: "pending_confirm" as const,
          driftReason: "subtree_finished_unconfirmed" as const,
          executorKind: "bot" as const,
          delegationDepth: 2,
          delegationDepthLimitReached: true,
          delegationRunCount: 2,
          reopenCount: 1,
          isExpanded: true,
        },
        {
          nodeKey: "task:tsk_2",
          taskId: "tsk_2",
          rootTaskId: "root_2",
          threadId: "thr_qa_1",
          ownerBotId: "qa-triage",
          title: "QA Drift Task",
          status: "waiting" as const,
          driftState: "needs_review" as const,
          driftReason: "execution_failed_or_closed" as const,
          executorKind: "agent" as const,
          delegationDepth: 0,
          delegationDepthLimitReached: false,
          delegationRunCount: 0,
          reopenCount: 0,
          isExpanded: true,
        },
      ],
      handoffTargets: [
        {
          nodeKey: "handoff_member:bob",
          targetKind: "member" as const,
          targetId: "bob",
          label: "Bob",
          activeCount: 1,
          relatedTaskIds: ["tsk_1"],
          relatedRootTaskIds: ["root_1"],
        },
        {
          nodeKey: "handoff_team:payments",
          targetKind: "team" as const,
          targetId: "payments",
          label: "Payments Team",
          activeCount: 2,
          relatedTaskIds: ["tsk_2"],
          relatedRootTaskIds: ["root_2"],
        },
      ],
      edges: [
        {
          edgeKey: "member_thread:active:member:alice->thread:thr_rel_1",
          kind: "member_thread" as const,
          layer: "active" as const,
          fromNodeKey: "member:alice",
          toNodeKey: "thread:thr_rel_1",
          count: 1,
          severity: "normal" as const,
          rootTaskIds: ["root_1"],
          items: [],
        },
        {
          edgeKey: "trigger_thread:active:trigger:schedule->thread:thr_qa_1",
          kind: "trigger_thread" as const,
          layer: "active" as const,
          fromNodeKey: "trigger:schedule",
          toNodeKey: "thread:thr_qa_1",
          count: 1,
          severity: "normal" as const,
          rootTaskIds: ["root_2"],
          items: [],
        },
        {
          edgeKey: "thread_task:active:thread:thr_rel_1->task:tsk_1",
          kind: "thread_task" as const,
          layer: "active" as const,
          fromNodeKey: "thread:thr_rel_1",
          toNodeKey: "task:tsk_1",
          count: 1,
          severity: "normal" as const,
          rootTaskIds: ["root_1"],
          items: [],
        },
        {
          edgeKey: "delegation:active:thread:thr_rel_1->thread:thr_qa_1",
          kind: "delegation" as const,
          layer: "active" as const,
          fromNodeKey: "thread:thr_rel_1",
          toNodeKey: "thread:thr_qa_1",
          count: 2,
          severity: "normal" as const,
          rootTaskIds: ["root_1"],
          items: [
            {
              kind: "delegation" as const,
              id: "del_1",
              title: "Verify cutover",
              status: "running",
              rootTaskId: "root_1",
              createdAt: "2026-12-21T10:00:00.000Z",
            },
          ],
        },
        {
          edgeKey: "cross_bot_task:active:task:tsk_1->task:tsk_2",
          kind: "cross_bot_task" as const,
          layer: "active" as const,
          fromNodeKey: "task:tsk_1",
          toNodeKey: "task:tsk_2",
          count: 1,
          severity: "warning" as const,
          rootTaskIds: ["root_1"],
          items: [],
        },
        {
          edgeKey: "task_event:active:task:tsk_1->thread:thr_qa_1",
          kind: "task_event" as const,
          layer: "active" as const,
          fromNodeKey: "task:tsk_1",
          toNodeKey: "thread:thr_qa_1",
          count: 1,
          severity: "normal" as const,
          rootTaskIds: ["root_1"],
          items: [],
        },
        {
          edgeKey: "agent_dispatch:active:task:tsk_2->agent:ag-pay-verify",
          kind: "agent_dispatch" as const,
          layer: "active" as const,
          fromNodeKey: "task:tsk_2",
          toNodeKey: "agent:ag-pay-verify",
          count: 1,
          severity: "normal" as const,
          rootTaskIds: ["root_2"],
          items: [],
        },
        {
          edgeKey: "workspace_link:active:task:tsk_1->ws:ws-apple-pay",
          kind: "workspace_link" as const,
          layer: "active" as const,
          fromNodeKey: "task:tsk_1",
          toNodeKey: "ws:ws-apple-pay",
          count: 1,
          severity: "normal" as const,
          rootTaskIds: ["root_1"],
          items: [],
        },
        {
          edgeKey: "handoff:active:task:tsk_1->handoff_member:bob",
          kind: "handoff" as const,
          layer: "active" as const,
          fromNodeKey: "task:tsk_1",
          toNodeKey: "handoff_member:bob",
          count: 1,
          severity: "normal" as const,
          rootTaskIds: ["root_1"],
          items: [
            {
              kind: "handoff" as const,
              id: "ho_1",
              title: "Hand off cutover check",
              status: "active",
              rootTaskId: "root_1",
              createdAt: "2026-12-21T10:02:00.000Z",
            },
          ],
        },
      ],
      rootTaskChoices: [
        {
          rootTaskId: "root_1",
          title: "Root One",
          status: "in_progress" as const,
          priority: "high" as const,
          ownerBotId: "release-conductor",
          ownerBotName: "Release Conductor",
          totalTasks: 3,
          activeTasks: 1,
          blockedTasks: 0,
          driftAlertTasks: 0,
          pendingConfirmTasks: 1,
          subtreePendingRollupTasks: 1,
          updatedAt: "2026-12-21T10:00:00.000Z",
          progress: {
            self: { acceptanceTotal: 0, acceptanceDone: 0, lastNote: null },
            subtree: {
              total: 3,
              pending: 0,
              inProgress: 0,
              waiting: 0,
              blocked: 0,
              done: 3,
              cancelled: 0,
              failed: 0,
              effectiveTotal: 3,
              blockedReasons: [],
              settled: true,
              stuck: false,
            },
            execution: {
              agentActive: 0,
              agentTerminal: 2,
              agentFailed: 0,
              delegationActive: 0,
              delegationSettled: 1,
              delegationFailed: 0,
              handoffActive: 0,
              handoffSettled: 0,
              pendingPermissions: 0,
            },
          },
        },
        {
          rootTaskId: "root_2",
          title: "Root Two",
          status: "waiting" as const,
          priority: "normal" as const,
          ownerBotId: "qa-triage",
          ownerBotName: "QA Triage",
          totalTasks: 2,
          activeTasks: 1,
          blockedTasks: 1,
          driftAlertTasks: 1,
          updatedAt: "2026-12-21T10:01:00.000Z",
          progress: {
            self: { acceptanceTotal: 0, acceptanceDone: 0, lastNote: null },
            subtree: {
              total: 2,
              pending: 0,
              inProgress: 1,
              waiting: 0,
              blocked: 1,
              done: 0,
              cancelled: 0,
              failed: 0,
              effectiveTotal: 2,
              blockedReasons: [],
              settled: false,
              stuck: true,
            },
            execution: {
              agentActive: 1,
              agentTerminal: 0,
              agentFailed: 0,
              delegationActive: 0,
              delegationSettled: 0,
              delegationFailed: 0,
              handoffActive: 0,
              handoffSettled: 0,
              pendingPermissions: 0,
            },
          },
        },
      ],
      hiddenHistoryEdgeCount: 0,
      autoFolded: false,
    };

    const onSelect = vi.fn();
    let wideTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      wideTree = TestRenderer.create(
        <BotTopologyView
          topology={firstClassTopo}
          showHistory30d={false}
          focusRootTaskId={null}
          focusRootTaskIds={[]}
          focusNodeKey={null}
          selectedKey={null}
          containerWidth={1320}
          theme={TEST_THEME}
          onSelect={onSelect}
          onClearFocus={() => {}}
        />,
      );
      await flush();
    });

    // 4-stage headers & sibling first-class nodes
    const canvas = findByTestIdUnique(wideTree.root, "bot-topology-canvas");
    const canvasText = collectTextContent(canvas).join(" ");
    expect(canvasText).toContain("botGraph.tierTasksHeader");
    expect(canvasText).toContain("botGraph.tierOutboundHeader");
    expect(findByTestIdUnique(wideTree.root, "graph-node-thread:thr_rel_1")).toBeDefined();
    expect(findByTestIdUnique(wideTree.root, "graph-node-thread:thr_qa_1")).toBeDefined();
    expect(findByTestIdUnique(wideTree.root, "graph-node-task:tsk_1")).toBeDefined();
    expect(findByTestIdUnique(wideTree.root, "graph-node-task:tsk_2")).toBeDefined();
    expect(findByTestIdUnique(wideTree.root, "graph-node-handoff_member:bob")).toBeDefined();
    expect(findByTestIdUnique(wideTree.root, "graph-node-handoff_team:payments")).toBeDefined();
    expect(wideTree.root.findAll((n) => n.type === "svg").length).toBeGreaterThanOrEqual(1);

    // Pending Rollup and needs_review both keep neutral borders; needs_review uses top accent bar
    const tsk1Style = StyleSheet.flatten(
      findByTestIdUnique(wideTree.root, "graph-node-task:tsk_1").props.style as never,
    ) as { borderColor?: string };
    const tsk2Style = StyleSheet.flatten(
      findByTestIdUnique(wideTree.root, "graph-node-task:tsk_2").props.style as never,
    ) as { borderColor?: string };
    expect(tsk1Style.borderColor).toBe(TEST_THEME.colors.border);
    expect(tsk2Style.borderColor).toBe(TEST_THEME.colors.border);
    const tsk2AccentStyle = StyleSheet.flatten(
      findByTestIdUnique(wideTree.root, "graph-node-accent-task:tsk_2").props.style as never,
    ) as { backgroundColor?: string; height?: number };
    expect(tsk2AccentStyle.backgroundColor).toBe(TEST_THEME.colors.statusDanger);
    expect(tsk2AccentStyle.height).toBe(2);
    expect(
      collectTextContent(findByTestIdUnique(wideTree.root, "graph-task-depth-limit-tsk_1")).join(
        " ",
      ),
    ).toContain("botGraph.flowDepthLimitShort");

    // Focus root chips reuse progress.subtree, neutral pending rollup, and PR #69 R1 LOW generic blocked count
    expect(
      collectTextContent(
        findByTestIdUnique(wideTree.root, "bot-topology-focus-root-progress-root_1"),
      ).join(" "),
    ).toContain("bots.tasksProgressSummary");
    expect(
      collectTextContent(
        findByTestIdUnique(wideTree.root, "graph-task-pending-confirm-tsk_1"),
      ).join(" "),
    ).toContain("botGraph.subtreePendingConfirmBadge");
    expect(
      collectTextContent(
        findByTestIdUnique(wideTree.root, "bot-topology-focus-root-pending-root_1"),
      ).join(" "),
    ).toContain("botGraph.subtreePendingConfirmBadge");
    expect(
      collectTextContent(
        findByTestIdUnique(wideTree.root, "bot-topology-focus-root-blocked-root_2"),
      ).join(" "),
    ).toContain("bots.tasksSubtreeBlockedCount");

    // All 7 edge filter chips rendered & filtering works
    for (const chip of [
      "all",
      "delegation",
      "cross_bot_task",
      "agent_dispatch",
      "handoff",
      "trigger",
      "task_event",
    ]) {
      expect(findByTestIdUnique(wideTree.root, `bot-topology-edge-filter-${chip}`)).toBeDefined();
    }
    expect(
      findByTestIdUnique(
        wideTree.root,
        "graph-edge-delegation:active:thread:thr_rel_1->thread:thr_qa_1",
      ),
    ).toBeDefined();
    expect(
      findByTestIdUnique(wideTree.root, "graph-edge-handoff:active:task:tsk_1->handoff_member:bob"),
    ).toBeDefined();
    expect(
      wideTree.root.findAll(
        (n) =>
          typeof n.props?.testID === "string" &&
          n.props.testID.includes("bot_bot_active:release-conductor->qa-triage"),
      ),
    ).toHaveLength(0);

    await act(async () => {
      (
        findByTestIdUnique(wideTree.root, "bot-topology-edge-filter-handoff").props as {
          onPress: () => void;
        }
      ).onPress();
      await flush();
    });
    expect(
      findByTestIdUnique(wideTree.root, "graph-edge-handoff:active:task:tsk_1->handoff_member:bob"),
    ).toBeDefined();
    expect(
      wideTree.root.findAll(
        (n) => n.props?.testID === "graph-edge-delegation:active:thread:thr_rel_1->thread:thr_qa_1",
      ),
    ).toHaveLength(0);

    // Narrow layout renders first-class nodes and collapsible Bot Tasks section
    let narrowTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      narrowTree = TestRenderer.create(
        <BotTopologyView
          topology={firstClassTopo}
          showHistory30d={false}
          focusRootTaskId={null}
          focusNodeKey={null}
          selectedKey={null}
          containerWidth={420}
          theme={TEST_THEME}
          onSelect={onSelect}
          onClearFocus={() => {}}
        />,
      );
      await flush();
    });
    expect(findByTestIdUnique(narrowTree.root, "graph-node-thread:thr_rel_1")).toBeDefined();
    expect(findByTestIdUnique(narrowTree.root, "graph-node-task:tsk_1")).toBeDefined();
    expect(findByTestIdUnique(narrowTree.root, "graph-node-handoff_member:bob")).toBeDefined();
    await act(async () => {
      narrowTree.unmount();
      wideTree.unmount();
    });

    // Hidden 30d history hint chip appears when active edges = 0 & hidden history edges > 0 and toggles preference on
    const historyOnlyTopo = {
      ...firstClassTopo,
      edges: [
        {
          edgeKey: "delegation:history_30d:thread:thr_rel_1->thread:thr_qa_1",
          kind: "delegation" as const,
          layer: "history_30d" as const,
          fromNodeKey: "thread:thr_rel_1",
          toNodeKey: "thread:thr_qa_1",
          count: 3,
          severity: "normal" as const,
          rootTaskIds: [],
          items: [],
        },
      ],
      hiddenHistoryEdgeCount: 3,
    };
    let hintTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      hintTree = TestRenderer.create(
        <BotTopologyView
          topology={historyOnlyTopo}
          showHistory30d={false}
          focusRootTaskId={null}
          focusNodeKey={null}
          selectedKey={null}
          containerWidth={1280}
          theme={TEST_THEME}
          onSelect={() => {}}
          onClearFocus={() => {}}
        />,
      );
      await flush();
    });
    const hintBtn = findByTestIdUnique(hintTree.root, "bot-topology-hidden-history-hint");
    expect(collectTextContent(hintBtn).join(" ")).toContain("botGraph.hiddenHistoryHint");
    await act(async () => {
      (hintBtn.props as { onPress: () => void }).onPress();
      await flush();
    });
    expect(getSidebarPreferences().botGraphShowHistory30d).toBe(true);
    await act(async () => hintTree.unmount());
  });

  it("supports multi-root focus expansion with 0.25 dimming, auto-fold banner with single-Bot expand, and detail drawers for thread/task/handoff nodes with PR #69 R1 LOW redaction (6.3)", async () => {
    setPlatformOs("web");
    const baseTopo = buildShowcaseBotTopology("mac-studio-01");
    const threadA = {
      nodeKey: "thread:thr_a",
      threadId: "thr_a",
      botId: "release-conductor",
      agentId: "ag_a",
      title: "Root A Thread",
      kind: "human" as const,
      triggerSource: "member" as const,
      lifecycleState: "active" as const,
      runtimeStatus: "running" as const,
      isPrimary: true,
      needsReply: false,
      waitingSince: null,
      waitingDurationMs: null,
      lastActivityAt: "2026-12-21T10:00:00.000Z",
      taskCount: 1,
      outboundCount: 1,
      foldedTaskCount: 0,
      isExpanded: false,
      relatedRootTaskIds: ["root_a"],
    };
    const threadB = {
      ...threadA,
      nodeKey: "thread:thr_b",
      threadId: "thr_b",
      botId: "qa-triage",
      agentId: "ag_b",
      title: "Root B Thread",
      relatedRootTaskIds: ["root_b"],
    };
    const taskA = {
      nodeKey: "task:tsk_a",
      taskId: "tsk_a",
      rootTaskId: "root_a",
      threadId: "thr_a",
      ownerBotId: "release-conductor",
      title: "Focused Task A",
      status: "in_progress" as const,
      driftState: "none" as const,
      executorKind: "bot" as const,
      delegationDepth: 0,
      delegationDepthLimitReached: false,
      delegationRunCount: 1,
      reopenCount: 0,
      isExpanded: false,
    };
    const taskB = {
      ...taskA,
      nodeKey: "task:tsk_b",
      taskId: "tsk_b",
      rootTaskId: "root_b",
      threadId: "thr_b",
      ownerBotId: "qa-triage",
      title: "Unfocused Task B",
    };
    const handoffTeam = {
      nodeKey: "handoff_team:core-eng",
      targetKind: "team" as const,
      targetId: "core-eng",
      label: "Core Eng",
      activeCount: 1,
      relatedTaskIds: ["tsk_a"],
      relatedRootTaskIds: ["root_a"],
    };
    const foldedTopo = {
      ...baseTopo,
      hostId: "fold-host",
      bots: baseTopo.bots.slice(0, 2),
      threads: [threadA, threadB],
      tasks: [taskA, taskB],
      handoffTargets: [handoffTeam],
      edges: [
        {
          edgeKey: "handoff:active:task:tsk_a->handoff_team:core-eng",
          kind: "handoff" as const,
          layer: "active" as const,
          fromNodeKey: "task:tsk_a",
          toNodeKey: "handoff_team:core-eng",
          count: 1,
          severity: "normal" as const,
          rootTaskIds: ["root_a"],
          items: [
            {
              kind: "handoff" as const,
              id: "ho_team_1",
              title: "Escalated to Core Eng",
              status: "active",
              rootTaskId: "root_a",
              createdAt: "2026-12-21T10:05:00.000Z",
            },
          ],
        },
      ],
      rootTaskChoices: [
        {
          rootTaskId: "root_a",
          title: "Root A",
          status: "in_progress" as const,
          priority: "normal" as const,
          ownerBotId: "release-conductor",
          ownerBotName: "Release Conductor",
          totalTasks: 1,
          activeTasks: 1,
          blockedTasks: 0,
          driftAlertTasks: 0,
          updatedAt: "2026-12-21T10:00:00.000Z",
        },
      ],
      autoFolded: true,
    };

    // 1. Auto-fold banner visible; threads/tasks folded initially; single-Bot expand works
    let foldTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      foldTree = TestRenderer.create(
        <BotTopologyView
          topology={foldedTopo}
          showHistory30d={false}
          focusRootTaskId={null}
          focusNodeKey={null}
          selectedKey={null}
          containerWidth={1320}
          theme={TEST_THEME}
          onSelect={() => {}}
          onClearFocus={() => {}}
        />,
      );
      await flush();
    });
    expect(findByTestIdUnique(foldTree.root, "bot-topology-autofolded-banner")).toBeDefined();
    expect(
      foldTree.root.findAll((n) => n.props?.testID === "graph-node-thread:thr_a"),
    ).toHaveLength(0);
    await act(async () => {
      (
        findByTestIdUnique(foldTree.root, "bot-card-threads-toggle-release-conductor").props as {
          onPress: () => void;
        }
      ).onPress();
      await flush();
    });
    expect(findByTestIdUnique(foldTree.root, "graph-node-thread:thr_a")).toBeDefined();
    expect(
      foldTree.root.findAll((n) => n.props?.testID === "graph-node-thread:thr_b"),
    ).toHaveLength(0);
    await act(async () => foldTree.unmount());

    // 2. Focus on root_a expands matching thread/task & dims unrelated bot to 0.25
    let focusTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      focusTree = TestRenderer.create(
        <BotTopologyView
          topology={foldedTopo}
          showHistory30d={false}
          focusRootTaskId="root_a"
          focusRootTaskIds={["root_a"]}
          focusNodeKey={null}
          selectedKey={null}
          containerWidth={1320}
          theme={TEST_THEME}
          onSelect={() => {}}
          onClearFocus={() => {}}
        />,
      );
      await flush();
    });
    expect(findByTestIdUnique(focusTree.root, "graph-node-thread:thr_a")).toBeDefined();
    expect(findByTestIdUnique(focusTree.root, "graph-node-task:tsk_a")).toBeDefined();
    expect(focusTree.root.findAll((n) => n.props?.testID === "graph-node-task:tsk_b")).toHaveLength(
      0,
    );
    const dimmedBotNode = findByTestIdUnique(focusTree.root, "graph-node-bot:qa-triage");
    const dimmedBotCard = dimmedBotNode.parent;
    const dimmedStyle = StyleSheet.flatten(dimmedBotCard!.props.style as never) as {
      opacity?: number;
    };
    expect(dimmedStyle.opacity).toBe(0.25);
    await act(async () => focusTree.unmount());

    // 3. Detail drawer for thread, topology_task (with PR #69 R1 LOW redaction), and handoff_target
    const openFlowMock = vi.fn();
    const openWsMock = vi.fn();
    const openAgMock = vi.fn();
    const layout = { compact: false, platform: "web" as const, width: 1280, height: 820 } as never;
    const topoDrawerReg = registerTeamCollabHost({
      hostId: "fold-host",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTask: async () => ({
        found: true,
        canEdit: false,
        detail: {
          task: {
            ...buildShowcaseBotTaskFlow("mac-studio-01").tasks[0]!,
            taskId: "tsk_a",
            rootTaskId: "root_a",
            title: "Focused Task A",
            acceptanceCriteria: [],
            dependsOn: [],
            autoCreated: false,
            autoCreateSource: null,
            requesterKind: "member" as const,
            requesterId: "alice",
            sourceAgentId: null,
            sourceThreadId: null,
            sourceScheduleId: null,
            sourceTriggerRunId: null,
            openspecRef: null,
            progress: {
              self: { acceptanceTotal: 0, acceptanceDone: 0, lastNote: null },
              subtree: {
                total: 2,
                pending: 0,
                inProgress: 1,
                waiting: 0,
                blocked: 1,
                done: 0,
                cancelled: 0,
                failed: 0,
                effectiveTotal: 2,
                blockedReasons: [],
                settled: false,
                stuck: true,
              },
              execution: {
                agentActive: 1,
                agentTerminal: 0,
                agentFailed: 0,
                delegationActive: 0,
                delegationSettled: 0,
                delegationFailed: 0,
                handoffActive: 0,
                handoffSettled: 0,
                pendingPermissions: 0,
              },
            },
          },
          events: [],
          parentTask: null,
          childTasks: [],
          delegations: [],
          outboundDelegations: [],
          completedItems: [],
        },
      }),
    });

    // Thread drawer
    let threadDrawer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      threadDrawer = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "thread", thread: threadA }}
          hostId="fold-host"
          actorMemberId="alice"
          topology={foldedTopo}
          flow={null}
          wideDesktop
          theme={TEST_THEME}
          layout={layout}
          navigation={{ openAgent: openAgMock, openWorkspace: openWsMock } as never}
          onClose={() => {}}
          onOpenTaskFlow={openFlowMock}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });
    expect(
      findByTestIdUnique(threadDrawer.root, "bot-graph-drawer-thread-open-workbench-btn"),
    ).toBeDefined();
    expect(findByTestIdUnique(threadDrawer.root, "bot-graph-drawer-thread-tasks")).toBeDefined();
    await act(async () => {
      (
        findByTestIdUnique(threadDrawer.root, "bot-graph-drawer-thread-task-flow-tsk_a").props as {
          onPress: () => void;
        }
      ).onPress();
      await flush();
    });
    expect(openFlowMock).toHaveBeenCalledWith("root_a", "tsk_a");
    await act(async () => threadDrawer.unmount());

    // Topology task drawer (with PR #69 R1 LOW redaction)
    let taskDrawer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      taskDrawer = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "topology_task", task: taskA }}
          hostId="fold-host"
          actorMemberId="alice"
          topology={{
            ...foldedTopo,
            tasks: [
              taskA,
              {
                ...taskB,
                taskId: "tsk_private",
                rootTaskId: "root_a",
                status: "blocked" as const,
                title: "PRIVATE BLOCKED SUBTASK",
              },
            ],
          }}
          flow={null}
          wideDesktop
          theme={TEST_THEME}
          layout={layout}
          onClose={() => {}}
          onOpenTaskFlow={openFlowMock}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });
    const topoSubtreeText = collectTextContent(
      findByTestIdUnique(taskDrawer.root, "bot-graph-drawer-section-subtree"),
    ).join(" ");
    expect(topoSubtreeText).toContain("bots.tasksSubtreeBlockedCount");
    expect(topoSubtreeText).not.toContain("PRIVATE BLOCKED SUBTASK");
    expect(
      findByTestIdUnique(taskDrawer.root, "bot-graph-drawer-topology-task-thread-btn"),
    ).toBeDefined();
    await act(async () => taskDrawer.unmount());

    // Handoff target drawer
    let handoffDrawer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      handoffDrawer = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "handoff_target", target: handoffTeam }}
          hostId="fold-host"
          actorMemberId="alice"
          topology={foldedTopo}
          flow={null}
          wideDesktop
          theme={TEST_THEME}
          layout={layout}
          navigation={{ openWorkspace: openWsMock } as never}
          onClose={() => {}}
          onOpenTaskFlow={openFlowMock}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });
    expect(
      collectTextContent(
        findByTestIdUnique(handoffDrawer.root, "bot-graph-drawer-handoff-links"),
      ).join(" "),
    ).toContain("Escalated to Core Eng");
    expect(findByTestIdUnique(handoffDrawer.root, "bot-graph-drawer-handoff-roots")).toBeDefined();
    await act(async () => handoffDrawer.unmount());
    topoDrawerReg.dispose();
  });

  it("distinguishes Pending Confirm from Pending Rollup across topology and flow views", async () => {
    const baseTopo = buildShowcaseBotTopology("mac-studio-01");
    const baseFlow = buildShowcaseBotTaskFlow("mac-studio-01");
    const mkSubtree = (done: number, blocked: number, settled: boolean, stuck: boolean) => ({
      self: { acceptanceTotal: 1, acceptanceDone: 0, lastNote: null },
      subtree: {
        total: done + blocked,
        pending: 0,
        inProgress: 0,
        waiting: 0,
        blocked,
        done,
        cancelled: 0,
        failed: 0,
        effectiveTotal: done + blocked,
        blockedReasons: [],
        settled,
        stuck,
      },
      execution: {
        agentActive: 0,
        agentTerminal: 1,
        agentFailed: 0,
        delegationActive: 0,
        delegationSettled: 1,
        delegationFailed: 0,
        handoffActive: 0,
        handoffSettled: 0,
        pendingPermissions: 0,
      },
    });

    const topo = {
      ...baseTopo,
      tasks: [
        {
          nodeKey: "task:tsk_exec_only",
          taskId: "tsk_exec_only",
          rootTaskId: "root_exec",
          threadId: null,
          ownerBotId: "release-conductor",
          title: "Exec Finish Only",
          status: "in_progress" as const,
          driftState: "pending_confirm" as const,
          driftReason: "execution_finished_unconfirmed" as const,
          executorKind: "bot" as const,
          delegationDepth: 0,
          delegationDepthLimitReached: false,
          delegationRunCount: 1,
          reopenCount: 0,
          isExpanded: true,
        },
        {
          nodeKey: "task:tsk_null_reason",
          taskId: "tsk_null_reason",
          rootTaskId: "root_exec",
          threadId: null,
          ownerBotId: "release-conductor",
          title: "Null Reason Pending",
          status: "in_progress" as const,
          driftState: "pending_confirm" as const,
          driftReason: null,
          executorKind: "self" as const,
          delegationDepth: 0,
          delegationDepthLimitReached: false,
          delegationRunCount: 0,
          reopenCount: 0,
          isExpanded: true,
        },
        {
          nodeKey: "task:tsk_rollup",
          taskId: "tsk_rollup",
          rootTaskId: "root_rollup",
          threadId: null,
          ownerBotId: "release-conductor",
          title: "Subtree Rollup Ready",
          status: "in_progress" as const,
          driftState: "pending_confirm" as const,
          driftReason: "subtree_finished_unconfirmed" as const,
          executorKind: "bot" as const,
          delegationDepth: 0,
          delegationDepthLimitReached: false,
          delegationRunCount: 1,
          reopenCount: 0,
          isExpanded: true,
        },
      ],
      edges: [],
      rootTaskChoices: [
        {
          rootTaskId: "root_exec",
          title: "Blocked Exec Root",
          status: "in_progress" as const,
          priority: "high" as const,
          ownerBotId: "release-conductor",
          ownerBotName: "Release Conductor",
          totalTasks: 2,
          activeTasks: 2,
          blockedTasks: 1,
          driftAlertTasks: 0,
          pendingConfirmTasks: 1,
          subtreePendingRollupTasks: 0,
          updatedAt: "2026-12-22T01:00:00.000Z",
          progress: mkSubtree(0, 1, false, true),
        },
        {
          rootTaskId: "root_rollup",
          title: "Settled Subtree Root",
          status: "in_progress" as const,
          priority: "normal" as const,
          ownerBotId: "release-conductor",
          ownerBotName: "Release Conductor",
          totalTasks: 3,
          activeTasks: 1,
          blockedTasks: 0,
          driftAlertTasks: 0,
          pendingConfirmTasks: 1,
          subtreePendingRollupTasks: 1,
          updatedAt: "2026-12-22T01:01:00.000Z",
          progress: mkSubtree(2, 0, true, false),
        },
        {
          rootTaskId: "root_group_fallback",
          title: "Group Fallback Root",
          status: "in_progress" as const,
          priority: "normal" as const,
          ownerBotId: "release-conductor",
          ownerBotName: "Release Conductor",
          totalTasks: 2,
          activeTasks: 1,
          blockedTasks: 0,
          driftAlertTasks: 0,
          pendingConfirmTasks: 1,
          subtreePendingRollupTasks: 0,
          updatedAt: "2026-12-22T01:02:00.000Z",
        },
      ],
    };

    let topoTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      topoTree = TestRenderer.create(
        <BotTopologyView
          topology={topo}
          showHistory30d={false}
          focusRootTaskId={null}
          focusRootTaskIds={[]}
          focusNodeKey={null}
          selectedKey={null}
          containerWidth={1320}
          theme={TEST_THEME}
          onSelect={() => {}}
          onClearFocus={() => {}}
        />,
      );
      await flush();
    });

    // execution_finished_unconfirmed & null reason -> Pending Confirm (NOT Pending Rollup)
    const execRootBadge = collectTextContent(
      findByTestIdUnique(topoTree.root, "bot-topology-focus-root-pending-root_exec"),
    ).join(" ");
    expect(execRootBadge).toContain("botGraph.pendingConfirmBadge");
    expect(execRootBadge).not.toContain("botGraph.subtreePendingConfirmBadge");

    for (const taskId of ["tsk_exec_only", "tsk_null_reason"]) {
      const taskBadge = collectTextContent(
        findByTestIdUnique(topoTree.root, `graph-task-pending-confirm-${taskId}`),
      ).join(" ");
      expect(taskBadge).toContain("botGraph.pendingConfirmBadge");
      expect(taskBadge).not.toContain("botGraph.subtreePendingConfirmBadge");
    }

    // subtree_finished_unconfirmed -> Pending Rollup
    const rollupRootBadge = collectTextContent(
      findByTestIdUnique(topoTree.root, "bot-topology-focus-root-pending-root_rollup"),
    ).join(" ");
    expect(rollupRootBadge).toContain("botGraph.subtreePendingConfirmBadge");
    const rollupTaskBadge = collectTextContent(
      findByTestIdUnique(topoTree.root, "graph-task-pending-confirm-tsk_rollup"),
    ).join(" ");
    expect(rollupTaskBadge).toContain("botGraph.subtreePendingConfirmBadge");
    await act(async () => topoTree.unmount());

    // Verify BotTaskFlowView root selector chips + task cards bidirectionally
    const execFlowNode = {
      ...baseFlow.tasks[0]!,
      taskId: "tsk_exec_only",
      rootTaskId: "root_exec",
      parentTaskId: null,
      title: "Exec Finish Only",
      driftState: "pending_confirm" as const,
      driftReason: "execution_finished_unconfirmed" as const,
      progress: mkSubtree(0, 1, false, true),
    };
    const rollupFlowNode = {
      ...baseFlow.tasks[0]!,
      taskId: "tsk_rollup",
      rootTaskId: "root_rollup",
      parentTaskId: null,
      title: "Subtree Rollup Ready",
      driftState: "pending_confirm" as const,
      driftReason: "subtree_finished_unconfirmed" as const,
      progress: mkSubtree(2, 0, true, false),
    };
    const fallbackFlowNode = {
      ...baseFlow.tasks[0]!,
      taskId: "tsk_group_fallback",
      rootTaskId: "root_group_fallback",
      parentTaskId: null,
      title: "Loaded Group Rollup",
      driftState: "pending_confirm" as const,
      driftReason: "execution_finished_unconfirmed" as const,
      progress: mkSubtree(2, 0, true, false),
    };
    const multiFlow = {
      ...baseFlow,
      rootTaskId: "root_exec",
      rootTask: execFlowNode,
      rootTaskIds: ["root_exec", "root_rollup", "root_group_fallback"],
      tasks: [execFlowNode, rollupFlowNode, fallbackFlowNode],
      edges: [],
      rootGroups: [
        {
          rootTaskId: "root_exec",
          rootTask: execFlowNode,
          tasks: [execFlowNode],
          lanes: [baseFlow.lanes[0]!],
          edges: [],
        },
        {
          rootTaskId: "root_rollup",
          rootTask: rollupFlowNode,
          tasks: [rollupFlowNode],
          lanes: [baseFlow.lanes[0]!],
          edges: [],
        },
        {
          rootTaskId: "root_group_fallback",
          rootTask: fallbackFlowNode,
          tasks: [fallbackFlowNode],
          lanes: [baseFlow.lanes[0]!],
          edges: [],
        },
      ],
      crossRootEdges: [],
    };

    let flowTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      flowTree = TestRenderer.create(
        <BotTaskFlowView
          rootTaskChoices={topo.rootTaskChoices}
          selectedRootTaskIds={["root_exec", "root_rollup", "root_group_fallback"]}
          flow={multiFlow}
          loading={false}
          layoutMode="swimlane"
          selectedTaskId={null}
          containerWidth={1280}
          compactLayout={false}
          theme={TEST_THEME}
          onToggleRootTask={() => {}}
          onChangeLayoutMode={() => {}}
          onSelectTask={() => {}}
          onLocateInTopology={() => {}}
          onSelectAgent={() => {}}
        />,
      );
      await flush();
    });

    const flowExecChip = collectTextContent(
      findByTestIdUnique(flowTree.root, "bot-flow-root-choice-pending-root_exec"),
    ).join(" ");
    expect(flowExecChip).toContain("botGraph.pendingConfirmBadge");
    expect(flowExecChip).not.toContain("botGraph.subtreePendingConfirmBadge");
    const flowExecCard = collectTextContent(
      findByTestIdUnique(flowTree.root, "bot-flow-pending-confirm-tsk_exec_only"),
    ).join(" ");
    expect(flowExecCard).toContain("botGraph.pendingConfirmBadge");
    expect(flowExecCard).not.toContain("botGraph.subtreePendingConfirmBadge");

    const flowRollupChip = collectTextContent(
      findByTestIdUnique(flowTree.root, "bot-flow-root-choice-pending-root_rollup"),
    ).join(" ");
    expect(flowRollupChip).toContain("botGraph.subtreePendingConfirmBadge");
    const flowRollupCard = collectTextContent(
      findByTestIdUnique(flowTree.root, "bot-flow-pending-confirm-tsk_rollup"),
    ).join(" ");
    expect(flowRollupCard).toContain("botGraph.subtreePendingConfirmBadge");

    const flowFallbackChip = collectTextContent(
      findByTestIdUnique(flowTree.root, "bot-flow-root-choice-pending-root_group_fallback"),
    ).join(" ");
    expect(flowFallbackChip).toContain("botGraph.subtreePendingConfirmBadge");
    await act(async () => flowTree.unmount());

    // Showcase fixture sanity: tsk_checkout_cutover has NO pending badge, tsk_release_notes_prep has Pending Rollup
    let showcaseTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      showcaseTree = TestRenderer.create(
        <BotTopologyView
          topology={baseTopo}
          showHistory30d={false}
          focusRootTaskId={null}
          focusRootTaskIds={[]}
          focusNodeKey={null}
          selectedKey={null}
          containerWidth={1320}
          theme={TEST_THEME}
          onSelect={() => {}}
          onClearFocus={() => {}}
        />,
      );
      await flush();
    });
    expect(
      showcaseTree.root.findAll(
        (n) =>
          n.props?.testID === "bot-topology-focus-root-pending-tsk_checkout_cutover" ||
          n.props?.testID === "graph-task-pending-confirm-tsk_checkout_cutover",
      ),
    ).toHaveLength(0);
    expect(
      collectTextContent(
        findByTestIdUnique(
          showcaseTree.root,
          "bot-topology-focus-root-pending-tsk_release_notes_prep",
        ),
      ).join(" "),
    ).toContain("botGraph.subtreePendingConfirmBadge");
    expect(
      collectTextContent(
        findByTestIdUnique(showcaseTree.root, "graph-task-pending-confirm-tsk_release_notes_prep"),
      ).join(" "),
    ).toContain("botGraph.subtreePendingConfirmBadge");
    await act(async () => showcaseTree.unmount());
  });

  it("renders compact Bot Graph topbar host row, hides legend on narrow canvas, and groups narrow task flow by collapsible Bot sections", async () => {
    setPlatformOs("ios");
    const regMac = registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: async (ws) => ({
        workspaceId: ws,
        owner: null,
        gitConfigured: false,
        isWorktree: false,
      }),
      fetchSnapshot: async () => {
        throw new Error("unused");
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      getBotTopology: async () => buildShowcaseBotTopology("mac-studio-01"),
      getBotTaskFlow: async () => buildShowcaseBotTaskFlow("mac-studio-01"),
    });
    const regEu = registerTeamCollabHost({
      hostId: "linux-runner-eu",
      assignWorkspace: async (ws) => ({
        workspaceId: ws,
        owner: null,
        gitConfigured: false,
        isWorktree: false,
      }),
      fetchSnapshot: async () => {
        throw new Error("unused");
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      getBotTopology: async () => buildShowcaseBotTopology("linux-runner-eu"),
      getBotTaskFlow: async () => buildShowcaseBotTaskFlow("linux-runner-eu"),
    });

    const compactLayout = {
      compact: true,
      platform: "ios" as const,
      width: 390,
      height: 844,
    } as never;

    let screenTree!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        screenTree = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "mac-studio-01", label: "mac-studio-01" } as never}
            layout={compactLayout}
            params={{ hostId: "mac-studio-01", tab: "task_flow", actorMemberId: "alice" }}
          />,
        );
        await flush();
      });

      // PR-M2: host pills live inside the ⋯ mobile menu drawer
      await act(async () => {
        findByTestIdUnique(screenTree.root, "bot-graph-mobile-menu-btn").props.onPress();
        await flush();
      });
      const hostRow = findByTestIdUnique(screenTree.root, "bot-graph-compact-host-row");
      expect(hostRow).toBeDefined();
      expect(
        findByTestIdUnique(screenTree.root, "bot-graph-host-pill-linux-runner-eu"),
      ).toBeDefined();

      // Legend is hidden when canvas is narrow
      expect(
        screenTree.root.findAll((n) => n.props?.testID === "bot-flow-legend-row"),
      ).toHaveLength(0);

      // Collapsible Bot sections render expanded by default and collapse/expand on toggle
      const firstToggle = screenTree.root.findAll((n) =>
        String(n.props?.testID ?? "").startsWith("bot-flow-narrow-bot-toggle-"),
      )[0]!;
      expect(firstToggle.props.accessibilityState).toMatchObject({ expanded: true });
      await act(async () => {
        firstToggle.props.onPress();
        await flush();
      });
      expect(firstToggle.props.accessibilityState).toMatchObject({ expanded: false });
      await act(async () => {
        firstToggle.props.onPress();
        await flush();
      });
      expect(firstToggle.props.accessibilityState).toMatchObject({ expanded: true });

      // Pure helper places tasks without ownerBotId in unassigned group last
      const sampleFlow = buildShowcaseBotTaskFlow("mac-studio-01");
      const grouped = groupFlowTasksByBot(
        [{ ...sampleFlow.tasks[0]!, ownerBotId: "", ownerBotName: "" }, sampleFlow.tasks[0]!],
        sampleFlow.lanes,
        "Unassigned",
      );
      expect(grouped.at(-1)?.botKey).toBe("__unassigned__");
      expect(grouped.at(-1)?.botName).toBe("Unassigned");

      await act(async () => screenTree.unmount());
    } finally {
      regMac.dispose();
      regEu.dispose();
    }
  });

  it("dims non-adjacent topology edges to 0.12 on hover/selection, offsets overlapping edge capsules by 24px, and adapts zoom to viewport", async () => {
    setPlatformOs("web");
    const topo = buildShowcaseBotTopology("mac-studio-01");
    const baseEdge = topo.edges[0]!;
    const collidingPositions = resolveTopologyEdgeCapsulePositions([
      {
        edge: { ...baseEdge, edgeKey: "cap_a", kind: "delegation", count: 2 },
        midX: 200,
        midY: 120,
      },
      {
        edge: { ...baseEdge, edgeKey: "cap_b", kind: "handoff", count: 3 },
        midX: 204,
        midY: 124,
      },
      {
        edge: { ...baseEdge, edgeKey: "cap_c", kind: "cross_bot_task", count: 1 },
        midX: 200,
        midY: 120,
      },
    ]);
    expect(collidingPositions.get("cap_a")?.top).toBe(110);
    expect(collidingPositions.get("cap_c")?.top).toBe(134);
    expect(collidingPositions.get("cap_b")?.top).toBe(162);

    const idleTopo = {
      ...topo,
      edges: [
        {
          ...baseEdge,
          edgeKey: "adj_edge",
          kind: "delegation" as const,
          fromNodeKey: topo.bots[0]!.nodeKey,
          toNodeKey: topo.bots[1]!.nodeKey,
          layer: "active" as const,
          count: 2,
          severity: "normal" as const,
        },
        {
          ...baseEdge,
          edgeKey: "other_edge",
          kind: "handoff" as const,
          fromNodeKey: topo.members[0]?.nodeKey ?? "member:alice",
          toNodeKey: topo.triggers[0]?.nodeKey ?? "trigger:daily",
          layer: "active" as const,
          count: 1,
          severity: "warning" as const,
        },
      ],
    };

    let wideTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      wideTree = TestRenderer.create(
        <BotTopologyView
          topology={idleTopo}
          showHistory30d={false}
          focusRootTaskId={null}
          focusRootTaskIds={[]}
          focusNodeKey={null}
          selectedKey={null}
          containerWidth={960}
          theme={TEST_THEME}
          onSelect={() => {}}
          onClearFocus={() => {}}
        />,
      );
      await flush();
    });

    expect(findByTestIdUnique(wideTree.root, "bot-topology-legend")).toBeDefined();
    expect(findByTestIdUnique(wideTree.root, "bot-topology-zoom-controls")).toBeDefined();
    const fitTextBefore = collectTextContent(
      findByTestIdUnique(wideTree.root, "bot-topology-zoom-fit"),
    ).join(" ");
    expect(fitTextBefore).toContain("botGraph.zoomFitAction");

    const zoomOutBtn = findByTestIdUnique(wideTree.root, "bot-topology-zoom-out");
    const zoomInBtn = findByTestIdUnique(wideTree.root, "bot-topology-zoom-in");
    await act(async () => {
      zoomOutBtn.props.onPress();
      await flush();
    });
    const viewportAfterOut = StyleSheet.flatten(
      findByTestIdUnique(wideTree.root, "bot-topology-canvas-viewport").props.style as never,
    ) as { width?: number };
    await act(async () => {
      zoomInBtn.props.onPress();
      await flush();
    });
    const viewportAfterIn = StyleSheet.flatten(
      findByTestIdUnique(wideTree.root, "bot-topology-canvas-viewport").props.style as never,
    ) as { width?: number };
    expect(viewportAfterIn.width!).toBeGreaterThan(viewportAfterOut.width!);

    // Hovering first bot highlights adj_edge and dims other_edge SVG + capsule to 0.12
    const bot0Node = findByTestIdUnique(wideTree.root, `graph-node-${topo.bots[0]!.nodeKey}`);
    await act(async () => {
      bot0Node.props.onHoverIn();
      await flush();
    });
    const otherCapsuleStyle = StyleSheet.flatten(
      findByTestIdUnique(wideTree.root, "graph-edge-other_edge").props.style as never,
    ) as { opacity?: number };
    const adjCapsuleStyle = StyleSheet.flatten(
      findByTestIdUnique(wideTree.root, "graph-edge-adj_edge").props.style as never,
    ) as { opacity?: number };
    // count===1 edge stays invisible (no pill text) at rest / hover on unrelated node
    expect(
      collectTextContent(findByTestIdUnique(wideTree.root, "graph-edge-other_edge")).join(""),
    ).toBe("");
    expect(otherCapsuleStyle.opacity).toBe(0.12);
    expect(adjCapsuleStyle.opacity).toBe(1);

    const svgPaths = wideTree.root.findAll((n) => n.type === "path");
    const opacities = svgPaths.map((p) => p.props.opacity);
    expect(opacities).toContain(0.12);
    expect(opacities).toContain(0.95);

    // Selecting first bot keeps the exact same dimming without hover
    await act(async () => {
      bot0Node.props.onHoverOut();
      wideTree.update(
        <BotTopologyView
          topology={idleTopo}
          showHistory30d={false}
          focusRootTaskId={null}
          focusRootTaskIds={[]}
          focusNodeKey={null}
          selectedKey={topo.bots[0]!.nodeKey}
          containerWidth={960}
          theme={TEST_THEME}
          onSelect={() => {}}
          onClearFocus={() => {}}
        />,
      );
      await flush();
    });
    const otherCapsuleSelected = StyleSheet.flatten(
      findByTestIdUnique(wideTree.root, "graph-edge-other_edge").props.style as never,
    ) as { opacity?: number };
    expect(otherCapsuleSelected.opacity).toBe(0.12);

    await act(async () => wideTree.unmount());

    // Mobile width shows legend and avoids desktop zoom controls
    let mobileTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      mobileTree = TestRenderer.create(
        <BotTopologyView
          topology={idleTopo}
          showHistory30d={false}
          focusRootTaskId={null}
          focusRootTaskIds={[]}
          focusNodeKey={null}
          selectedKey={null}
          containerWidth={390}
          theme={TEST_THEME}
          onSelect={() => {}}
          onClearFocus={() => {}}
        />,
      );
      await flush();
    });
    expect(findByTestIdUnique(mobileTree.root, "bot-topology-legend")).toBeDefined();
    expect(
      mobileTree.root.findAll((n) => n.props?.testID === "bot-topology-zoom-controls"),
    ).toHaveLength(0);
    await act(async () => mobileTree.unmount());
  });

  it("removes line-through from completed drawer criteria and uses soft tinted blocker callouts without red perimeter borders", async () => {
    setPlatformOs("web");
    const topo = buildShowcaseBotTopology("mac-studio-01");
    const flow = buildShowcaseBotTaskFlow("mac-studio-01");
    const taskNode = {
      ...flow.tasks[0]!,
      blockedReason: "Waiting on schema approval",
      progress: {
        self: {
          acceptanceDone: 1,
          acceptanceTotal: 1,
          lastNote: null,
        },
        subtree: {
          total: 1,
          pending: 0,
          inProgress: 0,
          waiting: 0,
          blocked: 1,
          done: 0,
          cancelled: 0,
          failed: 0,
          effectiveTotal: 1,
          settled: false,
          stuck: true,
          truncated: false,
          blockedReasons: [
            {
              taskId: "blk_1",
              title: "DB Migration",
              ownerBotName: "Release Conductor",
              reason: "Pending review",
            },
          ],
        },
        execution: {
          agentActive: 0,
          agentTerminal: 0,
          agentFailed: 0,
          delegationActive: 0,
          delegationSettled: 0,
          delegationFailed: 0,
          handoffActive: 0,
          handoffSettled: 0,
          pendingPermissions: 0,
        },
      },
    };
    const reg = registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTask: async () => ({
        found: true,
        canEdit: false,
        detail: {
          task: {
            ...taskNode,
            taskId: taskNode.taskId,
            rootTaskId: taskNode.rootTaskId,
            ownerBotId: taskNode.ownerBotId,
            title: taskNode.title,
            summary: "",
            status: "blocked",
            priority: "high",
            createdByMemberId: "alice",
            parentTaskId: null,
            dependsOn: [],
            openspecRef: null,
            blockedReason: taskNode.blockedReason,
            acceptanceCriteria: [
              { id: "c1", text: "Smoke test green", done: true, doneAt: null, doneBy: null },
            ],
            deliverables: [],
            createdAt: "2026-12-20T00:00:00.000Z",
            updatedAt: "2026-12-20T00:00:00.000Z",
          } as never,
          parentTask: null,
          events: [],
          childTasks: [],
          completedItems: [],
          delegations: [],
          outboundDelegations: [],
        },
      }),
    });
    let drawerTree!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        drawerTree = TestRenderer.create(
          <BotGraphDetailDrawer
            selection={{ kind: "task_node", task: taskNode }}
            hostId="mac-studio-01"
            actorMemberId="alice"
            topology={topo}
            flow={flow}
            wideDesktop
            theme={TEST_THEME}
            layout={{ compact: false, platform: "web", width: 1280, height: 820 } as never}
            onClose={() => {}}
            onOpenTaskFlow={() => {}}
            onLocateInTopology={() => {}}
            onPermissionCompleted={() => {}}
          />,
        );
        await flush();
        await flush();
      });

      const criterionStyle = StyleSheet.flatten(
        findByTestIdUnique(drawerTree.root, "bot-graph-drawer-criterion-c1").props.style as never,
      ) as { textDecorationLine?: string };
      expect(criterionStyle.textDecorationLine).not.toBe("line-through");

      const blockerStyle = StyleSheet.flatten(
        findByTestIdUnique(drawerTree.root, "bot-graph-drawer-subtree-blocker-blk_1").props
          .style as never,
      ) as { backgroundColor?: string; borderWidth?: number };
      expect(blockerStyle.backgroundColor).toBe(
        withColorAlpha(TEST_THEME.colors.statusDanger, 0.08),
      );
      expect(blockerStyle.borderWidth).toBeUndefined();

      const blockedReasonStyle = StyleSheet.flatten(
        findByTestIdUnique(drawerTree.root, "bot-graph-drawer-blocked-reason").props.style as never,
      ) as { backgroundColor?: string; borderWidth?: number };
      expect(blockedReasonStyle.backgroundColor).toBe(
        withColorAlpha(TEST_THEME.colors.statusDanger, 0.08),
      );
      expect(blockedReasonStyle.borderWidth).toBeUndefined();

      await act(async () => drawerTree.unmount());
    } finally {
      reg.dispose();
    }
  });

  it("renders 3-layer task flow cards, pending/drift header badges, cross-root destination labels, and 12px legend text", async () => {
    setPlatformOs("web");
    const baseFlow = buildShowcaseBotTaskFlow("mac-studio-01");
    const taskA = {
      ...baseFlow.tasks[0]!,
      taskId: "t_a",
      rootTaskId: "t_a",
      title: "Root Alpha",
      status: "in_progress" as const,
      driftState: "needs_review" as const,
      columnIndex: 0,
      treeRowIndex: 0,
      mountedAgents: [
        {
          nodeKey: "agent:ag_perm",
          agentId: "ag_perm",
          workspaceId: "ws_1",
          ownerBotId: baseFlow.tasks[0]!.ownerBotId,
          isArchived: false,
          title: "Deployer",
          runtimeStatus: "waiting_permission" as const,
          lastActivityAt: null,
          relatedTaskIds: ["t_a"],
          pendingPermissions: [
            {
              requestId: "perm_1",
              kind: "tool" as const,
              name: "shell",
              title: "Run migrate",
              description: null,
              command: null,
              filePath: null,
              canApproveInPlace: true,
              actions: [],
            },
          ],
        },
      ],
    };
    const taskB = {
      ...baseFlow.tasks[0]!,
      taskId: "t_b",
      rootTaskId: "t_b",
      title: "Release Gate",
      status: "pending" as const,
      driftState: "none" as const,
      columnIndex: 1,
      treeRowIndex: 0,
      mountedAgents: [],
    };
    const multiFlow = {
      ...baseFlow,
      rootTaskId: "t_a",
      rootTaskIds: ["t_a", "t_b"],
      rootTask: taskA,
      tasks: [taskA, taskB],
      lanes: [baseFlow.lanes[0]!],
      edges: [],
      rootGroups: [
        {
          rootTaskId: "t_a",
          rootTask: taskA,
          tasks: [taskA],
          lanes: [baseFlow.lanes[0]!],
          edges: [],
        },
        {
          rootTaskId: "t_b",
          rootTask: taskB,
          tasks: [taskB],
          lanes: [baseFlow.lanes[0]!],
          edges: [],
        },
      ],
      crossRootEdges: [
        {
          edgeKey: "cross_a_b",
          kind: "depends_on" as const,
          fromTaskId: "t_a",
          toTaskId: "t_b",
          crossBot: false,
          satisfied: false,
        },
      ],
    };

    let flowTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      flowTree = TestRenderer.create(
        <BotTaskFlowView
          rootTaskChoices={[
            {
              rootTaskId: "t_a",
              title: "Root Alpha",
              status: "in_progress",
              priority: "normal",
              ownerBotId: taskA.ownerBotId,
              ownerBotName: taskA.ownerBotName,
              totalTasks: 1,
              activeTasks: 1,
              blockedTasks: 0,
              driftAlertTasks: 1,
              updatedAt: "2026-12-20T00:00:00.000Z",
            },
            {
              rootTaskId: "t_b",
              title: "Release Gate",
              status: "pending",
              priority: "normal",
              ownerBotId: taskB.ownerBotId,
              ownerBotName: taskB.ownerBotName,
              totalTasks: 1,
              activeTasks: 1,
              blockedTasks: 0,
              driftAlertTasks: 0,
              updatedAt: "2026-12-20T00:00:00.000Z",
            },
          ]}
          selectedRootTaskIds={["t_a", "t_b"]}
          flow={multiFlow}
          loading={false}
          layoutMode="swimlane"
          selectedTaskId={null}
          containerWidth={1280}
          compactLayout={false}
          theme={TEST_THEME}
          onToggleRootTask={() => {}}
          onChangeLayoutMode={() => {}}
          onSelectTask={() => {}}
          onLocateInTopology={() => {}}
          onSelectAgent={() => {}}
        />,
      );
      await flush();
    });

    expect(findByTestIdUnique(flowTree.root, "bot-flow-card-layer1-t_a")).toBeDefined();
    expect(findByTestIdUnique(flowTree.root, "bot-flow-card-layer2-t_a")).toBeDefined();
    expect(findByTestIdUnique(flowTree.root, "bot-flow-card-layer3-t_a")).toBeDefined();
    expect(
      collectTextContent(
        findByTestIdUnique(flowTree.root, "bot-flow-header-pending-approval-t_a"),
      ).join(" "),
    ).toContain("botGraph.flowPendingApprovalBadge");
    expect(
      collectTextContent(
        findByTestIdUnique(flowTree.root, "bot-flow-header-needs-review-t_a"),
      ).join(" "),
    ).toContain("botGraph.flowNeedsReviewBadge");
    expect(
      collectTextContent(
        findByTestIdUnique(flowTree.root, "bot-flow-cross-root-target-cross_a_b"),
      ).join(" "),
    ).toContain("→ Release Gate");

    const legendRow = findByTestIdUnique(flowTree.root, "bot-flow-legend-row");
    const legendTexts = legendRow.findAll(
      (n) => n.props?.style && collectTextContent(n).length > 0,
    );
    const fontSizes = legendTexts
      .map((n) => (StyleSheet.flatten(n.props.style as never) as { fontSize?: number })?.fontSize)
      .filter((s): s is number => typeof s === "number");
    expect(fontSizes.length).toBeGreaterThanOrEqual(4);
    expect(fontSizes.every((s) => s === 12)).toBe(true);

    await act(async () => flowTree.unmount());
  });

  it("offsets colliding cross-root target labels vertically when multiple edges converge on the same task", async () => {
    setPlatformOs("web");
    const baseFlow = buildShowcaseBotTaskFlow("mac-studio-01");
    const taskA = {
      ...baseFlow.tasks[0]!,
      taskId: "t_a",
      rootTaskId: "t_a",
      title: "Root Alpha",
      status: "in_progress" as const,
      driftState: "none" as const,
      columnIndex: 0,
      treeRowIndex: 0,
      mountedAgents: [],
    };
    const taskB = {
      ...baseFlow.tasks[0]!,
      taskId: "t_b",
      rootTaskId: "t_b",
      title: "Root Beta",
      status: "in_progress" as const,
      driftState: "none" as const,
      columnIndex: 0,
      treeRowIndex: 0,
      mountedAgents: [],
    };
    const taskC = {
      ...baseFlow.tasks[0]!,
      taskId: "t_c",
      rootTaskId: "t_c",
      title: "Shared Release Gate",
      status: "pending" as const,
      driftState: "none" as const,
      columnIndex: 1,
      treeRowIndex: 0,
      mountedAgents: [],
    };
    const multiFlow = {
      ...baseFlow,
      rootTaskId: "t_a",
      rootTaskIds: ["t_a", "t_b", "t_c"],
      rootTask: taskA,
      tasks: [taskA, taskB, taskC],
      lanes: [baseFlow.lanes[0]!],
      edges: [],
      rootGroups: [
        {
          rootTaskId: "t_a",
          rootTask: taskA,
          tasks: [taskA],
          lanes: [baseFlow.lanes[0]!],
          edges: [],
        },
        {
          rootTaskId: "t_b",
          rootTask: taskB,
          tasks: [taskB],
          lanes: [baseFlow.lanes[0]!],
          edges: [],
        },
        {
          rootTaskId: "t_c",
          rootTask: taskC,
          tasks: [taskC],
          lanes: [baseFlow.lanes[0]!],
          edges: [],
        },
      ],
      crossRootEdges: [
        {
          edgeKey: "cross_a_c",
          kind: "depends_on" as const,
          fromTaskId: "t_a",
          toTaskId: "t_c",
          crossBot: false,
          satisfied: false,
        },
        {
          edgeKey: "cross_b_c",
          kind: "depends_on" as const,
          fromTaskId: "t_b",
          toTaskId: "t_c",
          crossBot: false,
          satisfied: false,
        },
      ],
    };

    let flowTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      flowTree = TestRenderer.create(
        <BotTaskFlowView
          rootTaskChoices={[
            {
              rootTaskId: "t_a",
              title: "Root Alpha",
              status: "in_progress",
              priority: "normal",
              ownerBotId: taskA.ownerBotId,
              ownerBotName: taskA.ownerBotName,
              totalTasks: 1,
              activeTasks: 1,
              blockedTasks: 0,
              driftAlertTasks: 0,
              updatedAt: "2026-12-20T00:00:00.000Z",
            },
            {
              rootTaskId: "t_b",
              title: "Root Beta",
              status: "in_progress",
              priority: "normal",
              ownerBotId: taskB.ownerBotId,
              ownerBotName: taskB.ownerBotName,
              totalTasks: 1,
              activeTasks: 1,
              blockedTasks: 0,
              driftAlertTasks: 0,
              updatedAt: "2026-12-20T00:00:00.000Z",
            },
            {
              rootTaskId: "t_c",
              title: "Shared Release Gate",
              status: "pending",
              priority: "normal",
              ownerBotId: taskC.ownerBotId,
              ownerBotName: taskC.ownerBotName,
              totalTasks: 1,
              activeTasks: 1,
              blockedTasks: 0,
              driftAlertTasks: 0,
              updatedAt: "2026-12-20T00:00:00.000Z",
            },
          ]}
          selectedRootTaskIds={["t_a", "t_b", "t_c"]}
          flow={multiFlow}
          loading={false}
          layoutMode="swimlane"
          selectedTaskId={null}
          containerWidth={1280}
          compactLayout={false}
          theme={TEST_THEME}
          onToggleRootTask={() => {}}
          onChangeLayoutMode={() => {}}
          onSelectTask={() => {}}
          onLocateInTopology={() => {}}
          onSelectAgent={() => {}}
        />,
      );
      await flush();
    });

    const labelAC = StyleSheet.flatten(
      findByTestIdUnique(flowTree.root, "bot-flow-cross-root-target-cross_a_c").props
        .style as never,
    ) as { top?: number };
    const labelBC = StyleSheet.flatten(
      findByTestIdUnique(flowTree.root, "bot-flow-cross-root-target-cross_b_c").props
        .style as never,
    ) as { top?: number };
    expect(typeof labelAC.top).toBe("number");
    expect(typeof labelBC.top).toBe("number");
    expect(Math.abs(labelBC.top! - labelAC.top!)).toBeGreaterThanOrEqual(20);
    await act(async () => flowTree.unmount());
  });

  it("forwards hitSlop in ActionButton and clamps narrow graph controls, topology legend, and compact task flow selector", async () => {
    setPlatformOs("web");
    let btnTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      btnTree = TestRenderer.create(
        <ActionButton
          accessibilityLabel="Refresh"
          icon="RefreshCw"
          hitSlop={5}
          theme={TEST_THEME}
          compactLayout
          onPress={() => {}}
        />,
      );
      await flush();
    });
    expect(btnTree.root.findByType(Pressable).props.hitSlop).toBe(5);

    const insetHitSlop = { top: 10, bottom: 10, left: 4, right: 4 };
    await act(async () => {
      btnTree.update(
        <ActionButton
          accessibilityLabel="Refresh"
          icon="RefreshCw"
          hitSlop={insetHitSlop}
          theme={TEST_THEME}
          compactLayout
          onPress={() => {}}
        />,
      );
      await flush();
    });
    expect(btnTree.root.findByType(Pressable).props.hitSlop).toEqual(insetHitSlop);

    await act(async () => {
      btnTree.update(
        <ActionButton
          accessibilityLabel="Refresh"
          icon="RefreshCw"
          theme={TEST_THEME}
          compactLayout={false}
          onPress={() => {}}
        />,
      );
      await flush();
    });
    expect(btnTree.root.findByType(Pressable).props.hitSlop).toBeUndefined();
    await act(async () => btnTree.unmount());

    const topo = buildShowcaseBotTopology("mac-studio-01");
    const flow = buildShowcaseBotTaskFlow("mac-studio-01");
    const regMac = registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async () => topo,
      getBotTaskFlow: async () => flow,
    });
    const regEu = registerTeamCollabHost({
      hostId: "linux-runner-eu",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async () => buildShowcaseBotTopology("linux-runner-eu"),
      getBotTaskFlow: async () => buildShowcaseBotTaskFlow("linux-runner-eu"),
    });

    try {
      let nonCompactGraph!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        nonCompactGraph = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "mac-studio-01", label: "Mac Studio" } as never}
            layout={{ compact: false, platform: "web", width: 390, height: 844 } as never}
            params={{ hostId: "mac-studio-01", tab: "topology" }}
            navigation={{ openWorkspace: vi.fn(), openAgent: vi.fn() }}
          />,
        );
        await flush();
      });

      const nonCompactControlsStyle = StyleSheet.flatten(
        findByTestIdUnique(nonCompactGraph.root, "bot-graph-controls-row").props.style as never,
      ) as { maxWidth?: string; flexShrink?: number; flexWrap?: string };
      expect(nonCompactControlsStyle.maxWidth).toBe("100%");
      expect(nonCompactControlsStyle.flexShrink).toBe(1);
      expect(nonCompactControlsStyle.flexWrap).toBe("wrap");
      expect(
        findByTestIdUnique(nonCompactGraph.root, "bot-graph-host-pill-mac-studio-01").props.hitSlop,
      ).toBeUndefined();
      await act(async () => {
        (
          findByTestIdUnique(nonCompactGraph.root, "bot-graph-filter-btn").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      expect(
        findByTestIdUnique(nonCompactGraph.root, "bot-graph-overlay-30d-toggle").props.hitSlop,
      ).toBeUndefined();
      await act(async () => nonCompactGraph.unmount());

      setPlatformOs("ios");
      let compactGraph!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        compactGraph = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "mac-studio-01", label: "Mac Studio" } as never}
            layout={{ compact: true, platform: "ios", width: 390, height: 844 } as never}
            params={{ hostId: "mac-studio-01", tab: "topology" }}
            navigation={{ openWorkspace: vi.fn(), openAgent: vi.fn() }}
          />,
        );
        await flush();
      });

      const compactControlsStyle = StyleSheet.flatten(
        findByTestIdUnique(compactGraph.root, "bot-graph-controls-row").props.style as never,
      ) as { maxWidth?: string; flexShrink?: number; flexWrap?: string };
      expect(compactControlsStyle.maxWidth).toBe("100%");
      expect(compactControlsStyle.flexShrink).toBe(1);
      expect(compactControlsStyle.flexWrap).toBe("wrap");

      // PR-M2: open ⋯ mobile menu drawer to access refresh, host pills, and 30d toggle (preserving exact hitSlop contracts)
      await act(async () => {
        (
          findByTestIdUnique(compactGraph.root, "bot-graph-mobile-menu-btn").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });

      const compactRefreshBtn = compactGraph.root.find(
        (n) => n.type === Pressable && n.props?.accessibilityLabel === "botGraph.refreshAction",
      );
      expect(compactRefreshBtn.props.hitSlop).toBe(5);
      expect(
        findByTestIdUnique(compactGraph.root, "bot-graph-host-pill-mac-studio-01").props.hitSlop,
      ).toEqual({ top: 10, bottom: 10, left: 4, right: 4 });
      expect(
        findByTestIdUnique(compactGraph.root, "bot-graph-overlay-30d-toggle").props.hitSlop,
      ).toEqual({ top: 9, bottom: 9, left: 4, right: 4 });
      await act(async () => compactGraph.unmount());

      let topoTree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        topoTree = TestRenderer.create(
          <BotTopologyView
            topology={topo}
            showHistory30d={false}
            focusRootTaskId={null}
            focusRootTaskIds={[]}
            focusNodeKey={null}
            selectedKey={null}
            containerWidth={390}
            theme={TEST_THEME}
            onSelect={() => {}}
            onClearFocus={() => {}}
          />,
        );
        await flush();
      });

      const legendBarStyle = StyleSheet.flatten(
        findByTestIdUnique(topoTree.root, "bot-topology-legend-bar").props.style as never,
      ) as { maxWidth?: string; flexWrap?: string };
      const legendRowStyle = StyleSheet.flatten(
        findByTestIdUnique(topoTree.root, "bot-topology-legend").props.style as never,
      ) as { maxWidth?: string; flexShrink?: number; flexWrap?: string };
      expect(legendBarStyle.maxWidth).toBe("100%");
      expect(legendBarStyle.flexWrap).toBe("wrap");
      expect(legendRowStyle.maxWidth).toBe("100%");
      expect(legendRowStyle.flexShrink).toBe(1);
      expect(legendRowStyle.flexWrap).toBe("wrap");
      await act(async () => topoTree.unmount());

      let compactFlowTree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        compactFlowTree = TestRenderer.create(
          <BotTaskFlowView
            rootTaskChoices={topo.rootTaskChoices}
            selectedRootTaskIds={[flow.rootTaskId]}
            flow={flow}
            loading={false}
            layoutMode="swimlane"
            selectedTaskId={null}
            containerWidth={390}
            compactLayout
            theme={TEST_THEME}
            onToggleRootTask={() => {}}
            onChangeLayoutMode={() => {}}
            onSelectTask={() => {}}
            onLocateInTopology={() => {}}
            onSelectAgent={() => {}}
          />,
        );
        await flush();
      });

      const compactSelectorStyle = StyleSheet.flatten(
        findByTestIdUnique(compactFlowTree.root, "bot-flow-selector-group").props.style as never,
      ) as { width?: string; flexBasis?: string | number; flexGrow?: number; minWidth?: number };
      const compactActionsStyle = StyleSheet.flatten(
        findByTestIdUnique(compactFlowTree.root, "bot-flow-toolbar-actions").props.style as never,
      ) as { maxWidth?: string; flexWrap?: string };
      expect(compactSelectorStyle.width).toBe("100%");
      expect(compactSelectorStyle.flexBasis).toBe("100%");
      expect(compactSelectorStyle.flexGrow).toBe(0);
      expect(compactSelectorStyle.minWidth).toBe(0);
      expect(compactActionsStyle.maxWidth).toBe("100%");
      expect(compactActionsStyle.flexWrap).toBe("wrap");
      await act(async () => compactFlowTree.unmount());

      setPlatformOs("web");
      let desktopFlowTree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        desktopFlowTree = TestRenderer.create(
          <BotTaskFlowView
            rootTaskChoices={topo.rootTaskChoices}
            selectedRootTaskIds={[flow.rootTaskId]}
            flow={flow}
            loading={false}
            layoutMode="swimlane"
            selectedTaskId={null}
            containerWidth={1280}
            compactLayout={false}
            theme={TEST_THEME}
            onToggleRootTask={() => {}}
            onChangeLayoutMode={() => {}}
            onSelectTask={() => {}}
            onLocateInTopology={() => {}}
            onSelectAgent={() => {}}
          />,
        );
        await flush();
      });

      const desktopSelectorStyle = StyleSheet.flatten(
        findByTestIdUnique(desktopFlowTree.root, "bot-flow-selector-group").props.style as never,
      ) as { flex?: number; flexBasis?: string | number; minWidth?: number };
      expect(desktopSelectorStyle.flexBasis).not.toBe("100%");
      expect(desktopSelectorStyle.minWidth).toBe(220);
      expect(desktopSelectorStyle.flex).toBe(1);
      await act(async () => desktopFlowTree.unmount());
    } finally {
      regMac.dispose();
      regEu.dispose();
    }
  });

  it("supports PR2 live controls: includeHidden toggle, dual needsReply summary, truncated popover, displayLabel, structured triggers, aggregated edge drawer, readable node dimming, and 400ms debounce + stale response drop", async () => {
    setPlatformOs("web");
    const baseTopo = buildShowcaseBotTopology("mac-studio-01", {
      mode: "live",
      includeHidden: false,
    });
    const pr2Topo = {
      ...baseTopo,
      needsReplyBotCount: 2,
      needsReplyThreadCount: 5,
      truncated: {
        tasks: true,
        dispatches: false,
        delegations: false,
        triggerRuns: true,
        taskEvents: false,
      },
      triggers: [
        {
          nodeKey: "trig:event:release-conductor:pr-created",
          kind: "event" as const,
          label: "turn.pr_created (Conductor)",
          triggerId: "pr-created",
          botId: "release-conductor",
          botName: "Conductor",
          sourceKind: "event" as const,
          name: "turn.pr_created",
          schedule: null,
          enabled: true,
          status: "active" as const,
          lastRunAt: "2026-12-30T10:00:00.000Z",
          lastRunStatus: "completed",
          runs: 9,
          activeTaskCount: 1,
          recentRunCount: 9,
        },
      ],
      workspaceGroups: [
        {
          ...baseTopo.workspaceGroups[0]!,
          projectName: "storefront",
          displayLabel: "storefront / main · pay001",
          branch: "main",
        },
        {
          ...baseTopo.workspaceGroups[1]!,
          projectName: "storefront",
          displayLabel: "storefront / main · ops002",
          branch: "main",
        },
      ],
      threads: baseTopo.threads?.map((thr) => ({ ...thr, isExpanded: false })),
      tasks: baseTopo.tasks?.map((tk) => ({ ...tk, isExpanded: false })),
      edges: [
        {
          edgeKey: "del_fold_1",
          kind: "delegation" as const,
          layer: "active" as const,
          fromNodeKey: "thread:thr-conductor-apple-pay",
          toNodeKey: "thread:thr-qa-pay-del",
          count: 2,
          severity: "normal" as const,
          rootTaskIds: ["tsk_checkout_cutover"],
          items: [
            {
              kind: "delegation" as const,
              id: "del_f1",
              title: "Folded Delegation A",
              status: "completed",
              rootTaskId: "tsk_checkout_cutover",
              createdAt: "2026-12-30T09:00:00.000Z",
            },
          ],
        },
        {
          edgeKey: "del_fold_2",
          kind: "delegation" as const,
          layer: "active" as const,
          fromNodeKey: "thread:thr-conductor-main",
          toNodeKey: "thread:thr-qa-main",
          count: 3,
          severity: "danger" as const,
          rootTaskIds: ["tsk_jwks_rollover_audit"],
          items: [
            {
              kind: "delegation" as const,
              id: "del_f2",
              title: "Folded Delegation B",
              status: "waiting_permission",
              rootTaskId: "tsk_jwks_rollover_audit",
              createdAt: "2026-12-30T09:30:00.000Z",
            },
          ],
        },
      ],
    };

    const calls: Array<{
      mode?: string;
      includeHidden?: boolean;
      resolve: (p: typeof pr2Topo) => void;
    }> = [];
    const reg = registerTeamCollabHost({
      hostId: "pr2-host",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: (input) =>
        new Promise((resolve) => {
          calls.push({
            mode: input?.mode,
            includeHidden: input?.includeHidden,
            resolve,
          });
        }),
    });

    const origUseTranslation = messagesModule.useTeamCollabTranslation;
    const tCalls: Array<{ key: string; params?: Record<string, unknown> }> = [];
    vi.spyOn(messagesModule, "useTeamCollabTranslation").mockImplementation(() => {
      const res = origUseTranslation();
      const wrappedT = ((key: string, params?: Record<string, unknown>) => {
        tCalls.push({ key, params });
        return (res.t as (k: string, p?: Record<string, unknown>) => string)(key, params);
      }) as typeof res.t;
      return { ...res, t: wrappedT };
    });

    try {
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "pr2-host", label: "PR2 Host" } as never}
            layout={{ compact: false, platform: "web", width: 1280, height: 820 } as never}
            params={{ hostId: "pr2-host", actorMemberId: "alice" }}
          />,
        );
        await flush();
      });

      // Give the screen desktop width >= 1360 so wide canvas remains active alongside the 396px drawer
      const pr2ScreenRoot = findByTestIdUnique(tree.root, "bot-graph-screen");
      await act(async () => {
        (
          pr2ScreenRoot.props as {
            onLayout: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
          }
        ).onLayout({ nativeEvent: { layout: { width: 1360, height: 820 } } });
        await flush();
      });

      // Resolve initial load
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ mode: "live", includeHidden: false });
      await act(async () => {
        calls[0]!.resolve(pr2Topo);
        await flush();
      });

      // Merged status pill reflects explicit running/waiting/agents counters
      const mergedPill = findByTestIdUnique(tree.root, "bot-graph-running-summary");
      expect(mergedPill).toBeDefined();
      expect(
        tCalls.some(
          (c) =>
            c.key === "botGraph.runningSummaryPartWaiting" &&
            typeof c.params?.waiting === "number" &&
            c.params.waiting >= 5,
        ),
      ).toBe(true);
      const initialWaiting =
        ([...tCalls].reverse().find((c) => c.key === "botGraph.runningSummaryPartWaiting")?.params
          ?.waiting as number | undefined) ?? 0;

      // Truncated pill opens popover listing tasks & triggerRuns
      const truncPill = findByTestIdUnique(tree.root, "bot-graph-truncated-pill");
      await act(async () => {
        (truncPill.props as { onPress: () => void }).onPress();
        await flush();
      });
      const popover = findByTestIdUnique(tree.root, "bot-graph-truncated-popover");
      const popText = collectTextContent(popover).join(" ");
      expect(popText).toContain("botGraph.truncatedTasks");
      expect(popText).toContain("botGraph.truncatedTriggerRuns");

      // Workspace displayLabel disambiguates duplicate main branches; zero trigger nodes in Live
      const liveView = findByTestIdUnique(tree.root, "bot-live-view");
      const liveViewText = collectTextContent(liveView).join(" ");
      expect(liveViewText).toContain("main · pay001");
      expect(liveViewText).toContain("main · ops002");
      const liveCanvas = findByTestIdUnique(tree.root, "bot-live-canvas");
      const canvasText = collectTextContent(liveCanvas).join(" ");
      expect(canvasText).not.toContain("turn.pr_created");
      expect(canvasText).not.toContain("botGraph.triggerEventPrCreated");

      // Folded delegation edges aggregate into 1 capsule with summed count 5 and merged drawer pill
      const aggEdge = findByTestIdUnique(
        tree.root,
        "bot-live-edge-cap-bot:release-conductor->bot:qa-triage:a",
      );
      expect(collectTextContent(aggEdge).join(" ").trim()).toBe("5");
      await act(async () => {
        (aggEdge.props as { onPress: () => void }).onPress();
        await flush();
      });
      const drawer = findByTestIdUnique(tree.root, "bot-graph-detail-drawer");
      expect(findByTestIdUnique(drawer, "bot-graph-drawer-edge-merged-pill")).toBeDefined();
      const drawerText = collectTextContent(drawer).join(" ");
      expect(drawerText).toContain("Folded Delegation A");
      expect(drawerText).toContain("Folded Delegation B");

      // Toggle includeHidden inside Filter popover -> passes includeHidden: true and stale earlier response is ignored
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-graph-filter-btn").props as { onPress: () => void }
        ).onPress();
        await flush();
      });
      const hiddenToggle = findByTestIdUnique(tree.root, "bot-graph-hidden-toggle");
      await act(async () => {
        (hiddenToggle.props as { onPress: () => void }).onPress();
        await flush();
      });
      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({ mode: "live", includeHidden: true });

      // Trigger manual refresh so calls[2] supersedes calls[1]
      const refreshBtn = tree.root.find(
        (n) => n.type === Pressable && n.props?.accessibilityLabel === "botGraph.refreshAction",
      );
      await act(async () => {
        (refreshBtn.props as { onPress: () => void }).onPress();
        await flush();
      });
      expect(calls).toHaveLength(3);
      await act(async () => {
        calls[2]!.resolve({
          ...pr2Topo,
          needsReplyBotCount: 4,
          needsReplyThreadCount: 7,
        });
        await flush();
      });
      expect(
        tCalls.some(
          (c) =>
            c.key === "botGraph.runningSummaryPartWaiting" &&
            c.params?.waiting === initialWaiting + 2,
        ),
      ).toBe(true);
      // Now resolve stale calls[1] with 1/1 -> UI must ignore stale response and keep updated waiting count
      tCalls.length = 0;
      await act(async () => {
        calls[1]!.resolve({
          ...pr2Topo,
          needsReplyBotCount: 1,
          needsReplyThreadCount: 1,
        });
        await flush();
      });
      expect(
        tCalls.some(
          (c) =>
            c.key === "botGraph.runningSummaryPartWaiting" &&
            c.params?.waiting === initialWaiting - 4,
        ),
      ).toBe(false);
      expect(findByTestIdUnique(tree.root, "bot-graph-running-summary")).toBeDefined();

      // A3: background refresh while aggregated edge drawer is open recomputes edge count & items from fresh sources
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-live-edge-cap-bot:release-conductor->bot:qa-triage:a")
            .props as { onPress: () => void }
        ).onPress();
        await flush();
      });
      const refreshBtnForAgg = tree.root.find(
        (n) => n.type === Pressable && n.props?.accessibilityLabel === "botGraph.refreshAction",
      );
      await act(async () => {
        (refreshBtnForAgg.props as { onPress: () => void }).onPress();
        await flush();
      });
      const refreshedTopo = {
        ...pr2Topo,
        edges: pr2Topo.edges.map((e) =>
          e.edgeKey === "del_fold_2"
            ? {
                ...e,
                count: 6,
                items: [
                  {
                    kind: "delegation" as const,
                    id: "del_f2_fresh",
                    title: "Fresh Aggregated Item",
                    status: "running",
                    rootTaskId: "tsk_jwks_rollover_audit",
                    createdAt: "2026-12-30T11:00:00.000Z",
                  },
                ],
              }
            : e,
        ),
      };
      await act(async () => {
        calls[calls.length - 1]!.resolve(refreshedTopo);
        await flush();
      });
      const refreshedDrawerText = collectTextContent(
        findByTestIdUnique(tree.root, "bot-graph-detail-drawer"),
      ).join(" ");
      expect(refreshedDrawerText).toContain("Fresh Aggregated Item");
      expect(refreshedDrawerText).not.toContain("Folded Delegation B");

      // Debounce: 3 rapid task change notifications coalesce into 1 fetch after 400ms
      vi.useFakeTimers();
      try {
        const beforeDebounce = calls.length;
        await act(async () => {
          notifyBotTasksChanged();
          notifyBotTasksChanged();
          notifyBotTasksChanged();
        });
        expect(calls.length).toBe(beforeDebounce);
        await act(async () => {
          vi.advanceTimersByTime(399);
        });
        expect(calls.length).toBe(beforeDebounce);
        await act(async () => {
          vi.advanceTimersByTime(1);
        });
        expect(calls.length).toBe(beforeDebounce + 1);

        // Unmount cancels pending debounced timer
        await act(async () => {
          notifyBotTasksChanged();
          tree.unmount();
        });
        await act(async () => {
          vi.advanceTimersByTime(500);
        });
        expect(calls.length).toBe(beforeDebounce + 1);
      } finally {
        vi.useRealTimers();
      }
    } finally {
      reg.dispose();
    }
  });

  it("handles R2 regressions: focus highlight on aggregated sourceEdges, narrow fallback folding, partial edge item note, popover close on backdrop/tab, and narrow filter fade hint", async () => {
    setPlatformOs("web");
    const baseTopo = buildShowcaseBotTopology("mac-studio-01", {
      mode: "live",
      includeHidden: false,
    });
    const r2Topo = {
      ...baseTopo,
      threads: [],
      tasks: [],
      edges: [
        {
          edgeKey: "del_focus_1",
          kind: "delegation" as const,
          layer: "active" as const,
          fromNodeKey: "thread:thr-conductor-apple-pay",
          toNodeKey: "thread:thr-qa-pay-del",
          count: 1,
          severity: "normal" as const,
          rootTaskIds: ["tsk_checkout_cutover"],
          items: [],
        },
        {
          edgeKey: "del_focus_2",
          kind: "delegation" as const,
          layer: "active" as const,
          fromNodeKey: "thread:thr-conductor-main",
          toNodeKey: "thread:thr-qa-main",
          count: 2,
          severity: "warning" as const,
          rootTaskIds: ["tsk_jwks_rollover_audit"],
          items: [],
        },
      ],
    };

    // 1) Wide mode focus highlights aggregated edge via sourceEdges
    let focusTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      focusTree = TestRenderer.create(
        <BotTopologyView
          topology={r2Topo}
          showHistory30d={false}
          focusRootTaskId="tsk_checkout_cutover"
          focusRootTaskIds={["tsk_checkout_cutover"]}
          focusNodeKey={null}
          selectedKey={null}
          containerWidth={1280}
          theme={TEST_THEME}
          onSelect={() => {}}
          onClearFocus={() => {}}
        />,
      );
      await flush();
    });
    const focusedAggEdge = findByTestIdUnique(
      focusTree.root,
      "graph-edge-agg:delegation:active:bot:release-conductor->bot:qa-triage",
    );
    expect(
      (StyleSheet.flatten(focusedAggEdge.props.style as never) as { opacity?: number }).opacity,
    ).toBe(1);
    await act(async () => focusTree.unmount());

    // 2) Narrow mode folds unexpanded thread edges onto owning bot card and shows filter fade hint
    let narrowTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      narrowTree = TestRenderer.create(
        <BotTopologyView
          topology={r2Topo}
          showHistory30d={false}
          focusRootTaskId={null}
          focusRootTaskIds={[]}
          focusNodeKey={null}
          selectedKey={null}
          containerWidth={390}
          theme={TEST_THEME}
          onSelect={() => {}}
          onClearFocus={() => {}}
        />,
      );
      await flush();
    });
    const narrowAgg = findByTestIdUnique(
      narrowTree.root,
      "graph-edge-agg:delegation:active:bot:release-conductor->bot:qa-triage",
    );
    expect(collectTextContent(narrowAgg).join(" ")).toContain("(3)");
    expect(findByTestIdUnique(narrowTree.root, "bot-topology-filter-fade-hint")).toBeDefined();
    await act(async () => narrowTree.unmount());

    // 3) Drawer partial edge items note when count > items.length & displayLabel on handoff related workspace
    let partialDrawer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      partialDrawer = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{
            kind: "edge",
            edge: {
              edgeKey: "e_partial",
              kind: "delegation",
              layer: "active",
              fromNodeKey: "bot:release-conductor",
              toNodeKey: "bot:qa-triage",
              count: 3,
              severity: "warning",
              rootTaskIds: [],
              items: [
                {
                  kind: "delegation",
                  id: "d_only",
                  title: "Only Loaded Item",
                  status: "completed",
                  rootTaskId: null,
                  createdAt: "2026-12-30T10:00:00.000Z",
                },
              ],
            },
          }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={r2Topo}
          flow={null}
          wideDesktop
          theme={TEST_THEME}
          layout={{ compact: false, platform: "web", width: 1280, height: 820 } as never}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });
    expect(
      findByTestIdUnique(partialDrawer.root, "bot-graph-drawer-edge-partial-note"),
    ).toBeDefined();
    await act(async () => partialDrawer.unmount());

    // 4) Truncated popover closes on backdrop press and tab switch
    const reg = registerTeamCollabHost({
      hostId: "pop-host",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async () => ({
        ...r2Topo,
        hostId: "pop-host",
        truncated: {
          tasks: true,
          dispatches: false,
          delegations: false,
          triggerRuns: false,
          taskEvents: false,
        },
      }),
    });
    try {
      let popTree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        popTree = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "pop-host", label: "Pop Host" } as never}
            layout={{ compact: false, platform: "web", width: 1280, height: 820 } as never}
            params={{ hostId: "pop-host", actorMemberId: "alice" }}
          />,
        );
        await flush();
      });
      await act(async () => {
        (
          findByTestIdUnique(popTree.root, "bot-graph-truncated-pill").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      expect(findByTestIdUnique(popTree.root, "bot-graph-truncated-popover")).toBeDefined();
      await act(async () => {
        (
          findByTestIdUnique(popTree.root, "bot-graph-truncated-backdrop").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      expect(
        popTree.root.findAll((n) => n.props?.testID === "bot-graph-truncated-popover"),
      ).toHaveLength(0);

      // Re-open then switch tab to task_flow -> popover closes automatically and pill hidden in task_flow
      await act(async () => {
        (
          findByTestIdUnique(popTree.root, "bot-graph-truncated-pill").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      const flowTab = popTree.root.find(
        (n) =>
          typeof n.props?.accessibilityLabel === "string" &&
          n.props.accessibilityLabel.startsWith("botGraph.tabTaskFlow"),
      );
      await act(async () => {
        (flowTab.props as { onPress: () => void }).onPress();
        await flush();
      });
      expect(
        popTree.root.findAll((n) => n.props?.testID === "bot-graph-truncated-popover"),
      ).toHaveLength(0);
      expect(
        popTree.root.findAll((n) => n.props?.testID === "bot-graph-truncated-pill"),
      ).toHaveLength(0);
      await act(async () => popTree.unmount());
    } finally {
      reg.dispose();
    }
  });

  it("handles R3 regressions: popover zIndex above sub-row, narrow 390px header stacking even with layout.compact=false, singular compact trigger count, roots fade hint, and host switch clears hoveredEdgeKey", async () => {
    setPlatformOs("web");
    const baseTopo = buildShowcaseBotTopology("mac-studio-01", {
      mode: "live",
      includeHidden: false,
    });
    expect(baseTopo.needsReplyBotCount).toBe(
      baseTopo.bots.filter((b) => b.status === "needs_input").length,
    );

    const singleRunTopo = {
      ...baseTopo,
      triggers: [
        {
          ...baseTopo.triggers[0]!,
          runs: 1,
          recentRunCount: 1,
        },
      ],
      truncated: {
        tasks: true,
        dispatches: false,
        delegations: false,
        triggerRuns: false,
        taskEvents: false,
      },
    };

    const reg = registerTeamCollabHost({
      hostId: "r3-host",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async () => ({ ...singleRunTopo, hostId: "r3-host" }),
    });
    try {
      // 1) Desktop popover zIndex exceeds sub-row zIndex
      let deskTree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        deskTree = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "r3-host", label: "R3 Host" } as never}
            layout={{ compact: false, platform: "web", width: 1280, height: 820 } as never}
            params={{ hostId: "r3-host", actorMemberId: "alice" }}
          />,
        );
        await flush();
      });
      await act(async () => {
        (
          findByTestIdUnique(deskTree.root, "bot-graph-truncated-pill").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      const popoverStyle = StyleSheet.flatten(
        findByTestIdUnique(deskTree.root, "bot-graph-truncated-popover").props.style as never,
      ) as { zIndex?: number };
      const subRowStyle = StyleSheet.flatten(
        findByTestIdUnique(deskTree.root, "bot-graph-controls-row").props.style as never,
      ) as { zIndex?: number };
      expect(popoverStyle.zIndex).toBeGreaterThan(subRowStyle.zIndex ?? 0);
      // PR-B: zero trigger cards appear on Live canvas
      expect(collectTextContent(deskTree.root).join(" ")).not.toContain(
        "botGraph.recentRunsCompactOne",
      );

      // 2) 390px viewport with layout.compact=false still uses stacked narrow topbar
      await act(async () => {
        (
          findByTestIdUnique(deskTree.root, "bot-graph-screen").props as {
            onLayout: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
          }
        ).onLayout({ nativeEvent: { layout: { width: 390, height: 844 } } });
        await flush();
      });
      expect(findByTestIdUnique(deskTree.root, "bot-live-view")).toBeDefined();
      expect(
        deskTree.root.findAll((n) => n.props?.testID === "bot-graph-compact-nav-back").length,
      ).toBeGreaterThanOrEqual(0);
      const topBarStyle = StyleSheet.flatten(
        findByTestIdUnique(deskTree.root, "bot-graph-topbar").props.style as never,
      ) as { flexDirection?: string };
      expect(topBarStyle.flexDirection).toBe("column");
      await act(async () => deskTree.unmount());
    } finally {
      reg.dispose();
    }

    // 3) Host switch clears hoveredEdgeKey so count===1 edge pill disappears on new host
    const oneEdge = {
      edgeKey: "e_one",
      kind: "handoff" as const,
      layer: "active" as const,
      fromNodeKey: baseTopo.bots[0]!.nodeKey,
      toNodeKey: baseTopo.bots[1]!.nodeKey,
      count: 1,
      severity: "normal" as const,
      rootTaskIds: [],
      items: [],
    };
    const host1Topo = { ...baseTopo, hostId: "h1", edges: [oneEdge] };
    const host2Topo = { ...baseTopo, hostId: "h2", edges: [oneEdge] };
    let hoverTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      hoverTree = TestRenderer.create(
        <BotTopologyView
          topology={host1Topo}
          showHistory30d={false}
          focusRootTaskId={null}
          focusRootTaskIds={[]}
          focusNodeKey={null}
          selectedKey={null}
          containerWidth={1280}
          theme={TEST_THEME}
          onSelect={() => {}}
          onClearFocus={() => {}}
        />,
      );
      await flush();
    });
    const edgeHit = findByTestIdUnique(hoverTree.root, "graph-edge-e_one");
    await act(async () => {
      (edgeHit.props as { onHoverIn: () => void }).onHoverIn();
      await flush();
    });
    expect(
      collectTextContent(findByTestIdUnique(hoverTree.root, "graph-edge-e_one")).join(""),
    ).toBe("1");
    await act(async () => {
      hoverTree.update(
        <BotTopologyView
          topology={host2Topo}
          showHistory30d={false}
          focusRootTaskId={null}
          focusRootTaskIds={[]}
          focusNodeKey={null}
          selectedKey={null}
          containerWidth={1280}
          theme={TEST_THEME}
          onSelect={() => {}}
          onClearFocus={() => {}}
        />,
      );
      await flush();
    });
    expect(
      collectTextContent(findByTestIdUnique(hoverTree.root, "graph-edge-e_one")).join(""),
    ).toBe("");
    await act(async () => hoverTree.unmount());
  });

  it("lazy-loads Triggers and History/Archived tabs with per-tab caching, manual refresh, and stale-response race protection", async () => {
    setPlatformOs("web");
    const requestedModes: string[] = [];
    let resolveSlowTriggers: ((val: ReturnType<typeof buildShowcaseBotTopology>) => void) | null =
      null;
    let delayFirstTriggers = false;

    const reg = registerTeamCollabHost({
      hostId: "tab-cache-host",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async (input) => {
        const mode = input?.mode ?? "full";
        requestedModes.push(mode);
        const payload = buildShowcaseBotTopology("mac-studio-01", {
          mode,
          includeHidden: input?.includeHidden,
          includeHistory30d: input?.includeHistory30d,
        });
        const scoped = { ...payload, hostId: "tab-cache-host" };
        if (mode === "triggers" && delayFirstTriggers) {
          delayFirstTriggers = false;
          return new Promise((resolve) => {
            resolveSlowTriggers = resolve;
          });
        }
        return scoped;
      },
    });

    try {
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "tab-cache-host", label: "Tab Cache Host" } as never}
            layout={{ compact: false, platform: "web", width: 1280, height: 820 } as never}
            params={{ hostId: "tab-cache-host", actorMemberId: "alice" }}
          />,
        );
        await flush();
      });

      // Only default live mode fetched on mount
      expect(requestedModes).toEqual(["live"]);

      const clickTab = async (a11yLabel: string) => {
        const btn = tree.root.find(
          (n) =>
            typeof n.props?.accessibilityLabel === "string" &&
            n.props.accessibilityLabel.startsWith(a11yLabel),
        );
        await act(async () => {
          (btn.props as { onPress: () => void }).onPress();
          await flush();
        });
      };

      // Switch to Triggers -> lazy fetch
      await clickTab("botGraph.tabTriggers");
      expect(requestedModes).toEqual(["live", "triggers"]);
      expect(findByTestIdUnique(tree.root, "bot-triggers-tab")).toBeDefined();

      // Switch back to Live -> cache hit (no extra fetch)
      await clickTab("botGraph.tabTopology");
      expect(requestedModes).toEqual(["live", "triggers"]);

      // Switch to History (default events_30d) -> lazy fetch history_30d
      await clickTab("botGraph.tabHistory");
      expect(requestedModes).toEqual(["live", "triggers", "history_30d"]);
      expect(findByTestIdUnique(tree.root, "bot-history-tab")).toBeDefined();

      // Switch to Archived sub-tab -> lazy fetch archived
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-history-subtab-archived").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      expect(requestedModes).toEqual(["live", "triggers", "history_30d", "archived"]);

      // Switch back to Triggers -> cache hit (no extra fetch)
      await clickTab("botGraph.tabTriggers");
      expect(requestedModes).toEqual(["live", "triggers", "history_30d", "archived"]);

      // Manual refresh invalidates active Triggers tab cache and refetches
      delayFirstTriggers = true;
      const refreshBtn = tree.root.find(
        (n) =>
          (n.props as { accessibilityLabel?: string }).accessibilityLabel ===
          "botGraph.refreshAction",
      );
      await act(async () => {
        (refreshBtn.props as { onPress: () => void }).onPress();
        await flush();
      });
      expect(requestedModes).toEqual(["live", "triggers", "history_30d", "archived", "triggers"]);

      // Race protection: switch to History while Triggers refresh is still in-flight
      await clickTab("botGraph.tabHistory");
      expect(findByTestIdUnique(tree.root, "bot-history-tab")).toBeDefined();
      await act(async () => {
        resolveSlowTriggers?.(
          buildShowcaseBotTopology("mac-studio-01", { mode: "triggers", includeHidden: false }),
        );
        await flush();
      });
      // History stays active and is not overwritten by stale Triggers response
      expect(findByTestIdUnique(tree.root, "bot-history-tab")).toBeDefined();
      expect(tree.root.findAll((n) => n.props?.testID === "bot-triggers-tab")).toHaveLength(0);

      await act(async () => tree.unmount());
    } finally {
      reg.dispose();
    }
  });

  it("hides task_reconcile by default in Triggers tab, renders Idle 30d for zero runs, and avoids fabricating next-run timestamps", async () => {
    setPlatformOs("web");
    const trigTopo = buildShowcaseBotTopology("mac-studio-01", {
      mode: "triggers",
      includeHidden: false,
    });

    // Helper checks for next-run graceful degradation
    const refNowMs = Date.parse("2026-12-30T08:00:00.000Z");
    const schedTr = trigTopo.triggers.find((tr) => tr.triggerId === "morning-release-check")!;
    expect(resolveTriggerNextRunLabel(schedTr, refNowMs)).not.toBe("—");
    const eventTr = trigTopo.triggers.find((tr) => tr.triggerId === "pr-created-triage")!;
    expect(resolveTriggerNextRunLabel(eventTr, refNowMs)).toBe("—");
    const disabledTr = trigTopo.triggers.find((tr) => tr.triggerId === "weekly-changelog-digest")!;
    expect(resolveTriggerNextRunLabel(disabledTr, refNowMs)).toBe("—");
    expect(
      resolveTriggerNextRunLabel(
        {
          ...schedTr,
          schedule: "every 30m",
          lastRunAt: "2026-12-30T07:50:00.000Z",
        },
        refNowMs,
      ),
    ).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(
      resolveTriggerNextRunLabel(
        {
          ...schedTr,
          schedule: "every 30m",
          lastRunAt: null,
        },
        refNowMs,
      ),
    ).toBe("—");

    const reg = registerTeamCollabHost({
      hostId: "trig-host",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async (input) => ({
        ...buildShowcaseBotTopology("mac-studio-01", {
          mode: input?.mode ?? "triggers",
          includeHidden: input?.includeHidden,
        }),
        hostId: "trig-host",
      }),
    });

    try {
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "trig-host", label: "Trig Host" } as never}
            layout={{ compact: false, platform: "web", width: 1280, height: 820 } as never}
            params={{ hostId: "trig-host", tab: "triggers", actorMemberId: "alice" }}
          />,
        );
        await flush();
      });

      const tableText = collectTextContent(
        findByTestIdUnique(tree.root, "bot-triggers-table"),
      ).join(" ");
      expect(tableText).toContain("botGraph.triggersIdle30d");
      expect(tableText).not.toContain("(Conductor)");
      // task_reconcile hidden by default (unique nodeKey-based testID)
      expect(
        tree.root.findAll(
          (n) =>
            n.props?.testID === "bot-trigger-row-trig:schedule:release-conductor:task_reconcile",
        ),
      ).toHaveLength(0);

      // Toggle system checks on -> task_reconcile appears
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-triggers-reconcile-toggle").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      expect(
        findByTestIdUnique(
          tree.root,
          "bot-trigger-row-trig:schedule:release-conductor:task_reconcile",
        ),
      ).toBeDefined();

      await act(async () => tree.unmount());
    } finally {
      reg.dispose();
    }
  });

  it("renders History 30d log in descending time order with type filters and Archived workspaces grouped by repo without empty buckets", async () => {
    setPlatformOs("web");
    const histTopo = buildShowcaseBotTopology("mac-studio-01", {
      mode: "history_30d",
      includeHidden: false,
      includeHistory30d: true,
    });
    const fakeT = ((k: string) => k) as Parameters<typeof buildHistoryEventsFromTopology>[1];
    const events = buildHistoryEventsFromTopology(histTopo, fakeT);
    expect(events.length).toBeGreaterThan(2);
    for (let i = 1; i < events.length; i += 1) {
      expect(events[i - 1]!.timestampMs).toBeGreaterThanOrEqual(events[i]!.timestampMs);
    }

    const archTopo = buildShowcaseBotTopology("mac-studio-01", {
      mode: "archived",
      includeHidden: false,
      includeHistory30d: true,
    });
    const repoGroups = groupArchivedWorkspacesByRepo(archTopo.workspaceGroups);
    expect(repoGroups.map((g) => g.repoKey).sort()).toEqual(["auth-service", "storefront"]);
    expect(repoGroups.find((g) => g.repoKey === "release-ops")).toBeUndefined();

    const reg = registerTeamCollabHost({
      hostId: "hist-host",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async (input) => ({
        ...buildShowcaseBotTopology("mac-studio-01", {
          mode: input?.mode ?? "history_30d",
          includeHidden: input?.includeHidden,
          includeHistory30d: input?.includeHistory30d,
        }),
        hostId: "hist-host",
      }),
    });

    try {
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "hist-host", label: "Hist Host" } as never}
            layout={{ compact: false, platform: "web", width: 1280, height: 820 } as never}
            params={{ hostId: "hist-host", tab: "history", actorMemberId: "alice" }}
          />,
        );
        await flush();
      });

      const allCount = tree.root.findAll(
        (n) =>
          typeof n.props?.testID === "string" &&
          n.props.testID.startsWith("bot-history-event-row-"),
      ).length;
      expect(allCount).toBeGreaterThan(2);

      // Filter by trigger -> narrower count
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-history-filter-trigger").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      const triggerCount = tree.root.findAll(
        (n) =>
          typeof n.props?.testID === "string" &&
          n.props.testID.startsWith("bot-history-event-row-"),
      ).length;
      expect(triggerCount).toBeGreaterThan(0);
      expect(triggerCount).toBeLessThan(allCount);

      // Switch to Archived sub-tab -> non-empty repo accordions only, collapsible
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-history-subtab-archived").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      expect(findByTestIdUnique(tree.root, "bot-archived-repo-storefront")).toBeDefined();
      expect(findByTestIdUnique(tree.root, "bot-archived-repo-auth-service")).toBeDefined();
      expect(
        tree.root.findAll((n) => n.props?.testID === "bot-archived-repo-release-ops"),
      ).toHaveLength(0);

      // Collapse storefront repo accordion -> archived agent rows hidden
      expect(findByTestIdUnique(tree.root, "bot-archived-agent-ag-pay-arch-1")).toBeDefined();
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-archived-repo-toggle-storefront").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      expect(
        tree.root.findAll((n) => n.props?.testID === "bot-archived-agent-ag-pay-arch-1"),
      ).toHaveLength(0);

      await act(async () => tree.unmount());
    } finally {
      reg.dispose();
    }
  });

  it("navigates from truncated popover view-details actions and shows workspace displayLabel + topology truncation in Task Flow", async () => {
    setPlatformOs("web");
    const reg = registerTeamCollabHost({
      hostId: "jump-host",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async (input) => ({
        ...buildShowcaseBotTopology("mac-studio-01", {
          mode: input?.mode ?? "live",
          includeHidden: input?.includeHidden,
          includeHistory30d: input?.includeHistory30d,
        }),
        hostId: "jump-host",
        truncated: {
          tasks: true,
          dispatches: true,
          delegations: true,
          triggerRuns: true,
          taskEvents: true,
        },
      }),
      getBotTaskFlow: async () => buildShowcaseBotTaskFlow("mac-studio-01", "tsk_checkout_cutover"),
    });

    try {
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "jump-host", label: "Jump Host" } as never}
            layout={{ compact: false, platform: "web", width: 1280, height: 820 } as never}
            params={{ hostId: "jump-host", actorMemberId: "alice" }}
          />,
        );
        await flush();
      });

      const openPopoverAndJump = async (jumpTestId: string) => {
        const liveTab = tree.root.find(
          (n) =>
            typeof n.props?.accessibilityLabel === "string" &&
            n.props.accessibilityLabel.startsWith("botGraph.tabTopology"),
        );
        await act(async () => {
          (liveTab.props as { onPress: () => void }).onPress();
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-truncated-pill").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, jumpTestId).props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });
      };

      await openPopoverAndJump("bot-graph-truncated-jump-triggerRuns");
      expect(findByTestIdUnique(tree.root, "bot-triggers-tab")).toBeDefined();

      await openPopoverAndJump("bot-graph-truncated-jump-taskEvents");
      expect(findByTestIdUnique(tree.root, "bot-history-tab")).toBeDefined();

      await openPopoverAndJump("bot-graph-truncated-jump-delegations");
      expect(
        (
          findByTestIdUnique(tree.root, "bot-history-filter-delegation").props as {
            accessibilityState?: { selected?: boolean };
          }
        ).accessibilityState?.selected,
      ).toBe(true);

      await openPopoverAndJump("bot-graph-truncated-jump-dispatches");
      expect(
        (
          findByTestIdUnique(tree.root, "bot-history-filter-dispatch").props as {
            accessibilityState?: { selected?: boolean };
          }
        ).accessibilityState?.selected,
      ).toBe(true);

      await openPopoverAndJump("bot-graph-truncated-jump-tasks");
      expect(findByTestIdUnique(tree.root, "bot-flow-topology-truncated-hint")).toBeDefined();
      const wsLabels = tree.root.findAll(
        (n) =>
          typeof n.props?.testID === "string" &&
          n.props.testID.startsWith("bot-flow-workspace-label-"),
      );
      expect(wsLabels.length).toBeGreaterThan(0);
      expect(collectTextContent(wsLabels[0]!).join(" ")).toContain(
        "storefront / feat/v2.4-cutover",
      );

      await act(async () => tree.unmount());
    } finally {
      reg.dispose();
    }
  });

  it("handles PR3 review regressions: accurate history edge categorization + trigger dedupe, i18n trigger labels, cache epoch invalidation, actorMemberId reset, and 820px topbar clamping", async () => {
    setPlatformOs("web");
    const fakeT = ((k: string) => k) as Parameters<typeof buildHistoryEventsFromTopology>[1];
    const baseTopo = buildShowcaseBotTopology("mac-studio-01", {
      mode: "history_30d",
      includeHidden: false,
      includeHistory30d: true,
    });
    const recTrigger = {
      nodeKey: "trig:event:release-conductor:task_reconcile",
      kind: "event" as const,
      sourceKind: "task_reconcile" as const,
      triggerId: "task_reconcile",
      name: "task_reconcile",
      label: "Task Reconciliation (Conductor)",
      botId: "release-conductor",
      botName: "Conductor",
      schedule: "every 30m",
      enabled: true,
      status: "idle" as const,
      lastRunAt: "2026-12-30T07:00:00.000Z",
      lastRunStatus: "ok",
      runs: 5,
      recentRunCount: 5,
      activeTaskCount: 0,
    };
    expect(formatTriggerDisplayTitle(recTrigger, fakeT)).toBe("botGraph.triggerTaskReconcileKind");

    const customHistTopo = {
      ...baseTopo,
      triggers: [recTrigger],
      edges: [
        {
          edgeKey: "e_trig_thread",
          kind: "trigger_thread" as const,
          layer: "active" as const,
          fromNodeKey: recTrigger.nodeKey,
          toNodeKey: "bot:release-conductor",
          count: 1,
          severity: "normal" as const,
          rootTaskIds: [],
          items: [
            {
              kind: "event" as const,
              id: "run_rec_1",
              title: "Reconciled 1 task",
              status: "ok",
              rootTaskId: null,
              createdAt: "2026-12-30T07:00:00.000Z",
            },
          ],
        },
        {
          edgeKey: "e_agent_dispatch",
          kind: "agent_dispatch" as const,
          layer: "active" as const,
          fromNodeKey: "bot:release-conductor",
          toNodeKey: "agent:ag-pay-notes",
          count: 1,
          severity: "normal" as const,
          rootTaskIds: [],
          items: [
            {
              kind: "event" as const,
              id: "dsp_ev_1",
              title: "Dispatched smoke runner",
              status: "completed",
              rootTaskId: null,
              createdAt: "2026-12-30T06:50:00.000Z",
            },
          ],
        },
        {
          edgeKey: "e_task_ev",
          kind: "task_event" as const,
          layer: "active" as const,
          fromNodeKey: "bot:release-conductor",
          toNodeKey: "bot:qa-triage",
          count: 1,
          severity: "normal" as const,
          rootTaskIds: [],
          items: [
            {
              kind: "event" as const,
              id: "tev_1",
              title: "Task status moved to blocked",
              status: "blocked",
              rootTaskId: null,
              createdAt: "2026-12-30T06:40:00.000Z",
            },
          ],
        },
        {
          edgeKey: "e_del",
          kind: "delegation" as const,
          layer: "active" as const,
          fromNodeKey: "bot:release-conductor",
          toNodeKey: "bot:qa-triage",
          count: 1,
          severity: "normal" as const,
          rootTaskIds: [],
          items: [
            {
              kind: "delegation" as const,
              id: "del_ev_1",
              title: "Delegated verification",
              status: "completed",
              rootTaskId: null,
              createdAt: "2026-12-30T06:30:00.000Z",
            },
          ],
        },
      ],
    };

    const classified = buildHistoryEventsFromTopology(customHistTopo, fakeT);
    const trigRows = classified.filter((r) => r.category === "trigger");
    expect(trigRows).toHaveLength(1);
    expect(trigRows[0]?.targetLabel).toContain("botGraph.triggerTaskReconcileKind");
    expect(trigRows[0]?.targetLabel).not.toContain("task_reconcile");
    expect(classified.find((r) => r.title === "Dispatched smoke runner")?.category).toBe(
      "dispatch",
    );
    expect(classified.find((r) => r.title === "Task status moved to blocked")?.category).toBe(
      "status",
    );
    expect(classified.find((r) => r.title === "Delegated verification")?.category).toBe(
      "delegation",
    );

    // Cache epoch invalidation + actorMemberId reset + stale response never poisons cache
    const calls: Array<{ mode: string; actor: string | null | undefined }> = [];
    let resolveSlowTrig: ((val: ReturnType<typeof buildShowcaseBotTopology>) => void) | null = null;
    let holdNextTrig = false;
    let trigCounter = 0;

    const reg = registerTeamCollabHost({
      hostId: "r1-fix-host",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async (input) => {
        const mode = input?.mode ?? "full";
        calls.push({ mode, actor: input?.actorMemberId });
        const payload = {
          ...buildShowcaseBotTopology("mac-studio-01", {
            mode,
            includeHidden: input?.includeHidden,
            includeHistory30d: input?.includeHistory30d,
          }),
          hostId: "r1-fix-host",
          truncated: {
            tasks: true,
            dispatches: false,
            delegations: false,
            triggerRuns: false,
            taskEvents: false,
          },
        };
        if (mode === "triggers") {
          trigCounter += 1;
          const labeled = {
            ...payload,
            triggers: [
              {
                ...recTrigger,
                name: `trig-v${trigCounter}-${input?.actorMemberId ?? "none"}`,
              },
            ],
          };
          if (holdNextTrig) {
            holdNextTrig = false;
            return new Promise((resolve) => {
              resolveSlowTrig = resolve;
            });
          }
          return labeled;
        }
        return payload;
      },
    });

    try {
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "r1-fix-host", label: "R1 Host" } as never}
            layout={{ compact: false, platform: "web", width: 820, height: 820 } as never}
            params={{ hostId: "r1-fix-host", actorMemberId: "alice" }}
          />,
        );
        await flush();
      });

      // 820px medium viewport uses stacked narrow topBar (< 920) and clamps compact popover
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-graph-screen").props as {
            onLayout: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
          }
        ).onLayout({ nativeEvent: { layout: { width: 820, height: 820 } } });
        await flush();
      });
      const topBarStyle = StyleSheet.flatten(
        findByTestIdUnique(tree.root, "bot-graph-topbar").props.style as never,
      ) as { flexDirection?: string };
      expect(topBarStyle.flexDirection).toBe("column");
      await act(async () => {
        (
          findByTestIdUnique(tree.root, "bot-graph-truncated-pill").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      const compactPopStyle = StyleSheet.flatten(
        findByTestIdUnique(tree.root, "bot-graph-truncated-popover").props.style as never,
      ) as { maxWidth?: number };
      expect(compactPopStyle.maxWidth).toBe(320);

      // Go to Triggers (caches trig-v1-alice)
      const clickTab = async (a11yLabel: string) => {
        const btn = tree.root.find(
          (n) =>
            typeof n.props?.accessibilityLabel === "string" &&
            n.props.accessibilityLabel.startsWith(a11yLabel),
        );
        await act(async () => {
          (btn.props as { onPress: () => void }).onPress();
          await flush();
        });
      };
      await clickTab("botGraph.tabTriggers");
      const callsAfterFirstTrig = calls.length;

      // Refresh clears ALL cached tabs (not just active Triggers tab)
      const refreshBtn = tree.root.find(
        (n) =>
          (n.props as { accessibilityLabel?: string }).accessibilityLabel ===
          "botGraph.refreshAction",
      );
      holdNextTrig = true;
      await act(async () => {
        (refreshBtn.props as { onPress: () => void }).onPress();
        await flush();
      });
      // Switch to Live -> must re-fetch live because global cache cleared
      await clickTab("botGraph.tabTopology");
      expect(calls.filter((c) => c.mode === "live").length).toBeGreaterThanOrEqual(2);

      // Late stale triggers response resolves after refresh -> must NOT overwrite fresh cache
      await act(async () => {
        resolveSlowTrig?.({
          ...baseTopo,
          hostId: "r1-fix-host",
          triggers: [{ ...recTrigger, name: "STALE-POISON" }],
        });
        await flush();
      });
      await clickTab("botGraph.tabTriggers");
      expect(
        collectTextContent(findByTestIdUnique(tree.root, "bot-triggers-tab")).join(" "),
      ).not.toContain("STALE-POISON");
      expect(calls.length).toBeGreaterThan(callsAfterFirstTrig);

      // Switching actorMemberId while on Triggers clears stale data and re-fetches for bob
      await act(async () => {
        tree.update(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "r1-fix-host", label: "R1 Host" } as never}
            layout={{ compact: false, platform: "web", width: 820, height: 820 } as never}
            params={{ hostId: "r1-fix-host", actorMemberId: "bob" }}
          />,
        );
        await flush();
      });
      expect(calls.some((c) => c.mode === "triggers" && c.actor === "bob")).toBe(true);

      await act(async () => tree.unmount());
    } finally {
      reg.dispose();
    }
  });

  it("shows connecting during cold-start hostId: null registration and recovers on setHostId", async () => {
    const getBotTopology = vi.fn(async () => ({
      ...buildShowcaseBotTopology("mac-studio-01", { mode: "live" }),
      hostId: "srv_xZ0OKidiIshH",
    }));
    const reg = registerTeamCollabHost({
      hostId: null,
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology,
    });

    try {
      hostsOverrideBox.current = [{ serverId: "srv_xZ0OKidiIshH", label: "m4", status: "online" }];
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "srv_xZ0OKidiIshH", label: "m4" } as never}
            layout={{ compact: false, platform: "web", width: 1200, height: 820 } as never}
            params={{ hostId: "srv_xZ0OKidiIshH", actorMemberId: "alice" }}
          />,
        );
        await flush();
      });

      expect(findByTestIdUnique(tree.root, "bot-graph-screen-host-connecting")).toBeTruthy();
      expect(findAllByTestIdUnique(tree.root, "bot-graph-screen-host-offline")).toHaveLength(0);
      expect(getBotTopology).not.toHaveBeenCalled();

      // Explicit unreachable statuses must still show offline even while a hostId: null registration exists.
      for (const unreachableStatus of ["offline", "error"] as const) {
        hostsOverrideBox.current = [
          { serverId: "srv_xZ0OKidiIshH", label: "m4", status: unreachableStatus },
        ];
        await act(async () => {
          tree.update(
            <BotGraphScreen
              theme={TEST_THEME}
              host={{ id: "srv_xZ0OKidiIshH", label: "m4" } as never}
              layout={{ compact: false, platform: "web", width: 1200, height: 820 } as never}
              params={{ hostId: "srv_xZ0OKidiIshH", actorMemberId: "alice" }}
            />,
          );
          await flush();
        });
        expect(findAllByTestIdUnique(tree.root, "bot-graph-screen-host-connecting")).toHaveLength(
          0,
        );
        expect(findByTestIdUnique(tree.root, "bot-graph-screen-host-offline")).toBeTruthy();
      }

      // Recover once hostId is registered asynchronously.
      hostsOverrideBox.current = [{ serverId: "srv_xZ0OKidiIshH", label: "m4", status: "online" }];
      await act(async () => {
        reg.setHostId("srv_xZ0OKidiIshH");
        await flush();
      });
      expect(findAllByTestIdUnique(tree.root, "bot-graph-screen-host-connecting")).toHaveLength(0);
      expect(findAllByTestIdUnique(tree.root, "bot-graph-screen-host-offline")).toHaveLength(0);
      expect(getBotTopology).toHaveBeenCalled();
      expect(findByTestIdUnique(tree.root, "bot-live-graph-panel")).toBeTruthy();

      await act(async () => tree.unmount());
    } finally {
      reg.dispose();
    }

    // Online host with NO pending hostId: null registration and NO matching entry renders offline.
    hostsOverrideBox.current = [{ serverId: "remote-b", label: "Remote B", status: "online" }];
    let offlineTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      offlineTree = TestRenderer.create(
        <BotGraphScreen
          theme={TEST_THEME}
          host={{ id: "remote-b", label: "Remote B" } as never}
          layout={{ compact: false, platform: "web", width: 1200, height: 820 } as never}
          params={{ hostId: "remote-b", actorMemberId: "alice" }}
        />,
      );
      await flush();
    });
    expect(
      findAllByTestIdUnique(offlineTree.root, "bot-graph-screen-host-connecting"),
    ).toHaveLength(0);
    expect(findByTestIdUnique(offlineTree.root, "bot-graph-screen-host-offline")).toBeTruthy();
    await act(async () => offlineTree.unmount());
  });
});
