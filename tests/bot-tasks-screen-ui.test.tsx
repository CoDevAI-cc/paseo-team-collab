import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginButtonContentProps, PluginHostProps } from "@getpaseo/plugin/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import * as previewHost from "../preview/host.js";
import { buildShowcaseBotTaskDetail } from "../preview/showcase.js";

function lookupEnMessage(key: string, params?: Record<string, string | number>): string {
  const parts = key.split(".");
  let cursor: unknown = enMessages;
  parts.forEach((part) => {
    if (cursor && typeof cursor === "object" && part in (cursor as Record<string, unknown>)) {
      cursor = (cursor as Record<string, unknown>)[part];
    } else {
      cursor = key;
    }
  });
  let out = typeof cursor === "string" ? cursor : key;
  if (params) {
    Object.entries(params).forEach(([k, v]) => {
      out = out.replaceAll(`{{${k}}}`, String(v));
    });
  }
  return out;
}

const stableT = (key: string, params?: Record<string, string | number>) =>
  lookupEnMessage(key, params);
const stableTranslation = { t: stableT, locale: "en" };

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
  return {
    ...utils.createBotUiClientMock({ hostModuleBox, hostsOverrideBox }),
    useTranslation: () => stableTranslation,
  };
});

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  const utils = await import("./helpers/rnw-test-utils.js");
  return utils.createBotUiComponentsMock(ReactMod, RnMod, toastMocks);
});

import { BotDock } from "../client/bot-dock.js";
import { BotTasksScreen } from "../client/bot-tasks-screen.js";
import { BotWorkbenchScreen } from "../client/bot-workbench-screen.js";
import {
  notifyTeamBotsChanged,
  registerTeamCollabHost,
  resetTeamCollabHostRegistry,
  type RegisterTeamCollabHostInput,
} from "../client/host-registry.js";
import { TasksHeaderPopover } from "../client/tasks-header-popover.js";
import {
  resetSidebarPreferencesForTests,
  setDefaultMemberId,
  updateSidebarPreferences,
} from "../client/web.js";
import type {
  BotRuntimeSummary,
  BotTaskDecision,
  BotTaskListCounts,
  BotTaskRecord,
} from "../shared/contracts.js";
import {
  makeBotBrainOutput,
  makeBotDefinition,
  makeBotRuntimeSummary,
} from "./helpers/bot-fixtures.js";
import {
  collectTextContent,
  findAllByTestIdUnique,
  findByTestIdUnique,
  TEST_BOT_THEME,
} from "./helpers/rnw-test-utils.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function flushUi(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
  }
}

function makeCounts(overrides: Partial<BotTaskListCounts> = {}): BotTaskListCounts {
  return {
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
    ...overrides,
  };
}

