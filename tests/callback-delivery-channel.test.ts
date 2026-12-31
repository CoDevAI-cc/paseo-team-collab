import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BOT_MEMORY_SCHEMA_VERSION,
  BotMemoryStore,
  type BotMemoryStore as BotMemoryStoreType,
} from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import {
  CALLBACK_RETRY_BACKOFF_MS,
  CallbackDeliveryChannel,
  createMemoryCallbackDeliveryAdapter,
  createPaseoCallbackDeliveryAdapter,
  type CallbackFailureAuditEvent,
  type CallbackTimerAdapter,
} from "../server/callback-delivery-channel.js";
import type { BotDelegationRecord } from "../shared/contracts.js";

function seedDelegation(
  memoryStore: BotMemoryStoreType,
  delegationId: string,
  overrides: Partial<BotDelegationRecord> = {},
): BotDelegationRecord {
  const nowIso = overrides.createdAt ?? new Date().toISOString();
  return memoryStore.createDelegation({
    delegationId,
    callerAgentId: overrides.callerAgentId ?? "ag_caller_1",
    callerWorkspaceId: overrides.callerWorkspaceId ?? "ws_1",
    callerTitle: overrides.callerTitle ?? "Caller Session",
    callerBotId: overrides.callerBotId ?? null,
    botId: overrides.botId ?? "worker-bot",
    botName: overrides.botName ?? "Worker Bot",
    botThreadId: overrides.botThreadId ?? `thr_${delegationId}`,
    botAgentId: overrides.botAgentId ?? `ag_${delegationId}`,
    actorMemberId: overrides.actorMemberId ?? "jerry",
    taskSummary: overrides.taskSummary ?? `Task for ${delegationId}`,
    intent: overrides.intent ?? "task",
    mode: overrides.mode ?? "async",
    status: overrides.status ?? "completed",
    verdict: overrides.verdict ?? null,
    resultSummary: overrides.resultSummary ?? `Result for ${delegationId}`,
    callbackDelivered: overrides.callbackDelivered ?? false,
    callbackAttempts: overrides.callbackAttempts ?? 0,
    callbackLastError: overrides.callbackLastError ?? null,
    callbackRetryability: overrides.callbackRetryability ?? null,
    callbackNextRetryAt: overrides.callbackNextRetryAt ?? null,
    createdAt: nowIso,
    updatedAt: overrides.updatedAt ?? nowIso,
    completedAt: overrides.completedAt ?? nowIso,
  });
}

function createFakeTimers(initialNowMs: number) {
  let nowMs = initialNowMs;
  let nextId = 1;
  const scheduled = new Map<number, { fireAtMs: number; delayMs: number; fn: () => void }>();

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

  async function flushMicrotasks(rounds = 8): Promise<void> {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
    }
  }

  async function advanceBy(deltaMs: number): Promise<number> {
    const targetMs = nowMs + deltaMs;
    let fired = 0;
    while (true) {
      let nextEntry: [number, { fireAtMs: number; delayMs: number; fn: () => void }] | null = null;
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
      const [id, entry] = nextEntry;
      scheduled.delete(id);
      nowMs = entry.fireAtMs;
      fired += 1;
      entry.fn();
      await flushMicrotasks();
    }
    nowMs = targetMs;
    await flushMicrotasks();
    return fired;
  }

  return {
    timers,
    now: () => nowMs,
    scheduledCount: () => scheduled.size,
    nextDelayMs: () => {
      const values = [...scheduled.values()];
      if (values.length === 0) return null;
      values.sort((a, b) => a.fireAtMs - b.fireAtMs);
      return values[0].delayMs;
    },
    advanceBy,
  };
}

