// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BotMemoryStore,
  compareSyncCursors,
  formatCanonicalSyncTimestamp,
} from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import type { HubCredentials } from "../server/hub-credentials.js";
import {
  buildDelegationTransitionIngestItem,
  buildTaskEventIngestItem,
  buildUsageAuditIngestItem,
  buildUsageEventIngestItem,
  HUB_SYNC_STREAM_AUDIT_EVENTS,
  HUB_SYNC_STREAM_DELEGATION_TRANSITIONS,
  HUB_SYNC_STREAM_TASK_EVENTS,
  HUB_SYNC_STREAM_USAGE_EVENTS,
  HubTelemetryReporter,
  normalizeUsageTurnKeyForHub,
  TELEMETRY_AUDIT_INGEST_PATH,
  TELEMETRY_USAGE_INGEST_PATH,
} from "../server/hub-telemetry-reporter.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  resolveEffectiveHubAckStreams,
  STANDALONE_RETENTION_DAYS_DEFAULT,
  TeamCollabSettingsSchema,
} from "../shared/settings.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

const TEST_HUB: HubCredentials = {
  hubUrl: "https://hub.example.test",
  envCredential: "cdah_env_wave2b_test_secret_token_987654",
  envId: 12,
  envSlug: "wave2b-test",
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeOwner(id = "alice") {
  return {
    id,
    name: "Alice",
    email: "alice@acme.example",
    kind: "member" as const,
    assignedAt: "2026-01-01T00:00:00.000Z",
  };
}

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function makeOkIngestResponse(
  keys: string[],
  overrides?: Record<string, "inserted" | "duplicate" | "conflict" | "rejected">,
) {
  let inserted = 0;
  let duplicate = 0;
  let conflict = 0;
  let rejected = 0;
  const results = keys.map((key, index) => {
    const status = overrides?.[key] ?? "inserted";
    if (status === "inserted") inserted += 1;
    else if (status === "duplicate") duplicate += 1;
    else if (status === "conflict") conflict += 1;
    else rejected += 1;
    if (status === "conflict" || status === "rejected") {
      return {
        index,
        key,
        status,
        code: "TEST_REJECT",
        error: "test rejected raw_should_not_echo",
      };
    }
    return { index, key, status };
  });
  return {
    ok: true as const,
    envId: TEST_HUB.envId!,
    envSlug: TEST_HUB.envSlug!,
    summary: { total: keys.length, inserted, duplicate, conflict, rejected },
    results,
  };
}

function setupStores(
  dir: string,
  ledgerOptions?: Partial<ConstructorParameters<typeof UsageLedger>[0]>,
) {
  const botStore = new BotStore({ dataDir: dir });
  const bot = makeBotDefinition({
    id: "bot-cto",
    scope: "team",
    ownerMemberId: "alice",
    teamSlug: "core",
    hubBinding: {
      hubUrl: TEST_HUB.hubUrl,
      envId: TEST_HUB.envId!,
      envSlug: TEST_HUB.envSlug!,
      blueprintId: "bp-1",
      state: "attached",
      lastSyncedDigest: null,
      lastSyncedDetailDigest: null,
      lastSyncedAt: "2026-12-30T00:00:00.000Z",
      lastSeenDigest: null,
      lastSeenAt: null,
    },
  });
  botStore.upsertBot(bot);
  const memoryStore = new BotMemoryStore(botStore);
  const usageLedger = new UsageLedger({ dataDir: dir, ...ledgerOptions });
  return { botStore, memoryStore, usageLedger, bot };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Wave 2B: per-stream Hub ACK pruning gate (D1)", () => {
  it("keeps 90d standalone default, falls back to legacy requireHubAckBeforePrune, and exempts all 4 auxiliary tables", () => {
    expect(DEFAULT_TEAM_COLLAB_SETTINGS.retentionDays).toBe(STANDALONE_RETENTION_DAYS_DEFAULT);
    expect(STANDALONE_RETENTION_DAYS_DEFAULT).toBe(90);
    expect(resolveEffectiveHubAckStreams({ requireHubAckBeforePrune: true })).toEqual({
      turnEvents: true,
      auditEvents: true,
    });
    expect(
      resolveEffectiveHubAckStreams({
        requireHubAckBeforePrune: true,
        requireHubAckStreams: { auditEvents: false },
      }),
    ).toEqual({
      turnEvents: true,
      auditEvents: false,
    });
    const parsed = TeamCollabSettingsSchema.parse({
      requireHubAckStreams: { turnEvents: true, auditEvents: "bad" },
      hubTelemetrySyncEnabled: "bad",
    });
    expect(parsed.requireHubAckStreams).toEqual({ turnEvents: true, auditEvents: undefined });
    expect(parsed.hubTelemetrySyncEnabled).toBe(false);

    const dir = makeTempDir("wave2b-ack-gate-");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ledger = new UsageLedger({
      dataDir: dir,
      getHubBindingState: () => "attached",
      getRetentionDays: () => 90,
      getHubRetentionDays: () => 30,
      getAuditRetentionDays: () => 30,
      getRequireHubAckBeforePrune: () => true,
    });
    const db = (ledger as unknown as { db: DatabaseSync }).db;
    const refMs = Date.parse("2027-01-02T12:00:00.000Z");
    const oldIso = "2026-11-01T10:00:00.000Z";
    const owner = makeOwner();

    ledger.recordTurnEnd({
      agentId: "ag_1",
      turnId: "t_unacked",
      finishedAt: oldIso,
      owner,
      provider: "anthropic",
      model: "claude-sonnet-4",
      outcome: "completed",
      referenceNowMs: Date.parse(oldIso) + 1000,
    });
    ledger.recordTurnEnd({
      agentId: "ag_1",
      turnId: "t_acked",
      finishedAt: oldIso,
      owner,
      provider: "anthropic",
      model: "claude-sonnet-4",
      outcome: "completed",
      referenceNowMs: Date.parse(oldIso) + 1000,
    });
    ledger.markTurnEventsHubAcked(["ag_1:t_acked"], "2026-11-02T00:00:00.000Z");

    ledger.recordAuditEvent({
      auditId: "aud_unacked",
      timestamp: oldIso,
      category: "permission",
      action: "grant",
      riskLevel: "high",
      actorSource: "plugin_rpc",
      summary: "unacked audit",
      referenceNowMs: Date.parse(oldIso) + 1000,
    });
    ledger.recordAuditEvent({
      auditId: "aud_acked",
      timestamp: oldIso,
      category: "permission",
      action: "grant",
      riskLevel: "info",
      actorSource: "plugin_rpc",
      summary: "acked audit",
      referenceNowMs: Date.parse(oldIso) + 1000,
    });
    ledger.markAuditEventsHubAcked(["aud_acked"], "2026-11-02T00:00:00.000Z");

    // Seed all 4 auxiliary tables with hub_acked_at = NULL (expired & terminal)
    db.exec(`
      INSERT INTO budget_alert_events (date, scope_kind, scope_id, level, triggered_at, spent_usd, limit_usd, hub_acked_at)
      VALUES ('2026-11-01', 'member', 'alice', 'warn_80', '${oldIso}', 8, 10, NULL);
      INSERT INTO cross_host_transfers (transfer_id, status, updated_at, hub_acked_at)
      VALUES ('tr_done_unacked', 'succeeded', '${oldIso}', NULL);
      INSERT INTO handoff_annotations (annotation_id, workspace_id, anchor_type, anchor_key, kind, status, author_id, author_name, body, created_at, resolved_at, hub_acked_at)
      VALUES ('ann_res_unacked', 'ws_1', 'workspace', 'general', 'note', 'resolved', 'alice', 'Alice', 'note', '${oldIso}', '${oldIso}', NULL);
      INSERT INTO handoff_events (handoff_id, workspace_id, seq, action_kind, status, to_target_kind, created_at, hub_acked_at)
      VALUES
        ('ho_old_1', 'ws_1', 1, 'handoff', 'claimed', 'member', '${oldIso}', NULL),
        ('ho_latest_2', 'ws_1', 2, 'handoff', 'claimed', 'member', '${oldIso}', NULL),
        ('ho_other_ws_1', 'ws_2', 1, 'handoff', 'claimed', 'member', '${oldIso}', NULL);
    `);

    const res = ledger.pruneExpiredRows({ referenceNowMs: refMs });
    expect(res.deletedTurnEvents).toBe(1);
    expect(res.deletedAuditEvents).toBe(1);
    expect(res.deletedBudgetAlerts).toBe(1);
    expect(res.deletedCrossHostTransfers).toBe(1);
    expect(res.deletedHandoffAnnotations).toBe(1);
    expect(res.deletedHandoffEvents).toBe(1);
    expect(res.ackBlockedSkipped).toEqual({ turnEvents: 1, auditEvents: 1 });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("turnEvents=1"));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("auditEvents=1"));

    // handoff_events retains MAX(seq) per workspace
    const keptHandoffs = (
      db
        .prepare("SELECT handoff_id FROM handoff_events ORDER BY workspace_id ASC, seq ASC")
        .all() as Array<{
        handoff_id: string;
      }>
    ).map((r) => r.handoff_id);
    expect(keptHandoffs).toEqual(["ho_latest_2", "ho_other_ws_1"]);

    // Independent stream override: disable auditEvents gate while keeping turnEvents gated
    const res2 = ledger.pruneExpiredRows({
      referenceNowMs: refMs,
      requireHubAckStreams: { turnEvents: true, auditEvents: false },
    });
    expect(res2.deletedTurnEvents).toBe(0);
    expect(res2.deletedAuditEvents).toBe(1);
    expect(res2.ackBlockedSkipped).toEqual({ turnEvents: 1, auditEvents: 0 });

    // Standalone state disables ACK gate even if legacy requireHubAckBeforePrune is true
    const standaloneRes = ledger.pruneExpiredRows({
      referenceNowMs: refMs,
      hubBindingState: "standalone",
      retentionDays: 7,
      requireHubAckBeforePrune: true,
    });
    expect(standaloneRes.policy.retentionDays).toBe(90);
    expect(standaloneRes.policy.requireHubAckStreams).toEqual({
      turnEvents: false,
      auditEvents: false,
    });

    warnSpy.mockRestore();
    ledger.close();
  });
});

