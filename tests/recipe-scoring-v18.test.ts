// @vitest-environment node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotDelegationCoordinator } from "../server/bot-delegation.js";
import {
  BOT_MEMORY_SCHEMA_VERSION,
  BotMemoryStore,
  joinDispatchesWithTurnUsage,
} from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotScheduler } from "../server/bot-scheduler.js";
import { BotStore } from "../server/bot-store.js";
import { BotTaskService } from "../server/bot-task-service.js";
import { createBotBuiltinTools } from "../server/bot-tools.js";
import { SecretStore } from "../server/secret-store.js";
import {
  computeRecipeContentSha256,
  type HubExpertRecipeDto,
  type HubExpertRecipeVersionDto,
} from "../server/hub-expert-recipe-client.js";
import { ModelRouter } from "../server/model-router.js";
import { RoutingEscalationService } from "../server/routing-escalation.js";
import { RoutingExecutionKernel } from "../server/routing-execution-kernel.js";
import { ProviderCircuitBreaker, RoutingFailoverManager } from "../server/routing-failover.js";
import { UsageLedger } from "../server/usage-ledger.js";
import { cloneDefaultHostModelRoutingSettings } from "../shared/model-routing.js";
import {
  extractLatestRecipeScore,
  MAX_MISS_TAG_CHARS,
  MAX_MISS_TAGS,
  MAX_SCORE_LINE_CHARS,
  MAX_SCORE_SCAN_CHARS,
  normalizeRecipeIdForStorage,
  parseRecipeScoreLine,
  sanitizeMissTags,
} from "../shared/recipe-score.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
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

describe("shared/recipe-score parser and redaction", () => {
  it("parses formal pass/rework/fail lines and adhoc refs with EN/ZH separators", () => {
    const pass = parseRecipeScoreLine(
      "SCORE: code-review@v2 | pass | 92 | miss=missing_test，边界条件漏判, Missing_Test",
    );
    expect(pass.ok).toBe(true);
    if (pass.ok) {
      expect(pass.score).toMatchObject({
        recipeRef: "code-review@v2",
        recipeId: "code-review",
        recipeVersion: "v2",
        isAdhoc: false,
        outcome: "pass",
        score: 92,
        missTags: ["missing_test", "边界条件漏判"],
        droppedUnsafeTagCount: 0,
        truncated: false,
      });
    }

    const rework = parseRecipeScoreLine("SCORE: adhoc:hotfix-1 | rework | 70 | miss=无");
    expect(rework.ok).toBe(true);
    if (rework.ok) {
      expect(rework.score).toMatchObject({
        recipeRef: "adhoc:hotfix-1",
        recipeId: "adhoc:hotfix-1",
        recipeVersion: null,
        isAdhoc: true,
        outcome: "rework",
        score: 70,
        missTags: [],
      });
    }

    const failNone = parseRecipeScoreLine("SCORE: bugfix@v1 | fail | 0 | miss=none");
    expect(failNone.ok).toBe(true);
    if (failNone.ok) {
      expect(failNone.score.outcome).toBe("fail");
      expect(failNone.score.score).toBe(0);
      expect(failNone.score.missTags).toEqual([]);
    }

    const emptyMiss = parseRecipeScoreLine("SCORE: bugfix@v1 | pass | 100 | miss=");
    expect(emptyMiss.ok).toBe(true);
    if (emptyMiss.ok) {
      expect(emptyMiss.score.score).toBe(100);
      expect(emptyMiss.score.missTags).toEqual([]);
    }
  });

  it("caps miss tags at 10 items and 64 code points and dedupes case-insensitively", () => {
    const longTag = "汉".repeat(80);
    const rawTags = [
      longTag,
      "tag-1",
      "TAG-1",
      ...Array.from({ length: 12 }, (_, idx) => `item-${idx}`),
    ];
    const res = parseRecipeScoreLine(`SCORE: r@v1 | rework | 65 | miss=${rawTags.join(", ")}`);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.score.missTags).toHaveLength(MAX_MISS_TAGS);
      expect(Array.from(res.score.missTags[0]!)).toHaveLength(MAX_MISS_TAG_CHARS);
      expect(res.score.missTags.filter((t) => t.toLowerCase() === "tag-1")).toHaveLength(1);
      expect(res.score.truncated).toBe(true);
    }
  });

  it("rejects out-of-range scores, non-integers, invalid outcomes, control chars, and long lines", () => {
    const badLines = [
      "SCORE: r@v1 | pass | 101 | miss=none",
      "SCORE: r@v1 | pass | -1 | miss=none",
      "SCORE: r@v1 | pass | 85.5 | miss=none",
      "SCORE: r@v1 | pass | 4/5 | miss=none",
      "SCORE: r@v1 | pass | 05 | miss=none",
      "SCORE: r@v1 | pass_first | 90 | miss=none",
      "SCORE: r@v1 | pass_retry | 90 | miss=none",
      "SCORE: r@v1 | unreviewed | 90 | miss=none",
      "SCORE: r@v1 | blocked | 90 | miss=none",
      "SCORE: ../escape@v1 | pass | 90 | miss=none",
      "SCORE: r@v0 | pass | 90 | miss=none",
      "SCORE: r@v1 | pass | 90 | miss=bad\u0007tag",
      "SCORE: r@v1 | pass | 90 | badfield",
      `SCORE: r@v1 | pass | 90 | miss=${"a".repeat(MAX_SCORE_LINE_CHARS)}`,
    ];
    for (const line of badLines) {
      expect(parseRecipeScoreLine(line).ok, line).toBe(false);
    }
  });

  it("drops credentials, sensitive absolute paths, and MEMORY.md fragments from miss tags", () => {
    const fakeSk = `sk-${"AbCdEf0123456789"}`;
    const fakeGhp = `ghp_${"0123456789abcdefABCDEF"}`;
    const fakeGlpat = `glpat-${"0123456789abcdef"}`;
    const fakeHub = `cdah_env_${"0123456789abcdef"}`;
    const res = parseRecipeScoreLine(
      [
        "SCORE: sec-audit@v1 | rework | 55 | miss=valid_tag",
        `Bearer ${"eyJhbGciOiJIUzI1NiJ9.abcdef123456"}`,
        fakeSk,
        fakeGhp,
        fakeGlpat,
        fakeHub,
        "password=SuperSecret123",
        "token=my_secret_token_99",
        "-----BEGIN PRIVATE KEY-----",
        "/Users/alice/.ssh/id_rsa",
        "/home/bob/project/secret.env",
        "MEMORY.md rule leak",
        "bots.sqlite dump",
        "漏补单测",
      ].join(", "),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.score.missTags).toEqual(["valid_tag", "漏补单测"]);
      expect(res.score.droppedUnsafeTagCount).toBe(12);
      const serialized = JSON.stringify(res.score.missTags);
      expect(serialized).not.toContain(fakeSk);
      expect(serialized).not.toContain(fakeGhp);
      expect(serialized).not.toContain(fakeGlpat);
      expect(serialized).not.toContain(fakeHub);
      expect(serialized).not.toContain("SuperSecret123");
      expect(serialized).not.toContain("MEMORY.md");
      expect(serialized).not.toContain("/Users/alice");
    }
  });

  it("allows ordinary identifiers containing sk- while still blocking real sk- API key patterns", () => {
    const allowedTags = [
      "task-hygiene-sweep",
      "disk-cleanup-job-v1",
      "mask-secret-values-now",
      "risk-mitigation-check",
    ];
    const allowedRes = parseRecipeScoreLine(
      `SCORE: ops-hygiene@v1 | pass | 95 | miss=${allowedTags.join(", ")}`,
    );
    expect(allowedRes.ok).toBe(true);
    if (allowedRes.ok) {
      expect(allowedRes.score.missTags).toEqual(allowedTags);
      expect(allowedRes.score.droppedUnsafeTagCount).toBe(0);
    }

    const secretSamples = [
      `sk-proj-${"AbCdEf0123456789xyz"}`,
      `sk-ant-${"api03_0123456789abcdef"}`,
      `sk-live-${"0123456789abcdef"}`,
      `sk-test-${"0123456789abcdef"}`,
      `sk-${"0123456789abcdef"}`,
      `key=sk-proj-${"AbCdEf0123456789xyz"}`,
    ];
    const blockedRes = parseRecipeScoreLine(
      `SCORE: ops-hygiene@v1 | rework | 60 | miss=task-hygiene-sweep, ${secretSamples.join(", ")}`,
    );
    expect(blockedRes.ok).toBe(true);
    if (blockedRes.ok) {
      expect(blockedRes.score.missTags).toEqual(["task-hygiene-sweep"]);
      expect(blockedRes.score.droppedUnsafeTagCount).toBe(secretSamples.length);
    }
  });

  it("extracts the last valid SCORE line across multi-line text", () => {
    const text = [
      "Summary notes",
      "SCORE: code-review@v1 | rework | 60 | miss=first",
      "Intermediate comment",
      "SCORE: code-review@v1 | pass | 88 | miss=second",
      "SCORE: code-review@v1 | pass_first | 99 | miss=invalid_trailing",
    ].join("\n");
    const latest = extractLatestRecipeScore(text);
    expect(latest).not.toBeNull();
    expect(latest?.score).toBe(88);
    expect(latest?.outcome).toBe("pass");
    expect(latest?.missTags).toEqual(["second"]);
  });

  it("handles ReDoS-shaped long input quickly", () => {
    const hostile = `${"SCORE: " + "a".repeat(2000) + "@v1 | pass | 90 | miss=" + "x,".repeat(500)}\n`;
    const started = Date.now();
    const res = extractLatestRecipeScore(hostile);
    expect(res).toBeNull();
    expect(Date.now() - started).toBeLessThan(200);
  });
});

