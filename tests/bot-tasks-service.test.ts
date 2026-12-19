// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import { BotTaskService } from "../server/bot-task-service.js";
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
  BotTaskRecordSchema,
  DEFAULT_BOT_GUARDRAILS,
  DEFAULT_TEAM_COLLAB_SETTINGS,
  TEAM_COLLAB_DISPATCHED_BOT_META_KEY,
  TEAM_COLLAB_OWNER_META_KEY,
  TEAM_COLLAB_TASK_ID_META_KEY,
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
      ).toBe(6);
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
      ).toBe(6);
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
      expect(trigCols).toContain("task_id");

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
      ).toBe(6);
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
      prUrl: "https://git.acme.example/acme/checkout/pull/901",
      paseo: fakePaseo as never,
    });
    const delivs = taskService.getTaskDeliverables(nativeFg.taskId!);
    expect(delivs.some((d) => d.kind === "pr" && d.ref.includes("/pull/901"))).toBe(true);

    // 5. Cross-bot delegation spawning child task
    const delOut = await taskService.ensureTaskForDelegation({
      callerBot: teamBot,
      callerAgentId: "ag_conductor",
      targetBot: secBot,
      targetThreadId: "thr_sec_1",
      targetAgentId: "ag_sec",
      delegationId: "del_1",
      actorMemberId: "alice",
      taskSummary: "Run OWASP verification on PR #901",
      requestedTaskId: scDisp.taskId,
      paseo: fakePaseo as never,
    });
    expect(delOut.autoCreated).toBe(true);
    expect(delOut.task.parentTaskId).toBe(scDisp.taskId);
    expect(delOut.task.ownerBotId).toBe(secBot.id);

    // 6. Handoff auto-backfill -> waiting task + workspace/handoff links
    const hoOut = await taskService.ensureTaskForHandoff({
      bot: teamBot,
      sourceThreadId: thread.threadId,
      workspaceId: "ws-1",
      handoffId: "ho_1",
      targetMemberId: "bob",
      summary: "Please take over deployment verification",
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
    expect(driftIdle.tasks[0]?.driftState).toBe("needs_review");
    expect(driftIdle.tasks[0]?.driftReason).toBe("execution_finished_unconfirmed");
    expect(driftIdle.counts.driftAlert).toBe(1);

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
    expect(driftRunning.tasks[0]?.driftState).toBe("needs_review");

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

    // MEDIUM #11: handleNativeCreateAgentAfter degrades smoothly without parentTaskId when parent depth === MAX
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
    const degradedCapture = await taskService.handleNativeCreateAgentAfter({
      id: "ag_child_beyond_max",
      title: "Beyond depth child",
      parentAgentId: "ag_at_max_depth",
      background: true,
    });
    expect(degradedCapture.captured).toBe(true);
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
    expect(countsMap.get(batchBot.id)?.driftAlertTaskCount).toBe(expectedDriftCount);

    const driftOnlyList = await taskService.listTasksForMember({
      actorMemberId: "alice",
      botId: batchBot.id,
      onlyDriftAlert: true,
      limit: 50,
      paseo: { agents: { list: async () => ({ entries: [] }) } } as never,
      nowMs: Date.parse("2026-12-18T12:00:00.000Z"),
    });
    expect(driftOnlyList.counts.driftAlert).toBe(expectedDriftCount);
    expect(driftOnlyList.tasks).toHaveLength(expectedDriftCount);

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
});
