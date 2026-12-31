// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BotMemoryStore,
  DELEGATION_TASK_SETTLED_TERMINAL_REASON,
  formatTaskSettledDelegationSummary,
} from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotStore } from "../server/bot-store.js";
import { BotTaskService } from "../server/bot-task-service.js";
import { createBotBuiltinTools } from "../server/bot-tools.js";
import { SecretStore } from "../server/secret-store.js";
import { UsageLedger } from "../server/usage-ledger.js";
import type { BotTaskChangeEvent } from "../shared/bot-tasks.js";
import type { BotDefinition, BotDelegationRecord } from "../shared/contracts.js";
import { makeBotDefinition, makeBotThreadSummary } from "./helpers/bot-fixtures.js";

function seedDelegation(
  memoryStore: BotMemoryStore,
  overrides: Partial<BotDelegationRecord> & { delegationId: string; botId: string },
): BotDelegationRecord {
  const rec: BotDelegationRecord = {
    callerAgentId: "ag_caller_1",
    callerWorkspaceId: "ws_1",
    callerTitle: "Caller",
    callerBotId: null,
    callerThreadId: null,
    callerTaskId: null,
    depth: 1,
    delegationChain: [],
    botName: overrides.botId,
    botThreadId: `thr_${overrides.delegationId}`,
    botAgentId: `ag_${overrides.delegationId}`,
    actorMemberId: "alice",
    taskSummary: `Delegation ${overrides.delegationId}`,
    intent: "task",
    mode: "async",
    status: "needs_input",
    verdict: null,
    resultSummary: "Waiting on user answer",
    outcomeKind: null,
    callbackDelivered: false,
    callbackDeliveredAt: null,
    callbackAttempts: 0,
    callbackLastError: null,
    callbackRetryability: null,
    callbackNextRetryAt: null,
    syncFallback: false,
    lastNotifiedTaskStatus: null,
    taskId: null,
    createdAt: "2026-12-30T00:00:00.000Z",
    updatedAt: "2026-12-30T00:00:00.000Z",
    completedAt: null,
    ...overrides,
  };
  return memoryStore.createDelegation(rec);
}

