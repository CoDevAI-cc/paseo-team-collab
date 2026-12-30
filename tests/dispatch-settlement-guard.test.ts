// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { BotDelegationCoordinator } from "../server/bot-delegation.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotStore } from "../server/bot-store.js";
import {
  createDispatchSettlementGuard,
  DEFAULT_TURN_AFTER_WAIT_TIMEOUT_MS,
  MAX_PAUSED_DISPATCH_IDS,
  SWEEP_CLOSED_GRACE_MS,
  withSettlementTimeout,
} from "../server/dispatch-settlement-guard.js";
import { buildChildRelayKey, RoutingFailoverManager } from "../server/routing-failover.js";
import { SecretStore } from "../server/secret-store.js";
import {
  classifyDispatchHumanIntervention,
  extractAgentPauseSignals,
  hasPendingLeaseApprovalSignal,
  parsePausedDispatchIdFromNote,
  stripFencedCodeBlocks,
} from "../shared/bots.js";
import { replyAsksUser } from "../shared/turn-classifier.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

type PaseoApi = Parameters<BotRuntime["handleDispatchedAgentClosedOrArchived"]>[1];

function makeMockPaseo(options: {
  sentMessages: Array<{ agentId: string; text: string }>;
  agents?: Record<
    string,
    {
      archivedAt?: string | null;
      status?: string;
      attentionReason?: string | null;
      lastActivityAt?: string | null;
      workspaceId?: string | null;
      timeline?: unknown;
      refreshError?: Error;
      refreshDelayMs?: number;
      onTimelineRefetch?: () => void;
    }
  >;
  listEntries?: Array<Record<string, unknown>>;
}): PaseoApi {
  const agents = options.agents ?? {};
  const listEntries = options.listEntries ?? [];
  return {
    agents: {
      list: async () => ({
        entries: listEntries,
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: (agentId: string) => {
        const cfg = agents[agentId];
        return {
          current: () =>
            cfg
              ? {
                  id: agentId,
                  archivedAt: cfg.archivedAt ?? null,
                  status: cfg.status ?? "idle",
                  attentionReason: cfg.attentionReason ?? null,
                  lastActivityAt: cfg.lastActivityAt ?? null,
                  workspaceId: cfg.workspaceId ?? null,
                }
              : null,
          refresh: async () => {
            if (cfg?.refreshDelayMs) {
              await new Promise((r) => setTimeout(r, cfg.refreshDelayMs));
            }
            if (cfg?.refreshError) {
              throw cfg.refreshError;
            }
            if (!cfg) {
              return null;
            }
            return {
              agent: {
                id: agentId,
                archivedAt: cfg.archivedAt ?? null,
                status: cfg.status ?? "idle",
                attentionReason: cfg.attentionReason ?? null,
                lastActivityAt: cfg.lastActivityAt ?? null,
                workspaceId: cfg.workspaceId ?? null,
              },
            };
          },
          send: async (text: string) => {
            options.sentMessages.push({ agentId, text });
            return { turnId: `turn_${options.sentMessages.length}` };
          },
          timeline: {
            refetch: async () => {
              cfg?.onTimelineRefetch?.();
              return cfg?.timeline ?? { entries: [], pageInfo: { hasMore: false } };
            },
          },
        };
      },
    },
  } as unknown as PaseoApi;
}

describe("DispatchSettlementGuard unit behavior", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("serializes withAgentLock per agentId and does not poison waiters after rejection", async () => {
    const guard = createDispatchSettlementGuard();
    const order: string[] = [];

    const p1 = guard
      .withAgentLock("ag_1", async () => {
        order.push("p1:start");
        await new Promise((r) => setTimeout(r, 15));
        order.push("p1:throw");
        throw new Error("boom");
      })
      .catch(() => "caught");

    const p2 = guard.withAgentLock("ag_1", async () => {
      order.push("p2:start");
      order.push("p2:end");
      return "ok";
    });

    const pOther = guard.withAgentLock("ag_2", async () => {
      order.push("other:run");
      return "other";
    });

    const [r1, r2, rOther] = await Promise.all([p1, p2, pOther]);
    expect(r1).toBe("caught");
    expect(r2).toBe("ok");
    expect(rOther).toBe("other");
    expect(order.indexOf("p1:throw")).toBeLessThan(order.indexOf("p2:start"));
    expect(order.indexOf("other:run")).toBeLessThan(order.indexOf("p2:start"));
  });

  it("tracks concurrent re-entrant turn.after executions and waits until all settle", async () => {
    const guard = createDispatchSettlementGuard();
    let resolve1!: () => void;
    let resolve2!: () => void;
    let done = false;

    const t1 = guard.trackTurnAfter(
      "ag_reentrant",
      () =>
        new Promise<void>((r) => {
          resolve1 = r;
        }),
    );
    const t2 = guard.trackTurnAfter(
      "ag_reentrant",
      () =>
        new Promise<void>((r) => {
          resolve2 = r;
        }),
    );

    const waiter = guard.waitForInFlightTurnAfter("ag_reentrant", 1_000).then(() => {
      done = true;
    });

    resolve1();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 5));
    expect(done).toBe(false);

    resolve2();
    await Promise.all([t1, t2, waiter]);
    expect(done).toBe(true);
  });

  it("bounds waitForInFlightTurnAfter timeout and clears timers on early completion", async () => {
    vi.useFakeTimers();
    const guard = createDispatchSettlementGuard();

    let releaseEarly!: () => void;
    const earlyTask = guard.trackTurnAfter(
      "ag_early",
      () =>
        new Promise<void>((r) => {
          releaseEarly = r;
        }),
    );

    const earlyWait = guard.waitForInFlightTurnAfter("ag_early", 3_000);
    expect(vi.getTimerCount()).toBe(1);
    releaseEarly();
    await earlyTask;
    await earlyWait;
    expect(vi.getTimerCount()).toBe(0);

    let releaseHung!: () => void;
    const hungTask = guard.trackTurnAfter(
      "ag_hung",
      () =>
        new Promise<void>((r) => {
          releaseHung = r;
        }),
    );

    let timedOut = false;
    const hungWait = guard.waitForInFlightTurnAfter("ag_hung").then(() => {
      timedOut = true;
    });
    await vi.advanceTimersByTimeAsync(DEFAULT_TURN_AFTER_WAIT_TIMEOUT_MS - 1);
    expect(timedOut).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await hungWait;
    expect(timedOut).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    releaseHung();
    await hungTask;
  });

  it("enforces bounded FIFO cap and clear() on pausedDispatchIds, and handles non-finite timeoutMs safely", async () => {
    const guard = createDispatchSettlementGuard();
    for (let i = 0; i < MAX_PAUSED_DISPATCH_IDS + 5; i += 1) {
      guard.markDispatchPaused(`dsp_${i}`);
    }
    expect(guard.isDispatchPaused("dsp_0")).toBe(false);
    expect(guard.isDispatchPaused("dsp_4")).toBe(false);
    expect(guard.isDispatchPaused("dsp_5")).toBe(true);
    expect(guard.isDispatchPaused(`dsp_${MAX_PAUSED_DISPATCH_IDS + 4}`)).toBe(true);

    guard.clear();
    expect(guard.isDispatchPaused(`dsp_${MAX_PAUSED_DISPATCH_IDS + 4}`)).toBe(false);

    let release!: () => void;
    const hung = guard.trackTurnAfter(
      "ag_nonfinite",
      () =>
        new Promise<void>((r) => {
          release = r;
        }),
    );
    await guard.waitForInFlightTurnAfter("ag_nonfinite", Number.NaN);
    await guard.waitForInFlightTurnAfter("ag_nonfinite", Number.POSITIVE_INFINITY);
    await guard.waitForInFlightTurnAfter("ag_nonfinite", Number.NEGATIVE_INFINITY);
    await expect(withSettlementTimeout(new Promise(() => {}), Number.NaN)).resolves.toBeNull();
    await expect(
      withSettlementTimeout(new Promise(() => {}), Number.POSITIVE_INFINITY),
    ).resolves.toBeNull();
    release();
    await hung;
  });

  it("manages paused dispatch ids cleanly with trimming", () => {
    const guard = createDispatchSettlementGuard();
    guard.markDispatchPaused("   ");
    expect(guard.isDispatchPaused("")).toBe(false);
    guard.markDispatchPaused(" dsp_1 ");
    expect(guard.isDispatchPaused("dsp_1")).toBe(true);
    guard.clearDispatchPaused("dsp_1");
    expect(guard.isDispatchPaused("dsp_1")).toBe(false);
  });
});