describe("CallbackDeliveryChannel", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-callback-channel-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
  });

  afterEach(() => {
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("upgrades bots.sqlite user_version to 18 with 33 bot_delegations columns", () => {
    expect(BOT_MEMORY_SCHEMA_VERSION).toBe(20);
    const dbPath = path.join(botStore.botsRootDir, "bots.sqlite");
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const versionRow = db.prepare("PRAGMA user_version").get() as { user_version: number };
      expect(versionRow.user_version).toBe(20);
      const cols = db.prepare("PRAGMA table_info(bot_delegations)").all() as Array<{
        name: string;
      }>;
      expect(cols).toHaveLength(33);
      const colNames = new Set(cols.map((c) => c.name));
      expect(colNames.has("callback_retryability")).toBe(true);
      expect(colNames.has("callback_delivered_at")).toBe(true);
      expect(colNames.has("callback_next_retry_at")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("schedules independent exponential backoff timers without 60s onTick polling and clears metadata on success", async () => {
    const baseMs = Date.parse("2026-12-25T10:00:00.000Z");
    const fakeClock = createFakeTimers(baseMs);
    const adapter = createMemoryCallbackDeliveryAdapter();
    const audits: CallbackFailureAuditEvent[] = [];
    let failCount = 2;
    adapter.setHandler(() => {
      if (failCount > 0) {
        failCount -= 1;
        return { ok: false, reason: "temporary socket reset", retryability: "retryable" };
      }
      return { ok: true };
    });

    const channel = new CallbackDeliveryChannel({
      memoryStore,
      adapter,
      now: fakeClock.now,
      timers: fakeClock.timers,
      recordFailureAudit: (ev) => audits.push(ev),
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const del = seedDelegation(memoryStore, "del_backoff_1", {
        createdAt: new Date(baseMs).toISOString(),
        updatedAt: new Date(baseMs).toISOString(),
        completedAt: new Date(baseMs).toISOString(),
      });

      const firstRes = await channel.deliverTerminalCallback({
        record: del,
        status: "completed",
        verdict: null,
        resultSummary: "Payload 1",
        nowIso: new Date(fakeClock.now()).toISOString(),
        paseo: null,
      });
      expect(firstRes).toEqual({ claimed: true, delivered: false });

      const after1 = memoryStore.getDelegation("del_backoff_1")!;
      expect(after1.callbackDelivered).toBe(false);
      expect(after1.callbackDeliveredAt).toBeNull();
      expect(after1.callbackAttempts).toBe(1);
      expect(after1.callbackRetryability).toBe("retryable");
      expect(after1.callbackNextRetryAt).toBe(
        new Date(baseMs + CALLBACK_RETRY_BACKOFF_MS[0]).toISOString(),
      );
      expect(fakeClock.scheduledCount()).toBe(1);
      expect(fakeClock.nextDelayMs()).toBe(CALLBACK_RETRY_BACKOFF_MS[0]);

      // Just before 30s: timer must NOT fire (no polling)
      expect(await fakeClock.advanceBy(CALLBACK_RETRY_BACKOFF_MS[0] - 1)).toBe(0);
      expect(memoryStore.getDelegation("del_backoff_1")?.callbackAttempts).toBe(1);

      // Exactly at 30s: attempt 2 fires and fails, scheduling 60s backoff
      expect(await fakeClock.advanceBy(1)).toBe(1);
      const after2 = memoryStore.getDelegation("del_backoff_1")!;
      expect(after2.callbackAttempts).toBe(2);
      expect(after2.callbackRetryability).toBe("retryable");
      expect(after2.callbackNextRetryAt).toBe(
        new Date(
          baseMs + CALLBACK_RETRY_BACKOFF_MS[0] + CALLBACK_RETRY_BACKOFF_MS[1],
        ).toISOString(),
      );
      expect(fakeClock.scheduledCount()).toBe(1);
      expect(fakeClock.nextDelayMs()).toBe(CALLBACK_RETRY_BACKOFF_MS[1]);

      // Just before 60s: still waiting
      expect(await fakeClock.advanceBy(CALLBACK_RETRY_BACKOFF_MS[1] - 1)).toBe(0);
      expect(memoryStore.getDelegation("del_backoff_1")?.callbackAttempts).toBe(2);

      // Exactly at +60s: attempt 3 succeeds and clears error/retry columns
      expect(await fakeClock.advanceBy(1)).toBe(1);
      const delivered = memoryStore.getDelegation("del_backoff_1")!;
      expect(delivered.callbackDelivered).toBe(true);
      expect(delivered.callbackDeliveredAt).toBe(
        new Date(
          baseMs + CALLBACK_RETRY_BACKOFF_MS[0] + CALLBACK_RETRY_BACKOFF_MS[1],
        ).toISOString(),
      );
      expect(delivered.callbackAttempts).toBe(3);
      expect(delivered.callbackRetryability).toBeNull();
      expect(delivered.callbackNextRetryAt).toBeNull();
      expect(delivered.callbackLastError).toBeNull();
      expect(adapter.sent).toHaveLength(1);
      expect(audits).toHaveLength(2);
      expect(fakeClock.scheduledCount()).toBe(0);
    } finally {
      warnSpy.mockRestore();
      channel.dispose();
    }
  });

  it("marks permanent failures immediately, sets callback_next_retry_at to NULL, and does not arm retry timer", async () => {
    const baseMs = Date.parse("2026-12-25T10:10:00.000Z");
    const fakeClock = createFakeTimers(baseMs);
    const adapter = createMemoryCallbackDeliveryAdapter({
      handler: () => ({
        ok: false,
        reason: "caller target removed",
        retryability: "permanent",
      }),
    });
    const onExhausted = vi.fn(async () => {});
    const audits: CallbackFailureAuditEvent[] = [];

    const channel = new CallbackDeliveryChannel({
      memoryStore,
      adapter,
      now: fakeClock.now,
      timers: fakeClock.timers,
      recordFailureAudit: (ev) => audits.push(ev),
      onPermanentOrExhaustedFailure: onExhausted,
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const del = seedDelegation(memoryStore, "del_perm_stop", {
        callerBotId: "parent-bot",
        createdAt: new Date(baseMs).toISOString(),
        updatedAt: new Date(baseMs).toISOString(),
        completedAt: new Date(baseMs).toISOString(),
      });
      const res = await channel.deliverTerminalCallback({
        record: del,
        status: "completed",
        verdict: null,
        resultSummary: "Done",
        nowIso: new Date(baseMs).toISOString(),
        paseo: null,
      });
      expect(res).toEqual({ claimed: true, delivered: false });

      const stored = memoryStore.getDelegation("del_perm_stop")!;
      expect(stored.callbackDelivered).toBe(false);
      expect(stored.callbackDeliveredAt).toBeNull();
      expect(stored.callbackAttempts).toBe(1);
      expect(stored.callbackRetryability).toBe("permanent");
      expect(stored.callbackNextRetryAt).toBeNull();
      expect(stored.callbackLastError).toBe("caller target removed");
      expect(audits).toHaveLength(1);
      expect(audits[0].retryability).toBe("permanent");
      expect(onExhausted).toHaveBeenCalledTimes(1);
      expect(fakeClock.scheduledCount()).toBe(0);

      // Even advancing a full hour does not retry
      expect(await fakeClock.advanceBy(60 * 60_000)).toBe(0);
      expect(memoryStore.getDelegation("del_perm_stop")?.callbackAttempts).toBe(1);
    } finally {
      warnSpy.mockRestore();
      channel.dispose();
    }
  });

  it("audits and notifies deferred parent on pre-send exceptions and preserves claim on post-send errors", async () => {
    const baseMs = Date.parse("2026-12-25T10:20:00.000Z");
    const fakeClock = createFakeTimers(baseMs);
    const adapter = createMemoryCallbackDeliveryAdapter();
    const audits: CallbackFailureAuditEvent[] = [];
    const onExhausted = vi.fn(async () => {});

    const channel = new CallbackDeliveryChannel({
      memoryStore,
      adapter,
      now: fakeClock.now,
      timers: fakeClock.timers,
      maxAttempts: 2,
      buildPrLinkReminder: ({ delegation }) => {
        if (delegation.delegationId === "del_presend_audit") {
          throw new Error("template render boom");
        }
        return null;
      },
      recordFailureAudit: (ev) => audits.push(ev),
      onPermanentOrExhaustedFailure: onExhausted,
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const del = seedDelegation(memoryStore, "del_presend_audit", {
        callerBotId: "parent-bot",
        createdAt: new Date(baseMs).toISOString(),
        updatedAt: new Date(baseMs).toISOString(),
        completedAt: new Date(baseMs).toISOString(),
      });

      // Attempt 1 pre-send exception: audited + released for retry + timer armed
      await channel.deliverTerminalCallback({
        record: del,
        status: "completed",
        verdict: null,
        resultSummary: "Output",
        nowIso: new Date(baseMs).toISOString(),
        paseo: null,
      });
      expect(audits).toHaveLength(1);
      expect(audits[0].retryability).toBe("retryable");
      expect(audits[0].reason).toContain("template render boom");
      expect(onExhausted).not.toHaveBeenCalled();
      expect(fakeClock.scheduledCount()).toBe(1);

      // Attempt 2 exhausts maxAttempts=2 -> notifies deferred parent and stops timer
      await fakeClock.advanceBy(CALLBACK_RETRY_BACKOFF_MS[0]);
      expect(audits).toHaveLength(2);
      expect(onExhausted).toHaveBeenCalledTimes(1);
      expect(fakeClock.scheduledCount()).toBe(0);
      expect(memoryStore.getDelegation("del_presend_audit")?.callbackNextRetryAt).toBeNull();

      // Post-send throw keeps claim to prevent duplicate delivery
      const delPost = seedDelegation(memoryStore, "del_postsend_safe", {
        createdAt: new Date(baseMs).toISOString(),
        updatedAt: new Date(baseMs).toISOString(),
        completedAt: new Date(baseMs).toISOString(),
      });
      vi.spyOn(memoryStore.deliveryGate, "recordDelegationDeliverySuccess").mockImplementationOnce(
        () => {
          throw new Error("sqlite lock after send");
        },
      );
      const releaseSpy = vi.spyOn(memoryStore.deliveryGate, "releaseDelegationDeliveryForRetry");
      const postRes = await channel.deliverTerminalCallback({
        record: delPost,
        status: "completed",
        verdict: null,
        resultSummary: "Once only",
        nowIso: new Date(fakeClock.now()).toISOString(),
        paseo: null,
      });
      expect(postRes).toEqual({ claimed: true, delivered: true });
      expect(releaseSpy).not.toHaveBeenCalled();
      expect(memoryStore.getDelegation("del_postsend_safe")?.callbackDelivered).toBe(true);
    } finally {
      warnSpy.mockRestore();
      errSpy.mockRestore();
      channel.dispose();
    }
  });

  it("recovers undelivered queue on restart without dropping pending items or re-delivering sent items", async () => {
    const baseMs = Date.parse("2026-12-25T11:00:00.000Z");
    const fakeClock1 = createFakeTimers(baseMs);
    const adapter1 = createMemoryCallbackDeliveryAdapter({
      handler: () => ({ ok: false, reason: "daemon busy", retryability: "retryable" }),
    });
    const channel1 = new CallbackDeliveryChannel({
      memoryStore,
      adapter: adapter1,
      now: fakeClock1.now,
      timers: fakeClock1.timers,
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const pending = seedDelegation(memoryStore, "del_restart_pending", {
        createdAt: new Date(baseMs).toISOString(),
        updatedAt: new Date(baseMs).toISOString(),
        completedAt: new Date(baseMs).toISOString(),
      });
      const alreadySent = seedDelegation(memoryStore, "del_restart_sent", {
        createdAt: new Date(baseMs).toISOString(),
        updatedAt: new Date(baseMs).toISOString(),
        completedAt: new Date(baseMs).toISOString(),
      });
      memoryStore.deliveryGate.claimDelegationDelivery(
        alreadySent.delegationId,
        new Date(baseMs).toISOString(),
      );
      memoryStore.deliveryGate.recordDelegationDeliverySuccess(alreadySent.delegationId, {
        attempts: 1,
        deliveredAt: new Date(baseMs).toISOString(),
        updatedAt: new Date(baseMs).toISOString(),
      });
      await channel1.deliverTerminalCallback({
        record: pending,
        status: "completed",
        verdict: null,
        resultSummary: "Recover me",
        nowIso: new Date(baseMs).toISOString(),
        paseo: null,
      });
      channel1.dispose();
      memoryStore.close();

      // Reopen fresh BotStore + BotMemoryStore + CallbackDeliveryChannel 10s later
      const reopenedStore = new BotStore({ dataDir: tmpDir });
      const reopenedMem = new BotMemoryStore(reopenedStore);
      const fakeClock2 = createFakeTimers(baseMs + 10_000);
      const adapter2 = createMemoryCallbackDeliveryAdapter();
      const channel2 = new CallbackDeliveryChannel({
        memoryStore: reopenedMem,
        adapter: adapter2,
        now: fakeClock2.now,
        timers: fakeClock2.timers,
      });
      try {
        const scheduledDelay = channel2.start();
        expect(scheduledDelay).toBe(20_000);

        // Before due time (baseMs + 30_000): nothing sent
        expect(await fakeClock2.advanceBy(19_999)).toBe(0);
        expect(adapter2.sent).toHaveLength(0);

        // Exactly at due time: delivers pending item once, skips already-sent item
        expect(await fakeClock2.advanceBy(1)).toBe(1);
        expect(adapter2.sent).toHaveLength(1);
        expect(adapter2.sent[0].delegationId).toBe("del_restart_pending");
        expect(reopenedMem.getDelegation("del_restart_pending")?.callbackDelivered).toBe(true);
        expect(reopenedMem.getDelegation("del_restart_sent")?.callbackDelivered).toBe(true);
        expect(fakeClock2.scheduledCount()).toBe(0);
      } finally {
        channel2.dispose();
        reopenedMem.close();
        // Restore memoryStore handle to fresh instance so afterEach closes cleanly
        memoryStore = new BotMemoryStore(reopenedStore);
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("stops firing timers and invokes no adapter calls after dispose()", async () => {
    const baseMs = Date.parse("2026-12-25T12:00:00.000Z");
    const fakeClock = createFakeTimers(baseMs);
    const sendSpy = vi.fn(async () => ({
      ok: false as const,
      reason: "offline",
      retryability: "retryable" as const,
    }));
    const channel = new CallbackDeliveryChannel({
      memoryStore,
      adapter: {
        isAvailable: () => true,
        send: sendSpy,
      },
      now: fakeClock.now,
      timers: fakeClock.timers,
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const del = seedDelegation(memoryStore, "del_dispose_1", {
        createdAt: new Date(baseMs).toISOString(),
        updatedAt: new Date(baseMs).toISOString(),
        completedAt: new Date(baseMs).toISOString(),
      });
      await channel.deliverTerminalCallback({
        record: del,
        status: "completed",
        verdict: null,
        resultSummary: "Before dispose",
        nowIso: new Date(baseMs).toISOString(),
        paseo: null,
      });
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(fakeClock.scheduledCount()).toBe(1);

      channel.dispose();
      expect(fakeClock.scheduledCount()).toBe(0);

      // Advancing time far beyond all backoffs must trigger nothing
      expect(await fakeClock.advanceBy(24 * 60 * 60_000)).toBe(0);
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(await channel.retryPending(null, fakeClock.now())).toEqual({
        retried: 0,
        delivered: 0,
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("classifies permanent failures in Paseo adapter strictly from structured signals and 3-state refresh probe (no error-string regexes)", async () => {
    const channelSrc = fs.readFileSync(path.resolve("server/callback-delivery-channel.ts"), "utf8");
    const delegationSrc = fs.readFileSync(path.resolve("server/bot-delegation.ts"), "utf8");
    expect(channelSrc).not.toContain("PERMANENT_CALLBACK_ERROR_RE");
    expect(delegationSrc).not.toContain("PERMANENT_CALLBACK_ERROR_RE");
    expect(channelSrc).not.toMatch(/\/.*(?:not\\s\+found|archived|deleted).*\/i/);

    const adapter = createPaseoCallbackDeliveryAdapter({
      isArchivedCallerBotThread: () => false,
      refreshCheckTimeoutMs: 50,
    });

    // 1. Real host "not found": plain Error("Agent not found: ag_x") + refresh() -> null => permanent
    const realNotFoundPaseo = {
      agents: {
        ref: () => ({
          current: () => null,
          refresh: async () => null,
          send: async () => {
            throw new Error("Agent not found: ag_deleted");
          },
        }),
      },
    } as never;
    expect(
      await adapter.send({
        callerAgentId: "ag_deleted",
        text: "hi",
        paseo: realNotFoundPaseo,
      }),
    ).toEqual({
      ok: false,
      reason: "Agent not found: ag_deleted",
      retryability: "permanent",
    });

    // 1b. Explicit { agent: null } shape also resolves to permanent
    const nullAgentObjPaseo = {
      agents: {
        ref: () => ({
          current: () => null,
          refresh: async () => ({ agent: null }),
          send: async () => {
            throw new Error("Agent not found: ag_deleted_2");
          },
        }),
      },
    } as never;
    expect(
      await adapter.send({
        callerAgentId: "ag_deleted_2",
        text: "hi",
        paseo: nullAgentObjPaseo,
      }),
    ).toEqual({
      ok: false,
      reason: "Agent not found: ag_deleted_2",
      retryability: "permanent",
    });

    // 2. Real host "archived": plain Error("Agent is archived: ag_x") + refresh() -> { agent: { archivedAt } } => permanent
    const realArchivedPaseo = {
      agents: {
        ref: () => ({
          current: () => ({ archivedAt: null }),
          refresh: async () => ({ agent: { archivedAt: "2026-12-25T10:00:00.000Z" } }),
          send: async () => {
            throw new Error("Agent is archived: ag_arch");
          },
        }),
      },
    } as never;
    expect(
      await adapter.send({
        callerAgentId: "ag_arch",
        text: "hi",
        paseo: realArchivedPaseo,
      }),
    ).toEqual({
      ok: false,
      reason: "Agent is archived: ag_arch",
      retryability: "permanent",
    });

    // 3. Transient probe failure: plain Error + refresh() rejecting => MUST stay retryable (never false-kill)
    const flakyRefreshPaseo = {
      agents: {
        ref: () => ({
          current: () => ({ archivedAt: null }),
          refresh: async () => {
            throw new Error("WebSocket disconnected during probe");
          },
          send: async () => {
            throw new Error("Agent not found: ag_flaky");
          },
        }),
      },
    } as never;
    expect(
      await adapter.send({
        callerAgentId: "ag_flaky",
        text: "hi",
        paseo: flakyRefreshPaseo,
      }),
    ).toEqual({
      ok: false,
      reason: "Agent not found: ag_flaky",
      retryability: "retryable",
    });

    // 3b. Active snapshot after refresh stays retryable even if message text looks permanent
    const activeRefreshPaseo = {
      agents: {
        ref: () => ({
          current: () => ({ archivedAt: null }),
          refresh: async () => ({ agent: { archivedAt: null } }),
          send: async () => {
            throw new Error("Agent ag_plain was archived");
          },
        }),
      },
    } as never;
    expect(
      await adapter.send({
        callerAgentId: "ag_plain",
        text: "hi",
        paseo: activeRefreshPaseo,
      }),
    ).toEqual({
      ok: false,
      reason: "Agent ag_plain was archived",
      retryability: "retryable",
    });

    // 3c. Probe timeout resolves to "unknown" => stays retryable
    vi.useFakeTimers();
    try {
      const timeoutRefreshPaseo = {
        agents: {
          ref: () => ({
            current: () => null,
            refresh: () => new Promise(() => {}),
            send: async () => {
              throw new Error("Agent not found: ag_slow");
            },
          }),
        },
      } as never;
      const promise = adapter.send({
        callerAgentId: "ag_slow",
        text: "hi",
        paseo: timeoutRefreshPaseo,
      });
      await vi.advanceTimersByTimeAsync(60);
      expect(await promise).toEqual({
        ok: false,
        reason: "Agent not found: ag_slow",
        retryability: "retryable",
      });
    } finally {
      vi.useRealTimers();
    }

    // 4. Forward-compat structured error code -> permanent
    const codedErrPaseo = {
      agents: {
        ref: () => ({
          current: () => ({ archivedAt: null }),
          send: async () => {
            throw Object.assign(new Error("missing target"), { code: "AGENT_NOT_FOUND" });
          },
        }),
      },
    } as never;
    expect(
      await adapter.send({
        callerAgentId: "ag_missing",
        text: "hi",
        paseo: codedErrPaseo,
      }),
    ).toEqual({
      ok: false,
      reason: "missing target",
      retryability: "permanent",
    });

    // 5. Archived bot thread check -> permanent without calling Paseo send
    const botThreadSendSpy = vi.fn(async () => {});
    const archivedThreadAdapter = createPaseoCallbackDeliveryAdapter({
      isArchivedCallerBotThread: () => true,
    });
    expect(
      await archivedThreadAdapter.send({
        callerAgentId: "ag_bot_caller",
        callerBotId: "parent-bot",
        text: "hi",
        paseo: {
          agents: { ref: () => ({ send: botThreadSendSpy }) },
        } as never,
      }),
    ).toEqual({
      ok: false,
      reason: "Caller bot thread is archived or missing",
      retryability: "permanent",
    });
    expect(botThreadSendSpy).not.toHaveBeenCalled();
  });

  it("retries without activeTurnBehavior only when the error mentions activeTurnBehavior", async () => {
    const adapter = createPaseoCallbackDeliveryAdapter({
      isArchivedCallerBotThread: () => false,
    });

    for (const msg of ["Unknown error", "Invalid response from gateway"]) {
      const sendSpy = vi.fn(async () => {
        throw new Error(msg);
      });
      const res = await adapter.send({
        callerAgentId: "ag_no_fallback",
        text: "hello",
        paseo: {
          agents: {
            ref: () => ({
              current: () => ({ archivedAt: null }),
              refresh: async () => ({ agent: { archivedAt: null } }),
              send: sendSpy,
            }),
          },
        } as never,
      });
      expect(res).toEqual({ ok: false, reason: msg, retryability: "retryable" });
      expect(sendSpy).toHaveBeenCalledTimes(1);
    }

    const fallbackSendSpy = vi
      .fn<(text: string, opts?: unknown) => Promise<void>>()
      .mockRejectedValueOnce(new Error("Unsupported field: activeTurnBehavior"))
      .mockResolvedValueOnce(undefined);
    const okRes = await adapter.send({
      callerAgentId: "ag_legacy",
      text: "hello",
      paseo: {
        agents: {
          ref: () => ({
            current: () => ({ archivedAt: null }),
            send: fallbackSendSpy,
          }),
        },
      } as never,
    });
    expect(okRes).toEqual({ ok: true });
    expect(fallbackSendSpy).toHaveBeenCalledTimes(2);
    expect(fallbackSendSpy.mock.calls[1]).toEqual(["hello"]);
  });

  it("orders undelivered terminal delegations by callback_next_retry_at before updated_at", () => {
    const baseMs = Date.parse("2026-12-25T13:00:00.000Z");
    seedDelegation(memoryStore, "del_order_later_retry", {
      updatedAt: new Date(baseMs).toISOString(),
      callbackAttempts: 1,
      callbackRetryability: "retryable",
      callbackNextRetryAt: new Date(baseMs + 600_000).toISOString(),
    });
    seedDelegation(memoryStore, "del_order_earlier_retry", {
      updatedAt: new Date(baseMs + 60_000).toISOString(),
      callbackAttempts: 1,
      callbackRetryability: "retryable",
      callbackNextRetryAt: new Date(baseMs + 90_000).toISOString(),
    });
    seedDelegation(memoryStore, "del_order_null_next", {
      updatedAt: new Date(baseMs + 30_000).toISOString(),
      callbackAttempts: 0,
      callbackRetryability: null,
      callbackNextRetryAt: null,
    });

    const ordered = memoryStore
      .listUndeliveredTerminalDelegations({ maxAttempts: 5, limit: 10 })
      .map((d) => d.delegationId);
    expect(ordered).toEqual([
      "del_order_null_next",
      "del_order_earlier_retry",
      "del_order_later_retry",
    ]);
  });

  it("isolates per-row errors in retryPending, skips del_pg_*, and re-arms once Paseo becomes available", async () => {
    const baseMs = Date.parse("2026-12-25T14:00:00.000Z");
    const fakeClock = createFakeTimers(baseMs);
    const adapter = createMemoryCallbackDeliveryAdapter({ available: false });
    const channel = new CallbackDeliveryChannel({
      memoryStore,
      adapter,
      now: fakeClock.now,
      timers: fakeClock.timers,
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      seedDelegation(memoryStore, "del_pg_ignored", {
        createdAt: new Date(baseMs).toISOString(),
        updatedAt: new Date(baseMs).toISOString(),
        completedAt: new Date(baseMs).toISOString(),
      });
      seedDelegation(memoryStore, "del_throw_row", {
        createdAt: new Date(baseMs + 1).toISOString(),
        updatedAt: new Date(baseMs + 1).toISOString(),
        completedAt: new Date(baseMs + 1).toISOString(),
      });
      seedDelegation(memoryStore, "del_ok_row", {
        createdAt: new Date(baseMs + 2).toISOString(),
        updatedAt: new Date(baseMs + 2).toISOString(),
        completedAt: new Date(baseMs + 2).toISOString(),
      });

      // Starting while adapter unavailable clears no rows and arms no spinning timer
      expect(channel.start()).toBeNull();
      expect(fakeClock.scheduledCount()).toBe(0);
      expect(memoryStore.getDelegation("del_ok_row")?.callbackDelivered).toBe(false);

      // Once adapter becomes available, start() re-arms and delivers non-del_pg_* rows
      const origDeliver = channel.deliverTerminalCallback.bind(channel);
      vi.spyOn(channel, "deliverTerminalCallback").mockImplementation(async (params) => {
        if (params.record.delegationId === "del_throw_row") {
          throw new Error("unexpected row corruption");
        }
        return origDeliver(params);
      });

      adapter.setAvailable(true);
      expect(channel.start()).toBe(10);
      expect(fakeClock.scheduledCount()).toBe(1);
      await fakeClock.advanceBy(10);

      expect(adapter.sent.map((m) => m.delegationId)).toEqual(["del_ok_row"]);
      expect(memoryStore.getDelegation("del_ok_row")?.callbackDelivered).toBe(true);
      expect(memoryStore.getDelegation("del_pg_ignored")?.callbackDelivered).toBe(false);
      expect(
        warnSpy.mock.calls.some((args) => String(args[0] ?? "").includes("del_throw_row")),
      ).toBe(true);
    } finally {
      warnSpy.mockRestore();
      channel.dispose();
    }
  });
});
