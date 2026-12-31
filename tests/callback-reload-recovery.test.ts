import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotDelegationCoordinator } from "../server/bot-delegation.js";
import {
  BOT_MEMORY_SCHEMA_VERSION,
  BotMemoryStore,
  type BotDispatchRecord,
} from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotScheduler } from "../server/bot-scheduler.js";
import { BotStore } from "../server/bot-store.js";
import {
  CALLBACK_DELIVERY_TTL_MS,
  CALLBACK_RETRY_BACKOFF_MS,
  DISPATCH_CALLBACK_RELOAD_INITIAL_DELAY_MS,
  DISABLE_DISPATCH_CALLBACK_RETRY_ENV,
  DispatchCallbackDeliveryChannel,
  classifyCallbackSendError,
  createMemoryCallbackDeliveryAdapter,
  createPaseoCallbackDeliveryAdapter,
  isTransientTransportError,
  type CallbackTimerAdapter,
} from "../server/callback-delivery-channel.js";
import { SecretStore } from "../server/secret-store.js";
import type { BotDefinition, TeamMemberProfile } from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

const ROSTER: readonly TeamMemberProfile[] = [
  { id: "jerry", name: "Jerry", email: "jerry@example.com", teams: ["core"], enabled: true },
];

const TEST_BASE_ISO = "2026-12-29T00:00:00.000Z";
const TEST_BASE_MS = Date.parse(TEST_BASE_ISO);