describe("BotRuntime dispatch close/archive false-interruption guard", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let secretStore: SecretStore;
  let routingFailover: RoutingFailoverManager;
  let runtime: BotRuntime;
  let sentMessages: Array<{ agentId: string; text: string }>;
  const botId = "ops-guard-bot";
  const sourceThreadId = "thr_guard_source";
  const sourceAgentId = "ag_guard_source";

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-settlement-guard-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    secretStore = new SecretStore({ dataDir: tmpDir });
    routingFailover = new RoutingFailoverManager();
    sentMessages = [];

    botStore.upsertBot(
      makeBotDefinition({
        id: botId,
        name: "Guard Bot",
        ownerMemberId: "jerry",
        primaryAgentId: sourceAgentId,
      }),
    );
    memoryStore.upsertThread({
      threadId: sourceThreadId,
      botId,
      agentId: sourceAgentId,
      title: "Main",
      isPrimary: true,
      createdByMemberId: "jerry",
      createdAt: "2026-12-20T00:00:00.000Z",
      lastActivityAt: "2026-12-20T00:00:00.000Z",
    });

    runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      routingFailover,
      getHostId: () => "host-test",
      getRosterMembers: () => [],
      daemonStartedAtMs: Date.parse("2026-12-20T01:00:00.000Z"),
    });
  });

  afterEach(() => {
    routingFailover.dispose();
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("waits for in-flight turn.after during concurrent close and archive and emits zero closed notices", async () => {
    const dsp = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_race",
      workspaceId: "ws_race",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "Finish PR",
      createdAt: "2026-12-20T02:00:00.000Z",
    });
    const paseo = makeMockPaseo({
      sentMessages,
      agents: {
        ag_race: {
          archivedAt: "2026-12-20T02:00:10.000Z",
          status: "closed",
          workspaceId: "ws_race",
        },
      },
    });

    let releaseTurnAfter!: () => void;
    const turnPromise = runtime.settlementGuard.trackTurnAfter("ag_race", async () => {
      await new Promise<void>((r) => {
        releaseTurnAfter = r;
      });
      await runtime.handleDispatchedAgentTurnAfter({
        agentId: "ag_race",
        dispatchId: dsp.dispatchId,
        workspaceId: "ws_race",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultSummary: "All checks passed",
        paseo,
        nowMs: Date.parse("2026-12-20T02:00:10.000Z"),
      });
    });

    const closePromise = runtime.handleDispatchedAgentClosedOrArchived(
      "ag_race",
      paseo,
      Date.parse("2026-12-20T02:00:10.100Z"),
      { reason: "close" },
    );
    const archivePromise = runtime.handleDispatchedAgentClosedOrArchived(
      "ag_race",
      paseo,
      Date.parse("2026-12-20T02:00:10.200Z"),
      { reason: "archive" },
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(memoryStore.getBotDispatch(dsp.dispatchId)?.status).toBe("running");

    releaseTurnAfter();
    await Promise.all([turnPromise, closePromise, archivePromise]);

    expect(memoryStore.getBotDispatch(dsp.dispatchId)?.status).toBe("completed");
    expect(sentMessages.some((m) => m.text.includes("[Dispatched Agent Closed]"))).toBe(false);
    expect(sentMessages.filter((m) => m.text.includes("[Dispatched Agent Result]"))).toHaveLength(
      1,
    );
  });

  it("never terminates asks_user paused dispatches on idle close or sweep_closed (even notifyOnComplete=false)", async () => {
    const createdAt = "2026-12-20T02:00:00.000Z";
    const pastGraceMs = Date.parse(createdAt) + SWEEP_CLOSED_GRACE_MS + 60_000;
    const dspNotify = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_pause_notify",
      workspaceId: "ws_pause",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "Ask user before deleting",
      createdAt,
    });
    const dspSilent = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_pause_silent",
      workspaceId: "ws_pause",
      action: "create",
      notifyOnComplete: false,
      promptPreview: "Silent asks_user",
      createdAt,
    });

    const pausedCalls: string[] = [];
    runtime.setDispatchWakeupHooks({
      onPaused: (d) => {
        pausedCalls.push(d.dispatchId);
      },
    });

    const paseo = makeMockPaseo({
      sentMessages,
      agents: {
        ag_pause_notify: { archivedAt: null, status: "closed", workspaceId: "ws_pause" },
        ag_pause_silent: { archivedAt: null, status: "closed", workspaceId: "ws_pause" },
      },
      listEntries: [
        { id: sourceAgentId, status: "idle", archivedAt: null, lastActivityAt: createdAt },
        { id: "ag_pause_notify", status: "closed", archivedAt: null, lastActivityAt: createdAt },
        { id: "ag_pause_silent", status: "closed", archivedAt: null, lastActivityAt: createdAt },
      ],
    });

    await runtime.handleDispatchedAgentTurnAfter({
      agentId: "ag_pause_notify",
      dispatchId: dspNotify.dispatchId,
      outcomeKind: "completed",
      stopKind: "asks_user",
      asksUser: true,
      resultSummary: "Confirm migration?",
      paseo,
    });
    await runtime.handleDispatchedAgentTurnAfter({
      agentId: "ag_pause_silent",
      dispatchId: dspSilent.dispatchId,
      outcomeKind: "completed",
      stopKind: "asks_user",
      asksUser: true,
      resultSummary: "Confirm silent step?",
      paseo,
    });

    expect(pausedCalls).toEqual([dspNotify.dispatchId]);
    expect(runtime.settlementGuard.isDispatchPaused(dspNotify.dispatchId)).toBe(true);
    expect(runtime.settlementGuard.isDispatchPaused(dspSilent.dispatchId)).toBe(true);

    await runtime.handleDispatchedAgentClosedOrArchived("ag_pause_notify", paseo, pastGraceMs, {
      reason: "close",
    });
    await runtime.handleDispatchedAgentClosedOrArchived("ag_pause_notify", paseo, pastGraceMs, {
      reason: "sweep_closed",
    });
    const sweepRes = await runtime.sweepOrphanRunningDispatches(paseo, pastGraceMs);

    expect(sweepRes.recovered).toBe(0);
    expect(memoryStore.getBotDispatch(dspNotify.dispatchId)?.status).toBe("running");
    expect(memoryStore.getBotDispatch(dspSilent.dispatchId)?.status).toBe("running");
    expect(sentMessages).toHaveLength(0);
  });

  it("respects asks_user attentionReason metadata on sweep_closed without calling timeline.refetch", async () => {
    const createdAt = "2026-12-20T02:00:00.000Z";
    const pastGraceMs = Date.parse(createdAt) + SWEEP_CLOSED_GRACE_MS + 60_000;
    const dsp = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_pause_reload",
      workspaceId: "ws_pause",
      action: "create",
      notifyOnComplete: false,
      promptPreview: "Wait for user input",
      createdAt,
    });

    let refetchCalls = 0;
    const paseo = makeMockPaseo({
      sentMessages,
      agents: {
        ag_pause_reload: {
          archivedAt: null,
          status: "closed",
          attentionReason: "asks_user",
          lastActivityAt: "2026-12-20T02:00:05.000Z",
          onTimelineRefetch: () => {
            refetchCalls += 1;
          },
        },
      },
      listEntries: [
        {
          id: "ag_pause_reload",
          status: "closed",
          archivedAt: null,
          lastActivityAt: "2026-12-20T02:00:05.000Z",
        },
      ],
    });

    const sweepRes = await runtime.sweepOrphanRunningDispatches(paseo, pastGraceMs);
    expect(sweepRes.recovered).toBe(0);
    expect(refetchCalls).toBe(0);
    expect(memoryStore.getBotDispatch(dsp.dispatchId)?.status).toBe("running");
    expect(runtime.settlementGuard.isDispatchPaused(dsp.dispatchId)).toBe(true);
  });

  it("never calls timeline.refetch on closed agents across close, sweep_closed, and archive", async () => {
    const createdAt = "2026-12-20T02:00:00.000Z";
    const createdMs = Date.parse(createdAt);
    const dsp = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_closed_no_wake",
      workspaceId: "ws_closed",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "Closed agent probe guard",
      createdAt,
    });

    let refetchCalls = 0;
    const paseo = makeMockPaseo({
      sentMessages,
      agents: {
        ag_closed_no_wake: {
          archivedAt: null,
          status: "closed",
          lastActivityAt: createdAt,
          onTimelineRefetch: () => {
            refetchCalls += 1;
          },
        },
      },
    });

    await runtime.handleDispatchedAgentClosedOrArchived("ag_closed_no_wake", paseo, createdMs, {
      reason: "close",
    });
    await runtime.handleDispatchedAgentClosedOrArchived(
      "ag_closed_no_wake",
      paseo,
      createdMs + SWEEP_CLOSED_GRACE_MS - 1,
      { reason: "sweep_closed" },
    );
    await runtime.handleDispatchedAgentClosedOrArchived(
      "ag_closed_no_wake",
      paseo,
      createdMs + SWEEP_CLOSED_GRACE_MS + 1_000,
      { reason: "archive" },
    );

    expect(refetchCalls).toBe(0);
    expect(memoryStore.getBotDispatch(dsp.dispatchId)?.status).toBe("closed");
  });

  it("exempts agents with an in-flight cross-provider relay and preserves relay state across forgetAgent", async () => {
    const dsp = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_relay",
      workspaceId: "ws_relay",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "Relayed task",
      createdAt: "2026-12-20T02:00:00.000Z",
    });
    const relayKey = buildChildRelayKey("ag_relay");
    expect(routingFailover.tryBeginRelay(relayKey)).toBe(true);

    // Explicitly verify forgetAgent does not clear inFlightRelays
    routingFailover.forgetAgent("ag_relay");
    expect(routingFailover.isRelayInFlight(relayKey)).toBe(true);

    const paseo = makeMockPaseo({
      sentMessages,
      agents: {
        ag_relay: { archivedAt: "2026-12-20T02:00:02.000Z", status: "closed" },
      },
    });

    await runtime.handleDispatchedAgentClosedOrArchived(
      "ag_relay",
      paseo,
      Date.parse("2026-12-20T02:00:03.000Z"),
      { reason: "archive" },
    );
    expect(memoryStore.getBotDispatch(dsp.dispatchId)?.status).toBe("running");
    expect(sentMessages).toHaveLength(0);

    routingFailover.endRelay(relayKey);

    await runtime.handleDispatchedAgentClosedOrArchived(
      "ag_relay",
      paseo,
      Date.parse("2026-12-20T02:00:03.000Z"),
      { reason: "archive", relayInFlight: true },
    );
    expect(memoryStore.getBotDispatch(dsp.dispatchId)?.status).toBe("running");
    expect(sentMessages).toHaveLength(0);
  });

  it("recovers completed turn artifacts on archive and sweep_missing without deadlocking under agent lock", async () => {
    const createdAt = "2026-12-20T02:00:00.000Z";
    const dspArchive = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_recover_archive",
      workspaceId: "ws_rec",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "Implement guard",
      createdAt,
    });
    const dspSweep = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_recover_sweep",
      workspaceId: "ws_rec",
      action: "send",
      notifyOnComplete: true,
      turnId: "turn_match_42",
      promptPreview: "Run verification",
      createdAt,
    });
    runtime.settlementGuard.markDispatchPaused(dspArchive.dispatchId);

    const paseo = makeMockPaseo({
      sentMessages,
      agents: {
        ag_recover_archive: {
          archivedAt: "2026-12-20T02:00:10.000Z",
          status: "idle",
          workspaceId: "ws_rec",
          lastActivityAt: "2026-12-20T02:00:09.000Z",
          timeline: {
            entries: [
              {
                turnId: "turn_done_1",
                item: {
                  type: "assistant_message",
                  text: "Implemented guard and tests pass.",
                  timestamp: "2026-12-20T02:00:09.000Z",
                },
              },
            ],
          },
        },
        ag_recover_sweep: {
          archivedAt: null,
          status: "idle",
          workspaceId: "ws_rec",
          timeline: {
            entries: [
              {
                turnId: "turn_match_42",
                item: {
                  type: "assistant_message",
                  text: "Verification finished cleanly.",
                  timestamp: "2026-12-20T02:00:08.000Z",
                },
              },
            ],
          },
        },
      },
    });

    await runtime.handleDispatchedAgentClosedOrArchived(
      "ag_recover_archive",
      paseo,
      Date.parse("2026-12-20T02:00:11.000Z"),
      { reason: "archive", dispatchId: dspArchive.dispatchId },
    );
    await runtime.handleDispatchedAgentClosedOrArchived(
      "ag_recover_sweep",
      paseo,
      Date.parse("2026-12-20T02:00:11.000Z"),
      { reason: "sweep_missing", dispatchId: dspSweep.dispatchId },
    );

    expect(memoryStore.getBotDispatch(dspArchive.dispatchId)?.status).toBe("completed");
    expect(memoryStore.getBotDispatch(dspArchive.dispatchId)?.resultSummary).toContain(
      "Implemented guard",
    );
    expect(runtime.settlementGuard.isDispatchPaused(dspArchive.dispatchId)).toBe(false);

    expect(memoryStore.getBotDispatch(dspSweep.dispatchId)?.status).toBe("completed");
    expect(memoryStore.getBotDispatch(dspSweep.dispatchId)?.resultSummary).toContain(
      "Verification finished cleanly.",
    );

    expect(sentMessages.some((m) => m.text.includes("[Dispatched Agent Closed]"))).toBe(false);
    expect(sentMessages.filter((m) => m.text.includes("[Dispatched Agent Result]"))).toHaveLength(
      2,
    );
  });

  it("delivers [Dispatched Agent Closed] on genuine incomplete archive and respects sweep_closed 15s grace", async () => {
    const createdAt = "2026-12-20T02:00:00.000Z";
    const createdMs = Date.parse(createdAt);

    const dspArchived = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_true_archive",
      workspaceId: "ws_closed",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "Cancelled midway",
      createdAt,
    });
    const dspGrace = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_grace",
      workspaceId: "ws_closed",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "Brief sleep",
      createdAt,
    });

    const paseo = makeMockPaseo({
      sentMessages,
      agents: {
        ag_true_archive: {
          archivedAt: "2026-12-20T02:00:05.000Z",
          status: "closed",
          timeline: { entries: [] },
        },
        ag_grace: {
          archivedAt: null,
          status: "closed",
          lastActivityAt: createdAt,
          timeline: { entries: [] },
        },
      },
    });

    await runtime.handleDispatchedAgentClosedOrArchived(
      "ag_true_archive",
      paseo,
      createdMs + 5_000,
      { reason: "archive" },
    );
    expect(memoryStore.getBotDispatch(dspArchived.dispatchId)?.status).toBe("closed");
    expect(memoryStore.getBotDispatch(dspArchived.dispatchId)?.callbackDelivered).toBe(true);
    expect(
      sentMessages.filter(
        (m) =>
          m.text.includes("[Dispatched Agent Closed]") && m.text.includes(dspArchived.dispatchId),
      ),
    ).toHaveLength(1);

    // Inside 15s grace period -> stay running
    await runtime.handleDispatchedAgentClosedOrArchived(
      "ag_grace",
      paseo,
      createdMs + SWEEP_CLOSED_GRACE_MS - 1,
      { reason: "sweep_closed" },
    );
    expect(memoryStore.getBotDispatch(dspGrace.dispatchId)?.status).toBe("running");

    // At 15s grace period -> close and notify
    await runtime.handleDispatchedAgentClosedOrArchived(
      "ag_grace",
      paseo,
      createdMs + SWEEP_CLOSED_GRACE_MS,
      { reason: "sweep_closed" },
    );
    expect(memoryStore.getBotDispatch(dspGrace.dispatchId)?.status).toBe("closed");
    expect(
      sentMessages.filter(
        (m) => m.text.includes("[Dispatched Agent Closed]") && m.text.includes(dspGrace.dispatchId),
      ),
    ).toHaveLength(1);
  });

  it("never misclassifies stale prior turns as new completion artifacts", async () => {
    const createdAt = "2026-12-20T02:00:00.000Z";
    const dspOldTs = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_stale_ts",
      workspaceId: "ws_stale",
      action: "send",
      notifyOnComplete: true,
      promptPreview: "New send after old turn",
      createdAt,
    });
    const dspQueued = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_stale_queued",
      workspaceId: "ws_stale",
      action: "send",
      queuedBehindTurnId: "turn_old",
      notifyOnComplete: true,
      promptPreview: "Queued send",
      createdAt,
    });
    const dspNoTs = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_stale_nots",
      workspaceId: "ws_stale",
      action: "send",
      notifyOnComplete: true,
      promptPreview: "No-timestamp send",
      createdAt,
    });

    const paseo = makeMockPaseo({
      sentMessages,
      agents: {
        ag_stale_ts: {
          archivedAt: "2026-12-20T02:00:10.000Z",
          status: "closed",
          lastActivityAt: "2026-12-20T02:00:10.000Z",
          timeline: {
            entries: [
              {
                turnId: "turn_prev",
                item: {
                  type: "assistant_message",
                  text: "Previous turn output",
                  timestamp: "2026-12-20T01:59:50.000Z",
                },
              },
            ],
          },
        },
        ag_stale_queued: {
          archivedAt: "2026-12-20T02:00:10.000Z",
          status: "closed",
          timeline: {
            entries: [
              {
                turnId: "turn_old",
                item: {
                  type: "assistant_message",
                  text: "Old queued turn output",
                  timestamp: "2026-12-20T02:00:02.000Z",
                },
              },
            ],
          },
        },
        ag_stale_nots: {
          archivedAt: "2026-12-20T02:00:10.000Z",
          status: "closed",
          timeline: {
            entries: [
              {
                turnId: "turn_unknown",
                item: {
                  type: "assistant_message",
                  text: "Un-timestamped prior turn output",
                },
              },
            ],
          },
        },
      },
    });

    const nowMs = Date.parse("2026-12-20T02:00:10.000Z");
    await runtime.handleDispatchedAgentClosedOrArchived("ag_stale_ts", paseo, nowMs, {
      reason: "archive",
    });
    await runtime.handleDispatchedAgentClosedOrArchived("ag_stale_queued", paseo, nowMs, {
      reason: "archive",
    });
    await runtime.handleDispatchedAgentClosedOrArchived("ag_stale_nots", paseo, nowMs, {
      reason: "archive",
    });

    expect(memoryStore.getBotDispatch(dspOldTs.dispatchId)?.status).toBe("closed");
    expect(memoryStore.getBotDispatch(dspQueued.dispatchId)?.status).toBe("closed");
    expect(memoryStore.getBotDispatch(dspNoTs.dispatchId)?.status).toBe("closed");
    expect(sentMessages.some((m) => m.text.includes("[Dispatched Agent Result]"))).toBe(false);
  });

  it("rejects quota replies, incomplete/failed tool calls, trailing tool calls, and untimestamped send with fresh lastActivityAt", async () => {
    const createdAt = "2026-12-20T02:00:00.000Z";
    const nowMs = Date.parse("2026-12-20T02:00:10.000Z");

    const dspQuota = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_quota",
      workspaceId: "ws_neg",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "Do task",
      createdAt,
    });
    const dspRunningTool = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_running_tool",
      workspaceId: "ws_neg",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "Run tool",
      createdAt,
    });
    const dspTrailingTool = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_trailing_tool",
      workspaceId: "ws_neg",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "Trailing tool",
      createdAt,
    });
    const dspSendFreshActivity = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_send_fresh_activity",
      workspaceId: "ws_neg",
      action: "send",
      notifyOnComplete: true,
      promptPreview: "Send with no entry ts",
      createdAt,
    });

    const paseo = makeMockPaseo({
      sentMessages,
      agents: {
        ag_quota: {
          archivedAt: "2026-12-20T02:00:10.000Z",
          status: "idle",
          timeline: {
            entries: [
              {
                turnId: "turn_q",
                item: {
                  type: "assistant_message",
                  text: "You have hit your usage limit. Please try again later.",
                  timestamp: "2026-12-20T02:00:05.000Z",
                },
              },
            ],
          },
        },
        ag_running_tool: {
          archivedAt: "2026-12-20T02:00:10.000Z",
          status: "idle",
          timeline: {
            entries: [
              {
                turnId: "turn_t1",
                item: {
                  type: "tool_call",
                  name: "bash",
                  status: "failed",
                },
              },
              {
                turnId: "turn_t1",
                item: {
                  type: "assistant_message",
                  text: "Working on it...",
                  timestamp: "2026-12-20T02:00:05.000Z",
                },
              },
            ],
          },
        },
        ag_trailing_tool: {
          archivedAt: "2026-12-20T02:00:10.000Z",
          status: "idle",
          timeline: {
            entries: [
              {
                turnId: "turn_t2",
                item: {
                  type: "assistant_message",
                  text: "Running checks next.",
                  timestamp: "2026-12-20T02:00:05.000Z",
                },
              },
              {
                turnId: "turn_t2",
                item: {
                  type: "tool_call",
                  name: "bash",
                  status: "completed",
                },
              },
            ],
          },
        },
        ag_send_fresh_activity: {
          archivedAt: "2026-12-20T02:00:10.000Z",
          status: "idle",
          lastActivityAt: "2026-12-20T02:00:09.000Z",
          timeline: {
            entries: [
              {
                turnId: "turn_old_no_ts",
                item: {
                  type: "assistant_message",
                  text: "Old turn without timestamp",
                },
              },
            ],
          },
        },
      },
    });

    await runtime.handleDispatchedAgentClosedOrArchived("ag_quota", paseo, nowMs, {
      reason: "archive",
    });
    await runtime.handleDispatchedAgentClosedOrArchived("ag_running_tool", paseo, nowMs, {
      reason: "archive",
    });
    await runtime.handleDispatchedAgentClosedOrArchived("ag_trailing_tool", paseo, nowMs, {
      reason: "archive",
    });
    await runtime.handleDispatchedAgentClosedOrArchived("ag_send_fresh_activity", paseo, nowMs, {
      reason: "archive",
    });

    expect(memoryStore.getBotDispatch(dspQuota.dispatchId)?.status).toBe("closed");
    expect(memoryStore.getBotDispatch(dspRunningTool.dispatchId)?.status).toBe("closed");
    expect(memoryStore.getBotDispatch(dspTrailingTool.dispatchId)?.status).toBe("closed");
    expect(memoryStore.getBotDispatch(dspSendFreshActivity.dispatchId)?.status).toBe("closed");
    expect(sentMessages.some((m) => m.text.includes("[Dispatched Agent Result]"))).toBe(false);
    expect(sentMessages.filter((m) => m.text.includes("[Dispatched Agent Closed]"))).toHaveLength(
      4,
    );
  });

  it("prevents multiple active dispatches on the same agent from double-claiming one turn", async () => {
    const dspUntracked = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_shared",
      workspaceId: "ws_shared",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "First untracked",
      createdAt: "2026-12-20T02:00:00.000Z",
    });
    const dspExplicit = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_shared",
      workspaceId: "ws_shared",
      action: "send",
      turnId: "turn_shared_1",
      notifyOnComplete: true,
      promptPreview: "Explicit turn match",
      createdAt: "2026-12-20T02:00:02.000Z",
    });

    const paseo = makeMockPaseo({
      sentMessages,
      agents: {
        ag_shared: {
          archivedAt: "2026-12-20T02:00:10.000Z",
          status: "idle",
          timeline: {
            entries: [
              {
                turnId: "turn_shared_1",
                item: {
                  type: "assistant_message",
                  text: "Completed shared turn.",
                  timestamp: "2026-12-20T02:00:05.000Z",
                },
              },
            ],
          },
        },
      },
    });

    await runtime.handleDispatchedAgentClosedOrArchived(
      "ag_shared",
      paseo,
      Date.parse("2026-12-20T02:00:10.000Z"),
      { reason: "archive" },
    );

    expect(memoryStore.getBotDispatch(dspExplicit.dispatchId)?.status).toBe("completed");
    expect(memoryStore.getBotDispatch(dspUntracked.dispatchId)?.status).toBe("closed");
    expect(sentMessages.filter((m) => m.text.includes("[Dispatched Agent Result]"))).toHaveLength(
      1,
    );
    expect(sentMessages.filter((m) => m.text.includes("[Dispatched Agent Closed]"))).toHaveLength(
      1,
    );
  });

  it("serializes shouldSilentClose with in-flight turn.after so completed is never overwritten", async () => {
    const createdAt = "2026-12-20T02:00:00.000Z";
    const pastGraceMs = Date.parse(createdAt) + SWEEP_CLOSED_GRACE_MS + 60_000;
    const dsp = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_silent_race",
      workspaceId: "ws_silent",
      action: "create",
      notifyOnComplete: false,
      promptPreview: "Silent race test",
      createdAt,
    });

    const paseo = makeMockPaseo({
      sentMessages,
      agents: {
        ag_silent_race: { archivedAt: null, status: "closed", lastActivityAt: createdAt },
      },
      listEntries: [
        { id: "ag_silent_race", status: "closed", archivedAt: null, lastActivityAt: createdAt },
      ],
    });

    let releaseTurn!: () => void;
    const turnPromise = runtime.settlementGuard.trackTurnAfter("ag_silent_race", async () => {
      await new Promise<void>((r) => {
        releaseTurn = r;
      });
      await runtime.handleDispatchedAgentTurnAfter({
        agentId: "ag_silent_race",
        dispatchId: dsp.dispatchId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultSummary: "Silent turn succeeded",
        paseo,
        nowMs: pastGraceMs,
      });
    });

    const sweepPromise = runtime.sweepOrphanRunningDispatches(paseo, pastGraceMs);
    await new Promise((r) => setTimeout(r, 20));
    expect(memoryStore.getBotDispatch(dsp.dispatchId)?.status).toBe("running");

    releaseTurn();
    const [, sweepRes] = await Promise.all([turnPromise, sweepPromise]);

    expect(memoryStore.getBotDispatch(dsp.dispatchId)?.status).toBe("completed");
    expect(memoryStore.getBotDispatch(dsp.dispatchId)?.resultSummary).toBe("Silent turn succeeded");
    expect(sweepRes.silent).toBe(0);
    expect(sweepRes.recovered).toBe(0);
  });

  it("aborts suspended handleDispatchedAgentClosedOrArchived after dispose() without touching SQLite", async () => {
    const dsp = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_dispose_guard",
      workspaceId: "ws_dispose",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "Dispose test",
      createdAt: "2026-12-20T02:00:00.000Z",
    });
    runtime.settlementGuard.markDispatchPaused(dsp.dispatchId);

    let releaseTurn!: () => void;
    const turnPromise = runtime.settlementGuard.trackTurnAfter(
      "ag_dispose_guard",
      () =>
        new Promise<void>((r) => {
          releaseTurn = r;
        }),
    );

    const listSpy = vi.spyOn(memoryStore, "listActiveDispatchesByTargetAgentId");
    const updateSpy = vi.spyOn(memoryStore, "updateBotDispatchStatus");
    const paseo = makeMockPaseo({ sentMessages });

    const closePromise = runtime.handleDispatchedAgentClosedOrArchived(
      "ag_dispose_guard",
      paseo,
      Date.now(),
      { reason: "archive" },
    );

    runtime.dispose();
    expect(runtime.settlementGuard.isDispatchPaused(dsp.dispatchId)).toBe(false);
    releaseTurn();
    await Promise.all([turnPromise, closePromise]);

    expect(listSpy).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it("maps sweepActiveDelegations reasons and does not increment recoveredDispatches when guarded", async () => {
    const createdAt = "2026-12-20T02:00:00.000Z";
    const delThreadId = "thr_del_guard";
    memoryStore.upsertThread({
      threadId: delThreadId,
      botId,
      agentId: "ag_del_bot",
      title: "Delegation Thread",
      isPrimary: false,
      kind: "delegation",
      createdByMemberId: "jerry",
      createdAt,
      lastActivityAt: createdAt,
    });
    memoryStore.createDelegation({
      delegationId: "del_guard_1",
      callerAgentId: "ag_caller",
      callerWorkspaceId: "ws_caller",
      callerTitle: "Caller",
      botId,
      botName: "Guard Bot",
      botThreadId: delThreadId,
      botAgentId: "ag_del_bot",
      actorMemberId: "jerry",
      taskSummary: "Check sweep mapping",
      intent: "task",
      mode: "async",
      status: "running",
      verdict: null,
      resultSummary: null,
      callbackDelivered: false,
      createdAt,
      updatedAt: createdAt,
      completedAt: null,
    });
    const dspClosed = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId: delThreadId,
      targetAgentId: "ag_del_worker_closed",
      workspaceId: "ws_w",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "Paused worker",
      createdAt,
    });
    const dspMissing = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId: delThreadId,
      targetAgentId: "ag_del_worker_missing",
      workspaceId: "ws_w",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "Missing worker",
      createdAt,
    });
    runtime.settlementGuard.markDispatchPaused(dspClosed.dispatchId);

    const spy = vi.spyOn(runtime, "handleDispatchedAgentClosedOrArchived");
    const coord = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getScheduler: () => null,
      getHostId: () => "host-test",
      getRosterMembers: () => [],
      daemonStartedAtMs: Date.parse("2026-12-20T01:00:00.000Z"),
    });
    const paseo = makeMockPaseo({
      sentMessages,
      agents: {
        ag_del_worker_closed: { archivedAt: null, status: "closed" },
        ag_del_worker_missing: { refreshError: new Error("agent not found") },
        ag_del_bot: { archivedAt: null, status: "running" },
      },
      listEntries: [
        { id: "ag_del_bot", status: "running", archivedAt: null, lastActivityAt: createdAt },
        {
          id: "ag_del_worker_closed",
          status: "closed",
          archivedAt: null,
          lastActivityAt: createdAt,
        },
      ],
    });

    const sweepRes = await coord.sweepActiveDelegations(
      paseo,
      Date.parse(createdAt) + SWEEP_CLOSED_GRACE_MS + 10_000,
    );
    expect(spy).toHaveBeenCalledWith("ag_del_worker_closed", paseo, expect.any(Number), {
      dispatchId: dspClosed.dispatchId,
      reason: "sweep_closed",
    });
    expect(spy).toHaveBeenCalledWith("ag_del_worker_missing", paseo, expect.any(Number), {
      dispatchId: dspMissing.dispatchId,
      reason: "sweep_missing",
    });
    expect(memoryStore.getBotDispatch(dspClosed.dispatchId)?.status).toBe("running");
    expect(memoryStore.getBotDispatch(dspMissing.dispatchId)?.status).toBe("closed");
    expect(sweepRes.recoveredDispatches).toBe(1);
    coord.dispose();
  });
});

