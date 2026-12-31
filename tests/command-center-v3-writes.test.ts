// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotGraphService } from "../server/bot-graph-service.js";
import { BOT_MEMORY_SCHEMA_VERSION, BotMemoryStore } from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import { BotTaskService } from "../server/bot-task-service.js";
import {
  BoundedIdempotencyCache,
  CommandCenterWritesService,
  type CommandCenterWorkspaceSummary,
} from "../server/command-center-writes.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  teamCollabBotsDirectDelegateRpc,
  teamCollabBotsTaskActionRpc,
  teamCollabBotsThreadReplyAndDispatchRpc,
} from "../shared/bot-contracts.js";
import {
  BOT_TASK_ICON_KEYS,
  BotTaskIconKeySchema,
  BotTaskRecordSchema,
} from "../shared/bot-tasks.js";
import { DEFAULT_BOT_GUARDRAILS, type BotDefinition } from "../shared/bots.js";
import type { TeamMemberProfile } from "../shared/settings.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

function makeMember(id: string, name: string, teams: string[]): TeamMemberProfile {
  return {
    id,
    name,
    email: `${id}@example.com`,
    teams,
    enabled: true,
  };
}

function makeTeamBot(
  id: string,
  name: string,
  ownerMemberId: string,
  teamSlug = "team-alpha",
): BotDefinition {
  return makeBotDefinition({
    id,
    name,
    shortName: name.slice(0, 6),
    scope: "team",
    teamSlug,
    ownerMemberId,
    primaryAgentId: `ag_${id}`,
    guardrails: { ...DEFAULT_BOT_GUARDRAILS, writePolicy: "safe-auto" },
  });
}

