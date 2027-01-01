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
  compareSyncCursors,
  type DispatchWithUsageRecord,
} from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import type { HubCredentials } from "../server/hub-credentials.js";
import {
  buildRecipeRunIngestItem,
  HUB_SYNC_STREAM_RECIPE_RUNS,
  HUB_UNSUPPORTED_RECIPE_NONE,
  HubRecipeRunsReporter,
  isSafeIdentifierToken,
  MAX_RECIPE_RUNS_INGEST_BATCH_SIZE,
  MAX_RECIPE_RUNS_INGEST_BODY_BYTES,
  packRecipeRunIngestBatches,
  parseRetryAfterMs,
  RECIPE_RUNS_INGEST_PATH,
  SAFE_RECIPE_RUNS_INGEST_BODY_BYTES,
  sanitizeIsoTimestamp,
  UNASSIGNED_RECIPE_ID,
  type RecipeRunIngestItem,
} from "../server/hub-recipe-runs-reporter.js";
import { UsageLedger } from "../server/usage-ledger.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

const FAKE_CREDENTIAL = "cdah_env_super_secret_ingest_token_987654";
const TEST_HUB: HubCredentials = {
  hubUrl: "https://hub.example.test",
  envCredential: FAKE_CREDENTIAL,
  envId: 42,
  envSlug: "m4-dev",
};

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

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

function makeOkBody(
  results: Array<
    | { index: number; dispatchId: string; status: "inserted" | "updated" | "duplicate" }
    | {
        index: number;
        dispatchId: string;
        status: "conflict" | "rejected";
        code: string;
        error: string;
      }
  >,
) {
  let inserted = 0;
  let updated = 0;
  let duplicate = 0;
  let conflict = 0;
  let rejected = 0;
  const full = results.map((r) => {
    if (r.status === "inserted") {
      inserted += 1;
      return { ...r, runId: 100 + r.index, droppedUnsafeTagCount: 0 };
    }
    if (r.status === "updated") {
      updated += 1;
      return { ...r, runId: 200 + r.index, droppedUnsafeTagCount: 0 };
    }
    if (r.status === "duplicate") {
      duplicate += 1;
      return { ...r, runId: 300 + r.index, droppedUnsafeTagCount: 0 };
    }
    if (r.status === "conflict") {
      conflict += 1;
      return r;
    }
    rejected += 1;
    return r;
  });
  return {
    ok: true,
    envId: TEST_HUB.envId,
    envSlug: TEST_HUB.envSlug,
    summary: { total: full.length, inserted, updated, duplicate, conflict, rejected },
    results: full,
  };
}

function setupStores() {
  const dataDir = createTempDir("team-collab-p3-3a-");
  const botStore = new BotStore({ dataDir });
  const memoryStore = new BotMemoryStore(botStore);
  const usageLedger = new UsageLedger({ dataDir });
  const bot = makeBotDefinition({
    id: "bot-cto",
    scope: "team",
    ownerMemberId: "jerry",
    teamSlug: "platform",
  });
  botStore.upsertBot(bot);
  return { dataDir, botStore, memoryStore, usageLedger, bot };
}

function makeSampleItem(index: number, missTags: string[] | null = null): RecipeRunIngestItem {
  return {
    dispatchId: `dsp_${index}`,
    scope: "host",
    teamSlug: null,
    sourceBotId: "bot-cto",
    targetBotId: null,
    recipeKind: "formal",
    recipeId: "code-review",
    recipeVersion: "v1",
    recipeDigest: null,
    dispatchStatus: "completed",
    modelTier: "review",
    reviewScore: missTags ? 80 : null,
    reviewOutcome: missTags ? "rework" : null,
    missTags,
    usageJoinQuality: "unlinked",
    usageJoinSource: null,
    usage: null,
    dispatchedAt: "2026-12-30T00:00:00.000Z",
    completedAt: "2026-12-30T00:01:00.000Z",
    reviewedAt: missTags ? "2026-12-30T00:02:00.000Z" : null,
  };
}

