// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BOT_MEMORY_SCHEMA_VERSION,
  BotMemoryStore,
  HUB_SYNC_STREAM_WATERMARK_ENTITY_ID,
  isPreMigrationBackupFilename,
  rotatePreMigrationBackups,
} from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import type { HubCredentials } from "../server/hub-credentials.js";
import {
  HUB_SYNC_STREAM_RECIPE_RUNS,
  HubRecipeRunsReporter,
  type RecipeRunIngestItem,
} from "../server/hub-recipe-runs-reporter.js";
import { resolveEffectiveRetentionDays, UsageLedger } from "../server/usage-ledger.js";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  HUB_BOUND_RETENTION_DAYS_DEFAULT,
  STANDALONE_RETENTION_DAYS_DEFAULT,
  teamCollabSettings,
  TeamCollabSettingsSchema,
  validateHubRetentionDays,
} from "../shared/settings.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

const TEST_HUB: HubCredentials = {
  hubUrl: "https://hub.example.test",
  envCredential: "cdah_env_phase0_test_token_123456",
  envId: 7,
  envSlug: "phase0-test",
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeOwner() {
  return {
    id: "alice",
    name: "Alice",
    email: "alice@acme.example",
    kind: "member" as const,
    assignedAt: "2026-01-01T00:00:00.000Z",
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function seedMinimalV20Db(dbPath: string): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE bot_dispatches (
      dispatch_id TEXT PRIMARY KEY,
      source_bot_id TEXT NOT NULL,
      source_thread_id TEXT,
      target_agent_id TEXT NOT NULL,
      workspace_id TEXT,
      target_server_id TEXT,
      origin_server_id TEXT,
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
      dispatch_id, source_bot_id, target_agent_id, action, status,
      recipe_id, recipe_version, created_at, updated_at, completed_at
    ) VALUES (
      'dsp_legacy_v20', 'bot-cto', 'ag_legacy', 'create', 'completed',
      'code-review', 'v1', '2026-12-30T00:00:00.000Z',
      '2026-12-30T00:01:00.000Z', '2026-12-30T00:01:00.000Z'
    );
    PRAGMA user_version = 20;
  `);
  db.close();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 0: cross-version .bak global rotation", () => {
  it("recognizes pre-v* and legacy bak-pre-v* names while excluding -wal/-shm sidecars", () => {
    expect(
      isPreMigrationBackupFilename(
        "bots.sqlite.pre-v15-2026-01-01T00-00-00-000Z.bak",
        "bots.sqlite",
      ),
    ).toBe(true);
    expect(
      isPreMigrationBackupFilename(
        "bots.sqlite.pre-v21-2026-12-31T00-00-00-000Z.bak",
        "bots.sqlite",
      ),
    ).toBe(true);
    expect(isPreMigrationBackupFilename("bots.sqlite.bak-pre-v17", "bots.sqlite")).toBe(true);
    expect(
      isPreMigrationBackupFilename(
        "bots.sqlite.bak-pre-v18-2026-02-01T00-00-00-000Z.bak",
        "bots.sqlite",
      ),
    ).toBe(true);
    expect(
      isPreMigrationBackupFilename(
        "bots.sqlite.pre-v15-2026-01-01T00-00-00-000Z.bak-wal",
        "bots.sqlite",
      ),
    ).toBe(false);
    expect(
      isPreMigrationBackupFilename(
        "bots.sqlite.pre-v15-2026-01-01T00-00-00-000Z.bak-shm",
        "bots.sqlite",
      ),
    ).toBe(false);
    expect(isPreMigrationBackupFilename("bots.sqlite", "bots.sqlite")).toBe(false);
    expect(isPreMigrationBackupFilename("bots.sqlite-wal", "bots.sqlite")).toBe(false);
    expect(isPreMigrationBackupFilename("bots.sqlite-shm", "bots.sqlite")).toBe(false);
  });

  it("globally retains only the 2 newest backups across v15/v17/v18/v20/v21 and deletes stale/orphan sidecars", () => {
    const dataDir = makeTempDir("team-collab-bak-rotate-");
    const botStore = new BotStore({ dataDir });
    const dbPath = path.join(botStore.botsRootDir, "bots.sqlite");
    seedMinimalV20Db(dbPath);

    const seeded: Array<{ name: string; mtimeSec: number; sidecars?: boolean }> = [
      {
        name: "bots.sqlite.pre-v15-2026-01-01T00-00-00-000Z.bak",
        mtimeSec: 1_700_000_015,
        sidecars: true,
      },
      { name: "bots.sqlite.bak-pre-v16", mtimeSec: 1_700_000_016, sidecars: true },
      {
        name: "bots.sqlite.pre-v17-2026-01-03T00-00-00-000Z.bak",
        mtimeSec: 1_700_000_017,
        sidecars: true,
      },
      {
        name: "bots.sqlite.pre-v18-2026-01-04T00-00-00-000Z.bak",
        mtimeSec: 1_700_000_018,
        sidecars: true,
      },
      {
        name: "bots.sqlite.pre-v20-2026-01-05T00-00-00-000Z.bak",
        mtimeSec: 1_700_000_020,
        sidecars: true,
      },
    ];
    for (const item of seeded) {
      const full = path.join(botStore.botsRootDir, item.name);
      fs.writeFileSync(full, item.name, { mode: 0o600 });
      fs.utimesSync(full, item.mtimeSec, item.mtimeSec);
      if (item.sidecars) {
        fs.writeFileSync(`${full}-wal`, "wal", { mode: 0o600 });
        fs.writeFileSync(`${full}-shm`, "shm", { mode: 0o600 });
      }
    }
    // Orphan sidecar whose parent .bak was already deleted earlier
    fs.writeFileSync(
      path.join(botStore.botsRootDir, "bots.sqlite.pre-v14-2025-12-01T00-00-00-000Z.bak-wal"),
      "orphan-wal",
      { mode: 0o600 },
    );
    fs.writeFileSync(
      path.join(botStore.botsRootDir, "bots.sqlite.pre-v14-2025-12-01T00-00-00-000Z.bak-shm"),
      "orphan-shm",
      { mode: 0o600 },
    );
    // Unrelated file must never be deleted
    const keepUnrelated = path.join(botStore.botsRootDir, "notes.bak");
    fs.writeFileSync(keepUnrelated, "keep");

    const mem = new BotMemoryStore(botStore);
    mem.close();

    const entries = fs.readdirSync(botStore.botsRootDir);
    const remainingBackups = entries.filter((name) =>
      isPreMigrationBackupFilename(name, "bots.sqlite"),
    );
    expect(remainingBackups).toHaveLength(2);
    expect(remainingBackups.some((n) => n.startsWith("bots.sqlite.pre-v21-"))).toBe(true);
    expect(remainingBackups.some((n) => n.startsWith("bots.sqlite.pre-v20-"))).toBe(true);
    // v20 was kept so its sidecars stay; all older v14/v15/v16/v17/v18 backups & sidecars are gone
    expect(entries).not.toContain("bots.sqlite.pre-v15-2026-01-01T00-00-00-000Z.bak");
    expect(entries).not.toContain("bots.sqlite.pre-v15-2026-01-01T00-00-00-000Z.bak-wal");
    expect(entries).not.toContain("bots.sqlite.pre-v15-2026-01-01T00-00-00-000Z.bak-shm");
    expect(entries).not.toContain("bots.sqlite.bak-pre-v16");
    expect(entries).not.toContain("bots.sqlite.bak-pre-v16-wal");
    expect(entries).not.toContain("bots.sqlite.pre-v17-2026-01-03T00-00-00-000Z.bak");
    expect(entries).not.toContain("bots.sqlite.pre-v18-2026-01-04T00-00-00-000Z.bak-shm");
    expect(entries).not.toContain("bots.sqlite.pre-v14-2025-12-01T00-00-00-000Z.bak-wal");
    expect(entries).not.toContain("bots.sqlite.pre-v14-2025-12-01T00-00-00-000Z.bak-shm");
    expect(fs.existsSync(keepUnrelated)).toBe(true);
  });

  it("breaks mtime ties deterministically by filename timestamp descending", () => {
    const dir = makeTempDir("team-collab-bak-tie-");
    const fixedTime = 1_700_000_000;
    const names = [
      "bots.sqlite.pre-v15-2026-01-01T00-00-00-000Z.bak",
      "bots.sqlite.pre-v17-2026-01-02T00-00-00-000Z.bak",
      "bots.sqlite.pre-v18-2026-01-03T00-00-00-000Z.bak",
    ];
    for (const name of names) {
      const full = path.join(dir, name);
      fs.writeFileSync(full, name);
      fs.utimesSync(full, fixedTime, fixedTime);
    }
    const res = rotatePreMigrationBackups(dir, "bots.sqlite", 2);
    expect(res.kept).toEqual([
      "bots.sqlite.pre-v18-2026-01-03T00-00-00-000Z.bak",
      "bots.sqlite.pre-v17-2026-01-02T00-00-00-000Z.bak",
    ]);
    expect(res.deleted).toEqual(["bots.sqlite.pre-v15-2026-01-01T00-00-00-000Z.bak"]);
  });

  it("M1: protects newly created backup against NTP clock skew and rotates excess backups on already-v21 startup", () => {
    const dir = makeTempDir("team-collab-bak-protect-");
    const newerA = path.join(dir, "bots.sqlite.pre-v20-2026-12-30T00-00-00-000Z.bak");
    const newerB = path.join(dir, "bots.sqlite.pre-v20-2026-12-31T00-00-00-000Z.bak");
    const clockSkewedNew = path.join(dir, "bots.sqlite.pre-v21-2026-01-01T00-00-00-000Z.bak");
    fs.writeFileSync(newerA, "a");
    fs.writeFileSync(newerB, "b");
    fs.writeFileSync(clockSkewedNew, "new");
    fs.utimesSync(newerA, 1_800_000_010, 1_800_000_010);
    fs.utimesSync(newerB, 1_800_000_020, 1_800_000_020);
    // Simulate NTP clock rollback putting the freshly created backup at an older mtime
    fs.utimesSync(clockSkewedNew, 1_600_000_000, 1_600_000_000);

    const res = rotatePreMigrationBackups(dir, "bots.sqlite", 2, {
      protectNames: new Set(["bots.sqlite.pre-v21-2026-01-01T00-00-00-000Z.bak"]),
    });
    expect(res.kept).toEqual([
      "bots.sqlite.pre-v21-2026-01-01T00-00-00-000Z.bak",
      "bots.sqlite.pre-v20-2026-12-31T00-00-00-000Z.bak",
    ]);
    expect(res.deleted).toEqual(["bots.sqlite.pre-v20-2026-12-30T00-00-00-000Z.bak"]);

    // Already-v21 startup still trims >2 stale backups and orphan sidecars
    const dataDir = makeTempDir("team-collab-bak-v21-startup-");
    const botStore = new BotStore({ dataDir });
    const first = new BotMemoryStore(botStore);
    first.close();

    for (const [idx, name] of [
      "bots.sqlite.pre-v17-2026-01-01T00-00-00-000Z.bak",
      "bots.sqlite.pre-v18-2026-01-02T00-00-00-000Z.bak",
      "bots.sqlite.pre-v20-2026-01-03T00-00-00-000Z.bak",
    ].entries()) {
      const full = path.join(botStore.botsRootDir, name);
      fs.writeFileSync(full, name);
      fs.utimesSync(full, 1_700_000_000 + idx * 10, 1_700_000_000 + idx * 10);
      fs.writeFileSync(`${full}-wal`, "wal");
    }

    const second = new BotMemoryStore(botStore);
    second.close();

    const entries = fs.readdirSync(botStore.botsRootDir);
    const remaining = entries.filter((n) => isPreMigrationBackupFilename(n, "bots.sqlite"));
    expect(remaining).toHaveLength(2);
    expect(entries).not.toContain("bots.sqlite.pre-v17-2026-01-01T00-00-00-000Z.bak");
    expect(entries).not.toContain("bots.sqlite.pre-v17-2026-01-01T00-00-00-000Z.bak-wal");
  });
});

describe("Phase 0: hub_sync_state migration & persistent reporter suppression", () => {
  it("migrates legacy v20 DB to v21 with hub_sync_state, persists watermark/chunked states, and reopens idempotently", () => {
    const dataDir = makeTempDir("team-collab-sync-mig-");
    const botStore = new BotStore({ dataDir });
    const dbPath = path.join(botStore.botsRootDir, "bots.sqlite");
    seedMinimalV20Db(dbPath);

    expect(BOT_MEMORY_SCHEMA_VERSION).toBe(21);
    const mem1 = new BotMemoryStore(botStore);
    expect(mem1.getBotDispatch("dsp_legacy_v20")?.recipeId).toBe("code-review");

    // Insert > 500 states to verify chunked IN (...) reads
    const batch = Array.from({ length: 520 }, (_, i) => ({
      streamKey: HUB_SYNC_STREAM_RECIPE_RUNS,
      entityId: `dsp_bulk_${i}`,
      status: i % 2 === 0 ? ("acked" as const) : ("rejected" as const),
      fingerprint: `fp_${i}`,
      sourceUpdatedAt: "2026-12-30T00:00:00.000Z",
      ackedAt: i % 2 === 0 ? "2026-12-30T01:00:00.000Z" : null,
      lastErrorCode: i % 2 === 0 ? null : "INVALID_FIELD",
      updatedAt: "2026-12-30T01:00:00.000Z",
    }));
    expect(mem1.upsertHubSyncStates(batch)).toBe(520);
    mem1.setHubSyncWatermark(HUB_SYNC_STREAM_RECIPE_RUNS, "cursor_2026-12-30_520");
    mem1.close();

    // Reopen and verify persistence + idempotent migration
    const mem2 = new BotMemoryStore(botStore);
    expect(mem2.getHubSyncWatermark(HUB_SYNC_STREAM_RECIPE_RUNS)).toBe("cursor_2026-12-30_520");
    expect(mem2.countHubSyncStates(HUB_SYNC_STREAM_RECIPE_RUNS)).toBe(520);
    expect(mem2.countHubSyncStates(HUB_SYNC_STREAM_RECIPE_RUNS, { statuses: ["acked"] })).toBe(260);
    expect(mem2.countHubSyncStates(HUB_SYNC_STREAM_RECIPE_RUNS, { statuses: ["rejected"] })).toBe(
      260,
    );
    expect(
      mem2.getHubSyncState(HUB_SYNC_STREAM_RECIPE_RUNS, HUB_SYNC_STREAM_WATERMARK_ENTITY_ID)
        ?.status,
    ).toBe("watermark");
    const queried = mem2.listHubSyncStates(HUB_SYNC_STREAM_RECIPE_RUNS, {
      entityIds: batch.map((b) => b.entityId),
    });
    expect(queried).toHaveLength(520);
    expect(mem2.deleteHubSyncState(HUB_SYNC_STREAM_RECIPE_RUNS, "dsp_bulk_0")).toBe(true);
    expect(mem2.getHubSyncState(HUB_SYNC_STREAM_RECIPE_RUNS, "dsp_bulk_0")).toBeNull();
    mem2.close();
  });

  it("H1 & M3: clears acked_at on acked->conflict/rejected transition and keeps watermark strictly monotonic", () => {
    const dataDir = makeTempDir("team-collab-h1-m3-");
    const botStore = new BotStore({ dataDir });
    const mem = new BotMemoryStore(botStore);

    // H1: acked -> conflict and acked -> rejected must clear acked_at to NULL
    mem.upsertHubSyncState({
      streamKey: HUB_SYNC_STREAM_RECIPE_RUNS,
      entityId: "dsp_flip_conflict",
      status: "acked",
      ackedAt: "2026-12-30T01:00:00.000Z",
      updatedAt: "2026-12-30T01:00:00.000Z",
    });
    mem.upsertHubSyncState({
      streamKey: HUB_SYNC_STREAM_RECIPE_RUNS,
      entityId: "dsp_flip_rejected",
      status: "acked",
      ackedAt: "2026-12-30T01:00:00.000Z",
      updatedAt: "2026-12-30T01:00:00.000Z",
    });
    expect(mem.getHubSyncState(HUB_SYNC_STREAM_RECIPE_RUNS, "dsp_flip_conflict")?.ackedAt).toBe(
      "2026-12-30T01:00:00.000Z",
    );

    mem.upsertHubSyncStates([
      {
        streamKey: HUB_SYNC_STREAM_RECIPE_RUNS,
        entityId: "dsp_flip_conflict",
        status: "conflict",
        lastErrorCode: "CONFLICT_SCORE",
        updatedAt: "2026-12-30T02:00:00.000Z",
      },
      {
        streamKey: HUB_SYNC_STREAM_RECIPE_RUNS,
        entityId: "dsp_flip_rejected",
        status: "rejected",
        lastErrorCode: "INVALID_FIELD",
        updatedAt: "2026-12-30T02:00:00.000Z",
      },
    ]);
    expect(
      mem.getHubSyncState(HUB_SYNC_STREAM_RECIPE_RUNS, "dsp_flip_conflict")?.ackedAt,
    ).toBeNull();
    expect(
      mem.getHubSyncState(HUB_SYNC_STREAM_RECIPE_RUNS, "dsp_flip_rejected")?.ackedAt,
    ).toBeNull();

    // Verify stale acked rows left the sparse index idx_hub_sync_state_acked
    const rawDb = new DatabaseSync(mem.dbPath, { readOnly: true });
    try {
      const ackedCnt = (
        rawDb
          .prepare(
            `SELECT COUNT(*) AS c FROM hub_sync_state INDEXED BY idx_hub_sync_state_acked
             WHERE stream_key = ? AND acked_at IS NOT NULL`,
          )
          .get(HUB_SYNC_STREAM_RECIPE_RUNS) as { c: number }
      ).c;
      expect(ackedCnt).toBe(0);
    } finally {
      rawDb.close();
    }

    // M3: out-of-order older cursor must never regress watermark
    expect(
      mem.advanceHubSyncWatermark(HUB_SYNC_STREAM_RECIPE_RUNS, "2026-12-30T05:00:00.000Z"),
    ).toBe(true);
    expect(mem.setHubSyncWatermark(HUB_SYNC_STREAM_RECIPE_RUNS, "2026-12-30T03:00:00.000Z")).toBe(
      false,
    );
    expect(mem.getHubSyncWatermark(HUB_SYNC_STREAM_RECIPE_RUNS)).toBe("2026-12-30T05:00:00.000Z");

    // Atomic markDispatchesHubReportedWithSyncState advances watermark to max(completed_at ?? updated_at)
    mem.createBotDispatch({
      dispatchId: "dsp_wm_new",
      sourceBotId: "bot-cto",
      targetAgentId: "ag_wm",
      action: "create",
      recipeId: "code-review",
      recipeVersion: "v1",
      createdAt: "2026-12-30T05:30:00.000Z",
    });
    mem.updateBotDispatchStatus("dsp_wm_new", {
      status: "completed",
      completedAt: "2026-12-30T06:15:00.000Z",
      updatedAt: "2026-12-30T06:15:00.000Z",
    });
    expect(
      mem.markDispatchesHubReportedWithSyncState(
        [{ dispatchId: "dsp_wm_new", expectedUpdatedAt: "2026-12-30T06:15:00.000Z" }],
        "2026-12-30T06:20:00.000Z",
        HUB_SYNC_STREAM_RECIPE_RUNS,
      ),
    ).toBe(1);
    expect(mem.getHubSyncWatermark(HUB_SYNC_STREAM_RECIPE_RUNS)).toBe("2026-12-30T06:15:00.000Z");

    mem.close();
  });

  it("H2: excludes synced/suppressed rows in SQL so >500 suppressed rows never starve an older pending dispatch", async () => {
    const dataDir = makeTempDir("team-collab-h2-starvation-");
    const botStore = new BotStore({ dataDir });
    const bot = makeBotDefinition({
      id: "bot-cto",
      scope: "team",
      ownerMemberId: "jerry",
      teamSlug: "platform",
    });
    botStore.upsertBot(bot);

    const mem = new BotMemoryStore(botStore);
    const ledger = new UsageLedger({ dataDir });

    // Seed 1 older unsynced valid dispatch
    mem.createBotDispatch({
      dispatchId: "dsp_old_valid",
      sourceBotId: "bot-cto",
      targetAgentId: "ag_old",
      action: "create",
      recipeId: "code-review",
      recipeVersion: "v1",
      createdAt: "2026-12-01T00:00:00.000Z",
    });
    mem.updateBotDispatchStatus("dsp_old_valid", {
      status: "completed",
      completedAt: "2026-12-01T00:01:00.000Z",
      updatedAt: "2026-12-01T00:01:00.000Z",
    });

    // Seed 505 newer already-suppressed dispatches (exceeds max SQL queryLimit of 500)
    const suppressBatch = [];
    for (let i = 0; i < 505; i += 1) {
      const id = `dsp_sup_${String(i).padStart(4, "0")}`;
      const ts = new Date(Date.parse("2026-12-20T00:00:00.000Z") + i * 1000).toISOString();
      mem.createBotDispatch({
        dispatchId: id,
        sourceBotId: "bot-cto",
        targetAgentId: `ag_${id}`,
        action: "create",
        recipeId: "code-review",
        recipeVersion: "v1",
        createdAt: ts,
      });
      mem.updateBotDispatchStatus(id, {
        status: "completed",
        completedAt: ts,
        updatedAt: ts,
      });
      suppressBatch.push({
        streamKey: HUB_SYNC_STREAM_RECIPE_RUNS,
        entityId: id,
        status: "rejected" as const,
        fingerprint: `fp_${id}`,
        sourceUpdatedAt: ts,
        lastErrorCode: "BAD_FIELD",
        updatedAt: ts,
      });
    }
    mem.upsertHubSyncStates(suppressBatch);

    const sentIds: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { items: RecipeRunIngestItem[] };
      sentIds.push(...parsed.items.map((item) => item.dispatchId));
      return jsonResponse({
        ok: true,
        envId: TEST_HUB.envId,
        envSlug: TEST_HUB.envSlug,
        summary: {
          total: parsed.items.length,
          inserted: parsed.items.length,
          updated: 0,
          duplicate: 0,
          conflict: 0,
          rejected: 0,
        },
        results: parsed.items.map((item, index) => ({
          index,
          dispatchId: item.dispatchId,
          status: "inserted",
          runId: 100 + index,
          droppedUnsafeTagCount: 0,
        })),
      });
    });

    const reporter = new HubRecipeRunsReporter({
      botStore,
      memoryStore: mem,
      usageLedger: ledger,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetchMock,
      queryLimit: 500,
      warn: () => {},
    });

    const r1 = await reporter.flush(Date.parse("2026-12-30T01:00:00.000Z"));
    expect(r1).toMatchObject({ status: "ok", markedReported: 1 });
    expect(sentIds).toEqual(["dsp_old_valid"]);
    expect(reporter.getWatermark()).toBe("2026-12-01T00:01:00.000Z");

    // Once dsp_old_valid is acked, SQL hasAnyPending returns empty -> fast idle without fetch/usage lookup
    const lookupSpy = vi.spyOn(ledger, "lookupTurnEventsForDispatches");
    expect(
      mem.listPendingHubReportDispatches(1, {
        terminalOnly: true,
        excludeSyncedStreamKey: HUB_SYNC_STREAM_RECIPE_RUNS,
      }),
    ).toEqual([]);
    const r2 = await reporter.flush(Date.parse("2026-12-30T01:01:00.000Z"));
    expect(r2).toEqual({ status: "idle" });
    expect(lookupSpy).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    reporter.dispose();
    mem.close();
    ledger.close();
  });

  it("persists conflict/rejected/invalid/acked states across store and reporter restarts", async () => {
    const dataDir = makeTempDir("team-collab-reporter-persist-");
    const botStore = new BotStore({ dataDir });
    const bot = makeBotDefinition({
      id: "bot-cto",
      scope: "team",
      ownerMemberId: "jerry",
      teamSlug: "platform",
    });
    botStore.upsertBot(bot);

    const mem1 = new BotMemoryStore(botStore);
    const ledger1 = new UsageLedger({ dataDir });

    for (const id of ["dsp_conflict", "dsp_rejected", "dsp_ok"]) {
      mem1.createBotDispatch({
        dispatchId: id,
        sourceBotId: "bot-cto",
        targetAgentId: `ag_${id}`,
        action: "create",
        recipeId: "code-review",
        recipeVersion: "v1",
      });
      mem1.updateBotDispatchStatus(id, {
        status: "completed",
        completedAt: "2026-12-30T00:01:00.000Z",
      });
    }

    const fetch1 = vi.fn<typeof fetch>(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { items: RecipeRunIngestItem[] };
      const results = parsed.items.map((item, index) => {
        if (item.dispatchId === "dsp_ok") {
          return {
            index,
            dispatchId: item.dispatchId,
            status: "inserted",
            runId: 1,
            droppedUnsafeTagCount: 0,
          };
        }
        if (item.dispatchId === "dsp_conflict") {
          return {
            index,
            dispatchId: item.dispatchId,
            status: "conflict",
            code: "CONFLICT_SCORE",
            error: "dup",
          };
        }
        return {
          index,
          dispatchId: item.dispatchId,
          status: "rejected",
          code: "BAD_FIELD",
          error: "bad",
        };
      });
      return jsonResponse({
        ok: true,
        envId: TEST_HUB.envId,
        envSlug: TEST_HUB.envSlug,
        summary: { total: 3, inserted: 1, updated: 0, duplicate: 0, conflict: 1, rejected: 1 },
        results,
      });
    });

    const reporter1 = new HubRecipeRunsReporter({
      botStore,
      memoryStore: mem1,
      usageLedger: ledger1,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetch1,
      warn: () => {},
    });

    const r1 = await reporter1.flush(Date.parse("2026-12-30T01:00:00.000Z"));
    expect(r1).toMatchObject({ status: "ok", markedReported: 1, conflicts: 1, rejected: 1 });
    reporter1.setWatermark("2026-12-30T01:00:00.000Z");
    expect(reporter1.getSuppressedCount()).toBe(2);
    expect(reporter1.getAckedCount()).toBe(1);
    reporter1.dispose();
    mem1.close();
    ledger1.close();

    // Full restart: brand-new store & reporter instances
    const mem2 = new BotMemoryStore(botStore);
    const ledger2 = new UsageLedger({ dataDir });
    const lookupSpy = vi.spyOn(ledger2, "lookupTurnEventsForDispatches");
    const fetch2 = vi.fn<typeof fetch>();
    const reporter2 = new HubRecipeRunsReporter({
      botStore,
      memoryStore: mem2,
      usageLedger: ledger2,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetch2,
      warn: () => {},
    });

    expect(reporter2.getSuppressedCount()).toBe(2);
    expect(reporter2.getAckedCount()).toBe(1);
    expect(reporter2.getWatermark()).toBe("2026-12-30T01:00:00.000Z");
    expect(reporter2.getSyncStateSummary()).toEqual({
      streamKey: HUB_SYNC_STREAM_RECIPE_RUNS,
      acked: 1,
      conflict: 1,
      rejected: 1,
      invalid: 0,
      oversized: 0,
      error: 0,
      pending: 0,
      watermark: "2026-12-30T01:00:00.000Z",
    });

    const r2 = await reporter2.flush(Date.parse("2026-12-30T02:00:00.000Z"));
    expect(r2).toEqual({ status: "idle" });
    expect(lookupSpy).not.toHaveBeenCalled();
    expect(fetch2).not.toHaveBeenCalled();

    // Late score advances updated_at so previously conflicted dispatch is re-sent and transitions to acked
    mem2.recordDispatchScore("dsp_conflict", {
      reviewScore: 92,
      reviewOutcome: "pass",
      missTags: [],
    });
    fetch2.mockImplementationOnce(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { items: RecipeRunIngestItem[] };
      expect(parsed.items.map((i) => i.dispatchId)).toEqual(["dsp_conflict"]);
      return jsonResponse({
        ok: true,
        envId: TEST_HUB.envId,
        envSlug: TEST_HUB.envSlug,
        summary: { total: 1, inserted: 0, updated: 1, duplicate: 0, conflict: 0, rejected: 0 },
        results: [
          {
            index: 0,
            dispatchId: "dsp_conflict",
            status: "updated",
            runId: 2,
            droppedUnsafeTagCount: 0,
          },
        ],
      });
    });

    const r3 = await reporter2.flush(Date.parse("2026-12-30T03:00:00.000Z"));
    expect(r3).toMatchObject({ status: "ok", markedReported: 1 });
    expect(mem2.getHubSyncState(HUB_SYNC_STREAM_RECIPE_RUNS, "dsp_conflict")?.status).toBe("acked");
    expect(
      mem2.getHubSyncState(HUB_SYNC_STREAM_RECIPE_RUNS, "dsp_conflict")?.lastErrorCode,
    ).toBeNull();
    expect(reporter2.getSuppressedCount()).toBe(1);
    expect(reporter2.getAckedCount()).toBe(2);

    reporter2.dispose();
    mem2.close();
    ledger2.close();
  });
});

describe("Phase 0: UsageLedger hub_acked_at gate, standalone floor, and settings validation", () => {
  it("validates hubRetentionDays strictly and keeps defaults safe at settings v1", () => {
    expect(teamCollabSettings.version).toBe(1);
    expect(DEFAULT_TEAM_COLLAB_SETTINGS.retentionDays).toBe(STANDALONE_RETENTION_DAYS_DEFAULT);
    expect(DEFAULT_TEAM_COLLAB_SETTINGS.hubRetentionDays).toBe(HUB_BOUND_RETENTION_DAYS_DEFAULT);
    expect(DEFAULT_TEAM_COLLAB_SETTINGS.requireHubAckBeforePrune).toBe(false);

    expect(validateHubRetentionDays(7)).toEqual({ ok: true, value: 7 });
    expect(validateHubRetentionDays(30)).toEqual({ ok: true, value: 30 });
    expect(validateHubRetentionDays(3650)).toEqual({ ok: true, value: 3650 });

    for (const invalid of [
      6,
      0,
      -7,
      3651,
      7.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "7",
      null,
      undefined,
    ]) {
      expect(validateHubRetentionDays(invalid).ok).toBe(false);
    }

    const parsedFallback = TeamCollabSettingsSchema.parse({
      hubRetentionDays: 3,
      requireHubAckBeforePrune: "yes",
    });
    expect(parsedFallback.hubRetentionDays).toBe(30);
    expect(parsedFallback.requireHubAckBeforePrune).toBe(false);

    const parsedCustom = TeamCollabSettingsSchema.parse({
      hubRetentionDays: 7,
      requireHubAckBeforePrune: true,
    });
    expect(parsedCustom.hubRetentionDays).toBe(7);
    expect(parsedCustom.requireHubAckBeforePrune).toBe(true);
  });

  it("enforces 90d floor for standalone, detached, cross_hub, and unset binding states even when configured to 7d", () => {
    for (const state of ["standalone", "detached", "cross_hub", null, undefined] as const) {
      expect(
        resolveEffectiveRetentionDays({
          hubBindingState: state,
          retentionDays: 7,
          hubRetentionDays: 7,
        }),
      ).toEqual({
        retentionDays: 90,
        hubBindingState: state ?? "standalone",
      });
    }

    expect(
      resolveEffectiveRetentionDays({
        hubBindingState: "attached",
        hubRetentionDays: undefined,
      }),
    ).toEqual({
      retentionDays: 30,
      hubBindingState: "attached",
    });

    expect(
      resolveEffectiveRetentionDays({
        hubBindingState: "attached",
        hubRetentionDays: 7,
      }),
    ).toEqual({
      retentionDays: 7,
      hubBindingState: "attached",
    });

    expect(
      resolveEffectiveRetentionDays({
        hubBindingState: "attached",
        hubRetentionDays: 3,
      }),
    ).toEqual({
      retentionDays: 30,
      hubBindingState: "attached",
    });
  });

  it("blocks deletion of unacked rows when hub_acked_at gate is enabled, preserves non-terminal/dedup rows and daily_rollups", () => {
    const dataDir = makeTempDir("team-collab-ack-gate-");
    const ledger = new UsageLedger({
      dataDir,
      getRetentionDays: () => 7,
      getHubRetentionDays: () => 7,
      getAuditRetentionDays: () => 7,
      getHubBindingState: () => "attached",
      getRequireHubAckBeforePrune: () => true,
    });
    const internalDb = (ledger as unknown as { db: DatabaseSync }).db;
    const owner = makeOwner();
    const refMs = Date.parse("2026-12-30T12:00:00.000Z");

    // 1. Turn events older than 7d: acked terminal, unacked terminal, and acked non-terminal
    ledger.recordTurnEnd({
      agentId: "ag_1",
      turnId: "t_acked",
      finishedAt: "2026-12-01T10:00:00.000Z",
      owner,
      provider: "claude",
      model: "claude-sonnet-4-5",
      outcome: "completed",
      referenceNowMs: Date.parse("2026-12-01T12:00:00.000Z"),
    });
    ledger.recordTurnEnd({
      agentId: "ag_1",
      turnId: "t_unacked",
      finishedAt: "2026-12-01T10:05:00.000Z",
      owner,
      provider: "claude",
      model: "claude-sonnet-4-5",
      outcome: "completed",
      referenceNowMs: Date.parse("2026-12-01T12:00:00.000Z"),
    });
    ledger.recordTurnEnd({
      agentId: "ag_1",
      turnId: "t_running_acked",
      finishedAt: "2026-12-01T10:10:00.000Z",
      owner,
      provider: "claude",
      model: "claude-sonnet-4-5",
      outcome: "running",
      referenceNowMs: Date.parse("2026-12-01T12:00:00.000Z"),
    });
    expect(
      ledger.markTurnEventsHubAcked(
        ["ag_1:t_acked", "ag_1:t_running_acked"],
        "2026-12-02T00:00:00.000Z",
      ),
    ).toBe(2);

    // 2. Audit events older than 7d: one acked, one unacked
    ledger.recordAuditEvent({
      auditId: "aud_acked",
      timestamp: "2026-12-01T10:00:00.000Z",
      category: "workspace_lifecycle",
      action: "workspace.archive",
      riskLevel: "info",
      actorSource: "system",
      summary: "acked",
      referenceNowMs: Date.parse("2026-12-01T12:00:00.000Z"),
    });
    ledger.recordAuditEvent({
      auditId: "aud_unacked",
      timestamp: "2026-12-01T10:05:00.000Z",
      category: "workspace_lifecycle",
      action: "workspace.archive",
      riskLevel: "info",
      actorSource: "system",
      summary: "unacked",
      referenceNowMs: Date.parse("2026-12-01T12:00:00.000Z"),
    });
    expect(ledger.markAuditEventsHubAcked(["aud_acked"], "2026-12-02T00:00:00.000Z")).toBe(1);

    // 3. Auxiliary rows & dedup keys
    internalDb.exec(`
      INSERT INTO budget_alert_events (date, scope_kind, scope_id, level, triggered_at, spent_usd, limit_usd, hub_acked_at)
      VALUES
        ('2026-12-01', 'member', 'alice', 'warn_80', '2026-12-01T10:00:00.000Z', 8, 10, NULL),
        ('2026-12-01', 'member', 'alice', 'limit_100', '2026-12-01T11:00:00.000Z', 10, 10, '2026-12-02T00:00:00.000Z');
      INSERT INTO cross_host_transfers (transfer_id, status, updated_at, hub_acked_at)
      VALUES
        ('tr_pending_acked', 'pending', '2026-12-01T10:00:00.000Z', '2026-12-02T00:00:00.000Z'),
        ('tr_done_unacked', 'succeeded', '2026-12-01T10:00:00.000Z', NULL),
        ('tr_done_acked', 'succeeded', '2026-12-01T10:00:00.000Z', '2026-12-02T00:00:00.000Z');
      INSERT INTO handoff_events (handoff_id, workspace_id, seq, action_kind, status, to_target_kind, created_at, hub_acked_at)
      VALUES
        ('ho_nonterm_acked', 'ws_1', 1, 'handoff', 'handed_off', 'member', '2026-12-01T10:00:00.000Z', '2026-12-02T00:00:00.000Z'),
        ('ho_term_unacked', 'ws_1', 2, 'handoff', 'claimed', 'member', '2026-12-01T10:01:00.000Z', NULL),
        ('ho_term_acked', 'ws_1', 3, 'handoff', 'claimed', 'member', '2026-12-01T10:02:00.000Z', '2026-12-02T00:00:00.000Z'),
        ('ho_latest_acked', 'ws_1', 4, 'handoff', 'claimed', 'member', '2026-12-01T10:03:00.000Z', '2026-12-02T00:00:00.000Z');
      INSERT INTO handoff_annotations (annotation_id, workspace_id, anchor_type, anchor_key, kind, status, author_id, author_name, body, created_at, resolved_at, hub_acked_at)
      VALUES
        ('ann_open_acked', 'ws_1', 'workspace', 'general', 'note', 'open', 'alice', 'Alice', 'Keep open', '2026-12-01T10:00:00.000Z', NULL, '2026-12-02T00:00:00.000Z'),
        ('ann_res_unacked', 'ws_1', 'workspace', 'general', 'note', 'resolved', 'alice', 'Alice', 'Keep unacked', '2026-12-01T10:00:00.000Z', '2026-12-01T11:00:00.000Z', NULL),
        ('ann_res_acked', 'ws_1', 'workspace', 'general', 'note', 'resolved', 'alice', 'Alice', 'Prune acked', '2026-12-01T10:00:00.000Z', '2026-12-01T11:00:00.000Z', '2026-12-02T00:00:00.000Z');
      INSERT INTO cross_host_source_commits (transfer_id, workspace_id, archived, migrated_to_json, committed_at)
      VALUES ('tr_commit_keep', 'ws_1', 1, '{}', '2026-12-01T10:00:00.000Z');
    `);

    const res = ledger.pruneExpiredRows({ referenceNowMs: refMs });
    expect(res.policy.retentionDays).toBe(7);
    expect(res.policy.requireHubAckBeforePrune).toBe(true);
    expect(res.policy.requireHubAckStreams).toEqual({ turnEvents: true, auditEvents: true });
    expect(res.deletedTurnEvents).toBe(1);
    expect(res.deletedAuditEvents).toBe(1);
    // D1 (telemetry-offload-phase2): the 4 non-uploaded auxiliary tables are exempt from Hub ACK gating.
    expect(res.deletedBudgetAlerts).toBe(2);
    expect(res.deletedCrossHostTransfers).toBe(2);
    expect(res.deletedHandoffAnnotations).toBe(2);
    expect(res.deletedHandoffEvents).toBe(2);
    expect(res.ackBlockedSkipped).toEqual({ turnEvents: 1, auditEvents: 1 });

    const remainingTurns = (
      internalDb.prepare("SELECT turn_id FROM turn_events ORDER BY turn_id ASC").all() as Array<{
        turn_id: string;
      }>
    ).map((r) => r.turn_id);
    expect(remainingTurns).toEqual(["t_running_acked", "t_unacked"]);

    const remainingAudits = (
      internalDb.prepare("SELECT audit_id FROM audit_events ORDER BY audit_id ASC").all() as Array<{
        audit_id: string;
      }>
    ).map((r) => r.audit_id);
    expect(remainingAudits).toEqual(["aud_unacked"]);

    const remainingTransfers = (
      internalDb
        .prepare("SELECT transfer_id FROM cross_host_transfers ORDER BY transfer_id ASC")
        .all() as Array<{ transfer_id: string }>
    ).map((r) => r.transfer_id);
    expect(remainingTransfers).toEqual(["tr_pending_acked"]);

    const remainingHandoffs = (
      internalDb.prepare("SELECT handoff_id FROM handoff_events ORDER BY seq ASC").all() as Array<{
        handoff_id: string;
      }>
    ).map((r) => r.handoff_id);
    expect(remainingHandoffs).toEqual(["ho_nonterm_acked", "ho_latest_acked"]);

    const remainingAnns = (
      internalDb
        .prepare("SELECT annotation_id FROM handoff_annotations ORDER BY annotation_id ASC")
        .all() as Array<{ annotation_id: string }>
    ).map((r) => r.annotation_id);
    expect(remainingAnns).toEqual(["ann_open_acked"]);

    const sourceCommitsCnt = (
      internalDb.prepare("SELECT COUNT(*) AS c FROM cross_host_source_commits").get() as {
        c: number;
      }
    ).c;
    expect(sourceCommitsCnt).toBe(1);

    const rollupCnt = (
      internalDb.prepare("SELECT COUNT(*) AS c FROM daily_rollups").get() as { c: number }
    ).c;
    expect(rollupCnt).toBeGreaterThanOrEqual(1);

    // Even when gate is OFF, non-terminal rows and daily_rollups remain protected
    const offRes = ledger.pruneExpiredRows({
      referenceNowMs: refMs,
      requireHubAckBeforePrune: false,
    });
    expect(offRes.deletedTurnEvents).toBe(1); // t_unacked pruned, t_running_acked kept!
    const turnsAfterOff = (
      internalDb.prepare("SELECT turn_id FROM turn_events").all() as Array<{ turn_id: string }>
    ).map((r) => r.turn_id);
    expect(turnsAfterOff).toEqual(["t_running_acked"]);
    expect(
      (internalDb.prepare("SELECT COUNT(*) AS c FROM daily_rollups").get() as { c: number }).c,
    ).toBeGreaterThanOrEqual(1);

    ledger.close();
  });

  it("protects standalone/detached/cross_hub data from shrinking to 7d and applies attached 30d/7d windows", () => {
    const dataDir = makeTempDir("team-collab-window-");
    const ledger = new UsageLedger({
      dataDir,
      getRetentionDays: () => 7,
      getHubRetentionDays: () => 7,
      getHubBindingState: () => "standalone",
      getRequireHubAckBeforePrune: () => false,
    });
    const internalDb = (ledger as unknown as { db: DatabaseSync }).db;
    const owner = makeOwner();
    const refMs = Date.parse("2026-12-30T12:00:00.000Z");

    const seed = (turnId: string, iso: string) => {
      ledger.recordTurnEnd({
        agentId: "ag_w",
        turnId,
        finishedAt: iso,
        owner,
        provider: "claude",
        model: "claude-sonnet-4-5",
        outcome: "completed",
        referenceNowMs: Date.parse(iso) + 60_000,
      });
    };
    seed("t_100d", "2026-09-21T10:00:00.000Z");
    seed("t_40d", "2026-11-20T10:00:00.000Z");
    seed("t_20d", "2026-12-10T10:00:00.000Z");
    seed("t_10d", "2026-12-20T10:00:00.000Z");
    seed("t_3d", "2026-12-27T10:00:00.000Z");

    // Standalone / detached / cross_hub all preserve 90d floor (only t_100d deleted)
    for (const state of ["standalone", "detached", "cross_hub"] as const) {
      const r = ledger.pruneExpiredRows({ referenceNowMs: refMs, hubBindingState: state });
      expect(r.policy.retentionDays).toBe(90);
      const ids = (
        internalDb.prepare("SELECT turn_id FROM turn_events ORDER BY date ASC").all() as Array<{
          turn_id: string;
        }>
      ).map((row) => row.turn_id);
      expect(ids).toEqual(["t_40d", "t_20d", "t_10d", "t_3d"]);
    }

    // Attached with default 30d removes t_40d only
    const r30 = ledger.pruneExpiredRows({
      referenceNowMs: refMs,
      hubBindingState: "attached",
      hubRetentionDays: 30,
    });
    expect(r30.policy.retentionDays).toBe(30);
    expect(
      (
        internalDb.prepare("SELECT turn_id FROM turn_events ORDER BY date ASC").all() as Array<{
          turn_id: string;
        }>
      ).map((row) => row.turn_id),
    ).toEqual(["t_20d", "t_10d", "t_3d"]);

    // Attached with manual 7d removes t_20d and t_10d, keeps t_3d
    const r7 = ledger.pruneExpiredRows({
      referenceNowMs: refMs,
      hubBindingState: "attached",
      hubRetentionDays: 7,
    });
    expect(r7.policy.retentionDays).toBe(7);
    expect(
      (
        internalDb.prepare("SELECT turn_id FROM turn_events ORDER BY date ASC").all() as Array<{
          turn_id: string;
        }>
      ).map((row) => row.turn_id),
    ).toEqual(["t_3d"]);

    // daily_rollups permanently retained across all dates (all 5 dates still present)
    const rollupCount = (
      internalDb.prepare("SELECT COUNT(*) AS c FROM daily_rollups").get() as { c: number }
    ).c;
    expect(rollupCount).toBe(5);

    ledger.close();
  });

  it("M2: aligns recordAuditEvent and pruneExpiredRows audit cutoff when attached with hubRetentionDays=7, auditRetentionDays=7, retentionDays=90", () => {
    const dataDir = makeTempDir("team-collab-m2-audit-");
    const ledger = new UsageLedger({
      dataDir,
      getRetentionDays: () => 90,
      getHubRetentionDays: () => 7,
      getAuditRetentionDays: () => 7,
      getHubBindingState: () => "attached",
      getRequireHubAckBeforePrune: () => false,
    });
    const internalDb = (ledger as unknown as { db: DatabaseSync }).db;
    const refMs = Date.parse("2026-12-30T12:00:00.000Z");

    ledger.recordAuditEvent({
      auditId: "aud_15d_old",
      timestamp: "2026-12-15T10:00:00.000Z",
      category: "workspace_lifecycle",
      action: "workspace.archive",
      riskLevel: "info",
      actorSource: "system",
      summary: "old 15d",
      referenceNowMs: Date.parse("2026-12-15T12:00:00.000Z"),
    });
    // Trigger recordAuditEvent pruning at refMs (attached 7d should prune the 15d-old row)
    ledger.recordAuditEvent({
      auditId: "aud_today",
      timestamp: "2026-12-30T10:00:00.000Z",
      category: "workspace_lifecycle",
      action: "workspace.archive",
      riskLevel: "info",
      actorSource: "system",
      summary: "today",
      referenceNowMs: refMs,
    });
    const idsAfterRecord = (
      internalDb.prepare("SELECT audit_id FROM audit_events ORDER BY audit_id ASC").all() as Array<{
        audit_id: string;
      }>
    ).map((r) => r.audit_id);
    expect(idsAfterRecord).toEqual(["aud_today"]);

    // Verify pruneExpiredRows computes the exact same 7d audit cutoff
    ledger.recordAuditEvent({
      auditId: "aud_15d_prune",
      timestamp: "2026-12-15T10:00:00.000Z",
      category: "workspace_lifecycle",
      action: "workspace.archive",
      riskLevel: "info",
      actorSource: "system",
      summary: "old 15d prune",
      referenceNowMs: Date.parse("2026-12-15T12:00:00.000Z"),
    });
    const pruneRes = ledger.pruneExpiredRows({ referenceNowMs: refMs });
    expect(pruneRes.auditCutoffDate).toBe("2026-12-23");
    expect(pruneRes.deletedAuditEvents).toBe(1);

    // Verify standalone floor keeps 15d-old audit event even when auditRetentionDays=7
    ledger.recordAuditEvent({
      auditId: "aud_15d_standalone",
      timestamp: "2026-12-15T10:00:00.000Z",
      category: "workspace_lifecycle",
      action: "workspace.archive",
      riskLevel: "info",
      actorSource: "system",
      summary: "standalone keep",
      referenceNowMs: Date.parse("2026-12-15T12:00:00.000Z"),
    });
    const standaloneRes = ledger.pruneExpiredRows({
      referenceNowMs: refMs,
      hubBindingState: "standalone",
    });
    expect(standaloneRes.deletedAuditEvents).toBe(0);

    ledger.close();
  });

  it("incrementally adds hub_acked_at columns to an existing legacy usage.sqlite without losing data", () => {
    const dataDir = makeTempDir("team-collab-usage-mig-");
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, "usage.sqlite");
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE turn_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        turn_key TEXT UNIQUE,
        turn_id TEXT,
        timestamp TEXT NOT NULL,
        date TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        owner_name TEXT NOT NULL,
        owner_email TEXT NOT NULL,
        owner_kind TEXT NOT NULL,
        workspace_id TEXT,
        branch TEXT,
        agent_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        outcome TEXT NOT NULL,
        prompt_preview TEXT
      );
      INSERT INTO turn_events (
        turn_key, turn_id, timestamp, date, owner_id, owner_name, owner_email, owner_kind,
        agent_id, provider, outcome
      ) VALUES (
        'ag_old:t_old', 't_old', '2026-12-01T00:00:00.000Z', '2026-12-01',
        'alice', 'Alice', 'alice@acme.example', 'member', 'ag_old', 'claude', 'completed'
      );
    `);
    legacy.close();

    const ledger = new UsageLedger({ dataDir });
    const internalDb = (ledger as unknown as { db: DatabaseSync }).db;
    for (const table of [
      "turn_events",
      "audit_events",
      "handoff_events",
      "handoff_annotations",
      "cross_host_transfers",
      "budget_alert_events",
    ]) {
      const cols = (
        internalDb.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(cols, `${table} missing hub_acked_at`).toContain("hub_acked_at");
    }
    const row = internalDb
      .prepare("SELECT turn_id, hub_acked_at FROM turn_events WHERE turn_key = 'ag_old:t_old'")
      .get() as { turn_id: string; hub_acked_at: string | null };
    expect(row).toEqual({ turn_id: "t_old", hub_acked_at: null });
    ledger.close();
  });

  it("Phase 0 R2 LOWs: guards non-ISO watermarks and clears acked_at on non-acked initial INSERT", () => {
    const dataDir = makeTempDir("team-collab-p0-r2-low-");
    const botStore = new BotStore({ dataDir });
    const mem = new BotMemoryStore(botStore);

    // LOW-2: initial INSERT with non-acked status must force acked_at = NULL
    mem.upsertHubSyncStates([
      {
        streamKey: HUB_SYNC_STREAM_RECIPE_RUNS,
        entityId: "dsp_init_rejected",
        status: "rejected",
        ackedAt: "2026-12-30T01:00:00.000Z",
        lastErrorCode: "BAD",
        updatedAt: "2026-12-30T01:00:00.000Z",
      },
      {
        streamKey: HUB_SYNC_STREAM_RECIPE_RUNS,
        entityId: "dsp_init_conflict",
        status: "conflict",
        ackedAt: "2026-12-30T01:00:00.000Z",
        lastErrorCode: "CONFLICT",
        updatedAt: "2026-12-30T01:00:00.000Z",
      },
      {
        streamKey: HUB_SYNC_STREAM_RECIPE_RUNS,
        entityId: "dsp_init_acked",
        status: "acked",
        ackedAt: "2026-12-30T01:00:00.000Z",
        updatedAt: "2026-12-30T01:00:00.000Z",
      },
    ]);
    expect(
      mem.getHubSyncState(HUB_SYNC_STREAM_RECIPE_RUNS, "dsp_init_rejected")?.ackedAt,
    ).toBeNull();
    expect(
      mem.getHubSyncState(HUB_SYNC_STREAM_RECIPE_RUNS, "dsp_init_conflict")?.ackedAt,
    ).toBeNull();
    expect(mem.getHubSyncState(HUB_SYNC_STREAM_RECIPE_RUNS, "dsp_init_acked")?.ackedAt).toBe(
      "2026-12-30T01:00:00.000Z",
    );

    // LOW-1: non-ISO cursors fall back to lexicographical ordering instead of Date.parse heuristics
    const nonIsoStream = "test_non_iso";
    expect(mem.advanceHubSyncWatermark(nonIsoStream, "2026-01-01|dsp_0002")).toBe(true);
    expect(mem.advanceHubSyncWatermark(nonIsoStream, "2026-01-01|dsp_0001")).toBe(false);
    expect(mem.advanceHubSyncWatermark(nonIsoStream, "2026-01-01|dsp_0003")).toBe(true);
    expect(mem.getHubSyncWatermark(nonIsoStream)).toBe("2026-01-01|dsp_0003");

    // Full ISO timestamps compare chronologically across timezone offsets
    const isoStream = "test_iso_tz";
    expect(mem.advanceHubSyncWatermark(isoStream, "2026-12-30T10:00:00.000Z")).toBe(true);
    expect(mem.advanceHubSyncWatermark(isoStream, "2026-12-30T17:00:00.000+08:00")).toBe(false);
    expect(mem.advanceHubSyncWatermark(isoStream, "2026-12-30T19:00:00.000+08:00")).toBe(true);
    // Wave 2B normalizes newly written ISO watermarks to fixed 24-char UTC millisecond format.
    expect(mem.getHubSyncWatermark(isoStream)).toBe("2026-12-30T11:00:00.000Z");

    mem.close();
  });
});
