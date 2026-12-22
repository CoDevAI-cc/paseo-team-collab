import React, { act } from "react";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer from "react-test-renderer";
import { StyleSheet } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginButtonContentProps } from "@getpaseo/plugin/client";
import en from "../client/locales/en.json";
import {
  collectTextContent,
  findByTestIdUnique,
  TEST_BOT_THEME,
} from "./helpers/rnw-test-utils.js";

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: <T,>(config: T) => ({
    ...config,
    message: (key: string, params?: Record<string, unknown>) => ({ key, params }),
  }),
  getPaseoClient: () => null,
  openExternalUrl: async () => {},
  useSettings: () => [{ status: "missing" }, () => {}],
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string | number>) => {
      const parts = key.split(".");
      let cursor: unknown = en;
      for (const part of parts) {
        if (cursor && typeof cursor === "object" && part in (cursor as Record<string, unknown>)) {
          cursor = (cursor as Record<string, unknown>)[part];
        } else {
          return key;
        }
      }
      let out = typeof cursor === "string" ? cursor : key;
      if (params) {
        for (const [k, v] of Object.entries(params)) {
          out = out.replaceAll(`{{${k}}}`, String(v));
        }
      }
      return out;
    },
    locale: "en",
  }),
}));

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  return {
    Icon: ({ name }: { name?: string }) =>
      ReactMod.createElement(RnMod.View, { accessibilityLabel: `icon:${name ?? "unknown"}` }),
    Loading: () => ReactMod.createElement(RnMod.View, { testID: "loading" }),
    ScrollView: ({
      children,
      contentContainerStyle: _c,
      ...rest
    }: {
      children?: React.ReactNode;
      contentContainerStyle?: unknown;
    }) => ReactMod.createElement(RnMod.View, rest, children),
  };
});

import {
  publishSharedBotSummaries,
  registerTeamCollabHost,
  resetTeamCollabHostRegistry,
} from "../client/host-registry.js";
import {
  clearPendingTasksHeaderIosNavTimerForTests,
  TasksHeaderBadgeIconView,
  TasksHeaderPopover,
} from "../client/tasks-header-popover.js";
import { resetSidebarPreferencesForTests } from "../client/web.js";
import { BotTaskRecordSchema, type BotRuntimeSummary } from "../shared/contracts.js";

function makePopoverProps(hostId = "srv_local"): PluginButtonContentProps {
  return {
    context: "workspace",
    workspaceId: "ws_1",
    host: { id: hostId, label: hostId },
    layout: { compact: false, platform: "web" },
    theme: TEST_BOT_THEME as unknown as PluginTheme,
    close: vi.fn(),
  };
}

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function makeTask(
  taskId: string,
  title: string,
  driftState: "none" | "pending_confirm" | "needs_review",
  driftReason:
    | "execution_finished_unconfirmed"
    | "execution_failed_or_closed"
    | "subtree_finished_unconfirmed"
    | null,
) {
  return BotTaskRecordSchema.parse({
    taskId,
    rootTaskId: taskId,
    parentTaskId: null,
    title,
    status: "in_progress",
    priority: "normal",
    ownerBotId: "bot-ops",
    ownerBotName: "Ops Bot",
    requesterKind: "member",
    requesterId: "alice",
    sourceThreadId: "thr_1",
    driftState,
    driftReason,
    createdAt: "2026-12-20T09:00:00.000Z",
    updatedAt: "2026-12-20T10:00:00.000Z",
  });
}

