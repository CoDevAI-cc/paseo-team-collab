// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotStore, normalizeArchiveMemoryRelPath } from "../server/bot-store.js";
import { DEFAULT_BOT_MEMORY_POLICY } from "../shared/contracts.js";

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

    memoryStore.promotePrimaryThread("bot-a", "thr_2");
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
});