describe("Wave 2B: mixed-precision sync cursor ordering & SQLite keyset pagination", () => {
  it("normalizes canonical 24-char UTC timestamps and compares (epochMs, subMsFrac9, dispatchId)", () => {
    expect(formatCanonicalSyncTimestamp("2027-01-01T00:00:00Z")).toBe("2027-01-01T00:00:00.000Z");
    expect(formatCanonicalSyncTimestamp("2027-01-01T08:00:00.5+08:00")).toBe(
      "2027-01-01T00:00:00.500Z",
    );
    expect(formatCanonicalSyncTimestamp("2027-01-01T00:00:00.500123Z")).toBe(
      "2027-01-01T00:00:00.500Z",
    );
    expect(formatCanonicalSyncTimestamp("2026-02-30T00:00:00Z")).toBeNull();

    expect(compareSyncCursors("2027-01-01T00:00:00Z", "2027-01-01T00:00:00.000Z")).toBe(0);
    expect(compareSyncCursors("2027-01-01T00:00:00Z", "2027-01-01T00:00:00.500Z")).toBe(-1);
    expect(compareSyncCursors("2027-01-01T00:00:00.500123Z", "2027-01-01T00:00:00.500999Z")).toBe(
      -1,
    );
    expect(compareSyncCursors("2027-01-01T08:00:00+08:00", "2027-01-01T00:00:00.000Z")).toBe(0);
    expect(compareSyncCursors("2027-01-01T08:00:01+08:00", "2027-01-01T00:00:00.999Z")).toBe(1);
    expect(
      compareSyncCursors("2027-01-01T00:00:00.500123Z|dsp_a", "2027-01-01T00:00:00.500123Z|dsp_b"),
    ).toBe(-1);
  });

  it("paginates mixed-precision bot_dispatches chronologically with zero stalls or duplicates", () => {
    const dir = makeTempDir("wave2b-cursor-db-");
    const { botStore, memoryStore, usageLedger } = setupStores(dir);
    const db = (memoryStore as unknown as { db: DatabaseSync }).db;
    const rows = [
      ["dsp_plus8", "2027-01-01T07:59:59.900+08:00"], // 23:59:59.900Z (1st)
      ["dsp_000", "2027-01-01T00:00:00.000Z"], // 00:00:00.000Z (2nd: dsp_000 < dsp_z)
      ["dsp_z", "2027-01-01T00:00:00Z"], // 00:00:00.000Z (3rd)
      ["dsp_500", "2027-01-01T00:00:00.500Z"], // 00:00:00.500Z (4th)
      ["dsp_z_500123", "2027-01-01T00:00:00.500123Z"], // 00:00:00.500123Z (5th)
      ["dsp_a_500999", "2027-01-01T00:00:00.500999Z"], // 00:00:00.500999Z (6th: must follow dsp_z_500123!)
      ["dsp_501", "2027-01-01T00:00:00.501Z"], // 00:00:00.501Z (7th)
    ] as const;
    for (const [id, ts] of rows) {
      db.prepare(
        `INSERT INTO bot_dispatches (
           dispatch_id, source_bot_id, target_agent_id, action, status, created_at, updated_at, completed_at
         ) VALUES (?, 'bot-cto', 'ag_1', 'create', 'completed', ?, ?, ?)`,
      ).run(id, ts, ts, ts);
    }

    const expectedOrder = [
      "dsp_plus8",
      "dsp_000",
      "dsp_z",
      "dsp_500",
      "dsp_z_500123",
      "dsp_a_500999",
      "dsp_501",
    ];
    for (const pageSize of [1, 2]) {
      const seen: string[] = [];
      let prevWm: string | null = null;
      const streamKey = `test_cursor_stream_${pageSize}`;
      for (let page = 0; page < 15; page += 1) {
        // Recover afterCursor strictly from persisted hub_sync_state.watermark_cursor.
        const persisted = memoryStore.getHubSyncWatermark(streamKey);
        let afterCursor: { createdAt: string; dispatchId: string } | null = null;
        if (persisted) {
          const sep = persisted.indexOf("|");
          afterCursor = {
            createdAt: persisted.slice(0, sep),
            dispatchId: persisted.slice(sep + 1),
          };
        }
        const batch = memoryStore.listPendingHubReportDispatches(pageSize, {
          includeNonRecipe: true,
          terminalOnly: true,
          order: "asc",
          afterCursor,
        });
        if (batch.length === 0) break;
        for (const item of batch) {
          seen.push(item.dispatchId);
        }
        const last = batch[batch.length - 1]!;
        expect(
          memoryStore.advanceHubSyncWatermark(streamKey, `${last.createdAt}|${last.dispatchId}`),
        ).toBe(true);
        const nextWm = memoryStore.getHubSyncWatermark(streamKey);
        expect(nextWm).not.toBeNull();
        expect(nextWm).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.(?:\d{3}|\d{9})Z\|/);
        if (prevWm) {
          expect(compareSyncCursors(nextWm!, prevWm)).toBe(1);
        }
        prevWm = nextWm;
      }
      expect(seen).toEqual(expectedOrder);
      expect(memoryStore.getHubSyncWatermark(streamKey)).toBe("2027-01-01T00:00:00.501Z|dsp_501");
    }

    // Verify lossless 9-digit persistence on sub-ms rows and 24-char persistence on whole-ms rows
    expect(
      memoryStore.advanceHubSyncWatermark("test_wm_fmt", "2027-01-01T00:00:00.500123Z|dsp_z"),
    ).toBe(true);
    expect(memoryStore.getHubSyncWatermark("test_wm_fmt")).toBe(
      "2027-01-01T00:00:00.500123Z".replace("500123Z", "500123000Z") + "|dsp_z",
    );
    expect(
      memoryStore.advanceHubSyncWatermark("test_wm_fmt", "2027-01-01T00:00:00.500999Z|dsp_a"),
    ).toBe(true);
    expect(memoryStore.getHubSyncWatermark("test_wm_fmt")).toBe(
      "2027-01-01T00:00:00.500999000Z|dsp_a",
    );
    // Regression check: earlier sub-ms row must NOT overwrite later sub-ms watermark
    expect(
      memoryStore.advanceHubSyncWatermark("test_wm_fmt", "2027-01-01T00:00:00.500123Z|dsp_z"),
    ).toBe(false);
    expect(
      memoryStore.advanceHubSyncWatermark("test_wm_fmt", "2027-01-01T00:00:00.501000Z|dsp_b"),
    ).toBe(true);
    expect(memoryStore.getHubSyncWatermark("test_wm_fmt")).toBe("2027-01-01T00:00:00.501Z|dsp_b");

    usageLedger.close();
    memoryStore.close();
    void botStore;
  });

  it("handles ISO-8601 offsets (+0800, +05:30, -0400), lowercase t/z, >9 fractional digits, .999999999Z, pre-1970, bare dates, and invalid dates across persisted watermarks", () => {
    const dir = makeTempDir("wave2b-iso-matrix-");
    const { memoryStore, usageLedger } = setupStores(dir);
    const db = (memoryStore as unknown as { db: DatabaseSync }).db;
    const rows = [
      ["inv_a", "zzz-bad"], // invalid sentinel, id 1st
      ["inv_b", "aaa-bad"], // invalid sentinel, id 2nd (ASCII ts < inv_a must NOT stall!)
      ["inv_bare_date", "2027-01-01"], // bare date without time/TZ -> invalid sentinel in both SQL & JS
      ["inv_blank_ws", "   "], // whitespace-only -> invalid sentinel
      ["inv_cal", "2027-02-30T00:00:00Z"], // calendar rollover -> invalid sentinel
      ["inv_lead_ws", " 2027-01-01T00:00:00Z"], // leading whitespace only -> invalid sentinel (must not trim/promote)
      ["inv_no_tz", "2027-01-01T00:00:00"], // missing timezone -> invalid sentinel
      ["inv_space", "2027-01-01 00:00:00"], // space separator + no TZ -> invalid sentinel
      ["inv_space_z", "2027-01-01 00:00:00Z"], // space separator -> invalid sentinel
      ["inv_txt", "not-a-date"], // invalid sentinel
      ["inv_ws", " 2027-01-01T00:00:00Z "], // leading/trailing whitespace -> invalid sentinel
      ["dsp_1969", "1969-12-31T23:59:59.500Z"], // valid pre-1970 (epochSec=-1, must sort AFTER sentinel!)
      ["dsp_m4", "2026-12-31T20:00:00-04:00"], // 2027-01-01T00:00:00.000Z
      ["dsp_p800", "2027-01-01T08:00:00+0800"], // 2027-01-01T00:00:00.000Z
      ["dsp_p530", "2027-01-01T05:30:00.250+05:30"], // 2027-01-01T00:00:00.250Z
      ["dsp_lower_tz", "2027-01-01t00:00:00.500z"], // 2027-01-01T00:00:00.500Z
      ["dsp_m400_frac", "2026-12-31T20:00:00.500-0400"], // 2027-01-01T00:00:00.500Z
      ["dsp_p800_frac", "2027-01-01T08:00:00.500+0800"], // 2027-01-01T00:00:00.500Z
      ["dsp_12d", "2027-01-01T00:00:00.500123456789Z"], // truncated to .500123456Z
      ["dsp_999999", "2027-01-01T00:00:00.999999Z"], // sec=1798761600, ns=999999000
      ["dsp_999999999", "2027-01-01T00:00:00.999999999Z"], // sec=1798761600, ns=999999999
      ["dsp_next", "2027-01-01T00:00:01.000Z"], // sec=1798761601, ns=0
    ] as const;
    for (const [id, ts] of rows) {
      db.prepare(
        `INSERT INTO bot_dispatches (
           dispatch_id, source_bot_id, target_agent_id, action, status, created_at, updated_at, completed_at
         ) VALUES (?, 'bot-cto', 'ag_1', 'create', 'completed', ?, ?, ?)`,
      ).run(id, ts, ts, ts);
    }

    // Verify compareSyncCursors matches SQL sentinel ordering directly
    expect(compareSyncCursors("zzz-bad|inv_a", "aaa-bad|inv_b")).toBe(-1);
    expect(
      compareSyncCursors("2027-02-30T00:00:00Z|inv_cal", "1969-12-31T23:59:59.500Z|dsp_1969"),
    ).toBe(-1);
    expect(
      compareSyncCursors("2027-01-01|inv_bare_date", "1969-12-31T23:59:59.500Z|dsp_1969"),
    ).toBe(-1);
    expect(
      compareSyncCursors(" 2027-01-01T00:00:00Z |inv_ws", "1969-12-31T23:59:59.500Z|dsp_1969"),
    ).toBe(-1);
    expect(
      compareSyncCursors(" 2027-01-01T00:00:00Z|inv_lead_ws", "1969-12-31T23:59:59.500Z|dsp_1969"),
    ).toBe(-1);
    expect(compareSyncCursors("   |inv_blank_ws", "1969-12-31T23:59:59.500Z|dsp_1969")).toBe(-1);

    const expected = [
      "inv_a",
      "inv_b",
      "inv_bare_date",
      "inv_blank_ws",
      "inv_cal",
      "inv_lead_ws",
      "inv_no_tz",
      "inv_space",
      "inv_space_z",
      "inv_txt",
      "inv_ws",
      "dsp_1969",
      "dsp_m4",
      "dsp_p800",
      "dsp_p530",
      "dsp_lower_tz",
      "dsp_m400_frac",
      "dsp_p800_frac",
      "dsp_12d",
      "dsp_999999",
      "dsp_999999999",
      "dsp_next",
    ];
    for (const pageSize of [1, 2]) {
      const seen: string[] = [];
      let prevWm: string | null = null;
      const streamKey = `test_iso_matrix_${pageSize}`;
      for (let page = 0; page < 30; page += 1) {
        const persisted = memoryStore.getHubSyncWatermark(streamKey);
        let afterCursor: { createdAt: string; dispatchId: string } | null = null;
        if (persisted) {
          const sep = persisted.indexOf("|");
          afterCursor = {
            createdAt: persisted.slice(0, sep),
            dispatchId: persisted.slice(sep + 1),
          };
        }
        const batch = memoryStore.listPendingHubReportDispatches(pageSize, {
          includeNonRecipe: true,
          terminalOnly: true,
          order: "asc",
          afterCursor,
        });
        if (batch.length === 0) break;
        for (const item of batch) {
          seen.push(item.dispatchId);
        }
        const last = batch[batch.length - 1]!;
        expect(
          memoryStore.advanceHubSyncWatermark(streamKey, `${last.createdAt}|${last.dispatchId}`),
        ).toBe(true);
        const nextWm = memoryStore.getHubSyncWatermark(streamKey);
        if (prevWm) {
          expect(compareSyncCursors(nextWm!, prevWm)).toBe(1);
        }
        prevWm = nextWm;
      }
      expect(seen).toEqual(expected);
    }

    // Explicit round-trip check: not-a-date -> invalid calendar -> valid ISO, never stalling
    const rt = "test_invalid_roundtrip";
    expect(memoryStore.advanceHubSyncWatermark(rt, "not-a-date|inv_txt")).toBe(true);
    expect(memoryStore.advanceHubSyncWatermark(rt, "2027-02-30T00:00:00Z|inv_txt_2")).toBe(true);
    expect(memoryStore.advanceHubSyncWatermark(rt, "1969-12-31T23:59:59.500Z|dsp_1969")).toBe(true);
    expect(memoryStore.getHubSyncWatermark(rt)).toBe("1969-12-31T23:59:59.500Z|dsp_1969");

    usageLedger.close();
    memoryStore.close();
  });
});

