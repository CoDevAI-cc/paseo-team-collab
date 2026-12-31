// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

  it("upgrades a v18 SQLite database to v19 with nullable icon_key, pre-v19 backup, and idempotent reopen", () => {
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

    expect(BOT_MEMORY_SCHEMA_VERSION).toBe(19);
    const mem1 = new BotMemoryStore(botStore);

    // Pre-v19 backup created cleanly
    const backupsAfterFirst = fs
      .readdirSync(botStore.botsRootDir)
      .filter((name) => name.startsWith("bots.sqlite.pre-v19-") && name.endsWith(".bak"));
    expect(backupsAfterFirst).toHaveLength(1);

    // Schema version bumped and icon_key column added as nullable
    const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const ver = (inspectDb.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version;
      expect(ver).toBe(19);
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

    // Reopening upgraded v19 DB is idempotent and creates no extra backup
    const mem2 = new BotMemoryStore(botStore);
    const backupsAfterSecond = fs
      .readdirSync(botStore.botsRootDir)
      .filter((name) => name.startsWith("bots.sqlite.pre-v19-") && name.endsWith(".bak"));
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
      title: "Option A rollout",
      iconKey: "layers",
      workspaceId: "ws-alice",
    });
    expect(res.ok).toBe(true);
    expect(res.iconKey).toBe("layers");
    expect(res.targetThreadId).toBe("thr_target_ok");
    expect(memoryStore.getThread("thr_need_reply")?.lastTurnAsksUser).toBe(false);
    expect(memoryStore.getThread("thr_need_reply")?.delegationSettledAt).toBe(res.settledAt);
    expect(memoryStore.getTask(res.taskId)?.iconKey).toBe("layers");
    expect(memoryStore.getTask(res.taskId)?.summary).not.toContain(
      "sk-1234567890abcdef1234567890abcdef",
    );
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
});