describe("Command Center v3 PR-2 v19 icon_key migration and DTO passthrough", () => {
  let tmpDir: string;
  let botStore: BotStore;
  const roster: TeamMemberProfile[] = [
    makeMember("member-a", "Alice", ["team-alpha"]),
    makeMember("member-b", "Bob", ["team-beta"]),
  ];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-v3-v19-"));
    botStore = new BotStore({ dataDir: tmpDir });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("upgrades a v18 SQLite database to current schema (v20) with nullable icon_key, pre-v20 backup, and idempotent reopen", () => {
    const dbPath = path.join(botStore.botsRootDir, "bots.sqlite");
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE bot_tasks (
        task_id TEXT PRIMARY KEY,
        root_task_id TEXT NOT NULL,
        parent_task_id TEXT,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        priority TEXT NOT NULL DEFAULT 'normal',
        owner_bot_id TEXT NOT NULL,
        requester_kind TEXT NOT NULL DEFAULT 'member',
        requester_id TEXT,
        source_thread_id TEXT,
        source_agent_id TEXT,
        source_schedule_id TEXT,
        source_trigger_run_id TEXT,
        openspec_ref TEXT,
        blocked_reason TEXT,
        acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
        auto_created INTEGER NOT NULL DEFAULT 0,
        auto_create_source TEXT,
        started_at TEXT,
        completed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_reconcile_fingerprint TEXT,
        last_reconcile_nudged_at TEXT
      );
      INSERT INTO bot_tasks (
        task_id, root_task_id, title, summary, status, priority,
        owner_bot_id, requester_kind, requester_id, created_at, updated_at
      ) VALUES (
        'tsk_legacy_v18', 'tsk_legacy_v18', 'Legacy v18 task', 'Keep intact',
        'in_progress', 'high', 'bot-a', 'member', 'member-a',
        '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z'
      );
      PRAGMA user_version = 18;
    `);
    legacyDb.close();

    expect(BOT_MEMORY_SCHEMA_VERSION).toBe(20);
    const mem1 = new BotMemoryStore(botStore);

    // Pre-v20 backup created cleanly
    const backupsAfterFirst = fs
      .readdirSync(botStore.botsRootDir)
      .filter((name) => name.startsWith("bots.sqlite.pre-v20-") && name.endsWith(".bak"));
    expect(backupsAfterFirst).toHaveLength(1);

    // Schema version bumped and icon_key column added as nullable
    const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const ver = (inspectDb.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version;
      expect(ver).toBe(20);
      const cols = inspectDb.prepare("PRAGMA table_info(bot_tasks)").all() as Array<{
        name: string;
        type: string;
        notnull: number;
      }>;
      const iconCol = cols.find((c) => c.name === "icon_key");
      expect(iconCol).toMatchObject({ name: "icon_key", type: "TEXT", notnull: 0 });
    } finally {
      inspectDb.close();
    }

    // Legacy row preserved with iconKey = null
    const legacy = mem1.getTask("tsk_legacy_v18");
    expect(legacy).not.toBeNull();
    expect(legacy?.title).toBe("Legacy v18 task");
    expect(legacy?.iconKey).toBeNull();

    // Writing a valid iconKey persists cleanly
    const created = mem1.createTask({
      taskId: "tsk_icon_rocket",
      title: "Rocket launch",
      ownerBotId: "bot-a",
      requesterKind: "member",
      requesterId: "member-a",
      iconKey: "rocket",
    });
    expect(created.iconKey).toBe("rocket");
    expect(mem1.getTask("tsk_icon_rocket")?.iconKey).toBe("rocket");

    mem1.close();

    // Reopening upgraded v20 DB is idempotent and creates no extra backup
    const mem2 = new BotMemoryStore(botStore);
    const backupsAfterSecond = fs
      .readdirSync(botStore.botsRootDir)
      .filter((name) => name.startsWith("bots.sqlite.pre-v20-") && name.endsWith(".bak"));
    expect(backupsAfterSecond).toHaveLength(1);
    expect(mem2.getTask("tsk_legacy_v18")?.iconKey).toBeNull();
    expect(mem2.getTask("tsk_icon_rocket")?.iconKey).toBe("rocket");
    mem2.close();
  });

  it("enforces the 10-icon allowlist and rejects invalid iconKey values", () => {
    expect(BOT_TASK_ICON_KEYS).toEqual([
      "rocket",
      "bug",
      "shield",
      "layers",
      "cpu",
      "database",
      "message-square",
      "file-text",
      "compass",
      "sparkles",
    ]);
    for (const key of BOT_TASK_ICON_KEYS) {
      expect(BotTaskIconKeySchema.parse(key)).toBe(key);
    }
    expect(BotTaskIconKeySchema.safeParse("evil-script").success).toBe(false);
    expect(BotTaskIconKeySchema.safeParse("Rocket").success).toBe(false);
    expect(BotTaskIconKeySchema.safeParse("").success).toBe(false);

    const parsedInvalidRecord = BotTaskRecordSchema.safeParse({
      taskId: "tsk_bad",
      rootTaskId: "tsk_bad",
      title: "Bad icon",
      ownerBotId: "bot-a",
      iconKey: "not-in-allowlist",
      createdAt: "2026-12-31T00:00:00.000Z",
      updatedAt: "2026-12-31T00:00:00.000Z",
    });
    expect(parsedInvalidRecord.success).toBe(false);

    const memoryStore = new BotMemoryStore(botStore);
    try {
      expect(() =>
        memoryStore.createTask({
          title: "Invalid icon",
          ownerBotId: "bot-a",
          iconKey: "not-allowed" as never,
        }),
      ).toThrow(/Invalid iconKey/i);

      const valid = memoryStore.createTask({
        title: "Valid icon",
        ownerBotId: "bot-a",
        iconKey: "shield",
      });
      expect(() =>
        memoryStore.updateTask(valid.taskId, {
          iconKey: "drop-table" as never,
        }),
      ).toThrow(/Invalid iconKey/i);
      expect(memoryStore.getTask(valid.taskId)?.iconKey).toBe("shield");
    } finally {
      memoryStore.close();
    }
  });

  it("propagates iconKey across createTaskForMember, getTaskForMember, listTasksForMember, and topology snapshot", async () => {
    const botA = makeTeamBot("bot-a", "Alpha Bot", "member-a", "team-alpha");
    botStore.upsertBot(botA);
    const memoryStore = new BotMemoryStore(botStore);
    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "host-test",
      getRosterMembers: () => roster,
    });
    const usageLedger = new UsageLedger({ dataDir: tmpDir });
    const graphService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      usageLedger,
      getHostId: () => "host-test",
      getHostName: () => "Test Host",
      getSharePresenceSummary: () => true,
      getRosterMembers: () => roster,
    });
    try {
      const createdWithIcon = await taskService.createTaskForMember({
        actorMemberId: "member-a",
        ownerBotId: "bot-a",
        title: "Fix DB race",
        iconKey: "bug",
      });
      const createdWithoutIcon = await taskService.createTaskForMember({
        actorMemberId: "member-a",
        ownerBotId: "bot-a",
        title: "Default icon task",
      });
      expect(createdWithIcon.task.iconKey).toBe("bug");
      expect(createdWithoutIcon.task.iconKey).toBeNull();

      const fetched = await taskService.getTaskForMember({
        actorMemberId: "member-a",
        taskId: createdWithIcon.task.taskId,
      });
      expect(fetched.found).toBe(true);
      expect(fetched.detail?.task.iconKey).toBe("bug");

      const listed = await taskService.listTasksForMember({
        actorMemberId: "member-a",
        botId: "bot-a",
      });
      const byId = new Map(listed.tasks.map((t) => [t.taskId, t]));
      expect(byId.get(createdWithIcon.task.taskId)?.iconKey).toBe("bug");
      expect(byId.get(createdWithoutIcon.task.taskId)?.iconKey).toBeNull();

      const topo = await graphService.getTopology({
        actorMemberId: "member-a",
        includeHistory30d: false,
      });
      const nodeById = new Map((topo.tasks ?? []).map((t) => [t.taskId, t]));
      expect(nodeById.get(createdWithIcon.task.taskId)?.iconKey).toBe("bug");
      expect(nodeById.get(createdWithoutIcon.task.taskId)?.iconKey).toBeNull();
    } finally {
      usageLedger.close();
      memoryStore.close();
    }
  });
});

function makePersonalBot(id: string, name: string, ownerMemberId: string): BotDefinition {
  return makeBotDefinition({
    id,
    name,
    shortName: name.slice(0, 6),
    scope: "personal",
    teamSlug: null,
    ownerMemberId,
    primaryAgentId: `ag_${id}`,
    guardrails: { ...DEFAULT_BOT_GUARDRAILS, writePolicy: "safe-auto" },
  });
}

describe("Command Center v3 PR-2 write RPCs, auth, idempotency, concurrency, and rollback", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let taskService: BotTaskService;
  let usageLedger: UsageLedger;
  let graphService: BotGraphService;
  let nowClockMs: number;
  let workspaces: CommandCenterWorkspaceSummary[];
  let dispatchCalls: Array<{ botId: string; message: string; threadId?: string | null }>;
  let dispatchImpl: (params: {
    botId: string;
    threadId?: string | null;
    actorMemberId: string;
    message: string;
  }) => Promise<{ ok: boolean; threadId: string; agentId: string }>;
  let graphMutatedEvents: Array<{ botIds: string[]; taskId?: string | null; eventKind?: string }>;
  let writes: CommandCenterWritesService;

  const roster: TeamMemberProfile[] = [
    makeMember("member-a", "Alice", ["team-alpha"]),
    makeMember("member-b", "Bob", ["team-beta"]),
  ];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-v3-writes-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "host-test",
      getRosterMembers: () => roster,
    });
    usageLedger = new UsageLedger({ dataDir: tmpDir });
    graphService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      usageLedger,
      getHostId: () => "host-test",
      getHostName: () => "Test Host",
      getSharePresenceSummary: () => true,
      getRosterMembers: () => roster,
    });
    nowClockMs = Date.parse("2026-12-31T08:00:00.000Z");
    workspaces = [
      { id: "ws-alice", ownerKind: "member", ownerId: "member-a" },
      { id: "ws-bot-a", ownerKind: "bot", ownerId: "bot-a-priv" },
      { id: "ws-bob", ownerKind: "member", ownerId: "member-b" },
    ];
    dispatchCalls = [];
    dispatchImpl = async (params) => {
      dispatchCalls.push({
        botId: params.botId,
        message: params.message,
        threadId: params.threadId,
      });
      return {
        ok: true,
        threadId: `thr_out_${dispatchCalls.length}`,
        agentId: `ag_out_${dispatchCalls.length}`,
      };
    };
    graphMutatedEvents = [];
    writes = new CommandCenterWritesService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "host-test",
      getRosterMembers: () => roster,
      listWorkspaces: async () => workspaces,
      dispatchSender: (params) => dispatchImpl(params),
      onGraphMutated: (ev) => {
        graphMutatedEvents.push(ev);
        graphService.invalidateTopologyCache();
        taskService.notifyGraphSync({
          botIds: ev.botIds,
          taskId: ev.taskId ?? null,
          eventKind: "sync",
        });
      },
      nowMs: () => nowClockMs,
    });

    botStore.upsertBot(makePersonalBot("bot-a-priv", "Alice Priv", "member-a"));
    botStore.upsertBot(makeTeamBot("bot-alpha", "Alpha Team", "member-a", "team-alpha"));
    botStore.upsertBot(makeTeamBot("bot-alpha-2", "Alpha Reviewer", "member-a", "team-alpha"));
    botStore.upsertBot(makePersonalBot("bot-b-priv", "Bob Priv", "member-b"));
    const hiddenBot = makePersonalBot("bot-a-hidden", "Hidden Bot", "member-a");
    hiddenBot.hidden = true;
    botStore.upsertBot(hiddenBot);
    const pausedBot = makePersonalBot("bot-a-paused", "Paused Bot", "member-a");
    pausedBot.guardrails = { ...pausedBot.guardrails, pausedByGuardrail: true };
    botStore.upsertBot(pausedBot);
  });

  afterEach(() => {
    usageLedger.close();
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function seedNeedsReplyThread(threadId: string, botId: string): void {
    const ts = new Date(nowClockMs - 10_000).toISOString();
    memoryStore.upsertThread({
      threadId,
      botId,
      agentId: `ag_${threadId}`,
      title: "Blocked decision",
      isPrimary: true,
      createdByMemberId: "member-a",
      createdAt: ts,
      lastActivityAt: ts,
      lastTurnStopKind: "asks_user",
      lastTurnAsksUser: true,
      delegationSettledAt: null,
    });
  }

  function countRows(table: "bot_tasks" | "bot_delegations" | "bot_task_events"): number {
    const db = new DatabaseSync(memoryStore.dbPath, { readOnly: true });
    try {
      const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as { cnt: number };
      return Number(row.cnt);
    } finally {
      db.close();
    }
  }

  it("enforces negative authorization across all 3 write RPCs and workspace visibility with zero DB mutation", async () => {
    seedNeedsReplyThread("thr_alice_priv", "bot-a-priv");
    const aliceTask = memoryStore.createTask({
      taskId: "tsk_alice_priv",
      title: "Secret task",
      ownerBotId: "bot-a-priv",
      requesterKind: "member",
      requesterId: "member-a",
      status: "in_progress",
      nowIso: "2026-12-31T07:55:00.000Z",
    });

    const initialTasks = countRows("bot_tasks");
    const initialDelegations = countRows("bot_delegations");
    const initialEvents = countRows("bot_task_events");

    // Member B cannot reply_and_dispatch on Member A's private thread
    await expect(
      writes.threadReplyAndDispatch({
        actorMemberId: "member-b",
        threadId: "thr_alice_priv",
        decisionText: "Hijack decision",
        targetBotId: "bot-b-priv",
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });

    // Member B cannot task_action (accept/close/transfer) on Member A's private task
    for (const action of ["accept", "close", "transfer"] as const) {
      await expect(
        writes.taskAction({
          actorMemberId: "member-b",
          taskId: aliceTask.taskId,
          action,
          ...(action === "transfer" ? { targetBotId: "bot-b-priv" } : {}),
        }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    }

    // Member B cannot direct_delegate to Member A's private bot
    await expect(
      writes.directDelegate({
        actorMemberId: "member-b",
        targetBotId: "bot-a-priv",
        title: "Unauthorized delegate",
        summary: "Should be denied",
        priority: "normal",
        iconKey: "shield",
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });

    // Member B cannot pass Member A's private workspace or an invisible workspace ID
    for (const wsId of ["ws-alice", "ws-bot-a", "ws-nonexistent"]) {
      await expect(
        writes.directDelegate({
          actorMemberId: "member-b",
          targetBotId: "bot-b-priv",
          title: "Probe workspace",
          summary: "",
          priority: "normal",
          workspaceId: wsId,
        }),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    }

    // Empty actorMemberId denied
    await expect(
      writes.directDelegate({
        actorMemberId: "   ",
        targetBotId: "bot-a-priv",
        title: "No actor",
        summary: "",
        priority: "normal",
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });

    // Hidden and paused bots rejected with INVALID_TARGET_BOT
    await expect(
      writes.directDelegate({
        actorMemberId: "member-a",
        targetBotId: "bot-a-hidden",
        title: "Hidden target",
        summary: "",
        priority: "normal",
      }),
    ).rejects.toMatchObject({ code: "INVALID_TARGET_BOT" });
    await expect(
      writes.directDelegate({
        actorMemberId: "member-a",
        targetBotId: "bot-a-paused",
        title: "Paused target",
        summary: "",
        priority: "normal",
      }),
    ).rejects.toMatchObject({ code: "INVALID_TARGET_BOT" });

    // Zero DB mutation, zero dispatches, zero graph broadcasts
    expect(countRows("bot_tasks")).toBe(initialTasks);
    expect(countRows("bot_delegations")).toBe(initialDelegations);
    expect(countRows("bot_task_events")).toBe(initialEvents);
    expect(dispatchCalls).toHaveLength(0);
    expect(graphMutatedEvents).toHaveLength(0);
    expect(memoryStore.getThread("thr_alice_priv")?.lastTurnAsksUser).toBe(true);
    expect(memoryStore.getThread("thr_alice_priv")?.delegationSettledAt).toBeNull();
    expect(memoryStore.getTask(aliceTask.taskId)?.status).toBe("in_progress");
    expect(memoryStore.getTask(aliceTask.taskId)?.ownerBotId).toBe("bot-a-priv");
  });

  it("rejects invalid iconKey values at RPC Zod contract boundary", () => {
    expect(
      teamCollabBotsDirectDelegateRpc.input.safeParse({
        actorMemberId: "member-a",
        targetBotId: "bot-a-priv",
        title: "Bad icon",
        iconKey: "not-a-valid-icon",
      }).success,
    ).toBe(false);
    expect(
      teamCollabBotsThreadReplyAndDispatchRpc.input.safeParse({
        actorMemberId: "member-a",
        threadId: "thr_1",
        decisionText: "Ship it",
        targetBotId: "bot-alpha",
        iconKey: "invalid-icon",
      }).success,
    ).toBe(false);
    expect(
      teamCollabBotsTaskActionRpc.input.safeParse({
        actorMemberId: "member-a",
        taskId: "tsk_1",
        action: "invalid",
      }).success,
    ).toBe(false);
  });

  it("handles idempotency replay, payload mismatch conflict, concurrent in-flight dedupe, cross-member isolation, TTL, and LRU eviction", async () => {
    const startGen = graphService.getWriteGeneration();
    let releaseDispatch!: () => void;
    let firstStarted!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseDispatch = resolve;
    });
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });

    dispatchImpl = async (params) => {
      dispatchCalls.push({ botId: params.botId, message: params.message });
      if (dispatchCalls.length === 1) {
        firstStarted();
        await gate;
      }
      return {
        ok: true,
        threadId: `thr_del_${dispatchCalls.length}`,
        agentId: `ag_del_${dispatchCalls.length}`,
      };
    };

    // Concurrent double-fire with identical actor + idempotencyKey + payload executes only ONCE
    const p1 = writes.directDelegate({
      actorMemberId: "member-a",
      targetBotId: "bot-a-priv",
      title: "Launch v3",
      summary: "Execute launch checklist",
      priority: "high",
      iconKey: "rocket",
      idempotencyKey: "idem-shared-1",
    });
    await started;
    const p2 = writes.directDelegate({
      actorMemberId: "member-a",
      targetBotId: "bot-a-priv",
      title: "Launch v3",
      summary: "Execute launch checklist",
      priority: "high",
      iconKey: "rocket",
      idempotencyKey: "idem-shared-1",
    });
    // In-flight mismatch MUST fail immediately
    await expect(
      writes.directDelegate({
        actorMemberId: "member-a",
        targetBotId: "bot-a-priv",
        title: "DIFFERENT TITLE",
        summary: "Execute launch checklist",
        priority: "high",
        iconKey: "rocket",
        idempotencyKey: "idem-shared-1",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT_IDEMPOTENCY_MISMATCH" });

    releaseDispatch();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.replayed).toBe(false);
    expect(r2.replayed).toBe(true);
    expect(r2.taskId).toBe(r1.taskId);
    expect(r2.delegationId).toBe(r1.delegationId);
    expect(r1.iconKey).toBe("rocket");
    expect(dispatchCalls).toHaveLength(1);
    expect(countRows("bot_tasks")).toBe(1);
    expect(graphService.getWriteGeneration()).toBeGreaterThan(startGen);

    // Same key + same payload after completion returns cached result
    const r3 = await writes.directDelegate({
      actorMemberId: "member-a",
      targetBotId: "bot-a-priv",
      title: "Launch v3",
      summary: "Execute launch checklist",
      priority: "high",
      iconKey: "rocket",
      idempotencyKey: "idem-shared-1",
    });
    expect(r3.replayed).toBe(true);
    expect(r3.taskId).toBe(r1.taskId);
    expect(dispatchCalls).toHaveLength(1);

    // Same key + different payload after completion fails with CONFLICT_IDEMPOTENCY_MISMATCH
    await expect(
      writes.directDelegate({
        actorMemberId: "member-a",
        targetBotId: "bot-a-priv",
        title: "Tampered payload",
        summary: "Execute launch checklist",
        priority: "high",
        iconKey: "rocket",
        idempotencyKey: "idem-shared-1",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT_IDEMPOTENCY_MISMATCH" });

    // Cross-member SAME idempotencyKey MUST NOT share cache or leak Member A's result
    const bobRes = await writes.directDelegate({
      actorMemberId: "member-b",
      targetBotId: "bot-b-priv",
      title: "Bob own task",
      summary: "Independent",
      priority: "normal",
      iconKey: "compass",
      idempotencyKey: "idem-shared-1",
    });
    expect(bobRes.replayed).toBe(false);
    expect(bobRes.taskId).not.toBe(r1.taskId);
    expect(bobRes.targetBotId).toBe("bot-b-priv");
    expect(dispatchCalls).toHaveLength(2);

    // Bounded LRU + TTL check and non-caching of failures
    let clock = 1_000;
    const bounded = new BoundedIdempotencyCache({
      ttlMs: 5_000,
      maxEntries: 2,
      nowMs: () => clock,
    });
    let calls = 0;
    await expect(
      bounded.run({
        actorMemberId: "a",
        rpcName: "r",
        idempotencyKey: "fail-k",
        payload: { x: 1 },
        execute: async () => {
          calls += 1;
          throw new Error("boom");
        },
      }),
    ).rejects.toThrow("boom");
    expect(bounded.size).toBe(0);
    await bounded.run({
      actorMemberId: "a",
      rpcName: "r",
      idempotencyKey: "k1",
      payload: { x: 1 },
      execute: async () => ({ v: ++calls, replayed: false }),
    });
    await bounded.run({
      actorMemberId: "a",
      rpcName: "r",
      idempotencyKey: "k2",
      payload: { x: 2 },
      execute: async () => ({ v: ++calls, replayed: false }),
    });
    await bounded.run({
      actorMemberId: "a",
      rpcName: "r",
      idempotencyKey: "k3",
      payload: { x: 3 },
      execute: async () => ({ v: ++calls, replayed: false }),
    });
    expect(bounded.size).toBe(2);
    // TTL expiration allows re-execution
    clock += 6_000;
    const afterTtl = await bounded.run({
      actorMemberId: "a",
      rpcName: "r",
      idempotencyKey: "k3",
      payload: { x: 3 },
      execute: async () => ({ v: ++calls, replayed: false }),
    });
    expect(afterTtl.replayed).toBe(false);
    expect(afterTtl.v).toBe(5);
  });

  it("enforces expectedUpdatedAt optimistic lock, writes task_events on accept/close/transfer, and invalidates graph cache", async () => {
    const t1 = memoryStore.createTask({
      taskId: "tsk_accept",
      title: "Accept me",
      ownerBotId: "bot-alpha",
      requesterKind: "member",
      requesterId: "member-a",
      status: "in_progress",
      nowIso: "2026-12-31T07:50:00.000Z",
    });

    // Stale expectedUpdatedAt rejected with CONFLICT_STALE_VERSION
    await expect(
      writes.taskAction({
        actorMemberId: "member-a",
        taskId: t1.taskId,
        action: "accept",
        expectedUpdatedAt: "2026-12-31T07:49:00.000Z",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT_STALE_VERSION" });
    expect(memoryStore.getTask(t1.taskId)?.status).toBe("in_progress");

    const genBefore = graphService.getWriteGeneration();
    const transferRes = await writes.taskAction({
      actorMemberId: "member-a",
      taskId: t1.taskId,
      action: "transfer",
      targetBotId: "bot-alpha-2",
      note: "Hand off to reviewer",
      expectedUpdatedAt: t1.updatedAt,
    });
    expect(transferRes.ok).toBe(true);
    expect(transferRes.previousOwnerBotId).toBe("bot-alpha");
    expect(transferRes.task.ownerBotId).toBe("bot-alpha-2");
    expect(graphService.getWriteGeneration()).toBeGreaterThan(genBefore);

    const acceptRes = await writes.taskAction({
      actorMemberId: "member-a",
      taskId: t1.taskId,
      action: "accept",
      note: "Looks good",
      expectedUpdatedAt: transferRes.task.updatedAt,
    });
    expect(acceptRes.task.status).toBe("done");
    expect(acceptRes.previousStatus).toBe("in_progress");

    // Repeated action on terminal task returns CONFLICT_ALREADY_SETTLED
    await expect(
      writes.taskAction({
        actorMemberId: "member-a",
        taskId: t1.taskId,
        action: "close",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT_ALREADY_SETTLED" });

    // Check recorded bot_task_events
    const events = memoryStore.listTaskEvents(t1.taskId);
    const transferEv = events.find((e) => e.eventKind === "reassigned");
    const acceptEv = events.find((e) => e.eventKind === "status_changed");
    expect(transferEv?.fromBotId).toBe("bot-alpha");
    expect(transferEv?.toBotId).toBe("bot-alpha-2");
    expect(JSON.parse(transferEv?.detailJson ?? "{}")).toMatchObject({
      action: "transfer",
      note: "Hand off to reviewer",
      actorMemberId: "member-a",
    });
    expect(acceptEv?.fromStatus).toBe("in_progress");
    expect(acceptEv?.toStatus).toBe("done");
    expect(JSON.parse(acceptEv?.detailJson ?? "{}")).toMatchObject({
      action: "accept",
      note: "Looks good",
      actorMemberId: "member-a",
    });

    // Close action maps to cancelled
    const t2 = memoryStore.createTask({
      taskId: "tsk_close",
      title: "Close me",
      ownerBotId: "bot-alpha",
      status: "pending",
      nowIso: "2026-12-31T07:50:00.000Z",
    });
    const closeRes = await writes.taskAction({
      actorMemberId: "member-a",
      taskId: t2.taskId,
      action: "close",
      note: "No longer needed",
    });
    expect(closeRes.task.status).toBe("cancelled");
  });

  it("settles thread on thread_reply_and_dispatch, rejects duplicate settlement, redacts secrets, and rolls back on dispatch failure", async () => {
    seedNeedsReplyThread("thr_need_reply", "bot-alpha");
    const genBefore = graphService.getWriteGeneration();

    // First attempt: dispatchSender fails -> rollback restores thread & removes orphan rows
    dispatchImpl = async () => {
      throw new Error("Upstream Paseo unavailable");
    };
    await expect(
      writes.threadReplyAndDispatch({
        actorMemberId: "member-a",
        threadId: "thr_need_reply",
        decisionText: "Proceed with option A",
        targetBotId: "bot-alpha-2",
        iconKey: "layers",
      }),
    ).rejects.toThrow(/Upstream Paseo unavailable/);

    expect(memoryStore.getThread("thr_need_reply")?.lastTurnAsksUser).toBe(true);
    expect(memoryStore.getThread("thr_need_reply")?.delegationSettledAt).toBeNull();
    expect(countRows("bot_tasks")).toBe(0);
    expect(countRows("bot_delegations")).toBe(0);
    expect(countRows("bot_task_events")).toBe(0);

    // Direct delegate failure also cleans up uncommitted task/delegation
    await expect(
      writes.directDelegate({
        actorMemberId: "member-a",
        targetBotId: "bot-alpha-2",
        title: "Should rollback",
        summary: "boom",
        priority: "normal",
        iconKey: "cpu",
      }),
    ).rejects.toThrow(/Upstream Paseo unavailable/);
    expect(countRows("bot_tasks")).toBe(0);
    expect(countRows("bot_delegations")).toBe(0);

    // Second attempt succeeds
    dispatchImpl = async (params) => {
      dispatchCalls.push({ botId: params.botId, message: params.message });
      return { ok: true, threadId: "thr_target_ok", agentId: "ag_target_ok" };
    };
    const res = await writes.threadReplyAndDispatch({
      actorMemberId: "member-a",
      threadId: "thr_need_reply",
      decisionText: "Use token sk-1234567890abcdef1234567890abcdef and proceed",
      targetBotId: "bot-alpha-2",
      title: "Option A rollout sk-1234567890abcdef1234567890abcdef",
      iconKey: "layers",
      workspaceId: "ws-alice",
    });
    expect(res.ok).toBe(true);
    expect(res.iconKey).toBe("layers");
    expect(res.targetThreadId).toBe("thr_target_ok");
    expect(memoryStore.getThread("thr_need_reply")?.lastTurnAsksUser).toBe(false);
    expect(memoryStore.getThread("thr_need_reply")?.delegationSettledAt).toBe(res.settledAt);
    expect(memoryStore.getTask(res.taskId)?.iconKey).toBe("layers");
    expect(memoryStore.getTask(res.taskId)?.title).not.toContain(
      "sk-1234567890abcdef1234567890abcdef",
    );
    expect(memoryStore.getTask(res.taskId)?.summary).not.toContain(
      "sk-1234567890abcdef1234567890abcdef",
    );
    expect(dispatchCalls[0]?.message).not.toContain("sk-1234567890abcdef1234567890abcdef");
    expect(graphService.getWriteGeneration()).toBeGreaterThan(genBefore);

    // Duplicate settlement without idempotencyKey returns CONFLICT_ALREADY_SETTLED
    await expect(
      writes.threadReplyAndDispatch({
        actorMemberId: "member-a",
        threadId: "thr_need_reply",
        decisionText: "Second conflicting decision",
        targetBotId: "bot-alpha-2",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT_ALREADY_SETTLED" });
  });

  it("R1 regressions: H1 transfer replay, H2 directDelegate title redaction, H3 post-dispatch link/read faults & concurrent rollback guard, M4 uniform workspace denial & host-wide roster check, M5 archived thread rejection, L6 actorMemberId control-char rejection, L7 INVALID_ICON_KEY, L8 fallback cache invalidation", async () => {
    // H1: task_action(transfer) retry with same idempotencyKey replays { ok: true, replayed: true }
    const transferable = memoryStore.createTask({
      taskId: "tsk_xfer_idem",
      title: "Transfer idempotent",
      ownerBotId: "bot-alpha",
      requesterKind: "member",
      requesterId: "member-a",
      status: "in_progress",
      nowIso: "2026-12-31T07:50:00.000Z",
    });
    const x1 = await writes.taskAction({
      actorMemberId: "member-a",
      taskId: transferable.taskId,
      action: "transfer",
      targetBotId: "bot-alpha-2",
      note: "First attempt",
      idempotencyKey: "idem-xfer-1",
    });
    const x2 = await writes.taskAction({
      actorMemberId: "member-a",
      taskId: transferable.taskId,
      action: "transfer",
      targetBotId: "bot-alpha-2",
      note: "First attempt",
      idempotencyKey: "idem-xfer-1",
    });
    expect(x1.ok).toBe(true);
    expect(x1.replayed).toBe(false);
    expect(x2.ok).toBe(true);
    expect(x2.replayed).toBe(true);
    expect(x2.eventId).toBe(x1.eventId);

    // H2: directDelegate redacts explicit title in DB and outbound message
    const ddSecret = await writes.directDelegate({
      actorMemberId: "member-a",
      targetBotId: "bot-alpha",
      title: "Rotate key sk-9999999999abcdef9999999999abcdef",
      summary: "Check token sk-8888888888abcdef8888888888abcdef",
      priority: "high",
      iconKey: "shield",
    });
    expect(ddSecret.task.title).not.toContain("sk-9999999999abcdef9999999999abcdef");
    expect(ddSecret.task.summary).not.toContain("sk-8888888888abcdef8888888888abcdef");
    expect(dispatchCalls[dispatchCalls.length - 1]?.message).not.toContain(
      "sk-9999999999abcdef9999999999abcdef",
    );

    // H3a: post-dispatch recordDispatchedTargetThread failure MUST keep settled thread & dispatched task
    seedNeedsReplyThread("thr_h3_keep", "bot-alpha");
    const linkSpy = vi
      .spyOn(memoryStore, "recordDispatchedTargetThread")
      .mockImplementationOnce(() => {
        throw new Error("Transient link write error");
      });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const keptRes = await writes.threadReplyAndDispatch({
      actorMemberId: "member-a",
      threadId: "thr_h3_keep",
      decisionText: "Keep after link error",
      targetBotId: "bot-alpha-2",
    });
    expect(keptRes.ok).toBe(true);
    expect(memoryStore.getThread("thr_h3_keep")?.delegationSettledAt).toBe(keptRes.settledAt);
    expect(memoryStore.getTask(keptRes.taskId)).not.toBeNull();
    expect(warnSpy).toHaveBeenCalled();
    linkSpy.mockRestore();

    // H3b: dispatch failure rollback does NOT overwrite a concurrent new turn AND still invalidates caches
    seedNeedsReplyThread("thr_h3_race", "bot-alpha");
    const mutBefore = graphMutatedEvents.length;
    const genBefore = graphService.getWriteGeneration();
    dispatchImpl = async () => {
      // Simulate a concurrent turn advancing last_activity_at while waiting on dispatchSender
      const raceDb = new DatabaseSync(memoryStore.dbPath);
      try {
        raceDb
          .prepare(
            `UPDATE bot_threads SET last_activity_at = ?, last_turn_asks_user = 1 WHERE thread_id = ?`,
          )
          .run("2026-12-31T08:05:00.000Z", "thr_h3_race");
      } finally {
        raceDb.close();
      }
      throw new Error("Simulated dispatch timeout");
    };
    await expect(
      writes.threadReplyAndDispatch({
        actorMemberId: "member-a",
        threadId: "thr_h3_race",
        decisionText: "Should rollback safely",
        targetBotId: "bot-alpha-2",
      }),
    ).rejects.toThrow(/Simulated dispatch timeout/);
    const afterRaceThread = memoryStore.getThread("thr_h3_race");
    expect(afterRaceThread?.lastActivityAt).toBe("2026-12-31T08:05:00.000Z");
    expect(graphMutatedEvents.length).toBeGreaterThan(mutBefore);
    expect(graphService.getWriteGeneration()).toBeGreaterThan(genBefore);

    // H3c: directDelegate post-dispatch getTaskForMember failure MUST still cache idempotency & prevent double dispatch
    let ddCalls = 0;
    dispatchImpl = async (params) => {
      ddCalls += 1;
      dispatchCalls.push({ botId: params.botId, message: params.message });
      return { ok: true, threadId: `thr_dd_rf_${ddCalls}`, agentId: `ag_dd_rf_${ddCalls}` };
    };
    const readSpy = vi
      .spyOn(taskService, "getTaskForMember")
      .mockRejectedValueOnce(new Error("Temporary read failure"));
    const dd1 = await writes.directDelegate({
      actorMemberId: "member-a",
      targetBotId: "bot-alpha",
      title: "Read fail resilient",
      summary: "Keep idempotency",
      priority: "normal",
      idempotencyKey: "idem-dd-read-fail",
    });
    const dd2 = await writes.directDelegate({
      actorMemberId: "member-a",
      targetBotId: "bot-alpha",
      title: "Read fail resilient",
      summary: "Keep idempotency",
      priority: "normal",
      idempotencyKey: "idem-dd-read-fail",
    });
    expect(dd1.ok).toBe(true);
    expect(dd1.task.taskId).toBe(dd1.taskId);
    expect(dd2.replayed).toBe(true);
    expect(dd2.taskId).toBe(dd1.taskId);
    expect(ddCalls).toBe(1);
    readSpy.mockRestore();
    warnSpy.mockRestore();

    // M4: uniform workspace denial message + non-roster member blocked from host-wide team bot workspace
    const hostWideBot = makeBotDefinition({
      id: "bot-host-wide",
      name: "Host Wide",
      shortName: "HW",
      scope: "team",
      teamSlug: null,
      ownerMemberId: "member-a",
      primaryAgentId: "ag_hw",
      guardrails: { ...DEFAULT_BOT_GUARDRAILS, writePolicy: "safe-auto" },
    });
    botStore.upsertBot(hostWideBot);
    workspaces.push({ id: "ws-hw", ownerKind: "bot", ownerId: "bot-host-wide" });

    await expect(
      writes.directDelegate({
        actorMemberId: "member-b",
        targetBotId: "bot-b-priv",
        title: "Probe missing",
        summary: "",
        priority: "normal",
        workspaceId: "ws-does-not-exist",
      }),
    ).rejects.toThrow("PERMISSION_DENIED: Workspace 'ws-does-not-exist' is not accessible.");
    await expect(
      writes.directDelegate({
        actorMemberId: "member-b",
        targetBotId: "bot-b-priv",
        title: "Probe member",
        summary: "",
        priority: "normal",
        workspaceId: "ws-alice",
      }),
    ).rejects.toThrow("PERMISSION_DENIED: Workspace 'ws-alice' is not accessible.");
    await expect(
      writes.directDelegate({
        actorMemberId: "member-b",
        targetBotId: "bot-b-priv",
        title: "Probe bot",
        summary: "",
        priority: "normal",
        workspaceId: "ws-bot-a",
      }),
    ).rejects.toThrow("PERMISSION_DENIED: Workspace 'ws-bot-a' is not accessible.");
    await expect(
      writes.directDelegate({
        actorMemberId: "outsider",
        targetBotId: "bot-host-wide",
        title: "Outsider probe",
        summary: "",
        priority: "normal",
        workspaceId: "ws-hw",
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });

    // M5: archived thread rejected with CONFLICT_ALREADY_SETTLED
    seedNeedsReplyThread("thr_archived", "bot-alpha");
    memoryStore.setThreadArchived("thr_archived", true, "user", "2026-12-31T08:01:00.000Z");
    await expect(
      writes.threadReplyAndDispatch({
        actorMemberId: "member-a",
        threadId: "thr_archived",
        decisionText: "Reply on archived",
        targetBotId: "bot-alpha-2",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT_ALREADY_SETTLED" });

    // L6: control chars in actorMemberId rejected by TeamMemberIdSchema
    const badSamples: Array<{
      parse: (v: unknown) => { success: boolean };
      sample: Record<string, unknown>;
    }> = [
      {
        parse: (v) => teamCollabBotsThreadReplyAndDispatchRpc.input.safeParse(v),
        sample: {
          actorMemberId: "member-a\0evil",
          threadId: "thr_1",
          decisionText: "Go",
          targetBotId: "bot-alpha",
        },
      },
      {
        parse: (v) => teamCollabBotsTaskActionRpc.input.safeParse(v),
        sample: { actorMemberId: "member-a\0evil", taskId: "tsk_1", action: "accept" },
      },
      {
        parse: (v) => teamCollabBotsDirectDelegateRpc.input.safeParse(v),
        sample: { actorMemberId: "member-a\0evil", targetBotId: "bot-alpha", title: "X" },
      },
    ];
    for (const { parse, sample } of badSamples) {
      expect(parse(sample).success).toBe(false);
    }

    // L7: invalid iconKey at service layer returns INVALID_ICON_KEY
    await expect(
      writes.directDelegate({
        actorMemberId: "member-a",
        targetBotId: "bot-alpha",
        title: "Bad icon service",
        summary: "",
        priority: "normal",
        iconKey: "bad-icon" as never,
      }),
    ).rejects.toMatchObject({ code: "INVALID_ICON_KEY" });

    // L8: default notifyMutated fallback (no onGraphMutated provided) calls invalidateTaskCountsCache
    const countsSpy = vi.spyOn(taskService, "invalidateTaskCountsCache");
    const syncSpy = vi.spyOn(taskService, "notifyGraphSync");
    const fallbackWrites = new CommandCenterWritesService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "host-test",
      getRosterMembers: () => roster,
      nowMs: () => nowClockMs,
    });
    const tL8 = memoryStore.createTask({
      taskId: "tsk_l8",
      title: "Fallback cache test",
      ownerBotId: "bot-alpha",
      status: "pending",
    });
    await fallbackWrites.taskAction({
      actorMemberId: "member-a",
      taskId: tL8.taskId,
      action: "close",
    });
    expect(countsSpy).toHaveBeenCalled();
    expect(syncSpy).toHaveBeenCalled();
    countsSpy.mockRestore();
    syncSpy.mockRestore();
  });
});
