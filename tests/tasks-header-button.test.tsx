import React, { act } from "react";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginTheme } from "@getpaseo/plugin";
import type {
  PluginButton,
  PluginButtonContentProps,
  PluginButtonRegistration,
  PluginHeaderButtonContribution,
  PluginText,
} from "@getpaseo/plugin/client";
import en from "../client/locales/en.json";
import zhCN from "../client/locales/zh-CN.json";
import { collectTextContent, TEST_BOT_THEME } from "./helpers/rnw-test-utils.js";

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
  registerTeamCollabHost,
  resetTeamCollabHostRegistry,
  subscribeFocusBotTask,
  subscribeOpenBotInbox,
} from "../client/host-registry.js";
import {
  computeTasksHeaderBadgeCount,
  createTasksHeaderButtonController,
  formatTasksHeaderBadgeLabel,
  sliceTasksHeaderPopoverItems,
  TASKS_HEADER_BUTTON_ID,
} from "../client/tasks-header-badge.js";
import {
  TasksHeaderBadgeIconView,
  TasksHeaderPopover,
  type TasksHeaderDriftTaskItem,
  type TasksHeaderInterventionItem,
} from "../client/tasks-header-popover.js";
import { resetSidebarPreferencesForTests } from "../client/web.js";
import { BotTaskRecordSchema, type BotTaskRecord } from "../shared/contracts.js";

function makeDriftTask(id: string, title: string, updatedAt: string): TasksHeaderDriftTaskItem {
  const task: BotTaskRecord = BotTaskRecordSchema.parse({
    taskId: id,
    rootTaskId: id,
    parentTaskId: null,
    title,
    status: "in_progress",
    priority: "normal",
    ownerBotId: "bot-ops",
    ownerBotName: "OPS",
    requesterKind: "member",
    requesterId: "alice",
    sourceThreadId: "thr_1",
    driftState: "needs_review",
    driftReason: "execution_failed_or_closed",
    createdAt: "2026-12-20T09:00:00.000Z",
    updatedAt,
  });
  return { hostId: "srv_local", task };
}

function makeIntervention(
  id: string,
  title: string,
  status: TasksHeaderInterventionItem["status"] = "needs_input",
): TasksHeaderInterventionItem {
  return {
    hostId: "srv_local",
    botId: "bot-cto",
    botName: "CTO",
    threadId: id,
    threadTitle: title,
    status,
    pendingPermissions: status === "waiting_permission" ? 1 : 0,
    lastActivityAt: "2026-12-20T10:00:00.000Z",
  };
}

function makePopoverBaseProps(close = vi.fn()): PluginButtonContentProps {
  return {
    context: "workspace",
    workspaceId: "ws_1",
    host: { id: "srv_local", label: "Local" },
    layout: { compact: false, platform: "web" },
    theme: TEST_BOT_THEME as unknown as PluginTheme,
    close,
  };
}