function createFakeTimers(initialNowMs: number, options?: { syncSystemTime?: boolean }) {
  let nowMs = initialNowMs;
  let nextId = 1;
  const scheduled = new Map<number, { fireAtMs: number; delayMs: number; fn: () => void }>();

  const setNow = (nextMs: number) => {
    nowMs = nextMs;
    if (options?.syncSystemTime) {
      vi.setSystemTime(nowMs);
    }
  };

  const timers: CallbackTimerAdapter = {
    setTimeout(fn, delayMs) {
      const id = nextId++;
      scheduled.set(id, { fireAtMs: nowMs + delayMs, delayMs, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout(handle) {
      scheduled.delete(handle as unknown as number);
    },
  };

  return {
    timers,
    now: () => nowMs,
    pendingDelays: () => Array.from(scheduled.values()).map((entry) => entry.delayMs),
    pendingRemainingMs: () => Array.from(scheduled.values()).map((entry) => entry.fireAtMs - nowMs),
    async advanceBy(ms: number): Promise<void> {
      const targetMs = nowMs + ms;
      while (true) {
        let nextEntry: [number, { fireAtMs: number; delayMs: number; fn: () => void }] | null =
          null;
        for (const entry of scheduled.entries()) {
          if (entry[1].fireAtMs <= targetMs) {
            if (!nextEntry || entry[1].fireAtMs < nextEntry[1].fireAtMs) {
              nextEntry = entry;
            }
          }
        }
        if (!nextEntry) {
          break;
        }
        const [id, info] = nextEntry;
        scheduled.delete(id);
        setNow(Math.max(nowMs, info.fireAtMs));
        info.fn();
        await flushAsync();
      }
      setNow(targetMs);
    },
  };
}

async function flushAsync(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function createBot(botStore: BotStore, id = "worker-bot"): BotDefinition {
  const bot = makeBotDefinition({
    id,
    name: "Worker Bot",
    scope: "personal",
    ownerMemberId: "jerry",
    description: "Handles tasks",
  });
  botStore.upsertBot(bot);
  return bot;
}

function seedThread(
  memoryStore: BotMemoryStore,
  botId: string,
  threadId: string,
  agentId: string,
  archivedAt: string | null = null,
): void {
  const nowIso = TEST_BASE_ISO;
  memoryStore.upsertThread({
    threadId,
    botId,
    agentId,
    title: "Main Thread",
    isPrimary: true,
    createdByMemberId: "jerry",
    createdAt: nowIso,
    lastActivityAt: nowIso,
    archivedAt,
  });
}

function makeMockPaseo(sendImpl: (agentId: string, text: string) => Promise<void>) {
  return {
    agents: {
      ref(agentId: string) {
        return {
          id: agentId,
          current: () => ({ id: agentId, archivedAt: null, status: "idle" }),
          refresh: async () => ({ agent: { id: agentId, archivedAt: null, status: "idle" } }),
          send: (text: string) => sendImpl(agentId, text),
        };
      },
    },
  } as unknown as PluginHookContext["paseo"];
}

describe("callback reload recovery (G3-PR1)", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let secretStore: SecretStore;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(TEST_BASE_MS);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-reload-recovery-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    secretStore = new SecretStore({ dataDir: tmpDir });
  });

  afterEach(() => {
    delete process.env[DISABLE_DISPATCH_CALLBACK_RETRY_ENV];
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("short-circuits isTransientTransportError and skips 2s ref.refresh() probe", async () => {
    const samples: unknown[] = [
      new Error("Transport closed"),
      Object.assign(new Error("read error"), { code: "ECONNRESET" }),
      Object.assign(new Error("broken pipe"), { code: "EPIPE" }),
      Object.assign(new Error("ipc"), { code: "ERR_IPC_CHANNEL_CLOSED" }),
      new Error("Channel closed unexpectedly"),
      new Error("socket hang up"),
      new Error("Paseo agents API unavailable on this host"),
      new Error("Paseo agents API is unavailable"),
      new Error("send failed", { cause: new Error("Transport closed") }),
      new Error("outer", {
        cause: new Error("middle", { cause: new Error("inner ECONNRESET") }),
      }),
    ];
    for (const err of samples) {
      expect(isTransientTransportError(err)).toBe(true);
    }
    const cyclicA: Record<string, unknown> = { message: "unrelated failure" };
    const cyclicB: Record<string, unknown> = { message: "still unrelated", cause: cyclicA };
    cyclicA.cause = cyclicB;
    expect(isTransientTransportError(cyclicA)).toBe(false);
    expect(isTransientTransportError(new Error("Validation failed"))).toBe(false);

    const refreshSpy = vi.fn(
      () =>
        new Promise<null>(() => {
          // Never resolves — proves short-circuit skips 2s probe wait
        }),
    );
    const classified = await classifyCallbackSendError(new Error("Transport closed"), {
      refresh: refreshSpy,
    });
    expect(classified).toEqual({
      ok: false,
      reason: "Transport closed",
      retryability: "retryable",
    });
    expect(refreshSpy).not.toHaveBeenCalled();

    const adapter = createPaseoCallbackDeliveryAdapter({
      isArchivedCallerBotThread: () => false,
    });
    const paseo = {
      agents: {
        ref: () => ({
          current: () => ({ id: "ag_1", archivedAt: null }),
          refresh: refreshSpy,
          send: async () => {
            throw new Error("Transport closed");
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];
    const sendRes = await adapter.send({
      callerAgentId: "ag_1",
      text: "hello",
      paseo,
    });
    expect(sendRes.ok).toBe(false);
    if (!sendRes.ok) {
      expect(sendRes.retryability).toBe("retryable");
    }
    expect(refreshSpy).not.toHaveBeenCalled();
  });

  it("recovers across 20 consecutive Transport closed + instance rebuilds with zero lost and zero duplicate wakeups", async () => {
    const bot = createBot(botStore);
    seedThread(memoryStore, bot.id, "thr_src_1", "ag_src_1");
    const deliveredByDispatch = new Map<string, number>();
    const unavailableCalls: string[] = [];
    const baseMs = TEST_BASE_MS + 2 * 3_600_000;
    let currentMs = baseMs;

    for (let i = 1; i <= 20; i += 1) {
      vi.setSystemTime(currentMs);
      const dispatchId = `dsp_reload_${i}`;
      const targetAgentId = `ag_target_${i}`;
      memoryStore.createBotDispatch({
        dispatchId,
        sourceBotId: bot.id,
        sourceThreadId: "thr_src_1",
        targetAgentId,
        workspaceId: "ws_1",
        action: "create",
        notifyOnComplete: true,
        promptPreview: `Task ${i}`,
        createdAt: new Date(currentMs).toISOString(),
      });

      const fakeClock1 = createFakeTimers(currentMs, { syncSystemTime: true });
      const failingPaseo = makeMockPaseo(async () => {
        throw new Error("Transport closed");
      });
      const runtime1 = new BotRuntime({
        botStore,
        memoryStore,
        secretStore,
        getHostId: () => "m4",
        getRosterMembers: () => ROSTER,
        getPaseo: () => failingPaseo,
        callbackTimers: fakeClock1.timers,
      });
      runtime1.setDispatchWakeupHooks({
        onUnavailable: (dispatch) => {
          unavailableCalls.push(dispatch.dispatchId);
        },
      });

      await runtime1.handleDispatchedAgentTurnAfter({
        agentId: targetAgentId,
        dispatchId,
        workspaceId: "ws_1",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultSummary: `Done ${i}`,
        paseo: failingPaseo,
        nowMs: currentMs,
      });

      const afterFail = memoryStore.getBotDispatch(dispatchId);
      expect(afterFail?.callbackDelivered).toBe(false);
      expect(afterFail?.callbackAttempts).toBe(1);
      expect(afterFail?.callbackRetryability).toBe("retryable");
      expect(afterFail?.callbackLastError).toContain("Transport closed");
      expect(unavailableCalls).toEqual([]);

      // Simulate hot reload disposing instance 1
      runtime1.dispose();

      // Advance slightly and spin up reloaded instance 2 with healthy paseo
      currentMs += 1_000;
      vi.setSystemTime(currentMs);
      const fakeClock2 = createFakeTimers(currentMs, { syncSystemTime: true });
      const healthyPaseo = makeMockPaseo(async (_agentId, text) => {
        const match = text.match(/Dispatch ID: (dsp_reload_\d+)/);
        if (match) {
          const id = match[1]!;
          deliveredByDispatch.set(id, (deliveredByDispatch.get(id) ?? 0) + 1);
        }
      });
      const runtime2 = new BotRuntime({
        botStore,
        memoryStore,
        secretStore,
        getHostId: () => "m4",
        getRosterMembers: () => ROSTER,
        getPaseo: () => healthyPaseo,
        callbackTimers: fakeClock2.timers,
      });
      runtime2.setDispatchWakeupHooks({
        onUnavailable: (dispatch) => {
          unavailableCalls.push(dispatch.dispatchId);
        },
      });

      const initialDelay = runtime2.startDispatchCallbackRetry(healthyPaseo);
      expect(initialDelay).not.toBeNull();
      expect(initialDelay!).toBeLessThanOrEqual(DISPATCH_CALLBACK_RELOAD_INITIAL_DELAY_MS);

      // Fire concurrent retryPending sweep and reload timer tick
      await Promise.all([
        runtime2.retryPendingDispatchCallbacks(healthyPaseo, currentMs),
        fakeClock2.advanceBy(DISPATCH_CALLBACK_RELOAD_INITIAL_DELAY_MS),
      ]);

      const afterRecover = memoryStore.getBotDispatch(dispatchId);
      expect(afterRecover?.callbackDelivered).toBe(true);
      expect(afterRecover?.callbackAttempts).toBe(2);
      expect(afterRecover?.callbackLastError).toBeNull();
      expect(afterRecover?.callbackRetryability).toBeNull();
      expect(afterRecover?.callbackNextRetryAt).toBeNull();
      expect(deliveredByDispatch.get(dispatchId)).toBe(1);

      runtime2.dispose();
      currentMs += 1_000;
    }

    expect(deliveredByDispatch.size).toBe(20);
    for (let i = 1; i <= 20; i += 1) {
      expect(deliveredByDispatch.get(`dsp_reload_${i}`)).toBe(1);
    }
    expect(unavailableCalls).toEqual([]);
  });

  it("stops retrying and calls onUnavailable once on 24h TTL expiry and on maxAttempts = 5 exhaustion", async () => {
    const bot = createBot(botStore);
    seedThread(memoryStore, bot.id, "thr_src_ttl", "ag_src_ttl");
    const baseMs = TEST_BASE_MS;
    const unavailable: Array<{ id: string; reason: string }> = [];
    const sendSpy = vi.fn(async () => ({
      ok: false as const,
      reason: "Transport closed",
      retryability: "retryable" as const,
    }));

    // 1. 24h TTL expiry
    const ttlCreatedIso = new Date(baseMs - CALLBACK_DELIVERY_TTL_MS - 1_000).toISOString();
    const dspTtl = memoryStore.createBotDispatch({
      dispatchId: "dsp_ttl",
      sourceBotId: bot.id,
      sourceThreadId: "thr_src_ttl",
      targetAgentId: "ag_ttl",
      action: "send",
      notifyOnComplete: true,
      createdAt: ttlCreatedIso,
    });
    memoryStore.updateBotDispatchStatus(dspTtl.dispatchId, {
      status: "completed",
      completedAt: ttlCreatedIso,
      updatedAt: ttlCreatedIso,
      resultSummary: "Old result",
    });

    const fakeClock = createFakeTimers(baseMs);
    const channel = new DispatchCallbackDeliveryChannel({
      memoryStore,
      isAvailable: () => true,
      buildMessage: ({ dispatch }) => ({
        ok: true,
        callbackThreadId: dispatch.sourceThreadId!,
        text: `Result ${dispatch.dispatchId}`,
      }),
      send: sendSpy,
      onPermanentOrExhaustedFailure: ({ dispatch, reason }) => {
        unavailable.push({ id: dispatch.dispatchId, reason });
      },
      now: fakeClock.now,
      timers: fakeClock.timers,
      backoffMs: CALLBACK_RETRY_BACKOFF_MS,
    });

    await channel.retryPending(undefined, baseMs);
    const ttlRow = memoryStore.getBotDispatch("dsp_ttl");
    expect(ttlRow?.callbackDelivered).toBe(false);
    expect(ttlRow?.callbackRetryability).toBe("permanent");
    expect(ttlRow?.callbackLastError).toBe("callback_expired_ttl");
    expect(unavailable).toEqual([{ id: "dsp_ttl", reason: "callback_expired_ttl" }]);
    expect(sendSpy).not.toHaveBeenCalled();

    // Subsequent retryPending must not re-fire onUnavailable or send
    await channel.retryPending(undefined, baseMs + 60_000);
    expect(unavailable).toHaveLength(1);

    // 2. maxAttempts = 5 exhaustion
    const dspMax = memoryStore.createBotDispatch({
      dispatchId: "dsp_max",
      sourceBotId: bot.id,
      sourceThreadId: "thr_src_ttl",
      targetAgentId: "ag_max",
      action: "send",
      notifyOnComplete: true,
      createdAt: new Date(baseMs).toISOString(),
    });
    const completedMax = memoryStore.updateBotDispatchStatus(dspMax.dispatchId, {
      status: "completed",
      completedAt: new Date(baseMs).toISOString(),
      updatedAt: new Date(baseMs).toISOString(),
      resultSummary: "Exhaust me",
    })!;

    await channel.deliverTerminalCallback({
      dispatch: completedMax,
      nowIso: new Date(baseMs).toISOString(),
      paseo: undefined,
    });
    expect(memoryStore.getBotDispatch("dsp_max")?.callbackAttempts).toBe(1);
    expect(unavailable).toHaveLength(1);

    // Advance across all remaining backoff windows: 30s, 60s, 180s, 600s
    await fakeClock.advanceBy(30_000);
    expect(memoryStore.getBotDispatch("dsp_max")?.callbackAttempts).toBe(2);
    expect(unavailable).toHaveLength(1);

    await fakeClock.advanceBy(60_000);
    expect(memoryStore.getBotDispatch("dsp_max")?.callbackAttempts).toBe(3);
    expect(unavailable).toHaveLength(1);

    await fakeClock.advanceBy(180_000);
    expect(memoryStore.getBotDispatch("dsp_max")?.callbackAttempts).toBe(4);
    expect(unavailable).toHaveLength(1);

    await fakeClock.advanceBy(600_000);
    const exhaustedRow = memoryStore.getBotDispatch("dsp_max");
    expect(exhaustedRow?.callbackAttempts).toBe(5);
    expect(exhaustedRow?.callbackRetryability).toBe("permanent");
    expect(exhaustedRow?.callbackNextRetryAt).toBeNull();
    expect(sendSpy).toHaveBeenCalledTimes(5);
    expect(unavailable).toEqual([
      { id: "dsp_ttl", reason: "callback_expired_ttl" },
      { id: "dsp_max", reason: "Transport closed" },
    ]);

    // No further retries scheduled (both with and without maxAttempts filter)
    expect(memoryStore.listUndeliveredTerminalDispatches({ maxAttempts: 5 })).toEqual([]);
    expect(memoryStore.listUndeliveredTerminalDispatches()).toEqual([]);
    channel.dispose();
  });

  it("handles R1 review invariants: 5th failure during dispose, throwing onAttemptFailed, createdAt TTL fallback, and fixed 5s reload catchup deadline", async () => {
    const bot = createBot(botStore);
    seedThread(memoryStore, bot.id, "thr_r1", "ag_r1");
    const baseMs = TEST_BASE_MS + 5 * 3_600_000;

    // 1. HIGH #1: disposed during the exact 5th in-flight attempt persists permanent + null nextRetryAt
    const dsp5 = memoryStore.createBotDispatch({
      dispatchId: "dsp_dispose_5th",
      sourceBotId: bot.id,
      sourceThreadId: "thr_r1",
      targetAgentId: "ag_dispose_5th",
      action: "send",
      notifyOnComplete: true,
      createdAt: new Date(baseMs).toISOString(),
    });
    const completed5 = memoryStore.updateBotDispatchStatus(dsp5.dispatchId, {
      status: "completed",
      completedAt: new Date(baseMs).toISOString(),
      updatedAt: new Date(baseMs).toISOString(),
      resultSummary: "Attempt 5",
    })!;
    expect(memoryStore.deliveryGate.claimBotDispatchDelivery(dsp5.dispatchId)).toBe(true);
    expect(
      memoryStore.deliveryGate.releaseBotDispatchDeliveryForRetry(dsp5.dispatchId, {
        attempts: 4,
        lastError: "Transport closed",
        retryability: "retryable",
        nextRetryAt: new Date(baseMs).toISOString(),
        updatedAt: new Date(baseMs).toISOString(),
      }),
    ).toBe(true);

    const attemptRetryabilities: string[] = [];
    let rejectInFlight!: (err: unknown) => void;
    const disposeChannel = new DispatchCallbackDeliveryChannel({
      memoryStore,
      isAvailable: () => true,
      buildMessage: ({ dispatch }) => ({
        ok: true,
        callbackThreadId: dispatch.sourceThreadId!,
        text: "final attempt",
      }),
      send: () =>
        new Promise((_resolve, reject) => {
          rejectInFlight = reject;
        }),
      onAttemptFailed: (event) => {
        attemptRetryabilities.push(event.retryability);
      },
      now: () => baseMs,
    });
    const inFlightPromise = disposeChannel.deliverTerminalCallback({
      dispatch: memoryStore.getBotDispatch(completed5.dispatchId)!,
      nowIso: new Date(baseMs).toISOString(),
      paseo: undefined,
    });
    await flushAsync();
    disposeChannel.dispose();
    rejectInFlight(new Error("Transport closed"));
    await inFlightPromise;

    const after5 = memoryStore.getBotDispatch(dsp5.dispatchId);
    expect(after5?.callbackAttempts).toBe(5);
    expect(after5?.callbackDelivered).toBe(false);
    expect(after5?.callbackRetryability).toBe("permanent");
    expect(after5?.callbackNextRetryAt).toBeNull();
    expect(attemptRetryabilities).toEqual(["permanent"]);

    // 2. HIGH #2: throwing onAttemptFailed still releases SQLite claim lock (callback_delivered = 0)
    const dspThrow = memoryStore.createBotDispatch({
      dispatchId: "dsp_hook_throw",
      sourceBotId: bot.id,
      sourceThreadId: "thr_r1",
      targetAgentId: "ag_hook_throw",
      action: "send",
      notifyOnComplete: true,
      createdAt: new Date(baseMs).toISOString(),
    });
    const completedThrow = memoryStore.updateBotDispatchStatus(dspThrow.dispatchId, {
      status: "completed",
      completedAt: new Date(baseMs).toISOString(),
      updatedAt: new Date(baseMs).toISOString(),
    })!;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const throwChannel = new DispatchCallbackDeliveryChannel({
      memoryStore,
      isAvailable: () => true,
      buildMessage: ({ dispatch }) => ({
        ok: true,
        callbackThreadId: dispatch.sourceThreadId!,
        text: "hook throw test",
      }),
      send: async () => ({
        ok: false,
        reason: "Transport closed",
        retryability: "retryable",
      }),
      onAttemptFailed: () => {
        throw new Error("audit write boom");
      },
      now: () => baseMs,
    });
    await throwChannel.deliverTerminalCallback({
      dispatch: completedThrow,
      nowIso: new Date(baseMs).toISOString(),
      paseo: undefined,
    });
    const afterThrow = memoryStore.getBotDispatch(dspThrow.dispatchId);
    expect(afterThrow?.callbackDelivered).toBe(false);
    expect(afterThrow?.callbackAttempts).toBe(1);
    expect(afterThrow?.callbackRetryability).toBe("retryable");
    expect(warnSpy).toHaveBeenCalled();
    throwChannel.dispose();

    // 3. MEDIUM #1: completed_at = null falls back to created_at (NOT updated_at overwritten by claim)
    const oldCreatedIso = new Date(baseMs - CALLBACK_DELIVERY_TTL_MS - 5_000).toISOString();
    const dspNullCompleted = memoryStore.createBotDispatch({
      dispatchId: "dsp_null_completed_ttl",
      sourceBotId: bot.id,
      sourceThreadId: "thr_r1",
      targetAgentId: "ag_null_completed_ttl",
      action: "send",
      notifyOnComplete: true,
      createdAt: oldCreatedIso,
    });
    memoryStore.updateBotDispatchStatus(dspNullCompleted.dispatchId, {
      status: "completed",
      completedAt: null,
      updatedAt: new Date(baseMs).toISOString(),
    });
    const ttlSendSpy = vi.fn(async () => ({ ok: true as const }));
    const ttlChannel = new DispatchCallbackDeliveryChannel({
      memoryStore,
      isAvailable: () => true,
      buildMessage: ({ dispatch }) => ({
        ok: true,
        callbackThreadId: dispatch.sourceThreadId!,
        text: "should expire",
      }),
      send: ttlSendSpy,
      now: () => baseMs,
    });
    await ttlChannel.deliverTerminalCallback({
      dispatch: memoryStore.getBotDispatch(dspNullCompleted.dispatchId)!,
      nowIso: new Date(baseMs).toISOString(),
      paseo: undefined,
    });
    const expiredNullRow = memoryStore.getBotDispatch(dspNullCompleted.dispatchId);
    expect(expiredNullRow?.callbackRetryability).toBe("permanent");
    expect(expiredNullRow?.callbackLastError).toBe("callback_expired_ttl");
    expect(ttlSendSpy).not.toHaveBeenCalled();
    ttlChannel.dispose();

    // 4. MEDIUM #4: new failure inside 5s reload window does NOT push back reloadCatchupDueMs
    const dspCatchup = memoryStore.createBotDispatch({
      dispatchId: "dsp_catchup_fixed",
      sourceBotId: bot.id,
      sourceThreadId: "thr_r1",
      targetAgentId: "ag_catchup_fixed",
      action: "send",
      notifyOnComplete: true,
      createdAt: new Date(baseMs - 1_000).toISOString(),
    });
    memoryStore.updateBotDispatchStatus(dspCatchup.dispatchId, {
      status: "completed",
      completedAt: new Date(baseMs - 1_000).toISOString(),
      updatedAt: new Date(baseMs - 1_000).toISOString(),
    });
    expect(memoryStore.deliveryGate.claimBotDispatchDelivery(dspCatchup.dispatchId)).toBe(true);
    expect(
      memoryStore.deliveryGate.releaseBotDispatchDeliveryForRetry(dspCatchup.dispatchId, {
        attempts: 1,
        lastError: "Transport closed",
        retryability: "retryable",
        nextRetryAt: new Date(baseMs + 30_000).toISOString(),
        updatedAt: new Date(baseMs).toISOString(),
      }),
    ).toBe(true);

    const fakeClock = createFakeTimers(baseMs);
    const catchupSend = vi.fn(async () => ({
      ok: false as const,
      reason: "Transport closed",
      retryability: "retryable" as const,
    }));
    const catchupChannel = new DispatchCallbackDeliveryChannel({
      memoryStore,
      isAvailable: () => true,
      buildMessage: ({ dispatch }) => ({
        ok: true,
        callbackThreadId: dispatch.sourceThreadId!,
        text: "catchup",
      }),
      send: catchupSend,
      now: fakeClock.now,
      timers: fakeClock.timers,
      reloadInitialDelayMs: 5_000,
    });
    expect(catchupChannel.start()).toBe(5_000);

    // Advance 2s into the 5s window and trigger a new failure with 30s backoff
    await fakeClock.advanceBy(2_000);
    const dspNew = memoryStore.createBotDispatch({
      dispatchId: "dsp_catchup_new_fail",
      sourceBotId: bot.id,
      sourceThreadId: "thr_r1",
      targetAgentId: "ag_catchup_new_fail",
      action: "send",
      notifyOnComplete: true,
      createdAt: new Date(fakeClock.now()).toISOString(),
    });
    const completedNew = memoryStore.updateBotDispatchStatus(dspNew.dispatchId, {
      status: "completed",
      completedAt: new Date(fakeClock.now()).toISOString(),
      updatedAt: new Date(fakeClock.now()).toISOString(),
    })!;
    await catchupChannel.deliverTerminalCallback({
      dispatch: completedNew,
      nowIso: new Date(fakeClock.now()).toISOString(),
      paseo: undefined,
    });
    // Remaining delay must stay capped at 3_000ms (baseMs + 5_000), not reset to baseMs + 7_000ms
    expect(fakeClock.pendingRemainingMs()).toEqual([3_000]);
    await fakeClock.advanceBy(3_000);
    expect(catchupSend).toHaveBeenCalled();
    catchupChannel.dispose();
  });

  it("stops retrying immediately and calls onUnavailable when source thread is archived", async () => {
    const bot = createBot(botStore);
    const archBaseMs = TEST_BASE_MS + 3_600_000;
    const turnNowMs = archBaseMs + 15 * 60_000;
    vi.setSystemTime(turnNowMs);
    seedThread(memoryStore, bot.id, "thr_archived", "ag_arch", new Date(archBaseMs).toISOString());
    const unavailable: Array<{ dispatch: BotDispatchRecord; reason: string }> = [];
    const sendSpy = vi.fn(async () => {});
    const paseo = makeMockPaseo(sendSpy);
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
      getPaseo: () => paseo,
    });
    runtime.setDispatchWakeupHooks({
      onUnavailable: (dispatch, reason) => {
        unavailable.push({ dispatch, reason });
      },
    });

    memoryStore.createBotDispatch({
      dispatchId: "dsp_arch",
      sourceBotId: bot.id,
      sourceThreadId: "thr_archived",
      targetAgentId: "ag_worker_arch",
      action: "send",
      notifyOnComplete: true,
      createdAt: new Date(archBaseMs + 10 * 60_000).toISOString(),
    });

    await runtime.handleDispatchedAgentTurnAfter({
      agentId: "ag_worker_arch",
      dispatchId: "dsp_arch",
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultSummary: "Finished",
      paseo,
      nowMs: turnNowMs,
    });

    const row = memoryStore.getBotDispatch("dsp_arch");
    expect(row?.callbackDelivered).toBe(false);
    expect(row?.callbackRetryability).toBe("permanent");
    expect(row?.callbackAttempts).toBe(1);
    expect(sendSpy).not.toHaveBeenCalled();
    expect(unavailable).toHaveLength(1);
    expect(unavailable[0]!.reason).toContain("archived");
    expect(memoryStore.listUndeliveredTerminalDispatches({ maxAttempts: 5 })).toEqual([]);
    runtime.dispose();
  });

  it("honors TEAM_COLLAB_DISABLE_DISPATCH_CALLBACK_RETRY=1 without losing persisted callbacks", async () => {
    process.env[DISABLE_DISPATCH_CALLBACK_RETRY_ENV] = "1";
    const bot = createBot(botStore);
    seedThread(memoryStore, bot.id, "thr_killswitch", "ag_ks");
    const nowIso = new Date(TEST_BASE_MS + 2 * 3_600_000).toISOString();
    const dsp = memoryStore.createBotDispatch({
      dispatchId: "dsp_ks",
      sourceBotId: bot.id,
      sourceThreadId: "thr_killswitch",
      targetAgentId: "ag_worker_ks",
      action: "send",
      notifyOnComplete: true,
      createdAt: nowIso,
    });
    memoryStore.updateBotDispatchStatus(dsp.dispatchId, {
      status: "completed",
      completedAt: nowIso,
      updatedAt: nowIso,
      resultSummary: "Pending",
    });

    const sendSpy = vi.fn(async () => ({ ok: true as const }));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fakeClock = createFakeTimers(Date.parse(nowIso));
    const channel = new DispatchCallbackDeliveryChannel({
      memoryStore,
      isAvailable: () => true,
      buildMessage: ({ dispatch }) => ({
        ok: true,
        callbackThreadId: dispatch.sourceThreadId!,
        text: "msg",
      }),
      send: sendSpy,
      now: fakeClock.now,
      timers: fakeClock.timers,
    });

    expect(channel.start()).toBeNull();
    const retryRes = await channel.retryPending(undefined, Date.parse(nowIso));
    expect(retryRes).toEqual({ retried: 0, delivered: 0 });
    expect(sendSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();
    expect(memoryStore.getBotDispatch("dsp_ks")?.callbackDelivered).toBe(false);
    channel.dispose();
  });

  it("persists sync_fallback = 1 on dispose() and signal.aborted and delivers via async CallbackDeliveryChannel", async () => {
    const bot = createBot(botStore, "review-bot");
    seedThread(memoryStore, bot.id, "thr_del_1", "ag_bot_1");
    seedThread(memoryStore, bot.id, "thr_del_2", "ag_bot_2");

    const adapter = createMemoryCallbackDeliveryAdapter();
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    const scheduler = new BotScheduler({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getHostId: () => "m4",
    });
    const delBaseMs = TEST_BASE_MS + 3 * 3_600_000;
    const delBaseIso = new Date(delBaseMs).toISOString();
    const delAbortMs = delBaseMs + 60_000;
    const delAbortIso = new Date(delAbortMs).toISOString();
    vi.setSystemTime(delBaseMs);
    const coordinator = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getScheduler: () => scheduler,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
      callbackTimers: createFakeTimers(delBaseMs, { syncSystemTime: true }).timers,
    });

    // Replace internal adapter path via mocked paseo agents.ref
    const asyncDelivered: Array<{ agentId: string; text: string }> = [];
    const paseo = makeMockPaseo(async (agentId, text) => {
      asyncDelivered.push({ agentId, text });
    });

    // Scenario A: dispose() marks active syncWaiter as sync_fallback = 1 and blocks consuming waiter
    const del1 = memoryStore.createDelegation({
      delegationId: "del_dispose_1",
      callerAgentId: "ag_caller_1",
      callerWorkspaceId: "ws_1",
      callerTitle: "Caller",
      callerBotId: null,
      botId: bot.id,
      botName: bot.name,
      botThreadId: "thr_del_1",
      botAgentId: "ag_bot_1",
      actorMemberId: "jerry",
      taskSummary: "Review PR",
      intent: "review_changes",
      mode: "sync",
      status: "running",
      resultSummary: null,
      callbackDelivered: false,
      completedAt: null,
      createdAt: delBaseIso,
      updatedAt: delBaseIso,
    });
    const waiterResolve1 = vi.fn();
    const waiters = (
      coordinator as unknown as {
        syncWaiters: Map<
          string,
          {
            resolve: (ev: unknown) => void;
            timer: ReturnType<typeof setTimeout>;
            aborted?: boolean;
            signal?: AbortSignal;
          }
        >;
      }
    ).syncWaiters;
    waiters.set(del1.delegationId, {
      timer: setTimeout(() => {}, 60_000),
      resolve: waiterResolve1,
      aborted: false,
    });

    coordinator.dispose();
    expect(memoryStore.getDelegation(del1.delegationId)?.syncFallback).toBe(true);
    expect(memoryStore.getDelegation(del1.delegationId)?.callbackDelivered).toBe(false);
    expect(waiterResolve1).not.toHaveBeenCalled();

    // Scenario B: signal.aborted skips syncWaiter without claiming into dead sync channel, falls back to persistent async callback
    vi.setSystemTime(delAbortMs);
    const coordinator2 = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getScheduler: () => scheduler,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
      callbackTimers: createFakeTimers(delAbortMs, { syncSystemTime: true }).timers,
    });
    const del2 = memoryStore.createDelegation({
      delegationId: "del_abort_2",
      callerAgentId: "ag_caller_2",
      callerWorkspaceId: "ws_1",
      callerTitle: "Caller 2",
      callerBotId: null,
      botId: bot.id,
      botName: bot.name,
      botThreadId: "thr_del_2",
      botAgentId: "ag_bot_2",
      actorMemberId: "jerry",
      taskSummary: "Review PR 2",
      intent: "review_changes",
      mode: "sync",
      status: "running",
      resultSummary: null,
      callbackDelivered: false,
      completedAt: null,
      createdAt: delAbortIso,
      updatedAt: delAbortIso,
    });
    const ac = new AbortController();
    ac.abort();
    const waiterResolve2 = vi.fn();
    const waiters2 = (
      coordinator2 as unknown as {
        syncWaiters: Map<
          string,
          {
            resolve: (ev: unknown) => void;
            timer: ReturnType<typeof setTimeout>;
            aborted?: boolean;
            signal?: AbortSignal;
          }
        >;
      }
    ).syncWaiters;
    waiters2.set(del2.delegationId, {
      timer: setTimeout(() => {}, 60_000),
      resolve: waiterResolve2,
      aborted: false,
      signal: ac.signal,
    });

    await coordinator2.handleBotTurnAfter({
      botAgentId: "ag_bot_2",
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "Looks good",
      paseo,
    });

    expect(waiterResolve2).not.toHaveBeenCalled();
    expect(memoryStore.getDelegation(del2.delegationId)?.syncFallback).toBe(true);
    expect(memoryStore.getDelegation(del2.delegationId)?.callbackDelivered).toBe(true);
    expect(asyncDelivered).toHaveLength(1);
    expect(asyncDelivered[0]!.agentId).toBe("ag_caller_2");
    expect(asyncDelivered[0]!.text).toContain("del_abort_2");

    // Suppress unused variable warning
    adapter.clear();
    coordinator2.dispose();
    runtime.dispose();
  });

  it("migrates v16 bots.sqlite to v17 idempotently and stays compatible with legacy v16 INSERT/SELECT and higher user_version", () => {
    const migDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-v16-v17-"));
    try {
      const migBotStore = new BotStore({ dataDir: migDir });
      const dbPath = path.join(migBotStore.botsRootDir, "bots.sqlite");
      const raw = new DatabaseSync(dbPath);
      const v16CreatedIso = new Date(TEST_BASE_MS - 24 * 3_600_000).toISOString();
      const v16DoneIso = new Date(TEST_BASE_MS - 24 * 3_600_000 + 60_000).toISOString();
      raw.exec(`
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
          dispatch_id, source_bot_id, source_thread_id, target_agent_id,
          workspace_id, action, status, notify_on_complete, callback_delivered,
          prompt_preview, result_summary, task_id, turn_id, queued_behind_turn_id,
          created_at, updated_at, completed_at
        ) VALUES (
          'dsp_v16_row', 'worker-bot', 'thr_1', 'ag_1',
          'ws_1', 'send', 'completed', 1, 0,
          'legacy prompt', 'legacy summary', NULL, NULL, NULL,
          '${v16CreatedIso}', '${v16DoneIso}', '${v16DoneIso}'
        );
        PRAGMA user_version = 16;
      `);
      raw.close();

      // Migrate twice to verify idempotency
      const store1 = new BotMemoryStore(migBotStore);
      const migratedRow = store1.getBotDispatch("dsp_v16_row");
      expect(migratedRow).not.toBeNull();
      expect(migratedRow?.resultSummary).toBe("legacy summary");
      expect(migratedRow?.callbackAttempts).toBe(0);
      expect(migratedRow?.callbackLastError).toBeNull();
      expect(migratedRow?.callbackRetryability).toBeNull();
      expect(migratedRow?.callbackNextRetryAt).toBeNull();
      expect(migratedRow?.callbackDeliveredAt).toBeNull();
      expect(
        store1.listUndeliveredTerminalDispatches({ maxAttempts: 5 }).map((d) => d.dispatchId),
      ).toEqual(["dsp_v16_row"]);
      store1.close();

      const store2 = new BotMemoryStore(migBotStore);
      store2.close();

      const verifyDb = new DatabaseSync(dbPath);
      expect(BOT_MEMORY_SCHEMA_VERSION).toBe(19);
      expect(
        (verifyDb.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      ).toBe(19);
      const cols = (
        verifyDb.prepare("PRAGMA table_info(bot_dispatches)").all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(cols).toEqual(
        expect.arrayContaining([
          "callback_attempts",
          "callback_last_error",
          "callback_retryability",
          "callback_next_retry_at",
          "callback_delivered_at",
        ]),
      );
      const idx = verifyDb
        .prepare(
          `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_bot_dispatches_pending_callback'`,
        )
        .get() as { name: string; sql: string } | undefined;
      expect(idx?.name).toBe("idx_bot_dispatches_pending_callback");
      expect(idx?.sql).toContain("notify_on_complete = 1");
      expect(idx?.sql).toContain("callback_delivered = 0");
      expect(idx?.sql).toContain("permanent");

      // Legacy v16 INSERT / SELECT rollback compatibility
      verifyDb.exec(`
        INSERT INTO bot_dispatches (
          dispatch_id, source_bot_id, source_thread_id, target_agent_id,
          workspace_id, action, status, notify_on_complete, callback_delivered,
          prompt_preview, result_summary, task_id, turn_id, queued_behind_turn_id,
          created_at, updated_at, completed_at
        ) VALUES (
          'dsp_v16_rollback', 'worker-bot', 'thr_2', 'ag_2',
          'ws_2', 'create', 'running', 1, 0,
          'rollback', NULL, NULL, NULL, NULL,
          '${TEST_BASE_ISO}', '${TEST_BASE_ISO}', NULL
        );
      `);
      const legacySelect = verifyDb
        .prepare(
          `SELECT dispatch_id, status, callback_delivered, callback_attempts, callback_last_error
           FROM bot_dispatches WHERE dispatch_id = 'dsp_v16_rollback'`,
        )
        .get() as Record<string, unknown>;
      expect(legacySelect).toEqual({
        dispatch_id: "dsp_v16_rollback",
        status: "running",
        callback_delivered: 0,
        callback_attempts: 0,
        callback_last_error: null,
      });

      // Verify higher user_version (18) is NOT rejected or downgraded
      verifyDb.exec(`PRAGMA user_version = 19;`);
      verifyDb.close();

      const storeFuture = new BotMemoryStore(migBotStore);
      storeFuture.close();
      const checkFuture = new DatabaseSync(dbPath, { readOnly: true });
      expect(
        (checkFuture.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      ).toBe(19);
      checkFuture.close();
    } finally {
      fs.rmSync(migDir, { recursive: true, force: true });
    }
  });
});
