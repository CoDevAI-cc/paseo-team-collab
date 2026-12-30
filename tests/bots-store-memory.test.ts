// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BotMemoryStore,
  computeMemorySearchScore,
  memoryPathWeight,
} from "../server/bot-memory.js";
import { BotStore, normalizeArchiveMemoryRelPath } from "../server/bot-store.js";
import { BotThreadSummarySchema, DEFAULT_BOT_MEMORY_POLICY } from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

describe("BotStore and BotMemoryStore", () => {
  let tmpDir: string;
  let store: BotStore;
  let memoryStore: BotMemoryStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-bot-store-"));
    store = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(store);
  });

  afterEach(() => {
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("rejects path traversal and invalid filenames in BotStore", () => {
    expect(() => store.resolveBotDir("../escape")).toThrow();
    expect(() => store.resolveBotDir("bad/id")).toThrow();
    expect(() => normalizeArchiveMemoryRelPath("../secret.md")).toThrow();
    expect(() => normalizeArchiveMemoryRelPath("memory/../../etc/passwd")).toThrow();
    expect(normalizeArchiveMemoryRelPath("runbook")).toBe("memory/runbook.md");
    expect(normalizeArchiveMemoryRelPath("memory/2026-12-15.md")).toBe("memory/2026-12-15.md");
  });

  it("validates avatar magic bytes and size cap while persisting valid PNG avatars", () => {
    store.ensureBotDir("ops-bot");

    // 1x1 valid PNG magic header + payload
    const validPng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52,
    ]);
    const validUri = `data:image/png;base64,${validPng.toString("base64")}`;
    const saved = store.saveAvatarDataUri("ops-bot", validUri);
    expect(saved).toBe(validUri);
    expect(store.readAvatarDataUri("ops-bot")).toBe(validUri);

    // Spoofed text bytes disguised as image/png must fail WITHOUT wiping the existing valid avatar
    const fakeUri = `data:image/png;base64,${Buffer.from("not-a-real-png").toString("base64")}`;
    expect(() => store.saveAvatarDataUri("ops-bot", fakeUri)).toThrow(/magic|valid/i);
    expect(store.readAvatarDataUri("ops-bot")).toBe(validUri);

    // Clearing avatar removes disk file
    expect(store.saveAvatarDataUri("ops-bot", null)).toBeNull();
    expect(store.readAvatarDataUri("ops-bot")).toBeNull();
  });

  it("indexes SOUL/MEMORY/archive files in SQLite FTS5 and executes bot memory tools", async () => {
    store.ensureBotDir("conductor-1", "# Soul", "Always run pack:check before release.");
    store.writeArchiveMemory(
      "conductor-1",
      "memory/deploy-runbook.md",
      "Rollback checklist: verify healthz endpoint and drain workers.",
    );

    const hits = memoryStore.searchMemory("conductor-1", "healthz", 10);
    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(hits[0]?.relPath).toBe("memory/deploy-runbook.md");
    expect(hits[0]?.snippet.toLowerCase()).toContain("healthz");

    expect(
      memoryStore.createBotMemoryTools("conductor-1", {
        ...DEFAULT_BOT_MEMORY_POLICY,
        mode: "mcp",
      }),
    ).toEqual([]);

    const tools = memoryStore.createBotMemoryTools("conductor-1", DEFAULT_BOT_MEMORY_POLICY);
    expect(tools.map((tool) => tool.name)).toEqual([
      "bot_memory_read",
      "bot_memory_write",
      "bot_memory_search",
    ]);

    const mockContext = {
      agent: {
        id: "ag_1",
        workspaceId: null,
        parentAgentId: null,
        provider: "claude",
        cwd: store.resolveBotDir("conductor-1"),
        title: "Conductor",
        background: false,
        metadata: {},
      },
      paseo: {} as PluginHookContext["paseo"],
      signal: new AbortController().signal,
    };

    const [readTool, writeTool, searchTool] = tools;
    const writeRes = await writeTool!.execute(
      {
        target: "archive",
        relPath: "incident-42",
        mode: "replace",
        content: "Redis connection pool exhausted during batch import.",
      },
      mockContext,
    );
    expect(writeRes.isError).toBeUndefined();

    const readRes = await readTool!.execute({ relPath: "memory/incident-42.md" }, mockContext);
    expect(readRes.text).toContain("Redis connection pool exhausted");

    const searchRes = await searchTool!.execute({ query: "Redis", limit: 5 }, mockContext);
    expect(searchRes.text).toContain("memory/incident-42.md");
  });

  it("migrates legacy bot_threads schema, supports thread rename/soft-archive/restore, evolution proposals, and preference dedup", () => {
    // 1. Legacy SQLite DB without archived_at/archived_reason or bot_evolution_proposals migrates non-destructively
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-legacy-bots-"));
    try {
      const legacyStore = new BotStore({ dataDir: legacyDir });
      const legacyDb = new DatabaseSync(path.join(legacyStore.botsRootDir, "bots.sqlite"));
      legacyDb.exec(`
        CREATE TABLE bot_threads (
          thread_id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          title TEXT NOT NULL,
          is_primary INTEGER NOT NULL DEFAULT 0,
          created_by_member_id TEXT,
          created_at TEXT NOT NULL,
          last_activity_at TEXT NOT NULL
        );
      `);
      legacyDb
        .prepare(
          `INSERT INTO bot_threads (
             thread_id, bot_id, agent_id, title, is_primary, created_by_member_id, created_at, last_activity_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "thr_legacy",
          "bot-legacy",
          "ag_legacy",
          "Legacy Thread",
          1,
          "jerry",
          "2026-12-01T00:00:00.000Z",
          "2026-12-01T00:00:00.000Z",
        );
      legacyDb.close();

      const migrated = new BotMemoryStore(legacyStore);
      const loaded = migrated.getThread("thr_legacy");
      expect(loaded?.title).toBe("Legacy Thread");
      expect(loaded?.archivedAt).toBeNull();
      expect(loaded?.lastTurnStopKind).toBeNull();
      expect(loaded?.lastTurnCompletedAt).toBeNull();
      expect(loaded?.lastTurnAsksUser).toBe(false);
      expect(migrated.listEvolutionProposals("bot-legacy")).toEqual([]);

      migrated.recordThreadTurnCompletion("thr_legacy", {
        stopKind: "asks_user",
        asksUser: true,
        completedAt: "2026-12-15T10:00:00.000Z",
      });
      const afterComplete = migrated.getThread("thr_legacy");
      expect(afterComplete?.lastTurnStopKind).toBe("asks_user");
      expect(afterComplete?.lastTurnCompletedAt).toBe("2026-12-15T10:00:00.000Z");
      expect(afterComplete?.lastTurnAsksUser).toBe(true);

      migrated.markThreadRead("bot-legacy", "Jerry", "thr_legacy", "2026-12-15T10:01:00.000Z");
      expect(migrated.getThreadReadMap("bot-legacy", "jerry").get("thr_legacy")).toBe(
        "2026-12-15T10:01:00.000Z",
      );
      expect(migrated.getThreadReadMap("bot-legacy", "alice").has("thr_legacy")).toBe(false);

      migrated.clearThreadTurnStop("thr_legacy", "2026-12-15T10:02:00.000Z");
      const afterClear = migrated.getThread("thr_legacy");
      expect(afterClear?.lastTurnStopKind).toBeNull();
      expect(afterClear?.lastTurnAsksUser).toBe(false);
      expect(afterClear?.lastTurnCompletedAt).toBe("2026-12-15T10:00:00.000Z");

      migrated.deleteBotData("bot-legacy");
      expect(migrated.getThread("thr_legacy")).toBeNull();
      expect(migrated.getThreadReadMap("bot-legacy", "jerry").size).toBe(0);
      migrated.close();
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }

    // 2. Rename, soft-archive, restore, and external paseo_archived marking
    store.ensureBotDir("bot-a", "# Soul", "- Existing preference: always run pnpm typecheck.");
    memoryStore.upsertThread({
      threadId: "thr_1",
      botId: "bot-a",
      agentId: "ag_1",
      title: "Topic 1",
      isPrimary: true,
      createdByMemberId: "jerry",
      createdAt: "2026-12-15T00:00:00.000Z",
      lastActivityAt: "2026-12-15T00:00:00.000Z",
    });
    memoryStore.upsertThread({
      threadId: "thr_2",
      botId: "bot-a",
      agentId: "ag_2",
      title: "Topic 2",
      isPrimary: false,
      createdByMemberId: "jerry",
      createdAt: "2026-12-15T01:00:00.000Z",
      lastActivityAt: "2026-12-15T01:00:00.000Z",
    });

    const renamed = memoryStore.renameThread("thr_1", "Release Readiness");
    expect(renamed?.title).toBe("Release Readiness");

    memoryStore.setThreadArchived("thr_1", true, "user", "2026-12-15T02:00:00.000Z");
    expect(memoryStore.listThreads("bot-a").map((t) => t.threadId)).toEqual(["thr_2"]);
    expect(memoryStore.listArchivedThreads("bot-a").map((t) => t.threadId)).toEqual(["thr_1"]);
    expect(memoryStore.listThreads("bot-a", { includeArchived: true })).toHaveLength(2);

    memoryStore.setPrimaryThread("bot-a", "thr_2");
    expect(memoryStore.getThread("thr_2")?.isPrimary).toBe(true);

    memoryStore.setThreadArchived("thr_1", false, "user", "2026-12-15T03:00:00.000Z");
    expect(memoryStore.listArchivedThreads("bot-a")).toEqual([]);
    expect(memoryStore.listThreads("bot-a")).toHaveLength(2);

    const extArchived = memoryStore.markThreadArchivedByAgentId("ag_2", "2026-12-15T04:00:00.000Z");
    expect(extArchived?.archivedReason).toBe("paseo_archived");
    // Second call keeps existing archive timestamp/reason intact
    expect(
      memoryStore.markThreadArchivedByAgentId("ag_2", "2026-12-15T05:00:00.000Z")?.archivedAt,
    ).toBe("2026-12-15T04:00:00.000Z");

    // Soft-archived ("user") thread upgrades to non-restorable "paseo_archived" when Paseo archives the agent
    memoryStore.setThreadArchived("thr_1", true, "user", "2026-12-15T04:30:00.000Z");
    const upgraded = memoryStore.markThreadArchivedByAgentId("ag_1", "2026-12-15T04:45:00.000Z");
    expect(upgraded?.archivedReason).toBe("paseo_archived");
    expect(upgraded?.archivedAt).toBe("2026-12-15T04:30:00.000Z");
    memoryStore.setThreadArchived("thr_1", false, "user", "2026-12-15T04:50:00.000Z");

    // 3. Evolution proposals CRUD + deleteBotData cleanup
    const proposal = memoryStore.createEvolutionProposal({
      proposalId: "evo_1",
      botId: "bot-a",
      target: "soul",
      skillId: null,
      title: "Tighten release gate",
      rationale: "Avoid unverified tags",
      proposedMarkdown: "# Updated Soul\n- Always verify pack:check first.",
      createdAt: "2026-12-15T05:00:00.000Z",
    });
    expect(proposal.status).toBe("pending");
    expect(memoryStore.countPendingEvolutionProposals("bot-a")).toBe(1);

    const accepted = memoryStore.resolveEvolutionProposal({
      proposalId: "evo_1",
      status: "accepted",
      decidedByMemberId: "jerry",
      decisionNote: "LGTM",
      decidedAt: "2026-12-15T06:00:00.000Z",
    });
    expect(accepted?.status).toBe("accepted");
    expect(memoryStore.countPendingEvolutionProposals("bot-a")).toBe(0);

    // 4. appendLearnedPreferenceIfNovel deduplicates core & monthly learned memory
    const firstLearn = memoryStore.appendLearnedPreferenceIfNovel(
      "bot-a",
      "Prefer strict vitest bail checks",
      "2026-12-15",
    );
    expect(firstLearn.appended).toBe(true);
    expect(firstLearn.relPath).toBe("memory/learned-2026-12.md");

    const dupLearn = memoryStore.appendLearnedPreferenceIfNovel(
      "bot-a",
      "Prefer strict vitest bail checks",
      "2026-12-15",
    );
    expect(dupLearn.appended).toBe(false);

    const dupCore = memoryStore.appendLearnedPreferenceIfNovel(
      "bot-a",
      "always run pnpm typecheck",
      "2026-12-15",
    );
    expect(dupCore.appended).toBe(false);
    expect(memoryStore.appendLearnedPreferenceIfNovel("bot-a", "   ", "2026-12-15").appended).toBe(
      false,
    );

    memoryStore.deleteBotData("bot-a");
    expect(memoryStore.listThreads("bot-a", { includeArchived: true })).toEqual([]);
    expect(memoryStore.listEvolutionProposals("bot-a")).toEqual([]);
  });

  it("migrates legacy bot_threads tables, backfills kind/title_source/delegation_settled_at, and handles pin, batch archive, and auto_stale revival", () => {
    const m2Dir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-bot-m2-legacy-"));
    try {
      const m2Store = new BotStore({ dataDir: m2Dir });
      fs.mkdirSync(m2Store.botsRootDir, { recursive: true });
      const rawDb = new DatabaseSync(path.join(m2Store.botsRootDir, "bots.sqlite"));
      rawDb.exec(`
        CREATE TABLE bot_threads (
          thread_id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          title TEXT NOT NULL,
          is_primary INTEGER NOT NULL DEFAULT 0,
          created_by_member_id TEXT,
          created_at TEXT NOT NULL,
          last_activity_at TEXT NOT NULL,
          archived_at TEXT,
          archived_reason TEXT,
          last_turn_stop_kind TEXT,
          last_turn_completed_at TEXT,
          last_turn_asks_user INTEGER NOT NULL DEFAULT 0
        );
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
          intent TEXT NOT NULL DEFAULT 'task',
          mode TEXT NOT NULL,
          status TEXT NOT NULL,
          verdict TEXT,
          result_summary TEXT,
          callback_delivered INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        );
        INSERT INTO bot_threads VALUES
          ('thr_human_old', 'bot-m2', 'ag_h1', 'Main Conversation', 1, 'jerry', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', NULL, NULL, NULL, NULL, 0),
          ('thr_del_settled', 'bot-m2', 'ag_d1', 'Legacy Worker', 0, 'jerry', '2026-12-01T01:00:00.000Z', '2026-12-01T01:05:00.000Z', NULL, NULL, NULL, NULL, 0),
          ('thr_del_running', 'bot-m2', 'ag_d2', 'Delegate · Live Task', 0, 'jerry', '2026-12-01T02:00:00.000Z', '2026-12-01T02:05:00.000Z', NULL, NULL, NULL, NULL, 0),
          ('thr_title_del', 'bot-m2', 'ag_d3', 'Delegate · Prefix Only', 0, 'jerry', '2026-12-01T03:00:00.000Z', '2026-12-01T03:05:00.000Z', NULL, NULL, NULL, NULL, 0),
          ('thr_linked_del', 'bot-m2', 'ag_d4', 'Custom Linked Thread', 0, 'jerry', '2026-12-01T04:00:00.000Z', '2026-12-01T04:05:00.000Z', NULL, NULL, NULL, NULL, 0),
          ('thr_sched_old', 'bot-m2', 'ag_s1', 'Auto · Nightly Audit', 0, 'jerry', '2026-12-01T05:00:00.000Z', '2026-12-01T05:05:00.000Z', NULL, NULL, NULL, NULL, 0);
        INSERT INTO bot_delegations VALUES
          ('del_1', 'ag_c1', NULL, 'Caller', 'bot-m2', 'Ops', 'thr_del_settled', 'ag_d1', 'jerry', 'Fix build', 'task', 'async', 'completed', NULL, 'Done', 1, '2026-12-01T01:00:00.000Z', '2026-12-01T01:05:00.000Z', '2026-12-01T01:05:00.000Z'),
          ('del_2', 'ag_c2', NULL, 'Caller', 'bot-m2', 'Ops', 'thr_del_running', 'ag_d2', 'jerry', 'Still running', 'task', 'async', 'running', NULL, NULL, 0, '2026-12-01T02:00:00.000Z', '2026-12-01T02:01:00.000Z', NULL),
          ('del_3', 'ag_c3', NULL, 'Caller', 'bot-m2', 'Ops', 'thr_linked_del', 'ag_d4', 'jerry', 'Cancelled', 'task', 'async', 'canceled', NULL, NULL, 1, '2026-12-01T04:00:00.000Z', '2026-12-01T04:05:00.000Z', '2026-12-01T04:05:00.000Z');
      `);
      rawDb.close();

      const m2Mem = new BotMemoryStore(m2Store);
      const human = m2Mem.getThread("thr_human_old");
      expect(human?.kind).toBe("human");
      expect(human?.titleSource).toBe("user");
      expect(human?.delegationSettledAt).toBeNull();

      const delSettled = m2Mem.getThread("thr_del_settled");
      expect(delSettled?.kind).toBe("delegation");
      expect(delSettled?.titleSource).toBe("user");
      expect(delSettled?.delegationSettledAt).toBe("2026-12-01T01:05:00.000Z");

      const delRunning = m2Mem.getThread("thr_del_running");
      expect(delRunning?.kind).toBe("delegation");
      expect(delRunning?.delegationSettledAt).toBeNull();

      expect(m2Mem.getThread("thr_title_del")?.kind).toBe("delegation");
      expect(m2Mem.getThread("thr_linked_del")?.kind).toBe("delegation");
      expect(m2Mem.getThread("thr_linked_del")?.delegationSettledAt).toBe(
        "2026-12-01T04:05:00.000Z",
      );
      expect(m2Mem.getThread("thr_sched_old")?.kind).toBe("schedule");

      expect(m2Mem.listThreads("bot-m2", { kind: "delegation" })).toHaveLength(4);
      expect(m2Mem.listThreads("bot-m2", { kind: "schedule" })).toHaveLength(1);
      expect(m2Mem.listThreads("bot-m2", { kind: "human" })).toHaveLength(1);

      // Re-opening store is idempotent
      m2Mem.close();
      const reopened = new BotMemoryStore(m2Store);
      expect(reopened.getThread("thr_del_settled")?.delegationSettledAt).toBe(
        "2026-12-01T01:05:00.000Z",
      );

      // Pinning & unpinning
      const pinned = reopened.setThreadPinned("thr_title_del", true, "2026-12-16T01:00:00.000Z");
      expect(pinned?.pinnedAt).toBe("2026-12-16T01:00:00.000Z");
      expect(reopened.setThreadPinned("thr_title_del", false)?.pinnedAt).toBeNull();

      // Batch archive protects isPrimary and reports partial failures
      const batchRes = reopened.archiveThreadsBatch({
        botId: "bot-m2",
        threadIds: ["thr_human_old", "thr_del_settled", "thr_missing"],
        reason: "auto_stale",
        timestamp: "2026-12-16T02:00:00.000Z",
      });
      expect(batchRes.archivedThreadIds).toEqual(["thr_del_settled"]);
      expect(batchRes.failed).toHaveLength(2);
      expect(reopened.getThread("thr_del_settled")?.archivedReason).toBe("auto_stale");
      expect(reopened.getThread("thr_human_old")?.archivedAt).toBeNull();

      // reviveAutoStaleThread revives auto_stale only (not user archive)
      const revived = reopened.reviveAutoStaleThread("thr_del_settled", {
        title: "Delegate · Revived Worker",
        sourceAgentRef: "m4:ag_c1",
        timestamp: "2026-12-16T03:00:00.000Z",
      });
      expect(revived?.archivedAt).toBeNull();
      expect(revived?.archivedReason).toBeNull();
      expect(revived?.delegationSettledAt).toBeNull();
      expect(revived?.title).toBe("Delegate · Revived Worker");
      expect(revived?.sourceAgentRef).toBe("m4:ag_c1");

      reopened.setThreadArchived("thr_title_del", true, "user", "2026-12-16T03:30:00.000Z");
      expect(reopened.reviveAutoStaleThread("thr_title_del")).toBeNull();

      // BotThreadSummarySchema preserves null/undefined and falls back unknown future archivedReason
      expect(
        BotThreadSummarySchema.parse({ ...human!, archivedReason: "auto_stale" }).archivedReason,
      ).toBe("auto_stale");
      expect(
        BotThreadSummarySchema.parse({ ...human!, archivedReason: null }).archivedReason,
      ).toBeNull();
      const withoutReason = { ...human! };
      delete withoutReason.archivedReason;
      expect(BotThreadSummarySchema.parse(withoutReason).archivedReason).toBeUndefined();
      expect(
        BotThreadSummarySchema.parse({ ...human!, archivedReason: "future_reason" }).archivedReason,
      ).toBe("user");

      reopened.close();

      // Verify PRAGMA user_version = 16 (Phase 1 primary thread unique constraint + Phase 2 task schema + PR #41 schedule settlement columns + PR #43 reconcile cols + PR #44 human auto-archive index + v10 delegation callback retry columns + v11 trigger cooldown_key column + v12 bot_emitted_pr_events table + v13 outbound ledger caller cols & indexes + v16 discrete delegation state & observability columns)
      const checkVerDb = new DatabaseSync(path.join(m2Store.botsRootDir, "bots.sqlite"));
      expect(
        (checkVerDb.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version,
      ).toBe(17);
      const triggerRunCols = (
        checkVerDb.prepare(`PRAGMA table_info(bot_trigger_runs)`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(triggerRunCols).toEqual(
        expect.arrayContaining([
          "thread_id",
          "thread_title",
          "agent_id",
          "delivery",
          "fallback_reason",
          "settlement_status",
          "settled_at",
          "notified_at",
        ]),
      );
      expect(
        checkVerDb
          .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='bot_schedule_runs'`)
          .get(),
      ).toBeUndefined();
      const delegationCols = (
        checkVerDb.prepare(`PRAGMA table_info(bot_delegations)`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(delegationCols).toEqual(
        expect.arrayContaining(["caller_bot_id", "depth", "delegation_chain"]),
      );
      const evoCols = (
        checkVerDb.prepare(`PRAGMA table_info(bot_evolution_proposals)`).all() as Array<{
          name: string;
        }>
      ).map((c) => c.name);
      expect(evoCols).toContain("target_path");
      const memDocCols = (
        checkVerDb.prepare(`PRAGMA table_info(bot_memory_docs)`).all() as Array<{
          name: string;
        }>
      ).map((c) => c.name);
      expect(memDocCols).toEqual(expect.arrayContaining(["scope", "owner_member_id"]));
      checkVerDb.close();
    } finally {
      fs.rmSync(m2Dir, { recursive: true, force: true });
    }

    const crashDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-bot-m3-crash-recovery-"));
    try {
      const crashStore = new BotStore({ dataDir: crashDir });
      fs.mkdirSync(crashStore.botsRootDir, { recursive: true });
      const rawCrashDb = new DatabaseSync(path.join(crashStore.botsRootDir, "bots.sqlite"));
      rawCrashDb.exec(`
        CREATE TABLE bot_threads (
          thread_id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          title TEXT NOT NULL,
          is_primary INTEGER NOT NULL DEFAULT 0,
          created_by_member_id TEXT,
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
          intent TEXT NOT NULL DEFAULT 'task',
          mode TEXT NOT NULL,
          status TEXT NOT NULL,
          verdict TEXT,
          result_summary TEXT,
          callback_delivered INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        );
        INSERT INTO bot_threads (thread_id, bot_id, agent_id, title, is_primary, created_by_member_id, created_at, last_activity_at, kind)
        VALUES
          ('thr_human_keep', 'bot-c', 'ag_h', 'Human Chat', 1, 'jerry', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', 'human'),
          ('thr_del_crash', 'bot-c', 'ag_d', 'Legacy Crash Del', 0, 'jerry', '2026-12-01T01:00:00.000Z', '2026-12-01T01:05:00.000Z', 'human'),
          ('thr_other_crash', 'bot-c', 'ag_s', 'Auto · Crash Job', 0, 'jerry', '2026-12-01T02:00:00.000Z', '2026-12-01T02:05:00.000Z', 'human');
        INSERT INTO bot_delegations VALUES
          ('del_crash_1', 'ag_c1', NULL, 'Caller', 'bot-c', 'Ops', 'thr_del_crash', 'ag_d', 'jerry', 'Recover', 'task', 'async', 'completed', NULL, 'Done', 1, '2026-12-01T01:00:00.000Z', '2026-12-01T01:05:00.000Z', '2026-12-01T01:05:00.000Z');
      `);
      expect(
        (rawCrashDb.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version,
      ).toBe(0);
      rawCrashDb.close();

      const recoveredMem = new BotMemoryStore(crashStore);
      expect(recoveredMem.getThread("thr_human_keep")?.kind).toBe("human");
      expect(recoveredMem.getThread("thr_del_crash")?.kind).toBe("delegation");
      expect(recoveredMem.getThread("thr_del_crash")?.delegationSettledAt).toBe(
        "2026-12-01T01:05:00.000Z",
      );
      expect(recoveredMem.getThread("thr_other_crash")?.kind).toBe("schedule");
      recoveredMem.close();

      const afterDb = new DatabaseSync(path.join(crashStore.botsRootDir, "bots.sqlite"));
      expect(
        (afterDb.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version,
      ).toBe(17);
      afterDb.close();
    } finally {
      fs.rmSync(crashDir, { recursive: true, force: true });
    }
  });

  it("migrates v4 dirty primary rows to v5 unique invariant, atomically switches primary, and falls back to latest human on archive/delete", () => {
    const migDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-v5-mig-"));
    try {
      const migStore = new BotStore({ dataDir: migDir });
      fs.mkdirSync(migStore.botsRootDir, { recursive: true });
      const rawDb = new DatabaseSync(path.join(migStore.botsRootDir, "bots.sqlite"));
      rawDb.exec(`
        CREATE TABLE bot_threads (
          thread_id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          title TEXT NOT NULL,
          is_primary INTEGER NOT NULL DEFAULT 0,
          created_by_member_id TEXT,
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
        CREATE TABLE bot_memory_docs (
          bot_id TEXT NOT NULL,
          rel_path TEXT NOT NULL,
          content TEXT NOT NULL,
          bytes INTEGER NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (bot_id, rel_path)
        );
        PRAGMA user_version = 4;
        INSERT INTO bot_threads (
          thread_id, bot_id, agent_id, title, is_primary, created_by_member_id,
          created_at, last_activity_at, archived_at, archived_reason, kind, pinned_at
        ) VALUES
          ('thr_old_pri', 'bot-v5', 'ag_1', 'Old Primary', 1, 'jerry', '2026-12-10T00:00:00.000Z', '2026-12-10T01:00:00.000Z', NULL, NULL, 'human', '2026-12-10T01:00:00.000Z'),
          ('thr_new_pri', 'bot-v5', 'ag_2', 'New Primary', 1, 'jerry', '2026-12-11T00:00:00.000Z', '2026-12-11T05:00:00.000Z', NULL, NULL, 'human', NULL),
          ('thr_del_pri', 'bot-v5', 'ag_3', 'Delegate Pri', 1, 'jerry', '2026-12-12T00:00:00.000Z', '2026-12-12T05:00:00.000Z', NULL, NULL, 'delegation', NULL),
          ('thr_arch_pri', 'bot-v5', 'ag_4', 'Archived Pri', 1, 'jerry', '2026-12-09T00:00:00.000Z', '2026-12-09T01:00:00.000Z', '2026-12-09T02:00:00.000Z', 'user', 'human', NULL);
      `);
      rawDb.close();

      const mem = new BotMemoryStore(migStore);
      const activeAfterMig = mem.listThreads("bot-v5");
      expect(activeAfterMig.filter((t) => t.isPrimary).map((t) => t.threadId)).toEqual([
        "thr_new_pri",
      ]);
      expect(mem.getThread("thr_arch_pri")?.isPrimary).toBe(false);
      expect(mem.getThread("thr_old_pri")?.isPrimary).toBe(false);
      expect(mem.getThread("thr_del_pri")?.isPrimary).toBe(false);

      // Partial unique index prevents inserting a second active primary directly
      const verifyDb = new DatabaseSync(path.join(migStore.botsRootDir, "bots.sqlite"));
      expect(
        (verifyDb.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version,
      ).toBe(17);
      expect(() =>
        verifyDb
          .prepare(
            `INSERT INTO bot_threads (thread_id, bot_id, agent_id, title, is_primary, created_at, last_activity_at)
             VALUES ('thr_dup', 'bot-v5', 'ag_dup', 'Dup', 1, '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00.000Z')`,
          )
          .run(),
      ).toThrow(/UNIQUE/i);
      verifyDb.close();

      // Atomic setPrimaryThread switches across all kinds, clearPrimaryThread allows 0 primary, and invalid targets still reject
      const switchRes = mem.setPrimaryThread("bot-v5", "thr_old_pri");
      expect(switchRes.previousPrimaryThreadId).toBe("thr_new_pri");
      expect(switchRes.thread.isPrimary).toBe(true);
      expect(mem.getThread("thr_new_pri")?.isPrimary).toBe(false);
      expect(() => mem.setPrimaryThread("bot-v5", "thr_arch_pri")).toThrow(/archived/i);
      expect(() => mem.setPrimaryThread("bot-other", "thr_new_pri")).toThrow(/not found/i);
      // Delegation thread can be set as primary and cleared back to 0 primary
      const delSwitch = mem.setPrimaryThread("bot-v5", "thr_del_pri");
      expect(delSwitch.thread.isPrimary).toBe(true);
      expect(mem.getThread("thr_old_pri")?.isPrimary).toBe(false);
      const delCleared = mem.clearPrimaryThread("bot-v5", "thr_del_pri");
      expect(delCleared.previousPrimaryThreadId).toBe("thr_del_pri");
      expect(delCleared.thread.isPrimary).toBe(false);
      expect(mem.listThreads("bot-v5").filter((t) => t.isPrimary)).toEqual([]);
      // Restore thr_old_pri as primary for archive/delete assertions
      mem.setPrimaryThread("bot-v5", "thr_old_pri");
      expect(
        mem
          .listThreads("bot-v5")
          .filter((t) => t.isPrimary)
          .map((t) => t.threadId),
      ).toEqual(["thr_old_pri"]);

      // Add a newer non-pinned human thread and a newer schedule thread; archive/delete primary does NOT force fallback
      mem.upsertThread({
        threadId: "thr_pinned_older",
        botId: "bot-v5",
        agentId: "ag_pin",
        title: "Pinned Older",
        isPrimary: false,
        kind: "human",
        pinnedAt: "2026-12-15T00:00:00.000Z",
        createdByMemberId: "jerry",
        createdAt: "2026-12-10T02:00:00.000Z",
        lastActivityAt: "2026-12-10T03:00:00.000Z",
      });
      mem.upsertThread({
        threadId: "thr_sched_newest",
        botId: "bot-v5",
        agentId: "ag_sched",
        title: "Auto · Patrol",
        isPrimary: false,
        kind: "schedule",
        createdByMemberId: "jerry",
        createdAt: "2026-12-16T00:00:00.000Z",
        lastActivityAt: "2026-12-16T05:00:00.000Z",
      });

      const archRes = mem.archiveThreadWithPrimaryFallback({
        botId: "bot-v5",
        threadId: "thr_old_pri",
        reason: "user",
      });
      expect(archRes.wasPrimary).toBe(true);
      expect(archRes.thread?.isPrimary).toBe(false);
      expect(archRes.nextPrimary).toBeNull();
      expect(mem.getThread("thr_new_pri")?.isPrimary).toBe(false);

      // Schedule thread can be set primary, then deleted -> leaves 0 primary without promoting human threads
      mem.setPrimaryThread("bot-v5", "thr_sched_newest");
      const delSched = mem.deleteThreadWithPrimaryFallback("bot-v5", "thr_sched_newest");
      expect(delSched.deleted).toBe(true);
      expect(delSched.wasPrimary).toBe(true);
      expect(delSched.nextPrimary).toBeNull();
      expect(mem.listThreads("bot-v5").some((t) => t.isPrimary)).toBe(false);

      // Delete non-primary human threads keeps 0 primary
      const del1 = mem.deleteThreadWithPrimaryFallback("bot-v5", "thr_new_pri");
      expect(del1.deleted).toBe(true);
      expect(del1.wasPrimary).toBe(false);
      expect(del1.nextPrimary).toBeNull();
      const del2 = mem.deleteThreadWithPrimaryFallback("bot-v5", "thr_pinned_older");
      expect(del2.deleted).toBe(true);
      expect(del2.wasPrimary).toBe(false);
      expect(del2.nextPrimary).toBeNull();
      expect(mem.listThreads("bot-v5").some((t) => t.isPrimary)).toBe(false);

      // Item #8: upsertThread with isPrimary=true targeting an already-archived threadId keeps active Primary intact
      mem.upsertThread({
        threadId: "thr_active_keep",
        botId: "bot-v5",
        agentId: "ag_active_keep",
        title: "Active Keep",
        isPrimary: true,
        kind: "human",
        createdByMemberId: "jerry",
        createdAt: "2026-12-17T00:00:00.000Z",
        lastActivityAt: "2026-12-17T01:00:00.000Z",
      });
      mem.upsertThread({
        threadId: "thr_archived_target",
        botId: "bot-v5",
        agentId: "ag_arch_target",
        title: "Archived Target",
        isPrimary: false,
        kind: "human",
        createdByMemberId: "jerry",
        createdAt: "2026-12-17T00:05:00.000Z",
        lastActivityAt: "2026-12-17T00:10:00.000Z",
        archivedAt: "2026-12-17T00:15:00.000Z",
        archivedReason: "user",
      });
      // Caller attempts stale upsert with isPrimary=true and no archivedAt field
      mem.upsertThread({
        threadId: "thr_archived_target",
        botId: "bot-v5",
        agentId: "ag_arch_target",
        title: "Archived Target Stale Write",
        isPrimary: true,
        kind: "human",
        createdByMemberId: "jerry",
        createdAt: "2026-12-17T00:05:00.000Z",
        lastActivityAt: "2026-12-17T00:20:00.000Z",
      });
      expect(mem.getThread("thr_active_keep")?.isPrimary).toBe(true);
      expect(mem.getThread("thr_archived_target")?.isPrimary).toBe(false);
      expect(mem.getThread("thr_archived_target")?.archivedAt).toBe("2026-12-17T00:15:00.000Z");

      // Item #3: markThreadArchivedByAgentIdWithFallback with paseo_archived + forceFallback=true repairs drifted primary
      mem.upsertThread({
        threadId: "thr_paseo_done",
        botId: "bot-v5",
        agentId: "ag_paseo_done",
        title: "Paseo Archived Before",
        isPrimary: false,
        kind: "human",
        createdByMemberId: "jerry",
        createdAt: "2026-12-17T00:02:00.000Z",
        lastActivityAt: "2026-12-17T00:03:00.000Z",
        archivedAt: "2026-12-17T00:04:00.000Z",
        archivedReason: "paseo_archived",
      });
      const idempFalse = mem.markThreadArchivedByAgentIdWithFallback(
        "ag_paseo_done",
        "2026-12-18T00:00:00.000Z",
        false,
      );
      expect(idempFalse.wasPrimary).toBe(false);
      expect(idempFalse.nextPrimary).toBeNull();

      const idempForcedWithExisting = mem.markThreadArchivedByAgentIdWithFallback(
        "ag_paseo_done",
        "2026-12-18T00:00:00.000Z",
        true,
      );
      expect(idempForcedWithExisting.wasPrimary).toBe(true);
      expect(idempForcedWithExisting.nextPrimary?.threadId).toBe("thr_active_keep");

      // When no active primary exists at all, forceFallback=true leaves 0 primary without promoting human threads
      mem.upsertThread({
        threadId: "thr_orphan_human",
        botId: "bot-v5b",
        agentId: "ag_orphan_human",
        title: "Orphan Human",
        isPrimary: false,
        kind: "human",
        createdByMemberId: "jerry",
        createdAt: "2026-12-17T02:00:00.000Z",
        lastActivityAt: "2026-12-17T03:00:00.000Z",
      });
      mem.upsertThread({
        threadId: "thr_paseo_drifted",
        botId: "bot-v5b",
        agentId: "ag_paseo_drifted",
        title: "Drifted Old Primary",
        isPrimary: false,
        kind: "human",
        createdByMemberId: "jerry",
        createdAt: "2026-12-17T01:00:00.000Z",
        lastActivityAt: "2026-12-17T01:30:00.000Z",
        archivedAt: "2026-12-17T01:45:00.000Z",
        archivedReason: "paseo_archived",
      });
      const idempPromoted = mem.markThreadArchivedByAgentIdWithFallback(
        "ag_paseo_drifted",
        "2026-12-18T00:00:00.000Z",
        true,
      );
      expect(idempPromoted.wasPrimary).toBe(true);
      expect(idempPromoted.nextPrimary).toBeNull();
      expect(mem.getThread("thr_orphan_human")?.isPrimary).toBe(false);

      mem.close();
    } finally {
      fs.rmSync(migDir, { recursive: true, force: true });
    }
  });

  it("migrates v6 task schema to v9 idempotently with reconcile and last_terminal_at columns", () => {
    const migDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-v9-mig-"));
    try {
      const migStore = new BotStore({ dataDir: migDir });
      fs.mkdirSync(migStore.botsRootDir, { recursive: true });
      const rawDb = new DatabaseSync(path.join(migStore.botsRootDir, "bots.sqlite"));
      rawDb.exec(`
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
          blocked_reason TEXT,
          openspec_ref TEXT,
          acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
          auto_created INTEGER NOT NULL DEFAULT 0,
          auto_create_source TEXT,
          started_at TEXT,
          completed_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE bot_task_links (
          link_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          target_id TEXT NOT NULL,
          host_id TEXT,
          workspace_id TEXT,
          target_bot_id TEXT,
          relation TEXT NOT NULL DEFAULT 'executes',
          label TEXT,
          created_at TEXT NOT NULL,
          UNIQUE(task_id, kind, target_id)
        );
        INSERT INTO bot_tasks (
          task_id, root_task_id, title, owner_bot_id, status, created_at, updated_at
        ) VALUES (
          'tsk_legacy_v6', 'tsk_legacy_v6', 'Legacy V6 Task', 'bot-v6', 'in_progress',
          '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z'
        );
        INSERT INTO bot_task_links (
          link_id, task_id, kind, target_id, relation, created_at
        ) VALUES (
          'lnk_legacy_v6', 'tsk_legacy_v6', 'agent', 'ag_legacy_v6', 'executes',
          '2026-12-10T00:00:00.000Z'
        );
        PRAGMA user_version = 6;
      `);
      rawDb.close();

      // First migration pass
      const mem1 = new BotMemoryStore(migStore);
      const task1 = mem1.getTask("tsk_legacy_v6");
      expect(task1?.title).toBe("Legacy V6 Task");
      expect(task1?.lastReconcileFingerprint).toBeNull();
      expect(task1?.lastReconcileNudgedAt).toBeNull();
      const links1 = mem1.listTaskLinks("tsk_legacy_v6");
      expect(links1).toHaveLength(1);
      expect(links1[0]?.lastTerminalAt).toBeUndefined();
      expect(
        mem1.deliveryGate.claimTaskReconcileNudge(
          "tsk_legacy_v6",
          "fp_abc",
          "2026-12-11T00:00:00.000Z",
        ),
      ).toBe(true);
      expect(
        mem1.deliveryGate.claimTaskReconcileNudge(
          "tsk_legacy_v6",
          "fp_abc",
          "2026-12-11T00:01:00.000Z",
        ),
      ).toBe(false);
      expect(
        mem1.markTaskLinksTerminalAt("agent", "ag_legacy_v6", "2026-12-10T05:00:00.000Z"),
      ).toBe(1);
      mem1.close();

      // Second open is idempotent and preserves existing rows + claimed fingerprint
      const mem2 = new BotMemoryStore(migStore);
      expect(mem2.getTask("tsk_legacy_v6")?.lastReconcileFingerprint).toBe("fp_abc");
      expect(mem2.listTaskLinks("tsk_legacy_v6")[0]?.lastTerminalAt).toBe(
        "2026-12-10T05:00:00.000Z",
      );
      mem2.close();

      const verifyDb = new DatabaseSync(path.join(migStore.botsRootDir, "bots.sqlite"));
      expect(
        (verifyDb.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version,
      ).toBe(17);
      const taskCols = (
        verifyDb.prepare(`PRAGMA table_info(bot_tasks)`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      const linkCols = (
        verifyDb.prepare(`PRAGMA table_info(bot_task_links)`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(taskCols).toEqual(
        expect.arrayContaining(["last_reconcile_fingerprint", "last_reconcile_nudged_at"]),
      );
      expect(linkCols).toContain("last_terminal_at");
      verifyDb.close();
    } finally {
      fs.rmSync(migDir, { recursive: true, force: true });
    }
  });

  it("upgrades PR #41 v7 DB (with schedule settlement columns, without reconcile cols) seamlessly to v9", () => {
    const migDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-pr41-v7-to-v9-"));
    try {
      const migStore = new BotStore({ dataDir: migDir });
      fs.mkdirSync(migStore.botsRootDir, { recursive: true });
      const dbPath = path.join(migStore.botsRootDir, "bots.sqlite");
      const rawDb = new DatabaseSync(dbPath);
      rawDb.exec(`
        CREATE TABLE bot_trigger_runs (
          run_id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          source TEXT NOT NULL,
          trigger_id TEXT,
          status TEXT NOT NULL,
          summary TEXT NOT NULL,
          task_id TEXT,
          thread_id TEXT,
          thread_title TEXT,
          agent_id TEXT,
          delivery TEXT,
          fallback_reason TEXT,
          settlement_status TEXT,
          settled_at TEXT,
          notified_at TEXT,
          created_at TEXT NOT NULL
        );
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
          blocked_reason TEXT,
          openspec_ref TEXT,
          acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
          auto_created INTEGER NOT NULL DEFAULT 0,
          auto_create_source TEXT,
          started_at TEXT,
          completed_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE bot_task_links (
          link_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          target_id TEXT NOT NULL,
          host_id TEXT,
          workspace_id TEXT,
          target_bot_id TEXT,
          relation TEXT NOT NULL DEFAULT 'executes',
          label TEXT,
          created_at TEXT NOT NULL,
          UNIQUE(task_id, kind, target_id)
        );
        INSERT INTO bot_trigger_runs (
          run_id, bot_id, source, trigger_id, status, summary, task_id,
          thread_id, thread_title, agent_id, delivery, fallback_reason,
          settlement_status, settled_at, notified_at, created_at
        ) VALUES (
          'run_pr41_v7', 'bot-v7', 'schedule', 'daily', 'completed',
          'PR41 scheduled run', 'tsk_pr41_v7',
          'thr_pr41', 'Daily Check', 'ag_pr41', 'primary_fallback', 'Timed out',
          'completed', '2026-12-19T08:05:00.000Z', '2026-12-19T08:05:01.000Z', '2026-12-19T08:00:00.000Z'
        );
        INSERT INTO bot_tasks (
          task_id, root_task_id, title, owner_bot_id, status, created_at, updated_at
        ) VALUES (
          'tsk_pr41_v7', 'tsk_pr41_v7', 'PR41 Existing Task', 'bot-v7', 'in_progress',
          '2026-12-19T08:00:00.000Z', '2026-12-19T08:00:00.000Z'
        );
        INSERT INTO bot_task_links (
          link_id, task_id, kind, target_id, relation, created_at
        ) VALUES (
          'lnk_pr41_v7', 'tsk_pr41_v7', 'agent', 'ag_pr41_child', 'executes',
          '2026-12-19T08:01:00.000Z'
        );
        PRAGMA user_version = 7;
      `);
      rawDb.close();

      // First open upgrades PR #41 v7 -> v9
      const mem1 = new BotMemoryStore(migStore);
      const runs = mem1.listTriggerRuns("bot-v7", 10);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.runId).toBe("run_pr41_v7");
      expect(runs[0]?.delivery).toBe("primary_fallback");
      expect(runs[0]?.fallbackReason).toBe("Timed out");
      expect(mem1.getTriggerRunTracking("run_pr41_v7")?.settlementStatus).toBe("completed");
      expect(mem1.getTask("tsk_pr41_v7")?.title).toBe("PR41 Existing Task");
      expect(mem1.getTask("tsk_pr41_v7")?.lastReconcileFingerprint).toBeNull();
      expect(mem1.listTaskLinks("tsk_pr41_v7")[0]?.lastTerminalAt).toBeUndefined();
      expect(
        mem1.deliveryGate.claimTaskReconcileNudge(
          "tsk_pr41_v7",
          "fp_v7_to_v8",
          "2026-12-20T00:00:00.000Z",
        ),
      ).toBe(true);
      expect(
        mem1.markTaskLinksTerminalAt("agent", "ag_pr41_child", "2026-12-19T08:10:00.000Z"),
      ).toBe(1);
      mem1.close();

      // Second open is idempotent
      const mem2 = new BotMemoryStore(migStore);
      expect(mem2.getTask("tsk_pr41_v7")?.lastReconcileFingerprint).toBe("fp_v7_to_v8");
      expect(mem2.listTaskLinks("tsk_pr41_v7")[0]?.lastTerminalAt).toBe("2026-12-19T08:10:00.000Z");
      expect(mem2.listTriggerRuns("bot-v7", 10)[0]?.runId).toBe("run_pr41_v7");
      mem2.close();

      const verifyDb = new DatabaseSync(dbPath);
      expect(
        (verifyDb.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version,
      ).toBe(17);
      const taskCols = (
        verifyDb.prepare(`PRAGMA table_info(bot_tasks)`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      const linkCols = (
        verifyDb.prepare(`PRAGMA table_info(bot_task_links)`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      const triggerCols = (
        verifyDb.prepare(`PRAGMA table_info(bot_trigger_runs)`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(taskCols).toEqual(
        expect.arrayContaining(["last_reconcile_fingerprint", "last_reconcile_nudged_at"]),
      );
      expect(linkCols).toContain("last_terminal_at");
      expect(triggerCols).toEqual(
        expect.arrayContaining([
          "thread_id",
          "thread_title",
          "agent_id",
          "delivery",
          "fallback_reason",
          "settlement_status",
          "settled_at",
          "notified_at",
        ]),
      );
      verifyDb.close();
    } finally {
      fs.rmSync(migDir, { recursive: true, force: true });
    }
  });

  it("persists trigger run delivery and fallbackReason and migrates legacy bot_trigger_runs to schema v9", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-trigger-delivery-"));
    try {
      const store = new BotStore({ dataDir: dir });
      fs.mkdirSync(store.botsRootDir, { recursive: true });
      const dbPath = path.join(store.botsRootDir, "bots.sqlite");
      const rawDb = new DatabaseSync(dbPath);
      rawDb.exec(`
        CREATE TABLE bot_trigger_runs (
          run_id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          source TEXT NOT NULL,
          trigger_id TEXT,
          status TEXT NOT NULL,
          summary TEXT NOT NULL,
          task_id TEXT,
          created_at TEXT NOT NULL
        );
        INSERT INTO bot_trigger_runs (
          run_id, bot_id, source, trigger_id, status, summary, task_id, created_at
        ) VALUES (
          'run_legacy_1', 'bot-deliv', 'schedule', 'daily', 'queued',
          'Legacy run', NULL, '2026-12-19T08:00:00.000Z'
        );
        PRAGMA user_version = 6;
      `);
      rawDb.close();

      const mem = new BotMemoryStore(store);

      const colsDb = new DatabaseSync(dbPath);
      const cols = colsDb.prepare(`PRAGMA table_info(bot_trigger_runs)`).all() as Array<{
        name: string;
      }>;
      colsDb.close();
      expect(cols.map((c) => c.name)).toEqual(
        expect.arrayContaining(["delivery", "fallback_reason"]),
      );

      const verDb = new DatabaseSync(path.join(dbPath));
      expect(
        (verDb.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version,
      ).toBe(17);
      verDb.close();

      mem.recordTriggerRun({
        runId: "run_dedicated_1",
        botId: "bot-deliv",
        source: "schedule",
        triggerId: "daily",
        status: "queued",
        summary: "Dedicated run",
        delivery: "dedicated",
        createdAt: "2026-12-19T09:00:00.000Z",
      });
      mem.recordTriggerRun({
        runId: "run_fallback_1",
        botId: "bot-deliv",
        source: "schedule",
        triggerId: "daily",
        status: "queued",
        summary: "Fallback run",
        delivery: "primary_fallback",
        fallbackReason: "Spawn timed out",
        createdAt: "2026-12-19T10:00:00.000Z",
      });

      const listed = mem.listTriggerRuns("bot-deliv", 10);
      const byId = new Map(listed.map((r) => [r.runId, r]));

      expect(byId.get("run_legacy_1")?.delivery).toBeUndefined();
      expect(byId.get("run_legacy_1")?.fallbackReason).toBeUndefined();
      expect("delivery" in byId.get("run_legacy_1")!).toBe(false);
      expect("fallbackReason" in byId.get("run_legacy_1")!).toBe(false);

      expect(byId.get("run_dedicated_1")?.delivery).toBe("dedicated");
      expect(byId.get("run_dedicated_1")?.fallbackReason).toBeUndefined();

      expect(byId.get("run_fallback_1")?.delivery).toBe("primary_fallback");
      expect(byId.get("run_fallback_1")?.fallbackReason).toBe("Spawn timed out");

      const recent = mem.listRecentTriggerRunsForBots(
        ["bot-deliv"],
        "2026-12-19T00:00:00.000Z",
        10,
      );
      const recentById = new Map(recent.map((r) => [r.runId, r]));
      expect(recentById.get("run_legacy_1")?.delivery).toBeUndefined();
      expect(recentById.get("run_dedicated_1")?.delivery).toBe("dedicated");
      expect(recentById.get("run_fallback_1")?.delivery).toBe("primary_fallback");
      expect(recentById.get("run_fallback_1")?.fallbackReason).toBe("Spawn timed out");

      mem.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates bot_trigger_runs with delivery, fallback_reason, and task_id columns on fresh DBs", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-trigger-fresh-"));
    try {
      const store = new BotStore({ dataDir: dir });
      const mem = new BotMemoryStore(store);
      const dbPath = path.join(store.botsRootDir, "bots.sqlite");
      const checkDb = new DatabaseSync(dbPath);
      const cols = checkDb.prepare(`PRAGMA table_info(bot_trigger_runs)`).all() as Array<{
        name: string;
      }>;
      const ddl = checkDb
        .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bot_trigger_runs'`)
        .get() as { sql?: string } | undefined;
      checkDb.close();

      expect(cols.map((c) => c.name)).toEqual(
        expect.arrayContaining(["task_id", "delivery", "fallback_reason"]),
      );
      expect(ddl?.sql).toContain("delivery");
      expect(ddl?.sql).toContain("fallback_reason");
      expect(ddl?.sql).toContain("task_id");
      mem.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("upgrades v7 -> v9 idempotently, accepts tasks_completed reason, and enforces idx_bot_threads_human_auto_archive", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-v7-v9-"));
    try {
      const s = new BotStore({ dataDir: dir });
      fs.mkdirSync(s.botsRootDir, { recursive: true });
      const dbPath = path.join(s.botsRootDir, "bots.sqlite");
      const raw = new DatabaseSync(dbPath);
      raw.exec(`
        CREATE TABLE bot_threads (
          thread_id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          agent_id TEXT NOT NULL UNIQUE,
          title TEXT NOT NULL,
          is_primary INTEGER NOT NULL DEFAULT 0,
          created_by_member_id TEXT,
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
          created_at, last_activity_at, kind
        ) VALUES (
          'thr_v7_keep', 'bot-a', 'ag_v7_keep', 'Keep V7', 0, 'jerry',
          '2026-12-10T00:00:00.000Z', '2026-12-10T01:00:00.000Z', 'human'
        );
        PRAGMA user_version = 7;
      `);
      raw.close();

      const mem1 = new BotMemoryStore(s);
      expect(mem1.getThread("thr_v7_keep")?.title).toBe("Keep V7");
      mem1.close();

      // Re-open to verify idempotency
      const mem2 = new BotMemoryStore(s);
      const thr = mem2.getThread("thr_v7_keep")!;
      expect(
        BotThreadSummarySchema.parse({ ...thr, archivedReason: "tasks_completed" }).archivedReason,
      ).toBe("tasks_completed");
      mem2.close();

      const checkDb = new DatabaseSync(dbPath);
      expect(
        (checkDb.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version,
      ).toBe(17);
      const indexes = (
        checkDb
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'bot_threads'`,
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(indexes).toContain("idx_bot_threads_human_auto_archive");
      checkDb.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("upgrades PR #43 v8 DB (with reconcile & last_terminal_at cols, without idx_bot_threads_human_auto_archive) seamlessly to v9", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-pr43-v8-to-v9-"));
    try {
      const s = new BotStore({ dataDir: dir });
      fs.mkdirSync(s.botsRootDir, { recursive: true });
      const dbPath = path.join(s.botsRootDir, "bots.sqlite");
      const raw = new DatabaseSync(dbPath);
      raw.exec(`
        CREATE TABLE bot_threads (
          thread_id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          agent_id TEXT NOT NULL UNIQUE,
          title TEXT NOT NULL,
          is_primary INTEGER NOT NULL DEFAULT 0,
          created_by_member_id TEXT,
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
        CREATE TABLE bot_trigger_runs (
          run_id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          source TEXT NOT NULL,
          trigger_id TEXT,
          status TEXT NOT NULL,
          summary TEXT NOT NULL,
          task_id TEXT,
          thread_id TEXT,
          thread_title TEXT,
          agent_id TEXT,
          delivery TEXT,
          fallback_reason TEXT,
          settlement_status TEXT,
          settled_at TEXT,
          notified_at TEXT,
          created_at TEXT NOT NULL
        );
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
          blocked_reason TEXT,
          openspec_ref TEXT,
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
        CREATE TABLE bot_task_links (
          link_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          target_id TEXT NOT NULL,
          host_id TEXT,
          workspace_id TEXT,
          target_bot_id TEXT,
          relation TEXT NOT NULL DEFAULT 'executes',
          label TEXT,
          created_at TEXT NOT NULL,
          last_terminal_at TEXT,
          UNIQUE(task_id, kind, target_id)
        );
        INSERT INTO bot_threads (
          thread_id, bot_id, agent_id, title, is_primary, created_by_member_id,
          created_at, last_activity_at, kind
        ) VALUES (
          'thr_pr43_v8', 'bot-v8', 'ag_pr43_v8', 'PR43 Existing Human Thread', 0, 'jerry',
          '2026-12-19T00:00:00.000Z', '2026-12-19T01:00:00.000Z', 'human'
        );
        INSERT INTO bot_trigger_runs (
          run_id, bot_id, source, trigger_id, status, summary, task_id,
          thread_id, thread_title, agent_id, delivery, fallback_reason,
          settlement_status, settled_at, notified_at, created_at
        ) VALUES (
          'run_pr43_v8', 'bot-v8', 'schedule', 'daily', 'completed',
          'PR43 existing run', 'tsk_pr43_v8',
          'thr_pr43_v8', 'PR43 Existing Human Thread', 'ag_pr43_v8',
          'dedicated', NULL, 'completed', '2026-12-19T02:05:00.000Z',
          '2026-12-19T02:05:01.000Z', '2026-12-19T02:00:00.000Z'
        );
        INSERT INTO bot_tasks (
          task_id, root_task_id, title, owner_bot_id, status,
          created_at, updated_at, last_reconcile_fingerprint, last_reconcile_nudged_at
        ) VALUES (
          'tsk_pr43_v8', 'tsk_pr43_v8', 'PR43 Existing Task', 'bot-v8', 'in_progress',
          '2026-12-19T01:00:00.000Z', '2026-12-19T01:30:00.000Z',
          'fp_pr43_keep', '2026-12-19T01:45:00.000Z'
        );
        INSERT INTO bot_task_links (
          link_id, task_id, kind, target_id, relation, created_at, last_terminal_at
        ) VALUES (
          'lnk_pr43_v8', 'tsk_pr43_v8', 'agent', 'ag_pr43_child', 'executes',
          '2026-12-19T01:05:00.000Z', '2026-12-19T01:20:00.000Z'
        );
        PRAGMA user_version = 8;
      `);
      raw.close();

      // Confirm PR #43 index precondition: index missing before upgrade
      const preDb = new DatabaseSync(dbPath);
      const preIndexes = (
        preDb
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'bot_threads'`,
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(preIndexes).not.toContain("idx_bot_threads_human_auto_archive");
      preDb.close();

      // First open upgrades PR #43 v8 -> v9
      const mem1 = new BotMemoryStore(s);
      expect(mem1.getThread("thr_pr43_v8")?.title).toBe("PR43 Existing Human Thread");
      expect(mem1.listTriggerRuns("bot-v8", 10)[0]?.runId).toBe("run_pr43_v8");
      expect(mem1.getTask("tsk_pr43_v8")?.lastReconcileFingerprint).toBe("fp_pr43_keep");
      expect(mem1.getTask("tsk_pr43_v8")?.lastReconcileNudgedAt).toBe("2026-12-19T01:45:00.000Z");
      expect(mem1.listTaskLinks("tsk_pr43_v8")[0]?.lastTerminalAt).toBe("2026-12-19T01:20:00.000Z");
      mem1.close();

      // Second open is completely idempotent with zero data loss
      const mem2 = new BotMemoryStore(s);
      expect(mem2.getThread("thr_pr43_v8")?.title).toBe("PR43 Existing Human Thread");
      expect(mem2.listTriggerRuns("bot-v8", 10)[0]?.runId).toBe("run_pr43_v8");
      expect(mem2.getTask("tsk_pr43_v8")?.lastReconcileFingerprint).toBe("fp_pr43_keep");
      expect(mem2.getTask("tsk_pr43_v8")?.lastReconcileNudgedAt).toBe("2026-12-19T01:45:00.000Z");
      expect(mem2.listTaskLinks("tsk_pr43_v8")[0]?.lastTerminalAt).toBe("2026-12-19T01:20:00.000Z");
      mem2.close();

      const checkDb = new DatabaseSync(dbPath);
      expect(
        (checkDb.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version,
      ).toBe(17);
      const indexes = (
        checkDb
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'bot_threads'`,
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(indexes).toContain("idx_bot_threads_human_auto_archive");
      const taskCols = (
        checkDb.prepare(`PRAGMA table_info(bot_tasks)`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      const linkCols = (
        checkDb.prepare(`PRAGMA table_info(bot_task_links)`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      const triggerCols = (
        checkDb.prepare(`PRAGMA table_info(bot_trigger_runs)`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(taskCols).toEqual(
        expect.arrayContaining(["last_reconcile_fingerprint", "last_reconcile_nudged_at"]),
      );
      expect(linkCols).toContain("last_terminal_at");
      expect(triggerCols).toEqual(
        expect.arrayContaining([
          "thread_id",
          "thread_title",
          "agent_id",
          "delivery",
          "fallback_reason",
          "settlement_status",
          "settled_at",
          "notified_at",
        ]),
      );
      checkDb.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("computes cycle-safe task closures, re-verifies cooldown inside archive TX (TOCTOU), and respects single-primary on reopen", () => {
    const oldTs = "2026-12-18T00:00:00.000Z";
    const recentTs = "2026-12-19T23:00:00.000Z";
    const nowMs = Date.parse("2026-12-20T00:00:00.000Z");

    memoryStore.upsertThread({
      threadId: "thr_pri",
      botId: "bot-a",
      agentId: "ag_pri",
      title: "Primary",
      isPrimary: true,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "jerry",
      createdAt: oldTs,
      lastActivityAt: oldTs,
    });
    memoryStore.upsertThread({
      threadId: "thr_zero",
      botId: "bot-a",
      agentId: "ag_zero",
      title: "Zero Tasks",
      isPrimary: false,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "jerry",
      createdAt: oldTs,
      lastActivityAt: oldTs,
    });
    memoryStore.upsertThread({
      threadId: "thr_closed",
      botId: "bot-a",
      agentId: "ag_closed",
      title: "Closed Tasks",
      isPrimary: false,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "jerry",
      createdAt: oldTs,
      lastActivityAt: oldTs,
    });
    memoryStore.upsertThread({
      threadId: "thr_toctou",
      botId: "bot-a",
      agentId: "ag_toctou",
      title: "TOCTOU",
      isPrimary: false,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "jerry",
      createdAt: oldTs,
      lastActivityAt: oldTs,
    });
    memoryStore.upsertThread({
      threadId: "thr_cycle",
      botId: "bot-a",
      agentId: "ag_cycle",
      title: "Cycle",
      isPrimary: false,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "jerry",
      createdAt: oldTs,
      lastActivityAt: oldTs,
    });

    const dbPath = path.join(store.botsRootDir, "bots.sqlite");
    const rootTask = memoryStore.createTask({
      title: "Root done",
      status: "done",
      ownerBotId: "bot-a",
      requesterKind: "member",
      requesterId: "jerry",
      sourceThreadId: "thr_closed",
      initialLinks: [
        {
          kind: "thread",
          targetId: "thr_closed",
          hostId: "m4",
          targetBotId: "bot-a",
          relation: "origin",
          label: "Closed Tasks",
        },
      ],
      eventActorKind: "member",
      eventActorId: "jerry",
    });
    // Cross-bot grandchild via bot-b
    const childTask = memoryStore.createTask({
      parentTaskId: rootTask.taskId,
      title: "Child done",
      status: "done",
      ownerBotId: "bot-b",
      requesterKind: "bot",
      requesterId: "bot:bot-a",
      eventActorKind: "bot",
      eventActorId: "bot-a",
    });

    // TOCTOU thread with one completed task
    const toctouTask = memoryStore.createTask({
      title: "TOCTOU task",
      status: "done",
      ownerBotId: "bot-a",
      requesterKind: "member",
      requesterId: "jerry",
      sourceThreadId: "thr_toctou",
      eventActorKind: "member",
      eventActorId: "jerry",
    });

    // Deep chain > depth 6 + cycle safety (rows 6-7 inserted detached then linked via SQL to simulate legacy depth>6 data)
    let prevId: string | null = null;
    const chainIds: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      const t = memoryStore.createTask({
        parentTaskId: i < 6 ? prevId : null,
        title: `Chain ${i}`,
        status: i === 7 ? "in_progress" : "done",
        ownerBotId: "bot-a",
        requesterKind: "member",
        requesterId: "jerry",
        ...(i === 0 ? { sourceThreadId: "thr_cycle" } : {}),
        eventActorKind: "member",
        eventActorId: "jerry",
      });
      chainIds.push(t.taskId);
      prevId = t.taskId;
    }

    // Backdate timestamps directly in SQLite; push TOCTOU task's updated_at/completed_at to 1h ago
    // while keeping thr_toctou.last_activity_at at 48h ago to test Revision 1 TX cooldown re-check.
    const rawDb = new DatabaseSync(dbPath);
    rawDb.prepare(`UPDATE bot_tasks SET updated_at = ?, completed_at = ?`).run(oldTs, oldTs);
    rawDb
      .prepare(`UPDATE bot_tasks SET updated_at = ?, completed_at = ? WHERE task_id = ?`)
      .run(recentTs, recentTs, toctouTask.taskId);
    // Attach rows 6 and 7 under rows 5 and 6 directly in SQL to verify BFS stops at BOT_TASK_MAX_TREE_DEPTH=6
    rawDb
      .prepare(`UPDATE bot_tasks SET parent_task_id = ? WHERE task_id = ?`)
      .run(chainIds[5]!, chainIds[6]!);
    rawDb
      .prepare(`UPDATE bot_tasks SET parent_task_id = ? WHERE task_id = ?`)
      .run(chainIds[6]!, chainIds[7]!);
    // Inject a cycle on rootTask <-> childTask to verify BFS terminates cleanly
    rawDb
      .prepare(`UPDATE bot_tasks SET parent_task_id = ? WHERE task_id = ?`)
      .run(childTask.taskId, rootTask.taskId);
    rawDb.close();

    const closures = memoryStore.queryThreadTaskClosures([
      "thr_zero",
      "thr_closed",
      "thr_toctou",
      "thr_cycle",
    ]);
    expect(closures.has("thr_zero")).toBe(false);
    // Direct task deduped across source_thread_id + kind='thread' link, includes childTask across cycle
    expect(closures.get("thr_closed")).toMatchObject({
      threadId: "thr_closed",
      totalCount: 2,
      activeCount: 0,
      terminalCount: 2,
      allTasksTerminal: true,
      lastTaskActivityAt: oldTs,
    });
    expect(closures.get("thr_closed")?.directTasks).toHaveLength(1);
    // Depth > 6 node (index 7) is beyond BOT_TASK_MAX_TREE_DEPTH=6
    expect(closures.get("thr_cycle")?.totalCount).toBe(7);
    expect(closures.get("thr_cycle")?.allTasksTerminal).toBe(true);

    const archiveRes = memoryStore.archiveTaskCompletedThreadsBatch({
      botId: "bot-a",
      candidates: [
        { threadId: "thr_closed", expectedLastActivityAt: oldTs, cooldownHours: 24 },
        { threadId: "thr_toctou", expectedLastActivityAt: oldTs, cooldownHours: 24 },
        { threadId: "thr_pri", expectedLastActivityAt: oldTs, cooldownHours: 24 },
      ],
      nowMs,
      timestamp: "2026-12-20T00:00:00.000Z",
    });
    expect(archiveRes.archivedThreadIds).toEqual(["thr_closed"]);
    expect(archiveRes.skippedThreadIds).toEqual(["thr_toctou", "thr_pri"]);
    expect(memoryStore.getThread("thr_closed")?.archivedReason).toBe("tasks_completed");
    expect(memoryStore.getThread("thr_toctou")?.archivedAt).toBeNull();

    // CAS mismatch on last_activity_at skips
    const casRes = memoryStore.archiveTaskCompletedThreadsBatch({
      botId: "bot-a",
      candidates: [{ threadId: "thr_cycle", expectedLastActivityAt: recentTs, cooldownHours: 24 }],
      nowMs,
    });
    expect(casRes.archivedThreadIds).toEqual([]);
    expect(casRes.skippedThreadIds).toEqual(["thr_cycle"]);

    // Reopen while active primary exists -> stays isPrimary = false
    const reopenWithPri = memoryStore.reopenSoftArchivedThread("thr_closed", {
      allowedReasons: ["tasks_completed"],
      timestamp: "2026-12-20T01:00:00.000Z",
    });
    expect(reopenWithPri.reopened).toBe(true);
    expect(reopenWithPri.thread?.isPrimary).toBe(false);
    expect(reopenWithPri.thread?.archivedAt).toBeNull();

    // Reopen when no active primary exists -> stays isPrimary = false (allows 0 primary)
    memoryStore.setThreadArchived("thr_pri", true, "user", "2026-12-20T01:10:00.000Z");
    memoryStore.setThreadArchived(
      "thr_closed",
      true,
      "tasks_completed",
      "2026-12-20T01:11:00.000Z",
    );
    const reopenNoPri = memoryStore.reopenSoftArchivedThread("thr_closed", {
      allowedReasons: ["tasks_completed"],
      timestamp: "2026-12-20T01:20:00.000Z",
    });
    expect(reopenNoPri.reopened).toBe(true);
    expect(reopenNoPri.thread?.isPrimary).toBe(false);

    // paseo_archived is never reopened even if mistakenly passed in allowedReasons
    memoryStore.setThreadArchived("thr_cycle", true, "paseo_archived", "2026-12-20T01:30:00.000Z");
    const blockedPaseo = memoryStore.reopenSoftArchivedThread("thr_cycle", {
      allowedReasons: ["paseo_archived", "tasks_completed"],
    });
    expect(blockedPaseo.reopened).toBe(false);
    expect(memoryStore.getThread("thr_cycle")?.archivedReason).toBe("paseo_archived");

    // H3 & L2 store helpers: task-existence filter + keyset cursor + subtree active check
    expect(memoryStore.findHumanAutoArchiveCandidateThreads(["bot-a"], 200)).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ threadId: "thr_zero" })]),
    );
    const subRoot = memoryStore.createTask({
      title: "Subtree check root",
      status: "done",
      ownerBotId: "bot-a",
      requesterKind: "member",
      requesterId: "jerry",
      eventActorKind: "member",
      eventActorId: "jerry",
    });
    expect(memoryStore.hasActiveTaskInSubtree(subRoot.taskId)).toBe(false);
    const activeChild = memoryStore.createTask({
      parentTaskId: subRoot.taskId,
      title: "Active sub-descendant",
      status: "waiting",
      ownerBotId: "bot-a",
      requesterKind: "member",
      requesterId: "jerry",
      eventActorKind: "member",
      eventActorId: "jerry",
    });
    expect(memoryStore.hasActiveTaskInSubtree(subRoot.taskId)).toBe(true);
    expect(memoryStore.hasActiveTaskInSubtree(activeChild.taskId)).toBe(true);
  });

  it("upgrades v9 bots.sqlite idempotently to v10 with callback_attempts and callback_last_error only", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-mig-v9-v10-"));
    try {
      const s = new BotStore({ dataDir: dir });
      fs.mkdirSync(s.botsRootDir, { recursive: true });
      const dbPath = path.join(s.botsRootDir, "bots.sqlite");
      const raw = new DatabaseSync(dbPath);
      raw.exec(`
        CREATE TABLE bot_delegations (
          delegation_id TEXT PRIMARY KEY,
          caller_agent_id TEXT NOT NULL,
          caller_workspace_id TEXT,
          caller_title TEXT,
          caller_bot_id TEXT,
          depth INTEGER NOT NULL DEFAULT 0,
          delegation_chain TEXT NOT NULL DEFAULT '[]',
          bot_id TEXT NOT NULL,
          bot_name TEXT NOT NULL,
          bot_thread_id TEXT NOT NULL,
          bot_agent_id TEXT NOT NULL,
          actor_member_id TEXT,
          task_summary TEXT NOT NULL,
          intent TEXT NOT NULL DEFAULT 'task',
          mode TEXT NOT NULL,
          status TEXT NOT NULL,
          verdict TEXT,
          result_summary TEXT,
          callback_delivered INTEGER NOT NULL DEFAULT 0,
          task_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        );
        INSERT INTO bot_delegations (
          delegation_id, caller_agent_id, bot_id, bot_name, bot_thread_id, bot_agent_id,
          task_summary, intent, mode, status, result_summary, callback_delivered,
          created_at, updated_at, completed_at
        ) VALUES (
          'del_v9_keep', 'ag_c', 'b1', 'Bot 1', 'thr_1', 'ag_b1',
          'Legacy v9 delegation', 'task', 'async', 'completed', 'Done', 0,
          '2026-12-20T00:00:00.000Z', '2026-12-20T00:01:00.000Z', '2026-12-20T00:01:00.000Z'
        );
        PRAGMA user_version = 9;
      `);
      raw.close();

      const mem1 = new BotMemoryStore(s);
      const legacy = mem1.getDelegation("del_v9_keep");
      expect(legacy?.taskSummary).toBe("Legacy v9 delegation");
      expect(legacy?.callbackAttempts).toBe(0);
      expect(legacy?.callbackLastError).toBeNull();
      expect(
        mem1.deliveryGate.claimDelegationDelivery("del_v9_keep", "2026-12-20T00:02:00.000Z"),
      ).toBe(true);
      expect(
        mem1.deliveryGate.releaseDelegationDeliveryForRetry("del_v9_keep", {
          attempts: 1,
          lastError: "Transient timeout",
          updatedAt: "2026-12-20T00:02:01.000Z",
        }),
      ).toBe(true);
      const undelivered = mem1.listUndeliveredTerminalDelegations({ maxAttempts: 5, limit: 10 });
      expect(undelivered.map((d) => d.delegationId)).toEqual(["del_v9_keep"]);
      mem1.close();

      const mem2 = new BotMemoryStore(s);
      expect(mem2.getDelegation("del_v9_keep")?.callbackDelivered).toBe(false);
      expect(mem2.getDelegation("del_v9_keep")?.callbackAttempts).toBe(1);
      expect(mem2.getDelegation("del_v9_keep")?.callbackLastError).toBe("Transient timeout");
      mem2.close();

      const checkDb = new DatabaseSync(dbPath);
      expect(
        (checkDb.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version,
      ).toBe(17);
      const delCols = (
        checkDb.prepare(`PRAGMA table_info(bot_delegations)`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(delCols).toEqual(
        expect.arrayContaining([
          "callback_attempts",
          "callback_last_error",
          "last_notified_task_status",
          "outcome_kind",
          "callback_retryability",
          "callback_delivered_at",
          "callback_next_retry_at",
          "sync_fallback",
        ]),
      );
      expect(delCols).not.toContain("task_milestone_notify_count");
      const dspIndexes = (
        checkDb
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'bot_dispatches'`,
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(dspIndexes).toContain("idx_bot_dispatches_source_thread");
      expect(dspIndexes).toContain("idx_bot_dispatches_running");
      checkDb.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates v10 bots.sqlite cleanly to v11 with cooldown_key, idx_bot_trigger_runs_cooldown, and idx_bot_dispatches_running", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-mem-v10-v11-"));
    try {
      const s = new BotStore({ dataDir: dir });
      fs.mkdirSync(s.botsRootDir, { recursive: true });
      const dbPath = path.join(s.botsRootDir, "bots.sqlite");
      const raw = new DatabaseSync(dbPath);
      raw.exec(`
        CREATE TABLE bot_trigger_runs (
          run_id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          source TEXT NOT NULL,
          trigger_id TEXT,
          status TEXT NOT NULL,
          summary TEXT NOT NULL,
          delivery TEXT,
          fallback_reason TEXT,
          task_id TEXT,
          created_at TEXT NOT NULL
        );
        INSERT INTO bot_trigger_runs (
          run_id, bot_id, source, trigger_id, status, summary, created_at
        ) VALUES (
          'run_v10_keep', 'b1', 'event', 'sub_pr', 'queued', 'Legacy v10 event', '2026-12-20T00:00:00.000Z'
        );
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
          prompt_preview TEXT NOT NULL DEFAULT '',
          result_summary TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        );
        PRAGMA user_version = 10;
      `);
      raw.close();

      const mem = new BotMemoryStore(s);
      const runs = mem.listTriggerRuns("b1", 10);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.runId).toBe("run_v10_keep");
      expect(runs[0]?.triggerId).toBe("sub_pr");
      expect(mem.getLastTriggerRunAtForCooldown("b1", "sub_pr", null)).toBe(
        "2026-12-20T00:00:00.000Z",
      );
      expect(mem.getLastTriggerRunAtForCooldown("b1", "sub_pr", "ws:ws_1")).toBeNull();
      mem.close();

      const checkDb = new DatabaseSync(dbPath);
      expect(
        (checkDb.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version,
      ).toBe(17);
      const trigCols = (
        checkDb.prepare(`PRAGMA table_info(bot_trigger_runs)`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(trigCols).toContain("cooldown_key");
      const trigIndexes = (
        checkDb
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'bot_trigger_runs'`,
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(trigIndexes).toContain("idx_bot_trigger_runs_cooldown");
      const dspIndexes = (
        checkDb
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'bot_dispatches'`,
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(dspIndexes).toContain("idx_bot_dispatches_running");
      checkDb.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates v11 bots.sqlite cleanly to v13 with bot_emitted_pr_events and enforces cross-restart idempotency and 90-day retention", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-mem-v11-v12-"));
    try {
      const s = new BotStore({ dataDir: dir });
      fs.mkdirSync(s.botsRootDir, { recursive: true });
      const dbPath = path.join(s.botsRootDir, "bots.sqlite");
      const raw = new DatabaseSync(dbPath);
      raw.exec(`
        CREATE TABLE bot_trigger_runs (
          run_id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          source TEXT NOT NULL,
          trigger_id TEXT,
          status TEXT NOT NULL,
          summary TEXT NOT NULL,
          cooldown_key TEXT,
          created_at TEXT NOT NULL
        );
        INSERT INTO bot_trigger_runs (
          run_id, bot_id, source, trigger_id, status, summary, cooldown_key, created_at
        ) VALUES (
          'run_v11_keep', 'b1', 'event', 'sub_pr', 'queued', 'Legacy v11 event', 'pr:git.team.local:org/app#1', '2026-12-20T00:00:00.000Z'
        );
        PRAGMA user_version = 11;
      `);
      raw.close();

      const mem1 = new BotMemoryStore(s);
      expect(mem1.listTriggerRuns("b1", 10)[0]?.runId).toBe("run_v11_keep");
      expect(mem1.hasEmittedPrEvent("git.team.local:org/app#62")).toBe(false);

      const t0 = "2026-12-21T10:00:00.000Z";
      expect(
        mem1.deliveryGate.claimEmittedPrEvent({
          prKey: "GIT.TEAM.LOCAL:Org/App#62",
          canonicalUrl: "https://git.team.local/Org/App/pulls/62",
          workspaceId: "ws_1",
          agentId: "ag_1",
          turnId: "t_1",
          nowIso: t0,
        }),
      ).toBe(true);
      expect(mem1.hasEmittedPrEvent("git.team.local:org/app#62")).toBe(true);
      expect(
        mem1.deliveryGate.claimEmittedPrEvent({
          prKey: "git.team.local:org/app#62",
          canonicalUrl: "https://git.team.local/Org/App/pulls/62",
          workspaceId: "ws_2",
          agentId: "ag_2",
          turnId: "t_2",
          nowIso: "2026-12-21T11:00:00.000Z",
        }),
      ).toBe(false);
      mem1.close();

      // Simulate daemon / plugin reload by reopening the same SQLite file
      const mem2 = new BotMemoryStore(new BotStore({ dataDir: dir }));
      expect(mem2.hasEmittedPrEvent("git.team.local:org/app#62")).toBe(true);
      expect(
        mem2.deliveryGate.claimEmittedPrEvent({
          prKey: "git.team.local:org/app#62",
          canonicalUrl: "https://git.team.local/Org/App/pulls/62",
          nowIso: "2027-01-10T00:00:00.000Z",
        }),
      ).toBe(false);

      // 89 days later: still deduplicated
      expect(
        mem2.deliveryGate.claimEmittedPrEvent({
          prKey: "git.team.local:org/app#62",
          canonicalUrl: "https://git.team.local/Org/App/pulls/62",
          nowIso: new Date(Date.parse(t0) + 89 * 86_400_000).toISOString(),
        }),
      ).toBe(false);

      // 91 days later: expired row is pruned automatically and can be reclaimed
      expect(
        mem2.deliveryGate.claimEmittedPrEvent({
          prKey: "git.team.local:org/app#62",
          canonicalUrl: "https://git.team.local/Org/App/pulls/62",
          nowIso: new Date(Date.parse(t0) + 91 * 86_400_000).toISOString(),
        }),
      ).toBe(true);

      // Explicit prune removes entries strictly before cutoff
      const pruned = mem2.pruneExpiredEmittedPrEvents(
        new Date(Date.parse(t0) + 92 * 86_400_000).toISOString(),
      );
      expect(pruned).toBe(1);
      expect(mem2.hasEmittedPrEvent("git.team.local:org/app#62")).toBe(false);
      mem2.close();

      const checkDb = new DatabaseSync(dbPath);
      expect(
        (checkDb.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version,
      ).toBe(17);
      const prIndexes = (
        checkDb
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'bot_emitted_pr_events'`,
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(prIndexes).toContain("idx_bot_emitted_pr_events_created_at");
      checkDb.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates v11 DB to v13 preserving PR #60/#62 columns & indexes and creating all 5 new indexes idempotently", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-mem-v11-v13-"));
    try {
      const s = new BotStore({ dataDir: dir });
      fs.mkdirSync(s.botsRootDir, { recursive: true });
      const dbPath = path.join(s.botsRootDir, "bots.sqlite");
      const raw = new DatabaseSync(dbPath);
      raw.exec(`
        CREATE TABLE bot_trigger_runs (
          run_id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          source TEXT NOT NULL,
          trigger_id TEXT,
          status TEXT NOT NULL,
          summary TEXT NOT NULL,
          delivery TEXT,
          fallback_reason TEXT,
          task_id TEXT,
          cooldown_key TEXT,
          created_at TEXT NOT NULL
        );
        INSERT INTO bot_trigger_runs (
          run_id, bot_id, source, trigger_id, status, summary, cooldown_key, created_at
        ) VALUES (
          'run_v11_keep', 'bot-a', 'event', 'ev_pr', 'queued', 'PR #62 run', 'pr:42', '2026-12-21T00:00:00.000Z'
        );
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
          dispatch_id, source_bot_id, source_thread_id, target_agent_id, workspace_id,
          action, status, turn_id, queued_behind_turn_id, created_at, updated_at
        ) VALUES (
          'dsp_v11_keep', 'bot-a', 'thr_a', 'ag_work', 'ws_1',
          'send', 'running', 'turn_1', 'turn_0', '2026-12-21T00:00:00.000Z', '2026-12-21T00:00:00.000Z'
        );
        CREATE TABLE bot_delegations (
          delegation_id TEXT PRIMARY KEY,
          caller_agent_id TEXT NOT NULL,
          caller_workspace_id TEXT,
          caller_title TEXT,
          caller_bot_id TEXT,
          depth INTEGER NOT NULL DEFAULT 0,
          delegation_chain TEXT NOT NULL DEFAULT '[]',
          bot_id TEXT NOT NULL,
          bot_name TEXT NOT NULL,
          bot_thread_id TEXT NOT NULL,
          bot_agent_id TEXT NOT NULL,
          actor_member_id TEXT,
          task_summary TEXT NOT NULL,
          intent TEXT NOT NULL DEFAULT 'task',
          mode TEXT NOT NULL,
          status TEXT NOT NULL,
          verdict TEXT,
          result_summary TEXT,
          callback_delivered INTEGER NOT NULL DEFAULT 0,
          callback_attempts INTEGER NOT NULL DEFAULT 0,
          callback_last_error TEXT,
          last_notified_task_status TEXT,
          task_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        );
        PRAGMA user_version = 11;
      `);
      raw.close();

      const mem1 = new BotMemoryStore(s);
      expect(mem1.getLastTriggerRunAtForCooldown("bot-a", "ev_pr", "pr:42")).toBe(
        "2026-12-21T00:00:00.000Z",
      );
      expect(mem1.getBotDispatch("dsp_v11_keep")?.turnId).toBe("turn_1");
      expect(mem1.getBotDispatch("dsp_v11_keep")?.queuedBehindTurnId).toBe("turn_0");
      mem1.close();

      // Re-open to verify idempotency
      const mem2 = new BotMemoryStore(s);
      expect(mem2.getBotDispatch("dsp_v11_keep")?.turnId).toBe("turn_1");
      mem2.close();

      const checkDb = new DatabaseSync(dbPath);
      expect(
        (checkDb.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version,
      ).toBe(17);
      const delCols = (
        checkDb.prepare(`PRAGMA table_info(bot_delegations)`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(delCols).toEqual(expect.arrayContaining(["caller_thread_id", "caller_task_id"]));
      const dspCols = (
        checkDb.prepare(`PRAGMA table_info(bot_dispatches)`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(dspCols).toEqual(expect.arrayContaining(["turn_id", "queued_behind_turn_id"]));
      const trigCols = (
        checkDb.prepare(`PRAGMA table_info(bot_trigger_runs)`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(trigCols).toContain("cooldown_key");

      const allIndexes = (
        checkDb.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as Array<{
          name: string;
        }>
      ).map((r) => r.name);
      expect(allIndexes).toEqual(
        expect.arrayContaining([
          "idx_bot_tasks_requester_status",
          "idx_bot_task_links_relation_target_bot",
          "idx_bot_delegations_task_created",
          "idx_bot_delegations_caller_task",
          "idx_bot_delegations_caller_bot_orphan",
          "idx_bot_trigger_runs_cooldown",
          "idx_bot_dispatches_running",
          "idx_bot_emitted_pr_events_created_at",
        ]),
      );
      checkDb.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("backfills legacy orphan delegations conservatively and idempotently on v11 -> v13 upgrade", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-mem-orphan-backfill-"));
    try {
      const s = new BotStore({ dataDir: dir });
      fs.mkdirSync(s.botsRootDir, { recursive: true });
      const dbPath = path.join(s.botsRootDir, "bots.sqlite");
      const raw = new DatabaseSync(dbPath);
      raw.exec(`
        CREATE TABLE bot_threads (
          thread_id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          title TEXT NOT NULL,
          is_primary INTEGER NOT NULL DEFAULT 0,
          created_by_member_id TEXT,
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
        CREATE TABLE bot_delegations (
          delegation_id TEXT PRIMARY KEY,
          caller_agent_id TEXT NOT NULL,
          caller_workspace_id TEXT,
          caller_title TEXT,
          caller_bot_id TEXT,
          depth INTEGER NOT NULL DEFAULT 0,
          delegation_chain TEXT NOT NULL DEFAULT '[]',
          bot_id TEXT NOT NULL,
          bot_name TEXT NOT NULL,
          bot_thread_id TEXT NOT NULL,
          bot_agent_id TEXT NOT NULL,
          actor_member_id TEXT,
          task_summary TEXT NOT NULL,
          intent TEXT NOT NULL DEFAULT 'task',
          mode TEXT NOT NULL,
          status TEXT NOT NULL,
          verdict TEXT,
          result_summary TEXT,
          callback_delivered INTEGER NOT NULL DEFAULT 0,
          callback_attempts INTEGER NOT NULL DEFAULT 0,
          callback_last_error TEXT,
          last_notified_task_status TEXT,
          task_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        );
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
        CREATE TABLE bot_task_links (
          link_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          target_id TEXT NOT NULL,
          host_id TEXT,
          workspace_id TEXT,
          target_bot_id TEXT,
          relation TEXT NOT NULL DEFAULT 'executes',
          label TEXT,
          created_at TEXT NOT NULL,
          last_terminal_at TEXT,
          UNIQUE(task_id, kind, target_id)
        );
        CREATE TABLE bot_task_events (
          event_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          event_kind TEXT NOT NULL,
          actor_kind TEXT NOT NULL,
          actor_id TEXT,
          from_status TEXT,
          to_status TEXT,
          from_bot_id TEXT,
          to_bot_id TEXT,
          summary TEXT NOT NULL,
          detail_json TEXT,
          created_at TEXT NOT NULL
        );

        -- Caller threads
        INSERT INTO bot_threads (thread_id, bot_id, agent_id, title, is_primary, created_by_member_id, created_at, last_activity_at, kind) VALUES
          ('thr_uniq', 'bot-a', 'ag_uniq', 'Release cutover', 1, 'alice', '2026-12-20T00:00:00.000Z', '2026-12-20T01:00:00.000Z', 'human'),
          ('thr_zero_active', 'bot-a', 'ag_zero_act', 'General', 0, 'alice', '2026-12-20T00:00:00.000Z', '2026-12-20T01:00:00.000Z', 'human'),
          ('thr_zero_done', 'bot-a', 'ag_zero_done', 'Old done thread', 0, 'alice', '2026-12-19T00:00:00.000Z', '2026-12-19T01:00:00.000Z', 'human'),
          ('thr_ambig', 'bot-a', 'ag_ambig', 'Ambiguous thread', 0, 'alice', '2026-12-20T00:00:00.000Z', '2026-12-20T01:00:00.000Z', 'human');

        -- Tasks:
        -- Case 1: Unique active candidate + child with grandchild to verify root_task_id cascade
        INSERT INTO bot_tasks (task_id, root_task_id, parent_task_id, title, status, owner_bot_id, source_thread_id, created_at, updated_at) VALUES
          ('tsk_caller_uniq', 'tsk_caller_uniq', NULL, 'Caller Unique Root', 'in_progress', 'bot-a', 'thr_uniq', '2026-12-20T00:05:00.000Z', '2026-12-20T00:05:00.000Z'),
          ('tsk_o2_uniq', 'tsk_o2_uniq', NULL, 'O2 Unique Child', 'in_progress', 'bot-b', 'thr_b_uniq', '2026-12-20T00:10:00.000Z', '2026-12-20T00:10:00.000Z'),
          ('tsk_o2_uniq_grand', 'tsk_o2_uniq', 'tsk_o2_uniq', 'O2 Grandchild', 'pending', 'bot-c', 'thr_c_uniq', '2026-12-20T00:12:00.000Z', '2026-12-20T00:12:00.000Z');

        -- Case 2: 0 candidates + active O2 -> auto-create delegation_caller_backfill
        INSERT INTO bot_tasks (task_id, root_task_id, parent_task_id, title, status, owner_bot_id, source_thread_id, created_at, updated_at) VALUES
          ('tsk_o2_zero_act', 'tsk_o2_zero_act', NULL, 'O2 Zero Active', 'in_progress', 'bot-b', 'thr_b_zero', '2026-12-20T00:20:00.000Z', '2026-12-20T00:20:00.000Z');

        -- Case 3: 0 candidates + terminal O2 -> must NOT fabricate caller task
        INSERT INTO bot_tasks (task_id, root_task_id, parent_task_id, title, status, owner_bot_id, source_thread_id, completed_at, created_at, updated_at) VALUES
          ('tsk_o2_zero_done', 'tsk_o2_zero_done', NULL, 'O2 Zero Done', 'done', 'bot-b', 'thr_b_done', '2026-12-19T02:00:00.000Z', '2026-12-19T01:00:00.000Z', '2026-12-19T02:00:00.000Z');

        -- Case 4: >= 2 active candidates (ambiguous) -> must NOT guess/reparent
        INSERT INTO bot_tasks (task_id, root_task_id, parent_task_id, title, status, owner_bot_id, source_thread_id, created_at, updated_at) VALUES
          ('tsk_ambig_1', 'tsk_ambig_1', NULL, 'Ambiguous 1', 'in_progress', 'bot-a', 'thr_ambig', '2026-12-20T00:01:00.000Z', '2026-12-20T00:01:00.000Z'),
          ('tsk_ambig_2', 'tsk_ambig_2', NULL, 'Ambiguous 2', 'waiting', 'bot-a', 'thr_ambig', '2026-12-20T00:02:00.000Z', '2026-12-20T00:02:00.000Z'),
          ('tsk_o2_ambig', 'tsk_o2_ambig', NULL, 'O2 Ambiguous Child', 'in_progress', 'bot-b', 'thr_b_ambig', '2026-12-20T00:30:00.000Z', '2026-12-20T00:30:00.000Z');

        -- Case 5: Already parented under caller_bot_id -> Step B sets caller_task_id
        INSERT INTO bot_tasks (task_id, root_task_id, parent_task_id, title, status, owner_bot_id, source_thread_id, created_at, updated_at) VALUES
          ('tsk_known_parent', 'tsk_known_parent', NULL, 'Known Parent', 'in_progress', 'bot-a', 'thr_uniq', '2026-12-20T00:03:00.000Z', '2026-12-20T00:03:00.000Z'),
          ('tsk_known_child', 'tsk_known_parent', 'tsk_known_parent', 'Known Child', 'in_progress', 'bot-b', 'thr_b_known', '2026-12-20T00:04:00.000Z', '2026-12-20T00:04:00.000Z');
        -- Ensure Case 1 only has 1 candidate at 00:10: mark tsk_known_parent completed before 00:10
        UPDATE bot_tasks SET status = 'done', completed_at = '2026-12-20T00:06:00.000Z' WHERE task_id = 'tsk_known_parent';

        -- Delegations
        INSERT INTO bot_delegations (
          delegation_id, caller_agent_id, caller_bot_id, bot_id, bot_name, bot_thread_id, bot_agent_id,
          actor_member_id, task_summary, mode, status, task_id, created_at, updated_at
        ) VALUES
          ('del_uniq', 'ag_uniq', 'bot-a', 'bot-b', 'Bot B', 'thr_b_uniq', 'ag_b_uniq', 'alice', 'Unique child task', 'async', 'running', 'tsk_o2_uniq', '2026-12-20T00:10:00.000Z', '2026-12-20T00:10:00.000Z'),
          ('del_zero_act', 'ag_zero_act', 'bot-a', 'bot-b', 'Bot B', 'thr_b_zero', 'ag_b_zero', 'alice', 'Active orphan summary', 'async', 'running', 'tsk_o2_zero_act', '2026-12-20T00:20:00.000Z', '2026-12-20T00:20:00.000Z'),
          ('del_zero_done', 'ag_zero_done', 'bot-a', 'bot-b', 'Bot B', 'thr_b_done', 'ag_b_done', 'alice', 'Terminal orphan summary', 'async', 'completed', 'tsk_o2_zero_done', '2026-12-19T01:00:00.000Z', '2026-12-19T02:00:00.000Z'),
          ('del_ambig', 'ag_ambig', 'bot-a', 'bot-b', 'Bot B', 'thr_b_ambig', 'ag_b_ambig', 'alice', 'Ambiguous orphan summary', 'async', 'running', 'tsk_o2_ambig', '2026-12-20T00:30:00.000Z', '2026-12-20T00:30:00.000Z'),
          ('del_known', 'ag_uniq', 'bot-a', 'bot-b', 'Bot B', 'thr_b_known', 'ag_b_known', 'alice', 'Known parent child', 'async', 'running', 'tsk_known_child', '2026-12-20T00:04:00.000Z', '2026-12-20T00:04:00.000Z'),
          ('del_o1_orphan', 'ag_uniq', 'bot-a', 'bot-b', 'Bot B', 'thr_b_o1', 'ag_b_o1', 'alice', 'Class O1 unlinked', 'async', 'completed', NULL, '2026-12-20T00:40:00.000Z', '2026-12-20T00:45:00.000Z');

        PRAGMA user_version = 11;
      `);
      raw.close();

      const mem1 = new BotMemoryStore(s);

      // Step A: caller_thread_id populated
      expect(mem1.getDelegation("del_uniq")?.callerThreadId).toBe("thr_uniq");
      expect(mem1.getDelegation("del_o1_orphan")?.callerThreadId).toBe("thr_uniq");

      // Step B: known caller_task_id populated
      expect(mem1.getDelegation("del_known")?.callerTaskId).toBe("tsk_known_parent");

      // Case 1: Unique O2 reparented + root_task_id cascaded + delegates link
      expect(mem1.getTask("tsk_o2_uniq")?.parentTaskId).toBe("tsk_caller_uniq");
      expect(mem1.getTask("tsk_o2_uniq")?.rootTaskId).toBe("tsk_caller_uniq");
      expect(mem1.getTask("tsk_o2_uniq_grand")?.rootTaskId).toBe("tsk_caller_uniq");
      expect(mem1.getDelegation("del_uniq")?.callerTaskId).toBe("tsk_caller_uniq");
      expect(
        mem1
          .listTaskLinks("tsk_caller_uniq")
          .some(
            (l) =>
              l.kind === "delegation" && l.targetId === "del_uniq" && l.relation === "delegates",
          ),
      ).toBe(true);

      // Case 2: 0 candidates + active O2 -> auto-backfilled caller task P
      const zeroActDel = mem1.getDelegation("del_zero_act");
      expect(zeroActDel?.callerTaskId).toBeTruthy();
      const backfillParent = mem1.getTask(zeroActDel!.callerTaskId!);
      expect(backfillParent?.autoCreated).toBe(true);
      expect(backfillParent?.autoCreateSource).toBe("delegation_caller_backfill");
      expect(backfillParent?.status).toBe("in_progress");
      expect(backfillParent?.ownerBotId).toBe("bot-a");
      expect(backfillParent?.requesterKind).toBe("member");
      expect(backfillParent?.requesterId).toBe("alice");
      expect(backfillParent?.title).toBe("Active orphan summary");
      expect(mem1.getTask("tsk_o2_zero_act")?.parentTaskId).toBe(backfillParent!.taskId);
      expect(mem1.getTask("tsk_o2_zero_act")?.rootTaskId).toBe(backfillParent!.taskId);
      const backfillLinks = mem1.listTaskLinks(backfillParent!.taskId);
      expect(
        backfillLinks.some(
          (l) => l.kind === "thread" && l.targetId === "thr_zero_active" && l.relation === "origin",
        ),
      ).toBe(true);
      expect(
        backfillLinks.some(
          (l) =>
            l.kind === "delegation" && l.targetId === "del_zero_act" && l.relation === "delegates",
        ),
      ).toBe(true);

      // Case 3: 0 candidates + terminal O2 -> untouched
      expect(mem1.getTask("tsk_o2_zero_done")?.parentTaskId).toBeNull();
      expect(mem1.getDelegation("del_zero_done")?.callerTaskId).toBeNull();

      // Case 4: >= 2 candidates ambiguous -> untouched
      expect(mem1.getTask("tsk_o2_ambig")?.parentTaskId).toBeNull();
      expect(mem1.getDelegation("del_ambig")?.callerTaskId).toBeNull();

      // Case 5: Class O1 unlinked -> untouched & queryable
      const o1Orphans = mem1.listOrphanDelegationsByCallerBotId("bot-a");
      expect(o1Orphans.map((d) => d.delegationId)).toEqual(["del_o1_orphan"]);

      const taskCount1 = mem1.listTasks({ includeClosed: true, limit: 200 }).totalCount;
      const linkCount1 = mem1.listTaskLinks(backfillParent!.taskId).length;
      mem1.close();

      // Re-open to verify migration/backfill idempotency
      const mem2 = new BotMemoryStore(s);
      expect(mem2.listTasks({ includeClosed: true, limit: 200 }).totalCount).toBe(taskCount1);
      expect(mem2.listTaskLinks(backfillParent!.taskId)).toHaveLength(linkCount1);
      expect(mem2.getTask("tsk_o2_uniq")?.parentTaskId).toBe("tsk_caller_uniq");
      expect(mem2.getTask("tsk_o2_ambig")?.parentTaskId).toBeNull();
      expect(mem2.getTask("tsk_o2_zero_done")?.parentTaskId).toBeNull();
      expect(mem2.listOrphanDelegationsByCallerBotId("bot-a").map((d) => d.delegationId)).toEqual([
        "del_o1_orphan",
      ]);
      mem2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports Batch 1 delegation caller read/write and settled-thread lookup helpers", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-mem-del-helpers-"));
    try {
      const s = new BotStore({ dataDir: dir });
      const mem = new BotMemoryStore(s);

      mem.createDelegation({
        delegationId: "del_q_1",
        callerAgentId: "ag_c",
        callerWorkspaceId: null,
        callerTitle: "Main",
        callerBotId: "bot-a",
        callerThreadId: "thr_c",
        callerTaskId: null,
        depth: 1,
        delegationChain: ["bot-a"],
        botId: "bot-b",
        botName: "Bot B",
        botThreadId: "thr_del_b",
        botAgentId: "ag_del_b",
        actorMemberId: "alice",
        taskSummary: "First attempt",
        intent: "task",
        mode: "async",
        status: "completed",
        verdict: "revise",
        resultSummary: "Need fixes",
        callbackDelivered: true,
        taskId: "tsk_b",
        createdAt: "2026-12-21T01:00:00.000Z",
        updatedAt: "2026-12-21T01:05:00.000Z",
        completedAt: "2026-12-21T01:05:00.000Z",
      });
      mem.createDelegation({
        delegationId: "del_q_2",
        callerAgentId: "ag_c",
        callerWorkspaceId: null,
        callerTitle: "Main",
        callerBotId: "bot-a",
        callerThreadId: "thr_c",
        callerTaskId: "tsk_p",
        depth: 2,
        delegationChain: ["bot-a", "bot-b"],
        botId: "bot-b",
        botName: "Bot B",
        botThreadId: "thr_del_b",
        botAgentId: "ag_del_b",
        actorMemberId: "alice",
        taskSummary: "Follow-up attempt",
        intent: "task",
        mode: "async",
        status: "failed",
        verdict: null,
        resultSummary: "Timed out",
        callbackDelivered: true,
        taskId: "tsk_b",
        createdAt: "2026-12-21T02:00:00.000Z",
        updatedAt: "2026-12-21T02:05:00.000Z",
        completedAt: "2026-12-21T02:05:00.000Z",
      });
      mem.createDelegation({
        delegationId: "del_q_orphan_old",
        callerAgentId: "ag_c",
        callerWorkspaceId: null,
        callerTitle: null,
        callerBotId: "bot-a",
        botId: "bot-b",
        botName: "Bot B",
        botThreadId: "thr_del_o1",
        botAgentId: "ag_del_o1",
        actorMemberId: "alice",
        taskSummary: "Older orphan",
        mode: "async",
        status: "completed",
        resultSummary: null,
        callbackDelivered: true,
        taskId: null,
        createdAt: "2026-12-21T00:10:00.000Z",
        updatedAt: "2026-12-21T00:12:00.000Z",
        completedAt: "2026-12-21T00:12:00.000Z",
      });
      mem.createDelegation({
        delegationId: "del_q_orphan_new",
        callerAgentId: "ag_c",
        callerWorkspaceId: null,
        callerTitle: null,
        callerBotId: "bot-a",
        botId: "bot-c",
        botName: "Bot C",
        botThreadId: "thr_del_o2",
        botAgentId: "ag_del_o2",
        actorMemberId: "alice",
        taskSummary: "Newer orphan",
        mode: "async",
        status: "completed",
        resultSummary: null,
        callbackDelivered: true,
        taskId: null,
        createdAt: "2026-12-21T03:10:00.000Z",
        updatedAt: "2026-12-21T03:12:00.000Z",
        completedAt: "2026-12-21T03:12:00.000Z",
      });

      expect(mem.getDelegation("del_q_1")?.callerThreadId).toBe("thr_c");
      expect(mem.getDelegation("del_q_1")?.callerTaskId).toBeNull();
      mem.setDelegationCallerTaskId("del_q_1", "tsk_p");
      expect(mem.getDelegation("del_q_1")?.callerTaskId).toBe("tsk_p");

      expect(mem.listDelegationsByTaskId("tsk_b").map((d) => d.delegationId)).toEqual([
        "del_q_1",
        "del_q_2",
      ]);
      expect(mem.listDelegationsByTaskIds(["tsk_b"]).get("tsk_b")).toHaveLength(2);
      expect(mem.listDelegationsByCallerTaskId("tsk_p").map((d) => d.delegationId)).toEqual([
        "del_q_1",
        "del_q_2",
      ]);
      expect(mem.listDelegationsByCallerTaskIds(["tsk_p"]).get("tsk_p")).toHaveLength(2);
      expect(mem.listOrphanDelegationsByCallerBotId("bot-a").map((d) => d.delegationId)).toEqual([
        "del_q_orphan_new",
        "del_q_orphan_old",
      ]);

      // Latest lookup includes settled (completed/failed) rows
      expect(mem.getLatestDelegationByBotThreadId("thr_del_b")?.delegationId).toBe("del_q_2");
      expect(mem.getLatestDelegationByBotThreadId("thr_del_b")?.depth).toBe(2);
      expect(mem.getLatestDelegationByBotAgentId("ag_del_b")?.delegationId).toBe("del_q_2");
      expect(mem.getLatestDelegationByBotThreadId("thr_missing")).toBeNull();
      mem.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates v12 bots.sqlite (with existing bot_emitted_pr_events rows) idempotently to v13", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-mem-v12-v13-"));
    try {
      const s = new BotStore({ dataDir: dir });
      fs.mkdirSync(s.botsRootDir, { recursive: true });
      const dbPath = path.join(s.botsRootDir, "bots.sqlite");
      const raw = new DatabaseSync(dbPath);
      raw.exec(`
        CREATE TABLE bot_threads (
          thread_id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          title TEXT NOT NULL,
          is_primary INTEGER NOT NULL DEFAULT 0,
          created_by_member_id TEXT,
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
        CREATE TABLE bot_trigger_runs (
          run_id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          source TEXT NOT NULL,
          trigger_id TEXT,
          status TEXT NOT NULL,
          summary TEXT NOT NULL,
          delivery TEXT,
          fallback_reason TEXT,
          thread_id TEXT,
          thread_title TEXT,
          agent_id TEXT,
          settlement_status TEXT,
          settled_at TEXT,
          notified_at TEXT,
          task_id TEXT,
          cooldown_key TEXT,
          created_at TEXT NOT NULL
        );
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
          prompt_preview TEXT NOT NULL DEFAULT '',
          result_summary TEXT,
          task_id TEXT,
          turn_id TEXT,
          queued_behind_turn_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        );
        CREATE TABLE bot_delegations (
          delegation_id TEXT PRIMARY KEY,
          caller_agent_id TEXT NOT NULL,
          caller_workspace_id TEXT,
          caller_title TEXT,
          caller_bot_id TEXT,
          depth INTEGER NOT NULL DEFAULT 0,
          delegation_chain TEXT NOT NULL DEFAULT '[]',
          bot_id TEXT NOT NULL,
          bot_name TEXT NOT NULL,
          bot_thread_id TEXT NOT NULL,
          bot_agent_id TEXT NOT NULL,
          actor_member_id TEXT,
          task_summary TEXT NOT NULL,
          intent TEXT NOT NULL DEFAULT 'task',
          mode TEXT NOT NULL,
          status TEXT NOT NULL,
          verdict TEXT,
          result_summary TEXT,
          callback_delivered INTEGER NOT NULL DEFAULT 0,
          callback_attempts INTEGER NOT NULL DEFAULT 0,
          callback_last_error TEXT,
          last_notified_task_status TEXT,
          task_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        );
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
        CREATE TABLE bot_task_links (
          link_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          target_id TEXT NOT NULL,
          host_id TEXT,
          workspace_id TEXT,
          target_bot_id TEXT,
          relation TEXT NOT NULL DEFAULT 'executes',
          label TEXT,
          created_at TEXT NOT NULL,
          last_terminal_at TEXT,
          UNIQUE(task_id, kind, target_id)
        );
        CREATE TABLE bot_emitted_pr_events (
          pr_key TEXT PRIMARY KEY,
          canonical_url TEXT NOT NULL,
          workspace_id TEXT,
          agent_id TEXT,
          turn_id TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX idx_bot_emitted_pr_events_created_at
          ON bot_emitted_pr_events(created_at);
        INSERT INTO bot_emitted_pr_events (
          pr_key, canonical_url, workspace_id, agent_id, turn_id, created_at
        ) VALUES (
          'git.team.local:org/app#64',
          'https://git.team.local/org/app/pulls/64',
          'ws_64',
          'ag_64',
          't_64',
          '2026-12-21T12:00:00.000Z'
        );
        INSERT INTO bot_threads (
          thread_id, bot_id, agent_id, title, is_primary, created_by_member_id, created_at, last_activity_at, kind
        ) VALUES (
          'thr_v12_caller', 'bot-a', 'ag_v12_caller', 'Caller v12', 1, 'alice',
          '2026-12-21T00:00:00.000Z', '2026-12-21T01:00:00.000Z', 'human'
        );
        INSERT INTO bot_tasks (
          task_id, root_task_id, parent_task_id, title, status, owner_bot_id, source_thread_id, created_at, updated_at
        ) VALUES (
          'tsk_v12_keep', 'tsk_v12_keep', NULL, 'V12 Root Task', 'in_progress', 'bot-a', 'thr_v12_caller',
          '2026-12-21T00:05:00.000Z', '2026-12-21T00:05:00.000Z'
        );
        INSERT INTO bot_delegations (
          delegation_id, caller_agent_id, caller_bot_id, bot_id, bot_name, bot_thread_id, bot_agent_id,
          actor_member_id, task_summary, mode, status, task_id, created_at, updated_at
        ) VALUES (
          'del_v12_keep', 'ag_v12_caller', 'bot-a', 'bot-b', 'Bot B', 'thr_v12_b', 'ag_v12_b',
          'alice', 'Legacy v12 unlinked', 'async', 'completed', NULL,
          '2026-12-21T00:10:00.000Z', '2026-12-21T00:15:00.000Z'
        );
        PRAGMA user_version = 12;
      `);
      raw.close();

      // First open: upgrades v12 -> v13
      const mem1 = new BotMemoryStore(s);
      expect(mem1.hasEmittedPrEvent("git.team.local:org/app#64")).toBe(true);
      expect(
        mem1.deliveryGate.claimEmittedPrEvent({
          prKey: "git.team.local:org/app#64",
          canonicalUrl: "https://git.team.local/org/app/pulls/64",
          nowIso: "2026-12-21T13:00:00.000Z",
        }),
      ).toBe(false);
      expect(mem1.getDelegation("del_v12_keep")?.callerThreadId).toBe("thr_v12_caller");
      const taskCount1 = mem1.listTasks({ includeClosed: true, limit: 200 }).totalCount;
      const delCount1 = mem1.listOrphanDelegationsByCallerBotId("bot-a").length;
      expect(taskCount1).toBe(1);
      expect(delCount1).toBe(1);
      mem1.close();

      const checkDb1 = new DatabaseSync(dbPath);
      expect(
        (checkDb1.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version,
      ).toBe(17);
      const delCols = (
        checkDb1.prepare(`PRAGMA table_info(bot_delegations)`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(delCols).toEqual(expect.arrayContaining(["caller_thread_id", "caller_task_id"]));
      const allIndexes = (
        checkDb1.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as Array<{
          name: string;
        }>
      ).map((r) => r.name);
      expect(allIndexes).toEqual(
        expect.arrayContaining([
          "idx_bot_tasks_requester_status",
          "idx_bot_task_links_relation_target_bot",
          "idx_bot_delegations_task_created",
          "idx_bot_delegations_caller_task",
          "idx_bot_delegations_caller_bot_orphan",
          "idx_bot_emitted_pr_events_created_at",
        ]),
      );
      checkDb1.close();

      // Second open: idempotent
      const mem2 = new BotMemoryStore(new BotStore({ dataDir: dir }));
      expect(mem2.hasEmittedPrEvent("git.team.local:org/app#64")).toBe(true);
      expect(mem2.getDelegation("del_v12_keep")?.callerThreadId).toBe("thr_v12_caller");
      expect(mem2.listTasks({ includeClosed: true, limit: 200 }).totalCount).toBe(taskCount1);
      expect(mem2.listOrphanDelegationsByCallerBotId("bot-a")).toHaveLength(delCount1);
      mem2.close();

      const checkDb2 = new DatabaseSync(dbPath);
      expect(
        (checkDb2.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version,
      ).toBe(17);
      const prRowCount = (
        checkDb2.prepare(`SELECT COUNT(*) AS cnt FROM bot_emitted_pr_events`).get() as {
          cnt: number;
        }
      ).cnt;
      expect(prRowCount).toBe(1);
      checkDb2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("indexes bot_threads(agent_id) and returns only unique matches from getUniqueThreadByAgentId", () => {
    const baseThread = {
      isPrimary: false,
      kind: "human" as const,
      titleSource: "user" as const,
      createdByMemberId: "alice",
      createdAt: "2026-12-22T00:00:00.000Z",
      lastActivityAt: "2026-12-22T00:01:00.000Z",
    };

    memoryStore.upsertThread({
      ...baseThread,
      threadId: "thr_unique",
      botId: "bot-a",
      agentId: "ag_unique",
      title: "Unique Thread",
    });
    memoryStore.upsertThread({
      ...baseThread,
      threadId: "thr_same_bot_1",
      botId: "bot-a",
      agentId: "ag_same_bot_dup",
      title: "Same Bot Dup 1",
    });
    memoryStore.upsertThread({
      ...baseThread,
      threadId: "thr_same_bot_2",
      botId: "bot-a",
      agentId: "ag_same_bot_dup",
      title: "Same Bot Dup 2",
    });
    memoryStore.upsertThread({
      ...baseThread,
      threadId: "thr_cross_bot_1",
      botId: "bot-a",
      agentId: "ag_cross_bot_dup",
      title: "Cross Bot Dup 1",
    });
    memoryStore.upsertThread({
      ...baseThread,
      threadId: "thr_cross_bot_2",
      botId: "bot-b",
      agentId: "ag_cross_bot_dup",
      title: "Cross Bot Dup 2",
    });

    expect(memoryStore.getUniqueThreadByAgentId("ag_unique")?.threadId).toBe("thr_unique");
    expect(memoryStore.getUniqueThreadByAgentId("  ag_unique  ")?.threadId).toBe("thr_unique");
    expect(memoryStore.getUniqueThreadByAgentId("")).toBeNull();
    expect(memoryStore.getUniqueThreadByAgentId("   ")).toBeNull();
    expect(memoryStore.getUniqueThreadByAgentId("ag_missing")).toBeNull();
    expect(memoryStore.getUniqueThreadByAgentId("ag_same_bot_dup")).toBeNull();
    expect(memoryStore.getUniqueThreadByAgentId("ag_cross_bot_dup")).toBeNull();

    const dbPath = path.join(store.botsRootDir, "bots.sqlite");
    const db = new DatabaseSync(dbPath);
    const indexes = (
      db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as Array<{
        name: string;
      }>
    ).map((r) => r.name);
    db.close();
    expect(indexes).toContain("idx_bot_threads_agent_id");
  });

  it("excludes del_nt_* delegations from listOrphanDelegationsByCallerBotId", () => {
    const store = new BotStore({ dataDir: path.join(tmpDir, "nt-orphan") });
    const memoryStore = new BotMemoryStore(store);
    const nowIso = "2026-12-23T06:00:00.000Z";
    const base = {
      callerAgentId: "ag_caller_nt",
      callerWorkspaceId: "ws_1",
      callerTitle: "Caller",
      callerBotId: "bot-a",
      botId: "bot-b",
      botName: "Bot B",
      botThreadId: "thr_b",
      botAgentId: "ag_b",
      actorMemberId: "jerry",
      taskSummary: "Notice",
      intent: "task" as const,
      mode: "async" as const,
      status: "completed" as const,
      verdict: null,
      resultSummary: "ok",
      callbackDelivered: true,
      taskId: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      completedAt: nowIso,
    };
    memoryStore.createDelegation({ ...base, delegationId: "del_legacy_orphan" });
    memoryStore.createDelegation({ ...base, delegationId: "delXntY_not_prefix" });
    memoryStore.createDelegation({ ...base, delegationId: "del_nt_notice_1" });

    expect(
      new Set(memoryStore.listOrphanDelegationsByCallerBotId("bot-a").map((d) => d.delegationId)),
    ).toEqual(new Set(["del_legacy_orphan", "delXntY_not_prefix"]));
    memoryStore.close();
  });

  it("filters listOrphanDelegationWrapperTasks by latest settled delegation, completed_at cutoff, verdict, timeout, and active status", () => {
    const store = new BotStore({ dataDir: path.join(tmpDir, "orp-wrapper") });
    const memoryStore = new BotMemoryStore(store);
    const cutoffIso = "2026-12-23T05:00:00.000Z";
    const oldIso = "2026-12-23T04:00:00.000Z";
    const exactIso = "2026-12-23T05:00:00.000Z";
    const recentIso = "2026-12-23T05:30:00.000Z";

    const makeWrapper = (
      taskId: string,
      overrides?: Partial<Parameters<typeof memoryStore.createTask>[0]>,
    ) =>
      memoryStore.createTask({
        taskId,
        title: `Task ${taskId}`,
        ownerBotId: "bot-b",
        status: "in_progress",
        autoCreated: true,
        autoCreateSource: "delegation",
        nowIso: oldIso,
        ...overrides,
      });

    const addDel = (
      delegationId: string,
      taskId: string,
      overrides?: Partial<Parameters<typeof memoryStore.createDelegation>[0]>,
    ) =>
      memoryStore.createDelegation({
        delegationId,
        callerAgentId: "ag_caller",
        callerWorkspaceId: "ws_1",
        callerTitle: "Caller",
        callerBotId: "bot-a",
        botId: "bot-b",
        botName: "Bot B",
        botThreadId: "thr_b",
        botAgentId: "ag_b",
        actorMemberId: "jerry",
        taskSummary: "Work",
        intent: "task",
        mode: "async",
        status: "completed",
        verdict: null,
        resultSummary: "done",
        callbackDelivered: true,
        taskId,
        createdAt: oldIso,
        updatedAt: oldIso,
        completedAt: oldIso,
        ...overrides,
      });

    // Eligible: old completed (null verdict) & exact cutoff (approve verdict)
    makeWrapper("tsk_elig_null");
    addDel("del_elig_null", "tsk_elig_null", { completedAt: oldIso });
    makeWrapper("tsk_elig_approve");
    addDel("del_elig_approve", "tsk_elig_approve", { completedAt: exactIso, verdict: "approve" });

    // Excluded: recent completed (> cutoff)
    makeWrapper("tsk_recent");
    addDel("del_recent", "tsk_recent", { completedAt: recentIso });

    // Excluded: null or empty completed_at (must NOT fall back to created_at)
    makeWrapper("tsk_null_comp");
    addDel("del_null_comp", "tsk_null_comp", {
      completedAt: null,
      updatedAt: oldIso,
      createdAt: oldIso,
    });
    makeWrapper("tsk_empty_comp");
    addDel("del_empty_comp", "tsk_empty_comp", {
      completedAt: "   ",
      updatedAt: oldIso,
      createdAt: oldIso,
    });

    // Excluded: blocking verdicts & 2h timeout summary
    makeWrapper("tsk_revise");
    addDel("del_revise", "tsk_revise", { verdict: "revise" });
    makeWrapper("tsk_escalate");
    addDel("del_escalate", "tsk_escalate", { verdict: "escalate_to_user" });
    makeWrapper("tsk_timeout");
    addDel("del_timeout", "tsk_timeout", {
      resultSummary: "TIMEOUT: still in progress\nTask ID: tsk_timeout",
    });

    // Excluded: older completed shadowed by newer failed/canceled settled row
    makeWrapper("tsk_newer_failed");
    addDel("del_old_ok_1", "tsk_newer_failed", { completedAt: "2026-12-23T03:00:00.000Z" });
    addDel("del_new_fail", "tsk_newer_failed", { status: "failed", completedAt: oldIso });

    makeWrapper("tsk_newer_canceled");
    addDel("del_old_ok_2", "tsk_newer_canceled", { completedAt: "2026-12-23T03:00:00.000Z" });
    addDel("del_new_cancel", "tsk_newer_canceled", { status: "canceled", completedAt: oldIso });

    // Excluded: active delegation exists
    makeWrapper("tsk_active_del");
    addDel("del_settled_ok", "tsk_active_del", { completedAt: oldIso });
    addDel("del_still_running", "tsk_active_del", { status: "running", completedAt: null });

    // Excluded: non-wrapper / wrong source / non-in_progress status / owner mismatch
    makeWrapper("tsk_manual", { autoCreated: false });
    addDel("del_manual", "tsk_manual", { completedAt: oldIso });
    makeWrapper("tsk_backfill", { autoCreateSource: "delegation_caller_backfill" });
    addDel("del_backfill", "tsk_backfill", { completedAt: oldIso });
    makeWrapper("tsk_waiting", { status: "waiting" });
    addDel("del_waiting", "tsk_waiting", { completedAt: oldIso });
    makeWrapper("tsk_owner_mismatch", { ownerBotId: "bot-other" });
    addDel("del_owner_mismatch", "tsk_owner_mismatch", { botId: "bot-b", completedAt: oldIso });

    const hits = memoryStore.listOrphanDelegationWrapperTasks({
      cutoffCompletedAtIso: cutoffIso,
      limit: 50,
    });
    expect(hits.map((h) => h.task.taskId)).toEqual(["tsk_elig_null", "tsk_elig_approve"]);
    expect(hits.map((h) => h.delegation.delegationId)).toEqual([
      "del_elig_null",
      "del_elig_approve",
    ]);
    expect(memoryStore.listOrphanDelegationWrapperTasks({ cutoffCompletedAtIso: "   " })).toEqual(
      [],
    );
    expect(
      memoryStore.listOrphanDelegationWrapperTasks({ cutoffCompletedAtIso: cutoffIso, limit: 1 }),
    ).toHaveLength(1);
    expect(
      memoryStore
        .listOrphanDelegationWrapperTasks({
          cutoffCompletedAtIso: cutoffIso,
          limit: 10,
          cursor: { completedAt: oldIso, taskId: "tsk_elig_null" },
        })
        .map((h) => h.task.taskId),
    ).toEqual(["tsk_elig_approve"]);
    memoryStore.close();
  });

  it("migrates prefix-free thr_del_* and legacy Delegate · threads and derives concise orphan backfill titles", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-mem-concise-mig-"));
    try {
      const s = new BotStore({ dataDir: dir });
      fs.mkdirSync(s.botsRootDir, { recursive: true });
      const dbPath = path.join(s.botsRootDir, "bots.sqlite");
      const rawDb = new DatabaseSync(dbPath);
      rawDb.exec(`
        CREATE TABLE bot_threads (
          thread_id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          title TEXT NOT NULL,
          is_primary INTEGER NOT NULL DEFAULT 0,
          created_by_member_id TEXT,
          created_at TEXT NOT NULL,
          last_activity_at TEXT NOT NULL,
          archived_at TEXT,
          last_turn_stop_kind TEXT,
          last_turn_completed_at TEXT,
          last_turn_asks_user INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE bot_delegations (
          delegation_id TEXT PRIMARY KEY,
          caller_agent_id TEXT NOT NULL,
          caller_workspace_id TEXT,
          caller_title TEXT,
          caller_bot_id TEXT,
          depth INTEGER NOT NULL DEFAULT 0,
          delegation_chain TEXT NOT NULL DEFAULT '[]',
          bot_id TEXT NOT NULL,
          bot_name TEXT NOT NULL,
          bot_thread_id TEXT NOT NULL,
          bot_agent_id TEXT NOT NULL,
          actor_member_id TEXT,
          task_summary TEXT NOT NULL,
          intent TEXT NOT NULL DEFAULT 'task',
          mode TEXT NOT NULL,
          status TEXT NOT NULL,
          verdict TEXT,
          result_summary TEXT,
          callback_delivered INTEGER NOT NULL DEFAULT 0,
          callback_attempts INTEGER NOT NULL DEFAULT 0,
          callback_last_error TEXT,
          last_notified_task_status TEXT,
          task_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        );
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
        CREATE TABLE bot_task_links (
          link_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          target_id TEXT NOT NULL,
          host_id TEXT,
          workspace_id TEXT,
          target_bot_id TEXT,
          relation TEXT NOT NULL DEFAULT 'executes',
          label TEXT,
          created_at TEXT NOT NULL,
          last_terminal_at TEXT,
          UNIQUE(task_id, kind, target_id)
        );
        CREATE TABLE bot_task_events (
          event_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          event_kind TEXT NOT NULL,
          actor_kind TEXT NOT NULL,
          actor_id TEXT,
          from_status TEXT,
          to_status TEXT,
          from_bot_id TEXT,
          to_bot_id TEXT,
          summary TEXT NOT NULL,
          detail_json TEXT,
          created_at TEXT NOT NULL
        );

        INSERT INTO bot_threads VALUES
          ('thr_del_concise_a', 'bot-a', 'ag_a1', '修复登录超时', 0, 'alice', '2026-12-20T00:00:00.000Z', '2026-12-20T00:01:00.000Z', NULL, NULL, NULL, 0),
          ('thr_del_caller_prefix', 'bot-a', 'ag_a2', 'Delegate · Old Caller · Audit', 0, 'alice', '2026-12-20T00:00:00.000Z', '2026-12-20T00:02:00.000Z', NULL, NULL, NULL, 0),
          ('thr_del_caller_child_fb', 'bot-a', 'ag_a3', 'Delegate · Fallback Caller', 0, 'alice', '2026-12-20T00:00:00.000Z', '2026-12-20T00:02:30.000Z', NULL, NULL, NULL, 0),
          ('thr_legacy_prefix_only', 'bot-b', 'ag_b1', 'Delegate · Legacy Bot · Check', 0, 'alice', '2026-12-20T00:00:00.000Z', '2026-12-20T00:03:00.000Z', NULL, NULL, NULL, 0);

        INSERT INTO bot_tasks (task_id, root_task_id, parent_task_id, title, status, owner_bot_id, source_thread_id, created_at, updated_at) VALUES
          ('tsk_child_md', 'tsk_child_md', NULL, 'Child Task Fallback', 'in_progress', 'bot-b', 'thr_b_md', '2026-12-20T00:10:00.000Z', '2026-12-20T00:10:00.000Z'),
          ('tsk_child_noise', 'tsk_child_noise', NULL, 'Concise Child Fallback Title', 'in_progress', 'bot-b', 'thr_b_noise', '2026-12-20T00:11:00.000Z', '2026-12-20T00:11:00.000Z'),
          ('tsk_child_fb', 'tsk_child_fb', NULL, '## Fallback From Child Task', 'in_progress', 'bot-b', 'thr_b_fb', '2026-12-20T00:12:00.000Z', '2026-12-20T00:12:00.000Z');

        INSERT INTO bot_delegations (
          delegation_id, caller_agent_id, caller_bot_id, bot_id, bot_name, bot_thread_id, bot_agent_id,
          actor_member_id, task_summary, mode, status, task_id, created_at, updated_at
        ) VALUES
          ('del_md', 'ag_a2', 'bot-a', 'bot-b', 'Bot B', 'thr_b_md', 'ag_b_md', 'alice', '## [P0] 修复 \`team_bot_delegate\` 超时。补充单测', 'async', 'running', 'tsk_child_md', '2026-12-20T00:10:00.000Z', '2026-12-20T00:10:00.000Z'),
          ('del_noise', 'ag_a1', 'bot-a', 'bot-b', 'Bot B', 'thr_b_noise', 'ag_b_noise', 'alice', '---', 'async', 'running', 'tsk_child_noise', '2026-12-20T00:11:00.000Z', '2026-12-20T00:11:00.000Z'),
          ('del_child_fb', 'ag_a3', 'bot-a', 'bot-b', 'Bot B', 'thr_b_fb', 'ag_b_fb', 'alice', '---', 'async', 'running', 'tsk_child_fb', '2026-12-20T00:12:00.000Z', '2026-12-20T00:12:00.000Z');

        PRAGMA user_version = 11;
      `);
      rawDb.close();

      const mem = new BotMemoryStore(s);
      expect(mem.getThread("thr_del_concise_a")?.kind).toBe("delegation");
      expect(mem.getThread("thr_del_caller_prefix")?.kind).toBe("delegation");
      expect(mem.getThread("thr_del_caller_child_fb")?.kind).toBe("delegation");
      expect(mem.getThread("thr_legacy_prefix_only")?.kind).toBe("delegation");

      // del_md has caller thread titled "Delegate · ..." -> derives concise title from task_summary
      const delMd = mem.getDelegation("del_md")!;
      expect(delMd.callerTaskId).toBeTruthy();
      expect(mem.getTask(delMd.callerTaskId!)?.title).toBe("P0 修复 team_bot_delegate 超时");

      // del_noise has caller thread titled "修复登录超时" (non-default) -> preserves caller thread title
      const delNoise = mem.getDelegation("del_noise")!;
      expect(delNoise.callerTaskId).toBeTruthy();
      expect(mem.getTask(delNoise.callerTaskId!)?.title).toBe("修复登录超时");

      // del_child_fb has caller thread titled "Delegate · ..." & noise task_summary -> falls back to childTask.title
      const delChildFb = mem.getDelegation("del_child_fb")!;
      expect(delChildFb.callerTaskId).toBeTruthy();
      expect(mem.getTask(delChildFb.callerTaskId!)?.title).toBe("Fallback From Child Task");
      mem.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("initializes fresh bots.sqlite at v16 with discrete delegation columns, migrates v15 idempotently, and enforces discrete-first read precedence with legacy fallback", () => {
    // 1. Fresh DB straight to v16
    const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-mem-fresh-v16-"));
    try {
      const freshStore = new BotStore({ dataDir: freshDir });
      const freshMem = new BotMemoryStore(freshStore);
      freshMem.close();

      const freshDb = new DatabaseSync(path.join(freshStore.botsRootDir, "bots.sqlite"), {
        readOnly: true,
      });
      expect(
        (freshDb.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version,
      ).toBe(17);
      const colRows = freshDb.prepare(`PRAGMA table_info(bot_delegations)`).all() as Array<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
      }>;
      const colByName = new Map(colRows.map((c) => [c.name, c]));
      expect(colByName.get("outcome_kind")).toMatchObject({
        type: "TEXT",
        notnull: 0,
        dflt_value: null,
      });
      expect(colByName.get("callback_retryability")).toMatchObject({
        type: "TEXT",
        notnull: 0,
        dflt_value: null,
      });
      expect(colByName.get("callback_delivered_at")).toMatchObject({
        type: "TEXT",
        notnull: 0,
        dflt_value: null,
      });
      expect(colByName.get("callback_next_retry_at")).toMatchObject({
        type: "TEXT",
        notnull: 0,
        dflt_value: null,
      });
      expect(colByName.get("sync_fallback")).toMatchObject({
        type: "INTEGER",
        notnull: 1,
        dflt_value: "0",
      });
      freshDb.close();
    } finally {
      fs.rmSync(freshDir, { recursive: true, force: true });
    }

    // 2. v15 -> v16 migration backfill & double-open idempotency
    const migDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-mem-v15-v16-"));
    try {
      const migStore = new BotStore({ dataDir: migDir });
      fs.mkdirSync(migStore.botsRootDir, { recursive: true });
      const dbPath = path.join(migStore.botsRootDir, "bots.sqlite");
      const raw = new DatabaseSync(dbPath);
      raw.exec(`
        CREATE TABLE bot_delegations (
          delegation_id TEXT PRIMARY KEY,
          caller_agent_id TEXT NOT NULL,
          caller_workspace_id TEXT,
          caller_title TEXT,
          caller_bot_id TEXT,
          caller_thread_id TEXT,
          caller_task_id TEXT,
          depth INTEGER NOT NULL DEFAULT 0,
          delegation_chain TEXT NOT NULL DEFAULT '[]',
          bot_id TEXT NOT NULL,
          bot_name TEXT NOT NULL,
          bot_thread_id TEXT NOT NULL,
          bot_agent_id TEXT NOT NULL,
          actor_member_id TEXT,
          task_summary TEXT NOT NULL,
          intent TEXT NOT NULL DEFAULT 'task',
          mode TEXT NOT NULL,
          status TEXT NOT NULL,
          verdict TEXT,
          result_summary TEXT,
          callback_delivered INTEGER NOT NULL DEFAULT 0,
          callback_attempts INTEGER NOT NULL DEFAULT 0,
          callback_last_error TEXT,
          last_notified_task_status TEXT,
          task_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        );
        INSERT INTO bot_delegations (
          delegation_id, caller_agent_id, bot_id, bot_name, bot_thread_id, bot_agent_id,
          task_summary, intent, mode, status, result_summary, callback_delivered,
          callback_attempts, callback_last_error, created_at, updated_at, completed_at
        ) VALUES
          ('del_v15_timeout', 'ag_c', 'b1', 'Bot 1', 'thr_1', 'ag_b1', 'Long job', 'task', 'async', 'completed', 'TIMEOUT: still in progress\nTask ID: tsk_1', 1, 1, NULL, '2026-12-20T00:00:00.000Z', '2026-12-20T02:00:00.000Z', '2026-12-20T02:00:00.000Z'),
          ('del_v15_perm', 'ag_c', 'b1', 'Bot 1', 'thr_2', 'ag_b2', 'Perm fail', 'task', 'async', 'completed', 'Done', 0, 1, '[permanent] Agent not found', '2026-12-20T00:00:00.000Z', '2026-12-20T00:05:00.000Z', '2026-12-20T00:05:00.000Z'),
          ('del_v15_retry', 'ag_c', 'b1', 'Bot 1', 'thr_3', 'ag_b3', 'Transient', 'task', 'async', 'completed', 'Done', 0, 1, 'connection closed', '2026-12-20T00:00:00.000Z', '2026-12-20T00:05:00.000Z', '2026-12-20T00:05:00.000Z');
        PRAGMA user_version = 15;
      `);
      raw.close();

      const mem1 = new BotMemoryStore(migStore);
      expect(mem1.getDelegation("del_v15_timeout")?.outcomeKind).toBe("timeout");
      expect(mem1.getDelegation("del_v15_perm")?.callbackRetryability).toBe("permanent");
      expect(mem1.getDelegation("del_v15_retry")?.callbackRetryability).toBeNull();
      expect(mem1.getDelegation("del_v15_timeout")?.syncFallback).toBe(false);
      // listUndeliveredTerminalDelegations excludes permanent backfilled row
      expect(
        mem1
          .listUndeliveredTerminalDelegations({ maxAttempts: 5, limit: 20 })
          .map((d) => d.delegationId),
      ).toEqual(["del_v15_retry"]);
      mem1.close();

      // Re-open (2nd pass) -> idempotent
      const mem2 = new BotMemoryStore(new BotStore({ dataDir: migDir }));
      expect(mem2.getDelegation("del_v15_timeout")?.outcomeKind).toBe("timeout");
      expect(mem2.getDelegation("del_v15_perm")?.callbackRetryability).toBe("permanent");
      expect(mem2.getDelegation("del_v15_retry")?.callbackRetryability).toBeNull();

      // Discrete callback_retryability takes precedence over legacy prefix; legacy prefix fallback still works when retryability IS NULL
      mem2.createDelegation({
        delegationId: "del_disc_perm",
        callerAgentId: "ag_c",
        callerWorkspaceId: null,
        callerTitle: null,
        botId: "b1",
        botName: "Bot 1",
        botThreadId: "thr_dp",
        botAgentId: "ag_dp",
        actorMemberId: "alice",
        taskSummary: "Discrete permanent without prefix",
        intent: "task",
        mode: "async",
        status: "completed",
        verdict: null,
        resultSummary: "Done",
        callbackDelivered: false,
        callbackAttempts: 1,
        callbackLastError: "Agent not found",
        callbackRetryability: "permanent",
        createdAt: "2026-12-20T01:00:00.000Z",
        updatedAt: "2026-12-20T01:01:00.000Z",
        completedAt: "2026-12-20T01:01:00.000Z",
      });
      mem2.createDelegation({
        delegationId: "del_legacy_perm_null_col",
        callerAgentId: "ag_c",
        callerWorkspaceId: null,
        callerTitle: null,
        botId: "b1",
        botName: "Bot 1",
        botThreadId: "thr_lp",
        botAgentId: "ag_lp",
        actorMemberId: "alice",
        taskSummary: "Legacy prefix without retryability",
        intent: "task",
        mode: "async",
        status: "completed",
        verdict: null,
        resultSummary: "Done",
        callbackDelivered: false,
        callbackAttempts: 1,
        callbackLastError: "[permanent] Agent archived",
        callbackRetryability: null,
        createdAt: "2026-12-20T01:02:00.000Z",
        updatedAt: "2026-12-20T01:03:00.000Z",
        completedAt: "2026-12-20T01:03:00.000Z",
      });
      mem2.createDelegation({
        delegationId: "del_disc_retryable_override",
        callerAgentId: "ag_c",
        callerWorkspaceId: null,
        callerTitle: null,
        botId: "b1",
        botName: "Bot 1",
        botThreadId: "thr_dr",
        botAgentId: "ag_dr",
        actorMemberId: "alice",
        taskSummary: "Discrete retryable overrides text",
        intent: "task",
        mode: "async",
        status: "completed",
        verdict: null,
        resultSummary: "Done",
        callbackDelivered: false,
        callbackAttempts: 1,
        callbackLastError: "[permanent] literal text but retryable",
        callbackRetryability: "retryable",
        createdAt: "2026-12-20T01:04:00.000Z",
        updatedAt: "2026-12-20T01:05:00.000Z",
        completedAt: "2026-12-20T01:05:00.000Z",
      });
      expect(
        mem2
          .listUndeliveredTerminalDelegations({ maxAttempts: 5, limit: 20 })
          .map((d) => d.delegationId),
      ).toEqual(["del_v15_retry", "del_disc_retryable_override"]);

      // callback_delivered_at & callback_next_retry_at & sync_fallback lifecycle
      expect(mem2.markDelegationSyncFallback("del_v15_retry")).toBe(true);
      expect(mem2.markDelegationSyncFallback("del_v15_retry")).toBe(false);
      expect(mem2.getDelegation("del_v15_retry")?.syncFallback).toBe(true);
      expect(mem2.getDelegation("del_v15_retry")?.updatedAt).toBe("2026-12-20T00:05:00.000Z");

      expect(
        mem2.deliveryGate.claimDelegationDelivery("del_v15_retry", "2026-12-20T02:00:00.000Z"),
      ).toBe(true);
      expect(mem2.getDelegation("del_v15_retry")?.callbackDeliveredAt).toBe(
        "2026-12-20T02:00:00.000Z",
      );
      expect(
        mem2.deliveryGate.releaseDelegationDeliveryForRetry("del_v15_retry", {
          attempts: 2,
          lastError: "socket closed",
          retryability: "retryable",
          nextRetryAt: "2026-12-20T02:01:00.000Z",
          updatedAt: "2026-12-20T02:00:01.000Z",
        }),
      ).toBe(true);
      const released = mem2.getDelegation("del_v15_retry")!;
      expect(released.callbackDelivered).toBe(false);
      expect(released.callbackDeliveredAt).toBeNull();
      expect(released.callbackRetryability).toBe("retryable");
      expect(released.callbackNextRetryAt).toBe("2026-12-20T02:01:00.000Z");

      expect(
        mem2.deliveryGate.claimDelegationDelivery("del_v15_retry", "2026-12-20T02:01:05.000Z"),
      ).toBe(true);
      mem2.deliveryGate.recordDelegationDeliverySuccess("del_v15_retry", {
        attempts: 3,
        deliveredAt: "2026-12-20T02:01:06.000Z",
        updatedAt: "2026-12-20T02:01:06.000Z",
      });
      const succeeded = mem2.getDelegation("del_v15_retry")!;
      expect(succeeded.callbackDelivered).toBe(true);
      expect(succeeded.callbackDeliveredAt).toBe("2026-12-20T02:01:06.000Z");
      expect(succeeded.callbackLastError).toBeNull();
      expect(succeeded.callbackRetryability).toBeNull();
      expect(succeeded.callbackNextRetryAt).toBeNull();
      mem2.close();

      const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
      expect(
        (verifyDb.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version,
      ).toBe(17);
      expect(
        (verifyDb.prepare(`PRAGMA integrity_check`).get() as { integrity_check: string })
          .integrity_check,
      ).toBe("ok");
      verifyDb.close();
    } finally {
      fs.rmSync(migDir, { recursive: true, force: true });
    }
  });

  it("migrates legacy bot_threads without host_archived_at idempotently and clears it on reopen", () => {
    const migDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-host-arch-mig-"));
    try {
      const migStore = new BotStore({ dataDir: migDir });
      const dbPath = path.join(migStore.botsRootDir, "bots.sqlite");
      const rawDb = new DatabaseSync(dbPath);
      rawDb.exec(`
        CREATE TABLE bot_threads (
          thread_id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          title TEXT NOT NULL,
          is_primary INTEGER NOT NULL DEFAULT 0,
          created_by_member_id TEXT,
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
          created_at, last_activity_at, archived_at, archived_reason, kind
        ) VALUES
          ('thr_legacy_pending', 'bot-1', 'ag-1', 'Legacy pending', 0, 'jerry',
           '2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z',
           '2026-12-03T00:00:00.000Z', 'auto_stale', 'delegation'),
          ('thr_legacy_primary', 'bot-1', 'ag-2', 'Legacy primary', 1, 'jerry',
           '2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z',
           '2026-12-03T00:00:00.000Z', 'user', 'human'),
          ('thr_legacy_pinned', 'bot-1', 'ag-3', 'Legacy pinned', 0, 'jerry',
           '2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z',
           '2026-12-03T00:00:00.000Z', 'auto_stale', 'delegation');
        UPDATE bot_threads SET pinned_at = '2026-12-02T12:00:00.000Z' WHERE thread_id = 'thr_legacy_pinned';
      `);
      rawDb.close();

      const mem1 = new BotMemoryStore(migStore);
      // v5 migration normalizes dirty archived is_primary=1 rows to is_primary=0,
      // while pinned rows and archived_reason='user' rows remain strictly excluded.
      const pending = mem1.listThreadsPendingHostArchive({ limit: 10 });
      expect(pending.map((t) => t.threadId)).toEqual(["thr_legacy_pending"]);

      // Even if a user-archived row has host_archive_pending = 1, it is picked up for recovery;
      // otherwise archived_reason = 'user' is never returned.
      expect(mem1.markThreadHostArchivePending("thr_legacy_primary")).toBe(true);
      expect(mem1.getThreadHostArchivePending("thr_legacy_primary")).toBe(true);
      expect(mem1.listThreadsPendingHostArchive({ limit: 10 }).map((t) => t.threadId)).toEqual([
        "thr_legacy_pending",
        "thr_legacy_primary",
      ]);

      // Even if a row is forced to is_primary=1 with archived_at set after open, query excludes it.
      const postOpenDb = new DatabaseSync(dbPath);
      postOpenDb.exec(
        `UPDATE bot_threads SET is_primary = 1 WHERE thread_id = 'thr_legacy_primary'`,
      );
      postOpenDb.close();
      expect(mem1.listThreadsPendingHostArchive({ limit: 10 }).map((t) => t.threadId)).toEqual([
        "thr_legacy_pending",
      ]);
      // Next retry filtering moves deferred threads out of the queue until due.
      expect(
        mem1.setThreadHostArchiveNextRetryAt("thr_legacy_pending", "2099-01-01T00:00:00.000Z"),
      ).toBe(true);
      expect(
        mem1.listThreadsPendingHostArchive({ limit: 10, nowIso: "2026-12-04T00:00:00.000Z" }),
      ).toEqual([]);
      expect(
        mem1
          .listThreadsPendingHostArchive({ limit: 10, nowIso: "2099-01-01T00:00:00.000Z" })
          .map((t) => t.threadId),
      ).toEqual(["thr_legacy_pending"]);

      // markThreadHostArchived atomically sets host_archived_at, clears pending/retry,
      // and transitions archived_reason to 'paseo_archived'.
      expect(mem1.markThreadHostArchivePending("thr_legacy_pending")).toBe(true);
      expect(mem1.getThreadHostArchivedAt("thr_legacy_pending")).toBeNull();
      expect(mem1.markThreadHostArchived("thr_legacy_pending", "2026-12-04T00:00:00.000Z")).toBe(
        true,
      );
      expect(mem1.getThread("thr_legacy_pending")?.archivedReason).toBe("paseo_archived");
      expect(mem1.getThreadHostArchivePending("thr_legacy_pending")).toBe(false);
      expect(mem1.getThreadHostArchiveNextRetryAt("thr_legacy_pending")).toBeNull();
      expect(mem1.markThreadHostArchived("thr_legacy_pending", "2026-12-05T00:00:00.000Z")).toBe(
        false,
      );
      expect(mem1.listThreadsPendingHostArchive({ limit: 10 })).toEqual([]);

      // Reopen via reviveAutoStaleThread clears host_archived_at, pending, and next_retry_at
      mem1.setThreadArchived("thr_legacy_pending", false);
      mem1.setThreadArchived("thr_legacy_pending", true, "auto_stale");
      mem1.markThreadHostArchivePending("thr_legacy_pending");
      mem1.setThreadHostArchiveNextRetryAt("thr_legacy_pending", "2099-01-01T00:00:00.000Z");
      expect(mem1.reviveAutoStaleThread("thr_legacy_pending")).not.toBeNull();
      expect(mem1.getThreadHostArchivedAt("thr_legacy_pending")).toBeNull();
      expect(mem1.getThreadHostArchivePending("thr_legacy_pending")).toBe(false);
      expect(mem1.getThreadHostArchiveNextRetryAt("thr_legacy_pending")).toBeNull();

      // Re-archive + mark + reopen via reopenSoftArchivedThread clears all three columns
      mem1.setThreadArchived("thr_legacy_pending", true, "tasks_completed");
      mem1.markThreadHostArchivePending("thr_legacy_pending");
      mem1.setThreadHostArchiveNextRetryAt("thr_legacy_pending", "2099-01-01T00:00:00.000Z");
      expect(
        mem1.reopenSoftArchivedThread("thr_legacy_pending", {
          allowedReasons: ["tasks_completed"],
        }).reopened,
      ).toBe(true);
      expect(mem1.getThreadHostArchivedAt("thr_legacy_pending")).toBeNull();
      expect(mem1.getThreadHostArchivePending("thr_legacy_pending")).toBe(false);
      expect(mem1.getThreadHostArchiveNextRetryAt("thr_legacy_pending")).toBeNull();

      // Re-archive + mark + reopen via setThreadArchived(false) clears all three columns
      mem1.setThreadArchived("thr_legacy_pending", true, "user");
      mem1.markThreadHostArchivePending("thr_legacy_pending");
      mem1.setThreadHostArchiveNextRetryAt("thr_legacy_pending", "2099-01-01T00:00:00.000Z");
      mem1.setThreadArchived("thr_legacy_pending", false);
      expect(mem1.getThreadHostArchivedAt("thr_legacy_pending")).toBeNull();
      expect(mem1.getThreadHostArchivePending("thr_legacy_pending")).toBe(false);
      expect(mem1.getThreadHostArchiveNextRetryAt("thr_legacy_pending")).toBeNull();
      mem1.close();

      // Re-open store again to confirm migration is idempotent
      const mem2 = new BotMemoryStore(migStore);
      expect(mem2.getThreadHostArchivedAt("thr_legacy_pending")).toBeNull();
      mem2.close();
    } finally {
      fs.rmSync(migDir, { recursive: true, force: true });
    }
  });

  it("sets host_archive_pending=1 when archiving threads with reason='user' unless already host-archived", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-user-host-archive-"));
    try {
      const store = new BotStore({ dataDir: dir });
      const mem = new BotMemoryStore(store);
      try {
        store.upsertBot(
          makeBotDefinition({
            id: "bot-ua",
            name: "UA Bot",
            scope: "personal",
            ownerMemberId: "jerry",
          }),
        );
        const now = "2026-12-30T00:00:00.000Z";
        for (const id of ["thr_ua_set", "thr_ua_fallback", "thr_ua_batch", "thr_ua_done"]) {
          mem.upsertThread({
            threadId: id,
            botId: "bot-ua",
            agentId: `ag_${id}`,
            title: id,
            isPrimary: false,
            createdByMemberId: "jerry",
            createdAt: now,
            lastActivityAt: now,
          });
        }

        mem.setThreadArchived("thr_ua_set", true, "user", now);
        expect(mem.getThreadHostArchivePending("thr_ua_set")).toBe(true);

        mem.archiveThreadWithPrimaryFallback({
          botId: "bot-ua",
          threadId: "thr_ua_fallback",
          reason: "user",
          timestamp: now,
        });
        expect(mem.getThreadHostArchivePending("thr_ua_fallback")).toBe(true);

        const batchRes = mem.archiveThreadsBatch({
          botId: "bot-ua",
          threadIds: ["thr_ua_batch"],
          reason: "user",
          timestamp: now,
        });
        expect(batchRes.archivedThreadIds).toEqual(["thr_ua_batch"]);
        expect(mem.getThreadHostArchivePending("thr_ua_batch")).toBe(true);

        expect(
          mem
            .listThreadsPendingHostArchive({ limit: 20, nowIso: "2026-12-30T01:00:00.000Z" })
            .map((t) => t.threadId)
            .sort(),
        ).toEqual(["thr_ua_batch", "thr_ua_fallback", "thr_ua_set"]);

        // Already host-archived thread must stay host_archive_pending=0 on repeated user archive
        mem.setThreadArchived("thr_ua_done", true, "user", now);
        expect(mem.markThreadHostArchived("thr_ua_done", now)).toBe(true);
        expect(mem.getThreadHostArchivePending("thr_ua_done")).toBe(false);
        mem.setThreadArchived("thr_ua_done", true, "user", "2026-12-30T00:05:00.000Z");
        expect(mem.getThreadHostArchivePending("thr_ua_done")).toBe(false);
      } finally {
        mem.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("guards archive writes against dual memory/MEMORY.md while preserving reads, deletes, and valid archive/core writes", async () => {
    const botId = "guard-mem-bot";
    store.ensureBotDir(botId, "# Soul", "# Core Memory\n");
    const tools = memoryStore.createBotMemoryTools(botId, DEFAULT_BOT_MEMORY_POLICY);
    const readTool = tools.find((t) => t.name === "bot_memory_read")!;
    const writeTool = tools.find((t) => t.name === "bot_memory_write")!;
    const mockContext = {
      agent: {
        id: "ag_guard",
        workspaceId: null,
        parentAgentId: null,
        provider: "claude",
        cwd: store.resolveBotDir(botId),
        title: "Guard",
        background: false,
        metadata: {},
      },
      paseo: {} as PluginHookContext["paseo"],
      signal: new AbortController().signal,
    };

    const blockedPaths = [
      "MEMORY.md",
      "memory.md",
      "MEMORY",
      "memory/MEMORY.md",
      "memory/memory.md",
      "memory/Memory.md",
      "memory/./MEMORY.md",
      "memory//MEMORY.md",
    ];
    for (const relPath of blockedPaths) {
      expect(() => store.writeArchiveMemory(botId, relPath, "dual copy")).toThrow(
        'Use target="core" to write root MEMORY.md (cannot write archive copy at memory/MEMORY.md).',
      );
      const res = await writeTool.execute(
        { target: "archive", relPath, mode: "append", content: "dual copy" },
        mockContext,
      );
      expect(res.isError).toBe(true);
      expect(res.text).toBe(
        'Use target="core" to write root MEMORY.md (cannot write archive copy at memory/MEMORY.md).',
      );
    }

    // Valid archive paths and omitted relPath default daily append remain functional
    const dailyRes = await writeTool.execute(
      {
        target: "archive",
        relPath: "memory/daily/2026-12-30.md",
        mode: "replace",
        content: "Daily note entry.",
      },
      mockContext,
    );
    expect(dailyRes.isError).toBeUndefined();
    expect(store.readArchiveMemory(botId, "memory/daily/2026-12-30.md")?.content).toContain(
      "Daily note entry.",
    );

    const topicRes = await writeTool.execute(
      {
        target: "archive",
        relPath: "memory/topics/foo.md",
        mode: "replace",
        content: "Topic foo entry.",
      },
      mockContext,
    );
    expect(topicRes.isError).toBeUndefined();
    expect(store.readArchiveMemory(botId, "memory/topics/foo.md")?.content).toContain(
      "Topic foo entry.",
    );

    const todayRel = `memory/daily/${new Date().toISOString().slice(0, 10)}.md`;
    const defaultRes = await writeTool.execute(
      { target: "archive", mode: "append", content: "Omitted relPath daily entry." },
      mockContext,
    );
    expect(defaultRes.isError).toBeUndefined();
    expect((defaultRes.structuredContent as { relPath: string }).relPath).toBe(todayRel);
    expect(store.readArchiveMemory(botId, todayRel)?.content).toContain(
      "Omitted relPath daily entry.",
    );

    // Core memory write still writes root MEMORY.md
    const coreRes = await writeTool.execute(
      { target: "core", mode: "replace", content: "# Root Core Updated" },
      mockContext,
    );
    expect(coreRes.isError).toBeUndefined();
    expect(store.readCoreMemory(botId).content).toContain("# Root Core Updated");

    // Pre-existing legacy memory/MEMORY.md remains readable and deletable for cleanup
    const legacyPath = path.join(store.resolveBotMemoryDir(botId), "MEMORY.md");
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
    fs.writeFileSync(legacyPath, "# Legacy Archive Copy\n", "utf8");

    expect(store.readArchiveMemory(botId, "memory/MEMORY.md")?.content).toBe(
      "# Legacy Archive Copy\n",
    );
    const readLegacy = await readTool.execute({ relPath: "memory/MEMORY.md" }, mockContext);
    expect(readLegacy.isError).toBeUndefined();
    expect(readLegacy.text).toBe("# Legacy Archive Copy\n");

    expect(store.deleteArchiveMemory(botId, "memory/MEMORY.md")).toBe(true);
    expect(store.readArchiveMemory(botId, "memory/MEMORY.md")).toBeNull();
    expect(store.readCoreMemory(botId).content).toContain("# Root Core Updated");

    // Tool description clarifies target="core" vs default archive daily append
    expect(writeTool.description).toContain('target="core"');
    expect(writeTool.description).toContain("memory/daily/YYYY-MM-DD.md");
  });

  it("skips unchanged docs in syncBotMemoryIndex while syncing adds, updates, deletes, and missing FTS rows", () => {
    const botId = "sync-skip-bot";
    store.ensureBotDir(botId, "# Soul", "Core anchor token: core_keep_v1.");
    store.writeArchiveMemory(
      botId,
      "memory/topics/alpha.md",
      "Alpha original token: alpha_old_token.",
    );
    store.writeArchiveMemory(botId, "memory/topics/beta.md", "Beta steady token: beta_keep_token.");

    const dbPath = path.join(store.botsRootDir, "bots.sqlite");
    const inspectDb = new DatabaseSync(dbPath);
    try {
      // Initial sync populates both tables.
      memoryStore.syncBotMemoryIndex(botId);

      const docsCount = (
        inspectDb
          .prepare(`SELECT COUNT(*) AS cnt FROM bot_memory_docs WHERE bot_id = ?`)
          .get(botId) as { cnt: number }
      ).cnt;
      const ftsCount = (
        inspectDb
          .prepare(`SELECT COUNT(*) AS cnt FROM bot_memory_fts WHERE bot_id = ?`)
          .get(botId) as { cnt: number }
      ).cnt;
      expect(docsCount).toBe(3);
      expect(ftsCount).toBe(3);

      // Steady-state resync must skip re-indexing and archive file reads.
      const indexSpy = vi.spyOn(memoryStore, "indexMemoryDoc");
      const readArchiveSpy = vi.spyOn(store, "readArchiveMemory");
      memoryStore.syncBotMemoryIndex(botId);
      expect(indexSpy).toHaveBeenCalledTimes(0);
      expect(readArchiveSpy).toHaveBeenCalledTimes(0);

      // 1) New document is indexed immediately and searchable.
      store.writeArchiveMemory(
        botId,
        "memory/topics/gamma.md",
        "Gamma fresh token: gamma_new_token.",
      );
      const gammaHits = memoryStore.searchMemory(botId, "gamma_new_token", 10);
      expect(gammaHits.map((h) => h.relPath)).toEqual(["memory/topics/gamma.md"]);
      expect(indexSpy).toHaveBeenCalledTimes(1);
      expect(indexSpy).toHaveBeenCalledWith(
        botId,
        "memory/topics/gamma.md",
        expect.stringContaining("gamma_new_token"),
        expect.any(String),
      );
      indexSpy.mockClear();

      // 2) Modified document (changed content and bytes) updates index: new term hits, old term misses.
      store.writeArchiveMemory(
        botId,
        "memory/topics/alpha.md",
        "Alpha updated content with much longer phrase: alpha_v2_token.",
      );
      expect(memoryStore.searchMemory(botId, "alpha_v2_token", 10).map((h) => h.relPath)).toEqual([
        "memory/topics/alpha.md",
      ]);
      expect(memoryStore.searchMemory(botId, "alpha_old_token", 10)).toEqual([]);
      expect(indexSpy).toHaveBeenCalledTimes(1);
      indexSpy.mockClear();

      // 2b) Same-byte overwrite with bumped mtime also updates index.
      const betaPath = path.join(store.resolveBotDir(botId), "memory/topics/beta.md");
      const prevBetaStat = fs.statSync(betaPath);
      const replacementBeta = "Beta steady token: beta_v2xy_token.";
      expect(Buffer.byteLength(replacementBeta, "utf8")).toBe(
        Buffer.byteLength("Beta steady token: beta_keep_token.", "utf8"),
      );
      fs.writeFileSync(betaPath, replacementBeta, "utf8");
      const nextTime = new Date(prevBetaStat.mtimeMs + 100);
      fs.utimesSync(betaPath, nextTime, nextTime);
      expect(memoryStore.searchMemory(botId, "beta_v2xy_token", 10).map((h) => h.relPath)).toEqual([
        "memory/topics/beta.md",
      ]);
      expect(memoryStore.searchMemory(botId, "beta_keep_token", 10)).toEqual([]);
      expect(indexSpy).toHaveBeenCalledTimes(1);
      indexSpy.mockClear();

      // 3) Deleted document is removed from both bot_memory_docs and bot_memory_fts.
      store.deleteArchiveMemory(botId, "memory/topics/gamma.md");
      memoryStore.syncBotMemoryIndex(botId);
      expect(memoryStore.searchMemory(botId, "gamma_new_token", 10)).toEqual([]);
      expect(
        inspectDb
          .prepare(`SELECT 1 FROM bot_memory_docs WHERE bot_id = ? AND rel_path = ?`)
          .get(botId, "memory/topics/gamma.md"),
      ).toBeUndefined();
      expect(
        inspectDb
          .prepare(`SELECT 1 FROM bot_memory_fts WHERE bot_id = ? AND rel_path = ?`)
          .get(botId, "memory/topics/gamma.md"),
      ).toBeUndefined();
      expect(indexSpy).toHaveBeenCalledTimes(0);

      // 4) Missing row in bot_memory_fts triggers repair on sync.
      inspectDb
        .prepare(`DELETE FROM bot_memory_fts WHERE bot_id = ? AND rel_path = ?`)
        .run(botId, "memory/topics/alpha.md");
      const repairedHits = memoryStore.searchMemory(botId, "alpha_v2_token", 10);
      expect(repairedHits.map((h) => h.relPath)).toEqual(["memory/topics/alpha.md"]);
      const repairedFtsCount = (
        inspectDb
          .prepare(`SELECT COUNT(*) AS cnt FROM bot_memory_fts WHERE bot_id = ?`)
          .get(botId) as { cnt: number }
      ).cnt;
      expect(repairedFtsCount).toBe(3);

      // After repair, steady-state sync skips everything again.
      indexSpy.mockClear();
      readArchiveSpy.mockClear();
      memoryStore.syncBotMemoryIndex(botId);
      expect(indexSpy).toHaveBeenCalledTimes(0);
      expect(readArchiveSpy).toHaveBeenCalledTimes(0);

      indexSpy.mockRestore();
      readArchiveSpy.mockRestore();
    } finally {
      inspectDb.close();
    }
  });

  it("creates bot_memory_fts with trigram tokenizer while keeping user_version at 17", () => {
    const dbPath = path.join(store.botsRootDir, "bots.sqlite");
    const inspectDb = new DatabaseSync(dbPath);
    try {
      const ftsMeta = inspectDb
        .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bot_memory_fts'`)
        .get() as { sql?: string } | undefined;
      expect(ftsMeta?.sql).toMatch(/tokenize\s*=\s*['"]?trigram['"]?/i);

      const versionRow = inspectDb.prepare(`PRAGMA user_version`).get() as { user_version: number };
      expect(versionRow.user_version).toBe(17);
    } finally {
      inspectDb.close();
    }
  });

  it("rebuilds legacy unicode61 bot_memory_fts into trigram on startup without losing rows and skips rebuild on steady reopen", () => {
    const botId = "legacy-fts-bot";
    store.ensureBotDir(botId, "# Soul", "Legacy core memory mentioning OCR and 智会值守.");
    store.writeArchiveMemory(
      botId,
      "memory/topics/legacy.md",
      "废弃智会值守并入 OPS，保留 core-vue 与 m26-ts 历史记录。",
    );
    memoryStore.syncBotMemoryIndex(botId);
    memoryStore.close();

    const dbPath = path.join(store.botsRootDir, "bots.sqlite");
    const legacyDb = new DatabaseSync(dbPath);
    try {
      // Simulate pre-PR-4 unicode61 virtual table (no tokenize='trigram') at user_version 17.
      legacyDb.exec(`DROP TABLE IF EXISTS bot_memory_fts;`);
      legacyDb.exec(`
        CREATE VIRTUAL TABLE bot_memory_fts
        USING fts5(bot_id UNINDEXED, rel_path, content);
      `);
      legacyDb.exec(`
        INSERT INTO bot_memory_fts (bot_id, rel_path, content)
        SELECT bot_id, rel_path, content FROM bot_memory_docs;
      `);
      legacyDb.exec(`PRAGMA user_version = 17;`);
    } finally {
      legacyDb.close();
    }

    // Reopen triggers automatic rebuild from bot_memory_docs inside one transaction.
    memoryStore = new BotMemoryStore(store);

    const checkDb = new DatabaseSync(dbPath);
    try {
      const ftsMeta = checkDb
        .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bot_memory_fts'`)
        .get() as { sql?: string } | undefined;
      expect(ftsMeta?.sql).toMatch(/tokenize\s*=\s*['"]?trigram['"]?/i);

      const docsCount = (
        checkDb
          .prepare(`SELECT COUNT(*) AS cnt FROM bot_memory_docs WHERE bot_id = ?`)
          .get(botId) as { cnt: number }
      ).cnt;
      const ftsCount = (
        checkDb
          .prepare(`SELECT COUNT(*) AS cnt FROM bot_memory_fts WHERE bot_id = ?`)
          .get(botId) as { cnt: number }
      ).cnt;
      expect(docsCount).toBe(2);
      expect(ftsCount).toBe(2);

      // Middle CJK substring now hits immediately without needing a resync.
      expect(memoryStore.searchMemory(botId, "智会值守", 10).map((h) => h.relPath)).toEqual(
        expect.arrayContaining(["MEMORY.md", "memory/topics/legacy.md"]),
      );

      // Insert a sentinel row only in bot_memory_fts to prove steady reopen does NOT drop+rebuild.
      checkDb
        .prepare(`INSERT INTO bot_memory_fts (bot_id, rel_path, content) VALUES (?, ?, ?)`)
        .run("__sentinel__", "sentinel.md", "keep_me_across_reopen");
    } finally {
      checkDb.close();
    }

    memoryStore.close();
    memoryStore = new BotMemoryStore(store);

    const verifyDb = new DatabaseSync(dbPath);
    try {
      const sentinel = verifyDb
        .prepare(`SELECT rel_path FROM bot_memory_fts WHERE bot_id = ?`)
        .get("__sentinel__") as { rel_path?: string } | undefined;
      expect(sentinel?.rel_path).toBe("sentinel.md");
    } finally {
      verifyDb.close();
    }
  });

  it("supports trigram recall, short-token LIKE, mixed queries, special chars, and FTS error fallback", () => {
    const botId = "trigram-recall-bot";
    store.ensureBotDir(botId, "# Soul", "通用记忆索引说明：OCR 网关受到并发与限制策略保护。");
    store.writeArchiveMemory(
      botId,
      "memory/topics/ops.md",
      "变更记录：废弃智会值守并入 OPS；前端仓 core-vue，工具 m26-ts。",
    );
    store.writeArchiveMemory(
      botId,
      "memory/topics/quota.md",
      "受大模型提供商并行能力限制，夜间批量 OCR 任务需要控制并发数量。",
    );
    store.writeArchiveMemory(
      botId,
      "memory/topics/special.md",
      '字面特殊字符：100% 匹配，标识 foo_bar，引用 "quoted"，路径 a\\b，缩写 it\'s。',
    );
    store.writeArchiveMemory(
      botId,
      "memory/topics/noise.md",
      "普通文本：1000 匹配，标识 fooxbar，引用 quoted，路径 ab，缩写 its。",
    );

    // English case-insensitive & hyphenated identifiers.
    expect(memoryStore.searchMemory(botId, "ocr", 10).map((h) => h.relPath)).toEqual(
      expect.arrayContaining(["MEMORY.md", "memory/topics/quota.md"]),
    );
    expect(memoryStore.searchMemory(botId, "core-vue", 10).map((h) => h.relPath)).toEqual([
      "memory/topics/ops.md",
    ]);
    expect(memoryStore.searchMemory(botId, "m26-ts", 10).map((h) => h.relPath)).toEqual([
      "memory/topics/ops.md",
    ]);

    // Chinese prefix, suffix, and infix substrings.
    expect(
      memoryStore.searchMemory(botId, "受大模型提供商并行能力限制", 10).map((h) => h.relPath),
    ).toEqual(["memory/topics/quota.md"]);
    expect(memoryStore.searchMemory(botId, "并行能力限制", 10).map((h) => h.relPath)).toEqual([
      "memory/topics/quota.md",
    ]);
    expect(memoryStore.searchMemory(botId, "智会值守", 10).map((h) => h.relPath)).toEqual([
      "memory/topics/ops.md",
    ]);

    // 2-character CJK tokens (pure LIKE branch).
    expect(memoryStore.searchMemory(botId, "值守", 10).map((h) => h.relPath)).toEqual([
      "memory/topics/ops.md",
    ]);
    expect(memoryStore.searchMemory(botId, "并发", 10).map((h) => h.relPath)).toEqual(
      expect.arrayContaining(["MEMORY.md", "memory/topics/quota.md"]),
    );
    expect(memoryStore.searchMemory(botId, "限制", 10).map((h) => h.relPath)).toEqual(
      expect.arrayContaining(["MEMORY.md", "memory/topics/quota.md"]),
    );
    expect(memoryStore.searchMemory(botId, "记忆", 10).map((h) => h.relPath)).toEqual([
      "MEMORY.md",
    ]);

    // Mixed query: >=3 codepoint FTS token + <3 codepoint LIKE tokens.
    const mixedHits = memoryStore.searchMemory(botId, "OCR 并发 限制", 10);
    expect(mixedHits.map((h) => h.relPath)).toEqual(
      expect.arrayContaining(["MEMORY.md", "memory/topics/quota.md"]),
    );
    expect(mixedHits.every((h) => h.snippet.length > 0)).toBe(true);

    // Special characters must not throw or act as wildcards.
    expect(memoryStore.searchMemory(botId, "100%", 10).map((h) => h.relPath)).toEqual([
      "memory/topics/special.md",
    ]);
    expect(memoryStore.searchMemory(botId, "foo_bar", 10).map((h) => h.relPath)).toEqual([
      "memory/topics/special.md",
    ]);
    expect(memoryStore.searchMemory(botId, '"quoted"', 10).map((h) => h.relPath)).toEqual([
      "memory/topics/special.md",
    ]);
    expect(memoryStore.searchMemory(botId, "a\\b", 10).map((h) => h.relPath)).toEqual([
      "memory/topics/special.md",
    ]);
    expect(memoryStore.searchMemory(botId, "it's", 10).map((h) => h.relPath)).toEqual([
      "memory/topics/special.md",
    ]);
    expect(memoryStore.searchMemory(botId, "%", 10).map((h) => h.relPath)).toEqual([
      "memory/topics/special.md",
    ]);
    expect(memoryStore.searchMemory(botId, "_", 10).map((h) => h.relPath)).toEqual([
      "memory/topics/special.md",
    ]);
    expect(memoryStore.searchMemory(botId, "\\", 10).map((h) => h.relPath)).toEqual([
      "memory/topics/special.md",
    ]);
    expect(memoryStore.searchMemory(botId, "% _", 10).map((h) => h.relPath)).toEqual([
      "memory/topics/special.md",
    ]);
    expect(memoryStore.searchMemory(botId, '"', 10).map((h) => h.relPath)).toEqual([
      "memory/topics/special.md",
    ]);
    expect(memoryStore.searchMemory(botId, "'", 10).map((h) => h.relPath)).toEqual([
      "memory/topics/special.md",
    ]);

    // Pure FTS failure falls back to per-token AND LIKE without throwing.
    const syncSpy = vi.spyOn(memoryStore, "syncBotMemoryIndex").mockImplementation(() => {});
    const dbPath = path.join(store.botsRootDir, "bots.sqlite");
    const dropDb = new DatabaseSync(dbPath);
    try {
      dropDb.exec(`DROP TABLE bot_memory_fts;`);
    } finally {
      dropDb.close();
    }
    try {
      const fallbackHits = memoryStore.searchMemory(botId, "OCR 并发 限制", 10);
      expect(fallbackHits.map((h) => h.relPath)).toEqual(
        expect.arrayContaining(["MEMORY.md", "memory/topics/quota.md"]),
      );
    } finally {
      syncSpy.mockRestore();
    }
  });

  it("enforces private memory isolation on both pure LIKE and mixed FTS+LIKE search branches", () => {
    const botId = "private-isolation-trigram-bot";
    store.ensureBotDir(botId, "# Soul", "共享规范：OCR 并发 限制说明。");
    store.writeArchiveMemory(
      botId,
      "memory/private/alice/secret.md",
      "私有笔记：alice 的 OCR 并发 限制与值守密码。",
    );
    store.writeArchiveMemory(
      botId,
      "memory/private/bob/secret.md",
      "私有笔记：bob 的 OCR 并发 限制与值守密码。",
    );

    // Pure LIKE branch ("值守"): shared context sees nothing private.
    expect(memoryStore.searchMemory(botId, "值守", 10)).toEqual([]);
    const aliceLike = memoryStore.searchMemory(botId, "值守", 10, {
      allowPrivate: true,
      memberId: "alice",
    });
    expect(aliceLike.map((h) => h.relPath)).toEqual(["memory/private/alice/secret.md"]);
    expect(aliceLike[0]?.snippet).toContain("值守");

    // Mixed FTS + LIKE branch ("OCR 并发 限制"): never leaks bob's or private notes to shared/alice.
    const sharedMixed = memoryStore.searchMemory(botId, "OCR 并发 限制", 10);
    expect(sharedMixed.map((h) => h.relPath)).toEqual(["MEMORY.md"]);

    const aliceMixed = memoryStore.searchMemory(botId, "OCR 并发 限制", 10, {
      allowPrivate: true,
      memberId: "alice",
    });
    expect(aliceMixed.map((h) => h.relPath).sort()).toEqual([
      "MEMORY.md",
      "memory/private/alice/secret.md",
    ]);
    expect(aliceMixed.every((h) => h.snippet.length > 0)).toBe(true);
  });

  it("scores memory paths and time decay accurately with safe fallback for invalid timestamps", () => {
    expect(memoryPathWeight("MEMORY.md")).toBe(3.0);
    expect(memoryPathWeight("memory/topics/deploy.md")).toBe(2.0);
    expect(memoryPathWeight("memory/daily/2026-12-30.md")).toBe(1.2);
    expect(memoryPathWeight("memory/learned-2026-12.md")).toBe(0.7);
    expect(memoryPathWeight("memory/digest-2026-12.md")).toBe(0.9);
    expect(memoryPathWeight("memory/private/alice/note.md")).toBe(0.9);

    const nowMs = Date.parse("2026-12-30T00:00:00.000Z");
    const freshScore = computeMemorySearchScore({
      relPath: "MEMORY.md",
      updatedAt: "2026-12-30T00:00:00.000Z",
      relevance: 2.0,
      nowMs,
    });
    expect(freshScore).toBeCloseTo(2.0 * 3.0 * 1.0, 6);

    const oldScore = computeMemorySearchScore({
      relPath: "MEMORY.md",
      updatedAt: "2026-11-30T00:00:00.000Z",
      relevance: 2.0,
      nowMs,
    });
    expect(oldScore).toBeCloseTo(2.0 * 3.0 * (0.6 + 0.4 * Math.exp(-1)), 6);

    const invalidScore = computeMemorySearchScore({
      relPath: "memory/topics/ops.md",
      updatedAt: "not-a-timestamp",
      relevance: 1.0,
      nowMs,
    });
    expect(invalidScore).toBeCloseTo(1.0 * 2.0 * 0.6, 6);
  });

  it("ranks FTS and LIKE hits by path weight and time decay while keeping empty query sorted by updatedAt", () => {
    const botId = "search-ranking-bot";
    const sharedText = "发布规则：deploygate 必须通过值守复核。";
    const now = new Date();
    const sixtyDaysAgo = new Date(now.getTime() - 60 * 86_400_000);
    const botDir = store.ensureBotDir(botId, "# Soul", sharedText);

    const setMtime = (relPath: string, date: Date) => {
      fs.utimesSync(path.join(botDir, relPath), date, date);
    };

    store.writeArchiveMemory(botId, "memory/topics/a.md", sharedText);
    store.writeArchiveMemory(botId, "memory/daily/2026-12-30.md", sharedText);
    store.writeArchiveMemory(botId, "memory/learned-2026-12.md", sharedText);
    store.writeArchiveMemory(botId, "memory/digest-2026-12.md", sharedText);

    // Same timestamp -> pure path weight ordering for both FTS and LIKE.
    for (const rel of [
      "MEMORY.md",
      "memory/topics/a.md",
      "memory/daily/2026-12-30.md",
      "memory/learned-2026-12.md",
      "memory/digest-2026-12.md",
    ]) {
      setMtime(rel, now);
    }

    const expectedOrder = [
      "MEMORY.md",
      "memory/topics/a.md",
      "memory/daily/2026-12-30.md",
      "memory/digest-2026-12.md",
      "memory/learned-2026-12.md",
    ];
    expect(memoryStore.searchMemory(botId, "deploygate", 10).map((h) => h.relPath)).toEqual(
      expectedOrder,
    );
    expect(memoryStore.searchMemory(botId, "值守", 10).map((h) => h.relPath)).toEqual(
      expectedOrder,
    );

    // Same path class: recent daily doc beats 60-day-old daily doc in both FTS and LIKE.
    store.writeArchiveMemory(botId, "memory/daily/2026-10-31.md", sharedText);
    setMtime("memory/daily/2026-10-31.md", sixtyDaysAgo);

    const ftsDaily = memoryStore
      .searchMemory(botId, "deploygate", 10)
      .filter((h) => h.relPath.startsWith("memory/daily/"))
      .map((h) => h.relPath);
    expect(ftsDaily).toEqual(["memory/daily/2026-12-30.md", "memory/daily/2026-10-31.md"]);

    const likeDaily = memoryStore
      .searchMemory(botId, "值守", 10)
      .filter((h) => h.relPath.startsWith("memory/daily/"))
      .map((h) => h.relPath);
    expect(likeDaily).toEqual(["memory/daily/2026-12-30.md", "memory/daily/2026-10-31.md"]);

    // Candidate pool: even with 20 newer daily docs, older MEMORY.md still ranks #1 with limit=3.
    const poolBotId = "search-ranking-pool-bot";
    const poolBotDir = store.ensureBotDir(poolBotId, "# Soul", "核心规范：poolterm 与值守。");
    fs.utimesSync(path.join(poolBotDir, "MEMORY.md"), sixtyDaysAgo, sixtyDaysAgo);
    for (let i = 0; i < 20; i += 1) {
      const rel = `memory/daily/2026-12-${String(i + 1).padStart(2, "0")}.md`;
      store.writeArchiveMemory(poolBotId, rel, "日志：poolterm poolterm 值守记录。");
      const docTime = new Date(now.getTime() - i * 3_600_000);
      fs.utimesSync(path.join(poolBotDir, rel), docTime, docTime);
    }

    expect(memoryStore.searchMemory(poolBotId, "poolterm", 3)[0]?.relPath).toBe("MEMORY.md");
    expect(memoryStore.searchMemory(poolBotId, "值守", 3)[0]?.relPath).toBe("MEMORY.md");

    // Empty query preserves updated_at DESC ordering (newest daily doc before old MEMORY.md).
    expect(memoryStore.searchMemory(poolBotId, "", 3)[0]?.relPath).toBe(
      "memory/daily/2026-12-01.md",
    );
  });

  it("centers snippet around the earliest matching token for non-adjacent multi-word queries", () => {
    const botId = "snippet-center-bot";
    const filler = "背景说明段落内容。".repeat(30); // > 240 chars before the match
    const doc = `${filler} 线上 OCR 服务需要关注 并发 阈值，超过 限制 会触发退避重试。`;
    store.ensureBotDir(botId, "# Soul", doc);

    const hits = memoryStore.searchMemory(botId, "OCR 并发 限制", 5);
    expect(hits).toHaveLength(1);
    const snippet = hits[0]!.snippet;
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet).toContain("OCR");
    expect(snippet).toContain("并发");
    expect(snippet).toContain("限制");
    expect(snippet).not.toContain(doc.slice(0, 60));
  });
});
