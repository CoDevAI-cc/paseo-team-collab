// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotStore } from "../server/bot-store.js";
import {
  BOT_TASK_DELEGATION_ORPHAN_AUTO_DONE_MS,
  BotTaskService,
  DelegationTaskRefError,
  extractCanonicalPrUrlsFromTexts,
  isPlaceholderPrUrl,
  pickTaskIdFromMetaAndLabels,
} from "../server/bot-task-service.js";
import { createBotTaskTools } from "../server/bot-task-tools.js";
import { createBotBuiltinTools } from "../server/bot-tools.js";
import { GitConfigurator } from "../server/git-configurator.js";
import { SecretStore } from "../server/secret-store.js";
import { TriageMonitor } from "../server/triage-monitor.js";
import { CacheWarmthInspector } from "../server/cache-warmth.js";
import { UsageLedger } from "../server/usage-ledger.js";
import { AttributionGuard } from "../server/attribution-guard.js";
import { BotNotifier } from "../server/bot-notifier.js";
import { SoundAlertHub } from "../server/sound-alert-hub.js";
import {
  BOT_TASK_MAX_TREE_DEPTH,
  BOT_TASK_PROMPT_MAX_BYTES,
  BOT_TASK_PROMPT_MAX_ITEMS,
  BotTaskAutoCreateSourceSchema,
  BotTaskDelegationRunSchema,
  BotTaskDetailSchema,
  BotTaskExecutorKindSchema,
  BotTaskOutboundGroupKindSchema,
  BotTaskRecordSchema,
  deriveBotTaskExecutorKind,
  deriveBotTaskThreadLifecycleState,
  formatActiveBotTasksPromptBlock,
  DEFAULT_BOT_GUARDRAILS,
  DEFAULT_TEAM_COLLAB_SETTINGS,
  TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY,
  TEAM_COLLAB_BOT_ID_META_KEY,
  TEAM_COLLAB_DISPATCHED_BOT_META_KEY,
  TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY,
  TEAM_COLLAB_OWNER_META_KEY,
  TEAM_COLLAB_TASK_ID_META_KEY,
  isBotTaskLinkFailureRuntimeStatus,
  isBotTaskLinkTerminalRuntimeStatus,
  teamCollabBotsTaskCreateRpc,
  type BotDefinition,
  type BotTaskRecord,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

function makeBot(overrides: Partial<BotDefinition> = {}): BotDefinition {
  return makeBotDefinition({
    id: "conductor-1",
    name: "Release Conductor",
    scope: "team",
    ownerMemberId: "alice",
    teamSlug: "release",
    primaryAgentId: "ag_conductor",
    guardrails: {
      ...DEFAULT_BOT_GUARDRAILS,
      writePolicy: "safe-auto",
      allowedProjectKeys: [],
    },
    ...overrides,
  });
}

describe("Team Bots Phase 2: Tasks SQLite Migration, Service, Tools, & Hooks", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let taskService: BotTaskService;
  let secretStore: SecretStore;
  let usageLedger: UsageLedger;
  let triageMonitor: TriageMonitor;
  let attributionGuard: AttributionGuard;
  let botNotifier: BotNotifier;

  let teamBot: BotDefinition;
  let secBot: BotDefinition;
  let personalAliceBot: BotDefinition;

  const roster: TeamMemberProfile[] = [
    {
      id: "alice",
      name: "Alice",
      email: "alice@acme.example",
      teams: ["release", "fe"],
      enabled: true,
    },
    { id: "carol", name: "Carol", email: "carol@acme.example", teams: ["release"], enabled: true },
    { id: "bob", name: "Bob", email: "bob@acme.example", teams: ["infra"], enabled: true },
  ];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-bot-tasks-"));
    secretStore = new SecretStore({ dataDir: tmpDir });
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    usageLedger = new UsageLedger({
      dataDir: tmpDir,
      getRetentionDays: () => 30,
      getAuditRetentionDays: () => 90,
    });
    const cacheWarmth = new CacheWarmthInspector();
    triageMonitor = new TriageMonitor({
      usageLedger,
      cacheWarmth,
      getPolicies: () => ({ ...DEFAULT_TEAM_COLLAB_SETTINGS }),
    });
    const gitConfig = new GitConfigurator({
      secretStore,
    });
    attributionGuard = new AttributionGuard({
      secretStore,
      gitConfigurator: gitConfig,
      getPolicies: () => ({ ...DEFAULT_TEAM_COLLAB_SETTINGS }),
      getSettingsMembers: () => roster,
    });
    const soundAlertHub = new SoundAlertHub();
    botNotifier = new BotNotifier({
      secretStore,
      soundAlertHub,
    });

    teamBot = makeBot({
      id: "conductor-1",
      name: "Release Conductor",
      scope: "team",
      ownerMemberId: "alice",
      teamSlug: "release",
      allowedDelegateBotIds: ["sec-bot"],
    });
    secBot = makeBot({
      id: "sec-bot",
      name: "Security Reviewer",
      scope: "team",
      ownerMemberId: "alice",
      teamSlug: "release",
      primaryAgentId: "ag_sec",
    });
    personalAliceBot = makeBot({
      id: "alice-personal",
      name: "Alice Assistant",
      scope: "personal",
      ownerMemberId: "alice",
      teamSlug: null,
      primaryAgentId: "ag_alice_p",
    });

    botStore.upsertBot(teamBot);
    botStore.upsertBot(secBot);
    botStore.upsertBot(personalAliceBot);

    taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => roster,
    });
  });

  afterEach(() => {
    taskService.dispose();
    memoryStore.close();
    usageLedger.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("idempotently migrates v0, v4, and pre-existing Phase-1 v5 SQLite databases while preserving data", () => {
    // 1. Legacy v0 DB (only basic bot_threads)
    const dirV0 = fs.mkdtempSync(path.join(os.tmpdir(), "bot-mig-v0-"));
    try {
      const storeV0 = new BotStore({ dataDir: dirV0 });
      fs.mkdirSync(storeV0.botsRootDir, { recursive: true });
      const rawDb = new DatabaseSync(path.join(storeV0.botsRootDir, "bots.sqlite"));
      rawDb.exec(`
        CREATE TABLE bot_threads (
          thread_id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          agent_id TEXT NOT NULL UNIQUE,
          title TEXT NOT NULL,
          is_primary INTEGER NOT NULL DEFAULT 0,
          created_by_member_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          last_activity_at TEXT NOT NULL
        );
        INSERT INTO bot_threads VALUES ('thr_keep_v0', 'b1', 'ag_keep_v0', 'Keep V0', 1, 'alice', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
        PRAGMA user_version = 0;
      `);
      rawDb.close();

      const memV0 = new BotMemoryStore(storeV0);
      expect(memV0.getThread("thr_keep_v0")?.title).toBe("Keep V0");
      memV0.close();

      const verifyDb = new DatabaseSync(path.join(storeV0.botsRootDir, "bots.sqlite"));
      expect(
        (verifyDb.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version,
      ).toBe(18);
      const tables = (
        verifyDb
          .prepare(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`)
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(tables).toEqual(
        expect.arrayContaining([
          "bot_tasks",
          "bot_task_dependencies",
          "bot_task_links",
          "bot_task_deliverables",
          "bot_task_events",
        ]),
      );
      verifyDb.close();
    } finally {
      fs.rmSync(dirV0, { recursive: true, force: true });
    }

    // 2. Pre-existing Phase-1 v5 DB (already user_version = 5 with idx_bot_threads_single_primary & active Primary data, WITHOUT bot_tasks)
    const dirP1V5 = fs.mkdtempSync(path.join(os.tmpdir(), "bot-mig-p1v5-"));
    try {
      const storeP1 = new BotStore({ dataDir: dirP1V5 });
      fs.mkdirSync(storeP1.botsRootDir, { recursive: true });
      const rawDb = new DatabaseSync(path.join(storeP1.botsRootDir, "bots.sqlite"));
      rawDb.exec(`
        CREATE TABLE bot_threads (
          thread_id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          agent_id TEXT NOT NULL UNIQUE,
          title TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'human',
          is_primary INTEGER NOT NULL DEFAULT 0,
          created_by_member_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          last_activity_at TEXT NOT NULL,
          archived_at TEXT
        );
        CREATE UNIQUE INDEX idx_bot_threads_single_primary ON bot_threads(bot_id) WHERE is_primary = 1 AND archived_at IS NULL;
        INSERT INTO bot_threads (
          thread_id, bot_id, agent_id, title, kind, is_primary, created_by_member_id, created_at, last_activity_at
        ) VALUES
          ('thr_pri_v5', 'b1', 'ag_pri_v5', 'V5 Primary', 'human', 1, 'alice', '2026-12-10T00:00:00.000Z', '2026-12-10T05:00:00.000Z'),
          ('thr_sec_v5', 'b1', 'ag_sec_v5', 'V5 Secondary', 'human', 0, 'alice', '2026-12-11T00:00:00.000Z', '2026-12-11T05:00:00.000Z');
        CREATE TABLE bot_delegations (
          delegation_id TEXT PRIMARY KEY,
          caller_agent_id TEXT NOT NULL,
          caller_workspace_id TEXT,
          caller_title TEXT,
          bot_id TEXT NOT NULL,
          bot_name TEXT NOT NULL,
          bot_thread_id TEXT NOT NULL,
          bot_agent_id TEXT NOT NULL,
          actor_member_id TEXT,
          task_summary TEXT NOT NULL,
          mode TEXT NOT NULL,
          status TEXT NOT NULL,
          result_summary TEXT,
          callback_delivered INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        );
        INSERT INTO bot_delegations (
          delegation_id, caller_agent_id, caller_workspace_id, caller_title, bot_id, bot_name,
          bot_thread_id, bot_agent_id, actor_member_id, task_summary, mode, status,
          result_summary, callback_delivered, created_at, updated_at, completed_at
        ) VALUES (
          'del_v5_keep', 'ag_caller', NULL, 'Caller', 'b1', 'Bot 1',
          'thr_pri_v5', 'ag_pri_v5', 'alice', 'Keep v5 row', 'async', 'completed',
          'Done', 1, '2026-12-10T01:00:00.000Z', '2026-12-10T02:00:00.000Z', '2026-12-10T02:00:00.000Z'
        );
        CREATE TABLE bot_dispatches (
          dispatch_id TEXT PRIMARY KEY, source_bot_id TEXT NOT NULL, target_agent_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
          action TEXT NOT NULL, notify_on_complete INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE bot_trigger_runs (
          run_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL, summary TEXT NOT NULL, created_at TEXT NOT NULL
        );
        PRAGMA user_version = 5;
      `);
      rawDb.close();

      const memP1 = new BotMemoryStore(storeP1);
      expect(memP1.getThread("thr_pri_v5")?.isPrimary).toBe(true);
      expect(memP1.getThread("thr_sec_v5")?.isPrimary).toBe(false);
      expect(memP1.getDelegation("del_v5_keep")?.taskSummary).toBe("Keep v5 row");
      memP1.close();

      const verifyDb = new DatabaseSync(path.join(storeP1.botsRootDir, "bots.sqlite"));
      expect(
        (verifyDb.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version,
      ).toBe(18);
      const disCols = (
        verifyDb.prepare(`PRAGMA table_info(bot_dispatches)`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      const delCols = (
        verifyDb.prepare(`PRAGMA table_info(bot_delegations)`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      const trigCols = (
        verifyDb.prepare(`PRAGMA table_info(bot_trigger_runs)`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(disCols).toContain("task_id");
      expect(delCols).toContain("task_id");
      expect(trigCols).toEqual(
        expect.arrayContaining([
          "task_id",
          "thread_id",
          "thread_title",
          "agent_id",
          "delivery",
          "settlement_status",
          "settled_at",
          "notified_at",
        ]),
      );

      const tasksTable = verifyDb
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='bot_tasks'`)
        .get();
      expect(tasksTable).toBeDefined();
      verifyDb.close();
    } finally {
      fs.rmSync(dirP1V5, { recursive: true, force: true });
    }

    // 2b. Pre-existing v4 DB (dirty duplicate/archived/delegation Primary flags, NO idx_bot_threads_single_primary, NO bot_tasks) -> v6
    const dirV4 = fs.mkdtempSync(path.join(os.tmpdir(), "bot-mig-v4-"));
    try {
      const storeV4 = new BotStore({ dataDir: dirV4 });
      fs.mkdirSync(storeV4.botsRootDir, { recursive: true });
      const rawV4Db = new DatabaseSync(path.join(storeV4.botsRootDir, "bots.sqlite"));
      rawV4Db.exec(`
        CREATE TABLE bot_threads (
          thread_id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          agent_id TEXT NOT NULL UNIQUE,
          title TEXT NOT NULL,
          is_primary INTEGER NOT NULL DEFAULT 0,
          created_by_member_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          last_activity_at TEXT NOT NULL,
          archived_at TEXT,
          archived_reason TEXT,
          last_turn_stop_kind TEXT,
          last_turn_completed_at TEXT,
          last_turn_asks_user INTEGER NOT NULL DEFAULT 0,
          kind TEXT NOT NULL DEFAULT 'human',
          source_agent_ref TEXT,
          pinned_at TEXT,
          title_source TEXT NOT NULL DEFAULT 'user',
          delegation_settled_at TEXT
        );
        INSERT INTO bot_threads (
          thread_id, bot_id, agent_id, title, is_primary, created_by_member_id,
          created_at, last_activity_at, archived_at, kind
        ) VALUES
          ('thr_v4_old', 'b4', 'ag_1', 'Old Pri', 1, 'alice', '2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z', NULL, 'human'),
          ('thr_v4_new', 'b4', 'ag_2', 'New Pri', 1, 'alice', '2026-12-03T00:00:00.000Z', '2026-12-04T00:00:00.000Z', NULL, 'human'),
          ('thr_v4_del', 'b4', 'ag_3', 'Del Pri', 1, 'alice', '2026-12-05T00:00:00.000Z', '2026-12-06T00:00:00.000Z', NULL, 'delegation'),
          ('thr_v4_arch', 'b4', 'ag_4', 'Arch Pri', 1, 'alice', '2026-12-07T00:00:00.000Z', '2026-12-08T00:00:00.000Z', '2026-12-09T00:00:00.000Z', 'human');
        CREATE TABLE bot_delegations (
          delegation_id TEXT PRIMARY KEY,
          caller_agent_id TEXT NOT NULL,
          caller_workspace_id TEXT,
          caller_title TEXT,
          bot_id TEXT NOT NULL,
          bot_name TEXT NOT NULL,
          bot_thread_id TEXT NOT NULL,
          bot_agent_id TEXT NOT NULL,
          actor_member_id TEXT,
          task_summary TEXT NOT NULL,
          mode TEXT NOT NULL,
          status TEXT NOT NULL,
          result_summary TEXT,
          callback_delivered INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        );
        INSERT INTO bot_delegations (
          delegation_id, caller_agent_id, caller_workspace_id, caller_title, bot_id, bot_name,
          bot_thread_id, bot_agent_id, actor_member_id, task_summary, mode, status,
          result_summary, callback_delivered, created_at, updated_at, completed_at
        ) VALUES (
          'del_v4_keep', 'ag_c', NULL, 'Caller', 'b4', 'Bot 4',
          'thr_v4_del', 'ag_3', 'alice', 'Keep v4 delegation', 'async', 'completed',
          'Done', 1, '2026-12-05T00:00:00.000Z', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z'
        );
        PRAGMA user_version = 4;
      `);
      rawV4Db.close();

      const memV4 = new BotMemoryStore(storeV4);
      const activeV4Threads = memV4.listThreads("b4");
      expect(activeV4Threads.filter((t) => t.isPrimary).map((t) => t.threadId)).toEqual([
        "thr_v4_new",
      ]);
      expect(memV4.getThread("thr_v4_old")?.isPrimary).toBe(false);
      expect(memV4.getThread("thr_v4_del")?.isPrimary).toBe(false);
      expect(memV4.getThread("thr_v4_arch")?.isPrimary).toBe(false);
      expect(memV4.getDelegation("del_v4_keep")?.taskSummary).toBe("Keep v4 delegation");
      memV4.close();

      const verifyV4Db = new DatabaseSync(path.join(storeV4.botsRootDir, "bots.sqlite"));
      expect(
        (verifyV4Db.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version,
      ).toBe(18);
      const v4Tables = (
        verifyV4Db
          .prepare(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`)
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(v4Tables).toEqual(
        expect.arrayContaining([
          "bot_tasks",
          "bot_task_dependencies",
          "bot_task_links",
          "bot_task_deliverables",
          "bot_task_events",
        ]),
      );
      expect(() =>
        verifyV4Db
          .prepare(
            `INSERT INTO bot_threads (thread_id, bot_id, agent_id, title, is_primary, created_by_member_id, created_at, last_activity_at)
             VALUES ('thr_v4_dup', 'b4', 'ag_dup', 'Dup', 1, 'alice', '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z')`,
          )
          .run(),
      ).toThrow(/UNIQUE/i);
      verifyV4Db.close();
    } finally {
      fs.rmSync(dirV4, { recursive: true, force: true });
    }

    // 3. Unknown future enum values degrade cleanly under Zod .catch(...)
    const compat = BotTaskRecordSchema.parse({
      taskId: "tsk_future",
      rootTaskId: "tsk_future",
      parentTaskId: null,
      title: "Future Task",
      status: "future_unknown_status",
      priority: "future_priority",
      ownerBotId: "conductor-1",
      requesterKind: "future_req",
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
      driftState: "future_drift",
    });
    expect(compat.status).toBe("pending");
    expect(compat.priority).toBe("normal");
    expect(compat.requesterKind).toBe("member");
    expect(compat.driftState).toBe("none");
  });

  it("soft-cancels active tasks in deleteBotData without leaving FK errors", () => {
    const active = memoryStore.createTask({
      title: "In-progress release work",
      status: "in_progress",
      ownerBotId: teamBot.id,
      requesterKind: "member",
      requesterId: "alice",
    });
    const done = memoryStore.createTask({
      title: "Already finished work",
      status: "done",
      ownerBotId: teamBot.id,
      requesterKind: "member",
      requesterId: "alice",
    });

    memoryStore.deleteBotData(teamBot.id);

    const refreshedActive = memoryStore.getTask(active.taskId);
    const refreshedDone = memoryStore.getTask(done.taskId);
    expect(refreshedActive?.status).toBe("cancelled");
    expect(refreshedActive?.blockedReason).toBe("Owner bot deleted");
    expect(refreshedActive?.completedAt).not.toBeNull();
    expect(refreshedDone?.status).toBe("done");
  });

  it("enforces parentTaskId cycle check, depth <= 6 across subtree height, and transactionally cascades root_task_id", () => {
    const r1 = memoryStore.createTask({ title: "Root 1", ownerBotId: teamBot.id });
    const c1 = memoryStore.createTask({
      title: "Child 1",
      parentTaskId: r1.taskId,
      ownerBotId: teamBot.id,
    });
    const c2 = memoryStore.createTask({
      title: "Child 2",
      parentTaskId: c1.taskId,
      ownerBotId: teamBot.id,
    });
    const c3 = memoryStore.createTask({
      title: "Child 3",
      parentTaskId: c2.taskId,
      ownerBotId: teamBot.id,
    });
    expect(c3.rootTaskId).toBe(r1.taskId);

    // Self cycle rejected
    expect(() => memoryStore.updateTask(c1.taskId, { parentTaskId: c1.taskId })).toThrow(
      /cycle|own parent/i,
    );
    // Ancestor-descendant cycle rejected
    expect(() => memoryStore.updateTask(r1.taskId, { parentTaskId: c3.taskId })).toThrow(/cycle/i);

    // Build depth-4 chain under r2 -> d1 -> d2 -> d3 -> d4
    const r2 = memoryStore.createTask({ title: "Root 2", ownerBotId: teamBot.id });
    const d1 = memoryStore.createTask({
      title: "D1",
      parentTaskId: r2.taskId,
      ownerBotId: teamBot.id,
    });
    const d2 = memoryStore.createTask({
      title: "D2",
      parentTaskId: d1.taskId,
      ownerBotId: teamBot.id,
    });
    const d3 = memoryStore.createTask({
      title: "D3",
      parentTaskId: d2.taskId,
      ownerBotId: teamBot.id,
    });
    const d4 = memoryStore.createTask({
      title: "D4",
      parentTaskId: d3.taskId,
      ownerBotId: teamBot.id,
    });

    // c1 has subtree height 2 (c1->c2->c3). Placing under d4 (depth 4) yields max depth 4 + 1 + 2 = 7 > 6
    expect(() => memoryStore.updateTask(c1.taskId, { parentTaskId: d4.taskId })).toThrow(/depth/i);

    // Moving c1 under d1 (depth 1 -> total depth 1 + 1 + 2 = 4 <= 6) succeeds & cascades root_task_id
    memoryStore.updateTask(c1.taskId, { parentTaskId: d1.taskId });
    expect(memoryStore.getTask(c1.taskId)?.rootTaskId).toBe(r2.taskId);
    expect(memoryStore.getTask(c2.taskId)?.rootTaskId).toBe(r2.taskId);
    expect(memoryStore.getTask(c3.taskId)?.rootTaskId).toBe(r2.taskId);

    // Detaching c2 via explicit null promotes c2 to standalone root & cascades to c3
    memoryStore.updateTask(c2.taskId, { parentTaskId: null });
    expect(memoryStore.getTask(c2.taskId)?.parentTaskId).toBeNull();
    expect(memoryStore.getTask(c2.taskId)?.rootTaskId).toBe(c2.taskId);
    expect(memoryStore.getTask(c3.taskId)?.rootTaskId).toBe(c2.taskId);
  });

  it("rejects cyclic dependsOn, computes unmetDependencies, and supports explicit null clearing", async () => {
    const a = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      title: "Task A",
      blockedReason: "Waiting CI",
      openspecRef: "feat-x",
    });
    const b = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      title: "Task B",
      dependsOn: [a.task.taskId],
    });
    const c = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      title: "Task C",
      dependsOn: [b.task.taskId],
    });

    expect(c.task.unmetDependencies.map((d) => d.taskId)).toEqual([b.task.taskId]);

    // Direct self cycle
    await expect(
      taskService.updateTaskForMember({
        actorMemberId: "alice",
        taskId: a.task.taskId,
        dependsOn: [a.task.taskId],
      }),
    ).rejects.toThrow(/cycle|depend on itself/i);

    // Transitive cycle: A depends on C (C -> B -> A)
    await expect(
      taskService.updateTaskForMember({
        actorMemberId: "alice",
        taskId: a.task.taskId,
        dependsOn: [c.task.taskId],
      }),
    ).rejects.toThrow(/cycle/i);

    // Explicit null clearing
    const cleared = await taskService.updateTaskForMember({
      actorMemberId: "alice",
      taskId: a.task.taskId,
      blockedReason: null,
      openspecRef: null,
    });
    expect(cleared.task.blockedReason).toBeNull();
    expect(cleared.task.openspecRef).toBeNull();

    // Marking B done removes unmet dependency on C
    await taskService.updateTaskForMember({
      actorMemberId: "alice",
      taskId: b.task.taskId,
      status: "done",
    });
    const cAfter = await taskService.getTaskForMember({
      actorMemberId: "alice",
      taskId: c.task.taskId,
    });
    expect(cAfter.detail?.task.unmetDependencies).toEqual([]);
  });

  it("enforces Bot write ACL and atomic Member ACL on task mutations", async () => {
    const ownedBySec = memoryStore.createTask({
      title: "Security audit task",
      ownerBotId: secBot.id,
      requesterKind: "bot",
      requesterId: `bot:${teamBot.id}`,
    });
    const personalTask = memoryStore.createTask({
      title: "Alice private chore",
      ownerBotId: personalAliceBot.id,
      requesterKind: "member",
      requesterId: "alice",
    });

    // Bot tools: secBot (owner) and teamBot (requester with delegation access) can mutate ownedBySec;
    // personalAliceBot cannot mutate ownedBySec, and secBot cannot mutate personalTask!
    const secTools = createBotTaskTools({
      bot: secBot,
      botStore,
      botTaskService: taskService,
    });
    const teamTools = createBotTaskTools({
      bot: teamBot,
      botStore,
      botTaskService: taskService,
    });
    const updateSec = secTools.find((t) => t.name === "bot_task_update")!;
    const updateTeam = teamTools.find((t) => t.name === "bot_task_update")!;
    const linkTeam = teamTools.find((t) => t.name === "bot_task_link")!;

    const resOwner = await updateSec.execute({ taskId: ownedBySec.taskId, status: "in_progress" }, {
      paseo: undefined,
    } as never);
    expect(resOwner.isError).toBeFalsy();

    const resReq = await updateTeam.execute({ taskId: ownedBySec.taskId, priority: "high" }, {
      paseo: undefined,
    } as never);
    expect(resReq.isError).toBeFalsy();

    const resDenied = await updateTeam.execute({ taskId: personalTask.taskId, status: "done" }, {
      paseo: undefined,
    } as never);
    expect(resDenied.isError).toBe(true);
    expect(resDenied.text).toMatch(/Permission denied/i);

    const linkDenied = await linkTeam.execute(
      { taskId: personalTask.taskId, kind: "workspace", targetId: "ws-1" },
      { paseo: undefined } as never,
    );
    expect(linkDenied.isError).toBe(true);

    // Member ACL: unauthenticated actor rejected; bob cannot edit personal or another-team bot; carol in 'release' CAN edit teamBot
    await expect(
      taskService.createTaskForMember({
        actorMemberId: "",
        ownerBotId: teamBot.id,
        title: "Anon fail",
      }),
    ).rejects.toThrow(/Permission denied/i);

    await expect(
      taskService.updateTaskForMember({
        actorMemberId: "bob",
        taskId: personalTask.taskId,
        status: "done",
      }),
    ).rejects.toThrow(/Permission denied/i);

    await expect(
      taskService.createTaskForMember({
        actorMemberId: "bob",
        ownerBotId: teamBot.id,
        title: "Cross-team denied",
      }),
    ).rejects.toThrow(/Permission denied/i);

    const carolTeamCreate = await taskService.createTaskForMember({
      actorMemberId: "carol",
      ownerBotId: teamBot.id,
      title: "Team release prep",
    });
    expect(carolTeamCreate.ok).toBe(true);
  });

  it("auto-backfills tasks for dispatch, delegation, handoff, native create_agent (background true/false), and turn prUrl", async () => {
    const thread = {
      threadId: "thr_main_1",
      botId: teamBot.id,
      agentId: "ag_conductor",
      title: "Main",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-18T00:00:00.000Z",
      lastActivityAt: "2026-12-18T00:00:00.000Z",
    };
    memoryStore.upsertThread(thread);
    const appendedCards: unknown[] = [];
    const setMetaCalls: Array<{ agentId: string; meta: Record<string, unknown> }> = [];
    let createdChildIdx = 0;

    const fakePaseo = {
      workspaces: {
        ref: (wsId: string) => ({
          current: () => ({ id: wsId, projectId: "proj-1", workspaceDirectory: "/tmp/ws1" }),
          refresh: async () => ({ id: wsId, projectId: "proj-1", workspaceDirectory: "/tmp/ws1" }),
          agents: {
            create: async () => {
              createdChildIdx += 1;
              return { id: `ag_disp_${createdChildIdx}` };
            },
          },
        }),
      },
      agents: {
        ref: (agentId: string) => ({
          current: () => ({ id: agentId, status: "running", archivedAt: null }),
          timeline: {
            append: async (item: unknown) => {
              appendedCards.push(item);
            },
          },
          setMetadata: async (meta: Record<string, unknown>) => {
            setMetaCalls.push({ agentId, meta });
          },
        }),
      },
    };

    const builtinTools = createBotBuiltinTools({
      bot: teamBot,
      hostId: "mac-studio-01",
      botStore,
      memoryStore,
      botTaskService: taskService,
      usageLedger,
      triageMonitor,
      attributionGuard,
      botNotifier,
      getRosterMembers: () => roster,
      getPolicies: () => ({ ...DEFAULT_TEAM_COLLAB_SETTINGS }),
      sourceThreadId: thread.threadId,
    });

    // 1. bot_dispatch_agent without taskId -> auto-creates task & timeline card
    const dispatchTool = builtinTools.find((t) => t.name === "bot_dispatch_agent")!;
    const dispatchOut = await dispatchTool.execute(
      {
        action: "create",
        workspaceId: "ws-1",
        prompt: "Fix flaky checkout CI test",
        title: "Fix checkout CI",
        notifyOnComplete: true,
        confirmed: true,
      },
      { paseo: fakePaseo } as never,
    );
    const scDisp = dispatchOut.structuredContent as {
      taskId: string;
      taskAutoCreated: boolean;
      agentId: string;
    };
    expect(scDisp.taskAutoCreated).toBe(true);
    expect(scDisp.taskId).toMatch(/^tsk_/);
    expect(appendedCards.length).toBeGreaterThanOrEqual(1);

    // Passing existing taskId skips auto-creation
    const dispatchExisting = await dispatchTool.execute(
      {
        action: "create",
        workspaceId: "ws-1",
        prompt: "Follow-up on same task",
        taskId: scDisp.taskId,
        notifyOnComplete: true,
        confirmed: true,
      },
      { paseo: fakePaseo } as never,
    );
    expect(
      (dispatchExisting.structuredContent as { taskAutoCreated: boolean }).taskAutoCreated,
    ).toBe(false);

    // 2. handleNativeCreateAgentAfter deduplication when dispatch guard active (background: false AND undefined)
    taskService.beginPluginDispatchCreate("ws-dup");
    const dedupUndefined = await taskService.handleNativeCreateAgentAfter(
      {
        id: "ag_pending_disp",
        workspaceId: "ws-dup",
        parentAgentId: "ag_conductor",
        background: undefined,
      },
      fakePaseo as never,
    );
    expect(dedupUndefined.captured).toBe(false);
    taskService.endPluginDispatchCreate("ws-dup");

    // 3. handleNativeCreateAgentAfter captures BOTH background: true AND explicit background: false child subagents
    const nativeBg = await taskService.handleNativeCreateAgentAfter(
      {
        id: "ag_native_bg",
        title: "Background scanner",
        workspaceId: "ws-bg",
        parentAgentId: "ag_conductor",
        background: true,
      },
      fakePaseo as never,
    );
    expect(nativeBg.captured).toBe(true);
    expect(nativeBg.autoCreated).toBe(true);

    const nativeFg = await taskService.handleNativeCreateAgentAfter(
      {
        id: "ag_native_fg",
        title: "Foreground planner",
        workspaceId: "ws-fg",
        parentAgentId: "ag_conductor",
        background: false,
      },
      fakePaseo as never,
    );
    expect(nativeFg.captured).toBe(true);
    expect(nativeFg.autoCreated).toBe(true);
    expect(
      setMetaCalls.some(
        (c) =>
          c.agentId === "ag_native_fg" && c.meta[TEAM_COLLAB_TASK_ID_META_KEY] === nativeFg.taskId,
      ),
    ).toBe(true);

    // 4. handleLinkedAgentTurnAfter captures prUrl deliverable on child subagent
    await taskService.handleLinkedAgentTurnAfter({
      agentId: "ag_native_fg",
      workspaceId: "ws-fg",
      outcomeKind: "completed",
      prUrl: "https://git.corp.io/team/checkout/pull/901",
      paseo: fakePaseo as never,
    });
    const delivs = taskService.getTaskDeliverables(nativeFg.taskId!);
    expect(delivs.some((d) => d.kind === "pr" && d.ref.includes("/pull/901"))).toBe(true);

    // 5. Cross-bot delegation spawning child task
    memoryStore.createDelegation({
      delegationId: "del_1",
      callerAgentId: "ag_conductor",
      callerWorkspaceId: null,
      callerTitle: "Conductor",
      callerBotId: teamBot.id,
      callerThreadId: null,
      callerTaskId: null,
      depth: 0,
      delegationChain: [teamBot.id],
      botId: secBot.id,
      botName: secBot.name,
      botThreadId: "thr_sec_1",
      botAgentId: "ag_sec",
      actorMemberId: "alice",
      taskSummary: "Run OWASP verification on PR #901",
      intent: "task",
      mode: "async",
      status: "running",
      verdict: null,
      resultSummary: null,
      callbackDelivered: false,
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
      completedAt: null,
    });
    const delOut = await taskService.ensureTaskForDelegation({
      delegationId: "del_1",
      targetBot: secBot,
      taskRef: {
        requestedTaskId: scDisp.taskId,
      },
      paseo: fakePaseo as never,
    });
    expect(delOut.autoCreated).toBe(true);
    expect(delOut.task.parentTaskId).toBe(scDisp.taskId);
    expect(delOut.task.ownerBotId).toBe(secBot.id);

    // 6. Handoff auto-backfill -> waiting task + workspace/handoff links
    const hoOut = await taskService.ensureTaskForHandoff({
      bot: teamBot,
      sourceThreadId: thread.threadId,
      handoff: {
        workspaceId: "ws-1",
        handoffId: "ho_1",
        targetLabel: "bob",
        summary: "Please take over deployment verification",
      },
      paseo: fakePaseo as never,
    });
    expect(hoOut.autoCreated).toBe(true);
    expect(hoOut.task.status).toBe("waiting");
    expect(hoOut.task.links.some((l) => l.kind === "workspace" && l.targetId === "ws-1")).toBe(
      true,
    );
  });

  it("evaluates debounced driftState (15s idle / 60s active bot / immediate failure) and isolates non-task records", async () => {
    const botThread = {
      threadId: "thr_drift_main",
      botId: teamBot.id,
      agentId: "ag_conductor",
      title: "Main",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-18T00:00:00.000Z",
      lastActivityAt: "2026-12-18T00:00:00.000Z",
    };
    memoryStore.upsertThread(botThread);

    const task = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      title: "Run smoke verification",
      status: "in_progress",
      sourceThreadId: botThread!.threadId,
    });
    await taskService.linkTaskForMember({
      actorMemberId: "alice",
      taskId: task.task.taskId,
      kind: "agent",
      targetId: "ag_worker_1",
      relation: "executes",
    });

    const t0 = Date.parse("2026-12-18T12:00:00.000Z");
    let workerStatus = "running";
    let workerError = false;
    let botStatus = "idle";

    const mockPaseo = {
      agents: {
        list: async () => ({
          entries: [
            { id: "ag_worker_1", status: workerStatus, lastError: workerError ? "oom" : null },
            { id: "ag_conductor", status: botStatus },
          ],
          pageInfo: { hasMore: false },
        }),
      },
    };

    // Active link still running -> none
    const activeRes = await taskService.listTasksForMember({
      actorMemberId: "alice",
      botId: teamBot.id,
      paseo: mockPaseo as never,
      nowMs: t0,
    });
    expect(activeRes.tasks[0]?.driftState).toBe("none");

    // Clean completion while bot thread is idle: grace window = 15s
    workerStatus = "idle";
    await taskService.handleLinkedAgentTurnAfter({
      agentId: "ag_worker_1",
      outcomeKind: "completed",
      paseo: mockPaseo as never,
      nowIso: new Date(t0).toISOString(),
    });

    const settlingIdle = await taskService.listTasksForMember({
      actorMemberId: "alice",
      botId: teamBot.id,
      paseo: mockPaseo as never,
      nowMs: t0 + 5_000,
    });
    expect(settlingIdle.tasks[0]?.driftState).toBe("settling");

    const driftIdle = await taskService.listTasksForMember({
      actorMemberId: "alice",
      botId: teamBot.id,
      paseo: mockPaseo as never,
      nowMs: t0 + 16_000,
    });
    expect(driftIdle.tasks[0]?.driftState).toBe("pending_confirm");
    expect(driftIdle.tasks[0]?.driftReason).toBe("execution_finished_unconfirmed");
    expect(driftIdle.counts.driftAlert).toBe(0);
    expect(driftIdle.counts.pendingConfirm).toBe(1);

    // When bot thread is actively running -> grace window expands to 60s
    botStatus = "running";
    const settlingRunning = await taskService.listTasksForMember({
      actorMemberId: "alice",
      botId: teamBot.id,
      paseo: mockPaseo as never,
      nowMs: t0 + 30_000,
    });
    expect(settlingRunning.tasks[0]?.driftState).toBe("settling");

    const driftRunning = await taskService.listTasksForMember({
      actorMemberId: "alice",
      botId: teamBot.id,
      paseo: mockPaseo as never,
      nowMs: t0 + 61_000,
    });
    expect(driftRunning.tasks[0]?.driftState).toBe("pending_confirm");
    expect(driftRunning.tasks[0]?.driftReason).toBe("execution_finished_unconfirmed");

    // Failure while bot thread idle -> immediate needs_review even at +1s
    botStatus = "idle";
    workerError = true;
    const tFail = t0 + 64_000;
    await taskService.handleLinkedAgentTurnAfter({
      agentId: "ag_worker_1",
      outcomeKind: "failed",
      paseo: mockPaseo as never,
      nowIso: new Date(tFail).toISOString(),
    });
    const immediateFail = await taskService.listTasksForMember({
      actorMemberId: "alice",
      botId: teamBot.id,
      paseo: mockPaseo as never,
      nowMs: tFail + 1_000,
    });
    expect(immediateFail.tasks[0]?.driftState).toBe("needs_review");
    expect(immediateFail.tasks[0]?.driftReason).toBe("execution_failed_or_closed");

    // Concept boundaries: only created task appears (never raw threads or schedules)
    expect(immediateFail.tasks).toHaveLength(1);
  });

  it("caps [Active Bot Tasks] prompt block at 12 items and 2048 UTF-8 bytes without reloading idle sessions, and dispatches tasks cleanly", async () => {
    const reloadSpy = vi.fn();
    const sentMessages: Array<{ botId: string; threadId?: string | null; message: string }> = [];
    taskService.setDispatchSender(async (params) => {
      sentMessages.push({
        botId: params.botId,
        threadId: params.threadId,
        message: params.message,
      });
      return {
        ok: true,
        threadId: params.threadId ?? "thr_new_1",
        agentId: "ag_conductor",
      };
    });

    const mockPaseo = {
      agents: {
        ref: () => ({
          reload: reloadSpy,
          current: () => ({ status: "idle" }),
          timeline: { append: async () => {} },
        }),
      },
    };

    const depTask = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      title: "前置基线测试任务",
      priority: "urgent",
      paseo: mockPaseo as never,
    });
    expect(reloadSpy).not.toHaveBeenCalled();

    // Create 18 CJK tasks with long titles to exercise 12-item & 2048-byte UTF-8 truncation
    for (let i = 0; i < 18; i += 1) {
      await taskService.createTaskForMember({
        actorMemberId: "alice",
        ownerBotId: teamBot.id,
        title: `中文多字节性能压测与端到端校验任务_${i}_${"稳定性校验".repeat(12)}`,
        blockedReason: "等待网关恢复".repeat(6),
        dependsOn: i === 0 ? [depTask.task.taskId] : [],
        paseo: mockPaseo as never,
      });
    }

    const block = await taskService.buildActiveTasksPromptBlock(teamBot.id, null);
    expect(block).not.toBeNull();
    expect(Buffer.byteLength(block!, "utf8")).toBeLessThanOrEqual(BOT_TASK_PROMPT_MAX_BYTES);
    // Count task bullet lines starting with "- ["
    const itemLines = block!.split("\n").filter((l) => l.startsWith("- ["));
    expect(itemLines.length).toBeLessThanOrEqual(BOT_TASK_PROMPT_MAX_ITEMS);
    // Ensure valid UTF-8 (no replacement U+FFFD from broken multi-byte truncation)
    expect(block!).not.toContain("\uFFFD");

    // dispatchTaskToBot blocks on unmet dependencies unless ignoreDependencies=true
    const listed = await taskService.listTasksForMember({
      actorMemberId: "alice",
      botId: teamBot.id,
      limit: 50,
    });
    const taskWithDep = listed.tasks.find((t: BotTaskRecord) => t.unmetDependencies.length > 0)!;
    await expect(
      taskService.dispatchTaskToBot({
        actorMemberId: "alice",
        taskId: taskWithDep.taskId,
        ignoreDependencies: false,
      }),
    ).rejects.toThrow(/unmet dependencies/i);

    const dispatched = await taskService.dispatchTaskToBot({
      actorMemberId: "alice",
      taskId: taskWithDep.taskId,
      ignoreDependencies: true,
      paseo: mockPaseo as never,
    });
    expect(dispatched.ok).toBe(true);
    expect(dispatched.task.status).toBe("in_progress");
    expect(dispatched.task.blockedReason).toBeNull();
    expect(sentMessages[0]?.message).toContain(taskWithDep.taskId);
  });

  it("enforces cross-task visibility, unmetDependencies redaction, forged RPC hardening, transactional dispatch, and depth limits (HIGH #1, #2, #5)", async () => {
    const bobPrivate = makeBot({
      id: "bob-priv",
      name: "Bob Private",
      scope: "personal",
      ownerMemberId: "bob",
      teamSlug: undefined,
    });
    botStore.upsertBot(bobPrivate);

    // Non-team personal bot owned by bob creates a private task with secret title
    const bobSecretTask = await taskService.createTaskForMember({
      actorMemberId: "bob",
      ownerBotId: bobPrivate.id,
      title: "SECRET_ACME_KEYS_ROTATION",
      status: "in_progress",
    });

    // HIGH #1: Alice cannot pass bob's invisible task as parentTaskId or dependsOn (member or bot tool)
    await expect(
      taskService.createTaskForMember({
        actorMemberId: "alice",
        ownerBotId: teamBot.id,
        title: "Attempt private parent",
        parentTaskId: bobSecretTask.task.taskId,
      }),
    ).rejects.toThrow(/Permission denied/i);

    await expect(
      taskService.createTaskForMember({
        actorMemberId: "alice",
        ownerBotId: teamBot.id,
        title: "Attempt private dep",
        dependsOn: [bobSecretTask.task.taskId],
      }),
    ).rejects.toThrow(/Permission denied/i);

    const teamCreated = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      title: "Normal team task",
    });
    await expect(
      taskService.updateTaskForMember({
        actorMemberId: "alice",
        taskId: teamCreated.task.taskId,
        dependsOn: [bobSecretTask.task.taskId],
      }),
    ).rejects.toThrow(/Permission denied/i);

    await expect(
      taskService.createTaskForBotTool({
        callerBot: teamBot,
        title: "Bot attempt private dep",
        dependsOn: [bobSecretTask.task.taskId],
      }),
    ).rejects.toThrow(/Permission denied/i);

    await expect(
      taskService.updateTaskForBotTool({
        callerBot: teamBot,
        taskId: teamCreated.task.taskId,
        parentTaskId: bobSecretTask.task.taskId,
      }),
    ).rejects.toThrow(/Permission denied/i);

    // Legacy invisible dependency already in SQLite is stripped from unmetDependencies on read
    memoryStore.updateTask(teamCreated.task.taskId, {
      dependsOn: [bobSecretTask.task.taskId],
    });
    const listRes = await taskService.listTasksForMember({
      actorMemberId: "alice",
      botId: teamBot.id,
      limit: 20,
    });
    const hydratedAliceTask = listRes.tasks.find((t) => t.taskId === teamCreated.task.taskId)!;
    expect(hydratedAliceTask.unmetDependencies).toEqual([]);

    const detailAlice = await taskService.getTaskForMember({
      actorMemberId: "alice",
      taskId: teamCreated.task.taskId,
    });
    expect(detailAlice.detail?.task.unmetDependencies).toEqual([]);

    const botListRes = await taskService.listTasksForBotTool({ bot: teamBot, scope: "mine" });
    expect(botListRes.find((t) => t.taskId === teamCreated.task.taskId)?.unmetDependencies).toEqual(
      [],
    );

    const botDetailRes = await taskService.getTaskForBotTool({
      bot: teamBot,
      taskId: teamCreated.task.taskId,
    });
    expect(botDetailRes.task.unmetDependencies).toEqual([]);

    // HIGH #2: handleNativeCreateAgentAfter rejects forged explicitTaskId when ownerBot is null & workspace unverified
    const forgedHookRes = await taskService.handleNativeCreateAgentAfter({
      id: "ag_unmanaged_hijack",
      title: "Untrusted agent",
      workspaceId: "ws_unknown",
      metadata: { [TEAM_COLLAB_TASK_ID_META_KEY]: bobSecretTask.task.taskId },
    });
    expect(forgedHookRes.captured).toBe(false);
    expect(taskService.hasLinkedTaskForAgent("ag_unmanaged_hijack")).toBe(false);

    // Member without write access to bobPrivate also rejected on workspace owner check
    const unauthorizedWsHook = await taskService.handleNativeCreateAgentAfter({
      id: "ag_alice_cant_write_bob",
      title: "Alice subagent",
      workspaceId: "ws_alice",
      metadata: {
        [TEAM_COLLAB_TASK_ID_META_KEY]: bobSecretTask.task.taskId,
        [TEAM_COLLAB_OWNER_META_KEY]: {
          id: "alice",
          name: "Alice",
          email: "alice@acme.example",
          kind: "member",
          assignedAt: "2026-12-18T00:00:00Z",
        },
      },
    });
    expect(unauthorizedWsHook.captured).toBe(false);

    // Verified workspace owner with write permission to teamBot succeeds when ownerBot is null
    const authorizedWsHook = await taskService.handleNativeCreateAgentAfter(
      {
        id: "ag_alice_can_write_team",
        title: "Alice team subagent",
        workspaceId: "ws_team",
        labels: { [TEAM_COLLAB_TASK_ID_META_KEY]: teamCreated.task.taskId },
      },
      {
        workspaces: {
          ref: () => ({
            current: () => ({
              metadata: {
                [TEAM_COLLAB_OWNER_META_KEY]: {
                  id: "alice",
                  name: "Alice",
                  email: "alice@acme.example",
                  kind: "member",
                  assignedAt: "2026-12-18T00:00:00Z",
                },
              },
            }),
          }),
        },
      } as never,
    );
    expect(authorizedWsHook.captured).toBe(true);
    expect(authorizedWsHook.taskId).toBe(teamCreated.task.taskId);

    // HIGH #2: validateDelegationTaskRefs / ensureTaskForDelegation checks mutate permission for reused task
    const otherTeamMemberTask = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: secBot.id,
      title: "SecBot owned task",
    });
    // teamBot can view secBot task (both team bots), so deriving child when target=secBot is disallowed mutation unless callerBot owns or requested it
    expect(() =>
      taskService.validateDelegationTaskRefs({
        callerBot: teamBot,
        targetBotId: secBot.id,
        requestedTaskId: otherTeamMemberTask.task.taskId,
      }),
    ).toThrow(/Permission denied/i);

    // Bob (not in team "release") cannot delegate-reuse team task even via actorMemberId
    expect(() =>
      taskService.validateDelegationTaskRefs({
        callerBot: null,
        actorMemberId: "bob",
        targetBotId: teamBot.id,
        requestedTaskId: teamCreated.task.taskId,
      }),
    ).toThrow(/Permission denied/i);

    // HIGH #5: createTaskForMember rejects/ignores spoofed requesterId/autoCreated and RPC strips them
    const rpcParsed = teamCollabBotsTaskCreateRpc.input.parse({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      title: "Spoof attempt",
      requesterKind: "system",
      requesterId: "bot:evil",
      autoCreated: true,
      autoCreateSource: "delegation",
    });
    expect("requesterId" in rpcParsed).toBe(false);
    expect("requesterKind" in rpcParsed).toBe(false);

    const safeMemberTask = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      title: "Member honest task",
      ...({
        requesterKind: "system",
        requesterId: "bot:evil",
        autoCreated: true,
        autoCreateSource: "delegation",
      } as Record<string, unknown>),
    });
    expect(safeMemberTask.task.requesterKind).toBe("member");
    expect(safeMemberTask.task.requesterId).toBe("alice");
    expect(safeMemberTask.task.autoCreated).toBe(false);
    expect(safeMemberTask.task.autoCreateSource).toBeNull();

    // HIGH #5: dispatchTaskToBot leaves DB untouched if dispatchSender fails or returns ok=false
    taskService.setDispatchSender(async () => ({
      ok: false,
      threadId: "thr_fail",
      agentId: "ag_conductor",
    }));
    const eventsBeforeFail = memoryStore.listTaskEvents(safeMemberTask.task.taskId, 20).length;
    await expect(
      taskService.dispatchTaskToBot({
        actorMemberId: "alice",
        taskId: safeMemberTask.task.taskId,
      }),
    ).rejects.toThrow(/Failed to dispatch task/i);
    expect(memoryStore.getTask(safeMemberTask.task.taskId)?.status).toBe("pending");
    expect(memoryStore.listTaskEvents(safeMemberTask.task.taskId, 20)).toHaveLength(
      eventsBeforeFail,
    );

    // HIGH #5: delegation depth guard rejects depth >= BOT_TASK_MAX_TREE_DEPTH
    let deepParentId = teamCreated.task.taskId;
    for (let depth = 2; depth <= BOT_TASK_MAX_TREE_DEPTH; depth += 1) {
      const child = await taskService.createTaskForMember({
        actorMemberId: "alice",
        ownerBotId: teamBot.id,
        title: `Depth ${depth}`,
        parentTaskId: deepParentId,
      });
      deepParentId = child.task.taskId;
    }
    expect(() =>
      taskService.validateDelegationTaskRefs({
        callerBot: teamBot,
        targetBotId: secBot.id,
        requestedTaskId: deepParentId,
      }),
    ).toThrow(/depth exceeds/i);
  });

  it("handles related requester tasks, live.lastActivityAt drift grace, max-depth hook degradation, atomic deleteBotData, and >200 in_progress pagination (MEDIUM #10, #11, LOW #12, #15)", async () => {
    // MEDIUM #10: cross-bot task created by teamBot for secBot appears in scope='related'
    const delegatedTask = await taskService.createTaskForBotTool({
      callerBot: teamBot,
      ownerBotId: secBot.id,
      title: "Cross-bot delegated security audit",
      status: "in_progress",
      priority: "urgent",
    });
    const relatedList = await taskService.listTasksForBotTool({
      bot: teamBot,
      scope: "related",
      limit: 20,
    });
    expect(relatedList.some((t) => t.taskId === delegatedTask.taskId)).toBe(true);

    // MEDIUM #11: terminalAtIso falls back to live.lastActivityAt so recent idle turn stays in settling
    const staleCreatedTask = memoryStore.createTask({
      title: "Drift fallback test",
      status: "in_progress",
      ownerBotId: teamBot.id,
      requesterKind: "member",
      requesterId: "alice",
      nowIso: "2026-12-18T10:00:00.000Z",
    });
    memoryStore.addTaskLink({
      taskId: staleCreatedTask.taskId,
      kind: "agent",
      targetId: "ag_live_fallback",
      relation: "executes",
      nowIso: "2026-12-18T10:00:00.000Z",
    });
    const liveOnlyRes = await taskService.listTasksForMember({
      actorMemberId: "alice",
      botId: teamBot.id,
      nowMs: Date.parse("2026-12-18T12:00:05.000Z"),
      paseo: {
        agents: {
          list: async () => ({
            entries: [
              {
                id: "ag_live_fallback",
                status: "idle",
                updatedAt: "2026-12-18T12:00:00.000Z",
              },
            ],
          }),
        },
      } as never,
    });
    const hydratedFallback = liveOnlyRes.tasks.find((t) => t.taskId === staleCreatedTask.taskId)!;
    // Finished only 5s ago (< 15s idle grace) -> should be "settling", not prematurely "needs_review"
    expect(hydratedFallback.driftState).toBe("settling");

    // MEDIUM #11: active deepTask is reused without creating a new task; terminal deepTask at MAX depth degrades parentTaskId to null
    let deepTask = memoryStore.createTask({
      title: "Depth 1 root",
      status: "in_progress",
      ownerBotId: teamBot.id,
      requesterKind: "bot",
      requesterId: `bot:${teamBot.id}`,
    });
    for (let d = 2; d <= BOT_TASK_MAX_TREE_DEPTH; d += 1) {
      deepTask = memoryStore.createTask({
        title: `Depth ${d}`,
        status: "in_progress",
        ownerBotId: teamBot.id,
        requesterKind: "bot",
        requesterId: `bot:${teamBot.id}`,
        parentTaskId: deepTask.taskId,
      });
    }
    memoryStore.addTaskLink({
      taskId: deepTask.taskId,
      kind: "agent",
      targetId: "ag_at_max_depth",
      relation: "executes",
    });
    const reusedActive = await taskService.handleNativeCreateAgentAfter({
      id: "ag_child_reuse_active",
      title: "Reuse active max depth child",
      parentAgentId: "ag_at_max_depth",
      background: true,
    });
    expect(reusedActive).toEqual({
      captured: true,
      taskId: deepTask.taskId,
      autoCreated: false,
    });
    expect(memoryStore.findTaskIdsByLink("agent", "ag_child_reuse_active")).toContain(
      deepTask.taskId,
    );

    memoryStore.updateTask(deepTask.taskId, { status: "done" });
    const degradedCapture = await taskService.handleNativeCreateAgentAfter({
      id: "ag_child_beyond_max",
      title: "Beyond depth child",
      parentAgentId: "ag_at_max_depth",
      background: true,
    });
    expect(degradedCapture.captured).toBe(true);
    expect(degradedCapture.autoCreated).toBe(true);
    expect(degradedCapture.taskId).not.toBe(deepTask.taskId);
    expect(memoryStore.getTask(degradedCapture.taskId!)?.parentTaskId).toBeNull();

    // LOW #15: >200 in_progress tasks paginate cleanly when computing drift counts and onlyDriftAlert
    const batchBot = makeBot({
      id: "batch-bot",
      name: "Batch Bot",
      scope: "team",
      ownerMemberId: "alice",
      teamSlug: "release",
    });
    botStore.upsertBot(batchBot);
    let expectedDriftCount = 0;
    for (let i = 0; i < 205; i += 1) {
      const row = memoryStore.createTask({
        title: `Bulk task ${String(i).padStart(3, "0")}`,
        status: "in_progress",
        ownerBotId: batchBot.id,
        requesterKind: "member",
        requesterId: "alice",
        nowIso: "2026-12-18T09:00:00.000Z",
      });
      if (i >= 202) {
        expectedDriftCount += 1;
        memoryStore.addTaskLink({
          taskId: row.taskId,
          kind: "agent",
          targetId: `ag_bulk_closed_${i}`,
          relation: "executes",
          nowIso: "2026-12-18T09:00:00.000Z",
        });
      }
    }
    const countsMap = await taskService.getBotTaskSummaryCountsMap(
      [batchBot.id],
      { agents: { list: async () => ({ entries: [] }) } } as never,
      Date.parse("2026-12-18T12:00:00.000Z"),
    );
    expect(countsMap.get(batchBot.id)?.activeTaskCount).toBe(205);
    expect(countsMap.get(batchBot.id)?.driftAlertTaskCount).toBe(0);
    expect(countsMap.get(batchBot.id)?.pendingConfirmTaskCount).toBe(expectedDriftCount);

    const driftOnlyList = await taskService.listTasksForMember({
      actorMemberId: "alice",
      botId: batchBot.id,
      onlyDriftAlert: true,
      limit: 50,
      paseo: { agents: { list: async () => ({ entries: [] }) } } as never,
      nowMs: Date.parse("2026-12-18T12:00:00.000Z"),
    });
    expect(driftOnlyList.counts.driftAlert).toBe(0);
    expect(driftOnlyList.counts.pendingConfirm).toBe(expectedDriftCount);
    expect(driftOnlyList.tasks).toHaveLength(0);

    const reviewList = await taskService.listTasksForMember({
      actorMemberId: "alice",
      botId: batchBot.id,
      driftStates: ["needs_review", "pending_confirm"],
      includeWaitingPermission: true,
      limit: 50,
      paseo: { agents: { list: async () => ({ entries: [] }) } } as never,
      nowMs: Date.parse("2026-12-18T12:00:00.000Z"),
    });
    expect(reviewList.tasks).toHaveLength(expectedDriftCount);

    // LOW #12: deleteBotData atomically soft-cancels open tasks and clears bot tables
    memoryStore.deleteBotData(batchBot.id);
    const remainingOpen = memoryStore.listTasks({
      ownerBotIds: [batchBot.id],
      includeClosed: false,
    }).rows;
    expect(remainingOpen).toHaveLength(0);
    const cancelledRows = memoryStore.listTasks({
      ownerBotIds: [batchBot.id],
      statuses: ["cancelled"],
      includeClosed: true,
      limit: 205,
    });
    expect(cancelledRows.totalCount).toBe(205);
  });

  it("enforces H1 fail-closed visibility for deleted bots and H2 legacy link resolution in buildWorkspaceBotBriefs", async () => {
    const db = new DatabaseSync(path.join(botStore.botsRootDir, "bots.sqlite"));
    try {
      // Create tasks for: deleted team bot (tombstone), deleted personal bot (tombstone),
      // legacy deleted bot (no tombstone, metadata team scope), legacy deleted bot (no tombstone, no scope, requester alice),
      // and legacy task link rows (workspace_id = NULL).
      const teamDelBot = makeBot({
        id: "team-del",
        name: "Old Release Bot",
        shortName: "OldRel",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "release",
      });
      const personalDelBot = makeBot({
        id: "pers-del",
        name: "Alice Old Helper",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: null,
      });

      const tTeamDel = memoryStore.createTask({
        title: "Team deleted task",
        status: "in_progress",
        ownerBotId: teamDelBot.id,
        requesterKind: "member",
        requesterId: "alice",
        nowIso: "2026-12-10T08:00:00.000Z",
      });
      memoryStore.addTaskLink({
        taskId: tTeamDel.taskId,
        kind: "workspace",
        targetId: "ws_tomb_team",
        workspaceId: "ws_tomb_team",
        nowIso: "2026-12-10T08:00:00.000Z",
      });
      memoryStore.deleteBotData(teamDelBot.id, teamDelBot);

      const tPersDel = memoryStore.createTask({
        title: "Personal deleted task",
        status: "in_progress",
        ownerBotId: personalDelBot.id,
        requesterKind: "member",
        requesterId: "alice",
        nowIso: "2026-12-10T08:05:00.000Z",
      });
      memoryStore.addTaskLink({
        taskId: tPersDel.taskId,
        kind: "workspace",
        targetId: "ws_tomb_pers",
        workspaceId: "ws_tomb_pers",
        nowIso: "2026-12-10T08:05:00.000Z",
      });
      memoryStore.deleteBotData(personalDelBot.id, personalDelBot);

      // No tombstone, ws.metadata team scope
      const tMetaTeam = memoryStore.createTask({
        title: "Meta scoped deleted task",
        status: "done",
        ownerBotId: "meta-team-del",
        requesterKind: "member",
        requesterId: "alice",
        nowIso: "2026-12-10T09:00:00.000Z",
      });
      // H2: legacy kind='workspace' link with workspace_id = NULL
      db.prepare(
        `INSERT INTO bot_task_links (link_id, task_id, kind, target_id, workspace_id, relation, created_at)
         VALUES (?, ?, 'workspace', ?, NULL, 'observes', ?)`,
      ).run("tlk_legacy_ws_1", tMetaTeam.taskId, "ws_legacy_meta", "2026-12-10T09:00:00.000Z");

      // No tombstone, no ws.metadata scope -> requester-only fail-closed
      const tNoScope = memoryStore.createTask({
        title: "Unknown scope deleted task",
        status: "cancelled",
        ownerBotId: "orphan-del",
        requesterKind: "member",
        requesterId: "alice",
        nowIso: "2026-12-10T10:00:00.000Z",
      });
      // H2: legacy kind='agent' link with workspace_id = NULL (resolved via liveMap)
      db.prepare(
        `INSERT INTO bot_task_links (link_id, task_id, kind, target_id, workspace_id, relation, created_at)
         VALUES (?, ?, 'agent', ?, NULL, 'executes', ?)`,
      ).run("tlk_legacy_ag_1", tNoScope.taskId, "ag_legacy_live", "2026-12-10T10:00:00.000Z");

      // Live personal bot task (should be hidden from carol/bob)
      const tLivePers = memoryStore.createTask({
        title: "Alice live private task",
        status: "in_progress",
        ownerBotId: personalAliceBot.id,
        requesterKind: "member",
        requesterId: "alice",
        nowIso: "2026-12-10T11:00:00.000Z",
      });
      memoryStore.addTaskLink({
        taskId: tLivePers.taskId,
        kind: "agent",
        targetId: "ag_running_live",
        workspaceId: "ws_live_mixed",
        nowIso: "2026-12-10T11:00:00.000Z",
      });
      // Live team bot task on same workspace (with archived agent -> hasActiveAgent must be false)
      const tLiveTeam = memoryStore.createTask({
        title: "Team done task",
        status: "done",
        ownerBotId: teamBot.id,
        requesterKind: "member",
        requesterId: "carol",
        nowIso: "2026-12-10T11:05:00.000Z",
      });
      memoryStore.addTaskLink({
        taskId: tLiveTeam.taskId,
        kind: "agent",
        targetId: "ag_archived_live",
        workspaceId: "ws_live_mixed",
        nowIso: "2026-12-10T11:05:00.000Z",
      });

      // Live team bot legacy kind='agent' link with workspace_id = NULL (verifies H2 liveMap resolution)
      const tLiveAgentLegacy = memoryStore.createTask({
        title: "Legacy agent link on live team bot",
        status: "done",
        ownerBotId: teamBot.id,
        requesterKind: "member",
        requesterId: "alice",
        nowIso: "2026-12-10T10:02:00.000Z",
      });
      db.prepare(
        `INSERT INTO bot_task_links (link_id, task_id, kind, target_id, workspace_id, relation, created_at)
         VALUES (?, ?, 'agent', ?, NULL, 'executes', ?)`,
      ).run(
        "tlk_legacy_ag_2",
        tLiveAgentLegacy.taskId,
        "ag_legacy_team",
        "2026-12-10T10:02:00.000Z",
      );

      const workspacesById = new Map<string, { metadata?: unknown }>([
        [
          "ws_legacy_meta",
          {
            metadata: {
              [TEAM_COLLAB_DISPATCHED_BOT_META_KEY]: {
                botId: "meta-team-del",
                botName: "Legacy Team Bot",
                botScope: "team",
                ownerMemberId: "alice",
                teamSlug: "release",
                dispatchedAt: "2026-12-10T09:00:00.000Z",
                source: "dispatch",
              },
            },
          },
        ],
        [
          "ws_meta_only_team_tomb",
          {
            metadata: {
              [TEAM_COLLAB_DISPATCHED_BOT_META_KEY]: {
                botId: "team-del",
                botName: "Old Release Bot",
                botScope: "team",
                ownerMemberId: "alice",
                teamSlug: "release",
                dispatchedAt: "2026-12-10T07:00:00.000Z",
                source: "create_workspace",
              },
            },
          },
        ],
        [
          "ws_meta_only_pers_tomb",
          {
            metadata: {
              [TEAM_COLLAB_DISPATCHED_BOT_META_KEY]: {
                botId: "pers-del",
                botName: "Alice Old Helper",
                botScope: "personal",
                ownerMemberId: "alice",
                dispatchedAt: "2026-12-10T07:05:00.000Z",
                source: "create_workspace",
              },
            },
          },
        ],
        [
          "ws_meta_only_no_tomb",
          {
            metadata: {
              [TEAM_COLLAB_DISPATCHED_BOT_META_KEY]: {
                botId: "no-tomb-del",
                botName: "Stale Metadata Bot",
                botScope: "team",
                ownerMemberId: "alice",
                teamSlug: "release",
                dispatchedAt: "2026-12-10T07:10:00.000Z",
                source: "create_workspace",
              },
            },
          },
        ],
      ]);

      const mockPaseo = {
        agents: {
          list: async () => ({
            entries: [
              {
                id: "ag_legacy_live",
                workspaceId: "ws_legacy_agent",
                status: "idle",
                lastActivityAt: "2026-12-10T10:05:00.000Z",
              },
              {
                id: "ag_legacy_team",
                workspaceId: "ws_legacy_team_agent",
                status: "idle",
                lastActivityAt: "2026-12-10T10:06:00.000Z",
              },
              {
                id: "ag_running_live",
                workspaceId: "ws_live_mixed",
                status: "running",
                lastActivityAt: "2026-12-10T11:10:00.000Z",
              },
              {
                id: "ag_archived_live",
                workspaceId: "ws_live_mixed",
                status: "running",
                archivedAt: "2026-12-10T11:09:00.000Z",
                lastActivityAt: "2026-12-10T11:08:00.000Z",
              },
            ],
          }),
        },
      } as never;

      // Alice sees all of hers + release team bots
      const aliceBriefs = await taskService.buildWorkspaceBotBriefs({
        workspacesById,
        actorMemberId: "alice",
        paseo: mockPaseo,
        nowMs: Date.parse("2026-12-10T12:00:00.000Z"),
      });
      const aliceByWs = new Map(
        aliceBriefs.workspaceBots.map((w) => [w.workspaceId, w.participants]),
      );
      expect(aliceByWs.get("ws_tomb_team")?.map((p) => [p.botId, p.isDeleted])).toEqual([
        ["team-del", true],
      ]);
      expect(aliceByWs.get("ws_tomb_pers")?.map((p) => [p.botId, p.isDeleted])).toEqual([
        ["pers-del", true],
      ]);
      expect(aliceByWs.get("ws_legacy_meta")?.[0]).toMatchObject({
        botId: "meta-team-del",
        isDeleted: true,
        hasActiveTask: false,
      });
      // HIGH-3: pre-upgrade deleted bot without tombstone or metadata scope MUST fail closed even for requester
      expect(aliceByWs.has("ws_legacy_agent")).toBe(false);
      // HIGH-1 (3): bot_create_workspace-only deleted bots obey tombstones and fail closed without one
      expect(aliceByWs.get("ws_meta_only_team_tomb")?.map((p) => [p.botId, p.isDeleted])).toEqual([
        ["team-del", true],
      ]);
      expect(aliceByWs.get("ws_meta_only_pers_tomb")?.map((p) => [p.botId, p.isDeleted])).toEqual([
        ["pers-del", true],
      ]);
      expect(aliceByWs.has("ws_meta_only_no_tomb")).toBe(false);
      expect(aliceByWs.get("ws_legacy_team_agent")?.[0]).toMatchObject({
        botId: teamBot.id,
        isDeleted: false,
      });
      const aliceMixed = aliceByWs.get("ws_live_mixed")!;
      expect(aliceMixed.find((p) => p.botId === personalAliceBot.id)?.hasActiveAgent).toBe(true);
      expect(aliceMixed.find((p) => p.botId === teamBot.id)).toMatchObject({
        hasActiveAgent: false,
        hasActiveTask: false,
      });

      // Filtered query still resolves legacy kind='agent' row via liveMap (H2)
      const filteredLegacy = await taskService.buildWorkspaceBotBriefs({
        workspaceIds: ["ws_legacy_team_agent"],
        workspacesById,
        actorMemberId: "alice",
        paseo: mockPaseo,
        nowMs: Date.parse("2026-12-10T12:00:00.000Z"),
      });
      expect(filteredLegacy.workspaceBots.map((w) => w.workspaceId)).toEqual([
        "ws_legacy_team_agent",
      ]);

      // Carol (same release team) sees team-del and meta-team-del, NEVER pers-del / orphan-del / no-tomb-del / personalAliceBot
      const carolBriefs = await taskService.buildWorkspaceBotBriefs({
        workspacesById,
        actorMemberId: "carol",
        paseo: mockPaseo,
        nowMs: Date.parse("2026-12-10T12:00:00.000Z"),
      });
      const carolByWs = new Map(
        carolBriefs.workspaceBots.map((w) => [w.workspaceId, w.participants.map((p) => p.botId)]),
      );
      expect(carolByWs.get("ws_tomb_team")).toEqual(["team-del"]);
      expect(carolByWs.get("ws_meta_only_team_tomb")).toEqual(["team-del"]);
      expect(carolByWs.get("ws_legacy_meta")).toEqual(["meta-team-del"]);
      expect(carolByWs.has("ws_tomb_pers")).toBe(false);
      expect(carolByWs.has("ws_meta_only_pers_tomb")).toBe(false);
      expect(carolByWs.has("ws_meta_only_no_tomb")).toBe(false);
      expect(carolByWs.has("ws_legacy_agent")).toBe(false);
      expect(carolByWs.get("ws_live_mixed")).toEqual([teamBot.id]);

      // Bob (infra team) sees NONE of them (strict H1 fail-closed)
      const bobBriefs = await taskService.buildWorkspaceBotBriefs({
        workspacesById,
        actorMemberId: "bob",
        paseo: mockPaseo,
        nowMs: Date.parse("2026-12-10T12:00:00.000Z"),
      });
      expect(bobBriefs.workspaceBots).toEqual([]);
      expect(bobBriefs.botCatalog).toEqual([]);

      // Recreating bot clears tombstone
      expect(memoryStore.listBotTombstones(["team-del"]).size).toBe(1);
      memoryStore.clearBotTombstone("team-del");
      expect(memoryStore.listBotTombstones(["team-del"]).size).toBe(0);
    } finally {
      db.close();
    }
  });

  it("caps workspace bot participants at 32", async () => {
    for (let i = 0; i < 36; i += 1) {
      const bot = makeBot({
        id: `cap-bot-${String(i).padStart(2, "0")}`,
        name: `Cap Bot ${i}`,
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "release",
      });
      botStore.upsertBot(bot);
      const task = memoryStore.createTask({
        title: `Cap task ${i}`,
        status: "in_progress",
        ownerBotId: bot.id,
        requesterKind: "member",
        requesterId: "alice",
        nowIso: `2026-12-11T00:${String(i).padStart(2, "0")}:00.000Z`,
      });
      memoryStore.addTaskLink({
        taskId: task.taskId,
        kind: "workspace",
        targetId: "ws_cap_test",
        workspaceId: "ws_cap_test",
        nowIso: `2026-12-11T00:${String(i).padStart(2, "0")}:00.000Z`,
      });
    }
    const res = await taskService.buildWorkspaceBotBriefs({
      workspaceIds: ["ws_cap_test"],
      actorMemberId: "alice",
      paseo: { agents: { list: async () => ({ entries: [] }) } } as never,
    });
    expect(res.workspaceBots).toHaveLength(1);
    expect(res.workspaceBots[0]!.participants).toHaveLength(32);
  });

  it("uses SQLite indexes for UNION ALL queryWorkspaceBotActivity and chunks > 999 workspaceIds (MEDIUM-1)", () => {
    const db = new DatabaseSync(path.join(botStore.botsRootDir, "bots.sqlite"));
    try {
      const planRows = db
        .prepare(
          `EXPLAIN QUERY PLAN
           WITH matched_links(link_id) AS (
             SELECT link_id FROM bot_task_links WHERE workspace_id IN (?, ?)
             UNION ALL
             SELECT link_id FROM bot_task_links
             WHERE kind = 'workspace' AND target_id IN (?, ?) AND (workspace_id IS NULL OR TRIM(workspace_id) = '')
             UNION ALL
             SELECT link_id FROM bot_task_links
             WHERE kind = 'agent' AND (workspace_id IS NULL OR TRIM(workspace_id) = '')
           )
           SELECT l.link_id FROM (SELECT DISTINCT link_id FROM matched_links) m
           INNER JOIN bot_task_links l ON l.link_id = m.link_id`,
        )
        .all("ws_1", "ws_2", "ws_1", "ws_2") as Array<{ detail: string }>;
      const planText = planRows.map((r) => r.detail).join("\n");
      expect(planText).toContain("idx_bot_task_links_workspace");
      expect(planText).toContain("idx_bot_task_links_target");
      expect(planText).not.toMatch(/SCAN bot_task_links\b/);

      const t = memoryStore.createTask({
        title: "Large batch target task",
        status: "in_progress",
        ownerBotId: teamBot.id,
        requesterKind: "member",
        requesterId: "alice",
        nowIso: "2026-12-12T00:00:00.000Z",
      });
      memoryStore.addTaskLink({
        taskId: t.taskId,
        kind: "workspace",
        targetId: "ws_batch_1150",
        workspaceId: "ws_batch_1150",
        nowIso: "2026-12-12T00:00:00.000Z",
      });
      memoryStore.createBotDispatch({
        sourceBotId: teamBot.id,
        targetAgentId: "ag_batch_1150",
        workspaceId: "ws_batch_1150",
        action: "create",
        notifyOnComplete: false,
        promptPreview: "batch check",
      });

      const manyIds = Array.from({ length: 1200 }, (_, i) => `ws_batch_${i}`);
      const res = memoryStore.queryWorkspaceBotActivity({ workspaceIds: manyIds });
      expect(res.taskLinks.some((r) => r.resolvedWorkspaceId === "ws_batch_1150")).toBe(true);
      expect(res.dispatches.some((r) => r.workspaceId === "ws_batch_1150")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("returns spawnsChild/existingTaskId from validateDelegationTaskRefs and honors preallocatedTaskId in ensureTaskForDelegation", async () => {
    const fakePaseo = { agents: { list: async () => ({ entries: [] }) } };
    const parent = memoryStore.createTask({
      title: "Parent task owned by teamBot",
      ownerBotId: teamBot.id,
      requesterKind: "bot",
      requesterId: `bot:${teamBot.id}`,
    });

    const sameOwnerRef = taskService.validateDelegationTaskRefs({
      callerBot: teamBot,
      actorMemberId: "alice",
      targetBotId: teamBot.id,
      requestedTaskId: parent.taskId,
    });
    expect(sameOwnerRef).toEqual({ spawnsChild: false, existingTaskId: parent.taskId });

    const crossBotRef = taskService.validateDelegationTaskRefs({
      callerBot: teamBot,
      actorMemberId: "alice",
      targetBotId: secBot.id,
      requestedTaskId: parent.taskId,
    });
    expect(crossBotRef).toEqual({
      spawnsChild: true,
      existingTaskId: parent.taskId,
      nextDepth: 1,
      nextChain: ["conductor-1", "sec-bot"],
    });

    const freshPreallocated = "tsk_1122334455667788";
    memoryStore.createDelegation({
      delegationId: "del_pre_1",
      callerAgentId: "ag_conductor",
      callerWorkspaceId: null,
      callerTitle: "Conductor",
      callerBotId: teamBot.id,
      callerThreadId: null,
      callerTaskId: null,
      depth: 0,
      delegationChain: [teamBot.id],
      botId: secBot.id,
      botName: secBot.name,
      botThreadId: "thr_del_tsk_fresh",
      botAgentId: "ag_sec_fresh",
      actorMemberId: "alice",
      taskSummary: "Fresh preallocated task",
      intent: "task",
      mode: "async",
      status: "running",
      verdict: null,
      resultSummary: null,
      callbackDelivered: false,
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
      completedAt: null,
    });
    const freshOut = await taskService.ensureTaskForDelegation({
      delegationId: "del_pre_1",
      targetBot: secBot,
      taskRef: {
        preallocatedTaskId: freshPreallocated,
      },
      paseo: fakePaseo as never,
    });
    expect(freshOut.taskId).toBe(freshPreallocated);
    expect(freshOut.autoCreated).toBe(true);
    expect(memoryStore.getTask(freshPreallocated)?.ownerBotId).toBe(secBot.id);

    const childPreallocated = "tsk_8877665544332211";
    memoryStore.createDelegation({
      delegationId: "del_pre_2",
      callerAgentId: "ag_conductor",
      callerWorkspaceId: null,
      callerTitle: "Conductor",
      callerBotId: teamBot.id,
      callerThreadId: null,
      callerTaskId: null,
      depth: 0,
      delegationChain: [teamBot.id],
      botId: secBot.id,
      botName: secBot.name,
      botThreadId: "thr_del_tsk_child",
      botAgentId: "ag_sec_child",
      actorMemberId: "alice",
      taskSummary: "Child preallocated task",
      intent: "task",
      mode: "async",
      status: "running",
      verdict: null,
      resultSummary: null,
      callbackDelivered: false,
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
      completedAt: null,
    });
    const childOut = await taskService.ensureTaskForDelegation({
      delegationId: "del_pre_2",
      targetBot: secBot,
      taskRef: {
        requestedTaskId: parent.taskId,
        preallocatedTaskId: childPreallocated,
      },
      paseo: fakePaseo as never,
    });
    expect(childOut.taskId).toBe(childPreallocated);
    expect(childOut.autoCreated).toBe(true);
    expect(childOut.task.parentTaskId).toBe(parent.taskId);
    expect(childOut.task.ownerBotId).toBe(secBot.id);
  });

  it("hardens pickTaskIdFromMetaAndLabels with metadata priority, quoted label keys, and BotTaskIdSchema validation", () => {
    expect(typeof pickTaskIdFromMetaAndLabels).toBe("function");
    expect(
      pickTaskIdFromMetaAndLabels(
        { [TEAM_COLLAB_TASK_ID_META_KEY]: "  tsk_meta_1  " },
        { [TEAM_COLLAB_TASK_ID_META_KEY]: "tsk_label_1" },
      ),
    ).toBe("tsk_meta_1");

    expect(
      pickTaskIdFromMetaAndLabels({}, { [TEAM_COLLAB_TASK_ID_META_KEY]: "tsk_label_exact" }),
    ).toBe("tsk_label_exact");

    expect(
      pickTaskIdFromMetaAndLabels(
        { [TEAM_COLLAB_TASK_ID_META_KEY]: "bad id with spaces!" },
        { [TEAM_COLLAB_TASK_ID_META_KEY]: "tsk_label_fallback" },
      ),
    ).toBe("tsk_label_fallback");

    expect(
      pickTaskIdFromMetaAndLabels(null, { '"team-collab.task-id"': "tsk_quoted_double" }),
    ).toBe("tsk_quoted_double");
    expect(
      pickTaskIdFromMetaAndLabels(null, { "'team-collab.task-id'": "tsk_quoted_single" }),
    ).toBe("tsk_quoted_single");

    // Reject invalid values (spaces, path traversal, empty, >64 chars, non-string)
    expect(
      pickTaskIdFromMetaAndLabels(
        { [TEAM_COLLAB_TASK_ID_META_KEY]: "../etc/passwd" },
        { [TEAM_COLLAB_TASK_ID_META_KEY]: "has space" },
      ),
    ).toBeNull();
    expect(pickTaskIdFromMetaAndLabels(null, { [TEAM_COLLAB_TASK_ID_META_KEY]: "   " })).toBeNull();
    expect(
      pickTaskIdFromMetaAndLabels(null, { [TEAM_COLLAB_TASK_ID_META_KEY]: "t".repeat(65) }),
    ).toBeNull();
    expect(
      pickTaskIdFromMetaAndLabels(
        { [TEAM_COLLAB_TASK_ID_META_KEY]: 12345 },
        { [TEAM_COLLAB_TASK_ID_META_KEY]: ["tsk_arr"] },
      ),
    ).toBeNull();
  });

  it("falls back to agents.ref(id).current().labels in handleNativeCreateAgentAfter without weakening ACL", async () => {
    const botThread = {
      threadId: "thr_ref_fb",
      botId: teamBot.id,
      agentId: "ag_conductor",
      title: "Main",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-18T00:00:00.000Z",
      lastActivityAt: "2026-12-18T00:00:00.000Z",
    };
    memoryStore.upsertThread(botThread);

    const teamTask = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      title: "Team task bound via ref labels fallback",
      status: "pending",
    });
    const bobPrivate = makeBot({
      id: "bob-ref-priv",
      name: "Bob Private Ref",
      scope: "personal",
      ownerMemberId: "bob",
      teamSlug: null,
    });
    botStore.upsertBot(bobPrivate);
    const bobSecretTask = await taskService.createTaskForMember({
      actorMemberId: "bob",
      ownerBotId: bobPrivate.id,
      title: "Bob private secret",
      status: "pending",
    });

    const labelsByAgent = new Map<string, Record<string, unknown>>([
      ["ag_ref_ok", { '"team-collab.task-id"': teamTask.task.taskId }],
      ["ag_ref_unmanaged_denied", { [TEAM_COLLAB_TASK_ID_META_KEY]: bobSecretTask.task.taskId }],
      ["ag_ref_bot_denied", { [TEAM_COLLAB_TASK_ID_META_KEY]: bobSecretTask.task.taskId }],
    ]);
    const refPaseo = {
      agents: {
        ref: (agentId: string) => ({
          current: () => {
            if (agentId === "ag_ref_throws") {
              throw new Error("handle unavailable");
            }
            return { labels: labelsByAgent.get(agentId) };
          },
          setMetadata: async () => {},
        }),
      },
    };

    // Authorized child agent reads quoted label from ref().current().labels and binds without auto-creating
    const okRes = await taskService.handleNativeCreateAgentAfter(
      {
        id: "ag_ref_ok",
        title: "Authorized subagent",
        workspaceId: "ws-ref-ok",
        parentAgentId: "ag_conductor",
        background: true,
      },
      refPaseo as never,
    );
    expect(okRes.captured).toBe(true);
    expect(okRes.autoCreated).toBe(false);
    expect(okRes.taskId).toBe(teamTask.task.taskId);
    expect(memoryStore.getTask(teamTask.task.taskId)?.status).toBe("in_progress");

    // ACL unchanged when ownerBot === null
    const deniedUnmanaged = await taskService.handleNativeCreateAgentAfter(
      {
        id: "ag_ref_unmanaged_denied",
        title: "Unmanaged forged label",
        workspaceId: "ws-unverified",
      },
      refPaseo as never,
    );
    expect(deniedUnmanaged).toEqual({ captured: false, taskId: null, autoCreated: false });
    expect(memoryStore.findTaskIdsByLink("agent", "ag_ref_unmanaged_denied")).toEqual([]);

    // ACL unchanged when ownerBot exists but cannot mutate bobSecretTask
    const deniedCrossBot = await taskService.handleNativeCreateAgentAfter(
      {
        id: "ag_ref_bot_denied",
        title: "Cross-bot hijack",
        workspaceId: "ws-cross-bot-denied",
        parentAgentId: "ag_conductor",
      },
      refPaseo as never,
    );
    expect(deniedCrossBot.taskId).not.toBe(bobSecretTask.task.taskId);
    expect(memoryStore.findTaskIdsByLink("agent", "ag_ref_bot_denied")).not.toContain(
      bobSecretTask.task.taskId,
    );

    // ref().current() throwing degrades gracefully
    const throwsRes = await taskService.handleNativeCreateAgentAfter(
      {
        id: "ag_ref_throws",
        title: "Throwing ref child",
        workspaceId: "ws-ref-throws",
        parentAgentId: "ag_conductor",
      },
      refPaseo as never,
    );
    expect(throwsRes.captured).toBe(true);
    expect(throwsRes.autoCreated).toBe(true);
  });

  it("reuses active same-bot task in ensureTaskForDispatch (manual first, then updatedAt DESC)", async () => {
    const olderManual = memoryStore.createTask({
      title: "Manual tracked task",
      status: "waiting",
      ownerBotId: teamBot.id,
      requesterKind: "member",
      requesterId: "alice",
      autoCreated: false,
      nowIso: "2026-12-18T08:00:00.000Z",
    });
    const newerAuto = memoryStore.createTask({
      title: "Newer auto task",
      status: "in_progress",
      ownerBotId: teamBot.id,
      requesterKind: "bot",
      requesterId: `bot:${teamBot.id}`,
      autoCreated: true,
      autoCreateSource: "dispatch",
      nowIso: "2026-12-18T10:00:00.000Z",
    });
    const otherBotActive = memoryStore.createTask({
      title: "SecBot active task",
      status: "in_progress",
      ownerBotId: secBot.id,
      requesterKind: "bot",
      requesterId: `bot:${secBot.id}`,
      autoCreated: false,
      nowIso: "2026-12-18T11:00:00.000Z",
    });
    for (const t of [olderManual, newerAuto, otherBotActive]) {
      memoryStore.addTaskLink({
        taskId: t.taskId,
        kind: "agent",
        targetId: "ag_reuse_pref",
        relation: "executes",
      });
    }

    const disp1 = memoryStore.createBotDispatch({
      sourceBotId: teamBot.id,
      sourceThreadId: null,
      targetAgentId: "ag_reuse_pref",
      workspaceId: "ws-d1",
      action: "send",
      promptPreview: "Follow up on manual task",
    });
    const res1 = await taskService.ensureTaskForDispatch({
      bot: teamBot,
      dispatchId: disp1.dispatchId,
      promptPreview: "Follow up on manual task",
    });
    expect(res1.autoCreated).toBe(false);
    expect(res1.taskId).toBe(olderManual.taskId);
    expect(memoryStore.getTask(olderManual.taskId)?.status).toBe("in_progress");
    expect(memoryStore.getBotDispatch(disp1.dispatchId)?.taskId).toBe(olderManual.taskId);
    expect(
      res1.task.links.some((l) => l.kind === "dispatch" && l.targetId === disp1.dispatchId),
    ).toBe(true);

    // When only auto-created active tasks match, pick latest updatedAt DESC
    const autoOld = memoryStore.createTask({
      title: "Auto old",
      status: "pending",
      ownerBotId: teamBot.id,
      autoCreated: true,
      autoCreateSource: "dispatch",
      nowIso: "2026-12-18T08:00:00.000Z",
    });
    const autoNew = memoryStore.createTask({
      title: "Auto new",
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: true,
      autoCreateSource: "dispatch",
      nowIso: "2026-12-18T09:30:00.000Z",
    });
    memoryStore.addTaskLink({
      taskId: autoOld.taskId,
      kind: "agent",
      targetId: "ag_reuse_auto",
      relation: "executes",
    });
    memoryStore.addTaskLink({
      taskId: autoNew.taskId,
      kind: "agent",
      targetId: "ag_reuse_auto",
      relation: "executes",
    });
    const disp2 = memoryStore.createBotDispatch({
      sourceBotId: teamBot.id,
      sourceThreadId: null,
      targetAgentId: "ag_reuse_auto",
      workspaceId: "ws-d2",
      action: "send",
      promptPreview: "Second dispatch",
    });
    const res2 = await taskService.ensureTaskForDispatch({
      bot: teamBot,
      dispatchId: disp2.dispatchId,
      promptPreview: "Second dispatch",
    });
    expect(res2.autoCreated).toBe(false);
    expect(res2.taskId).toBe(autoNew.taskId);

    // Terminal or other-bot tasks are NOT reused -> auto-create new dispatch task
    const doneTask = memoryStore.createTask({
      title: "Finished task",
      status: "done",
      ownerBotId: teamBot.id,
      autoCreated: false,
    });
    const secTask = memoryStore.createTask({
      title: "Other bot task",
      status: "in_progress",
      ownerBotId: secBot.id,
      autoCreated: false,
    });
    memoryStore.addTaskLink({
      taskId: doneTask.taskId,
      kind: "agent",
      targetId: "ag_no_reuse",
      relation: "executes",
    });
    memoryStore.addTaskLink({
      taskId: secTask.taskId,
      kind: "agent",
      targetId: "ag_no_reuse",
      relation: "executes",
    });
    const disp3 = memoryStore.createBotDispatch({
      sourceBotId: teamBot.id,
      sourceThreadId: null,
      targetAgentId: "ag_no_reuse",
      workspaceId: "ws-d3",
      action: "send",
      promptPreview: "Brand new dispatch",
    });
    const res3 = await taskService.ensureTaskForDispatch({
      bot: teamBot,
      dispatchId: disp3.dispatchId,
      promptPreview: "Brand new dispatch",
    });
    expect(res3.autoCreated).toBe(true);
    expect(res3.task.autoCreateSource).toBe("dispatch");
    expect(res3.taskId).not.toBe(doneTask.taskId);
    expect(res3.taskId).not.toBe(secTask.taskId);
  });

  it("reuses unambiguous active workspace task in handleNativeCreateAgentAfter and skips bot: workspaces", async () => {
    memoryStore.upsertThread({
      threadId: "thr_ws_reuse",
      botId: teamBot.id,
      agentId: "ag_conductor",
      title: "Main",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-18T00:00:00.000Z",
      lastActivityAt: "2026-12-18T00:00:00.000Z",
    });

    // 1. 1 manual + 1 auto active task on ws-reuse-1 -> binds to the 1 manual task (pending -> in_progress)
    const ws1Manual = memoryStore.createTask({
      title: "WS1 manual",
      status: "pending",
      ownerBotId: teamBot.id,
      autoCreated: false,
    });
    const ws1Auto = memoryStore.createTask({
      title: "WS1 auto",
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: true,
      autoCreateSource: "native_create_agent_hook",
    });
    for (const t of [ws1Manual, ws1Auto]) {
      memoryStore.addTaskLink({
        taskId: t.taskId,
        kind: "workspace",
        targetId: "ws-reuse-1",
        relation: "observes",
      });
    }
    const r1 = await taskService.handleNativeCreateAgentAfter({
      id: "ag_ws1_child",
      workspaceId: "ws-reuse-1",
      parentAgentId: "ag_conductor",
      background: false,
    });
    expect(r1).toEqual({ captured: true, taskId: ws1Manual.taskId, autoCreated: false });
    expect(memoryStore.getTask(ws1Manual.taskId)?.status).toBe("in_progress");

    // 2. 0 manual + 1 auto active task on ws-reuse-2 -> binds to that 1 auto task
    const ws2Auto = memoryStore.createTask({
      title: "WS2 sole auto",
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: true,
      autoCreateSource: "dispatch",
    });
    memoryStore.addTaskLink({
      taskId: ws2Auto.taskId,
      kind: "workspace",
      targetId: "ws-reuse-2",
      relation: "observes",
    });
    const r2 = await taskService.handleNativeCreateAgentAfter({
      id: "ag_ws2_child",
      workspaceId: "ws-reuse-2",
      parentAgentId: "ag_conductor",
      background: true,
    });
    expect(r2).toEqual({ captured: true, taskId: ws2Auto.taskId, autoCreated: false });

    // 3. 2 manual active tasks on ws-ambig-manual -> ambiguous -> auto-creates
    for (const title of ["M1", "M2"]) {
      const m = memoryStore.createTask({
        title,
        status: "in_progress",
        ownerBotId: teamBot.id,
        autoCreated: false,
      });
      memoryStore.addTaskLink({
        taskId: m.taskId,
        kind: "workspace",
        targetId: "ws-ambig-manual",
        relation: "observes",
      });
    }
    const r3 = await taskService.handleNativeCreateAgentAfter({
      id: "ag_ws_ambig_m",
      workspaceId: "ws-ambig-manual",
      parentAgentId: "ag_conductor",
      background: true,
    });
    expect(r3.captured).toBe(true);
    expect(r3.autoCreated).toBe(true);

    // 4. 0 manual + 2 auto active tasks on ws-ambig-auto -> ambiguous -> auto-creates
    for (const title of ["A1", "A2"]) {
      const a = memoryStore.createTask({
        title,
        status: "in_progress",
        ownerBotId: teamBot.id,
        autoCreated: true,
        autoCreateSource: "dispatch",
      });
      memoryStore.addTaskLink({
        taskId: a.taskId,
        kind: "workspace",
        targetId: "ws-ambig-auto",
        relation: "observes",
      });
    }
    const r4 = await taskService.handleNativeCreateAgentAfter({
      id: "ag_ws_ambig_a",
      workspaceId: "ws-ambig-auto",
      parentAgentId: "ag_conductor",
      background: true,
    });
    expect(r4.captured).toBe(true);
    expect(r4.autoCreated).toBe(true);

    // 5. bot: workspace never reuses workspace task
    const botWsTask = memoryStore.createTask({
      title: "Bot workspace task",
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: false,
    });
    memoryStore.addTaskLink({
      taskId: botWsTask.taskId,
      kind: "workspace",
      targetId: `bot:${teamBot.id}`,
      relation: "observes",
    });
    const r5 = await taskService.handleNativeCreateAgentAfter({
      id: "ag_ws_bot_prefix",
      workspaceId: `bot:${teamBot.id}`,
      parentAgentId: "ag_conductor",
      background: true,
    });
    expect(r5.autoCreated).toBe(true);
    expect(r5.taskId).not.toBe(botWsTask.taskId);

    // 6. Only terminal or other-bot tasks -> auto-creates
    const wsDone = memoryStore.createTask({
      title: "Done ws task",
      status: "done",
      ownerBotId: teamBot.id,
      autoCreated: false,
    });
    const wsOther = memoryStore.createTask({
      title: "Other bot ws task",
      status: "in_progress",
      ownerBotId: secBot.id,
      autoCreated: false,
    });
    for (const t of [wsDone, wsOther]) {
      memoryStore.addTaskLink({
        taskId: t.taskId,
        kind: "workspace",
        targetId: "ws-only-done-or-other",
        relation: "observes",
      });
    }
    const r6 = await taskService.handleNativeCreateAgentAfter({
      id: "ag_ws_none_usable",
      workspaceId: "ws-only-done-or-other",
      parentAgentId: "ag_conductor",
      background: true,
    });
    expect(r6.autoCreated).toBe(true);
    expect(r6.taskId).not.toBe(wsDone.taskId);
    expect(r6.taskId).not.toBe(wsOther.taskId);
  });

  it("treats closed and archived child agents as terminal non-failure statuses for drift evaluation", async () => {
    expect(isBotTaskLinkFailureRuntimeStatus("failed")).toBe(true);
    expect(isBotTaskLinkFailureRuntimeStatus("aborted")).toBe(true);
    expect(isBotTaskLinkFailureRuntimeStatus("canceled")).toBe(true);
    expect(isBotTaskLinkFailureRuntimeStatus("closed")).toBe(false);
    expect(isBotTaskLinkFailureRuntimeStatus("archived")).toBe(false);
    expect(isBotTaskLinkFailureRuntimeStatus("idle")).toBe(false);
    expect(isBotTaskLinkFailureRuntimeStatus("completed")).toBe(false);
    expect(isBotTaskLinkTerminalRuntimeStatus("closed")).toBe(true);
    expect(isBotTaskLinkTerminalRuntimeStatus("archived")).toBe(true);

    const t0 = Date.parse("2026-12-18T12:00:00.000Z");
    const closedTask = memoryStore.createTask({
      title: "Closed child check",
      status: "in_progress",
      ownerBotId: teamBot.id,
      nowIso: new Date(t0).toISOString(),
    });
    memoryStore.addTaskLink({
      taskId: closedTask.taskId,
      kind: "agent",
      targetId: "ag_closed_ok",
      relation: "executes",
      nowIso: new Date(t0).toISOString(),
    });
    const archivedTask = memoryStore.createTask({
      title: "Archived child check",
      status: "in_progress",
      ownerBotId: teamBot.id,
      nowIso: new Date(t0).toISOString(),
    });
    memoryStore.addTaskLink({
      taskId: archivedTask.taskId,
      kind: "agent",
      targetId: "ag_archived_ok",
      relation: "executes",
      nowIso: new Date(t0).toISOString(),
    });

    const mockPaseo = {
      agents: {
        list: async () => ({
          entries: [
            { id: "ag_closed_ok", status: "closed", updatedAt: new Date(t0).toISOString() },
            {
              id: "ag_archived_ok",
              status: "idle",
              archivedAt: new Date(t0).toISOString(),
              updatedAt: new Date(t0).toISOString(),
            },
          ],
        }),
      },
    };

    const settling = await taskService.listTasksForMember({
      actorMemberId: "alice",
      botId: teamBot.id,
      paseo: mockPaseo as never,
      nowMs: t0 + 5_000,
    });
    for (const id of [closedTask.taskId, archivedTask.taskId]) {
      const row = settling.tasks.find((t) => t.taskId === id)!;
      expect(row.executionSummary.terminalCount).toBe(1);
      expect(row.executionSummary.failedCount).toBe(0);
      expect(row.driftState).toBe("settling");
    }

    const afterGrace = await taskService.listTasksForMember({
      actorMemberId: "alice",
      botId: teamBot.id,
      paseo: mockPaseo as never,
      nowMs: t0 + 16_000,
    });
    for (const id of [closedTask.taskId, archivedTask.taskId]) {
      const row = afterGrace.tasks.find((t) => t.taskId === id)!;
      expect(row.driftState).toBe("pending_confirm");
      expect(row.driftReason).toBe("execution_finished_unconfirmed");
    }
  });

  it("cascades parent terminal transitions only to idle same-bot autoCreated descendants", async () => {
    const events: Array<{ taskId: string | null; eventKind: string }> = [];
    const ac = new AbortController();
    taskService.addSubscriber((ev) => {
      events.push({ taskId: ev.taskId, eventKind: ev.eventKind });
    }, ac.signal);

    // Tree 1 (updateTaskForMember -> done)
    const parent1 = memoryStore.createTask({
      title: "Parent 1",
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: false,
    });
    const autoIdleChild1 = memoryStore.createTask({
      title: "Auto idle child",
      parentTaskId: parent1.taskId,
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: true,
      autoCreateSource: "native_create_agent_hook",
    });
    const autoIdleGrandchild1 = memoryStore.createTask({
      title: "Auto idle grandchild",
      parentTaskId: autoIdleChild1.taskId,
      status: "pending",
      ownerBotId: teamBot.id,
      autoCreated: true,
      autoCreateSource: "native_create_agent_hook",
    });
    const manualChild1 = memoryStore.createTask({
      title: "Manual child",
      parentTaskId: parent1.taskId,
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: false,
    });
    const otherBotChild1 = memoryStore.createTask({
      title: "Other bot auto child",
      parentTaskId: parent1.taskId,
      status: "in_progress",
      ownerBotId: secBot.id,
      autoCreated: true,
      autoCreateSource: "delegation",
    });
    const autoRunningChild1 = memoryStore.createTask({
      title: "Auto running child",
      parentTaskId: parent1.taskId,
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: true,
      autoCreateSource: "dispatch",
    });
    memoryStore.addTaskLink({
      taskId: autoRunningChild1.taskId,
      kind: "agent",
      targetId: "ag_still_running",
      relation: "executes",
    });
    const alreadyCancelledChild1 = memoryStore.createTask({
      title: "Already cancelled child",
      parentTaskId: parent1.taskId,
      status: "cancelled",
      ownerBotId: teamBot.id,
      autoCreated: true,
      autoCreateSource: "dispatch",
    });

    const mockPaseo = {
      agents: {
        list: async () => ({
          entries: [{ id: "ag_still_running", status: "running" }],
        }),
      },
    };

    // pending -> in_progress must NOT cascade
    await taskService.updateTaskForMember({
      actorMemberId: "alice",
      taskId: parent1.taskId,
      status: "waiting",
      paseo: mockPaseo as never,
    });
    expect(memoryStore.getTask(autoIdleChild1.taskId)?.status).toBe("in_progress");

    events.length = 0;
    await taskService.updateTaskForMember({
      actorMemberId: "alice",
      taskId: parent1.taskId,
      status: "done",
      paseo: mockPaseo as never,
    });
    expect(memoryStore.getTask(autoIdleChild1.taskId)?.status).toBe("done");
    expect(memoryStore.getTask(autoIdleGrandchild1.taskId)?.status).toBe("done");
    expect(memoryStore.getTask(manualChild1.taskId)?.status).toBe("in_progress");
    expect(memoryStore.getTask(otherBotChild1.taskId)?.status).toBe("in_progress");
    expect(memoryStore.getTask(autoRunningChild1.taskId)?.status).toBe("in_progress");
    expect(memoryStore.getTask(alreadyCancelledChild1.taskId)?.status).toBe("cancelled");

    expect(
      memoryStore
        .listTaskEvents(autoIdleChild1.taskId, 10)
        .some((e) => e.summary === `Cascaded done from parent task ${parent1.taskId}`),
    ).toBe(true);
    expect(
      memoryStore
        .listTaskEvents(autoIdleGrandchild1.taskId, 10)
        .some((e) => e.summary === `Cascaded done from parent task ${parent1.taskId}`),
    ).toBe(true);
    expect(
      events.some((e) => e.taskId === autoIdleChild1.taskId && e.eventKind === "status_changed"),
    ).toBe(true);
    expect(
      events.some(
        (e) => e.taskId === autoIdleGrandchild1.taskId && e.eventKind === "status_changed",
      ),
    ).toBe(true);

    // terminal -> terminal (done -> cancelled) must NOT re-cascade
    await taskService.updateTaskForMember({
      actorMemberId: "alice",
      taskId: parent1.taskId,
      status: "cancelled",
      paseo: mockPaseo as never,
    });
    expect(memoryStore.getTask(autoIdleChild1.taskId)?.status).toBe("done");

    // Tree 2 (updateTaskForBotTool -> cancelled)
    const parent2 = memoryStore.createTask({
      title: "Parent 2",
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: false,
    });
    const autoChild2 = memoryStore.createTask({
      title: "Auto child 2",
      parentTaskId: parent2.taskId,
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: true,
      autoCreateSource: "native_create_agent_hook",
    });
    await taskService.updateTaskForBotTool({
      callerBot: teamBot,
      taskId: parent2.taskId,
      status: "cancelled",
      paseo: mockPaseo as never,
    });
    expect(memoryStore.getTask(autoChild2.taskId)?.status).toBe("cancelled");
    expect(
      memoryStore
        .listTaskEvents(autoChild2.taskId, 10)
        .some((e) => e.summary === `Cascaded cancelled from parent task ${parent2.taskId}`),
    ).toBe(true);

    ac.abort();
  });

  it("fails closed when liveMap is null or execution links are unknown during terminal cascade", async () => {
    const parentFailList = memoryStore.createTask({
      title: "Parent with failing agents.list",
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: false,
    });
    const autoWithAgent = memoryStore.createTask({
      title: "Auto child with agent link",
      parentTaskId: parentFailList.taskId,
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: true,
      autoCreateSource: "dispatch",
    });
    memoryStore.addTaskLink({
      taskId: autoWithAgent.taskId,
      kind: "agent",
      targetId: "ag_uncertain",
      relation: "executes",
    });
    const autoNoLinks = memoryStore.createTask({
      title: "Auto child without exec links",
      parentTaskId: parentFailList.taskId,
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: true,
      autoCreateSource: "native_create_agent_hook",
    });

    const failingPaseo = {
      agents: {
        list: async () => {
          throw new Error("daemon unavailable");
        },
      },
    };
    await taskService.updateTaskForMember({
      actorMemberId: "alice",
      taskId: parentFailList.taskId,
      status: "done",
      paseo: failingPaseo as never,
    });
    expect(memoryStore.getTask(autoWithAgent.taskId)?.status).toBe("in_progress");
    expect(memoryStore.getTask(autoNoLinks.taskId)?.status).toBe("done");

    // updateTaskForBotTool with paseo undefined (liveMap === null) also fails closed
    const parentNoPaseo = memoryStore.createTask({
      title: "Parent without paseo",
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: false,
    });
    const autoAgentNoPaseo = memoryStore.createTask({
      title: "Auto child no paseo",
      parentTaskId: parentNoPaseo.taskId,
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: true,
      autoCreateSource: "dispatch",
    });
    memoryStore.addTaskLink({
      taskId: autoAgentNoPaseo.taskId,
      kind: "agent",
      targetId: "ag_uncertain_2",
      relation: "executes",
    });
    await taskService.updateTaskForBotTool({
      callerBot: teamBot,
      taskId: parentNoPaseo.taskId,
      status: "cancelled",
      paseo: undefined,
    });
    expect(memoryStore.getTask(autoAgentNoPaseo.taskId)?.status).toBe("in_progress");

    // liveMap !== null with dispatch link missing its DB row -> hydrates as "unknown" -> fail-closed
    const parentUnknown = memoryStore.createTask({
      title: "Parent with unknown dispatch link",
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: false,
    });
    const autoUnknown = memoryStore.createTask({
      title: "Auto child with unknown dispatch",
      parentTaskId: parentUnknown.taskId,
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: true,
      autoCreateSource: "dispatch",
    });
    memoryStore.addTaskLink({
      taskId: autoUnknown.taskId,
      kind: "dispatch",
      targetId: "dsp_missing_row",
      relation: "executes",
    });
    await taskService.updateTaskForMember({
      actorMemberId: "alice",
      taskId: parentUnknown.taskId,
      status: "done",
      paseo: { agents: { list: async () => ({ entries: [] }) } } as never,
    });
    expect(memoryStore.getTask(autoUnknown.taskId)?.status).toBe("in_progress");
  });

  it("prunes cascade traversal at active manual, cross-bot, and non-cascaded active auto subtrees", async () => {
    // Tree A: manual parent A -> active manual child B -> auto grandchild C
    const parentA = memoryStore.createTask({
      title: "Parent A",
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: false,
    });
    const activeManualChildB = memoryStore.createTask({
      title: "Active manual child B",
      parentTaskId: parentA.taskId,
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: false,
    });
    const autoGrandchildC = memoryStore.createTask({
      title: "Auto grandchild C",
      parentTaskId: activeManualChildB.taskId,
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: true,
      autoCreateSource: "native_create_agent_hook",
    });

    // Tree B: Bot1 parent B -> Bot2 child (active & done) -> Bot1 auto grandchild
    const parentB = memoryStore.createTask({
      title: "Parent B",
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: false,
    });
    const crossBotChildActive = memoryStore.createTask({
      title: "Cross-bot active child",
      parentTaskId: parentB.taskId,
      status: "in_progress",
      ownerBotId: secBot.id,
      autoCreated: true,
      autoCreateSource: "delegation",
    });
    const autoGrandchildB1 = memoryStore.createTask({
      title: "Bot1 grandchild under active cross-bot",
      parentTaskId: crossBotChildActive.taskId,
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: true,
      autoCreateSource: "native_create_agent_hook",
    });
    const crossBotChildDone = memoryStore.createTask({
      title: "Cross-bot done child",
      parentTaskId: parentB.taskId,
      status: "done",
      ownerBotId: secBot.id,
      autoCreated: true,
      autoCreateSource: "delegation",
    });
    const autoGrandchildB2 = memoryStore.createTask({
      title: "Bot1 grandchild under done cross-bot",
      parentTaskId: crossBotChildDone.taskId,
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: true,
      autoCreateSource: "native_create_agent_hook",
    });

    // Tree C: parent C -> running auto child -> idle auto grandchild
    const parentC = memoryStore.createTask({
      title: "Parent C",
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: false,
    });
    const runningAutoChild = memoryStore.createTask({
      title: "Running auto child",
      parentTaskId: parentC.taskId,
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: true,
      autoCreateSource: "dispatch",
    });
    memoryStore.addTaskLink({
      taskId: runningAutoChild.taskId,
      kind: "agent",
      targetId: "ag_running_mid",
      relation: "executes",
    });
    const idleAutoGrandchild = memoryStore.createTask({
      title: "Idle auto grandchild",
      parentTaskId: runningAutoChild.taskId,
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: true,
      autoCreateSource: "native_create_agent_hook",
    });

    // Tree D (positive control): parent D -> same-bot already-done child -> idle auto grandchild D
    const parentD = memoryStore.createTask({
      title: "Parent D",
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: false,
    });
    const doneSameBotChild = memoryStore.createTask({
      title: "Done same-bot child",
      parentTaskId: parentD.taskId,
      status: "done",
      ownerBotId: teamBot.id,
      autoCreated: false,
    });
    const idleAutoGrandchildD = memoryStore.createTask({
      title: "Idle auto grandchild D",
      parentTaskId: doneSameBotChild.taskId,
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: true,
      autoCreateSource: "native_create_agent_hook",
    });

    const livePaseo = {
      agents: {
        list: async () => ({
          entries: [{ id: "ag_running_mid", status: "running" }],
        }),
      },
    };
    for (const parent of [parentA, parentB, parentC, parentD]) {
      await taskService.updateTaskForMember({
        actorMemberId: "alice",
        taskId: parent.taskId,
        status: "done",
        paseo: livePaseo as never,
      });
    }

    expect(memoryStore.getTask(autoGrandchildC.taskId)?.status).toBe("in_progress");
    expect(memoryStore.getTask(autoGrandchildB1.taskId)?.status).toBe("in_progress");
    expect(memoryStore.getTask(autoGrandchildB2.taskId)?.status).toBe("in_progress");
    expect(memoryStore.getTask(idleAutoGrandchild.taskId)?.status).toBe("in_progress");
    expect(memoryStore.getTask(idleAutoGrandchildD.taskId)?.status).toBe("done");
  });

  it("does not fall back to workspace heuristic when explicitTaskId is unauthorized or nonexistent", async () => {
    memoryStore.upsertThread({
      threadId: "thr_no_ws_fb",
      botId: teamBot.id,
      agentId: "ag_conductor",
      title: "Main",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-18T00:00:00.000Z",
      lastActivityAt: "2026-12-18T00:00:00.000Z",
    });
    const wsManualTask = memoryStore.createTask({
      title: "Unique workspace manual task",
      status: "pending",
      ownerBotId: teamBot.id,
      autoCreated: false,
    });
    memoryStore.addTaskLink({
      taskId: wsManualTask.taskId,
      kind: "workspace",
      targetId: "ws-explicit-no-fallback",
      relation: "observes",
    });

    const bobPrivate = makeBot({
      id: "bob-no-fb",
      name: "Bob No Fallback",
      scope: "personal",
      ownerMemberId: "bob",
      teamSlug: null,
    });
    botStore.upsertBot(bobPrivate);
    const bobSecretTask = await taskService.createTaskForMember({
      actorMemberId: "bob",
      ownerBotId: bobPrivate.id,
      title: "Bob private no fallback",
      status: "pending",
    });

    const unauthRes = await taskService.handleNativeCreateAgentAfter({
      id: "ag_explicit_unauth",
      title: "Unauthorized explicit task child",
      workspaceId: "ws-explicit-no-fallback",
      parentAgentId: "ag_conductor",
      metadata: { [TEAM_COLLAB_TASK_ID_META_KEY]: bobSecretTask.task.taskId },
    });
    expect(unauthRes.captured).toBe(true);
    expect(unauthRes.autoCreated).toBe(true);
    expect(unauthRes.taskId).not.toBe(wsManualTask.taskId);
    expect(unauthRes.taskId).not.toBe(bobSecretTask.task.taskId);
    expect(memoryStore.getTask(wsManualTask.taskId)?.status).toBe("pending");
    expect(memoryStore.findTaskIdsByLink("agent", "ag_explicit_unauth")).not.toContain(
      wsManualTask.taskId,
    );
    expect(memoryStore.findTaskIdsByLink("agent", "ag_explicit_unauth")).not.toContain(
      bobSecretTask.task.taskId,
    );

    const missingRes = await taskService.handleNativeCreateAgentAfter({
      id: "ag_explicit_missing",
      title: "Missing explicit task child",
      workspaceId: "ws-explicit-no-fallback",
      parentAgentId: "ag_conductor",
      metadata: { [TEAM_COLLAB_TASK_ID_META_KEY]: "tsk_nonexistent_999" },
    });
    expect(missingRes.captured).toBe(true);
    expect(missingRes.autoCreated).toBe(true);
    expect(missingRes.taskId).not.toBe(wsManualTask.taskId);
    expect(memoryStore.getTask(wsManualTask.taskId)?.status).toBe("pending");
    expect(memoryStore.findTaskIdsByLink("agent", "ag_explicit_missing")).not.toContain(
      wsManualTask.taskId,
    );
  });

  it("reads parentAgentId fallback labels even when task-id is already bridged and clears rejected explicit metadata", async () => {
    memoryStore.upsertThread({
      threadId: "thr_bridged_parent",
      botId: teamBot.id,
      agentId: "ag_conductor",
      title: "Main",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-18T00:00:00.000Z",
      lastActivityAt: "2026-12-18T00:00:00.000Z",
    });
    const teamTask = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      title: "Task bound with bridged meta and ref parent fallback",
      status: "pending",
    });
    const bobPrivate = makeBot({
      id: "bob-meta-clean",
      name: "Bob Meta Clean",
      scope: "personal",
      ownerMemberId: "bob",
      teamSlug: null,
    });
    botStore.upsertBot(bobPrivate);
    const bobSecretTask = await taskService.createTaskForMember({
      actorMemberId: "bob",
      ownerBotId: bobPrivate.id,
      title: "Bob secret cleanup",
      status: "pending",
    });

    const setMetadataCalls: Array<{ agentId: string; meta: Record<string, unknown> }> = [];
    const mockPaseo = {
      agents: {
        ref: (agentId: string) => ({
          current: () =>
            agentId === "ag_bridged_parent_fb"
              ? { labels: { "paseo.parent-agent-id": "ag_conductor" } }
              : { labels: {} },
          setMetadata: async (meta: Record<string, unknown>) => {
            setMetadataCalls.push({ agentId, meta });
          },
        }),
      },
    };

    // 5a: metadata already has bridged task-id, payload lacks parentAgentId/labels -> ref fallback resolves ownerBot
    const bridgedRes = await taskService.handleNativeCreateAgentAfter(
      {
        id: "ag_bridged_parent_fb",
        title: "Bridged child",
        workspaceId: "ws-no-owner",
        metadata: { [TEAM_COLLAB_TASK_ID_META_KEY]: teamTask.task.taskId },
      },
      mockPaseo as never,
    );
    expect(bridgedRes).toEqual({
      captured: true,
      taskId: teamTask.task.taskId,
      autoCreated: false,
    });
    expect(memoryStore.getTask(teamTask.task.taskId)?.status).toBe("in_progress");

    // 5b: rejected explicitTaskId in metadata clears residual metadata with explicit null
    const rejectedMetaRes = await taskService.handleNativeCreateAgentAfter(
      {
        id: "ag_forged_meta_cleanup",
        title: "Forged meta child",
        workspaceId: "ws-unverified",
        metadata: { [TEAM_COLLAB_TASK_ID_META_KEY]: bobSecretTask.task.taskId },
      },
      mockPaseo as never,
    );
    expect(rejectedMetaRes).toEqual({ captured: false, taskId: null, autoCreated: false });
    expect(setMetadataCalls).toContainEqual({
      agentId: "ag_forged_meta_cleanup",
      meta: { [TEAM_COLLAB_TASK_ID_META_KEY]: null },
    });

    // Unauthorized explicitTaskId coming only from labels (not agent.metadata) must NOT invoke setMetadata
    setMetadataCalls.length = 0;
    const rejectedLabelOnlyRes = await taskService.handleNativeCreateAgentAfter(
      {
        id: "ag_forged_label_only",
        title: "Forged label-only child",
        workspaceId: "ws-unverified",
        labels: { [TEAM_COLLAB_TASK_ID_META_KEY]: bobSecretTask.task.taskId },
      },
      mockPaseo as never,
    );
    expect(rejectedLabelOnlyRes).toEqual({ captured: false, taskId: null, autoCreated: false });
    expect(setMetadataCalls).toEqual([]);
  });

  it("binds, rebinds, unbinds sourceThreadId atomically, clears on ownerBotId change, and enforces Revision 3 linkTask(kind='thread') symmetry", async () => {
    const bobPrivBot = makeBot({
      id: "bob-private",
      name: "Bob Private",
      scope: "personal",
      ownerMemberId: "bob",
      teamSlug: null,
      primaryAgentId: "ag_bob_priv",
    });
    botStore.upsertBot(bobPrivBot);

    const ts = "2026-12-18T10:00:00.000Z";
    memoryStore.upsertThread({
      threadId: "thr_old",
      botId: teamBot.id,
      agentId: "ag_thr_old",
      title: "Old Thread",
      isPrimary: false,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
    });
    memoryStore.upsertThread({
      threadId: "thr_new",
      botId: teamBot.id,
      agentId: "ag_thr_new",
      title: "New Thread",
      isPrimary: false,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
    });
    memoryStore.upsertThread({
      threadId: "thr_dead",
      botId: teamBot.id,
      agentId: "ag_thr_dead",
      title: "Dead Thread",
      isPrimary: false,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
      archivedAt: ts,
      archivedReason: "paseo_archived",
    });
    memoryStore.upsertThread({
      threadId: "thr_user_arch",
      botId: teamBot.id,
      agentId: "ag_thr_user_arch",
      title: "User Archived",
      isPrimary: false,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
      archivedAt: ts,
      archivedReason: "user",
    });
    memoryStore.upsertThread({
      threadId: "thr_sec",
      botId: secBot.id,
      agentId: "ag_thr_sec",
      title: "Sec Thread",
      isPrimary: false,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
    });
    memoryStore.upsertThread({
      threadId: "thr_bob_priv",
      botId: bobPrivBot.id,
      agentId: "ag_thr_bob_priv",
      title: "Bob Secret Thread",
      isPrimary: false,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "bob",
      createdAt: ts,
      lastActivityAt: ts,
    });

    const reopenCalls: Array<{
      threadIds: readonly string[];
      allowedReasons: readonly string[];
      mode: "explicit" | "system";
      probeOnly: boolean;
      skipProbe: boolean;
    }> = [];
    taskService.setThreadReopener(
      async ({ threadIds, allowedReasons, mode, probeOnly, skipProbe }) => {
        reopenCalls.push({
          threadIds: [...threadIds],
          allowedReasons: [...allowedReasons],
          mode,
          probeOnly: Boolean(probeOnly),
          skipProbe: Boolean(skipProbe),
        });
        if (probeOnly) {
          return { reopenedThreadIds: [], reopenedBotIds: [], paseoArchivedThreadIds: [] };
        }
        const reopenedThreadIds: string[] = [];
        const reopenedBotIds: string[] = [];
        for (const tid of threadIds) {
          const res = memoryStore.reopenSoftArchivedThread(tid, { allowedReasons });
          if (res.reopened && res.thread) {
            reopenedThreadIds.push(tid);
            reopenedBotIds.push(res.thread.botId);
          }
        }
        return { reopenedThreadIds, reopenedBotIds, paseoArchivedThreadIds: [] };
      },
    );

    // Create bound to thr_old
    const created = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      title: "Bind test",
      sourceThreadId: "thr_old",
    });
    expect(created.task.sourceThreadId).toBe("thr_old");
    expect(created.task.sourceThread?.title).toBe("Old Thread");
    expect(created.task.linkedThreads?.map((t) => t.threadId)).toEqual(["thr_old"]);

    // Cross-bot sourceThreadId rejected before mutation
    await expect(
      taskService.updateTaskForMember({
        actorMemberId: "alice",
        taskId: created.task.taskId,
        sourceThreadId: "thr_sec",
      }),
    ).rejects.toThrow(/belongs to bot/i);
    expect(memoryStore.getTask(created.task.taskId)?.sourceThreadId).toBe("thr_old");

    // Rebind sourceThreadId atomically replaces old link
    const rebound = await taskService.updateTaskForMember({
      actorMemberId: "alice",
      taskId: created.task.taskId,
      sourceThreadId: "thr_new",
    });
    expect(rebound.task.sourceThreadId).toBe("thr_new");
    expect(rebound.task.links.filter((l) => l.kind === "thread").map((l) => l.targetId)).toEqual([
      "thr_new",
    ]);

    // Explicit null unbinds and deletes old thread link
    const unbound = await taskService.updateTaskForMember({
      actorMemberId: "alice",
      taskId: created.task.taskId,
      sourceThreadId: null,
    });
    expect(unbound.task.sourceThreadId).toBeNull();
    expect(unbound.task.sourceThread ?? null).toBeNull();
    expect(unbound.task.links.filter((l) => l.kind === "thread")).toEqual([]);

    // Bind active task to user-archived thread explicitly reopens it
    reopenCalls.length = 0;
    const boundArch = await taskService.updateTaskForMember({
      actorMemberId: "alice",
      taskId: created.task.taskId,
      sourceThreadId: "thr_user_arch",
    });
    expect(boundArch.task.sourceThreadId).toBe("thr_user_arch");
    expect(reopenCalls.map((c) => ({ probeOnly: c.probeOnly, skipProbe: c.skipProbe }))).toEqual([
      { probeOnly: true, skipProbe: false },
      { probeOnly: false, skipProbe: true },
    ]);
    expect(reopenCalls[0]?.mode).toBe("explicit");
    expect(reopenCalls[1]?.mode).toBe("explicit");
    expect(memoryStore.getThread("thr_user_arch")?.archivedAt).toBeNull();

    // Archive again as user; editing unrelated field while passing unchanged sourceThreadId must NOT reopen
    memoryStore.setThreadArchived("thr_user_arch", true, "user", "2026-12-19T00:00:00.000Z");
    reopenCalls.length = 0;
    await taskService.updateTaskForMember({
      actorMemberId: "alice",
      taskId: created.task.taskId,
      title: "Bind test edited",
      sourceThreadId: "thr_user_arch",
    });
    expect(reopenCalls).toEqual([]);
    expect(memoryStore.getThread("thr_user_arch")?.archivedAt).toBeTruthy();

    // Also via bot_task_update tool: unchanged sourceThreadId does not reopen
    const tools = createBotTaskTools({ bot: teamBot, botStore, botTaskService: taskService });
    const updateTool = tools.find((t) => t.name === "bot_task_update")!;
    const toolRes = await updateTool.execute(
      { taskId: created.task.taskId, title: "Tool edit", sourceThreadId: "thr_user_arch" },
      { agent: { id: "ag_conductor" }, paseo: {} } as never,
    );
    expect(toolRes.isError).toBeUndefined();
    expect(reopenCalls).toEqual([]);

    // Reassigning ownerBotId without new sourceThreadId clears incompatible sourceThreadId & thread link
    const reassigned = await taskService.updateTaskForMember({
      actorMemberId: "alice",
      taskId: created.task.taskId,
      ownerBotId: secBot.id,
    });
    expect(reassigned.task.ownerBotId).toBe(secBot.id);
    expect(reassigned.task.sourceThreadId).toBeNull();
    expect(reassigned.task.links.filter((l) => l.kind === "thread")).toEqual([]);

    // Revision 3: linkTaskForMember(kind="thread") rejects unauthorized private-bot thread
    const taskForLink = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      title: "Link guard task",
    });
    await expect(
      taskService.linkTaskForMember({
        actorMemberId: "alice",
        taskId: taskForLink.task.taskId,
        kind: "thread",
        targetId: "thr_bob_priv",
      }),
    ).rejects.toThrow(/permission denied/i);
    expect(
      memoryStore.listTaskLinksForTasks([taskForLink.task.taskId]).get(taskForLink.task.taskId) ??
        [],
    ).toEqual([]);

    // Revision 3: linkTaskForBotTool(kind="thread") rejects inaccessible private-bot thread
    await expect(
      taskService.linkTaskForBotTool({
        callerBot: teamBot,
        taskId: taskForLink.task.taskId,
        kind: "thread",
        targetId: "thr_bob_priv",
      }),
    ).rejects.toThrow(/permission denied/i);

    // Revision 3: linking active task to paseo_archived thread rejected before mutation
    await expect(
      taskService.linkTaskForMember({
        actorMemberId: "alice",
        taskId: taskForLink.task.taskId,
        kind: "thread",
        targetId: "thr_dead",
      }),
    ).rejects.toThrow(/paseo agent was archived/i);
    expect(
      memoryStore.listTaskLinksForTasks([taskForLink.task.taskId]).get(taskForLink.task.taskId) ??
        [],
    ).toEqual([]);

    // Binding terminal task to soft-archived thread does NOT reopen it
    const doneTask = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      title: "Already done",
      status: "done",
    });
    reopenCalls.length = 0;
    await taskService.linkTaskForMember({
      actorMemberId: "alice",
      taskId: doneTask.task.taskId,
      kind: "thread",
      targetId: "thr_user_arch",
    });
    expect(reopenCalls).toEqual([]);
    expect(memoryStore.getThread("thr_user_arch")?.archivedAt).toBeTruthy();

    // Linking invisible private thread directly in DB omits it from hydrated linkedThreads
    memoryStore.addTaskLink({
      taskId: doneTask.task.taskId,
      kind: "thread",
      targetId: "thr_bob_priv",
      hostId: "mac-studio-01",
      targetBotId: bobPrivBot.id,
      relation: "observes",
      label: "Bob Secret Thread",
      actorKind: "member",
      actorId: "bob",
    });
    // H1: spoofed targetBotId on linkTaskForMember / linkTaskForBotTool is overridden to the thread's real owning bot
    const bobOwnedTask = await taskService.createTaskForMember({
      actorMemberId: "bob",
      ownerBotId: bobPrivBot.id,
      title: "Task with bob private thread link",
      status: "done",
    });
    await taskService.linkTaskForMember({
      actorMemberId: "bob",
      taskId: bobOwnedTask.task.taskId,
      kind: "thread",
      targetId: "thr_bob_priv",
      targetBotId: teamBot.id, // spoofed!
      relation: "observes",
    });
    const savedLinkMember = memoryStore
      .listTaskLinksForTasks([bobOwnedTask.task.taskId])
      .get(bobOwnedTask.task.taskId)
      ?.find((l) => l.targetId === "thr_bob_priv");
    expect(savedLinkMember?.targetBotId).toBe(bobPrivBot.id);

    const bobToolTask = memoryStore.createTask({
      title: "Task for bot tool spoof test",
      status: "done",
      ownerBotId: bobPrivBot.id,
      requesterKind: "bot",
      requesterId: `bot:${bobPrivBot.id}`,
      eventActorKind: "bot",
      eventActorId: bobPrivBot.id,
    });
    await taskService.linkTaskForBotTool({
      callerBot: bobPrivBot,
      taskId: bobToolTask.taskId,
      kind: "thread",
      targetId: "thr_bob_priv",
      targetBotId: teamBot.id, // spoofed!
      relation: "observes",
    });
    const savedLinkTool = memoryStore
      .listTaskLinksForTasks([bobToolTask.taskId])
      .get(bobToolTask.taskId)
      ?.find((l) => l.targetId === "thr_bob_priv");
    expect(savedLinkTool?.targetBotId).toBe(bobPrivBot.id);

    // H1: alice's list/get JSON contains NO private thread id or title (even when sourceThreadId or links point at bobPrivBot)
    memoryStore.updateTask(doneTask.task.taskId, {
      sourceThreadId: "thr_bob_priv",
      eventActorKind: "member",
      eventActorId: "bob",
    });
    const aliceList = await taskService.listTasksForMember({
      actorMemberId: "alice",
      botId: teamBot.id,
      includeClosed: true,
    });
    const aliceListJson = JSON.stringify(aliceList);
    expect(aliceListJson).not.toContain("thr_bob_priv");
    expect(aliceListJson).not.toContain("Bob Secret Thread");
    expect(
      aliceList.tasks.find((t) => t.taskId === doneTask.task.taskId)?.sourceThreadId,
    ).toBeNull();

    const aliceGet = await taskService.getTaskForMember({
      actorMemberId: "alice",
      taskId: doneTask.task.taskId,
    });
    const aliceGetJson = JSON.stringify(aliceGet);
    expect(aliceGetJson).not.toContain("thr_bob_priv");
    expect(aliceGetJson).not.toContain("Bob Secret Thread");
    expect(aliceGet.detail?.task.sourceThreadId).toBeNull();
    expect(aliceGet.detail?.task.links.some((l) => l.targetId === "thr_bob_priv")).toBe(false);

    // H1 after private bot deletion: tombstone still blocks alice from seeing deleted private bot's thread link
    memoryStore.deleteBotData(bobPrivBot.id, bobPrivBot);
    botStore.removeBotRecord(bobPrivBot.id);
    const aliceGetAfterDelete = await taskService.getTaskForMember({
      actorMemberId: "alice",
      taskId: doneTask.task.taskId,
    });
    const aliceAfterDeleteJson = JSON.stringify(aliceGetAfterDelete);
    expect(aliceAfterDeleteJson).not.toContain("thr_bob_priv");
    expect(aliceAfterDeleteJson).not.toContain("Bob Secret Thread");
    expect(aliceGetAfterDelete.detail?.task.sourceThreadId).toBeNull();
    const aliceListAfterDelete = await taskService.listTasksForMember({
      actorMemberId: "alice",
      botId: teamBot.id,
      includeClosed: true,
    });
    const aliceListAfterDeleteJson = JSON.stringify(aliceListAfterDelete);
    expect(aliceListAfterDeleteJson).not.toContain("thr_bob_priv");
    expect(aliceListAfterDeleteJson).not.toContain("Bob Secret Thread");
    expect(
      aliceListAfterDelete.tasks.find((t) => t.taskId === doneTask.task.taskId)?.sourceThreadId,
    ).toBeNull();
  });

  it("executes E2/E3/E4 reopen matrix with Revision 2a cross-bot ancestor reopen and implicit dispatch fallback", async () => {
    const bobPrivBot = makeBot({
      id: "bob-private-anc",
      name: "Bob Private Ancestor",
      scope: "personal",
      ownerMemberId: "bob",
      teamSlug: null,
      primaryAgentId: "ag_bob_anc",
    });
    botStore.upsertBot(bobPrivBot);

    const ts = "2026-12-18T00:00:00.000Z";
    memoryStore.upsertThread({
      threadId: "thr_bob_completed",
      botId: bobPrivBot.id,
      agentId: "ag_bob_thr",
      title: "Bob Completed Thread",
      isPrimary: false,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "bob",
      createdAt: ts,
      lastActivityAt: ts,
      archivedAt: ts,
      archivedReason: "tasks_completed",
    });
    memoryStore.upsertThread({
      threadId: "thr_team_user_arch",
      botId: teamBot.id,
      agentId: "ag_team_ua",
      title: "Team User Archived",
      isPrimary: false,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
      archivedAt: ts,
      archivedReason: "user",
    });
    memoryStore.upsertThread({
      threadId: "thr_team_active",
      botId: teamBot.id,
      agentId: "ag_team_act",
      title: "Team Active",
      isPrimary: true,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
    });

    const events: Array<{ botIds: string[]; taskId: string | null; eventKind: string }> = [];
    taskService.setOnTaskChange((ev) => {
      events.push({ botIds: [...ev.botIds], taskId: ev.taskId, eventKind: ev.eventKind });
    });
    taskService.setThreadReopener(async ({ threadIds, allowedReasons, probeOnly }) => {
      if (probeOnly) {
        return { reopenedThreadIds: [], reopenedBotIds: [], paseoArchivedThreadIds: [] };
      }
      const reopenedThreadIds: string[] = [];
      const reopenedBotIds: string[] = [];
      for (const tid of threadIds) {
        const res = memoryStore.reopenSoftArchivedThread(tid, { allowedReasons });
        if (res.reopened && res.thread) {
          reopenedThreadIds.push(tid);
          reopenedBotIds.push(res.thread.botId);
        }
      }
      return { reopenedThreadIds, reopenedBotIds, paseoArchivedThreadIds: [] };
    });

    // Root task owned by Bob's private bot, bound to Bob's tasks_completed archived thread
    const bobRoot = memoryStore.createTask({
      title: "Bob root",
      status: "done",
      ownerBotId: bobPrivBot.id,
      requesterKind: "member",
      requesterId: "bob",
      sourceThreadId: "thr_bob_completed",
      eventActorKind: "member",
      eventActorId: "bob",
    });
    // Cross-bot child task owned by teamBot (Alice can mutate teamBot's child task, cannot view Bob's private bot)
    const aliceChild = memoryStore.createTask({
      parentTaskId: bobRoot.taskId,
      title: "Alice child",
      status: "done",
      ownerBotId: teamBot.id,
      requesterKind: "member",
      requesterId: "alice",
      sourceThreadId: "thr_team_user_arch",
      eventActorKind: "member",
      eventActorId: "alice",
    });

    // Revision 2a: E3 reopening child from done -> in_progress reopens Bob's tasks_completed ancestor thread
    // despite Alice having zero permissions on bobPrivBot, while leaving teamBot's user-archived thread closed.
    events.length = 0;
    await taskService.updateTaskForMember({
      actorMemberId: "alice",
      taskId: aliceChild.taskId,
      status: "in_progress",
    });
    expect(memoryStore.getThread("thr_bob_completed")?.archivedAt).toBeNull();
    expect(memoryStore.getThread("thr_team_user_arch")?.archivedAt).toBeTruthy();
    expect(events[0]?.botIds).toEqual(expect.arrayContaining([teamBot.id, bobPrivBot.id]));
    // Event carries metadata only (no title leakage)
    expect("title" in (events[0] as Record<string, unknown>)).toBe(false);

    // Archive Bob's thread again and test E4 (adding active grandchild under aliceChild walks up
    // grandchild -> aliceChild -> bobRoot across Bot boundary and reopens Bob's tasks_completed thread
    // without Alice needing access to bobPrivBot).
    memoryStore.setThreadArchived("thr_bob_completed", true, "tasks_completed", ts);
    await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      parentTaskId: aliceChild.taskId,
      title: "New active grandchild",
      status: "pending",
    });
    expect(memoryStore.getThread("thr_bob_completed")?.archivedAt).toBeNull();

    // Verify dual-track privacy: Alice's task tree sees invisible active child blocking closure
    const closure = memoryStore
      .queryThreadTaskClosures(["thr_bob_completed"])
      .get("thr_bob_completed");
    expect(closure?.allTasksTerminal).toBe(false);
    expect(closure?.activeCount).toBeGreaterThanOrEqual(1);

    // Verify implicit dispatch falls back to active primary thread and syncs sourceThreadId when old source is user-archived
    const dispatchTask = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      title: "Implicit fallback task",
      status: "pending",
    });
    memoryStore.updateTask(dispatchTask.task.taskId, {
      sourceThreadId: "thr_team_user_arch",
      eventActorKind: "member",
      eventActorId: "alice",
    });
    const senderCalls: Array<{ threadId?: string | null; allowArchivedFallback?: boolean }> = [];
    taskService.setDispatchSender(async ({ threadId, allowArchivedFallback }) => {
      senderCalls.push({ threadId, allowArchivedFallback });
      return { ok: true, threadId: "thr_team_active", agentId: "ag_team_act" };
    });
    const dispatched = await taskService.dispatchTaskToBot({
      actorMemberId: "alice",
      taskId: dispatchTask.task.taskId,
    });
    expect(senderCalls[0]).toEqual({
      threadId: "thr_team_user_arch",
      allowArchivedFallback: true,
    });
    expect(dispatched.task.sourceThreadId).toBe("thr_team_active");
  });

  it("H2: probes archived thread read-only before write so failing create/update leaves thread archived and primary intact", async () => {
    const ts = "2026-12-18T00:00:00.000Z";
    const h2Bot = makeBot({
      id: "h2-atomic-bot",
      name: "H2 Atomic Bot",
      scope: "team",
      ownerMemberId: "alice",
      teamSlug: null,
      primaryAgentId: null,
    });
    botStore.upsertBot(h2Bot);
    memoryStore.upsertThread({
      threadId: "thr_h2_soft",
      botId: h2Bot.id,
      agentId: "ag_h2_soft",
      title: "H2 Soft Archived",
      isPrimary: false,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
      archivedAt: ts,
      archivedReason: "tasks_completed",
    });

    const deadAgents = new Set<string>();
    const probeEvents: string[] = [];
    taskService.setThreadReopener(
      async ({ threadIds, expectedBotId, allowedReasons, probeOnly }) => {
        probeEvents.push(probeOnly ? "probe" : "reopen");
        for (const tid of threadIds) {
          const thr = memoryStore.getThread(tid);
          if (!thr || (expectedBotId && thr.botId !== expectedBotId)) continue;
          if (deadAgents.has(thr.agentId)) {
            memoryStore.setThreadArchived(tid, true, "paseo_archived", ts);
            throw new Error(
              `Cannot reopen thread '${tid}' because its underlying Paseo agent was archived; open a new thread instead.`,
            );
          }
          if (probeOnly) {
            continue;
          }
          memoryStore.reopenSoftArchivedThread(tid, { allowedReasons });
        }
        return { reopenedThreadIds: [], reopenedBotIds: [], paseoArchivedThreadIds: [] };
      },
    );

    // Build max-depth chain (depth 1..6; next child hits depth 7 and fails)
    let parentId: string | null = null;
    for (let d = 0; d < BOT_TASK_MAX_TREE_DEPTH; d += 1) {
      const node = memoryStore.createTask({
        parentTaskId: parentId,
        title: `Depth ${d}`,
        status: "done",
        ownerBotId: h2Bot.id,
        requesterKind: "member",
        requesterId: "alice",
        eventActorKind: "member",
        eventActorId: "alice",
      });
      parentId = node.taskId;
    }

    // 1. createTask failing max depth must NOT reopen thr_h2_soft or set primaryAgentId
    await expect(
      taskService.createTaskForMember({
        actorMemberId: "alice",
        ownerBotId: h2Bot.id,
        title: "Too deep",
        parentTaskId: parentId,
        sourceThreadId: "thr_h2_soft",
        status: "pending",
      }),
    ).rejects.toThrow(/depth/i);
    expect(probeEvents).toEqual(["probe"]);
    expect(memoryStore.getThread("thr_h2_soft")?.archivedAt).toBeTruthy();
    expect(memoryStore.getThread("thr_h2_soft")?.archivedReason).toBe("tasks_completed");
    expect(botStore.getBot(h2Bot.id)?.primaryAgentId).toBeNull();

    // 2. updateTask failing dependency cycle must NOT reopen thr_h2_soft or set primaryAgentId
    const taskA = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: h2Bot.id,
      title: "Task A",
      status: "in_progress",
    });
    const taskB = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: h2Bot.id,
      title: "Task B",
      status: "in_progress",
      dependsOn: [taskA.task.taskId],
    });
    probeEvents.length = 0;
    await expect(
      taskService.updateTaskForMember({
        actorMemberId: "alice",
        taskId: taskA.task.taskId,
        dependsOn: [taskB.task.taskId],
        sourceThreadId: "thr_h2_soft",
      }),
    ).rejects.toThrow(/cycle/i);
    expect(probeEvents).toEqual(["probe"]);
    expect(memoryStore.getThread("thr_h2_soft")?.archivedAt).toBeTruthy();
    expect(memoryStore.getThread("thr_h2_soft")?.archivedReason).toBe("tasks_completed");
    expect(botStore.getBot(h2Bot.id)?.primaryAgentId).toBeNull();

    // 3. Dead agent during pre-write probe fails before writing task & marks paseo_archived
    deadAgents.add("ag_h2_soft");
    await expect(
      taskService.createTaskForMember({
        actorMemberId: "alice",
        ownerBotId: h2Bot.id,
        title: "Should not persist",
        sourceThreadId: "thr_h2_soft",
        status: "pending",
      }),
    ).rejects.toThrow(/paseo agent was archived/i);
    expect(memoryStore.getThread("thr_h2_soft")?.archivedReason).toBe("paseo_archived");
    expect(
      memoryStore
        .listTasks({ ownerBotIds: [h2Bot.id], includeClosed: true, limit: 50 })
        .rows.some((r) => r.title === "Should not persist"),
    ).toBe(false);
  });

  it("L2: reparenting a done task with an active descendant reopens tasks_completed ancestor thread", async () => {
    const ts = "2026-12-18T00:00:00.000Z";
    memoryStore.upsertThread({
      threadId: "thr_l2_anc",
      botId: teamBot.id,
      agentId: "ag_l2_anc",
      title: "L2 Ancestor Completed",
      isPrimary: false,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
      archivedAt: ts,
      archivedReason: "tasks_completed",
    });
    taskService.setThreadReopener(async ({ threadIds, allowedReasons, probeOnly }) => {
      if (probeOnly) {
        return { reopenedThreadIds: [], reopenedBotIds: [], paseoArchivedThreadIds: [] };
      }
      const reopenedThreadIds: string[] = [];
      const reopenedBotIds: string[] = [];
      for (const tid of threadIds) {
        const res = memoryStore.reopenSoftArchivedThread(tid, { allowedReasons });
        if (res.reopened && res.thread) {
          reopenedThreadIds.push(tid);
          reopenedBotIds.push(res.thread.botId);
        }
      }
      return { reopenedThreadIds, reopenedBotIds, paseoArchivedThreadIds: [] };
    });

    const ancTask = memoryStore.createTask({
      title: "Completed ancestor",
      status: "done",
      ownerBotId: teamBot.id,
      requesterKind: "member",
      requesterId: "alice",
      sourceThreadId: "thr_l2_anc",
      eventActorKind: "member",
      eventActorId: "alice",
    });
    const doneSubRoot = memoryStore.createTask({
      title: "Done sub-root",
      status: "done",
      ownerBotId: teamBot.id,
      requesterKind: "member",
      requesterId: "alice",
      eventActorKind: "member",
      eventActorId: "alice",
    });
    memoryStore.createTask({
      title: "Active grandchild",
      status: "pending",
      parentTaskId: doneSubRoot.taskId,
      ownerBotId: teamBot.id,
      requesterKind: "member",
      requesterId: "alice",
      eventActorKind: "member",
      eventActorId: "alice",
    });

    expect(memoryStore.getThread("thr_l2_anc")?.archivedReason).toBe("tasks_completed");
    await taskService.updateTaskForMember({
      actorMemberId: "alice",
      taskId: doneSubRoot.taskId,
      parentTaskId: ancTask.taskId,
    });
    expect(memoryStore.getThread("thr_l2_anc")?.archivedAt).toBeNull();
  });

  it("R2-M1 & R2-L1: skips duplicate post-write refresh() probe and narrows event redaction to structured thread summaries", async () => {
    const ts = "2026-12-18T00:00:00.000Z";
    const bobPriv = makeBot({
      id: "bob-priv-r2",
      name: "Bob Private R2",
      scope: "personal",
      ownerMemberId: "bob",
      teamSlug: null,
      primaryAgentId: "ag_bob_r2",
    });
    botStore.upsertBot(bobPriv);
    memoryStore.upsertThread({
      threadId: "thr_bob_priv_r2",
      botId: bobPriv.id,
      agentId: "ag_bob_priv_r2",
      title: "Bob Secret R2 Thread",
      isPrimary: true,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "bob",
      createdAt: ts,
      lastActivityAt: ts,
    });
    memoryStore.upsertThread({
      threadId: "thr_r2_soft",
      botId: teamBot.id,
      agentId: "ag_r2_soft",
      title: "R2 Soft Archived",
      isPrimary: false,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
      archivedAt: ts,
      archivedReason: "tasks_completed",
    });

    // R2-M1: refresh() succeeds on call #1 (pre-write probe) and throws transient error if called a 2nd time
    let refreshCalls = 0;
    const emitted: string[] = [];
    taskService.setOnTaskChange((ev) => {
      emitted.push(ev.eventKind);
    });
    taskService.setThreadReopener(async ({ threadIds, allowedReasons, probeOnly, skipProbe }) => {
      if (!skipProbe) {
        refreshCalls += 1;
        if (refreshCalls > 1) {
          throw new Error("Transient disconnect on duplicate refresh");
        }
      }
      if (probeOnly) {
        return { reopenedThreadIds: [], reopenedBotIds: [], paseoArchivedThreadIds: [] };
      }
      const reopenedThreadIds: string[] = [];
      const reopenedBotIds: string[] = [];
      for (const tid of threadIds) {
        const res = memoryStore.reopenSoftArchivedThread(tid, { allowedReasons });
        if (res.reopened && res.thread) {
          reopenedThreadIds.push(tid);
          reopenedBotIds.push(res.thread.botId);
        }
      }
      return { reopenedThreadIds, reopenedBotIds, paseoArchivedThreadIds: [] };
    });

    const literalTask = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      title: "Investigate thread:deadlock and thread -> worker",
      sourceThreadId: "thr_r2_soft",
      status: "pending",
    });
    expect(refreshCalls).toBe(1);
    expect(memoryStore.getThread("thr_r2_soft")?.archivedAt).toBeNull();
    expect(emitted).toContain("created");

    // R2-L1: attach invisible private thread link + structured thread update event
    memoryStore.addTaskLink({
      taskId: literalTask.task.taskId,
      kind: "thread",
      targetId: "thr_bob_priv_r2",
      hostId: "mac-studio-01",
      targetBotId: bobPriv.id,
      relation: "observes",
      label: "Bob Secret R2 Thread",
      actorKind: "member",
      actorId: "bob",
    });
    memoryStore.updateTask(literalTask.task.taskId, {
      sourceThreadId: "thr_bob_priv_r2",
      eventActorKind: "member",
      eventActorId: "bob",
    });

    const aliceDetail = await taskService.getTaskForMember({
      actorMemberId: "alice",
      taskId: literalTask.task.taskId,
    });
    const events = aliceDetail.detail?.events ?? [];
    expect(events.find((e) => e.eventKind === "created")?.summary).toContain(
      "Investigate thread:deadlock and thread -> worker",
    );
    expect(events.find((e) => e.eventKind === "linked")?.summary).toBe("Linked thread:[hidden]");
    expect(
      events.find((e) => e.eventKind === "updated" && e.summary.startsWith("Updated task: "))
        ?.summary,
    ).toBe("Updated task: thread -> [hidden]");
    expect(JSON.stringify(aliceDetail)).not.toContain("thr_bob_priv_r2");
  });

  it("tiers pending_confirm, needs_review, and waitingPermission across counts, filters, prompt injection, and bot_task_list", async () => {
    const t0 = Date.parse("2026-12-20T10:00:00.000Z");
    const botThread = {
      threadId: "thr_tier_1",
      botId: teamBot.id,
      agentId: "ag_conductor",
      title: "Main",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: new Date(t0 - 120_000).toISOString(),
      lastActivityAt: new Date(t0 - 60_000).toISOString(),
    };
    memoryStore.upsertThread(botThread);

    const permTask = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      title: "Waiting permission task",
      status: "in_progress",
      sourceThreadId: botThread.threadId,
    });
    await taskService.linkTaskForMember({
      actorMemberId: "alice",
      taskId: permTask.task.taskId,
      kind: "agent",
      targetId: "ag_perm_wait",
      relation: "executes",
    });

    const failedTask = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      title: "Failed execution task",
      status: "in_progress",
      sourceThreadId: botThread.threadId,
    });
    await taskService.linkTaskForMember({
      actorMemberId: "alice",
      taskId: failedTask.task.taskId,
      kind: "agent",
      targetId: "ag_failed_exec",
      relation: "executes",
    });

    const confirmTask = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      title: "Clean finished task",
      status: "in_progress",
      sourceThreadId: botThread.threadId,
    });
    await taskService.linkTaskForMember({
      actorMemberId: "alice",
      taskId: confirmTask.task.taskId,
      kind: "agent",
      targetId: "ag_clean_exec",
      relation: "executes",
    });

    const mockPaseo = {
      agents: {
        list: async () => ({
          entries: [
            { id: "ag_conductor", status: "idle" },
            {
              id: "ag_perm_wait",
              status: "running",
              pendingPermissions: [{ id: "p1", kind: "tool", name: "Bash" }],
            },
            {
              id: "ag_failed_exec",
              status: "error",
              lastError: "boom",
              updatedAt: new Date(t0 - 10_000).toISOString(),
            },
            {
              id: "ag_clean_exec",
              status: "idle",
              updatedAt: new Date(t0 - 30_000).toISOString(),
            },
          ],
          pageInfo: { hasMore: false },
        }),
      },
    };

    const bobPrivFilterBot = makeBot({
      id: "bob-priv-filter",
      name: "Bob Private Filter",
      scope: "personal",
      ownerMemberId: "bob",
      teamSlug: null,
      primaryAgentId: "ag_bob_filter",
    });
    botStore.upsertBot(bobPrivFilterBot);
    memoryStore.upsertThread({
      threadId: "thr_bob_priv_filter",
      botId: bobPrivFilterBot.id,
      agentId: "ag_bob_filter",
      title: "Bob Secret Filter Thread",
      isPrimary: true,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "bob",
      createdAt: new Date(t0 - 120_000).toISOString(),
      lastActivityAt: new Date(t0 - 60_000).toISOString(),
    });
    for (const targetTaskId of [
      permTask.task.taskId,
      failedTask.task.taskId,
      confirmTask.task.taskId,
    ]) {
      memoryStore.addTaskLink({
        taskId: targetTaskId,
        kind: "thread",
        targetId: "thr_bob_priv_filter",
        hostId: "mac-studio-01",
        targetBotId: bobPrivFilterBot.id,
        relation: "observes",
        label: "Bob Secret Filter Thread",
        actorKind: "member",
        actorId: "bob",
      });
    }

    const onlyDrift = await taskService.listTasksForMember({
      actorMemberId: "alice",
      botId: teamBot.id,
      onlyDriftAlert: true,
      paseo: mockPaseo as never,
      nowMs: t0,
    });
    expect(onlyDrift.counts.driftAlert).toBe(1);
    expect(onlyDrift.counts.pendingConfirm).toBe(1);
    expect(onlyDrift.counts.waitingPermission).toBe(1);
    expect(onlyDrift.tasks.map((t) => t.taskId)).toEqual([failedTask.task.taskId]);
    expect(JSON.stringify(onlyDrift)).not.toContain("thr_bob_priv_filter");

    const pendingConfirmOnly = await taskService.listTasksForMember({
      actorMemberId: "alice",
      botId: teamBot.id,
      driftStates: ["pending_confirm"],
      paseo: mockPaseo as never,
      nowMs: t0,
    });
    expect(pendingConfirmOnly.tasks.map((t) => t.taskId)).toEqual([confirmTask.task.taskId]);
    expect(JSON.stringify(pendingConfirmOnly)).not.toContain("thr_bob_priv_filter");

    const waitingPermOnly = await taskService.listTasksForMember({
      actorMemberId: "alice",
      botId: teamBot.id,
      includeWaitingPermission: true,
      paseo: mockPaseo as never,
      nowMs: t0,
    });
    expect(waitingPermOnly.tasks.map((t) => t.taskId)).toEqual([permTask.task.taskId]);
    expect(JSON.stringify(waitingPermOnly)).not.toContain("thr_bob_priv_filter");

    const reviewCombined = await taskService.listTasksForMember({
      actorMemberId: "alice",
      botId: teamBot.id,
      driftStates: ["needs_review", "pending_confirm"],
      includeWaitingPermission: true,
      paseo: mockPaseo as never,
      nowMs: t0,
    });
    expect(reviewCombined.tasks.map((t) => t.taskId)).toEqual([
      permTask.task.taskId,
      failedTask.task.taskId,
      confirmTask.task.taskId,
    ]);
    expect(JSON.stringify(reviewCombined)).not.toContain("thr_bob_priv_filter");

    const summaryCounts = await taskService.getBotTaskSummaryCountsMap(
      [teamBot.id],
      mockPaseo as never,
      t0,
    );
    expect(summaryCounts.get(teamBot.id)).toEqual({
      activeTaskCount: 3,
      driftAlertTaskCount: 1,
      pendingConfirmTaskCount: 1,
      waitingPermissionTaskCount: 1,
    });

    const promptBlock = await taskService.buildActiveTasksPromptBlock(
      teamBot.id,
      botThread.threadId,
      mockPaseo as never,
    );
    expect(promptBlock).toContain("[current_thread, NEEDS_REVIEW]");
    expect(promptBlock).toContain("[current_thread, PENDING_CONFIRM]");
    expect(promptBlock).toContain("pending_permissions=1");
    expect(promptBlock!.indexOf(failedTask.task.taskId)).toBeLessThan(
      promptBlock!.indexOf(confirmTask.task.taskId),
    );

    const tools = createBotTaskTools({
      bot: teamBot,
      botStore,
      botTaskService: taskService,
      sourceThreadId: botThread.threadId,
    });
    const listTool = tools.find((tool) => tool.name === "bot_task_list")!;
    const toolRes = await listTool.execute({ scope: "mine", includeClosed: false, limit: 20 }, {
      paseo: mockPaseo,
    } as never);
    expect(toolRes.text).toContain("[in_progress [NEEDS_REVIEW]");
    expect(toolRes.text).toContain("[in_progress [PENDING_CONFIRM]");
    expect(toolRes.text).toContain("pending_permissions=1");
  });

  it("detects terminal lingering sub-agents and enforces all 4 protection boundaries + live_unavailable", async () => {
    const botThread = {
      threadId: "thr_linger_1",
      botId: teamBot.id,
      agentId: "ag_linger_bot_thread",
      title: "Main",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-20T09:50:00.000Z",
      lastActivityAt: "2026-12-20T09:55:00.000Z",
    };
    memoryStore.upsertThread(botThread);
    const confirmBot = botStore.upsertBot({
      ...teamBot,
      id: "confirm-linger-bot",
      guardrails: { ...teamBot.guardrails, writePolicy: "confirm" },
    });

    const parent = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      title: "Parent Closing",
      status: "in_progress",
    });
    const otherActive = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      title: "Other Active Task",
      status: "in_progress",
    });
    const confirmTask = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: confirmBot.id,
      title: "Confirm Policy Task",
      status: "in_progress",
    });

    const archivedIds: string[] = [];
    const liveAgents = new Map<string, Record<string, unknown>>([
      [
        "ag_perm_wait",
        {
          id: "ag_perm_wait",
          title: "Perm Waiter",
          status: "running",
          workspaceId: "ws-1",
          parentAgentId: botThread.agentId,
          metadata: { [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: teamBot.id },
          pendingPermissions: [{ id: "p1", kind: "tool", name: "bash" }],
        },
      ],
      [
        "ag_self",
        {
          id: "ag_self",
          title: "Self Agent",
          status: "running",
          workspaceId: "ws-1",
          parentAgentId: botThread.agentId,
          pendingPermissions: [],
        },
      ],
      [
        "ag_shared",
        {
          id: "ag_shared",
          title: "Shared Agent",
          status: "running",
          workspaceId: "ws-1",
          parentAgentId: botThread.agentId,
          pendingPermissions: [],
        },
      ],
      [
        botThread.agentId,
        {
          id: botThread.agentId,
          title: "Bot Thread",
          status: "running",
          workspaceId: "bot:team-bot",
          pendingPermissions: [],
        },
      ],
      [
        "ag_confirm_run",
        {
          id: "ag_confirm_run",
          title: "Confirm Child",
          status: "running",
          workspaceId: "ws-1",
          metadata: { [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: confirmBot.id },
          pendingPermissions: [],
        },
      ],
    ]);

    memoryStore.addTaskLink({
      taskId: parent.task.taskId,
      kind: "agent",
      targetId: "ag_perm_wait",
      relation: "executes",
    });
    memoryStore.addTaskLink({
      taskId: parent.task.taskId,
      kind: "agent",
      targetId: "ag_self",
      relation: "executes",
    });
    memoryStore.addTaskLink({
      taskId: parent.task.taskId,
      kind: "agent",
      targetId: "ag_shared",
      relation: "executes",
    });
    memoryStore.addTaskLink({
      taskId: parent.task.taskId,
      kind: "agent",
      targetId: botThread.agentId,
      relation: "executes",
    });
    memoryStore.addTaskLink({
      taskId: otherActive.task.taskId,
      kind: "agent",
      targetId: "ag_shared",
      relation: "executes",
    });
    memoryStore.addTaskLink({
      taskId: confirmTask.task.taskId,
      kind: "agent",
      targetId: "ag_confirm_run",
      relation: "executes",
    });

    const mockPaseo = {
      agents: {
        list: async () => ({
          entries: Array.from(liveAgents.values()),
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: (id: string) => ({
          current: () => liveAgents.get(id) ?? null,
          archive: async () => {
            archivedIds.push(id);
            return { archivedAt: new Date().toISOString() };
          },
        }),
      },
    };

    const botRes = await taskService.updateTaskForBotTool({
      callerBot: teamBot,
      taskId: parent.task.taskId,
      status: "done",
      callerAgentId: "ag_self",
      archiveLingeringAgents: true,
      paseo: mockPaseo as never,
    });
    expect(archivedIds).toEqual(["ag_perm_wait"]);
    expect(botRes.lingeringAgents?.[0]?.agentId).toBe("ag_perm_wait");
    expect(botRes.lingeringAgents?.[0]?.archived).toBe(true);
    expect(botRes.lingeringAgents?.find((a) => a.agentId === "ag_self")?.protectedReason).toBe(
      "self_agent",
    );
    expect(botRes.lingeringAgents?.find((a) => a.agentId === "ag_shared")?.protectedReason).toBe(
      "shared_with_active_task",
    );
    expect(
      botRes.lingeringAgents?.find((a) => a.agentId === botThread.agentId)?.protectedReason,
    ).toBe("managed_bot_thread");

    const confirmRes = await taskService.updateTaskForBotTool({
      callerBot: confirmBot,
      taskId: confirmTask.task.taskId,
      status: "cancelled",
      archiveLingeringAgents: true,
      paseo: mockPaseo as never,
    });
    expect(
      confirmRes.lingeringAgents?.find((a) => a.agentId === "ag_confirm_run")?.protectedReason,
    ).toBe("policy_denied");
    expect(archivedIds).toEqual(["ag_perm_wait"]);

    // live_unavailable when agents.ref is absent
    const noRefTask = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      title: "No Ref Task",
      status: "in_progress",
    });
    memoryStore.addTaskLink({
      taskId: noRefTask.task.taskId,
      kind: "agent",
      targetId: "ag_perm_wait",
      relation: "executes",
    });
    const noRefRes = await taskService.updateTaskForMember({
      actorMemberId: "alice",
      taskId: noRefTask.task.taskId,
      status: "done",
      archiveLingeringAgents: true,
      paseo: {
        agents: {
          list: async () => ({
            entries: Array.from(liveAgents.values()),
            pageInfo: { hasNextPage: false, endCursor: null },
          }),
        },
      } as never,
    });
    expect(
      noRefRes.lingeringAgents?.find((a) => a.agentId === "ag_perm_wait")?.protectedReason,
    ).toBe("live_unavailable");
  });

  it("enforces lingering archive ownership, projectDisplayName allowlist, agents.list metadata fallback, and liveMap===null contract", async () => {
    const botWithAllowlist = botStore.upsertBot({
      ...teamBot,
      id: "allowlist-linger-bot",
      maintainerMemberIds: ["alice", "bob"],
      guardrails: {
        ...teamBot.guardrails,
        writePolicy: "safe-auto",
        allowedProjectKeys: ["paseo-team-collab"],
      },
    });
    const task = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: botWithAllowlist.id,
      title: "Ownership Guard Task",
      status: "in_progress",
    });

    const archivedIds: string[] = [];
    const liveAgents = new Map<string, Record<string, unknown>>([
      // Member A's human session (not spawned by bot)
      [
        "ag_alice_private",
        {
          id: "ag_alice_private",
          title: "Alice Private",
          status: "running",
          workspaceId: "ws-alice",
          cwd: "/repos/alice-app",
          metadata: {
            [TEAM_COLLAB_OWNER_META_KEY]: { kind: "member", id: "alice", name: "Alice" },
          },
          pendingPermissions: [],
        },
      ],
      // Bot-dispatched worktree child whose cwd slug differs from projectDisplayName
      [
        "ag_worktree_child",
        {
          id: "ag_worktree_child",
          title: "Worktree Child",
          status: "running",
          workspaceId: "ws-wt-1",
          cwd: "/worktrees/feat-hygiene",
          metadata: { [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: botWithAllowlist.id },
          pendingPermissions: [],
        },
      ],
      // Uncached managed bot thread (ref.current() === null, only agents.list() carries metadata)
      [
        "ag_uncached_bot",
        {
          id: "ag_uncached_bot",
          title: "Uncached Bot",
          status: "running",
          workspaceId: "bot:other",
          metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "other-bot" },
          pendingPermissions: [],
        },
      ],
    ]);

    for (const agentId of ["ag_alice_private", "ag_worktree_child", "ag_uncached_bot"]) {
      memoryStore.addTaskLink({
        taskId: task.task.taskId,
        kind: "agent",
        targetId: agentId,
        relation: "executes",
      });
    }

    const mockPaseo = {
      agents: {
        list: async () => ({
          entries: Array.from(liveAgents.values()),
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: (id: string) => ({
          // Simulate uncached handle returning null so detection must rely on agents.list() metadata
          current: () => null,
          archive: async () => {
            archivedIds.push(id);
            return { archivedAt: new Date().toISOString() };
          },
        }),
      },
      workspaces: {
        ref: (wsId: string) => ({
          refresh: async () => {
            if (wsId === "ws-wt-1") {
              return {
                id: "ws-wt-1",
                projectId: "proj-ptc",
                projectDisplayName: "paseo-team-collab",
                workspaceDirectory: "/worktrees/feat-hygiene",
                metadata: {},
              };
            }
            return {
              id: wsId,
              metadata: {
                [TEAM_COLLAB_OWNER_META_KEY]: { kind: "member", id: "alice", name: "Alice" },
              },
            };
          },
          current: () => null,
        }),
      },
    };

    // 1. Member B cannot archive Member A's private session; uncached bot metadata is protected
    const bobRes = await taskService.updateTaskForMember({
      actorMemberId: "bob",
      taskId: task.task.taskId,
      status: "done",
      archiveLingeringAgents: true,
      paseo: mockPaseo as never,
    });
    expect(
      bobRes.lingeringAgents?.find((a) => a.agentId === "ag_alice_private")?.protectedReason,
    ).toBe("policy_denied");
    expect(
      bobRes.lingeringAgents?.find((a) => a.agentId === "ag_uncached_bot")?.protectedReason,
    ).toBe("managed_bot_thread");
    expect(bobRes.lingeringAgents?.find((a) => a.agentId === "ag_worktree_child")?.archived).toBe(
      true,
    );
    expect(archivedIds).toEqual(["ag_worktree_child"]);

    // 2. Bot cannot archive Member A's non-dispatched session, and projectDisplayName allows worktree child
    archivedIds.length = 0;
    const botRes = await taskService.updateTaskForBotTool({
      callerBot: botWithAllowlist,
      taskId: task.task.taskId,
      archiveLingeringAgents: true,
      paseo: mockPaseo as never,
    });
    expect(
      botRes.lingeringAgents?.find((a) => a.agentId === "ag_alice_private")?.protectedReason,
    ).toBe("policy_denied");
    expect(botRes.lingeringAgents?.find((a) => a.agentId === "ag_worktree_child")?.archived).toBe(
      true,
    );
    expect(archivedIds).toEqual(["ag_worktree_child"]);

    // 3. When agents.list throws (liveMap === null) and archiveLingeringAgents=true, return live_unavailable rows
    archivedIds.length = 0;
    const downRes = await taskService.updateTaskForMember({
      actorMemberId: "alice",
      taskId: task.task.taskId,
      archiveLingeringAgents: true,
      paseo: {
        agents: {
          list: async () => {
            throw new Error("daemon offline");
          },
          ref: () => ({
            archive: async () => {
              archivedIds.push("should-not-happen");
            },
          }),
        },
      } as never,
    });
    expect(archivedIds).toEqual([]);
    expect(downRes.lingeringAgents).toHaveLength(3);
    for (const item of downRes.lingeringAgents ?? []) {
      expect(item.runtimeStatus).toBe("unknown");
      expect(item.archived).toBe(false);
      expect(item.protectedReason).toBe("live_unavailable");
    }
  });

  it("creates a non-primary replacement topic (syncing task sourceThreadId and origin link) when dispatchTaskToBot hits an archived un-reopenable source thread, and throws on create failure", async () => {
    const sentByAgent = new Map<string, string[]>();
    let seq = 0;
    let failCreate = false;
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "m4",
      getRosterMembers: () => roster,
      usageLedger,
      botNotifier,
    });
    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => {
          if (failCreate) return {};
          return { id: `ag_disp_repl_${++seq}` };
        },
        list: async () => ({ entries: [], pageInfo: { hasNextPage: false, endCursor: null } }),
        ref: (agentId: string) => ({
          send: async (text: string) => {
            const list = sentByAgent.get(agentId) ?? [];
            list.push(text);
            sentByAgent.set(agentId, list);
          },
          archive: async () => ({ archivedAt: new Date().toISOString() }),
        }),
      },
    };
    const ts = "2026-12-20T00:00:00.000Z";
    const priThr = "thr_disp_pri";
    memoryStore.upsertThread({
      threadId: priThr,
      botId: teamBot.id,
      agentId: "ag_disp_pri",
      title: "Primary",
      isPrimary: true,
      kind: "human",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
    });
    for (const reason of ["user", "paseo_archived", "auto_stale"] as const) {
      const archId = `thr_disp_arch_${reason}`;
      memoryStore.upsertThread({
        threadId: archId,
        botId: teamBot.id,
        agentId: `ag_${archId}`,
        title: `Archived ${reason}`,
        isPrimary: false,
        kind: "human",
        createdByMemberId: "alice",
        createdAt: ts,
        lastActivityAt: ts,
        archivedAt: ts,
        archivedReason: reason,
      });
    }
    taskService.setDispatchSender(
      ({
        botId,
        threadId,
        actorMemberId,
        message,
        paseo,
        allowArchivedFallback,
        fallbackThreadTitle,
      }) =>
        runtime.sendMessage(
          {
            botId,
            ...(threadId ? { threadId } : {}),
            actorMemberId,
            text: message,
            ...(allowArchivedFallback !== undefined ? { allowArchivedFallback } : {}),
            ...(fallbackThreadTitle ? { fallbackThreadTitle } : {}),
          },
          paseo as never,
        ),
    );

    for (const reason of ["user", "paseo_archived", "auto_stale"] as const) {
      const archId = `thr_disp_arch_${reason}`;
      const task = await taskService.createTaskForMember({
        actorMemberId: "alice",
        ownerBotId: teamBot.id,
        title: `Dispatch after ${reason}`,
        status: "pending",
      });
      memoryStore.updateTask(task.task.taskId, {
        sourceThreadId: archId,
        eventActorKind: "member",
        eventActorId: "alice",
      });
      const res = await taskService.dispatchTaskToBot({
        actorMemberId: "alice",
        taskId: task.task.taskId,
        paseo: mockPaseo,
      });
      const newThreadId = res.task.sourceThreadId!;
      expect(newThreadId).not.toBe(archId);
      expect(newThreadId).not.toBe(priThr);
      const newThr = memoryStore.getThread(newThreadId)!;
      expect(newThr.isPrimary).toBe(false);
      expect(newThr.kind).toBe("human");
      expect(newThr.title).toBe(`Dispatch after ${reason}`);
      expect(
        memoryStore
          .listTaskLinks(task.task.taskId)
          .some(
            (l) => l.kind === "thread" && l.relation === "origin" && l.targetId === newThreadId,
          ),
      ).toBe(true);
      expect(sentByAgent.get("ag_disp_pri")).toBeUndefined();
    }

    // Replacement creation failure throws loudly without touching primary
    failCreate = true;
    const failTask = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      title: "Dispatch fail create",
      status: "pending",
    });
    memoryStore.updateTask(failTask.task.taskId, {
      sourceThreadId: "thr_disp_arch_user",
      eventActorKind: "member",
      eventActorId: "alice",
    });
    await expect(
      taskService.dispatchTaskToBot({
        actorMemberId: "alice",
        taskId: failTask.task.taskId,
        paseo: mockPaseo,
      }),
    ).rejects.toThrow(/returned no agent ID/i);
    expect(sentByAgent.get("ag_disp_pri")).toBeUndefined();
  });
});

describe("Batch 1 outbound ledger contracts and deriveBotTaskExecutorKind", () => {
  it("re-exports new schemas from shared/contracts and keeps legacy records backward-compatible", () => {
    expect(BotTaskAutoCreateSourceSchema.parse("delegation_caller_backfill")).toBe(
      "delegation_caller_backfill",
    );
    expect(BotTaskExecutorKindSchema.options).toEqual(["self", "bot", "agent", "member"]);
    expect(BotTaskOutboundGroupKindSchema.options).toEqual(["root", "unattached_legacy"]);

    const legacyTask = BotTaskRecordSchema.parse({
      taskId: "tsk_legacy_1",
      rootTaskId: "tsk_legacy_1",
      title: "Legacy task",
      ownerBotId: "bot-a",
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
    });
    expect(legacyTask.executorKind).toBeUndefined();
    expect(legacyTask.delegationRunCount).toBeUndefined();

    const run = BotTaskDelegationRunSchema.parse({
      delegationId: "del_run_1",
      callerAgentId: "ag_caller",
      callerBotId: "bot-a",
      callerThreadId: "thr_caller",
      callerTaskId: "tsk_parent",
      botId: "bot-b",
      botName: "Bot B",
      botThreadId: "thr_b",
      botAgentId: "ag_b",
      taskSummary: "Review API",
      mode: "async",
      status: "completed",
      verdict: "approve",
      callbackDelivered: true,
      callbackAttempts: 2,
      callbackLastError: null,
      lastNotifiedTaskStatus: "done",
      taskId: "tsk_child",
      attemptIndex: 1,
      durationMs: 1500,
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:02.000Z",
      completedAt: "2026-12-20T00:00:01.500Z",
    });
    expect(run.attemptIndex).toBe(1);
    expect(run.durationMs).toBe(1500);
    expect(run.callbackAttempts).toBe(2);
    expect(run.lastNotifiedTaskStatus).toBe("done");
    expect(run.callerThreadId).toBe("thr_caller");
    expect(run.callerTaskId).toBe("tsk_parent");

    const detail = BotTaskDetailSchema.parse({
      task: legacyTask,
      delegations: [run],
      outboundDelegations: [],
    });
    expect(detail.delegations).toHaveLength(1);
    expect(detail.outboundDelegations).toEqual([]);
  });

  it("handles all 7 executorKind boundary cases with strict member > bot > agent > self priority", () => {
    // 1. Empty links -> self
    expect(
      deriveBotTaskExecutorKind({
        ownerBotId: "bot-a",
        links: [],
        executionSummary: { links: [] },
      }),
    ).toEqual({ executorKind: "self", executorKinds: ["self"] });

    // 2. Inbound delegation only (targetBotId === ownerBotId) -> self
    expect(
      deriveBotTaskExecutorKind({
        ownerBotId: "bot-b",
        links: [
          {
            kind: "delegation",
            relation: "delegates",
            targetId: "del_inbound",
            targetBotId: "bot-b",
          },
        ],
      }),
    ).toEqual({ executorKind: "self", executorKinds: ["self"] });

    // 3. Outbound delegation (targetBotId !== ownerBotId) and cross-bot direct child task -> bot
    expect(
      deriveBotTaskExecutorKind({
        ownerBotId: "bot-a",
        links: [
          {
            kind: "delegation",
            relation: "delegates",
            targetId: "del_outbound",
            targetBotId: "bot-b",
          },
        ],
      }),
    ).toEqual({ executorKind: "bot", executorKinds: ["bot"] });
    expect(
      deriveBotTaskExecutorKind(
        { ownerBotId: "bot-a", links: [] },
        { childTasks: [{ ownerBotId: "bot-a" }, { ownerBotId: "bot-b" }] },
      ),
    ).toEqual({ executorKind: "bot", executorKinds: ["bot"] });

    // 4. Dispatch / non-managed agent -> agent; owner bot's own managed agent excluded -> self
    expect(
      deriveBotTaskExecutorKind(
        {
          ownerBotId: "bot-a",
          links: [
            {
              kind: "agent",
              relation: "executes",
              targetId: "ag_bot_self_thread",
              targetBotId: "bot-a",
            },
          ],
        },
        { ownerBotManagedAgentIds: new Set(["ag_bot_self_thread"]) },
      ),
    ).toEqual({ executorKind: "self", executorKinds: ["self"] });
    expect(
      deriveBotTaskExecutorKind({
        ownerBotId: "bot-a",
        links: [
          {
            kind: "dispatch",
            relation: "executes",
            targetId: "dsp_1",
            targetBotId: "bot-a",
          },
        ],
      }),
    ).toEqual({ executorKind: "agent", executorKinds: ["agent"] });

    // 5. Handoff / workspace hands_off -> member (takes precedence over bot and agent)
    expect(
      deriveBotTaskExecutorKind({
        ownerBotId: "bot-a",
        links: [
          {
            kind: "handoff",
            relation: "hands_off",
            targetId: "hoff_1",
            targetBotId: null,
          },
          {
            kind: "delegation",
            relation: "delegates",
            targetId: "del_out_2",
            targetBotId: "bot-b",
          },
          {
            kind: "dispatch",
            relation: "executes",
            targetId: "dsp_2",
            targetBotId: "bot-a",
          },
        ],
      }),
    ).toEqual({ executorKind: "member", executorKinds: ["member", "bot", "agent"] });
    expect(
      deriveBotTaskExecutorKind({
        ownerBotId: "bot-a",
        links: [
          {
            kind: "workspace",
            relation: "hands_off",
            targetId: "ws_1",
            targetBotId: null,
          },
        ],
      }),
    ).toEqual({ executorKind: "member", executorKinds: ["member"] });

    // 6. Hybrid Bot + Agent -> primary "bot" with executorKinds ["bot", "agent"]
    expect(
      deriveBotTaskExecutorKind({
        ownerBotId: "bot-a",
        links: [
          {
            kind: "delegation",
            relation: "delegates",
            targetId: "del_mix",
            targetBotId: "bot-c",
          },
        ],
        executionSummary: {
          links: [
            {
              kind: "agent",
              relation: "executes",
              targetId: "ag_worker_1",
              targetBotId: "bot-a",
            },
          ],
        },
      }),
    ).toEqual({ executorKind: "bot", executorKinds: ["bot", "agent"] });

    // 7. Schedule requesterKind stays orthogonal to executorKind
    const scheduledTask = BotTaskRecordSchema.parse({
      taskId: "tsk_sched_1",
      rootTaskId: "tsk_sched_1",
      title: "Scheduled audit",
      ownerBotId: "bot-a",
      requesterKind: "schedule",
      requesterId: "sched_daily",
      links: [
        {
          linkId: "tlk_dsp_1",
          taskId: "tsk_sched_1",
          kind: "dispatch",
          targetId: "dsp_sched",
          relation: "executes",
          createdAt: "2026-12-20T00:00:00.000Z",
        },
      ],
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
    });
    expect(scheduledTask.requesterKind).toBe("schedule");
    expect(deriveBotTaskExecutorKind(scheduledTask)).toEqual({
      executorKind: "agent",
      executorKinds: ["agent"],
    });
  });
});

describe("Batch 2: validateDelegationTaskRefs cross-bot depth/cycle guards & owner-isolated thread candidates", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let taskService: BotTaskService;
  const roster = [
    {
      id: "alice",
      name: "Alice",
      email: "alice@example.com",
      role: "admin" as const,
      teams: ["core"],
    },
  ];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-tasks-batch2-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "m4",
      getRosterMembers: () => roster,
    });
  });

  afterEach(() => {
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const makeLocalBot = (id: string, allowed: string[] = []) =>
    botStore.upsertBot(
      makeBot({
        id,
        name: id,
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "core",
        maintainerMemberIds: ["alice"],
        allowedDelegateBotIds: allowed,
        primaryAgentId: `ag_${id}`,
      }),
    );

  it("isolates listActiveTasksForBotThread strictly to caller bot owner", () => {
    const botA = makeLocalBot("bot-iso-a");
    const botB = makeLocalBot("bot-iso-b");
    const tA1 = memoryStore.createTask({
      title: "A source task",
      ownerBotId: botA.id,
      sourceThreadId: "thr_shared",
      status: "in_progress",
    });
    const tA2 = memoryStore.createTask({
      title: "A linked task",
      ownerBotId: botA.id,
      status: "waiting",
      initialLinks: [
        { kind: "thread", targetId: "thr_shared", targetBotId: botA.id, relation: "origin" },
      ],
    });
    memoryStore.createTask({
      title: "A closed task",
      ownerBotId: botA.id,
      sourceThreadId: "thr_shared",
      status: "done",
    });
    memoryStore.createTask({
      title: "B leaked task",
      ownerBotId: botB.id,
      sourceThreadId: "thr_shared",
      status: "in_progress",
      initialLinks: [
        { kind: "thread", targetId: "thr_shared", targetBotId: botB.id, relation: "origin" },
      ],
    });
    const rows = taskService.listActiveTasksForBotThread(botA.id, "thr_shared");
    expect(rows.map((r) => r.taskId).sort()).toEqual([tA1.taskId, tA2.taskId].sort());
  });

  it("blocks cross-bot 3rd hop and A->B->A cycles across parentTaskId ancestry for managed and human callers", () => {
    makeLocalBot("bot-d");
    const botC = makeLocalBot("bot-c", ["bot-d", "bot-a"]);
    const botB = makeLocalBot("bot-b", ["bot-c", "bot-a"]);
    const botA = makeLocalBot("bot-a", ["bot-b"]);

    const rootA = memoryStore.createTask({
      title: "Root A",
      ownerBotId: botA.id,
      status: "in_progress",
    });
    const childB = memoryStore.createTask({
      title: "Child B",
      parentTaskId: rootA.taskId,
      ownerBotId: botB.id,
      status: "in_progress",
    });
    const childC = memoryStore.createTask({
      title: "Child C",
      parentTaskId: childB.taskId,
      ownerBotId: botC.id,
      status: "in_progress",
    });

    // Managed Bot B -> Bot A forms A -> B -> A cycle even with callerCurrentDepth=0
    try {
      taskService.validateDelegationTaskRefs({
        callerBot: botB,
        actorMemberId: "alice",
        actorTeams: ["core"],
        targetBotId: botA.id,
        requestedParentTaskId: childB.taskId,
        callerCurrentDepth: 0,
        callerCurrentChain: [botB.id],
      });
      expect.unreachable("Expected cycle_detected");
    } catch (err) {
      expect(err).toBeInstanceOf(DelegationTaskRefError);
      expect((err as DelegationTaskRefError).errorCode).toBe("cycle_detected");
    }

    // Managed Bot C -> Bot D forms 3rd cross-bot hop (depth 3 > 2)
    try {
      taskService.validateDelegationTaskRefs({
        callerBot: botC,
        actorMemberId: "alice",
        actorTeams: ["core"],
        targetBotId: "bot-d",
        requestedParentTaskId: childC.taskId,
        callerCurrentDepth: 0,
        callerCurrentChain: [botC.id],
      });
      expect.unreachable("Expected depth_limit_exceeded");
    } catch (err) {
      expect(err).toBeInstanceOf(DelegationTaskRefError);
      expect((err as DelegationTaskRefError).errorCode).toBe("depth_limit_exceeded");
    }

    // Human caller (callerBot=null) also blocked on cycle & depth > 2
    try {
      taskService.validateDelegationTaskRefs({
        callerBot: null,
        actorMemberId: "alice",
        targetBotId: botA.id,
        requestedParentTaskId: childB.taskId,
      });
      expect.unreachable("Expected human cycle_detected");
    } catch (err) {
      expect(err).toBeInstanceOf(DelegationTaskRefError);
      expect((err as DelegationTaskRefError).errorCode).toBe("cycle_detected");
    }

    try {
      taskService.validateDelegationTaskRefs({
        callerBot: null,
        actorMemberId: "alice",
        targetBotId: "bot-d",
        requestedParentTaskId: childC.taskId,
      });
      expect.unreachable("Expected human depth_limit_exceeded");
    } catch (err) {
      expect(err).toBeInstanceOf(DelegationTaskRefError);
      expect((err as DelegationTaskRefError).errorCode).toBe("depth_limit_exceeded");
    }
  });

  it("avoids false cycle_detected for human coordinator sibling subtasks while preserving fail-closed ancestry checks", async () => {
    const ctoBot = makeLocalBot("cto-91cc85");
    const workerBot = makeLocalBot("bot-1d4ae3");
    const coordBot = makeLocalBot("lark-c8a5d3", [ctoBot.id, workerBot.id]);
    const thirdPartyBot = makeLocalBot("bot-x", [ctoBot.id]);

    const rootTask = memoryStore.createTask({
      title: "Coordinator root",
      ownerBotId: ctoBot.id,
      requesterKind: "bot",
      requesterId: `bot:${coordBot.id}`,
      status: "in_progress",
    });

    // 1. Human coordinator thread delegating sibling subtasks under its requested root task
    const ctoSibling = taskService.validateDelegationTaskRefs({
      callerBot: coordBot,
      actorMemberId: "alice",
      actorTeams: ["core"],
      targetBotId: ctoBot.id,
      requestedParentTaskId: rootTask.taskId,
      callerCurrentDepth: 0,
      callerCurrentChain: [coordBot.id],
      isCallerInDelegationThread: false,
    });
    expect(ctoSibling).toEqual({
      spawnsChild: false,
      existingTaskId: null,
      nextDepth: 1,
      nextChain: ["lark-c8a5d3", "cto-91cc85"],
    });

    const workerSibling = taskService.validateDelegationTaskRefs({
      callerBot: coordBot,
      actorMemberId: "alice",
      actorTeams: ["core"],
      targetBotId: workerBot.id,
      requestedParentTaskId: rootTask.taskId,
      callerCurrentDepth: 0,
      callerCurrentChain: [coordBot.id],
      isCallerInDelegationThread: false,
    });
    expect(workerSibling).toEqual({
      spawnsChild: false,
      existingTaskId: null,
      nextDepth: 1,
      nextChain: ["lark-c8a5d3", "bot-1d4ae3"],
    });

    // 2. Same root task from a delegation thread must still block cto -> coord -> cto cycle
    try {
      taskService.validateDelegationTaskRefs({
        callerBot: coordBot,
        actorMemberId: "alice",
        actorTeams: ["core"],
        targetBotId: ctoBot.id,
        requestedParentTaskId: rootTask.taskId,
        callerCurrentDepth: 0,
        callerCurrentChain: [coordBot.id],
        isCallerInDelegationThread: true,
      });
      expect.unreachable("Expected delegation thread cycle_detected");
    } catch (err) {
      expect(err).toBeInstanceOf(DelegationTaskRefError);
      expect((err as DelegationTaskRefError).errorCode).toBe("cycle_detected");
    }

    // 3. Third-party bot hanging under root task (requesterId !== bot:bot-x) must merge ancestry
    try {
      taskService.validateDelegationTaskRefs({
        callerBot: thirdPartyBot,
        actorMemberId: "alice",
        actorTeams: ["core"],
        targetBotId: ctoBot.id,
        requestedParentTaskId: rootTask.taskId,
        callerCurrentDepth: 0,
        callerCurrentChain: [thirdPartyBot.id],
        isCallerInDelegationThread: false,
      });
      expect.unreachable("Expected third-party bot cycle_detected");
    } catch (err) {
      expect(err).toBeInstanceOf(DelegationTaskRefError);
      expect((err as DelegationTaskRefError).errorCode).toBe("cycle_detected");
    }

    // 4. Same-owner parent task must still merge ancestry even in a human thread
    const sameOwnerChild = memoryStore.createTask({
      title: "Coord child under CTO root",
      parentTaskId: rootTask.taskId,
      ownerBotId: coordBot.id,
      requesterKind: "bot",
      requesterId: `bot:${coordBot.id}`,
      status: "in_progress",
    });
    try {
      taskService.validateDelegationTaskRefs({
        callerBot: coordBot,
        actorMemberId: "alice",
        actorTeams: ["core"],
        targetBotId: ctoBot.id,
        requestedParentTaskId: sameOwnerChild.taskId,
        callerCurrentDepth: 0,
        callerCurrentChain: [coordBot.id],
        isCallerInDelegationThread: false,
      });
      expect.unreachable("Expected same-owner cycle_detected");
    } catch (err) {
      expect(err).toBeInstanceOf(DelegationTaskRefError);
      expect((err as DelegationTaskRefError).errorCode).toBe("cycle_detected");
    }

    // 5. ensureTaskForDelegation propagates isCallerInDelegationThread from persisted callerThread kind
    memoryStore.upsertThread({
      threadId: "thr_del_caller",
      botId: coordBot.id,
      agentId: "ag_coord_del",
      title: "Delegate · caller",
      isPrimary: false,
      createdByMemberId: "alice",
      kind: "delegation",
      createdAt: "2026-12-22T00:00:00.000Z",
      lastActivityAt: "2026-12-22T00:00:00.000Z",
    });
    memoryStore.createDelegation({
      delegationId: "del_prop_check",
      callerAgentId: "ag_coord_del",
      callerWorkspaceId: null,
      callerTitle: "Delegate · caller",
      callerBotId: coordBot.id,
      callerThreadId: "thr_del_caller",
      callerTaskId: null,
      depth: 0,
      delegationChain: [coordBot.id],
      botId: ctoBot.id,
      botName: ctoBot.name,
      botThreadId: "thr_target_del",
      botAgentId: "ag_target_del",
      actorMemberId: "alice",
      taskSummary: "Should fail cycle detection",
      intent: "task",
      mode: "async",
      status: "running",
      verdict: null,
      resultSummary: null,
      callbackDelivered: false,
      createdAt: "2026-12-22T00:00:00.000Z",
      updatedAt: "2026-12-22T00:00:00.000Z",
      completedAt: null,
    });
    await expect(
      taskService.ensureTaskForDelegation({
        delegationId: "del_prop_check",
        targetBot: ctoBot,
        taskRef: {
          requestedParentTaskId: rootTask.taskId,
        },
      }),
    ).rejects.toMatchObject({
      name: "DelegationTaskRefError",
      errorCode: "cycle_detected",
    });
  });
});

describe("Batch 3c: bot_task_list thread-scoped default, isolation, closure, and redaction", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let taskService: BotTaskService;
  let sharedTeamBot: BotDefinition;
  let secBot: BotDefinition;
  let personalAliceBot: BotDefinition;
  let personalBobBot: BotDefinition;

  const roster: TeamMemberProfile[] = [
    {
      id: "alice",
      name: "Alice",
      email: "alice@acme.example",
      teams: ["release", "fe"],
      enabled: true,
    },
    {
      id: "bob",
      name: "Bob",
      email: "bob@acme.example",
      teams: ["infra"],
      enabled: true,
    },
  ];

  const seedThread = (params: {
    threadId: string;
    botId: string;
    agentId: string;
    title: string;
    createdByMemberId: string;
    isPrimary?: boolean;
  }) => {
    memoryStore.upsertThread({
      threadId: params.threadId,
      botId: params.botId,
      agentId: params.agentId,
      title: params.title,
      isPrimary: params.isPrimary ?? false,
      kind: "human",
      titleSource: "user",
      createdByMemberId: params.createdByMemberId,
      createdAt: "2026-12-22T00:00:00.000Z",
      lastActivityAt: "2026-12-22T00:01:00.000Z",
    });
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-tasks-batch3c-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "m4",
      getRosterMembers: () => roster,
    });
    secBot = botStore.upsertBot(
      makeBot({
        id: "sec-3c",
        name: "Security 3c",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: null,
        maintainerMemberIds: ["alice", "bob"],
        primaryAgentId: "ag_sec_3c",
        allowedDelegateBotIds: [],
      }),
    );
    personalAliceBot = botStore.upsertBot(
      makeBot({
        id: "alice-priv-3c",
        name: "Alice Private 3c",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: null,
        maintainerMemberIds: [],
        primaryAgentId: "ag_alice_priv_3c",
        allowedDelegateBotIds: [],
      }),
    );
    personalBobBot = botStore.upsertBot(
      makeBot({
        id: "bob-priv-3c",
        name: "Bob Private 3c",
        scope: "personal",
        ownerMemberId: "bob",
        teamSlug: null,
        maintainerMemberIds: [],
        primaryAgentId: "ag_bob_priv_3c",
        allowedDelegateBotIds: [],
      }),
    );
    sharedTeamBot = botStore.upsertBot(
      makeBot({
        id: "shared-team-3c",
        name: "Shared Team 3c",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: null,
        maintainerMemberIds: ["alice", "bob"],
        primaryAgentId: "ag_shared_main_3c",
        allowedDelegateBotIds: [secBot.id, personalAliceBot.id],
      }),
    );
    seedThread({
      threadId: "thr_alice",
      botId: sharedTeamBot.id,
      agentId: "ag_thr_alice",
      title: "Alice Thread",
      createdByMemberId: "alice",
    });
    seedThread({
      threadId: "thr_bob",
      botId: sharedTeamBot.id,
      agentId: "ag_thr_bob",
      title: "Bob Thread",
      createdByMemberId: "bob",
    });
    seedThread({
      threadId: "thr_alice_priv",
      botId: personalAliceBot.id,
      agentId: "ag_thr_alice_priv",
      title: "ALICE PRIVATE THREAD",
      createdByMemberId: "alice",
      isPrimary: true,
    });
    seedThread({
      threadId: "thr_empty_3c",
      botId: sharedTeamBot.id,
      agentId: "ag_thr_empty_3c",
      title: "Empty Thread",
      createdByMemberId: "alice",
    });
  });

  afterEach(() => {
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("resolves default scope from thread context, agentId lookup, or mine fallback and fails fast on invalid args", async () => {
    const tAlice = memoryStore.createTask({
      title: "Alice task",
      ownerBotId: sharedTeamBot.id,
      sourceThreadId: "thr_alice",
      status: "in_progress",
    });
    const tBob = memoryStore.createTask({
      title: "Bob task",
      ownerBotId: sharedTeamBot.id,
      sourceThreadId: "thr_bob",
      status: "in_progress",
    });

    const withSourceThread = createBotTaskTools({
      bot: sharedTeamBot,
      botStore,
      botTaskService: taskService,
      sourceThreadId: "thr_alice",
    }).find((t) => t.name === "bot_task_list")!;
    // Zod schema must NOT default scope to "mine".
    expect((withSourceThread.input.parse({}) as { scope?: string }).scope).toBeUndefined();

    const defaultThreadRes = await withSourceThread.execute({ includeClosed: false, limit: 20 }, {
      paseo: undefined,
    } as never);
    expect(defaultThreadRes.isError).toBeFalsy();
    const sc1 = defaultThreadRes.structuredContent as {
      tasks: BotTaskRecord[];
      scope: string;
      threadId: string | null;
    };
    expect(sc1.scope).toBe("thread");
    expect(sc1.threadId).toBe("thr_alice");
    expect(sc1.tasks.map((t) => t.taskId)).toEqual([tAlice.taskId]);

    // Empty thread result still includes scope + threadId.
    const emptyThreadTool = createBotTaskTools({
      bot: sharedTeamBot,
      botStore,
      botTaskService: taskService,
      sourceThreadId: "thr_empty_3c",
    }).find((t) => t.name === "bot_task_list")!;
    const emptyRes = await emptyThreadTool.execute({ includeClosed: false, limit: 20 }, {
      paseo: undefined,
    } as never);
    expect(emptyRes.isError).toBeFalsy();
    expect(emptyRes.structuredContent).toEqual({
      tasks: [],
      scope: "thread",
      threadId: "thr_empty_3c",
    });

    // sourceAgentId fallback resolves via getThreadByAgentId.
    const withSourceAgent = createBotTaskTools({
      bot: sharedTeamBot,
      botStore,
      botTaskService: taskService,
      sourceAgentId: "ag_thr_bob",
    }).find((t) => t.name === "bot_task_list")!;
    const agentFallbackRes = await withSourceAgent.execute({ includeClosed: false, limit: 20 }, {
      paseo: undefined,
    } as never);
    const scAgent = agentFallbackRes.structuredContent as {
      tasks: BotTaskRecord[];
      scope: string;
      threadId: string | null;
    };
    expect(scAgent.scope).toBe("thread");
    expect(scAgent.threadId).toBe("thr_bob");
    expect(scAgent.tasks.map((t) => t.taskId)).toEqual([tBob.taskId]);

    // context.agent.id fallback resolves via getThreadByAgentId.
    const noBindingTool = createBotTaskTools({
      bot: sharedTeamBot,
      botStore,
      botTaskService: taskService,
    }).find((t) => t.name === "bot_task_list")!;
    const ctxAgentRes = await noBindingTool.execute({ includeClosed: false, limit: 20 }, {
      agent: { id: "ag_thr_alice" },
      paseo: undefined,
    } as never);
    const scCtxAgent = ctxAgentRes.structuredContent as {
      tasks: BotTaskRecord[];
      scope: string;
      threadId: string | null;
    };
    expect(scCtxAgent.scope).toBe("thread");
    expect(scCtxAgent.threadId).toBe("thr_alice");
    expect(scCtxAgent.tasks.map((t) => t.taskId)).toEqual([tAlice.taskId]);

    // No thread context falls back to "mine".
    const noCtxRes = await noBindingTool.execute({ includeClosed: false, limit: 20 }, {
      paseo: undefined,
    } as never);
    const scNoCtx = noCtxRes.structuredContent as {
      tasks: BotTaskRecord[];
      scope: string;
      threadId: string | null;
    };
    expect(scNoCtx.scope).toBe("mine");
    expect(scNoCtx.threadId).toBeNull();
    expect(scNoCtx.tasks.map((t) => t.taskId).sort()).toEqual([tAlice.taskId, tBob.taskId].sort());

    // Omitted scope + explicit threadId resolves to "thread".
    const explicitTidRes = await noBindingTool.execute(
      { threadId: "thr_bob", includeClosed: false, limit: 20 },
      { paseo: undefined } as never,
    );
    const scExplicit = explicitTidRes.structuredContent as {
      tasks: BotTaskRecord[];
      scope: string;
      threadId: string | null;
    };
    expect(scExplicit.scope).toBe("thread");
    expect(scExplicit.threadId).toBe("thr_bob");
    expect(scExplicit.tasks.map((t) => t.taskId)).toEqual([tBob.taskId]);

    // Conflicting explicit scopes with threadId fail fast.
    const mineWithTid = await noBindingTool.execute(
      { scope: "mine", threadId: "thr_alice", includeClosed: false, limit: 20 },
      { paseo: undefined } as never,
    );
    expect(mineWithTid.isError).toBe(true);

    const relatedWithTid = await noBindingTool.execute(
      { scope: "related", threadId: "thr_alice", includeClosed: false, limit: 20 },
      { paseo: undefined } as never,
    );
    expect(relatedWithTid.isError).toBe(true);

    // Explicit scope="thread" with neither context nor threadId fails fast.
    const threadNoTid = await noBindingTool.execute(
      { scope: "thread", includeClosed: false, limit: 20 },
      { paseo: undefined } as never,
    );
    expect(threadNoTid.isError).toBe(true);
  });

  it("isolates multiple human threads on a shared team bot under default scope while mine shows both", async () => {
    const tAlice = memoryStore.createTask({
      title: "Alice only",
      ownerBotId: sharedTeamBot.id,
      sourceThreadId: "thr_alice",
      status: "in_progress",
    });
    const tBob = memoryStore.createTask({
      title: "Bob only",
      ownerBotId: sharedTeamBot.id,
      sourceThreadId: "thr_bob",
      status: "waiting",
    });

    const aliceList = await taskService.listTasksForBotToolWithMeta({
      bot: sharedTeamBot,
      callerThreadId: "thr_alice",
    });
    expect(aliceList.scope).toBe("thread");
    expect(aliceList.threadId).toBe("thr_alice");
    expect(aliceList.tasks.map((t) => t.taskId)).toEqual([tAlice.taskId]);

    const bobList = await taskService.listTasksForBotToolWithMeta({
      bot: sharedTeamBot,
      callerThreadId: "thr_bob",
    });
    expect(bobList.scope).toBe("thread");
    expect(bobList.threadId).toBe("thr_bob");
    expect(bobList.tasks.map((t) => t.taskId)).toEqual([tBob.taskId]);

    const mineList = await taskService.listTasksForBotToolWithMeta({
      bot: sharedTeamBot,
      scope: "mine",
      callerThreadId: "thr_alice",
    });
    expect(mineList.scope).toBe("mine");
    expect(mineList.threadId).toBeNull();
    expect(mineList.tasks.map((t) => t.taskId).sort()).toEqual([tAlice.taskId, tBob.taskId].sort());
  });

  it("expands delegated subtrees, link continuations, status overrides, depth 6/7 cutoff, cycles, and Pass 2 fallback", async () => {
    const rootDone = memoryStore.createTask({
      title: "Done root",
      ownerBotId: sharedTeamBot.id,
      sourceThreadId: "thr_alice",
      status: "done",
    });
    const delegatedChild = memoryStore.createTask({
      title: "Delegated child",
      ownerBotId: secBot.id,
      parentTaskId: rootDone.taskId,
      requesterKind: "bot",
      requesterId: `bot:${sharedTeamBot.id}`,
      status: "in_progress",
    });
    const grandChild = memoryStore.createTask({
      title: "Grandchild",
      ownerBotId: secBot.id,
      parentTaskId: delegatedChild.taskId,
      status: "pending",
    });
    const linkedCont = memoryStore.createTask({
      title: "Linked continuation",
      ownerBotId: sharedTeamBot.id,
      status: "waiting",
      initialLinks: [
        {
          kind: "thread",
          targetId: "thr_alice",
          targetBotId: sharedTeamBot.id,
          relation: "origin",
        },
      ],
    });

    // includeClosed=false still returns active children of a done root + thread-linked continuation.
    const activeRes = await taskService.listTasksForBotToolWithMeta({
      bot: sharedTeamBot,
      callerThreadId: "thr_alice",
      includeClosed: false,
    });
    expect(activeRes.tasks.map((t) => t.taskId).sort()).toEqual(
      [delegatedChild.taskId, grandChild.taskId, linkedCont.taskId].sort(),
    );

    // Explicit statuses overrides includeClosed=false.
    const doneOnly = await taskService.listTasksForBotToolWithMeta({
      bot: sharedTeamBot,
      callerThreadId: "thr_alice",
      statuses: ["done"],
      includeClosed: false,
    });
    expect(doneOnly.tasks.map((t) => t.taskId)).toEqual([rootDone.taskId]);

    // Depth 6 hit / depth 7 truncated.
    seedThread({
      threadId: "thr_depth",
      botId: sharedTeamBot.id,
      agentId: "ag_thr_depth",
      title: "Depth thread",
      createdByMemberId: "alice",
    });
    const chain: string[] = [];
    for (let i = 0; i <= BOT_TASK_MAX_TREE_DEPTH + 1; i += 1) {
      const row = memoryStore.createTask({
        title: `Depth ${i}`,
        ownerBotId: sharedTeamBot.id,
        status: "in_progress",
        ...(i === 0 ? { sourceThreadId: "thr_depth" } : {}),
      });
      chain.push(row.taskId);
    }

    // Cycle A <-> B.
    seedThread({
      threadId: "thr_cycle_3c",
      botId: sharedTeamBot.id,
      agentId: "ag_thr_cycle_3c",
      title: "Cycle thread",
      createdByMemberId: "alice",
    });
    const cycA = memoryStore.createTask({
      title: "Cycle A",
      ownerBotId: sharedTeamBot.id,
      sourceThreadId: "thr_cycle_3c",
      status: "in_progress",
    });
    const cycB = memoryStore.createTask({
      title: "Cycle B",
      ownerBotId: sharedTeamBot.id,
      parentTaskId: cycA.taskId,
      status: "in_progress",
    });

    // Pass 2 fallback: corrupt root_task_id pointing to nonexistent row.
    seedThread({
      threadId: "thr_corrupt_root",
      botId: sharedTeamBot.id,
      agentId: "ag_thr_corrupt_root",
      title: "Corrupt root thread",
      createdByMemberId: "alice",
    });
    const corruptSeed = memoryStore.createTask({
      title: "Corrupt root seed",
      ownerBotId: sharedTeamBot.id,
      sourceThreadId: "thr_corrupt_root",
      status: "in_progress",
    });
    const corruptChild = memoryStore.createTask({
      title: "Corrupt root child",
      ownerBotId: sharedTeamBot.id,
      parentTaskId: corruptSeed.taskId,
      status: "in_progress",
    });

    const rawDb = new DatabaseSync(path.join(botStore.botsRootDir, "bots.sqlite"));
    for (let i = 1; i < chain.length; i += 1) {
      rawDb
        .prepare(`UPDATE bot_tasks SET parent_task_id = ?, root_task_id = ? WHERE task_id = ?`)
        .run(chain[i - 1]!, chain[0]!, chain[i]!);
    }
    rawDb
      .prepare(`UPDATE bot_tasks SET parent_task_id = ? WHERE task_id = ?`)
      .run(cycB.taskId, cycA.taskId);
    rawDb
      .prepare(`UPDATE bot_tasks SET root_task_id = ? WHERE task_id IN (?, ?)`)
      .run("tsk_missing_root", corruptSeed.taskId, corruptChild.taskId);
    rawDb.close();

    const depthRes = await taskService.listTasksForBotToolWithMeta({
      bot: sharedTeamBot,
      callerThreadId: "thr_depth",
      limit: 20,
    });
    const depthIds = new Set(depthRes.tasks.map((t) => t.taskId));
    expect(depthIds.has(chain[BOT_TASK_MAX_TREE_DEPTH]!)).toBe(true);
    expect(depthIds.has(chain[BOT_TASK_MAX_TREE_DEPTH + 1]!)).toBe(false);
    expect(depthRes.tasks).toHaveLength(BOT_TASK_MAX_TREE_DEPTH + 1);

    const cycleRes = await taskService.listTasksForBotToolWithMeta({
      bot: sharedTeamBot,
      callerThreadId: "thr_cycle_3c",
    });
    expect(cycleRes.tasks.map((t) => t.taskId).sort()).toEqual([cycA.taskId, cycB.taskId].sort());

    const corruptRes = await taskService.listTasksForBotToolWithMeta({
      bot: sharedTeamBot,
      callerThreadId: "thr_corrupt_root",
    });
    expect(corruptRes.tasks.map((t) => t.taskId).sort()).toEqual(
      [corruptSeed.taskId, corruptChild.taskId].sort(),
    );
  });

  it("fails closed with empty tasks for inaccessible cross-bot private threadId or missing threadId", async () => {
    memoryStore.createTask({
      title: "Alice private secret task",
      ownerBotId: personalAliceBot.id,
      sourceThreadId: "thr_alice_priv",
      status: "in_progress",
    });

    const bobTool = createBotTaskTools({
      bot: personalBobBot,
      botStore,
      botTaskService: taskService,
    }).find((t) => t.name === "bot_task_list")!;
    const bobCross = await bobTool.execute(
      { threadId: "thr_alice_priv", includeClosed: false, limit: 20 },
      { paseo: undefined } as never,
    );
    expect(bobCross.isError).toBeFalsy();
    expect(bobCross.structuredContent).toEqual({
      tasks: [],
      scope: "thread",
      threadId: "thr_alice_priv",
    });

    // Even though sharedTeamBot allowlists personalAliceBot, acting in Bob's thread fails closed.
    const teamInBobTool = createBotTaskTools({
      bot: sharedTeamBot,
      botStore,
      botTaskService: taskService,
      sourceThreadId: "thr_bob",
    }).find((t) => t.name === "bot_task_list")!;
    const teamCross = await teamInBobTool.execute(
      { threadId: "thr_alice_priv", includeClosed: false, limit: 20 },
      { paseo: undefined } as never,
    );
    expect(teamCross.isError).toBeFalsy();
    expect(teamCross.structuredContent).toEqual({
      tasks: [],
      scope: "thread",
      threadId: "thr_alice_priv",
    });

    const missingThread = await teamInBobTool.execute(
      { threadId: "thr_does_not_exist", includeClosed: false, limit: 20 },
      { paseo: undefined } as never,
    );
    expect(missingThread.isError).toBeFalsy();
    expect(missingThread.structuredContent).toEqual({
      tasks: [],
      scope: "thread",
      threadId: "thr_does_not_exist",
    });
  });

  it("redacts private subtasks, thread links, unmetDependencies, and blockedReasons inside a team bot thread", async () => {
    const bobRoot = memoryStore.createTask({
      title: "Bob visible root",
      ownerBotId: sharedTeamBot.id,
      sourceThreadId: "thr_bob",
      status: "in_progress",
      initialLinks: [
        {
          kind: "thread",
          targetId: "thr_alice_priv",
          targetBotId: personalAliceBot.id,
          relation: "observes",
          label: "ALICE PRIVATE THREAD",
        },
      ],
    });
    const privChild = memoryStore.createTask({
      title: "ALICE PRIVATE SUBTASK",
      ownerBotId: personalAliceBot.id,
      parentTaskId: bobRoot.taskId,
      requesterKind: "bot",
      requesterId: `bot:${sharedTeamBot.id}`,
      status: "blocked",
      blockedReason: "ALICE PRIVATE BLOCKER",
    });
    memoryStore.updateTask(bobRoot.taskId, {
      dependsOn: [privChild.taskId],
    });

    const teamInBobTool = createBotTaskTools({
      bot: sharedTeamBot,
      botStore,
      botTaskService: taskService,
      sourceThreadId: "thr_bob",
    }).find((t) => t.name === "bot_task_list")!;
    const res = await teamInBobTool.execute({ includeClosed: false, limit: 20 }, {
      paseo: undefined,
    } as never);
    expect(res.isError).toBeFalsy();
    const sc = res.structuredContent as {
      tasks: BotTaskRecord[];
      scope: string;
      threadId: string | null;
    };
    expect(sc.scope).toBe("thread");
    expect(sc.threadId).toBe("thr_bob");
    expect(sc.tasks.map((t) => t.taskId)).toEqual([bobRoot.taskId]);
    const hydratedRoot = sc.tasks[0]!;
    expect(hydratedRoot.unmetDependencies).toEqual([]);
    expect(hydratedRoot.progress?.subtree?.blockedReasons).toEqual([]);
    expect(hydratedRoot.links.some((l) => l.targetId === "thr_alice_priv")).toBe(false);
    expect((hydratedRoot.linkedThreads ?? []).some((t) => t.threadId === "thr_alice_priv")).toBe(
      false,
    );
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain("thr_alice_priv");
    expect(serialized).not.toContain("ALICE PRIVATE THREAD");
    expect(serialized).not.toContain("ALICE PRIVATE SUBTASK");
    expect(serialized).not.toContain("ALICE PRIVATE BLOCKER");
  });

  it("aligns prompt truncation footers and bot_task_list description on scope='thread' and scope='mine'", () => {
    const sampleTasks: BotTaskRecord[] = Array.from({ length: 5 }, (_, idx) =>
      BotTaskRecordSchema.parse({
        taskId: `tsk_prompt_${idx}`,
        rootTaskId: `tsk_prompt_${idx}`,
        parentTaskId: null,
        title: `Prompt truncation task ${idx} ${"detail-".repeat(16)}`,
        summary: "",
        status: "in_progress",
        priority: "normal",
        ownerBotId: sharedTeamBot.id,
        ownerBotName: sharedTeamBot.name,
        requesterKind: "member",
        requesterId: "alice",
        sourceThreadId: "thr_alice",
        sourceAgentId: null,
        blockedReason: null,
        openspecRef: null,
        acceptanceCriteria: [],
        autoCreated: false,
        autoCreateSource: null,
        createdAt: "2026-12-22T00:00:00.000Z",
        updatedAt: "2026-12-22T00:00:00.000Z",
        completedAt: null,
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
      }),
    );

    const normalTruncated = formatActiveBotTasksPromptBlock(sampleTasks, "thr_alice", {
      maxItems: 2,
    });
    expect(normalTruncated).toContain('call bot_task_list(scope="mine") for full list');

    const narrowTruncated = formatActiveBotTasksPromptBlock(sampleTasks, "thr_alice", {
      maxBytes: 256,
      lineMaxBytes: 256,
    });
    expect(narrowTruncated).toContain('call bot_task_list(scope="mine") for full list');

    const listTool = createBotTaskTools({
      bot: sharedTeamBot,
      botStore,
      botTaskService: taskService,
      sourceThreadId: "thr_alice",
    }).find((t) => t.name === "bot_task_list")!;
    expect(listTool.description).toContain('"thread"');
    expect(listTool.description).toContain('scope="mine"');
    expect(listTool.description).toContain('scope="related"');
    expect(listTool.description).toContain("threadId");
  });
});

describe("sourceAgentId implicit source thread binding on task creation", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let taskService: BotTaskService;
  let teamBot: BotDefinition;
  let secBot: BotDefinition;
  let personalAliceBot: BotDefinition;

  const roster: TeamMemberProfile[] = [
    {
      id: "alice",
      name: "Alice",
      email: "alice@acme.example",
      teams: ["release"],
      enabled: true,
    },
    {
      id: "carol",
      name: "Carol",
      email: "carol@acme.example",
      teams: ["release"],
      enabled: true,
    },
  ];

  const seedHumanThread = (params: {
    threadId: string;
    botId: string;
    agentId: string;
    title: string;
    createdByMemberId?: string;
    isPrimary?: boolean;
    pinnedAt?: string | null;
  }) => {
    memoryStore.upsertThread({
      threadId: params.threadId,
      botId: params.botId,
      agentId: params.agentId,
      title: params.title,
      isPrimary: params.isPrimary ?? false,
      kind: "human",
      titleSource: "user",
      pinnedAt: params.pinnedAt ?? null,
      createdByMemberId: params.createdByMemberId ?? "alice",
      createdAt: "2026-12-22T00:00:00.000Z",
      lastActivityAt: "2026-12-22T00:01:00.000Z",
    });
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-tasks-source-agent-fallback-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    teamBot = botStore.upsertBot(
      makeBot({
        id: "team-release",
        name: "Team Release",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "release",
        primaryAgentId: "ag_team_primary",
        allowedDelegateBotIds: ["sec-release"],
      }),
    );
    secBot = botStore.upsertBot(
      makeBot({
        id: "sec-release",
        name: "Sec Release",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "release",
        primaryAgentId: "ag_sec_primary",
      }),
    );
    personalAliceBot = botStore.upsertBot(
      makeBot({
        id: "alice-private",
        name: "Alice Private",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: null,
        primaryAgentId: "ag_alice_priv_primary",
      }),
    );
    taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "m4",
      getRosterMembers: () => roster,
    });
  });

  afterEach(() => {
    taskService.dispose();
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("auto-binds source_thread_id and origin link via sourceAgentId, context.agent.id, and context.agentId and reaches ready_to_archive", async () => {
    seedHumanThread({
      threadId: "thr_opt",
      botId: teamBot.id,
      agentId: "ag_opt",
      title: "Option Agent Thread",
    });
    seedHumanThread({
      threadId: "thr_ctx_nested",
      botId: teamBot.id,
      agentId: "ag_ctx_nested",
      title: "Context Agent Thread",
    });
    seedHumanThread({
      threadId: "thr_ctx_flat",
      botId: teamBot.id,
      agentId: "ag_ctx_flat",
      title: "Context AgentId Thread",
    });

    const optTool = createBotTaskTools({
      bot: teamBot,
      botStore,
      botTaskService: taskService,
      sourceAgentId: "ag_opt",
    }).find((t) => t.name === "bot_task_create")!;
    const noBindingTool = createBotTaskTools({
      bot: teamBot,
      botStore,
      botTaskService: taskService,
    }).find((t) => t.name === "bot_task_create")!;

    const cases = [
      {
        label: "options.sourceAgentId",
        tool: optTool,
        ctx: { paseo: undefined },
        threadId: "thr_opt",
        terminalStatus: "done" as const,
      },
      {
        label: "context.agent.id",
        tool: noBindingTool,
        ctx: { agent: { id: "ag_ctx_nested" }, paseo: undefined },
        threadId: "thr_ctx_nested",
        terminalStatus: "cancelled" as const,
      },
      {
        label: "context.agentId",
        tool: noBindingTool,
        ctx: { agentId: "ag_ctx_flat", paseo: undefined },
        threadId: "thr_ctx_flat",
        terminalStatus: "done" as const,
      },
    ];

    for (const c of cases) {
      const res = await c.tool.execute(
        { title: `Task via ${c.label}`, status: "pending" },
        c.ctx as never,
      );
      expect(res.isError).toBeFalsy();
      const created = (res.structuredContent as { task: BotTaskRecord }).task;
      expect(created.sourceThreadId).toBe(c.threadId);
      expect(memoryStore.getTask(created.taskId)?.sourceThreadId).toBe(c.threadId);
      const links = memoryStore.listTaskLinksForTasks([created.taskId]).get(created.taskId) ?? [];
      expect(links).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "thread",
            targetId: c.threadId,
            targetBotId: teamBot.id,
            relation: "origin",
          }),
        ]),
      );

      await taskService.updateTaskForMember({
        actorMemberId: "alice",
        taskId: created.taskId,
        status: c.terminalStatus,
      });
      const closure = memoryStore.queryThreadTaskClosures([c.threadId]).get(c.threadId);
      expect(closure?.allTasksTerminal).toBe(true);
      const thread = memoryStore.getThread(c.threadId)!;
      expect(deriveBotTaskThreadLifecycleState({ thread, allTasksTerminal: true })).toBe(
        "ready_to_archive",
      );
    }
  });

  it("never lets sourceAgentId override an explicit sourceThreadId", async () => {
    seedHumanThread({
      threadId: "thr_explicit",
      botId: teamBot.id,
      agentId: "ag_explicit",
      title: "Explicit Thread",
    });
    seedHumanThread({
      threadId: "thr_other_agent",
      botId: teamBot.id,
      agentId: "ag_other_agent",
      title: "Other Agent Thread",
    });

    const tool = createBotTaskTools({
      bot: teamBot,
      botStore,
      botTaskService: taskService,
      sourceThreadId: "thr_explicit",
      sourceAgentId: "ag_other_agent",
    }).find((t) => t.name === "bot_task_create")!;

    const res = await tool.execute({ title: "Explicit wins (bot tool)", status: "pending" }, {
      paseo: undefined,
    } as never);
    expect(res.isError).toBeFalsy();
    const botCreated = (res.structuredContent as { task: BotTaskRecord }).task;
    expect(botCreated.sourceThreadId).toBe("thr_explicit");
    const botLinks =
      memoryStore.listTaskLinksForTasks([botCreated.taskId]).get(botCreated.taskId) ?? [];
    expect(botLinks.filter((l) => l.kind === "thread").map((l) => l.targetId)).toEqual([
      "thr_explicit",
    ]);

    const memberCreated = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      title: "Explicit wins (member)",
      status: "pending",
      sourceThreadId: "thr_explicit",
      sourceAgentId: "ag_other_agent",
    });
    expect(memberCreated.task.sourceThreadId).toBe("thr_explicit");

    // Invalid / wrong-bot / paseo_archived explicit sourceThreadId with a valid sourceAgentId:
    // same-bot retains strict validation errors; cross-bot skips binding without falling back to sourceAgentId.
    seedHumanThread({
      threadId: "thr_wrong_bot_explicit",
      botId: secBot.id,
      agentId: "ag_wrong_bot_explicit",
      title: "Wrong Bot Explicit",
    });
    seedHumanThread({
      threadId: "thr_archived_explicit",
      botId: teamBot.id,
      agentId: "ag_archived_explicit",
      title: "Archived Explicit",
    });
    memoryStore.setThreadArchived(
      "thr_archived_explicit",
      true,
      "paseo_archived",
      "2026-12-22T00:05:00.000Z",
    );
    seedHumanThread({
      threadId: "thr_priv_valid_fallback",
      botId: personalAliceBot.id,
      agentId: "ag_priv_valid_fallback",
      title: "Private Valid Fallback",
    });
    seedHumanThread({
      threadId: "thr_priv_archived_explicit",
      botId: personalAliceBot.id,
      agentId: "ag_priv_archived_explicit",
      title: "Private Archived Explicit",
    });
    memoryStore.setThreadArchived(
      "thr_priv_archived_explicit",
      true,
      "paseo_archived",
      "2026-12-22T00:05:00.000Z",
    );

    const sameBotBadCases = [
      { id: "thr_missing_explicit", pattern: /not found/i },
      { id: "thr_wrong_bot_explicit", pattern: /belongs to bot/i },
      { id: "thr_archived_explicit", pattern: /archived/i },
    ];
    for (const bad of sameBotBadCases) {
      await expect(
        taskService.createTaskForMember({
          actorMemberId: "alice",
          ownerBotId: teamBot.id,
          title: `Same-bot bad explicit ${bad.id}`,
          status: "pending",
          sourceThreadId: bad.id,
          sourceAgentId: "ag_other_agent",
        }),
      ).rejects.toThrow(bad.pattern);

      const badTool = createBotTaskTools({
        bot: teamBot,
        botStore,
        botTaskService: taskService,
        sourceThreadId: bad.id,
        sourceAgentId: "ag_other_agent",
      }).find((t) => t.name === "bot_task_create")!;
      const badRes = await badTool.execute(
        { title: `Same-bot tool bad explicit ${bad.id}`, status: "pending" },
        { paseo: undefined } as never,
      );
      expect(badRes.isError).toBe(true);
      expect(badRes.text).toMatch(bad.pattern);
    }

    const crossBotBadExplicitIds = [
      "thr_missing_explicit",
      "thr_wrong_bot_explicit",
      "thr_priv_archived_explicit",
    ];
    for (const badId of crossBotBadExplicitIds) {
      const crossBadTool = createBotTaskTools({
        bot: personalAliceBot,
        botStore,
        botTaskService: taskService,
        sourceThreadId: badId,
        sourceAgentId: "ag_priv_valid_fallback",
      }).find((t) => t.name === "bot_task_create")!;
      const crossRes = await crossBadTool.execute(
        {
          title: `Cross-bot bad explicit ${badId}`,
          ownerBotId: teamBot.id,
          status: "pending",
        },
        { paseo: undefined } as never,
      );
      expect(crossRes.isError).toBeFalsy();
      const crossTask = (crossRes.structuredContent as { task: BotTaskRecord }).task;
      expect(crossTask.sourceThreadId).toBeNull();
      const crossLinks =
        memoryStore.listTaskLinksForTasks([crossTask.taskId]).get(crossTask.taskId) ?? [];
      expect(crossLinks.some((l) => l.kind === "thread")).toBe(false);
    }
  });

  it("preserves null source_thread_id, stores caller origin link, redacts private caller thread, and closes caller thread on cross-bot bot_task_create", async () => {
    seedHumanThread({
      threadId: "thr_priv_agent",
      botId: personalAliceBot.id,
      agentId: "ag_priv_agent",
      title: "ALICE SECRET AGENT THREAD",
    });
    seedHumanThread({
      threadId: "thr_priv_explicit",
      botId: personalAliceBot.id,
      agentId: "ag_priv_explicit",
      title: "ALICE SECRET EXPLICIT THREAD",
    });

    const viaAgentTool = createBotTaskTools({
      bot: personalAliceBot,
      botStore,
      botTaskService: taskService,
      sourceAgentId: "ag_priv_agent",
    }).find((t) => t.name === "bot_task_create")!;

    const viaExplicitTool = createBotTaskTools({
      bot: personalAliceBot,
      botStore,
      botTaskService: taskService,
      sourceThreadId: "thr_priv_explicit",
    }).find((t) => t.name === "bot_task_create")!;

    const cases = [
      {
        tool: viaAgentTool,
        threadId: "thr_priv_agent",
        title: "ALICE SECRET AGENT THREAD",
        taskTitle: "Cross-bot via sourceAgentId",
        terminalStatus: "done" as const,
      },
      {
        tool: viaExplicitTool,
        threadId: "thr_priv_explicit",
        title: "ALICE SECRET EXPLICIT THREAD",
        taskTitle: "Cross-bot via explicit caller sourceThreadId",
        terminalStatus: "cancelled" as const,
      },
    ];

    for (const c of cases) {
      const res = await c.tool.execute(
        { title: c.taskTitle, ownerBotId: teamBot.id, status: "pending" },
        { paseo: undefined } as never,
      );
      expect(res.isError).toBeFalsy();
      const created = (res.structuredContent as { task: BotTaskRecord }).task;
      expect(created.sourceThreadId).toBeNull();
      expect(memoryStore.getTask(created.taskId)?.sourceThreadId).toBeNull();
      const links = memoryStore.listTaskLinksForTasks([created.taskId]).get(created.taskId) ?? [];
      expect(links).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "thread",
            targetId: c.threadId,
            targetBotId: personalAliceBot.id,
            relation: "origin",
          }),
        ]),
      );

      // Carol can view teamBot tasks but must not see Alice's private caller thread id/title.
      const listForCarol = await taskService.listTasksForMember({
        actorMemberId: "carol",
        botId: teamBot.id,
        limit: 50,
      });
      expect(listForCarol.tasks.some((t) => t.taskId === created.taskId)).toBe(true);
      const listJson = JSON.stringify(listForCarol);
      expect(listJson).not.toContain(c.threadId);
      expect(listJson).not.toContain(c.title);

      const getForCarol = await taskService.getTaskForMember({
        actorMemberId: "carol",
        taskId: created.taskId,
      });
      expect(getForCarol.detail?.task.taskId).toBe(created.taskId);
      const getJson = JSON.stringify(getForCarol);
      expect(getJson).not.toContain(c.threadId);
      expect(getJson).not.toContain(c.title);

      await taskService.updateTaskForMember({
        actorMemberId: "alice",
        taskId: created.taskId,
        status: c.terminalStatus,
      });
      const closure = memoryStore.queryThreadTaskClosures([c.threadId]).get(c.threadId);
      expect(closure?.allTasksTerminal).toBe(true);
      const thread = memoryStore.getThread(c.threadId)!;
      expect(deriveBotTaskThreadLifecycleState({ thread, allTasksTerminal: true })).toBe(
        "ready_to_archive",
      );
    }
  });

  it("handles createTaskForMember and bot_task_create edge cases without misbinding or throwing", async () => {
    seedHumanThread({
      threadId: "thr_team_unique",
      botId: teamBot.id,
      agentId: "ag_team_unique",
      title: "Team Unique Thread",
    });
    seedHumanThread({
      threadId: "thr_sec_other",
      botId: secBot.id,
      agentId: "ag_sec_other",
      title: "Sec Thread",
    });
    seedHumanThread({
      threadId: "thr_paseo_arch",
      botId: teamBot.id,
      agentId: "ag_paseo_arch",
      title: "Archived Thread",
    });
    memoryStore.setThreadArchived(
      "thr_paseo_arch",
      true,
      "paseo_archived",
      "2026-12-22T00:05:00.000Z",
    );
    seedHumanThread({
      threadId: "thr_dup_1",
      botId: teamBot.id,
      agentId: "ag_dup_shared",
      title: "Dup 1",
    });
    seedHumanThread({
      threadId: "thr_dup_2",
      botId: teamBot.id,
      agentId: "ag_dup_shared",
      title: "Dup 2",
    });

    // createTaskForMember: unique same-bot thread auto-binds.
    const bound = await taskService.createTaskForMember({
      actorMemberId: "alice",
      ownerBotId: teamBot.id,
      title: "Member unique bind",
      status: "pending",
      sourceAgentId: "ag_team_unique",
    });
    expect(bound.task.sourceThreadId).toBe("thr_team_unique");
    const boundLinks =
      memoryStore.listTaskLinksForTasks([bound.task.taskId]).get(bound.task.taskId) ?? [];
    expect(boundLinks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "thread",
          targetId: "thr_team_unique",
          targetBotId: teamBot.id,
          relation: "origin",
        }),
      ]),
    );

    const invalidAgentIds = ["ag_sec_other", "ag_missing", "ag_paseo_arch", "ag_dup_shared"];
    for (const agentId of invalidAgentIds) {
      const memberRes = await taskService.createTaskForMember({
        actorMemberId: "alice",
        ownerBotId: teamBot.id,
        title: `Member invalid ${agentId}`,
        status: "pending",
        sourceAgentId: agentId,
      });
      expect(memberRes.task.sourceThreadId).toBeNull();
      const memberLinks =
        memoryStore.listTaskLinksForTasks([memberRes.task.taskId]).get(memberRes.task.taskId) ?? [];
      expect(memberLinks.some((l) => l.kind === "thread")).toBe(false);

      const createTool = createBotTaskTools({
        bot: teamBot,
        botStore,
        botTaskService: taskService,
        sourceAgentId: agentId,
      }).find((t) => t.name === "bot_task_create")!;
      const toolRes = await createTool.execute(
        { title: `Bot invalid ${agentId}`, status: "pending" },
        { paseo: undefined } as never,
      );
      expect(toolRes.isError).toBeFalsy();
      const toolTask = (toolRes.structuredContent as { task: BotTaskRecord }).task;
      expect(toolTask.sourceThreadId).toBeNull();
      const toolLinks =
        memoryStore.listTaskLinksForTasks([toolTask.taskId]).get(toolTask.taskId) ?? [];
      expect(toolLinks.some((l) => l.kind === "thread")).toBe(false);
    }
  });

  it("does not ghost-rebind a task in queryThreadTaskClosures after explicit sourceThreadId null unbind", async () => {
    seedHumanThread({
      threadId: "thr_unbind",
      botId: teamBot.id,
      agentId: "ag_unbind",
      title: "Unbind Thread",
    });

    const createTool = createBotTaskTools({
      bot: teamBot,
      botStore,
      botTaskService: taskService,
      sourceAgentId: "ag_unbind",
    }).find((t) => t.name === "bot_task_create")!;
    const res = await createTool.execute({ title: "Auto-bound then unbound", status: "pending" }, {
      paseo: undefined,
    } as never);
    expect(res.isError).toBeFalsy();
    const created = (res.structuredContent as { task: BotTaskRecord }).task;
    expect(created.sourceThreadId).toBe("thr_unbind");
    expect(memoryStore.queryThreadTaskClosures(["thr_unbind"]).get("thr_unbind")?.totalCount).toBe(
      1,
    );

    const unbound = await taskService.updateTaskForMember({
      actorMemberId: "alice",
      taskId: created.taskId,
      sourceThreadId: null,
    });
    expect(unbound.task.sourceThreadId).toBeNull();
    expect(memoryStore.getTask(created.taskId)?.sourceThreadId).toBeNull();
    expect(memoryStore.getTask(created.taskId)?.sourceAgentId).toBe("ag_unbind");
    const linksAfter =
      memoryStore.listTaskLinksForTasks([created.taskId]).get(created.taskId) ?? [];
    expect(linksAfter.some((l) => l.kind === "thread")).toBe(false);
    expect(memoryStore.queryThreadTaskClosures(["thr_unbind"]).get("thr_unbind")).toBeUndefined();
  });

  it("handles soft-archived thread probe and reopen best-effort across implicit and cross-bot paths while keeping same-bot explicit strict", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const archivedTs = "2026-12-22T00:05:00.000Z";
    const emitted: Array<{ taskId: string | null; eventKind: string; botIds: string[] }> = [];
    taskService.setOnTaskChange((ev) => {
      emitted.push({ taskId: ev.taskId, eventKind: ev.eventKind, botIds: [...ev.botIds] });
    });

    const resetSoftArchived = (
      threadId: string,
      botId: string,
      agentId: string,
      reason: "tasks_completed" | "user" | "auto_stale" = "tasks_completed",
    ) => {
      seedHumanThread({
        threadId,
        botId,
        agentId,
        title: `Soft ${threadId}`,
      });
      memoryStore.setThreadArchived(threadId, true, reason, archivedTs);
    };

    let probeBehavior:
      | "ok"
      | "confirmed_dead"
      | "transient_error"
      | "unavailable"
      | "concurrent_paseo_archived" = "ok";
    let reopenShouldThrow = false;
    taskService.setThreadReopener(
      async ({ threadIds, expectedBotId, allowedReasons, probeOnly, skipProbe }) => {
        if (probeOnly) {
          if (probeBehavior === "confirmed_dead") {
            for (const tid of threadIds) {
              memoryStore.setThreadArchived(tid, true, "paseo_archived", archivedTs);
            }
            throw new Error("confirmed_dead: underlying Paseo agent archived");
          }
          if (probeBehavior === "transient_error") {
            throw new Error("transient_error: daemon RPC timeout");
          }
          if (probeBehavior === "unavailable") {
            throw new Error("unavailable: host disconnected");
          }
          if (probeBehavior === "concurrent_paseo_archived") {
            for (const tid of threadIds) {
              memoryStore.setThreadArchived(tid, true, "paseo_archived", archivedTs);
            }
          }
          return { reopenedThreadIds: [], reopenedBotIds: [], paseoArchivedThreadIds: [] };
        }
        if (reopenShouldThrow && skipProbe) {
          throw new Error("reopen_failed: write error after task creation");
        }
        const reopenedThreadIds: string[] = [];
        const reopenedBotIds: string[] = [];
        for (const tid of threadIds) {
          const thr = memoryStore.getThread(tid);
          if (!thr || (expectedBotId && thr.botId !== expectedBotId)) continue;
          const res = memoryStore.reopenSoftArchivedThread(tid, { allowedReasons });
          if (res.reopened && res.thread) {
            reopenedThreadIds.push(tid);
            reopenedBotIds.push(res.thread.botId);
          }
        }
        return { reopenedThreadIds, reopenedBotIds, paseoArchivedThreadIds: [] };
      },
    );

    const bestEffortPaths = [
      {
        name: "createTaskForMember(sourceAgentId)",
        botId: teamBot.id,
        expectSourceThreadId: true,
        run: async (threadId: string, agentId: string, label: string) => {
          const res = await taskService.createTaskForMember({
            actorMemberId: "alice",
            ownerBotId: teamBot.id,
            title: `${label} ${threadId}`,
            status: "pending",
            sourceAgentId: agentId,
          });
          return res.task;
        },
      },
      {
        name: "same-bot bot_task_create(sourceAgentId)",
        botId: teamBot.id,
        expectSourceThreadId: true,
        run: async (threadId: string, agentId: string, label: string) => {
          const tool = createBotTaskTools({
            bot: teamBot,
            botStore,
            botTaskService: taskService,
            sourceAgentId: agentId,
          }).find((t) => t.name === "bot_task_create")!;
          const res = await tool.execute({ title: `${label} ${threadId}`, status: "pending" }, {
            paseo: undefined,
          } as never);
          expect(res.isError).toBeFalsy();
          return (res.structuredContent as { task: BotTaskRecord }).task;
        },
      },
      {
        name: "cross-bot bot_task_create(sourceAgentId)",
        botId: personalAliceBot.id,
        expectSourceThreadId: false,
        run: async (threadId: string, agentId: string, label: string) => {
          const tool = createBotTaskTools({
            bot: personalAliceBot,
            botStore,
            botTaskService: taskService,
            sourceAgentId: agentId,
          }).find((t) => t.name === "bot_task_create")!;
          const res = await tool.execute(
            { title: `${label} ${threadId}`, ownerBotId: teamBot.id, status: "pending" },
            { paseo: undefined } as never,
          );
          expect(res.isError).toBeFalsy();
          return (res.structuredContent as { task: BotTaskRecord }).task;
        },
      },
      {
        name: "cross-bot bot_task_create(explicit caller sourceThreadId)",
        botId: personalAliceBot.id,
        expectSourceThreadId: false,
        run: async (threadId: string, _agentId: string, label: string) => {
          const tool = createBotTaskTools({
            bot: personalAliceBot,
            botStore,
            botTaskService: taskService,
            sourceThreadId: threadId,
          }).find((t) => t.name === "bot_task_create")!;
          const res = await tool.execute(
            { title: `${label} ${threadId}`, ownerBotId: teamBot.id, status: "pending" },
            { paseo: undefined } as never,
          );
          expect(res.isError).toBeFalsy();
          return (res.structuredContent as { task: BotTaskRecord }).task;
        },
      },
    ];

    for (let i = 0; i < bestEffortPaths.length; i += 1) {
      const p = bestEffortPaths[i]!;

      // (a) probe succeeds -> binds and reopens post-write
      probeBehavior = "ok";
      reopenShouldThrow = false;
      const okTid = `thr_be_ok_${i}`;
      const okAid = `ag_be_ok_${i}`;
      resetSoftArchived(okTid, p.botId, okAid, "tasks_completed");
      const okTask = await p.run(okTid, okAid, "ok");
      expect(okTask.sourceThreadId).toBe(p.expectSourceThreadId ? okTid : null);
      const okLinks = memoryStore.listTaskLinksForTasks([okTask.taskId]).get(okTask.taskId) ?? [];
      expect(okLinks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "thread",
            targetId: okTid,
            targetBotId: p.botId,
            relation: "origin",
          }),
        ]),
      );
      expect(memoryStore.getThread(okTid)?.archivedAt).toBeNull();

      // (b) probe fails or thread concurrently flips to paseo_archived -> skips binding without throwing
      const failModes = [
        "confirmed_dead",
        "transient_error",
        "unavailable",
        "concurrent_paseo_archived",
      ] as const;
      for (const mode of failModes) {
        probeBehavior = mode;
        reopenShouldThrow = false;
        const failTid = `thr_be_${mode}_${i}`;
        const failAid = `ag_be_${mode}_${i}`;
        resetSoftArchived(failTid, p.botId, failAid, "user");
        const failTask = await p.run(failTid, failAid, mode);
        expect(failTask.sourceThreadId).toBeNull();
        expect(memoryStore.getTask(failTask.taskId)?.sourceThreadId).toBeNull();
        const failLinks =
          memoryStore.listTaskLinksForTasks([failTask.taskId]).get(failTask.taskId) ?? [];
        expect(failLinks.some((l) => l.kind === "thread")).toBe(false);
      }

      // (c) post-write reopen throws -> task creation still succeeds and emits created event
      probeBehavior = "ok";
      reopenShouldThrow = true;
      emitted.length = 0;
      const postFailTid = `thr_be_post_fail_${i}`;
      const postFailAid = `ag_be_post_fail_${i}`;
      resetSoftArchived(postFailTid, p.botId, postFailAid, "auto_stale");
      const postFailTask = await p.run(postFailTid, postFailAid, "post_fail");
      expect(postFailTask.sourceThreadId).toBe(p.expectSourceThreadId ? postFailTid : null);
      expect(
        emitted.some((ev) => ev.eventKind === "created" && ev.taskId === postFailTask.taskId),
      ).toBe(true);
      expect(memoryStore.getThread(postFailTid)?.archivedAt).toBe(archivedTs);
    }

    // (d) same-bot explicit sourceThreadId hitting soft-archived thread when probe fails still throws and blocks creation
    probeBehavior = "transient_error";
    reopenShouldThrow = false;
    resetSoftArchived("thr_strict_soft", teamBot.id, "ag_strict_soft", "tasks_completed");
    const taskCountBefore = memoryStore.listTasks({ includeClosed: true, limit: 200 }).totalCount;

    await expect(
      taskService.createTaskForMember({
        actorMemberId: "alice",
        ownerBotId: teamBot.id,
        title: "Strict member blocked",
        status: "pending",
        sourceThreadId: "thr_strict_soft",
      }),
    ).rejects.toThrow(/transient_error/i);

    const strictTool = createBotTaskTools({
      bot: teamBot,
      botStore,
      botTaskService: taskService,
      sourceThreadId: "thr_strict_soft",
    }).find((t) => t.name === "bot_task_create")!;
    const strictRes = await strictTool.execute(
      { title: "Strict bot tool blocked", status: "pending" },
      { paseo: undefined } as never,
    );
    expect(strictRes.isError).toBe(true);
    expect(strictRes.text).toMatch(/transient_error/i);
    expect(memoryStore.listTasks({ includeClosed: true, limit: 200 }).totalCount).toBe(
      taskCountBefore,
    );
    expect(warnSpy).toHaveBeenCalled();
  });

  it("reuses active parent tasks across agent links, dispatches, delegations, derivative review subagents, and parent threads in handleNativeCreateAgentAfter", async () => {
    const now = "2026-12-20T10:00:00.000Z";
    const earlier = "2026-12-20T09:00:00.000Z";

    // Priority A1: parent agent link (pending -> in_progress, waiting/blocked stay unchanged)
    const pendingTask = memoryStore.createTask({
      title: "Agent link pending",
      status: "pending",
      ownerBotId: teamBot.id,
      nowIso: now,
    });
    memoryStore.addTaskLink({
      taskId: pendingTask.taskId,
      kind: "agent",
      targetId: "ag_pa_pending",
      relation: "executes",
    });
    expect(
      await taskService.handleNativeCreateAgentAfter({
        id: "ag_pa_pending_child",
        title: "Worker",
        parentAgentId: "ag_pa_pending",
        background: true,
      }),
    ).toEqual({ captured: true, taskId: pendingTask.taskId, autoCreated: false });
    expect(memoryStore.getTask(pendingTask.taskId)?.status).toBe("in_progress");

    const waitingTask = memoryStore.createTask({
      title: "Agent link waiting",
      status: "waiting",
      ownerBotId: teamBot.id,
      nowIso: now,
    });
    memoryStore.addTaskLink({
      taskId: waitingTask.taskId,
      kind: "agent",
      targetId: "ag_pa_waiting",
      relation: "executes",
    });
    expect(
      await taskService.handleNativeCreateAgentAfter({
        id: "ag_pa_waiting_child",
        title: "Worker",
        parentAgentId: "ag_pa_waiting",
        background: true,
      }),
    ).toEqual({ captured: true, taskId: waitingTask.taskId, autoCreated: false });
    expect(memoryStore.getTask(waitingTask.taskId)?.status).toBe("waiting");

    // Priority A2: parent dispatch target_agent_id (without agent task link)
    const dispatchTask = memoryStore.createTask({
      title: "Dispatch parent task",
      status: "in_progress",
      ownerBotId: teamBot.id,
      nowIso: now,
    });
    memoryStore.createBotDispatch({
      dispatchId: "dsp_parent_bind_1",
      sourceBotId: teamBot.id,
      targetAgentId: "ag_pa_dispatch",
      workspaceId: "ws-pa-dsp",
      action: "create",
      taskId: dispatchTask.taskId,
      createdAt: now,
    });
    expect(
      await taskService.handleNativeCreateAgentAfter({
        id: "ag_pa_dispatch_child",
        title: "Sub-worker",
        parentAgentId: "ag_pa_dispatch",
        background: true,
      }),
    ).toEqual({ captured: true, taskId: dispatchTask.taskId, autoCreated: false });

    // Priority A3: active delegation bot_agent_id (without agent task link)
    const delTask = memoryStore.createTask({
      title: "Delegation parent task",
      status: "in_progress",
      ownerBotId: teamBot.id,
      nowIso: now,
    });
    memoryStore.upsertThread({
      threadId: "thr_del_pa_1",
      botId: teamBot.id,
      agentId: "ag_pa_delegated",
      title: "Delegate · Task",
      kind: "delegation",
      isPrimary: false,
      createdByMemberId: "alice",
      createdAt: now,
      lastActivityAt: now,
    });
    memoryStore.createDelegation({
      delegationId: "del_parent_bind_1",
      callerAgentId: "ag_caller_ext",
      callerWorkspaceId: "ws-caller",
      callerTitle: "Caller",
      botId: teamBot.id,
      botName: teamBot.name,
      botThreadId: "thr_del_pa_1",
      botAgentId: "ag_pa_delegated",
      actorMemberId: "alice",
      taskSummary: "Handle PR",
      mode: "async",
      taskId: delTask.taskId,
      status: "running",
      resultSummary: null,
      callbackDelivered: false,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    expect(
      await taskService.handleNativeCreateAgentAfter({
        id: "ag_pa_delegated_child",
        title: "Helper",
        parentAgentId: "ag_pa_delegated",
        background: true,
      }),
    ).toEqual({ captured: true, taskId: delTask.taskId, autoCreated: false });

    // Priority A4: multi-active grandchild prefers in_progress non-hook over waiting / native hook
    const grandHook = memoryStore.createTask({
      title: "Hook task",
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: true,
      autoCreateSource: "native_create_agent_hook",
      nowIso: now,
    });
    const grandWaiting = memoryStore.createTask({
      title: "Waiting non-hook",
      status: "waiting",
      ownerBotId: teamBot.id,
      autoCreated: true,
      autoCreateSource: "dispatch",
      nowIso: now,
    });
    const grandPreferred = memoryStore.createTask({
      title: "In-progress dispatch",
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: true,
      autoCreateSource: "dispatch",
      nowIso: earlier,
    });
    for (const t of [grandHook, grandWaiting, grandPreferred]) {
      memoryStore.addTaskLink({
        taskId: t.taskId,
        kind: "agent",
        targetId: "ag_pa_multi",
        relation: "executes",
      });
    }
    expect(
      await taskService.handleNativeCreateAgentAfter({
        id: "ag_pa_multi_grandchild",
        title: "Grandchild",
        parentAgentId: "ag_pa_multi",
        background: true,
      }),
    ).toEqual({ captured: true, taskId: grandPreferred.taskId, autoCreated: false });

    // Priority B: multi-active workspace binds read-only/review derivative by title or labels/metadata
    memoryStore.upsertThread({
      threadId: "thr_b2_human",
      botId: teamBot.id,
      agentId: "ag_b2_human",
      title: "Topic",
      kind: "human",
      isPrimary: false,
      createdByMemberId: "alice",
      createdAt: now,
      lastActivityAt: now,
    });
    const wsHook = memoryStore.createTask({
      title: "WS hook auto",
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: true,
      autoCreateSource: "native_create_agent_hook",
      nowIso: now,
    });
    const wsManualOlder = memoryStore.createTask({
      title: "WS manual older",
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: false,
      nowIso: earlier,
    });
    const wsManualNewer = memoryStore.createTask({
      title: "WS manual newer",
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: false,
      nowIso: now,
    });
    for (const t of [wsHook, wsManualOlder, wsManualNewer]) {
      memoryStore.addTaskLink({
        taskId: t.taskId,
        kind: "workspace",
        targetId: "ws-b2-multi",
        relation: "observes",
      });
    }
    expect(
      await taskService.handleNativeCreateAgentAfter({
        id: "ag_ws_review_en",
        title: "Code Reviewer",
        workspaceId: "ws-b2-multi",
        parentAgentId: "ag_b2_human",
        background: true,
      }),
    ).toEqual({ captured: true, taskId: wsManualNewer.taskId, autoCreated: false });
    expect(
      await taskService.handleNativeCreateAgentAfter({
        id: "ag_ws_review_zh",
        title: "独立复审",
        workspaceId: "ws-b2-multi",
        parentAgentId: "ag_b2_human",
        background: true,
      }),
    ).toEqual({ captured: true, taskId: wsManualNewer.taskId, autoCreated: false });
    expect(
      await taskService.handleNativeCreateAgentAfter({
        id: "ag_ws_review_label",
        title: "Check diff",
        workspaceId: "ws-b2-multi",
        parentAgentId: "ag_b2_human",
        labels: { "paseo.role": "readonly" },
        background: true,
      }),
    ).toEqual({ captured: true, taskId: wsManualNewer.taskId, autoCreated: false });
    expect(
      await taskService.handleNativeCreateAgentAfter({
        id: "ag_ws_review_meta",
        title: "Check diff 2",
        workspaceId: "ws-b2-multi",
        parentAgentId: "ag_b2_human",
        metadata: { readOnly: true },
        background: true,
      }),
    ).toEqual({ captured: true, taskId: wsManualNewer.taskId, autoCreated: false });

    // Priority C: parent human topic thread & delegation thread (no workspace links)
    const topicTask = memoryStore.createTask({
      title: "Topic sole task",
      status: "in_progress",
      ownerBotId: teamBot.id,
      sourceThreadId: "thr_b2_human",
      nowIso: now,
    });
    expect(
      await taskService.handleNativeCreateAgentAfter({
        id: "ag_topic_child",
        title: "Implementation worker",
        workspaceId: "ws-no-link",
        parentAgentId: "ag_b2_human",
        background: true,
      }),
    ).toEqual({ captured: true, taskId: topicTask.taskId, autoCreated: false });

    memoryStore.upsertThread({
      threadId: "thr_del_multi_c",
      botId: teamBot.id,
      agentId: "ag_del_multi_c",
      title: "Delegate · Multi",
      kind: "delegation",
      isPrimary: false,
      createdByMemberId: "alice",
      createdAt: now,
      lastActivityAt: now,
    });
    const delC1 = memoryStore.createTask({
      title: "Del C1 hook",
      status: "in_progress",
      ownerBotId: teamBot.id,
      sourceThreadId: "thr_del_multi_c",
      autoCreated: true,
      autoCreateSource: "native_create_agent_hook",
      nowIso: now,
    });
    const delC2 = memoryStore.createTask({
      title: "Del C2 manual",
      status: "in_progress",
      ownerBotId: teamBot.id,
      sourceThreadId: "thr_del_multi_c",
      autoCreated: false,
      nowIso: earlier,
    });
    expect(delC1.taskId).not.toBe(delC2.taskId);
    expect(
      await taskService.handleNativeCreateAgentAfter({
        id: "ag_del_c_child",
        title: "Worker in del thread",
        workspaceId: "ws-del-c",
        parentAgentId: "ag_del_multi_c",
        background: true,
      }),
    ).toEqual({ captured: true, taskId: delC2.taskId, autoCreated: false });

    // Priority D: terminal parent task still falls back to auto-create
    const doneParent = memoryStore.createTask({
      title: "Terminal parent",
      status: "done",
      ownerBotId: teamBot.id,
      nowIso: now,
    });
    memoryStore.addTaskLink({
      taskId: doneParent.taskId,
      kind: "agent",
      targetId: "ag_pa_terminal",
      relation: "executes",
    });
    const fallbackRes = await taskService.handleNativeCreateAgentAfter({
      id: "ag_pa_terminal_child",
      title: "New child after done",
      parentAgentId: "ag_pa_terminal",
      background: true,
    });
    expect(fallbackRes.captured).toBe(true);
    expect(fallbackRes.autoCreated).toBe(true);
    expect(fallbackRes.taskId).not.toBe(doneParent.taskId);
  });

  it("never cross-links native create_agent fallback tasks to another bot's parent task and deduplicates agent+dispatch execution links", async () => {
    const now = "2026-12-28T06:00:00.000Z";
    const botA = makeBot({ id: "bot_a_iso", scope: "team", ownerMemberId: "alice" });
    const botB = makeBot({ id: "bot_b_iso", scope: "team", ownerMemberId: "alice" });
    botStore.upsertBot(botA);
    botStore.upsertBot(botB);

    memoryStore.upsertThread({
      threadId: "thr_bot_a_parent",
      botId: botA.id,
      agentId: "ag_cross_parent",
      title: "Bot A parent",
      kind: "human",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: now,
      lastActivityAt: now,
    });
    const botBTask = memoryStore.createTask({
      title: "Bot B task",
      status: "done",
      ownerBotId: botB.id,
      sourceThreadId: "thr_bot_b_secret",
      nowIso: now,
    });
    memoryStore.addTaskLink({
      taskId: botBTask.taskId,
      kind: "agent",
      targetId: "ag_cross_parent",
      relation: "executes",
    });

    const res = await taskService.handleNativeCreateAgentAfter({
      id: "ag_cross_child",
      title: "Child under Bot A thread",
      parentAgentId: "ag_cross_parent",
      background: true,
    });
    expect(res.captured).toBe(true);
    expect(res.autoCreated).toBe(true);
    const created = memoryStore.getTask(res.taskId!);
    expect(created?.ownerBotId).toBe(botA.id);
    expect(created?.parentTaskId).toBeNull();
    expect(created?.sourceThreadId).toBe("thr_bot_a_parent");

    // Same-task agent + dispatch links targeting the same agent must count once; standalone agent still counts.
    const activeTask = memoryStore.createTask({
      title: "Active dedup task",
      status: "in_progress",
      ownerBotId: botA.id,
      nowIso: now,
    });
    memoryStore.createBotDispatch({
      dispatchId: "dsp_dedup_active",
      sourceBotId: botA.id,
      sourceThreadId: "thr_bot_a_parent",
      targetAgentId: "ag_dedup_active",
      workspaceId: "ws_dedup",
      action: "create",
      notifyOnComplete: true,
      taskId: activeTask.taskId,
      createdAt: now,
    });
    memoryStore.addTaskLink({
      taskId: activeTask.taskId,
      kind: "dispatch",
      targetId: "dsp_dedup_active",
      relation: "executes",
    });
    memoryStore.addTaskLink({
      taskId: activeTask.taskId,
      kind: "agent",
      targetId: "ag_dedup_active",
      relation: "executes",
    });
    memoryStore.addTaskLink({
      taskId: activeTask.taskId,
      kind: "agent",
      targetId: "ag_dedup_standalone",
      relation: "executes",
    });

    const failedTask = memoryStore.createTask({
      title: "Failed dedup task",
      status: "in_progress",
      ownerBotId: botA.id,
      nowIso: now,
    });
    memoryStore.createBotDispatch({
      dispatchId: "dsp_dedup_failed",
      sourceBotId: botA.id,
      sourceThreadId: "thr_bot_a_parent",
      targetAgentId: "ag_dedup_failed",
      workspaceId: "ws_dedup",
      action: "create",
      notifyOnComplete: true,
      taskId: failedTask.taskId,
      createdAt: now,
    });
    memoryStore.updateBotDispatchStatus("dsp_dedup_failed", {
      status: "failed",
      completedAt: now,
      updatedAt: now,
    });
    memoryStore.addTaskLink({
      taskId: failedTask.taskId,
      kind: "dispatch",
      targetId: "dsp_dedup_failed",
      relation: "executes",
    });
    memoryStore.addTaskLink({
      taskId: failedTask.taskId,
      kind: "agent",
      targetId: "ag_dedup_failed",
      relation: "executes",
    });

    const liveAgents = [
      { id: "ag_dedup_active", status: "running", pendingPermissions: 0, waitingOn: 0 },
      { id: "ag_dedup_standalone", status: "running", pendingPermissions: 0, waitingOn: 0 },
      { id: "ag_dedup_failed", status: "idle", pendingPermissions: 0, waitingOn: 0 },
    ];
    const mockPaseo = {
      agents: {
        list: async () => ({ entries: liveAgents }),
      },
    } as never;

    const activeDetail = await taskService.getTaskForMember({
      actorMemberId: "alice",
      taskId: activeTask.taskId,
      paseo: mockPaseo,
    });
    expect(activeDetail.detail!.task.executionSummary.activeCount).toBe(2);
    expect(activeDetail.detail!.task.progress!.execution.agentActive).toBe(2);

    const failedDetail = await taskService.getTaskForMember({
      actorMemberId: "alice",
      taskId: failedTask.taskId,
      paseo: mockPaseo,
    });
    expect(failedDetail.detail!.task.executionSummary.terminalCount).toBe(1);
    expect(failedDetail.detail!.task.executionSummary.failedCount).toBe(1);
    expect(failedDetail.detail!.task.progress!.execution.agentTerminal).toBe(1);
    expect(failedDetail.detail!.task.progress!.execution.agentFailed).toBe(1);

    const treeCache = taskService.createTreeProgressCacheForGraph();
    (
      taskService as unknown as {
        hydrateProgressForTree: (input: {
          rootIds: readonly string[];
          liveMap: Map<string, { status: string; pendingPermissions: number; waitingOn: number }>;
          cache: typeof treeCache;
        }) => void;
      }
    ).hydrateProgressForTree({
      rootIds: [failedTask.taskId],
      liveMap: new Map(liveAgents.map((a) => [a.id, a])),
      cache: treeCache,
    });
    const failedTreeNode = treeCache.get(failedTask.taskId)?.nodes[0];
    expect(failedTreeNode?.executionSummary?.failedCount).toBe(1);
    expect(treeCache.get(failedTask.taskId)?.failedByTaskId.get(failedTask.taskId)).toBe(true);
  });

  it("reconciles waiting PR deliverable tasks fail-closed with TOCTOU guards, dedup, budget cap, and zero LLM wakeups", async () => {
    const nowMs = Date.parse("2026-12-21T12:00:00.000Z");
    const nowIso = new Date(nowMs).toISOString();
    const ledgerDir = path.join(tmpDir, "pr-rec-audit");
    fs.mkdirSync(ledgerDir, { recursive: true });
    const ledger = new UsageLedger({ dataDir: ledgerDir });
    try {
      const auditEvents: Array<{ action: string; summary: string }> = [];
      const origRecordAudit = ledger.recordAuditEvent.bind(ledger);
      vi.spyOn(ledger, "recordAuditEvent").mockImplementation((input) => {
        auditEvents.push({ action: input.action, summary: input.summary });
        return origRecordAudit(input);
      });
      taskService.setUsageLedger(ledger);

      const delegationHookSpy = vi.fn();
      taskService.setDelegationTaskTransitionHook(delegationHookSpy);
      const sendSpy = vi.fn();
      const appendedCards: unknown[] = [];
      const liveEntries: Array<Record<string, unknown>> = [];

      memoryStore.upsertThread({
        threadId: "thr_pr_rec_1",
        botId: teamBot.id,
        agentId: "ag_pr_rec_thread",
        title: "PR review thread",
        kind: "human",
        isPrimary: false,
        createdByMemberId: "alice",
        createdAt: nowIso,
        lastActivityAt: nowIso,
      });

      const mockPaseo = {
        agents: {
          list: async () => ({ entries: liveEntries }),
          ref: (agentId: string) => ({
            current: () => ({ id: agentId, status: "idle", archivedAt: null }),
            send: sendSpy,
            timeline: {
              append: async (item: unknown) => {
                appendedCards.push(item);
              },
            },
          }),
        },
      };

      const addPr = (taskId: string, ref: string, createdBy = "bot:test") => {
        memoryStore.addTaskDeliverable(
          taskId,
          { kind: "pr", label: "PR", ref, createdBy },
          { actorKind: "system", actorId: createdBy, nowIso },
        );
      };

      // 1. Single merged PR -> auto done, clears blockedReason, records event + audit + timeline card, zero LLM wakeup
      const tSingleMerged = memoryStore.createTask({
        title: "Single PR merged",
        status: "waiting",
        ownerBotId: teamBot.id,
        sourceThreadId: "thr_pr_rec_1",
        blockedReason: "Waiting for PR merge",
        nowIso: "2026-12-20T01:00:00.000Z",
      });
      addPr(tSingleMerged.taskId, "https://github.com/acme/web/pull/101");

      // 2. Multi PR: 1 merged + 1 open -> stays waiting
      const tPartial = memoryStore.createTask({
        title: "Multi PR partial",
        status: "waiting",
        ownerBotId: teamBot.id,
        nowIso: "2026-12-20T01:01:00.000Z",
      });
      addPr(tPartial.taskId, "https://github.com/acme/web/pull/101"); // shared key for dedup check!
      addPr(tPartial.taskId, "https://github.com/acme/web/pull/102");

      // 3. Multi PR: all merged -> auto done with both URLs
      const tMultiMerged = memoryStore.createTask({
        title: "Multi PR all merged",
        status: "waiting",
        ownerBotId: teamBot.id,
        nowIso: "2026-12-20T01:02:00.000Z",
      });
      addPr(tMultiMerged.taskId, "https://github.com/acme/web/pull/103");
      addPr(tMultiMerged.taskId, "https://gitea.corp.io/team/api/pulls/204");

      // 4. Dirty hook: placeholder URL + real merged PR -> ignores placeholder & converges
      const tDirtyHook = memoryStore.createTask({
        title: "Dirty hook URL ignored",
        status: "waiting",
        ownerBotId: teamBot.id,
        nowIso: "2026-12-20T01:03:00.000Z",
      });
      addPr(tDirtyHook.taskId, "https://git.acme.example/acme/checkout/pull/901", "hook:ag_1");
      addPr(tDirtyHook.taskId, "https://github.com/acme/web/pull/104");

      // 5. Non-hook invalid / GitLab URL -> fail-closed
      const tGitlab = memoryStore.createTask({
        title: "GitLab fail-closed",
        status: "waiting",
        ownerBotId: teamBot.id,
        nowIso: "2026-12-20T01:04:00.000Z",
      });
      addPr(tGitlab.taskId, "https://gitlab.com/org/proj/-/merge_requests/5");
      const tInvalidNonHook = memoryStore.createTask({
        title: "Invalid non-hook fail-closed",
        status: "waiting",
        ownerBotId: teamBot.id,
        nowIso: "2026-12-20T01:05:00.000Z",
      });
      addPr(
        tInvalidNonHook.taskId,
        "https://git.acme.example/acme/checkout/pull/902",
        "member:alice",
      );

      // 6. Closed (unmerged) PR & unknown probe -> stay waiting
      const tClosed = memoryStore.createTask({
        title: "Closed unmerged",
        status: "waiting",
        ownerBotId: teamBot.id,
        nowIso: "2026-12-20T01:06:00.000Z",
      });
      addPr(tClosed.taskId, "https://github.com/acme/web/pull/105");
      const tUnknown = memoryStore.createTask({
        title: "Unknown probe",
        status: "waiting",
        ownerBotId: teamBot.id,
        nowIso: "2026-12-20T01:07:00.000Z",
      });
      addPr(tUnknown.taskId, "https://github.com/acme/web/pull/106");

      // 7. Active child task -> stays waiting
      const tActiveChild = memoryStore.createTask({
        title: "Has active child",
        status: "waiting",
        ownerBotId: teamBot.id,
        nowIso: "2026-12-20T01:08:00.000Z",
      });
      addPr(tActiveChild.taskId, "https://github.com/acme/web/pull/107");
      memoryStore.createTask({
        title: "Still running child",
        status: "in_progress",
        ownerBotId: teamBot.id,
        parentTaskId: tActiveChild.taskId,
        nowIso,
      });

      // 8. Active execution link -> stays waiting
      const tActiveExec = memoryStore.createTask({
        title: "Has running exec",
        status: "waiting",
        ownerBotId: teamBot.id,
        nowIso: "2026-12-20T01:09:00.000Z",
      });
      addPr(tActiveExec.taskId, "https://github.com/acme/web/pull/108");
      memoryStore.addTaskLink({
        taskId: tActiveExec.taskId,
        kind: "agent",
        targetId: "ag_pr_exec_running",
        relation: "executes",
      });
      liveEntries.push({ id: "ag_pr_exec_running", status: "running" });

      // 9. TOCTOU: task moved to in_progress mid-probe -> skipped
      const tToctouStatus = memoryStore.createTask({
        title: "TOCTOU status flip",
        status: "waiting",
        ownerBotId: teamBot.id,
        nowIso: "2026-12-20T01:10:00.000Z",
      });
      addPr(tToctouStatus.taskId, "https://github.com/acme/web/pull/109");

      // 10. TOCTOU: new unverified PR added mid-probe -> skipped
      const tToctouNewPr = memoryStore.createTask({
        title: "TOCTOU new PR",
        status: "waiting",
        ownerBotId: teamBot.id,
        nowIso: "2026-12-20T01:11:00.000Z",
      });
      addPr(tToctouNewPr.taskId, "https://github.com/acme/web/pull/110");

      const probedCounts = new Map<string, number>();
      const prober = async (pr: {
        canonicalKey: string;
        canonicalWebUrl: string;
        number: number;
      }) => {
        probedCounts.set(pr.canonicalKey, (probedCounts.get(pr.canonicalKey) ?? 0) + 1);
        if (pr.number === 109) {
          memoryStore.updateTask(tToctouStatus.taskId, { status: "in_progress" });
        }
        if (pr.number === 110) {
          addPr(tToctouNewPr.taskId, "https://github.com/acme/web/pull/111");
        }
        if (pr.number === 102) {
          return { state: "open" as const, canonicalWebUrl: pr.canonicalWebUrl };
        }
        if (pr.number === 105) {
          return { state: "closed" as const, canonicalWebUrl: pr.canonicalWebUrl };
        }
        if (pr.number === 106) {
          return {
            state: "unknown" as const,
            canonicalWebUrl: pr.canonicalWebUrl,
            error: "network timeout",
          };
        }
        return {
          state: "merged" as const,
          mergedAt: "2026-12-21T10:00:00Z",
          canonicalWebUrl: pr.canonicalWebUrl,
        };
      };

      // Fail-closed when liveMap unavailable (paseo null)
      const noPaseoRes = await taskService.reconcileWaitingPrTasks({
        paseo: null,
        nowMs,
        prStateProber: prober,
      });
      expect(noPaseoRes.completedTaskIds).toEqual([]);
      expect(probedCounts.size).toBe(0);

      const res = await taskService.reconcileWaitingPrTasks({
        paseo: mockPaseo as never,
        nowMs,
        prStateProber: prober,
      });

      expect(new Set(res.completedTaskIds)).toEqual(
        new Set([tSingleMerged.taskId, tMultiMerged.taskId, tDirtyHook.taskId]),
      );
      // Dedup: PR 101 shared by tSingleMerged & tPartial was probed exactly once
      expect(probedCounts.get("github.com:acme/web#101")).toBe(1);
      // Active child / running exec tasks were not probed
      expect(probedCounts.has("github.com:acme/web#107")).toBe(false);
      expect(probedCounts.has("github.com:acme/web#108")).toBe(false);

      // Completed task assertions
      const singleAfter = memoryStore.getTask(tSingleMerged.taskId)!;
      expect(singleAfter.status).toBe("done");
      expect(singleAfter.blockedReason).toBeNull();
      const singleEvents = memoryStore.listTaskEvents(tSingleMerged.taskId);
      const autoDoneEvent = singleEvents.find(
        (e) => e.actorKind === "system" && e.actorId === "pr-reconciler",
      );
      expect(autoDoneEvent?.summary).toContain("https://github.com/acme/web/pull/101");
      expect(autoDoneEvent?.summary).toContain("2026-12-21T10:00:00Z");

      const multiEvents = memoryStore.listTaskEvents(tMultiMerged.taskId);
      const multiAutoDone = multiEvents.find((e) => e.actorId === "pr-reconciler");
      expect(multiAutoDone?.summary).toContain("https://github.com/acme/web/pull/103");
      expect(multiAutoDone?.summary).toContain("https://gitea.corp.io/team/api/pulls/204");

      // Skipped tasks unchanged
      for (const stillWaiting of [
        tPartial,
        tGitlab,
        tInvalidNonHook,
        tClosed,
        tUnknown,
        tActiveChild,
        tActiveExec,
        tToctouNewPr,
      ]) {
        expect(memoryStore.getTask(stillWaiting.taskId)?.status).toBe("waiting");
      }
      expect(memoryStore.getTask(tToctouStatus.taskId)?.status).toBe("in_progress");

      // Zero LLM wakeup, audit recorded, timeline card appended for unarchived sourceThreadId
      expect(sendSpy).not.toHaveBeenCalled();
      expect(delegationHookSpy).not.toHaveBeenCalled();
      expect(auditEvents.filter((e) => e.action === "bot.task.pr_merged_auto_done")).toHaveLength(
        3,
      );
      expect(appendedCards).toHaveLength(1);

      // Budget cap: >20 unique PRs stops at MAX_UNIQUE_PRS_PER_TICK = 20
      for (let i = 0; i < 25; i += 1) {
        const bulkTask = memoryStore.createTask({
          title: `Budget PR ${i}`,
          status: "waiting",
          ownerBotId: teamBot.id,
          nowIso: `2026-12-21T0${Math.floor(i / 10)}:${String(i % 60).padStart(2, "0")}:00.000Z`,
        });
        addPr(bulkTask.taskId, `https://github.com/acme/budget/pull/${i + 1}`);
      }
      let budgetProbes = 0;
      const budgetRes = await taskService.reconcileWaitingPrTasks({
        paseo: mockPaseo as never,
        nowMs,
        prStateProber: async (pr) => {
          budgetProbes += 1;
          return { state: "open" as const, canonicalWebUrl: pr.canonicalWebUrl };
        },
      });
      expect(budgetProbes).toBe(20);
      expect(budgetRes.probedPrCount).toBe(20);
      expect(budgetRes.completedTaskIds).toEqual([]);
    } finally {
      taskService.setUsageLedger(null);
      ledger.close();
    }
  });

  it("rotates waiting PR reconciliation cursor to prevent starvation, preserves cursor on !liveMap, and avoids single-task deadlock", async () => {
    const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
    const nowIso = new Date(nowMs).toISOString();
    const mockPaseo = {
      agents: {
        list: async () => ({ entries: [] }),
        ref: (agentId: string) => ({
          current: () => ({ id: agentId, status: "idle", archivedAt: null }),
          timeline: { append: async () => {} },
        }),
      },
    };
    const addPr = (taskId: string, ref: string, itemNowIso = nowIso) => {
      memoryStore.addTaskDeliverable(
        taskId,
        { kind: "pr", label: "PR", ref, createdBy: "bot:test" },
        { actorKind: "system", actorId: "bot:test", nowIso: itemNowIso },
      );
    };
    const isoAt = (idx: number) =>
      `2026-12-20T${String(Math.floor(idx / 60)).padStart(2, "0")}:${String(idx % 60).padStart(2, "0")}:00.000Z`;

    // 1. Round-robin anti-starvation + wrap-around (24 open + 1 merged at slot 25)
    const rrTasks: Array<{ taskId: string; updatedAt: string }> = [];
    for (let i = 1; i <= 25; i += 1) {
      const taskIso = isoAt(i);
      const task = memoryStore.createTask({
        title: `RR PR ${i}`,
        status: "waiting",
        ownerBotId: teamBot.id,
        nowIso: taskIso,
      });
      addPr(task.taskId, `https://github.com/acme/rr/pull/${i}`, taskIso);
      rrTasks.push(memoryStore.getTask(task.taskId)!);
    }

    // Verify listWaitingTasksForPrReconcile legacy numeric limit & cursor options
    expect(memoryStore.listWaitingTasksForPrReconcile(5)).toHaveLength(5);
    const after20 = memoryStore.listWaitingTasksForPrReconcile({
      limit: 10,
      cursor: { updatedAt: rrTasks[19]!.updatedAt, taskId: rrTasks[19]!.taskId },
    });
    expect(after20.map((t) => t.taskId)).toEqual(rrTasks.slice(20).map((t) => t.taskId));

    const mergedPrNumbers = new Set<number>([25]);
    const tickProbed: number[] = [];
    const prober = async (pr: { canonicalWebUrl: string; number: number }) => {
      tickProbed.push(pr.number);
      if (mergedPrNumbers.has(pr.number)) {
        return {
          state: "merged" as const,
          mergedAt: "2026-12-22T10:00:00Z",
          canonicalWebUrl: pr.canonicalWebUrl,
        };
      }
      return { state: "open" as const, canonicalWebUrl: pr.canonicalWebUrl };
    };

    const tick1 = await taskService.reconcileWaitingPrTasks({
      paseo: mockPaseo as never,
      nowMs,
      prStateProber: prober,
    });
    expect(tick1.probedPrCount).toBe(20);
    expect(tick1.completedTaskIds).toEqual([]);
    expect(tickProbed).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(tickProbed).not.toContain(25);

    // 2. !liveMap must NOT advance cursor
    tickProbed.length = 0;
    const failedLiveMap = await taskService.reconcileWaitingPrTasks({
      paseo: null,
      nowMs,
      prStateProber: prober,
    });
    expect(failedLiveMap.probedPrCount).toBe(0);
    expect(failedLiveMap.completedTaskIds).toEqual([]);
    expect(tickProbed).toEqual([]);

    // Tick 2 resumes at PR 21, completes PR 25, and wraps around to PR 1..15
    const tick2 = await taskService.reconcileWaitingPrTasks({
      paseo: mockPaseo as never,
      nowMs,
      prStateProber: prober,
    });
    expect(tick2.probedPrCount).toBe(20);
    expect(tick2.completedTaskIds).toEqual([rrTasks[24]!.taskId]);
    expect(memoryStore.getTask(rrTasks[24]!.taskId)?.status).toBe("done");
    expect(tickProbed).toEqual([
      21,
      22,
      23,
      24,
      25,
      ...Array.from({ length: 15 }, (_, i) => i + 1),
    ]);

    // Tick 3 resumes at PR 16, wraps around to PR 1..11, and completes newly merged PR 1
    mergedPrNumbers.add(1);
    tickProbed.length = 0;
    const tick3 = await taskService.reconcileWaitingPrTasks({
      paseo: mockPaseo as never,
      nowMs,
      prStateProber: prober,
    });
    expect(tick3.probedPrCount).toBe(20);
    expect(tick3.completedTaskIds).toEqual([rrTasks[0]!.taskId]);
    expect(memoryStore.getTask(rrTasks[0]!.taskId)?.status).toBe("done");
    expect(tickProbed).toEqual([
      16,
      17,
      18,
      19,
      20,
      21,
      22,
      23,
      24,
      ...Array.from({ length: 11 }, (_, i) => i + 1),
    ]);

    // 3. Single task with >20 unique PRs must advance past itself to avoid deadlock
    const isolatedService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => roster,
    });
    try {
      for (const task of rrTasks) {
        if (memoryStore.getTask(task.taskId)?.status === "waiting") {
          memoryStore.updateTask(task.taskId, { status: "done" });
        }
      }
      const tMega = memoryStore.createTask({
        title: "Mega PR task",
        status: "waiting",
        ownerBotId: teamBot.id,
        nowIso: "2026-12-20T05:00:00.000Z",
      });
      for (let i = 1; i <= 22; i += 1) {
        addPr(tMega.taskId, `https://github.com/acme/mega/pull/${i}`, "2026-12-20T05:00:00.000Z");
      }
      const tNext = memoryStore.createTask({
        title: "Next normal task",
        status: "waiting",
        ownerBotId: teamBot.id,
        nowIso: "2026-12-20T05:01:00.000Z",
      });
      addPr(tNext.taskId, "https://github.com/acme/next/pull/1", "2026-12-20T05:01:00.000Z");

      const megaProbed: string[] = [];
      const megaProber = async (pr: { canonicalKey: string; canonicalWebUrl: string }) => {
        megaProbed.push(pr.canonicalKey);
        return {
          state: "merged" as const,
          mergedAt: "2026-12-22T11:00:00Z",
          canonicalWebUrl: pr.canonicalWebUrl,
        };
      };

      const megaTick1 = await isolatedService.reconcileWaitingPrTasks({
        paseo: mockPaseo as never,
        nowMs,
        prStateProber: megaProber,
      });
      expect(megaTick1.probedPrCount).toBe(20);
      expect(megaTick1.completedTaskIds).toEqual([]);
      expect(memoryStore.getTask(tMega.taskId)?.status).toBe("waiting");
      expect(memoryStore.getTask(tNext.taskId)?.status).toBe("waiting");

      megaProbed.length = 0;
      const megaTick2 = await isolatedService.reconcileWaitingPrTasks({
        paseo: mockPaseo as never,
        nowMs,
        prStateProber: megaProber,
      });
      expect(megaProbed[0]).toBe("github.com:acme/next#1");
      expect(megaTick2.completedTaskIds).toEqual([tNext.taskId]);
      expect(memoryStore.getTask(tNext.taskId)?.status).toBe("done");
    } finally {
      isolatedService.dispose();
    }
  });

  it("re-checks fresh live execution links, pending permissions, and fail-closed liveMap during PR reconcile TOCTOU", async () => {
    const nowMs = Date.parse("2026-12-22T14:00:00.000Z");
    const nowIso = new Date(nowMs).toISOString();
    let failAgentsList = false;
    const liveEntries: Array<Record<string, unknown>> = [
      { id: "ag_toctou_perm", status: "idle", pendingPermissions: [] },
    ];
    const mockPaseo = {
      agents: {
        list: async () => {
          if (failAgentsList) {
            throw new Error("agents.list unavailable during TOCTOU");
          }
          return { entries: liveEntries };
        },
        ref: (agentId: string) => ({
          current: () => ({ id: agentId, status: "idle", archivedAt: null }),
          timeline: { append: async () => {} },
        }),
      },
    };
    const addPr = (taskId: string, ref: string, itemIso: string) => {
      memoryStore.addTaskDeliverable(
        taskId,
        { kind: "pr", label: "PR", ref, createdBy: "bot:test" },
        { actorKind: "system", actorId: "bot:test", nowIso: itemIso },
      );
    };

    const tExecAdded = memoryStore.createTask({
      title: "TOCTOU new running exec",
      status: "waiting",
      ownerBotId: teamBot.id,
      nowIso: "2026-12-22T01:00:00.000Z",
    });
    addPr(tExecAdded.taskId, "https://github.com/acme/toctou/pull/1", "2026-12-22T01:00:00.000Z");

    const tPermAdded = memoryStore.createTask({
      title: "TOCTOU new pending permission",
      status: "waiting",
      ownerBotId: teamBot.id,
      nowIso: "2026-12-22T01:01:00.000Z",
    });
    addPr(tPermAdded.taskId, "https://github.com/acme/toctou/pull/2", "2026-12-22T01:01:00.000Z");
    memoryStore.addTaskLink({
      taskId: tPermAdded.taskId,
      kind: "agent",
      targetId: "ag_toctou_perm",
      relation: "executes",
    });

    const tLiveMapFail = memoryStore.createTask({
      title: "TOCTOU freshLiveMap failure",
      status: "waiting",
      ownerBotId: teamBot.id,
      nowIso: "2026-12-22T01:02:00.000Z",
    });
    addPr(tLiveMapFail.taskId, "https://github.com/acme/toctou/pull/3", "2026-12-22T01:02:00.000Z");

    const res = await taskService.reconcileWaitingPrTasks({
      paseo: mockPaseo as never,
      nowMs,
      prStateProber: async (pr) => {
        if (pr.number === 1) {
          memoryStore.addTaskLink({
            taskId: tExecAdded.taskId,
            kind: "agent",
            targetId: "ag_toctou_exec",
            relation: "executes",
          });
          liveEntries.push({ id: "ag_toctou_exec", status: "running" });
        } else if (pr.number === 2) {
          liveEntries[0] = {
            id: "ag_toctou_perm",
            status: "idle",
            pendingPermissions: [{ id: "perm_toctou_1", kind: "tool", name: "bash" }],
          };
        } else if (pr.number === 3) {
          failAgentsList = true;
        }
        return {
          state: "merged" as const,
          mergedAt: nowIso,
          canonicalWebUrl: pr.canonicalWebUrl,
        };
      },
    });

    expect(res.completedTaskIds).toEqual([]);
    expect(new Set(res.skippedTaskIds)).toEqual(
      new Set([tExecAdded.taskId, tPermAdded.taskId, tLiveMapFail.taskId]),
    );
    expect(memoryStore.getTask(tExecAdded.taskId)?.status).toBe("waiting");
    expect(memoryStore.getTask(tPermAdded.taskId)?.status).toBe("waiting");
    expect(memoryStore.getTask(tLiveMapFail.taskId)?.status).toBe("waiting");
  });

  it("deduplicates parent dispatch task IDs so >20 repeated dispatches do not shadow another active task", async () => {
    const baseMs = Date.parse("2026-12-22T15:00:00.000Z");
    const isoOffset = (sec: number) => new Date(baseMs + sec * 1000).toISOString();

    const taskB = memoryStore.createTask({
      title: "Active task B",
      status: "in_progress",
      ownerBotId: teamBot.id,
      nowIso: isoOffset(0),
    });
    const taskA = memoryStore.createTask({
      title: "Completed task A",
      status: "done",
      ownerBotId: teamBot.id,
      nowIso: isoOffset(1),
    });

    memoryStore.createBotDispatch({
      dispatchId: "dsp_flood_b",
      sourceBotId: teamBot.id,
      targetAgentId: "ag_pa_dispatch_flood",
      workspaceId: "ws-pa-flood",
      action: "create",
      taskId: taskB.taskId,
      createdAt: isoOffset(0),
    });
    for (let i = 1; i <= 25; i += 1) {
      memoryStore.createBotDispatch({
        dispatchId: `dsp_flood_a_${i}`,
        sourceBotId: teamBot.id,
        targetAgentId: "ag_pa_dispatch_flood",
        workspaceId: "ws-pa-flood",
        action: "send",
        taskId: taskA.taskId,
        createdAt: isoOffset(i),
      });
    }
    memoryStore.createBotDispatch({
      dispatchId: "dsp_flood_null",
      sourceBotId: teamBot.id,
      targetAgentId: "ag_pa_dispatch_flood",
      workspaceId: "ws-pa-flood",
      action: "send",
      taskId: null,
      createdAt: isoOffset(30),
    });

    expect(
      memoryStore.listDistinctDispatchTaskIdsByTargetAgentId("ag_pa_dispatch_flood", 100),
    ).toEqual([taskA.taskId, taskB.taskId]);
    expect(
      memoryStore.listDistinctDispatchTaskIdsByTargetAgentId("ag_pa_dispatch_flood", 1),
    ).toEqual([taskA.taskId]);

    expect(
      await taskService.handleNativeCreateAgentAfter({
        id: "ag_pa_dispatch_flood_child",
        title: "Sub-worker",
        parentAgentId: "ag_pa_dispatch_flood",
        background: true,
      }),
    ).toEqual({ captured: true, taskId: taskB.taskId, autoCreated: false });
  });

  it("reconciles orphaned delegation wrapper tasks older than 1h with fail-closed liveMap and TOCTOU re-checks", async () => {
    const nowMs = Date.parse("2026-12-23T10:00:00.000Z");
    const over1hIso = new Date(
      nowMs - BOT_TASK_DELEGATION_ORPHAN_AUTO_DONE_MS - 60_000,
    ).toISOString();
    const under1hIso = new Date(
      nowMs - BOT_TASK_DELEGATION_ORPHAN_AUTO_DONE_MS + 60_000,
    ).toISOString();
    const ledger = new UsageLedger({
      dataDir: path.join(tmpDir, "usage-orphan"),
      getRetentionDays: () => 30,
      getAuditRetentionDays: () => 90,
    });
    taskService.setUsageLedger(ledger);
    const appendedCards: unknown[] = [];
    const liveAgents = new Map<string, Record<string, unknown>>();
    let listCallCount = 0;
    let onListCall: (() => void) | null = null;
    const mockPaseo = {
      agents: {
        list: async () => {
          listCallCount += 1;
          onListCall?.();
          return { entries: Array.from(liveAgents.values()) };
        },
        ref: (agentId: string) => ({
          current: () => ({ id: agentId, status: "idle", archivedAt: null }),
          timeline: {
            append: async (item: unknown) => {
              appendedCards.push(item);
            },
          },
        }),
      },
    };

    try {
      const seedCandidate = (
        key: string,
        opts?: {
          completedAt?: string | null;
          verdict?: "approve" | "revise" | "escalate_to_user" | null;
          resultSummary?: string | null;
          taskStatus?: "in_progress" | "waiting" | "blocked";
          autoCreated?: boolean;
          autoCreateSource?: "delegation" | "delegation_caller_backfill" | null;
          agentStatus?: string;
          waitingOn?: number;
          localWaitingOn?: number;
          pendingPermissions?: Array<Record<string, unknown>>;
        },
      ) => {
        const thrId = `thr_orp_${key}`;
        const agId = `ag_orp_${key}`;
        memoryStore.upsertThread({
          threadId: thrId,
          botId: teamBot.id,
          agentId: agId,
          title: `Orphan ${key}`,
          isPrimary: false,
          createdByMemberId: "alice",
          kind: "delegation",
          createdAt: over1hIso,
          lastActivityAt: over1hIso,
        });
        liveAgents.set(agId, {
          id: agId,
          status: opts?.agentStatus ?? "idle",
          waitingOn: opts?.waitingOn ?? 0,
          localWaitingOn: opts?.localWaitingOn ?? 0,
          pendingPermissions: opts?.pendingPermissions ?? [],
        });
        const task = memoryStore.createTask({
          title: `Orphan Task ${key}`,
          ownerBotId: teamBot.id,
          sourceThreadId: thrId,
          status: opts?.taskStatus ?? "in_progress",
          autoCreated: opts?.autoCreated ?? true,
          autoCreateSource:
            opts?.autoCreateSource !== undefined ? opts.autoCreateSource : "delegation",
          nowIso: over1hIso,
        });
        const del = memoryStore.createDelegation({
          delegationId: `del_orp_${key}`,
          callerAgentId: "ag_caller_orp",
          callerWorkspaceId: "ws_1",
          callerTitle: "Caller",
          botId: teamBot.id,
          botName: teamBot.name,
          botThreadId: thrId,
          botAgentId: agId,
          actorMemberId: "alice",
          taskSummary: `Work ${key}`,
          intent: "task",
          mode: "async",
          status: "completed",
          verdict: opts?.verdict ?? null,
          resultSummary: opts?.resultSummary ?? "done",
          outcomeKind:
            (opts as { outcomeKind?: "timeout" | null } | undefined)?.outcomeKind ?? null,
          callbackDelivered: true,
          taskId: task.taskId,
          createdAt: over1hIso,
          updatedAt: over1hIso,
          completedAt: opts?.completedAt !== undefined ? opts.completedAt : over1hIso,
        });
        return { task, del, thrId, agId };
      };

      const tOk = seedCandidate("ok");
      const tRecent = seedCandidate("recent", { completedAt: under1hIso });
      const tNullCompleted = seedCandidate("nullcomp", { completedAt: null });
      const tRevise = seedCandidate("revise", { verdict: "revise" });
      const tTimeout = seedCandidate("timeout", { resultSummary: "TIMEOUT: still in progress" });
      const tDiscreteTimeout = seedCandidate("discrete_timeout", {
        resultSummary: "Delegation timed out while still in progress.",
        outcomeKind: "timeout",
      } as never);
      const tBotRunning = seedCandidate("running", { agentStatus: "running" });
      const tBotWaitingOn = seedCandidate("waitingon", { waitingOn: 1 });
      const tBotLocalWaiting = seedCandidate("localwait", { localWaitingOn: 1 });
      const tBotPerm = seedCandidate("perm", {
        pendingPermissions: [{ id: "p1", kind: "tool", name: "bash" }],
      });
      const tWaiting = seedCandidate("waiting", { taskStatus: "waiting" });
      const tManual = seedCandidate("manual", { autoCreated: false, autoCreateSource: null });

      // Fail-closed when liveMap unavailable (paseo null)
      const failClosed = await taskService.reconcileOrphanDelegationTasks({
        paseo: null,
        nowMs,
      });
      expect(failClosed.completedTaskIds).toEqual([]);
      expect(memoryStore.getTask(tOk.task.taskId)?.status).toBe("in_progress");

      // Normal run: single initial agents.list call (no per-candidate forceRefresh)
      listCallCount = 0;
      const res = await taskService.reconcileOrphanDelegationTasks({
        paseo: mockPaseo as never,
        nowMs,
      });
      expect(res.completedTaskIds).toEqual([tOk.task.taskId]);
      expect(new Set(res.skippedTaskIds)).toEqual(
        new Set([
          tBotRunning.task.taskId,
          tBotWaitingOn.task.taskId,
          tBotLocalWaiting.task.taskId,
          tBotPerm.task.taskId,
        ]),
      );
      expect(listCallCount).toBe(1);
      expect(memoryStore.getTask(tOk.task.taskId)?.status).toBe("done");
      expect(memoryStore.getTask(tTimeout.task.taskId)?.status).toBe("in_progress");
      expect(memoryStore.getTask(tDiscreteTimeout.task.taskId)?.status).toBe("in_progress");
      expect(
        taskService.buildCallerPrLinkReminder({
          delegation: tDiscreteTimeout.del,
          resultSummary: "https://github.com/org/repo/pull/99",
        }),
      ).toBeNull();
      expect(
        taskService.recordAndRemindPrLinksOnDelegationCompleted({
          delegation: tDiscreteTimeout.del,
          resultSummary: "https://github.com/org/repo/pull/99",
        }),
      ).toEqual({ addedPrUrls: [], prLinkReminder: null });
      expect(
        await taskService.maybeAutoCompleteDelegationWrapperTask({
          delegation: tDiscreteTimeout.del,
          source: "delegation_settlement",
          nowMs,
          paseo: mockPaseo as never,
        }),
      ).toEqual({
        completed: false,
        taskId: tDiscreteTimeout.task.taskId,
        reason: "timeout_summary",
      });
      expect(
        memoryStore
          .listTaskEvents(tOk.task.taskId)
          .some((e) => e.actorId === "delegation-orphan-reconciler" && e.toStatus === "done"),
      ).toBe(true);
      expect(
        ledger
          .queryAuditEvents({ limit: 20 })
          .events.some((e) => e.action === "bot.task.delegation_orphan_auto_done"),
      ).toBe(true);
      expect(appendedCards).toHaveLength(1);

      for (const stay of [
        tRecent,
        tNullCompleted,
        tRevise,
        tTimeout,
        tBotRunning,
        tBotWaitingOn,
        tBotLocalWaiting,
        tBotPerm,
        tManual,
      ]) {
        expect(memoryStore.getTask(stay.task.taskId)?.status).toBe("in_progress");
      }
      expect(memoryStore.getTask(tWaiting.task.taskId)?.status).toBe("waiting");

      // TOCTOU race: status changes to waiting while initial agents.list await is in flight -> skip
      const tToctou = seedCandidate("toctou");
      let mutated = false;
      onListCall = () => {
        if (!mutated) {
          mutated = true;
          memoryStore.updateTask(tToctou.task.taskId, { status: "waiting" });
        }
      };
      const toctouRes = await taskService.reconcileOrphanDelegationTasks({
        paseo: mockPaseo as never,
        nowMs,
      });
      onListCall = null;
      expect(toctouRes.completedTaskIds).toEqual([]);
      expect(toctouRes.skippedTaskIds).toContain(tToctou.task.taskId);
      expect(memoryStore.getTask(tToctou.task.taskId)?.status).toBe("waiting");
    } finally {
      onListCall = null;
      taskService.setUsageLedger(null);
      ledger.close();
    }
  });

  it("paginates orphan delegation reconcile with a rolling cursor, avoids starvation, refreshes liveMap after >5s post-await, and keeps list calls bounded", async () => {
    const nowMs = Date.parse("2026-12-23T14:00:00.000Z");
    const baseCompletedMs = nowMs - 3 * 60 * 60_000;
    let listCallCount = 0;
    let failList = false;
    let fakeNowMs = nowMs;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNowMs);
    let advanceOnAppendMs = 0;
    const mockPaseo = {
      agents: {
        list: async () => {
          listCallCount += 1;
          if (failList) {
            throw new Error("agents.list down");
          }
          return { entries: [] };
        },
        ref: (agentId: string) => ({
          current: () => ({ id: agentId, status: "idle", archivedAt: null }),
          timeline: {
            append: async () => {
              if (advanceOnAppendMs > 0) {
                fakeNowMs += advanceOnAppendMs;
              }
            },
          },
        }),
      },
    };

    try {
      const seed = (
        key: string,
        offsetMin: number,
        opts?: { ownerBotId?: string; withActiveChild?: boolean; withThread?: boolean },
      ) => {
        const completedIso = new Date(baseCompletedMs + offsetMin * 60_000).toISOString();
        const thrId = opts?.withThread ? `thr_pg_${key}` : null;
        if (thrId) {
          memoryStore.upsertThread({
            threadId: thrId,
            botId: teamBot.id,
            agentId: `ag_pg_${key}`,
            title: `PG ${key}`,
            isPrimary: false,
            createdByMemberId: "alice",
            kind: "delegation",
            createdAt: completedIso,
            lastActivityAt: completedIso,
          });
        }
        const task = memoryStore.createTask({
          title: `PG Orphan ${key}`,
          ownerBotId: opts?.ownerBotId ?? teamBot.id,
          sourceThreadId: thrId,
          status: "in_progress",
          autoCreated: true,
          autoCreateSource: "delegation",
          nowIso: completedIso,
        });
        memoryStore.createDelegation({
          delegationId: `del_pg_orp_${key}`,
          callerAgentId: "ag_caller_pg",
          callerWorkspaceId: "ws_1",
          callerTitle: "Caller",
          botId: teamBot.id,
          botName: teamBot.name,
          botThreadId: thrId ?? `thr_pg_none_${key}`,
          botAgentId: `ag_pg_${key}`,
          actorMemberId: "alice",
          taskSummary: `Work ${key}`,
          intent: "task",
          mode: "async",
          status: "completed",
          verdict: null,
          resultSummary: "done",
          callbackDelivered: true,
          taskId: task.taskId,
          createdAt: completedIso,
          updatedAt: completedIso,
          completedAt: completedIso,
        });
        if (opts?.withActiveChild) {
          memoryStore.createTask({
            title: `Active child ${key}`,
            parentTaskId: task.taskId,
            ownerBotId: teamBot.id,
            status: "in_progress",
            nowIso: completedIso,
          });
        }
        return task;
      };

      // 3 ineligible (active child), 1 owner_mismatch (filtered in SQL), and 1 later eligible orphan
      const blk1 = seed("blk1", 1, { withActiveChild: true });
      const blk2 = seed("blk2", 2, { withActiveChild: true });
      const blk3 = seed("blk3", 3, { withActiveChild: true });
      seed("mismatch", 4, { ownerBotId: personalAliceBot.id });
      const eligible = seed("elig", 5, { withThread: true });

      // Tick 1 with limit=2 scans blk1 & blk2 -> advances cursor past them
      listCallCount = 0;
      const tick1 = await taskService.reconcileOrphanDelegationTasks({
        paseo: mockPaseo as never,
        nowMs,
        limit: 2,
      });
      expect(tick1.completedTaskIds).toEqual([]);
      expect(tick1.skippedTaskIds).toHaveLength(2);
      expect(listCallCount).toBe(1);

      // !liveMap preserves cursor without advancing
      failList = true;
      const failedTick = await taskService.reconcileOrphanDelegationTasks({
        paseo: mockPaseo as never,
        nowMs,
        limit: 2,
      });
      expect(failedTick.completedTaskIds).toEqual([]);
      expect(failedTick.skippedTaskIds).toHaveLength(2);
      failList = false;

      // Tick 2 resumes after blk2 -> skips blk3, SQL excludes mismatch, completes eligible!
      listCallCount = 0;
      const tick2 = await taskService.reconcileOrphanDelegationTasks({
        paseo: mockPaseo as never,
        nowMs,
        limit: 2,
      });
      expect(tick2.completedTaskIds).toEqual([eligible.taskId]);
      expect(listCallCount).toBe(1);
      expect(memoryStore.getTask(eligible.taskId)?.status).toBe("done");

      // H1 wrap-around: cursor sits at elig; seed blk4 after elig and run limit=10 so tail=[blk4] wraps to head=[blk1,blk2,blk3,blk4] (deduped)
      const blk4 = seed("blk4", 6, { withActiveChild: true });
      const wrapRes = await taskService.reconcileOrphanDelegationTasks({
        paseo: mockPaseo as never,
        nowMs,
        limit: 10,
      });
      expect(wrapRes.completedTaskIds).toEqual([]);
      expect(wrapRes.skippedTaskIds).toEqual([blk4.taskId, blk1.taskId, blk2.taskId, blk3.taskId]);
      expect(new Set(wrapRes.skippedTaskIds).size).toBe(wrapRes.skippedTaskIds.length);

      // Full-table wrap resets cursor to null so next limit=2 starts again from [blk1, blk2]
      const afterReset = await taskService.reconcileOrphanDelegationTasks({
        paseo: mockPaseo as never,
        nowMs,
        limit: 2,
      });
      expect(afterReset.completedTaskIds).toEqual([]);
      expect(afterReset.skippedTaskIds).toEqual([blk1.taskId, blk2.taskId]);

      // M3: 5 skipped candidates only call agents.list once
      const isolatedSvc = new BotTaskService({
        botStore,
        memoryStore,
        getHostId: () => "mac-studio-01",
        getRosterMembers: () => roster,
      });
      seed("blk5", 7, { withActiveChild: true });
      listCallCount = 0;
      const skipRes = await isolatedSvc.reconcileOrphanDelegationTasks({
        paseo: mockPaseo as never,
        nowMs,
        limit: 10,
      });
      expect(skipRes.completedTaskIds).toEqual([]);
      expect(skipRes.skippedTaskIds).toHaveLength(5);
      expect(listCallCount).toBe(1);

      // M3: when candidate 1 completes and yields >5s, candidate 2 refreshes liveMap once
      const slow1 = seed("slow1", 8, { withThread: true });
      const slow2 = seed("slow2", 9, { withThread: true });
      listCallCount = 0;
      advanceOnAppendMs = 6_000;
      const slowRes = await isolatedSvc.reconcileOrphanDelegationTasks({
        paseo: mockPaseo as never,
        nowMs,
        limit: 10,
      });
      advanceOnAppendMs = 0;
      expect(slowRes.completedTaskIds).toEqual([slow1.taskId, slow2.taskId]);
      expect(listCallCount).toBe(2);

      // Fail-closed if refresh after >5s yield throws
      const abort1 = seed("abort1", 10, { withThread: true });
      const abort2 = seed("abort2", 11, { withThread: true });
      let callsForAbort = 0;
      const abortPaseo = {
        agents: {
          list: async () => {
            callsForAbort += 1;
            if (callsForAbort >= 2) {
              throw new Error("refresh failed");
            }
            return { entries: [] };
          },
          ref: mockPaseo.agents.ref,
        },
      };
      advanceOnAppendMs = 6_000;
      const abortRes = await isolatedSvc.reconcileOrphanDelegationTasks({
        paseo: abortPaseo as never,
        nowMs,
        limit: 10,
      });
      advanceOnAppendMs = 0;
      expect(abortRes.completedTaskIds).toEqual([abort1.taskId]);
      expect(abortRes.skippedTaskIds).toContain(abort2.taskId);
      expect(memoryStore.getTask(abort2.taskId)?.status).toBe("in_progress");

      // M1 post-abort cursor retention: resumes strictly after abort1 (completing abort2, wrapping once to blk1) instead of restarting at [blk1, blk2]
      const postAbortRes = await isolatedSvc.reconcileOrphanDelegationTasks({
        paseo: mockPaseo as never,
        nowMs,
        limit: 2,
      });
      expect(postAbortRes.completedTaskIds).toEqual([abort2.taskId]);
      expect(memoryStore.getTask(abort2.taskId)?.status).toBe("done");
      expect(postAbortRes.skippedTaskIds).toEqual([blk1.taskId]);
      isolatedSvc.dispose();
    } finally {
      advanceOnAppendMs = 0;
      nowSpy.mockRestore();
    }
  });

  it("strips trailing sentence punctuation in extractCanonicalPrUrlsFromTexts and guards target PR writeback", () => {
    const urls = extractCanonicalPrUrlsFromTexts([
      "见 https://github.com/CoDevAI-cc/paseo-team-collab/pull/91.",
      "还有 https://gitea.corp.io/team/api/pulls/42,",
      "以及 https://github.com/acme/web/pull/12;",
      "完成 https://github.com/acme/web/pull/13!",
      "确认 https://github.com/acme/web/pull/14?",
    ]);
    expect(urls.map((u) => u.canonicalWebUrl)).toEqual([
      "https://github.com/CoDevAI-cc/paseo-team-collab/pull/91",
      "https://gitea.corp.io/team/api/pulls/42",
      "https://github.com/acme/web/pull/12",
      "https://github.com/acme/web/pull/13",
      "https://github.com/acme/web/pull/14",
    ]);

    const nowIso = "2026-12-23T14:30:00.000Z";
    const callerTask = memoryStore.createTask({
      title: "Waiting parent",
      ownerBotId: teamBot.id,
      status: "waiting",
      nowIso,
    });
    const doneTarget = memoryStore.createTask({
      title: "Done target",
      ownerBotId: teamBot.id,
      status: "done",
      nowIso,
    });
    const otherOwnerTarget = memoryStore.createTask({
      title: "Other owner target",
      ownerBotId: personalAliceBot.id,
      status: "in_progress",
      nowIso,
    });
    const baseDel = {
      callerAgentId: "ag_caller_l2",
      callerWorkspaceId: "ws_1",
      callerTitle: "Caller",
      callerBotId: teamBot.id,
      callerTaskId: callerTask.taskId,
      botId: teamBot.id,
      botName: teamBot.name,
      botThreadId: "thr_l2",
      botAgentId: "ag_l2",
      actorMemberId: "alice",
      taskSummary: "Ship PR",
      intent: "task" as const,
      mode: "async" as const,
      status: "completed" as const,
      verdict: null,
      resultSummary: "Opened https://github.com/acme/web/pull/77.",
      callbackDelivered: false,
      createdAt: nowIso,
      updatedAt: nowIso,
      completedAt: nowIso,
    };

    const resDone = taskService.recordAndRemindPrLinksOnDelegationCompleted({
      delegation: { ...baseDel, delegationId: "del_l2_done", taskId: doneTarget.taskId },
      resultSummary: baseDel.resultSummary,
      nowIso,
    });
    expect(resDone.addedPrUrls).toEqual([]);
    expect(memoryStore.listTaskDeliverables(doneTarget.taskId)).toEqual([]);
    expect(resDone.prLinkReminder).toContain(`bot_task_update(taskId="${callerTask.taskId}"`);

    const resMismatch = taskService.recordAndRemindPrLinksOnDelegationCompleted({
      delegation: { ...baseDel, delegationId: "del_l2_owner", taskId: otherOwnerTarget.taskId },
      resultSummary: baseDel.resultSummary,
      nowIso,
    });
    expect(resMismatch.addedPrUrls).toEqual([]);
    expect(memoryStore.listTaskDeliverables(otherOwnerTarget.taskId)).toEqual([]);
    expect(resMismatch.prLinkReminder).toContain(`bot_task_update(taskId="${callerTask.taskId}"`);
  });

  it("keeps terminal bot_task_update idempotent without creating tasks or reopening archived threads", async () => {
    for (const archivedReason of ["tasks_completed", "user"] as const) {
      const thrId = `thr_term_${archivedReason}`;
      memoryStore.upsertThread({
        threadId: thrId,
        botId: teamBot.id,
        agentId: `ag_term_${archivedReason}`,
        title: `Archived ${archivedReason}`,
        isPrimary: false,
        createdByMemberId: "alice",
        kind: "human",
        archivedAt: "2026-12-22T00:00:00.000Z",
        archivedReason,
        createdAt: "2026-12-21T00:00:00.000Z",
        lastActivityAt: "2026-12-21T01:00:00.000Z",
      });
      const status = archivedReason === "tasks_completed" ? "done" : "cancelled";
      const task = memoryStore.createTask({
        title: `Terminal ${status}`,
        ownerBotId: teamBot.id,
        sourceThreadId: thrId,
        status,
        nowIso: "2026-12-21T02:00:00.000Z",
      });
      const originalCompletedAt = memoryStore.getTask(task.taskId)?.completedAt;
      const countBefore = memoryStore.listTasks({ includeClosed: true, limit: 100 }).totalCount;

      const updated = await taskService.updateTaskForBotTool({
        callerBot: teamBot,
        taskId: task.taskId,
        status,
        progressNote: "Late follow-up note",
        deliverablesAdd: [{ kind: "note", label: "Summary", ref: "note:late-summary" }],
      });
      expect(updated.task.taskId).toBe(task.taskId);
      expect(updated.task.status).toBe(status);
      expect(memoryStore.getTask(task.taskId)?.completedAt).toBe(originalCompletedAt);
      expect(memoryStore.listTasks({ includeClosed: true, limit: 100 }).totalCount).toBe(
        countBefore,
      );
      expect(memoryStore.getThread(thrId)?.archivedAt).toBe("2026-12-22T00:00:00.000Z");
      expect(memoryStore.getThread(thrId)?.archivedReason).toBe(archivedReason);
    }
  });

  it("returns prLinkHint from updateTaskForBotTool and bot_task_update when waiting task lacks PR deliverable", async () => {
    const tools = createBotTaskTools({
      bot: teamBot,
      botStore,
      botTaskService: taskService,
    });
    const updateTool = tools.find((t) => t.name === "bot_task_update")!;
    const toolCtx = { agent: { id: "ag_hint_test" }, paseo: undefined } as never;

    // 1. PR URL found in blockedReason
    const tBlocked = memoryStore.createTask({
      title: "Waiting on blockedReason PR",
      ownerBotId: teamBot.id,
      status: "in_progress",
    });
    const rBlocked = (await updateTool.execute(
      {
        taskId: tBlocked.taskId,
        status: "waiting",
        blockedReason: "Waiting CI on https://github.com/acme/web/pull/301.",
      },
      toolCtx,
    )) as { text: string; structuredContent: { prLinkHint?: string } };
    expect(rBlocked.text).toContain("bot_task_update");
    expect(rBlocked.structuredContent.prLinkHint).toContain("https://github.com/acme/web/pull/301");

    // 2. PR URL found in progressNote & direct child PR deliverable
    const tChild = memoryStore.createTask({
      title: "Waiting on child PR",
      ownerBotId: teamBot.id,
      status: "in_progress",
    });
    const child = memoryStore.createTask({
      title: "Child PR task",
      parentTaskId: tChild.taskId,
      ownerBotId: teamBot.id,
      status: "done",
    });
    memoryStore.addTaskDeliverable(child.taskId, {
      kind: "pr",
      label: "team/api#44",
      ref: "https://gitea.corp.io/team/api/pulls/44",
      createdBy: "bot:test",
    });
    const rChild = await taskService.updateTaskForBotTool({
      callerBot: teamBot,
      taskId: tChild.taskId,
      status: "waiting",
      progressNote: "Also ignore placeholder https://example.com/acme/web/pull/9",
    });
    expect(rChild.prLinkHint).toContain("https://gitea.corp.io/team/api/pulls/44");
    expect(rChild.prLinkHint).not.toContain("example.com");

    // 3. No hint when task already owns a canonical PR deliverable
    const tHasPr = memoryStore.createTask({
      title: "Already linked PR",
      ownerBotId: teamBot.id,
      status: "in_progress",
    });
    memoryStore.addTaskDeliverable(tHasPr.taskId, {
      kind: "pr",
      label: "acme/web#302",
      ref: "https://github.com/acme/web/pull/302",
      createdBy: "bot:test",
    });
    const rHasPr = await taskService.updateTaskForBotTool({
      callerBot: teamBot,
      taskId: tHasPr.taskId,
      status: "waiting",
      summary: "Waiting https://github.com/acme/web/pull/302",
    });
    expect(rHasPr.prLinkHint).toBeUndefined();
  });

  it("notifies waiting ancestors missing PR deliverables during reconcileWaitingPrTasks with depth cap, cycle guard, and zero auto-close", async () => {
    const nowMs = Date.parse("2026-12-23T12:00:00.000Z");
    const nowIso = new Date(nowMs).toISOString();
    const ledger = new UsageLedger({
      dataDir: path.join(tmpDir, "usage-anc"),
      getRetentionDays: () => 30,
      getAuditRetentionDays: () => 90,
    });
    taskService.setUsageLedger(ledger);
    const mockPaseo = {
      agents: {
        list: async () => ({ entries: [] }),
        ref: (agentId: string) => ({
          current: () => ({ id: agentId, status: "idle", archivedAt: null }),
          timeline: { append: async () => {} },
        }),
      },
    };
    const sendSpy = vi.fn(async () => ({ ok: true, threadId: "thr_x", agentId: "ag_x" }));
    taskService.setDispatchSender(sendSpy);

    try {
      // Chain of depth > BOT_TASK_MAX_TREE_DEPTH (extra hops wired in SQLite to bypass createTask depth cap):
      // leaf -> anc_6 -> anc_5 (waiting, HAS PR) -> anc_4 -> ... -> root_0 (beyond depth cap)
      const chain: string[] = [];
      for (let i = 0; i <= BOT_TASK_MAX_TREE_DEPTH + 1; i += 1) {
        const row = memoryStore.createTask({
          title: `Chain ${i}`,
          ownerBotId: teamBot.id,
          status: "waiting",
          nowIso: "2026-12-23T01:00:00.000Z",
        });
        chain.push(row.taskId);
      }
      const chainDb = new DatabaseSync(memoryStore.dbPath);
      const setParent = chainDb.prepare(
        `UPDATE bot_tasks SET parent_task_id = ? WHERE task_id = ?`,
      );
      for (let i = 1; i < chain.length; i += 1) {
        setParent.run(chain[i - 1]!, chain[i]!);
      }
      chainDb.close();
      const rootMostId = chain[0]!;
      const ancWithPrId = chain[chain.length - 3]!;
      const immediateParentId = chain[chain.length - 2]!;
      const leafId = chain[chain.length - 1]!;
      memoryStore.addTaskDeliverable(ancWithPrId, {
        kind: "pr",
        label: "Parent PR",
        ref: "https://github.com/acme/web/pull/500",
        createdBy: "bot:test",
      });
      memoryStore.addTaskDeliverable(leafId, {
        kind: "pr",
        label: "Leaf PR",
        ref: "https://github.com/acme/web/pull/501",
        createdBy: "bot:test",
      });

      const res = await taskService.reconcileWaitingPrTasks({
        paseo: mockPaseo as never,
        nowMs,
        prStateProber: async (pr) =>
          pr.number === 501
            ? { state: "merged", mergedAt: nowIso, canonicalWebUrl: pr.canonicalWebUrl }
            : { state: "open", canonicalWebUrl: pr.canonicalWebUrl },
      });

      expect(res.completedTaskIds).toEqual([leafId]);
      expect(res.notifiedAncestorTaskIds).toContain(immediateParentId);
      expect(res.notifiedAncestorTaskIds).not.toContain(ancWithPrId);
      // Root beyond BOT_TASK_MAX_TREE_DEPTH is not visited
      expect(res.notifiedAncestorTaskIds).not.toContain(rootMostId);
      // Ancestor stays waiting (never auto-closed) and zero LLM wakeups fired
      expect(memoryStore.getTask(immediateParentId)?.status).toBe("waiting");
      expect(sendSpy).not.toHaveBeenCalled();
      expect(
        memoryStore
          .listTaskEvents(immediateParentId)
          .some((e) => e.actorId === "pr-reconciler" && e.eventKind === "updated"),
      ).toBe(true);
      expect(
        ledger
          .queryAuditEvents({ limit: 50 })
          .events.some(
            (e) =>
              e.action === "bot.task.waiting_ancestor_missing_pr_link" &&
              e.detail?.includes(immediateParentId),
          ),
      ).toBe(true);

      // Cycle guard via direct SQLite parent_task_id cycle
      const cycA = memoryStore.createTask({
        title: "Cyc A",
        ownerBotId: teamBot.id,
        status: "waiting",
        nowIso: "2026-12-23T02:00:00.000Z",
      });
      const cycB = memoryStore.createTask({
        title: "Cyc B",
        parentTaskId: cycA.taskId,
        ownerBotId: teamBot.id,
        status: "waiting",
        nowIso: "2026-12-23T02:01:00.000Z",
      });
      const cycLeaf = memoryStore.createTask({
        title: "Cyc Leaf",
        parentTaskId: cycA.taskId,
        ownerBotId: teamBot.id,
        status: "waiting",
        nowIso: "2026-12-23T02:02:00.000Z",
      });
      const db = new DatabaseSync(memoryStore.dbPath);
      db.prepare(`UPDATE bot_tasks SET parent_task_id = ? WHERE task_id = ?`).run(
        cycB.taskId,
        cycA.taskId,
      );
      db.close();
      memoryStore.addTaskDeliverable(cycB.taskId, {
        kind: "pr",
        label: "Cycle PR",
        ref: "https://github.com/acme/web/pull/502",
        createdBy: "bot:test",
      });
      memoryStore.addTaskDeliverable(cycLeaf.taskId, {
        kind: "pr",
        label: "Leaf Cyc PR",
        ref: "https://github.com/acme/web/pull/503",
        createdBy: "bot:test",
      });
      const cycRes = await taskService.reconcileWaitingPrTasks({
        paseo: mockPaseo as never,
        nowMs,
        prStateProber: async (pr) =>
          pr.number === 503
            ? { state: "merged", mergedAt: nowIso, canonicalWebUrl: pr.canonicalWebUrl }
            : { state: "open", canonicalWebUrl: pr.canonicalWebUrl },
      });
      expect(cycRes.completedTaskIds).toEqual([cycLeaf.taskId]);
      expect(cycRes.notifiedAncestorTaskIds).toEqual([cycA.taskId]);
      expect(memoryStore.getTask(cycA.taskId)?.status).toBe("waiting");
      expect(memoryStore.getTask(cycB.taskId)?.status).toBe("waiting");
    } finally {
      taskService.setUsageLedger(null);
      ledger.close();
    }
  });

  it("derives concise delegation and caller-backfill task titles with explicit title priority and placeholder checks", async () => {
    const fakePaseo = { agents: { list: async () => ({ entries: [] }) } };
    const seedDel = (params: {
      delegationId: string;
      callerThreadId: string;
      callerThreadTitle: string;
      targetThreadId: string;
      targetAgentId: string;
      taskSummary: string;
    }) => {
      memoryStore.upsertThread({
        threadId: params.callerThreadId,
        botId: teamBot.id,
        agentId: "ag_conductor",
        title: params.callerThreadTitle,
        isPrimary: false,
        createdByMemberId: "alice",
        createdAt: "2026-12-23T00:00:00.000Z",
        lastActivityAt: "2026-12-23T00:00:00.000Z",
      });
      memoryStore.createDelegation({
        delegationId: params.delegationId,
        callerAgentId: "ag_conductor",
        callerWorkspaceId: null,
        callerTitle: params.callerThreadTitle,
        callerBotId: teamBot.id,
        callerThreadId: params.callerThreadId,
        callerTaskId: null,
        depth: 0,
        delegationChain: [teamBot.id],
        botId: secBot.id,
        botName: secBot.name,
        botThreadId: params.targetThreadId,
        botAgentId: params.targetAgentId,
        actorMemberId: "alice",
        taskSummary: params.taskSummary,
        intent: "task",
        mode: "async",
        status: "running",
        verdict: null,
        resultSummary: null,
        callbackDelivered: false,
        createdAt: "2026-12-23T00:00:00.000Z",
        updatedAt: "2026-12-23T00:00:00.000Z",
        completedAt: null,
      });
    };

    // 1. Explicit title (truncated at 60) wins for both downstream and caller-backfill tasks
    seedDel({
      delegationId: "del_concise_1",
      callerThreadId: "thr_caller_placeholder",
      callerThreadTitle: `${teamBot.name} · #1`,
      targetThreadId: "thr_del_concise_1",
      targetAgentId: "ag_sec_concise_1",
      taskSummary: "Fallback task summary",
    });
    const out1 = await taskService.ensureTaskForDelegation({
      delegationId: "del_concise_1",
      targetBot: secBot,
      taskContent: {
        title: `  显式\n${"x".repeat(70)}  `,
      },
      callerBackfill: { enabled: true },
      paseo: fakePaseo as never,
    });
    const expected60 = `显式 ${"x".repeat(56)}…`;
    expect(out1.task.title).toBe(expected60);
    expect(memoryStore.getTask(out1.callerTaskId!)?.title).toBe(expected60);

    // 2. Derived title (<= 40 code points) when explicit title omitted & caller thread is Delegate · / Auto ·
    seedDel({
      delegationId: "del_concise_2",
      callerThreadId: "thr_caller_del_prefix",
      callerThreadTitle: "Delegate · Lead · Old",
      targetThreadId: "thr_del_concise_2",
      targetAgentId: "ag_sec_concise_2",
      taskSummary: "Fallback summary",
    });
    const out2 = await taskService.ensureTaskForDelegation({
      delegationId: "del_concise_2",
      targetBot: secBot,
      taskContent: {
        rawTask: "---\n## [P1] 排查 `bot-delegation.ts` 超时问题。\n细节",
      },
      callerBackfill: { enabled: true },
      paseo: fakePaseo as never,
    });
    expect(out2.task.title).toBe("P1 排查 bot-delegation.ts 超时问题");
    expect(memoryStore.getTask(out2.callerTaskId!)?.title).toBe(
      "P1 排查 bot-delegation.ts 超时问题",
    );

    // 3. Truncates derived task titles at 40 code points and preserves non-placeholder caller thread title
    const longTaskText = "Fix all failing integration tests across the entire distributed runner";
    seedDel({
      delegationId: "del_concise_3",
      callerThreadId: "thr_caller_named",
      callerThreadTitle: "Release Readiness",
      targetThreadId: "thr_del_concise_3",
      targetAgentId: "ag_sec_concise_3",
      taskSummary: longTaskText,
    });
    const out3 = await taskService.ensureTaskForDelegation({
      delegationId: "del_concise_3",
      targetBot: secBot,
      callerBackfill: { enabled: true },
      paseo: fakePaseo as never,
    });
    expect(Array.from(out3.task.title)).toHaveLength(40);
    expect(out3.task.title.endsWith("…")).toBe(true);
    expect(memoryStore.getTask(out3.callerTaskId!)?.title).toBe("Release Readiness");
  });

  it("enforces narrowed ensureTaskFor* lookups, explicit missing-record errors, hook notifications, and handoff reuse", async () => {
    const fakePaseo = { agents: { list: async () => ({ entries: [] }) } };

    // 1. Missing dispatchId / delegationId fail explicitly
    await expect(
      taskService.ensureTaskForDispatch({
        bot: teamBot,
        dispatchId: "dsp_missing",
        promptPreview: "Should fail",
        paseo: fakePaseo as never,
      }),
    ).rejects.toThrow("Dispatch 'dsp_missing' not found.");
    await expect(
      taskService.ensureTaskForDelegation({
        delegationId: "del_missing",
        targetBot: secBot,
        paseo: fakePaseo as never,
      }),
    ).rejects.toThrow("Delegation 'del_missing' not found.");

    // 2. ensureTaskForDispatch resolves taskId from bot_dispatches and preserves promptPreview beyond 240 chars
    const longPrompt = `${"A".repeat(420)} tail-marker`;
    const dispLong = memoryStore.createBotDispatch({
      sourceBotId: teamBot.id,
      sourceThreadId: null,
      targetAgentId: "ag_long_prompt",
      workspaceId: "ws-long",
      action: "create",
      promptPreview: longPrompt,
    });
    expect(dispLong.promptPreview.length).toBeLessThanOrEqual(240);
    const createdFromLong = await taskService.ensureTaskForDispatch({
      bot: teamBot,
      dispatchId: dispLong.dispatchId,
      promptPreview: longPrompt,
      paseo: fakePaseo as never,
    });
    expect(createdFromLong.autoCreated).toBe(true);
    expect(createdFromLong.task.summary).toContain("tail-marker");

    const requestedTask = memoryStore.createTask({
      title: "Explicit dispatch task",
      status: "waiting",
      ownerBotId: teamBot.id,
      autoCreated: false,
    });
    const dispExplicit = memoryStore.createBotDispatch({
      sourceBotId: teamBot.id,
      sourceThreadId: null,
      targetAgentId: "ag_explicit_disp",
      workspaceId: "ws-explicit",
      action: "send",
      taskId: requestedTask.taskId,
      promptPreview: "Resume explicit task",
    });
    const reusedExplicit = await taskService.ensureTaskForDispatch({
      bot: teamBot,
      dispatchId: dispExplicit.dispatchId,
      promptPreview: "Resume explicit task",
      paseo: fakePaseo as never,
    });
    expect(reusedExplicit.autoCreated).toBe(false);
    expect(reusedExplicit.taskId).toBe(requestedTask.taskId);
    expect(reusedExplicit.task.status).toBe("in_progress");

    // 2b. ensureTaskForDispatch recovers max_escalation_steps_reached blocked tasks but preserves manual blocks
    const autoBlockedTask = memoryStore.createTask({
      title: "Auto-blocked task",
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: false,
    });
    const autoBlockMsg = `Escalation step limit reached for task '${autoBlockedTask.taskId}' (1/1); blocked for human intervention.`;
    memoryStore.updateTask(autoBlockedTask.taskId, {
      status: "blocked",
      blockedReason: autoBlockMsg,
      eventKind: "status_changed",
      eventActorKind: "system",
      eventActorId: `bot:${teamBot.id}`,
      eventSummary: autoBlockMsg,
      eventDetailJson: JSON.stringify({
        routingEvent: "escalation_blocked",
        reason: "max_escalation_steps_reached",
      }),
    });
    const dispRecoverAuto = memoryStore.createBotDispatch({
      sourceBotId: teamBot.id,
      sourceThreadId: null,
      targetAgentId: "ag_recover_auto",
      workspaceId: "ws-explicit",
      action: "create",
      taskId: autoBlockedTask.taskId,
      promptPreview: "Continue review",
    });
    const recoveredAutoRes = await taskService.ensureTaskForDispatch({
      bot: teamBot,
      dispatchId: dispRecoverAuto.dispatchId,
      promptPreview: "Continue review",
      paseo: fakePaseo as never,
    });
    expect(recoveredAutoRes.task.status).toBe("in_progress");
    expect(recoveredAutoRes.task.blockedReason).toBeNull();

    const manualBlockedTask = memoryStore.createTask({
      title: "Manual-blocked task",
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: false,
    });
    memoryStore.updateTask(manualBlockedTask.taskId, {
      status: "blocked",
      blockedReason: "Waiting on product sign-off",
      eventKind: "status_changed",
      eventActorKind: "member",
      eventActorId: "alice",
      eventSummary: "Waiting on product sign-off",
    });
    const dispKeepManual = memoryStore.createBotDispatch({
      sourceBotId: teamBot.id,
      sourceThreadId: null,
      targetAgentId: "ag_keep_manual",
      workspaceId: "ws-explicit",
      action: "create",
      taskId: manualBlockedTask.taskId,
      promptPreview: "Unrelated follow-up",
    });
    const keptManualRes = await taskService.ensureTaskForDispatch({
      bot: teamBot,
      dispatchId: dispKeepManual.dispatchId,
      promptPreview: "Unrelated follow-up",
      paseo: fakePaseo as never,
    });
    expect(keptManualRes.task.status).toBe("blocked");
    expect(keptManualRes.task.blockedReason).toBe("Waiting on product sign-off");

    // 2c. ensureTaskForDispatch implicit reused branch (no dispatch.taskId, linked by agent)
    const implicitBlockedTask = memoryStore.createTask({
      title: "Implicit reused auto-blocked task",
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: false,
      initialLinks: [
        {
          kind: "agent",
          targetId: "ag_implicit_reused",
          workspaceId: "ws-explicit",
          targetBotId: teamBot.id,
        },
      ],
    });
    const implicitBlockMsg = `Escalation step limit reached for task '${implicitBlockedTask.taskId}' (1/1); blocked for human intervention.`;
    memoryStore.updateTask(implicitBlockedTask.taskId, {
      status: "blocked",
      blockedReason: implicitBlockMsg,
      eventKind: "status_changed",
      eventActorKind: "system",
      eventActorId: `bot:${teamBot.id}`,
      eventSummary: implicitBlockMsg,
      eventDetailJson: JSON.stringify({
        routingEvent: "escalation_blocked",
        reason: "max_escalation_steps_reached",
      }),
    });
    const dispImplicitReuse = memoryStore.createBotDispatch({
      sourceBotId: teamBot.id,
      sourceThreadId: null,
      targetAgentId: "ag_implicit_reused",
      workspaceId: "ws-explicit",
      action: "send",
      promptPreview: "Continue on linked task",
    });
    const implicitReusedRes = await taskService.ensureTaskForDispatch({
      bot: teamBot,
      dispatchId: dispImplicitReuse.dispatchId,
      promptPreview: "Continue on linked task",
      paseo: fakePaseo as never,
    });
    expect(implicitReusedRes.autoCreated).toBe(false);
    expect(implicitReusedRes.taskId).toBe(implicitBlockedTask.taskId);
    expect(implicitReusedRes.task.status).toBe("in_progress");
    expect(implicitReusedRes.task.blockedReason).toBeNull();

    // 3. ensureTaskForDelegation triggers setBotTaskTurnMutatedHook & applies parentDelegationCallerBotId
    const mutated: Array<{ agentId: string; taskId: string }> = [];
    taskService.setBotTaskTurnMutatedHook((agentId, taskId) => {
      mutated.push({ agentId, taskId });
    });
    try {
      memoryStore.upsertThread({
        threadId: "thr_del_nested_caller",
        botId: teamBot.id,
        agentId: "ag_nested_caller",
        title: "Delegate · Nested",
        isPrimary: false,
        kind: "delegation",
        createdByMemberId: "alice",
        createdAt: "2026-12-23T00:00:00.000Z",
        lastActivityAt: "2026-12-23T00:00:00.000Z",
      });
      memoryStore.createDelegation({
        delegationId: "del_nested_hook",
        callerAgentId: "ag_nested_caller",
        callerWorkspaceId: null,
        callerTitle: "Delegate · Nested",
        callerBotId: teamBot.id,
        callerThreadId: "thr_del_nested_caller",
        callerTaskId: null,
        depth: 1,
        delegationChain: ["root-bot", teamBot.id],
        botId: secBot.id,
        botName: secBot.name,
        botThreadId: "thr_del_nested_target",
        botAgentId: "ag_nested_target",
        actorMemberId: "alice",
        taskSummary: "Nested delegation backfill",
        intent: "task",
        mode: "async",
        status: "running",
        verdict: null,
        resultSummary: null,
        callbackDelivered: false,
        createdAt: "2026-12-23T00:00:00.000Z",
        updatedAt: "2026-12-23T00:00:00.000Z",
        completedAt: null,
      });
      const nestedOut = await taskService.ensureTaskForDelegation({
        delegationId: "del_nested_hook",
        targetBot: secBot,
        callerBackfill: {
          enabled: true,
          parentDelegationCallerBotId: "root-bot",
          resolution: "auto_backfilled_empty",
        },
        paseo: fakePaseo as never,
      });
      expect(nestedOut.callerTaskAutoCreated).toBe(true);
      expect(mutated).toEqual([{ agentId: "ag_nested_caller", taskId: nestedOut.callerTaskId! }]);
      const callerTaskRow = memoryStore.getTask(nestedOut.callerTaskId!);
      expect(callerTaskRow?.requesterKind).toBe("bot");
      expect(callerTaskRow?.requesterId).toBe("bot:root-bot");
    } finally {
      taskService.setBotTaskTurnMutatedHook(null);
    }

    // 4. ensureTaskForHandoff reuses requestedTaskId and falls back to "teammate" when targetLabel omitted
    const handoffExisting = memoryStore.createTask({
      title: "Handoff target task",
      status: "in_progress",
      ownerBotId: teamBot.id,
      autoCreated: false,
    });
    const hoReused = await taskService.ensureTaskForHandoff({
      bot: teamBot,
      sourceThreadId: null,
      handoff: {
        workspaceId: "ws-ho-1",
        handoffId: "ho_reuse",
        targetLabel: "platform-team",
        summary: "Hand off to platform team",
      },
      requestedTaskId: handoffExisting.taskId,
      paseo: fakePaseo as never,
    });
    expect(hoReused.autoCreated).toBe(false);
    expect(hoReused.task.status).toBe("waiting");
    expect(hoReused.task.blockedReason).toBe("Handed off to platform-team");

    const hoDefault = await taskService.ensureTaskForHandoff({
      bot: teamBot,
      sourceThreadId: null,
      handoff: {
        workspaceId: "ws-ho-2",
        summary: "Hand off with default target",
      },
      paseo: fakePaseo as never,
    });
    expect(hoDefault.autoCreated).toBe(true);
    expect(hoDefault.task.title).toBe("Handoff ws-ho-2 -> teammate");
    expect(hoDefault.task.blockedReason).toBe("Waiting on handoff acceptance (teammate)");
  });

  it("P0: narrows hook PR writeback away from waiting/terminal tasks and broadcasts only to active/latest dispatch", async () => {
    const baseIso = "2026-12-24T08:00:00.000Z";
    const mkLinked = (title: string, status: "done" | "cancelled" | "waiting" | "in_progress") => {
      const task = memoryStore.createTask({
        title,
        ownerBotId: teamBot.id,
        status,
        nowIso: baseIso,
      });
      memoryStore.addTaskLink({
        taskId: task.taskId,
        kind: "agent",
        targetId: "ag_reused",
        relation: "executes",
        nowIso: baseIso,
      });
      return task;
    };

    const tDone = mkLinked("Historical done", "done");
    const tCancelled = mkLinked("Historical cancelled", "cancelled");
    const tWaiting = mkLinked("Historical waiting", "waiting");
    const tActiveA = mkLinked("Active A", "in_progress");

    const pr1 = "https://github.com/CoDevAI-cc/paseo-team-collab/pull/201";
    const events: Array<{ eventKind: string; taskId: string | null }> = [];
    taskService.setOnTaskChange((ev) => {
      events.push({ eventKind: ev.eventKind, taskId: ev.taskId });
    });

    // Only one non-waiting/non-terminal task -> writes only to tActiveA
    await taskService.handleLinkedAgentTurnAfter({
      agentId: "ag_reused",
      workspaceId: "ws-1",
      outcomeKind: "completed",
      prUrl: pr1,
      nowIso: "2026-12-24T08:01:00.000Z",
    });
    expect(memoryStore.listTaskDeliverables(tDone.taskId)).toHaveLength(0);
    expect(memoryStore.listTaskDeliverables(tCancelled.taskId)).toHaveLength(0);
    expect(memoryStore.listTaskDeliverables(tWaiting.taskId)).toHaveLength(0);
    expect(memoryStore.listTaskDeliverables(tActiveA.taskId).map((d) => d.ref)).toEqual([pr1]);
    expect(events[events.length - 1]).toEqual({
      eventKind: "deliverable_added",
      taskId: tActiveA.taskId,
    });

    // Multiple non-terminal tasks with NO dispatch -> skip broadcast writeback
    const tActiveB = mkLinked("Active B", "in_progress");
    const prNoDsp = "https://github.com/CoDevAI-cc/paseo-team-collab/pull/202";
    await taskService.handleLinkedAgentTurnAfter({
      agentId: "ag_reused",
      workspaceId: "ws-1",
      outcomeKind: "completed",
      prUrl: prNoDsp,
      nowIso: "2026-12-24T08:02:00.000Z",
    });
    expect(memoryStore.listTaskDeliverables(tActiveA.taskId).map((d) => d.ref)).toEqual([pr1]);
    expect(memoryStore.listTaskDeliverables(tActiveB.taskId)).toHaveLength(0);
    expect(events[events.length - 1]?.eventKind).toBe("updated");

    // Running dispatch pointing to tActiveB -> writes ONLY to tActiveB
    const dspB = memoryStore.createBotDispatch({
      dispatchId: "dsp_reused_b",
      sourceBotId: teamBot.id,
      targetAgentId: "ag_reused",
      workspaceId: "ws-1",
      action: "send",
      taskId: tActiveB.taskId,
      createdAt: "2026-12-24T08:03:00.000Z",
    });
    memoryStore.addTaskLink({
      taskId: tActiveB.taskId,
      kind: "dispatch",
      targetId: dspB.dispatchId,
      relation: "executes",
      nowIso: "2026-12-24T08:03:00.000Z",
    });
    const prRun = "https://github.com/CoDevAI-cc/paseo-team-collab/pull/203";
    await taskService.handleLinkedAgentTurnAfter({
      agentId: "ag_reused",
      workspaceId: "ws-1",
      outcomeKind: "completed",
      prUrl: prRun,
      nowIso: "2026-12-24T08:04:00.000Z",
    });
    expect(memoryStore.listTaskDeliverables(tActiveA.taskId).map((d) => d.ref)).toEqual([pr1]);
    expect(memoryStore.listTaskDeliverables(tActiveB.taskId).map((d) => d.ref)).toEqual([prRun]);

    // Settled latest dispatch pointing to tActiveB (simulates handleDispatchedAgentTurnAfter running first)
    memoryStore.updateBotDispatchStatus(dspB.dispatchId, {
      status: "completed",
      completedAt: "2026-12-24T08:05:00.000Z",
    });
    const prSettled = "https://github.com/CoDevAI-cc/paseo-team-collab/pull/204";
    await taskService.handleLinkedAgentTurnAfter({
      agentId: "ag_reused",
      workspaceId: "ws-1",
      outcomeKind: "completed",
      prUrl: prSettled,
      nowIso: "2026-12-24T08:05:01.000Z",
    });
    expect(memoryStore.listTaskDeliverables(tActiveA.taskId).map((d) => d.ref)).toEqual([pr1]);
    expect(memoryStore.listTaskDeliverables(tActiveB.taskId).map((d) => d.ref)).toEqual([
      prRun,
      prSettled,
    ]);

    // Latest dispatch pointing to a waiting task must NOT fall back to an older in_progress task
    memoryStore.createBotDispatch({
      dispatchId: "dsp_reused_waiting",
      sourceBotId: teamBot.id,
      targetAgentId: "ag_reused",
      workspaceId: "ws-1",
      action: "send",
      taskId: tWaiting.taskId,
      createdAt: "2026-12-24T08:06:00.000Z",
    });
    memoryStore.updateBotDispatchStatus("dsp_reused_waiting", {
      status: "completed",
      completedAt: "2026-12-24T08:06:10.000Z",
    });
    const prWait = "https://github.com/CoDevAI-cc/paseo-team-collab/pull/205";
    await taskService.handleLinkedAgentTurnAfter({
      agentId: "ag_reused",
      workspaceId: "ws-1",
      outcomeKind: "completed",
      prUrl: prWait,
      nowIso: "2026-12-24T08:06:11.000Z",
    });
    expect(memoryStore.listTaskDeliverables(tWaiting.taskId)).toHaveLength(0);
    expect(memoryStore.listTaskDeliverables(tActiveA.taskId).map((d) => d.ref)).toEqual([pr1]);
    expect(memoryStore.listTaskDeliverables(tActiveB.taskId).map((d) => d.ref)).toEqual([
      prRun,
      prSettled,
    ]);

    // recordAndRemindPrLinksOnDelegationCompleted must not blind-write PRs onto waiting target tasks
    const callerForWait = memoryStore.createTask({
      title: "Active caller",
      ownerBotId: teamBot.id,
      status: "in_progress",
      nowIso: baseIso,
    });
    const waitingDelRes = taskService.recordAndRemindPrLinksOnDelegationCompleted({
      delegation: {
        delegationId: "del_skip_wait_target",
        callerAgentId: "ag_caller_wait",
        callerWorkspaceId: "ws-1",
        callerTitle: "Caller",
        callerBotId: teamBot.id,
        callerTaskId: callerForWait.taskId,
        botId: teamBot.id,
        botName: teamBot.name,
        botThreadId: "thr_wait_target",
        botAgentId: "ag_wait_target",
        actorMemberId: "alice",
        taskSummary: "Ship",
        intent: "task",
        mode: "async",
        status: "completed",
        verdict: null,
        resultSummary: "Opened https://github.com/CoDevAI-cc/paseo-team-collab/pull/206.",
        callbackDelivered: false,
        taskId: tWaiting.taskId,
        createdAt: baseIso,
        updatedAt: baseIso,
        completedAt: baseIso,
      },
      resultSummary: "Opened https://github.com/CoDevAI-cc/paseo-team-collab/pull/206.",
      nowIso: "2026-12-24T08:07:00.000Z",
    });
    expect(waitingDelRes.addedPrUrls).toEqual([]);
    expect(memoryStore.listTaskDeliverables(tWaiting.taskId)).toHaveLength(0);
    expect(waitingDelRes.prLinkReminder).toContain(
      `bot_task_update(taskId="${callerForWait.taskId}"`,
    );

    // M1: Single leftover in_progress task must NOT receive PR when latest/running dispatch targets a waiting/done task
    const tSoloOld = memoryStore.createTask({
      title: "Solo old active",
      ownerBotId: teamBot.id,
      status: "in_progress",
      nowIso: baseIso,
    });
    const tSoloWait = memoryStore.createTask({
      title: "Solo waiting dispatch target",
      ownerBotId: teamBot.id,
      status: "waiting",
      nowIso: baseIso,
    });
    memoryStore.addTaskLink({
      taskId: tSoloOld.taskId,
      kind: "agent",
      targetId: "ag_solo_reused",
      relation: "executes",
      nowIso: baseIso,
    });
    memoryStore.createBotDispatch({
      dispatchId: "dsp_solo_wait",
      sourceBotId: teamBot.id,
      targetAgentId: "ag_solo_reused",
      workspaceId: "ws-1",
      action: "send",
      taskId: tSoloWait.taskId,
      createdAt: "2026-12-24T08:08:00.000Z",
    });
    memoryStore.updateBotDispatchStatus("dsp_solo_wait", {
      status: "completed",
      completedAt: "2026-12-24T08:08:10.000Z",
    });
    await taskService.handleLinkedAgentTurnAfter({
      agentId: "ag_solo_reused",
      workspaceId: "ws-1",
      outcomeKind: "completed",
      prUrl: "https://github.com/CoDevAI-cc/paseo-team-collab/pull/207",
      nowIso: "2026-12-24T08:08:11.000Z",
    });
    expect(memoryStore.listTaskDeliverables(tSoloOld.taskId)).toHaveLength(0);
    expect(memoryStore.listTaskDeliverables(tSoloWait.taskId)).toHaveLength(0);

    // M1: Failed / canceled outcomes must NOT attach PR deliverables (still updates event/terminalAt)
    for (const outcomeKind of ["failed", "canceled"] as const) {
      const agId = `ag_outcome_${outcomeKind}`;
      const tOutcome = memoryStore.createTask({
        title: `Outcome ${outcomeKind}`,
        ownerBotId: teamBot.id,
        status: "in_progress",
        nowIso: baseIso,
      });
      memoryStore.addTaskLink({
        taskId: tOutcome.taskId,
        kind: "agent",
        targetId: agId,
        relation: "executes",
        nowIso: baseIso,
      });
      await taskService.handleLinkedAgentTurnAfter({
        agentId: agId,
        workspaceId: "ws-1",
        outcomeKind,
        prUrl: "https://github.com/CoDevAI-cc/paseo-team-collab/pull/208",
        nowIso: "2026-12-24T08:09:00.000Z",
      });
      expect(memoryStore.listTaskDeliverables(tOutcome.taskId)).toHaveLength(0);
      expect(events[events.length - 1]?.eventKind).toBe("updated");
    }
  });

  it("P1: blocks demo/placeholder PR URLs and skips mismatched-remote hook PR writebacks", async () => {
    const blockedUrls = [
      "https://github.com/acme/billing-api/pull/189",
      "https://github.com/acme/storefront/pull/408",
      "https://github.com/acme/checkout/pull/418",
      "https://github.com/acme-corp/service/pull/12",
      "https://github.com/my-org/my-repo/pull/2",
      "https://github.com/org-name/repo/pull/3",
      "https://github.com/owner/repo/pull/4",
      "https://github.com/demo-org/api/pull/5",
    ];
    for (const url of blockedUrls) {
      expect(isPlaceholderPrUrl(url)).toBe(true);
    }
    expect(isPlaceholderPrUrl("https://github.com/CoDevAI-cc/paseo-team-collab/pull/210")).toBe(
      false,
    );
    expect(isPlaceholderPrUrl("https://github.com/acme/web/pull/12")).toBe(false);

    const extracted = extractCanonicalPrUrlsFromTexts([
      "Ignore https://github.com/acme/billing-api/pull/189",
      "Ignore https://github.com/acme-corp/service/pull/12",
      "Keep https://github.com/CoDevAI-cc/paseo-team-collab/pull/210.",
    ]);
    expect(extracted.map((u) => u.canonicalWebUrl)).toEqual([
      "https://github.com/CoDevAI-cc/paseo-team-collab/pull/210",
    ]);

    const svcWithRemotes = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "local",
      getRosterMembers: () => [],
      getRemoteUrlsForCwd: async (cwd) =>
        cwd === "/repo/team-collab" ? ["git@github.com:CoDevAI-cc/paseo-team-collab.git"] : [],
    });

    const task = memoryStore.createTask({
      title: "Remote check task",
      ownerBotId: teamBot.id,
      status: "in_progress",
      nowIso: "2026-12-24T09:00:00.000Z",
    });
    memoryStore.addTaskLink({
      taskId: task.taskId,
      kind: "agent",
      targetId: "ag_remote_check",
      relation: "executes",
      nowIso: "2026-12-24T09:00:00.000Z",
    });

    // Placeholder blocked even without remotes
    await svcWithRemotes.handleLinkedAgentTurnAfter({
      agentId: "ag_remote_check",
      workspaceId: "ws-unknown",
      outcomeKind: "completed",
      prUrl: "https://github.com/acme/billing-api/pull/189",
      nowIso: "2026-12-24T09:01:00.000Z",
    });
    expect(memoryStore.listTaskDeliverables(task.taskId)).toHaveLength(0);

    // Mismatched owner/repo blocked via explicit workspaceRemoteUrls
    await svcWithRemotes.handleLinkedAgentTurnAfter({
      agentId: "ag_remote_check",
      workspaceId: "ws-tc",
      workspaceRemoteUrls: ["git@github.com:CoDevAI-cc/paseo-team-collab.git"],
      outcomeKind: "completed",
      prUrl: "https://github.com/other-org/other-repo/pull/55",
      nowIso: "2026-12-24T09:02:00.000Z",
    });
    // Mismatched forge host blocked via workspace.current().directory -> getRemoteUrlsForCwd
    await svcWithRemotes.handleLinkedAgentTurnAfter({
      agentId: "ag_remote_check",
      workspaceId: "ws-tc",
      outcomeKind: "completed",
      prUrl: "https://gitea.internal.dev/CoDevAI-cc/paseo-team-collab/pulls/56",
      paseo: {
        workspaces: {
          ref: () => ({ current: () => ({ directory: "/repo/team-collab" }) }),
        },
      } as never,
      nowIso: "2026-12-24T09:03:00.000Z",
    });
    expect(memoryStore.listTaskDeliverables(task.taskId)).toHaveLength(0);

    // Matching remote succeeds
    await svcWithRemotes.handleLinkedAgentTurnAfter({
      agentId: "ag_remote_check",
      workspaceId: "ws-tc",
      outcomeKind: "completed",
      prUrl: "https://github.com/CoDevAI-cc/paseo-team-collab/pull/211",
      paseo: {
        workspaces: {
          ref: () => ({ current: () => ({ directory: "/repo/team-collab" }) }),
        },
      } as never,
      nowIso: "2026-12-24T09:04:00.000Z",
    });
    expect(memoryStore.listTaskDeliverables(task.taskId).map((d) => d.ref)).toEqual([
      "https://github.com/CoDevAI-cc/paseo-team-collab/pull/211",
    ]);

    // Unresolvable remote stays conservative for non-placeholder real PR URLs
    await svcWithRemotes.handleLinkedAgentTurnAfter({
      agentId: "ag_remote_check",
      workspaceId: "ws-no-remote",
      outcomeKind: "completed",
      prUrl: "https://github.com/real-org/real-repo/pull/212",
      nowIso: "2026-12-24T09:05:00.000Z",
    });
    expect(memoryStore.listTaskDeliverables(task.taskId).map((d) => d.ref)).toEqual([
      "https://github.com/CoDevAI-cc/paseo-team-collab/pull/211",
      "https://github.com/real-org/real-repo/pull/212",
    ]);
  });

  it("P2: auto-completes settled auto_backfilled_empty caller shadow tasks while guarding failed, active, blocked, and ambiguous cases", async () => {
    const nowMs = Date.parse("2026-12-24T12:00:00.000Z");
    const over1hIso = new Date(
      nowMs - BOT_TASK_DELEGATION_ORPHAN_AUTO_DONE_MS - 60_000,
    ).toISOString();
    const ledger = new UsageLedger({
      dataDir: path.join(tmpDir, "usage-backfill"),
      getRetentionDays: () => 30,
      getAuditRetentionDays: () => 90,
    });
    taskService.setUsageLedger(ledger);

    const liveAgents = new Map<string, Record<string, unknown>>();
    const mockPaseo = {
      agents: {
        list: async () => ({ entries: Array.from(liveAgents.values()) }),
      },
    };

    try {
      const seedBackfill = (
        key: string,
        opts?: {
          resolution?: "auto_backfilled_empty" | "auto_backfilled_ambiguous" | "migration_backfill";
          delStatus?: "completed" | "failed" | "running";
          verdict?: "approve" | "revise" | "escalate_to_user" | null;
          blockedReason?: string | null;
          withChildActive?: boolean;
          withPendingPerm?: boolean;
          callerAgentRunning?: boolean;
          completedAt?: string | null;
          extraFailedDel?: boolean;
        },
      ) => {
        const callerThrId = `thr_bf_caller_${key}`;
        const callerAgId = `ag_bf_caller_${key}`;
        const targetThrId = `thr_bf_tgt_${key}`;
        const targetAgId = `ag_bf_tgt_${key}`;
        memoryStore.upsertThread({
          threadId: callerThrId,
          botId: teamBot.id,
          agentId: callerAgId,
          title: `Caller ${key}`,
          isPrimary: false,
          createdByMemberId: "alice",
          kind: "human",
          createdAt: over1hIso,
          lastActivityAt: over1hIso,
        });
        memoryStore.upsertThread({
          threadId: targetThrId,
          botId: personalAliceBot.id,
          agentId: targetAgId,
          title: `Target ${key}`,
          isPrimary: false,
          createdByMemberId: "alice",
          kind: "delegation",
          createdAt: over1hIso,
          lastActivityAt: over1hIso,
        });
        liveAgents.set(callerAgId, {
          id: callerAgId,
          status: opts?.callerAgentRunning ? "running" : "idle",
          pendingPermissions: opts?.withPendingPerm
            ? [{ id: "p1", kind: "tool", name: "bash" }]
            : [],
        });
        liveAgents.set(targetAgId, {
          id: targetAgId,
          status: opts?.delStatus === "running" ? "running" : "idle",
          pendingPermissions: [],
        });

        const delId = `del_bf_${key}`;
        const task = memoryStore.createTask({
          title: `Backfill ${key}`,
          ownerBotId: teamBot.id,
          sourceThreadId: callerThrId,
          status: "in_progress",
          blockedReason: opts?.blockedReason ?? null,
          autoCreated: true,
          autoCreateSource: "delegation_caller_backfill",
          eventActorKind: "system",
          eventActorId: teamBot.id,
          eventSummary: `Auto-backfilled caller task from delegation (${delId})`,
          eventDetailJson: JSON.stringify({
            origin: "delegation_caller_backfill",
            triggerDelegationId: delId,
            callerTaskResolution: opts?.resolution ?? "auto_backfilled_empty",
          }),
          nowIso: over1hIso,
        });
        const delStatus = opts?.delStatus ?? "completed";
        let completedAt: string | null = null;
        if (delStatus !== "running") {
          completedAt = opts?.completedAt !== undefined ? opts.completedAt : over1hIso;
        }
        const del = memoryStore.createDelegation({
          delegationId: delId,
          callerAgentId: callerAgId,
          callerWorkspaceId: "ws-bf",
          callerTitle: "Caller",
          callerBotId: teamBot.id,
          callerThreadId: callerThrId,
          callerTaskId: task.taskId,
          botId: personalAliceBot.id,
          botName: personalAliceBot.name,
          botThreadId: targetThrId,
          botAgentId: targetAgId,
          actorMemberId: "alice",
          taskSummary: `Work ${key}`,
          intent: "task",
          mode: "async",
          status: delStatus,
          verdict: opts?.verdict ?? null,
          resultSummary: delStatus === "failed" ? "boom" : "ok",
          callbackDelivered: true,
          createdAt: over1hIso,
          updatedAt: over1hIso,
          completedAt,
        });
        memoryStore.addTaskLink({
          taskId: task.taskId,
          kind: "delegation",
          targetId: del.delegationId,
          targetBotId: personalAliceBot.id,
          relation: "delegates",
          nowIso: over1hIso,
        });
        if (opts?.extraFailedDel) {
          const failDel = memoryStore.createDelegation({
            delegationId: `del_bf_fail_${key}`,
            callerAgentId: callerAgId,
            callerWorkspaceId: "ws-bf",
            callerTitle: "Caller",
            callerBotId: teamBot.id,
            callerThreadId: callerThrId,
            callerTaskId: task.taskId,
            botId: personalAliceBot.id,
            botName: personalAliceBot.name,
            botThreadId: targetThrId,
            botAgentId: targetAgId,
            actorMemberId: "alice",
            taskSummary: `Fail ${key}`,
            intent: "task",
            mode: "async",
            status: "failed",
            verdict: null,
            resultSummary: "failed",
            callbackDelivered: true,
            createdAt: over1hIso,
            updatedAt: over1hIso,
            completedAt: over1hIso,
          });
          memoryStore.addTaskLink({
            taskId: task.taskId,
            kind: "delegation",
            targetId: failDel.delegationId,
            targetBotId: personalAliceBot.id,
            relation: "delegates",
            nowIso: over1hIso,
          });
        }
        if (opts?.withChildActive) {
          memoryStore.createTask({
            title: "Active child",
            parentTaskId: task.taskId,
            ownerBotId: personalAliceBot.id,
            status: "in_progress",
            nowIso: over1hIso,
          });
        }
        return { task, del };
      };

      const tSettleOk = seedBackfill("settle_ok");
      const tReconcileOk = seedBackfill("reconcile_ok");
      const tAmbiguous = seedBackfill("ambiguous", { resolution: "auto_backfilled_ambiguous" });
      const tFailed = seedBackfill("failed", { delStatus: "failed" });
      const tExtraFailed = seedBackfill("extra_failed", { extraFailedDel: true });
      const tRunning = seedBackfill("running", { delStatus: "running" });
      const tChildActive = seedBackfill("child_active", { withChildActive: true });
      const tBlocked = seedBackfill("blocked", { blockedReason: "Waiting human confirm" });
      const tRevise = seedBackfill("revise", { verdict: "revise" });
      const tCallerActive = seedBackfill("caller_active", { callerAgentRunning: true });
      const tPerm = seedBackfill("perm", { withPendingPerm: true });
      if (tPerm.task.taskId) {
        memoryStore.addTaskLink({
          taskId: tPerm.task.taskId,
          kind: "agent",
          targetId: `ag_bf_caller_perm`,
          relation: "executes",
          nowIso: over1hIso,
        });
      }

      // Direct settlement auto-completes tSettleOk
      const settleRes = await taskService.maybeAutoCompleteEmptyBackfillCallerTask({
        callerTaskId: tSettleOk.task.taskId,
        triggerDelegation: tSettleOk.del,
        source: "delegation_settlement",
        nowMs,
        paseo: mockPaseo as never,
      });
      expect(settleRes).toEqual({
        completed: true,
        taskId: tSettleOk.task.taskId,
        reason: "caller_backfill_auto_done",
      });
      expect(memoryStore.getTask(tSettleOk.task.taskId)?.status).toBe("done");
      expect(
        memoryStore
          .listTaskEvents(tSettleOk.task.taskId)
          .some((e) => e.detailJson?.includes("caller_backfill_auto_done")),
      ).toBe(true);
      expect(
        ledger
          .queryAuditEvents({ limit: 20 })
          .events.some((e) => e.action === "bot.task.caller_backfill_auto_done"),
      ).toBe(true);

      // Fail-closed when liveMap is unavailable
      const failClosed = await taskService.reconcileOrphanDelegationTasks({
        paseo: null,
        nowMs,
      });
      expect(failClosed.completedTaskIds).toEqual([]);
      expect(memoryStore.getTask(tReconcileOk.task.taskId)?.status).toBe("in_progress");

      // Reconciler auto-completes ONLY tReconcileOk
      const recRes = await taskService.reconcileOrphanDelegationTasks({
        paseo: mockPaseo as never,
        nowMs,
      });
      expect(recRes.completedTaskIds).toEqual([tReconcileOk.task.taskId]);
      expect(memoryStore.getTask(tReconcileOk.task.taskId)?.status).toBe("done");
      for (const stay of [
        tAmbiguous,
        tFailed,
        tExtraFailed,
        tRunning,
        tChildActive,
        tBlocked,
        tRevise,
        tCallerActive,
        tPerm,
      ]) {
        expect(memoryStore.getTask(stay.task.taskId)?.status).toBe("in_progress");
      }

      // H3: delegation_settlement must NOT auto-complete when caller agent is running or has pendingPermission (even without agent link)
      const tSettleCallerActive = seedBackfill("settle_caller_active", {
        callerAgentRunning: true,
      });
      const resCallerActive = await taskService.maybeAutoCompleteEmptyBackfillCallerTask({
        callerTaskId: tSettleCallerActive.task.taskId,
        triggerDelegation: tSettleCallerActive.del,
        source: "delegation_settlement",
        nowMs,
        paseo: mockPaseo as never,
      });
      expect(resCallerActive).toEqual({
        completed: false,
        taskId: tSettleCallerActive.task.taskId,
        reason: "caller_agent_active",
      });

      const tSettleCallerPerm = seedBackfill("settle_caller_perm", { withPendingPerm: true });
      const resCallerPerm = await taskService.maybeAutoCompleteEmptyBackfillCallerTask({
        callerTaskId: tSettleCallerPerm.task.taskId,
        triggerDelegation: tSettleCallerPerm.del,
        source: "delegation_settlement",
        nowMs,
        paseo: mockPaseo as never,
      });
      expect(resCallerPerm).toEqual({
        completed: false,
        taskId: tSettleCallerPerm.task.taskId,
        reason: "caller_pending_permission",
      });

      // M2: Rolling cursor prevents head-of-line skipped backfill tasks from starving later eligible tasks
      const olderSkipped = seedBackfill("cursor_skip", {
        completedAt: new Date(nowMs - 4 * 60 * 60_000).toISOString(),
        callerAgentRunning: true,
      });
      const newerEligible = seedBackfill("cursor_ok", {
        completedAt: new Date(nowMs - 2 * 60 * 60_000).toISOString(),
      });
      const tick1 = await taskService.reconcileOrphanDelegationTasks({
        paseo: mockPaseo as never,
        nowMs,
        limit: 1,
      });
      expect(tick1.completedTaskIds).toEqual([]);
      expect(tick1.skippedTaskIds).toContain(olderSkipped.task.taskId);

      // Advance past skipped head items in limit=1 mode until newerEligible is settled
      let settledCursorOk = false;
      for (let step = 0; step < 20; step += 1) {
        const tick = await taskService.reconcileOrphanDelegationTasks({
          paseo: mockPaseo as never,
          nowMs,
          limit: 1,
        });
        if (tick.completedTaskIds.includes(newerEligible.task.taskId)) {
          settledCursorOk = true;
          break;
        }
      }
      expect(settledCursorOk).toBe(true);
      expect(memoryStore.getTask(newerEligible.task.taskId)?.status).toBe("done");
      expect(memoryStore.getTask(olderSkipped.task.taskId)?.status).toBe("in_progress");
    } finally {
      taskService.setUsageLedger(null);
      ledger.close();
    }
  });

  it("P1: matches non-default Forge ports, supports workspaceDirectory snapshots, and filters cross-repo delegation PRs", async () => {
    const svc = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "local",
      getRosterMembers: () => [],
      getRemoteUrlsForCwd: async (cwd) => {
        if (cwd === "/repo/gitea3000") return ["http://gitea.internal:3000/org/repo.git"];
        if (cwd === "/repo/ws-dir-only") return ["https://github.com/CoDevAI-cc/paseo.git"];
        return [];
      },
    });
    const baseIso = "2026-12-24T13:00:00.000Z";
    const task = memoryStore.createTask({
      title: "Non-default port check",
      ownerBotId: teamBot.id,
      status: "in_progress",
      nowIso: baseIso,
    });
    memoryStore.addTaskLink({
      taskId: task.taskId,
      kind: "agent",
      targetId: "ag_port_check",
      relation: "executes",
      nowIso: baseIso,
    });

    // Wrong port (4000 vs 3000) skipped
    await svc.handleLinkedAgentTurnAfter({
      agentId: "ag_port_check",
      workspaceId: "ws-port",
      workspaceRemoteUrls: ["http://gitea.internal:4000/org/repo.git"],
      outcomeKind: "completed",
      prUrl: "http://gitea.internal:3000/org/repo/pulls/1",
      nowIso: baseIso,
    });
    expect(memoryStore.listTaskDeliverables(task.taskId)).toHaveLength(0);

    // Matching HTTP port accepted
    await svc.handleLinkedAgentTurnAfter({
      agentId: "ag_port_check",
      workspaceId: "ws-port",
      workspaceRemoteUrls: ["http://gitea.internal:3000/org/repo.git"],
      outcomeKind: "completed",
      prUrl: "http://gitea.internal:3000/org/repo/pulls/1",
      nowIso: baseIso,
    });
    // Matching SSH remote on same hostname accepted
    await svc.handleLinkedAgentTurnAfter({
      agentId: "ag_port_check",
      workspaceId: "ws-port",
      workspaceRemoteUrls: ["ssh://git@gitea.internal:2222/org/repo.git"],
      outcomeKind: "completed",
      prUrl: "http://gitea.internal:3000/org/repo/pulls/2",
      nowIso: baseIso,
    });
    expect(memoryStore.listTaskDeliverables(task.taskId).map((d) => d.ref)).toEqual([
      "http://gitea.internal:3000/org/repo/pulls/1",
      "http://gitea.internal:3000/org/repo/pulls/2",
    ]);

    // workspace.current() exposing only `workspaceDirectory` still resolves remotes and blocks cross-repo PR
    await svc.handleLinkedAgentTurnAfter({
      agentId: "ag_port_check",
      workspaceId: "ws-dir-only",
      outcomeKind: "completed",
      prUrl: "https://git.corp.io/team/checkout/pull/901",
      paseo: {
        workspaces: {
          ref: () => ({ current: () => ({ workspaceDirectory: "/repo/ws-dir-only" }) }),
        },
      } as never,
      nowIso: baseIso,
    });
    expect(memoryStore.listTaskDeliverables(task.taskId)).toHaveLength(2);

    // recordAndRemindPrLinksOnDelegationCompleted filters cross-repo URLs when remotes are provided
    const caller = memoryStore.createTask({
      title: "Caller remote filter",
      ownerBotId: teamBot.id,
      status: "in_progress",
      nowIso: baseIso,
    });
    const target = memoryStore.createTask({
      title: "Target remote filter",
      ownerBotId: teamBot.id,
      status: "in_progress",
      nowIso: baseIso,
    });
    const remRes = svc.recordAndRemindPrLinksOnDelegationCompleted({
      delegation: {
        delegationId: "del_rem_filter",
        callerAgentId: "ag_caller_rf",
        callerWorkspaceId: "ws-rf",
        callerTitle: "Caller",
        callerBotId: teamBot.id,
        callerTaskId: caller.taskId,
        botId: teamBot.id,
        botName: teamBot.name,
        botThreadId: "thr_rf",
        botAgentId: "ag_rf",
        actorMemberId: "alice",
        taskSummary: "Ship",
        intent: "task",
        mode: "async",
        status: "completed",
        verdict: null,
        resultSummary:
          "Copied https://git.corp.io/team/checkout/pull/901 and https://github.com/acme/billing-api/pull/189",
        callbackDelivered: false,
        taskId: target.taskId,
        createdAt: baseIso,
        updatedAt: baseIso,
        completedAt: baseIso,
      },
      resultSummary:
        "Copied https://git.corp.io/team/checkout/pull/901 and https://github.com/acme/billing-api/pull/189",
      workspaceRemoteUrls: ["git@github.com:CoDevAI-cc/paseo-team-collab.git"],
      nowIso: baseIso,
    });
    expect(remRes).toEqual({ addedPrUrls: [], prLinkReminder: null });
    expect(memoryStore.listTaskDeliverables(target.taskId)).toHaveLength(0);
  });

  it("blocks missing VERDICT auto-close on review/approver delegations and exposes needs_review driftState", async () => {
    const nowMs = Date.parse("2026-12-23T12:00:00.000Z");
    const over1hIso = new Date(
      nowMs - BOT_TASK_DELEGATION_ORPHAN_AUTO_DONE_MS - 60_000,
    ).toISOString();

    const approverBot = makeBot({
      id: "approver-bot",
      name: "Approver Bot",
      defaultAttachmentRole: "approver",
      scope: "team",
      ownerMemberId: "alice",
    });
    botStore.upsertBot(approverBot);

    const liveAgents = new Map<string, Record<string, unknown>>();
    const callerMetaByAgent = new Map<string, Record<string, unknown>>();
    const mockPaseo = {
      agents: {
        list: async () => ({ entries: Array.from(liveAgents.values()) }),
        ref: (agentId: string) => ({
          current: () => ({
            id: agentId,
            status: "idle",
            archivedAt: null,
            metadata: callerMetaByAgent.get(agentId) ?? {},
          }),
          timeline: { append: async () => {} },
        }),
      },
    };

    const seed = (
      key: string,
      opts: {
        bot: BotDefinition;
        intent: "task" | "review_plan" | "review_changes" | "decision";
        verdict?: "approve" | "revise" | "escalate_to_user" | null;
        callerAgentId?: string;
      },
    ) => {
      const thrId = `thr_vg_${key}`;
      const agId = `ag_vg_${key}`;
      memoryStore.upsertThread({
        threadId: thrId,
        botId: opts.bot.id,
        agentId: agId,
        title: `VG ${key}`,
        isPrimary: false,
        createdByMemberId: "alice",
        kind: "delegation",
        createdAt: over1hIso,
        lastActivityAt: over1hIso,
      });
      liveAgents.set(agId, {
        id: agId,
        status: "idle",
        waitingOn: 0,
        localWaitingOn: 0,
        pendingPermissions: [],
      });
      const task = memoryStore.createTask({
        title: `VG Task ${key}`,
        ownerBotId: opts.bot.id,
        sourceThreadId: thrId,
        status: "in_progress",
        autoCreated: true,
        autoCreateSource: "delegation",
        nowIso: over1hIso,
      });
      const del = memoryStore.createDelegation({
        delegationId: `del_vg_${key}`,
        callerAgentId: opts.callerAgentId ?? `ag_caller_vg_${key}`,
        callerWorkspaceId: "ws_1",
        callerTitle: "Caller",
        botId: opts.bot.id,
        botName: opts.bot.name,
        botThreadId: thrId,
        botAgentId: agId,
        actorMemberId: "alice",
        taskSummary: `VG work ${key}`,
        intent: opts.intent,
        mode: "async",
        status: "completed",
        verdict: opts.verdict ?? null,
        resultSummary: opts.verdict === "approve" ? "VERDICT: APPROVE" : "LGTM maybe",
        callbackDelivered: true,
        taskId: task.taskId,
        createdAt: over1hIso,
        updatedAt: over1hIso,
        completedAt: over1hIso,
      });
      return { task, del };
    };

    const reviewMissing = seed("review_missing", {
      bot: teamBot,
      intent: "review_changes",
      verdict: null,
    });
    const reviewApproved = seed("review_approved", {
      bot: teamBot,
      intent: "review_changes",
      verdict: "approve",
    });
    const taskApproverDefaultMissing = seed("approver_default_missing", {
      bot: approverBot,
      intent: "task",
      verdict: null,
    });
    const taskApproverAttachedMissing = seed("approver_attached_missing", {
      bot: teamBot,
      intent: "task",
      verdict: null,
      callerAgentId: "ag_caller_attached_approver",
    });
    callerMetaByAgent.set("ag_caller_attached_approver", {
      [TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]: { [teamBot.id]: "approver" },
    });
    const taskCollaboratorNoVerdict = seed("collab_task_ok", {
      bot: teamBot,
      intent: "task",
      verdict: null,
    });

    // Direct settlement path rejects review missing verdict and requireVerdict=true
    expect(
      await taskService.maybeAutoCompleteDelegationWrapperTask({
        delegation: reviewMissing.del,
        verdict: null,
        requireVerdict: true,
        source: "delegation_settlement",
        nowMs,
        paseo: mockPaseo as never,
      }),
    ).toEqual({
      completed: false,
      taskId: reviewMissing.task.taskId,
      reason: "missing_verdict",
    });
    expect(
      await taskService.maybeAutoCompleteDelegationWrapperTask({
        delegation: reviewMissing.del,
        verdict: null,
        source: "delegation_settlement",
        nowMs,
        paseo: mockPaseo as never,
      }),
    ).toEqual({
      completed: false,
      taskId: reviewMissing.task.taskId,
      reason: "missing_verdict",
    });
    expect(
      await taskService.maybeAutoCompleteDelegationWrapperTask({
        delegation: taskCollaboratorNoVerdict.del,
        verdict: null,
        requireVerdict: true,
        source: "delegation_settlement",
        nowMs,
        paseo: mockPaseo as never,
      }),
    ).toEqual({
      completed: false,
      taskId: taskCollaboratorNoVerdict.task.taskId,
      reason: "missing_verdict",
    });
    // Omitted requireVerdict falls back to resolveDelegationRequiresVerdict (default approver bot)
    expect(
      await taskService.maybeAutoCompleteDelegationWrapperTask({
        delegation: taskApproverDefaultMissing.del,
        verdict: null,
        source: "delegation_settlement",
        nowMs,
        paseo: mockPaseo as never,
      }),
    ).toEqual({
      completed: false,
      taskId: taskApproverDefaultMissing.task.taskId,
      reason: "missing_verdict",
    });

    // Orphan reconciler skips review/approver missing verdict, auto-closes collaborator task & approved review
    const recRes = await taskService.reconcileOrphanDelegationTasks({
      paseo: mockPaseo as never,
      nowMs,
    });
    expect(new Set(recRes.completedTaskIds)).toEqual(
      new Set([reviewApproved.task.taskId, taskCollaboratorNoVerdict.task.taskId]),
    );
    expect(new Set(recRes.skippedTaskIds)).toEqual(
      new Set([
        reviewMissing.task.taskId,
        taskApproverDefaultMissing.task.taskId,
        taskApproverAttachedMissing.task.taskId,
      ]),
    );

    expect(memoryStore.getTask(reviewMissing.task.taskId)?.status).toBe("in_progress");
    expect(memoryStore.getTask(taskApproverDefaultMissing.task.taskId)?.status).toBe("in_progress");
    expect(memoryStore.getTask(taskApproverAttachedMissing.task.taskId)?.status).toBe(
      "in_progress",
    );
    expect(memoryStore.getTask(reviewApproved.task.taskId)?.status).toBe("done");
    expect(memoryStore.getTask(taskCollaboratorNoVerdict.task.taskId)?.status).toBe("done");

    // Task read APIs dynamically expose driftState='needs_review' for missing verdict (zero schema change)
    const detailReview = await taskService.getTaskForMember({
      actorMemberId: "alice",
      taskId: reviewMissing.task.taskId,
      nowMs,
    });
    expect(detailReview.detail?.task.driftState).toBe("needs_review");
    expect(detailReview.detail?.task.driftReason).toBe(
      "completed_review_delegation_missing_verdict",
    );

    const listTeam = await taskService.listTasksForMember({
      actorMemberId: "alice",
      botId: teamBot.id,
      nowMs,
    });
    const listItem = listTeam.tasks.find((t) => t.taskId === reviewMissing.task.taskId);
    expect(listItem?.driftState).toBe("needs_review");
    expect(listItem?.driftReason).toBe("completed_review_delegation_missing_verdict");

    const detailApproverDefault = await taskService.getTaskForMember({
      actorMemberId: "alice",
      taskId: taskApproverDefaultMissing.task.taskId,
      nowMs,
    });
    expect(detailApproverDefault.detail?.task.driftState).toBe("needs_review");
    expect(detailApproverDefault.detail?.task.driftReason).toBe(
      "completed_review_delegation_missing_verdict",
    );

    // Live paseo snapshot (via getPaseo) drives per-agent attachedRole overrides in hydrateTaskRecords
    const taskApproverOverriddenToCollab = seed("approver_override_collab", {
      bot: approverBot,
      intent: "task",
      verdict: null,
      callerAgentId: "ag_caller_override_collab",
    });
    callerMetaByAgent.set("ag_caller_override_collab", {
      [TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]: { [approverBot.id]: "collaborator" },
    });
    const taskServiceWithPaseo = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => roster,
      getPaseo: () => mockPaseo as never,
    });
    try {
      const detailApproverAttached = await taskServiceWithPaseo.getTaskForMember({
        actorMemberId: "alice",
        taskId: taskApproverAttachedMissing.task.taskId,
        nowMs,
      });
      expect(detailApproverAttached.detail?.task.driftState).toBe("needs_review");
      expect(detailApproverAttached.detail?.task.driftReason).toBe(
        "completed_review_delegation_missing_verdict",
      );

      const detailOverrideCollab = await taskServiceWithPaseo.getTaskForMember({
        actorMemberId: "alice",
        taskId: taskApproverOverriddenToCollab.task.taskId,
        nowMs,
      });
      expect(detailOverrideCollab.detail?.task.driftState).not.toBe("needs_review");
      expect(detailOverrideCollab.detail?.task.driftReason).not.toBe(
        "completed_review_delegation_missing_verdict",
      );

      const overrideCloseRes = await taskServiceWithPaseo.maybeAutoCompleteDelegationWrapperTask({
        delegation: taskApproverOverriddenToCollab.del,
        verdict: null,
        source: "delegation_settlement",
        nowMs,
        paseo: mockPaseo as never,
      });
      expect(overrideCloseRes.completed).toBe(true);
      expect(overrideCloseRes.taskId).toBe(taskApproverOverriddenToCollab.task.taskId);
      expect(memoryStore.getTask(taskApproverOverriddenToCollab.task.taskId)?.status).toBe("done");
    } finally {
      taskServiceWithPaseo.dispose();
    }
  });
});