describe("bots.sqlite v17 -> v18 migration and scoring repository", () => {
  it("backs up v17 DB, preserves bot_dispatches and trigram FTS docs, and upgrades idempotently", () => {
    const dataDir = createTempDir("team-collab-v17-v18-");
    const botStore = new BotStore({ dataDir });
    const bot = makeBotDefinition({ id: "bot-cto", ownerMemberId: "jerry" });
    botStore.upsertBot(bot);
    const memoryContent = "中文检索三元组验证记忆条目";
    botStore.writeCoreMemory(bot.id, memoryContent);
    const dbPath = path.join(botStore.botsRootDir, "bots.sqlite");

    // Seed a realistic v17 database (without the 8 new v18 columns)
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      PRAGMA journal_mode = WAL;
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
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );
      INSERT INTO bot_dispatches (
        dispatch_id, source_bot_id, target_agent_id, action, status,
        prompt_preview, turn_id, created_at, updated_at
      ) VALUES (
        'dsp_legacy_v17', 'bot-cto', 'ag-legacy', 'create', 'completed',
        'legacy task', 'turn-legacy-1', '2026-12-20T00:00:00.000Z', '2026-12-20T00:01:00.000Z'
      );
      CREATE TABLE bot_memory_docs (
        bot_id TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        content TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'shared',
        owner_member_id TEXT,
        PRIMARY KEY (bot_id, rel_path)
      );
      INSERT INTO bot_memory_docs (bot_id, rel_path, content, bytes, updated_at, scope)
      VALUES ('bot-cto', 'MEMORY.md', '中文检索三元组验证记忆条目', 39, '2026-12-20T00:00:00.000Z', 'core');
      CREATE VIRTUAL TABLE bot_memory_fts
        USING fts5(bot_id UNINDEXED, rel_path, content, tokenize='trigram');
      INSERT INTO bot_memory_fts (bot_id, rel_path, content)
      VALUES ('bot-cto', 'MEMORY.md', '中文检索三元组验证记忆条目');
      PRAGMA user_version = 17;
    `);
    legacyDb.close();

    const mem1 = new BotMemoryStore(botStore);
    expect(BOT_MEMORY_SCHEMA_VERSION).toBe(21);

    // Pre-v21 hot backup created with 0o600 permissions and intact v17 snapshot
    const bakFilesAfterFirst = fs
      .readdirSync(botStore.botsRootDir)
      .filter((name) => name.startsWith("bots.sqlite.pre-v21-") && name.endsWith(".bak"));
    expect(bakFilesAfterFirst).toHaveLength(1);
    const bakPath = path.join(botStore.botsRootDir, bakFilesAfterFirst[0]!);
    if (process.platform !== "win32") {
      expect(fs.statSync(bakPath).mode & 0o777).toBe(0o600);
    }
    const bakDb = new DatabaseSync(bakPath, { readOnly: true });
    try {
      const bakVer = (bakDb.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version;
      expect(bakVer).toBe(17);
      const bakCols = (
        bakDb.prepare("PRAGMA table_info(bot_dispatches)").all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(bakCols).not.toContain("recipe_id");
    } finally {
      bakDb.close();
    }

    // Legacy dispatch and trigram FTS doc remain intact and searchable
    const legacyDispatch = mem1.getBotDispatch("dsp_legacy_v17");
    expect(legacyDispatch).not.toBeNull();
    expect(legacyDispatch?.recipeId).toBeNull();
    expect(legacyDispatch?.reviewScore).toBeNull();
    expect(legacyDispatch?.reviewOutcome).toBeNull();
    expect(legacyDispatch?.missTags).toBeNull();
    expect(legacyDispatch?.hubReportedAt).toBeNull();

    const hits = mem1.searchMemory("bot-cto", "三元组", 5);
    expect(hits.some((h) => h.relPath === "MEMORY.md")).toBe(true);

    // Verify new columns, sparse indexes, user_version=21, and trigram tokenizer
    const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const ver = (inspectDb.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version;
      expect(ver).toBe(21);
      const cols = new Set(
        (
          inspectDb.prepare("PRAGMA table_info(bot_dispatches)").all() as Array<{ name: string }>
        ).map((c) => c.name),
      );
      for (const col of [
        "recipe_id",
        "recipe_version",
        "recipe_digest",
        "model_tier",
        "review_score",
        "review_outcome",
        "miss_tags_json",
        "hub_reported_at",
      ]) {
        expect(cols.has(col), `missing column ${col}`).toBe(true);
      }
      const indexes = new Set(
        (
          inspectDb
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'bot_dispatches'",
            )
            .all() as Array<{ name: string }>
        ).map((r) => r.name),
      );
      expect(indexes.has("idx_bot_dispatches_recipe_lookup")).toBe(true);
      expect(indexes.has("idx_bot_dispatches_hub_report")).toBe(true);
      const ftsRow = inspectDb
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bot_memory_fts'")
        .get() as { sql?: string };
      expect(ftsRow?.sql).toMatch(/tokenize\s*=\s*['"]?trigram['"]?/i);
    } finally {
      inspectDb.close();
    }
    mem1.close();

    // Reopening upgraded v21 DB is idempotent and does not create another backup
    const mem2 = new BotMemoryStore(botStore);
    const bakFilesAfterSecond = fs
      .readdirSync(botStore.botsRootDir)
      .filter((name) => name.startsWith("bots.sqlite.pre-v21-") && name.endsWith(".bak"));
    expect(bakFilesAfterSecond).toHaveLength(1);
    expect(mem2.getBotDispatch("dsp_legacy_v17")?.turnId).toBe("turn-legacy-1");
    mem2.close();
  });

  it("persists scores, blocks mismatched attribution, strips secrets, and lists pending Hub reports", () => {
    const dataDir = createTempDir("team-collab-score-repo-");
    const botStore = new BotStore({ dataDir });
    const mem = new BotMemoryStore(botStore);
    const digest = crypto.createHash("sha256").update("recipe-v2").digest("hex");

    const dsp = mem.createBotDispatch({
      dispatchId: "dsp_scored_1",
      sourceBotId: "bot-cto",
      targetAgentId: "ag-1",
      action: "create",
      promptPreview: "audit PR",
      turnId: "turn-1",
      recipeId: "code-review",
      recipeVersion: "v2",
      recipeDigest: digest,
      modelTier: "review",
    });
    expect(dsp.recipeId).toBe("code-review");
    expect(dsp.recipeVersion).toBe("v2");
    expect(dsp.recipeDigest).toBe(digest);
    expect(dsp.modelTier).toBe("review");

    // Conflicting recipe version is refused without modifying row
    const mismatch = mem.applyScoreLineToDispatch(
      "dsp_scored_1",
      "SCORE: code-review@v3 | pass | 95 | miss=none",
    );
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.errorCode).toBe("recipe_mismatch");
    }
    expect(mem.getBotDispatch("dsp_scored_1")?.reviewScore).toBeNull();
    expect(mem.getBotDispatch("dsp_scored_1")?.recipeDigest).toBe(digest);

    // Valid SCORE line persists redacted tags and preserves recipe_digest
    const fakeSecret = `sk-${"SecretKey1234567890"}`;
    const applied = mem.applyScoreLineToDispatch(
      "dsp_scored_1",
      `SCORE: code-review@v2 | rework | 78 | miss=缺单测, ${fakeSecret}, MEMORY.md snippet`,
    );
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      expect(applied.droppedUnsafeTagCount).toBe(2);
      expect(applied.dispatch.reviewScore).toBe(78);
      expect(applied.dispatch.reviewOutcome).toBe("rework");
      expect(applied.dispatch.missTags).toEqual(["缺单测"]);
      expect(applied.dispatch.recipeDigest).toBe(digest);
    }

    const pending = mem.listPendingHubReportDispatches(20);
    expect(pending.map((r) => r.dispatchId)).toEqual(["dsp_scored_1"]);
    const byRecipe = mem.listDispatchesByRecipe({ recipeId: "code-review", recipeVersion: "v2" });
    expect(byRecipe.map((r) => r.dispatchId)).toEqual(["dsp_scored_1"]);

    mem.close();
  });
});

describe("usage.sqlite turn_events dispatch_id migration and exact-only joins", () => {
  it("migrates legacy turn_events, creates sparse index idempotently, and joins without time-window guessing", () => {
    const dataDir = createTempDir("team-collab-usage-dispatch-");
    const dbPath = path.join(dataDir, "usage.sqlite");

    // Seed legacy turn_events table missing dispatch_id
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
        agent_id, provider, model, duration_ms, input_tokens, output_tokens, cost_usd, outcome
      ) VALUES (
        'ag-pair:turn-pair', 'turn-pair', '2026-12-25T10:00:00.000Z', '2026-12-25',
        'u1', 'Alice', 'a@example.com', 'member',
        'ag-pair', 'codex', 'gpt-5', 1200, 100, 40, 0.02, 'completed'
      );
      INSERT INTO turn_events (
        turn_key, turn_id, timestamp, date, owner_id, owner_name, owner_email, owner_kind,
        agent_id, provider, model, duration_ms, input_tokens, output_tokens, cost_usd, outcome
      ) VALUES (
        'ag-unlinked:turn-other', 'turn-other', '2026-12-25T10:00:00.001Z', '2026-12-25',
        'u1', 'Alice', 'a@example.com', 'member',
        'ag-unlinked', 'codex', 'gpt-5', 500, 50, 10, 0.01, 'completed'
      );
    `);
    legacy.close();

    const ledger = new UsageLedger({ dataDir });
    ledger.recordTurnEnd({
      agentId: "ag-direct",
      turnId: "turn-direct",
      dispatchId: "dsp_direct",
      owner: {
        id: "u1",
        name: "Alice",
        email: "a@example.com",
        kind: "member",
        assignedAt: "2026-12-25T10:00:00.000Z",
      },
      provider: "antigravity",
      model: "gemini-4-neon",
      durationMs: 2500,
      currentUsage: { inputTokens: 300, outputTokens: 120, totalCostUsd: 0.05 },
      outcome: "completed",
    });

    const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const cols = new Set(
        (inspectDb.prepare("PRAGMA table_info(turn_events)").all() as Array<{ name: string }>).map(
          (c) => c.name,
        ),
      );
      expect(cols.has("dispatch_id")).toBe(true);
      const indexes = new Set(
        (
          inspectDb
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'turn_events'",
            )
            .all() as Array<{ name: string }>
        ).map((r) => r.name),
      );
      expect(indexes.has("idx_turn_events_dispatch_id")).toBe(true);
    } finally {
      inspectDb.close();
    }

    const botStore = new BotStore({ dataDir });
    const mem = new BotMemoryStore(botStore);
    const dDirect = mem.createBotDispatch({
      dispatchId: "dsp_direct",
      sourceBotId: "bot-cto",
      targetAgentId: "ag-direct",
      action: "create",
      turnId: null,
      recipeId: "code-review",
      recipeVersion: "v1",
    });
    const dPair = mem.createBotDispatch({
      dispatchId: "dsp_pair",
      sourceBotId: "bot-cto",
      targetAgentId: "ag-pair",
      action: "create",
      turnId: "turn-pair",
      recipeId: "code-review",
      recipeVersion: "v1",
    });
    // Shares timestamp within 1ms of ag-unlinked:turn-other, but turn_id does NOT match
    const dUnlinked = mem.createBotDispatch({
      dispatchId: "dsp_unlinked",
      sourceBotId: "bot-cto",
      targetAgentId: "ag-unlinked",
      action: "create",
      turnId: null,
      createdAt: "2026-12-25T10:00:00.000Z",
      recipeId: "code-review",
      recipeVersion: "v1",
    });

    const lookup = ledger.lookupTurnEventsForDispatches({
      dispatchIds: [dDirect.dispatchId, dPair.dispatchId, dUnlinked.dispatchId],
      agentTurns: [{ agentId: dPair.targetAgentId, turnId: dPair.turnId! }],
    });
    const joined = joinDispatchesWithTurnUsage([dDirect, dPair, dUnlinked], lookup);
    expect(joined[0]!.joinQuality).toBe("exact");
    expect(joined[0]!.joinSource).toBe("dispatch_id");
    expect(joined[0]!.usage?.inputTokens).toBe(300);

    expect(joined[1]!.joinQuality).toBe("exact");
    expect(joined[1]!.joinSource).toBe("agent_turn");
    expect(joined[1]!.usage?.inputTokens).toBe(100);

    expect(joined[2]!.joinQuality).toBe("unlinked");
    expect(joined[2]!.joinSource).toBeNull();
    expect(joined[2]!.usage).toBeNull();

    // findDispatchIdForAgentTurn exact lookup helper
    expect(mem.findDispatchIdForAgentTurn("ag-pair", "turn-pair")).toBe("dsp_pair");
    expect(mem.findDispatchIdForAgentTurn("ag-unlinked", "turn-other")).toBeNull();

    mem.close();
    ledger.close();
  });
});

