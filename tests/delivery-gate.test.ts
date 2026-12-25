// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotDelegationCoordinator } from "../server/bot-delegation.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotScheduler } from "../server/bot-scheduler.js";
import { BotStore } from "../server/bot-store.js";
import { SecretStore } from "../server/secret-store.js";
import { DEFAULT_BOT_GUARDRAILS } from "../shared/bots.js";

function seedDelegation(
  memoryStore: BotMemoryStore,
  delegationId: string,
  overrides?: Partial<Parameters<BotMemoryStore["createDelegation"]>[0]>,
) {
  memoryStore.createDelegation({
    delegationId,
    callerAgentId: "ag_caller_1",
    callerWorkspaceId: "ws_1",
    callerTitle: "Caller",
    botId: "worker-bot",
    botName: "Worker Bot",
    botThreadId: `thr_${delegationId}`,
    botAgentId: `ag_${delegationId}`,
    actorMemberId: "jerry",
    taskSummary: `Task ${delegationId}`,
    intent: "task",
    mode: "async",
    status: "completed",
    resultSummary: "done",
    callbackDelivered: false,
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z",
    completedAt: "2026-12-25T00:00:00.000Z",
    ...overrides,
  });
}

describe("OneShotDeliveryGate", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memA: BotMemoryStore;
  let memB: BotMemoryStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-delivery-gate-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memA = new BotMemoryStore(botStore);
    memB = new BotMemoryStore(botStore);
  });

  afterEach(() => {
    memA.close();
    memB.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it("keeps schema unchanged at user_version 16 with 33 bot_delegations columns", () => {
    const db = new DatabaseSync(path.join(botStore.botsRootDir, "bots.sqlite"), {
      readOnly: true,
    });
    try {
      const version = (db.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version;
      expect(version).toBe(16);
      const cols = db.prepare("PRAGMA table_info(bot_delegations)").all() as Array<{
        name: string;
      }>;
      expect(cols).toHaveLength(33);
    } finally {
      db.close();
    }
  });

  it("allows only one winner across two SQLite connections for all 6 claim methods", () => {
    const t0 = "2026-12-25T01:00:00.000Z";
    const t1 = "2026-12-25T01:00:01.000Z";

    // 1. claimBotDispatchDelivery
    memA.createBotDispatch({
      dispatchId: "dsp_1",
      sourceBotId: "worker-bot",
      sourceThreadId: "thr_src_1",
      targetAgentId: "ag_target_1",
      workspaceId: "ws_1",
      action: "send",
      notifyOnComplete: true,
      promptPreview: "run tests",
      createdAt: t0,
    });
    expect(memA.deliveryGate.claimBotDispatchDelivery("dsp_1", t0)).toBe(true);
    expect(memB.deliveryGate.claimBotDispatchDelivery("dsp_1", t1)).toBe(false);

    // 2. claimTriggerRunNotification
    memA.recordTriggerRun({
      runId: "run_1",
      botId: "worker-bot",
      source: "schedule",
      triggerId: "sched_1",
      status: "queued",
      summary: "nightly",
      createdAt: t0,
    });
    expect(memA.deliveryGate.claimTriggerRunNotification("run_1", t0)).toBe(true);
    expect(memB.deliveryGate.claimTriggerRunNotification("run_1", t1)).toBe(false);

    // 3. claimDelegationTaskMilestoneNotification
    seedDelegation(memA, "del_ms_1");
    expect(
      memA.deliveryGate.claimDelegationTaskMilestoneNotification("del_ms_1", "blocked", t0),
    ).toBe(true);
    expect(
      memB.deliveryGate.claimDelegationTaskMilestoneNotification("del_ms_1", "blocked", t1),
    ).toBe(false);
    // Transition to a different milestone succeeds once
    expect(memB.deliveryGate.claimDelegationTaskMilestoneNotification("del_ms_1", "done", t1)).toBe(
      true,
    );

    // 4. claimDelegationDelivery
    seedDelegation(memA, "del_cb_1");
    expect(memA.deliveryGate.claimDelegationDelivery("del_cb_1", t0)).toBe(true);
    expect(memB.deliveryGate.claimDelegationDelivery("del_cb_1", t1)).toBe(false);

    // 5. claimEmittedPrEvent
    expect(
      memA.deliveryGate.claimEmittedPrEvent({
        prKey: "git.example:org/repo#101",
        canonicalUrl: "https://git.example/org/repo/pulls/101",
        nowIso: t0,
      }),
    ).toBe(true);
    expect(
      memB.deliveryGate.claimEmittedPrEvent({
        prKey: "git.example:org/repo#101",
        canonicalUrl: "https://git.example/org/repo/pulls/101",
        nowIso: t1,
      }),
    ).toBe(false);

    // 6. claimTaskReconcileNudge
    memA.createTask({
      taskId: "tsk_rec_1",
      title: "Reconcile me",
      ownerBotId: "worker-bot",
      status: "in_progress",
      nowIso: t0,
    });
    expect(memA.deliveryGate.claimTaskReconcileNudge("tsk_rec_1", "fp_1", t0)).toBe(true);
    expect(memB.deliveryGate.claimTaskReconcileNudge("tsk_rec_1", "fp_1", t1)).toBe(false);
  });

  it("enforces callback_delivered_at sticky semantics across claim, release, and succeed", () => {
    const tClaim1 = "2026-12-25T02:00:00.000Z";
    const tClaimDup = "2026-12-25T02:00:10.000Z";
    const tRelease = "2026-12-25T02:00:20.000Z";
    const tNextRetry = "2026-12-25T02:01:20.000Z";
    const tClaim2 = "2026-12-25T02:01:25.000Z";
    const tSucceed1 = "2026-12-25T02:01:26.000Z";
    const tSucceed2NoTs = "2026-12-25T02:02:00.000Z";
    const tSucceed3Explicit = "2026-12-25T02:03:00.000Z";

    seedDelegation(memA, "del_sticky_1");

    // First claim writes callback_delivered_at
    expect(memA.deliveryGate.claimDelegationDelivery("del_sticky_1", tClaim1)).toBe(true);
    expect(memA.getDelegation("del_sticky_1")).toMatchObject({
      callbackDelivered: true,
      callbackDeliveredAt: tClaim1,
    });

    // Duplicate claim fails and preserves original callback_delivered_at
    expect(memB.deliveryGate.claimDelegationDelivery("del_sticky_1", tClaimDup)).toBe(false);
    expect(memA.getDelegation("del_sticky_1")).toMatchObject({
      callbackDelivered: true,
      callbackDeliveredAt: tClaim1,
    });

    // Release clears callback_delivered & callback_delivered_at and writes retry metadata
    expect(
      memA.deliveryGate.releaseDelegationDeliveryForRetry("del_sticky_1", {
        attempts: 1,
        lastError: "connection reset",
        retryability: "retryable",
        nextRetryAt: tNextRetry,
        updatedAt: tRelease,
      }),
    ).toBe(true);
    // Double release is a no-op
    expect(
      memA.deliveryGate.releaseDelegationDeliveryForRetry("del_sticky_1", {
        attempts: 2,
        lastError: "should not apply",
        retryability: "permanent",
        nextRetryAt: null,
        updatedAt: tRelease,
      }),
    ).toBe(false);
    expect(memA.getDelegation("del_sticky_1")).toMatchObject({
      callbackDelivered: false,
      callbackDeliveredAt: null,
      callbackAttempts: 1,
      callbackLastError: "connection reset",
      callbackRetryability: "retryable",
      callbackNextRetryAt: tNextRetry,
    });

    // Re-claim succeeds and stamps new claim time
    expect(memA.deliveryGate.claimDelegationDelivery("del_sticky_1", tClaim2)).toBe(true);
    expect(memA.getDelegation("del_sticky_1")?.callbackDeliveredAt).toBe(tClaim2);

    // Succeed with explicit deliveredAt writes it and clears error/retry fields
    memA.deliveryGate.recordDelegationDeliverySuccess("del_sticky_1", {
      attempts: 2,
      deliveredAt: tSucceed1,
      updatedAt: tSucceed1,
    });
    expect(memA.getDelegation("del_sticky_1")).toMatchObject({
      callbackDelivered: true,
      callbackDeliveredAt: tSucceed1,
      callbackAttempts: 2,
      callbackLastError: null,
      callbackRetryability: null,
      callbackNextRetryAt: null,
    });

    // Repeated succeed without deliveredAt preserves existing callback_delivered_at
    memA.deliveryGate.recordDelegationDeliverySuccess("del_sticky_1", {
      attempts: 2,
      updatedAt: tSucceed2NoTs,
    });
    expect(memA.getDelegation("del_sticky_1")).toMatchObject({
      callbackDelivered: true,
      callbackDeliveredAt: tSucceed1,
      callbackLastError: null,
      callbackRetryability: null,
      callbackNextRetryAt: null,
    });

    // Repeated succeed with explicit deliveredAt updates callback_delivered_at and keeps error fields null
    memA.deliveryGate.recordDelegationDeliverySuccess("del_sticky_1", {
      attempts: 3,
      deliveredAt: tSucceed3Explicit,
      updatedAt: tSucceed3Explicit,
    });
    expect(memA.getDelegation("del_sticky_1")).toMatchObject({
      callbackDelivered: true,
      callbackDeliveredAt: tSucceed3Explicit,
      callbackAttempts: 3,
      callbackLastError: null,
      callbackRetryability: null,
      callbackNextRetryAt: null,
    });

    // Permanent failure is excluded from retry list
    seedDelegation(memA, "del_perm_1");
    expect(memA.deliveryGate.claimDelegationDelivery("del_perm_1", tClaim1)).toBe(true);
    expect(
      memA.deliveryGate.releaseDelegationDeliveryForRetry("del_perm_1", {
        attempts: 1,
        lastError: "Agent archived",
        retryability: "permanent",
        nextRetryAt: null,
        updatedAt: tRelease,
      }),
    ).toBe(true);
    expect(
      memA
        .listUndeliveredTerminalDelegations({ maxAttempts: 5, limit: 20 })
        .map((d) => d.delegationId),
    ).not.toContain("del_perm_1");
  });

  it("prevents duplicate callback delivery across process restart without in-memory Set", async () => {
    vi.useFakeTimers();
    const baseMs = Date.parse("2026-12-25T03:00:00.000Z");
    vi.setSystemTime(baseMs);

    const secretStore = new SecretStore({ dataDir: tmpDir });
    const sent: string[] = [];
    const paseo = {
      agents: {
        ref: (agentId: string) => ({
          send: async (text: string) => {
            sent.push(`${agentId}:${text}`);
          },
        }),
      },
    } as never;

    const makeCoordinator = (store: BotStore, memoryStore: BotMemoryStore) => {
      let scheduler: BotScheduler | null = null;
      const runtime = new BotRuntime({
        botStore: store,
        memoryStore,
        secretStore,
        getHostId: () => "local",
        getRosterMembers: () => [
          {
            id: "jerry",
            name: "Jerry",
            email: "jerry@example.com",
            teams: ["core"],
            enabled: true,
          },
        ],
        getScheduler: () => scheduler,
      });
      scheduler = new BotScheduler({
        botStore: store,
        memoryStore,
        botRuntime: runtime,
        getHostId: () => "local",
      });
      const coordinator = new BotDelegationCoordinator({
        botStore: store,
        memoryStore,
        botRuntime: runtime,
        getScheduler: () => scheduler,
        getHostId: () => "local",
        getRosterMembers: () => [
          {
            id: "jerry",
            name: "Jerry",
            email: "jerry@example.com",
            teams: ["core"],
            enabled: true,
          },
        ],
      });
      return { runtime, coordinator };
    };

    // Case 1: delivered before restart -> never re-delivered after restart
    seedDelegation(memA, "del_restart_delivered", {
      updatedAt: new Date(baseMs).toISOString(),
    });
    // Case 2: crash window (claimed callback_delivered=1, never released) -> never re-delivered after restart
    seedDelegation(memA, "del_restart_inflight_crash", {
      updatedAt: new Date(baseMs).toISOString(),
    });
    expect(
      memA.deliveryGate.claimDelegationDelivery(
        "del_restart_inflight_crash",
        new Date(baseMs).toISOString(),
      ),
    ).toBe(true);
    // Case 3: failed and released before restart -> retried once after restart
    seedDelegation(memA, "del_restart_retry", {
      updatedAt: new Date(baseMs).toISOString(),
    });
    expect(
      memA.deliveryGate.claimDelegationDelivery(
        "del_restart_retry",
        new Date(baseMs).toISOString(),
      ),
    ).toBe(true);
    expect(
      memA.deliveryGate.releaseDelegationDeliveryForRetry("del_restart_retry", {
        attempts: 1,
        lastError: "socket closed",
        retryability: "retryable",
        nextRetryAt: new Date(baseMs + 30_000).toISOString(),
        updatedAt: new Date(baseMs).toISOString(),
      }),
    ).toBe(true);

    const { runtime: runtime1, coordinator: coord1 } = makeCoordinator(botStore, memA);
    await runtime1.createBot(
      {
        id: "worker-bot",
        name: "Worker Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        guardrails: { ...DEFAULT_BOT_GUARDRAILS },
      },
      paseo,
    );
    seedDelegation(memA, "del_restart_done_before", {
      updatedAt: new Date(baseMs).toISOString(),
    });
    expect(
      memA.deliveryGate.claimDelegationDelivery(
        "del_restart_done_before",
        new Date(baseMs).toISOString(),
      ),
    ).toBe(true);
    memA.deliveryGate.recordDelegationDeliverySuccess("del_restart_done_before", {
      attempts: 1,
      deliveredAt: new Date(baseMs).toISOString(),
      updatedAt: new Date(baseMs).toISOString(),
    });
    coord1.dispose();

    // Simulate process restart: close all handles and open fresh store + coordinator
    memA.close();
    memB.close();
    const reopenedStore = new BotStore({ dataDir: tmpDir });
    const reopenedMem = new BotMemoryStore(reopenedStore);
    const { coordinator: coord2 } = makeCoordinator(reopenedStore, reopenedMem);
    try {
      vi.setSystemTime(baseMs + 60_000);
      const res1 = await coord2.retryPendingCallbacks(paseo, baseMs + 60_000);
      expect(res1).toEqual({ retried: 2, delivered: 2 });
      const deliveredIds = ["del_restart_delivered", "del_restart_retry"];
      for (const id of deliveredIds) {
        expect(reopenedMem.getDelegation(id)?.callbackDelivered).toBe(true);
      }
      // Crash-window row remains claimed and is never re-sent
      expect(reopenedMem.getDelegation("del_restart_inflight_crash")?.callbackDelivered).toBe(true);
      expect(sent).toHaveLength(2);
      expect(sent.some((m) => m.includes("del_restart_delivered"))).toBe(true);
      expect(sent.some((m) => m.includes("del_restart_retry"))).toBe(true);
      expect(sent.some((m) => m.includes("del_restart_done_before"))).toBe(false);
      expect(sent.some((m) => m.includes("del_restart_inflight_crash"))).toBe(false);

      // Second retry pass sends nothing
      const res2 = await coord2.retryPendingCallbacks(paseo, baseMs + 120_000);
      expect(res2).toEqual({ retried: 0, delivered: 0 });
      expect(sent).toHaveLength(2);
    } finally {
      coord2.dispose();
      reopenedMem.close();
    }
  });
});