describe("index.server.ts hook integration for settlement guard", () => {
  let tmpDir: string;
  let teardown: PluginCleanup | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-hook-guard-"));
  });

  afterEach(async () => {
    await teardown?.();
    teardown = undefined;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("wraps agent.turn.after with trackTurnAfter and ignores idle close in agent.close.after", async () => {
    const seedBotStore = new BotStore({ dataDir: tmpDir });
    const seedMemory = new BotMemoryStore(seedBotStore);
    seedBotStore.upsertBot(
      makeBotDefinition({
        id: "hook-guard-bot",
        name: "Hook Guard Bot",
        ownerMemberId: "alice",
        primaryAgentId: "ag_hook_src",
      }),
    );
    seedMemory.upsertThread({
      threadId: "thr_hook_src",
      botId: "hook-guard-bot",
      agentId: "ag_hook_src",
      title: "Main",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-20T00:00:00.000Z",
      lastActivityAt: "2026-12-20T00:00:00.000Z",
    });
    const dsp = seedMemory.createBotDispatch({
      sourceBotId: "hook-guard-bot",
      sourceThreadId: "thr_hook_src",
      targetAgentId: "ag_hook_worker",
      workspaceId: "ws-hook",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "Do hook work",
      createdAt: "2026-12-20T02:00:00.000Z",
    });
    seedMemory.close();

    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const pendingReads: Promise<unknown>[] = [];
    const server = {
      registerSettings: () => ({
        read: () => {
          const p = Promise.resolve({
            status: "ready" as const,
            revision: "1",
            values: {},
          });
          pendingReads.push(p);
          return p;
        },
        subscribe: () => () => {},
      }),
      handle: () => () => {},
      on: () => () => {},
      before: () => () => {},
      addHook: (name: string, fn: (...args: unknown[]) => unknown) => {
        const list = hooks.get(name) ?? [];
        list.push(fn);
        hooks.set(name, list);
        return () => {};
      },
      registerProvider: () => {},
      registerUsageSource: () => {},
      registerWorktreeManager: () => () => {},
      registerTunnelProvider: () => () => {},
      notifications: {
        send: async () => ({ status: "deduplicated" as const }),
      },
      paseo: undefined,
    } as unknown as PluginServerContext;

    teardown = contribute(server, { dataDir: tmpDir });
    await Promise.allSettled(pendingReads);
    const turnAfterHook = hooks.get("agent.turn.after")?.[0];
    const closeHook = hooks.get("agent.close.after")?.[0];
    const archiveHook = hooks.get("agent.archive.after")?.[0];
    expect(turnAfterHook).toBeTypeOf("function");
    expect(closeHook).toBeTypeOf("function");
    expect(archiveHook).toBeTypeOf("function");

    const sent: Array<{ agentId: string; text: string }> = [];
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((r) => {
      releaseRefresh = r;
    });
    const workerPaseo = {
      agents: {
        ref: (agentId: string) => ({
          current: () =>
            agentId === "ag_hook_worker"
              ? { id: agentId, archivedAt: null, status: "closed", workspaceId: "ws-hook" }
              : { id: agentId, archivedAt: null, status: "idle", workspaceId: "ws-hook" },
          refresh: async () => {
            if (agentId === "ag_hook_worker") {
              await refreshGate;
              return {
                agent: {
                  id: agentId,
                  archivedAt: null,
                  status: "idle",
                  workspaceId: "ws-hook",
                },
              };
            }
            return {
              agent: { id: agentId, archivedAt: null, status: "idle", workspaceId: "ws-hook" },
            };
          },
          send: async (text: string) => {
            sent.push({ agentId, text });
            return { turnId: "turn_cb" };
          },
          timeline: {
            refetch: async () => ({
              entries: [
                {
                  turnId: "turn_worker_1",
                  item: {
                    type: "assistant_message",
                    text: "Hook worker finished cleanly.",
                    timestamp: "2026-12-20T02:00:05.000Z",
                  },
                },
              ],
              pageInfo: { hasMore: false },
            }),
          },
        }),
      },
    };

    // Start turn.after (blocks on refreshGate), then fire close.after & archive.after concurrently
    const turnPromise = Promise.resolve(
      turnAfterHook!(
        {
          agent: {
            id: "ag_hook_worker",
            workspaceId: "ws-hook",
            parentAgentId: null,
            provider: "codex",
            cwd: tmpDir,
            title: "Worker",
            background: true,
            metadata: {},
          },
          turnId: "turn_worker_1",
          outcome: { kind: "completed" },
        },
        { paseo: workerPaseo },
      ),
    );
    await closeHook!(
      {
        agent: {
          id: "ag_hook_worker",
          workspaceId: "ws-hook",
          parentAgentId: null,
          provider: "codex",
          cwd: tmpDir,
          title: "Worker",
          background: true,
          metadata: {},
        },
      },
      { paseo: workerPaseo },
    );
    await archiveHook!(
      {
        agent: {
          id: "ag_hook_worker",
          workspaceId: "ws-hook",
          parentAgentId: null,
          provider: "codex",
          cwd: tmpDir,
          title: "Worker",
          background: true,
          metadata: {},
        },
        archivedAt: "2026-12-20T02:00:06.000Z",
      },
      { paseo: workerPaseo },
    );

    await new Promise((r) => setTimeout(r, 20));
    releaseRefresh();
    await turnPromise;
    // Allow fire-and-forget close/archive handlers to finish waiting on turn.after
    await new Promise((r) => setTimeout(r, 50));

    const verifyStore = new BotStore({ dataDir: tmpDir });
    const verifyMemory = new BotMemoryStore(verifyStore);
    const settled = verifyMemory.getBotDispatch(dsp.dispatchId);
    verifyMemory.close();

    expect(settled?.status).toBe("completed");
    expect(sent.some((m) => m.text.includes("[Dispatched Agent Closed]"))).toBe(false);
    expect(sent.filter((m) => m.text.includes("[Dispatched Agent Result]"))).toHaveLength(1);
  });
});