describe("tasks header badge, controller, popover, and i18n", () => {
  beforeEach(() => {
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
  });

  afterEach(() => {
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
    vi.restoreAllMocks();
  });

  it("sums ONLY interventionCount and driftAlertTaskCount in computeTasksHeaderBadgeCount", () => {
    expect(computeTasksHeaderBadgeCount(null)).toBe(0);
    expect(computeTasksHeaderBadgeCount(undefined)).toBe(0);
    expect(
      computeTasksHeaderBadgeCount({
        interventionCount: 0,
        driftAlertTaskCount: 0,
      }),
    ).toBe(0);
    expect(
      computeTasksHeaderBadgeCount({
        interventionCount: 2,
        unreadMessageCount: 15,
        evolutionCount: 4,
        driftAlertTaskCount: 3,
        runningCount: 7,
        totalAttentionCount: 24,
      } as Parameters<typeof computeTasksHeaderBadgeCount>[0]),
    ).toBe(5);
    expect(
      computeTasksHeaderBadgeCount({
        interventionCount: -3,
        driftAlertTaskCount: Number.NaN,
      }),
    ).toBe(0);

    expect(formatTasksHeaderBadgeLabel(0)).toBe("");
    expect(formatTasksHeaderBadgeLabel(-1)).toBe("");
    expect(formatTasksHeaderBadgeLabel(4)).toBe("4");
    expect(formatTasksHeaderBadgeLabel(120)).toBe("99+");
  });

  it("caps popover list at 8 items without starving either non-empty group", () => {
    const interventions = Array.from({ length: 6 }, (_, i) =>
      makeIntervention(`thr_${i}`, `Input ${i}`),
    );
    const drifts = Array.from({ length: 5 }, (_, i) =>
      makeDriftTask(`tsk_${i}`, `Drift ${i}`, `2026-12-20T10:0${i}:00.000Z`),
    );

    const small = sliceTasksHeaderPopoverItems(interventions.slice(0, 2), drifts.slice(0, 2));
    expect(small.visibleInterventions).toHaveLength(2);
    expect(small.visibleDriftTasks).toHaveLength(2);
    expect(small.overflowCount).toBe(0);
    expect(small.totalCount).toBe(4);

    const balanced = sliceTasksHeaderPopoverItems(interventions, drifts);
    expect(balanced.visibleInterventions).toHaveLength(4);
    expect(balanced.visibleDriftTasks).toHaveLength(4);
    expect(balanced.overflowCount).toBe(3);
    expect(balanced.totalCount).toBe(11);

    const skewed = sliceTasksHeaderPopoverItems(interventions.slice(0, 2), drifts.concat(drifts));
    expect(skewed.visibleInterventions).toHaveLength(2);
    expect(skewed.visibleDriftTasks).toHaveLength(6);
    expect(skewed.overflowCount).toBe(4);
  });

  it("registers, deduplicates, updates, removes, and disposes header button via controller", () => {
    let enabled = false;
    let signature = "0:auto";
    let title: PluginText = "Bot Tasks";

    const registeredCalls: Array<PluginHeaderButtonContribution<PluginText>> = [];
    const handles = new Map<
      string,
      {
        update: ReturnType<typeof vi.fn<(patch: Partial<PluginButton<PluginText>>) => void>>;
        remove: ReturnType<typeof vi.fn<() => void>>;
      }
    >();

    const addHeaderButton = vi.fn((contribution: PluginHeaderButtonContribution<PluginText>) => {
      registeredCalls.push(contribution);
      const handle = {
        update: vi.fn<(patch: Partial<PluginButton<PluginText>>) => void>(),
        remove: vi.fn<() => void>(),
      };
      handles.set(contribution.workspaceId, handle);
      return handle as PluginButtonRegistration<PluginText>;
    });

    const controller = createTasksHeaderButtonController({
      addHeaderButton,
      isEnabled: () => enabled,
      getTitleAndSignature: () => ({ title, signature }),
      icon: () => null,
      Content: () => null,
    });

    const wsSet = new Set(["ws_1"]);
    controller.syncAll(wsSet);
    expect(addHeaderButton).not.toHaveBeenCalled();

    enabled = true;
    controller.syncAll(wsSet);
    expect(addHeaderButton).toHaveBeenCalledTimes(1);
    expect(registeredCalls[0]?.id).toBe(TASKS_HEADER_BUTTON_ID);
    expect("label" in registeredCalls[0]!.button).toBe(false);
    expect(registeredCalls[0]?.button.behavior.kind).toBe("popover");

    // Repeated sync with same signature must not re-register or call update
    controller.syncAll(wsSet);
    expect(addHeaderButton).toHaveBeenCalledTimes(1);
    expect(handles.get("ws_1")!.update).not.toHaveBeenCalled();

    // Signature change updates title in place
    signature = "3:en";
    title = "Bot Tasks (3 items need attention)";
    controller.syncAll(wsSet);
    expect(addHeaderButton).toHaveBeenCalledTimes(1);
    expect(handles.get("ws_1")!.update).toHaveBeenCalledWith({
      title: "Bot Tasks (3 items need attention)",
    });

    // Disabling immediately removes button
    enabled = false;
    controller.syncAll(wsSet);
    expect(handles.get("ws_1")!.remove).toHaveBeenCalledTimes(1);

    // Re-enabling registers again, dispose removes cleanly and blocks further sync
    enabled = true;
    controller.syncAll(wsSet);
    expect(addHeaderButton).toHaveBeenCalledTimes(2);
    const secondHandle = handles.get("ws_1")!;
    controller.dispose();
    expect(secondHandle.remove).toHaveBeenCalledTimes(1);
    controller.syncAll(wsSet);
    expect(addHeaderButton).toHaveBeenCalledTimes(2);
  });

  it("omits badge at 0 and renders count / 99+ when > 0", () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        <TasksHeaderBadgeIconView
          size={16}
          color="#111111"
          theme={TEST_BOT_THEME as unknown as PluginTheme}
          badgeCount={0}
        />,
      );
    });
    expect(renderer.root.findAllByProps({ testID: "tasks-header-badge" })).toHaveLength(0);

    act(() => {
      renderer.update(
        <TasksHeaderBadgeIconView
          size={16}
          color="#111111"
          theme={TEST_BOT_THEME as unknown as PluginTheme}
          badgeCount={5}
        />,
      );
    });
    const badgeNode = renderer.root.findByProps({ testID: "tasks-header-badge" });
    expect(collectTextContent(badgeNode).join("")).toBe("5");

    act(() => {
      renderer.update(
        <TasksHeaderBadgeIconView
          size={16}
          color="#111111"
          theme={TEST_BOT_THEME as unknown as PluginTheme}
          badgeCount={128}
        />,
      );
    });
    expect(
      collectTextContent(renderer.root.findByProps({ testID: "tasks-header-badge" })).join(""),
    ).toBe("99+");
    act(() => {
      renderer.unmount();
    });
  });

  it("routes popover clicks to Inbox, Workbench Tasks, and Open All (with unmounted fallbacks)", async () => {
    const inboxSpy = vi.fn();
    const focusTaskSpy = vi.fn();
    const openWorkbenchSpy = vi.fn();
    const openGraphSpy = vi.fn();

    const hostReg = registerTeamCollabHost({
      hostId: "srv_local",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      openBotWorkbench: openWorkbenchSpy,
      openBotGraph: openGraphSpy,
    });
    const unsubInbox = subscribeOpenBotInbox(inboxSpy);
    const unsubFocus = subscribeFocusBotTask(focusTaskSpy);

    const close = vi.fn();
    const interventions = Array.from({ length: 5 }, (_, i) =>
      makeIntervention(`thr_${i}`, `Input ${i}`, i === 0 ? "waiting_permission" : "needs_input"),
    );
    const drifts = Array.from({ length: 5 }, (_, i) =>
      makeDriftTask(`tsk_${i}`, `Drift ${i}`, `2026-12-20T10:0${i}:00.000Z`),
    );

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <TasksHeaderPopover
          {...makePopoverBaseProps(close)}
          initialInterventions={interventions}
          initialDriftTasks={drifts}
          skipAutoLoad
        />,
      );
    });

    const allText = collectTextContent(renderer.root).join("\n");
    expect(allText).toContain("+2 more");
    expect(allText).toContain("Needs intervention (5)");
    expect(allText).toContain("Drift alerts (5)");

    // Click intervention -> opens Inbox with focusInterventionKey
    const interventionBtn = renderer.root.findByProps({
      testID: "tasks-header-intervention-bot-cto-thr_0",
    });
    await act(async () => {
      interventionBtn.props.onPress();
    });
    expect(close).toHaveBeenCalledTimes(1);
    expect(inboxSpy).toHaveBeenCalledWith({
      focusInterventionKey: "srv_local:bot-cto:thr_0",
    });

    // Click drift alert -> focuses task & opens Workbench Tasks tab
    const driftBtn = renderer.root.findByProps({ testID: "tasks-header-drift-tsk_0" });
    await act(async () => {
      driftBtn.props.onPress();
    });
    expect(focusTaskSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        hostId: "srv_local",
        botId: "bot-ops",
        taskId: "tsk_0",
      }),
    );
    expect(openWorkbenchSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        hostId: "srv_local",
        botId: "bot-ops",
        inspectorTab: "tasks",
        focusTaskId: "tsk_0",
      }),
    );

    // Click "+2 more" -> opens Inbox
    const moreBtn = renderer.root.findByProps({ testID: "tasks-header-overflow-more" });
    await act(async () => {
      moreBtn.props.onPress();
    });
    expect(inboxSpy).toHaveBeenLastCalledWith({ focusInterventionKey: null });

    // Without mounted BotDock listener, intervention falls back to Workbench and Open All falls back to Graph
    unsubInbox();
    await act(async () => {
      interventionBtn.props.onPress();
    });
    expect(openWorkbenchSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        hostId: "srv_local",
        botId: "bot-cto",
        threadId: "thr_0",
      }),
    );

    await act(async () => {
      moreBtn.props.onPress();
    });
    expect(openGraphSpy).toHaveBeenCalledWith({ hostId: "srv_local" });

    unsubFocus();
    hostReg.dispose();
    await act(async () => {
      renderer.unmount();
    });
  });

  it("renders calm empty state when there are zero interventions and zero drift alerts", async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <TasksHeaderPopover
          {...makePopoverBaseProps()}
          initialInterventions={[]}
          initialDriftTasks={[]}
          skipAutoLoad
        />,
      );
    });
    expect(collectTextContent(renderer.root).join("\n")).toContain(
      "No interventions or drift alerts right now.",
    );
    await act(async () => {
      renderer.unmount();
    });
  });

  it("keeps all new settings and header Bot Tasks i18n keys present and non-empty in en & zh-CN", () => {
    const requiredSettingsKeys = [
      "sidebarTasksHeaderButtonLabel",
      "sidebarTasksHeaderButtonHint",
    ] as const;
    for (const key of requiredSettingsKeys) {
      expect(en.settings[key].trim().length, `en.settings.${key}`).toBeGreaterThan(0);
      expect(zhCN.settings[key].trim().length, `zhCN.settings.${key}`).toBeGreaterThan(0);
    }

    const requiredHeaderKeys = [
      "tasksButtonTitle",
      "tasksButtonTitleWithCountOne",
      "tasksButtonTitleWithCount",
      "tasksBadgeA11yOne",
      "tasksBadgeA11y",
      "tasksPopoverTitle",
      "tasksPopoverInterventionsGroup",
      "tasksPopoverDriftGroup",
      "tasksPopoverEmpty",
      "tasksPopoverOpenAll",
      "tasksPopoverMore",
    ] as const;
    for (const key of requiredHeaderKeys) {
      expect(en.header[key].trim().length, `en.header.${key}`).toBeGreaterThan(0);
      expect(zhCN.header[key].trim().length, `zhCN.header.${key}`).toBeGreaterThan(0);
    }
  });
});
