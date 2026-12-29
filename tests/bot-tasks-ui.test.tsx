import React, { act } from "react";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import { Pressable, StyleSheet } from "react-native";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as previewHost from "../preview/host.js";

const toastMocks = vi.hoisted(() => ({
  show: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

type PreviewHostModule = typeof import("../preview/host.js");
const hostModuleBox = vi.hoisted(() => ({ current: null as PreviewHostModule | null }));
hostModuleBox.current = previewHost;

const hostsOverrideBox = vi.hoisted(() => ({
  current: null as ReadonlyArray<{ serverId: string; label: string }> | null,
}));

vi.mock("@getpaseo/plugin/client", async () => {
  const utils = await import("./helpers/rnw-test-utils.js");
  return utils.createBotUiClientMock({ hostModuleBox, hostsOverrideBox });
});

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  const utils = await import("./helpers/rnw-test-utils.js");
  return utils.createBotUiComponentsMock(ReactMod, RnMod, toastMocks);
});

import { BotInboxSheet } from "../client/bot-inbox-sheet.js";
import {
  BotTaskEditorModal,
  extractCriterionTextList,
  mapCriterionLinesPreservingState,
} from "../client/bot-task-editor-modal.js";
import { BotTaskTimelineCard } from "../client/bot-task-timeline-card.js";
import { BotTasksPanel, resolvePreferredThreadForTask } from "../client/bot-tasks-panel.js";
import { BotWorkbenchScreen, MAX_TOPBAR_BOT_ACTIONS } from "../client/bot-workbench-screen.js";
import {
  consumePendingFocusBotTask,
  notifyBotTasksChanged,
  registerTeamCollabHost,
  requestFocusBotTask,
  resetTeamCollabHostRegistry,
  type RegisterTeamCollabHostInput,
} from "../client/host-registry.js";
import {
  resetSidebarPreferencesForTests,
  updateBotWorkbenchInspectorTab,
  updateSidebarPreferences,
} from "../client/web.js";
import {
  TEAM_COLLAB_BOT_TASK_TIMELINE_KIND,
  TEAM_COLLAB_BOT_TASK_TIMELINE_VERSION,
  filterBotTasksForThread,
  type BotTaskRecord,
} from "../shared/contracts.js";
import {
  capturePlatformAndWindow,
  collectNativeViolations,
  findAllByTestIdUnique,
  restorePlatformAndWindow,
  SAMPLE_BOT_SUMMARY,
  setPlatformOs,
  TEST_BOT_THEME as TEST_THEME,
} from "./helpers/rnw-test-utils.js";

const PLATFORM_WINDOW_SNAPSHOT = capturePlatformAndWindow();

function makeTask(overrides: Partial<BotTaskRecord> = {}): BotTaskRecord {
  const taskId = overrides.taskId ?? "tsk_1";
  return {
    taskId,
    rootTaskId: overrides.rootTaskId ?? taskId,
    parentTaskId: null,
    title: "Verify Checkout Release",
    summary: "Run smoke checks and post PR status",
    status: "pending",
    priority: "normal",
    ownerBotId: SAMPLE_BOT_SUMMARY.bot.id,
    ownerBotName: SAMPLE_BOT_SUMMARY.bot.name,
    requesterKind: "member",
    requesterId: "jerry",
    sourceThreadId: "thr_1",
    sourceAgentId: "ag_bot_1",
    sourceScheduleId: null,
    sourceTriggerRunId: null,
    openspecRef: null,
    blockedReason: null,
    acceptanceCriteria: [],
    autoCreated: false,
    autoCreateSource: null,
    startedAt: null,
    completedAt: null,
    createdAt: "2026-12-18T08:00:00.000Z",
    updatedAt: "2026-12-18T09:00:00.000Z",
    dependsOn: [],
    unmetDependencies: [],
    links: [],
    deliverables: [],
    executionSummary: {
      activeCount: 0,
      terminalCount: 0,
      failedCount: 0,
      lastTerminalAt: null,
      links: [],
    },
    driftState: "none",
    driftReason: null,
    ...overrides,
  };
}

function collectText(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === "string" ? child : collectText(child)))
    .join(" ");
}

function makeBaseHostInput(
  overrides: Partial<RegisterTeamCollabHostInput> = {},
): RegisterTeamCollabHostInput {
  return {
    hostId: "m4",
    assignWorkspace: async (workspaceId) => ({
      workspaceId,
      owner: null,
      gitConfigured: true,
      isWorktree: true,
    }),
    fetchSnapshot: async () => {
      throw new Error("unused");
    },
    openUsageScreen: () => {},
    openSettingsScreen: () => {},
    ...overrides,
  };
}