function makeTask(overrides: Partial<BotTaskRecord> = {}): BotTaskRecord {
  const taskId = overrides.taskId ?? "tsk_alpha_1";
  return {
    taskId,
    rootTaskId: overrides.rootTaskId ?? taskId,
    parentTaskId: null,
    title: "Release Smoke Test",
    summary: "Run full checkout verification",
    status: "in_progress",
    priority: "normal",
    ownerBotId: "bot-alpha",
    ownerBotName: "Alpha Bot",
    requesterKind: "member",
    requesterId: "alice",
    sourceThreadId: "thr_alpha_1",
    sourceAgentId: "ag_alpha_1",
    sourceScheduleId: null,
    sourceTriggerRunId: null,
    openspecRef: null,
    blockedReason: null,
    acceptanceCriteria: [],
    autoCreated: false,
    autoCreateSource: null,
    startedAt: "2026-12-23T08:00:00.000Z",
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

function makeDecision(overrides: Partial<BotTaskDecision> = {}): BotTaskDecision {
  return {
    decisionId: "dec_split_1",
    taskId: "tsk_alpha_1",
    delegationId: null,
    botId: "bot-alpha",
    ownerMemberId: "alice",
    riskTier: "L1",
    proxyMode: "shadow",
    status: "pending_review",
    decidedBy: "proxy",
    topic: "Canary rollout window",
    conclusion: "Promote at 14:00 UTC",
    rationale: "Zero 5xx regressions in staging",
    options: ["Promote at 14:00 UTC", "Hold until Monday"],
    confidence: 0.92,
    precedentIds: [],
    rollbackCost: "low",
    ruleHits: ["l1.default_routine"],
    commitAfter: null,
    overriddenAt: null,
    overrideChoice: null,
    overrideNote: null,
    createdAt: "2026-12-23T09:10:00.000Z",
    ...overrides,
  };
}

function makeBots(): BotRuntimeSummary[] {
  const alphaBot = makeBotDefinition({ id: "bot-alpha", name: "Alpha Bot" });
  const betaBot = makeBotDefinition({ id: "bot-beta", name: "Beta ReadOnly" });
  const hiddenBot = makeBotDefinition({ id: "bot-hidden", name: "Gamma Hidden", hidden: true });
  const alpha = makeBotRuntimeSummary({
    hostId: "host-a",
    bot: alphaBot,
    canEdit: true,
    activeTaskCount: 2,
    driftAlertTaskCount: 1,
    threads: [
      {
        threadId: "thr_alpha_1",
        botId: "bot-alpha",
        agentId: "ag_alpha_1",
        title: "Alpha Release Thread",
        isPrimary: true,
        kind: "human",
        createdByMemberId: "alice",
        pinnedAt: null,
        archivedAt: null,
        archivedReason: null,
        createdAt: "2026-12-23T08:00:00.000Z",
        lastActivityAt: "2026-12-23T09:00:00.000Z",
      },
    ],
  });
  const betaReadOnly = makeBotRuntimeSummary({
    hostId: "host-a",
    bot: betaBot,
    canEdit: false,
    activeTaskCount: 1,
    driftAlertTaskCount: 0,
    threads: [
      {
        threadId: "thr_beta_1",
        botId: "bot-beta",
        agentId: "ag_beta_1",
        title: "Beta Thread",
        isPrimary: true,
        kind: "human",
        createdByMemberId: "bob",
        pinnedAt: null,
        archivedAt: null,
        archivedReason: null,
        createdAt: "2026-12-23T08:00:00.000Z",
        lastActivityAt: "2026-12-23T09:00:00.000Z",
      },
    ],
  });
  const gammaHidden = makeBotRuntimeSummary({
    hostId: "host-a",
    bot: hiddenBot,
    canEdit: true,
    activeTaskCount: 1,
    driftAlertTaskCount: 0,
  });
  return [alpha, betaReadOnly, gammaHidden];
}

function makeBaseHost(
  overrides: Partial<RegisterTeamCollabHostInput> = {},
): RegisterTeamCollabHostInput {
  return {
    hostId: "host-a",
    assignWorkspace: vi.fn(),
    fetchSnapshot: vi.fn(),
    openUsageScreen: vi.fn(),
    openSettingsScreen: vi.fn(),
    openBotWorkbench: vi.fn(),
    openBotGraph: vi.fn(),
    openBotTasks: vi.fn(),
    ...overrides,
  };
}

function stripCommentsAndStringsForHermesGuard(source: string): string {
  const out: string[] = [];
  let i = 0;
  let mode: "code" | "line_comment" | "block_comment" | "single" | "double" | "template" = "code";
  const templateBraceDepths: number[] = [];

  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (mode === "code") {
      if (ch === "/" && next === "/") {
        out.push(" ", " ");
        i += 2;
        mode = "line_comment";
      } else if (ch === "/" && next === "*") {
        out.push(" ", " ");
        i += 2;
        mode = "block_comment";
      } else if (ch === "'") {
        out.push(" ");
        i += 1;
        mode = "single";
      } else if (ch === '"') {
        out.push(" ");
        i += 1;
        mode = "double";
      } else if (ch === "`") {
        out.push(" ");
        i += 1;
        mode = "template";
      } else if (ch === "{" && templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1]! += 1;
        out.push(ch);
        i += 1;
      } else if (ch === "}" && templateBraceDepths.length > 0) {
        const top = templateBraceDepths[templateBraceDepths.length - 1]! - 1;
        if (top === 0) {
          templateBraceDepths.pop();
          out.push(" ");
          mode = "template";
        } else {
          templateBraceDepths[templateBraceDepths.length - 1] = top;
          out.push(ch);
        }
        i += 1;
      } else {
        out.push(ch);
        i += 1;
      }
    } else if (mode === "line_comment") {
      if (ch === "\n") {
        out.push("\n");
        mode = "code";
      } else {
        out.push(" ");
      }
      i += 1;
    } else if (mode === "block_comment") {
      if (ch === "*" && next === "/") {
        out.push(" ", " ");
        i += 2;
        mode = "code";
      } else {
        out.push(ch === "\n" ? "\n" : " ");
        i += 1;
      }
    } else if (mode === "single" || mode === "double") {
      const quote = mode === "single" ? "'" : '"';
      if (ch === "\\" && next !== undefined) {
        out.push(" ", next === "\n" ? "\n" : " ");
        i += 2;
      } else if (ch === quote) {
        out.push(" ");
        i += 1;
        mode = "code";
      } else {
        out.push(ch === "\n" ? "\n" : " ");
        i += 1;
      }
    } else if (ch === "\\" && next !== undefined) {
      out.push(" ", next === "\n" ? "\n" : " ");
      i += 2;
    } else if (ch === "`") {
      out.push(" ");
      i += 1;
      mode = "code";
    } else if (ch === "$" && next === "{") {
      templateBraceDepths.push(1);
      out.push(" ", " ");
      i += 2;
      mode = "code";
    } else {
      out.push(ch === "\n" ? "\n" : " ");
      i += 1;
    }
  }
  return out.join("");
}

function getLayout(compact: boolean): PluginHostProps["layout"] {
  return {
    compact,
    platform: compact ? "ios" : "web",
    width: compact ? 390 : 1280,
    height: 844,
  } as unknown as PluginHostProps["layout"];
}

function getNav() {
  return {
    openWorkspace: vi.fn(),
    openAgent: vi.fn(),
  };
}

function textOf(node: ReactTestInstance): string {
  return collectTextContent(node).join("\n");
}

