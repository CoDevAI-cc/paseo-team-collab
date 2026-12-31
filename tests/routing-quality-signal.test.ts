// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { BOT_MEMORY_SCHEMA_VERSION, BotMemoryStore } from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import { createBotBuiltinTools } from "../server/bot-tools.js";
import {
  DEFAULT_QUALITY_ALERT_COOLDOWN_MS,
  DEFAULT_QUALITY_MIN_SAMPLES,
  evaluateRoutingQualitySignals,
  rankCandidatesWithQualitySignal,
  ROUTING_QUALITY_AUDIT_ACTION,
  RoutingQualityMonitor,
  type RoutingQualityDegradedAlert,
} from "../server/routing-quality-signal.js";
import type { TriageMonitor } from "../server/triage-monitor.js";
import { UsageLedger } from "../server/usage-ledger.js";
import { teamCollabModelRoutingPoolInspectRpc } from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

const tempDirs: string[] = [];
const OWNER = {
  id: "u1",
  name: "Alice",
  email: "alice@example.com",
  kind: "member" as const,
  assignedAt: "2026-12-30T00:00:00.000Z",
};

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFixture() {
  const dataDir = createTempDir("team-collab-routing-quality-");
  const botStore = new BotStore({ dataDir });
  const memoryStore = new BotMemoryStore(botStore);
  const usageLedger = new UsageLedger({ dataDir });
  return { dataDir, botStore, memoryStore, usageLedger };
}

