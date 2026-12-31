import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { BOT_MEMORY_SCHEMA_VERSION, BotMemoryStore } from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("bots.sqlite v20 cross-host dispatch schema migration", () => {
  it("upgrades v18 -> v20 directly with 0o600 backup, nullable columns, sparse index, and trigram FTS", () => {
    const dataDir = makeTempDir("team-collab-v18-to-v20-");
    const botStore = new BotStore({ dataDir });
    const dbPath = path.join(botStore.botsRootDir, "bots.sqlite");
    fs.mkdirSync(botStore.botsRootDir, { recursive: true });

    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE bot_dispatches (
        dispatch_id TEXT PRIMARY KEY,
        source_bot_id TEXT NOT NULL,
        source_thread_id TEXT,
        target_agent_id TEXT NOT NULL,
        workspace_id TEXT,
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        notify_on_complete INTEGER NOT NULL DEFAULT 1,
        callback_delivered INTEGER NOT NULL DEFAULT 0,
        callback_delivered_at TEXT,
        callback_attempts INTEGER NOT NULL DEFAULT 0,
        callback_last_error TEXT,
        callback_retryability TEXT,
        callback_next_retry_at TEXT,
        prompt_preview TEXT NOT NULL DEFAULT '',
        result_summary TEXT,
        task_id TEXT,
        turn_id TEXT,
        queued_behind_turn_id TEXT,
        recipe_id TEXT,
        recipe_version TEXT,
        recipe_digest TEXT,
        model_tier TEXT,
        review_score INTEGER,
        review_outcome TEXT,
        miss_tags_json TEXT,
        hub_reported_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );
      INSERT INTO bot_dispatches (
        dispatch_id, source_bot_id, target_agent_id, workspace_id,
        action, status, prompt_preview, created_at, updated_at
      ) VALUES (
        'dsp_legacy_v18', 'bot-cto', 'ag_local_1', 'ws_local_1',
        'create', 'running', 'legacy local task',
        '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z'
      );
      CREATE VIRTUAL TABLE bot_memory_fts USING fts5(bot_id UNINDEXED, rel_path, content, tokenize='trigram');
      INSERT INTO bot_memory_fts (bot_id, rel_path, content) VALUES ('bot-cto', 'MEMORY.md', '跨主机派发测试记忆');
      PRAGMA user_version = 18;
    `);
    legacy.close();

    expect(BOT_MEMORY_SCHEMA_VERSION).toBe(20);
    const store = new BotMemoryStore(botStore);

    const backups = fs
      .readdirSync(botStore.botsRootDir)
      .filter((name) => name.startsWith("bots.sqlite.pre-v20-") && name.endsWith(".bak"));
    expect(backups).toHaveLength(1);
    const bakPath = path.join(botStore.botsRootDir, backups[0]!);
    if (process.platform !== "win32") {
      expect(fs.statSync(bakPath).mode & 0o777).toBe(0o600);
    }

    const bakDb = new DatabaseSync(bakPath, { readOnly: true });
    try {
      expect(
        (bakDb.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      ).toBe(18);
      const bakCols = (
        bakDb.prepare("PRAGMA table_info(bot_dispatches)").all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(bakCols).not.toContain("target_server_id");
    } finally {
      bakDb.close();
    }

    const migrated = store.getBotDispatch("dsp_legacy_v18");
    expect(migrated).not.toBeNull();
    expect(migrated?.targetServerId).toBeNull();
    expect(migrated?.originServerId).toBeNull();

    const inspect = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(
        (inspect.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      ).toBe(20);
      const cols = new Set(
        (inspect.prepare("PRAGMA table_info(bot_dispatches)").all() as Array<{ name: string }>).map(
          (c) => c.name,
        ),
      );
      expect(cols.has("target_server_id")).toBe(true);
      expect(cols.has("origin_server_id")).toBe(true);
      const idx = inspect
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_bot_dispatches_remote_running'",
        )
        .get() as { name: string; sql: string } | undefined;
      expect(idx?.name).toBe("idx_bot_dispatches_remote_running");
      expect(idx?.sql).toContain("target_server_id IS NOT NULL");
      const ftsRow = inspect
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bot_memory_fts'")
        .get() as { sql?: string };
      expect(ftsRow?.sql).toMatch(/tokenize\s*=\s*['"]?trigram['"]?/i);
    } finally {
      inspect.close();
    }

    store.close();
  });

  it("upgrades v19 -> v20 incrementally without touching bot_tasks.icon_key and reopens idempotently", () => {
    const dataDir = makeTempDir("team-collab-v19-to-v20-");
    const botStore = new BotStore({ dataDir });
    const dbPath = path.join(botStore.botsRootDir, "bots.sqlite");
    fs.mkdirSync(botStore.botsRootDir, { recursive: true });

    const v19 = new DatabaseSync(dbPath);
    v19.exec(`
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
        last_reconcile_nudged_at TEXT,
        icon_key TEXT
      );
      INSERT INTO bot_tasks (
        task_id, root_task_id, title, owner_bot_id, created_at, updated_at, icon_key
      ) VALUES (
        'tsk_v19_keep', 'tsk_v19_keep', 'Keep icon_key', 'bot-cto',
        '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z', 'rocket'
      );
      PRAGMA user_version = 19;
    `);
    v19.close();

    const store1 = new BotMemoryStore(botStore);
    const localDsp = store1.createBotDispatch({
      dispatchId: "dsp_local_only",
      sourceBotId: "bot-cto",
      targetAgentId: "ag_local",
      action: "create",
      createdAt: "2026-12-30T00:01:00.000Z",
    });
    const remoteDsp = store1.createBotDispatch({
      dispatchId: "dsp_remote_ez1",
      sourceBotId: "bot-cto",
      targetAgentId: "ag_remote_1",
      workspaceId: "ws_remote_1",
      targetServerId: "ez-dev1",
      originServerId: "m4",
      action: "create",
      createdAt: "2026-12-30T00:02:00.000Z",
    });
    expect(localDsp.targetServerId).toBeNull();
    expect(remoteDsp.targetServerId).toBe("ez-dev1");
    expect(remoteDsp.originServerId).toBe("m4");

    const remoteRunning = store1.listRunningRemoteDispatches(20);
    expect(remoteRunning.map((d) => d.dispatchId)).toEqual(["dsp_remote_ez1"]);
    store1.close();

    const backupsAfterFirst = fs
      .readdirSync(botStore.botsRootDir)
      .filter((name) => name.startsWith("bots.sqlite.pre-v20-") && name.endsWith(".bak"));
    expect(backupsAfterFirst).toHaveLength(1);

    // Reopen at v20: idempotent, no extra backup, icon_key intact
    const store2 = new BotMemoryStore(botStore);
    expect(store2.getBotDispatch("dsp_remote_ez1")?.targetServerId).toBe("ez-dev1");
    expect(store2.getBotDispatch("dsp_local_only")?.targetServerId).toBeNull();
    store2.close();

    const backupsAfterSecond = fs
      .readdirSync(botStore.botsRootDir)
      .filter((name) => name.startsWith("bots.sqlite.pre-v20-") && name.endsWith(".bak"));
    expect(backupsAfterSecond).toHaveLength(1);

    const check = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = check
        .prepare("SELECT icon_key FROM bot_tasks WHERE task_id = 'tsk_v19_keep'")
        .get() as { icon_key: string | null } | undefined;
      expect(row?.icon_key).toBe("rocket");
      expect(
        (check.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      ).toBe(20);
    } finally {
      check.close();
    }
  });
});
