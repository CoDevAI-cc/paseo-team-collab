// @vitest-environment node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BOT_MEMORY_SCHEMA_VERSION,
  BotMemoryStore,
  joinDispatchesWithTurnUsage,
} from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import { createBotBuiltinTools } from "../server/bot-tools.js";
import {
  computeRecipeContentSha256,
  type HubExpertRecipeDto,
  type HubExpertRecipeVersionDto,
} from "../server/hub-expert-recipe-client.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  extractLatestRecipeScore,
  MAX_MISS_TAG_CHARS,
  MAX_MISS_TAGS,
  MAX_SCORE_LINE_CHARS,
  parseRecipeScoreLine,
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
    expect(BOT_MEMORY_SCHEMA_VERSION).toBe(18);

    // Pre-v18 hot backup created with 0o600 permissions and intact v17 snapshot
    const bakFilesAfterFirst = fs
      .readdirSync(botStore.botsRootDir)
      .filter((name) => name.startsWith("bots.sqlite.pre-v18-") && name.endsWith(".bak"));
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

    // Verify new columns, sparse indexes, user_version=18, and trigram tokenizer
    const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const ver = (inspectDb.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version;
      expect(ver).toBe(18);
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

    // Reopening upgraded v18 DB is idempotent and does not create another backup
    const mem2 = new BotMemoryStore(botStore);
    const bakFilesAfterSecond = fs
      .readdirSync(botStore.botsRootDir)
      .filter((name) => name.startsWith("bots.sqlite.pre-v18-") && name.endsWith(".bak"));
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