describe("stale needs_input delegation settlement and graph sync broadcasts", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let secretStore: SecretStore;
  let usageLedger: UsageLedger;
  let taskService: BotTaskService;
  let events: BotTaskChangeEvent[];
  let teamBotA: BotDefinition;
  let teamBotB: BotDefinition;
  let personalBot: BotDefinition;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-settle-needs-input-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    secretStore = new SecretStore({ dataDir: tmpDir });
    usageLedger = new UsageLedger({ dataDir: tmpDir });

    teamBotA = makeBotDefinition({
      id: "coo-bot",
      name: "COO Bot",
      scope: "team",
      teamSlug: "core",
      ownerMemberId: "alice",
      enabledBuiltinToolGroups: ["orchestration"],
    });
    teamBotB = makeBotDefinition({
      id: "ops-bot",
      name: "OPS Bot",
      scope: "team",
      teamSlug: "core",
      ownerMemberId: "alice",
      enabledBuiltinToolGroups: ["orchestration"],
    });
    personalBot = makeBotDefinition({
      id: "personal-bot",
      name: "Alice Personal",
      scope: "personal",
      ownerMemberId: "alice",
      enabledBuiltinToolGroups: ["orchestration"],
    });
    botStore.upsertBot(teamBotA);
    botStore.upsertBot(teamBotB);
    botStore.upsertBot(personalBot);

    taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "host-test",
      getRosterMembers: () => [{ id: "alice", name: "Alice", teams: ["core"] }],
    });
    taskService.setUsageLedger(usageLedger);
    events = [];
    taskService.setOnTaskChange((ev) => {
      events.push(ev);
    });
  });

  afterEach(() => {
    taskService.setOnTaskChange(null);
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe("formatTaskSettledDelegationSummary", () => {
    it("preserves original summary, avoids duplicate markers, and stays bounded", () => {
      expect(formatTaskSettledDelegationSummary("", "tsk_1", "done")).toBe(
        `[${DELEGATION_TASK_SETTLED_TERMINAL_REASON}] Task tsk_1 reached terminal status 'done'.`,
      );
      const appended = formatTaskSettledDelegationSummary("Need approval", "tsk_1", "cancelled");
      expect(appended).toContain("Need approval");
      expect(appended).toContain(`[${DELEGATION_TASK_SETTLED_TERMINAL_REASON}]`);
      expect(formatTaskSettledDelegationSummary(appended, "tsk_1", "cancelled")).toBe(appended);

      const longInput = "x".repeat(1200);
      const truncated = formatTaskSettledDelegationSummary(longInput, "tsk_1", "done");
      expect(truncated.length).toBeLessThanOrEqual(1000);
      expect(truncated).toContain(`[${DELEGATION_TASK_SETTLED_TERMINAL_REASON}]`);
    });
  });

  describe("terminal task auto-settlement of stale needs_input delegations", () => {
    it("settles needs_input delegations via task_id and task_links when task becomes done or cancelled", async () => {
      const t0 = "2026-12-30T10:00:00.000Z";
      const taskDone = memoryStore.createTask({
        title: "COO to OPS task",
        ownerBotId: teamBotA.id,
        requesterKind: "member",
        requesterId: "alice",
        status: "in_progress",
        nowIso: t0,
      });
      const taskCancelled = memoryStore.createTask({
        title: "Cancelled task",
        ownerBotId: teamBotA.id,
        requesterKind: "member",
        requesterId: "alice",
        status: "waiting",
        nowIso: t0,
      });

      const delByTaskId = seedDelegation(memoryStore, {
        delegationId: "del_stale_direct",
        botId: teamBotB.id,
        callerBotId: teamBotA.id,
        taskId: taskDone.taskId,
        status: "needs_input",
        resultSummary: "Need OPS credential confirmation",
      });
      memoryStore.addTaskLink({
        taskId: taskDone.taskId,
        kind: "delegation",
        targetId: delByTaskId.delegationId,
        targetBotId: teamBotB.id,
        relation: "delegates",
        nowIso: t0,
      });

      const delByLinkOnly = seedDelegation(memoryStore, {
        delegationId: "del_stale_link_only",
        botId: teamBotB.id,
        callerBotId: teamBotA.id,
        taskId: null,
        status: "needs_input",
        resultSummary: null,
      });
      memoryStore.addTaskLink({
        taskId: taskCancelled.taskId,
        kind: "delegation",
        targetId: delByLinkOnly.delegationId,
        targetBotId: teamBotB.id,
        relation: "delegates",
        nowIso: t0,
      });

      await taskService.updateTaskForMember({
        actorMemberId: "alice",
        taskId: taskDone.taskId,
        status: "done",
        paseo: null,
      });

      const afterDone = memoryStore.getDelegation(delByTaskId.delegationId)!;
      expect(afterDone.status).toBe("canceled");
      expect(afterDone.completedAt).toBeTruthy();
      expect(afterDone.callbackDelivered).toBe(true);
      expect(afterDone.callbackRetryability).toBe("permanent");
      expect(afterDone.resultSummary).toContain("Need OPS credential confirmation");
      expect(afterDone.resultSummary).toContain(DELEGATION_TASK_SETTLED_TERMINAL_REASON);
      expect(memoryStore.listUndeliveredTerminalDelegations()).toHaveLength(0);
      expect(memoryStore.listUndeliveredTerminalDelegations({ maxAttempts: 5 })).toHaveLength(0);

      const doneLinks = memoryStore.listTaskLinks(taskDone.taskId);
      expect(doneLinks[0]?.lastTerminalAt).toBeTruthy();

      const doneEvents = memoryStore.listTaskEvents(taskDone.taskId);
      const settleEvent = doneEvents.find((ev) =>
        ev.detailJson?.includes(DELEGATION_TASK_SETTLED_TERMINAL_REASON),
      );
      expect(settleEvent).toBeTruthy();
      expect(settleEvent?.eventKind).toBe("updated");
      expect(JSON.parse(settleEvent!.detailJson!)).toMatchObject({
        kind: "delegation_settled_terminal",
        reason: DELEGATION_TASK_SETTLED_TERMINAL_REASON,
        delegationId: delByTaskId.delegationId,
        previousDelegationStatus: "needs_input",
        nextDelegationStatus: "canceled",
        taskStatus: "done",
      });

      const syncEventsAfterDone = events.filter((e) => e.eventKind === "sync");
      expect(syncEventsAfterDone).toHaveLength(1);
      expect(syncEventsAfterDone[0]?.botIds.sort()).toEqual([teamBotA.id, teamBotB.id].sort());
      expect(syncEventsAfterDone[0]?.taskId).toBeNull();

      const auditEvents = usageLedger
        .queryAuditEvents({ limit: 50 })
        .events.filter((e) => e.action === "bot.delegation.task_settled_terminal");
      expect(auditEvents).toHaveLength(1);

      events.length = 0;
      await taskService.updateTaskForMember({
        actorMemberId: "alice",
        taskId: taskCancelled.taskId,
        status: "cancelled",
        paseo: null,
      });

      const afterCancel = memoryStore.getDelegation(delByLinkOnly.delegationId)!;
      expect(afterCancel.status).toBe("canceled");
      expect(afterCancel.resultSummary).toContain(DELEGATION_TASK_SETTLED_TERMINAL_REASON);
      expect(events.filter((e) => e.eventKind === "sync")).toHaveLength(1);
    });

    it("never settles active-task delegations, non-needs_input delegations, or multi-linked active delegations", () => {
      const activeStatuses = ["pending", "in_progress", "waiting", "blocked"] as const;
      const keptDelegationIds: string[] = [];

      for (const status of activeStatuses) {
        const task = memoryStore.createTask({
          title: `Active ${status}`,
          ownerBotId: teamBotA.id,
          requesterKind: "member",
          requesterId: "alice",
          status,
        });
        const del = seedDelegation(memoryStore, {
          delegationId: `del_active_${status}`,
          botId: teamBotB.id,
          callerBotId: teamBotA.id,
          taskId: task.taskId,
          status: "needs_input",
        });
        keptDelegationIds.push(del.delegationId);
        expect(taskService.settleStaleNeedsInputDelegationsForTask(task.taskId)).toHaveLength(0);
      }

      const terminalTask = memoryStore.createTask({
        title: "Terminal with active delegations",
        ownerBotId: teamBotA.id,
        requesterKind: "member",
        requesterId: "alice",
        status: "done",
      });
      const delRunning = seedDelegation(memoryStore, {
        delegationId: "del_running_on_done",
        botId: teamBotB.id,
        callerBotId: teamBotA.id,
        taskId: terminalTask.taskId,
        status: "running",
      });
      const delWaitingPerm = seedDelegation(memoryStore, {
        delegationId: "del_wait_perm_on_done",
        botId: teamBotB.id,
        callerBotId: teamBotA.id,
        taskId: terminalTask.taskId,
        status: "waiting_permission",
      });

      const activeTask = memoryStore.createTask({
        title: "Still active shared task",
        ownerBotId: teamBotA.id,
        requesterKind: "member",
        requesterId: "alice",
        status: "in_progress",
      });
      const delShared = seedDelegation(memoryStore, {
        delegationId: "del_shared_active",
        botId: teamBotB.id,
        callerBotId: teamBotA.id,
        taskId: terminalTask.taskId,
        status: "needs_input",
      });
      memoryStore.addTaskLink({
        taskId: activeTask.taskId,
        kind: "delegation",
        targetId: delShared.delegationId,
        targetBotId: teamBotB.id,
        relation: "delegates",
      });

      const delLinkStaleOnly = seedDelegation(memoryStore, {
        delegationId: "del_points_to_active",
        botId: teamBotB.id,
        callerBotId: teamBotA.id,
        taskId: activeTask.taskId,
        status: "needs_input",
      });
      memoryStore.addTaskLink({
        taskId: terminalTask.taskId,
        kind: "delegation",
        targetId: delLinkStaleOnly.delegationId,
        targetBotId: teamBotB.id,
        relation: "delegates",
      });

      const settled = taskService.settleStaleNeedsInputDelegationsForTerminalTasks();
      expect(settled).toHaveLength(0);
      expect(events).toHaveLength(0);

      for (const id of keptDelegationIds) {
        expect(memoryStore.getDelegation(id)?.status).toBe("needs_input");
      }
      expect(memoryStore.getDelegation(delRunning.delegationId)?.status).toBe("running");
      expect(memoryStore.getDelegation(delWaitingPerm.delegationId)?.status).toBe(
        "waiting_permission",
      );
      expect(memoryStore.getDelegation(delShared.delegationId)?.status).toBe("needs_input");
      expect(memoryStore.getDelegation(delLinkStaleOnly.delegationId)?.status).toBe("needs_input");
    });

    it("is strictly idempotent across repeated task updates and reconciler runs", async () => {
      const task = memoryStore.createTask({
        title: "Idempotent task",
        ownerBotId: teamBotA.id,
        requesterKind: "member",
        requesterId: "alice",
        status: "done",
      });
      const del = seedDelegation(memoryStore, {
        delegationId: "del_idemp",
        botId: teamBotB.id,
        callerBotId: teamBotA.id,
        taskId: task.taskId,
        status: "needs_input",
      });

      // Reconciler settles legacy stale row even when paseo/liveMap is unavailable.
      await taskService.reconcileOrphanDelegationTasks({ paseo: null });
      expect(memoryStore.getDelegation(del.delegationId)?.status).toBe("canceled");
      const firstSettleEventCount = memoryStore
        .listTaskEvents(task.taskId)
        .filter((e) => e.detailJson?.includes(DELEGATION_TASK_SETTLED_TERMINAL_REASON)).length;
      expect(firstSettleEventCount).toBe(1);
      expect(events.filter((e) => e.eventKind === "sync")).toHaveLength(1);
      expect(
        usageLedger
          .queryAuditEvents({ limit: 50 })
          .events.filter((e) => e.action === "bot.delegation.task_settled_terminal"),
      ).toHaveLength(1);

      events.length = 0;

      // Repeat reconciler, direct settler, and repeated task update -> zero new events/audits/broadcasts.
      await taskService.reconcileOrphanDelegationTasks({ paseo: null });
      expect(taskService.settleStaleNeedsInputDelegationsForTask(task.taskId)).toHaveLength(0);
      await taskService.updateTaskForMember({
        actorMemberId: "alice",
        taskId: task.taskId,
        status: "done",
        paseo: null,
      });

      expect(
        memoryStore
          .listTaskEvents(task.taskId)
          .filter((e) => e.detailJson?.includes(DELEGATION_TASK_SETTLED_TERMINAL_REASON)),
      ).toHaveLength(1);
      expect(
        usageLedger
          .queryAuditEvents({ limit: 50 })
          .events.filter((e) => e.action === "bot.delegation.task_settled_terminal"),
      ).toHaveLength(1);
      expect(events.filter((e) => e.eventKind === "sync")).toHaveLength(0);
    });

    it("sanitizes botIds to [] when any involved bot is personal or missing", () => {
      const task = memoryStore.createTask({
        title: "Personal involved task",
        ownerBotId: personalBot.id,
        requesterKind: "member",
        requesterId: "alice",
        status: "done",
      });
      seedDelegation(memoryStore, {
        delegationId: "del_personal_involved",
        botId: teamBotB.id,
        callerBotId: personalBot.id,
        taskId: task.taskId,
        status: "needs_input",
      });

      const settled = taskService.settleStaleNeedsInputDelegationsForTask(task.taskId);
      expect(settled).toHaveLength(1);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        eventKind: "sync",
        botIds: [],
        taskId: null,
      });

      events.length = 0;
      const missingBotTask = memoryStore.createTask({
        title: "Deleted bot task",
        ownerBotId: teamBotA.id,
        requesterKind: "member",
        requesterId: "alice",
        status: "done",
      });
      seedDelegation(memoryStore, {
        delegationId: "del_missing_caller",
        botId: teamBotB.id,
        callerBotId: "deleted-unknown-bot",
        taskId: missingBotTask.taskId,
        status: "needs_input",
      });
      const settledMissing = taskService.settleStaleNeedsInputDelegationsForTask(
        missingBotTask.taskId,
      );
      expect(settledMissing).toHaveLength(1);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        eventKind: "sync",
        botIds: [],
        taskId: null,
      });
    });

    it("settles cross-bot stale needs_input delegations when deleteBotData soft-cancels open owned tasks", () => {
      const task = memoryStore.createTask({
        title: "Owned by deleted bot",
        ownerBotId: personalBot.id,
        requesterKind: "member",
        requesterId: "alice",
        status: "in_progress",
      });
      const crossDel = seedDelegation(memoryStore, {
        delegationId: "del_cross_bot_after_delete",
        botId: teamBotB.id,
        callerBotId: personalBot.id,
        taskId: task.taskId,
        status: "needs_input",
      });

      memoryStore.deleteBotData(personalBot.id, personalBot);

      expect(memoryStore.getTask(task.taskId)?.status).toBe("cancelled");
      const settledDel = memoryStore.getDelegation(crossDel.delegationId)!;
      expect(settledDel.status).toBe("canceled");
      expect(settledDel.resultSummary).toContain(DELEGATION_TASK_SETTLED_TERMINAL_REASON);
    });
  });

  describe("direct-write path immediate graph sync broadcasts", () => {
    it("broadcasts sanitized sync for BotRuntime thread mutations and suppresses on failure", async () => {
      let nextAgentNum = 1;
      const createMock = vi.fn(async () => ({ id: `ag_created_${nextAgentNum++}` }));
      const paseo = {
        agents: {
          create: createMock,
          list: async () => ({ entries: [] }),
          ref: () => ({
            current: () => ({ status: "idle" }),
            refresh: async () => ({ agent: { status: "idle" } }),
            setTitle: async () => {},
          }),
        },
      } as never;

      const runtime = new BotRuntime({
        botStore,
        memoryStore,
        secretStore,
        botTaskService: taskService,
        getHostId: () => "host-test",
        getRosterMembers: () => [
          {
            id: "alice",
            name: "Alice",
            email: "alice@example.com",
            teams: ["core"],
            enabled: true,
          },
        ],
      });

      // 1. createThread on team bot -> emits [teamBotA.id]
      const teamCreated = await runtime.createThread(
        { botId: teamBotA.id, actorMemberId: "alice", title: "Team Thread 1" },
        paseo,
        { kind: "human", sourceAgentRef: "handoff:thr_origin" },
      );
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ eventKind: "sync", botIds: [teamBotA.id], taskId: null });

      // 2. createThread on personal bot -> emits botIds: []
      events.length = 0;
      const personalCreated = await runtime.createThread(
        { botId: personalBot.id, actorMemberId: "alice", title: "Private Thread" },
        paseo,
        { kind: "human", sourceAgentRef: "handoff:thr_p_origin" },
      );
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ eventKind: "sync", botIds: [], taskId: null });

      // 3. createThread failure (agents.create returns null) -> NO broadcast
      events.length = 0;
      const failingPaseo = {
        agents: {
          create: async () => null,
        },
      } as never;
      await expect(
        runtime.createThread(
          { botId: teamBotA.id, actorMemberId: "alice", title: "Will Fail" },
          failingPaseo,
        ),
      ).rejects.toThrow();
      expect(events).toHaveLength(0);

      // 4. updateThread rename & archive on personal vs team
      events.length = 0;
      await runtime.updateThread(
        {
          botId: teamBotA.id,
          actorMemberId: "alice",
          threadId: teamCreated.thread.threadId,
          title: "Renamed Team Thread",
        },
        paseo,
      );
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ eventKind: "sync", botIds: [teamBotA.id] });

      events.length = 0;
      await runtime.updateThread(
        {
          botId: personalBot.id,
          actorMemberId: "alice",
          threadId: personalCreated.thread.threadId,
          archived: true,
        },
        paseo,
      );
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ eventKind: "sync", botIds: [] });

      // 5. reopenSoftArchivedThreadOnLiveTurn -> emits on actual reopen, skips when already active
      events.length = 0;
      expect(
        runtime.reopenSoftArchivedThreadOnLiveTurn(personalBot.id, personalCreated.thread.threadId),
      ).toBe(true);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ eventKind: "sync", botIds: [] });
      events.length = 0;
      expect(
        runtime.reopenSoftArchivedThreadOnLiveTurn(personalBot.id, personalCreated.thread.threadId),
      ).toBe(false);
      expect(events).toHaveLength(0);

      // 6. batchArchiveThreads -> emits when archivedThreadIds > 0, skips when empty
      events.length = 0;
      await runtime.batchArchiveThreads(
        {
          botId: teamBotA.id,
          actorMemberId: "alice",
          mode: { kind: "ids", threadIds: [teamCreated.thread.threadId] },
          reason: "user",
        },
        paseo,
      );
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ eventKind: "sync", botIds: [teamBotA.id] });

      events.length = 0;
      await runtime.batchArchiveThreads(
        {
          botId: teamBotA.id,
          actorMemberId: "alice",
          mode: { kind: "ids", threadIds: [] },
          reason: "user",
        },
        paseo,
      );
      expect(events).toHaveLength(0);

      // 7. handleManagedAgentArchived -> emits only on first transition
      events.length = 0;
      runtime.handleManagedAgentArchived(teamCreated.thread.agentId);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ eventKind: "sync", botIds: [teamBotA.id] });
      events.length = 0;
      runtime.handleManagedAgentArchived(teamCreated.thread.agentId);
      expect(events).toHaveLength(0);

      // 8. handleManagedThreadDeleted -> emits on deletion, skips missing thread
      events.length = 0;
      expect(
        runtime.handleManagedThreadDeleted(teamBotA.id, teamCreated.thread.threadId).deleted,
      ).toBe(true);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ eventKind: "sync", botIds: [teamBotA.id] });
      events.length = 0;
      expect(runtime.handleManagedThreadDeleted(teamBotA.id, "thr_missing").deleted).toBe(false);
      expect(events).toHaveLength(0);
    });

    it("broadcasts sanitized sync for bot_create_thread and bot_manage_schedule tool paths", async () => {
      const originThread = makeBotThreadSummary({
        threadId: "thr_src_personal",
        botId: personalBot.id,
        agentId: "ag_src_personal",
        title: "Origin",
        isPrimary: true,
        kind: "human",
        createdByMemberId: "alice",
      });
      memoryStore.upsertThread(originThread);

      const runtime = new BotRuntime({
        botStore,
        memoryStore,
        secretStore,
        botTaskService: taskService,
        getHostId: () => "host-test",
        getRosterMembers: () => [
          {
            id: "alice",
            name: "Alice",
            email: "alice@example.com",
            teams: ["core"],
            enabled: true,
          },
        ],
      });

      const fakePaseo = {
        agents: {
          create: async () => ({ id: "ag_handoff_1" }),
        },
      } as never;

      const personalTools = createBotBuiltinTools({
        bot: personalBot,
        botStore,
        memoryStore,
        usageLedger,
        botTaskService: taskService,
        hostId: "host-test",
        sourceThreadId: originThread.threadId,
        triggeredByMemberId: "alice",
        createHandoffThread: (handoffInput, paseoArg) =>
          runtime.createThread(
            {
              botId: handoffInput.botId,
              actorMemberId: handoffInput.actorMemberId,
              title: handoffInput.title,
            },
            paseoArg,
            { kind: "human", sourceAgentRef: `handoff:${handoffInput.sourceThreadId}` },
          ),
        sendThreadMessage: async (msgInput) => ({
          ok: true,
          threadId: msgInput.threadId,
          agentId: "ag_handoff_1",
        }),
      });

      const createThreadTool = personalTools.find((t) => t.name === "bot_create_thread")!;
      events.length = 0;
      const createRes = await createThreadTool.execute(
        {
          title: "Follow-up",
          handoffSummary: "Private handoff summary",
          startImmediately: false,
          notifyOwner: false,
          confirmed: true,
        },
        { paseo: fakePaseo } as never,
      );
      expect(createRes.isError).toBeFalsy();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ eventKind: "sync", botIds: [], taskId: null });

      // bot_manage_schedule on personal bot -> emits botIds: []
      const personalSchedTool = personalTools.find((t) => t.name === "bot_manage_schedule")!;
      events.length = 0;
      const upsertPersonal = await personalSchedTool.execute(
        {
          action: "upsert",
          scheduleId: "daily-check",
          label: "Daily Check",
          kind: "cron",
          cron: "0 9 * * *",
          prompt: "check",
          enabled: true,
          confirmed: true,
        },
        { paseo: fakePaseo } as never,
      );
      expect(upsertPersonal.isError).toBeFalsy();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ eventKind: "sync", botIds: [], taskId: null });

      // bot_manage_schedule on team bot -> emits [teamBotA.id]; failed validation emits nothing
      const teamTools = createBotBuiltinTools({
        bot: teamBotA,
        botStore,
        memoryStore,
        usageLedger,
        botTaskService: taskService,
        hostId: "host-test",
        triggeredByMemberId: "alice",
      });
      const teamSchedTool = teamTools.find((t) => t.name === "bot_manage_schedule")!;
      events.length = 0;
      const upsertTeam = await teamSchedTool.execute(
        {
          action: "upsert",
          scheduleId: "team-daily",
          label: "Team Daily",
          kind: "cron",
          cron: "0 10 * * *",
          prompt: "sync",
          enabled: true,
          confirmed: true,
        },
        { paseo: fakePaseo } as never,
      );
      expect(upsertTeam.isError).toBeFalsy();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ eventKind: "sync", botIds: [teamBotA.id], taskId: null });

      events.length = 0;
      const deleteMissing = await teamSchedTool.execute(
        {
          action: "delete",
          scheduleId: "nonexistent",
          confirmed: true,
        },
        { paseo: fakePaseo } as never,
      );
      expect(deleteMissing.isError).toBe(true);
      expect(events).toHaveLength(0);

      events.length = 0;
      const deleteTeam = await teamSchedTool.execute(
        {
          action: "delete",
          scheduleId: "team-daily",
          confirmed: true,
        },
        { paseo: fakePaseo } as never,
      );
      expect(deleteTeam.isError).toBeFalsy();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ eventKind: "sync", botIds: [teamBotA.id], taskId: null });
    });

    it("M1+L2: settles dual-linked delegation when T_target completes before T_caller and marks thread delegation_settled_at only when idle", async () => {
      const t0 = "2026-12-30T08:00:00.000Z";
      const tCaller = memoryStore.createTask({
        title: "Caller Task",
        ownerBotId: teamBotA.id,
        requesterKind: "member",
        requesterId: "alice",
        status: "in_progress",
        nowIso: t0,
      });
      const tTarget = memoryStore.createTask({
        title: "Target Task",
        ownerBotId: teamBotB.id,
        requesterKind: "bot",
        requesterId: `bot:${teamBotA.id}`,
        status: "in_progress",
        nowIso: t0,
      });

      const delThread = makeBotThreadSummary({
        threadId: "thr_del_dual_1",
        botId: teamBotB.id,
        agentId: "ag_del_dual_1",
        title: "Delegate · Dual",
        isPrimary: false,
        kind: "delegation",
        createdByMemberId: "alice",
        createdAt: t0,
        lastActivityAt: t0,
      });
      memoryStore.upsertThread(delThread);

      const dualDel = seedDelegation(memoryStore, {
        delegationId: "del_dual_link",
        botId: teamBotB.id,
        callerBotId: teamBotA.id,
        botThreadId: delThread.threadId,
        botAgentId: delThread.agentId,
        taskId: tTarget.taskId,
        status: "needs_input",
      });
      memoryStore.addTaskLink({
        taskId: tTarget.taskId,
        kind: "delegation",
        targetId: dualDel.delegationId,
        targetBotId: teamBotB.id,
        relation: "delegates",
        nowIso: t0,
      });
      memoryStore.addTaskLink({
        taskId: tCaller.taskId,
        kind: "delegation",
        targetId: dualDel.delegationId,
        targetBotId: teamBotB.id,
        relation: "delegates",
        nowIso: t0,
      });

      // Add a sibling running delegation on the same thread first to confirm L2 guard.
      const siblingDel = seedDelegation(memoryStore, {
        delegationId: "del_sibling_running",
        botId: teamBotB.id,
        callerBotId: teamBotA.id,
        botThreadId: delThread.threadId,
        botAgentId: delThread.agentId,
        taskId: null,
        status: "running",
      });

      // Step 1: T_target finishes while T_caller is still active -> must NOT settle.
      await taskService.updateTaskForMember({
        actorMemberId: "alice",
        taskId: tTarget.taskId,
        status: "done",
        paseo: null,
      });
      expect(memoryStore.getDelegation(dualDel.delegationId)?.status).toBe("needs_input");
      expect(memoryStore.getThread(delThread.threadId)?.delegationSettledAt).toBeNull();

      // Step 2: T_caller finishes -> dualDel settles immediately, but sibling is still running so thread stays unsettled.
      events.length = 0;
      await taskService.updateTaskForMember({
        actorMemberId: "alice",
        taskId: tCaller.taskId,
        status: "done",
        paseo: null,
      });
      expect(memoryStore.getDelegation(dualDel.delegationId)?.status).toBe("canceled");
      expect(memoryStore.getThread(delThread.threadId)?.delegationSettledAt).toBeNull();
      expect(
        memoryStore
          .listTaskEvents(tCaller.taskId)
          .some((e) => e.detailJson?.includes(DELEGATION_TASK_SETTLED_TERMINAL_REASON)),
      ).toBe(true);
      expect(
        usageLedger
          .queryAuditEvents({ limit: 50 })
          .events.filter((e) => e.action === "bot.delegation.task_settled_terminal"),
      ).toHaveLength(1);
      const syncEvents = events.filter((e) => e.eventKind === "sync");
      expect(syncEvents).toHaveLength(1);
      expect(syncEvents[0]?.botIds.sort()).toEqual([teamBotA.id, teamBotB.id].sort());

      // Step 3: When no active delegation remains on the thread, settling stamps delegation_settled_at.
      memoryStore.updateDelegationStatus(siblingDel.delegationId, {
        status: "completed",
        completedAt: "2026-12-30T09:00:00.000Z",
        updatedAt: "2026-12-30T09:00:00.000Z",
      });
      const delAlone = seedDelegation(memoryStore, {
        delegationId: "del_alone_needs_input",
        botId: teamBotB.id,
        callerBotId: teamBotA.id,
        botThreadId: delThread.threadId,
        botAgentId: delThread.agentId,
        taskId: tCaller.taskId,
        status: "needs_input",
      });
      const settledAlone = taskService.settleStaleNeedsInputDelegationsForTask(tCaller.taskId, {
        nowIso: "2026-12-30T10:00:00.000Z",
      });
      expect(settledAlone.map((s) => s.delegationId)).toEqual([delAlone.delegationId]);
      expect(memoryStore.getThread(delThread.threadId)?.delegationSettledAt).toBe(
        "2026-12-30T10:00:00.000Z",
      );
    });

    it("M2: skips BEGIN IMMEDIATE when no needs_input rows exist and keeps reconciler non-blocking on error", async () => {
      const txSpy = vi.spyOn(
        memoryStore as unknown as { withImmediateTx: <T>(fn: () => T) => T },
        "withImmediateTx",
      );
      expect(memoryStore.settleStaleNeedsInputDelegationsForTerminalTasks()).toEqual([]);
      expect(txSpy).not.toHaveBeenCalled();

      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(memoryStore, "settleStaleNeedsInputDelegationsForTerminalTasks").mockImplementation(
        () => {
          throw new Error("simulated sqlite busy");
        },
      );

      await expect(
        taskService.reconcileOrphanDelegationTasks({ paseo: null }),
      ).resolves.toMatchObject({
        scannedCount: 0,
        completedTaskIds: [],
        skippedTaskIds: [],
      });
      expect(warnSpy).toHaveBeenCalled();
    });

    it("M3: broadcasts sanitized sync for stale delegation, stale schedule, and task-completed human thread sweeps", async () => {
      const nowMs = Date.parse("2026-12-31T12:00:00.000Z");
      const oldIso = "2026-12-01T00:00:00.000Z";
      const idlePaseo = {
        agents: {
          list: async () => ({
            entries: [
              { id: "ag_sw_del_team", status: "idle", updatedAt: oldIso },
              { id: "ag_sw_sch_personal", status: "idle", updatedAt: oldIso },
              { id: "ag_sw_hum_team", status: "idle", updatedAt: oldIso },
            ],
          }),
          ref: () => ({
            current: () => ({ status: "idle" }),
            refresh: async () => ({ agent: { status: "idle" } }),
            archive: async () => {},
          }),
        },
      } as never;

      const runtime = new BotRuntime({
        botStore,
        memoryStore,
        secretStore,
        botTaskService: taskService,
        getHostId: () => "host-test",
        getRosterMembers: () => [
          {
            id: "alice",
            name: "Alice",
            email: "alice@example.com",
            teams: ["core"],
            enabled: true,
          },
        ],
        getPolicies: () => ({
          enforceWorktreeOnCreate: false,
          botThreadTaskAutoArchiveHours: 1,
        }),
      });

      // Empty sweeps -> zero broadcasts
      events.length = 0;
      expect(
        (await runtime.sweepStaleDelegationThreads(idlePaseo, nowMs)).archivedThreadIds,
      ).toEqual([]);
      expect((await runtime.sweepStaleScheduleThreads(idlePaseo, nowMs)).archivedThreadIds).toEqual(
        [],
      );
      expect(
        (await runtime.sweepTaskCompletedHumanThreads(idlePaseo, nowMs)).archivedThreadIds,
      ).toEqual([]);
      expect(events).toHaveLength(0);

      // 1. Stale delegation thread on team bot -> emits [teamBotA.id]
      memoryStore.upsertThread(
        makeBotThreadSummary({
          threadId: "thr_sw_del_team",
          botId: teamBotA.id,
          agentId: "ag_sw_del_team",
          title: "Delegate · Old",
          isPrimary: false,
          kind: "delegation",
          delegationSettledAt: oldIso,
          createdAt: oldIso,
          lastActivityAt: oldIso,
        }),
      );
      events.length = 0;
      const delSweep = await runtime.sweepStaleDelegationThreads(idlePaseo, nowMs);
      expect(delSweep.archivedThreadIds).toEqual(["thr_sw_del_team"]);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ eventKind: "sync", botIds: [teamBotA.id], taskId: null });

      // 2. Stale schedule thread on personal bot -> emits botIds: []
      memoryStore.upsertThread(
        makeBotThreadSummary({
          threadId: "thr_sw_sch_personal",
          botId: personalBot.id,
          agentId: "ag_sw_sch_personal",
          title: "Auto · Old",
          isPrimary: false,
          kind: "schedule",
          createdAt: oldIso,
          lastActivityAt: oldIso,
          lastTurnCompletedAt: oldIso,
        }),
      );
      events.length = 0;
      const schSweep = await runtime.sweepStaleScheduleThreads(idlePaseo, nowMs);
      expect(schSweep.archivedThreadIds).toEqual(["thr_sw_sch_personal"]);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ eventKind: "sync", botIds: [], taskId: null });

      // 3. Task-completed human thread on team bot -> emits [teamBotA.id]
      memoryStore.upsertThread(
        makeBotThreadSummary({
          threadId: "thr_sw_hum_team",
          botId: teamBotA.id,
          agentId: "ag_sw_hum_team",
          title: "Done Task Thread",
          isPrimary: false,
          kind: "human",
          createdAt: oldIso,
          lastActivityAt: oldIso,
          lastTurnCompletedAt: oldIso,
        }),
      );
      const doneTask = memoryStore.createTask({
        title: "Old Done Task",
        ownerBotId: teamBotA.id,
        requesterKind: "member",
        requesterId: "alice",
        sourceThreadId: "thr_sw_hum_team",
        status: "done",
        nowIso: oldIso,
      });
      memoryStore.addTaskLink({
        taskId: doneTask.taskId,
        kind: "thread",
        targetId: "thr_sw_hum_team",
        targetBotId: teamBotA.id,
        relation: "origin",
        nowIso: oldIso,
      });
      events.length = 0;
      const humSweep = await runtime.sweepTaskCompletedHumanThreads(idlePaseo, nowMs);
      expect(humSweep.archivedThreadIds).toEqual(["thr_sw_hum_team"]);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ eventKind: "sync", botIds: [teamBotA.id], taskId: null });
    });

    it("M4: BotRuntime.deleteBot records audit, invalidates cache, and notifies surviving team bot or sanitizes personal bot", async () => {
      const runtime = new BotRuntime({
        botStore,
        memoryStore,
        secretStore,
        usageLedger,
        botTaskService: taskService,
        getHostId: () => "host-test",
        getRosterMembers: () => [
          {
            id: "alice",
            name: "Alice",
            email: "alice@example.com",
            teams: ["core"],
            enabled: true,
          },
        ],
      });
      const invalidateSpy = vi.spyOn(taskService, "invalidateLiveAgentCache");

      // Capture bot-scoped subscriber for surviving teamBotB.
      const teamBSubEvents: BotTaskChangeEvent[] = [];
      const ac = new AbortController();
      taskService.addSubscriber(
        (ev) => {
          teamBSubEvents.push(ev);
        },
        ac.signal,
        teamBotB.id,
      );

      // Case 1: Deleting teamBotA settles cross-bot delegation on surviving teamBotB.
      const teamTask = memoryStore.createTask({
        title: "Team Bot Task",
        ownerBotId: teamBotA.id,
        requesterKind: "member",
        requesterId: "alice",
        status: "in_progress",
      });
      seedDelegation(memoryStore, {
        delegationId: "del_delete_team_a",
        botId: teamBotB.id,
        callerBotId: teamBotA.id,
        taskId: teamTask.taskId,
        status: "needs_input",
      });

      events.length = 0;
      await runtime.deleteBot({ botId: teamBotA.id, actorMemberId: "alice" }, null);

      expect(memoryStore.getDelegation("del_delete_team_a")?.status).toBe("canceled");
      expect(invalidateSpy).toHaveBeenCalledTimes(1);
      expect(
        usageLedger
          .queryAuditEvents({ limit: 50 })
          .events.filter((e) => e.action === "bot.delegation.task_settled_terminal"),
      ).toHaveLength(1);
      // Deleted teamBotA ID must not leak; surviving teamBotB receives targeted notification.
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ eventKind: "sync", botIds: [teamBotB.id], taskId: null });
      expect(teamBSubEvents).toHaveLength(1);

      // Case 2: Deleting personalBot settles cross-bot delegation and emits strictly botIds: [].
      const personalTask = memoryStore.createTask({
        title: "Personal Bot Task",
        ownerBotId: personalBot.id,
        requesterKind: "member",
        requesterId: "alice",
        status: "in_progress",
      });
      seedDelegation(memoryStore, {
        delegationId: "del_delete_personal",
        botId: teamBotB.id,
        callerBotId: personalBot.id,
        taskId: personalTask.taskId,
        status: "needs_input",
      });

      events.length = 0;
      teamBSubEvents.length = 0;
      await runtime.deleteBot({ botId: personalBot.id, actorMemberId: "alice" }, null);

      expect(memoryStore.getDelegation("del_delete_personal")?.status).toBe("canceled");
      expect(invalidateSpy).toHaveBeenCalledTimes(2);
      expect(
        usageLedger
          .queryAuditEvents({ limit: 50 })
          .events.filter((e) => e.action === "bot.delegation.task_settled_terminal"),
      ).toHaveLength(2);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ eventKind: "sync", botIds: [], taskId: null });
      expect(teamBSubEvents).toHaveLength(0);
      ac.abort();
    });

    it("L3: updateThread still broadcasts graph sync in finally when syncWritePolicyMode throws after DB commit", async () => {
      const thr = makeBotThreadSummary({
        threadId: "thr_l3_team",
        botId: teamBotA.id,
        agentId: "ag_l3_team",
        title: "Original Title",
        isPrimary: true,
        kind: "human",
        createdByMemberId: "alice",
      });
      memoryStore.upsertThread(thr);

      const runtime = new BotRuntime({
        botStore,
        memoryStore,
        secretStore,
        botTaskService: taskService,
        getHostId: () => "host-test",
        getRosterMembers: () => [
          {
            id: "alice",
            name: "Alice",
            email: "alice@example.com",
            teams: ["core"],
            enabled: true,
          },
        ],
      });

      const noSetModePaseo = {
        agents: {
          ref: () => ({
            current: () => ({ status: "idle" }),
            setTitle: async () => {},
          }),
        },
      } as never;

      events.length = 0;
      await expect(
        runtime.updateThread(
          {
            botId: teamBotA.id,
            actorMemberId: "alice",
            threadId: thr.threadId,
            title: "Committed Rename",
            syncWritePolicyMode: true,
          },
          noSetModePaseo,
        ),
      ).rejects.toThrow(/Live permission mode switching is unavailable/);

      expect(memoryStore.getThread(thr.threadId)?.title).toBe("Committed Rename");
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ eventKind: "sync", botIds: [teamBotA.id], taskId: null });
    });
  });
});