describe("TasksHeaderPopover regression (Batch 5.4)", () => {
  beforeEach(() => {
    clearPendingTasksHeaderIosNavTimerForTests();
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
    publishSharedBotSummaries([]);
  });

  afterEach(() => {
    clearPendingTasksHeaderIosNavTimerForTests();
    publishSharedBotSummaries([]);
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
    vi.restoreAllMocks();
  });

  it("queries onlyDriftAlert=true and renders strictly interventions and drift alerts (no routine active tasks)", async () => {
    const allTasks = [
      makeTask("tsk_routine_active", "Routine checkout copy tweak", "none", null),
      makeTask(
        "tsk_pending_confirm",
        "Clean finished rollup awaiting confirmation",
        "pending_confirm",
        "subtree_finished_unconfirmed",
      ),
      makeTask(
        "tsk_drift_alert",
        "Failed canary deployment requires review",
        "needs_review",
        "execution_failed_or_closed",
      ),
    ];
    const listBotTasksMock = vi.fn(async (input?: { onlyDriftAlert?: boolean }) => ({
      hostId: "srv_local",
      tasks: input?.onlyDriftAlert
        ? allTasks.filter((t) => t.driftState === "needs_review")
        : allTasks,
      counts: {
        total: 3,
        active: 3,
        pending: 0,
        inProgress: 3,
        waiting: 0,
        blocked: 0,
        done: 0,
        cancelled: 0,
        driftAlert: 1,
        pendingConfirm: 1,
        waitingPermission: 0,
      },
      nextCursor: null,
    }));

    const getBotInboxMock = vi.fn(async () => ({
      hostId: "srv_local",
      pendingEvolution: [],
      needsInput: [
        {
          botId: "bot-cto",
          botName: "CTO Bot",
          threadId: "thr_perm",
          threadTitle: "Approve prod migration",
          status: "waiting_permission" as const,
          pendingPermissions: 1,
          lastActivityAt: "2026-12-20T10:05:00.000Z",
        },
      ],
      activities: [
        {
          id: "act_routine_1",
          botId: "bot-cto",
          botName: "CTO Bot",
          kind: "manual" as const,
          status: "running",
          summary: "Routine active sprint sync",
          at: "2026-12-20T10:04:00.000Z",
          threadId: "thr_routine_run",
          triggerRunId: null,
        },
      ],
    }));

    const reg = registerTeamCollabHost({
      hostId: "srv_local",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      listBots: async () => ({ hostId: "srv_local", bots: [] }),
      getBotInbox: getBotInboxMock,
      listBotTasks: listBotTasksMock,
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<TasksHeaderPopover {...makePopoverProps("srv_local")} />);
      await flush();
    });

    expect(listBotTasksMock).toHaveBeenCalledTimes(1);
    expect(listBotTasksMock).toHaveBeenCalledWith(
      expect.objectContaining({
        onlyDriftAlert: true,
      }),
    );

    const text = collectTextContent(tree.root).join("\n");
    expect(text).toContain("Approve prod migration");
    expect(text).toContain("Failed canary deployment requires review");
    expect(text).not.toContain("Routine checkout copy tweak");
    expect(text).not.toContain("Clean finished rollup awaiting confirmation");
    expect(text).not.toContain("Routine active sprint sync");

    expect(
      findByTestIdUnique(tree.root, "tasks-header-intervention-bot-cto-thr_perm"),
    ).toBeDefined();
    expect(findByTestIdUnique(tree.root, "tasks-header-drift-tsk_drift_alert")).toBeDefined();

    await act(async () => tree.unmount());
    reg.dispose();
  });

  it("filters fallback bot summaries to waiting_permission, needs_input, and error when getBotInbox is absent", async () => {
    publishSharedBotSummaries([
      {
        hostId: "srv_local",
        bot: { id: "bot-ops", name: "Ops Bot" },
        threads: [
          {
            threadId: "thr_running",
            title: "Routine running thread",
            liveStatus: "running",
            pendingPermissions: 0,
            lastActivityAt: "2026-12-20T10:01:00.000Z",
            archivedAt: null,
          },
          {
            threadId: "thr_idle",
            title: "Idle thread",
            liveStatus: "idle",
            pendingPermissions: 0,
            lastActivityAt: "2026-12-20T10:00:00.000Z",
            archivedAt: null,
          },
          {
            threadId: "thr_archived_err",
            title: "Archived error thread",
            liveStatus: "error",
            pendingPermissions: 0,
            lastActivityAt: "2026-12-20T10:02:00.000Z",
            archivedAt: "2026-12-20T10:03:00.000Z",
          },
          {
            threadId: "thr_needs_reply",
            title: "Decision needed on rollback",
            liveStatus: "needs_input",
            pendingPermissions: 0,
            lastActivityAt: "2026-12-20T10:04:00.000Z",
            archivedAt: null,
          },
        ],
      } as unknown as BotRuntimeSummary,
    ]);

    const reg = registerTeamCollabHost({
      hostId: "srv_local",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      listBots: async () => ({ hostId: "srv_local", bots: [] }),
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<TasksHeaderPopover {...makePopoverProps("srv_local")} />);
      await flush();
    });

    const text = collectTextContent(tree.root).join("\n");
    expect(text).toContain("Decision needed on rollback");
    expect(text).not.toContain("Routine running thread");
    expect(text).not.toContain("Idle thread");
    expect(text).not.toContain("Archived error thread");

    await act(async () => tree.unmount());
    reg.dispose();
  });

  it("discards stale async alert responses when unmounted before resolution", async () => {
    let resolveSlow!: (val: {
      hostId: string;
      pendingEvolution: [];
      needsInput: [];
      activities: [];
    }) => void;
    const slowPromise = new Promise<{
      hostId: string;
      pendingEvolution: [];
      needsInput: [];
      activities: [];
    }>((resolve) => {
      resolveSlow = resolve;
    });

    const reg = registerTeamCollabHost({
      hostId: "srv_local",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      listBots: async () => ({ hostId: "srv_local", bots: [] }),
      getBotInbox: () => slowPromise,
    });

    const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<TasksHeaderPopover {...makePopoverProps("srv_local")} />);
    });
    await act(async () => tree.unmount());
    await act(async () => {
      resolveSlow({ hostId: "srv_local", pendingEvolution: [], needsInput: [], activities: [] });
      await flush();
    });
    const nonDeprecationErrors = consoleErrSpy.mock.calls.filter(
      (args) => !String(args[0] ?? "").includes("react-test-renderer is deprecated"),
    );
    expect(nonDeprecationErrors).toEqual([]);
    reg.dispose();
  });

  it("offsets the badge pill outward to top:-3 right:-4 with minWidth:16", async () => {
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <TasksHeaderBadgeIconView
          size={16}
          color="#e5e7eb"
          theme={TEST_BOT_THEME as unknown as PluginTheme}
          badgeCount={3}
        />,
      );
    });
    const badge = findByTestIdUnique(tree.root, "tasks-header-badge");
    const st = StyleSheet.flatten(badge.props.style);
    expect(st?.top).toBe(-3);
    expect(st?.right).toBe(-4);
    expect(st?.minWidth).toBe(16);
    await act(async () => tree.unmount());
  });

  it("keeps the iOS close timer alive across unmount and cancels the prior timer on rapid re-trigger", async () => {
    vi.useFakeTimers();
    const openGraphSpy = vi.fn();
    const openWorkbenchSpy = vi.fn();
    const reg = registerTeamCollabHost({
      hostId: "srv_local",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      openBotGraph: openGraphSpy,
      openBotWorkbench: openWorkbenchSpy,
      listBots: async () => ({ hostId: "srv_local", bots: [] }),
    });
    const driftItem = {
      hostId: "srv_local",
      task: makeTask("tsk_drift_1", "Drift alert", "needs_review", "execution_failed_or_closed"),
    };
    const iosProps = {
      ...makePopoverProps("srv_local"),
      layout: { compact: true, platform: "ios" as const },
      initialInterventions: [],
      initialDriftTasks: [driftItem],
      skipAutoLoad: true,
    };

    try {
      // 1. Immediate host unmount after close() must NOT cancel the deferred navigation callback
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(<TasksHeaderPopover {...iosProps} />);
      });
      const openAllBtn = tree.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.accessibilityLabel === en.header.tasksPopoverOpenAll,
      )[0]!;
      act(() => {
        openAllBtn.props.onPress();
      });
      expect(iosProps.close).toHaveBeenCalledTimes(1);
      act(() => {
        tree.unmount();
      });
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(openGraphSpy).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(openGraphSpy).toHaveBeenCalledTimes(1);

      openGraphSpy.mockClear();

      // 2. Rapid reopen + second tap before 250ms cancels the first and runs only the second
      await act(async () => {
        tree = TestRenderer.create(<TasksHeaderPopover {...iosProps} />);
      });
      const openAllBtn2 = tree.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.accessibilityLabel === en.header.tasksPopoverOpenAll,
      )[0]!;
      act(() => {
        openAllBtn2.props.onPress();
      });
      act(() => {
        tree.unmount();
      });
      act(() => {
        vi.advanceTimersByTime(100);
      });
      await act(async () => {
        tree = TestRenderer.create(<TasksHeaderPopover {...iosProps} />);
      });
      const driftBtn = findByTestIdUnique(tree.root, "tasks-header-drift-tsk_drift_1");
      act(() => {
        driftBtn.props.onPress();
      });
      act(() => {
        tree.unmount();
      });
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(openGraphSpy).not.toHaveBeenCalled();
      expect(openWorkbenchSpy).toHaveBeenCalledTimes(1);
    } finally {
      clearPendingTasksHeaderIosNavTimerForTests();
      vi.useRealTimers();
      reg.dispose();
    }
  });
});