describe("dispatch human-intervention classification & false-positive asks_user prevention", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let runtime: BotRuntime;
  let botId: string;
  let sourceThreadId: string;
  let sourceAgentId: string;
  let sentMessages: Array<{ agentId: string; text: string }>;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-dispatch-pause-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    const secretStore = new SecretStore({ dataDir: tmpDir });
    runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "local",
      getRosterMembers: () => [
        {
          id: "jerry",
          name: "Jerry",
          email: "jerry@example.com",
          enabled: true,
        },
      ],
    });
    sentMessages = [];
    botId = "bot_pause_guard";
    sourceThreadId = "thr_pause_guard";
    sourceAgentId = "ag_pause_source";
    botStore.upsertBot(
      makeBotDefinition({
        id: botId,
        name: "Parent Bot",
        ownerMemberId: "jerry",
        primaryAgentId: sourceAgentId,
      }),
    );
    memoryStore.upsertThread({
      threadId: sourceThreadId,
      botId,
      agentId: sourceAgentId,
      title: "Main",
      isPrimary: true,
      createdByMemberId: "jerry",
      createdAt: "2026-12-20T00:00:00.000Z",
      lastActivityAt: "2026-12-20T00:00:00.000Z",
    });
  });

  afterEach(() => {
    runtime.dispose();
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("distinguishes heuristic completion questions/nudges from real human-intervention signals without weakening replyAsksUser", () => {
    const heuristicReplies = [
      "已完成修复并通过全部单测。\n\n请确认是否继续？",
      "已更新 3 个文件，请问你倾向哪一种方案？",
      "Refactored the module and all tests pass. Please confirm before I merge.",
      "方案已就绪。\n要我现在开始修改这些文件吗？",
      "Step 1 is done (3 files updated). Would you like me to continue with step 2?",
      "已修复 `LEASE_PENDING_APPROVAL` 误锁逻辑，请确认是否提交？",
      "已完成核查。\n```md\nLEASE_PENDING_APPROVAL: example\nVERDICT: ESCALATE_TO_USER\n```\n请确认？",
      "已完成修复（修复 LEASE_PENDING_APPROVAL 误判），是否继续？",
      "初稿曾写：\nVERDICT: ESCALATE_TO_USER\n最终结论：\nVERDICT: APPROVE",
    ];

    for (const text of heuristicReplies) {
      expect(
        classifyDispatchHumanIntervention({
          outcomeKind: "completed",
          stopKind: "asks_user",
          asksUser: true,
          asksUserSource: "heuristic",
          text,
        }),
      ).toEqual({ shouldPause: false, reason: null });
    }

    // User-facing replyAsksUser remains intact
    expect(replyAsksUser("已完成修复并通过全部单测。\n\n请确认是否继续？")).toBe(true);
    expect(replyAsksUser("Which option should I use: A or B?")).toBe(true);

    // Real lease approval signals pause
    for (const leaseText of [
      "LEASE_PENDING_APPROVAL: approve push at https://example.test/lease/123",
      "LEASE_PENDING_APPROVAL",
      "Team Collab 已拦截 Gitea 凭证/写操作：成员 jerry 对 org/repo 的短期租约正在等待审批（LEASE_PENDING_APPROVAL；待审批窗口剩余 9m）。",
      "Blocked on auth (LEASE_PENDING_APPROVAL)",
    ]) {
      expect(hasPendingLeaseApprovalSignal(leaseText)).toBe(true);
      expect(
        classifyDispatchHumanIntervention({
          outcomeKind: "completed",
          stopKind: "completed",
          asksUser: false,
          asksUserSource: "heuristic",
          text: leaseText,
        }),
      ).toEqual({ shouldPause: true, reason: "lease_pending_approval" });
    }

    // Standalone non-fenced ESCALATE_TO_USER verdict pauses
    for (const escalateText of [
      "发现高危数据迁移风险，需人类拍板。\n\nVERDICT: ESCALATE_TO_USER",
      "需要你拍板。\n裁决：ESCALATE_TO_USER",
    ]) {
      expect(
        classifyDispatchHumanIntervention({
          outcomeKind: "completed",
          stopKind: "completed",
          asksUser: false,
          asksUserSource: "heuristic",
          text: escalateText,
        }),
      ).toEqual({ shouldPause: true, reason: "escalate_verdict" });
    }

    // Host attentionReason (including "permission") & pendingPermissions always pause on completed turns
    for (const reason of ["asks_user", "question", "input", "permission"]) {
      expect(
        classifyDispatchHumanIntervention({
          outcomeKind: "completed",
          stopKind: "completed",
          asksUser: false,
          asksUserSource: "heuristic",
          attentionReason: reason,
          text: "Done.",
        }),
      ).toEqual({ shouldPause: true, reason: "attention_asks_user" });
    }
    expect(
      extractAgentPauseSignals({
        attention: { reason: "  Permission " },
        pendingPermissions: 2.9,
      }),
    ).toEqual({ attentionReason: "permission", pendingPermissions: 2 });
    expect(
      extractAgentPauseSignals({
        attentionReason: "asks_user",
        pendingPermissions: -5,
      }),
    ).toEqual({ attentionReason: "asks_user", pendingPermissions: 0 });
    expect(
      classifyDispatchHumanIntervention({
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        asksUserSource: "heuristic",
        pendingPermissions: 1,
        text: "Done.",
      }),
    ).toEqual({ shouldPause: true, reason: "pending_permissions" });

    // CommonMark fenced code block matching (inline ```...``` & nested longer fence)
    expect(
      hasPendingLeaseApprovalSignal(
        "已处理 ```LEASE_PENDING_APPROVAL``` 行内示例。\nLEASE_PENDING_APPROVAL: real pending",
      ),
    ).toBe(true);
    expect(
      hasPendingLeaseApprovalSignal(
        "````md\n```ts\nconst x = 1;\n```\nLEASE_PENDING_APPROVAL: still fenced\n````\nLEASE_PENDING_APPROVAL: real after close",
      ),
    ).toBe(true);
    expect(stripFencedCodeBlocks("````md\n```\ninside\n````\noutside")).toBe("outside");
    expect(hasPendingLeaseApprovalSignal("````md\n```\ninside\n````\n")).toBe(false);
    expect(
      hasPendingLeaseApprovalSignal(
        "````md\n```\nLEASE_PENDING_APPROVAL: still inside 4-backtick fence\n````",
      ),
    ).toBe(false);

    // Explicit caller signal (default asksUserSource) preserves legacy contract
    expect(
      classifyDispatchHumanIntervention({
        outcomeKind: "completed",
        stopKind: "asks_user",
        asksUser: true,
        text: "Confirm migration?",
      }),
    ).toEqual({ shouldPause: true, reason: "explicit_asks_user" });

    // Non-completed outcomes with heuristic source do not pause on text markers
    expect(
      classifyDispatchHumanIntervention({
        outcomeKind: "canceled",
        stopKind: "canceled",
        asksUser: false,
        asksUserSource: "heuristic",
        text: "LEASE_PENDING_APPROVAL: aborted\nVERDICT: ESCALATE_TO_USER",
      }),
    ).toEqual({ shouldPause: false, reason: null });

    expect(
      parsePausedDispatchIdFromNote(
        "Dispatched agent ag_worker (dispatch dsp_abc123) needs user input or approval.\nPlease confirm.",
      ),
    ).toBe("dsp_abc123");
    expect(parsePausedDispatchIdFromNote("Confirm env?")).toBeNull();
  });

  it("delivers completion result instead of pausing on heuristic tail questions or fenced ESCALATE_TO_USER, while pausing on real signals", async () => {
    const pausedCalls: string[] = [];
    runtime.setDispatchWakeupHooks({
      onPaused: (d) => {
        pausedCalls.push(d.dispatchId);
      },
    });
    const paseo = makeMockPaseo({ sentMessages });

    const dspNormal = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_worker_normal",
      workspaceId: "ws_test",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "Fix bug and report",
    });
    await runtime.handleDispatchedAgentTurnAfter({
      agentId: "ag_worker_normal",
      dispatchId: dspNormal.dispatchId,
      outcomeKind: "completed",
      stopKind: "asks_user",
      asksUser: true,
      asksUserSource: "heuristic",
      resultSummary: "已完成修复并通过全部单测。\n\n请确认是否继续提交 PR？",
      paseo,
    });
    expect(memoryStore.getBotDispatch(dspNormal.dispatchId)?.status).toBe("completed");
    expect(runtime.settlementGuard.isDispatchPaused(dspNormal.dispatchId)).toBe(false);
    expect(pausedCalls).toEqual([]);
    expect(
      sentMessages.filter(
        (m) =>
          m.agentId === sourceAgentId &&
          m.text.includes("[Dispatched Agent Result]") &&
          m.text.includes(dspNormal.dispatchId),
      ),
    ).toHaveLength(1);

    const dspFenced = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_worker_fenced",
      workspaceId: "ws_test",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "Explain verdict format",
    });
    await runtime.handleDispatchedAgentTurnAfter({
      agentId: "ag_worker_fenced",
      dispatchId: dspFenced.dispatchId,
      outcomeKind: "completed",
      stopKind: "asks_user",
      asksUser: true,
      asksUserSource: "heuristic",
      resultSummary: "已更新文档示例。\n```md\nVERDICT: ESCALATE_TO_USER\n```\n是否继续？",
      paseo,
    });
    expect(memoryStore.getBotDispatch(dspFenced.dispatchId)?.status).toBe("completed");
    expect(pausedCalls).toEqual([]);

    const dspEscalate = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_worker_escalate",
      workspaceId: "ws_test",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "Review destructive migration",
    });
    await runtime.handleDispatchedAgentTurnAfter({
      agentId: "ag_worker_escalate",
      dispatchId: dspEscalate.dispatchId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      asksUserSource: "heuristic",
      resultSummary: "涉及删表风险，需要人工审批。\n\nVERDICT: ESCALATE_TO_USER",
      paseo,
    });
    expect(memoryStore.getBotDispatch(dspEscalate.dispatchId)?.status).toBe("running");
    expect(runtime.settlementGuard.isDispatchPaused(dspEscalate.dispatchId)).toBe(true);
    expect(pausedCalls).toEqual([dspEscalate.dispatchId]);

    const dspAttn = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_worker_attn",
      workspaceId: "ws_test",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "Wait on host attentionReason",
    });
    await runtime.handleDispatchedAgentTurnAfter({
      agentId: "ag_worker_attn",
      dispatchId: dspAttn.dispatchId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      asksUserSource: "heuristic",
      attentionReason: "asks_user",
      resultSummary: "Waiting for host confirmation.",
      paseo,
    });
    expect(memoryStore.getBotDispatch(dspAttn.dispatchId)?.status).toBe("running");
    expect(pausedCalls).toEqual([dspEscalate.dispatchId, dspAttn.dispatchId]);

    const dspPerm = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_worker_perm",
      workspaceId: "ws_test",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "Wait on pendingPermissions",
    });
    await runtime.handleDispatchedAgentTurnAfter({
      agentId: "ag_worker_perm",
      dispatchId: dspPerm.dispatchId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      asksUserSource: "heuristic",
      pendingPermissions: 1,
      resultSummary: "Permission requested.",
      paseo,
    });
    expect(memoryStore.getBotDispatch(dspPerm.dispatchId)?.status).toBe("running");
    expect(pausedCalls).toEqual([dspEscalate.dispatchId, dspAttn.dispatchId, dspPerm.dispatchId]);
  });

  it("settles archived dispatch timeline as completed when assistant reply only ends with a heuristic confirmation question", async () => {
    const dsp = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_archive_question",
      workspaceId: "ws_test",
      action: "create",
      turnId: "turn_archive_q",
      notifyOnComplete: true,
      promptPreview: "Run checks and summarize",
    });
    const paseo = makeMockPaseo({
      sentMessages,
      agents: {
        ag_archive_question: {
          archivedAt: "2026-12-20T03:00:00.000Z",
          status: "idle",
          workspaceId: "ws_test",
          timeline: {
            entries: [
              {
                turnId: "turn_archive_q",
                type: "assistant_message",
                text: "已跑完所有测试，全部通过。\n\n请确认是否需要继续推送？",
              },
            ],
            pageInfo: { hasMore: false },
          },
        },
      },
    });

    await runtime.handleDispatchedAgentClosedOrArchived(
      "ag_archive_question",
      paseo,
      Date.parse("2026-12-20T03:00:05.000Z"),
      { reason: "archive" },
    );

    expect(memoryStore.getBotDispatch(dsp.dispatchId)?.status).toBe("completed");
    expect(runtime.settlementGuard.isDispatchPaused(dsp.dispatchId)).toBe(false);
    expect(
      sentMessages.filter(
        (m) => m.agentId === sourceAgentId && m.text.includes("[Dispatched Agent Result]"),
      ),
    ).toHaveLength(1);
  });

  it("ignores residual attentionReason/pendingPermissions when archiving a completed dispatch (no permanent deadlock)", async () => {
    const pausedCalls: string[] = [];
    runtime.setDispatchWakeupHooks({
      onPaused: (d) => {
        pausedCalls.push(d.dispatchId);
      },
    });
    const dsp = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_archive_residual",
      workspaceId: "ws_test",
      action: "create",
      turnId: "turn_archive_res",
      notifyOnComplete: true,
      promptPreview: "Archive with stale attention flags",
    });
    const paseo = {
      agents: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: () => ({
          current: () => ({
            id: "ag_archive_residual",
            archivedAt: "2026-12-20T03:00:00.000Z",
            status: "idle",
            attentionReason: "asks_user",
            pendingPermissions: [{ id: "perm_stale" }],
            workspaceId: "ws_test",
          }),
          refresh: async () => ({
            agent: {
              id: "ag_archive_residual",
              archivedAt: "2026-12-20T03:00:00.000Z",
              status: "idle",
              attentionReason: "asks_user",
              pendingPermissions: [{ id: "perm_stale" }],
              workspaceId: "ws_test",
            },
          }),
          send: async (text: string) => {
            sentMessages.push({ agentId: sourceAgentId, text });
            return { turnId: "turn_cb" };
          },
          timeline: {
            refetch: async () => ({
              entries: [
                {
                  turnId: "turn_archive_res",
                  type: "assistant_message",
                  text: "已完成全部任务。",
                },
              ],
              pageInfo: { hasMore: false },
            }),
          },
        }),
      },
    } as unknown as PaseoApi;

    await runtime.handleDispatchedAgentClosedOrArchived(
      "ag_archive_residual",
      paseo,
      Date.parse("2026-12-20T03:00:05.000Z"),
      { reason: "archive" },
    );

    expect(pausedCalls).toEqual([]);
    expect(memoryStore.getBotDispatch(dsp.dispatchId)?.status).toBe("completed");
    expect(runtime.settlementGuard.isDispatchPaused(dsp.dispatchId)).toBe(false);
    expect(sentMessages.filter((m) => m.text.includes("[Dispatched Agent Result]"))).toHaveLength(
      1,
    );
  });

  it("does not silently close an orphan dispatch when sweep_closed probe reports pendingPermissions > 0", async () => {
    const createdAt = "2026-12-20T02:00:00.000Z";
    const pastGraceMs = Date.parse(createdAt) + SWEEP_CLOSED_GRACE_MS + 60_000;
    const dsp = memoryStore.createBotDispatch({
      sourceBotId: botId,
      sourceThreadId,
      targetAgentId: "ag_orphan_perm",
      workspaceId: "ws_test",
      action: "create",
      notifyOnComplete: false,
      promptPreview: "Orphan waiting on permission",
      createdAt,
    });
    const paseo = {
      agents: {
        list: async () => ({
          entries: [
            { id: sourceAgentId, status: "idle", archivedAt: null, lastActivityAt: createdAt },
            { id: "ag_orphan_perm", status: "closed", archivedAt: null, lastActivityAt: createdAt },
          ],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
        ref: () => ({
          current: () => ({
            id: "ag_orphan_perm",
            archivedAt: null,
            status: "closed",
            attentionReason: null,
            pendingPermissions: [{ id: "perm_open" }],
            lastActivityAt: createdAt,
          }),
          refresh: async () => ({
            agent: {
              id: "ag_orphan_perm",
              archivedAt: null,
              status: "closed",
              attentionReason: null,
              pendingPermissions: [{ id: "perm_open" }],
              lastActivityAt: createdAt,
            },
          }),
        }),
      },
    } as unknown as PaseoApi;

    const sweepRes = await runtime.sweepOrphanRunningDispatches(paseo, pastGraceMs);
    expect(sweepRes.recovered).toBe(0);
    expect(memoryStore.getBotDispatch(dsp.dispatchId)?.status).toBe("running");
    expect(runtime.settlementGuard.isDispatchPaused(dsp.dispatchId)).toBe(true);
  });

  it("fails silent/unfinished/quota stops with reason tags while keeping asksUser pause, completed, and canceled priority", async () => {
    const sentMessages: Array<{ agentId: string; text: string }> = [];
    const paseo = makeMockPaseo({ sentMessages });

    const cases: Array<{
      key: string;
      outcomeKind: string;
      stopKind: string;
      asksUser?: boolean;
      resultSummary?: string | null;
      expectedStatus: "failed" | "completed" | "aborted" | "running";
      expectedTag?: string;
      expectPaused?: boolean;
      expectedExactSummary?: string;
    }> = [
      {
        key: "silent_empty",
        outcomeKind: "completed",
        stopKind: "silent",
        resultSummary: null,
        expectedStatus: "failed",
        expectedTag: "[silent_stop]",
      },
      {
        key: "silent_with_text",
        outcomeKind: "completed",
        stopKind: "silent",
        resultSummary: "exited early",
        expectedStatus: "failed",
        expectedTag: "[silent_stop]",
        expectedExactSummary: "[silent_stop] exited early",
      },
      {
        key: "silent_pretagged",
        outcomeKind: "completed",
        stopKind: "silent",
        resultSummary: "[silent_stop] already tagged",
        expectedStatus: "failed",
        expectedTag: "[silent_stop]",
        expectedExactSummary: "[silent_stop] already tagged",
      },
      {
        key: "unfinished_empty",
        outcomeKind: "completed",
        stopKind: "unfinished",
        resultSummary: "",
        expectedStatus: "failed",
        expectedTag: "[unfinished_stop]",
      },
      {
        key: "quota_with_text",
        outcomeKind: "completed",
        stopKind: "quota",
        resultSummary: "Rate limit reached",
        expectedStatus: "failed",
        expectedTag: "[quota_stop]",
        expectedExactSummary: "[quota_stop] Rate limit reached",
      },
      {
        key: "asks_user_still_pauses",
        outcomeKind: "completed",
        stopKind: "asks_user",
        asksUser: true,
        asksUserSource: "explicit",
        resultSummary: "Need clarification before editing.",
        expectedStatus: "running",
        expectPaused: true,
      } as never,
      {
        key: "normal_completed",
        outcomeKind: "completed",
        stopKind: "completed",
        resultSummary: "All checks passed.",
        expectedStatus: "completed",
        expectedExactSummary: "All checks passed.",
      },
      {
        key: "canceled_outcome_wins",
        outcomeKind: "canceled",
        stopKind: "silent",
        resultSummary: "cancelled by caller",
        expectedStatus: "aborted",
        expectedExactSummary: "cancelled by caller",
      },
      {
        key: "canceled_stopkind_wins",
        outcomeKind: "completed",
        stopKind: "canceled",
        resultSummary: "cancelled via stopKind",
        expectedStatus: "aborted",
        expectedExactSummary: "cancelled via stopKind",
      },
    ];

    for (const c of cases) {
      const dsp = memoryStore.createBotDispatch({
        sourceBotId: botId,
        sourceThreadId,
        targetAgentId: `ag_stop_${c.key}`,
        workspaceId: "ws_test",
        action: "create",
        notifyOnComplete: true,
        promptPreview: `Test ${c.key}`,
      });
      await runtime.handleDispatchedAgentTurnAfter({
        agentId: `ag_stop_${c.key}`,
        dispatchId: dsp.dispatchId,
        outcomeKind: c.outcomeKind,
        stopKind: c.stopKind,
        asksUser: c.asksUser ?? false,
        asksUserSource: (c as { asksUserSource?: "heuristic" | "explicit" }).asksUserSource,
        resultSummary: c.resultSummary ?? null,
        paseo,
      });
      const updated = memoryStore.getBotDispatch(dsp.dispatchId);
      expect(updated?.status, c.key).toBe(c.expectedStatus);
      if (c.expectPaused) {
        expect(runtime.settlementGuard.isDispatchPaused(dsp.dispatchId), c.key).toBe(true);
        continue;
      }
      if (c.expectedExactSummary !== undefined) {
        expect(updated?.resultSummary, c.key).toBe(c.expectedExactSummary);
      }
      const cb = sentMessages.find((m) => m.text.includes(dsp.dispatchId));
      expect(cb, c.key).toBeTruthy();
      expect(cb!.text, c.key).toContain(`Status: ${c.expectedStatus}`);
      if (c.expectedTag) {
        expect(updated?.resultSummary, c.key).toContain(c.expectedTag);
        expect(cb!.text, c.key).toContain(`Summary:\n${c.expectedTag}`);
      }
    }
  });
});