describe("Wave 2B: HubTelemetryReporter (4 streams, sanitization, backoff, legacy Hub)", () => {
  it("stays disabled by default and silently skips in standalone mode with zero warnings", async () => {
    const dir = makeTempDir("wave2b-disabled-");
    const { botStore, memoryStore, usageLedger } = setupStores(dir);
    const fetchSpy = vi.fn();
    const warnSpy = vi.fn();

    usageLedger.recordTurnEnd({
      agentId: "ag_1",
      turnId: "t_1",
      finishedAt: "2027-01-02T01:00:00.000Z",
      owner: makeOwner(),
      provider: "anthropic",
      model: "claude-sonnet-4",
      outcome: "completed",
    });

    const disabledReporter = new HubTelemetryReporter({
      botStore,
      memoryStore,
      usageLedger,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetchSpy as unknown as typeof fetch,
      warn: warnSpy,
    });
    expect(await disabledReporter.flush()).toEqual({ status: "disabled" });
    expect(fetchSpy).not.toHaveBeenCalled();

    const standaloneReporter = new HubTelemetryReporter({
      botStore,
      memoryStore,
      usageLedger,
      getEnabled: () => true,
      loadCredentials: () => ({ ok: false, reason: "file_missing" }),
      fetchImpl: fetchSpy as unknown as typeof fetch,
      warn: warnSpy,
    });
    expect(await standaloneReporter.flush()).toEqual({
      status: "skipped",
      reason: "no_credentials",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();

    usageLedger.close();
    memoryStore.close();
  });

  it("uploads all 4 streams with strict allowlists, strips sensitive items without echoing secrets, and handles partial rejects", async () => {
    const dir = makeTempDir("wave2b-4streams-");
    const { botStore, memoryStore, usageLedger } = setupStores(dir);
    const dbUsage = (usageLedger as unknown as { db: DatabaseSync }).db;
    const dbMem = (memoryStore as unknown as { db: DatabaseSync }).db;
    const warnSpy = vi.fn();
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];

    // 1. usage_events: 1 clean, 1 sensitive, 1 non-terminal, 1 will be rejected by Hub
    usageLedger.recordTurnEnd({
      agentId: "ag_1",
      turnId: "t_clean",
      finishedAt: "2027-01-02T01:00:00Z",
      owner: makeOwner(),
      provider: "anthropic",
      model: "claude-sonnet-4",
      outcome: "completed",
      promptPreview: "SECRET PROMPT SHOULD NEVER UPLOAD",
      resultSummary: "SECRET RESULT SHOULD NEVER UPLOAD",
      nudgeQuote: "SECRET NUDGE QUOTE",
    });
    usageLedger.recordTurnEnd({
      agentId: "ag_1",
      turnId: "t_will_reject",
      finishedAt: "2027-01-02T01:01:00.000Z",
      owner: makeOwner(),
      provider: "anthropic",
      model: "claude-sonnet-4",
      outcome: "completed",
    });
    usageLedger.recordTurnEnd({
      agentId: "ag_1",
      turnId: "t_running",
      finishedAt: "2027-01-02T01:02:00.000Z",
      owner: makeOwner(),
      provider: "anthropic",
      model: "claude-sonnet-4",
      outcome: "running",
    });
    dbUsage
      .prepare(
        `INSERT INTO turn_events (
           turn_key, turn_id, timestamp, date, owner_id, owner_name, owner_email, owner_kind,
           agent_id, provider, outcome, duration_ms, input_tokens, cached_input_tokens, output_tokens, cost_usd, cost_source
         ) VALUES (?, ?, ?, '2027-01-02', 'alice', 'Alice', 'a@b.c', 'member', 'ag_1', 'anthropic', 'completed', 10, 1, 0, 1, 0, 'reported')`,
      )
      .run("sk-supersecretkey123456789", "t_secret", "2027-01-02T01:00:30.000Z");

    // 2. audit_events: 1 clean (riskLevel info -> low), 1 sensitive
    usageLedger.recordAuditEvent({
      auditId: "aud_clean_1",
      timestamp: "2027-01-02T01:03:00+08:00",
      category: "permission",
      action: "grant_once",
      riskLevel: "info",
      actorSource: "plugin_rpc",
      actorId: "alice",
      actorName: "Alice Secret Display Name",
      deviceReaderId: "dev_secret",
      summary: "FREE TEXT SUMMARY MUST NOT UPLOAD",
      detail: "FREE TEXT DETAIL MUST NOT UPLOAD",
    });
    dbUsage
      .prepare(
        `INSERT INTO audit_events (
           audit_id, timestamp, date, category, action, risk_level, actor_source, summary
         ) VALUES ('aud_mem_leak', '2027-01-02T01:03:30.000Z', '2027-01-02', 'permission', 'read:/Users/jerry/MEMORY.md', 'high', 'system', 'leak')`,
      )
      .run();

    // 3. task_events
    dbMem
      .prepare(
        `INSERT INTO bot_task_events (
           event_id, task_id, event_kind, actor_kind, actor_id, from_status, to_status, summary, detail_json, created_at
         ) VALUES ('tev_1', 'tsk_1', 'status_changed', 'bot', 'bot-cto', 'pending', 'completed', 'SECRET SUMMARY', '{"x":1}', '2027-01-02T01:04:00Z')`,
      )
      .run();

    // 4. delegation_transitions
    dbMem
      .prepare(
        `INSERT INTO bot_delegations (
           delegation_id, caller_agent_id, caller_title, caller_bot_id, depth, delegation_chain,
           bot_id, bot_name, bot_thread_id, bot_agent_id, actor_member_id, task_summary,
           intent, mode, status, verdict, result_summary, outcome_kind, callback_last_error,
           sync_fallback, task_id, created_at, updated_at
         ) VALUES (
           'dlg_1', 'ag_c', 'SECRET CALLER TITLE', 'bot-cto', 1, '["secret"]',
           'bot-cto', 'CTO', 'thr_1', 'ag_b', 'alice', 'SECRET TASK SUMMARY',
           'task', 'async', 'running', NULL, 'SECRET RESULT', NULL, 'SECRET ERR',
           0, 'tsk_1', '2027-01-02T01:05:00.000Z', '2027-01-02T01:05:00.000Z'
         )`,
      )
      .run();

    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const parsedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      requests.push({ url, body: parsedBody });
      const items = (parsedBody.items as Array<Record<string, unknown>>) ?? [];
      const keys = items.map((it) =>
        url.endsWith(TELEMETRY_USAGE_INGEST_PATH) ? String(it.turnKey) : String(it.sourceEventId),
      );
      const overrides: Record<string, "rejected"> = {};
      if (keys.includes("ag_1:t_will_reject")) {
        overrides["ag_1:t_will_reject"] = "rejected";
      }
      return jsonResponse(makeOkIngestResponse(keys, overrides));
    });

    const reporter = new HubTelemetryReporter({
      botStore,
      memoryStore,
      usageLedger,
      getEnabled: () => true,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      warn: warnSpy,
    });

    const res = await reporter.flush(Date.parse("2027-01-02T02:00:00.000Z"));
    expect(res.status).toBe("ok");
    if (res.status !== "ok") return;

    expect(res.acked).toBe(4); // t_clean, aud_clean_1, tev_1, dlg_1:running
    expect(res.rejected).toBe(1); // t_will_reject
    expect(res.skippedSensitive).toBe(2); // sk-..., MEMORY.md

    // Verify zero forbidden strings or fields leaked
    const serializedAll = JSON.stringify(requests);
    for (const forbidden of [
      "sk-supersecretkey123456789",
      "MEMORY.md",
      "/Users/jerry",
      "SECRET PROMPT",
      "SECRET RESULT",
      "SECRET NUDGE QUOTE",
      "FREE TEXT SUMMARY",
      "FREE TEXT DETAIL",
      "Alice Secret Display Name",
      "dev_secret",
      "SECRET SUMMARY",
      "SECRET CALLER TITLE",
      "SECRET TASK SUMMARY",
      "SECRET ERR",
      "envId",
      "env_id",
      "ownerUserId",
      "prompt_preview",
      "result_summary",
      "changed_files_json",
      "pr_url",
      "nudge_quote",
      "owner_email",
      "owner_name",
      "quota_reset_at",
      "detail_json",
      "delegation_chain",
    ]) {
      expect(serializedAll).not.toContain(forbidden);
    }

    // Warnings never echo offending sensitive strings
    const warnText = warnSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(warnText).not.toContain("sk-supersecretkey123456789");
    expect(warnText).not.toContain("/Users/jerry");
    expect(warnText).not.toContain("MEMORY.md");
    expect(warnText).not.toContain("raw_should_not_echo");

    // Partial reject keeps t_will_reject un-acked and pins usage_events watermark
    const turnRows = dbUsage
      .prepare("SELECT turn_id, hub_acked_at FROM turn_events ORDER BY id ASC")
      .all() as Array<{ turn_id: string; hub_acked_at: string | null }>;
    expect(turnRows.find((r) => r.turn_id === "t_clean")?.hub_acked_at).not.toBeNull();
    expect(turnRows.find((r) => r.turn_id === "t_will_reject")?.hub_acked_at).toBeNull();
    expect(memoryStore.getHubSyncWatermark(HUB_SYNC_STREAM_USAGE_EVENTS)).toBeNull();
    expect(memoryStore.getHubSyncWatermark(HUB_SYNC_STREAM_AUDIT_EVENTS)).toBe(
      "2027-01-01T17:03:00.000Z",
    );
    expect(memoryStore.getHubSyncWatermark(HUB_SYNC_STREAM_TASK_EVENTS)).toBe(
      "2027-01-02T01:04:00.000Z",
    );
    expect(memoryStore.getHubSyncWatermark(HUB_SYNC_STREAM_DELEGATION_TRANSITIONS)).toBe(
      "2027-01-02T01:05:00.000Z",
    );

    // Verify riskLevel mapping info -> low
    const auditReq = requests.find((r) => r.url.endsWith(TELEMETRY_AUDIT_INGEST_PATH));
    const auditItems = Array.isArray(auditReq?.body.items)
      ? (auditReq.body.items as Array<Record<string, unknown>>)
      : [];
    expect(auditItems[0]?.riskLevel).toBe("low");

    // Transition delegation status running -> completed emits a NEW sourceEventId
    dbMem
      .prepare(
        `UPDATE bot_delegations SET status = 'completed', verdict = 'APPROVE', updated_at = '2027-01-02T01:10:00.000Z' WHERE delegation_id = 'dlg_1'`,
      )
      .run();
    const res2 = await reporter.flush(Date.parse("2027-01-02T02:01:00.000Z"));
    expect(res2.status).toBe("ok");
    if (res2.status === "ok") {
      expect(res2.streams[HUB_SYNC_STREAM_DELEGATION_TRANSITIONS].acked).toBe(1);
    }

    usageLedger.close();
    memoryStore.close();
  });

  it("obeys 429 Retry-After and gracefully stops on legacy Hub 404/400 without advancing watermark", async () => {
    const dir = makeTempDir("wave2b-backoff-");
    const { botStore, memoryStore, usageLedger } = setupStores(dir);
    const dbUsage = (usageLedger as unknown as { db: DatabaseSync }).db;
    const warnSpy = vi.fn();

    usageLedger.recordTurnEnd({
      agentId: "ag_1",
      turnId: "t_b1",
      finishedAt: "2027-01-02T01:00:00.000Z",
      owner: makeOwner(),
      provider: "anthropic",
      model: "claude-sonnet-4",
      outcome: "completed",
    });

    let mode: "429" | "404" | "400" | "ok" = "429";
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      if (mode === "429") {
        return jsonResponse({ error: "RATE_LIMITED" }, 429, { "retry-after": "120" });
      }
      if (mode === "404") {
        return jsonResponse({ error: "NOT_FOUND" }, 404);
      }
      if (mode === "400") {
        return jsonResponse({ error: "INVALID_REQUEST" }, 400);
      }
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        items: Array<{ turnKey: string }>;
      };
      return jsonResponse(makeOkIngestResponse(parsed.items.map((i) => i.turnKey)));
    });

    const reporter = new HubTelemetryReporter({
      botStore,
      memoryStore,
      usageLedger,
      getEnabled: () => true,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      warn: warnSpy,
    });

    const t0 = Date.parse("2027-01-02T02:00:00.000Z");
    const r429 = await reporter.flush(t0);
    expect(r429.status).toBe("stopped");
    if (r429.status === "stopped") {
      expect(r429.reason).toBe("rate_limited");
      expect(r429.nextAttemptAtMs).toBe(t0 + 120_000);
    }
    expect(await reporter.flush(t0 + 60_000)).toEqual({
      status: "backoff",
      nextAttemptAtMs: t0 + 120_000,
    });

    // Legacy 404 after backoff
    mode = "404";
    const r404 = await reporter.flush(t0 + 120_000);
    expect(r404.status).toBe("stopped");
    if (r404.status === "stopped") {
      expect(r404.reason).toBe("endpoint_unavailable");
      expect(r404.httpStatus).toBe(404);
    }
    expect(memoryStore.getHubSyncWatermark(HUB_SYNC_STREAM_USAGE_EVENTS)).toBeNull();
    expect(
      (
        dbUsage.prepare("SELECT hub_acked_at FROM turn_events WHERE turn_id = 't_b1'").get() as {
          hub_acked_at: string | null;
        }
      ).hub_acked_at,
    ).toBeNull();

    // Legacy 400 after backoff
    mode = "400";
    const r400 = await reporter.flush(t0 + 120_000 + 15 * 60_000);
    expect(r400.status).toBe("stopped");
    if (r400.status === "stopped") {
      expect(r400.reason).toBe("endpoint_unavailable");
      expect(r400.httpStatus).toBe(400);
    }
    expect(memoryStore.getHubSyncWatermark(HUB_SYNC_STREAM_USAGE_EVENTS)).toBeNull();

    // Recovery catches up cleanly
    mode = "ok";
    const rOk = await reporter.flush(t0 + 120_000 + 20 * 60_000);
    expect(rOk.status).toBe("ok");
    if (rOk.status === "ok") {
      expect(rOk.acked).toBe(1);
    }
    expect(memoryStore.getHubSyncWatermark(HUB_SYNC_STREAM_USAGE_EVENTS)).toBe(
      "2027-01-02T01:00:00.000Z",
    );

    usageLedger.close();
    memoryStore.close();
  });

  it("blocks sensitive builders across all 4 item constructors", () => {
    expect(
      buildUsageEventIngestItem({
        id: 1,
        turnKey: "ag:t1",
        turnId: "t1",
        dispatchId: null,
        ownerId: "alice",
        ownerKind: "member",
        workspaceId: "ws_1",
        agentId: "ag_1",
        provider: "openai",
        model: "gpt-5",
        outcome: "completed",
        stopKind: "completed",
        nudgeKind: null,
        asksUser: false,
        durationMs: 100,
        inputTokens: 10,
        cachedInputTokens: 0,
        outputTokens: 5,
        toolCallCount: 1,
        costUsd: 0.01,
        costSource: "reported",
        timestamp: "2027-01-02T01:00:00Z",
      }).ok,
    ).toBe(true);

    // R1 #1 & #2: model=null normalizes to "unknown"; unclaimed/non-member owner maps to memberId=null
    const nullModelUnclaimed = buildUsageEventIngestItem({
      id: 2,
      turnKey: "ag:t2",
      turnId: "t2",
      dispatchId: null,
      ownerId: "unclaimed",
      ownerKind: "member",
      workspaceId: "ws_1",
      agentId: "ag_1",
      provider: "openai",
      model: null,
      outcome: "completed",
      stopKind: "completed",
      nudgeKind: null,
      asksUser: false,
      durationMs: 50,
      inputTokens: 5,
      cachedInputTokens: 0,
      outputTokens: 2,
      toolCallCount: 0,
      costUsd: 0,
      costSource: "none",
      timestamp: "2027-01-02T01:00:00Z",
    });
    expect(nullModelUnclaimed.ok).toBe(true);
    if (nullModelUnclaimed.ok) {
      expect(nullModelUnclaimed.item.model).toBe("unknown");
      expect(nullModelUnclaimed.item.memberId).toBeNull();
    }
    const botOwner = buildUsageEventIngestItem({
      id: 3,
      turnKey: "ag:t3",
      turnId: "t3",
      dispatchId: null,
      ownerId: "bot-cto",
      ownerKind: "bot",
      workspaceId: "ws_1",
      agentId: "ag_1",
      provider: "openai",
      model: "gpt-5",
      outcome: "completed",
      stopKind: "completed",
      nudgeKind: null,
      asksUser: false,
      durationMs: 50,
      inputTokens: 5,
      cachedInputTokens: 0,
      outputTokens: 2,
      toolCallCount: 0,
      costUsd: 0,
      costSource: "none",
      timestamp: "2027-01-02T01:00:00Z",
    });
    expect(botOwner.ok).toBe(true);
    if (botOwner.ok) {
      expect(botOwner.item.memberId).toBeNull();
    }

    // R1 #6: Hub-aligned regex & underscore-prefix sensitive patterns
    const colonActor = buildUsageAuditIngestItem({
      id: 2,
      auditId: "aud_colon_actor",
      category: "permission",
      action: "grant",
      riskLevel: "info",
      actorSource: "system",
      actorId: `member:alice:${"x".repeat(60)}`,
      targetOwnerId: "target:bob:42",
      workspaceId: null,
      agentId: null,
      requestId: null,
      isCrossMember: false,
      isPersistent: false,
      timestamp: "2027-01-02T01:00:00Z",
    });
    expect(colonActor.ok).toBe(true);

    expect(
      buildTaskEventIngestItem({
        eventId: "tev_bad_status",
        taskId: "tsk_1",
        eventKind: "status_changed",
        actorKind: "bot",
        actorId: "bot-cto",
        fromStatus: "pending:bad",
        toStatus: "done",
        fromBotId: null,
        toBotId: null,
        createdAt: "2027-01-02T01:00:00Z",
      }),
    ).toEqual({ ok: false, sensitive: false, code: "INVALID_FROM_STATUS" });

    for (const secret of [
      "agent_sk-1234",
      "foo_MEMORY.md",
      "foo_ghp_abcd",
      "ghp_a-bc",
      "foo_glpat-1234",
      "foo_eyJabcd",
    ]) {
      expect(
        buildUsageAuditIngestItem({
          id: 9,
          auditId: "aud_s",
          category: "permission",
          action: "read",
          riskLevel: "low",
          actorSource: "system",
          actorId: secret,
          targetOwnerId: null,
          workspaceId: null,
          agentId: null,
          requestId: null,
          isCrossMember: false,
          isPersistent: false,
          timestamp: "2027-01-02T01:00:00Z",
        }),
      ).toEqual({ ok: false, sensitive: true, code: "SENSITIVE_CONTENT_FORBIDDEN" });
    }

    expect(
      buildUsageAuditIngestItem({
        id: 1,
        auditId: "aud_1",
        category: "permission",
        action: "read",
        riskLevel: "info",
        actorSource: "system",
        actorId: "glpat-secret12345",
        targetOwnerId: null,
        workspaceId: null,
        agentId: null,
        requestId: null,
        isCrossMember: false,
        isPersistent: false,
        timestamp: "2027-01-02T01:00:00Z",
      }),
    ).toEqual({ ok: false, sensitive: true, code: "SENSITIVE_CONTENT_FORBIDDEN" });

    expect(
      buildTaskEventIngestItem({
        eventId: "tev_1",
        taskId: "tsk_profiles/secret",
        eventKind: "status_changed",
        actorKind: "bot",
        actorId: "bot-cto",
        fromStatus: "pending",
        toStatus: "done",
        fromBotId: null,
        toBotId: null,
        createdAt: "2027-01-02T01:00:00Z",
      }),
    ).toEqual({ ok: false, sensitive: true, code: "SENSITIVE_CONTENT_FORBIDDEN" });

    expect(
      buildDelegationTransitionIngestItem({
        delegationId: "dlg_1",
        sourceEventId: "dlg_1:completed",
        taskId: "tsk_1",
        callerBotId: "bot-cto",
        toBotId: "cdah_env_leak",
        actorId: "alice",
        depth: 1,
        intent: "task",
        mode: "async",
        status: "completed",
        verdict: "APPROVE",
        outcomeKind: "ok",
        syncFallback: false,
        updatedAt: "2027-01-02T01:00:00Z",
      }),
    ).toEqual({ ok: false, sensitive: true, code: "SENSITIVE_CONTENT_FORBIDDEN" });
  });

  it("excludes detached bots in SQL so 505 earlier detached delegations never starve attached ones", async () => {
    const dir = makeTempDir("wave2b-delegation-starve-");
    const { botStore, memoryStore, usageLedger } = setupStores(dir);
    botStore.upsertBot(
      makeBotDefinition({
        id: "bot-detached",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "core",
        hubBinding: {
          hubUrl: TEST_HUB.hubUrl,
          envId: TEST_HUB.envId!,
          envSlug: TEST_HUB.envSlug!,
          blueprintId: "bp-det",
          state: "detached",
          lastSyncedDigest: null,
          lastSyncedDetailDigest: null,
          lastSyncedAt: null,
          lastSeenDigest: null,
          lastSeenAt: null,
        },
      }),
    );
    const dbMem = (memoryStore as unknown as { db: DatabaseSync }).db;
    const insertStmt = dbMem.prepare(
      `INSERT INTO bot_delegations (
         delegation_id, caller_agent_id, depth, bot_id, bot_name, bot_thread_id, bot_agent_id,
         task_summary, intent, mode, status, sync_fallback, created_at, updated_at
       ) VALUES (?, 'ag_c', 0, ?, 'Bot', 'thr', 'ag_b', 's', 'task', 'async', 'completed', 0, ?, ?)`,
    );
    dbMem.exec("BEGIN IMMEDIATE");
    for (let i = 0; i < 505; i += 1) {
      const ts = new Date(Date.parse("2027-01-01T00:00:00.000Z") + i * 1000).toISOString();
      insertStmt.run(`dlg_det_${i}`, "bot-detached", ts, ts);
    }
    insertStmt.run(
      "dlg_attached_ok",
      "bot-cto",
      "2027-01-02T01:00:00.000Z",
      "2027-01-02T01:00:00.000Z",
    );
    dbMem.exec("COMMIT");

    const sentIds: string[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        items: Array<{ sourceEventId: string }>;
      };
      const keys = parsed.items.map((it) => it.sourceEventId);
      sentIds.push(...keys);
      return jsonResponse(makeOkIngestResponse(keys));
    });
    const reporter = new HubTelemetryReporter({
      botStore,
      memoryStore,
      usageLedger,
      getEnabled: () => true,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      warn: vi.fn(),
    });
    const res = await reporter.flush(Date.parse("2027-01-02T02:00:00.000Z"));
    expect(res.status).toBe("ok");
    expect(sentIds).toEqual(["dlg_attached_ok:completed"]);

    usageLedger.close();
    memoryStore.close();
  });

  it("falls back to itemRes.index only for rejected/conflict (never inserted/duplicate) and short-circuits empty budget", async () => {
    const dir = makeTempDir("wave2b-index-fallback-");
    const { botStore, memoryStore, usageLedger } = setupStores(dir);
    const dbUsage = (usageLedger as unknown as { db: DatabaseSync }).db;
    const warnSpy = vi.fn();

    usageLedger.recordTurnEnd({
      agentId: "ag_1",
      turnId: "t_invalid_key_reject",
      finishedAt: "2027-01-02T01:00:00.000Z",
      owner: makeOwner(),
      provider: "anthropic",
      model: "claude-sonnet-4",
      outcome: "completed",
    });
    usageLedger.recordTurnEnd({
      agentId: "ag_1",
      turnId: "t_valid_ok",
      finishedAt: "2027-01-02T01:01:00.000Z",
      owner: makeOwner(),
      provider: "anthropic",
      model: "claude-sonnet-4",
      outcome: "completed",
    });
    usageLedger.recordAuditEvent({
      auditId: "aud_skip_budget",
      timestamp: "2027-01-02T01:02:00.000Z",
      category: "permission",
      action: "grant",
      riskLevel: "info",
      actorSource: "system",
      summary: "should not be queried when budget=1 consumed",
    });
    const auditSpy = vi.spyOn(usageLedger, "listPendingHubAuditEvents");

    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        items: Array<{ turnKey: string }>;
      };
      expect(parsed.items).toHaveLength(2);
      return jsonResponse({
        ok: true,
        envId: TEST_HUB.envId!,
        envSlug: TEST_HUB.envSlug!,
        summary: { total: 2, inserted: 1, duplicate: 0, conflict: 0, rejected: 1 },
        results: [
          { index: 0, key: "(invalid)", status: "rejected", code: "SENSITIVE_CONTENT_FORBIDDEN" },
          { index: 1, key: parsed.items[1]!.turnKey, status: "inserted" },
        ],
      });
    });

    const reporter = new HubTelemetryReporter({
      botStore,
      memoryStore,
      usageLedger,
      maxBatchesPerTick: 1,
      getEnabled: () => true,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      warn: warnSpy,
    });
    const res = await reporter.flush(Date.parse("2027-01-02T02:00:00.000Z"));
    expect(res.status).toBe("ok");
    if (res.status === "ok") {
      expect(res.rejected).toBe(1);
      expect(res.acked).toBe(1);
    }
    // Budget exhausted by usage_events -> audit_events SQL scan must not run
    expect(auditSpy).not.toHaveBeenCalled();

    const rejectedState = memoryStore.getHubSyncState(
      HUB_SYNC_STREAM_USAGE_EVENTS,
      "ag_1:t_invalid_key_reject",
    );
    expect(rejectedState?.status).toBe("rejected");
    expect(rejectedState?.lastErrorCode).toBe("SENSITIVE_CONTENT_FORBIDDEN");
    const rows = dbUsage
      .prepare("SELECT turn_id, hub_acked_at FROM turn_events ORDER BY id ASC")
      .all() as Array<{ turn_id: string; hub_acked_at: string | null }>;
    expect(rows.find((r) => r.turn_id === "t_invalid_key_reject")?.hub_acked_at).toBeNull();
    expect(rows.find((r) => r.turn_id === "t_valid_ok")?.hub_acked_at).not.toBeNull();
    expect(memoryStore.getHubSyncWatermark(HUB_SYNC_STREAM_USAGE_EVENTS)).toBeNull();

    // Also verify inserted with mismatched key NEVER ACKs via index fallback
    const dir2 = makeTempDir("wave2b-no-ack-index-");
    const s2 = setupStores(dir2);
    s2.usageLedger.recordTurnEnd({
      agentId: "ag_2",
      turnId: "t_no_ack_by_index",
      finishedAt: "2027-01-02T01:00:00.000Z",
      owner: makeOwner(),
      provider: "anthropic",
      model: "claude-sonnet-4",
      outcome: "completed",
    });
    const rep2 = new HubTelemetryReporter({
      botStore: s2.botStore,
      memoryStore: s2.memoryStore,
      usageLedger: s2.usageLedger,
      getEnabled: () => true,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: (async () =>
        jsonResponse({
          ok: true,
          envId: TEST_HUB.envId!,
          envSlug: TEST_HUB.envSlug!,
          summary: { total: 1, inserted: 1, duplicate: 0, conflict: 0, rejected: 0 },
          results: [{ index: 0, key: "(invalid)", status: "inserted" }],
        })) as unknown as typeof fetch,
      warn: vi.fn(),
    });
    const r2 = await rep2.flush(Date.parse("2027-01-02T02:00:00.000Z"));
    expect(r2.status).toBe("ok");
    if (r2.status === "ok") {
      expect(r2.acked).toBe(0);
    }
    expect(s2.memoryStore.getHubSyncWatermark(HUB_SYNC_STREAM_USAGE_EVENTS)).toBeNull();
    expect(DEFAULT_TEAM_COLLAB_SETTINGS.hubTelemetrySyncEnabled).toBe(false);
    expect(TeamCollabSettingsSchema.parse({}).hubTelemetrySyncEnabled).toBe(false);

    s2.usageLedger.close();
    s2.memoryStore.close();
    usageLedger.close();
    memoryStore.close();
  });

  it("maps local outcome='canceled' to Hub 'aborted' without mutating SQLite row", async () => {
    const dir = makeTempDir("wave2b-canceled-outcome-");
    const { botStore, memoryStore, usageLedger } = setupStores(dir);
    const dbUsage = (usageLedger as unknown as { db: DatabaseSync }).db;

    const unit = buildUsageEventIngestItem({
      id: 1,
      turnKey: "ag_cancel:t_cancel_unit",
      turnId: "t_cancel_unit",
      dispatchId: null,
      ownerId: "alice",
      ownerKind: "member",
      workspaceId: "ws_1",
      agentId: "ag_cancel",
      provider: "anthropic",
      model: "claude-sonnet-4",
      outcome: "canceled",
      stopKind: "canceled",
      nudgeKind: null,
      asksUser: false,
      durationMs: 120,
      inputTokens: 10,
      cachedInputTokens: 0,
      outputTokens: 5,
      toolCallCount: 1,
      costUsd: 0.01,
      costSource: "reported",
      timestamp: "2027-01-02T01:00:00Z",
    });
    expect(unit.ok).toBe(true);
    if (unit.ok) {
      expect(unit.item.outcome).toBe("aborted");
    }

    usageLedger.recordTurnEnd({
      agentId: "ag_cancel",
      turnId: "t_cancel_e2e",
      finishedAt: "2027-01-02T01:00:00.000Z",
      owner: makeOwner(),
      provider: "anthropic",
      model: "claude-sonnet-4",
      outcome: "canceled",
    });

    const sentItems: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        items: Array<Record<string, unknown>>;
      };
      sentItems.push(...parsed.items);
      return jsonResponse(makeOkIngestResponse(parsed.items.map((it) => String(it.turnKey))));
    });

    const reporter = new HubTelemetryReporter({
      botStore,
      memoryStore,
      usageLedger,
      getEnabled: () => true,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      warn: vi.fn(),
    });

    const res = await reporter.flush(Date.parse("2027-01-02T02:00:00.000Z"));
    expect(res.status).toBe("ok");
    if (res.status === "ok") {
      expect(res.acked).toBe(1);
    }
    expect(sentItems).toHaveLength(1);
    expect(sentItems[0]?.outcome).toBe("aborted");

    const localRow = dbUsage
      .prepare("SELECT outcome, hub_acked_at FROM turn_events WHERE turn_id = 't_cancel_e2e'")
      .get() as { outcome: string; hub_acked_at: string | null };
    expect(localRow.outcome).toBe("canceled");
    expect(localRow.hub_acked_at).not.toBeNull();

    usageLedger.close();
    memoryStore.close();
  });

  it("deterministically folds >128 char turn_key values while preserving raw hub_sync_state entity_id", async () => {
    const tokenRe = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
    const longKeyA =
      "11111111-1111-4111-8111-111111111111:acp:22222222-2222-4222-8222-222222222222:permission:permission:33333333-3333-4333-8333-333333333333:call_12345678901234567890";
    const longKeyB = `${longKeyA.slice(0, -1)}1`;
    expect(longKeyA.length).toBe(162);

    const exact128 = `k${"a".repeat(127)}`;
    expect(normalizeUsageTurnKeyForHub(exact128)).toEqual({
      ok: true,
      value: exact128,
      folded: false,
    });
    expect(normalizeUsageTurnKeyForHub("ag_short:t_1")).toEqual({
      ok: true,
      value: "ag_short:t_1",
      folded: false,
    });

    const foldA1 = normalizeUsageTurnKeyForHub(longKeyA);
    const foldA2 = normalizeUsageTurnKeyForHub(longKeyA);
    const foldB = normalizeUsageTurnKeyForHub(longKeyB);
    expect(foldA1.ok).toBe(true);
    expect(foldA2.ok).toBe(true);
    expect(foldB.ok).toBe(true);
    if (!foldA1.ok || !foldA2.ok || !foldB.ok) throw new Error("expected folded keys");
    expect(foldA1.folded).toBe(true);
    expect(foldA1.value.length).toBeLessThanOrEqual(128);
    expect(tokenRe.test(foldA1.value)).toBe(true);
    expect(foldA1.value).toBe(foldA2.value);
    expect(foldA1.value).not.toBe(foldB.value);

    // Sensitive long strings must never be hashed into a valid token.
    for (const bad of [
      `/Users/alice/${"x".repeat(150)}`,
      `prefix:${"a".repeat(100)}:sk-secret1234567890:${"b".repeat(40)}`,
      `prefix:${"a".repeat(100)}:%2FUsers%2Falice:${"b".repeat(40)}`,
    ]) {
      expect(normalizeUsageTurnKeyForHub(bad)).toEqual({ ok: false, sensitive: true });
      const built = buildUsageEventIngestItem({
        id: 1,
        turnKey: bad,
        turnId: "t1",
        dispatchId: null,
        ownerId: "alice",
        ownerKind: "member",
        workspaceId: "ws_1",
        agentId: "ag_1",
        provider: "anthropic",
        model: "claude-sonnet-4",
        outcome: "completed",
        stopKind: "completed",
        nudgeKind: null,
        asksUser: false,
        durationMs: 10,
        inputTokens: 1,
        cachedInputTokens: 0,
        outputTokens: 1,
        toolCallCount: 0,
        costUsd: 0,
        costSource: "none",
        timestamp: "2027-01-02T01:00:00Z",
      });
      expect(built).toEqual({ ok: false, sensitive: true, code: "SENSITIVE_CONTENT_FORBIDDEN" });
    }
    expect(normalizeUsageTurnKeyForHub(`a${"b".repeat(130)}..tail`)).toEqual({
      ok: false,
      sensitive: false,
    });

    // End-to-end flush verifies raw entity_id in hub_sync_state and zero re-upload on next tick.
    const dir = makeTempDir("wave2b-long-turnkey-");
    const { botStore, memoryStore, usageLedger } = setupStores(dir);
    const dbUsage = (usageLedger as unknown as { db: DatabaseSync }).db;
    const rawTurnId = longKeyA.slice(longKeyA.indexOf(":") + 1);
    const rawAgentId = longKeyA.slice(0, longKeyA.indexOf(":"));

    usageLedger.recordTurnEnd({
      agentId: rawAgentId,
      turnId: rawTurnId,
      finishedAt: "2027-01-02T01:00:00.000Z",
      owner: makeOwner(),
      provider: "anthropic",
      model: "claude-sonnet-4",
      outcome: "completed",
    });

    const sentKeys: string[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        items: Array<{ turnKey: string }>;
      };
      const keys = parsed.items.map((it) => it.turnKey);
      sentKeys.push(...keys);
      return jsonResponse(makeOkIngestResponse(keys));
    });

    const reporter = new HubTelemetryReporter({
      botStore,
      memoryStore,
      usageLedger,
      getEnabled: () => true,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      warn: vi.fn(),
    });

    const r1 = await reporter.flush(Date.parse("2027-01-02T02:00:00.000Z"));
    expect(r1.status).toBe("ok");
    if (r1.status === "ok") {
      expect(r1.acked).toBe(1);
    }
    expect(sentKeys).toEqual([foldA1.value]);
    expect(sentKeys[0]!.length).toBeLessThanOrEqual(128);

    expect(memoryStore.getHubSyncState(HUB_SYNC_STREAM_USAGE_EVENTS, longKeyA)?.status).toBe(
      "acked",
    );
    expect(memoryStore.getHubSyncState(HUB_SYNC_STREAM_USAGE_EVENTS, foldA1.value)).toBeNull();
    const rowAfterAck = dbUsage
      .prepare("SELECT turn_key, hub_acked_at FROM turn_events WHERE turn_key = ?")
      .get(longKeyA) as { turn_key: string; hub_acked_at: string | null };
    expect(rowAfterAck.hub_acked_at).not.toBeNull();

    // Second tick must not re-send.
    const r2 = await reporter.flush(Date.parse("2027-01-02T02:01:00.000Z"));
    expect(r2.status).toBe("idle");
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // Even if hub_acked_at is cleared, hub_sync_state keyed by raw turnKey still suppresses re-send.
    dbUsage.prepare("UPDATE turn_events SET hub_acked_at = NULL WHERE turn_key = ?").run(longKeyA);
    const r3 = await reporter.flush(Date.parse("2027-01-02T02:02:00.000Z"));
    expect(r3.status).toBe("idle");
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // Also verify rejected index-fallback writes raw turnKey to hub_sync_state.
    const rawAgentIdB = longKeyB.slice(0, longKeyB.indexOf(":"));
    const rawTurnIdB = longKeyB.slice(longKeyB.indexOf(":") + 1);
    usageLedger.recordTurnEnd({
      agentId: rawAgentIdB,
      turnId: rawTurnIdB,
      finishedAt: "2027-01-02T01:05:00.000Z",
      owner: makeOwner(),
      provider: "anthropic",
      model: "claude-sonnet-4",
      outcome: "completed",
    });
    const fetchReject = vi.fn(async () =>
      jsonResponse({
        ok: true,
        envId: TEST_HUB.envId!,
        envSlug: TEST_HUB.envSlug!,
        summary: { total: 1, inserted: 0, duplicate: 0, conflict: 0, rejected: 1 },
        results: [{ index: 0, key: "(invalid)", status: "rejected", code: "BAD_ITEM" }],
      }),
    );
    const repReject = new HubTelemetryReporter({
      botStore,
      memoryStore,
      usageLedger,
      getEnabled: () => true,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetchReject as unknown as typeof fetch,
      warn: vi.fn(),
    });
    const r4 = await repReject.flush(Date.parse("2027-01-02T02:03:00.000Z"));
    expect(r4.status).toBe("ok");
    if (r4.status === "ok") {
      expect(r4.rejected).toBe(1);
    }
    expect(memoryStore.getHubSyncState(HUB_SYNC_STREAM_USAGE_EVENTS, longKeyB)?.status).toBe(
      "rejected",
    );
    expect(memoryStore.getHubSyncState(HUB_SYNC_STREAM_USAGE_EVENTS, foldB.value)).toBeNull();

    usageLedger.close();
    memoryStore.close();
  });

  it("excludes detached and mismatched Hub binding bots from task_events while preserving NULL and unbound rows without starving pagination", async () => {
    const dir = makeTempDir("wave2b-task-events-detached-");
    const { botStore, memoryStore, usageLedger } = setupStores(dir);

    botStore.upsertBot(
      makeBotDefinition({
        id: "bot-detached",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "core",
        hubBinding: {
          hubUrl: TEST_HUB.hubUrl,
          envId: TEST_HUB.envId!,
          envSlug: TEST_HUB.envSlug!,
          blueprintId: "bp-det",
          state: "detached",
          lastSyncedDigest: null,
          lastSyncedDetailDigest: null,
          lastSyncedAt: null,
          lastSeenDigest: null,
          lastSeenAt: null,
        },
      }),
    );
    botStore.upsertBot(
      makeBotDefinition({
        id: "bot-other-hub",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "core",
        hubBinding: {
          hubUrl: "https://other-hub.example.test",
          envId: 99,
          envSlug: "other-env",
          blueprintId: "bp-other",
          state: "attached",
          lastSyncedDigest: null,
          lastSyncedDetailDigest: null,
          lastSyncedAt: null,
          lastSeenDigest: null,
          lastSeenAt: null,
        },
      }),
    );
    botStore.upsertBot(
      makeBotDefinition({
        id: "bot-local-only",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "core",
      }),
    );

    const dbMem = (memoryStore as unknown as { db: DatabaseSync }).db;
    const insertEvt = dbMem.prepare(
      `INSERT INTO bot_task_events (
         event_id, task_id, event_kind, actor_kind, actor_id,
         from_status, to_status, from_bot_id, to_bot_id, summary, detail_json, created_at
       ) VALUES (?, 'tsk_1', 'status_changed', 'bot', 'bot-cto', 'pending', 'in_progress', ?, ?, 's', NULL, ?)`,
    );

    dbMem.exec("BEGIN IMMEDIATE");
    for (let i = 0; i < 505; i += 1) {
      const ts = new Date(Date.parse("2027-01-01T00:00:00.000Z") + i * 1000).toISOString();
      insertEvt.run(`tev_det_${i}`, "bot-detached", "bot-detached", ts);
    }
    insertEvt.run("tev_other_hub", "bot-other-hub", "bot-other-hub", "2027-01-02T01:00:00.000Z");
    insertEvt.run("tev_attached", "bot-detached", "bot-cto", "2027-01-02T01:01:00.000Z");
    insertEvt.run("tev_unbound", null, "bot-local-only", "2027-01-02T01:02:00.000Z");
    insertEvt.run("tev_null_to", "bot-cto", null, "2027-01-02T01:03:00.000Z");
    dbMem.exec("COMMIT");

    // Verify SQL NULL handling directly.
    const sqlPending = memoryStore.listPendingHubTaskEvents({
      excludeSyncedStreamKey: HUB_SYNC_STREAM_TASK_EVENTS,
      excludeToBotIds: ["bot-detached", "bot-other-hub"],
      limit: 500,
    });
    expect(sqlPending.map((r) => r.eventId)).toEqual([
      "tev_attached",
      "tev_unbound",
      "tev_null_to",
    ]);

    const sentIds: string[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        items: Array<{ sourceEventId: string }>;
      };
      const keys = parsed.items.map((it) => it.sourceEventId);
      sentIds.push(...keys);
      return jsonResponse(makeOkIngestResponse(keys));
    });

    const reporter = new HubTelemetryReporter({
      botStore,
      memoryStore,
      usageLedger,
      getEnabled: () => true,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      warn: vi.fn(),
    });
    const res = await reporter.flush(Date.parse("2027-01-02T02:00:00.000Z"));
    expect(res.status).toBe("ok");
    expect(sentIds).toEqual(["tev_attached", "tev_unbound", "tev_null_to"]);

    // Subsequent tick must terminate immediately (idle) with zero excluded rows sent.
    const res2 = await reporter.flush(Date.parse("2027-01-02T02:01:00.000Z"));
    expect(res2.status).toBe("idle");

    // Verify secondary in-memory guard catches excluded rows even if SQL omits them.
    const listSpy = vi.spyOn(memoryStore, "listPendingHubTaskEvents").mockImplementationOnce(() => [
      {
        rowid: 9998,
        eventId: "tev_mem_blocked",
        taskId: "tsk_1",
        eventKind: "status_changed",
        actorKind: "bot",
        actorId: "bot-other-hub",
        fromStatus: "pending",
        toStatus: "in_progress",
        fromBotId: "bot-other-hub",
        toBotId: "bot-other-hub",
        createdAt: "2027-01-02T01:10:00.000Z",
      },
      {
        rowid: 9999,
        eventId: "tev_mem_allowed",
        taskId: "tsk_1",
        eventKind: "status_changed",
        actorKind: "bot",
        actorId: "bot-cto",
        fromStatus: "pending",
        toStatus: "in_progress",
        fromBotId: "bot-detached",
        toBotId: "bot-cto",
        createdAt: "2027-01-02T01:11:00.000Z",
      },
    ]);
    const res3 = await reporter.flush(Date.parse("2027-01-02T02:02:00.000Z"));
    expect(res3.status).toBe("ok");
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(sentIds).toEqual(["tev_attached", "tev_unbound", "tev_null_to", "tev_mem_allowed"]);

    usageLedger.close();
    memoryStore.close();
  });
});
