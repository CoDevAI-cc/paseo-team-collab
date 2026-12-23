import React, { act } from "react";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer from "react-test-renderer";
import { Pressable, StyleSheet } from "react-native";
import { afterEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import zhCNMessages from "../client/locales/zh-CN.json";
import * as previewHost from "../preview/host.js";

function lookupMessage(
  dict: Record<string, unknown>,
  key: string,
  params?: Record<string, string | number>,
): string {
  const parts = key.split(".");
  let cursor: unknown = dict;
  parts.forEach((part) => {
    if (cursor && typeof cursor === "object" && part in (cursor as Record<string, unknown>)) {
      cursor = (cursor as Record<string, unknown>)[part];
    } else {
      cursor = key;
    }
  });
  let text = typeof cursor === "string" ? cursor : key;
  if (params) {
    Object.entries(params).forEach(([k, v]) => {
      text = text.replaceAll(`{{${k}}}`, String(v));
    });
  }
  return text;
}

const activeLocaleBox = vi.hoisted(() => ({ current: "en" as "en" | "zh-CN" }));

const toastMocks = vi.hoisted(() => ({
  show: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

type PreviewHostModule = typeof import("../preview/host.js");
const hostModuleBox = vi.hoisted(() => ({ current: null as PreviewHostModule | null }));
hostModuleBox.current = previewHost;

const translationsByLocale = vi.hoisted(() => ({
  en: null as {
    t: (key: string, params?: Record<string, string | number>) => string;
    locale: "en";
  } | null,
  "zh-CN": null as {
    t: (key: string, params?: Record<string, string | number>) => string;
    locale: "zh-CN";
  } | null,
}));

vi.mock("@getpaseo/plugin/client", async () => {
  const utils = await import("./helpers/rnw-test-utils.js");
  const base = utils.createBotUiClientMock({ hostModuleBox });
  const enObj = {
    t: (key: string, params?: Record<string, string | number>) =>
      lookupMessage(enMessages as Record<string, unknown>, key, params),
    locale: "en" as const,
  };
  const zhObj = {
    t: (key: string, params?: Record<string, string | number>) =>
      lookupMessage(zhCNMessages as Record<string, unknown>, key, params),
    locale: "zh-CN" as const,
  };
  translationsByLocale.en = enObj;
  translationsByLocale["zh-CN"] = zhObj;
  const stableNoopRpc = async () => ({});
  return {
    ...base,
    openExternalUrl: async () => {},
    useRpc: () => stableNoopRpc,
    useTranslation: () =>
      activeLocaleBox.current === "zh-CN"
        ? translationsByLocale["zh-CN"]!
        : translationsByLocale.en!,
  };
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

import { AuditView } from "../client/audit-view.js";
import { BotGraphDetailDrawer } from "../client/bot-graph-detail-drawer.js";
import {
  BotTaskDecisionChip,
  BotTaskDecisionsSection,
} from "../client/bot-task-decisions-section.js";
import { BotTasksPanel } from "../client/bot-tasks-panel.js";
import {
  registerTeamCollabHost,
  resetTeamCollabHostRegistry,
  type TeamCollabHostEntry,
} from "../client/host-registry.js";
import {
  buildShowcaseAuditOutput,
  buildShowcaseBotTaskDetail,
  buildShowcaseBotTaskFlow,
  buildShowcaseBotTopology,
  buildShowcaseSidebarSnapshot,
} from "../preview/showcase.js";
import type {
  BotTaskAutoDecisionSummary,
  BotTaskDecision,
  BotTaskRecord,
} from "../shared/contracts.js";
import {
  capturePlatformAndWindow,
  collectNativeViolations,
  collectTextContent,
  findAllByTestIdUnique,
  findByTestIdUnique,
  restorePlatformAndWindow,
  SAMPLE_BOT_SUMMARY,
  setPlatformOs,
  TEST_BOT_THEME,
} from "./helpers/rnw-test-utils.js";

const PLATFORM_WINDOW_SNAPSHOT = capturePlatformAndWindow();

async function flush() {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function makeDecision(overrides: Partial<BotTaskDecision> = {}): BotTaskDecision {
  return {
    decisionId: "dec_test_1",
    taskId: "tsk_1",
    delegationId: null,
    botId: SAMPLE_BOT_SUMMARY.bot.id,
    ownerMemberId: "alice",
    riskTier: "L1",
    proxyMode: "shadow",
    status: "pending_review",
    decidedBy: "proxy",
    topic: "Cache TTL policy",
    conclusion: "Keep 15m TTL",
    rationale: "Matches prior staging gate baseline",
    options: ["Keep 15m TTL", "Use 30m TTL"],
    confidence: 0.91,
    precedentIds: ["prc_1"],
    rollbackCost: "low",
    ruleHits: ["l1.default_routine", "domain:api"],
    commitAfter: "2026-12-23T12:00:00.000Z",
    overriddenAt: null,
    overrideChoice: null,
    overrideNote: null,
    createdAt: "2026-12-23T10:00:00.000Z",
    ...overrides,
  };
}

function makeTask(overrides: Partial<BotTaskRecord> = {}): BotTaskRecord {
  const taskId = overrides.taskId ?? "tsk_1";
  return {
    taskId,
    rootTaskId: overrides.rootTaskId ?? taskId,
    parentTaskId: null,
    title: "Verify Checkout Release",
    summary: "Run smoke checks",
    status: "in_progress",
    priority: "normal",
    ownerBotId: SAMPLE_BOT_SUMMARY.bot.id,
    ownerBotName: SAMPLE_BOT_SUMMARY.bot.name,
    requesterKind: "member",
    requesterId: "alice",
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
    createdAt: "2026-12-23T08:00:00.000Z",
    updatedAt: "2026-12-23T09:00:00.000Z",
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

function makeHostEntry(overrides: Partial<TeamCollabHostEntry> = {}): TeamCollabHostEntry {
  return {
    hostId: "m4",
    assignWorkspace: async () => ({
      workspaceId: "ws_1",
      memberId: "alice",
      owner: null,
      gitConfigured: true,
      isWorktree: true,
    }),
    fetchSnapshot: async () => ({
      hostId: "m4",
      members: [],
      workspaces: [],
      savedViews: [],
      memberPrefs: null,
      activeMemberId: "alice",
    }),
    latestSnapshot: null,
    confirmBotDecision: vi.fn(async ({ decisionId }) => ({
      ok: true,
      decision: makeDecision({ decisionId, status: "committed", decidedBy: "human" }),
      alreadyConfirmed: false,
    })),
    overrideBotDecision: vi.fn(async ({ decisionId, overrideChoice, overrideNote }) => ({
      ok: true,
      decision: makeDecision({
        decisionId,
        status: "overridden",
        decidedBy: "human",
        overrideChoice,
        overrideNote: overrideNote ?? null,
        overriddenAt: "2026-12-23T10:30:00.000Z",
      }),
      precedent: {
        precedentId: "prc_new",
        ownerMemberId: "alice",
        domain: "api",
        scenarioPattern: "Cache TTL policy",
        ruleSummary: overrideNote ?? overrideChoice,
        preferredChoice: overrideChoice,
        riskFloor: "L1",
        source: "override",
        weight: 3.0,
        overrideCount: 1,
        status: "active",
        updatedAt: "2026-12-23T10:30:00.000Z",
      },
      circuitBreakerTripped: false,
      dailyOverrideCount: 1,
      effectiveProxyMode: "shadow",
      threadCorrectionSent: true,
    })),
    ...overrides,
  } as unknown as TeamCollabHostEntry;
}

describe("BotTaskDecisionChip & BotTaskDecisionsSection UI", () => {
  afterEach(() => {
    activeLocaleBox.current = "en";
    vi.clearAllMocks();
    previewHost.resetPreviewHostState();
    resetTeamCollabHostRegistry();
    restorePlatformAndWindow(PLATFORM_WINDOW_SNAPSHOT);
  });

  it("returns null for empty summary and empty decisions", async () => {
    let chipNull!: TestRenderer.ReactTestRenderer;
    let chipEmpty!: TestRenderer.ReactTestRenderer;
    let sectionEmpty!: TestRenderer.ReactTestRenderer;

    await act(async () => {
      chipNull = TestRenderer.create(
        <BotTaskDecisionChip taskId="tsk_0" summary={null} theme={TEST_BOT_THEME} />,
      );
      chipEmpty = TestRenderer.create(
        <BotTaskDecisionChip
          taskId="tsk_0"
          summary={{
            total: 0,
            pendingReviewCount: 0,
            autoAppliedCount: 0,
            shadowCount: 0,
            overriddenCount: 0,
            escalatedCount: 0,
            latest: null,
          }}
          theme={TEST_BOT_THEME}
        />,
      );
      sectionEmpty = TestRenderer.create(
        <BotTaskDecisionsSection
          taskId="tsk_0"
          decisions={[]}
          canEdit
          actorMemberId="alice"
          hostEntry={makeHostEntry()}
          theme={TEST_BOT_THEME}
        />,
      );
    });

    expect(chipNull.toJSON()).toBeNull();
    expect(chipEmpty.toJSON()).toBeNull();
    expect(sectionEmpty.toJSON()).toBeNull();
  });

  it("enforces single-badge priority order on BotTaskDecisionChip", async () => {
    const cases: Array<{ summary: BotTaskAutoDecisionSummary; expected: string }> = [
      {
        summary: {
          total: 5,
          pendingReviewCount: 2,
          autoAppliedCount: 1,
          shadowCount: 1,
          overriddenCount: 1,
          escalatedCount: 1,
          latest: null,
        },
        expected: "Pending review 2",
      },
      {
        summary: {
          total: 4,
          pendingReviewCount: 0,
          autoAppliedCount: 3,
          shadowCount: 1,
          overriddenCount: 1,
          escalatedCount: 1,
          latest: null,
        },
        expected: "Auto-decided 3",
      },
      {
        summary: {
          total: 3,
          pendingReviewCount: 0,
          autoAppliedCount: 0,
          shadowCount: 2,
          overriddenCount: 1,
          escalatedCount: 1,
          latest: null,
        },
        expected: "Shadow 2",
      },
      {
        summary: {
          total: 2,
          pendingReviewCount: 0,
          autoAppliedCount: 0,
          shadowCount: 0,
          overriddenCount: 1,
          escalatedCount: 1,
          latest: null,
        },
        expected: "Overridden 1",
      },
      {
        summary: {
          total: 1,
          pendingReviewCount: 0,
          autoAppliedCount: 0,
          shadowCount: 0,
          overriddenCount: 0,
          escalatedCount: 1,
          latest: null,
        },
        expected: "Escalated 1",
      },
    ];

    for (const c of cases) {
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <BotTaskDecisionChip taskId="tsk_p" summary={c.summary} theme={TEST_BOT_THEME} />,
        );
      });
      expect(collectTextContent(tree.root).join(" ")).toContain(c.expected);
    }
  });

  it("renders <=32px collapsed rows, expands in-place with status->button matrix, and hides actions for read-only viewers", async () => {
    const statuses: Array<{
      status: BotTaskDecision["status"];
      expectConfirm: boolean;
      expectOverride: boolean;
    }> = [
      { status: "pending_review", expectConfirm: true, expectOverride: true },
      { status: "shadow", expectConfirm: true, expectOverride: true },
      { status: "auto_applied", expectConfirm: false, expectOverride: true },
      { status: "committed", expectConfirm: false, expectOverride: true },
      { status: "escalated_human", expectConfirm: false, expectOverride: true },
      { status: "overridden", expectConfirm: false, expectOverride: false },
    ];

    for (const item of statuses) {
      const dec = makeDecision({
        decisionId: `dec_${item.status}`,
        status: item.status,
        overrideChoice: item.status === "overridden" ? "Use 30m TTL" : null,
        overrideNote: item.status === "overridden" ? "Traffic burst" : null,
      });
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <BotTaskDecisionsSection
            taskId="tsk_m"
            decisions={[dec]}
            canEdit
            actorMemberId="alice"
            hostEntry={makeHostEntry()}
            theme={TEST_BOT_THEME}
          />,
        );
      });
      const row = findByTestIdUnique(tree.root, `bot-task-decision-row-${dec.decisionId}`);
      const flatStyle = StyleSheet.flatten(row.props.style) as Record<string, unknown>;
      expect(Number(flatStyle.minHeight)).toBeGreaterThanOrEqual(28);
      expect(Number(flatStyle.maxHeight)).toBeLessThanOrEqual(32);

      const rowText = collectTextContent(row).join(" ");
      expect(rowText).toContain(item.status === "overridden" ? "Use 30m TTL" : "Keep 15m TTL");

      await act(async () => {
        row.props.onPress();
      });

      const confirmBtns = findAllByTestIdUnique(
        tree.root,
        `bot-task-decision-confirm-${dec.decisionId}`,
      );
      const overrideBtns = findAllByTestIdUnique(
        tree.root,
        `bot-task-decision-override-${dec.decisionId}`,
      );
      expect(confirmBtns).toHaveLength(item.expectConfirm ? 1 : 0);
      expect(overrideBtns).toHaveLength(item.expectOverride ? 1 : 0);
    }

    // Read-only viewer sees zero interactive buttons even on pending_review.
    const pendingDec = makeDecision({ decisionId: "dec_ro", status: "pending_review" });
    let roTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      roTree = TestRenderer.create(
        <BotTaskDecisionsSection
          taskId="tsk_ro"
          decisions={[pendingDec]}
          canEdit={false}
          actorMemberId="bob"
          hostEntry={makeHostEntry()}
          theme={TEST_BOT_THEME}
        />,
      );
    });
    await act(async () => {
      findByTestIdUnique(roTree.root, "bot-task-decision-row-dec_ro").props.onPress();
    });
    expect(findAllByTestIdUnique(roTree.root, "bot-task-decision-confirm-dec_ro")).toHaveLength(0);
    expect(findAllByTestIdUnique(roTree.root, "bot-task-decision-override-dec_ro")).toHaveLength(0);
  });

  it("handles confirm, override with option pills, circuit breaker warning toast, error toast, and native styles", async () => {
    setPlatformOs("ios");
    const onMutated = vi.fn();
    const overrideBotDecision = vi.fn(async ({ decisionId, overrideChoice, overrideNote }) => ({
      ok: true,
      decision: makeDecision({
        decisionId,
        status: "overridden" as const,
        decidedBy: "human" as const,
        overrideChoice,
        overrideNote: overrideNote ?? null,
      }),
      precedent: {
        precedentId: "prc_cb",
        ownerMemberId: "alice",
        domain: "api",
        scenarioPattern: "Cache TTL policy",
        ruleSummary: overrideChoice,
        preferredChoice: overrideChoice,
        riskFloor: "L1" as const,
        source: "override" as const,
        weight: 3.0,
        overrideCount: 1,
        status: "active" as const,
        updatedAt: "2026-12-23T10:30:00.000Z",
      },
      circuitBreakerTripped: true,
      dailyOverrideCount: 2,
      effectiveProxyMode: "shadow" as const,
      threadCorrectionSent: true,
    }));
    const confirmBotDecision = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        decision: makeDecision({ status: "committed", decidedBy: "human" }),
        alreadyConfirmed: false,
      })
      .mockRejectedValueOnce(new Error("RPC failed"));

    const hostEntry = makeHostEntry({ confirmBotDecision, overrideBotDecision });
    const dec = makeDecision({ decisionId: "dec_flow", status: "pending_review" });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotTaskDecisionsSection
          taskId="tsk_flow"
          decisions={[dec]}
          canEdit
          actorMemberId="alice"
          hostEntry={hostEntry}
          theme={TEST_BOT_THEME}
          onDecisionMutated={onMutated}
        />,
      );
    });

    await act(async () => {
      findByTestIdUnique(tree.root, "bot-task-decision-row-dec_flow").props.onPress();
    });
    expect(collectNativeViolations(tree.root)).toEqual([]);

    // Confirm succeeds.
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-task-decision-confirm-dec_flow").props.onPress();
      await flush();
    });
    expect(confirmBotDecision).toHaveBeenCalledTimes(1);
    expect(onMutated).toHaveBeenCalledWith("tsk_flow");
    expect(toastMocks.show).toHaveBeenCalledWith("Decision confirmed", { variant: "success" });

    // Confirm error path shows error toast.
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-task-decision-confirm-dec_flow").props.onPress();
      await flush();
    });
    expect(toastMocks.error).toHaveBeenCalledWith(expect.stringContaining("RPC failed"));

    // Open override editor, assert dark-mode readable TextInput styling (HIGH-2), select option pill, type note, submit.
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-task-decision-override-dec_flow").props.onPress();
    });
    expect(collectNativeViolations(tree.root)).toEqual([]);
    const choiceInput = findByTestIdUnique(tree.root, "bot-task-decision-override-choice-dec_flow");
    const noteInput = findByTestIdUnique(tree.root, "bot-task-decision-override-note-dec_flow");
    for (const inputNode of [choiceInput, noteInput]) {
      expect(inputNode.props.placeholderTextColor).toBe(TEST_BOT_THEME.colors.foregroundMuted);
      expect(StyleSheet.flatten(inputNode.props.style)).toMatchObject({
        color: TEST_BOT_THEME.colors.foreground,
        backgroundColor: TEST_BOT_THEME.colors.surface1,
        borderWidth: 1,
        borderColor: TEST_BOT_THEME.colors.border,
        borderRadius: 6,
      });
    }

    await act(async () => {
      findByTestIdUnique(tree.root, "bot-task-decision-option-dec_flow-1").props.onPress();
      noteInput.props.onChangeText("Prefer longer cache");
    });
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-task-decision-override-submit-dec_flow").props.onPress();
      await flush();
    });
    expect(overrideBotDecision).toHaveBeenCalledWith({
      actorMemberId: "alice",
      decisionId: "dec_flow",
      overrideChoice: "Use 30m TTL",
      overrideNote: "Prefer longer cache",
    });
    expect(toastMocks.show).toHaveBeenCalledWith("Override saved", { variant: "success" });
    expect(toastMocks.show).toHaveBeenCalledWith(
      "Daily overrides reached 2 — switched to shadow mode",
      { variant: "warning" },
    );
    expect(onMutated).toHaveBeenCalledTimes(2);
  });

  it("mounts decision chip and section in BotTasksPanel and refreshes detail+list on mutate", async () => {
    const task = makeTask({
      taskId: "tsk_panel_dp",
      autoDecisionSummary: {
        total: 1,
        pendingReviewCount: 1,
        autoAppliedCount: 0,
        shadowCount: 0,
        overriddenCount: 0,
        escalatedCount: 0,
        latest: null,
      },
    });
    const detail = buildShowcaseBotTaskDetail(
      task,
      [task],
      [],
      [makeDecision({ decisionId: "dec_panel_1", taskId: task.taskId, status: "pending_review" })],
    );
    const listBotTasks = vi.fn(async () => ({
      hostId: "m4",
      tasks: [task],
      counts: {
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
        outboundActive: 0,
        total: 1,
      },
      nextCursor: null,
    }));
    const getBotTask = vi.fn(async () => ({ found: true, detail, canEdit: true }));
    const confirmBotDecision = vi.fn(async () => ({
      ok: true,
      decision: makeDecision({
        decisionId: "dec_panel_1",
        status: "committed",
        decidedBy: "human",
      }),
      alreadyConfirmed: false,
    }));
    const hostEntry = makeHostEntry({ listBotTasks, getBotTask, confirmBotDecision });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotTasksPanel
          theme={TEST_BOT_THEME}
          hostEntry={hostEntry}
          bot={SAMPLE_BOT_SUMMARY.bot}
          actorMemberId="alice"
          canEdit
        />,
      );
      await flush();
    });

    expect(findByTestIdUnique(tree.root, "bot-task-decision-chip-tsk_panel_dp")).toBeTruthy();

    await act(async () => {
      findByTestIdUnique(tree.root, "bot-task-expand-btn-tsk_panel_dp").props.onPress();
      await flush();
    });

    expect(findByTestIdUnique(tree.root, "bot-task-decisions-section-tsk_panel_dp")).toBeTruthy();
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-task-decision-row-dec_panel_1").props.onPress();
    });
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-task-decision-confirm-dec_panel_1").props.onPress();
      await flush();
    });

    expect(confirmBotDecision).toHaveBeenCalledTimes(1);
    expect(getBotTask.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(listBotTasks.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("mounts BotTaskDecisionsSection in BotGraphDetailDrawer for both topology_task and task_node and refreshes after mutate", async () => {
    const topo = buildShowcaseBotTopology("mac-studio-01");
    const flow = buildShowcaseBotTaskFlow("mac-studio-01", "tsk_checkout_cutover");
    const topoTask = topo.tasks!.find((t) => t.taskId === "tsk_checkout_cutover")!;
    const flowTask = flow.tasks.find((t) => t.taskId === "tsk_checkout_cutover")!;

    const getBotTask = vi.fn(async ({ taskId }: { taskId: string }) => {
      const dummy = makeTask({ taskId });
      return {
        found: true,
        canEdit: true,
        detail: buildShowcaseBotTaskDetail(
          dummy,
          [dummy],
          [],
          [makeDecision({ decisionId: `dec_drw_${taskId}`, taskId, status: "pending_review" })],
        ),
      };
    });
    const confirmBotDecision = vi.fn(async ({ decisionId }: { decisionId: string }) => ({
      ok: true,
      decision: makeDecision({ decisionId, status: "committed", decidedBy: "human" }),
      alreadyConfirmed: false,
    }));

    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: async () => ({
        workspaceId: "ws",
        memberId: "alice",
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => buildShowcaseSidebarSnapshot("mac-studio-01"),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      getBotTask,
      confirmBotDecision,
    });

    const layout = { compact: false, platform: "web" as const, width: 1280, height: 820 } as never;

    // 1. topology_task
    let topoTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      topoTree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "topology_task", task: topoTask }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={topo}
          flow={flow}
          wideDesktop
          theme={TEST_BOT_THEME}
          layout={layout}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });
    expect(
      findByTestIdUnique(topoTree.root, "bot-task-decisions-section-tsk_checkout_cutover"),
    ).toBeTruthy();

    await act(async () => {
      findByTestIdUnique(
        topoTree.root,
        "bot-task-decision-row-dec_drw_tsk_checkout_cutover",
      ).props.onPress();
    });
    const callsBefore = getBotTask.mock.calls.length;
    await act(async () => {
      findByTestIdUnique(
        topoTree.root,
        "bot-task-decision-confirm-dec_drw_tsk_checkout_cutover",
      ).props.onPress();
      await flush();
    });
    expect(confirmBotDecision).toHaveBeenCalledTimes(1);
    expect(getBotTask.mock.calls.length).toBe(callsBefore + 1);

    // 2. task_node
    let flowTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      flowTree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "task_node", task: flowTask }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={topo}
          flow={flow}
          wideDesktop
          theme={TEST_BOT_THEME}
          layout={layout}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });
    expect(
      findByTestIdUnique(flowTree.root, "bot-task-decisions-section-tsk_checkout_cutover"),
    ).toBeTruthy();

    // LOW-3: switching actorMemberId on the same task synchronously drops canEdit while preserving taskDetail.
    let resolveNextGet!: (val: {
      found: boolean;
      canEdit: boolean;
      detail: ReturnType<typeof buildShowcaseBotTaskDetail>;
    }) => void;
    getBotTask.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveNextGet = resolve;
        }),
    );
    await act(async () => {
      flowTree.update(
        <BotGraphDetailDrawer
          selection={{ kind: "task_node", task: flowTask }}
          hostId="mac-studio-01"
          actorMemberId="bob"
          topology={topo}
          flow={flow}
          wideDesktop
          theme={TEST_BOT_THEME}
          layout={layout}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await Promise.resolve();
    });
    // Still shows the section (no blank flash), and expanding reveals zero action buttons immediately.
    expect(
      findByTestIdUnique(flowTree.root, "bot-task-decisions-section-tsk_checkout_cutover"),
    ).toBeTruthy();
    await act(async () => {
      findByTestIdUnique(
        flowTree.root,
        "bot-task-decision-row-dec_drw_tsk_checkout_cutover",
      ).props.onPress();
    });
    expect(
      findAllByTestIdUnique(
        flowTree.root,
        "bot-task-decision-confirm-dec_drw_tsk_checkout_cutover",
      ),
    ).toHaveLength(0);
    expect(
      findAllByTestIdUnique(
        flowTree.root,
        "bot-task-decision-override-dec_drw_tsk_checkout_cutover",
      ),
    ).toHaveLength(0);

    await act(async () => {
      const dummy = makeTask({ taskId: "tsk_checkout_cutover" });
      resolveNextGet({
        found: true,
        canEdit: false,
        detail: buildShowcaseBotTaskDetail(
          dummy,
          [dummy],
          [],
          [
            makeDecision({
              decisionId: "dec_drw_tsk_checkout_cutover",
              taskId: "tsk_checkout_cutover",
              status: "pending_review",
            }),
          ],
        ),
      });
      await flush();
    });
    expect(
      findAllByTestIdUnique(
        flowTree.root,
        "bot-task-decision-confirm-dec_drw_tsk_checkout_cutover",
      ),
    ).toHaveLength(0);
  });

  it("LOW-2 regression: falls back to rollbackCost metadata without orphaned '@' when overriddenAt is unparseable", async () => {
    const dec = makeDecision({
      decisionId: "dec_bad_ts",
      status: "overridden",
      overrideChoice: "Use 30m TTL",
      overriddenAt: "not-a-timestamp",
      commitAfter: null,
      rollbackCost: "low",
    });
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotTaskDecisionsSection
          taskId="tsk_bad_ts"
          decisions={[dec]}
          canEdit={false}
          actorMemberId="alice"
          hostEntry={makeHostEntry()}
          theme={TEST_BOT_THEME}
        />,
      );
    });
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-task-decision-row-dec_bad_ts").props.onPress();
    });
    const expandedText = collectTextContent(
      findByTestIdUnique(tree.root, "bot-task-decision-expanded-dec_bad_ts"),
    ).join(" ");
    expect(expandedText).toContain("low rollback");
    expect(expandedText).not.toContain("@ ");
  });

  it("renders decision_proxy category in AuditView for both en and zh-CN locales", async () => {
    const auditOut = buildShowcaseAuditOutput("mac-studio-01");
    const fetchAuditEvents = vi.fn(async () => auditOut);
    const hostEntry = makeHostEntry({
      hostId: "mac-studio-01",
      fetchAuditEvents,
      exportAuditEvents: async () => ({
        format: "csv",
        filename: "audit.csv",
        content: "",
        rowCount: 0,
      }),
    });
    const teamHosts = [hostEntry];
    const hostLabels = new Map([["mac-studio-01", "Mac Studio"]]);
    const memberOptions: readonly { value: string; label: string }[] = [];
    const layout = { compact: false, platform: "web" as const, width: 1280, height: 820 } as never;

    for (const [locale, expected] of [
      ["en", "Decision proxy"],
      ["zh-CN", "代理决策"],
    ] as const) {
      fetchAuditEvents.mockClear();
      activeLocaleBox.current = locale;
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <AuditView
            teamHosts={teamHosts}
            hostLabels={hostLabels}
            selectedHostId="mac-studio-01"
            currentHostId="mac-studio-01"
            showHostBadge={false}
            memberOptions={memberOptions}
            refreshTick={0}
            theme={TEST_BOT_THEME}
            layout={layout}
          />,
        );
        await flush();
      });
      const text = collectTextContent(tree.root).join(" ");
      expect(text).toContain(expected);
      const trigger = findAllByTestIdUnique(tree.root, "audit-category-trigger")[0];
      expect(trigger).toBeTruthy();
      await act(async () => {
        trigger!.props.onPress?.();
        await flush();
      });
      const optionPressable = tree.root
        .findAllByType(Pressable)
        .find((node) => collectTextContent(node).join(" ").trim() === expected);
      expect(optionPressable).toBeTruthy();
      await act(async () => {
        optionPressable!.props.onPress?.();
        await flush();
      });
      expect(fetchAuditEvents).toHaveBeenCalledWith(
        expect.objectContaining({ category: "decision_proxy" }),
      );
      await act(async () => {
        tree.unmount();
      });
    }
  });
});