describe("hub-recipe-runs-reporter (P3-3a)", () => {
  it("migrates bots.sqlite to v21 with hub_sync_state table", () => {
    const { memoryStore, usageLedger, botStore } = setupStores();
    expect(BOT_MEMORY_SCHEMA_VERSION).toBe(21);
    const db = new DatabaseSync(path.join(botStore.botsRootDir, "bots.sqlite"), { readOnly: true });
    try {
      const ver = (db.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version;
      expect(ver).toBe(21);
      const tbl = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'hub_sync_state'")
        .get() as { name?: string } | undefined;
      expect(tbl?.name).toBe("hub_sync_state");
    } finally {
      db.close();
    }
    memoryStore.close();
    usageLedger.close();
  });

  it("packs batches <= 100 items and < 256 KiB UTF-8, skipping oversized single items without stalling", () => {
    const many = Array.from({ length: 105 }, (_, i) => makeSampleItem(i));
    const countPacked = packRecipeRunIngestBatches(many);
    expect(countPacked.oversized).toHaveLength(0);
    expect(countPacked.batches).toHaveLength(2);
    expect(countPacked.batches[0]!.items).toHaveLength(MAX_RECIPE_RUNS_INGEST_BATCH_SIZE);
    expect(countPacked.batches[1]!.items).toHaveLength(5);

    // Multi-byte UTF-8 splitting close to maxBytes
    const cjkTag = "中".repeat(60); // 180 UTF-8 bytes each
    const utf8Items = Array.from({ length: 10 }, (_, i) => makeSampleItem(i, [cjkTag, cjkTag]));
    const bytePacked = packRecipeRunIngestBatches(utf8Items, { maxBytes: 2_000 });
    expect(bytePacked.batches.length).toBeGreaterThan(1);
    for (const batch of bytePacked.batches) {
      expect(batch.byteLength).toBeLessThanOrEqual(2_000);
      expect(Buffer.byteLength(batch.body, "utf8")).toBe(batch.byteLength);
    }

    // Oversized single item skipped while remaining items stay batched
    const normalA = makeSampleItem(1);
    const huge = makeSampleItem(2, ["汉".repeat(120_000)]);
    const normalB = makeSampleItem(3);
    const overPacked = packRecipeRunIngestBatches([normalA, huge, normalB]);
    expect(overPacked.oversized).toHaveLength(1);
    expect(overPacked.oversized[0]!.dispatchId).toBe("dsp_2");
    expect(overPacked.oversized[0]!.byteLength).toBeGreaterThan(SAFE_RECIPE_RUNS_INGEST_BODY_BYTES);
    expect(overPacked.batches).toHaveLength(1);
    expect(overPacked.batches[0]!.items.map((x) => x.dispatchId)).toEqual(["dsp_1", "dsp_3"]);
  });

  it("enforces exact vs unlinked usage contract, sanitizes provider/model tokens, and drops private fields", () => {
    const digest = crypto.createHash("sha256").update("v2").digest("hex");
    const baseDispatch = {
      dispatchId: "dsp_priv_1",
      sourceBotId: "bot-cto",
      sourceThreadId: "thr_1",
      targetAgentId: "ag_1",
      workspaceId: "ws_1",
      action: "create" as const,
      status: "completed" as const,
      notifyOnComplete: true,
      callbackDelivered: true,
      callbackDeliveredAt: null,
      callbackAttempts: 1,
      callbackLastError: null,
      callbackRetryability: null,
      callbackNextRetryAt: null,
      promptPreview: "SECRET PROMPT /Users/jerry/.ssh/id_rsa MEMORY.md",
      resultSummary: "SECRET RESULT USER.md profiles/bot-cto",
      taskId: "tsk_1",
      turnId: "turn_1",
      queuedBehindTurnId: null,
      recipeId: "adhoc:QuickCheck",
      recipeVersion: "v99", // must be forced null for adhoc:*
      recipeDigest: digest,
      modelTier: "REVIEW",
      reviewScore: 92,
      reviewOutcome: "pass" as const,
      missTags: [
        "ok_tag",
        "MEMORY.md leak",
        "USER.md",
        "profiles/bot-cto",
        "%55%53%45%52%2Emd",
        "50%..profiles%2Falice",
        FAKE_CREDENTIAL,
      ],
      hubReportedAt: null,
      targetServerId: null,
      originServerId: null,
      createdAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-30T00:02:00.000Z",
      completedAt: "2026-12-30T00:01:30.000Z",
    };

    const exactRow: DispatchWithUsageRecord = {
      dispatch: baseDispatch,
      joinQuality: "exact",
      joinSource: "dispatch_id",
      usage: {
        turnCount: 2,
        provider: "bad provider with space", // invalid token -> null
        model: "//bad//model", // invalid token -> null
        durationMs: 1234,
        inputTokens: 500,
        cachedInputTokens: 100,
        outputTokens: 200,
        costUsd: 0.0125,
        toolCallCount: 4,
      },
    };
    const exactBuilt = buildRecipeRunIngestItem(exactRow, {
      scope: "team",
      ownerMemberId: "jerry",
      teamSlug: "platform",
    });
    expect(exactBuilt.ok).toBe(true);
    if (exactBuilt.ok) {
      expect(exactBuilt.item.recipeId).toBe("adhoc:quickcheck");
      expect(exactBuilt.item.recipeVersion).toBeNull();
      expect(exactBuilt.item.modelTier).toBe("review");
      expect(exactBuilt.item.missTags).toEqual(["ok_tag"]);
      expect(exactBuilt.item.usageJoinQuality).toBe("exact");
      expect(exactBuilt.item.usageJoinSource).toBe("dispatch_id");
      expect(exactBuilt.item.usage).toEqual({
        turnCount: 2,
        provider: null,
        model: null,
        durationMs: 1234,
        inputTokens: 500,
        cachedInputTokens: 100,
        outputTokens: 200,
        costUsd: 0.0125,
        toolCallCount: 4,
      });
      const serialized = JSON.stringify(exactBuilt.item);
      for (const forbidden of [
        "env_id",
        "envId",
        "prompt_preview",
        "promptPreview",
        "result_summary",
        "resultSummary",
        "MEMORY.md",
        "USER.md",
        "profiles/",
        FAKE_CREDENTIAL,
      ]) {
        expect(serialized).not.toContain(forbidden);
      }
    }

    const unlinkedRow: DispatchWithUsageRecord = {
      dispatch: { ...baseDispatch, reviewScore: null, reviewOutcome: null, missTags: ["orphan"] },
      joinQuality: "unlinked",
      joinSource: "dispatch_id", // stale non-null must be forced null
      usage: {
        turnCount: 1,
        provider: "codex",
        model: "gpt-5",
        durationMs: 10,
        inputTokens: 1,
        cachedInputTokens: 0,
        outputTokens: 1,
        costUsd: 0.001,
        toolCallCount: 0,
      },
    };
    const unlinkedBuilt = buildRecipeRunIngestItem(unlinkedRow, null);
    expect(unlinkedBuilt.ok).toBe(true);
    if (unlinkedBuilt.ok) {
      expect(unlinkedBuilt.item.usageJoinQuality).toBe("unlinked");
      expect(unlinkedBuilt.item.usageJoinSource).toBeNull();
      expect(unlinkedBuilt.item.usage).toBeNull();
      // Unscored dispatch never sends non-empty missTags or reviewedAt
      expect(unlinkedBuilt.item.missTags).toBeNull();
      expect(unlinkedBuilt.item.reviewedAt).toBeNull();
    }
  });

  it("parses Retry-After as seconds and HTTP-date with bounded clamp", () => {
    const nowMs = Date.parse("2026-12-30T10:00:00.000Z");
    expect(parseRetryAfterMs("12", undefined, nowMs)).toBe(12_000);
    expect(parseRetryAfterMs("99999", undefined, nowMs)).toBe(15 * 60_000);
    expect(parseRetryAfterMs("0", undefined, nowMs)).toBe(1_000);
    expect(parseRetryAfterMs("Wed, 30 Dec 2026 10:00:45 GMT", undefined, nowMs)).toBe(45_000);
    expect(parseRetryAfterMs(null, 25, nowMs)).toBe(25_000);
    expect(parseRetryAfterMs("not-a-date", undefined, nowMs)).toBe(60_000);
  });

  it("silently skips when Hub credentials are missing or invalid without warning logs", async () => {
    const { botStore, memoryStore, usageLedger } = setupStores();
    memoryStore.createBotDispatch({
      dispatchId: "dsp_silent",
      sourceBotId: "bot-cto",
      targetAgentId: "ag_1",
      action: "create",
      recipeId: "code-review",
      recipeVersion: "v1",
    });
    memoryStore.updateBotDispatchStatus("dsp_silent", {
      status: "completed",
      completedAt: "2026-12-30T00:01:00.000Z",
    });
    const fetchMock = vi.fn<typeof fetch>();
    const warnMock = vi.fn<(msg: string) => void>();
    const reporter = new HubRecipeRunsReporter({
      botStore,
      memoryStore,
      usageLedger,
      loadCredentials: () => ({ ok: false, reason: "file_missing" }),
      fetchImpl: fetchMock,
      warn: warnMock,
    });
    const res = await reporter.flush(1_000);
    expect(res).toEqual({ status: "skipped", reason: "no_credentials" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warnMock).not.toHaveBeenCalled();
    memoryStore.close();
    usageLedger.close();
  });

  it("skips running dispatches, marks inserted/updated/duplicate, and suppresses conflict/rejected without loops", async () => {
    const { botStore, memoryStore, usageLedger } = setupStores();
    const createTerminal = (id: string) => {
      memoryStore.createBotDispatch({
        dispatchId: id,
        sourceBotId: "bot-cto",
        targetAgentId: `ag_${id}`,
        action: "create",
        recipeId: "code-review",
        recipeVersion: "v1",
      });
      memoryStore.updateBotDispatchStatus(id, {
        status: "completed",
        completedAt: "2026-12-30T00:01:00.000Z",
      });
    };

    memoryStore.createBotDispatch({
      dispatchId: "dsp_running",
      sourceBotId: "bot-cto",
      targetAgentId: "ag_run",
      action: "create",
      recipeId: "code-review",
      recipeVersion: "v1",
    });
    createTerminal("dsp_ins");
    createTerminal("dsp_upd");
    createTerminal("dsp_dup");
    createTerminal("dsp_conflict");
    createTerminal("dsp_rejected");

    const sentBodies: string[] = [];
    const authHeaders: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe(`${TEST_HUB.hubUrl}${RECIPE_RUNS_INGEST_PATH}`);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      authHeaders.push(headers.Authorization ?? "");
      sentBodies.push(String(init?.body ?? ""));
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { items: RecipeRunIngestItem[] };
      return jsonResponse(
        makeOkBody(
          parsed.items.map((item, index) => {
            if (item.dispatchId === "dsp_ins")
              return { index, dispatchId: item.dispatchId, status: "inserted" };
            if (item.dispatchId === "dsp_upd")
              return { index, dispatchId: item.dispatchId, status: "updated" };
            if (item.dispatchId === "dsp_dup")
              return { index, dispatchId: item.dispatchId, status: "duplicate" };
            if (item.dispatchId === "dsp_conflict") {
              return {
                index,
                dispatchId: item.dispatchId,
                status: "conflict",
                code: "SCORE_ALREADY_RECORDED",
                error: `echoed ${FAKE_CREDENTIAL}`,
              };
            }
            return {
              index,
              dispatchId: item.dispatchId,
              status: "rejected",
              code: "INVALID_FIELD",
              error: `echoed ${FAKE_CREDENTIAL}`,
            };
          }),
        ),
      );
    });

    const warnings: string[] = [];
    const reporter = new HubRecipeRunsReporter({
      botStore,
      memoryStore,
      usageLedger,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetchMock,
      warn: (msg) => warnings.push(msg),
    });

    const first = await reporter.flush(Date.parse("2026-12-30T01:00:00.000Z"));
    expect(first).toEqual({
      status: "ok",
      batchesSent: 1,
      markedReported: 3,
      conflicts: 1,
      rejected: 1,
      skippedOversized: 0,
    });
    expect(authHeaders[0]).toBe(`Bearer ${FAKE_CREDENTIAL}`);
    expect(sentBodies[0]).not.toContain("dsp_running");
    expect(memoryStore.getBotDispatch("dsp_ins")?.hubReportedAt).not.toBeNull();
    expect(memoryStore.getBotDispatch("dsp_upd")?.hubReportedAt).not.toBeNull();
    expect(memoryStore.getBotDispatch("dsp_dup")?.hubReportedAt).not.toBeNull();
    expect(memoryStore.getBotDispatch("dsp_conflict")?.hubReportedAt).toBeNull();
    expect(memoryStore.getBotDispatch("dsp_rejected")?.hubReportedAt).toBeNull();
    expect(warnings.length).toBe(2);
    for (const msg of warnings) {
      expect(msg).not.toContain(FAKE_CREDENTIAL);
    }

    // Second tick does NOT re-send unchanged conflict/rejected items
    const second = await reporter.flush(Date.parse("2026-12-30T01:01:00.000Z"));
    expect(second).toEqual({ status: "idle" });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Late score on previously reported dispatch resets hub_reported_at and triggers re-upload
    memoryStore.recordDispatchScore("dsp_ins", {
      reviewScore: 88,
      reviewOutcome: "pass",
      missTags: ["ok"],
    });
    fetchMock.mockImplementationOnce(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { items: RecipeRunIngestItem[] };
      expect(parsed.items.map((i) => i.dispatchId)).toEqual(["dsp_ins"]);
      expect(parsed.items[0]!.reviewScore).toBe(88);
      return jsonResponse(makeOkBody([{ index: 0, dispatchId: "dsp_ins", status: "updated" }]));
    });
    const third = await reporter.flush(Date.parse("2026-12-30T01:02:00.000Z"));
    expect(third).toMatchObject({ status: "ok", markedReported: 1 });
    expect(memoryStore.getBotDispatch("dsp_ins")?.hubReportedAt).not.toBeNull();

    memoryStore.close();
    usageLedger.close();
  });

  it("handles 429 Retry-After, 5xx/network exponential backoff, 401/403 redaction, and inFlight lock", async () => {
    const { botStore, memoryStore, usageLedger } = setupStores();
    memoryStore.createBotDispatch({
      dispatchId: "dsp_backoff",
      sourceBotId: "bot-cto",
      targetAgentId: "ag_b",
      action: "create",
      recipeId: "code-review",
      recipeVersion: "v1",
    });
    memoryStore.updateBotDispatchStatus("dsp_backoff", {
      status: "completed",
      completedAt: "2026-12-30T00:01:00.000Z",
    });

    const warnings: string[] = [];
    let mode: "429" | "500" | "network" | "401" | "hang" = "429";
    let releaseHang: (() => void) | null = null;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      if (mode === "429") {
        return jsonResponse(
          { ok: false, code: "RATE_LIMITED", error: "slow down", retry_after: 15 },
          429,
          { "Retry-After": "20" },
        );
      }
      if (mode === "500") {
        return jsonResponse({ ok: false, code: "INTERNAL_ERROR" }, 500);
      }
      if (mode === "401") {
        return jsonResponse({ ok: false, code: `UNAUTHORIZED_${FAKE_CREDENTIAL}` }, 401);
      }
      if (mode === "hang") {
        await new Promise<void>((resolve) => {
          releaseHang = resolve;
        });
        return jsonResponse(
          makeOkBody([{ index: 0, dispatchId: "dsp_backoff", status: "inserted" }]),
        );
      }
      throw new Error("ECONNRESET");
    });

    const reporter = new HubRecipeRunsReporter({
      botStore,
      memoryStore,
      usageLedger,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetchMock,
      warn: (msg) => warnings.push(msg),
    });

    const t0 = 1_000_000;
    const r429 = await reporter.flush(t0);
    expect(r429).toMatchObject({ status: "stopped", reason: "rate_limited", httpStatus: 429 });
    expect(reporter.getNextAttemptAtMs()).toBe(t0 + 20_000);
    expect(await reporter.flush(t0 + 5_000)).toEqual({
      status: "backoff",
      nextAttemptAtMs: t0 + 20_000,
    });

    mode = "500";
    const r500 = await reporter.flush(t0 + 20_000);
    expect(r500).toMatchObject({ status: "stopped", reason: "http_error", httpStatus: 500 });
    const backoff1 = reporter.getNextAttemptAtMs() - (t0 + 20_000);
    expect(backoff1).toBe(30_000);

    mode = "network";
    const rNet = await reporter.flush(t0 + 50_000);
    expect(rNet).toMatchObject({ status: "stopped", reason: "network" });
    const backoff2 = reporter.getNextAttemptAtMs() - (t0 + 50_000);
    expect(backoff2).toBe(60_000);

    mode = "401";
    const r401 = await reporter.flush(t0 + 110_000);
    expect(r401).toMatchObject({ status: "stopped", reason: "auth_error", httpStatus: 401 });
    for (const msg of warnings) {
      expect(msg).not.toContain(FAKE_CREDENTIAL);
    }

    // inFlight lock prevents concurrent overlapping ticks
    mode = "hang";
    const nextStart = reporter.getNextAttemptAtMs();
    const p1 = reporter.flush(nextStart);
    await Promise.resolve();
    const overlapping = await reporter.flush(nextStart + 10);
    expect(overlapping).toEqual({ status: "in_flight" });
    releaseHang!();
    const finished = await p1;
    expect(finished).toMatchObject({ status: "ok", markedReported: 1 });

    memoryStore.close();
    usageLedger.close();
  });

  it("joins exact vs unlinked usage from UsageLedger, skips detached/mismatched bindings, and omits unacknowledged items", async () => {
    const { botStore, memoryStore, usageLedger } = setupStores();
    const detachedBot = makeBotDefinition({
      id: "bot-detached",
      scope: "personal",
      ownerMemberId: "jerry",
      hubBinding: {
        hubUrl: TEST_HUB.hubUrl,
        envId: TEST_HUB.envId,
        envSlug: TEST_HUB.envSlug,
        blueprintId: "bp-1",
        state: "detached",
        lastSyncedDigest: null,
        lastSyncedDetailDigest: null,
        lastSyncedAt: null,
        lastSeenDigest: null,
        lastSeenAt: null,
      },
    });
    const wrongHubBot = makeBotDefinition({
      id: "bot-wrong-hub",
      scope: "personal",
      ownerMemberId: "jerry",
      hubBinding: {
        hubUrl: "https://other.hub.test",
        envId: 99,
        envSlug: "other",
        blueprintId: "bp-2",
        state: "attached",
        lastSyncedDigest: null,
        lastSyncedDetailDigest: null,
        lastSyncedAt: null,
        lastSeenDigest: null,
        lastSeenAt: null,
      },
    });
    botStore.upsertBot(detachedBot);
    botStore.upsertBot(wrongHubBot);

    for (const [id, sourceBotId] of [
      ["dsp_exact", "bot-cto"],
      ["dsp_unlinked", "bot-cto"],
      ["dsp_unacked", "bot-cto"],
      ["dsp_detached", "bot-detached"],
      ["dsp_wrong_hub", "bot-wrong-hub"],
    ] as const) {
      memoryStore.createBotDispatch({
        dispatchId: id,
        sourceBotId,
        targetAgentId: `ag_${id}`,
        action: "create",
        recipeId: "code-review",
        recipeVersion: "v1",
      });
      memoryStore.updateBotDispatchStatus(id, {
        status: "completed",
        completedAt: "2026-12-30T00:01:00.000Z",
      });
    }

    usageLedger.recordTurnEnd({
      agentId: "ag_dsp_exact",
      turnId: "turn_exact",
      dispatchId: "dsp_exact",
      owner: {
        id: "u1",
        name: "Jerry",
        email: "j@example.com",
        kind: "member",
        assignedAt: "2026-12-30T00:00:00.000Z",
      },
      provider: "antigravity",
      model: "gemini-4-neon",
      durationMs: 1800,
      currentUsage: { inputTokens: 200, outputTokens: 80, totalCostUsd: 0.03 },
      outcome: "completed",
    });

    const receivedItems: RecipeRunIngestItem[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { items: RecipeRunIngestItem[] };
      receivedItems.push(...parsed.items);
      return jsonResponse(
        makeOkBody(
          parsed.items
            .map((item, index) => ({
              index,
              dispatchId: item.dispatchId,
              status: "inserted" as const,
            }))
            .filter((entry) => entry.dispatchId !== "dsp_unacked"),
        ),
      );
    });

    const reporter = new HubRecipeRunsReporter({
      botStore,
      memoryStore,
      usageLedger,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetchMock,
    });

    const res = await reporter.flush(Date.parse("2026-12-30T01:00:00.000Z"));
    expect(res).toMatchObject({ status: "ok", markedReported: 2 });
    expect(receivedItems.map((i) => i.dispatchId).sort()).toEqual([
      "dsp_exact",
      "dsp_unacked",
      "dsp_unlinked",
    ]);

    const exact = receivedItems.find((i) => i.dispatchId === "dsp_exact")!;
    expect(exact.usageJoinQuality).toBe("exact");
    expect(exact.usageJoinSource).toBe("dispatch_id");
    expect(exact.usage?.inputTokens).toBe(200);
    expect(exact.usage?.provider).toBe("antigravity");
    expect(exact.usage?.model).toBe("gemini-4-neon");

    const unlinked = receivedItems.find((i) => i.dispatchId === "dsp_unlinked")!;
    expect(unlinked.usageJoinQuality).toBe("unlinked");
    expect(unlinked.usageJoinSource).toBeNull();
    expect(unlinked.usage).toBeNull();

    expect(memoryStore.getBotDispatch("dsp_exact")?.hubReportedAt).not.toBeNull();
    expect(memoryStore.getBotDispatch("dsp_unlinked")?.hubReportedAt).not.toBeNull();
    expect(memoryStore.getBotDispatch("dsp_unacked")?.hubReportedAt).toBeNull();

    memoryStore.close();
    usageLedger.close();
  });

  it("R1 HIGH-1: optimistic lock on updated_at prevents in-flight flush from swallowing a concurrent late score", async () => {
    const { botStore, memoryStore, usageLedger } = setupStores();
    memoryStore.createBotDispatch({
      dispatchId: "dsp_race",
      sourceBotId: "bot-cto",
      targetAgentId: "ag_race",
      action: "create",
      recipeId: "code-review",
      recipeVersion: "v1",
    });
    memoryStore.updateBotDispatchStatus("dsp_race", {
      status: "completed",
      completedAt: "2026-12-30T00:01:00.000Z",
      updatedAt: "2026-12-30T00:01:00.000Z",
    });

    let releaseFirst!: () => void;
    let firstSeenScore: number | null | undefined;
    let secondSeenScore: number | null | undefined;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async (_url, init) => {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { items: RecipeRunIngestItem[] };
        firstSeenScore = parsed.items[0]?.reviewScore;
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        return jsonResponse(makeOkBody([{ index: 0, dispatchId: "dsp_race", status: "inserted" }]));
      })
      .mockImplementationOnce(async (_url, init) => {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { items: RecipeRunIngestItem[] };
        secondSeenScore = parsed.items[0]?.reviewScore;
        return jsonResponse(makeOkBody([{ index: 0, dispatchId: "dsp_race", status: "updated" }]));
      });

    const reporter = new HubRecipeRunsReporter({
      botStore,
      memoryStore,
      usageLedger,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetchMock,
    });

    const inFlightFlush = reporter.flush(Date.parse("2026-12-30T01:00:00.000Z"));
    // Wait until fetch is invoked and holding the first request open.
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    // Late score lands while the first ingest response is still in flight.
    const scoreRes = memoryStore.recordDispatchScore("dsp_race", {
      reviewScore: 95,
      reviewOutcome: "pass",
      missTags: ["clean"],
      updatedAt: "2026-12-30T00:05:00.000Z",
    });
    expect(scoreRes.ok).toBe(true);

    releaseFirst();
    const firstResult = await inFlightFlush;
    expect(firstResult).toMatchObject({ status: "ok", markedReported: 0 });
    expect(firstSeenScore).toBeNull();
    expect(memoryStore.getBotDispatch("dsp_race")?.hubReportedAt).toBeNull();

    const secondResult = await reporter.flush(Date.parse("2026-12-30T01:01:00.000Z"));
    expect(secondResult).toMatchObject({ status: "ok", markedReported: 1 });
    expect(secondSeenScore).toBe(95);
    expect(memoryStore.getBotDispatch("dsp_race")?.hubReportedAt).not.toBeNull();

    memoryStore.close();
    usageLedger.close();
  });

  it("R1 MEDIUM-1: dispose() during in-flight flush prevents warnings, backoff mutation, suppression, and DB writes", async () => {
    const { botStore, memoryStore, usageLedger } = setupStores();
    memoryStore.createBotDispatch({
      dispatchId: "dsp_disp",
      sourceBotId: "bot-cto",
      targetAgentId: "ag_disp",
      action: "create",
      recipeId: "code-review",
      recipeVersion: "v1",
    });
    memoryStore.updateBotDispatchStatus("dsp_disp", {
      status: "completed",
      completedAt: "2026-12-30T00:01:00.000Z",
    });

    const warnings: string[] = [];
    let release!: () => void;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return jsonResponse(
        makeOkBody([
          {
            index: 0,
            dispatchId: "dsp_disp",
            status: "conflict",
            code: "SCORE_ALREADY_RECORDED",
            error: "conflict",
          },
        ]),
      );
    });

    const reporter = new HubRecipeRunsReporter({
      botStore,
      memoryStore,
      usageLedger,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetchMock,
      warn: (msg) => warnings.push(msg),
    });

    const pending = reporter.flush(Date.parse("2026-12-30T01:00:00.000Z"));
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    reporter.dispose();
    release();

    expect(await pending).toEqual({ status: "disposed" });
    expect(warnings).toEqual([]);
    expect(reporter.getSuppressedCount()).toBe(0);
    expect(reporter.getNextAttemptAtMs()).toBe(0);
    expect(memoryStore.getBotDispatch("dsp_disp")?.hubReportedAt).toBeNull();

    memoryStore.close();
    usageLedger.close();
  });

  it("R1 MEDIUM-3 & MEDIUM-4 & LOW-1: skips deleted bots, rejects team bots without teamSlug, excludes detached bots in SQL, short-circuits unchanged suppressed rows, and masks unsafe dispatchId", async () => {
    const { botStore, memoryStore, usageLedger } = setupStores();
    const detachedBot = makeBotDefinition({
      id: "bot-detached-sql",
      scope: "personal",
      ownerMemberId: "jerry",
      hubBinding: {
        hubUrl: TEST_HUB.hubUrl,
        envId: TEST_HUB.envId,
        envSlug: TEST_HUB.envSlug,
        blueprintId: "bp-x",
        state: "detached",
        lastSyncedDigest: null,
        lastSyncedDetailDigest: null,
        lastSyncedAt: null,
        lastSeenDigest: null,
        lastSeenAt: null,
      },
    });
    const badTeamBot = makeBotDefinition({
      id: "bot-team-no-slug",
      scope: "team",
      ownerMemberId: "jerry",
      teamSlug: null,
    });
    botStore.upsertBot(detachedBot);
    botStore.upsertBot(badTeamBot);

    // Seed detached rows newer than valid row to verify SQL NOT IN prevents LIMIT starvation.
    for (let i = 0; i < 3; i += 1) {
      const id = `dsp_det_new_${i}`;
      memoryStore.createBotDispatch({
        dispatchId: id,
        sourceBotId: detachedBot.id,
        targetAgentId: `ag_${id}`,
        action: "create",
        recipeId: "code-review",
        recipeVersion: "v1",
        createdAt: `2026-12-30T00:1${i}:00.000Z`,
      });
      memoryStore.updateBotDispatchStatus(id, { status: "completed" });
    }
    memoryStore.createBotDispatch({
      dispatchId: "dsp_deleted_bot",
      sourceBotId: "bot-gone",
      targetAgentId: "ag_gone",
      action: "create",
      recipeId: "code-review",
      recipeVersion: "v1",
      createdAt: "2026-12-30T00:05:00.000Z",
    });
    memoryStore.updateBotDispatchStatus("dsp_deleted_bot", { status: "completed" });

    memoryStore.createBotDispatch({
      dispatchId: "dsp_bad_team",
      sourceBotId: badTeamBot.id,
      targetAgentId: "ag_bad_team",
      action: "create",
      recipeId: "code-review",
      recipeVersion: "v1",
      createdAt: "2026-12-30T00:04:00.000Z",
    });
    memoryStore.updateBotDispatchStatus("dsp_bad_team", { status: "completed" });

    // Unsafe dispatchId containing path traversal & secret must be masked as <invalid> in logs.
    const unsafeId = `../${FAKE_CREDENTIAL}`;
    memoryStore.createBotDispatch({
      dispatchId: unsafeId,
      sourceBotId: "bot-cto",
      targetAgentId: "ag_unsafe",
      action: "create",
      recipeId: "code-review",
      recipeVersion: "v1",
      createdAt: "2026-12-30T00:03:00.000Z",
    });
    memoryStore.updateBotDispatchStatus(unsafeId, { status: "completed" });

    memoryStore.createBotDispatch({
      dispatchId: "dsp_ok_old",
      sourceBotId: "bot-cto",
      targetAgentId: "ag_ok_old",
      action: "create",
      recipeId: "code-review",
      recipeVersion: "v1",
      createdAt: "2026-12-30T00:01:00.000Z",
    });
    memoryStore.updateBotDispatchStatus("dsp_ok_old", { status: "completed" });

    const lookupSpy = vi.spyOn(usageLedger, "lookupTurnEventsForDispatches");
    const warnings: string[] = [];
    const sentIds: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { items: RecipeRunIngestItem[] };
      sentIds.push(...parsed.items.map((item) => item.dispatchId));
      return jsonResponse(
        makeOkBody(
          parsed.items.map((item, index) => ({
            index,
            dispatchId: item.dispatchId,
            status: "inserted" as const,
          })),
        ),
      );
    });

    const reporter = new HubRecipeRunsReporter({
      botStore,
      memoryStore,
      usageLedger,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetchMock,
      queryLimit: 4,
      warn: (msg) => warnings.push(msg),
    });

    const r1 = await reporter.flush(Date.parse("2026-12-30T01:00:00.000Z"));
    expect(r1).toMatchObject({ status: "ok", markedReported: 1 });
    expect(sentIds).toEqual(["dsp_ok_old"]);
    expect(warnings.some((w) => w.includes("reason=invalid_team_slug"))).toBe(true);
    expect(
      warnings.some((w) => w.includes("dispatchId=<invalid>") && w.includes("invalid_dispatch_id")),
    ).toBe(true);
    for (const msg of warnings) {
      expect(msg).not.toContain(FAKE_CREDENTIAL);
      expect(msg).not.toContain(unsafeId);
    }

    // Second tick short-circuits suppressed rows (dsp_bad_team & unsafeId) before usage.sqlite lookup.
    lookupSpy.mockClear();
    const r2 = await reporter.flush(Date.parse("2026-12-30T01:01:00.000Z"));
    expect(r2).toEqual({ status: "idle" });
    expect(lookupSpy).not.toHaveBeenCalled();

    // Direct call confirms missing teamSlug on team bot is rejected instead of downgraded to host.
    const teamCheck = buildRecipeRunIngestItem(
      {
        dispatch: memoryStore.getBotDispatch("dsp_bad_team")!,
        joinQuality: "unlinked",
        joinSource: null,
        usage: null,
      },
      { scope: "team", ownerMemberId: "jerry", teamSlug: null },
    );
    expect(teamCheck).toEqual({ ok: false, reason: "invalid_team_slug" });

    memoryStore.close();
    usageLedger.close();
  });

  it("R1 LOW-2: sanitizeIsoTimestamp rejects invalid calendar dates and normalizes UTC/offset timestamps", () => {
    expect(sanitizeIsoTimestamp("2026-99-99T99:99:99Z")).toBeNull();
    expect(sanitizeIsoTimestamp("2026-02-30T00:00:00Z")).toBeNull();
    expect(sanitizeIsoTimestamp("2026-04-31T12:00:00Z")).toBeNull();
    expect(sanitizeIsoTimestamp("2026-12-30T25:00:00Z")).toBeNull();
    expect(sanitizeIsoTimestamp("2026-12-30 10:20:30")).toBe("2026-12-30T10:20:30.000Z");
    expect(sanitizeIsoTimestamp("2026-12-30T18:20:30+0800")).toBe("2026-12-30T10:20:30.000Z");
    expect(sanitizeIsoTimestamp("2026-12-30T18:20:30.123456+08:00")).toBe(
      "2026-12-30T10:20:30.123Z",
    );
  });

  it("Phase 1: maps formal/adhoc/none recipeKind and blocks daily/ and double-encoded paths", () => {
    const base = {
      dispatchId: "dsp_kind_1",
      sourceBotId: "bot-cto",
      sourceThreadId: "thr_1",
      targetAgentId: "ag_1",
      workspaceId: "ws_1",
      action: "create" as const,
      status: "completed" as const,
      notifyOnComplete: true,
      callbackDelivered: true,
      callbackDeliveredAt: null,
      callbackAttempts: 1,
      callbackLastError: null,
      callbackRetryability: null,
      callbackNextRetryAt: null,
      promptPreview: "SECRET /Users/jerry/.paseo/bots.sqlite daily/2026-12-30.md",
      resultSummary: "SECRET USER.md MEMORY.md profiles/bot-cto cdah_env_leak",
      taskId: null,
      turnId: null,
      queuedBehindTurnId: null,
      recipeDigest: null,
      modelTier: "standard",
      reviewScore: null,
      reviewOutcome: null,
      missTags: null,
      hubReportedAt: null,
      targetServerId: null,
      originServerId: null,
      createdAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-30T00:01:00.000Z",
      completedAt: "2026-12-30T00:01:00.000Z",
    };

    const formal = buildRecipeRunIngestItem(
      {
        dispatch: { ...base, recipeId: "code-review", recipeVersion: "v2" },
        joinQuality: "unlinked",
        joinSource: null,
        usage: null,
      },
      { scope: "personal", ownerMemberId: "jerry" },
    );
    expect(formal.ok).toBe(true);
    if (formal.ok) {
      expect(formal.item.recipeKind).toBe("formal");
      expect(formal.item.recipeId).toBe("code-review");
      expect(formal.item.recipeVersion).toBe("v2");
    }

    const adhoc = buildRecipeRunIngestItem(
      {
        dispatch: { ...base, recipeId: "adhoc:QuickCheck", recipeVersion: "v7" },
        joinQuality: "unlinked",
        joinSource: null,
        usage: null,
      },
      { scope: "personal", ownerMemberId: "jerry" },
    );
    expect(adhoc.ok).toBe(true);
    if (adhoc.ok) {
      expect(adhoc.item.recipeKind).toBe("adhoc");
      expect(adhoc.item.recipeId).toBe("adhoc:quickcheck");
      expect(adhoc.item.recipeVersion).toBeNull();
    }

    const none = buildRecipeRunIngestItem(
      {
        dispatch: { ...base, recipeId: null, recipeVersion: "v9" },
        joinQuality: "unlinked",
        joinSource: null,
        usage: null,
      },
      { scope: "personal", ownerMemberId: "jerry" },
    );
    expect(none.ok).toBe(true);
    if (none.ok) {
      expect(none.item.recipeKind).toBe("none");
      expect(none.item.recipeId).toBe(UNASSIGNED_RECIPE_ID);
      expect(none.item.recipeVersion).toBeNull();
    }

    // Non-empty malformed / sensitive recipeId must fail closed (never downgraded to __unassigned__)
    for (const badId of [
      "daily/2026-12-30.md",
      "daily%2F2026-12-30.md",
      "daily%252F2026-12-30.md",
      "%252FUsers%252Fjerry",
      "MEMORY.md",
      "USER.md",
      "profiles/bot-cto",
      "../secrets.json",
    ]) {
      expect(isSafeIdentifierToken(badId)).toBe(false);
      expect(
        buildRecipeRunIngestItem(
          {
            dispatch: { ...base, recipeId: badId, recipeVersion: null },
            joinQuality: "unlinked",
            joinSource: null,
            usage: null,
          },
          { scope: "personal", ownerMemberId: "jerry" },
        ),
      ).toEqual({ ok: false, reason: "invalid_recipe_id" });
    }
  });

  it("Phase 1: handles legacy Hub 400/422 rejections for none/__unassigned__ without blocking formal/adhoc uploads", async () => {
    const { botStore, memoryStore, usageLedger } = setupStores();
    memoryStore.createBotDispatch({
      dispatchId: "dsp_formal_ok",
      sourceBotId: "bot-cto",
      targetAgentId: "ag_formal",
      action: "create",
      recipeId: "code-review",
      recipeVersion: "v1",
      createdAt: "2026-12-30T00:01:00.000Z",
    });
    memoryStore.updateBotDispatchStatus("dsp_formal_ok", { status: "completed" });
    memoryStore.createBotDispatch({
      dispatchId: "dsp_none_legacy",
      sourceBotId: "bot-cto",
      targetAgentId: "ag_none",
      action: "create",
      recipeId: null,
      createdAt: "2026-12-30T00:02:00.000Z",
    });
    memoryStore.updateBotDispatchStatus("dsp_none_legacy", { status: "completed" });

    const seenPayloads: Array<{ items: Array<Record<string, unknown>> }> = [];
    let hubUpgraded = false;
    const warnings: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        items: Array<Record<string, unknown>>;
      };
      seenPayloads.push(parsed);
      if (!hubUpgraded) {
        if (parsed.items.some((i) => i.recipeId === UNASSIGNED_RECIPE_ID)) {
          return jsonResponse({ ok: false, code: "INVALID_FIELD", error: "bad recipeId" }, 422);
        }
        if (parsed.items.some((i) => "recipeKind" in i)) {
          return jsonResponse(
            { ok: false, code: "INVALID_FIELD", error: "unknown recipeKind" },
            400,
          );
        }
      }
      return jsonResponse(
        makeOkBody(
          parsed.items.map((item, index) => ({
            index,
            dispatchId: String(item.dispatchId),
            status: "inserted" as const,
          })),
        ),
      );
    });

    const reporter = new HubRecipeRunsReporter({
      botStore,
      memoryStore,
      usageLedger,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetchMock,
      warn: (msg) => warnings.push(msg),
    });

    const res1 = await reporter.flush(Date.parse("2026-12-30T01:00:00.000Z"));
    expect(res1).toEqual({
      status: "ok",
      batchesSent: 2,
      markedReported: 1,
      conflicts: 0,
      rejected: 1,
      skippedOversized: 0,
    });
    // Formal batch succeeded via legacy strip fallback; none batch was safely rejected without blocking
    expect(memoryStore.getBotDispatch("dsp_formal_ok")?.hubReportedAt).not.toBeNull();
    expect(memoryStore.getBotDispatch("dsp_none_legacy")?.hubReportedAt).toBeNull();
    const syncRow = memoryStore.getHubSyncState(HUB_SYNC_STREAM_RECIPE_RUNS, "dsp_none_legacy");
    expect(syncRow?.status).toBe("rejected");
    expect(syncRow?.lastErrorCode).toBe(HUB_UNSUPPORTED_RECIPE_NONE);
    expect(warnings.some((w) => w.includes("recipe_kind='none'"))).toBe(true);
    // Verify legacy retry stripped recipeKind
    expect(seenPayloads[1]?.items[0]).not.toHaveProperty("recipeKind");

    // Once Hub upgrades and replay marker is cleared, the none dispatch uploads cleanly
    hubUpgraded = true;
    expect(reporter.replayUnsupportedRecipeNoneRejections()).toBe(1);
    const res2 = await reporter.flush(Date.parse("2026-12-30T01:01:00.000Z"));
    expect(res2).toMatchObject({ status: "ok", markedReported: 1, rejected: 0 });
    expect(memoryStore.getBotDispatch("dsp_none_legacy")?.hubReportedAt).not.toBeNull();

    reporter.dispose();
    memoryStore.close();
    usageLedger.close();
  });

  it("Phase 1: backfills 1894 dirty non-recipe dispatches with dryRun, dual caps, redaction, rate limit, backoff resume, and idempotency", async () => {
    const { botStore, memoryStore, usageLedger } = setupStores();
    const totalRows = 1894;
    const baseMs = Date.parse("2026-10-01T00:00:00.000Z");
    const dirtyPrompt = [
      "SUPER_SECRET_PROMPT_MARKER",
      "/Users/jerry/.paseo/bots.sqlite",
      "/home/dev/.ssh/id_rsa",
      "usage.sqlite",
      "cdah_env_super_secret_999999",
      "MEMORY.md",
      "daily/2026-10-01.md",
      "USER.md",
      "profiles/bot-cto/SOUL.md",
      "x".repeat(400),
    ].join(" ");
    const dirtySummary =
      "SUPER_SECRET_SUMMARY_MARKER /Users/alice/secret ~/.paseo/secrets.json daily/2026-10-02.md MEMORY.md USER.md profiles/x";

    for (let i = 0; i < totalRows; i += 1) {
      const id = `dsp_hist_${String(i).padStart(4, "0")}`;
      const ts = new Date(baseMs + i * 1_000).toISOString();
      memoryStore.createBotDispatch({
        dispatchId: id,
        sourceBotId: "bot-cto",
        targetAgentId: `ag_hist_${i}`,
        action: "create",
        promptPreview: dirtyPrompt,
        recipeId: null,
        createdAt: ts,
      });
      memoryStore.updateBotDispatchStatus(id, {
        status: i % 5 === 0 ? "failed" : "completed",
        resultSummary: dirtySummary,
        completedAt: ts,
        updatedAt: ts,
      });
    }

    const forbiddenSubstrings = [
      "SUPER_SECRET_PROMPT_MARKER",
      "SUPER_SECRET_SUMMARY_MARKER",
      "prompt_preview",
      "promptPreview",
      "result_summary",
      "resultSummary",
      "/Users/",
      "/home/",
      "~/.paseo",
      "bots.sqlite",
      "usage.sqlite",
      "cdah_env_",
      "MEMORY.md",
      "daily/",
      "USER.md",
      "profiles/",
      FAKE_CREDENTIAL,
    ];

    const sentBatches: Array<{ body: string; byteLength: number; items: RecipeRunIngestItem[] }> =
      [];
    const sleepCalls: number[] = [];
    let fail429Once = true;

    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const body = String(init?.body ?? "");
      const byteLength = Buffer.byteLength(body, "utf8");
      const parsed = JSON.parse(body) as { items: RecipeRunIngestItem[] };
      if (fail429Once && sentBatches.length === 2) {
        fail429Once = false;
        return jsonResponse({ ok: false, code: "RATE_LIMITED", retry_after: 5 }, 429, {
          "Retry-After": "5",
        });
      }
      sentBatches.push({ body, byteLength, items: parsed.items });
      return jsonResponse(
        makeOkBody(
          parsed.items.map((item, index) => ({
            index,
            dispatchId: item.dispatchId,
            status: index % 17 === 0 ? ("duplicate" as const) : ("inserted" as const),
          })),
        ),
      );
    });

    const reporter = new HubRecipeRunsReporter({
      botStore,
      memoryStore,
      usageLedger,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetchMock,
      warn: () => {},
    });

    // 1. dryRun: zero HTTP calls, zero DB writes
    const dryRun = await reporter.backfillHistoricalDispatches({
      dryRun: true,
      onlyNonRecipe: true,
    });
    expect(dryRun.status).toBe("dry_run");
    if (dryRun.status === "dry_run") {
      expect(dryRun.totalCandidates).toBe(totalRows);
      expect(dryRun.totalEligible).toBe(totalRows);
      expect(dryRun.estimatedBatches).toBeGreaterThanOrEqual(19);
      expect(dryRun.maxBatchItems).toBeLessThanOrEqual(MAX_RECIPE_RUNS_INGEST_BATCH_SIZE);
      expect(dryRun.maxBatchBytes).toBeLessThanOrEqual(MAX_RECIPE_RUNS_INGEST_BODY_BYTES);
      expect(dryRun.samples.length).toBeGreaterThan(0);
      expect(dryRun.samples.length).toBeLessThanOrEqual(5);
      const samplesJson = JSON.stringify(dryRun.samples);
      for (const bad of forbiddenSubstrings) {
        expect(samplesJson).not.toContain(bad);
      }
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(reporter.getAckedCount()).toBe(0);
    expect(reporter.getBackfillWatermark()).toBeNull();

    // 2. Real run hits 429 after 2 batches -> backs off and preserves watermark
    const t0 = Date.parse("2026-12-30T10:00:00.000Z");
    const firstAttempt = await reporter.backfillHistoricalDispatches({
      onlyNonRecipe: true,
      delayMs: 25,
      nowMs: t0,
      sleep: async (ms) => {
        sleepCalls.push(ms);
        return true;
      },
    });
    expect(firstAttempt).toMatchObject({
      status: "stopped",
      reason: "rate_limited",
      httpStatus: 429,
      batchesSent: 3,
      markedReported: 200,
    });
    const savedWatermark = reporter.getBackfillWatermark();
    expect(savedWatermark).toContain("|dsp_hist_0199");

    // 3. Resume after Retry-After finishes remaining 1694 rows with zero duplicates
    const resumed = await reporter.backfillHistoricalDispatches({
      onlyNonRecipe: true,
      delayMs: 25,
      nowMs: t0 + 5_000,
      sleep: async (ms) => {
        sleepCalls.push(ms);
        return true;
      },
    });
    expect(resumed.status).toBe("ok");
    if (resumed.status === "ok") {
      expect(resumed.markedReported).toBe(totalRows - 200);
      expect(resumed.batchesSent).toBeGreaterThanOrEqual(17);
      expect(resumed.maxBatchItems).toBeLessThanOrEqual(MAX_RECIPE_RUNS_INGEST_BATCH_SIZE);
      expect(resumed.maxBatchBytes).toBeLessThanOrEqual(MAX_RECIPE_RUNS_INGEST_BODY_BYTES);
    }

    expect(sentBatches.length).toBeGreaterThanOrEqual(19);
    const seenIds = new Set<string>();
    for (const batch of sentBatches) {
      expect(batch.items.length).toBeLessThanOrEqual(MAX_RECIPE_RUNS_INGEST_BATCH_SIZE);
      expect(batch.byteLength).toBeLessThanOrEqual(MAX_RECIPE_RUNS_INGEST_BODY_BYTES);
      for (const bad of forbiddenSubstrings) {
        expect(batch.body).not.toContain(bad);
      }
      for (const item of batch.items) {
        expect(item.recipeKind).toBe("none");
        expect(item.recipeId).toBe(UNASSIGNED_RECIPE_ID);
        expect(item.recipeVersion).toBeNull();
        expect(seenIds.has(item.dispatchId)).toBe(false);
        seenIds.add(item.dispatchId);
      }
    }
    expect(seenIds.size).toBe(totalRows);
    expect(sleepCalls.length).toBeGreaterThanOrEqual(17);
    expect(sleepCalls.every((ms) => ms === 25)).toBe(true);

    // 4. Second execution (both watermark-resumed and full rescan) is idempotent: 0 uploads
    const callsAfterComplete = fetchMock.mock.calls.length;
    const replay1 = await reporter.backfillHistoricalDispatches({
      onlyNonRecipe: true,
      nowMs: t0 + 10_000,
    });
    expect(replay1).toMatchObject({ status: "ok", batchesSent: 0, markedReported: 0 });
    const replay2 = await reporter.backfillHistoricalDispatches({
      onlyNonRecipe: true,
      resumeFromWatermark: false,
      nowMs: t0 + 11_000,
    });
    expect(replay2).toMatchObject({ status: "ok", batchesSent: 0, markedReported: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(callsAfterComplete);
    expect(reporter.getAckedCount()).toBe(totalRows);

    reporter.dispose();
    memoryStore.close();
    usageLedger.close();
  });

  it("R1 H1/M3/L5/L6: handles item-level legacy none rejection, unsettled rows, dynamic clock backoff, mixed-precision cursors, null digest, and non-JSON 400", async () => {
    const { botStore, memoryStore, usageLedger } = setupStores();
    const fakeDigest = crypto.createHash("sha256").update("formal-digest").digest("hex");

    // L6: recipeKind="none" must force recipeDigest = null
    const noneDigestBuilt = buildRecipeRunIngestItem(
      {
        dispatch: {
          dispatchId: "dsp_none_digest",
          sourceBotId: "bot-cto",
          sourceThreadId: "thr_1",
          targetAgentId: "ag_1",
          workspaceId: "ws_1",
          action: "create",
          status: "completed",
          notifyOnComplete: true,
          callbackDelivered: true,
          callbackDeliveredAt: null,
          callbackAttempts: 0,
          callbackLastError: null,
          callbackRetryability: null,
          callbackNextRetryAt: null,
          promptPreview: "secret",
          resultSummary: "secret",
          taskId: null,
          turnId: null,
          queuedBehindTurnId: null,
          recipeId: null,
          recipeVersion: null,
          recipeDigest: fakeDigest,
          modelTier: null,
          reviewScore: null,
          reviewOutcome: null,
          missTags: null,
          hubReportedAt: null,
          targetServerId: null,
          originServerId: null,
          createdAt: "2026-10-01T00:00:00.000Z",
          updatedAt: "2026-10-01T00:00:01.000Z",
          completedAt: "2026-10-01T00:00:01.000Z",
        },
        joinQuality: "unlinked",
        joinSource: null,
        usage: null,
      },
      { scope: "personal", ownerMemberId: "jerry" },
    );
    expect(noneDigestBuilt.ok).toBe(true);
    if (noneDigestBuilt.ok) {
      expect(noneDigestBuilt.item.recipeKind).toBe("none");
      expect(noneDigestBuilt.item.recipeDigest).toBeNull();
    }

    // L5: composite cursor comparison handles mixed fractional precision chronologically
    expect(
      compareSyncCursors("2026-10-01T00:00:00.500Z|dsp_0", "2026-10-01T00:00:00Z|dsp_1"),
    ).toBeGreaterThan(0);
    expect(
      compareSyncCursors("2026-10-01T00:00:00Z|dsp_2", "2026-10-01T00:00:00Z|dsp_1"),
    ).toBeGreaterThan(0);
    expect(
      memoryStore.advanceHubSyncWatermark("test_mixed_cursor", "2026-10-01T00:00:00.500Z|dsp_0"),
    ).toBe(true);
    expect(
      memoryStore.advanceHubSyncWatermark("test_mixed_cursor", "2026-10-01T00:00:00Z|dsp_9"),
    ).toBe(false);
    expect(memoryStore.getHubSyncWatermark("test_mixed_cursor")).toBe(
      "2026-10-01T00:00:00.500Z|dsp_0",
    );

    // Seed 2 non-recipe dispatches
    for (const [id, ts] of [
      ["dsp_h1_0", "2026-10-01T00:00:01.000Z"],
      ["dsp_h1_1", "2026-10-01T00:00:02.000Z"],
    ] as const) {
      memoryStore.createBotDispatch({
        dispatchId: id,
        sourceBotId: "bot-cto",
        targetAgentId: `ag_${id}`,
        action: "create",
        recipeId: null,
        createdAt: ts,
      });
      memoryStore.updateBotDispatchStatus(id, {
        status: "completed",
        completedAt: ts,
        updatedAt: ts,
      });
    }

    // L6: non-JSON gateway 400 must NOT be treated as legacy Hub schema rejection
    let clockMs = Date.parse("2026-12-30T10:00:00.000Z");
    let phase: "gw_400" | "item_legacy" | "unsettled" | "rate_limit" | "ok" = "gw_400";
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { items: RecipeRunIngestItem[] };
      if (phase === "gw_400") {
        return new Response("Bad Request from proxy", { status: 400 });
      }
      if (phase === "item_legacy") {
        return jsonResponse(
          makeOkBody(
            parsed.items.map((item, index) =>
              index === 0
                ? { index, dispatchId: item.dispatchId, status: "inserted" as const }
                : {
                    index,
                    dispatchId: item.dispatchId,
                    status: "rejected" as const,
                    code: "INVALID_RECIPE_ID",
                    error: "unsupported",
                  },
            ),
          ),
        );
      }
      if (phase === "unsettled") {
        // Omit second item from results to simulate unsettled item
        return jsonResponse(
          makeOkBody([
            { index: 0, dispatchId: parsed.items[0]!.dispatchId, status: "inserted" as const },
          ]),
        );
      }
      if (phase === "rate_limit") {
        clockMs += 120_000;
        return jsonResponse({ ok: false, code: "RATE_LIMITED" }, 429, { "Retry-After": "10" });
      }
      return jsonResponse(
        makeOkBody(
          parsed.items.map((item, index) => ({
            index,
            dispatchId: item.dispatchId,
            status: "inserted" as const,
          })),
        ),
      );
    });

    const reporter = new HubRecipeRunsReporter({
      botStore,
      memoryStore,
      usageLedger,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetchMock,
      now: () => clockMs,
      warn: () => {},
    });

    // Non-JSON 400 stops with http_error (not hub_needs_upgrade) and writes no rejected sync state
    const gwRes = await reporter.backfillHistoricalDispatches({ onlyNonRecipe: true });
    expect(gwRes).toMatchObject({ status: "stopped", reason: "http_error", httpStatus: 400 });
    expect(memoryStore.getHubSyncState(HUB_SYNC_STREAM_RECIPE_RUNS, "dsp_h1_0")).toBeNull();
    expect(memoryStore.getHubSyncState(HUB_SYNC_STREAM_RECIPE_RUNS, "dsp_h1_1")).toBeNull();

    // H1: item-level 200 rejected INVALID_RECIPE_ID stops with hub_needs_upgrade without advancing watermark
    clockMs = reporter.getNextAttemptAtMs();
    phase = "item_legacy";
    const legacyRes = await reporter.backfillHistoricalDispatches({ onlyNonRecipe: true });
    expect(legacyRes).toMatchObject({
      status: "stopped",
      reason: "hub_needs_upgrade",
      code: HUB_UNSUPPORTED_RECIPE_NONE,
      markedReported: 1,
      rejected: 1,
    });
    expect(reporter.getBackfillWatermark()).toBeNull();
    expect(
      memoryStore.getHubSyncState(HUB_SYNC_STREAM_RECIPE_RUNS, "dsp_h1_1")?.lastErrorCode,
    ).toBe(HUB_UNSUPPORTED_RECIPE_NONE);

    // replayUnsupportedRecipeNoneRejections clears both rejected state and backfill watermark
    memoryStore.advanceHubSyncWatermark(
      `${HUB_SYNC_STREAM_RECIPE_RUNS}:backfill`,
      "2026-10-01T00:00:02.000Z|dsp_h1_1",
    );
    expect(reporter.replayUnsupportedRecipeNoneRejections()).toBe(1);
    expect(reporter.getBackfillWatermark()).toBeNull();

    // M3: dynamic clock advances during in-flight request before 429 response
    clockMs = reporter.getNextAttemptAtMs();
    const beforeReqMs = clockMs;
    phase = "rate_limit";
    const rlRes = await reporter.backfillHistoricalDispatches({ onlyNonRecipe: true });
    expect(rlRes).toMatchObject({ status: "stopped", reason: "rate_limited", httpStatus: 429 });
    expect(reporter.getNextAttemptAtMs()).toBe(beforeReqMs + 120_000 + 10_000);

    // H1: partial unsettled response does NOT advance backfill watermark
    memoryStore.createBotDispatch({
      dispatchId: "dsp_h1_2",
      sourceBotId: "bot-cto",
      targetAgentId: "ag_dsp_h1_2",
      action: "create",
      recipeId: null,
      createdAt: "2026-10-01T00:00:03.000Z",
    });
    memoryStore.updateBotDispatchStatus("dsp_h1_2", {
      status: "completed",
      completedAt: "2026-10-01T00:00:03.000Z",
      updatedAt: "2026-10-01T00:00:03.000Z",
    });
    clockMs = reporter.getNextAttemptAtMs();
    phase = "unsettled";
    const unsettledRes = await reporter.backfillHistoricalDispatches({ onlyNonRecipe: true });
    expect(unsettledRes).toMatchObject({ status: "ok", markedReported: 1 });
    expect(reporter.getBackfillWatermark()).toBeNull();

    // Final run completes remaining unsettled row cleanly
    phase = "ok";
    const finalRes = await reporter.backfillHistoricalDispatches({ onlyNonRecipe: true });
    expect(finalRes).toMatchObject({ status: "ok", markedReported: 1 });
    expect(reporter.getBackfillWatermark()).toBe("2026-10-01T00:00:03.000Z|dsp_h1_2");

    reporter.dispose();
    memoryStore.close();
    usageLedger.close();
  });

  it("R2 F1 & F3b: keeps backfill watermark pinned across chunks when chunk 1 has unsettled or duplicate-masked results", async () => {
    const { botStore, memoryStore, usageLedger } = setupStores();
    const baseMs = Date.parse("2026-11-01T00:00:00.000Z");
    // 5 rows with queryLimit = 2 -> 3 chunks: [0,1], [2,3], [4]
    for (let i = 0; i < 5; i += 1) {
      const id = `dsp_mc_${i}`;
      const ts = new Date(baseMs + i * 1_000).toISOString();
      memoryStore.createBotDispatch({
        dispatchId: id,
        sourceBotId: "bot-cto",
        targetAgentId: `ag_mc_${i}`,
        action: "create",
        recipeId: null,
        createdAt: ts,
      });
      memoryStore.updateBotDispatchStatus(id, {
        status: "completed",
        completedAt: ts,
        updatedAt: ts,
      });
    }

    let callIdx = 0;
    let mode: "unsettled_chunk1" | "ok" = "unsettled_chunk1";
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { items: RecipeRunIngestItem[] };
      callIdx += 1;
      if (mode === "unsettled_chunk1" && callIdx === 1) {
        // Return row 0 TWICE as conflict and omit row 1 -> F3b dedup must still report unsettledCount=1
        const dupId = parsed.items[0]!.dispatchId;
        return jsonResponse(
          makeOkBody([
            {
              index: 0,
              dispatchId: dupId,
              status: "conflict" as const,
              code: "CONFLICT_SCORE",
              error: "dup-1",
            },
            {
              index: 1,
              dispatchId: dupId,
              status: "conflict" as const,
              code: "CONFLICT_SCORE",
              error: "dup-2",
            },
          ]),
        );
      }
      return jsonResponse(
        makeOkBody(
          parsed.items.map((item, index) => ({
            index,
            dispatchId: item.dispatchId,
            status: "inserted" as const,
          })),
        ),
      );
    });

    const reporter = new HubRecipeRunsReporter({
      botStore,
      memoryStore,
      usageLedger,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetchMock,
      queryLimit: 2,
      warn: () => {},
    });

    // Chunk 1 has unsettled dsp_mc_1; Chunks 2 & 3 succeed completely.
    // Watermark must NOT advance past Chunk 1!
    const run1 = await reporter.backfillHistoricalDispatches({ onlyNonRecipe: true });
    expect(run1).toMatchObject({
      status: "ok",
      batchesSent: 3,
      markedReported: 3,
      conflicts: 1,
    });
    expect(reporter.getBackfillWatermark()).toBeNull();
    expect(memoryStore.getBotDispatch("dsp_mc_1")?.hubReportedAt).toBeNull();
    expect(memoryStore.getBotDispatch("dsp_mc_4")?.hubReportedAt).not.toBeNull();

    // Next run retries only dsp_mc_1 (all others already acked/conflicted) and advances watermark
    mode = "ok";
    const run2 = await reporter.backfillHistoricalDispatches({ onlyNonRecipe: true });
    expect(run2).toMatchObject({ status: "ok", batchesSent: 1, markedReported: 1 });
    expect(reporter.getBackfillWatermark()).toBe("2026-11-01T00:00:01.000Z|dsp_mc_1");

    reporter.dispose();
    memoryStore.close();
    usageLedger.close();
  });
});
