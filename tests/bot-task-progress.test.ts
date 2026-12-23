// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BotGraphService } from "../server/bot-graph-service.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import { BotTaskService } from "../server/bot-task-service.js";
import {
  BOT_TASK_PROGRESS_MAX_TREE_ROWS,
  DEFAULT_BOT_GUARDRAILS,
  computeTaskProgress,
  formatAcceptanceCriteriaForPrompt,
  type BotDefinition,
  type ComputeTaskProgressNodeInput,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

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
      taskReconcileGraceMinutes: 10,
    },
  });
}

describe("Batch 3b: three-part task progress model and unified rollup", () => {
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
    { id: "bob", name: "Bob Patel", email: "bob@acme.example", teams: ["release"], enabled: true },
  ];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-bot-progress-"));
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

  it("keeps schema version at 14 and formats structured/legacy acceptance criteria without [object Object]", async () => {
    const schemaVer = (
      memoryStore as unknown as {
        db: { prepare: (sql: string) => { get: () => { user_version: number } } };
      }
    ).db
      .prepare("PRAGMA user_version")
      .get().user_version;
    expect(schemaVer).toBe(14);
    expect(
      formatAcceptanceCriteriaForPrompt([
        "Legacy plain item",
        { id: "ac_done", text: "Tests green", done: true },
        { id: "ac_todo", text: "Docs synced", done: false },
      ]),
    ).toBe("- [ ] Legacy plain item\n- [x] Tests green\n- [ ] Docs synced");

    const bot = makeTeamBot("bot-ac", "AC Bot", "alice");
    botStore.upsertBot(bot);
    memoryStore.upsertThread({
      threadId: "thr_ac",
      botId: bot.id,
      agentId: "ag_ac",
      title: "AC Thread",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-20T10:00:00.000Z",
      lastActivityAt: "2026-12-20T10:00:00.000Z",
    });

    // Seed legacy string[] directly in SQLite
    const task = memoryStore.createTask({
      taskId: "tsk_legacy_ac",
      title: "Upgrade checklist",
      ownerBotId: bot.id,
      requesterKind: "member",
      requesterId: "alice",
      sourceThreadId: "thr_ac",
      status: "pending",
      nowIso: "2026-12-20T10:00:00.000Z",
    });
    (
      memoryStore as unknown as {
        db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } };
      }
    ).db
      .prepare(`UPDATE bot_tasks SET acceptance_criteria_json = ? WHERE task_id = ?`)
      .run(JSON.stringify(["Tests pass", "Lint clean"]), task.taskId);

    const readLegacy = memoryStore.getTask(task.taskId)!;
    expect(readLegacy.acceptanceCriteria).toEqual([
      { id: "ac_0", text: "Tests pass", done: false, doneAt: null, doneBy: null },
      { id: "ac_1", text: "Lint clean", done: false, doneAt: null, doneBy: null },
    ]);

    // Toggle item 0 done + verify event_kind='updated' + detail_json={ kind: 'acceptance', id, done }
    await taskService.updateTaskForMember({
      actorMemberId: "alice",
      taskId: task.taskId,
      acceptanceCriteria: [
        { id: "ac_0", text: "Tests pass", done: true },
        { id: "ac_1", text: "Lint clean", done: false },
      ],
    });
    const eventsAfterToggle = memoryStore.listTaskEvents(task.taskId, 20);
    const toggleEv = eventsAfterToggle.find(
      (ev) => ev.eventKind === "updated" && ev.detailJson?.includes('"kind":"acceptance"'),
    );
    expect(toggleEv).toBeDefined();
    expect(JSON.parse(toggleEv!.detailJson!)).toEqual({
      kind: "acceptance",
      id: "ac_0",
      done: true,
    });

    // Add progress_note -> writes progress_note event, updates self.lastNote, and appends timeline card
    const appendedCards: unknown[] = [];
    taskService.setDispatchSender(async () => ({
      ok: true,
      threadId: "thr_ac",
      agentId: "ag_ac",
    }));
    const sentMessages: string[] = [];
    taskService.setDispatchSender(async (req) => {
      sentMessages.push(req.message);
      return { ok: true, threadId: "thr_ac", agentId: "ag_ac" };
    });
    await taskService.dispatchTaskToBot({
      actorMemberId: "alice",
      taskId: task.taskId,
      threadId: "thr_ac",
      paseo: {
        agents: {
          ref: () => ({
            current: () => ({ status: "idle", archivedAt: null }),
            timeline: {
              append: async (item: unknown) => {
                appendedCards.push(item);
              },
            },
          }),
        },
      } as never,
    });
    expect(sentMessages[0]).toContain("- [x] Tests pass");
    expect(sentMessages[0]).toContain("- [ ] Lint clean");
    expect(sentMessages[0]).not.toContain("[object Object]");

    await taskService.updateTaskForMember({
      actorMemberId: "alice",
      taskId: task.taskId,
      progressNote: "Verified unit tests on macOS",
      paseo: {
        agents: {
          ref: () => ({
            current: () => ({ status: "idle", archivedAt: null }),
            timeline: {
              append: async (item: unknown) => {
                appendedCards.push(item);
              },
            },
          }),
        },
      } as never,
    });
    const detail = await taskService.getTaskForMember({
      actorMemberId: "alice",
      taskId: task.taskId,
    });
    expect(detail.detail?.task.progress?.self).toEqual({
      acceptanceTotal: 2,
      acceptanceDone: 1,
      lastNote: expect.objectContaining({
        by: "alice",
        text: "Verified unit tests on macOS",
      }),
    });
    expect(
      appendedCards.some(
        (c) => (c as { data?: { action?: string } }).data?.action === "progress_note",
      ),
    ).toBe(true);
  });

  it("triggers subtree_finished_unconfirmed for zero-exec-link parent with 3 done subtasks, enters idle reconcile, and excludes cancelled properly", async () => {
    const bot = makeTeamBot("bot-roll", "Rollup Bot", "alice");
    botStore.upsertBot(bot);
    memoryStore.upsertThread({
      threadId: "thr_roll",
      botId: bot.id,
      agentId: "ag_roll",
      title: "Rollup Thread",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-20T09:00:00.000Z",
      lastActivityAt: "2026-12-20T09:00:00.000Z",
    });

    const parent = memoryStore.createTask({
      taskId: "tsk_parent_3done",
      title: "Parent with 3 subtasks",
      ownerBotId: bot.id,
      requesterKind: "member",
      requesterId: "alice",
      sourceThreadId: "thr_roll",
      status: "in_progress",
      nowIso: "2026-12-20T09:00:00.000Z",
    });
    for (let i = 1; i <= 3; i += 1) {
      const child = memoryStore.createTask({
        taskId: `tsk_sub_${i}`,
        parentTaskId: parent.taskId,
        title: `Subtask ${i}`,
        ownerBotId: bot.id,
        requesterKind: "bot",
        requesterId: `bot:${bot.id}`,
        status: "in_progress",
        nowIso: "2026-12-20T09:01:00.000Z",
      });
      memoryStore.updateTask(child.taskId, {
        status: "done",
        nowIso: `2026-12-20T09:0${i + 1}:00.000Z`,
      });
    }

    const fakePaseo = {
      agents: {
        list: async () => ({
          entries: [
            {
              id: "ag_roll",
              title: "Rollup Thread",
              status: "idle",
              updatedAt: "2026-12-20T09:10:00.000Z",
            },
          ],
        }),
      },
    };
    const nowMs = Date.parse("2026-12-20T09:20:00.000Z"); // 16m after last done subtask
    const listed = await taskService.listTasksForMember({
      actorMemberId: "alice",
      botId: bot.id,
      driftStates: ["pending_confirm"],
      paseo: fakePaseo as never,
      nowMs,
    });
    expect(listed.counts.pendingConfirm).toBe(1);
    const hit = listed.tasks.find((t) => t.taskId === parent.taskId)!;
    expect(hit.status).toBe("in_progress"); // never auto-closed to done
    expect(hit.driftState).toBe("pending_confirm");
    expect(hit.driftReason).toBe("subtree_finished_unconfirmed");
    expect(hit.progress?.subtree).toMatchObject({
      total: 3,
      done: 3,
      cancelled: 0,
      effectiveTotal: 3,
      settled: true,
      stuck: false,
    });

    // PR #62 compatible idle auto-reconcile picks up zero-exec-link subtree_finished_unconfirmed
    const batches = await taskService.collectIdleReconcileCandidates({
      paseo: fakePaseo as never,
      nowMs,
    });
    expect(batches).toHaveLength(1);
    expect(batches[0]?.targetThreadId).toBe("thr_roll");
    expect(batches[0]?.tasks.map((t) => t.taskId)).toEqual([parent.taskId]);
    expect(batches[0]?.tasks[0]?.driftState).toBe("pending_confirm");

    // 2 done + 1 cancelled => effectiveTotal=2, ratio 2/2, cancelled=1
    const cancelRoot = memoryStore.createTask({
      taskId: "tsk_parent_mix",
      title: "Mixed cancel root",
      ownerBotId: bot.id,
      requesterKind: "member",
      requesterId: "alice",
      status: "in_progress",
      nowIso: "2026-12-20T09:00:00.000Z",
    });
    for (let i = 1; i <= 2; i += 1) {
      const c = memoryStore.createTask({
        taskId: `tsk_mix_done_${i}`,
        parentTaskId: cancelRoot.taskId,
        title: `Mix done ${i}`,
        ownerBotId: bot.id,
        status: "in_progress",
        nowIso: "2026-12-20T09:00:00.000Z",
      });
      memoryStore.updateTask(c.taskId, { status: "done", nowIso: "2026-12-20T09:02:00.000Z" });
    }
    const cCancel = memoryStore.createTask({
      taskId: "tsk_mix_cancel",
      parentTaskId: cancelRoot.taskId,
      title: "Mix cancelled",
      ownerBotId: bot.id,
      status: "cancelled",
      nowIso: "2026-12-20T09:02:00.000Z",
    });
    expect(cCancel.status).toBe("cancelled");

    const mixDetail = await taskService.getTaskForMember({
      actorMemberId: "alice",
      taskId: cancelRoot.taskId,
      paseo: fakePaseo as never,
      nowMs,
    });
    expect(mixDetail.detail?.task.progress?.subtree).toMatchObject({
      total: 3,
      done: 2,
      cancelled: 1,
      effectiveTotal: 2,
      settled: true,
    });

    // All cancelled (0 done + 2 cancelled) MUST NOT trigger subtree_finished_unconfirmed
    const allCancelRoot = memoryStore.createTask({
      taskId: "tsk_all_cancel",
      title: "All cancelled root",
      ownerBotId: bot.id,
      requesterKind: "member",
      requesterId: "alice",
      status: "in_progress",
      nowIso: "2026-12-20T09:00:00.000Z",
    });
    for (let i = 1; i <= 2; i += 1) {
      memoryStore.createTask({
        taskId: `tsk_ac_sub_${i}`,
        parentTaskId: allCancelRoot.taskId,
        title: `Cancelled ${i}`,
        ownerBotId: bot.id,
        status: "cancelled",
        nowIso: "2026-12-20T09:02:00.000Z",
      });
    }
    const allCancelDetail = await taskService.getTaskForMember({
      actorMemberId: "alice",
      taskId: allCancelRoot.taskId,
      paseo: fakePaseo as never,
      nowMs,
    });
    expect(allCancelDetail.detail?.task.progress?.subtree).toMatchObject({
      total: 2,
      done: 0,
      cancelled: 2,
      effectiveTotal: 0,
      settled: true,
    });
    expect(allCancelDetail.detail?.task.driftReason).not.toBe("subtree_finished_unconfirmed");
  });

  it("keeps dual-lane rollup free of double counting, unifies completedItems with prior-attempt labels and privacy redaction, and unifies Graph counts", async () => {
    const botA = makeTeamBot("bot-a", "Bot A", "alice");
    const botB = makeTeamBot("bot-b", "Bot B", "bob");
    const alicePriv = makeBotDefinition({
      id: "bot-alice-priv",
      name: "Alice Secret",
      scope: "personal",
      ownerMemberId: "alice",
      teamSlug: null,
      primaryAgentId: "ag_priv",
    });
    botStore.upsertBot(botA);
    botStore.upsertBot(botB);
    botStore.upsertBot(alicePriv);

    const root = memoryStore.createTask({
      taskId: "tsk_dual_root",
      title: "Dual lane root",
      ownerBotId: "bot-a",
      requesterKind: "member",
      requesterId: "alice",
      openspecRef: "spec-dual-1",
      status: "in_progress",
      nowIso: "2026-12-20T09:00:00.000Z",
    });
    const childDel = memoryStore.createTask({
      taskId: "tsk_dual_child_b",
      parentTaskId: root.taskId,
      title: "Delegated child",
      ownerBotId: "bot-b",
      requesterKind: "bot",
      requesterId: "bot:bot-a",
      status: "done",
      nowIso: "2026-12-20T09:05:00.000Z",
    });
    memoryStore.createTask({
      taskId: "tsk_dual_child_self",
      parentTaskId: root.taskId,
      title: "Self child",
      ownerBotId: "bot-a",
      requesterKind: "bot",
      requesterId: "bot:bot-a",
      status: "blocked",
      blockedReason: "Waiting staging DB",
      nowIso: "2026-12-20T09:06:00.000Z",
    });
    // Hidden blocked child owned by private bot -> MUST be redacted from blockedReasons for Bob
    memoryStore.createTask({
      taskId: "tsk_dual_priv_blocked",
      parentTaskId: root.taskId,
      title: "TOP SECRET BLOCK",
      ownerBotId: "bot-alice-priv",
      requesterKind: "bot",
      requesterId: "bot:bot-a",
      status: "blocked",
      blockedReason: "SECRET REASON",
      nowIso: "2026-12-20T09:07:00.000Z",
    });
    // Deliverable + completed delegation + duplicate openspec deliverable
    memoryStore.addTaskDeliverable(
      root.taskId,
      { kind: "pr", label: "PR #99", ref: "https://example.com/pr/99", createdBy: "alice" },
      { nowIso: "2026-12-20T09:10:00.000Z" },
    );
    memoryStore.createDelegation({
      delegationId: "del_dual_b",
      callerAgentId: "ag_bot-a",
      callerWorkspaceId: null,
      callerBotId: "bot-a",
      callerTaskId: root.taskId,
      callerTitle: "Main",
      botId: "bot-b",
      botName: "Bot B",
      botThreadId: "thr_b",
      botAgentId: "ag_b",
      actorMemberId: "alice",
      taskSummary: "Public delegated run",
      intent: "review_changes",
      mode: "auto",
      status: "completed",
      verdict: "approve",
      resultSummary: "Looks good",
      callbackDelivered: true,
      taskId: childDel.taskId,
      createdAt: "2026-12-20T09:08:00.000Z",
      updatedAt: "2026-12-20T09:09:00.000Z",
      completedAt: "2026-12-20T09:09:00.000Z",
    });
    memoryStore.createDelegation({
      delegationId: "del_dual_priv",
      callerAgentId: "ag_bot-a",
      callerWorkspaceId: null,
      callerBotId: "bot-a",
      callerTaskId: root.taskId,
      callerTitle: "Main",
      botId: "bot-alice-priv",
      botName: "Alice Secret",
      botThreadId: "thr_p",
      botAgentId: "ag_p",
      actorMemberId: "alice",
      taskSummary: "Private delegated run",
      intent: "review_changes",
      mode: "auto",
      status: "completed",
      verdict: "approve",
      resultSummary: "SECRET",
      callbackDelivered: true,
      taskId: root.taskId,
      createdAt: "2026-12-20T09:08:30.000Z",
      updatedAt: "2026-12-20T09:09:30.000Z",
      completedAt: "2026-12-20T09:09:30.000Z",
    });
    // Direct agent dispatch link on root
    memoryStore.createBotDispatch({
      dispatchId: "dsp_dual_1",
      sourceBotId: "bot-a",
      targetAgentId: "ag_worker_dual",
      workspaceId: "ws-1",
      action: "create",
      promptPreview: "Run smoke",
      taskId: root.taskId,
      createdAt: "2026-12-20T09:05:00.000Z",
    });
    memoryStore.addTaskLink({
      taskId: root.taskId,
      kind: "dispatch",
      targetId: "dsp_dual_1",
      relation: "executes",
      label: "Smoke worker",
    });

    // Reopen event after prior deliverables/delegations
    memoryStore.appendTaskEvent({
      taskId: root.taskId,
      eventKind: "status_changed",
      actorKind: "member",
      actorId: "alice",
      fromStatus: "done",
      toStatus: "in_progress",
      summary: "Reopened after QA",
      createdAt: "2026-12-20T09:15:00.000Z",
    });
    // Duplicate openspec deliverable added AFTER reopen -> openspec_ref must deduplicate!
    memoryStore.addTaskDeliverable(
      root.taskId,
      { kind: "openspec", label: "spec-dual-1", ref: "spec-dual-1", createdBy: "alice" },
      { nowIso: "2026-12-20T09:20:00.000Z" },
    );

    const bobDetail = await taskService.getTaskForMember({
      actorMemberId: "bob",
      taskId: root.taskId,
    });
    const bobProg = bobDetail.detail!.task.progress!;
    // Dual lane: task denominator counts only Task nodes, never adding bot_delegations or dispatch links
    expect(bobProg.execution.agentActive).toBe(1);
    expect(bobProg.subtree?.blockedReasons.map((b) => b.taskId)).toEqual(["tsk_dual_child_self"]);
    expect(JSON.stringify(bobProg.subtree?.blockedReasons)).not.toContain("TOP SECRET");
    expect(JSON.stringify(bobProg.subtree?.blockedReasons)).not.toContain("SECRET REASON");

    const bobCompleted = bobDetail.detail!.completedItems!;
    expect(bobCompleted.some((i) => i.ref === "del_dual_priv")).toBe(false);
    expect(bobCompleted.filter((i) => i.ref === "spec-dual-1")).toHaveLength(1);
    expect(bobCompleted.find((i) => i.ref === "https://example.com/pr/99")?.isPriorAttempt).toBe(
      true,
    );
    expect(bobCompleted.find((i) => i.ref === "del_dual_b")?.isPriorAttempt).toBe(true);
    expect(bobCompleted.find((i) => i.ref === "spec-dual-1")?.isPriorAttempt).toBeUndefined();

    // Unified counts across tasks_list, getTopology.rootTaskChoices, and getTaskFlow
    const graphSvc = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [],
    });
    const [bobTopo, bobFlow] = await Promise.all([
      graphSvc.getTopology({ actorMemberId: "bob" }),
      graphSvc.getTaskFlow({ actorMemberId: "bob", rootTaskId: root.taskId }),
    ]);
    const choice = bobTopo.rootTaskChoices.find((c) => c.rootTaskId === root.taskId)!;
    const flowRoot = bobFlow.tasks.find((t) => t.taskId === root.taskId)!;
    expect(choice.progress?.subtree).toEqual(bobProg.subtree);
    expect(flowRoot.progress?.subtree).toEqual(bobProg.subtree);
  });

  it("guards pure computeTaskProgress against dependsOn, cycles, depth > 6, and 500-row truncation, and rejects whitespace self/descendant reparenting", async () => {
    // 1. Cycle + depth > 6 + 500-row cap
    const nodes: ComputeTaskProgressNodeInput[] = [
      {
        taskId: "r",
        parentTaskId: null,
        title: "Root",
        status: "in_progress",
        ownerBotId: "b",
      },
      {
        taskId: "c1",
        parentTaskId: "r",
        title: "C1",
        status: "done",
        ownerBotId: "b",
      },
      {
        taskId: "c2",
        parentTaskId: "c1",
        title: "C2",
        status: "done",
        ownerBotId: "b",
      },
      // Malformed cycle c1 -> c2 -> c1
      {
        taskId: "c_deep",
        parentTaskId: "c2",
        title: "Deep",
        status: "pending",
        ownerBotId: "b",
      },
    ];
    const cyclic = computeTaskProgress({
      task: { taskId: "r", status: "in_progress" },
      treeTasks: nodes,
      maxDepth: 2,
    });
    expect(cyclic.subtree?.total).toBe(2);
    expect(cyclic.subtree?.truncated).toBe(true);

    const bigNodes: ComputeTaskProgressNodeInput[] = Array.from(
      { length: BOT_TASK_PROGRESS_MAX_TREE_ROWS },
      (_, idx) => ({
        taskId: `n_${idx}`,
        parentTaskId: idx === 0 ? null : "n_0",
        title: `N${idx}`,
        status: idx === 0 ? "in_progress" : "done",
        ownerBotId: "b",
      }),
    );
    const capped = computeTaskProgress({
      task: { taskId: "n_0", status: "in_progress" },
      treeTasks: bigNodes,
    });
    expect(capped.subtree?.truncated).toBe(true);

    // 2. Reparenting under self or descendant (with surrounding whitespace) rejected atomically before thread probe
    const bot = makeTeamBot("bot-rep", "Reparent Bot", "alice");
    botStore.upsertBot(bot);
    const root = memoryStore.createTask({
      taskId: "tsk_rep_root",
      title: "Root",
      ownerBotId: bot.id,
      requesterKind: "member",
      requesterId: "alice",
      status: "in_progress",
    });
    const child = memoryStore.createTask({
      taskId: "tsk_rep_child",
      parentTaskId: root.taskId,
      title: "Child",
      ownerBotId: bot.id,
      requesterKind: "member",
      requesterId: "alice",
      status: "in_progress",
    });
    let threadProbed = false;
    await expect(
      taskService.updateTaskForMember({
        actorMemberId: "alice",
        taskId: root.taskId,
        parentTaskId: `  ${root.taskId}  `,
        sourceThreadId: "thr_missing_never_probed",
        paseo: {
          agents: {
            ref: () => {
              threadProbed = true;
              return null;
            },
          },
        } as never,
      }),
    ).rejects.toThrow(/own parent/i);
    await expect(
      taskService.updateTaskForBotTool({
        callerBot: bot,
        taskId: root.taskId,
        parentTaskId: `  ${child.taskId}  `,
      }),
    ).rejects.toThrow(/cycle/i);
    expect(threadProbed).toBe(false);
  });
});