async function flushUi(rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe("Team Bots Phase 2 UI: TimelineCard, TasksPanel, TaskEditorModal, Workbench, Inbox", () => {
  afterEach(() => {
    vi.useRealTimers();
    hostsOverrideBox.current = null;
    restorePlatformAndWindow(PLATFORM_WINDOW_SNAPSHOT);
    resetTeamCollabHostRegistry();
    previewHost.resetPreviewHostState();
    resetSidebarPreferencesForTests();
    vi.restoreAllMocks();
    toastMocks.show.mockClear();
    toastMocks.error.mockClear();
  });

  it("renders BotTaskTimelineCard compactly without nested Pressables, expands detail, and triggers locate", async () => {
    setPlatformOs("ios");
    const locateCalls: Array<{ botId: string; taskId: string }> = [];

    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <BotTaskTimelineCard
          theme={TEST_THEME}
          layout={{ compact: false, platform: "ios", width: 800, height: 600 } as never}
          host={{ id: "m4", label: "m4" } as never}
          agentId="ag_bot_1"
          timestamp={new Date()}
          hostId="m4"
          onLocateTask={(botId, taskId) => {
            locateCalls.push({ botId, taskId });
          }}
          item={{
            type: "plugin",
            kind: TEAM_COLLAB_BOT_TASK_TIMELINE_KIND,
            version: TEAM_COLLAB_BOT_TASK_TIMELINE_VERSION,
            data: {
              taskId: "tsk_card_1",
              rootTaskId: "tsk_card_1",
              botId: "conductor-1",
              title: "Deploy checkout patch",
              action: "status_changed",
              status: "blocked",
              previousStatus: "in_progress",
              priority: "high",
              autoCreated: true,
              summarySnippet: "Blocked waiting for migration review",
              blockedReason: "DB lock active",
              deliverablesPreview: [
                {
                  kind: "pr",
                  label: "PR #55",
                  ref: "https://git.acme.example/acme/checkout/pull/55",
                },
              ],
              eventAt: "2026-12-18T10:15:00.000Z",
            },
          }}
        />,
      );
    });

    // Zero nested <Pressable> inside Pressable
    const pressables = renderer!.root.findAll((n) => n.type === Pressable);
    expect(pressables.length).toBe(2);
    for (const p of pressables) {
      const innerPressables = p.findAll((n) => n !== p && n.type === Pressable);
      expect(innerPressables).toHaveLength(0);
    }
    expect(collectNativeViolations(renderer!.root)).toEqual([]);

    // Collapsed by default: detail view not mounted and raw task ID hidden
    expect(
      renderer!.root.findAll((n) => n.props?.testID === "bot-task-timeline-detail-tsk_card_1"),
    ).toHaveLength(0);
    expect(collectText(renderer!.root)).not.toContain("tsk_card_1");

    // Click toggle Pressable -> reveals details WITHOUT exposing raw taskId
    await act(async () => {
      pressables[0]!.props.onPress();
    });
    const detail = renderer!.root.find(
      (n) => n.props?.testID === "bot-task-timeline-detail-tsk_card_1",
    );
    expect(collectText(detail)).not.toContain("tsk_card_1");
    expect(collectText(detail)).toContain("bots.tasksBlockedLabel");
    expect(collectText(detail)).toContain("pull/55");

    // Click locate Pressable -> calls onLocateTask
    await act(async () => {
      pressables[1]!.props.onPress();
    });
    expect(locateCalls).toEqual([{ botId: "conductor-1", taskId: "tsk_card_1" }]);
  });

  it("handles BotTasksPanel filters, search debounce, drift quick actions, two-step dependency confirm, read-only hiding, and loadSeq race protection", async () => {
    setPlatformOs("ios");
    const listCalls: Array<Record<string, unknown>> = [];
    const updateCalls: Array<Record<string, unknown>> = [];
    const dispatchCalls: Array<Record<string, unknown>> = [];
    const switchedThreads: string[] = [];

    const driftTask = makeTask({
      taskId: "tsk_drift",
      title: "Fix Staging Smoke",
      status: "in_progress",
      driftState: "needs_review",
      driftReason: "execution_failed_or_closed",
      sourceThreadId: "thr_drift",
    });
    const depBlockedTask = makeTask({
      taskId: "tsk_deps",
      title: "Deploy Production",
      status: "pending",
      unmetDependencies: [
        {
          taskId: "tsk_drift",
          title: "Fix Staging Smoke",
          status: "in_progress",
          ownerBotId: "conductor-1",
        },
      ],
    });

    // Controlled deferred for first call to test loadSeqRef race protection
    let resolveSlowFirst!: (val: {
      hostId: string;
      tasks: BotTaskRecord[];
      counts: {
        total: number;
        active: number;
        pending: number;
        inProgress: number;
        waiting: number;
        blocked: number;
        done: number;
        cancelled: number;
        driftAlert: number;
        pendingConfirm: number;
        waitingPermission: number;
      };
      nextCursor: null;
    }) => void;
    let callSeq = 0;

    const reg = registerTeamCollabHost(
      makeBaseHostInput({
        listBotTasks: async (input) => {
          callSeq += 1;
          listCalls.push((input ?? {}) as Record<string, unknown>);
          if (callSeq === 1) {
            return await new Promise((resolve) => {
              resolveSlowFirst = resolve;
            });
          }
          if (
            input?.onlyDriftAlert ||
            (input?.driftStates?.length ?? 0) > 0 ||
            input?.includeWaitingPermission
          ) {
            return {
              hostId: "m4",
              tasks: [driftTask],
              counts: {
                total: 2,
                active: 2,
                pending: 1,
                inProgress: 1,
                waiting: 0,
                blocked: 0,
                done: 0,
                cancelled: 0,
                driftAlert: 1,
                pendingConfirm: 0,
                waitingPermission: 0,
              },
              nextCursor: null,
            };
          }
          return {
            hostId: "m4",
            tasks: [driftTask, depBlockedTask],
            counts: {
              total: 2,
              active: 2,
              pending: 1,
              inProgress: 1,
              waiting: 0,
              blocked: 0,
              done: 0,
              cancelled: 0,
              driftAlert: 1,
              pendingConfirm: 0,
              waitingPermission: 0,
            },
            nextCursor: null,
          };
        },
        updateBotTask: async (input) => {
          updateCalls.push(input as unknown as Record<string, unknown>);
          return { ok: true, task: { ...driftTask, status: input.status ?? driftTask.status } };
        },
        dispatchBotTask: async (input) => {
          dispatchCalls.push(input as unknown as Record<string, unknown>);
          return {
            ok: true,
            task: { ...depBlockedTask, status: "in_progress" },
            threadId: "thr_exec",
            agentId: "ag_bot_1",
          };
        },
      }),
    );

    let panelRenderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      panelRenderer = TestRenderer.create(
        <BotTasksPanel
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          canEdit
          onSwitchToThread={(tid) => switchedThreads.push(tid)}
        />,
      );
    });

    // Switch filter immediately BEFORE slow call #1 settles
    expect(
      panelRenderer!.root.findAll((n) => n.props?.testID === "bot-tasks-filter-blocked_waiting"),
    ).toHaveLength(0);
    const driftFilterBtn = panelRenderer!.root.find(
      (n) => n.props?.testID === "bot-tasks-filter-drift",
    );
    await act(async () => {
      driftFilterBtn.props.onPress();
    });
    await flushUi();
    expect(
      panelRenderer!.root.findAll((n) => n.props?.testID === "bot-task-item-tsk_drift"),
    ).toHaveLength(1);
    expect(
      panelRenderer!.root.findAll((n) => n.props?.testID === "bot-task-item-tsk_deps"),
    ).toHaveLength(0);

    // Resolve slow first response (contains BOTH tasks); stale response MUST be ignored!
    await act(async () => {
      resolveSlowFirst({
        hostId: "m4",
        tasks: [driftTask, depBlockedTask],
        counts: {
          total: 2,
          active: 2,
          pending: 1,
          inProgress: 1,
          waiting: 0,
          blocked: 0,
          done: 0,
          cancelled: 0,
          driftAlert: 1,
          pendingConfirm: 0,
          waitingPermission: 0,
        },
        nextCursor: null,
      });
    });
    await flushUi();
    expect(
      panelRenderer!.root.findAll((n) => n.props?.testID === "bot-task-item-tsk_deps"),
    ).toHaveLength(0);

    // Raw task IDs hidden and search box hidden when <= 5 tasks
    expect(collectText(panelRenderer!.root)).not.toContain("tsk_drift");
    expect(
      panelRenderer!.root.findAll((n) => n.props?.testID === "bot-tasks-search-input"),
    ).toHaveLength(0);

    // Drift card exposes ONLY Mark Done + View Thread + more menu trigger (no blocked/dispatch outside menu)
    expect(
      panelRenderer!.root.findAll((n) => n.props?.testID === "bot-task-drift-blocked-tsk_drift"),
    ).toHaveLength(0);
    expect(
      panelRenderer!.root.findAll((n) => n.props?.testID === "bot-task-dispatch-btn-tsk_drift"),
    ).toHaveLength(0);
    expect(findAllByTestIdUnique(panelRenderer!.root, "bot-task-more-btn-tsk_drift")).toHaveLength(
      1,
    );

    // Test drift quick actions: Mark Done + Open Thread
    const openThreadBtn = panelRenderer!.root.find(
      (n) => n.props?.testID === "bot-task-open-thread-tsk_drift",
    );
    await act(async () => {
      openThreadBtn.props.onPress();
    });
    expect(switchedThreads).toEqual(["thr_drift"]);

    const markDoneBtn = panelRenderer!.root.find(
      (n) => n.props?.testID === "bot-task-drift-done-tsk_drift",
    );
    await act(async () => {
      await markDoneBtn.props.onPress();
    });
    await flushUi();
    expect(updateCalls[0]).toEqual(
      expect.objectContaining({
        taskId: "tsk_drift",
        status: "done",
      }),
    );

    // Switch back to active filter and verify no raw IDs, <= 5 hides search, and inline more menu is mutually exclusive
    const activeFilterBtn = panelRenderer!.root.find(
      (n) => n.props?.testID === "bot-tasks-filter-active",
    );
    await act(async () => {
      activeFilterBtn.props.onPress();
    });
    await flushUi();
    expect(collectText(panelRenderer!.root)).not.toContain("tsk_drift");
    expect(collectText(panelRenderer!.root)).not.toContain("tsk_deps");
    expect(
      panelRenderer!.root.findAll((n) => n.props?.testID === "bot-tasks-search-input"),
    ).toHaveLength(0);

    // Open inline more menu on tsk_deps
    await act(async () => {
      panelRenderer!.root
        .find((n) => n.props?.testID === "bot-task-more-btn-tsk_deps")
        .props.onPress();
    });
    expect(findAllByTestIdUnique(panelRenderer!.root, "bot-task-more-menu-tsk_deps")).toHaveLength(
      1,
    );
    expect(findAllByTestIdUnique(panelRenderer!.root, "bot-task-edit-btn-tsk_deps")).toHaveLength(
      1,
    );
    expect(findAllByTestIdUnique(panelRenderer!.root, "bot-task-flow-btn-tsk_deps")).toHaveLength(
      1,
    );
    expect(
      findAllByTestIdUnique(panelRenderer!.root, "bot-task-menu-done-btn-tsk_deps"),
    ).toHaveLength(1);
    expect(
      findAllByTestIdUnique(panelRenderer!.root, "bot-task-menu-blocked-btn-tsk_deps"),
    ).toHaveLength(1);
    expect(findAllByTestIdUnique(panelRenderer!.root, "bot-task-cancel-btn-tsk_deps")).toHaveLength(
      1,
    );

    // Zero nested <Pressable> even when inline menu is open
    for (const p of panelRenderer!.root.findAll((n) => n.type === Pressable)) {
      expect(p.findAll((n) => n !== p && n.type === Pressable)).toHaveLength(0);
    }

    // Opening more menu on tsk_drift closes tsk_deps menu (single-card mutual exclusion)
    await act(async () => {
      panelRenderer!.root
        .find((n) => n.props?.testID === "bot-task-more-btn-tsk_drift")
        .props.onPress();
    });
    expect(
      panelRenderer!.root.findAll((n) => n.props?.testID === "bot-task-more-menu-tsk_deps"),
    ).toHaveLength(0);
    expect(findAllByTestIdUnique(panelRenderer!.root, "bot-task-more-menu-tsk_drift")).toHaveLength(
      1,
    );
    await act(async () => {
      panelRenderer!.root
        .find((n) => n.props?.testID === "bot-task-more-btn-tsk_drift")
        .props.onPress();
    });

    // Test Dispatch two-step force confirm on unmet dependencies
    const dispatchBtn = panelRenderer!.root.find(
      (n) => n.props?.testID === "bot-task-dispatch-btn-tsk_deps",
    );
    await act(async () => {
      dispatchBtn.props.onPress();
    });
    // Inline confirm banner shown; dispatch NOT sent yet
    expect(dispatchCalls).toHaveLength(0);
    const forceYesBtn = panelRenderer!.root.find(
      (n) => n.props?.testID === "bot-task-force-confirm-yes-tsk_deps",
    );
    await act(async () => {
      await forceYesBtn.props.onPress();
    });
    await flushUi();
    expect(dispatchCalls[0]).toEqual(
      expect.objectContaining({
        taskId: "tsk_deps",
        ignoreDependencies: true,
      }),
    );
    expect(switchedThreads).toContain("thr_exec");

    // Read-only view omits ALL mutation controls (including inside more menu) while keeping View Task Flow
    await act(async () => {
      panelRenderer!.update(
        <BotTasksPanel
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId={null}
          canEdit={false}
        />,
      );
    });
    await flushUi();
    expect(
      panelRenderer!.root.findAll((n) => n.props?.testID === "bot-tasks-new-btn"),
    ).toHaveLength(0);
    expect(
      panelRenderer!.root.findAll((n) => n.props?.testID === "bot-task-dispatch-btn-tsk_deps"),
    ).toHaveLength(0);
    expect(
      panelRenderer!.root.findAll((n) => n.props?.testID === "bot-task-drift-done-tsk_drift"),
    ).toHaveLength(0);
    await act(async () => {
      panelRenderer!.root
        .find((n) => n.props?.testID === "bot-task-more-btn-tsk_deps")
        .props.onPress();
    });
    expect(
      panelRenderer!.root.findAll((n) => n.props?.testID === "bot-task-edit-btn-tsk_deps"),
    ).toHaveLength(0);
    expect(
      panelRenderer!.root.findAll((n) => n.props?.testID === "bot-task-menu-done-btn-tsk_deps"),
    ).toHaveLength(0);
    expect(
      panelRenderer!.root.findAll((n) => n.props?.testID === "bot-task-menu-blocked-btn-tsk_deps"),
    ).toHaveLength(0);
    expect(
      panelRenderer!.root.findAll((n) => n.props?.testID === "bot-task-cancel-btn-tsk_deps"),
    ).toHaveLength(0);
    expect(findAllByTestIdUnique(panelRenderer!.root, "bot-task-flow-btn-tsk_deps")).toHaveLength(
      1,
    );
    void listCalls;
  });

  it("shows search box only when > 5 tasks or searching, handles friendly empty onboarding, and selects status-specific primary actions", async () => {
    setPlatformOs("ios");
    const listCalls: Array<Record<string, unknown>> = [];
    const sixTasks: BotTaskRecord[] = Array.from({ length: 6 }, (_, i) =>
      makeTask({
        taskId: `tsk_many_${i + 1}`,
        title: `Release Task ${i + 1}`,
        status: i === 0 ? "in_progress" : "pending",
        sourceThreadId: i === 0 ? "thr_1" : null,
      }),
    );

    const modeBox = { kind: "six" as "six" | "empty" | "statuses" };
    const statusTasks: BotTaskRecord[] = [
      makeTask({
        taskId: "tsk_ip_thread",
        title: "In Progress With Thread",
        status: "in_progress",
        sourceThreadId: "thr_ip",
        blockedReason: "Should stay hidden while in_progress",
      }),
      makeTask({
        taskId: "tsk_ip_no_thread",
        title: "In Progress Without Thread",
        status: "in_progress",
        sourceThreadId: null,
      }),
      makeTask({
        taskId: "tsk_blocked_visible",
        title: "Blocked Task",
        status: "blocked",
        sourceThreadId: null,
        blockedReason: "Waiting for DBA review",
      }),
      makeTask({
        taskId: "tsk_done_closed",
        title: "Finished Task",
        status: "done",
        sourceThreadId: "thr_done",
      }),
    ];

    const reg = registerTeamCollabHost(
      makeBaseHostInput({
        listBotTasks: async (input) => {
          listCalls.push((input ?? {}) as Record<string, unknown>);
          if (modeBox.kind === "empty") {
            return {
              hostId: "m4",
              tasks: [],
              counts: {
                total: 0,
                active: 0,
                pending: 0,
                inProgress: 0,
                waiting: 0,
                blocked: 0,
                done: 0,
                cancelled: 0,
                driftAlert: 0,
                pendingConfirm: 0,
                waitingPermission: 0,
              },
              nextCursor: null,
            };
          }
          if (modeBox.kind === "statuses") {
            return {
              hostId: "m4",
              tasks: statusTasks,
              counts: {
                total: 4,
                active: 3,
                pending: 0,
                inProgress: 2,
                waiting: 0,
                blocked: 1,
                done: 1,
                cancelled: 0,
                driftAlert: 0,
                pendingConfirm: 0,
                waitingPermission: 0,
              },
              nextCursor: null,
            };
          }
          const q = typeof input?.search === "string" ? input.search.trim() : "";
          const filtered = q ? sixTasks.filter((t) => t.title.includes(q)) : sixTasks;
          return {
            hostId: "m4",
            tasks: filtered,
            counts: {
              total: 6,
              active: 6,
              pending: 5,
              inProgress: 1,
              waiting: 0,
              blocked: 0,
              done: 0,
              cancelled: 0,
              driftAlert: 0,
              pendingConfirm: 0,
              waitingPermission: 0,
            },
            nextCursor: null,
          };
        },
        updateBotTask: async (input) => ({
          ok: true,
          task: makeTask({ taskId: input.taskId, status: input.status ?? "done" }),
        }),
        createBotTask: async (input) => ({
          ok: true,
          task: makeTask({ taskId: "tsk_created_empty", title: input.title }),
        }),
      }),
    );

    const switchedThreads: string[] = [];
    let panelRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      panelRenderer = TestRenderer.create(
        <BotTasksPanel
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          canEdit
          onSwitchToThread={(tid) => switchedThreads.push(tid)}
        />,
      );
    });
    await flushUi();

    // 1. > 5 tasks shows search input and keeps it visible when search narrows results to 1
    expect(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-search-input")).toHaveLength(1);
    vi.useFakeTimers();
    await act(async () => {
      panelRenderer.root
        .find((n) => n.props?.testID === "bot-tasks-search-input")
        .props.onChangeText("Task 2");
    });
    await act(async () => {
      vi.advanceTimersByTime(220);
    });
    await flushUi();
    vi.useRealTimers();
    expect(listCalls.some((c) => c.search === "Task 2")).toBe(true);
    expect(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-search-input")).toHaveLength(1);
    await act(async () => {
      panelRenderer.unmount();
    });

    // 2. Empty active state renders onboarding copy + Add a To-Do + Graph button
    modeBox.kind = "empty";
    await act(async () => {
      panelRenderer = TestRenderer.create(
        <BotTasksPanel
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          canEdit
        />,
      );
    });
    await flushUi();
    const onboarding = panelRenderer.root.find(
      (n) => n.props?.testID === "bot-tasks-empty-onboarding",
    );
    expect(collectText(onboarding)).toContain("bots.tasksEmptyActive");
    expect(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-empty-new-btn")).toHaveLength(1);
    expect(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-empty-graph-btn")).toHaveLength(1);
    await act(async () => {
      panelRenderer.unmount();
    });

    // 3. Status-specific primary buttons and conditional blockedReason
    modeBox.kind = "statuses";
    await act(async () => {
      panelRenderer = TestRenderer.create(
        <BotTasksPanel
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          canEdit
          onSwitchToThread={(tid) => switchedThreads.push(tid)}
        />,
      );
    });
    await flushUi();

    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-open-thread-tsk_ip_thread"),
    ).toHaveLength(1);
    const inProgressCard = findAllByTestIdUnique(
      panelRenderer.root,
      "bot-task-item-tsk_ip_thread",
    )[0]!;
    expect(collectText(inProgressCard)).not.toContain("bots.tasksBlockedLabel");
    expect(
      panelRenderer.root.findAll(
        (n) => n.props?.testID === "bot-task-primary-done-tsk_ip_no_thread",
      ),
    ).toHaveLength(0);
    await act(async () => {
      panelRenderer.root
        .find((n) => n.props?.testID === "bot-task-more-btn-tsk_ip_no_thread")
        .props.onPress();
    });
    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-menu-done-btn-tsk_ip_no_thread"),
    ).toHaveLength(1);
    await act(async () => {
      panelRenderer.root
        .find((n) => n.props?.testID === "bot-task-more-btn-tsk_ip_no_thread")
        .props.onPress();
    });
    const blockedCard = findAllByTestIdUnique(
      panelRenderer.root,
      "bot-task-item-tsk_blocked_visible",
    )[0]!;
    expect(collectText(blockedCard)).toContain("bots.tasksBlockedLabel");

    // Done card has no primary button outside more menu; Reopen lives inside more menu
    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-open-thread-tsk_done_closed"),
    ).toHaveLength(0);
    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-primary-done-tsk_done_closed"),
    ).toHaveLength(0);
    await act(async () => {
      panelRenderer.root
        .find((n) => n.props?.testID === "bot-task-more-btn-tsk_done_closed")
        .props.onPress();
    });
    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-reopen-btn-tsk_done_closed"),
    ).toHaveLength(1);

    await act(async () => {
      panelRenderer.unmount();
    });
    reg.dispose();
  });

  it("folds Advanced options by default, preserves untouched fields on edit, sends explicit null on clear, and supports Save & Dispatch create flow", async () => {
    setPlatformOs("ios");
    const createCalls: Array<Record<string, unknown>> = [];
    const updateCalls: Array<Record<string, unknown>> = [];
    const dispatchCalls: Array<Record<string, unknown>> = [];
    const onSavedCalls: Array<{
      task: BotTaskRecord;
      meta?: { dispatchedThreadId?: string | null };
    }> = [];
    const onOpenChangeCalls: boolean[] = [];
    let failDispatch = false;

    const secBot = { ...SAMPLE_BOT_SUMMARY.bot, id: "sec-bot", name: "Security Bot" };
    const reg = registerTeamCollabHost(
      makeBaseHostInput({
        listBots: async () => ({
          hostId: "m4",
          bots: [SAMPLE_BOT_SUMMARY, { ...SAMPLE_BOT_SUMMARY, bot: secBot }],
        }),
        createBotTask: async (input) => {
          createCalls.push(input as unknown as Record<string, unknown>);
          return {
            ok: true,
            task: makeTask({ taskId: `tsk_new_${createCalls.length}`, title: input.title }),
          };
        },
        updateBotTask: async (input) => {
          updateCalls.push(input as unknown as Record<string, unknown>);
          return { ok: true, task: makeTask({ taskId: input.taskId }) };
        },
        dispatchBotTask: async (input) => {
          dispatchCalls.push(input as unknown as Record<string, unknown>);
          if (failDispatch) {
            throw new Error("Bot queue unavailable");
          }
          return {
            ok: true,
            task: makeTask({ taskId: input.taskId, status: "in_progress" }),
            threadId: "thr_dispatched_1",
            agentId: "ag_bot_1",
          };
        },
      }),
    );

    // 1. Create mode: Advanced options collapsed by default, Save as To-Do submits status = "pending"
    let modalRenderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      modalRenderer = TestRenderer.create(
        <BotTaskEditorModal
          open
          onOpenChange={(next) => onOpenChangeCalls.push(next)}
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          onSaved={(task, meta) => onSavedCalls.push({ task, meta })}
        />,
      );
    });
    await flushUi();
    expect(
      modalRenderer!.root.findAll((n) => n.props?.testID === "bot-task-editor-advanced-section"),
    ).toHaveLength(0);
    expect(
      modalRenderer!.root.findAll((n) => n.props?.testID === "bot-task-editor-status-pending"),
    ).toHaveLength(0);

    await act(async () => {
      modalRenderer!.root
        .find((n) => n.props?.testID === "bot-task-editor-title-input")
        .props.onChangeText("Manual Task");
    });
    await act(async () => {
      await modalRenderer!.root
        .find((n) => n.props?.testID === "bot-task-editor-submit-btn")
        .props.onPress();
    });
    await flushUi();
    expect(createCalls[0]).toEqual(
      expect.objectContaining({
        title: "Manual Task",
        status: "pending",
        ownerBotId: "conductor-1",
      }),
    );
    expect(dispatchCalls).toHaveLength(0);

    // 1b. Create mode: Save & Dispatch happy path
    await act(async () => {
      modalRenderer!.update(
        <BotTaskEditorModal
          open={false}
          onOpenChange={() => {}}
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
        />,
      );
    });
    await act(async () => {
      modalRenderer!.update(
        <BotTaskEditorModal
          open
          onOpenChange={(next) => onOpenChangeCalls.push(next)}
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          sourceThreadId="thr_src"
          onSaved={(task, meta) => onSavedCalls.push({ task, meta })}
        />,
      );
    });
    await flushUi();
    await act(async () => {
      modalRenderer!.root
        .find((n) => n.props?.testID === "bot-task-editor-title-input")
        .props.onChangeText("Create And Run");
    });
    await act(async () => {
      await modalRenderer!.root
        .find((n) => n.props?.testID === "bot-task-editor-submit-dispatch-btn")
        .props.onPress();
    });
    await flushUi();
    expect(dispatchCalls[0]).toEqual(
      expect.objectContaining({
        taskId: "tsk_new_2",
        threadId: "thr_src",
        ignoreDependencies: false,
      }),
    );
    expect(onSavedCalls.at(-1)?.meta).toEqual({ dispatchedThreadId: "thr_dispatched_1" });

    // 1c. Create mode: Save & Dispatch partial failure still notifies onSaved and closes modal
    failDispatch = true;
    onOpenChangeCalls.length = 0;
    await act(async () => {
      modalRenderer!.update(
        <BotTaskEditorModal
          open={false}
          onOpenChange={() => {}}
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
        />,
      );
    });
    await act(async () => {
      modalRenderer!.update(
        <BotTaskEditorModal
          open
          onOpenChange={(next) => onOpenChangeCalls.push(next)}
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          onSaved={(task, meta) => onSavedCalls.push({ task, meta })}
        />,
      );
    });
    await flushUi();
    await act(async () => {
      modalRenderer!.root
        .find((n) => n.props?.testID === "bot-task-editor-title-input")
        .props.onChangeText("Create Dispatch Fail");
    });
    await act(async () => {
      await modalRenderer!.root
        .find((n) => n.props?.testID === "bot-task-editor-submit-dispatch-btn")
        .props.onPress();
    });
    await flushUi();
    expect(toastMocks.error).toHaveBeenCalled();
    expect(onSavedCalls.at(-1)?.task.taskId).toBe("tsk_new_3");
    expect(onOpenChangeCalls).toContain(false);

    // 2. Edit mode: Advanced options collapsed by default, raw taskId hidden; editing only title omits untouched advanced fields
    const editingTask = makeTask({
      taskId: "tsk_edit_1",
      title: "Original Edit Title",
      status: "blocked",
      priority: "high",
      parentTaskId: "tsk_parent",
      dependsOn: ["tsk_dep_a"],
      blockedReason: "Waiting approval",
      openspecRef: "feat-alpha",
      acceptanceCriteria: [
        {
          id: "ac_ci",
          text: "Passes CI",
          done: true,
          doneAt: "2026-12-20T10:00:00.000Z",
          doneBy: "jerry",
        },
      ],
    });
    await act(async () => {
      modalRenderer!.update(
        <BotTaskEditorModal
          open={false}
          onOpenChange={() => {}}
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          editingTask={editingTask}
        />,
      );
    });
    await act(async () => {
      modalRenderer!.update(
        <BotTaskEditorModal
          open
          onOpenChange={() => {}}
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          editingTask={editingTask}
        />,
      );
    });
    await flushUi();
    expect(
      modalRenderer!.root.findAll((n) => n.props?.testID === "bot-task-editor-advanced-section"),
    ).toHaveLength(0);
    expect(collectText(modalRenderer!.root)).not.toContain("tsk_edit_1");

    await act(async () => {
      modalRenderer!.root
        .find((n) => n.props?.testID === "bot-task-editor-title-input")
        .props.onChangeText("Renamed Only");
    });
    await act(async () => {
      await modalRenderer!.root
        .find((n) => n.props?.testID === "bot-task-editor-submit-btn")
        .props.onPress();
    });
    await flushUi();
    expect(updateCalls[0]).toEqual({
      actorMemberId: "jerry",
      taskId: "tsk_edit_1",
      title: "Renamed Only",
      summary: editingTask.summary,
    });
    expect("parentTaskId" in updateCalls[0]!).toBe(false);
    expect("blockedReason" in updateCalls[0]!).toBe(false);
    expect("openspecRef" in updateCalls[0]!).toBe(false);
    expect("dependsOn" in updateCalls[0]!).toBe(false);
    expect("acceptanceCriteria" in updateCalls[0]!).toBe(false);
    expect("status" in updateCalls[0]!).toBe(false);
    expect("priority" in updateCalls[0]!).toBe(false);
    expect("ownerBotId" in updateCalls[0]!).toBe(false);

    // 3. Expand Advanced -> reveals read-only Task ID; clearing nullable fields sends explicit null
    await act(async () => {
      modalRenderer!.root
        .find((n) => n.props?.testID === "bot-task-editor-advanced-toggle")
        .props.onPress();
    });
    expect(
      collectText(modalRenderer!.root.find((n) => n.props?.testID === "bot-task-editor-task-id")),
    ).toContain("tsk_edit_1");

    await act(async () => {
      modalRenderer!.root
        .find((n) => n.props?.testID === "bot-task-editor-parent-input")
        .props.onChangeText("");
      modalRenderer!.root
        .find((n) => n.props?.testID === "bot-task-editor-blocked-input")
        .props.onChangeText("");
      modalRenderer!.root
        .find((n) => n.props?.testID === "bot-task-editor-openspec-input")
        .props.onChangeText("");
      modalRenderer!.root
        .find((n) => n.props?.testID === "bot-task-editor-status-in_progress")
        .props.onPress();
      modalRenderer!.root
        .find((n) => n.props?.testID === "bot-task-editor-owner-sec-bot")
        .props.onPress();
    });
    await act(async () => {
      await modalRenderer!.root
        .find((n) => n.props?.testID === "bot-task-editor-submit-btn")
        .props.onPress();
    });
    await flushUi();

    expect(updateCalls[1]).toEqual(
      expect.objectContaining({
        taskId: "tsk_edit_1",
        status: "in_progress",
        ownerBotId: "sec-bot",
        parentTaskId: null,
        blockedReason: null,
        openspecRef: null,
      }),
    );
  });

  it("opens BotWorkbenchScreen on tasks tab by default, honors persisted tab, reacts to requestFocusBotTask, keeps MAX_TOPBAR_BOT_ACTIONS=4, and routes from BotInboxSheet drift items", async () => {
    setPlatformOs("ios");
    resetSidebarPreferencesForTests();

    const driftTask = makeTask({
      taskId: "tsk_wb_drift",
      title: "Review Nightly Failure",
      status: "in_progress",
      driftState: "needs_review",
      driftReason: "execution_failed_or_closed",
    });

    const reg = registerTeamCollabHost(
      makeBaseHostInput({
        listBots: async () => ({
          hostId: "m4",
          bots: [
            {
              ...SAMPLE_BOT_SUMMARY,
              activeTaskCount: 1,
              driftAlertTaskCount: 1,
            },
          ],
        }),
        getBot: async () => ({
          found: true,
          summary: {
            ...SAMPLE_BOT_SUMMARY,
            activeTaskCount: 1,
            driftAlertTaskCount: 1,
          },
        }),
        readBotBrain: async () => ({
          bot: SAMPLE_BOT_SUMMARY.bot,
          hostId: "m4",
          canEdit: true,
          soulMarkdown: "# Soul",
          coreMemoryMarkdown: "- Check CI",
          coreMemoryBytes: 10,
          memoryDocs: [],
          mcpTemplates: [],
          configuredSecretKeys: [],
          threads: SAMPLE_BOT_SUMMARY.threads,
          archivedThreads: [],
          evolutionProposals: [],
          skills: [],
          recentRuns: [],
        }),
        listBotTasks: async () => ({
          hostId: "m4",
          tasks: [driftTask],
          counts: {
            total: 1,
            active: 1,
            pending: 0,
            inProgress: 1,
            waiting: 0,
            blocked: 0,
            done: 0,
            cancelled: 0,
            driftAlert: 1,
            pendingConfirm: 0,
            waitingPermission: 0,
          },
          nextCursor: null,
        }),
        getBotInbox: async () => ({
          hostId: "m4",
          needsInput: [],
          pendingEvolution: [],
          activities: [],
        }),
      }),
    );

    // 1. Opening inspector on a new bot defaults to "tasks" tab
    updateSidebarPreferences({ botWorkbenchInspectorOpen: true });
    let wbRenderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      wbRenderer = TestRenderer.create(
        <BotWorkbenchScreen
          theme={TEST_THEME}
          layout={{ compact: false, platform: "ios", width: 1280, height: 800 } as never}
          host={{ id: "m4", label: "m4" } as never}
          params={{ hostId: "m4", botId: "conductor-1", actorMemberId: "jerry" }}
          navigation={{ openWorkspace: () => {}, openAgent: () => {} } as never}
        />,
      );
    });
    await flushUi();

    expect(MAX_TOPBAR_BOT_ACTIONS).toBe(4);
    const topbarRow = wbRenderer!.root.find(
      (n) => n.props?.testID === "bot-workbench-topbar-bot-actions",
    );
    expect(topbarRow.children.length).toBeLessThanOrEqual(4);
    expect(wbRenderer!.root.findAll((n) => n.props?.testID === "bot-tasks-panel")).toHaveLength(1);
    expect(
      wbRenderer!.root.findAll((n) => n.props?.testID === "bot-workbench-inspector-drift-dot"),
    ).toHaveLength(1);

    // 2. Persisted inspectorTabByBot wins over default; closed inspector + requestFocusBotTask auto-opens on "tasks" & highlights task
    updateBotWorkbenchInspectorTab("m4:conductor-1", "memory");
    updateSidebarPreferences({ botWorkbenchInspectorOpen: false });
    await act(async () => {
      wbRenderer!.unmount();
    });
    await act(async () => {
      wbRenderer = TestRenderer.create(
        <BotWorkbenchScreen
          theme={TEST_THEME}
          layout={{ compact: false, platform: "ios", width: 1280, height: 800 } as never}
          host={{ id: "m4", label: "m4" } as never}
          params={{ hostId: "m4", botId: "conductor-1", actorMemberId: "jerry" }}
          navigation={{ openWorkspace: () => {}, openAgent: () => {} } as never}
        />,
      );
    });
    await flushUi();
    expect(wbRenderer!.root.findAll((n) => n.props?.testID === "bot-tasks-panel")).toHaveLength(0);

    await act(async () => {
      requestFocusBotTask({ hostId: "m4", botId: "conductor-1", taskId: "tsk_wb_drift" });
    });
    await flushUi();
    expect(wbRenderer!.root.findAll((n) => n.props?.testID === "bot-tasks-panel")).toHaveLength(1);
    const highlighted = wbRenderer!.root.find(
      (n) => n.props?.testID === "bot-task-item-tsk_wb_drift",
    );
    const flatStyle = StyleSheet.flatten(highlighted.props.style) as Record<string, unknown>;
    expect(flatStyle.backgroundColor).toBe(TEST_THEME.colors.surface2);
    expect(consumePendingFocusBotTask("m4", "conductor-1")).toBe("tsk_wb_drift");

    // 3. BotInboxSheet fetches drift tasks and opens target workbench on tasks tab + highlights
    const openedTargets: Array<Record<string, unknown>> = [];
    let inboxRenderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      inboxRenderer = TestRenderer.create(
        <BotInboxSheet
          open
          onOpenChange={() => {}}
          theme={TEST_THEME}
          actorMemberId="jerry"
          summaries={[SAMPLE_BOT_SUMMARY]}
          pinnedBotKeys={[]}
          botOrder={[]}
          activeBot={null}
          scopeFilter="all"
          onChangeScopeFilter={() => {}}
          alertSignature="sig-1"
          onOpenTarget={(params) => openedTargets.push(params)}
          onTogglePin={() => {}}
          onMoveBot={() => {}}
          onOpenMenu={() => {}}
          onCreateBot={() => {}}
        />,
      );
    });
    await flushUi();

    const driftInboxCard = inboxRenderer!.root.find(
      (n) => n.props?.testID === "bot-inbox-drift-task-tsk_wb_drift",
    );
    await act(async () => {
      driftInboxCard.props.onPress();
    });
    expect(openedTargets[0]).toEqual(
      expect.objectContaining({
        hostId: "m4",
        botId: "conductor-1",
        inspectorTab: "tasks",
        focusTaskId: "tsk_wb_drift",
      }),
    );

    // 4. Unselected Tasks tab with drift alert renders red dot only (never red border/text), while selected Capabilities shows accent highlight
    await act(async () => {
      wbRenderer!.unmount();
    });
    updateBotWorkbenchInspectorTab("m4:conductor-1", "capabilities");
    updateSidebarPreferences({ botWorkbenchInspectorOpen: true });
    let capRenderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
      capRenderer = TestRenderer.create(
        <BotWorkbenchScreen
          theme={TEST_THEME}
          layout={{ compact: false, platform: "web", width: 1280, height: 800 } as never}
          host={{ id: "m4", label: "m4" } as never}
          params={{
            hostId: "m4",
            botId: "conductor-1",
            actorMemberId: "jerry",
            inspectorTab: "capabilities",
          }}
          navigation={{ openWorkspace: () => {}, openAgent: () => {} } as never}
        />,
      );
    });
    await flushUi();

    const settingsView = capRenderer!.root.findAll(
      (n) => n.props?.testID === "bot-workbench-settings-view",
    );
    expect(settingsView).toHaveLength(1);
    const selectedCapNav = capRenderer!.root.find(
      (n) => n.props?.testID === "bot-workbench-settings-nav-capabilities",
    );
    const selectedCapStyle = StyleSheet.flatten(selectedCapNav.props.style) as Record<
      string,
      unknown
    >;
    expect(selectedCapNav.props.accessibilityState).toEqual({ selected: true });
    expect(selectedCapStyle.borderColor).toBe(TEST_THEME.colors.border);
    expect(selectedCapStyle.backgroundColor).toBe(TEST_THEME.colors.surface2);

    // Returning to Chat restores topbar Tasks toggle with drift dot
    await act(async () => {
      capRenderer!.root
        .find((n) => n.props?.testID === "bot-workbench-settings-back-btn")
        .props.onPress();
    });
    await flushUi();
    expect(
      capRenderer!.root.findAll((n) => n.props?.testID === "bot-workbench-inspector-drift-dot"),
    ).toHaveLength(1);
    expect(
      capRenderer!.root.findAll((n) => n.props?.testID === "bot-workbench-tasks-drift-dot"),
    ).toHaveLength(1);

    void reg;
  });

  it("preserves user draft in BotTaskEditorModal when parent refreshes same task object, and resets on close/reopen (MEDIUM #8)", async () => {
    setPlatformOs("web");
    const reg = registerTeamCollabHost(makeBaseHostInput());
    const initialTask = makeTask({
      taskId: "tsk_draft_keep",
      title: "Original Title",
      summary: "Original summary",
    });

    let modalRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      modalRenderer = TestRenderer.create(
        <BotTaskEditorModal
          open
          onOpenChange={() => {}}
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          editingTask={initialTask}
        />,
      );
    });
    await flushUi();

    await act(async () => {
      modalRenderer.root
        .find((n) => n.props?.testID === "bot-task-editor-title-input")
        .props.onChangeText("Unsaved Local Draft");
    });

    // Parent passes a fresh object reference for the SAME taskId -> user draft must be preserved
    const refreshedSameIdTask = makeTask({
      taskId: "tsk_draft_keep",
      title: "Background Refreshed Title",
      summary: "Refreshed summary",
    });
    await act(async () => {
      modalRenderer.update(
        <BotTaskEditorModal
          open
          onOpenChange={() => {}}
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          editingTask={refreshedSameIdTask}
        />,
      );
    });
    await flushUi();

    expect(
      modalRenderer.root.find((n) => n.props?.testID === "bot-task-editor-title-input").props.value,
    ).toBe("Unsaved Local Draft");

    // Closing resets session init key so reopening loads fresh props
    await act(async () => {
      modalRenderer.update(
        <BotTaskEditorModal
          open={false}
          onOpenChange={() => {}}
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          editingTask={refreshedSameIdTask}
        />,
      );
    });
    await act(async () => {
      modalRenderer.update(
        <BotTaskEditorModal
          open
          onOpenChange={() => {}}
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          editingTask={refreshedSameIdTask}
        />,
      );
    });
    await flushUi();

    expect(
      modalRenderer.root.find((n) => n.props?.testID === "bot-task-editor-title-input").props.value,
    ).toBe("Background Refreshed Title");

    await act(async () => {
      modalRenderer.unmount();
    });
    reg.dispose();
  });

  it("guards double-submit, mid-flight close/session-switch/unmount, deliverablesAdd failure, cross-bot dispatch, and draft-reactive blocked hint", async () => {
    setPlatformOs("ios");
    const secBot = { ...SAMPLE_BOT_SUMMARY.bot, id: "sec-bot", name: "Security Bot" };

    // 1. Same-frame double-click guard + cancel disabled + Modal onOpenChange(false) blocked while submitting
    const createCalls: Array<Record<string, unknown>> = [];
    const onOpenChangeCalls: boolean[] = [];
    const onSavedCalls: Array<{
      task: BotTaskRecord;
      meta?: { dispatchedThreadId?: string | null };
    }> = [];
    let resolveCreate!: (val: { ok: boolean; task: BotTaskRecord }) => void;

    const reg = registerTeamCollabHost(
      makeBaseHostInput({
        listBots: async () => ({
          hostId: "m4",
          bots: [SAMPLE_BOT_SUMMARY, { ...SAMPLE_BOT_SUMMARY, bot: secBot }],
        }),
        createBotTask: async (input) => {
          createCalls.push(input as unknown as Record<string, unknown>);
          return await new Promise((resolve) => {
            resolveCreate = resolve;
          });
        },
        updateBotTask: async () => {
          throw new Error("Deliverables API failed");
        },
        dispatchBotTask: async (input) => ({
          ok: true,
          task: makeTask({
            taskId: input.taskId,
            ownerBotId: secBot.id,
            status: "in_progress",
          }),
          threadId: "thr_sec_bot_1",
          agentId: "ag_sec_1",
        }),
      }),
    );

    let modalRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      modalRenderer = TestRenderer.create(
        <BotTaskEditorModal
          open
          onOpenChange={(next) => onOpenChangeCalls.push(next)}
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          onSaved={(task, meta) => onSavedCalls.push({ task, meta })}
        />,
      );
    });
    await flushUi();

    await act(async () => {
      modalRenderer.root
        .find((n) => n.props?.testID === "bot-task-editor-title-input")
        .props.onChangeText("Double Click Guard");
    });

    const submitBtn = modalRenderer.root.find(
      (n) => n.props?.testID === "bot-task-editor-submit-btn",
    );
    await act(async () => {
      void submitBtn.props.onPress();
      void submitBtn.props.onPress();
    });
    expect(createCalls).toHaveLength(1);

    const cancelBtn = modalRenderer.root.find(
      (n) => n.type === Pressable && n.props?.testID === "bot-task-editor-cancel-btn",
    );
    expect(cancelBtn.props.disabled).toBe(true);

    const modalEl = modalRenderer.root.find(
      (n) =>
        typeof n.props?.onOpenChange === "function" &&
        n.props?.title === "bots.tasksModalCreateTitle",
    );
    await act(async () => {
      modalEl.props.onOpenChange(false);
    });
    expect(onOpenChangeCalls).toEqual([]);

    // 2. Mid-flight close & session switch -> stale response notifies parent gently without closing new session or sticking busy
    const otherTask = makeTask({ taskId: "tsk_other", title: "Other Session" });
    await act(async () => {
      modalRenderer.update(
        <BotTaskEditorModal
          open={false}
          onOpenChange={(next) => onOpenChangeCalls.push(next)}
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          onSaved={(task, meta) => onSavedCalls.push({ task, meta })}
        />,
      );
    });
    await act(async () => {
      modalRenderer.update(
        <BotTaskEditorModal
          open
          onOpenChange={(next) => onOpenChangeCalls.push(next)}
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          editingTask={otherTask}
          onSaved={(task, meta) => onSavedCalls.push({ task, meta })}
        />,
      );
    });
    await flushUi();

    await act(async () => {
      resolveCreate({
        ok: true,
        task: makeTask({ taskId: "tsk_stale_created", title: "Double Click Guard" }),
      });
    });
    await flushUi();

    expect(onSavedCalls.at(-1)?.task.taskId).toBe("tsk_stale_created");
    expect(onOpenChangeCalls).toEqual([]);
    const newSessionSubmit = modalRenderer.root.find(
      (n) => n.type === Pressable && n.props?.testID === "bot-task-editor-submit-btn",
    );
    expect(newSessionSubmit.props.disabled).toBe(false);

    // 3. Draft-reactive showBlockedHint on collapsed Advanced toggle
    const blockedTask = makeTask({
      taskId: "tsk_blocked_hint",
      status: "blocked",
      blockedReason: "Waiting DBA",
    });
    await act(async () => {
      modalRenderer.update(
        <BotTaskEditorModal
          open
          onOpenChange={() => {}}
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          editingTask={blockedTask}
        />,
      );
    });
    await flushUi();
    expect(
      collectText(
        modalRenderer.root.find(
          (n) => n.type === Pressable && n.props?.testID === "bot-task-editor-advanced-toggle",
        ),
      ),
    ).toContain("bots.tasksStatusBlocked");

    await act(async () => {
      modalRenderer.root
        .find((n) => n.type === Pressable && n.props?.testID === "bot-task-editor-advanced-toggle")
        .props.onPress();
    });
    await act(async () => {
      modalRenderer.root
        .find(
          (n) => n.type === Pressable && n.props?.testID === "bot-task-editor-status-in_progress",
        )
        .props.onPress();
      modalRenderer.root
        .find((n) => n.props?.testID === "bot-task-editor-blocked-input")
        .props.onChangeText("");
    });
    await act(async () => {
      modalRenderer.root
        .find((n) => n.type === Pressable && n.props?.testID === "bot-task-editor-advanced-toggle")
        .props.onPress();
    });
    expect(
      collectText(
        modalRenderer.root.find(
          (n) => n.type === Pressable && n.props?.testID === "bot-task-editor-advanced-toggle",
        ),
      ),
    ).not.toContain("bots.tasksStatusBlocked");

    // 4. Unmount mid-flight causes no console errors or state-update crashes
    const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await act(async () => {
      modalRenderer.update(
        <BotTaskEditorModal
          open={false}
          onOpenChange={() => {}}
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
        />,
      );
    });
    await act(async () => {
      modalRenderer.update(
        <BotTaskEditorModal
          open
          onOpenChange={() => {}}
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
        />,
      );
    });
    await flushUi();
    await act(async () => {
      modalRenderer.root
        .find((n) => n.props?.testID === "bot-task-editor-title-input")
        .props.onChangeText("Unmount Mid-Flight");
    });
    await act(async () => {
      void modalRenderer.root
        .find((n) => n.type === Pressable && n.props?.testID === "bot-task-editor-submit-btn")
        .props.onPress();
    });
    await act(async () => {
      modalRenderer.unmount();
    });
    await act(async () => {
      resolveCreate({
        ok: true,
        task: makeTask({ taskId: "tsk_unmounted_created", title: "Unmount Mid-Flight" }),
      });
      await Promise.resolve();
    });
    expect(consoleErrSpy).not.toHaveBeenCalled();

    // 5. deliverablesAdd partial failure closes modal, calls onSaved, skips dispatchBotTask
    const dispatchSpy = vi.fn(async () => ({
      ok: true,
      task: makeTask({ taskId: "tsk_deliv_fail", status: "in_progress" }),
      threadId: "thr_should_not_run",
      agentId: "ag_1",
    }));
    const delivReg = registerTeamCollabHost(
      makeBaseHostInput({
        createBotTask: async (input) => ({
          ok: true,
          task: makeTask({ taskId: "tsk_deliv_fail", title: input.title }),
        }),
        updateBotTask: async () => {
          throw new Error("Deliverables API failed");
        },
        dispatchBotTask: dispatchSpy,
      }),
    );
    const delivSaved: BotTaskRecord[] = [];
    const delivOpenChanges: boolean[] = [];
    toastMocks.error.mockClear();

    await act(async () => {
      modalRenderer = TestRenderer.create(
        <BotTaskEditorModal
          open
          onOpenChange={(next) => delivOpenChanges.push(next)}
          theme={TEST_THEME}
          hostEntry={delivReg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          onSaved={(task) => delivSaved.push(task)}
        />,
      );
    });
    await flushUi();
    await act(async () => {
      modalRenderer.root
        .find((n) => n.props?.testID === "bot-task-editor-title-input")
        .props.onChangeText("With Deliverable");
      modalRenderer.root
        .find((n) => n.type === Pressable && n.props?.testID === "bot-task-editor-advanced-toggle")
        .props.onPress();
    });
    await act(async () => {
      modalRenderer.root
        .find((n) => n.props?.placeholder === "bots.tasksAddDeliverablePlaceholder")
        .props.onChangeText("https://git.acme.example/acme/app/pull/99");
    });
    await act(async () => {
      const addBtn = modalRenderer.root
        .findAll((n) => n.type === Pressable)
        .find((n) => collectText(n).includes("bots.tasksAddDeliverableAction"));
      addBtn!.props.onPress();
    });
    await act(async () => {
      await modalRenderer.root
        .find(
          (n) => n.type === Pressable && n.props?.testID === "bot-task-editor-submit-dispatch-btn",
        )
        .props.onPress();
    });
    await flushUi();

    expect(toastMocks.error).toHaveBeenCalledWith("bots.tasksToastCreatedDeliverablesFailed");
    expect(delivSaved.map((t) => t.taskId)).toEqual(["tsk_deliv_fail"]);
    expect(delivOpenChanges).toContain(false);
    expect(dispatchSpy).not.toHaveBeenCalled();
    await act(async () => {
      modalRenderer.unmount();
    });
    delivReg.dispose();

    // 6. Cross-bot create + dispatch inside BotTasksPanel does NOT pass caller sourceThreadId or switch workbench thread
    const xBotCreateCalls: Array<Record<string, unknown>> = [];
    const xBotDispatchCalls: Array<Record<string, unknown>> = [];
    const switchedThreads: string[] = [];
    const xBotReg = registerTeamCollabHost(
      makeBaseHostInput({
        listBots: async () => ({
          hostId: "m4",
          bots: [SAMPLE_BOT_SUMMARY, { ...SAMPLE_BOT_SUMMARY, bot: secBot }],
        }),
        listBotTasks: async () => ({
          hostId: "m4",
          tasks: [],
          counts: {
            total: 0,
            active: 0,
            pending: 0,
            inProgress: 0,
            waiting: 0,
            blocked: 0,
            done: 0,
            cancelled: 0,
            driftAlert: 0,
            pendingConfirm: 0,
            waitingPermission: 0,
          },
          nextCursor: null,
        }),
        createBotTask: async (input) => {
          xBotCreateCalls.push(input as unknown as Record<string, unknown>);
          return {
            ok: true,
            task: makeTask({
              taskId: "tsk_xbot_1",
              title: input.title,
              ownerBotId: input.ownerBotId,
            }),
          };
        },
        dispatchBotTask: async (input) => {
          xBotDispatchCalls.push(input as unknown as Record<string, unknown>);
          return {
            ok: true,
            task: makeTask({
              taskId: input.taskId,
              ownerBotId: secBot.id,
              status: "in_progress",
            }),
            threadId: "thr_sec_bot_99",
            agentId: "ag_sec_99",
          };
        },
      }),
    );

    let panelRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      panelRenderer = TestRenderer.create(
        <BotTasksPanel
          theme={TEST_THEME}
          hostEntry={xBotReg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          canEdit
          sourceThreadId="thr_conductor_src"
          onSwitchToThread={(tid) => switchedThreads.push(tid)}
        />,
      );
    });
    await flushUi();
    await act(async () => {
      panelRenderer.root
        .find((n) => n.type === Pressable && n.props?.testID === "bot-tasks-new-btn")
        .props.onPress();
    });
    await flushUi();
    await act(async () => {
      panelRenderer.root
        .find((n) => n.props?.testID === "bot-task-editor-title-input")
        .props.onChangeText("Delegate To Sec Bot");
      panelRenderer.root
        .find((n) => n.type === Pressable && n.props?.testID === "bot-task-editor-advanced-toggle")
        .props.onPress();
    });
    await act(async () => {
      panelRenderer.root
        .find((n) => n.type === Pressable && n.props?.testID === "bot-task-editor-owner-sec-bot")
        .props.onPress();
    });
    await act(async () => {
      await panelRenderer.root
        .find(
          (n) => n.type === Pressable && n.props?.testID === "bot-task-editor-submit-dispatch-btn",
        )
        .props.onPress();
    });
    await flushUi();

    expect(xBotCreateCalls[0]?.ownerBotId).toBe("sec-bot");
    expect(xBotCreateCalls[0]?.sourceThreadId).toBeUndefined();
    expect(xBotDispatchCalls[0]?.threadId).toBeUndefined();
    expect(switchedThreads).toEqual([]);

    await act(async () => {
      panelRenderer.unmount();
    });
    xBotReg.dispose();
    reg.dispose();
  });

  it("renders linked thread bar & bind menu action, supports editor thread rebind/unbind with explicit null, excludes paseo_archived, and shows reopen hint", async () => {
    setPlatformOs("ios");
    const ts = "2026-12-18T10:00:00.000Z";
    const secBot = { ...SAMPLE_BOT_SUMMARY.bot, id: "sec-bot-th", name: "Sec Bot" };
    const updateCalls: Array<Record<string, unknown>> = [];
    const readBrainCalls: string[] = [];
    const switchedThreads: string[] = [];

    const activeThr = {
      threadId: "thr_act_1",
      botId: SAMPLE_BOT_SUMMARY.bot.id,
      agentId: "ag_act_1",
      title: "Feature Chat",
      isPrimary: false,
      kind: "human" as const,
      createdByMemberId: "jerry",
      createdAt: ts,
      lastActivityAt: ts,
    };
    const softArchThr = {
      threadId: "thr_arch_soft",
      botId: SAMPLE_BOT_SUMMARY.bot.id,
      agentId: "ag_arch_soft",
      title: "Old Done Chat",
      isPrimary: false,
      kind: "human" as const,
      createdByMemberId: "jerry",
      createdAt: ts,
      lastActivityAt: ts,
      archivedAt: ts,
      archivedReason: "tasks_completed" as const,
    };
    const deadThr = {
      threadId: "thr_arch_dead",
      botId: SAMPLE_BOT_SUMMARY.bot.id,
      agentId: "ag_arch_dead",
      title: "Dead Paseo Chat",
      isPrimary: false,
      kind: "human" as const,
      createdByMemberId: "jerry",
      createdAt: ts,
      lastActivityAt: ts,
      archivedAt: ts,
      archivedReason: "paseo_archived" as const,
    };

    const taskWithThread = makeTask({
      taskId: "tsk_linked_ui",
      title: "Linked UI Task",
      status: "in_progress",
      sourceThreadId: activeThr.threadId,
      sourceThread: {
        threadId: activeThr.threadId,
        botId: activeThr.botId,
        title: activeThr.title,
        kind: "human",
        isPrimary: false,
        pinned: false,
        lifecycleState: "ready_to_archive",
        archivedAt: null,
        archivedReason: null,
        autoArchiveAt: null,
        relation: "source",
      },
      linkedThreads: [
        {
          threadId: activeThr.threadId,
          botId: activeThr.botId,
          title: activeThr.title,
          kind: "human",
          isPrimary: false,
          pinned: false,
          lifecycleState: "ready_to_archive",
          archivedAt: null,
          archivedReason: null,
          autoArchiveAt: null,
          relation: "source",
        },
        {
          threadId: softArchThr.threadId,
          botId: softArchThr.botId,
          title: softArchThr.title,
          kind: "human",
          isPrimary: false,
          pinned: false,
          lifecycleState: "archived",
          archivedAt: ts,
          archivedReason: "tasks_completed",
          autoArchiveAt: null,
          relation: "link",
        },
      ],
    });

    const reg = registerTeamCollabHost(
      makeBaseHostInput({
        listBots: async () => ({
          hostId: "m4",
          bots: [SAMPLE_BOT_SUMMARY, { ...SAMPLE_BOT_SUMMARY, bot: secBot }],
        }),
        readBotBrain: async ({ botId }) => {
          readBrainCalls.push(botId);
          return {
            bot: secBot,
            hostId: "m4",
            avatarDataUri: null,
            soulMarkdown: "",
            coreMemoryMarkdown: "",
            coreMemoryBytes: 0,
            memoryDocs: [],
            mcpTemplates: [],
            configuredSecretKeys: [],
            skills: [],
            evolutionProposals: [],
            recentRuns: [],
            threads: [
              {
                threadId: "thr_sec_1",
                botId: secBot.id,
                agentId: "ag_sec_1",
                title: "Sec Thread",
                isPrimary: true,
                kind: "human",
                createdByMemberId: "jerry",
                createdAt: ts,
                lastActivityAt: ts,
              },
            ],
            archivedThreads: [],
            canEdit: true,
          } as never;
        },
        listBotTasks: async () => ({
          hostId: "m4",
          tasks: [taskWithThread],
          counts: {
            total: 1,
            active: 1,
            pending: 0,
            inProgress: 1,
            waiting: 0,
            blocked: 0,
            done: 0,
            cancelled: 0,
            driftAlert: 0,
            pendingConfirm: 0,
            waitingPermission: 0,
          },
          nextCursor: null,
        }),
        updateBotTask: async (input) => {
          updateCalls.push(input as unknown as Record<string, unknown>);
          return { ok: true, task: taskWithThread };
        },
      }),
    );

    let panelRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      panelRenderer = TestRenderer.create(
        <BotTasksPanel
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          canEdit
          threads={[activeThr]}
          archivedThreads={[softArchThr, deadThr]}
          onSwitchToThread={(tid) => switchedThreads.push(tid)}
        />,
      );
    });
    await flushUi();

    // Structured linked-thread bar displays title, kind, lifecycle, +1, and navigates on click
    const bar = findAllByTestIdUnique(
      panelRenderer.root,
      "bot-task-linked-thread-tsk_linked_ui",
    )[0]!;
    expect(collectText(bar)).toContain("Feature Chat");
    expect(collectText(bar)).toContain("bots.threadKindHuman");
    expect(collectText(bar)).toContain("bots.threadLifecycleReady");
    expect(collectText(bar)).toContain("bots.tasksLinkedThreadsMore");
    await act(async () => {
      bar.props.onPress();
    });
    expect(switchedThreads).toEqual(["thr_act_1"]);

    // Open menu -> click Bind/change thread -> opens editor with thread choices (paseo_archived excluded)
    await act(async () => {
      panelRenderer.root
        .find((n) => n.type === Pressable && n.props?.testID === "bot-task-more-btn-tsk_linked_ui")
        .props.onPress();
    });
    await act(async () => {
      panelRenderer.root
        .find(
          (n) =>
            n.type === Pressable && n.props?.testID === "bot-task-bind-thread-btn-tsk_linked_ui",
        )
        .props.onPress();
    });
    await flushUi();
    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-editor-thread-thr_act_1"),
    ).toHaveLength(1);
    // Archived threads are hidden by default behind Show archived toggle
    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-editor-thread-thr_arch_soft"),
    ).toHaveLength(0);
    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-editor-thread-thr_arch_dead"),
    ).toHaveLength(0);

    // Demoted Cancel text link & transparent hairline Advanced options row
    const cancelBtnStyle = StyleSheet.flatten(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-editor-cancel-btn")[0]!.props.style,
    ) as { borderWidth?: number; backgroundColor?: string };
    expect(cancelBtnStyle.borderWidth).toBe(0);
    expect(cancelBtnStyle.backgroundColor).toBe("transparent");
    const advStyle = StyleSheet.flatten(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-editor-advanced-toggle")[0]!.props.style,
    ) as { borderWidth?: number; borderBottomWidth?: number; backgroundColor?: string };
    expect(advStyle.borderWidth).toBe(0);
    expect(advStyle.borderBottomWidth).toBe(StyleSheet.hairlineWidth);
    expect(advStyle.backgroundColor).toBe("transparent");

    // Toggle Show archived reveals soft-archived thread (paseo_archived stays excluded)
    await act(async () => {
      panelRenderer.root
        .find(
          (n) => n.type === Pressable && n.props?.testID === "bot-task-editor-show-archived-toggle",
        )
        .props.onPress();
    });
    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-editor-thread-thr_arch_soft"),
    ).toHaveLength(1);
    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-editor-thread-thr_arch_dead"),
    ).toHaveLength(0);

    // Selecting soft-archived thread on active task shows reopen hint
    await act(async () => {
      panelRenderer.root
        .find(
          (n) => n.type === Pressable && n.props?.testID === "bot-task-editor-thread-thr_arch_soft",
        )
        .props.onPress();
    });
    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-editor-thread-reopen-hint"),
    ).toHaveLength(1);

    // Switching ownerBotId clears selection and fetches target Bot threads
    await act(async () => {
      panelRenderer.root
        .find((n) => n.type === Pressable && n.props?.testID === "bot-task-editor-advanced-toggle")
        .props.onPress();
    });
    await act(async () => {
      panelRenderer.root
        .find((n) => n.type === Pressable && n.props?.testID === "bot-task-editor-owner-sec-bot-th")
        .props.onPress();
    });
    await flushUi();
    expect(readBrainCalls).toContain("sec-bot-th");
    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-editor-thread-thr_sec_1"),
    ).toHaveLength(1);

    // Switching back to original owner and selecting [No linked thread] submits explicit sourceThreadId: null
    await act(async () => {
      panelRenderer.root
        .find(
          (n) =>
            n.type === Pressable &&
            n.props?.testID === `bot-task-editor-owner-${SAMPLE_BOT_SUMMARY.bot.id}`,
        )
        .props.onPress();
    });
    await act(async () => {
      panelRenderer.root
        .find((n) => n.type === Pressable && n.props?.testID === "bot-task-editor-thread-none")
        .props.onPress();
    });
    await act(async () => {
      await panelRenderer.root
        .find((n) => n.type === Pressable && n.props?.testID === "bot-task-editor-submit-btn")
        .props.onPress();
    });
    expect(updateCalls[0]?.sourceThreadId).toBeNull();

    await act(async () => panelRenderer.unmount());
    reg.dispose();
  });

  it("M2 & M3: clears stale thread choices on owner switch, tightens edit reopen hints, and routes cross-bot thread clicks via openHostBotWorkbench", async () => {
    const ts = "2026-12-20T00:00:00.000Z";
    const openWorkbenchCalls: Array<Record<string, unknown>> = [];
    let resolveDelayedBrain: ((val: unknown) => void) | null = null;

    const reg = registerTeamCollabHost(
      makeBaseHostInput({
        hostId: "m4",
        listBots: async () => ({
          hostId: "m4",
          bots: [
            SAMPLE_BOT_SUMMARY,
            {
              ...SAMPLE_BOT_SUMMARY,
              bot: { ...SAMPLE_BOT_SUMMARY.bot, id: "other-bot-m2", name: "Other Bot" },
              threads: [],
            },
          ],
        }),
        readBotBrain: async (input) => {
          if (input.botId === "other-bot-m2") {
            return (await new Promise<unknown>((resolve) => {
              resolveDelayedBrain = resolve;
            })) as never;
          }
          return {
            bot: SAMPLE_BOT_SUMMARY.bot,
            hostId: "m4",
            canEdit: true,
            soulMarkdown: "",
            agentsMarkdown: "",
            userMarkdown: "",
            coreMemoryMarkdown: "",
            coreMemoryBytes: 0,
            memoryDocs: [],
            knowledgeDocs: [],
            mcpTemplates: [],
            configuredSecretKeys: [],
            threads: [],
            archivedThreads: [],
            evolutionProposals: [],
            skills: [],
            recentRuns: [],
          } as never;
        },
        openBotWorkbench: (params) => {
          openWorkbenchCalls.push(params as unknown as Record<string, unknown>);
        },
      }),
    );

    const activeThr = {
      threadId: "thr_m2_active",
      botId: SAMPLE_BOT_SUMMARY.bot.id,
      agentId: "ag_m2_active",
      title: "Current Bot Active",
      isPrimary: true,
      kind: "human" as const,
      createdByMemberId: "jerry",
      createdAt: ts,
      lastActivityAt: ts,
    };
    const userArchThr = {
      threadId: "thr_m2_user_arch",
      botId: SAMPLE_BOT_SUMMARY.bot.id,
      agentId: "ag_m2_ua",
      title: "User Archived Thr",
      isPrimary: false,
      kind: "human" as const,
      createdByMemberId: "jerry",
      createdAt: ts,
      lastActivityAt: ts,
      archivedAt: ts,
      archivedReason: "user" as const,
    };
    const completedArchThr = {
      threadId: "thr_m2_done_arch",
      botId: SAMPLE_BOT_SUMMARY.bot.id,
      agentId: "ag_m2_da",
      title: "Completed Archived Thr",
      isPrimary: false,
      kind: "human" as const,
      createdByMemberId: "jerry",
      createdAt: ts,
      lastActivityAt: ts,
      archivedAt: ts,
      archivedReason: "tasks_completed" as const,
    };

    // M2 case 1: switching ownerBotId clears stale thread choices BEFORE async readBotBrain resolves
    let modalRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      modalRenderer = TestRenderer.create(
        <BotTaskEditorModal
          open
          onOpenChange={() => {}}
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          threads={[activeThr]}
          archivedThreads={[userArchThr, completedArchThr]}
        />,
      );
    });
    await flushUi();
    expect(
      findAllByTestIdUnique(modalRenderer.root, "bot-task-editor-thread-thr_m2_active"),
    ).toHaveLength(1);
    await act(async () => {
      modalRenderer.root
        .find((n) => n.type === Pressable && n.props?.testID === "bot-task-editor-advanced-toggle")
        .props.onPress();
    });
    await act(async () => {
      modalRenderer.root
        .find(
          (n) => n.type === Pressable && n.props?.testID === "bot-task-editor-owner-other-bot-m2",
        )
        .props.onPress();
    });
    // Before delayed promise resolves, old Bot's thread choice MUST already be cleared
    expect(
      findAllByTestIdUnique(modalRenderer.root, "bot-task-editor-thread-thr_m2_active"),
    ).toHaveLength(0);
    await act(async () => {
      resolveDelayedBrain?.({
        bot: { ...SAMPLE_BOT_SUMMARY.bot, id: "other-bot-m2", name: "Other Bot" },
        hostId: "m4",
        canEdit: true,
        threads: [
          {
            threadId: "thr_other_resolved",
            botId: "other-bot-m2",
            agentId: "ag_other_res",
            title: "Other Thread",
            isPrimary: true,
            kind: "human",
            createdByMemberId: "jerry",
            createdAt: ts,
            lastActivityAt: ts,
          },
        ],
        archivedThreads: [],
      });
      await flushUi();
    });
    expect(
      findAllByTestIdUnique(modalRenderer.root, "bot-task-editor-thread-thr_other_resolved"),
    ).toHaveLength(1);
    await act(async () => modalRenderer.unmount());

    // M2 case 2: editing task already bound to user-archived thread keeps bound thread visible even before toggle, and hides reopen hint
    const taskOnUserArch = makeTask({
      taskId: "tsk_m2_ua",
      status: "in_progress",
      sourceThreadId: userArchThr.threadId,
    });
    await act(async () => {
      modalRenderer = TestRenderer.create(
        <BotTaskEditorModal
          open
          onOpenChange={() => {}}
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          editingTask={taskOnUserArch}
          threads={[activeThr]}
          archivedThreads={[userArchThr, completedArchThr]}
        />,
      );
    });
    await flushUi();
    expect(
      findAllByTestIdUnique(modalRenderer.root, "bot-task-editor-thread-thr_m2_user_arch"),
    ).toHaveLength(1);
    expect(
      findAllByTestIdUnique(modalRenderer.root, "bot-task-editor-thread-thr_m2_done_arch"),
    ).toHaveLength(0);
    expect(
      findAllByTestIdUnique(modalRenderer.root, "bot-task-editor-thread-reopen-hint"),
    ).toHaveLength(0);
    await act(async () => modalRenderer.unmount());

    // M2 case 3: reopening terminal task on user-archived thread (no rebind) hides hint; revealing archived and rebinding to completed shows hint
    const doneOnUserArch = makeTask({
      taskId: "tsk_m2_done_ua",
      status: "done",
      sourceThreadId: userArchThr.threadId,
    });
    await act(async () => {
      modalRenderer = TestRenderer.create(
        <BotTaskEditorModal
          open
          onOpenChange={() => {}}
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          editingTask={doneOnUserArch}
          threads={[activeThr]}
          archivedThreads={[userArchThr, completedArchThr]}
        />,
      );
    });
    await flushUi();
    await act(async () => {
      modalRenderer.root
        .find((n) => n.type === Pressable && n.props?.testID === "bot-task-editor-advanced-toggle")
        .props.onPress();
    });
    await act(async () => {
      modalRenderer.root
        .find((n) => n.type === Pressable && n.props?.testID === "bot-task-editor-status-pending")
        .props.onPress();
    });
    expect(
      findAllByTestIdUnique(modalRenderer.root, "bot-task-editor-thread-reopen-hint"),
    ).toHaveLength(0);
    await act(async () => {
      modalRenderer.root
        .find(
          (n) => n.type === Pressable && n.props?.testID === "bot-task-editor-show-archived-toggle",
        )
        .props.onPress();
    });
    await act(async () => {
      modalRenderer.root
        .find(
          (n) =>
            n.type === Pressable && n.props?.testID === "bot-task-editor-thread-thr_m2_done_arch",
        )
        .props.onPress();
    });
    expect(
      findAllByTestIdUnique(modalRenderer.root, "bot-task-editor-thread-reopen-hint"),
    ).toHaveLength(1);
    await act(async () => modalRenderer.unmount());

    // M2 case 4: reopening terminal task already bound to tasks_completed-archived thread (no rebind) shows hint
    const doneOnCompleted = makeTask({
      taskId: "tsk_m2_done_tc",
      status: "done",
      sourceThreadId: completedArchThr.threadId,
    });
    await act(async () => {
      modalRenderer = TestRenderer.create(
        <BotTaskEditorModal
          open
          onOpenChange={() => {}}
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          editingTask={doneOnCompleted}
          threads={[activeThr]}
          archivedThreads={[userArchThr, completedArchThr]}
        />,
      );
    });
    await flushUi();
    await act(async () => {
      modalRenderer.root
        .find((n) => n.type === Pressable && n.props?.testID === "bot-task-editor-advanced-toggle")
        .props.onPress();
    });
    await act(async () => {
      modalRenderer.root
        .find((n) => n.type === Pressable && n.props?.testID === "bot-task-editor-status-pending")
        .props.onPress();
    });
    expect(
      findAllByTestIdUnique(modalRenderer.root, "bot-task-editor-thread-reopen-hint"),
    ).toHaveLength(1);
    await act(async () => modalRenderer.unmount());

    // M3: cross-bot linked thread click inside BotTasksPanel routes via openHostBotWorkbench instead of onSwitchToThread
    const switchedSameBot: string[] = [];
    const crossBotTask = makeTask({
      taskId: "tsk_m3_cross",
      sourceThreadId: "thr_other_bot_1",
      sourceThread: {
        threadId: "thr_other_bot_1",
        botId: "other-bot-m2",
        title: "Cross Bot Thread",
        kind: "human",
        isPrimary: true,
        pinned: false,
        lifecycleState: "active",
        archivedAt: null,
        archivedReason: null,
        autoArchiveAt: null,
        relation: "source",
      },
      linkedThreads: [
        {
          threadId: "thr_other_bot_1",
          botId: "other-bot-m2",
          title: "Cross Bot Thread",
          kind: "human",
          isPrimary: true,
          pinned: false,
          lifecycleState: "active",
          archivedAt: null,
          archivedReason: null,
          autoArchiveAt: null,
          relation: "source",
        },
      ],
    });
    let panelRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      panelRenderer = TestRenderer.create(
        <BotTasksPanel
          theme={TEST_THEME}
          hostEntry={{
            ...reg.entry,
            listBotTasks: async () => ({
              hostId: "m4",
              tasks: [crossBotTask],
              counts: {
                total: 1,
                active: 1,
                pending: 1,
                inProgress: 0,
                waiting: 0,
                blocked: 0,
                done: 0,
                cancelled: 0,
                driftAlert: 0,
                pendingConfirm: 0,
                waitingPermission: 0,
              },
              nextCursor: null,
            }),
          }}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          canEdit={false}
          threads={[activeThr]}
          archivedThreads={[]}
          onSwitchToThread={(tid) => switchedSameBot.push(tid)}
        />,
      );
    });
    await flushUi();
    expect(
      panelRenderer.root.findAll((n) => n.props?.testID === "bot-task-linked-thread-tsk_m3_cross"),
    ).toHaveLength(0);
    await act(async () => {
      panelRenderer.root
        .find(
          (n) =>
            n.type === Pressable &&
            n.props?.testID === "bot-tasks-thread-group-open-thr_other_bot_1",
        )
        .props.onPress();
    });
    expect(switchedSameBot).toEqual([]);
    expect(openWorkbenchCalls).toEqual([
      {
        hostId: "m4",
        botId: "other-bot-m2",
        botName: "Other Bot",
        threadId: "thr_other_bot_1",
        actorMemberId: "jerry",
      },
    ]);
    await act(async () => panelRenderer.unmount());
    reg.dispose();
  });

  it("tiers pending_confirm (neutral), needs_review (red), and waitingPermission (red) in BotTasksPanel and Workbench tabs", async () => {
    setPlatformOs("ios");
    resetSidebarPreferencesForTests();
    const listInputs: Array<Record<string, unknown>> = [];

    const permTask = makeTask({
      taskId: "tsk_perm_ui",
      title: "Needs Approval Subagent",
      status: "in_progress",
      driftState: "none",
      driftReason: null,
      sourceThreadId: "thr_perm",
      executionSummary: {
        activeCount: 1,
        terminalCount: 0,
        failedCount: 0,
        lastTerminalAt: null,
        links: [
          {
            linkId: "lnk_p1",
            kind: "agent",
            targetId: "ag_p1",
            relation: "executes",
            targetBotId: "conductor-1",
            workspaceId: "ws-1",
            label: "Worker",
            runtimeStatus: "waiting_permission",
            pendingPermissions: 2,
          },
        ],
      },
    });
    const confirmTask = makeTask({
      taskId: "tsk_confirm_ui",
      title: "Clean Finished Subagent",
      status: "in_progress",
      driftState: "pending_confirm",
      driftReason: "execution_finished_unconfirmed",
      sourceThreadId: "thr_confirm",
    });

    const reg = registerTeamCollabHost(
      makeBaseHostInput({
        listBotTasks: async (input) => {
          listInputs.push((input ?? {}) as Record<string, unknown>);
          return {
            hostId: "m4",
            tasks: [permTask, confirmTask],
            counts: {
              total: 2,
              active: 2,
              pending: 0,
              inProgress: 2,
              waiting: 0,
              blocked: 0,
              done: 0,
              cancelled: 0,
              driftAlert: 0,
              pendingConfirm: 1,
              waitingPermission: 1,
            },
            nextCursor: null,
          };
        },
      }),
    );

    let panelRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      panelRenderer = TestRenderer.create(
        <BotTasksPanel
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          canEdit
          onSwitchToThread={() => {}}
        />,
      );
    });
    await flushUi();

    const driftChip = panelRenderer.root.find((n) => n.props?.testID === "bot-tasks-filter-drift");
    expect(StyleSheet.flatten(driftChip.props.style)?.borderColor).toBe(
      TEST_THEME.colors.statusDanger,
    );
    await act(async () => {
      driftChip.props.onPress();
    });
    await flushUi();
    expect(listInputs.at(-1)).toMatchObject({
      driftStates: ["needs_review", "pending_confirm"],
      includeWaitingPermission: true,
      includeClosed: false,
    });

    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-permission-alert-tsk_perm_ui"),
    ).toHaveLength(1);
    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-pending-confirm-tsk_confirm_ui"),
    ).toHaveLength(1);
    expect(
      panelRenderer.root.findAll((n) => n.props?.testID === "bot-task-drift-alert-tsk_confirm_ui"),
    ).toHaveLength(0);
    const confirmCard = panelRenderer.root.find(
      (n) => n.props?.testID === "bot-task-item-tsk_confirm_ui",
    );
    const confirmCardStyle = StyleSheet.flatten(confirmCard.props.style) as Record<string, unknown>;
    expect(confirmCardStyle.borderWidth).toBe(0);
    expect(confirmCardStyle.borderColor).toBeUndefined();
    expect(confirmCardStyle.borderLeftWidth).toBe(3);
    expect(confirmCardStyle.borderLeftColor).toBe(TEST_THEME.colors.statusWarning);

    await act(async () => {
      panelRenderer.unmount();
    });
    reg.dispose();

    // Workbench red dot stays OFF when only pendingConfirmTaskCount > 0, ON when waitingPermissionTaskCount > 0
    const wbPendingOnlyReg = registerTeamCollabHost(
      makeBaseHostInput({
        listBots: async () => ({
          hostId: "m4",
          bots: [
            {
              ...SAMPLE_BOT_SUMMARY,
              activeTaskCount: 1,
              driftAlertTaskCount: 0,
              pendingConfirmTaskCount: 1,
              waitingPermissionTaskCount: 0,
            },
          ],
        }),
        getBot: async () => ({
          found: true,
          summary: {
            ...SAMPLE_BOT_SUMMARY,
            activeTaskCount: 1,
            driftAlertTaskCount: 0,
            pendingConfirmTaskCount: 1,
            waitingPermissionTaskCount: 0,
          },
        }),
        readBotBrain: async () => ({
          bot: SAMPLE_BOT_SUMMARY.bot,
          hostId: "m4",
          canEdit: true,
          soulMarkdown: "# Soul",
          coreMemoryMarkdown: "- Check CI",
          coreMemoryBytes: 10,
          memoryDocs: [],
          mcpTemplates: [],
          configuredSecretKeys: [],
          threads: SAMPLE_BOT_SUMMARY.threads,
          archivedThreads: [],
          evolutionProposals: [],
          skills: [],
          recentRuns: [],
        }),
        listBotTasks: async () => ({
          hostId: "m4",
          tasks: [confirmTask],
          counts: {
            total: 1,
            active: 1,
            pending: 0,
            inProgress: 1,
            waiting: 0,
            blocked: 0,
            done: 0,
            cancelled: 0,
            driftAlert: 0,
            pendingConfirm: 1,
            waitingPermission: 0,
          },
          nextCursor: null,
        }),
      }),
    );

    let wbRenderer!: TestRenderer.ReactTestRenderer;
    updateSidebarPreferences({ botWorkbenchInspectorOpen: true });
    await act(async () => {
      wbRenderer = TestRenderer.create(
        <BotWorkbenchScreen
          theme={TEST_THEME}
          layout={{ compact: false, platform: "ios", width: 1280, height: 800 } as never}
          host={{ id: "m4", label: "m4" } as never}
          params={{ hostId: "m4", botId: SAMPLE_BOT_SUMMARY.bot.id, actorMemberId: "jerry" }}
          navigation={{ openWorkspace: () => {}, openAgent: () => {} } as never}
        />,
      );
    });
    await flushUi();
    expect(
      wbRenderer.root.findAll((n) => n.props?.testID === "bot-workbench-inspector-drift-dot"),
    ).toHaveLength(0);
    expect(
      wbRenderer.root.findAll((n) => n.props?.testID === "bot-workbench-tasks-drift-dot"),
    ).toHaveLength(0);
    await act(async () => {
      wbRenderer.unmount();
    });
    wbPendingOnlyReg.dispose();

    const wbPermReg = registerTeamCollabHost(
      makeBaseHostInput({
        listBots: async () => ({
          hostId: "m4",
          bots: [
            {
              ...SAMPLE_BOT_SUMMARY,
              activeTaskCount: 1,
              driftAlertTaskCount: 0,
              pendingConfirmTaskCount: 0,
              waitingPermissionTaskCount: 1,
            },
          ],
        }),
        getBot: async () => ({
          found: true,
          summary: {
            ...SAMPLE_BOT_SUMMARY,
            activeTaskCount: 1,
            driftAlertTaskCount: 0,
            pendingConfirmTaskCount: 0,
            waitingPermissionTaskCount: 1,
          },
        }),
        readBotBrain: async () => ({
          bot: SAMPLE_BOT_SUMMARY.bot,
          hostId: "m4",
          canEdit: true,
          soulMarkdown: "# Soul",
          coreMemoryMarkdown: "- Check CI",
          coreMemoryBytes: 10,
          memoryDocs: [],
          mcpTemplates: [],
          configuredSecretKeys: [],
          threads: SAMPLE_BOT_SUMMARY.threads,
          archivedThreads: [],
          evolutionProposals: [],
          skills: [],
          recentRuns: [],
        }),
        listBotTasks: async () => ({
          hostId: "m4",
          tasks: [permTask],
          counts: {
            total: 1,
            active: 1,
            pending: 0,
            inProgress: 1,
            waiting: 0,
            blocked: 0,
            done: 0,
            cancelled: 0,
            driftAlert: 0,
            pendingConfirm: 0,
            waitingPermission: 1,
          },
          nextCursor: null,
        }),
      }),
    );

    await act(async () => {
      wbRenderer = TestRenderer.create(
        <BotWorkbenchScreen
          theme={TEST_THEME}
          layout={{ compact: false, platform: "ios", width: 1280, height: 800 } as never}
          host={{ id: "m4", label: "m4" } as never}
          params={{ hostId: "m4", botId: SAMPLE_BOT_SUMMARY.bot.id, actorMemberId: "jerry" }}
          navigation={{ openWorkspace: () => {}, openAgent: () => {} } as never}
        />,
      );
    });
    await flushUi();
    expect(
      wbRenderer.root.findAll((n) => n.props?.testID === "bot-workbench-inspector-drift-dot"),
    ).toHaveLength(1);
    expect(
      wbRenderer.root.findAll((n) => n.props?.testID === "bot-workbench-tasks-drift-dot"),
    ).toHaveLength(1);
    await act(async () => {
      wbRenderer.unmount();
    });
    wbPermReg.dispose();
  });

  it("renders dismissible lingering banner on terminal task close and triggers opt-in archive", async () => {
    setPlatformOs("ios");
    const updateCalls: Array<Record<string, unknown>> = [];
    const activeTask = makeTask({
      taskId: "tsk_linger_ui",
      title: "Close With Active Child",
      status: "in_progress",
      sourceThreadId: null,
    });

    const reg = registerTeamCollabHost(
      makeBaseHostInput({
        listBotTasks: async () => ({
          hostId: "m4",
          tasks: [activeTask],
          counts: {
            total: 1,
            active: 1,
            pending: 0,
            inProgress: 1,
            waiting: 0,
            blocked: 0,
            done: 0,
            cancelled: 0,
            driftAlert: 0,
            pendingConfirm: 0,
            waitingPermission: 0,
          },
          nextCursor: null,
        }),
        updateBotTask: async (input) => {
          updateCalls.push(input as unknown as Record<string, unknown>);
          if (input.archiveLingeringAgents) {
            return {
              ok: true,
              task: { ...activeTask, status: "done" },
              lingeringAgents: [
                {
                  agentId: "ag_wait_1",
                  title: "Permission Child",
                  workspaceId: "ws-1",
                  runtimeStatus: "waiting_permission",
                  linkKind: "agent",
                  taskId: activeTask.taskId,
                  archived: true,
                  protectedReason: null,
                },
                {
                  agentId: "ag_shared_1",
                  title: "Shared Child",
                  workspaceId: "ws-1",
                  runtimeStatus: "running",
                  linkKind: "agent",
                  taskId: activeTask.taskId,
                  archived: false,
                  protectedReason: "shared_with_active_task",
                },
              ],
            };
          }
          return {
            ok: true,
            task: { ...activeTask, status: "done" },
            lingeringAgents: [
              {
                agentId: "ag_wait_1",
                title: "Permission Child",
                workspaceId: "ws-1",
                runtimeStatus: "waiting_permission",
                linkKind: "agent",
                taskId: activeTask.taskId,
                archived: false,
                protectedReason: null,
              },
              {
                agentId: "ag_shared_1",
                title: "Shared Child",
                workspaceId: "ws-1",
                runtimeStatus: "running",
                linkKind: "agent",
                taskId: activeTask.taskId,
                archived: false,
                protectedReason: "shared_with_active_task",
              },
            ],
          };
        },
      }),
    );

    let panelRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      panelRenderer = TestRenderer.create(
        <BotTasksPanel
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          canEdit
        />,
      );
    });
    await flushUi();

    await act(async () => {
      panelRenderer.root
        .find((n) => n.props?.testID === "bot-task-more-btn-tsk_linger_ui")
        .props.onPress();
    });
    await act(async () => {
      await panelRenderer.root
        .find((n) => n.props?.testID === "bot-task-menu-done-btn-tsk_linger_ui")
        .props.onPress();
    });
    await flushUi();

    const banner = findAllByTestIdUnique(panelRenderer.root, "bot-tasks-lingering-banner");
    expect(banner).toHaveLength(1);
    const archiveBtn = findAllByTestIdUnique(panelRenderer.root, "bot-tasks-lingering-archive-btn");
    expect(archiveBtn).toHaveLength(1);

    await act(async () => {
      archiveBtn[0]!.props.onPress();
    });
    await flushUi();
    expect(updateCalls.at(-1)).toMatchObject({
      taskId: "tsk_linger_ui",
      archiveLingeringAgents: true,
    });
    // Only protected agent remains; archive button disappears, dismiss works
    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-tasks-lingering-archive-btn"),
    ).toHaveLength(0);
    await act(async () => {
      panelRenderer.root
        .find((n) => n.props?.testID === "bot-tasks-lingering-dismiss-btn")
        .props.onPress();
    });
    expect(
      panelRenderer.root.findAll((n) => n.props?.testID === "bot-tasks-lingering-banner"),
    ).toHaveLength(0);

    await act(async () => {
      panelRenderer.unmount();
    });
    reg.dispose();
  });

  it("guards lingering banner against bot switch, late dismiss override, and surfaces archive failure/live_unavailable errors", async () => {
    setPlatformOs("ios");
    toastMocks.error.mockClear();
    const botA = SAMPLE_BOT_SUMMARY.bot;
    const botB = { ...SAMPLE_BOT_SUMMARY.bot, id: "bot-b", name: "Bot B" };
    const taskA = makeTask({
      taskId: "tsk_race_a",
      ownerBotId: botA.id,
      title: "Race Task A",
      status: "in_progress",
      sourceThreadId: null,
    });

    let resolvePendingUpdate!: (val: {
      ok: boolean;
      task: BotTaskRecord;
      lingeringAgents?: Array<{
        agentId: string;
        title: string | null;
        workspaceId: string | null;
        runtimeStatus: "running" | "unknown";
        linkKind: "agent";
        taskId: string;
        archived: boolean;
        protectedReason: "live_unavailable" | null;
        error?: string | null;
      }>;
    }) => void;

    const reg = registerTeamCollabHost(
      makeBaseHostInput({
        listBotTasks: async (input) => ({
          hostId: "m4",
          tasks: input?.botId === botA.id ? [taskA] : [],
          counts: {
            total: input?.botId === botA.id ? 1 : 0,
            active: input?.botId === botA.id ? 1 : 0,
            pending: 0,
            inProgress: input?.botId === botA.id ? 1 : 0,
            waiting: 0,
            blocked: 0,
            done: 0,
            cancelled: 0,
            driftAlert: 0,
            pendingConfirm: 0,
            waitingPermission: 0,
          },
          nextCursor: null,
        }),
        updateBotTask: () =>
          new Promise((resolve) => {
            resolvePendingUpdate = resolve;
          }),
      }),
    );

    let panelRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      panelRenderer = TestRenderer.create(
        <BotTasksPanel
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={botA}
          actorMemberId="jerry"
          canEdit
        />,
      );
    });
    await flushUi();

    // 1. Slow status update during bot switch does NOT leak lingering banner onto Bot B
    await act(async () => {
      panelRenderer.root
        .find((n) => n.props?.testID === "bot-task-more-btn-tsk_race_a")
        .props.onPress();
    });
    await act(async () => {
      panelRenderer.root
        .find((n) => n.props?.testID === "bot-task-menu-done-btn-tsk_race_a")
        .props.onPress();
    });
    await act(async () => {
      panelRenderer.update(
        <BotTasksPanel
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={botB}
          actorMemberId="jerry"
          canEdit
        />,
      );
    });
    await flushUi();
    await act(async () => {
      resolvePendingUpdate({
        ok: true,
        task: { ...taskA, status: "done" },
        lingeringAgents: [
          {
            agentId: "ag_late_a",
            title: "Late Agent A",
            workspaceId: "ws-1",
            runtimeStatus: "running",
            linkKind: "agent",
            taskId: taskA.taskId,
            archived: false,
            protectedReason: null,
          },
        ],
      });
    });
    await flushUi();
    expect(
      panelRenderer.root.findAll((n) => n.props?.testID === "bot-tasks-lingering-banner"),
    ).toHaveLength(0);

    // 2. Switch back to Bot A, open banner, start archive, click Dismiss while in-flight -> late response does NOT reopen
    await act(async () => {
      panelRenderer.update(
        <BotTasksPanel
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={botA}
          actorMemberId="jerry"
          canEdit
        />,
      );
    });
    await flushUi();
    await act(async () => {
      panelRenderer.root
        .find((n) => n.props?.testID === "bot-task-more-btn-tsk_race_a")
        .props.onPress();
    });
    await act(async () => {
      panelRenderer.root
        .find((n) => n.props?.testID === "bot-task-menu-done-btn-tsk_race_a")
        .props.onPress();
    });
    await act(async () => {
      resolvePendingUpdate({
        ok: true,
        task: { ...taskA, status: "done" },
        lingeringAgents: [
          {
            agentId: "ag_dismiss_race",
            title: "Dismiss Race Child",
            workspaceId: "ws-1",
            runtimeStatus: "running",
            linkKind: "agent",
            taskId: taskA.taskId,
            archived: false,
            protectedReason: null,
          },
        ],
      });
    });
    await flushUi();
    expect(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-lingering-banner")).toHaveLength(1);

    await act(async () => {
      panelRenderer.root
        .find((n) => n.props?.testID === "bot-tasks-lingering-archive-btn")
        .props.onPress();
    });
    await act(async () => {
      panelRenderer.root
        .find((n) => n.props?.testID === "bot-tasks-lingering-dismiss-btn")
        .props.onPress();
    });
    await act(async () => {
      resolvePendingUpdate({
        ok: true,
        task: { ...taskA, status: "done" },
        lingeringAgents: [
          {
            agentId: "ag_dismiss_race",
            title: "Dismiss Race Child",
            workspaceId: "ws-1",
            runtimeStatus: "running",
            linkKind: "agent",
            taskId: taskA.taskId,
            archived: false,
            protectedReason: null,
            error: "timeout",
          },
        ],
      });
    });
    await flushUi();
    expect(
      panelRenderer.root.findAll((n) => n.props?.testID === "bot-tasks-lingering-banner"),
    ).toHaveLength(0);

    // 3. All-failed / live_unavailable archive keeps banner visible, shows reason/error, and calls toast.error
    await act(async () => {
      panelRenderer.root
        .find((n) => n.props?.testID === "bot-task-more-btn-tsk_race_a")
        .props.onPress();
    });
    await act(async () => {
      panelRenderer.root
        .find((n) => n.props?.testID === "bot-task-menu-done-btn-tsk_race_a")
        .props.onPress();
    });
    await act(async () => {
      resolvePendingUpdate({
        ok: true,
        task: { ...taskA, status: "done" },
        lingeringAgents: [
          {
            agentId: "ag_fail_ui",
            title: "Fail UI Child",
            workspaceId: "ws-1",
            runtimeStatus: "running",
            linkKind: "agent",
            taskId: taskA.taskId,
            archived: false,
            protectedReason: null,
          },
        ],
      });
    });
    await flushUi();
    await act(async () => {
      panelRenderer.root
        .find((n) => n.props?.testID === "bot-tasks-lingering-archive-btn")
        .props.onPress();
    });
    await act(async () => {
      resolvePendingUpdate({
        ok: true,
        task: { ...taskA, status: "done" },
        lingeringAgents: [
          {
            agentId: "ag_fail_ui",
            title: "Fail UI Child",
            workspaceId: "ws-1",
            runtimeStatus: "unknown",
            linkKind: "agent",
            taskId: taskA.taskId,
            archived: false,
            protectedReason: "live_unavailable",
          },
        ],
      });
    });
    await flushUi();
    const bannerAfterFail = findAllByTestIdUnique(panelRenderer.root, "bot-tasks-lingering-banner");
    expect(bannerAfterFail).toHaveLength(1);
    expect(collectText(bannerAfterFail[0]!)).toContain("live_unavailable");
    expect(toastMocks.error).toHaveBeenCalledWith(
      expect.stringContaining("bots.tasksLingeringArchiveFailedToast"),
    );

    await act(async () => {
      panelRenderer.unmount();
    });
    reg.dispose();
  });

  it("Batch 4.1: switches Received/Outbound direction with stale loadSeq guard, honors tasksDirection focus routing, and navigates bidirectionally across Bots", async () => {
    setPlatformOs("ios");
    const listCalls: Array<Record<string, unknown>> = [];
    const openWorkbenchCalls: Array<Record<string, unknown>> = [];

    const receivedTask = makeTask({
      taskId: "tsk_recv_1",
      title: "Inbound From Alpha",
      requesterKind: "bot",
      requesterId: "bot:alpha-bot",
      parentTaskId: "tsk_alpha_parent",
      rootTaskId: "tsk_alpha_parent",
      executorKind: "self",
      executorKinds: ["self"],
    });
    const outboundTask = makeTask({
      taskId: "tsk_out_1",
      title: "Delegated To Beta",
      requesterKind: "member",
      requesterId: "jerry",
      ownerBotId: SAMPLE_BOT_SUMMARY.bot.id,
      rootTaskId: "tsk_out_1",
      rootTaskTitle: "Launch Flow Root",
      executorKind: "bot",
      executorKinds: ["bot", "agent"],
      executorTargetLabel: "Beta Bot",
      links: [
        {
          linkId: "lnk_out_del",
          taskId: "tsk_out_1",
          kind: "delegation",
          targetId: "del_1",
          hostId: "m4",
          workspaceId: null,
          targetBotId: "beta-bot",
          relation: "delegates",
          label: "Beta Bot",
          createdAt: "2026-12-22T00:00:00.000Z",
        },
      ],
    });

    let resolveSlowReceived!: (val: {
      hostId: string;
      tasks: BotTaskRecord[];
      counts: {
        total: number;
        active: number;
        pending: number;
        inProgress: number;
        waiting: number;
        blocked: number;
        done: number;
        cancelled: number;
        driftAlert: number;
        pendingConfirm: number;
        waitingPermission: number;
        receivedActive: number;
        outboundActive: number;
      };
      legacyUnlinkedDelegations: [];
      nextCursor: null;
    }) => void;
    let firstCall = true;

    const reg = registerTeamCollabHost(
      makeBaseHostInput({
        openBotWorkbench: (params) => {
          openWorkbenchCalls.push(params as unknown as Record<string, unknown>);
        },
        listBotTasks: async (input) => {
          listCalls.push((input ?? {}) as Record<string, unknown>);
          if (firstCall) {
            firstCall = false;
            return await new Promise((resolve) => {
              resolveSlowReceived = resolve;
            });
          }
          const isOut = input?.direction === "outbound";
          return {
            hostId: "m4",
            tasks: isOut ? [outboundTask] : [receivedTask],
            counts: {
              total: 2,
              active: 1,
              pending: 1,
              inProgress: 0,
              waiting: 0,
              blocked: 0,
              done: 0,
              cancelled: 0,
              driftAlert: 0,
              pendingConfirm: 0,
              waitingPermission: 0,
              receivedActive: 1,
              outboundActive: 1,
            },
            legacyUnlinkedDelegations: [],
            nextCursor: null,
          };
        },
      }),
    );

    let panelRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      panelRenderer = TestRenderer.create(
        <BotTasksPanel
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          canEdit
        />,
      );
    });

    // Switch immediately to Outbound before slow Received resolves
    await act(async () => {
      panelRenderer.root
        .find((n) => n.props?.testID === "bot-tasks-direction-outbound")
        .props.onPress();
    });
    await flushUi();
    expect(listCalls.at(-1)?.direction).toBe("outbound");
    expect(findAllByTestIdUnique(panelRenderer.root, "bot-task-item-tsk_out_1")).toHaveLength(1);

    // Late Received response MUST be ignored
    await act(async () => {
      resolveSlowReceived({
        hostId: "m4",
        tasks: [receivedTask],
        counts: {
          total: 1,
          active: 1,
          pending: 1,
          inProgress: 0,
          waiting: 0,
          blocked: 0,
          done: 0,
          cancelled: 0,
          driftAlert: 0,
          pendingConfirm: 0,
          waitingPermission: 0,
          receivedActive: 1,
          outboundActive: 1,
        },
        legacyUnlinkedDelegations: [],
        nextCursor: null,
      });
    });
    await flushUi();
    expect(
      panelRenderer.root.findAll((n) => n.props?.testID === "bot-task-item-tsk_recv_1"),
    ).toHaveLength(0);
    expect(findAllByTestIdUnique(panelRenderer.root, "bot-task-item-tsk_out_1")).toHaveLength(1);

    // Jump to target Bot from Outbound task
    await act(async () => {
      panelRenderer.root
        .find((n) => n.type === Pressable && n.props?.testID === "bot-task-jump-target-tsk_out_1")
        .props.onPress();
    });
    expect(openWorkbenchCalls.at(-1)).toEqual(
      expect.objectContaining({
        hostId: "m4",
        botId: "beta-bot",
        inspectorTab: "tasks",
        tasksDirection: "received",
        focusTaskId: "tsk_out_1",
      }),
    );

    // Switch to Received and jump back to caller Bot
    await act(async () => {
      panelRenderer.root
        .find((n) => n.props?.testID === "bot-tasks-direction-received")
        .props.onPress();
    });
    await flushUi();
    await act(async () => {
      panelRenderer.root
        .find((n) => n.type === Pressable && n.props?.testID === "bot-task-jump-caller-tsk_recv_1")
        .props.onPress();
    });
    expect(openWorkbenchCalls.at(-1)).toEqual(
      expect.objectContaining({
        hostId: "m4",
        botId: "alpha-bot",
        inspectorTab: "tasks",
        tasksDirection: "outbound",
        focusTaskId: "tsk_alpha_parent",
      }),
    );

    await act(async () => {
      panelRenderer.unmount();
    });

    // BotWorkbenchScreen honors params.tasksDirection and live requestFocusBotTask direction
    const wbReg = registerTeamCollabHost(
      makeBaseHostInput({
        getBot: async () => ({ found: true, summary: SAMPLE_BOT_SUMMARY }),
        readBotBrain: async () => ({
          bot: SAMPLE_BOT_SUMMARY.bot,
          hostId: "m4",
          canEdit: true,
          soulMarkdown: "# Soul",
          coreMemoryMarkdown: "",
          coreMemoryBytes: 0,
          memoryDocs: [],
          mcpTemplates: [],
          configuredSecretKeys: [],
          threads: SAMPLE_BOT_SUMMARY.threads,
          archivedThreads: [],
          evolutionProposals: [],
          skills: [],
          recentRuns: [],
        }),
        listBotTasks: async (input) => {
          listCalls.push((input ?? {}) as Record<string, unknown>);
          return {
            hostId: "m4",
            tasks: input?.direction === "outbound" ? [outboundTask] : [receivedTask],
            counts: {
              total: 2,
              active: 1,
              pending: 1,
              inProgress: 0,
              waiting: 0,
              blocked: 0,
              done: 0,
              cancelled: 0,
              driftAlert: 0,
              pendingConfirm: 0,
              waitingPermission: 0,
              receivedActive: 1,
              outboundActive: 1,
            },
            legacyUnlinkedDelegations: [],
            nextCursor: null,
          };
        },
      }),
    );
    updateSidebarPreferences({ botWorkbenchInspectorOpen: true });
    let wbRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      wbRenderer = TestRenderer.create(
        <BotWorkbenchScreen
          theme={TEST_THEME}
          layout={{ compact: false, platform: "ios", width: 1280, height: 800 } as never}
          host={{ id: "m4", label: "m4" } as never}
          params={{
            hostId: "m4",
            botId: SAMPLE_BOT_SUMMARY.bot.id,
            actorMemberId: "jerry",
            inspectorTab: "tasks",
            tasksDirection: "outbound",
          }}
          navigation={{ openWorkspace: () => {}, openAgent: () => {} } as never}
        />,
      );
    });
    await flushUi();
    expect(findAllByTestIdUnique(wbRenderer.root, "bot-task-item-tsk_out_1")).toHaveLength(1);
    await act(async () => {
      wbRenderer.unmount();
    });
    wbReg.dispose();
    reg.dispose();
  });

  it("Batch 4.2: groups Received by source thread with trigger sources & runtime state, groups Outbound by rootTaskId, and handles collapsible Unattached Legacy Delegations + Attach to Root", async () => {
    setPlatformOs("ios");
    const ts = "2026-12-22T09:00:00.000Z";
    const switchedThreads: string[] = [];
    const updateCalls: Array<Record<string, unknown>> = [];

    const makeBrief = (
      threadId: string,
      title: string,
      kind: "human" | "delegation" | "schedule",
    ) => ({
      threadId,
      botId: SAMPLE_BOT_SUMMARY.bot.id,
      title,
      kind,
      isPrimary: false,
      pinned: false,
      lifecycleState: "active" as const,
      archivedAt: null,
      archivedReason: null,
      autoArchiveAt: null,
      relation: "source" as const,
    });

    const userTask = makeTask({
      taskId: "tsk_grp_user",
      title: "User Task",
      sourceThreadId: "thr_user",
      sourceThread: makeBrief("thr_user", "User Chat", "human"),
      linkedThreads: [makeBrief("thr_user", "User Chat", "human")],
      requesterKind: "member",
    });
    const delTask = makeTask({
      taskId: "tsk_grp_del",
      title: "Delegated Task",
      sourceThreadId: "thr_del",
      sourceThread: makeBrief("thr_del", "Delegate Thread", "delegation"),
      linkedThreads: [makeBrief("thr_del", "Delegate Thread", "delegation")],
      requesterKind: "bot",
      requesterId: "bot:caller-bot",
    });
    const schedTask = makeTask({
      taskId: "tsk_grp_sched",
      title: "Nightly Cron Task",
      sourceThreadId: "thr_sched",
      sourceThread: makeBrief("thr_sched", "Cron Thread", "schedule"),
      linkedThreads: [makeBrief("thr_sched", "Cron Thread", "schedule")],
      requesterKind: "schedule",
    });
    const evtTask = makeTask({
      taskId: "tsk_grp_evt",
      title: "Webhook Event Task",
      sourceThreadId: "thr_evt",
      sourceThread: makeBrief("thr_evt", "Event Thread", "schedule"),
      linkedThreads: [makeBrief("thr_evt", "Event Thread", "schedule")],
      requesterKind: "event",
    });

    const rootA = makeTask({
      taskId: "tsk_root_a",
      rootTaskId: "tsk_root_a",
      rootTaskTitle: "Cutover Root",
      title: "Cutover Root",
      outboundGroupKind: "root",
      executorKind: "bot",
      executorKinds: ["bot"],
    });
    const legacyO2 = makeTask({
      taskId: "tsk_legacy_o2",
      rootTaskId: "tsk_legacy_o2",
      title: "Orphan O2 Task",
      outboundGroupKind: "unattached_legacy",
      executorKind: "bot",
      executorKinds: ["bot"],
    });
    const legacyO1 = {
      delegationId: "del_legacy_o1",
      callerAgentId: "ag_caller",
      callerWorkspaceId: null,
      callerTitle: null,
      callerBotId: SAMPLE_BOT_SUMMARY.bot.id,
      botId: "target-bot",
      botName: "Target Bot",
      botThreadId: "thr_target_1",
      botAgentId: "ag_target_1",
      actorMemberId: "jerry",
      taskSummary: "Historical unlinked review",
      mode: "auto" as const,
      status: "completed" as const,
      verdict: "approve" as const,
      resultSummary: "Looks good",
      callbackDelivered: true,
      createdAt: ts,
      updatedAt: ts,
      completedAt: ts,
      attemptIndex: 1,
      durationMs: 4200,
    };

    const threadSummaries = [
      {
        threadId: "thr_user",
        botId: SAMPLE_BOT_SUMMARY.bot.id,
        agentId: "ag_u",
        title: "User Chat",
        isPrimary: true,
        kind: "human" as const,
        liveStatus: "running" as const,
        createdByMemberId: "jerry",
        createdAt: ts,
        lastActivityAt: ts,
      },
      {
        threadId: "thr_del",
        botId: SAMPLE_BOT_SUMMARY.bot.id,
        agentId: "ag_d",
        title: "Delegate Thread",
        isPrimary: false,
        kind: "delegation" as const,
        liveStatus: "needs_input" as const,
        createdByMemberId: "jerry",
        createdAt: ts,
        lastActivityAt: ts,
      },
    ];

    const reg = registerTeamCollabHost(
      makeBaseHostInput({
        listBotTasks: async (input) => {
          if (input?.direction === "outbound") {
            return {
              hostId: "m4",
              tasks: [rootA, legacyO2],
              counts: {
                total: 2,
                active: 2,
                pending: 2,
                inProgress: 0,
                waiting: 0,
                blocked: 0,
                done: 0,
                cancelled: 0,
                driftAlert: 0,
                pendingConfirm: 0,
                waitingPermission: 0,
                receivedActive: 4,
                outboundActive: 2,
              },
              legacyUnlinkedDelegations: [legacyO1],
              nextCursor: null,
            };
          }
          return {
            hostId: "m4",
            tasks: [userTask, delTask, schedTask, evtTask],
            counts: {
              total: 4,
              active: 4,
              pending: 4,
              inProgress: 0,
              waiting: 0,
              blocked: 0,
              done: 0,
              cancelled: 0,
              driftAlert: 0,
              pendingConfirm: 0,
              waitingPermission: 0,
              receivedActive: 4,
              outboundActive: 2,
            },
            legacyUnlinkedDelegations: [],
            nextCursor: null,
          };
        },
        updateBotTask: async (input) => {
          updateCalls.push(input as unknown as Record<string, unknown>);
          return { ok: true, task: { ...legacyO2, parentTaskId: input.parentTaskId ?? null } };
        },
      }),
    );

    let panelRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      panelRenderer = TestRenderer.create(
        <BotTasksPanel
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          canEdit
          threads={threadSummaries}
          onSwitchToThread={(tid) => switchedThreads.push(tid)}
        />,
      );
    });
    await flushUi();

    // All 4 trigger sources + live runtime status rendered
    const userHdr = findAllByTestIdUnique(
      panelRenderer.root,
      "bot-tasks-thread-group-open-thr_user",
    )[0]!;
    expect(collectText(userHdr)).toContain("bots.tasksTriggerUser");
    expect(collectText(userHdr)).toContain("botGraph.runtimeStatusRunning");
    await act(async () => {
      userHdr.props.onPress();
    });
    expect(switchedThreads).toEqual(["thr_user"]);

    expect(
      collectText(
        findAllByTestIdUnique(panelRenderer.root, "bot-tasks-thread-group-open-thr_del")[0]!,
      ),
    ).toContain("bots.tasksTriggerDelegation");
    expect(
      collectText(
        findAllByTestIdUnique(panelRenderer.root, "bot-tasks-thread-group-open-thr_sched")[0]!,
      ),
    ).toContain("bots.tasksTriggerSchedule");
    expect(
      collectText(
        findAllByTestIdUnique(panelRenderer.root, "bot-tasks-thread-group-open-thr_evt")[0]!,
      ),
    ).toContain("bots.tasksTriggerEvent");

    // Switch to Outbound -> root group visible, legacy section collapsed by default
    await act(async () => {
      panelRenderer.root
        .find((n) => n.props?.testID === "bot-tasks-direction-outbound")
        .props.onPress();
    });
    await flushUi();
    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-tasks-root-group-toggle-tsk_root_a"),
    ).toHaveLength(1);
    expect(
      panelRenderer.root.findAll((n) => n.props?.testID === "bot-tasks-legacy-group-body"),
    ).toHaveLength(0);

    // Expand legacy group -> Class O2 & Class O1 appear, attach to root works
    await act(async () => {
      panelRenderer.root
        .find((n) => n.props?.testID === "bot-tasks-legacy-group-toggle")
        .props.onPress();
    });
    expect(findAllByTestIdUnique(panelRenderer.root, "bot-task-item-tsk_legacy_o2")).toHaveLength(
      1,
    );
    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-legacy-delegation-del_legacy_o1"),
    ).toHaveLength(1);

    await act(async () => {
      panelRenderer.root
        .find(
          (n) =>
            n.type === Pressable && n.props?.testID === "bot-task-attach-root-btn-tsk_legacy_o2",
        )
        .props.onPress();
    });
    await flushUi();
    expect(findAllByTestIdUnique(panelRenderer.root, "bot-task-attach-root-modal")).toHaveLength(1);
    await act(async () => {
      panelRenderer.root
        .find(
          (n) => n.type === Pressable && n.props?.testID === "bot-task-attach-candidate-tsk_root_a",
        )
        .props.onPress();
    });
    await act(async () => {
      await panelRenderer.root
        .find((n) => n.type === Pressable && n.props?.testID === "bot-task-attach-root-confirm-btn")
        .props.onPress();
    });
    await flushUi();
    expect(updateCalls[0]).toEqual(
      expect.objectContaining({
        actorMemberId: "jerry",
        taskId: "tsk_legacy_o2",
        parentTaskId: "tsk_root_a",
      }),
    );

    // Read-only viewer hides Attach to Root button
    await act(async () => {
      panelRenderer.update(
        <BotTasksPanel
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId={null}
          canEdit={false}
          threads={threadSummaries}
        />,
      );
    });
    await flushUi();
    expect(
      panelRenderer.root.findAll(
        (n) => n.props?.testID === "bot-task-attach-root-btn-tsk_legacy_o2",
      ),
    ).toHaveLength(0);

    await act(async () => {
      panelRenderer.unmount();
    });
    reg.dispose();
  });

  it("Batch 4.3: renders dual-lane progress, Pending Rollup, PR #69 R1 LOW redaction, child chips, 3-section detail with checklist/note/delegations/reopens, read-only guard, and progress_note timeline card", async () => {
    setPlatformOs("ios");
    const ts = "2026-12-22T10:00:00.000Z";
    const updateCalls: Array<Record<string, unknown>> = [];

    const rootTask = makeTask({
      taskId: "tsk_prog_root",
      rootTaskId: "tsk_prog_root",
      title: "Multi-Root Rollup",
      status: "in_progress",
      driftState: "pending_confirm",
      driftReason: "subtree_finished_unconfirmed",
      executorKind: "bot",
      executorKinds: ["bot", "agent"],
      executorTargetLabel: "QA Bot",
      delegationDepth: 2,
      delegationDepthLimitReached: true,
      delegationRunCount: 2,
      reopenCount: 1,
      openspecRef: "step-4b-ui",
      acceptanceCriteria: [
        { id: "ac_1", text: "Verify dual bars", done: false, doneAt: null, doneBy: null },
      ],
      deliverables: [
        {
          deliverableId: "deliv_1",
          taskId: "tsk_prog_root",
          kind: "pr",
          label: "PR #70",
          ref: "https://git.acme.example/acme/app/pull/70",
          createdBy: "jerry",
          createdAt: ts,
        },
      ],
      progress: {
        self: {
          acceptanceTotal: 1,
          acceptanceDone: 0,
          lastNote: { at: ts, by: "jerry", text: "Waiting final sign-off" },
        },
        subtree: {
          total: 4,
          pending: 0,
          inProgress: 0,
          waiting: 0,
          blocked: 2,
          done: 1,
          cancelled: 1,
          failed: 0,
          effectiveTotal: 3,
          blockedReasons: [], // Redacted server payload -> must show generic count only!
          settled: false,
          stuck: true,
        },
        execution: {
          agentActive: 1,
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

    const childTask = makeTask({
      taskId: "tsk_prog_child",
      rootTaskId: "tsk_prog_root",
      parentTaskId: "tsk_prog_root",
      title: "Private-Free Child",
      status: "in_progress",
      progress: {
        self: { acceptanceTotal: 2, acceptanceDone: 1, lastNote: null },
        subtree: {
          total: 1,
          pending: 0,
          inProgress: 1,
          waiting: 0,
          blocked: 0,
          done: 0,
          cancelled: 0,
          failed: 0,
          effectiveTotal: 1,
          blockedReasons: [],
          settled: false,
          stuck: false,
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

    // Ensure private subtask title/reason never leaks even if a stale local object exists
    const privateSecretText = "TOP_SECRET_PRIVATE_SUBTASK_REASON";

    const reg = registerTeamCollabHost(
      makeBaseHostInput({
        listBotTasks: async () => ({
          hostId: "m4",
          tasks: [rootTask, childTask],
          counts: {
            total: 2,
            active: 2,
            pending: 0,
            inProgress: 2,
            waiting: 0,
            blocked: 0,
            done: 0,
            cancelled: 0,
            driftAlert: 0,
            pendingConfirm: 1,
            waitingPermission: 0,
            receivedActive: 2,
            outboundActive: 0,
          },
          legacyUnlinkedDelegations: [],
          nextCursor: null,
        }),
        getBotTask: async ({ taskId }) => ({
          found: true,
          canEdit: true,
          detail: {
            task: taskId === rootTask.taskId ? rootTask : childTask,
            parentTask: null,
            childTasks: [
              {
                taskId: "tsk_prog_child",
                title: "Private-Free Child",
                status: "in_progress",
                ownerBotId: "qa-bot",
                driftState: "none",
              },
            ],
            delegations: [],
            outboundDelegations: [
              {
                delegationId: "del_run_1",
                callerAgentId: "ag_bot_1",
                callerWorkspaceId: null,
                callerTitle: null,
                callerBotId: SAMPLE_BOT_SUMMARY.bot.id,
                callerTaskId: rootTask.taskId,
                botId: "qa-bot",
                botName: "QA Bot",
                botThreadId: "thr_qa_1",
                botAgentId: "ag_qa_1",
                actorMemberId: "jerry",
                taskSummary: "Run smoke checks",
                mode: "auto",
                status: "completed",
                verdict: "approve",
                resultSummary: "All checks green",
                callbackDelivered: true,
                taskId: "tsk_qa_child",
                createdAt: ts,
                updatedAt: ts,
                completedAt: ts,
                attemptIndex: 1,
                durationMs: 12500,
              },
            ],
            completedItems: [
              {
                id: "ci_1",
                source: "deliverable",
                kind: "pr",
                label: "PR #70",
                ref: "https://git.acme.example/acme/app/pull/70",
                taskId: rootTask.taskId,
                createdAt: ts,
                isPriorAttempt: true,
              },
            ],
            events: [
              {
                eventId: "ev_note_1",
                taskId: rootTask.taskId,
                eventKind: "progress_note",
                actorKind: "member",
                actorId: "jerry",
                fromStatus: null,
                toStatus: null,
                fromBotId: null,
                toBotId: null,
                summary: "Waiting final sign-off",
                detailJson: null,
                createdAt: ts,
              },
              {
                eventId: "ev_reopen_1",
                taskId: rootTask.taskId,
                eventKind: "status_changed",
                actorKind: "system",
                actorId: null,
                fromStatus: "done",
                toStatus: "in_progress",
                fromBotId: null,
                toBotId: null,
                summary: "Reopened for regression fix",
                detailJson: JSON.stringify({ reopen: true }),
                createdAt: ts,
              },
            ],
          },
        }),
        updateBotTask: async (input) => {
          updateCalls.push(input as unknown as Record<string, unknown>);
          return { ok: true, task: rootTask };
        },
      }),
    );

    let panelRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      panelRenderer = TestRenderer.create(
        <BotTasksPanel
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          canEdit
        />,
      );
    });
    await flushUi();

    // Primary executor badge + time chip + Pending Rollup + cancelled chip + PR #69 R1 LOW generic blocker
    // Secondary executors and depth-limit stay tucked inside default-collapsed Technical Details
    const rootCard = findAllByTestIdUnique(panelRenderer.root, "bot-task-item-tsk_prog_root")[0]!;
    expect(collectText(rootCard)).toContain("bots.tasksExecutorBotToTarget");
    expect(collectText(rootCard)).not.toContain("bots.tasksExecutorSecondaryAgent");
    expect(
      rootCard.findAll((n) => n.props?.testID === "bot-task-depth-limit-tsk_prog_root"),
    ).toHaveLength(0);
    expect(findAllByTestIdUnique(rootCard, "bot-task-time-tsk_prog_root")).toHaveLength(1);
    expect(findAllByTestIdUnique(rootCard, "bot-task-pending-rollup-tsk_prog_root")).toHaveLength(
      1,
    );
    expect(findAllByTestIdUnique(rootCard, "bot-task-cancelled-chip-tsk_prog_root")).toHaveLength(
      1,
    );
    expect(
      findAllByTestIdUnique(rootCard, "bot-task-subtree-blocker-generic-tsk_prog_root"),
    ).toHaveLength(1);
    expect(
      rootCard.findAll((n) => n.props?.testID === "bot-task-subtree-blocker-tsk_prog_root"),
    ).toHaveLength(0);
    expect(collectText(rootCard)).not.toContain(privateSecretText);

    // Single unified Tasks progress bar + plain-text Runs subtitle
    expect(findAllByTestIdUnique(rootCard, "bot-task-progress-bar-tsk_prog_root")).toHaveLength(1);
    expect(
      findAllByTestIdUnique(rootCard, "bot-task-progress-tasks-label-tsk_prog_root"),
    ).toHaveLength(1);
    expect(
      collectText(
        findAllByTestIdUnique(rootCard, "bot-task-progress-runs-subtitle-tsk_prog_root")[0]!,
      ),
    ).toContain("bots.tasksProgressRunsSubtitle");

    // Child row Self + Subtree chips
    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-progress-child-tsk_prog_child"),
    ).toHaveLength(1);
    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-child-subtree-chip-tsk_prog_child"),
    ).toHaveLength(1);

    // 3-level nested Completed Items toggle and Auto-backfilled jargon are hidden in collapsed state
    expect(
      panelRenderer.root.findAll(
        (n) => n.props?.testID === "bot-task-root-completed-toggle-tsk_prog_root",
      ),
    ).toHaveLength(0);
    expect(collectText(rootCard)).not.toContain("bots.tasksAutoBackfillBadge");

    // Expand full 3-section detail view
    await act(async () => {
      panelRenderer.root
        .find(
          (n) => n.type === Pressable && n.props?.testID === "bot-task-expand-btn-tsk_prog_root",
        )
        .props.onPress();
    });
    await flushUi();
    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-detail-self-tsk_prog_root"),
    ).toHaveLength(1);
    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-detail-subtree-tsk_prog_root"),
    ).toHaveLength(1);
    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-detail-completed-tsk_prog_root"),
    ).toHaveLength(1);
    // History and technical details are collapsed by default
    expect(
      panelRenderer.root.findAll(
        (n) => n.props?.testID === "bot-task-detail-delegations-tsk_prog_root",
      ),
    ).toHaveLength(0);
    expect(
      panelRenderer.root.findAll(
        (n) => n.props?.testID === "bot-task-detail-reopens-tsk_prog_root",
      ),
    ).toHaveLength(0);
    // Expand History -> shows prior delivery & reopen history
    await act(async () => {
      panelRenderer.root
        .find(
          (n) =>
            n.type === Pressable && n.props?.testID === "bot-task-history-toggle-tsk_prog_root",
        )
        .props.onPress();
    });
    await flushUi();
    expect(
      collectText(
        findAllByTestIdUnique(panelRenderer.root, "bot-task-detail-history-tsk_prog_root")[0]!,
      ),
    ).toContain("bots.tasksPriorDeliveryBadge");
    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-detail-reopens-tsk_prog_root"),
    ).toHaveLength(1);
    // Expand Technical details -> shows secondary executor, depth-limit, and delegation runs
    await act(async () => {
      panelRenderer.root
        .find(
          (n) => n.type === Pressable && n.props?.testID === "bot-task-tech-toggle-tsk_prog_root",
        )
        .props.onPress();
    });
    await flushUi();
    expect(
      collectText(
        findAllByTestIdUnique(panelRenderer.root, "bot-task-detail-tech-tsk_prog_root")[0]!,
      ),
    ).toContain("bots.tasksExecutorSecondaryAgent");
    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-depth-limit-tsk_prog_root"),
    ).toHaveLength(1);
    expect(
      findAllByTestIdUnique(panelRenderer.root, "bot-task-detail-delegations-tsk_prog_root"),
    ).toHaveLength(1);

    // Writer can toggle checklist item and submit progress_note
    await act(async () => {
      await panelRenderer.root
        .find(
          (n) =>
            n.type === Pressable &&
            n.props?.testID === "bot-task-criterion-toggle-tsk_prog_root-ac_1",
        )
        .props.onPress();
    });
    await flushUi();
    expect(updateCalls.at(-1)?.acceptanceCriteria).toEqual([
      { id: "ac_1", text: "Verify dual bars", done: true, doneAt: null, doneBy: null },
    ]);

    await act(async () => {
      panelRenderer.root
        .find((n) => n.props?.testID === "bot-task-progress-note-input-tsk_prog_root")
        .props.onChangeText("Smoke checks green");
    });
    await act(async () => {
      await panelRenderer.root
        .find(
          (n) =>
            n.type === Pressable &&
            n.props?.testID === "bot-task-progress-note-submit-tsk_prog_root",
        )
        .props.onPress();
    });
    await flushUi();
    expect(updateCalls.at(-1)).toEqual(
      expect.objectContaining({
        taskId: "tsk_prog_root",
        progressNote: "Smoke checks green",
      }),
    );

    // Zero nested Pressables with detail open
    for (const p of panelRenderer.root.findAll((n) => n.type === Pressable)) {
      expect(p.findAll((n) => n !== p && n.type === Pressable)).toHaveLength(0);
    }

    // Read-only viewer hides checklist toggle & progress_note controls
    await act(async () => {
      panelRenderer.update(
        <BotTasksPanel
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId={null}
          canEdit={false}
        />,
      );
    });
    await flushUi();
    expect(
      panelRenderer.root.findAll(
        (n) => n.props?.testID === "bot-task-criterion-toggle-tsk_prog_root-ac_1",
      ),
    ).toHaveLength(0);
    expect(
      panelRenderer.root.findAll(
        (n) => n.props?.testID === "bot-task-progress-note-input-tsk_prog_root",
      ),
    ).toHaveLength(0);
    expect(
      panelRenderer.root.findAll(
        (n) => n.props?.testID === "bot-task-progress-note-submit-tsk_prog_root",
      ),
    ).toHaveLength(0);

    await act(async () => {
      panelRenderer.unmount();
    });
    reg.dispose();

    // BotTaskTimelineCard renders progress_note compactly in a single row without nested Pressables
    let cardRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      cardRenderer = TestRenderer.create(
        <BotTaskTimelineCard
          theme={TEST_THEME}
          layout={{ compact: false, platform: "ios", width: 800, height: 600 } as never}
          host={{ id: "m4", label: "m4" } as never}
          agentId="ag_bot_1"
          timestamp={new Date()}
          item={{
            type: "plugin",
            kind: TEAM_COLLAB_BOT_TASK_TIMELINE_KIND,
            version: TEAM_COLLAB_BOT_TASK_TIMELINE_VERSION,
            data: {
              taskId: "tsk_note_1",
              rootTaskId: "tsk_note_1",
              botId: "conductor-1",
              title: "Release cutover",
              action: "progress_note",
              status: "in_progress",
              priority: "normal",
              autoCreated: false,
              summarySnippet: "Build green on staging",
              blockedReason: null,
              deliverablesPreview: [],
              eventAt: ts,
            },
          }}
        />,
      );
    });
    const notePressables = cardRenderer.root.findAll((n) => n.type === Pressable);
    expect(notePressables).toHaveLength(2);
    for (const p of notePressables) {
      expect(p.findAll((n) => n !== p && n.type === Pressable)).toHaveLength(0);
    }
    expect(collectText(cardRenderer.root)).toContain("bots.taskCardActionProgressNote");
    expect(collectText(cardRenderer.root)).toContain("Release cutover · Build green on staging");
    expect(collectText(cardRenderer.root)).not.toContain("tsk_note_1");
    await act(async () => {
      cardRenderer.unmount();
    });
  });

  it("Batch 4.4: migrates acceptanceCriteria union reading, dirty compare, round-trip preservation, and explicit clear in BotTaskEditorModal", async () => {
    setPlatformOs("ios");
    expect(
      extractCriterionTextList([
        "Legacy item",
        { id: "ac_obj", text: "Object item", done: true },
        { text: "  Trimmed item  " },
      ]),
    ).toEqual(["Legacy item", "Object item", "Trimmed item"]);

    expect(
      mapCriterionLinesPreservingState(
        ["Object item", "Brand new line"],
        [
          {
            id: "ac_obj",
            text: "Object item",
            done: true,
            doneAt: "2026-12-20T08:00:00.000Z",
            doneBy: "jerry",
          },
          { id: "ac_old", text: "Removed line", done: false, doneAt: null, doneBy: null },
        ],
      ),
    ).toEqual([
      {
        id: "ac_obj",
        text: "Object item",
        done: true,
        doneAt: "2026-12-20T08:00:00.000Z",
        doneBy: "jerry",
      },
      { text: "Brand new line", done: false },
    ]);

    const updateCalls: Array<Record<string, unknown>> = [];
    const reg = registerTeamCollabHost(
      makeBaseHostInput({
        updateBotTask: async (input) => {
          updateCalls.push(input as unknown as Record<string, unknown>);
          return { ok: true, task: makeTask({ taskId: input.taskId }) };
        },
      }),
    );

    const mixedTask = makeTask({
      taskId: "tsk_ac_union",
      title: "Union Criteria Task",
      acceptanceCriteria: [
        "Legacy text line" as unknown as BotTaskRecord["acceptanceCriteria"][number],
        {
          id: "ac_keep",
          text: "Checked criterion",
          done: true,
          doneAt: "2026-12-21T10:00:00.000Z",
          doneBy: "alice",
        },
      ],
    });

    let modalRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      modalRenderer = TestRenderer.create(
        <BotTaskEditorModal
          open
          onOpenChange={() => {}}
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          editingTask={mixedTask}
        />,
      );
    });
    await flushUi();

    await act(async () => {
      modalRenderer.root
        .find((n) => n.type === Pressable && n.props?.testID === "bot-task-editor-advanced-toggle")
        .props.onPress();
    });
    const criteriaInput = modalRenderer.root.find(
      (n) => n.props?.testID === "bot-task-editor-criteria-input",
    );
    expect(criteriaInput.props.value).toBe("Legacy text line\nChecked criterion");
    expect(criteriaInput.props.value).not.toContain("[object Object]");

    // Whitespace / blank-line noise only -> dirty compare omits acceptanceCriteria from PATCH
    await act(async () => {
      criteriaInput.props.onChangeText("  Legacy text line  \n\nChecked criterion\n");
    });
    await act(async () => {
      await modalRenderer.root
        .find((n) => n.type === Pressable && n.props?.testID === "bot-task-editor-submit-btn")
        .props.onPress();
    });
    await flushUi();
    expect("acceptanceCriteria" in updateCalls[0]!).toBe(false);

    // Adding one line preserves id/done/doneAt/doneBy on unchanged line
    await act(async () => {
      modalRenderer.root
        .find((n) => n.props?.testID === "bot-task-editor-criteria-input")
        .props.onChangeText("Legacy text line\nChecked criterion\nAdded check");
    });
    await act(async () => {
      await modalRenderer.root
        .find((n) => n.type === Pressable && n.props?.testID === "bot-task-editor-submit-btn")
        .props.onPress();
    });
    await flushUi();
    expect(updateCalls[1]?.acceptanceCriteria).toEqual([
      { id: "ac_0", text: "Legacy text line", done: false, doneAt: null, doneBy: null },
      {
        id: "ac_keep",
        text: "Checked criterion",
        done: true,
        doneAt: "2026-12-21T10:00:00.000Z",
        doneBy: "alice",
      },
      { text: "Added check", done: false },
    ]);

    // Clearing all lines submits explicit empty array
    await act(async () => {
      modalRenderer.root
        .find((n) => n.props?.testID === "bot-task-editor-criteria-input")
        .props.onChangeText("   \n  ");
    });
    await act(async () => {
      await modalRenderer.root
        .find((n) => n.type === Pressable && n.props?.testID === "bot-task-editor-submit-btn")
        .props.onPress();
    });
    await flushUi();
    expect(updateCalls[2]?.acceptanceCriteria).toEqual([]);

    await act(async () => {
      modalRenderer.unmount();
    });
    reg.dispose();
  });

  it("Batch 1 UX: single status pill, no idle group pill, linkedThreadBar dedupe, unified counts, directional executor verbs, no running Mark Done or refresh btn", async () => {
    setPlatformOs("web");
    const ts = "2026-12-22T10:00:00.000Z";
    const activeCountReports: number[] = [];
    const switchedThreads: string[] = [];

    const makeBrief = (
      threadId: string,
      title: string,
      lifecycleState: "active" | "ready_to_archive" | "archived",
      relation: "source" | "link" = "source",
    ) => ({
      threadId,
      botId: SAMPLE_BOT_SUMMARY.bot.id,
      title,
      kind: "human" as const,
      isPrimary: false,
      pinned: false,
      lifecycleState,
      archivedAt: lifecycleState === "archived" ? ts : null,
      archivedReason: lifecycleState === "archived" ? ("user" as const) : null,
      autoArchiveAt: null,
      relation,
    });

    const runningActiveRuntime = makeTask({
      taskId: "tsk_b1_active_rt",
      title: "Active Runtime Task",
      status: "in_progress",
      sourceThreadId: "thr_b1_idle",
      sourceThread: makeBrief("thr_b1_idle", "Idle Thread", "active"),
      linkedThreads: [makeBrief("thr_b1_idle", "Idle Thread", "active")],
      executorKind: "bot",
      executorTargetLabel: "QA Bot",
      executionSummary: {
        activeCount: 1,
        terminalCount: 0,
        failedCount: 0,
        lastTerminalAt: null,
        links: [],
      },
    });

    const settledRunning = makeTask({
      taskId: "tsk_b1_settled_rt",
      title: "Settled Runtime Task",
      status: "in_progress",
      driftState: "pending_confirm",
      sourceThreadId: "thr_b1_arch",
      sourceThread: makeBrief("thr_b1_arch", "Archived Thread", "archived"),
      linkedThreads: [
        makeBrief("thr_b1_arch", "Archived Thread", "archived"),
        makeBrief("thr_b1_extra", "Extra Thread", "active", "link"),
      ],
      executorKind: "agent",
      executorTargetLabel: "Smoke Runner",
      executionSummary: {
        activeCount: 0,
        terminalCount: 2,
        failedCount: 0,
        lastTerminalAt: ts,
        links: [],
      },
    });

    const noThreadRunning = makeTask({
      taskId: "tsk_b1_member",
      title: "Member Handoff Task",
      status: "in_progress",
      sourceThreadId: "thr_b1_unlinked",
      sourceThread: null,
      linkedThreads: [],
      executorKind: "member",
      executorTargetLabel: "Carol Wu",
      requesterKind: "bot",
      requesterId: "bot:caller-bot",
    });

    const fallbackNoTarget = makeTask({
      taskId: "tsk_b1_fallback",
      title: "Fallback Bot Executor",
      status: "waiting",
      sourceThreadId: null,
      executorKind: "bot",
      executorTargetLabel: null,
    });

    const outboundTask = makeTask({
      taskId: "tsk_b1_out",
      title: "Outbound Task",
      status: "in_progress",
      sourceThreadId: "thr_b1_idle",
      sourceThread: makeBrief("thr_b1_idle", "Idle Thread", "active"),
      linkedThreads: [makeBrief("thr_b1_idle", "Idle Thread", "active")],
      outboundGroupKind: "root",
      executorKind: "bot",
      executorTargetLabel: "Ops Bot",
    });

    const botB = { ...SAMPLE_BOT_SUMMARY.bot, id: "bot-b-stale", name: "Bot B" };
    let resolveSlowBotA!: (
      val: Awaited<ReturnType<NonNullable<RegisterTeamCollabHostInput["listBotTasks"]>>>,
    ) => void;
    let delayBotA = false;

    const reg = registerTeamCollabHost(
      makeBaseHostInput({
        updateBotTask: async (input) => ({
          ok: true,
          task: makeTask({ taskId: input.taskId, status: input.status ?? "done" }),
        }),
        listBotTasks: async (input) => {
          if (delayBotA && input?.botId === SAMPLE_BOT_SUMMARY.bot.id) {
            return await new Promise<
              Awaited<ReturnType<NonNullable<RegisterTeamCollabHostInput["listBotTasks"]>>>
            >((resolve) => {
              resolveSlowBotA = resolve;
            });
          }
          if (input?.botId === botB.id) {
            return {
              hostId: "m4",
              tasks: [],
              counts: {
                total: 0,
                active: 0,
                pending: 0,
                inProgress: 0,
                waiting: 0,
                blocked: 0,
                done: 0,
                cancelled: 0,
                driftAlert: 0,
                pendingConfirm: 0,
                waitingPermission: 0,
                receivedActive: 0,
                outboundActive: 0,
              },
              nextCursor: null,
            };
          }
          const isOut = input?.direction === "outbound";
          return {
            hostId: "m4",
            tasks: isOut
              ? [outboundTask]
              : [runningActiveRuntime, settledRunning, noThreadRunning, fallbackNoTarget],
            counts: {
              total: 5,
              active: isOut ? 2 : 4,
              pending: 0,
              inProgress: 3,
              waiting: 1,
              blocked: 0,
              done: 0,
              cancelled: 0,
              driftAlert: 0,
              pendingConfirm: 1,
              waitingPermission: 0,
              receivedActive: 4,
              outboundActive: 6,
            },
            nextCursor: null,
          };
        },
      }),
    );

    let panelRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      panelRenderer = TestRenderer.create(
        <BotTasksPanel
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          canEdit
          threads={[
            {
              threadId: "thr_b1_idle",
              botId: SAMPLE_BOT_SUMMARY.bot.id,
              agentId: "ag_idle",
              title: "Idle Thread",
              isPrimary: false,
              kind: "human",
              liveStatus: "idle",
              createdByMemberId: "jerry",
              createdAt: ts,
              lastActivityAt: ts,
            },
          ]}
          archivedThreads={[
            {
              threadId: "thr_b1_arch",
              botId: SAMPLE_BOT_SUMMARY.bot.id,
              agentId: "ag_arch",
              title: "Archived Thread",
              isPrimary: false,
              kind: "human",
              archivedAt: ts,
              archivedReason: "user",
              createdByMemberId: "jerry",
              createdAt: ts,
              lastActivityAt: ts,
            },
          ]}
          onSwitchToThread={(tid) => switchedThreads.push(tid)}
          onActiveTaskCountChange={(count) => activeCountReports.push(count)}
        />,
      );
    });
    await flushUi();

    // P1-2: no manual refresh button, plain direction labels without parenthesized counts
    expect(
      panelRenderer.root.findAll((n) => n.props?.testID === "bot-tasks-refresh-btn"),
    ).toHaveLength(0);
    expect(
      collectText(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-direction-received")[0]!),
    ).toBe("bots.tasksDirectionReceived");
    expect(
      collectText(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-direction-outbound")[0]!),
    ).toBe("bots.tasksDirectionOutbound");
    expect(
      collectText(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-filter-active")[0]!),
    ).toBe("bots.tasksFilterActive (4)");

    // Unified active count reports strictly receivedActive=4 (outboundActive=6 stays on Outbound tab)
    expect(activeCountReports).toEqual([4]);

    // P0-1: active runtime badge replaces task status miniBadge (only 1 pill)
    const activeCard = findAllByTestIdUnique(
      panelRenderer.root,
      "bot-task-item-tsk_b1_active_rt",
    )[0]!;
    expect(
      findAllByTestIdUnique(activeCard, "bot-task-runtime-badge-tsk_b1_active_rt"),
    ).toHaveLength(1);
    expect(collectText(activeCard)).not.toContain("bots.tasksStatusInProgress");
    // P0-1: same-thread linkedThreadBar hidden in Received
    expect(
      activeCard.findAll((n) => n.props?.testID === "bot-task-linked-thread-tsk_b1_active_rt"),
    ).toHaveLength(0);
    // P0-1: idle group header suppresses Idle pill and active lifecycle chip
    const idleHeader = findAllByTestIdUnique(
      panelRenderer.root,
      "bot-tasks-thread-group-open-thr_b1_idle",
    )[0]!;
    expect(collectText(idleHeader)).not.toContain("botGraph.runtimeStatusIdle");
    expect(collectText(idleHeader)).not.toContain("bots.threadLifecycleActive");

    // P0-1: settled runtime chip suppressed -> falls back to task status miniBadge
    const settledCard = findAllByTestIdUnique(
      panelRenderer.root,
      "bot-task-item-tsk_b1_settled_rt",
    )[0]!;
    expect(
      settledCard.findAll((n) => n.props?.testID === "bot-task-runtime-badge-tsk_b1_settled_rt"),
    ).toHaveLength(0);
    expect(collectText(settledCard)).toContain("bots.tasksStatusInProgress");
    // P0-1: multi-thread card still shows linkedThreadBar + archived chip
    const multiBar = findAllByTestIdUnique(
      settledCard,
      "bot-task-linked-thread-tsk_b1_settled_rt",
    )[0]!;
    expect(collectText(multiBar)).toContain("bots.threadLifecycleUserArchived");
    // P0-1: archived group header shows archived chip
    const archHeader = findAllByTestIdUnique(
      panelRenderer.root,
      "bot-tasks-thread-group-open-thr_b1_arch",
    )[0]!;
    expect(collectText(archHeader)).toContain("bots.threadLifecycleUserArchived");

    // P0-2: directional executor badges + fallback when target absent
    expect(
      collectText(
        findAllByTestIdUnique(activeCard, "bot-task-executor-badge-tsk_b1_active_rt")[0]!,
      ).trim(),
    ).toBe("bots.tasksExecutorBotToTarget");
    expect(
      collectText(
        findAllByTestIdUnique(settledCard, "bot-task-executor-badge-tsk_b1_settled_rt")[0]!,
      ).trim(),
    ).toBe("bots.tasksExecutorAgentToTarget");
    const memberCard = findAllByTestIdUnique(panelRenderer.root, "bot-task-item-tsk_b1_member")[0]!;
    expect(
      collectText(
        findAllByTestIdUnique(memberCard, "bot-task-executor-badge-tsk_b1_member")[0]!,
      ).trim(),
    ).toBe("bots.tasksExecutorMemberToTarget");
    const fallbackCard = findAllByTestIdUnique(
      panelRenderer.root,
      "bot-task-item-tsk_b1_fallback",
    )[0]!;
    expect(
      collectText(
        findAllByTestIdUnique(fallbackCard, "bot-task-executor-badge-tsk_b1_fallback")[0]!,
      ).trim(),
    ).toBe("bots.tasksExecutorBot");

    // P1-1: no primary-done on running task, confirm-done promoted to accent fill, jump + open-thread share same actionRow
    expect(
      memberCard.findAll((n) => n.props?.testID === "bot-task-primary-done-tsk_b1_member"),
    ).toHaveLength(0);
    const callerJump = findAllByTestIdUnique(memberCard, "bot-task-jump-caller-tsk_b1_member")[0]!;
    const openThreadJump = findAllByTestIdUnique(
      memberCard,
      "bot-task-open-thread-tsk_b1_member",
    )[0]!;
    expect(callerJump.parent).toBe(openThreadJump.parent);
    const confirmDoneBtn = findAllByTestIdUnique(
      settledCard,
      "bot-task-confirm-done-tsk_b1_settled_rt",
    )[0]!;
    expect(StyleSheet.flatten(confirmDoneBtn.props.style)).toMatchObject({
      backgroundColor: TEST_THEME.colors.accent,
      borderColor: TEST_THEME.colors.accent,
    });

    // P0-4: web outlineStyle: none applied on direction/filter/header buttons
    const recvStyle = StyleSheet.flatten(
      findAllByTestIdUnique(panelRenderer.root, "bot-tasks-direction-received")[0]!.props.style,
    ) as Record<string, unknown>;
    expect(recvStyle.outlineStyle).toBe("none");

    // Switch to Outbound -> Active chip switches to outboundActive (6), linkedThreadBar shown without green Active
    await act(async () => {
      panelRenderer.root
        .find((n) => n.props?.testID === "bot-tasks-direction-outbound")
        .props.onPress();
    });
    await flushUi();
    expect(
      collectText(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-filter-active")[0]!),
    ).toBe("bots.tasksFilterActive (6)");
    const outboundCard = findAllByTestIdUnique(panelRenderer.root, "bot-task-item-tsk_b1_out")[0]!;
    const outBar = findAllByTestIdUnique(outboundCard, "bot-task-linked-thread-tsk_b1_out")[0]!;
    expect(collectText(outBar)).not.toContain("bots.threadLifecycleActive");

    // Stale Bot A response after switching to Bot B must NOT invoke onActiveTaskCountChange with stale count
    delayBotA = true;
    await act(async () => {
      panelRenderer.root
        .find((n) => n.props?.testID === "bot-tasks-direction-received")
        .props.onPress();
    });
    const reportsBeforeSwitch = activeCountReports.length;
    delayBotA = false;
    await act(async () => {
      panelRenderer.update(
        <BotTasksPanel
          theme={TEST_THEME}
          hostEntry={reg.entry}
          bot={botB}
          actorMemberId="jerry"
          canEdit
          onActiveTaskCountChange={(count) => activeCountReports.push(count)}
        />,
      );
    });
    await flushUi();
    await act(async () => {
      resolveSlowBotA({
        hostId: "m4",
        tasks: [runningActiveRuntime],
        counts: {
          total: 99,
          active: 99,
          pending: 0,
          inProgress: 99,
          waiting: 0,
          blocked: 0,
          done: 0,
          cancelled: 0,
          driftAlert: 0,
          pendingConfirm: 0,
          waitingPermission: 0,
          receivedActive: 99,
          outboundActive: 99,
        },
        nextCursor: null,
      });
    });
    await flushUi();
    expect(activeCountReports.slice(reportsBeforeSwitch)).not.toContain(99);
    expect(activeCountReports.at(-1)).toBe(0);

    await act(async () => {
      panelRenderer.unmount();
    });
    reg.dispose();
  });

  it("drops late listBotTasks response after hostEntry.hostId changes with the same bot.id", async () => {
    setPlatformOs("ios");
    const activeCountReports: number[] = [];
    let resolveHostA!: (
      val: Awaited<ReturnType<NonNullable<RegisterTeamCollabHostInput["listBotTasks"]>>>,
    ) => void;

    const regA = registerTeamCollabHost(
      makeBaseHostInput({
        hostId: "host-a",
        listBotTasks: async () =>
          await new Promise((resolve) => {
            resolveHostA = resolve;
          }),
      }),
    );
    const regB = registerTeamCollabHost(
      makeBaseHostInput({
        hostId: "host-b",
        listBotTasks: async () => ({
          hostId: "host-b",
          tasks: [],
          counts: {
            total: 2,
            active: 2,
            pending: 0,
            inProgress: 2,
            waiting: 0,
            blocked: 0,
            done: 0,
            cancelled: 0,
            driftAlert: 0,
            pendingConfirm: 0,
            waitingPermission: 0,
            receivedActive: 2,
            outboundActive: 1,
          },
          nextCursor: null,
        }),
      }),
    );

    let panelRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      panelRenderer = TestRenderer.create(
        <BotTasksPanel
          theme={TEST_THEME}
          hostEntry={regA.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          canEdit
          onActiveTaskCountChange={(count) => activeCountReports.push(count)}
        />,
      );
    });

    // Switch host with same bot.id before host-a resolves
    await act(async () => {
      panelRenderer.update(
        <BotTasksPanel
          theme={TEST_THEME}
          hostEntry={regB.entry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="jerry"
          canEdit
          onActiveTaskCountChange={(count) => activeCountReports.push(count)}
        />,
      );
    });
    await flushUi();
    expect(activeCountReports).toEqual([2]);

    await act(async () => {
      resolveHostA({
        hostId: "host-a",
        tasks: [],
        counts: {
          total: 77,
          active: 77,
          pending: 0,
          inProgress: 77,
          waiting: 0,
          blocked: 0,
          done: 0,
          cancelled: 0,
          driftAlert: 0,
          pendingConfirm: 0,
          waitingPermission: 0,
          receivedActive: 77,
          outboundActive: 77,
        },
        nextCursor: null,
      });
    });
    await flushUi();
    expect(activeCountReports).toEqual([2]);

    await act(async () => {
      panelRenderer.unmount();
    });
    regA.dispose();
    regB.dispose();
  });

  it("uses neutral outer border with 3px left accent bar, softens alert boxes, and shows retryable loadError states", async () => {
    setPlatformOs("web");
    let shouldFail = true;
    const permTask = makeTask({
      taskId: "tsk_soft_perm",
      title: "Needs permission",
      status: "in_progress",
      executionSummary: {
        activeCount: 1,
        terminalCount: 0,
        failedCount: 0,
        lastTerminalAt: null,
        links: [
          {
            linkId: "lnk_soft_1",
            kind: "agent",
            targetId: "ag_perm",
            relation: "executes",
            targetBotId: SAMPLE_BOT_SUMMARY.bot.id,
            workspaceId: "ws-1",
            label: "Worker",
            runtimeStatus: "waiting_permission",
            pendingPermissions: 1,
          },
        ],
      },
    });
    const hostReg = registerTeamCollabHost(
      makeBaseHostInput({
        listBotTasks: async () => {
          if (shouldFail) {
            throw new Error("Network timeout");
          }
          return {
            hostId: "m4",
            tasks: [permTask],
            counts: {
              total: 1,
              active: 1,
              pending: 0,
              inProgress: 1,
              waiting: 0,
              blocked: 0,
              done: 0,
              cancelled: 0,
              driftAlert: 0,
              pendingConfirm: 0,
              waitingPermission: 1,
              receivedActive: 1,
              outboundActive: 0,
            },
            nextCursor: null,
          };
        },
      }),
    );

    let panelRenderer!: TestRenderer.ReactTestRenderer;
    try {
      // Initial failure -> retryable empty card (no onboarding empty state)
      await act(async () => {
        panelRenderer = TestRenderer.create(
          <BotTasksPanel
            theme={TEST_THEME}
            hostEntry={hostReg.entry}
            bot={SAMPLE_BOT_SUMMARY.bot}
            actorMemberId="jerry"
            canEdit
          />,
        );
      });
      await flushUi();
      expect(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-load-error-empty")).toHaveLength(
        1,
      );
      expect(
        panelRenderer.root.findAll((n) => n.props?.testID === "bot-tasks-empty-onboarding"),
      ).toHaveLength(0);

      // Click Retry after recovery -> renders card with neutral outer border + 3px left bar + translucent alert
      shouldFail = false;
      const retryBtn = findAllByTestIdUnique(panelRenderer.root, "bot-tasks-retry-btn")[0]!;
      await act(async () => {
        retryBtn.props.onPress();
      });
      await flushUi();
      expect(
        panelRenderer.root.findAll((n) => n.props?.testID === "bot-tasks-load-error-empty"),
      ).toHaveLength(0);

      const card = findAllByTestIdUnique(panelRenderer.root, "bot-task-item-tsk_soft_perm")[0]!;
      const cardStyle = StyleSheet.flatten(card.props.style) as Record<string, unknown>;
      expect(cardStyle.borderWidth).toBe(0);
      expect(cardStyle.borderColor).toBeUndefined();
      expect(cardStyle.borderLeftWidth).toBe(3);
      expect(cardStyle.borderLeftColor).toBe(TEST_THEME.colors.statusDanger);

      const alertBox = findAllByTestIdUnique(
        panelRenderer.root,
        "bot-task-permission-alert-tsk_soft_perm",
      )[0]!;
      const alertStyle = StyleSheet.flatten(alertBox.props.style) as Record<string, unknown>;
      expect(String(alertStyle.backgroundColor)).toMatch(/^rgba\(/);
      expect(alertStyle.borderColor).not.toBe(TEST_THEME.colors.statusDanger);

      // Subsequent silent poll failure -> keeps existing tasks visible and shows top error banner
      shouldFail = true;
      await act(async () => {
        notifyBotTasksChanged();
        await new Promise((resolve) => setTimeout(resolve, 240));
      });
      await flushUi();
      expect(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-load-error-banner")).toHaveLength(
        1,
      );
      expect(findAllByTestIdUnique(panelRenderer.root, "bot-task-item-tsk_soft_perm")).toHaveLength(
        1,
      );

      // Retry clears banner
      shouldFail = false;
      const bannerRetryBtn = findAllByTestIdUnique(panelRenderer.root, "bot-tasks-retry-btn")[0]!;
      await act(async () => {
        bannerRetryBtn.props.onPress();
      });
      await flushUi();
      expect(
        panelRenderer.root.findAll((n) => n.props?.testID === "bot-tasks-load-error-banner"),
      ).toHaveLength(0);
    } finally {
      await act(async () => {
        panelRenderer.unmount();
      });
      hostReg.dispose();
    }
  });

  it("defaults BotTasksPanel to current thread scope, supports All Threads toggle, tracks active thread changes, auto-expands scope for cross-thread focusedTaskId, and uses de-boxed hierarchy styles", async () => {
    setPlatformOs("ios");
    const taskThrA = makeTask({
      taskId: "tsk_thr_a",
      rootTaskId: "tsk_thr_a",
      title: "Thread A Direct Task",
      sourceThreadId: "thr_a",
      status: "in_progress",
    });
    const taskThrAChild = makeTask({
      taskId: "tsk_thr_a_child",
      rootTaskId: "tsk_thr_a",
      parentTaskId: "tsk_thr_a",
      title: "Thread A Subtree Child",
      sourceThreadId: null,
      status: "pending",
    });
    const taskThrALinked = makeTask({
      taskId: "tsk_thr_a_linked",
      rootTaskId: "tsk_thr_a_linked",
      title: "Thread A Linked Task",
      sourceThreadId: "thr_c",
      linkedThreads: [
        {
          threadId: "thr_c",
          botId: SAMPLE_BOT_SUMMARY.bot.id,
          title: "Thread C",
          kind: "human",
          isPrimary: false,
          pinned: false,
          lifecycleState: "active",
          archivedAt: null,
          autoArchiveAt: null,
          relation: "source",
        },
        {
          threadId: "thr_a",
          botId: SAMPLE_BOT_SUMMARY.bot.id,
          title: "Thread A",
          kind: "human",
          isPrimary: false,
          pinned: false,
          lifecycleState: "active",
          archivedAt: null,
          autoArchiveAt: null,
          relation: "link",
        },
      ],
      status: "pending",
    });
    const taskThrB = makeTask({
      taskId: "tsk_thr_b",
      rootTaskId: "tsk_thr_b",
      title: "Thread B Task",
      sourceThreadId: "thr_b",
      status: "in_progress",
      driftState: "needs_review",
      driftReason: "execution_failed_or_closed",
    });
    const allTasks = [taskThrA, taskThrAChild, taskThrALinked, taskThrB];

    const hostReg = registerTeamCollabHost(
      makeBaseHostInput({
        listBotTasks: async (input) => {
          const isDrift = Boolean(input?.driftStates && input.driftStates.length > 0);
          const isClosed = input?.includeClosed === true;
          let returnedTasks = allTasks;
          if (isDrift) {
            returnedTasks = [taskThrB];
          } else if (isClosed) {
            returnedTasks = [];
          }
          return {
            hostId: "m4",
            tasks: returnedTasks,
            counts: {
              total: allTasks.length,
              active: allTasks.length,
              pending: 2,
              inProgress: 2,
              waiting: 0,
              blocked: 0,
              done: 0,
              cancelled: 0,
              driftAlert: 1,
              pendingConfirm: 0,
              waitingPermission: 0,
              receivedActive: allTasks.length,
              outboundActive: 0,
            },
            nextCursor: null,
          };
        },
        getBotTask: async ({ taskId }) => {
          const matched = allTasks.find((t) => t.taskId === taskId);
          return matched
            ? {
                found: true,
                canEdit: true,
                detail: {
                  task: matched,
                  events: [
                    {
                      eventId: "ev_note_1",
                      taskId: matched.taskId,
                      eventKind: "progress_note",
                      actorKind: "bot",
                      actorId: SAMPLE_BOT_SUMMARY.bot.id,
                      fromStatus: null,
                      toStatus: null,
                      fromBotId: null,
                      toBotId: null,
                      detailJson: null,
                      summary: "Checked canary pods",
                      createdAt: "2026-12-18T10:00:00.000Z",
                    },
                  ],
                  parentTask: null,
                  childTasks: [],
                  decisions: [],
                },
              }
            : { found: false, canEdit: false, detail: null };
        },
      }),
    );

    let panelRenderer!: TestRenderer.ReactTestRenderer;
    try {
      // 1. With sourceThreadId="thr_a", defaults to current-thread scope (includes direct, linkedThreads, and rootTaskId subtree; hides thr_b)
      await act(async () => {
        panelRenderer = TestRenderer.create(
          <BotTasksPanel
            theme={TEST_THEME}
            hostEntry={hostReg.entry}
            bot={SAMPLE_BOT_SUMMARY.bot}
            actorMemberId="jerry"
            canEdit
            sourceThreadId="thr_a"
          />,
        );
      });
      await flushUi();

      expect(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-thread-scope-bar")).toHaveLength(
        1,
      );
      expect(findAllByTestIdUnique(panelRenderer.root, "bot-task-item-tsk_thr_a")).toHaveLength(1);
      expect(
        findAllByTestIdUnique(panelRenderer.root, "bot-task-item-tsk_thr_a_child"),
      ).toHaveLength(1);
      expect(
        findAllByTestIdUnique(panelRenderer.root, "bot-task-item-tsk_thr_a_linked"),
      ).toHaveLength(1);
      expect(
        panelRenderer.root.findAll((n) => n.props?.testID === "bot-task-item-tsk_thr_b"),
      ).toHaveLength(0);

      // M1: Filter chips reflect current-thread counts (3 active, 0 needs review) rather than whole-bot counts (4 active, 1 needs review)
      expect(
        collectText(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-thread-scope-thread")[0]!),
      ).toContain("(3)");
      expect(
        collectText(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-thread-scope-all")[0]!),
      ).toContain("(4)");
      expect(
        collectText(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-filter-active")[0]!),
      ).toBe("bots.tasksFilterActive (3)");
      expect(
        collectText(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-filter-drift")[0]!),
      ).toBe("bots.tasksFilterDrift");

      // M1: Switching to Closed in thread-filtered mode preserves cached thread Active (3) instead of leaking whole-bot counts (4)
      await act(async () => {
        findAllByTestIdUnique(panelRenderer.root, "bot-tasks-filter-closed")[0]!.props.onPress();
      });
      await flushUi();
      expect(
        collectText(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-filter-active")[0]!),
      ).toBe("bots.tasksFilterActive (3)");
      expect(
        collectText(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-filter-drift")[0]!),
      ).toBe("bots.tasksFilterDrift");

      // Restore Active filter before expanding card
      await act(async () => {
        findAllByTestIdUnique(panelRenderer.root, "bot-tasks-filter-active")[0]!.props.onPress();
      });
      await flushUi();

      // 2. De-boxed card + expanded detail hierarchy styles
      const cardNode = findAllByTestIdUnique(panelRenderer.root, "bot-task-item-tsk_thr_a")[0]!;
      const cardStyle = StyleSheet.flatten(cardNode.props.style) as Record<string, unknown>;
      expect(cardStyle.borderWidth).toBe(0);
      expect(cardStyle.borderLeftWidth).toBe(3);

      await act(async () => {
        findAllByTestIdUnique(
          panelRenderer.root,
          "bot-task-expand-btn-tsk_thr_a",
        )[0]!.props.onPress();
      });
      await flushUi();
      const expandedDetail = findAllByTestIdUnique(
        panelRenderer.root,
        "bot-task-detail-tsk_thr_a",
      )[0]!;
      const detailStyle = StyleSheet.flatten(expandedDetail.props.style) as Record<string, unknown>;
      expect(detailStyle.borderLeftWidth).toBe(2);
      const selfSection = findAllByTestIdUnique(
        panelRenderer.root,
        "bot-task-detail-self-tsk_thr_a",
      )[0]!;
      expect(
        (StyleSheet.flatten(selfSection.props.style) as Record<string, unknown>).borderWidth,
      ).toBe(0);
      expect(collectNativeViolations(panelRenderer.root)).toEqual([]);

      // 3. Switching to All Threads reveals thr_b task and restores server bot-wide filter chip counts (4 active, 1 needs review)
      await act(async () => {
        findAllByTestIdUnique(panelRenderer.root, "bot-tasks-thread-scope-all")[0]!.props.onPress();
      });
      expect(findAllByTestIdUnique(panelRenderer.root, "bot-task-item-tsk_thr_b")).toHaveLength(1);
      expect(
        collectText(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-filter-active")[0]!),
      ).toBe("bots.tasksFilterActive (4)");
      expect(
        collectText(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-filter-drift")[0]!),
      ).toBe("bots.tasksFilterDrift (1)");

      // 4. Switch back to This Thread, then change active sourceThreadId="thr_b" -> list updates to thr_b only, counts update to (1), and previously expanded detail collapses (L2)
      await act(async () => {
        findAllByTestIdUnique(
          panelRenderer.root,
          "bot-tasks-thread-scope-thread",
        )[0]!.props.onPress();
      });
      await act(async () => {
        panelRenderer.update(
          <BotTasksPanel
            theme={TEST_THEME}
            hostEntry={hostReg.entry}
            bot={SAMPLE_BOT_SUMMARY.bot}
            actorMemberId="jerry"
            canEdit
            sourceThreadId="thr_b"
          />,
        );
      });
      await flushUi();
      expect(findAllByTestIdUnique(panelRenderer.root, "bot-task-item-tsk_thr_b")).toHaveLength(1);
      expect(
        panelRenderer.root.findAll((n) => n.props?.testID === "bot-task-item-tsk_thr_a"),
      ).toHaveLength(0);
      expect(
        panelRenderer.root.findAll((n) => n.props?.testID === "bot-task-detail-tsk_thr_a"),
      ).toHaveLength(0);
      expect(
        collectText(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-filter-active")[0]!),
      ).toBe("bots.tasksFilterActive (1)");
      expect(
        collectText(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-filter-drift")[0]!),
      ).toBe("bots.tasksFilterDrift (1)");

      // Switching back to thr_a confirms expandedTaskId was cleared (detail remains collapsed)
      await act(async () => {
        panelRenderer.update(
          <BotTasksPanel
            theme={TEST_THEME}
            hostEntry={hostReg.entry}
            bot={SAMPLE_BOT_SUMMARY.bot}
            actorMemberId="jerry"
            canEdit
            sourceThreadId="thr_a"
          />,
        );
      });
      await flushUi();
      expect(
        panelRenderer.root.findAll((n) => n.props?.testID === "bot-task-detail-tsk_thr_a"),
      ).toHaveLength(0);

      // 5. Thread with 0 tasks shows empty-thread-scope prompt + quick "View All Threads" switch
      await act(async () => {
        panelRenderer.update(
          <BotTasksPanel
            theme={TEST_THEME}
            hostEntry={hostReg.entry}
            bot={SAMPLE_BOT_SUMMARY.bot}
            actorMemberId="jerry"
            canEdit
            sourceThreadId="thr_empty"
          />,
        );
      });
      await flushUi();
      expect(
        findAllByTestIdUnique(panelRenderer.root, "bot-tasks-empty-thread-scope"),
      ).toHaveLength(1);

      // 6. Cross-thread focusedTaskId automatically switches to All Threads so target task is not hidden (L4)
      await act(async () => {
        panelRenderer.update(
          <BotTasksPanel
            theme={TEST_THEME}
            hostEntry={hostReg.entry}
            bot={SAMPLE_BOT_SUMMARY.bot}
            actorMemberId="jerry"
            canEdit
            sourceThreadId="thr_empty"
            focusedTaskId="tsk_thr_a"
          />,
        );
      });
      await flushUi();
      expect(findAllByTestIdUnique(panelRenderer.root, "bot-task-item-tsk_thr_a")).toHaveLength(1);
      expect(
        findAllByTestIdUnique(panelRenderer.root, "bot-tasks-thread-scope-all")[0]!.props
          .accessibilityState,
      ).toEqual({ selected: true });
      expect(
        findAllByTestIdUnique(panelRenderer.root, "bot-tasks-thread-scope-thread")[0]!.props
          .accessibilityState,
      ).toEqual({ selected: false });

      // 7. Global context (no sourceThreadId) hides thread-scope bar and shows all tasks
      await act(async () => {
        panelRenderer.update(
          <BotTasksPanel
            theme={TEST_THEME}
            hostEntry={hostReg.entry}
            bot={SAMPLE_BOT_SUMMARY.bot}
            actorMemberId="jerry"
            canEdit
            sourceThreadId={null}
          />,
        );
      });
      await flushUi();
      expect(
        panelRenderer.root.findAll((n) => n.props?.testID === "bot-tasks-thread-scope-bar"),
      ).toHaveLength(0);
      expect(findAllByTestIdUnique(panelRenderer.root, "bot-task-item-tsk_thr_a")).toHaveLength(1);
      expect(findAllByTestIdUnique(panelRenderer.root, "bot-task-item-tsk_thr_b")).toHaveLength(1);
    } finally {
      await act(async () => {
        panelRenderer.unmount();
      });
      hostReg.dispose();
    }
  });

  it("filterBotTasksForThread matches links(kind='thread'), parent/child tree boundaries, and blank threadId fallback (L3)", () => {
    const tRoot = makeTask({
      taskId: "tsk_tree_root",
      rootTaskId: "tsk_tree_root",
      parentTaskId: null,
      sourceThreadId: null,
      links: [
        {
          linkId: "lnk_thr_only",
          taskId: "tsk_tree_root",
          kind: "thread",
          targetId: "thr_link_only",
          hostId: null,
          workspaceId: null,
          targetBotId: null,
          relation: "origin",
          label: null,
          createdAt: "2026-12-18T08:00:00.000Z",
        },
      ],
    });
    const tChildSameRoot = makeTask({
      taskId: "tsk_tree_child",
      rootTaskId: "tsk_tree_root",
      parentTaskId: "tsk_tree_root",
      sourceThreadId: null,
    });
    const tParentDirectChild = makeTask({
      taskId: "tsk_tree_direct_child",
      rootTaskId: "tsk_detached_root",
      parentTaskId: "tsk_tree_root",
      sourceThreadId: null,
    });
    const tSiblingRoot = makeTask({
      taskId: "tsk_other_root",
      rootTaskId: "tsk_other_root",
      parentTaskId: null,
      sourceThreadId: "thr_other",
    });
    const tGrandchildViaLink = makeTask({
      taskId: "tsk_grand_parent",
      rootTaskId: "tsk_grand_root",
      parentTaskId: null,
      sourceThreadId: null,
    });
    const tGrandchildLeaf = makeTask({
      taskId: "tsk_grand_leaf",
      rootTaskId: "tsk_grand_root",
      parentTaskId: "tsk_grand_parent",
      sourceThreadId: "thr_leaf",
    });

    const corpus = [
      tRoot,
      tChildSameRoot,
      tParentDirectChild,
      tSiblingRoot,
      tGrandchildViaLink,
      tGrandchildLeaf,
    ];

    // links(kind="thread") pulls in root, same-root child, and direct parentTaskId child, excluding unrelated trees
    expect(filterBotTasksForThread(corpus, "thr_link_only").map((t) => t.taskId)).toEqual([
      "tsk_tree_root",
      "tsk_tree_child",
      "tsk_tree_direct_child",
    ]);

    // Child directly matched on thr_leaf pulls in its rootTaskId tree ancestor, excluding unrelated trees
    expect(filterBotTasksForThread(corpus, "thr_leaf").map((t) => t.taskId)).toEqual([
      "tsk_grand_parent",
      "tsk_grand_leaf",
    ]);

    // Blank/null threadId returns full list unchanged
    expect(filterBotTasksForThread(corpus, "   ").map((t) => t.taskId)).toEqual(
      corpus.map((t) => t.taskId),
    );
    expect(filterBotTasksForThread(corpus, null).map((t) => t.taskId)).toEqual(
      corpus.map((t) => t.taskId),
    );
  });

  it("prevents cross-key threadCountsCache pollution on pending active->drift / received->outbound transitions, clamps thread counts by bot totals, and renders empty-thread-scope for outbound legacy delegations", async () => {
    setPlatformOs("ios");
    const taskRecvA = makeTask({
      taskId: "tsk_race_recv_a",
      rootTaskId: "tsk_race_recv_a",
      title: "Received A",
      sourceThreadId: "thr_a",
      status: "in_progress",
      driftState: "none",
    });
    const taskRecvA2 = makeTask({
      taskId: "tsk_race_recv_a2",
      rootTaskId: "tsk_race_recv_a2",
      title: "Received A2",
      sourceThreadId: "thr_a",
      status: "pending",
      driftState: "none",
    });
    const taskRecvBDrift = makeTask({
      taskId: "tsk_race_recv_b",
      rootTaskId: "tsk_race_recv_b",
      title: "Received B Drift",
      sourceThreadId: "thr_b",
      status: "in_progress",
      driftState: "needs_review",
    });

    let resolvePendingDrift:
      | ((
          value: Awaited<ReturnType<NonNullable<RegisterTeamCollabHostInput["listBotTasks"]>>>,
        ) => void)
      | null = null;
    let resolvePendingOutbound:
      | ((
          value: Awaited<ReturnType<NonNullable<RegisterTeamCollabHostInput["listBotTasks"]>>>,
        ) => void)
      | null = null;
    let serverBotCounts = {
      total: 3,
      active: 3,
      pending: 1,
      inProgress: 2,
      waiting: 0,
      blocked: 0,
      done: 0,
      cancelled: 0,
      driftAlert: 1,
      pendingConfirm: 0,
      waitingPermission: 0,
      receivedActive: 3,
      outboundActive: 0,
    };

    const hostReg = registerTeamCollabHost(
      makeBaseHostInput({
        listBotTasks: async (input) => {
          if (input?.direction === "outbound") {
            return await new Promise((resolve) => {
              resolvePendingOutbound = resolve;
            });
          }
          if (input?.driftStates && input.driftStates.length > 0) {
            return await new Promise((resolve) => {
              resolvePendingDrift = resolve;
            });
          }
          return {
            hostId: "m4",
            tasks: [taskRecvA, taskRecvA2, taskRecvBDrift],
            counts: serverBotCounts,
            nextCursor: null,
          };
        },
      }),
    );

    let panelRenderer!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        panelRenderer = TestRenderer.create(
          <BotTasksPanel
            theme={TEST_THEME}
            hostEntry={hostReg.entry}
            bot={SAMPLE_BOT_SUMMARY.bot}
            actorMemberId="jerry"
            canEdit
            sourceThreadId="thr_a"
          />,
        );
      });
      await flushUi();

      expect(
        collectText(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-filter-active")[0]!),
      ).toBe("bots.tasksFilterActive (2)");
      expect(
        collectText(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-filter-drift")[0]!),
      ).toBe("bots.tasksFilterDrift");

      // 1. Transition active -> drift while drift fetch is suspended:
      //    Must NOT treat stale active tasks (2) as Needs Review (2), nor leak 2 into drift cache.
      await act(async () => {
        findAllByTestIdUnique(panelRenderer.root, "bot-tasks-filter-drift")[0]!.props.onPress();
      });
      expect(
        collectText(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-filter-drift")[0]!),
      ).toBe("bots.tasksFilterDrift");
      expect(
        collectText(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-filter-active")[0]!),
      ).toBe("bots.tasksFilterActive (2)");

      // Resolve drift fetch where server says bot now has 0 active / 0 drift (e.g. tasks completed remotely):
      // LOW 1: cached active (2) is clamped down to botDirectionActiveCount (0).
      serverBotCounts = {
        ...serverBotCounts,
        active: 0,
        receivedActive: 0,
        driftAlert: 0,
      };
      await act(async () => {
        resolvePendingDrift?.({
          hostId: "m4",
          tasks: [],
          counts: serverBotCounts,
          nextCursor: null,
        });
      });
      await flushUi();
      expect(
        collectText(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-filter-active")[0]!),
      ).toBe("bots.tasksFilterActive");
      expect(
        collectText(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-filter-drift")[0]!),
      ).toBe("bots.tasksFilterDrift");

      // 2. Transition received -> outbound while outbound fetch is suspended:
      //    Must NOT display stale received active count (0 or 2) as outbound count, and once resolved with
      //    only another thread's legacy delegation, renders bot-tasks-empty-thread-scope (LOW 2).
      serverBotCounts = {
        ...serverBotCounts,
        active: 3,
        receivedActive: 3,
        outboundActive: 0,
      };
      await act(async () => {
        findAllByTestIdUnique(panelRenderer.root, "bot-tasks-filter-active")[0]!.props.onPress();
      });
      await flushUi();
      expect(
        collectText(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-filter-active")[0]!),
      ).toBe("bots.tasksFilterActive (2)");

      await act(async () => {
        findAllByTestIdUnique(
          panelRenderer.root,
          "bot-tasks-direction-outbound",
        )[0]!.props.onPress();
      });
      expect(
        collectText(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-filter-active")[0]!),
      ).toBe("bots.tasksFilterActive");

      await act(async () => {
        resolvePendingOutbound?.({
          hostId: "m4",
          tasks: [],
          counts: serverBotCounts,
          legacyUnlinkedDelegations: [
            {
              delegationId: "del_other_thread",
              callerAgentId: "ag_caller_b",
              callerWorkspaceId: null,
              callerTitle: "Other Thread",
              callerBotId: SAMPLE_BOT_SUMMARY.bot.id,
              callerThreadId: "thr_b",
              callerTaskId: null,
              depth: 0,
              delegationChain: [],
              botId: "qa-bot",
              botName: "QA Bot",
              botThreadId: "thr_qa_1",
              botAgentId: "ag_qa_1",
              actorMemberId: "jerry",
              taskSummary: "Run regression suite on thr_b",
              intent: "task",
              mode: "auto",
              status: "running",
              verdict: null,
              resultSummary: null,
              callbackDelivered: false,
              createdAt: "2026-12-18T10:00:00.000Z",
              updatedAt: "2026-12-18T10:05:00.000Z",
              completedAt: null,
              attemptIndex: 1,
              durationMs: null,
            },
          ],
          nextCursor: null,
        });
      });
      await flushUi();

      expect(
        findAllByTestIdUnique(panelRenderer.root, "bot-tasks-empty-thread-scope"),
      ).toHaveLength(1);
      expect(
        findAllByTestIdUnique(panelRenderer.root, "bot-tasks-switch-all-threads-btn"),
      ).toHaveLength(1);

      // Clicking "View All Threads" reveals the legacy delegation from thr_b
      await act(async () => {
        findAllByTestIdUnique(
          panelRenderer.root,
          "bot-tasks-switch-all-threads-btn",
        )[0]!.props.onPress();
      });
      await act(async () => {
        findAllByTestIdUnique(
          panelRenderer.root,
          "bot-tasks-legacy-group-toggle",
        )[0]!.props.onPress();
      });
      expect(
        findAllByTestIdUnique(panelRenderer.root, "bot-task-legacy-delegation-del_other_thread"),
      ).toHaveLength(1);
    } finally {
      await act(async () => {
        panelRenderer.unmount();
      });
      hostReg.dispose();
    }
  });

  it("resolves cross-bot linkedThreads[0] and local thread table botId without falling back to ownerBotId, and paginates nextCursor", async () => {
    setPlatformOs("web");
    const openWorkbenchCalls: Array<Record<string, unknown>> = [];
    const ts = "2026-12-24T10:00:00.000Z";

    const callerBot = { ...SAMPLE_BOT_SUMMARY.bot, id: "caller-bot", name: "Caller Bot" };
    const calleeBot = { ...SAMPLE_BOT_SUMMARY.bot, id: "callee-bot", name: "Callee Bot" };
    const localThr = {
      threadId: "thr_caller_local",
      botId: "caller-bot",
      agentId: "ag_caller_local",
      title: "Caller Local Thread",
      isPrimary: true,
      kind: "human" as const,
      createdByMemberId: "jerry",
      createdAt: ts,
      lastActivityAt: ts,
    };

    // Task 1: missing sourceThreadId & sourceThread, only linkedThreads[0] points to caller-bot
    const linkedOnlyTask = makeTask({
      taskId: "tsk_cross_linked_only",
      title: "Cross Linked Only",
      ownerBotId: "callee-bot",
      ownerBotName: "Callee Bot",
      status: "in_progress",
      sourceThreadId: null,
      sourceThread: null,
      linkedThreads: [
        {
          threadId: "thr_caller_brief",
          botId: "caller-bot",
          title: "Caller Brief Thread",
          kind: "human",
          isPrimary: true,
          pinned: false,
          lifecycleState: "active",
          archivedAt: null,
          archivedReason: null,
          autoArchiveAt: null,
          relation: "link",
        },
      ],
    });

    // Task 2: sourceThread missing, sourceThreadId in local thread table (belongs to caller-bot, not ownerBotId)
    const localLookupTask = makeTask({
      taskId: "tsk_cross_local_lookup",
      title: "Local Table Lookup",
      ownerBotId: "callee-bot",
      ownerBotName: "Callee Bot",
      status: "in_progress",
      sourceThreadId: "thr_caller_local",
      sourceThread: null,
      linkedThreads: [],
    });

    // Task 3: sourceThread missing, sourceThreadId absent from local thread table -> must NOT fall back to ownerBotId
    const unknownThreadTask = makeTask({
      taskId: "tsk_unknown_thread",
      title: "Unknown Thread Task",
      ownerBotId: "callee-bot",
      ownerBotName: "Callee Bot",
      status: "in_progress",
      sourceThreadId: "thr_missing_everywhere",
      sourceThread: null,
      linkedThreads: [],
    });

    // Pure helper checks
    expect(resolvePreferredThreadForTask(linkedOnlyTask, [], [])).toEqual(
      expect.objectContaining({ threadId: "thr_caller_brief", botId: "caller-bot" }),
    );
    const localMap = new Map([[localThr.threadId, localThr]]);
    expect(resolvePreferredThreadForTask(localLookupTask, [localThr], [], localMap)).toEqual(
      expect.objectContaining({ threadId: "thr_caller_local", botId: "caller-bot" }),
    );
    expect(resolvePreferredThreadForTask(unknownThreadTask, [localThr], [], localMap)).toEqual({
      threadId: "thr_missing_everywhere",
      botId: null,
      brief: null,
    });

    const reg = registerTeamCollabHost(
      makeBaseHostInput({
        openBotWorkbench: (params) => {
          openWorkbenchCalls.push(params as unknown as Record<string, unknown>);
        },
        listBotTasks: async (input) => {
          if (input?.cursor === "cur_p2") {
            return {
              hostId: "m4",
              tasks: [localLookupTask, unknownThreadTask],
              counts: {
                total: 3,
                active: 3,
                pending: 0,
                inProgress: 3,
                waiting: 0,
                blocked: 0,
                done: 0,
                cancelled: 0,
                driftAlert: 0,
                pendingConfirm: 0,
                waitingPermission: 0,
              },
              nextCursor: null,
            };
          }
          return {
            hostId: "m4",
            tasks: [linkedOnlyTask],
            counts: {
              total: 3,
              active: 3,
              pending: 0,
              inProgress: 3,
              waiting: 0,
              blocked: 0,
              done: 0,
              cancelled: 0,
              driftAlert: 0,
              pendingConfirm: 0,
              waitingPermission: 0,
            },
            nextCursor: "cur_p2",
          };
        },
      }),
    );

    let panelRenderer!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        panelRenderer = TestRenderer.create(
          <BotTasksPanel
            theme={TEST_THEME}
            hostEntry={reg.entry}
            bot={null}
            availableBots={[
              { ...SAMPLE_BOT_SUMMARY, bot: callerBot, threads: [localThr] },
              { ...SAMPLE_BOT_SUMMARY, bot: calleeBot, threads: [] },
            ]}
            actorMemberId="jerry"
            canEdit={false}
            layoutMode="split"
          />,
        );
      });
      await flushUi();

      // Page 1 shows linkedOnlyTask & Load More button; detail open-thread jumps to caller-bot (via linkedThreads[0])
      await act(async () => {
        findAllByTestIdUnique(
          panelRenderer.root,
          "bot-tasks-detail-open-thread-tsk_cross_linked_only",
        )[0]!.props.onPress();
      });
      expect(openWorkbenchCalls[0]).toEqual(
        expect.objectContaining({
          hostId: "m4",
          botId: "caller-bot",
          threadId: "thr_caller_brief",
        }),
      );

      // Load page 2 via nextCursor button
      await act(async () => {
        findAllByTestIdUnique(panelRenderer.root, "bot-tasks-load-more-btn")[0]!.props.onPress();
      });
      await flushUi();
      expect(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-load-more-btn")).toHaveLength(0);

      // Task 2: open group header resolves real botId ("caller-bot") from availableBots thread table
      await act(async () => {
        findAllByTestIdUnique(
          panelRenderer.root,
          "bot-tasks-thread-group-open-thr_caller_local",
        )[0]!.props.onPress();
      });
      expect(openWorkbenchCalls[1]).toEqual(
        expect.objectContaining({
          hostId: "m4",
          botId: "caller-bot",
          threadId: "thr_caller_local",
        }),
      );

      // Task 3: unknown sourceThreadId in All-Bots mode has NO wrong ownerBotId fallback jump button
      expect(
        findAllByTestIdUnique(
          panelRenderer.root,
          "bot-tasks-thread-group-open-thr_missing_everywhere",
        ),
      ).toHaveLength(0);
      expect(
        findAllByTestIdUnique(panelRenderer.root, "bot-task-open-thread-tsk_unknown_thread"),
      ).toHaveLength(0);
    } finally {
      await act(async () => {
        panelRenderer.unmount();
      });
      reg.dispose();
    }
  });

  it("supports sort switcher, hides superseded failures under History, highlights real failed child with reason, and keeps Tech Details collapsed", async () => {
    const yesterdayIso = new Date(Date.now() - 26 * 60 * 60_000).toISOString();
    const tenMinsAgoIso = new Date(Date.now() - 10 * 60_000).toISOString();
    const oneHourAgoIso = new Date(Date.now() - 60 * 60_000).toISOString();

    const supersededTask = makeTask({
      taskId: "tsk_ui_superseded",
      title: "Recovered fixture sync",
      status: "in_progress",
      priority: "normal",
      createdAt: yesterdayIso,
      startedAt: yesterdayIso,
      updatedAt: tenMinsAgoIso,
      executionSummary: {
        activeCount: 0,
        terminalCount: 2,
        failedCount: 0,
        lastTerminalAt: tenMinsAgoIso,
        links: [
          {
            linkId: "lnk_ui_sup_old",
            kind: "delegation",
            targetId: "del_ui_sup_old",
            relation: "delegates",
            targetBotId: SAMPLE_BOT_SUMMARY.bot.id,
            workspaceId: null,
            label: "Old attempt",
            runtimeStatus: "failed",
            pendingPermissions: 0,
            failureReason: "Staging timeout",
            superseded: true,
          },
        ],
      },
      driftState: "none",
      progress: {
        self: { acceptanceTotal: 1, acceptanceDone: 0, lastNote: null },
        execution: {
          agentActive: 0,
          agentTerminal: 0,
          agentFailed: 0,
          delegationActive: 0,
          delegationSettled: 2,
          delegationFailed: 0,
          handoffActive: 0,
          handoffSettled: 0,
          pendingPermissions: 0,
        },
      },
    });

    const realFailTask = makeTask({
      taskId: "tsk_ui_real_fail",
      title: "CDN warm-up broken",
      status: "in_progress",
      priority: "urgent",
      createdAt: oneHourAgoIso,
      startedAt: oneHourAgoIso,
      updatedAt: oneHourAgoIso,
      executionSummary: {
        activeCount: 0,
        terminalCount: 1,
        failedCount: 1,
        lastTerminalAt: oneHourAgoIso,
        links: [
          {
            linkId: "lnk_ui_real_1",
            kind: "delegation",
            targetId: "del_ui_real_1",
            relation: "delegates",
            targetBotId: SAMPLE_BOT_SUMMARY.bot.id,
            workspaceId: null,
            label: "Warm up edge",
            runtimeStatus: "failed",
            pendingPermissions: 0,
            failureReason: "HTTP 503 on eu-west-1",
          },
        ],
      },
      driftState: "needs_review",
      progress: {
        self: { acceptanceTotal: 1, acceptanceDone: 0, lastNote: null },
        subtree: {
          total: 1,
          pending: 0,
          inProgress: 1,
          waiting: 0,
          blocked: 0,
          done: 0,
          cancelled: 0,
          failed: 1,
          effectiveTotal: 1,
          blockedReasons: [],
          settled: false,
          stuck: true,
        },
        execution: {
          agentActive: 0,
          agentTerminal: 0,
          agentFailed: 0,
          delegationActive: 0,
          delegationSettled: 1,
          delegationFailed: 1,
          handoffActive: 0,
          handoffSettled: 0,
          pendingPermissions: 0,
        },
      },
    });

    const doneLegacyFailTask = makeTask({
      taskId: "tsk_ui_done_legacy",
      title: "Done with old failed link",
      status: "done",
      priority: "low",
      createdAt: yesterdayIso,
      updatedAt: yesterdayIso,
      completedAt: yesterdayIso,
      executionSummary: {
        activeCount: 0,
        terminalCount: 1,
        failedCount: 1,
        lastTerminalAt: yesterdayIso,
        links: [],
      },
      progress: {
        self: { acceptanceTotal: 0, acceptanceDone: 0, lastNote: null },
        execution: {
          agentActive: 0,
          agentTerminal: 1,
          agentFailed: 1,
          delegationActive: 0,
          delegationSettled: 0,
          delegationFailed: 0,
          handoffActive: 0,
          handoffSettled: 0,
          pendingPermissions: 0,
        },
      },
    });

    const reg = registerTeamCollabHost(
      makeBaseHostInput({
        hostId: "h_readability",
        listBotTasks: async () => ({
          hostId: "h_readability",
          tasks: [doneLegacyFailTask, realFailTask, supersededTask],
          counts: {
            total: 3,
            active: 2,
            pending: 0,
            inProgress: 2,
            waiting: 0,
            blocked: 0,
            done: 1,
            cancelled: 0,
            driftAlert: 1,
            pendingConfirm: 0,
            waitingPermission: 0,
          },
          nextCursor: null,
        }),
        getBotTask: async (input) => {
          if (input.taskId === supersededTask.taskId) {
            return {
              found: true,
              canEdit: false,
              detail: {
                task: supersededTask,
                events: [],
                parentTask: null,
                childTasks: [],
                delegations: [],
                outboundDelegations: [],
                completedItems: [],
              },
            };
          }
          return {
            found: true,
            canEdit: false,
            detail: {
              task: realFailTask,
              events: [],
              parentTask: null,
              childTasks: [
                {
                  taskId: "tsk_ui_real_child",
                  title: "eu-west-1 probe",
                  status: "in_progress",
                  ownerBotId: SAMPLE_BOT_SUMMARY.bot.id,
                  driftState: "needs_review",
                  createdAt: oneHourAgoIso,
                  startedAt: oneHourAgoIso,
                  updatedAt: oneHourAgoIso,
                  failedCount: 1,
                  failureReason: "HTTP 503 on eu-west-1",
                },
              ],
              delegations: [],
              outboundDelegations: [],
              completedItems: [],
            },
          };
        },
      }),
    );

    let panelRenderer!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        panelRenderer = TestRenderer.create(
          <BotTasksPanel
            theme={TEST_THEME}
            hostEntry={reg.entry}
            bot={SAMPLE_BOT_SUMMARY.bot}
            actorMemberId="jerry"
            canEdit={false}
          />,
        );
      });
      await flushUi();

      // Default sort hint visible & order: in_progress (supersededTask) -> failed (realFailTask) -> done
      expect(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-sort-bar")).toHaveLength(1);
      expect(findAllByTestIdUnique(panelRenderer.root, "bot-tasks-sort-hint")).toHaveLength(1);

      const getCardOrder = () =>
        panelRenderer.root
          .findAll(
            (n) =>
              typeof n.props?.testID === "string" && n.props.testID.startsWith("bot-task-item-"),
          )
          .map((n) => n.props.testID as string);

      expect(getCardOrder()).toEqual([
        "bot-task-item-tsk_ui_superseded",
        "bot-task-item-tsk_ui_real_fail",
        "bot-task-item-tsk_ui_done_legacy",
      ]);

      // Terminal task never gets a red runtime badge
      const doneCard = findAllByTestIdUnique(
        panelRenderer.root,
        "bot-task-item-tsk_ui_done_legacy",
      )[0]!;
      expect(
        doneCard.findAll((n) => n.props?.testID === "bot-task-runtime-badge-tsk_ui_done_legacy"),
      ).toHaveLength(0);

      // Superseded task does NOT get a red runtime badge
      const supCard = findAllByTestIdUnique(
        panelRenderer.root,
        "bot-task-item-tsk_ui_superseded",
      )[0]!;
      expect(
        supCard.findAll((n) => n.props?.testID === "bot-task-runtime-badge-tsk_ui_superseded"),
      ).toHaveLength(0);

      // Switch sort to priority -> urgent (realFailTask) moves to top & default hint hides
      await act(async () => {
        findAllByTestIdUnique(panelRenderer.root, "bot-tasks-sort-priority")[0]!.props.onPress();
      });
      await flushUi();
      expect(getCardOrder()[0]).toBe("bot-task-item-tsk_ui_real_fail");
      expect(
        panelRenderer.root.findAll((n) => n.props?.testID === "bot-tasks-sort-hint"),
      ).toHaveLength(0);

      // Expand supersededTask -> History & Tech Details collapsed by default; expanding History reveals superseded failure
      await act(async () => {
        panelRenderer.root
          .find(
            (n) =>
              n.type === Pressable && n.props?.testID === "bot-task-expand-btn-tsk_ui_superseded",
          )
          .props.onPress();
      });
      await flushUi();
      expect(
        findAllByTestIdUnique(panelRenderer.root, "bot-task-tech-toggle-tsk_ui_superseded"),
      ).toHaveLength(1);
      expect(
        panelRenderer.root.findAll(
          (n) => n.props?.testID === "bot-task-detail-tech-tsk_ui_superseded",
        ),
      ).toHaveLength(0);
      expect(
        findAllByTestIdUnique(panelRenderer.root, "bot-task-history-toggle-tsk_ui_superseded"),
      ).toHaveLength(1);
      expect(
        collectText(
          findAllByTestIdUnique(
            panelRenderer.root,
            "bot-task-detail-history-tsk_ui_superseded",
          )[0]!,
        ),
      ).not.toContain("Old attempt");
      await act(async () => {
        panelRenderer.root
          .find(
            (n) =>
              n.type === Pressable &&
              n.props?.testID === "bot-task-history-toggle-tsk_ui_superseded",
          )
          .props.onPress();
      });
      await flushUi();
      const historyText = collectText(
        findAllByTestIdUnique(panelRenderer.root, "bot-task-detail-history-tsk_ui_superseded")[0]!,
      );
      expect(historyText).toContain("Old attempt");
      expect(historyText).toContain("bots.tasksFailureReasonPrefix");
      expect(historyText).toContain("bots.tasksHistorySupersededTag");

      // Expand realFailTask -> child row shows failure reason inline
      await act(async () => {
        panelRenderer.root
          .find(
            (n) =>
              n.type === Pressable && n.props?.testID === "bot-task-expand-btn-tsk_ui_real_fail",
          )
          .props.onPress();
      });
      await flushUi();
      expect(
        collectText(
          findAllByTestIdUnique(panelRenderer.root, "bot-task-child-failure-tsk_ui_real_child")[0]!,
        ),
      ).toContain("bots.tasksFailureReasonPrefix");
    } finally {
      await act(async () => {
        panelRenderer.unmount();
      });
      reg.dispose();
    }
  });

  it("debounces rapid task event pulses, folds concurrent in-flight refreshes into one trailing rerun, and isolates targetKey switches and unmount", async () => {
    vi.useFakeTimers();
    const emptyCounts = {
      total: 0,
      active: 0,
      pending: 0,
      inProgress: 0,
      waiting: 0,
      blocked: 0,
      done: 0,
      cancelled: 0,
      driftAlert: 0,
      pendingConfirm: 0,
      waitingPermission: 0,
      receivedActive: 0,
      outboundActive: 0,
    };
    const makeRes = () => ({ hostId: "m4", tasks: [], counts: emptyCounts, nextCursor: null });
    type ListRes = ReturnType<typeof makeRes>;
    const pendingResolvers: Array<{ botId?: string; resolve: (val: ListRes) => void }> = [];
    let holdNext = false;
    let callCount = 0;

    const reg = registerTeamCollabHost(
      makeBaseHostInput({
        listBotTasks: async (input) => {
          callCount += 1;
          if (holdNext) {
            holdNext = false;
            return new Promise<ListRes>((resolve) => {
              pendingResolvers.push({ botId: input?.botId, resolve });
            });
          }
          return makeRes();
        },
      }),
    );

    const botA = SAMPLE_BOT_SUMMARY.bot;
    const botB = { ...SAMPLE_BOT_SUMMARY.bot, id: "bot-b", name: "Bot B" };
    let renderer!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <BotTasksPanel
            theme={TEST_THEME}
            hostEntry={reg.entry}
            bot={botA}
            actorMemberId="jerry"
            canEdit
          />,
        );
        await Promise.resolve();
      });
      expect(callCount).toBe(1);

      // 1. 10 rapid event pulses coalesce into 1 silent loadTasks after 200ms
      await act(async () => {
        Array.from({ length: 10 }).forEach(() => {
          notifyBotTasksChanged();
        });
        await vi.advanceTimersByTimeAsync(199);
      });
      expect(callCount).toBe(1);

      holdNext = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
      });
      expect(callCount).toBe(2);
      expect(pendingResolvers).toHaveLength(1);

      // 2. While call #2 is in-flight, pulses past 200ms mark dirty without issuing a concurrent call
      await act(async () => {
        Array.from({ length: 10 }).forEach(() => {
          notifyBotTasksChanged();
        });
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(callCount).toBe(2);

      // Resolving call #2 triggers exactly 1 follow-up silent refresh
      await act(async () => {
        pendingResolvers.shift()!.resolve(makeRes());
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(callCount).toBe(3);

      // 3. Switching targetKey while an old request is in-flight + dirty clears dirty and ignores old finally
      holdNext = true;
      await act(async () => {
        notifyBotTasksChanged();
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(callCount).toBe(4);
      const oldBotAResolver = pendingResolvers.shift()!;
      expect(oldBotAResolver.botId).toBe(botA.id);

      await act(async () => {
        notifyBotTasksChanged();
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(callCount).toBe(4);

      await act(async () => {
        renderer.update(
          <BotTasksPanel
            theme={TEST_THEME}
            hostEntry={reg.entry}
            bot={botB}
            actorMemberId="jerry"
            canEdit
          />,
        );
        await Promise.resolve();
      });
      expect(callCount).toBe(5);

      await act(async () => {
        oldBotAResolver.resolve(makeRes());
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(callCount).toBe(5);

      // 4. Unmount clears pending debounce timer so no leaked call fires later
      await act(async () => {
        notifyBotTasksChanged();
        await vi.advanceTimersByTimeAsync(100);
      });
      await act(async () => {
        renderer.unmount();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(callCount).toBe(5);
    } finally {
      vi.useRealTimers();
      reg.dispose();
    }
  });

  it("flushes sustained task event pulses at maxWait=1000ms and cleans up timers on unmount", async () => {
    vi.useFakeTimers();
    const emptyCounts = {
      total: 0,
      active: 0,
      pending: 0,
      inProgress: 0,
      waiting: 0,
      blocked: 0,
      done: 0,
      cancelled: 0,
      driftAlert: 0,
      pendingConfirm: 0,
      waitingPermission: 0,
      receivedActive: 0,
      outboundActive: 0,
    };
    let callCount = 0;
    const reg = registerTeamCollabHost(
      makeBaseHostInput({
        listBotTasks: async () => {
          callCount += 1;
          return { hostId: "m4", tasks: [], counts: emptyCounts, nextCursor: null };
        },
      }),
    );

    let renderer!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <BotTasksPanel
            theme={TEST_THEME}
            hostEntry={reg.entry}
            bot={SAMPLE_BOT_SUMMARY.bot}
            actorMemberId="jerry"
            canEdit
          />,
        );
        await Promise.resolve();
      });
      expect(callCount).toBe(1);

      await act(async () => {
        await Array.from({ length: 12 }).reduce<Promise<void>>(async (prev, _item, idx) => {
          await prev;
          notifyBotTasksChanged();
          if (idx < 11) {
            await vi.advanceTimersByTimeAsync(100);
          }
        }, Promise.resolve());
      });
      expect(callCount).toBeGreaterThanOrEqual(2);
      const countAfterStorm = callCount;

      await act(async () => {
        renderer.unmount();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(callCount).toBe(countAfterStorm);
    } finally {
      vi.useRealTimers();
      reg.dispose();
    }
  });
});
