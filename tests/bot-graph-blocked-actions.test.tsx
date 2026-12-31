import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

vi.mock("../client/messages.js", () => ({
  TEAM_BOT_GRAPH_SCREEN_ID: "team-collab-bot-graph",
  useTeamCollabTranslation: () => ({
    locale: "zh-CN",
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
  translateCount: (
    t: (key: string, params?: Record<string, unknown>) => string,
    count: number,
    oneKey: string,
    manyKey: string,
  ) => t(count === 1 ? oneKey : manyKey, { count }),
}));

import { BotGraphService } from "../server/bot-graph-service.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import { BotTaskService } from "../server/bot-task-service.js";
import {
  DEFAULT_BOT_GUARDRAILS,
  type BotDefinition,
  type BotGraphTopologyPayload,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import {
  buildBlockedDispatchPromptNote,
  makeBlockedEntryKey,
  reconcileBlockedPendingRetries,
  truncateUtf16Safe,
  type PendingBlockedRetryEntry,
} from "../client/bot-graph-blocked-drawer-body.js";
import { computeP1ScrollHintInfo } from "../client/bot-graph-live-model.js";
import { BotGraphScreen } from "../client/bot-graph-screen.js";
import { registerTeamCollabHost } from "../client/host-registry.js";
import enLocale from "../client/locales/en.json" with { type: "json" };
import zhLocale from "../client/locales/zh-CN.json" with { type: "json" };
import { resetSidebarPreferencesForTests, updateSidebarPreferences } from "../client/web.js";
import { buildShowcaseBotTopology } from "../preview/showcase.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";
import { collectTextContent, findByTestIdUnique, setPlatformOs } from "./helpers/rnw-test-utils.js";

const TEST_THEME = previewHost.theme;

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

async function triggerRefresh(root: TestRenderer.ReactTestInstance) {
  const btns = root.findAll(
    (n) =>
      n.props?.accessibilityLabel === "botGraph.refreshAction" &&
      typeof n.props?.onPress === "function",
  );
  if (btns.length === 0) {
    throw new Error("Refresh button not found");
  }
  await act(async () => {
    (btns[0]!.props as { onPress: () => void }).onPress();
    await flush();
  });
}

function makeTeamBot(id: string, name: string, ownerMemberId = "alice"): BotDefinition {
  return makeBotDefinition({
    id,
    name,
    shortName: name.slice(0, 8),
    scope: "team",
    ownerMemberId,
    teamSlug: "release",
    primaryAgentId: `ag_${id}`,
    guardrails: {
      ...DEFAULT_BOT_GUARDRAILS,
      writePolicy: "safe-auto",
    },
  });
}

function makeTopologyFixture(
  overrides?: Partial<BotGraphTopologyPayload>,
): BotGraphTopologyPayload {
  const base = buildShowcaseBotTopology("mac-studio-01", { density: "prod", mode: "live" });
  return {
    ...base,
    hostId: "blk-host",
    hostName: "Acme Studio",
    rootTaskChoices: [
      {
        rootTaskId: "tsk_root_alpha",
        title: "Checkout migration rollout",
        status: "done",
        priority: "urgent",
        ownerBotId: "acme-eng",
        ownerBotName: "Acme Engineering",
        totalTasks: 3,
        activeTasks: 1,
        blockedTasks: 2,
        driftAlertTasks: 0,
        updatedAt: new Date().toISOString(),
      },
    ],
    tasks: [
      {
        nodeKey: "task:tsk_blk_ops",
        taskId: "tsk_blk_ops",
        rootTaskId: "tsk_root_alpha",
        threadId: null,
        ownerBotId: "acme-ops",
        title: "Rotate staging webhook secret",
        status: "blocked",
        driftState: "none",
        executorKind: "self",
        delegationDepth: 0,
        delegationDepthLimitReached: false,
        delegationRunCount: 0,
        reopenCount: 0,
        blockedReason: "Waiting on staging token approval",
        parentTaskCompleted: true,
        isExpanded: true,
      },
      {
        nodeKey: "task:tsk_blk_eng",
        taskId: "tsk_blk_eng",
        rootTaskId: "tsk_root_alpha",
        threadId: null,
        ownerBotId: "acme-eng",
        title: "Confirm redirect parity",
        status: "blocked",
        driftState: "none",
        executorKind: "self",
        delegationDepth: 0,
        delegationDepthLimitReached: false,
        delegationRunCount: 0,
        reopenCount: 0,
        blockedReason: null,
        parentTaskCompleted: false,
        isExpanded: true,
      },
    ],
    ...overrides,
  };
}

describe("bot-graph blocked actions", () => {
  beforeEach(() => {
    toastMocks.show.mockClear();
    previewHost.resetPreviewHostState();
    resetSidebarPreferencesForTests();
    updateSidebarPreferences({ botGraphShowHistory30d: false });
    setPlatformOs("web");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("server/bot-graph-service blockedReason & parentTaskCompleted", () => {
    let tmpDir: string;
    let botStore: BotStore;
    let memoryStore: BotMemoryStore;
    let taskService: BotTaskService;
    const members: TeamMemberProfile[] = [
      {
        id: "alice",
        name: "Alice Chen",
        email: "alice@acme.example",
        teams: ["release"],
        enabled: true,
      },
    ];

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-bot-graph-blk-"));
      botStore = new BotStore({ dataDir: tmpDir });
      memoryStore = new BotMemoryStore(botStore);
      taskService = new BotTaskService({
        botStore,
        memoryStore,
        getHostId: () => "mac-studio-01",
        getRosterMembers: () => members,
      });
    });

    afterEach(() => {
      taskService.dispose();
      memoryStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("emits redacted, <=500 code-point blockedReason only for blocked tasks and sets parentTaskCompleted without N+1 queries", async () => {
      const botA = makeTeamBot("bot-a", "Alpha");
      botStore.upsertBot(botA);

      const doneRoot = memoryStore.createTask({
        title: "Completed parent root",
        ownerBotId: botA.id,
        requesterKind: "member",
        requesterId: "alice",
        status: "done",
      });
      const secret = "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890";
      const longEmojiSuffix = "🚀".repeat(520);
      const blockedChild = memoryStore.createTask({
        title: "Blocked child task",
        ownerBotId: botA.id,
        parentTaskId: doneRoot.taskId,
        requesterKind: "member",
        requesterId: "alice",
        status: "blocked",
        blockedReason: `Token leaked:\n   ${secret}\t${longEmojiSuffix}`,
      });
      const activeChild = memoryStore.createTask({
        title: "Active child task",
        ownerBotId: botA.id,
        parentTaskId: doneRoot.taskId,
        requesterKind: "member",
        requesterId: "alice",
        status: "in_progress",
        blockedReason: "Stale reason should not appear",
      });

      const getTaskSpy = vi.spyOn(memoryStore, "getTask");
      const svc = new BotGraphService({
        botStore,
        memoryStore,
        taskService,
        getHostId: () => "mac-studio-01",
        getRosterMembers: () => members,
        listWorkspaces: async () => [],
      });

      const topo = await svc.getTopology({ actorMemberId: "alice", mode: "live" });
      const blockedNode = topo.tasks?.find((t) => t.taskId === blockedChild.taskId);
      const activeNode = topo.tasks?.find((t) => t.taskId === activeChild.taskId);

      expect(blockedNode).toBeDefined();
      expect(blockedNode!.parentTaskCompleted).toBe(true);
      expect(blockedNode!.blockedReason).toBeTruthy();
      expect(blockedNode!.blockedReason).not.toContain(secret);
      expect(blockedNode!.blockedReason).not.toContain("\n");
      expect(Array.from(blockedNode!.blockedReason!).length).toBeLessThanOrEqual(500);
      // Verify no lone surrogate was produced by truncation
      expect(blockedNode!.blockedReason).not.toMatch(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
      );

      expect(activeNode).toBeDefined();
      expect("blockedReason" in activeNode!).toBe(false);
      expect(getTaskSpy).not.toHaveBeenCalled();
    });
  });

  describe("computeP1ScrollHintInfo accurate 3/12 calculation", () => {
    it("returns { shown: 3, total: 12 } when 3 cards visibly fit in the viewport", () => {
      // Measured heights: 3 cards of 68px + 2 gaps of 8px = 220px <= (290 - 50 = 240px)
      expect(
        computeP1ScrollHintInfo({
          total: 12,
          containerHeight: 290,
          contentHeight: 980,
          headerHeight: 50,
          cardGap: 8,
          measuredCardHeights: Array.from({ length: 12 }, () => 68),
        }),
      ).toEqual({ shown: 3, total: 12 });

      // Default unmeasured estimation with real default card height (68) + gap (8)
      expect(
        computeP1ScrollHintInfo({
          total: 12,
          containerHeight: 290,
          contentHeight: 980,
        }),
      ).toEqual({ shown: 3, total: 12 });

      // Mixed card heights (taller blocked card first + 2 normal cards)
      expect(
        computeP1ScrollHintInfo({
          total: 12,
          containerHeight: 330,
          contentHeight: 1020,
          headerHeight: 54,
          cardGap: 8,
          measuredCardHeights: [96, 68, 68, 68, 68, 68, 68, 68, 68, 68, 68, 68],
        }),
      ).toEqual({ shown: 3, total: 12 });
    });
  });

  describe("right-rail blocked root shortcut & drawer actions", () => {
    it("opens cross-bot root blockers from right rail, runs handoff update -> dispatch, survives partial failure on topology refresh, and retries cleanly", async () => {
      let currentTopo = makeTopologyFixture();
      const callOrder: string[] = [];
      let dispatchShouldFail = true;

      const updateBotTask = vi.fn(async (input: Record<string, unknown>) => {
        callOrder.push(`update:${String(input.status)}:${String(input.ownerBotId)}`);
        expect("blockedReason" in input).toBe(false);
        // Simulate server moving task to pending so next topology refresh omits it from blocked list
        currentTopo = {
          ...currentTopo,
          tasks: (currentTopo.tasks ?? []).map((tk) =>
            tk.taskId === input.taskId
              ? {
                  ...tk,
                  status: String(input.status) as "pending",
                  ownerBotId: String(input.ownerBotId ?? tk.ownerBotId),
                  blockedReason: undefined,
                }
              : tk,
          ),
        };
        return { ok: true, task: {} as never };
      });

      const dispatchBotTask = vi.fn(async (input: Record<string, unknown>) => {
        callOrder.push(`dispatch:${String(input.taskId)}`);
        if (dispatchShouldFail) {
          throw new Error("Unmet dependency: staging-token");
        }
        return {
          ok: true,
          task: {} as never,
          threadId: "thr_retry_ok",
          agentId: "ag_retry_ok",
        };
      });

      const reg = registerTeamCollabHost({
        hostId: "blk-host",
        assignWorkspace: vi.fn(async () => ({}) as never),
        fetchSnapshot: vi.fn(async () => ({}) as never),
        openUsageScreen: vi.fn(),
        openSettingsScreen: vi.fn(),
        getBotTopology: vi.fn(async () => currentTopo),
        getBotTaskFlow: vi.fn(async () => ({
          hostId: "blk-host",
          generatedAt: new Date().toISOString(),
          rootTaskId: "tsk_root_alpha",
          rootTask: null,
          tasks: [],
          edges: [],
          lanes: [],
        })),
        listBots: vi.fn(async () => ({
          hostId: "blk-host",
          bots: [
            { bot: makeTeamBot("acme-ops", "OPS"), canEdit: true } as never,
            { bot: makeTeamBot("acme-eng", "Engineering"), canEdit: true } as never,
          ],
        })),
        updateBotTask: updateBotTask as never,
        dispatchBotTask: dispatchBotTask as never,
      });

      try {
        let tree!: TestRenderer.ReactTestRenderer;
        await act(async () => {
          tree = TestRenderer.create(
            <BotGraphScreen
              theme={TEST_THEME}
              host={{ id: "blk-host", label: "Acme Studio" } as never}
              layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
              params={{ hostId: "blk-host", actorMemberId: "alice" }}
            />,
          );
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-screen").props as {
              onLayout: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
            }
          ).onLayout({ nativeEvent: { layout: { width: 1440, height: 900 } } });
          await flush();
        });

        // Click "Handle blockers" on the right-rail blocked root card
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-live-root-handle-blocked-tsk_root_alpha").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });

        // Focused banner visible, BOTH bots' blocked subtasks shown, reason + placeholder + parent-done badge rendered
        expect(findByTestIdUnique(tree.root, "bot-graph-blocked-focus-banner")).toBeDefined();
        expect(findByTestIdUnique(tree.root, "bot-graph-blocked-task-tsk_blk_ops")).toBeDefined();
        expect(findByTestIdUnique(tree.root, "bot-graph-blocked-task-tsk_blk_eng")).toBeDefined();
        expect(
          collectTextContent(
            findByTestIdUnique(tree.root, "bot-graph-blocked-reason-tsk_blk_ops"),
          ).join(" "),
        ).toContain("Waiting on staging token approval");
        expect(
          collectTextContent(
            findByTestIdUnique(tree.root, "bot-graph-blocked-reason-tsk_blk_eng"),
          ).join(" "),
        ).toContain("liveBlockedReasonEmpty");
        expect(
          findByTestIdUnique(tree.root, "bot-graph-blocked-parent-done-tsk_blk_ops"),
        ).toBeDefined();

        // Open handoff panel on tsk_blk_ops, select acme-eng, enter note, submit
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-blocked-handoff-btn-tsk_blk_ops").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-blocked-handoff-target-tsk_blk_ops-acme-eng")
              .props as {
              onPress: () => void;
            }
          ).onPress();
          (
            findByTestIdUnique(tree.root, "bot-graph-blocked-handoff-note-tsk_blk_ops").props as {
              onChangeText: (v: string) => void;
            }
          ).onChangeText("Check token rotation PR");
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-blocked-handoff-submit-tsk_blk_ops").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });

        expect(callOrder).toEqual(["update:pending:acme-eng", "dispatch:tsk_blk_ops"]);
        expect(updateBotTask).toHaveBeenCalledWith({
          actorMemberId: "alice",
          taskId: "tsk_blk_ops",
          ownerBotId: "acme-eng",
          status: "pending",
          progressNote: "Check token rotation PR",
        });
        expect(dispatchBotTask).toHaveBeenCalledWith({
          actorMemberId: "alice",
          taskId: "tsk_blk_ops",
          ignoreDependencies: false,
          promptNote:
            "Original blocked reason: Waiting on staging token approval\nUser note: Check token rotation PR",
        });

        // Partial failure card MUST survive topology refresh with retained reason, note, error, and Retry button
        const retryCard = findByTestIdUnique(tree.root, "bot-graph-blocked-retry-card-tsk_blk_ops");
        const retryText = collectTextContent(retryCard).join(" ");
        expect(retryText).toContain("Unmet dependency: staging-token");
        expect(retryText).toContain("Waiting on staging token approval");
        expect(retryText).toContain("Check token rotation PR");

        // Now retry succeeds -> directly calls dispatchBotTask (NOT updateBotTask again)
        dispatchShouldFail = false;
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-blocked-retry-btn-tsk_blk_ops").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });

        expect(updateBotTask).toHaveBeenCalledTimes(1);
        expect(dispatchBotTask).toHaveBeenCalledTimes(2);
        expect(dispatchBotTask).toHaveBeenLastCalledWith({
          actorMemberId: "alice",
          taskId: "tsk_blk_ops",
          ignoreDependencies: false,
          promptNote:
            "Original blocked reason: Waiting on staging token approval\nUser note: Check token rotation PR",
        });
        expect(
          findByTestIdUnique(tree.root, "bot-graph-blocked-open-thread-tsk_blk_ops"),
        ).toBeDefined();

        // Clicking "Show all" switches out of focused filter mode
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-blocked-show-all-btn").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });
        expect(
          tree.root.findAll((n) => n.props?.testID === "bot-graph-blocked-focus-banner"),
        ).toHaveLength(0);

        await act(async () => tree.unmount());
      } finally {
        reg.dispose();
      }
    });

    it("supports Mark Done, inline Cancel confirmation, and enforces canEdit=false read-only guard", async () => {
      const topo = makeTopologyFixture();
      const updateBotTask = vi.fn(async () => ({ ok: true, task: {} as never }));
      const dispatchBotTask = vi.fn(async () => ({
        ok: true,
        task: {} as never,
        threadId: "thr_1",
        agentId: "ag_1",
      }));

      // 1. Editable case
      const regEdit = registerTeamCollabHost({
        hostId: "blk-host",
        assignWorkspace: vi.fn(async () => ({}) as never),
        fetchSnapshot: vi.fn(async () => ({}) as never),
        openUsageScreen: vi.fn(),
        openSettingsScreen: vi.fn(),
        getBotTopology: vi.fn(async () => topo),
        listBots: vi.fn(async () => ({
          hostId: "blk-host",
          bots: [{ bot: makeTeamBot("acme-ops", "OPS"), canEdit: true } as never],
        })),
        getBotTask: vi.fn(async ({ taskId }) => ({
          found: true,
          canEdit: taskId === "tsk_blk_ops",
          detail: null,
        })),
        updateBotTask: updateBotTask as never,
        dispatchBotTask: dispatchBotTask as never,
      });

      try {
        let tree!: TestRenderer.ReactTestRenderer;
        await act(async () => {
          tree = TestRenderer.create(
            <BotGraphScreen
              theme={TEST_THEME}
              host={{ id: "blk-host", label: "Acme Studio" } as never}
              layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
              params={{ hostId: "blk-host", actorMemberId: "alice" }}
            />,
          );
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-screen").props as {
              onLayout: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
            }
          ).onLayout({ nativeEvent: { layout: { width: 1440, height: 900 } } });
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-live-root-handle-blocked-tsk_root_alpha").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });

        // tsk_blk_eng has canEdit=false -> read-only hint, no action buttons
        expect(
          findByTestIdUnique(tree.root, "bot-graph-blocked-readonly-tsk_blk_eng"),
        ).toBeTruthy();
        expect(
          tree.root.findAll((n) => n.props?.testID === "bot-graph-blocked-handoff-btn-tsk_blk_eng"),
        ).toHaveLength(0);
        expect(
          tree.root.findAll((n) => n.props?.testID === "bot-graph-blocked-done-btn-tsk_blk_eng"),
        ).toHaveLength(0);

        // tsk_blk_ops inline cancel -> Back keeps untouched -> Confirm calls updateBotTask(cancelled)
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-blocked-cancel-btn-tsk_blk_ops").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });
        expect(
          findByTestIdUnique(tree.root, "bot-graph-blocked-cancel-confirm-tsk_blk_ops"),
        ).toBeTruthy();
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-blocked-cancel-back-btn-tsk_blk_ops")
              .props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });
        expect(updateBotTask).not.toHaveBeenCalled();

        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-blocked-cancel-btn-tsk_blk_ops").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-blocked-cancel-confirm-btn-tsk_blk_ops")
              .props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });
        expect(updateBotTask).toHaveBeenCalledWith({
          actorMemberId: "alice",
          taskId: "tsk_blk_ops",
          status: "cancelled",
        });

        // Mark Done calls updateBotTask(done)
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-blocked-done-btn-tsk_blk_ops").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });
        expect(updateBotTask).toHaveBeenCalledWith({
          actorMemberId: "alice",
          taskId: "tsk_blk_ops",
          status: "done",
        });

        await act(async () => tree.unmount());
      } finally {
        regEdit.dispose();
      }
    });

    it("invalidates dispatched card when task becomes blocked again on a newer snapshot", async () => {
      const t0 = "2026-12-31T01:00:00.000Z";
      const t1 = "2026-12-31T01:05:00.000Z";
      let currentTopo = makeTopologyFixture({ generatedAt: t0 });
      const updateBotTask = vi.fn(async () => ({ ok: true, task: {} as never }));
      const dispatchBotTask = vi.fn(async () => ({
        ok: true,
        task: {} as never,
        threadId: "thr_reblock",
        agentId: "ag_reblock",
      }));

      const reg = registerTeamCollabHost({
        hostId: "blk-host",
        assignWorkspace: vi.fn(async () => ({}) as never),
        fetchSnapshot: vi.fn(async () => ({}) as never),
        openUsageScreen: vi.fn(),
        openSettingsScreen: vi.fn(),
        getBotTopology: vi.fn(async () => currentTopo),
        listBots: vi.fn(async () => ({
          hostId: "blk-host",
          bots: [{ bot: makeTeamBot("acme-ops", "OPS"), canEdit: true } as never],
        })),
        updateBotTask: updateBotTask as never,
        dispatchBotTask: dispatchBotTask as never,
      });

      try {
        let tree!: TestRenderer.ReactTestRenderer;
        await act(async () => {
          tree = TestRenderer.create(
            <BotGraphScreen
              theme={TEST_THEME}
              host={{ id: "blk-host", label: "Acme Studio" } as never}
              layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
              params={{ hostId: "blk-host", actorMemberId: "alice" }}
            />,
          );
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-screen").props as {
              onLayout: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
            }
          ).onLayout({ nativeEvent: { layout: { width: 1440, height: 900 } } });
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-live-root-handle-blocked-tsk_root_alpha").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-blocked-handoff-btn-tsk_blk_ops").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-blocked-handoff-submit-tsk_blk_ops").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });
        expect(
          findByTestIdUnique(tree.root, "bot-graph-blocked-dispatched-card-tsk_blk_ops"),
        ).toBeTruthy();

        // Simulate same task re-entering blocked status on a newer topology snapshot with new reason
        currentTopo = makeTopologyFixture({
          generatedAt: t1,
          tasks: (currentTopo.tasks ?? []).map((tk) =>
            tk.taskId === "tsk_blk_ops"
              ? { ...tk, status: "blocked" as const, blockedReason: "New upstream outage" }
              : tk,
          ),
        });
        await triggerRefresh(tree.root);

        expect(
          tree.root.findAll(
            (n) => n.props?.testID === "bot-graph-blocked-dispatched-card-tsk_blk_ops",
          ),
        ).toHaveLength(0);
        const reblockedReason = collectTextContent(
          findByTestIdUnique(tree.root, "bot-graph-blocked-reason-tsk_blk_ops"),
        ).join(" ");
        expect(reblockedReason).toContain("New upstream outage");

        await act(async () => tree.unmount());
      } finally {
        reg.dispose();
      }
    });

    it("waits for listBots before sampling getBotTask per unique ownerBotId, handles 16+ tasks, and keeps readonly team/fallback bots disabled", async () => {
      let resolveListBots!: (val: { hostId: string; bots: never[] }) => void;
      const listBotsPromise = new Promise<{ hostId: string; bots: never[] }>((res) => {
        resolveListBots = res;
      });
      const manyTasks = [
        ...Array.from({ length: 15 }, (_, idx) => ({
          nodeKey: `task:tsk_many_${idx}`,
          taskId: `tsk_many_${idx}`,
          rootTaskId: "tsk_root_alpha",
          threadId: null,
          ownerBotId: "acme-ops",
          title: `OPS blocker ${idx}`,
          status: "blocked" as const,
          driftState: "none" as const,
          executorKind: "self" as const,
          delegationDepth: 0,
          delegationDepthLimitReached: false,
          delegationRunCount: 0,
          reopenCount: 0,
          blockedReason: `Reason ${idx}`,
          isExpanded: true,
        })),
        {
          nodeKey: "task:tsk_16_cross",
          taskId: "tsk_16_cross",
          rootTaskId: "tsk_root_alpha",
          threadId: null,
          ownerBotId: "acme-eng",
          title: "Cross-bot 16th blocker",
          status: "blocked" as const,
          driftState: "none" as const,
          executorKind: "self" as const,
          delegationDepth: 0,
          delegationDepthLimitReached: false,
          delegationRunCount: 0,
          reopenCount: 0,
          blockedReason: "Sixteenth task reason",
          isExpanded: true,
        },
      ];
      const topo = makeTopologyFixture({ tasks: manyTasks });
      const getBotTask = vi.fn(async ({ taskId }: { taskId: string }) => ({
        found: true,
        canEdit: taskId === "tsk_16_cross",
        detail: null,
      }));
      const reg = registerTeamCollabHost({
        hostId: "blk-host",
        assignWorkspace: vi.fn(async () => ({}) as never),
        fetchSnapshot: vi.fn(async () => ({}) as never),
        openUsageScreen: vi.fn(),
        openSettingsScreen: vi.fn(),
        getBotTopology: vi.fn(async () => topo),
        listBots: vi.fn(() => listBotsPromise),
        getBotTask: getBotTask as never,
        updateBotTask: vi.fn(async () => ({ ok: true, task: {} as never })) as never,
        dispatchBotTask: vi.fn(async () => ({
          ok: true,
          task: {} as never,
          threadId: "thr_16",
          agentId: "ag_16",
        })) as never,
      });

      try {
        let tree!: TestRenderer.ReactTestRenderer;
        await act(async () => {
          tree = TestRenderer.create(
            <BotGraphScreen
              theme={TEST_THEME}
              host={{ id: "blk-host", label: "Acme Studio" } as never}
              layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
              params={{ hostId: "blk-host", actorMemberId: "alice" }}
            />,
          );
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-screen").props as {
              onLayout: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
            }
          ).onLayout({ nativeEvent: { layout: { width: 1440, height: 900 } } });
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-live-root-handle-blocked-tsk_root_alpha").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });

        // Must NOT fire getBotTask while listBots is still pending (eliminates double-prefetch race)
        expect(getBotTask).not.toHaveBeenCalled();

        // Settle listBots: acme-ops writable, acme-ro-team is a readonly team bot (no tasks), acme-eng sampled via getBotTask
        await act(async () => {
          resolveListBots({
            hostId: "blk-host",
            bots: [
              { bot: makeTeamBot("acme-ops", "OPS"), canEdit: true } as never,
              { bot: makeTeamBot("acme-ro-team", "RO Team"), canEdit: false } as never,
              { bot: makeTeamBot("acme-eng", "Engineering"), canEdit: false } as never,
            ],
          });
          await flush();
        });

        // Only 1 sampled getBotTask for unconfirmed ownerBotId "acme-eng" (NOT 15+!)
        expect(getBotTask).toHaveBeenCalledTimes(1);
        expect(getBotTask).toHaveBeenCalledWith({
          actorMemberId: "alice",
          taskId: "tsk_16_cross",
        });

        // 16th task MUST reflect canEdit=true via sampled ownerBotId
        expect(
          findByTestIdUnique(tree.root, "bot-graph-blocked-handoff-btn-tsk_16_cross"),
        ).toBeTruthy();

        // Open handoff picker on tsk_16_cross -> readonly team bot MUST be disabled
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-blocked-handoff-btn-tsk_16_cross").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });
        expect(
          (
            findByTestIdUnique(
              tree.root,
              "bot-graph-blocked-handoff-target-tsk_16_cross-acme-ro-team",
            ).props as { disabled?: boolean }
          ).disabled,
        ).toBe(true);

        // TextInput has maxLength=1000
        expect(
          (
            findByTestIdUnique(tree.root, "bot-graph-blocked-handoff-note-tsk_16_cross").props as {
              maxLength?: number;
            }
          ).maxLength,
        ).toBe(1000);

        await act(async () => tree.unmount());
      } finally {
        reg.dispose();
      }
    });

    it("fails closed on listBots error fallback in target selector", async () => {
      const topo = makeTopologyFixture();
      const reg = registerTeamCollabHost({
        hostId: "blk-host",
        assignWorkspace: vi.fn(async () => ({}) as never),
        fetchSnapshot: vi.fn(async () => ({}) as never),
        openUsageScreen: vi.fn(),
        openSettingsScreen: vi.fn(),
        getBotTopology: vi.fn(async () => topo),
        listBots: vi.fn(async () => {
          throw new Error("listBots unavailable");
        }),
        getBotTask: vi.fn(async ({ taskId }: { taskId: string }) => ({
          found: true,
          canEdit: taskId === "tsk_blk_ops",
          detail: null,
        })) as never,
        updateBotTask: vi.fn(async () => ({ ok: true, task: {} as never })) as never,
        dispatchBotTask: vi.fn(async () => ({
          ok: true,
          task: {} as never,
          threadId: "thr_fb",
          agentId: "ag_fb",
        })) as never,
      });

      try {
        let tree!: TestRenderer.ReactTestRenderer;
        await act(async () => {
          tree = TestRenderer.create(
            <BotGraphScreen
              theme={TEST_THEME}
              host={{ id: "blk-host", label: "Acme Studio" } as never}
              layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
              params={{ hostId: "blk-host", actorMemberId: "alice" }}
            />,
          );
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-screen").props as {
              onLayout: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
            }
          ).onLayout({ nativeEvent: { layout: { width: 1440, height: 900 } } });
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-live-root-handle-blocked-tsk_root_alpha").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-blocked-handoff-btn-tsk_blk_ops").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });

        // Confirmed via getBotTask: acme-ops writable; unconfirmed/readonly fallback acme-eng disabled
        expect(
          (
            findByTestIdUnique(tree.root, "bot-graph-blocked-handoff-target-tsk_blk_ops-acme-ops")
              .props as { disabled?: boolean }
          ).disabled,
        ).toBe(false);
        expect(
          (
            findByTestIdUnique(tree.root, "bot-graph-blocked-handoff-target-tsk_blk_ops-acme-eng")
              .props as { disabled?: boolean }
          ).disabled,
        ).toBe(true);

        await act(async () => tree.unmount());
      } finally {
        reg.dispose();
      }
    });

    it("isolates pending retries by actorMemberId, shows screen banner when drawer closes, converges on external transition, and aborts in-flight handoff on actor switch", async () => {
      let currentTopo = makeTopologyFixture();
      let resolveUpdate!: (val: { ok: boolean; task: never }) => void;
      let updateDeferred = false;
      const updateBotTask = vi.fn(async (input: Record<string, unknown>) => {
        if (updateDeferred) {
          return new Promise<{ ok: boolean; task: never }>((res) => {
            resolveUpdate = res;
          });
        }
        currentTopo = {
          ...currentTopo,
          tasks: (currentTopo.tasks ?? []).map((tk) =>
            tk.taskId === input.taskId ? { ...tk, status: "pending" as const } : tk,
          ),
        };
        return { ok: true, task: {} as never };
      });
      const dispatchBotTask = vi.fn(async () => {
        throw new Error("Dependency not satisfied");
      });

      const reg = registerTeamCollabHost({
        hostId: "blk-host",
        assignWorkspace: vi.fn(async () => ({}) as never),
        fetchSnapshot: vi.fn(async () => ({}) as never),
        openUsageScreen: vi.fn(),
        openSettingsScreen: vi.fn(),
        getBotTopology: vi.fn(async () => currentTopo),
        listBots: vi.fn(async () => ({
          hostId: "blk-host",
          bots: [{ bot: makeTeamBot("acme-ops", "OPS"), canEdit: true } as never],
        })),
        updateBotTask: updateBotTask as never,
        dispatchBotTask: dispatchBotTask as never,
      });

      try {
        let tree!: TestRenderer.ReactTestRenderer;
        await act(async () => {
          tree = TestRenderer.create(
            <BotGraphScreen
              theme={TEST_THEME}
              host={{ id: "blk-host", label: "Acme Studio" } as never}
              layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
              params={{ hostId: "blk-host", actorMemberId: "alice" }}
            />,
          );
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-screen").props as {
              onLayout: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
            }
          ).onLayout({ nativeEvent: { layout: { width: 1440, height: 900 } } });
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-live-root-handle-blocked-tsk_root_alpha").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });

        // Create a pending retry for alice
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-blocked-handoff-btn-tsk_blk_ops").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-blocked-handoff-submit-tsk_blk_ops").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });
        expect(
          findByTestIdUnique(tree.root, "bot-graph-blocked-retry-card-tsk_blk_ops"),
        ).toBeTruthy();

        // Close drawer -> screen-level re-entry banner MUST appear and reopen the retry card
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-drawer-close-btn").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });
        expect(findByTestIdUnique(tree.root, "bot-graph-pending-retries-banner")).toBeTruthy();

        // Switch actorMemberId to "bob" -> alice's banner MUST disappear (strict actor isolation)
        await act(async () => {
          tree.update(
            <BotGraphScreen
              theme={TEST_THEME}
              host={{ id: "blk-host", label: "Acme Studio" } as never}
              layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
              params={{ hostId: "blk-host", actorMemberId: "bob" }}
            />,
          );
          await flush();
        });
        expect(
          tree.root.findAll((n) => n.props?.testID === "bot-graph-pending-retries-banner"),
        ).toHaveLength(0);

        // Switch back to "alice" -> reopen via banner
        await act(async () => {
          tree.update(
            <BotGraphScreen
              theme={TEST_THEME}
              host={{ id: "blk-host", label: "Acme Studio" } as never}
              layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
              params={{ hostId: "blk-host", actorMemberId: "alice" }}
            />,
          );
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-pending-retries-open-btn").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });
        expect(
          findByTestIdUnique(tree.root, "bot-graph-blocked-retry-card-tsk_blk_ops"),
        ).toBeTruthy();

        // External refresh moves tsk_blk_ops to in_progress -> retry card auto-clears
        currentTopo = makeTopologyFixture({
          tasks: (currentTopo.tasks ?? []).map((tk) =>
            tk.taskId === "tsk_blk_ops" ? { ...tk, status: "in_progress" as const } : tk,
          ),
        });
        await triggerRefresh(tree.root);
        expect(
          tree.root.findAll((n) => n.props?.testID === "bot-graph-blocked-retry-card-tsk_blk_ops"),
        ).toHaveLength(0);

        // Close drawer so right rail is visible at 1440px before reopening the fresh blocked task
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-drawer-close-btn").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });

        // In-flight handoff race guard: switch actor while updateBotTask is pending -> must NOT call dispatchBotTask
        currentTopo = makeTopologyFixture();
        updateDeferred = true;
        dispatchBotTask.mockClear();
        await triggerRefresh(tree.root);
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-live-root-handle-blocked-tsk_root_alpha").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-blocked-handoff-btn-tsk_blk_ops").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-blocked-handoff-submit-tsk_blk_ops").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });
        // Switch actor to bob while updateBotTask is still unresolved
        await act(async () => {
          tree.update(
            <BotGraphScreen
              theme={TEST_THEME}
              host={{ id: "blk-host", label: "Acme Studio" } as never}
              layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
              params={{ hostId: "blk-host", actorMemberId: "bob" }}
            />,
          );
          await flush();
        });
        await act(async () => {
          resolveUpdate({ ok: true, task: {} as never });
          await flush();
        });
        expect(dispatchBotTask).not.toHaveBeenCalled();

        await act(async () => tree.unmount());
      } finally {
        reg.dispose();
      }
    });

    it("truncates notes safely by UTF-16 length and uses 'User note:' prefix", () => {
      const emojiText = "🚀".repeat(1200); // 2400 UTF-16 units
      const cut = truncateUtf16Safe(emojiText, 2000);
      expect(cut.length).toBeLessThanOrEqual(2000);
      expect(cut).not.toMatch(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
      );
      const note = buildBlockedDispatchPromptNote({
        blockedReason: "Blocked on API",
        note: "Please verify",
      });
      expect(note).toBe("Original blocked reason: Blocked on API\nUser note: Please verify");
    });

    it("guards pending retry reconciliation against stale snapshots and clears on newer non-pending states", () => {
      const createdAt = "2026-12-31T02:00:00.000Z";
      const key = makeBlockedEntryKey("blk-host", "alice", "tsk_blk_ops");
      const baseEntry: PendingBlockedRetryEntry = {
        hostId: "blk-host",
        actorMemberId: "alice",
        taskId: "tsk_blk_ops",
        rootTaskId: "tsk_root_alpha",
        title: "Rotate staging webhook secret",
        originalOwnerBotId: "acme-ops",
        targetOwnerBotId: "acme-ops",
        retainedBlockedReason: "Waiting on staging token approval",
        note: "Please retry",
        errorMsg: "Unmet dependency",
        parentTaskCompleted: false,
        drawerBotId: "acme-ops",
        observedPending: false,
        createdAtGeneratedAt: createdAt,
      };
      const prev = { [key]: baseEntry };

      // 1. Same or older snapshot still showing status="blocked" MUST NOT remove the newly created retry
      const sameSnap = makeTopologyFixture({ generatedAt: createdAt });
      expect(
        reconcileBlockedPendingRetries(prev, {
          hostId: "blk-host",
          actorMemberId: "alice",
          topology: sameSnap,
        }),
      ).toEqual(prev);
      const olderSnap = makeTopologyFixture({ generatedAt: "2026-12-31T01:59:00.000Z" });
      expect(
        reconcileBlockedPendingRetries(prev, {
          hostId: "blk-host",
          actorMemberId: "alice",
          topology: olderSnap,
        }),
      ).toEqual(prev);

      // 2. Newer snapshot showing status="in_progress" or "done" MUST clear the retry entry
      const newerInProgress = makeTopologyFixture({
        generatedAt: "2026-12-31T02:01:00.000Z",
        tasks: (makeTopologyFixture().tasks ?? []).map((tk) =>
          tk.taskId === "tsk_blk_ops" ? { ...tk, status: "in_progress" as const } : tk,
        ),
      });
      expect(
        reconcileBlockedPendingRetries(prev, {
          hostId: "blk-host",
          actorMemberId: "alice",
          topology: newerInProgress,
        }),
      ).toEqual({});

      const newerDone = makeTopologyFixture({
        generatedAt: "2026-12-31T02:02:00.000Z",
        tasks: (makeTopologyFixture().tasks ?? []).map((tk) =>
          tk.taskId === "tsk_blk_ops" ? { ...tk, status: "done" as const } : tk,
        ),
      });
      expect(
        reconcileBlockedPendingRetries(prev, {
          hostId: "blk-host",
          actorMemberId: "alice",
          topology: newerDone,
        }),
      ).toEqual({});
    });

    it("keeps screen banner visible for same-bot pending retry under another root while drawer focuses a different root", async () => {
      const base = makeTopologyFixture();
      let currentTopo = makeTopologyFixture({
        rootTaskChoices: [
          ...base.rootTaskChoices,
          {
            rootTaskId: "tsk_root_beta",
            title: "Billing webhook migration",
            status: "blocked",
            priority: "high",
            ownerBotId: "acme-ops",
            ownerBotName: "OPS",
            totalTasks: 1,
            activeTasks: 1,
            blockedTasks: 1,
            driftAlertTasks: 0,
            updatedAt: new Date().toISOString(),
          },
        ],
        tasks: [
          ...(base.tasks ?? []),
          {
            nodeKey: "task:tsk_blk_beta",
            taskId: "tsk_blk_beta",
            rootTaskId: "tsk_root_beta",
            threadId: null,
            ownerBotId: "acme-ops",
            title: "Verify billing webhook signature",
            status: "blocked",
            driftState: "none",
            executorKind: "self",
            delegationDepth: 0,
            delegationDepthLimitReached: false,
            delegationRunCount: 0,
            reopenCount: 0,
            blockedReason: "Waiting on webhook cert",
            isExpanded: true,
          },
        ],
      });

      const updateBotTask = vi.fn(async (input: Record<string, unknown>) => {
        currentTopo = {
          ...currentTopo,
          tasks: (currentTopo.tasks ?? []).map((tk) =>
            tk.taskId === input.taskId ? { ...tk, status: "pending" as const } : tk,
          ),
        };
        return { ok: true, task: {} as never };
      });
      const dispatchBotTask = vi.fn(async () => {
        throw new Error("Transient dispatch failure");
      });

      const reg = registerTeamCollabHost({
        hostId: "blk-host",
        assignWorkspace: vi.fn(async () => ({}) as never),
        fetchSnapshot: vi.fn(async () => ({}) as never),
        openUsageScreen: vi.fn(),
        openSettingsScreen: vi.fn(),
        getBotTopology: vi.fn(async () => currentTopo),
        listBots: vi.fn(async () => ({
          hostId: "blk-host",
          bots: [{ bot: makeTeamBot("acme-ops", "OPS"), canEdit: true } as never],
        })),
        updateBotTask: updateBotTask as never,
        dispatchBotTask: dispatchBotTask as never,
      });

      try {
        let tree!: TestRenderer.ReactTestRenderer;
        await act(async () => {
          tree = TestRenderer.create(
            <BotGraphScreen
              theme={TEST_THEME}
              host={{ id: "blk-host", label: "Acme Studio" } as never}
              layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
              params={{ hostId: "blk-host", actorMemberId: "alice" }}
            />,
          );
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-screen").props as {
              onLayout: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
            }
          ).onLayout({ nativeEvent: { layout: { width: 1440, height: 900 } } });
          await flush();
        });

        // Open root alpha drawer and create a pending retry for tsk_blk_ops (owner: acme-ops)
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-live-root-handle-blocked-tsk_root_alpha").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-blocked-handoff-btn-tsk_blk_ops").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-blocked-handoff-submit-tsk_blk_ops").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });

        // Close drawer -> open root beta (same bot acme-ops, different rootTaskId)
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-graph-drawer-close-btn").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });
        await act(async () => {
          (
            findByTestIdUnique(tree.root, "bot-live-root-handle-blocked-tsk_root_beta").props as {
              onPress: () => void;
            }
          ).onPress();
          await flush();
        });

        // Root alpha's retry is NOT shown in root beta's focused drawer -> banner MUST remain visible
        expect(findByTestIdUnique(tree.root, "bot-graph-pending-retries-banner")).toBeTruthy();

        await act(async () => tree.unmount());
      } finally {
        reg.dispose();
      }
    });
  });

  describe("i18n hygiene for new blocked action keys", () => {
    it("avoids English jargon in zh-CN and CJK in en", () => {
      const zhKeys = (zhLocale as { botGraph: Record<string, string> }).botGraph;
      const enKeys = (enLocale as { botGraph: Record<string, string> }).botGraph;
      const addedKeys = [
        "liveBlockedHandleAction",
        "liveBlockedReasonEmpty",
        "liveBlockedParentDoneBadge",
        "liveBlockedFocusBanner",
        "liveBlockedShowAllAction",
        "liveBlockedHandoffAction",
        "liveBlockedHandoffTargetLabel",
        "liveBlockedHandoffNoteLabel",
        "liveBlockedHandoffNotePlaceholder",
        "liveBlockedHandoffConfirmAction",
        "liveBlockedHandoffReadonlyTag",
        "liveBlockedDispatchRetryAction",
        "liveBlockedDispatchFailedError",
        "liveBlockedRetainedReasonLabel",
        "liveBlockedRetainedNoteLabel",
        "liveBlockedDispatchedSuccess",
        "liveBlockedOpenThreadAction",
        "liveBlockedMarkDoneAction",
        "liveBlockedCancelAction",
        "liveBlockedCancelConfirmTitle",
        "liveBlockedCancelConfirmAction",
        "liveBlockedBackAction",
        "liveBlockedUpdateFailedError",
        "liveBlockedDoneToast",
        "liveBlockedCancelledToast",
        "liveBlockedReadonlyHint",
        "liveBlockedDismissAction",
        "liveBlockedPendingRetriesBannerOne",
        "liveBlockedPendingRetriesBanner",
        "liveBlockedViewRetriesAction",
      ];
      for (const key of addedKeys) {
        const zh = zhKeys[key];
        const en = enKeys[key];
        expect(zh, `zh missing ${key}`).toBeTruthy();
        expect(en, `en missing ${key}`).toBeTruthy();
        expect(zh, `zh jargon in ${key}`).not.toMatch(/\b(Bot|Owner|Agent|P0|P1)\b/);
        expect(en, `en CJK in ${key}`).not.toMatch(/[\u4e00-\u9fff]/);
      }
    });
  });
});
