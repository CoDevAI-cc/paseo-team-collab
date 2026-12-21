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

import { BotGraphDetailDrawer } from "../client/bot-graph-detail-drawer.js";
import { BotGraphScreen } from "../client/bot-graph-screen.js";
import { BotTaskFlowView } from "../client/bot-task-flow-view.js";
import { BotTopologyView } from "../client/bot-topology-view.js";
import { registerTeamCollabHost, resetTeamCollabHostRegistry } from "../client/host-registry.js";
import * as messagesModule from "../client/messages.js";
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
    vi.restoreAllMocks();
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

    const topologyCanvas = findByTestIdUnique(tree.root, "bot-topology-canvas");
    expect(topologyCanvas).toBeDefined();
    expect(tree.root.findAll((n) => n.type === "svg").length).toBeGreaterThanOrEqual(1);
    const topoText = collectTextContent(topologyCanvas).join(" ");
    expect(topoText).not.toContain("waiting_permission");
    expect(topoText).not.toContain("in_progress");
    expect(topoText).not.toContain("needs_input");
    expect(topoText).toContain("botGraph.runtimeStatusWaitingPermission");
    expect(topoText).toContain("botGraph.runtimeStatusRunning");
    expect(topoText).toContain("botGraph.runtimeStatusIdle");

    // +3 archived badge exists & clicking opens archived agents in detail drawer
    const archivedBtn = findByTestIdUnique(tree.root, "graph-archived-ws:ws-apple-pay");
    expect(collectTextContent(archivedBtn).join(" ")).toContain("botGraph.archivedCountBadge");
    await act(async () => {
      (archivedBtn.props as { onPress: () => void }).onPress();
      await flush();
    });
    const drawer = findByTestIdUnique(tree.root, "bot-graph-detail-drawer");
    expect(collectTextContent(drawer).join(" ")).toContain("Pay Canary Run #417");

    // 30d History toggle defaults to hidden; toggling on shows history_30d edge & persists preference
    const histEdgeBefore = tree.root.findAll(
      (n) => n.props?.testID === "graph-edge-bot_bot_history_30d:qa-triage->release-conductor",
    );
    expect(histEdgeBefore).toHaveLength(0);

    const histToggle = findByTestIdUnique(tree.root, "bot-graph-history-toggle");
    await act(async () => {
      (histToggle.props as { onPress: () => void }).onPress();
      await flush();
    });
    expect(getSidebarPreferences().botGraphShowHistory30d).toBe(true);
    const histEdgeShown = tree.root.findAll(
      (n) => n.props?.testID === "graph-edge-bot_bot_history_30d:qa-triage->release-conductor",
    );
    expect(histEdgeShown.length).toBeGreaterThan(0);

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
    const permDrawerText = collectTextContent(drawerWithPerm).join(" ");
    expect(permDrawerText).toContain("Run Safari Pay smoke");
    expect(permDrawerText).not.toContain("waiting_permission");
    expect(permDrawerText).not.toContain("ag-pay-verify");

    // Click workspace node -> drawer localizes active/archived agent runtime status
    const wsBtn = findByTestIdUnique(tree.root, "graph-node-ws:ws-apple-pay");
    await act(async () => {
      (wsBtn.props as { onPress: () => void }).onPress();
      await flush();
    });
    const wsDrawerText = collectTextContent(
      findByTestIdUnique(tree.root, "bot-graph-detail-drawer"),
    ).join(" ");
    expect(wsDrawerText).not.toContain("waiting_permission");
    expect(wsDrawerText).not.toContain("in_progress");

    // Click edge -> drawer localizes edge item kind and status
    const activeEdgeBtn = findByTestIdUnique(
      tree.root,
      "graph-edge-bot_bot_active:release-conductor->qa-triage",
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

    // Click qa-triage bot -> drawer localizes bot status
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

    const topoAfterLocate = findByTestIdUnique(tree.root, "bot-topology-canvas");
    expect(topoAfterLocate).toBeDefined();
    expect(findByTestIdUnique(tree.root, "bot-topology-clear-focus-btn")).toBeDefined();
    const screenTextAfterLocate = collectTextContent(
      findByTestIdUnique(tree.root, "bot-graph-screen"),
    ).join(" ");
    expect(focusBannerCalls.at(-1)).toEqual({
      target: "Verify v2.4 Apple Pay checkout cutover & smoke suite",
    });
    expect(screenTextAfterLocate).not.toContain("tsk_checkout_cutover");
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

    // 2. Switch to Topology, select agent with pending permission, approve -> drawer immediately clears stale permission
    const topoTab = tree.root.find(
      (n) =>
        (n.props as { accessibilityLabel?: string }).accessibilityLabel === "botGraph.tabTopology",
    );
    await act(async () => {
      (topoTab.props as { onPress: () => void }).onPress();
      await flush();
    });
    const permAgentBtn = findByTestIdUnique(tree.root, "graph-node-agent:ag-pay-verify");
    await act(async () => {
      (permAgentBtn.props as { onPress: () => void }).onPress();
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
    expect(aliceText).toContain("botGraph.memberNeedsReplyCount");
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
    expect(drawerText).toContain("botGraph.memberNeedsReplyCount");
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
      bots: topo.bots.map((b) =>
        b.botId !== "release-conductor"
          ? b
          : {
              ...baseBot,
              activeThreadCount: 7,
              needsReplyThreadCount: 1,
              threadSummaries: [
                ...baseBot.threadSummaries.slice(0, 3),
                mkExtra("thr-cond-4", "Canary Metrics Check", 4),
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
    const host = { id: "mac-studio-01", label: "mac-studio-01" } as never;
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

    await act(async () => {
      screenTree = TestRenderer.create(
        <BotGraphScreen
          theme={TEST_THEME}
          host={host}
          layout={layout}
          params={{ hostId: "mac-studio-01", tab: "topology", actorMemberId: "alice" }}
        />,
      );
      await flush();
    });
    const screenRoot = findByTestIdUnique(screenTree.root, "bot-graph-screen");
    await act(async () => {
      (
        screenRoot.props as {
          onLayout: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
        }
      ).onLayout({ nativeEvent: { layout: { width: 1280, height: 820 } } });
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
});
