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
import { UsageLedger } from "../server/usage-ledger.js";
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