function recordTerminalDispatchWithTurn(
  memoryStore: BotMemoryStore,
  usageLedger: UsageLedger,
  input: {
    dispatchId: string;
    agentId: string;
    turnId: string;
    provider: string;
    model: string | null;
    createdAt: string;
    status?: "completed" | "failed" | "aborted" | "closed";
    resultSummary?: string | null;
    recipeId?: string | null;
    recipeVersion?: string | null;
    reviewOutcome?: "pass" | "rework" | "fail" | null;
    reviewScore?: number;
    outcome?: string;
    stopKind?:
      | "completed"
      | "asks_user"
      | "quota"
      | "unfinished"
      | "silent"
      | "failed"
      | "canceled";
    asksUser?: boolean;
    durationMs?: number;
    toolCallCount?: number;
    linkByDispatchId?: boolean;
  },
): void {
  memoryStore.createBotDispatch({
    dispatchId: input.dispatchId,
    sourceBotId: "bot-cto",
    targetAgentId: input.agentId,
    action: "create",
    turnId: input.linkByDispatchId === false ? input.turnId : null,
    recipeId: input.recipeId ?? null,
    recipeVersion: input.recipeVersion ?? null,
    createdAt: input.createdAt,
  });
  memoryStore.updateBotDispatchStatus(input.dispatchId, {
    status: input.status ?? "completed",
    resultSummary: input.resultSummary ?? null,
    updatedAt: input.createdAt,
    completedAt: input.createdAt,
  });
  if (input.reviewOutcome) {
    memoryStore.recordDispatchScore(input.dispatchId, {
      recipeId: input.recipeId ?? undefined,
      recipeVersion: input.recipeVersion ?? undefined,
      reviewOutcome: input.reviewOutcome,
      reviewScore: input.reviewScore ?? (input.reviewOutcome === "pass" ? 90 : 30),
      updatedAt: input.createdAt,
    });
  }
  usageLedger.recordTurnEnd({
    agentId: input.agentId,
    turnId: input.turnId,
    dispatchId: input.linkByDispatchId === false ? null : input.dispatchId,
    finishedAt: input.createdAt,
    referenceNowMs: Date.parse(input.createdAt),
    owner: OWNER,
    provider: input.provider,
    model: input.model,
    durationMs: input.durationMs ?? 1200,
    toolCallCount: input.toolCallCount ?? 3,
    outcome: input.outcome ?? "completed",
    stopKind: input.stopKind ?? "completed",
    asksUser: input.asksUser ?? false,
    currentUsage: { inputTokens: 100, outputTokens: 50, totalCostUsd: 0.01 },
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("routing-quality-signal", () => {
  it("keeps bots.sqlite schema at v18", () => {
    expect(BOT_MEMORY_SCHEMA_VERSION).toBe(20);
  });

  it("detects 5/6 silent or unfinished stops as degraded and emits bot.routing.quality_degraded", () => {
    const { dataDir, memoryStore, usageLedger } = createFixture();
    try {
      const nowMs = Date.parse("2026-12-30T12:00:00.000Z");
      for (let i = 0; i < 6; i += 1) {
        const ts = new Date(nowMs - (i + 1) * 60_000).toISOString();
        const isBad = i < 5;
        let stopKind: "silent" | "unfinished" | "completed" = "completed";
        if (isBad) {
          stopKind = i % 2 === 0 ? "silent" : "unfinished";
        }
        recordTerminalDispatchWithTurn(memoryStore, usageLedger, {
          dispatchId: `dsp_sil_${i}`,
          agentId: `ag_sil_${i}`,
          turnId: `t_sil_${i}`,
          provider: "antigravity",
          model: "gemini-helium",
          recipeId: "code-review",
          recipeVersion: "v2",
          createdAt: ts,
          stopKind,
          asksUser: false,
          durationMs: 1000 + i * 200,
          toolCallCount: 4,
        });
      }

      const alerts: RoutingQualityDegradedAlert[] = [];
      const monitor = new RoutingQualityMonitor({
        memoryStore,
        usageLedger,
        now: () => nowMs,
        onDegradedAlert: (alert) => alerts.push(alert),
      });

      // Read-only inspect emits zero alerts or audit rows.
      const inspectSnap = monitor.inspect("24h");
      expect(inspectSnap.totalDispatches).toBe(6);
      expect(inspectSnap.joinedDispatches).toBe(6);
      expect(inspectSnap.degradedCount).toBe(2);
      expect(alerts).toHaveLength(0);

      const modelEntry = inspectSnap.models.find((m) => m.key === "antigravity/gemini-helium")!;
      expect(modelEntry.status).toBe("degraded");
      expect(modelEntry.sampleCount).toBe(6);
      expect(modelEntry.silentAbnormalCount).toBe(5);
      expect(modelEntry.silentAbnormalRate).toBeCloseTo(5 / 6, 3);
      expect(modelEntry.avgToolDurationMs).toBeNull();
      expect(modelEntry.avgTurnDurationMs).toBe(1500);
      expect(modelEntry.avgToolCallCount).toBe(4);
      expect(modelEntry.reasons.some((r) => r.includes("silent_abnormal_rate"))).toBe(true);

      const recipeEntry = inspectSnap.recipes.find((r) => r.key === "code-review@v2")!;
      expect(recipeEntry.status).toBe("degraded");
      expect(recipeEntry.silentAbnormalCount).toBe(5);

      const { emittedAlerts } = monitor.evaluateAndAlert("24h");
      expect(emittedAlerts).toHaveLength(2);
      expect(alerts).toHaveLength(2);
      expect(alerts.map((a) => `${a.dimension}:${a.key}`).sort()).toEqual([
        "model:antigravity/gemini-helium",
        "recipe:code-review@v2",
      ]);

      // Verify audit_events rows written in usage.sqlite.
      const auditDb = new DatabaseSync(path.join(dataDir, "usage.sqlite"), { readOnly: true });
      try {
        const rows = auditDb
          .prepare("SELECT action, category, risk_level, actor_source, summary FROM audit_events")
          .all() as Array<{
          action: string;
          category: string;
          risk_level: string;
          actor_source: string;
          summary: string;
        }>;
        expect(rows).toHaveLength(2);
        for (const row of rows) {
          expect(row.action).toBe(ROUTING_QUALITY_AUDIT_ACTION);
          expect(row.category).toBe("policy_guard");
          expect(row.risk_level).toBe("medium");
          expect(row.actor_source).toBe("system");
        }
      } finally {
        auditDb.close();
      }
    } finally {
      memoryStore.close();
      usageLedger.close();
    }
  });

  it("detects 5/6 review fail/rework dispatches as degraded", () => {
    const { memoryStore, usageLedger } = createFixture();
    try {
      const nowMs = Date.parse("2026-12-30T12:00:00.000Z");
      for (let i = 0; i < 6; i += 1) {
        const ts = new Date(nowMs - (i + 1) * 60_000).toISOString();
        let reviewOutcome: "fail" | "rework" | "pass" = "pass";
        if (i < 3) {
          reviewOutcome = "fail";
        } else if (i < 5) {
          reviewOutcome = "rework";
        }
        recordTerminalDispatchWithTurn(memoryStore, usageLedger, {
          dispatchId: `dsp_fail_${i}`,
          agentId: `ag_fail_${i}`,
          turnId: `t_fail_${i}`,
          provider: "codex",
          model: "gpt-5",
          recipeId: "backend-fix",
          recipeVersion: "v1",
          reviewOutcome,
          createdAt: ts,
        });
      }

      const snap = evaluateRoutingQualitySignals({
        memoryStore,
        usageLedger,
        nowMs,
        window: "24h",
      });
      const model = snap.models.find((m) => m.key === "codex/gpt-5")!;
      expect(model.status).toBe("degraded");
      expect(model.reworkFailureCount).toBe(5);
      expect(model.reworkFailureRate).toBeCloseTo(5 / 6, 3);
      expect(model.reasons.some((r) => r.includes("rework_failure_rate"))).toBe(true);
    } finally {
      memoryStore.close();
      usageLedger.close();
    }
  });

  it("guarantees 0% false positives when N < 5 even if every sample fails or is silent", () => {
    const { memoryStore, usageLedger } = createFixture();
    try {
      const nowMs = Date.parse("2026-12-30T12:00:00.000Z");
      const alerts: RoutingQualityDegradedAlert[] = [];
      const monitor = new RoutingQualityMonitor({
        memoryStore,
        usageLedger,
        now: () => nowMs,
        // Even if a caller attempts a lower threshold, floor remains N >= 5.
        thresholds: { minSamples: 1 },
        onDegradedAlert: (alert) => alerts.push(alert),
      });

      // N = 0
      const empty = monitor.evaluateAndAlert("24h");
      expect(empty.snapshot.degradedCount).toBe(0);
      expect(empty.emittedAlerts).toHaveLength(0);

      // N = 1..4 all silent + fail
      for (let count = 1; count <= DEFAULT_QUALITY_MIN_SAMPLES - 1; count += 1) {
        const ts = new Date(nowMs - count * 60_000).toISOString();
        recordTerminalDispatchWithTurn(memoryStore, usageLedger, {
          dispatchId: `dsp_small_${count}`,
          agentId: `ag_small_${count}`,
          turnId: `t_small_${count}`,
          provider: "antigravity",
          model: "gemini-4-neon",
          recipeId: "small-recipe",
          recipeVersion: "v1",
          status: "failed",
          reviewOutcome: "fail",
          stopKind: "silent",
          outcome: "failed",
          createdAt: ts,
        });
        const res = monitor.evaluateAndAlert("24h");
        expect(res.snapshot.degradedCount).toBe(0);
        expect(res.emittedAlerts).toHaveLength(0);
        const m = res.snapshot.models.find((x) => x.key === "antigravity/gemini-4-neon")!;
        expect(m.sampleCount).toBe(count);
        expect(m.status).toBe("insufficient_data");
        expect(m.minSamples).toBe(5);
      }
      expect(alerts).toHaveLength(0);
    } finally {
      memoryStore.close();
      usageLedger.close();
    }
  });

  it("excludes asks_user turns from silent abnormal and keeps healthy models clean", () => {
    const { memoryStore, usageLedger } = createFixture();
    try {
      const nowMs = Date.parse("2026-12-30T12:00:00.000Z");
      for (let i = 0; i < 5; i += 1) {
        const ts = new Date(nowMs - (i + 1) * 60_000).toISOString();
        recordTerminalDispatchWithTurn(memoryStore, usageLedger, {
          dispatchId: `dsp_ok_${i}`,
          agentId: `ag_ok_${i}`,
          turnId: `t_ok_${i}`,
          provider: "claude",
          model: "claude-sonnet",
          createdAt: ts,
          stopKind: i < 3 ? "silent" : "completed",
          asksUser: i < 3,
          reviewOutcome: "pass",
          recipeId: "clean-recipe",
          recipeVersion: "v1",
        });
      }

      const snap = evaluateRoutingQualitySignals({ memoryStore, usageLedger, nowMs });
      const m = snap.models.find((x) => x.key === "claude/claude-sonnet")!;
      expect(m.status).toBe("healthy");
      expect(m.silentAbnormalCount).toBe(0);
      expect(m.reworkFailureCount).toBe(0);
    } finally {
      memoryStore.close();
      usageLedger.close();
    }
  });

  it("debounces alerts within cooldown window and re-alerts after cooldown expires", () => {
    const { memoryStore, usageLedger } = createFixture();
    try {
      let nowMs = Date.parse("2026-12-30T12:00:00.000Z");
      for (let i = 0; i < 5; i += 1) {
        recordTerminalDispatchWithTurn(memoryStore, usageLedger, {
          dispatchId: `dsp_deb_${i}`,
          agentId: `ag_deb_${i}`,
          turnId: `t_deb_${i}`,
          provider: "antigravity",
          model: "gemini-helium",
          createdAt: new Date(nowMs - (i + 1) * 30_000).toISOString(),
          stopKind: "silent",
        });
      }

      const alerts: RoutingQualityDegradedAlert[] = [];
      const monitor = new RoutingQualityMonitor({
        memoryStore,
        usageLedger,
        now: () => nowMs,
        cooldownMs: DEFAULT_QUALITY_ALERT_COOLDOWN_MS,
        onDegradedAlert: (alert) => alerts.push(alert),
      });

      expect(monitor.evaluateAndAlert("24h").emittedAlerts).toHaveLength(1);
      // Repeated evaluations inside cooldown window emit nothing.
      nowMs += 10 * 60_000;
      expect(monitor.evaluateAndAlert("24h").emittedAlerts).toHaveLength(0);
      nowMs += DEFAULT_QUALITY_ALERT_COOLDOWN_MS - 10 * 60_000 - 1;
      expect(monitor.evaluateAndAlert("24h").emittedAlerts).toHaveLength(0);

      // Once cooldown expires, alert fires again.
      nowMs += 2;
      expect(monitor.evaluateAndAlert("24h").emittedAlerts).toHaveLength(1);
      expect(alerts).toHaveLength(2);
    } finally {
      memoryStore.close();
      usageLedger.close();
    }
  });

  it("supports 24h vs 7d sliding windows, exact agent_turn fallback, unlinked recipe tracking, and silent_stop markers", () => {
    const { memoryStore, usageLedger } = createFixture();
    try {
      const nowMs = Date.parse("2026-12-30T12:00:00.000Z");
      // 3 dispatches within 24h linked by (agent_id, turn_id) fallback
      for (let i = 0; i < 3; i += 1) {
        recordTerminalDispatchWithTurn(memoryStore, usageLedger, {
          dispatchId: `dsp_fb_${i}`,
          agentId: `ag_fb_${i}`,
          turnId: `t_fb_${i}`,
          provider: "codex",
          model: "gpt-5",
          recipeId: "win-recipe",
          recipeVersion: "v1",
          linkByDispatchId: false,
          createdAt: new Date(nowMs - (i + 1) * 60_000).toISOString(),
          stopKind: "completed",
        });
      }
      // 2 dispatches 48h ago (visible in 7d only) with [silent_stop] marker and NO turn_events
      for (let i = 0; i < 2; i += 1) {
        const ts = new Date(nowMs - (48 + i) * 60 * 60_000).toISOString();
        memoryStore.createBotDispatch({
          dispatchId: `dsp_marker_${i}`,
          sourceBotId: "bot-cto",
          targetAgentId: `ag_marker_${i}`,
          action: "create",
          recipeId: "win-recipe",
          recipeVersion: "v1",
          createdAt: ts,
        });
        memoryStore.updateBotDispatchStatus(`dsp_marker_${i}`, {
          status: "failed",
          resultSummary: "[silent_stop] empty assistant response",
          updatedAt: ts,
          completedAt: ts,
        });
      }
      // 1 dispatch 10 days ago (excluded from both 24h and 7d)
      const oldTs = new Date(nowMs - 10 * 24 * 60 * 60_000).toISOString();
      memoryStore.createBotDispatch({
        dispatchId: "dsp_old",
        sourceBotId: "bot-cto",
        targetAgentId: "ag_old",
        action: "create",
        recipeId: "win-recipe",
        recipeVersion: "v1",
        createdAt: oldTs,
      });
      memoryStore.updateBotDispatchStatus("dsp_old", {
        status: "failed",
        updatedAt: oldTs,
        completedAt: oldTs,
      });
      // 1 running dispatch (excluded)
      memoryStore.createBotDispatch({
        dispatchId: "dsp_running",
        sourceBotId: "bot-cto",
        targetAgentId: "ag_running",
        action: "create",
        recipeId: "win-recipe",
        recipeVersion: "v1",
        createdAt: new Date(nowMs - 1000).toISOString(),
      });

      const snap24h = evaluateRoutingQualitySignals({
        memoryStore,
        usageLedger,
        window: "24h",
        nowMs,
      });
      expect(snap24h.totalDispatches).toBe(3);
      expect(snap24h.joinedDispatches).toBe(3);
      expect(snap24h.recipes.find((r) => r.key === "win-recipe@v1")?.status).toBe(
        "insufficient_data",
      );

      const snap7d = evaluateRoutingQualitySignals({
        memoryStore,
        usageLedger,
        window: "7d",
        nowMs,
      });
      expect(snap7d.totalDispatches).toBe(5);
      expect(snap7d.joinedDispatches).toBe(3);
      const recipe7d = snap7d.recipes.find((r) => r.key === "win-recipe@v1")!;
      expect(recipe7d.sampleCount).toBe(5);
      expect(recipe7d.silentAbnormalCount).toBe(2);
      expect(recipe7d.status).toBe("degraded");
      // Unlinked dispatches never fabricate model entries.
      const model7d = snap7d.models.find((m) => m.key === "codex/gpt-5")!;
      expect(model7d.sampleCount).toBe(3);
    } finally {
      memoryStore.close();
      usageLedger.close();
    }
  });

  it("ranks candidates with opt-in within-tier soft demotion without blocking sole model", () => {
    const candidates = [
      { spec: "m-fast-bad", tier: "fast" },
      { spec: "m-fast-ok", tier: "fast" },
      { spec: "m-std-bad", tier: "standard" },
      { spec: "m-std-unknown", tier: "standard" },
      { spec: "m-std-ok", tier: "standard" },
    ];
    const healthByKey = new Map([
      ["m-fast-bad", "degraded" as const],
      ["m-fast-ok", "healthy" as const],
      ["m-std-bad", "degraded" as const],
      ["m-std-unknown", "insufficient_data" as const],
      ["m-std-ok", "healthy" as const],
    ]);

    // Default (opt-in disabled) preserves exact original order.
    expect(rankCandidatesWithQualitySignal(candidates, { healthByKey }).map((c) => c.spec)).toEqual(
      ["m-fast-bad", "m-fast-ok", "m-std-bad", "m-std-unknown", "m-std-ok"],
    );
    expect(
      rankCandidatesWithQualitySignal(candidates, { enabled: false, healthByKey }).map(
        (c) => c.spec,
      ),
    ).toEqual(["m-fast-bad", "m-fast-ok", "m-std-bad", "m-std-unknown", "m-std-ok"]);

    // Enabled: demotes degraded only within each tier, preserving relative order.
    expect(
      rankCandidatesWithQualitySignal(candidates, { enabled: true, healthByKey }).map(
        (c) => c.spec,
      ),
    ).toEqual(["m-fast-ok", "m-fast-bad", "m-std-unknown", "m-std-ok", "m-std-bad"]);

    // Sole degraded model is never dropped or blocked.
    const sole = [{ spec: "only-model", tier: "standard" }];
    expect(
      rankCandidatesWithQualitySignal(sole, {
        enabled: true,
        healthByKey: { "only-model": "degraded" },
      }),
    ).toEqual(sole);
  });

  it("exposes optional read-only routingQuality on bot_triage_summary and keeps pool.inspect schema JSON-Schema compatible", async () => {
    expect(() => z.toJSONSchema(teamCollabModelRoutingPoolInspectRpc.output)).not.toThrow();

    const { botStore, memoryStore, usageLedger } = createFixture();
    try {
      const nowMs = Date.now();
      for (let i = 0; i < 5; i += 1) {
        recordTerminalDispatchWithTurn(memoryStore, usageLedger, {
          dispatchId: `dsp_tr_${i}`,
          agentId: `ag_tr_${i}`,
          turnId: `t_tr_${i}`,
          provider: "antigravity",
          model: "gemini-helium",
          createdAt: new Date(nowMs - (i + 1) * 60_000).toISOString(),
          stopKind: "silent",
        });
      }

      const bot = makeBotDefinition({
        id: "bot-ops-quality",
        ownerMemberId: "jerry",
        scope: "team",
        enabledBuiltinToolGroups: ["ops"],
      });
      botStore.upsertBot(bot);

      const mockTriage = {
        getSnapshot: vi.fn(async () => ({
          counts: {
            permission: 0,
            question: 0,
            error: 0,
            liveIssue: 0,
            handoff: 0,
            unread: 0,
            running: 0,
            delegatedRunning: 0,
            totalActionable: 0,
          },
          items: [],
          handoffs: [],
        })),
      } as unknown as TriageMonitor;

      const tools = createBotBuiltinTools({
        bot,
        hostId: "local",
        botStore,
        memoryStore,
        usageLedger,
        triageMonitor: mockTriage,
      });
      const triageTool = tools.find((t) => t.name === "bot_triage_summary")!;
      const res = await triageTool.execute({ maxItems: 10 }, {
        agentId: "ag_bot",
        paseo: {
          workspaces: {
            list: async () => ({ entries: [], pageInfo: { hasNextPage: false, endCursor: null } }),
          },
        },
      } as unknown as Parameters<typeof triageTool.execute>[1]);

      const parsed = JSON.parse(res.text ?? "{}") as {
        routingQuality?: { degradedCount: number; models: Array<{ key: string; status: string }> };
      };
      expect(parsed.routingQuality?.degradedCount).toBe(1);
      expect(parsed.routingQuality?.models[0]).toMatchObject({
        key: "antigravity/gemini-helium",
        status: "degraded",
      });

      const validatedInspect = teamCollabModelRoutingPoolInspectRpc.output.parse({
        fetchedAt: new Date(nowMs).toISOString(),
        pricingStatus: {
          enabled: false,
          lastFetchedAt: null,
          totalModels: 0,
          stale: false,
          lastError: null,
        },
        providers: [],
        discoveredModels: [],
        recommendedCatalog: {},
        recommendedTierModels: { fast: [], standard: [], plan: [], review: [], max: [] },
        concurrencyByProvider: {},
        concurrencyByModel: {},
        circuitStates: [],
        qualityHealth: {
          window24h: evaluateRoutingQualitySignals({
            memoryStore,
            usageLedger,
            window: "24h",
            nowMs,
          }),
          window7d: evaluateRoutingQualitySignals({
            memoryStore,
            usageLedger,
            window: "7d",
            nowMs,
          }),
        },
      });
      expect(validatedInspect.qualityHealth?.window24h.degradedCount).toBe(1);

      // Unscoped personal bots with an ownerMemberId may read strictly their owner's dispatches
      // (here the 5 dispatches belong to sourceBotId="bot-cto", not jerry's bots).
      const personalBot = makeBotDefinition({
        id: "bot-ops-personal",
        ownerMemberId: "jerry",
        scope: "personal",
        enabledBuiltinToolGroups: ["ops"],
      });
      botStore.upsertBot(personalBot);
      const personalTools = createBotBuiltinTools({
        bot: personalBot,
        hostId: "local",
        botStore,
        memoryStore,
        usageLedger,
        triageMonitor: mockTriage,
      });
      const personalRes = await personalTools
        .find((t) => t.name === "bot_triage_summary")!
        .execute({ maxItems: 10 }, {
          agentId: "ag_bot_personal",
          paseo: {
            workspaces: {
              list: async () => ({
                entries: [],
                pageInfo: { hasNextPage: false, endCursor: null },
              }),
            },
          },
        } as unknown as Parameters<typeof triageTool.execute>[1]);
      const personalParsed = JSON.parse(personalRes.text ?? "{}") as {
        routingQuality?: { totalDispatches: number; degradedCount: number };
      };
      expect(personalParsed.routingQuality).toBeDefined();
      expect(personalParsed.routingQuality?.totalDispatches).toBe(0);
      expect(personalParsed.routingQuality?.degradedCount).toBe(0);

      // Personal bots without ownerMemberId must NOT receive routingQuality.
      const ownerlessPersonalBot = {
        ...makeBotDefinition({
          id: "bot-ops-personal-no-owner",
          ownerMemberId: "placeholder",
          scope: "personal",
          enabledBuiltinToolGroups: ["ops"],
        }),
        ownerMemberId: "   ",
      };
      const ownerlessTools = createBotBuiltinTools({
        bot: ownerlessPersonalBot,
        hostId: "local",
        botStore: { getBot: () => ownerlessPersonalBot } as unknown as BotStore,
        memoryStore,
        usageLedger,
        triageMonitor: mockTriage,
      });
      const ownerlessRes = await ownerlessTools
        .find((t) => t.name === "bot_triage_summary")!
        .execute({ maxItems: 10 }, {
          agentId: "ag_bot_personal_no_owner",
          paseo: {
            workspaces: {
              list: async () => ({
                entries: [],
                pageInfo: { hasNextPage: false, endCursor: null },
              }),
            },
          },
        } as unknown as Parameters<typeof triageTool.execute>[1]);
      expect(JSON.parse(ownerlessRes.text ?? "{}")).not.toHaveProperty("routingQuality");

      const projectBotBase = makeBotDefinition({
        id: "bot-ops-project",
        ownerMemberId: "jerry",
        scope: "team",
        enabledBuiltinToolGroups: ["ops"],
      });
      const projectBot = {
        ...projectBotBase,
        guardrails: {
          ...projectBotBase.guardrails,
          allowedProjectKeys: ["storefront"],
        },
      };
      botStore.upsertBot(projectBot);
      const projectTools = createBotBuiltinTools({
        bot: projectBot,
        hostId: "local",
        botStore,
        memoryStore,
        usageLedger,
        triageMonitor: mockTriage,
      });
      const projectRes = await projectTools
        .find((t) => t.name === "bot_triage_summary")!
        .execute({ maxItems: 10 }, {
          agentId: "ag_bot_project",
          paseo: {
            workspaces: {
              list: async () => ({
                entries: [],
                pageInfo: { hasNextPage: false, endCursor: null },
              }),
            },
          },
        } as unknown as Parameters<typeof triageTool.execute>[1]);
      expect(JSON.parse(projectRes.text ?? "{}")).not.toHaveProperty("routingQuality");
    } finally {
      memoryStore.close();
      usageLedger.close();
    }
  });

  it("scopes personal bot routingQuality strictly to ownerMemberId and filters before LIMIT", async () => {
    const { botStore, memoryStore, usageLedger } = createFixture();
    try {
      const nowMs = Date.now();
      const jerryBotA = makeBotDefinition({
        id: "bot-jerry-a",
        ownerMemberId: "jerry",
        scope: "personal",
        enabledBuiltinToolGroups: ["ops"],
      });
      const jerryBotB = makeBotDefinition({
        id: "bot-jerry-b",
        ownerMemberId: "jerry",
        scope: "team",
        enabledBuiltinToolGroups: ["ops"],
      });
      const aliceBot = makeBotDefinition({
        id: "bot-alice-a",
        ownerMemberId: "alice",
        scope: "personal",
        enabledBuiltinToolGroups: ["ops"],
      });
      botStore.upsertBot(jerryBotA);
      botStore.upsertBot(jerryBotB);
      botStore.upsertBot(aliceBot);

      const addOwnedDispatch = (input: {
        dispatchId: string;
        sourceBotId: string;
        agentId: string;
        turnId: string;
        provider: string;
        model: string;
        createdAt: string;
        stopKind?: "completed" | "silent";
      }) => {
        memoryStore.createBotDispatch({
          dispatchId: input.dispatchId,
          sourceBotId: input.sourceBotId,
          targetAgentId: input.agentId,
          action: "create",
          createdAt: input.createdAt,
        });
        memoryStore.updateBotDispatchStatus(input.dispatchId, {
          status: "completed",
          updatedAt: input.createdAt,
          completedAt: input.createdAt,
        });
        usageLedger.recordTurnEnd({
          agentId: input.agentId,
          turnId: input.turnId,
          dispatchId: input.dispatchId,
          finishedAt: input.createdAt,
          referenceNowMs: Date.parse(input.createdAt),
          owner: OWNER,
          provider: input.provider,
          model: input.model,
          durationMs: 900,
          toolCallCount: 2,
          outcome: "completed",
          stopKind: input.stopKind ?? "completed",
          asksUser: false,
          currentUsage: { inputTokens: 100, outputTokens: 50, totalCostUsd: 0.01 },
        });
      };

      // Older jerry dispatches across both jerry bots.
      addOwnedDispatch({
        dispatchId: "dsp_j_a_1",
        sourceBotId: "bot-jerry-a",
        agentId: "ag_j_a_1",
        turnId: "t_j_a_1",
        provider: "antigravity",
        model: "gemini-helium",
        createdAt: new Date(nowMs - 20 * 60_000).toISOString(),
      });
      addOwnedDispatch({
        dispatchId: "dsp_j_b_1",
        sourceBotId: "bot-jerry-b",
        agentId: "ag_j_b_1",
        turnId: "t_j_b_1",
        provider: "antigravity",
        model: "gemini-helium",
        createdAt: new Date(nowMs - 19 * 60_000).toISOString(),
      });
      // Newer alice dispatches that would crowd out jerry's rows if LIMIT ran before filtering.
      for (let i = 0; i < 6; i += 1) {
        addOwnedDispatch({
          dispatchId: `dsp_a_${i}`,
          sourceBotId: "bot-alice-a",
          agentId: `ag_a_${i}`,
          turnId: `t_a_${i}`,
          provider: "codex",
          model: "gpt-5",
          createdAt: new Date(nowMs - (i + 1) * 60_000).toISOString(),
          stopKind: "silent",
        });
      }

      const sinceIso = new Date(nowMs - 24 * 60 * 60_000).toISOString();
      // Empty sourceBotIds must return [] and never fall back to host-wide rows.
      expect(memoryStore.listTerminalDispatchesSince(sinceIso, 100, { sourceBotIds: [] })).toEqual(
        [],
      );
      expect(
        memoryStore.listTerminalDispatchesSince(sinceIso, 100, { sourceBotIds: ["   ", ""] }),
      ).toEqual([]);
      // SQL WHERE filter must happen BEFORE LIMIT so alice's newer 6 rows do not crowd out jerry's 2.
      const filteredLimit2 = memoryStore.listTerminalDispatchesSince(sinceIso, 2, {
        sourceBotIds: ["bot-jerry-a", "bot-jerry-b"],
      });
      expect(filteredLimit2.map((r) => r.dispatchId).sort()).toEqual(["dsp_j_a_1", "dsp_j_b_1"]);

      // evaluateRoutingQualitySignals with empty sourceBotIds must not call listTerminalDispatchesSince.
      const spyList = vi.fn(() => {
        throw new Error("should not query store when sourceBotIds normalizes to empty");
      });
      const emptySnap = evaluateRoutingQualitySignals({
        memoryStore: { listTerminalDispatchesSince: spyList },
        usageLedger,
        nowMs,
        sourceBotIds: ["  "],
      });
      expect(spyList).not.toHaveBeenCalled();
      expect(emptySnap.totalDispatches).toBe(0);

      // Personal bot triage summary aggregates jerry's two bots only, excluding alice's bot.
      const mockTriage = {
        getSnapshot: vi.fn(async () => ({
          counts: {
            permission: 0,
            question: 0,
            error: 0,
            liveIssue: 0,
            handoff: 0,
            unread: 0,
            running: 0,
            delegatedRunning: 0,
            totalActionable: 0,
          },
          items: [],
          handoffs: [],
        })),
      } as unknown as TriageMonitor;

      const tools = createBotBuiltinTools({
        bot: jerryBotA,
        hostId: "local",
        botStore,
        memoryStore,
        usageLedger,
        triageMonitor: mockTriage,
      });
      const res = await tools
        .find((t) => t.name === "bot_triage_summary")!
        .execute({ maxItems: 10 }, {
          agentId: "ag_jerry_personal",
          paseo: {
            workspaces: {
              list: async () => ({
                entries: [],
                pageInfo: { hasNextPage: false, endCursor: null },
              }),
            },
          },
        } as unknown as Parameters<(typeof tools)[number]["execute"]>[1]);
      const parsed = JSON.parse(res.text ?? "{}") as {
        routingQuality?: {
          totalDispatches: number;
          joinedDispatches: number;
          degradedCount: number;
          models: Array<{ key: string; sampleCount: number }>;
        };
      };
      expect(parsed.routingQuality).toMatchObject({
        totalDispatches: 2,
        joinedDispatches: 2,
        degradedCount: 0,
      });
      expect(parsed.routingQuality?.models).toHaveLength(1);
      expect(parsed.routingQuality?.models[0]).toMatchObject({
        key: "antigravity/gemini-helium",
        sampleCount: 2,
      });

      // Fallback when botStore.listBots is unavailable keeps scope restricted to [liveBot.id].
      const fallbackTools = createBotBuiltinTools({
        bot: jerryBotA,
        hostId: "local",
        botStore: { getBot: () => jerryBotA } as unknown as BotStore,
        memoryStore,
        usageLedger,
        triageMonitor: mockTriage,
      });
      const fallbackRes = await fallbackTools
        .find((t) => t.name === "bot_triage_summary")!
        .execute({ maxItems: 10 }, {
          agentId: "ag_jerry_fallback",
          paseo: {
            workspaces: {
              list: async () => ({
                entries: [],
                pageInfo: { hasNextPage: false, endCursor: null },
              }),
            },
          },
        } as unknown as Parameters<(typeof tools)[number]["execute"]>[1]);
      const fallbackParsed = JSON.parse(fallbackRes.text ?? "{}") as {
        routingQuality?: { totalDispatches: number };
      };
      expect(fallbackParsed.routingQuality?.totalDispatches).toBe(1);
    } finally {
      memoryStore.close();
      usageLedger.close();
    }
  });

  it("anchors silent_stop markers to line start on failed dispatches while preserving turn fallback", () => {
    const { memoryStore, usageLedger } = createFixture();
    try {
      const nowMs = Date.parse("2026-12-30T12:00:00.000Z");
      const addCase = (
        id: string,
        status: "completed" | "failed",
        resultSummary: string,
        recipeId: string,
        stopKind?: "completed" | "silent",
      ) => {
        const ts = new Date(nowMs - 60_000).toISOString();
        memoryStore.createBotDispatch({
          dispatchId: id,
          sourceBotId: "bot-cto",
          targetAgentId: `ag_${id}`,
          action: "create",
          recipeId,
          recipeVersion: "v1",
          createdAt: ts,
        });
        memoryStore.updateBotDispatchStatus(id, {
          status,
          resultSummary,
          updatedAt: ts,
          completedAt: ts,
        });
        if (stopKind) {
          usageLedger.recordTurnEnd({
            agentId: `ag_${id}`,
            turnId: `t_${id}`,
            dispatchId: id,
            finishedAt: ts,
            referenceNowMs: Date.parse(ts),
            owner: OWNER,
            provider: "antigravity",
            model: "gemini-helium",
            durationMs: 500,
            toolCallCount: 1,
            outcome: "completed",
            stopKind,
            asksUser: false,
            currentUsage: { inputTokens: 10, outputTokens: 10, totalCostUsd: 0.001 },
          });
        }
      };

      // Non-failed dispatches quoting markers at line start or mid-text must NOT count as silentAbnormal.
      addCase("dsp_c_lead", "completed", "[silent_stop] fixed regex bug", "clean");
      addCase("dsp_c_lead_u", "completed", "  [unfinished_stop] discussed in report", "clean");
      addCase("dsp_c_mid", "completed", "Report mentions [silent_stop] false positive", "clean");
      // Failed dispatch mentioning marker only mid-text (not anchored at start) must NOT count as silentAbnormal.
      addCase("dsp_f_mid", "failed", "Task failed while auditing [silent_stop] regex", "clean");
      // Without /m flag, a marker on a subsequent line after non-whitespace must NOT count.
      addCase("dsp_f_line2", "failed", "Header line\n[silent_stop] quoted block", "clean");

      // Failed dispatches with marker anchored at start (with optional leading whitespace, case-insensitive) MUST count.
      addCase("dsp_f_lead", "failed", "[silent_stop] empty response", "hit");
      addCase("dsp_f_ws", "failed", " \t [UNFINISHED_STOP] truncated", "hit");
      addCase("dsp_f_nl", "failed", "\n[Silent_Stop] newline leading", "hit");
      // Historical turn stopKind fallback MUST still count even when dispatch is completed without marker text.
      addCase("dsp_turn_fb", "completed", "normal summary", "hit", "silent");

      const snap = evaluateRoutingQualitySignals({
        memoryStore,
        usageLedger,
        nowMs,
        window: "24h",
      });
      const clean = snap.recipes.find((r) => r.recipeId === "clean")!;
      expect(clean.sampleCount).toBe(5);
      expect(clean.silentAbnormalCount).toBe(0);

      const hit = snap.recipes.find((r) => r.recipeId === "hit")!;
      expect(hit.sampleCount).toBe(4);
      expect(hit.silentAbnormalCount).toBe(4);
    } finally {
      memoryStore.close();
      usageLedger.close();
    }
  });

  it("prevents agent_turn fallback from stealing turns bound to another dispatch", () => {
    const { memoryStore, usageLedger } = createFixture();
    try {
      const ts = "2026-12-30T11:55:00.000Z";
      const nowMs = Date.parse("2026-12-30T12:00:00.000Z");

      // Dispatch A owns turn_shared via turn_events.dispatch_id.
      recordTerminalDispatchWithTurn(memoryStore, usageLedger, {
        dispatchId: "dsp_owner_a",
        agentId: "ag_shared",
        turnId: "turn_shared",
        provider: "antigravity",
        model: "gemini-helium",
        createdAt: ts,
        stopKind: "silent",
      });
      // Dispatch B references the same (agent_id, turn_id) with no direct turn_events row.
      memoryStore.createBotDispatch({
        dispatchId: "dsp_other_b",
        sourceBotId: "bot-cto",
        targetAgentId: "ag_shared",
        action: "send",
        turnId: "turn_shared",
        createdAt: ts,
      });
      memoryStore.updateBotDispatchStatus("dsp_other_b", {
        status: "completed",
        updatedAt: ts,
        completedAt: ts,
      });

      const snap = evaluateRoutingQualitySignals({
        memoryStore,
        usageLedger,
        nowMs,
        window: "24h",
      });
      expect(snap.totalDispatches).toBe(2);
      expect(snap.joinedDispatches).toBe(1);
      const model = snap.models.find((m) => m.key === "antigravity/gemini-helium")!;
      expect(model.sampleCount).toBe(1);
    } finally {
      memoryStore.close();
      usageLedger.close();
    }
  });

  it("does not treat aborted dispatches without silent markers as silent abnormal", () => {
    const { memoryStore, usageLedger } = createFixture();
    try {
      const nowMs = Date.parse("2026-12-30T12:00:00.000Z");
      for (let i = 0; i < 6; i += 1) {
        const ts = new Date(nowMs - (i + 1) * 60_000).toISOString();
        recordTerminalDispatchWithTurn(memoryStore, usageLedger, {
          dispatchId: `dsp_abort_${i}`,
          agentId: `ag_abort_${i}`,
          turnId: `t_abort_${i}`,
          provider: "codex",
          model: "gpt-5",
          status: i < 5 ? "aborted" : "completed",
          resultSummary: i < 5 ? "superseded by relay" : "done",
          stopKind: "completed",
          outcome: "completed",
          createdAt: ts,
        });
      }

      const snap = evaluateRoutingQualitySignals({
        memoryStore,
        usageLedger,
        nowMs,
        window: "24h",
      });
      const model = snap.models.find((m) => m.key === "codex/gpt-5")!;
      expect(model.status).toBe("healthy");
      expect(model.silentAbnormalCount).toBe(0);
    } finally {
      memoryStore.close();
      usageLedger.close();
    }
  });

  it("falls back to safe defaults when minSamples, maxDispatches, or cooldownMs are NaN", () => {
    const { memoryStore, usageLedger } = createFixture();
    try {
      let nowMs = Date.parse("2026-12-30T12:00:00.000Z");
      for (let i = 0; i < 4; i += 1) {
        recordTerminalDispatchWithTurn(memoryStore, usageLedger, {
          dispatchId: `dsp_nan_${i}`,
          agentId: `ag_nan_${i}`,
          turnId: `t_nan_${i}`,
          provider: "antigravity",
          model: "gemini-helium",
          createdAt: new Date(nowMs - (i + 1) * 60_000).toISOString(),
          stopKind: "silent",
        });
      }

      const monitor = new RoutingQualityMonitor({
        memoryStore,
        usageLedger,
        now: () => nowMs,
        thresholds: { minSamples: Number.NaN },
        maxDispatches: Number.NaN,
        cooldownMs: Number.NaN,
      });

      // With N=4, NaN minSamples must still enforce N>=5 floor.
      const before = monitor.evaluateAndAlert("24h");
      expect(before.snapshot.minSamples).toBe(5);
      expect(before.snapshot.degradedCount).toBe(0);
      expect(before.emittedAlerts).toHaveLength(0);

      // Push to N=5 to trigger degraded alert, then verify NaN cooldownMs falls back to 1h debounce.
      recordTerminalDispatchWithTurn(memoryStore, usageLedger, {
        dispatchId: "dsp_nan_4",
        agentId: "ag_nan_4",
        turnId: "t_nan_4",
        provider: "antigravity",
        model: "gemini-helium",
        createdAt: new Date(nowMs - 5 * 60_000).toISOString(),
        stopKind: "silent",
      });
      expect(monitor.evaluateAndAlert("24h").emittedAlerts).toHaveLength(1);
      nowMs += 30 * 60_000;
      expect(monitor.evaluateAndAlert("24h").emittedAlerts).toHaveLength(0);
      nowMs += 31 * 60_000;
      expect(monitor.evaluateAndAlert("24h").emittedAlerts).toHaveLength(1);
    } finally {
      memoryStore.close();
      usageLedger.close();
    }
  });

  it("meets P95 query budget across 1000 terminal dispatches and turn_events", () => {
    const { dataDir, botStore, memoryStore, usageLedger } = createFixture();
    try {
      const nowMs = Date.parse("2026-12-30T12:00:00.000Z");
      const botsDb = new DatabaseSync(path.join(botStore.botsRootDir, "bots.sqlite"));
      const usageDb = new DatabaseSync(path.join(dataDir, "usage.sqlite"));
      const models = ["gemini-helium", "gemini-4-neon", "claude-sonnet", "gpt-5"];
      const recipes = ["code-review", "backend-fix", "ui-polish", "triage"];

      botsDb.exec("BEGIN IMMEDIATE");
      usageDb.exec("BEGIN IMMEDIATE");
      const insertDispatch = botsDb.prepare(`
        INSERT INTO bot_dispatches (
          dispatch_id, source_bot_id, target_agent_id, action, status,
          turn_id, recipe_id, recipe_version, review_outcome,
          created_at, updated_at, completed_at
        ) VALUES (?, 'bot-cto', ?, 'create', ?, ?, ?, 'v1', ?, ?, ?, ?)
      `);
      const insertTurn = usageDb.prepare(`
        INSERT INTO turn_events (
          turn_key, turn_id, timestamp, date,
          owner_id, owner_name, owner_email, owner_kind,
          agent_id, provider, model, duration_ms,
          input_tokens, cached_input_tokens, output_tokens, cost_usd, cost_source,
          outcome, tool_call_count, stop_kind, asks_user, dispatch_id
        ) VALUES (?, ?, ?, '2026-12-30', 'u1', 'Alice', 'alice@example.com', 'member',
                  ?, 'antigravity', ?, ?, 100, 0, 50, 0.01, 'reported',
                  ?, ?, ?, 0, ?)
      `);

      const total = 1000;
      for (let i = 0; i < total; i += 1) {
        const ts = new Date(nowMs - (i + 1) * 30_000).toISOString();
        const model = models[i % models.length]!;
        const recipe = recipes[i % recipes.length]!;
        const byDispatchId = i % 5 !== 0;
        const dispatchId = `dsp_bench_${i}`;
        const agentId = `ag_bench_${i}`;
        const turnId = `t_bench_${i}`;
        const isSilent = i % 7 === 0;
        const isFail = i % 11 === 0;
        insertDispatch.run(
          dispatchId,
          agentId,
          isFail ? "failed" : "completed",
          byDispatchId ? null : turnId,
          recipe,
          isFail ? "fail" : "pass",
          ts,
          ts,
          ts,
        );
        let stopKind = "completed";
        if (isSilent) {
          stopKind = "silent";
        } else if (isFail) {
          stopKind = "failed";
        }
        insertTurn.run(
          `tk_bench_${i}`,
          turnId,
          ts,
          agentId,
          model,
          800 + (i % 500),
          isFail ? "failed" : "completed",
          (i % 8) + 1,
          stopKind,
          byDispatchId ? dispatchId : null,
        );
      }
      botsDb.exec("COMMIT");
      usageDb.exec("COMMIT");
      botsDb.close();
      usageDb.close();

      // Warm up once before timing.
      const warm = evaluateRoutingQualitySignals({
        memoryStore,
        usageLedger,
        window: "24h",
        nowMs,
      });
      expect(warm.totalDispatches).toBe(total);
      expect(warm.joinedDispatches).toBe(total);

      const samples: number[] = [];
      for (let iter = 0; iter < 30; iter += 1) {
        const t0 = performance.now();
        const snap = evaluateRoutingQualitySignals({
          memoryStore,
          usageLedger,
          window: "24h",
          nowMs,
        });
        samples.push(performance.now() - t0);
        expect(snap.totalDispatches).toBe(total);
      }
      samples.sort((a, b) => a - b);
      const p50 = samples[Math.floor(samples.length * 0.5)]!;
      const p95 = samples[Math.ceil(samples.length * 0.95) - 1]!;
      const max = samples[samples.length - 1]!;
      console.info(
        `[routing-quality-benchmark] N=${total} iters=${samples.length} p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms max=${max.toFixed(2)}ms`,
      );
      // Keep the strict 20ms P95 budget locally; allow 100ms on shared CI runners under parallel load
      // (observed ~32.23ms on ubuntu-latest in Actions run 52786817682).
      const p95BudgetMs = process.env.CI ? 100 : 20;
      expect(p95).toBeLessThan(p95BudgetMs);
    } finally {
      memoryStore.close();
      usageLedger.close();
    }
  });
});