describe("BotTasksScreen & Plan B PR-1 fullscreen tasks flows", () => {
  const roots: TestRenderer.ReactTestRenderer[] = [];

  beforeEach(() => {
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
    setDefaultMemberId("alice");
    hostsOverrideBox.current = [{ serverId: "host-a", label: "Host A" }];
  });

  afterEach(() => {
    while (roots.length > 0) {
      const r = roots.pop()!;
      act(() => {
        r.unmount();
      });
    }
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
    hostsOverrideBox.current = null;
    vi.clearAllMocks();
  });

  async function mount(element: React.ReactElement): Promise<TestRenderer.ReactTestRenderer> {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(element);
      await flushUi();
    });
    roots.push(renderer);
    return renderer;
  }

  it("aggregates all bots omitting botId, renders owner badges, preserves PR #86 decisions in split mode, and isolates read-only bot permissions", async () => {
    const bots = makeBots();
    const alphaTask = makeTask({
      taskId: "tsk_alpha_1",
      title: "Alpha Release Check",
      ownerBotId: "bot-alpha",
      ownerBotName: "Alpha Bot",
      status: "pending",
      sourceThreadId: "thr_alpha_1",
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
    const betaTask = makeTask({
      taskId: "tsk_beta_1",
      title: "Beta ReadOnly Audit",
      ownerBotId: "bot-beta",
      ownerBotName: "Beta ReadOnly",
      status: "pending",
      sourceThreadId: "thr_beta_1",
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
    const allTasks = [alphaTask, betaTask];

    const listBotTasks = vi.fn(async (input?: { botId?: string }) => {
      const filtered = input?.botId
        ? allTasks.filter((t) => t.ownerBotId === input.botId)
        : allTasks;
      return {
        hostId: "host-a",
        tasks: filtered,
        counts: makeCounts({
          total: filtered.length,
          active: filtered.length,
          pending: filtered.length,
          receivedActive: filtered.length,
        }),
        nextCursor: null,
      };
    });
    const getBotTask = vi.fn(async ({ taskId }: { taskId: string }) => {
      const matched = allTasks.find((t) => t.taskId === taskId)!;
      const canEdit = matched.ownerBotId === "bot-alpha";
      const decisionId = matched.ownerBotId === "bot-alpha" ? "dec_alpha_1" : "dec_beta_1";
      return {
        found: true,
        canEdit,
        detail: buildShowcaseBotTaskDetail(
          matched,
          allTasks,
          [],
          [makeDecision({ decisionId, taskId, status: "pending_review" })],
        ),
      };
    });
    const confirmBotDecision = vi.fn(async ({ decisionId }: { decisionId: string }) => ({
      ok: true,
      decision: makeDecision({ decisionId, status: "committed", decidedBy: "human" }),
      alreadyConfirmed: false,
    }));
    const openBotWorkbench = vi.fn();
    const openBotGraph = vi.fn();

    registerTeamCollabHost(
      makeBaseHost({
        listBots: async () => ({ hostId: "host-a", bots }),
        listBotTasks,
        getBotTask,
        confirmBotDecision,
        createBotTask: vi.fn(),
        updateBotTask: vi.fn(),
        dispatchBotTask: vi.fn(),
        openBotWorkbench,
        openBotGraph,
      }),
    );

    const tree = await mount(
      <BotTasksScreen
        theme={TEST_BOT_THEME}
        layout={getLayout(false)}
        host={{ id: "host-a", label: "Host A" }}
        params={{ hostId: "host-a", actorMemberId: "alice" }}
        navigation={getNav()}
      />,
    );

    // 1. All-Bots mode omits botId in listBotTasks call and shows count chip + owner badges
    expect(listBotTasks.mock.calls[0]?.[0]?.botId).toBeUndefined();
    expect(textOf(findByTestIdUnique(tree.root, "bot-tasks-screen-bot-chip-all"))).toContain(
      "All Bots (2)",
    );
    expect(findByTestIdUnique(tree.root, "bot-task-owner-bot-badge-tsk_alpha_1")).toBeTruthy();
    expect(findByTestIdUnique(tree.root, "bot-task-owner-bot-badge-tsk_beta_1")).toBeTruthy();
    // Hidden bot is not listed in chip bar when not deep-linked
    expect(findAllByTestIdUnique(tree.root, "bot-tasks-screen-bot-chip-bot-hidden")).toHaveLength(
      0,
    );

    // 2. Desktop split layout auto-selects first task (editable alphaTask)
    expect(findByTestIdUnique(tree.root, "bot-tasks-split-list-pane")).toBeTruthy();
    expect(findByTestIdUnique(tree.root, "bot-tasks-split-detail-pane")).toBeTruthy();
    expect(findByTestIdUnique(tree.root, "bot-tasks-detail-pane-tsk_alpha_1")).toBeTruthy();
    expect(findByTestIdUnique(tree.root, "bot-tasks-detail-dispatch-btn-tsk_alpha_1")).toBeTruthy();
    expect(findByTestIdUnique(tree.root, "bot-tasks-detail-done-btn-tsk_alpha_1")).toBeTruthy();
    expect(findByTestIdUnique(tree.root, "bot-task-decisions-section-tsk_alpha_1")).toBeTruthy();

    // 3. Confirm decision refreshes both getBotTask and listBotTasks (PR #86)
    const getCallsBefore = getBotTask.mock.calls.length;
    const listCallsBefore = listBotTasks.mock.calls.length;
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-task-decision-row-dec_alpha_1").props.onPress();
    });
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-task-decision-confirm-dec_alpha_1").props.onPress();
      await flushUi();
    });
    expect(confirmBotDecision).toHaveBeenCalledWith({
      actorMemberId: "alice",
      decisionId: "dec_alpha_1",
    });
    expect(getBotTask.mock.calls.length).toBeGreaterThan(getCallsBefore);
    expect(listBotTasks.mock.calls.length).toBeGreaterThan(listCallsBefore);

    // 4. Jump to Task Flow & Open Thread & Owner Bot Workbench
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-tasks-detail-open-flow-tsk_alpha_1").props.onPress();
      findByTestIdUnique(tree.root, "bot-tasks-detail-open-thread-tsk_alpha_1").props.onPress();
      findByTestIdUnique(tree.root, "bot-tasks-detail-open-workbench-tsk_alpha_1").props.onPress();
    });
    expect(openBotGraph).toHaveBeenCalledWith(
      expect.objectContaining({
        tab: "task_flow",
        rootTaskId: "tsk_alpha_1",
        taskId: "tsk_alpha_1",
      }),
    );
    expect(openBotWorkbench).toHaveBeenCalledWith(
      expect.objectContaining({
        hostId: "host-a",
        botId: "bot-alpha",
        threadId: "thr_alpha_1",
      }),
    );

    // 5. Clicking read-only Bot B task hides all write controls & decision confirm/override
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-task-expand-btn-tsk_beta_1").props.onPress();
      await flushUi();
    });
    expect(findByTestIdUnique(tree.root, "bot-tasks-detail-pane-tsk_beta_1")).toBeTruthy();
    expect(findAllByTestIdUnique(tree.root, "bot-task-dispatch-btn-tsk_beta_1")).toHaveLength(0);
    expect(
      findAllByTestIdUnique(tree.root, "bot-tasks-detail-dispatch-btn-tsk_beta_1"),
    ).toHaveLength(0);
    expect(findAllByTestIdUnique(tree.root, "bot-tasks-detail-done-btn-tsk_beta_1")).toHaveLength(
      0,
    );
    expect(findAllByTestIdUnique(tree.root, "bot-tasks-detail-edit-btn-tsk_beta_1")).toHaveLength(
      0,
    );
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-task-decision-row-dec_beta_1").props.onPress();
    });
    expect(findAllByTestIdUnique(tree.root, "bot-task-decision-confirm-dec_beta_1")).toHaveLength(
      0,
    );
    expect(findAllByTestIdUnique(tree.root, "bot-task-decision-override-dec_beta_1")).toHaveLength(
      0,
    );
  });

  it("hides New Task when all bots are read-only and keeps hidden bot chip when deep-linked", async () => {
    const readOnlyBots = [
      makeBotRuntimeSummary({
        hostId: "host-a",
        bot: makeBotDefinition({ id: "bot-ro", name: "RO Bot" }),
        canEdit: false,
        activeTaskCount: 0,
      }),
      makeBotRuntimeSummary({
        hostId: "host-a",
        bot: makeBotDefinition({ id: "bot-hidden", name: "Hidden Audit Bot", hidden: true }),
        canEdit: false,
        activeTaskCount: 1,
      }),
    ];
    const listBotTasks = vi.fn(async (_input?: { botId?: string }) => ({
      hostId: "host-a",
      tasks: [],
      counts: makeCounts(),
      nextCursor: null,
    }));

    registerTeamCollabHost(
      makeBaseHost({
        listBots: async () => ({ hostId: "host-a", bots: readOnlyBots }),
        listBotTasks,
        createBotTask: vi.fn(),
      }),
    );

    const tree = await mount(
      <BotTasksScreen
        theme={TEST_BOT_THEME}
        layout={getLayout(false)}
        host={{ id: "host-a", label: "Host A" }}
        params={{ hostId: "host-a", botId: "bot-hidden", actorMemberId: "alice" }}
        navigation={getNav()}
      />,
    );

    expect(findByTestIdUnique(tree.root, "bot-tasks-screen-bot-chip-bot-hidden")).toBeTruthy();
    const openWbBtn = findByTestIdUnique(tree.root, "bot-tasks-screen-open-workbench-btn");
    expect(textOf(openWbBtn)).toContain("Open workbench");
    expect(findAllByTestIdUnique(tree.root, "bot-tasks-new-btn")).toHaveLength(0);
    expect(findAllByTestIdUnique(tree.root, "bot-tasks-empty-new-btn")).toHaveLength(0);
    expect(findByTestIdUnique(tree.root, "bot-tasks-split-detail-empty")).toBeTruthy();

    // One-click switch back to All Bots omits botId
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-tasks-screen-bot-chip-all").props.onPress();
      await flushUi();
    });
    expect(listBotTasks.mock.calls.at(-1)?.[0]?.botId).toBeUndefined();
    expect(findAllByTestIdUnique(tree.root, "bot-tasks-new-btn")).toHaveLength(0);
  });

  it("falls back to All Bots when params.botId is missing from listBots and clears stale count on switching back", async () => {
    const bots = makeBots();
    const listBotTasks = vi.fn(async (input?: { botId?: string }) => ({
      hostId: "host-a",
      tasks: [] as BotTaskRecord[],
      counts: makeCounts({
        total: input?.botId ? 1 : 9,
        active: input?.botId ? 1 : 9,
        receivedActive: input?.botId ? 1 : 9,
      }),
      nextCursor: null,
    }));

    registerTeamCollabHost(
      makeBaseHost({
        listBots: async () => ({ hostId: "host-a", bots }),
        listBotTasks,
      }),
    );

    const tree = await mount(
      <BotTasksScreen
        theme={TEST_BOT_THEME}
        layout={getLayout(false)}
        host={{ id: "host-a", label: "Host A" }}
        params={{ hostId: "host-a", botId: "bot-deleted", actorMemberId: "alice" }}
        navigation={getNav()}
      />,
    );

    // Ghost botId falls back cleanly to All Bots once listBots finishes
    const allChip = findByTestIdUnique(tree.root, "bot-tasks-screen-bot-chip-all");
    expect(allChip.props.accessibilityState?.selected).toBe(true);
    expect(findAllByTestIdUnique(tree.root, "bot-tasks-screen-open-workbench-btn")).toHaveLength(0);
    expect(listBotTasks.mock.calls.at(-1)?.[0]?.botId).toBeUndefined();
    expect(textOf(allChip)).toContain("All Bots (9)");

    // Switch to Alpha Bot and back to All Bots: stale count clears before reload resolves
    let resolveReload!: (val: {
      hostId: string;
      tasks: BotTaskRecord[];
      counts: BotTaskListCounts;
      nextCursor: null;
    }) => void;
    listBotTasks.mockImplementationOnce(async () => ({
      hostId: "host-a",
      tasks: [],
      counts: makeCounts({ total: 2, active: 2, receivedActive: 2 }),
      nextCursor: null,
    }));
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-tasks-screen-bot-chip-bot-alpha").props.onPress();
      await flushUi();
    });

    listBotTasks.mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          resolveReload = resolve;
        }),
    );
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-tasks-screen-bot-chip-all").props.onPress();
      await Promise.resolve();
    });
    // Summed bot counts (2 + 1 + 1 = 4) replace stale 9 while new All-Bots fetch is in flight
    expect(textOf(findByTestIdUnique(tree.root, "bot-tasks-screen-bot-chip-all"))).toContain(
      "All Bots (4)",
    );

    await act(async () => {
      resolveReload({
        hostId: "host-a",
        tasks: [],
        counts: makeCounts({ total: 5, active: 5, receivedActive: 5 }),
        nextCursor: null,
      });
      await flushUi();
    });
    expect(textOf(findByTestIdUnique(tree.root, "bot-tasks-screen-bot-chip-all"))).toContain(
      "All Bots (5)",
    );
  });

  it("supports mobile drilldown list -> detail -> back while preserving filters and search draft", async () => {
    const bots = makeBots();
    const closedTasks = Array.from({ length: 6 }, (_, idx) =>
      makeTask({
        taskId: `tsk_closed_${idx}`,
        title: idx === 0 ? "Alpha Closed Milestone" : `Closed Item ${idx}`,
        status: "done",
        ownerBotId: "bot-alpha",
        ownerBotName: "Alpha Bot",
      }),
    );
    const listBotTasks = vi.fn(async () => ({
      hostId: "host-a",
      tasks: closedTasks,
      counts: makeCounts({ total: 6, done: 6 }),
      nextCursor: null,
    }));
    const getBotTask = vi.fn(async ({ taskId }: { taskId: string }) => {
      const matched = closedTasks.find((t) => t.taskId === taskId)!;
      return {
        found: true,
        canEdit: true,
        detail: buildShowcaseBotTaskDetail(matched, closedTasks, [], [makeDecision({ taskId })]),
      };
    });

    registerTeamCollabHost(
      makeBaseHost({
        listBots: async () => ({ hostId: "host-a", bots }),
        listBotTasks,
        getBotTask,
      }),
    );

    const tree = await mount(
      <BotTasksScreen
        theme={TEST_BOT_THEME}
        layout={getLayout(true)}
        host={{ id: "host-a", label: "Host A" }}
        params={{ hostId: "host-a", actorMemberId: "alice" }}
        navigation={getNav()}
      />,
    );

    // Compact starts in list view (no drilldown header yet)
    expect(findAllByTestIdUnique(tree.root, "bot-tasks-drilldown-header")).toHaveLength(0);

    // Switch filter to Closed and enter search draft
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-tasks-filter-closed").props.onPress();
      await flushUi();
    });
    const searchInput = findByTestIdUnique(tree.root, "bot-tasks-search-input");
    await act(async () => {
      searchInput.props.onChangeText("Milestone");
      await flushUi();
    });

    // Click task -> enters detail view with PR #86 decisions section
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-task-expand-btn-tsk_closed_0").props.onPress();
      await flushUi();
    });
    expect(findByTestIdUnique(tree.root, "bot-tasks-drilldown-header")).toBeTruthy();
    expect(findByTestIdUnique(tree.root, "bot-tasks-detail-pane-tsk_closed_0")).toBeTruthy();
    expect(findByTestIdUnique(tree.root, "bot-task-decisions-section-tsk_closed_0")).toBeTruthy();

    // Back returns to list with filter & search preserved
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-tasks-drilldown-back-btn").props.onPress();
      await flushUi();
    });
    expect(findAllByTestIdUnique(tree.root, "bot-tasks-drilldown-header")).toHaveLength(0);
    expect(
      findByTestIdUnique(tree.root, "bot-tasks-filter-closed").props.accessibilityState?.selected,
    ).toBe(true);
    expect(findByTestIdUnique(tree.root, "bot-tasks-search-input").props.value).toBe("Milestone");
  });

  it("handles keep-alive params transitions and drops stale listBotTasks responses", async () => {
    const bots = makeBots();
    let resolveSlowAll!: (val: {
      hostId: string;
      tasks: BotTaskRecord[];
      counts: BotTaskListCounts;
      nextCursor: null;
    }) => void;
    const alphaOnlyTask = makeTask({ taskId: "tsk_fresh_alpha", title: "Fresh Alpha Task" });
    const listBotTasks = vi.fn(async (input?: { botId?: string }) => {
      if (!input?.botId) {
        return new Promise<{
          hostId: string;
          tasks: BotTaskRecord[];
          counts: BotTaskListCounts;
          nextCursor: null;
        }>((resolve) => {
          resolveSlowAll = resolve;
        });
      }
      return {
        hostId: "host-a",
        tasks: [alphaOnlyTask],
        counts: makeCounts({ total: 1, active: 1, inProgress: 1, receivedActive: 1 }),
        nextCursor: null,
      };
    });

    registerTeamCollabHost(
      makeBaseHost({
        listBots: async () => ({ hostId: "host-a", bots }),
        listBotTasks,
        getBotTask: async () => ({
          found: true,
          canEdit: true,
          detail: buildShowcaseBotTaskDetail(alphaOnlyTask, [alphaOnlyTask], [], []),
        }),
      }),
    );

    const tree = await mount(
      <BotTasksScreen
        theme={TEST_BOT_THEME}
        layout={getLayout(false)}
        host={{ id: "host-a", label: "Host A" }}
        params={{ hostId: "host-a", actorMemberId: "alice" }}
        navigation={getNav()}
      />,
    );

    // Keep-alive route updates to single bot before All-Bots fetch settles
    await act(async () => {
      tree.update(
        <BotTasksScreen
          theme={TEST_BOT_THEME}
          layout={getLayout(false)}
          host={{ id: "host-a", label: "Host A" }}
          params={{ hostId: "host-a", botId: "bot-alpha", actorMemberId: "alice" }}
          navigation={getNav()}
        />,
      );
      await flushUi();
    });
    expect(findByTestIdUnique(tree.root, "bot-task-item-tsk_fresh_alpha")).toBeTruthy();

    // Resolving stale All-Bots request must not overwrite single-bot list
    await act(async () => {
      resolveSlowAll({
        hostId: "host-a",
        tasks: [makeTask({ taskId: "tsk_stale_99", title: "Stale Task" })],
        counts: makeCounts({ total: 1, active: 1, inProgress: 1, receivedActive: 1 }),
        nextCursor: null,
      });
      await flushUi();
    });
    expect(findByTestIdUnique(tree.root, "bot-task-item-tsk_fresh_alpha")).toBeTruthy();
    expect(findAllByTestIdUnique(tree.root, "bot-task-item-tsk_stale_99")).toHaveLength(0);
  });

  it("opens All-Bots Tasks screen from BotDock header/menu and TasksHeaderPopover without breaking Inbox", async () => {
    const bots = makeBots();
    const openBotTasks = vi.fn();
    registerTeamCollabHost(
      makeBaseHost({
        listBots: async () => ({ hostId: "host-a", bots }),
        openBotTasks,
      }),
    );

    // 1. BotDock expanded header & menu
    const dockTree = await mount(
      <BotDock theme={TEST_BOT_THEME} actorMemberId="alice" isCompactOrTouch={false} />,
    );
    await act(async () => {
      findByTestIdUnique(dockTree.root, "bot-dock-open-tasks-btn").props.onPress();
    });
    expect(openBotTasks).toHaveBeenLastCalledWith({
      hostId: "host-a",
      actorMemberId: "alice",
    });
    expect(openBotTasks.mock.calls.at(-1)?.[0]?.botId).toBeUndefined();

    // Open Dock menu and trigger menu item
    const menuTrigger = dockTree.root.find(
      (n) =>
        typeof n.props?.onPress === "function" &&
        n.props?.accessibilityLabel === enMessages.bots.dockMenuA11y,
    );
    await act(async () => {
      menuTrigger.props.onPress();
    });
    await act(async () => {
      findByTestIdUnique(dockTree.root, "bot-dock-menu-open-tasks").props.onPress();
    });
    expect(openBotTasks).toHaveBeenCalledTimes(2);
    expect(openBotTasks.mock.calls.at(-1)?.[0]?.botId).toBeUndefined();

    // 2. TasksHeaderPopover footer button
    const closeSpy = vi.fn();
    const popoverProps: PluginButtonContentProps = {
      context: "workspace",
      workspaceId: "ws_1",
      host: { id: "host-a", label: "Host A" },
      layout: { compact: false, platform: "web" },
      theme: TEST_BOT_THEME as unknown as PluginTheme,
      close: closeSpy,
    };
    const popTree = await mount(
      <TasksHeaderPopover
        {...popoverProps}
        initialInterventions={[]}
        initialDriftTasks={[]}
        skipAutoLoad
      />,
    );
    await act(async () => {
      findByTestIdUnique(popTree.root, "tasks-header-open-tasks-screen").props.onPress();
    });
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(openBotTasks).toHaveBeenCalledTimes(3);
    expect(openBotTasks.mock.calls.at(-1)?.[0]?.botId).toBeUndefined();
    // Inbox button remains present
    expect(textOf(popTree.root)).toContain("Open all");
  });

  it("renders single Workbench pop-out button on Tasks tab only (desktop header & compact panel)", async () => {
    const bots = makeBots();
    const alpha = bots[0]!;
    const openBotTasks = vi.fn();
    updateSidebarPreferences({
      botWorkbenchInspectorOpen: true,
      botWorkbenchUi: {
        inspectorTabByBot: { "host-a:bot-alpha": "tasks" },
        lastThreadByBot: {},
        showHiddenBots: false,
      },
    });
    registerTeamCollabHost(
      makeBaseHost({
        listBots: async () => ({ hostId: "host-a", bots }),
        getBot: async () => ({ found: true, summary: alpha }),
        readBotBrain: async () =>
          makeBotBrainOutput({
            bot: alpha.bot,
            threads: alpha.threads,
            archivedThreads: [],
          }),
        listBotTasks: async () => ({
          hostId: "host-a",
          tasks: [],
          counts: makeCounts(),
          nextCursor: null,
        }),
        openBotTasks,
      }),
    );

    // Desktop: only header button renders (not panel button)
    const desktopTree = await mount(
      <BotWorkbenchScreen
        theme={TEST_BOT_THEME}
        layout={getLayout(false)}
        host={{ id: "host-a", label: "Host A" }}
        params={{ hostId: "host-a", botId: "bot-alpha", actorMemberId: "alice" }}
        navigation={getNav()}
      />,
    );
    expect(findByTestIdUnique(desktopTree.root, "bot-workbench-tasks-popout-btn")).toBeTruthy();
    expect(findAllByTestIdUnique(desktopTree.root, "bot-tasks-popout-btn")).toHaveLength(0);
    await act(async () => {
      findByTestIdUnique(desktopTree.root, "bot-workbench-tasks-popout-btn").props.onPress();
    });
    expect(openBotTasks).toHaveBeenLastCalledWith({
      hostId: "host-a",
      botId: "bot-alpha",
      actorMemberId: "alice",
    });

    // Opening Settings hides the Tasks drawer and its pop-out button
    await act(async () => {
      findByTestIdUnique(desktopTree.root, "bot-workbench-settings-btn").props.onPress();
      await flushUi();
    });
    expect(findAllByTestIdUnique(desktopTree.root, "bot-workbench-tasks-popout-btn")).toHaveLength(
      0,
    );

    // Mobile compact Tasks tab renders panel pop-out button (not desktop header button)
    const compactTree = await mount(
      <BotWorkbenchScreen
        theme={TEST_BOT_THEME}
        layout={getLayout(true)}
        host={{ id: "host-a", label: "Host A" }}
        params={{ hostId: "host-a", botId: "bot-alpha", actorMemberId: "alice" }}
        navigation={getNav()}
      />,
    );
    await act(async () => {
      findByTestIdUnique(compactTree.root, "bot-workbench-mobile-tab-tasks").props.onPress();
      await flushUi();
    });
    expect(findAllByTestIdUnique(compactTree.root, "bot-workbench-tasks-popout-btn")).toHaveLength(
      0,
    );
    expect(findByTestIdUnique(compactTree.root, "bot-tasks-popout-btn")).toBeTruthy();
    await act(async () => {
      findByTestIdUnique(compactTree.root, "bot-tasks-popout-btn").props.onPress();
    });
    expect(openBotTasks).toHaveBeenLastCalledWith({
      hostId: "host-a",
      botId: "bot-alpha",
      actorMemberId: "alice",
    });
  });

  it("keeps client/bot-tasks-screen.tsx, client/bot-tasks-panel.tsx, and client/bot-workbench-screen.tsx free of for/for-of/for-in loops (Hermes closure safety)", () => {
    [
      "client/bot-tasks-screen.tsx",
      "client/bot-tasks-panel.tsx",
      "client/bot-workbench-screen.tsx",
    ].forEach((relPath) => {
      const source = readFileSync(path.join(repoRoot, relPath), "utf8");
      const cleaned = stripCommentsAndStringsForHermesGuard(source);
      const matches = cleaned.match(/\bfor\s*(?:await\s*)?\(/g) ?? [];
      expect(matches, `Unexpected for-loop in ${relPath}`).toEqual([]);
    });
  });

  it("forwards archivedThreads in All-Bots mode and shows explicit connecting/offline state when remote host is not ready", async () => {
    const bots = makeBots();
    const openBotWorkbench = vi.fn();
    const ts = "2026-12-24T10:00:00.000Z";
    const archivedThread = {
      threadId: "thr_alpha_arch",
      botId: "bot-alpha",
      agentId: "ag_alpha_arch",
      title: "Alpha Archived Thread",
      isPrimary: false,
      kind: "human" as const,
      createdByMemberId: "alice",
      pinnedAt: null,
      archivedAt: ts,
      archivedReason: "user" as const,
      createdAt: ts,
      lastActivityAt: ts,
    };
    const taskOnArchived = makeTask({
      taskId: "tsk_arch_all",
      ownerBotId: "bot-alpha",
      ownerBotName: "Alpha Bot",
      sourceThreadId: "thr_alpha_arch",
      sourceThread: null,
      linkedThreads: [],
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const readBotBrain = vi.fn(async ({ botId }: { botId: string }) => {
      if (botId === "bot-beta") {
        throw new Error("brain read failed for beta");
      }
      return makeBotBrainOutput({
        bot: bots.find((b) => b.bot.id === botId)?.bot ?? bots[0]!.bot,
        threads: bots.find((b) => b.bot.id === botId)?.threads ?? [],
        archivedThreads: botId === "bot-alpha" ? [archivedThread] : [],
      });
    });

    const reg = registerTeamCollabHost(
      makeBaseHost({
        listBots: async () => ({ hostId: "host-a", bots }),
        readBotBrain,
        listBotTasks: async () => ({
          hostId: "host-a",
          tasks: [taskOnArchived],
          counts: makeCounts({ total: 1, active: 1, inProgress: 1, receivedActive: 1 }),
          nextCursor: null,
        }),
        getBotTask: async () => ({
          found: true,
          canEdit: true,
          detail: buildShowcaseBotTaskDetail(taskOnArchived, [taskOnArchived], [], []),
        }),
        openBotWorkbench,
      }),
    );

    const tree = await mount(
      <BotTasksScreen
        theme={TEST_BOT_THEME}
        layout={getLayout(false)}
        host={{ id: "host-a", label: "Host A" }}
        params={{ hostId: "host-a", actorMemberId: "alice" }}
        navigation={getNav()}
      />,
    );

    // M2: rejected readBotBrain logs console.warn and stable bots across silent reload do not re-fan-out readBotBrain
    expect(warnSpy).toHaveBeenCalledWith(
      "[team-collab] Failed to read bot brain in BotTasksScreen:",
      expect.any(Error),
    );
    const brainCallsBeforeSilentPoll = readBotBrain.mock.calls.length;
    await act(async () => {
      notifyTeamBotsChanged();
      await new Promise((resolve) => setTimeout(resolve, 240));
      await flushUi();
    });
    expect(readBotBrain.mock.calls.length).toBe(brainCallsBeforeSilentPoll);

    // All-Bots mode aggregates archivedThreads from readBotBrain and jumps to archived thread with real botId
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-tasks-detail-open-thread-tsk_arch_all").props.onPress();
    });
    expect(openBotWorkbench).toHaveBeenCalledWith(
      expect.objectContaining({
        hostId: "host-a",
        botId: "bot-alpha",
        threadId: "thr_alpha_arch",
      }),
    );

    // Remote host not ready: must NOT silently switch to host-a!
    hostsOverrideBox.current = [
      { serverId: "remote-b", label: "Remote B", status: "connecting" } as never,
    ];
    const remoteConnectingTree = await mount(
      <BotTasksScreen
        theme={TEST_BOT_THEME}
        layout={getLayout(false)}
        host={{ id: "host-a", label: "Host A" }}
        params={{ hostId: "remote-b", botId: "bot-remote", actorMemberId: "alice" }}
        navigation={getNav()}
      />,
    );
    expect(
      findByTestIdUnique(remoteConnectingTree.root, "bot-tasks-screen-host-connecting"),
    ).toBeTruthy();

    hostsOverrideBox.current = [
      { serverId: "remote-b", label: "Remote B", status: "offline" } as never,
    ];
    await act(async () => {
      remoteConnectingTree.update(
        <BotTasksScreen
          theme={TEST_BOT_THEME}
          layout={getLayout(false)}
          host={{ id: "host-a", label: "Host A" }}
          params={{ hostId: "remote-b", botId: "bot-remote", actorMemberId: "alice" }}
          navigation={getNav()}
        />,
      );
      await flushUi();
    });
    expect(
      findByTestIdUnique(remoteConnectingTree.root, "bot-tasks-screen-host-offline"),
    ).toBeTruthy();

    // L1: status === "online" without activeHostEntry renders offline/unavailable instead of infinite connecting spinner
    hostsOverrideBox.current = [
      { serverId: "remote-b", label: "Remote B", status: "online" } as never,
    ];
    await act(async () => {
      remoteConnectingTree.update(
        <BotTasksScreen
          theme={TEST_BOT_THEME}
          layout={getLayout(false)}
          host={{ id: "host-a", label: "Host A" }}
          params={{ hostId: "remote-b", botId: "bot-remote", actorMemberId: "alice" }}
          navigation={getNav()}
        />,
      );
      await flushUi();
    });
    expect(
      findAllByTestIdUnique(remoteConnectingTree.root, "bot-tasks-screen-host-connecting"),
    ).toHaveLength(0);
    expect(
      findByTestIdUnique(remoteConnectingTree.root, "bot-tasks-screen-host-offline"),
    ).toBeTruthy();
    reg.dispose();
  });

  it("shows connecting instead of offline while a hostId: null registration finishes cold-start and recovers on setHostId", async () => {
    const bots = makeBots();
    const listBots = vi.fn(async () => ({ hostId: "srv_xZ0OKidiIshH", bots }));
    const listBotTasks = vi.fn(async () => ({
      hostId: "srv_xZ0OKidiIshH",
      tasks: [],
      counts: makeCounts({}),
      nextCursor: null,
    }));
    const reg = registerTeamCollabHost(
      makeBaseHost({
        hostId: null,
        listBots,
        listBotTasks,
      }),
    );

    hostsOverrideBox.current = [
      { serverId: "srv_xZ0OKidiIshH", label: "m4", status: "online" } as never,
    ];
    const tree = await mount(
      <BotTasksScreen
        theme={TEST_BOT_THEME}
        layout={getLayout(false)}
        host={{ id: "srv_xZ0OKidiIshH", label: "m4" }}
        params={{ hostId: "srv_xZ0OKidiIshH", actorMemberId: "alice" }}
        navigation={getNav()}
      />,
    );
    expect(findByTestIdUnique(tree.root, "bot-tasks-screen-host-connecting")).toBeTruthy();
    expect(findAllByTestIdUnique(tree.root, "bot-tasks-screen-host-offline")).toHaveLength(0);
    expect(listBots).not.toHaveBeenCalled();

    // Explicit unreachable statuses must still show offline even while another hostId: null registration exists.
    for (const unreachableStatus of ["offline", "error"] as const) {
      hostsOverrideBox.current = [
        { serverId: "srv_xZ0OKidiIshH", label: "m4", status: unreachableStatus } as never,
      ];
      await act(async () => {
        tree.update(
          <BotTasksScreen
            theme={TEST_BOT_THEME}
            layout={getLayout(false)}
            host={{ id: "srv_xZ0OKidiIshH", label: "m4" }}
            params={{ hostId: "srv_xZ0OKidiIshH", actorMemberId: "alice" }}
            navigation={getNav()}
          />,
        );
        await flushUi();
      });
      expect(findAllByTestIdUnique(tree.root, "bot-tasks-screen-host-connecting")).toHaveLength(0);
      expect(findByTestIdUnique(tree.root, "bot-tasks-screen-host-offline")).toBeTruthy();
    }

    // Back to online and finish hostId registration -> memo recomputes and triggers listBots.
    hostsOverrideBox.current = [
      { serverId: "srv_xZ0OKidiIshH", label: "m4", status: "online" } as never,
    ];
    await act(async () => {
      reg.setHostId("srv_xZ0OKidiIshH");
      await flushUi();
    });
    expect(findAllByTestIdUnique(tree.root, "bot-tasks-screen-host-connecting")).toHaveLength(0);
    expect(findAllByTestIdUnique(tree.root, "bot-tasks-screen-host-offline")).toHaveLength(0);
    expect(listBots).toHaveBeenCalledTimes(1);
    expect(listBots).toHaveBeenCalledWith({ actorMemberId: "alice" });
    expect(findByTestIdUnique(tree.root, "bot-tasks-panel")).toBeTruthy();
    reg.dispose();
  });
});