describe("bot_dispatch_agent minimal recipe persistence wiring", () => {
  it("persists formal recipeId/version/digest and adhoc recipeId into bot_dispatches without leaking secrets", async () => {
    const dataDir = createTempDir("team-collab-dispatch-wire-");
    const botStore = new BotStore({ dataDir });
    const memoryStore = new BotMemoryStore(botStore);
    const bot = makeBotDefinition({
      id: "bot-cto",
      ownerMemberId: "jerry",
      enabledBuiltinToolGroups: ["orchestration"],
      guardrails: {
        dailyBudgetUsd: 5,
        maxAutoRunsPerHour: 12,
        eventCooldownSec: 120,
        writePolicy: "auto",
        allowedProjectKeys: ["ws-allowed"],
        pausedByGuardrail: false,
        taskReconcileGraceMinutes: 10,
        unattendedChildModeGuard: "coerce",
      },
      provider: "antigravity/gemini-4-neon",
    });
    botStore.upsertBot(bot);

    const rolePrompt = "Secret internal prompt: password=NeverStoreThis123";
    const baseVersion: Omit<HubExpertRecipeVersionDto, "content_sha256"> = {
      id: 201,
      recipeId: 101,
      version: 2,
      versionLabel: "v2",
      role_prompt_md: rolePrompt,
      skill_refs: [],
      model_defaults: { profile: "review" },
      permission_template: { readonly: true, leaf: true },
      rubric: {},
      status: "published",
      isYanked: false,
      publishedByUserId: 1,
      publishedByMemberId: "jerry",
      publishedAt: "2026-12-20T00:00:00.000Z",
      rolledBackAt: null,
      rolledBackByUserId: null,
      rolledBackByMemberId: null,
      rollbackReason: null,
    };
    const digest = computeRecipeContentSha256(baseVersion);
    const version: HubExpertRecipeVersionDto = { ...baseVersion, content_sha256: digest };
    const recipe: HubExpertRecipeDto = {
      id: 101,
      recipeId: "code-review",
      slug: "code-review",
      name: "Code Review",
      description: null,
      scope: "host",
      envId: 7,
      envSlug: "m4",
      sharedGroupId: null,
      teamSlug: null,
      ownerUserId: null,
      ownerMemberId: null,
      ownerBotId: null,
      activeVersion: 2,
      versionLabel: "v2",
      recipeRef: "code-review@v2",
      canaryVersion: null,
      canaryVersionLabel: null,
      canaryRatio: 0,
      status: "active",
      isArchived: false,
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
    };

    const resolveMock = vi.fn(async () => ({
      ok: true,
      status: "resolved" as const,
      recipeRef: "code-review@v2",
      source: "hub" as const,
      notModified: false,
      contentSha256: digest,
      etag: digest,
      recipe,
      version,
      suggestedModelDefaults: { profile: "review" },
      permissionTemplate: { readonly: true, leaf: true },
      localExcerpt: null,
      fallbackReason: null,
      warning: null,
    }));

    let agentSeq = 0;
    const paseo = {
      workspaces: {
        ref: vi.fn((wsId: string) => ({
          id: wsId,
          refresh: vi.fn(async () => ({ id: wsId, workspaceDirectory: dataDir })),
          current: vi.fn(() => ({ id: wsId, workspaceDirectory: dataDir })),
          agents: {
            create: vi.fn(async () => {
              agentSeq += 1;
              return { id: `ag-recipe-${agentSeq}`, current: () => null };
            }),
          },
        })),
      },
    } as never;

    const tools = createBotBuiltinTools({
      bot,
      hostId: "host-test",
      botStore,
      memoryStore,
      resolveExpertRecipe: resolveMock,
    });
    const dispatchTool = tools.find((t) => t.name === "bot_dispatch_agent")!;
    const ctx = { paseo, agent: { id: "ag-bot-main" } } as never;

    const formalRes = await dispatchTool.execute(
      {
        action: "create",
        workspaceId: "ws-allowed",
        prompt: "Review PR diff",
        provider: "claude/sonnet",
        recipe: "code-review@v2",
        confirmed: true,
      },
      ctx,
    );
    expect(formalRes.isError).toBeUndefined();
    const formalDispatchId = String(
      (formalRes.structuredContent as Record<string, unknown>).dispatchId,
    );
    const formalRow = memoryStore.getBotDispatch(formalDispatchId);
    expect(formalRow).not.toBeNull();
    expect(formalRow?.recipeId).toBe("code-review");
    expect(formalRow?.recipeVersion).toBe("v2");
    expect(formalRow?.recipeDigest).toBe(digest);
    expect(JSON.stringify(formalRow)).not.toContain("NeverStoreThis123");

    const adhocRes = await dispatchTool.execute(
      {
        action: "create",
        workspaceId: "ws-allowed",
        prompt: "Quick one-off check",
        provider: "claude/sonnet",
        recipe: "adhoc:quick-check",
        confirmed: true,
      },
      ctx,
    );
    expect(adhocRes.isError).toBeUndefined();
    const adhocDispatchId = String(
      (adhocRes.structuredContent as Record<string, unknown>).dispatchId,
    );
    const adhocRow = memoryStore.getBotDispatch(adhocDispatchId);
    expect(adhocRow?.recipeId).toBe("adhoc:quick-check");
    expect(adhocRow?.recipeVersion).toBeNull();
    expect(adhocRow?.recipeDigest).toBeNull();

    memoryStore.close();
  });
});

describe("P3-1 R1 review regression guards", () => {
  it("HIGH-1: blocks C1/zero-width/bidi controls, prefixed/fullwidth keys, key_sk-, percent-encoded secrets, and CJK-prefixed paths", () => {
    // Control / invisible / bidi chars inside SCORE line are rejected
    for (const ch of ["\u0085", "\u200b", "\u200f", "\u202e", "\u2060", "\u2066", "\ufeff"]) {
      const ctrlRes = parseRecipeScoreLine(`SCORE: r@v1 | pass | 90 | miss=tag${ch}x`);
      expect(ctrlRes.ok, `code=0x${ch.charCodeAt(0).toString(16)}`).toBe(false);
    }

    const encodedSk = encodeURIComponent(`sk-${"AbCdEf0123456789"}`);
    const encodedPath = encodeURIComponent("/Users/alice/.ssh/id_rsa");
    const res = parseRecipeScoreLine(
      [
        "SCORE: sec@v1 | rework | 50 | miss=clean_ok",
        "OPENAI_API_KEY=AbCdEf012345",
        "HUB_TOKEN=hub_tok_12345",
        "GITHUB_TOKEN=gh_tok_12345",
        "AUTH_TOKEN=auth_tok_12345",
        "MY_SECRET_KEY=mysec_12345",
        "token：fullwidth_secret_12",
        "api_key：fullwidth_api_12",
        "key_sk-AbCdEf0123456789",
        encodedSk,
        encodedPath,
        "路径：/Users/jerry/.ssh/id_rsa",
        "泄露/home/alice/.env",
        "读取/etc/passwd",
        "打开~/.paseo/config",
        "正常标签",
      ].join(", "),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.score.missTags).toEqual(["clean_ok", "正常标签"]);
      expect(res.score.droppedUnsafeTagCount).toBe(14);
    }
  });

  it("LOW-2: rejects adhoc:MEMORY.md / secrets.json, drops truncated partial leading line, and bounds sanitizeMissTags", () => {
    expect(normalizeRecipeIdForStorage("adhoc:MEMORY.md")).toBeNull();
    expect(normalizeRecipeIdForStorage("adhoc:secrets.json")).toBeNull();

    // Slice boundary lands inside "prose SCORE: r@v1 | pass | 90 | miss=none" — must NOT match partial line
    const fakeBody = "prefix prose SCORE: r@v1 | pass | 90 | miss=none";
    const padded = `${fakeBody}${"x".repeat(MAX_SCORE_SCAN_CHARS - fakeBody.length + "prefix prose ".length)}`;
    expect(extractLatestRecipeScore(padded)).toBeNull();

    // Oversized raw tag and oversized array are bounded cleanly
    const hugeTag = "a".repeat(3_000);
    const manyTags = [hugeTag, ...Array.from({ length: 220 }, (_, i) => `t-${i}`)];
    const sanitized = sanitizeMissTags(manyTags);
    expect(sanitized.tags).toHaveLength(MAX_MISS_TAGS);
    expect(sanitized.droppedUnsafeCount).toBe(1);
    expect(sanitized.truncated).toBe(true);
  });

  it("MEDIUM-1: rejects invalid/adhoc recipeVersion and strips orphaned version/digest on createBotDispatch", () => {
    const dataDir = createTempDir("team-collab-m1-");
    const botStore = new BotStore({ dataDir });
    const mem = new BotMemoryStore(botStore);
    const digest = crypto.createHash("sha256").update("orphan").digest("hex");

    const orphan = mem.createBotDispatch({
      dispatchId: "dsp_orphan",
      sourceBotId: "bot-cto",
      targetAgentId: "ag-o",
      action: "create",
      recipeId: null,
      recipeVersion: "v2",
      recipeDigest: digest,
    });
    expect(orphan.recipeId).toBeNull();
    expect(orphan.recipeVersion).toBeNull();
    expect(orphan.recipeDigest).toBeNull();

    const formal = mem.createBotDispatch({
      dispatchId: "dsp_formal",
      sourceBotId: "bot-cto",
      targetAgentId: "ag-f",
      action: "create",
      recipeId: "code-review",
      recipeVersion: "v2",
      recipeDigest: digest,
    });
    expect(formal.recipeVersion).toBe("v2");

    // Non-empty invalid recipeVersion must return invalid_recipe_ref
    const badVer = mem.recordDispatchScore("dsp_formal", {
      recipeVersion: "not-a-version",
      reviewScore: 80,
      reviewOutcome: "pass",
    });
    expect(badVer.ok).toBe(false);
    if (!badVer.ok) expect(badVer.errorCode).toBe("invalid_recipe_ref");

    // Version mismatch checked even when incoming recipeId is omitted
    const omittedIdMismatch = mem.recordDispatchScore("dsp_formal", {
      recipeVersion: "v3",
      reviewScore: 80,
      reviewOutcome: "pass",
    });
    expect(omittedIdMismatch.ok).toBe(false);
    if (!omittedIdMismatch.ok) expect(omittedIdMismatch.errorCode).toBe("recipe_mismatch");

    // Adhoc dispatch rejects any non-empty recipeVersion
    mem.createBotDispatch({
      dispatchId: "dsp_adhoc",
      sourceBotId: "bot-cto",
      targetAgentId: "ag-a",
      action: "create",
      recipeId: "adhoc:quick",
    });
    const adhocVer = mem.recordDispatchScore("dsp_adhoc", {
      recipeVersion: "v1",
      reviewScore: 85,
      reviewOutcome: "pass",
    });
    expect(adhocVer.ok).toBe(false);
    if (!adhocVer.ok) expect(adhocVer.errorCode).toBe("recipe_mismatch");

    // Dispatch with recipe_id = NULL rejects orphaned recipeVersion (P3-1 R2)
    mem.createBotDispatch({
      dispatchId: "dsp_no_recipe",
      sourceBotId: "bot-cto",
      targetAgentId: "ag-nr",
      action: "create",
      recipeId: null,
    });
    const orphanVer = mem.recordDispatchScore("dsp_no_recipe", {
      recipeVersion: "v2",
      reviewScore: 90,
      reviewOutcome: "pass",
    });
    expect(orphanVer.ok).toBe(false);
    if (!orphanVer.ok) expect(orphanVer.errorCode).toBe("invalid_recipe_ref");
    expect(mem.getBotDispatch("dsp_no_recipe")?.recipeVersion).toBeNull();

    // Late scoring resets hub_reported_at to NULL so terminal rows get re-uploaded (P3-3a)
    mem.markDispatchesHubReported(["dsp_formal"], "2026-12-30T01:00:00.000Z");
    expect(mem.getBotDispatch("dsp_formal")?.hubReportedAt).toBe("2026-12-30T01:00:00.000Z");
    const lateScore = mem.recordDispatchScore("dsp_formal", {
      reviewScore: 91,
      reviewOutcome: "pass",
      missTags: ["minor_doc"],
    });
    expect(lateScore.ok).toBe(true);
    expect(mem.getBotDispatch("dsp_formal")?.hubReportedAt).toBeNull();

    mem.close();
  });

  it("P3-1 R2: containsUnsafeTagContent decodes mixed literal '%' and '%2F' segments and blocks USER.md/profiles/", () => {
    const res = parseRecipeScoreLine(
      [
        "SCORE: sec@v1 | rework | 60 | miss=100% ok",
        "50%..%2Fetc%2Fpasswd",
        "100% %2FUsers%2Falice%2F.ssh%2Fid_rsa",
        "50%%252Fetc%252Fpasswd",
        "%C0%AF%2Fetc%2Fpasswd",
        "USER.md",
        "profiles/bot-cto",
        "%55%53%45%52%2Emd",
        "50%..profiles%2Falice",
        "my-profiles/ok",
        "50% normal_tag",
      ].join(", "),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.score.missTags).toEqual(["100% ok", "my-profiles/ok", "50% normal_tag"]);
      expect(res.score.droppedUnsafeTagCount).toBe(8);
    }
  });

  it("MEDIUM-2: atomic backup retains max 2 backups, leaves no temp dir, and degrades cleanly with warn on failure", () => {
    const dataDir = createTempDir("team-collab-m2-");
    const botStore = new BotStore({ dataDir });
    const dbPath = path.join(botStore.botsRootDir, "bots.sqlite");

    const seedV17 = () => {
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_dispatches (
          dispatch_id TEXT PRIMARY KEY,
          source_bot_id TEXT NOT NULL,
          target_agent_id TEXT NOT NULL,
          workspace_id TEXT,
          action TEXT NOT NULL,
          status TEXT NOT NULL,
          prompt_preview TEXT NOT NULL DEFAULT '',
          turn_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        PRAGMA user_version = 17;
      `);
      db.close();
    };
    seedV17();

    // Seed 2 older backups to verify retention cap (max 2 newest kept across all schema versions)
    fs.writeFileSync(`${dbPath}.pre-v20-2026-01-01T00-00-00-000Z.bak`, "old1", { mode: 0o600 });
    fs.writeFileSync(`${dbPath}.pre-v20-2026-01-02T00-00-00-000Z.bak`, "old2", { mode: 0o600 });

    const mem1 = new BotMemoryStore(botStore);
    mem1.close();

    const entries = fs.readdirSync(botStore.botsRootDir);
    const baks = entries.filter(
      (n) =>
        (n.startsWith("bots.sqlite.pre-v") && n.endsWith(".bak")) ||
        n.startsWith("bots.sqlite.bak-pre-v"),
    );
    const tmps = entries.filter((n) => n.includes(".bak-tmp-"));
    expect(baks).toHaveLength(2);
    expect(baks.some((n) => n.includes("2026-01-01"))).toBe(false);
    expect(tmps).toHaveLength(0);

    // Backup failure warns and does not block nullable additive migration
    const failDir = createTempDir("team-collab-m2-fail-");
    const failStore = new BotStore({ dataDir: failDir });
    const failDbPath = path.join(failStore.botsRootDir, "bots.sqlite");
    const legacy = new DatabaseSync(failDbPath);
    legacy.exec(`
      CREATE TABLE bot_dispatches (
        dispatch_id TEXT PRIMARY KEY,
        source_bot_id TEXT NOT NULL,
        target_agent_id TEXT NOT NULL,
        workspace_id TEXT,
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        prompt_preview TEXT NOT NULL DEFAULT '',
        turn_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      PRAGMA user_version = 17;
    `);
    legacy.close();

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const realMkdir = fs.mkdirSync;
    const mkdirSpy = vi.spyOn(fs, "mkdirSync").mockImplementation(((
      p: fs.PathLike,
      opts: never,
    ) => {
      if (String(p).includes(".bak-tmp-")) {
        throw new Error("EACCES: simulated read-only");
      }
      return realMkdir(p, opts);
    }) as typeof fs.mkdirSync);
    try {
      const memFail = new BotMemoryStore(failStore);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Pre-v21 backup failed"),
        expect.stringContaining("EACCES"),
      );
      const checkDb = new DatabaseSync(failDbPath, { readOnly: true });
      try {
        expect(
          (checkDb.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
        ).toBe(21);
      } finally {
        checkDb.close();
      }
      expect(fs.readdirSync(failStore.botsRootDir).filter((n) => n.includes(".bak-tmp-"))).toEqual(
        [],
      );
      memFail.close();
    } finally {
      mkdirSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("LOW-1: creates agent_turn & created_at-leading hub_report indexes and prevents cross-dispatch double attribution", () => {
    const dataDir = createTempDir("team-collab-l1-");
    const botStore = new BotStore({ dataDir });
    const mem = new BotMemoryStore(botStore);

    const inspectDb = new DatabaseSync(mem.dbPath, { readOnly: true });
    try {
      const indexes = inspectDb
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'bot_dispatches'",
        )
        .all() as Array<{ name: string; sql: string }>;
      const byName = new Map(indexes.map((r) => [r.name, r.sql ?? ""]));
      expect(byName.has("idx_bot_dispatches_agent_turn")).toBe(true);
      expect(byName.get("idx_bot_dispatches_hub_report")).toContain("(created_at DESC");
    } finally {
      inspectDb.close();
    }

    const dOther = mem.createBotDispatch({
      dispatchId: "dsp_other",
      sourceBotId: "bot-cto",
      targetAgentId: "ag-shared",
      action: "create",
      turnId: "turn-shared",
    });
    const joined = joinDispatchesWithTurnUsage([dOther], {
      byDispatchId: new Map(),
      byAgentTurn: new Map([
        [
          "ag-shared\0turn-shared",
          [
            {
              dispatchId: "dsp_different_owner",
              agentId: "ag-shared",
              turnId: "turn-shared",
              provider: "codex",
              model: "gpt-5",
              durationMs: 999,
              inputTokens: 500,
              cachedInputTokens: 0,
              outputTokens: 100,
              costUsd: 0.1,
              toolCallCount: 2,
              outcome: "completed",
              timestamp: "2026-12-25T10:00:00.000Z",
            },
          ],
        ],
      ]),
    });
    expect(joined[0]!.joinQuality).toBe("unlinked");
    expect(joined[0]!.usage).toBeNull();

    mem.close();
  });

  it("HIGH-2: propagates recipeId/version/digest and modelTier on post-turn relay and escalation takeover", async () => {
    const dataDir = createTempDir("team-collab-h2-");
    const botStore = new BotStore({ dataDir });
    const memoryStore = new BotMemoryStore(botStore);
    const bot = makeBotDefinition({
      id: "bot-relay",
      ownerMemberId: "jerry",
      provider: "claude",
      model: "sonnet",
      guardrails: {
        dailyBudgetUsd: 50,
        maxAutoRunsPerHour: 20,
        eventCooldownSec: 60,
        writePolicy: "auto",
        allowedProjectKeys: ["ws-1"],
        pausedByGuardrail: false,
        taskReconcileGraceMinutes: 10,
        unattendedChildModeGuard: "coerce",
      },
    });
    botStore.upsertBot(bot);

    const settings = cloneDefaultHostModelRoutingSettings();
    settings.tierModels.standard = ["claude/sonnet", "codex/gpt-5"];
    settings.tierModels.plan = ["codex/gpt-5"];
    settings.tierModels.max = ["codex/gpt-5"];
    settings.escalation.maxAutoStepsPerTask = 2;
    const breaker = new ProviderCircuitBreaker({ getSettings: () => settings.circuitBreaker });
    const failover = new RoutingFailoverManager({ circuitBreaker: breaker });
    const modelRouter = new ModelRouter({
      getHostModelRoutingSettings: () => settings,
      circuitBreaker: breaker,
      routingFailover: failover,
    });
    const kernel = new RoutingExecutionKernel({
      botStore,
      memoryStore,
      modelRouter,
      routingFailover: failover,
      getHostModelRoutingSettings: () => settings,
      getHostId: () => "host-test",
    });

    const digest = crypto.createHash("sha256").update("relay-recipe-v2").digest("hex");
    memoryStore.createBotDispatch({
      dispatchId: "dsp_relay_src",
      sourceBotId: bot.id,
      targetAgentId: "ag-src-1",
      workspaceId: "ws-1",
      action: "create",
      recipeId: "code-review",
      recipeVersion: "v2",
      recipeDigest: digest,
      modelTier: "standard",
    });

    let seq = 0;
    const paseo = {
      workspaces: {
        ref: vi.fn((wsId: string) => ({
          id: wsId,
          refresh: vi.fn(async () => ({ id: wsId, workspaceDirectory: dataDir })),
          current: vi.fn(() => ({ id: wsId, workspaceDirectory: dataDir })),
          agents: {
            create: vi.fn(async () => {
              seq += 1;
              return { id: `ag-relayed-${seq}`, current: () => null };
            }),
          },
        })),
      },
      agents: {
        ref: vi.fn(() => ({ archive: vi.fn(async () => {}) })),
      },
    } as never;

    const relayRes = await kernel.relayDispatchedChild({
      agentId: "ag-src-1",
      workspaceId: "ws-1",
      failedProvider: "claude/sonnet",
      reason: "provider_error",
      paseo,
    });
    expect(relayRes.relayed).toBe(true);
    if (relayRes.relayed) {
      expect(relayRes.newDispatchId).toBeDefined();
      const relayedDispatch = memoryStore.getBotDispatch(relayRes.newDispatchId!);
      expect(relayedDispatch?.recipeId).toBe("code-review");
      expect(relayedDispatch?.recipeVersion).toBe("v2");
      expect(relayedDispatch?.recipeDigest).toBe(digest);
      expect(relayedDispatch?.modelTier).toBe(relayRes.decision?.tier);
    }

    // Escalation takeover from the relayed dispatch preserves recipe metadata and sets modelTier
    const task = memoryStore.createTask({
      title: "Fix flaky test",
      ownerBotId: bot.id,
      requesterKind: "member",
      requesterId: "jerry",
    });
    const escSrc = memoryStore.createBotDispatch({
      dispatchId: "dsp_esc_src",
      sourceBotId: bot.id,
      targetAgentId: "ag-esc-src",
      workspaceId: "ws-1",
      action: "create",
      taskId: task.taskId,
      recipeId: "bugfix-flow",
      recipeVersion: "v1",
      recipeDigest: digest,
      modelTier: "standard",
    });
    expect(escSrc.recipeId).toBe("bugfix-flow");

    const escalation = new RoutingEscalationService({
      botStore,
      memoryStore,
      modelRouter,
      getHostModelRoutingSettings: () => settings,
      getHostId: () => "host-test",
    });
    const escRes = await escalation.escalateTask({
      taskId: task.taskId,
      mode: "takeover",
      trigger: "repeated_failure",
      botId: bot.id,
      sourceAgentId: "ag-esc-src",
      workspaceId: "ws-1",
      cwd: dataDir,
      sourceProvider: "claude/sonnet",
      currentBlocker: "Still failing after 2 attempts",
      paseo,
    });
    expect(escRes.escalated).toBe(true);
    expect(escRes.newDispatchId).toBeDefined();
    const escRow = memoryStore.getBotDispatch(escRes.newDispatchId!);
    expect(escRow?.recipeId).toBe("bugfix-flow");
    expect(escRow?.recipeVersion).toBe("v1");
    expect(escRow?.recipeDigest).toBe(digest);
    expect(escRow?.modelTier).toBe(escRes.decision?.tier);

    failover.dispose();
    memoryStore.close();
  });
});

describe("SCORE auto-ingestion & unique unbound create turn binding", () => {
  it("matches exact recipe/version (direct + bot_task_links), skips ambiguity/cross-recipe/scored rows, falls back only to sole NULL dispatch, and resets hub_reported_at", () => {
    const dataDir = createTempDir("team-collab-score-task-");
    const botStore = new BotStore({ dataDir });
    const mem = new BotMemoryStore(botStore);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      expect(BOT_MEMORY_SCHEMA_VERSION).toBe(21);
      const taskExact = mem.createTask({
        title: "Exact match task",
        ownerBotId: "bot-cto",
        requesterKind: "member",
        requesterId: "jerry",
      });
      const linkedDsp = mem.createBotDispatch({
        dispatchId: "dsp_link_exact",
        sourceBotId: "bot-cto",
        targetAgentId: "ag-link-1",
        action: "create",
        taskId: null,
        recipeId: "code-review",
        recipeVersion: "v2",
      });
      mem.addTaskLink({
        taskId: taskExact.taskId,
        kind: "dispatch",
        targetId: linkedDsp.dispatchId,
        relation: "executes",
        actorKind: "system",
        actorId: "bot:bot-cto",
      });
      // Mark reported before scoring to confirm late SCORE resets hub_reported_at & advances updated_at
      mem.markDispatchesHubReported([linkedDsp.dispatchId], "2026-12-30T10:00:00.000Z");
      const beforeUpdatedAt = mem.getBotDispatch(linkedDsp.dispatchId)!.updatedAt;

      // Wrong version -> silent no_match, never cross-version writes
      const wrongVer = mem.applyScoreLineToTaskDispatches(
        taskExact.taskId,
        "SCORE: code-review@v3 | pass | 95 | miss=none",
      );
      expect(wrongVer).toMatchObject({ ok: false, matched: false, reason: "no_match" });
      expect(mem.getBotDispatch(linkedDsp.dispatchId)?.reviewScore).toBeNull();

      // Different recipe -> silent no_match
      const wrongRecipe = mem.applyScoreLineToTaskDispatches(
        taskExact.taskId,
        "SCORE: sec-audit@v1 | fail | 40 | miss=xss",
      );
      expect(wrongRecipe).toMatchObject({ ok: false, matched: false, reason: "no_match" });
      expect(mem.getBotDispatch(linkedDsp.dispatchId)?.reviewScore).toBeNull();

      // No SCORE line -> no-op
      const noLine = mem.applyScoreLineToTaskDispatches(taskExact.taskId, "just a normal note");
      expect(noLine).toMatchObject({ ok: false, matched: false, reason: "no_valid_score_line" });

      // Exact match via bot_task_links persists score and clears hub_reported_at
      const okRes = mem.applyScoreLineToTaskDispatches(
        taskExact.taskId,
        "Done!\nSCORE: code-review@v2 | pass | 91 | miss=edge_case",
      );
      expect(okRes.ok).toBe(true);
      const afterExact = mem.getBotDispatch(linkedDsp.dispatchId)!;
      expect(afterExact.reviewScore).toBe(91);
      expect(afterExact.reviewOutcome).toBe("pass");
      expect(afterExact.missTags).toEqual(["edge_case"]);
      expect(afterExact.hubReportedAt).toBeNull();
      expect(afterExact.updatedAt >= beforeUpdatedAt).toBe(true);

      // Re-applying on already-scored dispatch must NOT overwrite
      const dupRes = mem.applyScoreLineToTaskDispatches(
        taskExact.taskId,
        "SCORE: code-review@v2 | fail | 10 | miss=overwrite",
      );
      expect(dupRes).toMatchObject({ ok: false, matched: false, reason: "no_match" });
      expect(mem.getBotDispatch(linkedDsp.dispatchId)?.reviewScore).toBe(91);

      // Already-scored recipe + sibling NULL dispatch must NOT bleed onto NULL dispatch (same OR different version)
      mem.createBotDispatch({
        dispatchId: "dsp_sibling_null",
        sourceBotId: "bot-cto",
        targetAgentId: "ag-sib",
        action: "create",
        taskId: taskExact.taskId,
      });
      const bleedSameVer = mem.applyScoreLineToTaskDispatches(
        taskExact.taskId,
        "SCORE: code-review@v2 | fail | 20 | miss=bleed",
      );
      expect(bleedSameVer).toMatchObject({ ok: false, matched: false, reason: "no_match" });
      const bleedDiffVer = mem.applyScoreLineToTaskDispatches(
        taskExact.taskId,
        "SCORE: code-review@v1 | fail | 25 | miss=bleed_v1",
      );
      expect(bleedDiffVer).toMatchObject({ ok: false, matched: false, reason: "no_match" });
      expect(mem.getBotDispatch("dsp_sibling_null")?.reviewScore).toBeNull();

      // Multi-candidate ambiguity skips, logs safe warning, and caps logged dispatchIds at 10
      const taskAmb = mem.createTask({
        title: "Ambiguous task",
        ownerBotId: "bot-cto",
        requesterKind: "member",
        requesterId: "jerry",
      });
      for (let i = 1; i <= 12; i += 1) {
        mem.createBotDispatch({
          dispatchId: `dsp_amb_${i}`,
          sourceBotId: "bot-cto",
          targetAgentId: `ag-a${i}`,
          action: "create",
          taskId: taskAmb.taskId,
          recipeId: "code-review",
          recipeVersion: "v2",
        });
      }
      warnSpy.mockClear();
      const ambRes = mem.applyScoreLineToTaskDispatches(
        taskAmb.taskId,
        "SCORE: code-review@v2 | rework | 60 | miss=amb",
      );
      expect(ambRes).toMatchObject({
        ok: false,
        matched: false,
        reason: "ambiguous",
        candidateCount: 12,
      });
      const ambWarn = String(warnSpy.mock.calls[0]?.[0] ?? "");
      expect(ambWarn).toContain("Ambiguous SCORE auto-ingest");
      expect(ambWarn).toContain("candidates=12");
      expect(ambWarn).toContain(",+2 more");
      const loggedIdMatches = ambWarn.match(/dsp_amb_\d+/g) ?? [];
      expect(loggedIdMatches).toHaveLength(10);
      expect(mem.getBotDispatch("dsp_amb_1")?.reviewScore).toBeNull();
      expect(mem.getBotDispatch("dsp_amb_12")?.reviewScore).toBeNull();

      // Sole unscored NULL-recipe dispatch rejects when allowUnlabeledFallback=false, accepts by default
      const taskLegacy = mem.createTask({
        title: "Legacy task",
        ownerBotId: "bot-cto",
        requesterKind: "member",
        requesterId: "jerry",
      });
      mem.createBotDispatch({
        dispatchId: "dsp_legacy_null",
        sourceBotId: "bot-cto",
        targetAgentId: "ag-leg",
        action: "create",
        taskId: taskLegacy.taskId,
      });
      const legBlocked = mem.applyScoreLineToTaskDispatches(
        taskLegacy.taskId,
        "SCORE: adhoc:quick-fix | pass | 88 | miss=none",
        { allowUnlabeledFallback: false },
      );
      expect(legBlocked).toMatchObject({ ok: false, matched: false, reason: "no_match" });
      expect(mem.getBotDispatch("dsp_legacy_null")?.reviewScore).toBeNull();
      const legRes = mem.applyScoreLineToTaskDispatches(
        taskLegacy.taskId,
        "SCORE: adhoc:quick-fix | pass | 88 | miss=none",
      );
      expect(legRes.ok).toBe(true);
      const legAfter = mem.getBotDispatch("dsp_legacy_null")!;
      expect(legAfter.recipeId).toBe("adhoc:quick-fix");
      expect(legAfter.recipeVersion).toBeNull();
      expect(legAfter.reviewScore).toBe(88);

      // No dispatches at all -> silent no_match without warn
      warnSpy.mockClear();
      const taskEmpty = mem.createTask({
        title: "Empty task",
        ownerBotId: "bot-cto",
        requesterKind: "member",
        requesterId: "jerry",
      });
      expect(
        mem.applyScoreLineToTaskDispatches(
          taskEmpty.taskId,
          "SCORE: adhoc:none | pass | 100 | miss=none",
        ),
      ).toMatchObject({ ok: false, matched: false, reason: "no_match" });
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      mem.close();
    }
  });

  it("auto-ingests SCORE from bot_task_update progressNote, dispatch callback, and delegation settlement without blocking", async () => {
    const dataDir = createTempDir("team-collab-score-e2e-");
    const botStore = new BotStore({ dataDir });
    const bot = botStore.upsertBot(
      makeBotDefinition({
        id: "bot-cto",
        name: "CTO Bot",
        scope: "team",
        teamSlug: "core",
      }),
    );
    const memoryStore = new BotMemoryStore(botStore);
    const secretStore = new SecretStore({ dataDir });
    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "host-test",
      getRosterMembers: () => [{ id: "jerry", name: "Jerry", teams: ["core"] }],
    });
    let scheduler: BotScheduler;
    const roster = [
      { id: "jerry", name: "Jerry", email: "jerry@example.test", teams: ["core"], enabled: true },
    ];
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "host-test",
      getRosterMembers: () => roster,
      getScheduler: () => scheduler,
    });
    scheduler = new BotScheduler({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getHostId: () => "host-test",
    });
    const coordinator = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getScheduler: () => scheduler,
      getHostId: () => "host-test",
      getRosterMembers: () => roster,
    });

    try {
      // 1. bot_task_update progressNote
      const task1 = memoryStore.createTask({
        title: "Progress note score task",
        ownerBotId: bot.id,
        requesterKind: "member",
        requesterId: "jerry",
      });
      memoryStore.createBotDispatch({
        dispatchId: "dsp_note_1",
        sourceBotId: bot.id,
        targetAgentId: "ag-note-1",
        action: "create",
        taskId: task1.taskId,
        recipeId: "code-review",
        recipeVersion: "v2",
      });
      await taskService.updateTaskForBotTool({
        callerBot: bot,
        taskId: task1.taskId,
        progressNote: "Reviewed PR.\nSCORE: code-review@v2 | pass | 94 | miss=none",
      });
      expect(memoryStore.getBotDispatch("dsp_note_1")?.reviewScore).toBe(94);
      expect(memoryStore.getBotDispatch("dsp_note_1")?.reviewOutcome).toBe("pass");

      // 2. Dispatched sub-agent must NOT self-score via handleDispatchedAgentTurnAfter (completed or failed)
      const taskSub = memoryStore.createTask({
        title: "No self-score task",
        ownerBotId: bot.id,
        requesterKind: "member",
        requesterId: "jerry",
      });
      memoryStore.createBotDispatch({
        dispatchId: "dsp_cb_completed",
        sourceBotId: bot.id,
        targetAgentId: "ag-cb-1",
        action: "create",
        taskId: taskSub.taskId,
        notifyOnComplete: false,
        recipeId: "adhoc:smoke-check",
      });
      await runtime.handleDispatchedAgentTurnAfter({
        agentId: "ag-cb-1",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultSummary: "All green\nSCORE: adhoc:smoke-check | pass | 100 | miss=none",
        paseo: null,
      });
      const cbCompleted = memoryStore.getBotDispatch("dsp_cb_completed")!;
      expect(cbCompleted.status).toBe("completed");
      expect(cbCompleted.reviewScore).toBeNull();

      memoryStore.createBotDispatch({
        dispatchId: "dsp_cb_failed",
        sourceBotId: bot.id,
        targetAgentId: "ag-cb-2",
        action: "create",
        notifyOnComplete: false,
        recipeId: "adhoc:fail-check",
      });
      await runtime.handleDispatchedAgentTurnAfter({
        agentId: "ag-cb-2",
        outcomeKind: "failed",
        stopKind: "failed",
        asksUser: false,
        resultSummary: "Crashed\nSCORE: adhoc:fail-check | pass | 99 | miss=none",
        paseo: null,
      });
      expect(memoryStore.getBotDispatch("dsp_cb_failed")?.status).toBe("failed");
      expect(memoryStore.getBotDispatch("dsp_cb_failed")?.reviewScore).toBeNull();

      // Controller can still write the real score via bot_task_update.progressNote
      await taskService.updateTaskForBotTool({
        callerBot: bot,
        taskId: taskSub.taskId,
        progressNote: "Verified.\nSCORE: adhoc:smoke-check | rework | 72 | miss=incomplete",
      });
      expect(memoryStore.getBotDispatch("dsp_cb_completed")?.reviewScore).toBe(72);
      expect(memoryStore.getBotDispatch("dsp_cb_completed")?.reviewOutcome).toBe("rework");

      // 3. Delegation settlement: plain intent="task" without taskId must NOT fall back to callerTaskId
      const callerTaskPlain = memoryStore.createTask({
        title: "Caller task plain",
        ownerBotId: bot.id,
        requesterKind: "member",
        requesterId: "jerry",
      });
      memoryStore.createBotDispatch({
        dispatchId: "dsp_plain_caller",
        sourceBotId: bot.id,
        targetAgentId: "ag-impl-plain",
        action: "create",
        taskId: callerTaskPlain.taskId,
        recipeId: "code-review",
        recipeVersion: "v1",
      });
      const nowIso = "2026-12-30T10:00:00.000Z";
      memoryStore.upsertThread({
        threadId: "thr_score_plain_1",
        botId: bot.id,
        agentId: "ag-bot-plain-1",
        title: "Plain Task Thread",
        isPrimary: false,
        createdByMemberId: "jerry",
        kind: "delegation",
        createdAt: nowIso,
        lastActivityAt: nowIso,
      });
      memoryStore.createDelegation({
        delegationId: "del_score_plain_1",
        callerAgentId: "ag-caller-plain",
        callerWorkspaceId: "ws-1",
        callerTitle: "Do work",
        actorMemberId: "jerry",
        botId: bot.id,
        botName: bot.name,
        botThreadId: "thr_score_plain_1",
        botAgentId: "ag-bot-plain-1",
        intent: "task",
        taskId: null,
        callerTaskId: callerTaskPlain.taskId,
        taskSummary: "Implement helper",
        mode: "async",
        status: "running",
        resultSummary: null,
        callbackDelivered: false,
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
      });
      await coordinator.handleBotTurnAfter({
        botAgentId: "ag-bot-plain-1",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Done\nSCORE: code-review@v1 | pass | 99 | miss=none",
        paseo: null,
      });
      expect(memoryStore.getBotDispatch("dsp_plain_caller")?.reviewScore).toBeNull();

      // 4. Review delegation with wrapper taskId (no_match) falls back to callerTaskId with allowUnlabeledFallback=false
      const callerTaskReview = memoryStore.createTask({
        title: "Caller task review",
        ownerBotId: bot.id,
        requesterKind: "member",
        requesterId: "jerry",
      });
      const wrapperTaskReview = memoryStore.createTask({
        title: "Wrapper review task",
        ownerBotId: bot.id,
        requesterKind: "member",
        requesterId: "jerry",
      });
      memoryStore.createBotDispatch({
        dispatchId: "dsp_del_target",
        sourceBotId: bot.id,
        targetAgentId: "ag-impl-del",
        action: "create",
        taskId: callerTaskReview.taskId,
        recipeId: "code-review",
        recipeVersion: "v1",
      });
      memoryStore.upsertThread({
        threadId: "thr_score_del_1",
        botId: bot.id,
        agentId: "ag-bot-del-1",
        title: "Review Thread",
        isPrimary: false,
        createdByMemberId: "jerry",
        kind: "delegation",
        createdAt: nowIso,
        lastActivityAt: nowIso,
      });
      memoryStore.createDelegation({
        delegationId: "del_score_1",
        callerAgentId: "ag-caller-1",
        callerWorkspaceId: "ws-1",
        callerTitle: "Review PR",
        actorMemberId: "jerry",
        botId: bot.id,
        botName: bot.name,
        botThreadId: "thr_score_del_1",
        botAgentId: "ag-bot-del-1",
        intent: "review_changes",
        taskId: wrapperTaskReview.taskId,
        callerTaskId: callerTaskReview.taskId,
        taskSummary: "Score PR changes",
        mode: "async",
        status: "running",
        resultSummary: null,
        callbackDelivered: false,
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
      });
      await coordinator.handleBotTurnAfter({
        botAgentId: "ag-bot-del-1",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Looks solid\nSCORE: code-review@v1 | rework | 76 | miss=missing_edge_test",
        paseo: null,
      });
      const delTarget = memoryStore.getBotDispatch("dsp_del_target")!;
      expect(delTarget.reviewScore).toBe(76);
      expect(delTarget.reviewOutcome).toBe("rework");
      expect(delTarget.missTags).toEqual(["missing_edge_test"]);

      // 5. Review delegation fallback to callerTaskId disables NULL-recipe fallback
      const callerTaskNullOnly = memoryStore.createTask({
        title: "Caller task null only",
        ownerBotId: bot.id,
        requesterKind: "member",
        requesterId: "jerry",
      });
      memoryStore.createBotDispatch({
        dispatchId: "dsp_caller_null_only",
        sourceBotId: bot.id,
        targetAgentId: "ag-impl-null",
        action: "create",
        taskId: callerTaskNullOnly.taskId,
      });
      memoryStore.upsertThread({
        threadId: "thr_score_del_null",
        botId: bot.id,
        agentId: "ag-bot-del-null",
        title: "Review Null Thread",
        isPrimary: false,
        createdByMemberId: "jerry",
        kind: "delegation",
        createdAt: nowIso,
        lastActivityAt: nowIso,
      });
      memoryStore.createDelegation({
        delegationId: "del_score_null_1",
        callerAgentId: "ag-caller-null",
        callerWorkspaceId: "ws-1",
        callerTitle: "Review Null",
        actorMemberId: "jerry",
        botId: bot.id,
        botName: bot.name,
        botThreadId: "thr_score_del_null",
        botAgentId: "ag-bot-del-null",
        intent: "review_changes",
        taskId: null,
        callerTaskId: callerTaskNullOnly.taskId,
        taskSummary: "Score unlabeled dispatch",
        mode: "async",
        status: "running",
        resultSummary: null,
        callbackDelivered: false,
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
      });
      await coordinator.handleBotTurnAfter({
        botAgentId: "ag-bot-del-null",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Looks good\nSCORE: code-review@v1 | pass | 90 | miss=none",
        paseo: null,
      });
      expect(memoryStore.getBotDispatch("dsp_caller_null_only")?.reviewScore).toBeNull();
    } finally {
      coordinator.dispose();
      taskService.dispose();
      memoryStore.close();
    }
  });

  it("bindUniqueUnboundCreateDispatchToTurn binds strictly on count === 1 for running unbound create dispatches", () => {
    const dataDir = createTempDir("team-collab-unique-create-turn-");
    const botStore = new BotStore({ dataDir });
    const mem = new BotMemoryStore(botStore);
    try {
      // 0 rows -> null
      expect(mem.bindUniqueUnboundCreateDispatchToTurn("ag-none", "t-0")).toBeNull();

      // Only send dispatch -> ignored
      mem.createBotDispatch({
        dispatchId: "dsp_send_only",
        sourceBotId: "bot-cto",
        targetAgentId: "ag-send",
        action: "send",
      });
      expect(mem.bindUniqueUnboundCreateDispatchToTurn("ag-send", "t-send")).toBeNull();

      // Exactly 1 running unbound create dispatch -> binds and returns dispatchId
      mem.createBotDispatch({
        dispatchId: "dsp_create_one",
        sourceBotId: "bot-cto",
        targetAgentId: "ag-one",
        action: "create",
      });
      expect(mem.bindUniqueUnboundCreateDispatchToTurn("ag-one", "t-one")).toBe("dsp_create_one");
      expect(mem.getBotDispatch("dsp_create_one")?.turnId).toBe("t-one");
      // Second call sees 0 unbound rows -> null
      expect(mem.bindUniqueUnboundCreateDispatchToTurn("ag-one", "t-one-2")).toBeNull();

      // Terminal create dispatch -> ignored
      mem.createBotDispatch({
        dispatchId: "dsp_create_done",
        sourceBotId: "bot-cto",
        targetAgentId: "ag-done",
        action: "create",
      });
      mem.updateBotDispatchStatus("dsp_create_done", { status: "completed" });
      expect(mem.bindUniqueUnboundCreateDispatchToTurn("ag-done", "t-done")).toBeNull();

      // 2 running unbound create dispatches -> returns null and modifies neither
      mem.createBotDispatch({
        dispatchId: "dsp_create_dup_1",
        sourceBotId: "bot-cto",
        targetAgentId: "ag-dup",
        action: "create",
      });
      mem.createBotDispatch({
        dispatchId: "dsp_create_dup_2",
        sourceBotId: "bot-cto",
        targetAgentId: "ag-dup",
        action: "create",
      });
      expect(mem.bindUniqueUnboundCreateDispatchToTurn("ag-dup", "t-dup")).toBeNull();
      expect(mem.getBotDispatch("dsp_create_dup_1")?.turnId).toBeNull();
      expect(mem.getBotDispatch("dsp_create_dup_2")?.turnId).toBeNull();
    } finally {
      mem.close();
    }
  });
});
