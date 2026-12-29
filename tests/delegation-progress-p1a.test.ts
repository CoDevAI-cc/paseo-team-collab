// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotDelegationCoordinator } from "../server/bot-delegation.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import type { BotNotifier } from "../server/bot-notifier.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotStore } from "../server/bot-store.js";
import { BotTaskService } from "../server/bot-task-service.js";
import {
  BoundedNotificationDeduper,
  CALLBACK_DELIVERY_TTL_MS,
  CALLBACK_EXPIRED_TTL_ERROR,
  CallbackDeliveryChannel,
  classifyCallbackFailureCategory,
} from "../server/callback-delivery-channel.js";
import {
  teamCollabBotsDelegationCancelRpc,
  teamCollabBotsDelegationFetchRpc,
  teamCollabBotsDelegationNudgeRpc,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

const BASE_ISO = "2026-12-20T10:00:00.000Z";
const BASE_MS = Date.parse(BASE_ISO);

function createTestEnv() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-deleg-p1a-"));
  const botStore = new BotStore({ dataDir: tmpDir });
  const memoryStore = new BotMemoryStore(botStore);
  const members: TeamMemberProfile[] = [
    { id: "alice", name: "Alice", email: "alice@example.com", enabled: true, teams: ["core"] },
    { id: "bob", name: "Bob", email: "bob@example.com", enabled: true, teams: ["core"] },
    {
      id: "charlie",
      name: "Charlie",
      email: "charlie@example.com",
      enabled: true,
      teams: ["other"],
    },
  ];
  return {
    tmpDir,
    botStore,
    memoryStore,
    members,
    cleanup: () => {
      memoryStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function makeFakeNotifier(overrides?: Partial<BotNotifier>) {
  const calls: Array<Record<string, unknown>> = [];
  const notifier = {
    notifyTeammates: vi.fn(async (params: Record<string, unknown>) => {
      calls.push(params);
      return { inAppSent: true, webhookResults: [] };
    }),
    sendInAppNotification: vi.fn(async () => true),
    sendWebhookChannel: vi.fn(async () => ({
      channelId: "ch1",
      channelName: "ch1",
      provider: "generic",
      ok: true,
      statusCode: 200,
      error: null,
    })),
    ...overrides,
  } as unknown as BotNotifier;
  return { notifier, calls };
}

describe("P1a: bot_dispatches callback column mapping into BotTaskDetail", () => {
  let env: ReturnType<typeof createTestEnv>;

  beforeEach(() => {
    env = createTestEnv();
  });

  afterEach(() => {
    env.cleanup();
  });

  it("maps delivered, retryable, and permanent failure callback columns onto dispatch/agent links and omits them when no dispatch exists", async () => {
    const bot = makeBotDefinition({
      id: "owner-bot",
      name: "Owner Bot",
      scope: "personal",
      ownerMemberId: "alice",
      primaryAgentId: "ag_owner_pri",
    });
    const childBot = makeBotDefinition({
      id: "worker-bot",
      name: "Worker Bot",
      scope: "personal",
      ownerMemberId: "alice",
      primaryAgentId: "ag_worker_pri",
    });
    env.botStore.upsertBot(bot);
    env.botStore.upsertBot(childBot);

    const task = env.memoryStore.createTask({
      title: "Track dispatch callbacks",
      status: "in_progress",
      ownerBotId: bot.id,
      requesterKind: "member",
      requesterId: "alice",
      autoCreated: false,
    });

    // 1. Delivered dispatch link
    env.memoryStore.createBotDispatch({
      dispatchId: "dsp_delivered",
      sourceBotId: bot.id,
      sourceThreadId: "thr_src",
      targetAgentId: "ag_dsp_delivered",
      action: "send",
      notifyOnComplete: true,
      taskId: task.taskId,
      createdAt: BASE_ISO,
    });
    env.memoryStore.updateBotDispatchStatus("dsp_delivered", {
      status: "completed",
      completedAt: BASE_ISO,
      updatedAt: BASE_ISO,
      resultSummary: "All green",
    });
    env.memoryStore.deliveryGate.recordBotDispatchDeliverySuccess("dsp_delivered", {
      attempts: 1,
      deliveredAt: "2026-12-20T10:01:00.000Z",
      updatedAt: "2026-12-20T10:01:00.000Z",
    });

    // 2. Pending retry dispatch link (secret in callbackLastError must be redacted)
    env.memoryStore.createBotDispatch({
      dispatchId: "dsp_retry",
      sourceBotId: bot.id,
      sourceThreadId: "thr_src",
      targetAgentId: "ag_dsp_retry",
      action: "send",
      notifyOnComplete: true,
      taskId: task.taskId,
      createdAt: BASE_ISO,
    });
    env.memoryStore.updateBotDispatchStatus("dsp_retry", {
      status: "completed",
      completedAt: BASE_ISO,
      updatedAt: BASE_ISO,
      resultSummary: "Done waiting callback",
    });
    env.memoryStore.deliveryGate.claimBotDispatchDelivery("dsp_retry", BASE_ISO);
    env.memoryStore.deliveryGate.releaseBotDispatchDeliveryForRetry("dsp_retry", {
      attempts: 2,
      lastError: "HTTP 502 with Bearer sk-secret-token-1234567890",
      retryability: "retryable",
      nextRetryAt: "2026-12-20T10:05:00.000Z",
      updatedAt: BASE_ISO,
    });

    // 3. Permanent failure dispatch mapped through an agent link
    env.memoryStore.createBotDispatch({
      dispatchId: "dsp_perm",
      sourceBotId: bot.id,
      sourceThreadId: "thr_src",
      targetAgentId: "ag_dsp_perm",
      action: "send",
      notifyOnComplete: true,
      taskId: task.taskId,
      createdAt: BASE_ISO,
    });
    env.memoryStore.updateBotDispatchStatus("dsp_perm", {
      status: "failed",
      completedAt: BASE_ISO,
      updatedAt: BASE_ISO,
      resultSummary: "Worker crashed",
    });
    env.memoryStore.deliveryGate.claimBotDispatchDelivery("dsp_perm", BASE_ISO);
    env.memoryStore.deliveryGate.releaseBotDispatchDeliveryForRetry("dsp_perm", {
      attempts: 5,
      lastError: CALLBACK_EXPIRED_TTL_ERROR,
      retryability: "permanent",
      nextRetryAt: null,
      updatedAt: BASE_ISO,
    });

    env.memoryStore.addTaskLink({
      taskId: task.taskId,
      kind: "dispatch",
      targetId: "dsp_delivered",
      relation: "executes",
    });
    env.memoryStore.addTaskLink({
      taskId: task.taskId,
      kind: "dispatch",
      targetId: "dsp_retry",
      relation: "executes",
    });
    env.memoryStore.addTaskLink({
      taskId: task.taskId,
      kind: "agent",
      targetId: "ag_dsp_perm",
      relation: "executes",
    });
    // 4. Legacy/agent link with NO dispatch row
    env.memoryStore.addTaskLink({
      taskId: task.taskId,
      kind: "agent",
      targetId: "ag_legacy_no_dispatch",
      relation: "executes",
    });

    // 5. notifyOnComplete: false dispatch must NOT expose callback columns
    env.memoryStore.createBotDispatch({
      dispatchId: "dsp_no_notify",
      sourceBotId: bot.id,
      sourceThreadId: "thr_src",
      targetAgentId: "ag_dsp_no_notify",
      action: "send",
      notifyOnComplete: false,
      taskId: task.taskId,
      createdAt: BASE_ISO,
    });
    env.memoryStore.updateBotDispatchStatus("dsp_no_notify", {
      status: "completed",
      completedAt: BASE_ISO,
      updatedAt: BASE_ISO,
    });
    env.memoryStore.addTaskLink({
      taskId: task.taskId,
      kind: "dispatch",
      targetId: "dsp_no_notify",
      relation: "executes",
    });

    // 6. Reused agent dispatched by another task must NOT leak its callback error
    const otherTask = env.memoryStore.createTask({
      title: "Other task",
      status: "in_progress",
      ownerBotId: bot.id,
      requesterKind: "member",
      requesterId: "alice",
      autoCreated: false,
    });
    env.memoryStore.createBotDispatch({
      dispatchId: "dsp_other_task",
      sourceBotId: bot.id,
      sourceThreadId: "thr_src",
      targetAgentId: "ag_shared_other_task",
      action: "send",
      notifyOnComplete: true,
      taskId: otherTask.taskId,
      createdAt: BASE_ISO,
    });
    env.memoryStore.updateBotDispatchStatus("dsp_other_task", {
      status: "failed",
      completedAt: BASE_ISO,
      updatedAt: BASE_ISO,
    });
    env.memoryStore.deliveryGate.claimBotDispatchDelivery("dsp_other_task", BASE_ISO);
    env.memoryStore.deliveryGate.releaseBotDispatchDeliveryForRetry("dsp_other_task", {
      attempts: 2,
      lastError: "Other task secret callback error",
      retryability: "retryable",
      nextRetryAt: "2026-12-20T10:05:00.000Z",
      updatedAt: BASE_ISO,
    });
    env.memoryStore.addTaskLink({
      taskId: task.taskId,
      kind: "agent",
      targetId: "ag_shared_other_task",
      relation: "executes",
    });

    // 7. Reused agent dispatched by an invisible private bot owned by bob must NOT leak
    const bobBot = makeBotDefinition({
      id: "bob-private-bot",
      name: "Bob Private",
      scope: "personal",
      ownerMemberId: "bob",
      primaryAgentId: "ag_bob_pri",
    });
    env.botStore.upsertBot(bobBot);
    env.memoryStore.createBotDispatch({
      dispatchId: "dsp_bob_private",
      sourceBotId: bobBot.id,
      sourceThreadId: "thr_bob",
      targetAgentId: "ag_shared_bob_private",
      action: "send",
      notifyOnComplete: true,
      taskId: null,
      createdAt: BASE_ISO,
    });
    env.memoryStore.updateBotDispatchStatus("dsp_bob_private", {
      status: "failed",
      completedAt: BASE_ISO,
      updatedAt: BASE_ISO,
    });
    env.memoryStore.deliveryGate.claimBotDispatchDelivery("dsp_bob_private", BASE_ISO);
    env.memoryStore.deliveryGate.releaseBotDispatchDeliveryForRetry("dsp_bob_private", {
      attempts: 3,
      lastError: "Bob private callback error",
      retryability: "permanent",
      nextRetryAt: null,
      updatedAt: BASE_ISO,
    });
    env.memoryStore.addTaskLink({
      taskId: task.taskId,
      kind: "agent",
      targetId: "ag_shared_bob_private",
      relation: "executes",
    });

    // Delegation linked to task also retains callback fields via BotDelegationRecordSchema
    env.memoryStore.createDelegation({
      delegationId: "del_with_cb",
      callerAgentId: "ag_owner_pri",
      callerWorkspaceId: null,
      callerTitle: null,
      callerBotId: bot.id,
      callerTaskId: task.taskId,
      botId: childBot.id,
      botName: childBot.name,
      botThreadId: "thr_worker",
      botAgentId: "ag_worker_pri",
      actorMemberId: "alice",
      taskSummary: "Child task",
      mode: "async",
      status: "running",
      resultSummary: null,
      callbackDelivered: false,
      createdAt: BASE_ISO,
      updatedAt: BASE_ISO,
      completedAt: null,
      taskId: task.taskId,
    });
    env.memoryStore.updateDelegationStatus("del_with_cb", {
      status: "completed",
      completedAt: BASE_ISO,
      updatedAt: BASE_ISO,
    });
    env.memoryStore.deliveryGate.claimDelegationDelivery("del_with_cb", BASE_ISO);
    env.memoryStore.deliveryGate.releaseDelegationDeliveryForRetry("del_with_cb", {
      attempts: 3,
      lastError: "Target archived",
      retryability: "permanent",
      nextRetryAt: null,
      updatedAt: BASE_ISO,
    });

    const taskService = new BotTaskService({
      botStore: env.botStore,
      memoryStore: env.memoryStore,
      getHostId: () => "local",
      getRosterMembers: () => env.members,
    });

    const res = await taskService.getTaskForMember({
      actorMemberId: "alice",
      taskId: task.taskId,
      nowMs: BASE_MS + 60_000,
    });
    expect(res.found).toBe(true);
    const links = res.detail?.task.executionSummary.links ?? [];

    const deliveredLink = links.find(
      (l) => l.kind === "dispatch" && l.targetId === "dsp_delivered",
    );
    expect(deliveredLink).toMatchObject({
      callbackDelivered: true,
      callbackDeliveredAt: "2026-12-20T10:01:00.000Z",
      callbackAttempts: 1,
      callbackLastError: null,
      callbackRetryability: null,
      callbackNextRetryAt: null,
    });

    const retryLink = links.find((l) => l.kind === "dispatch" && l.targetId === "dsp_retry");
    expect(retryLink?.callbackDelivered).toBe(false);
    expect(retryLink?.callbackDeliveredAt).toBeNull();
    expect(retryLink?.callbackAttempts).toBe(2);
    expect(retryLink?.callbackRetryability).toBe("retryable");
    expect(retryLink?.callbackNextRetryAt).toBe("2026-12-20T10:05:00.000Z");
    expect(retryLink?.callbackLastError).toContain("HTTP 502");
    expect(retryLink?.callbackLastError).not.toContain("sk-secret-token-1234567890");

    const permAgentLink = links.find((l) => l.kind === "agent" && l.targetId === "ag_dsp_perm");
    expect(permAgentLink).toMatchObject({
      callbackDelivered: false,
      callbackDeliveredAt: null,
      callbackAttempts: 5,
      callbackLastError: CALLBACK_EXPIRED_TTL_ERROR,
      callbackRetryability: "permanent",
      callbackNextRetryAt: null,
    });

    const legacyLink = links.find(
      (l) => l.kind === "agent" && l.targetId === "ag_legacy_no_dispatch",
    );
    expect(legacyLink).toBeTruthy();
    expect(legacyLink?.callbackDelivered).toBeUndefined();
    expect(legacyLink?.callbackAttempts).toBeUndefined();
    expect(legacyLink?.callbackLastError).toBeUndefined();
    expect(legacyLink?.callbackRetryability).toBeUndefined();
    expect(legacyLink?.callbackNextRetryAt).toBeUndefined();
    expect(legacyLink?.callbackDeliveredAt).toBeUndefined();

    // notifyOnComplete: false link omits callback fields
    const noNotifyLink = links.find((l) => l.kind === "dispatch" && l.targetId === "dsp_no_notify");
    expect(noNotifyLink).toBeTruthy();
    expect(noNotifyLink?.callbackDelivered).toBeUndefined();
    expect(noNotifyLink?.callbackAttempts).toBeUndefined();
    expect(noNotifyLink?.callbackLastError).toBeUndefined();

    // Reused agent from another task does not leak callback error
    const otherTaskLink = links.find(
      (l) => l.kind === "agent" && l.targetId === "ag_shared_other_task",
    );
    expect(otherTaskLink).toBeTruthy();
    expect(otherTaskLink?.callbackDelivered).toBeUndefined();
    expect(otherTaskLink?.callbackLastError).toBeUndefined();

    // Reused agent from invisible bot does not leak callback error
    const bobPrivateLink = links.find(
      (l) => l.kind === "agent" && l.targetId === "ag_shared_bob_private",
    );
    expect(bobPrivateLink).toBeTruthy();
    expect(bobPrivateLink?.callbackDelivered).toBeUndefined();
    expect(bobPrivateLink?.callbackLastError).toBeUndefined();

    // Existing outboundDelegations already carries callback fields
    const outDel = res.detail?.outboundDelegations?.find((d) => d.delegationId === "del_with_cb");
    expect(outDel).toMatchObject({
      callbackDelivered: false,
      callbackAttempts: 3,
      callbackLastError: "Target archived",
      callbackRetryability: "permanent",
      callbackNextRetryAt: null,
    });
  });
});

describe("P1a: permanent callback failure notifications, dedupe, and TTL storm guard", () => {
  let env: ReturnType<typeof createTestEnv>;

  beforeEach(() => {
    env = createTestEnv();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    env.cleanup();
  });

  it("BoundedNotificationDeduper evicts oldest keys and classifies failure categories", () => {
    const deduper = new BoundedNotificationDeduper(16);
    for (let i = 0; i < 16; i += 1) {
      expect(deduper.claim(`k_${i}`)).toBe(true);
    }
    expect(deduper.claim("k_0")).toBe(false);
    // Evicts oldest (k_0) when adding k_16
    expect(deduper.claim("k_16")).toBe(true);
    expect(deduper.claim("k_0")).toBe(true);

    expect(classifyCallbackFailureCategory(CALLBACK_EXPIRED_TTL_ERROR)).toBe("expired_ttl");
    expect(classifyCallbackFailureCategory("Source thread archived")).toBe("missing_thread");
    expect(classifyCallbackFailureCategory("HTTP 500")).toBe("permanent");
  });

  it("delegation onPermanentOrExhaustedFailure notifies teammates once, catches notify errors, and suppresses TTL storms", async () => {
    const callerBot = makeBotDefinition({
      id: "caller-bot",
      name: "Caller",
      scope: "personal",
      ownerMemberId: "alice",
      primaryAgentId: "ag_caller_pri",
    });
    const workerBot = makeBotDefinition({
      id: "worker-bot",
      name: "Worker",
      scope: "personal",
      ownerMemberId: "alice",
      primaryAgentId: "ag_worker_pri",
    });
    env.botStore.upsertBot(callerBot);
    env.botStore.upsertBot(workerBot);
    env.memoryStore.upsertThread({
      threadId: "thr_caller",
      botId: callerBot.id,
      agentId: "ag_caller_pri",
      title: "Main",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: BASE_ISO,
      lastActivityAt: BASE_ISO,
    });
    env.memoryStore.upsertThread({
      threadId: "thr_worker",
      botId: workerBot.id,
      agentId: "ag_worker_pri",
      title: "Work",
      isPrimary: false,
      createdByMemberId: "alice",
      createdAt: BASE_ISO,
      lastActivityAt: BASE_ISO,
    });

    const { notifier, calls } = makeFakeNotifier();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const mockRuntime = {
      sendMessage: vi.fn(),
    } as unknown as BotRuntime;

    const coordinator = new BotDelegationCoordinator({
      botStore: env.botStore,
      memoryStore: env.memoryStore,
      botRuntime: mockRuntime,
      getScheduler: () => null,
      botNotifier: notifier,
      getHostId: () => "host-1",
      getRosterMembers: () => env.members,
    });
    // Capture wired internal callbackChannel's onPermanentOrExhaustedFailure by exercising a real permanent channel failure:
    const permDel = env.memoryStore.createDelegation({
      delegationId: "del_perm_1",
      callerAgentId: "ag_caller_pri",
      callerWorkspaceId: null,
      callerTitle: null,
      callerBotId: callerBot.id,
      callerThreadId: "thr_caller",
      botId: workerBot.id,
      botName: workerBot.name,
      botThreadId: "thr_worker",
      botAgentId: "ag_worker_pri",
      actorMemberId: "alice",
      taskSummary: "Do work",
      mode: "async",
      status: "running",
      resultSummary: null,
      callbackDelivered: false,
      createdAt: BASE_ISO,
      updatedAt: BASE_ISO,
      completedAt: null,
    });
    env.memoryStore.updateDelegationStatus(permDel.delegationId, {
      status: "completed",
      completedAt: BASE_ISO,
      updatedAt: BASE_ISO,
    });

    const oldDelIso = new Date(BASE_MS - CALLBACK_DELIVERY_TTL_MS - 10_000).toISOString();
    const expiredDel1 = env.memoryStore.createDelegation({
      delegationId: "del_ttl_1",
      callerAgentId: "ag_caller_pri",
      callerWorkspaceId: null,
      callerTitle: null,
      callerBotId: callerBot.id,
      callerThreadId: "thr_caller",
      botId: workerBot.id,
      botName: workerBot.name,
      botThreadId: "thr_worker",
      botAgentId: "ag_worker_pri",
      actorMemberId: "alice",
      taskSummary: "Old 1",
      mode: "async",
      status: "running",
      resultSummary: null,
      callbackDelivered: false,
      createdAt: oldDelIso,
      updatedAt: oldDelIso,
      completedAt: null,
    });
    env.memoryStore.updateDelegationStatus(expiredDel1.delegationId, {
      status: "completed",
      completedAt: new Date(BASE_MS - CALLBACK_DELIVERY_TTL_MS - 5_000).toISOString(),
      updatedAt: new Date(BASE_MS - CALLBACK_DELIVERY_TTL_MS - 5_000).toISOString(),
    });
    const expiredDel2 = env.memoryStore.createDelegation({
      delegationId: "del_ttl_2",
      callerAgentId: "ag_caller_pri",
      callerWorkspaceId: null,
      callerTitle: null,
      callerBotId: callerBot.id,
      callerThreadId: "thr_caller",
      botId: workerBot.id,
      botName: workerBot.name,
      botThreadId: "thr_worker",
      botAgentId: "ag_worker_pri",
      actorMemberId: "alice",
      taskSummary: "Old 2",
      mode: "async",
      status: "running",
      resultSummary: null,
      callbackDelivered: false,
      createdAt: oldDelIso,
      updatedAt: oldDelIso,
      completedAt: null,
    });
    env.memoryStore.updateDelegationStatus(expiredDel2.delegationId, {
      status: "completed",
      completedAt: new Date(BASE_MS - CALLBACK_DELIVERY_TTL_MS - 5_000).toISOString(),
      updatedAt: new Date(BASE_MS - CALLBACK_DELIVERY_TTL_MS - 5_000).toISOString(),
    });

    // Trigger retryPending through coordinator with a paseo stub whose send throws a permanent error
    const paseoStub = {
      agents: {
        ref: () => ({
          send: async () => {
            const err = new Error("Thread not found with Bearer sk-topsecret123456789") as Error & {
              code?: string;
            };
            err.code = "AGENT_NOT_FOUND";
            throw err;
          },
          refresh: async () => null,
        }),
      },
    } as never;

    await coordinator.retryPendingCallbacks(paseoStub, BASE_MS);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.title).toContain("del_perm_1");
    expect(String(calls[0]?.body)).not.toContain("sk-topsecret123456789");
    expect(env.memoryStore.getDelegation("del_ttl_1")?.callbackLastError).toBe(
      CALLBACK_EXPIRED_TTL_ERROR,
    );
    expect(env.memoryStore.getDelegation("del_ttl_2")?.callbackLastError).toBe(
      CALLBACK_EXPIRED_TTL_ERROR,
    );
    // Single summary warning for suppressed TTL storm
    const ttlSuppressLogs = warnSpy.mock.calls.filter((args) =>
      String(args[0] ?? "").includes("Suppressing per-row delegation callback TTL expiry"),
    );
    expect(ttlSuppressLogs).toHaveLength(1);

    // Direct re-invocation via private hook verifies dedupe and catch behavior
    const notifyDelegationFn = (
      coordinator as unknown as {
        notifyPermanentDelegationCallbackFailure: (
          d: typeof permDel,
          reason?: string,
        ) => Promise<void>;
      }
    ).notifyPermanentDelegationCallbackFailure.bind(coordinator);
    await notifyDelegationFn(permDel, "Thread not found");
    expect(calls).toHaveLength(1);

    // Notifier rejection must not throw or escape
    (notifier.notifyTeammates as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("Notification backend down"),
    );
    await expect(
      (
        coordinator as unknown as {
          notifyPermanentDelegationCallbackFailure: (
            d: typeof permDel,
            reason?: string,
          ) => Promise<void>;
        }
      ).notifyPermanentDelegationCallbackFailure(
        { ...permDel, delegationId: "del_perm_throw" },
        "Fatal error",
      ),
    ).resolves.toBeUndefined();

    // Also verify CallbackDeliveryChannel forwards `reason` to onPermanentOrExhaustedFailure
    const seenReasons: Array<string | undefined> = [];
    const ch = new CallbackDeliveryChannel({
      memoryStore: env.memoryStore,
      adapter: {
        isAvailable: () => true,
        send: async () => ({
          ok: false,
          retryability: "permanent",
          reason: "Target archived",
        }),
      },
      onPermanentOrExhaustedFailure: async ({ reason }) => {
        seenReasons.push(reason);
      },
    });
    const dReason = env.memoryStore.createDelegation({
      delegationId: "del_reason_fwd",
      callerAgentId: "ag_caller_pri",
      callerWorkspaceId: null,
      callerTitle: null,
      callerBotId: callerBot.id,
      botId: workerBot.id,
      botName: workerBot.name,
      botThreadId: "thr_worker",
      botAgentId: "ag_worker_pri",
      actorMemberId: "alice",
      taskSummary: "Forward reason",
      mode: "async",
      status: "running",
      resultSummary: null,
      callbackDelivered: false,
      createdAt: BASE_ISO,
      updatedAt: BASE_ISO,
      completedAt: null,
    });
    env.memoryStore.updateDelegationStatus(dReason.delegationId, {
      status: "completed",
      completedAt: BASE_ISO,
      updatedAt: BASE_ISO,
    });
    await ch.deliverTerminalCallback({
      record: dReason,
      status: "completed",
      verdict: null,
      resultSummary: "done",
      nowIso: BASE_ISO,
      paseo: undefined,
    });
    expect(seenReasons).toEqual(["Target archived"]);
    ch.dispose();
    coordinator.dispose();
  });

  it("human-initiated delegation (callerBotId: null) notifies on permanent failure and suppresses TTL expiry storm", async () => {
    const workerBot = makeBotDefinition({
      id: "worker-human-cb",
      name: "Worker Human CB",
      scope: "personal",
      ownerMemberId: "alice",
      primaryAgentId: "ag_worker_human",
    });
    env.botStore.upsertBot(workerBot);
    env.memoryStore.upsertThread({
      threadId: "thr_worker_human",
      botId: workerBot.id,
      agentId: "ag_worker_human",
      title: "Work",
      isPrimary: false,
      createdByMemberId: "alice",
      createdAt: BASE_ISO,
      lastActivityAt: BASE_ISO,
    });

    const { notifier, calls } = makeFakeNotifier();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const coordinator = new BotDelegationCoordinator({
      botStore: env.botStore,
      memoryStore: env.memoryStore,
      botRuntime: { sendMessage: vi.fn() } as unknown as BotRuntime,
      getScheduler: () => null,
      botNotifier: notifier,
      getHostId: () => "host-1",
      getRosterMembers: () => env.members,
    });

    const humanPerm = env.memoryStore.createDelegation({
      delegationId: "del_human_perm",
      callerAgentId: "ag_human_ws",
      callerWorkspaceId: "ws-1",
      callerTitle: "Human Session",
      callerBotId: null,
      botId: workerBot.id,
      botName: workerBot.name,
      botThreadId: "thr_worker_human",
      botAgentId: "ag_worker_human",
      actorMemberId: "alice",
      taskSummary: "Human delegated work",
      mode: "async",
      status: "running",
      resultSummary: null,
      callbackDelivered: false,
      createdAt: BASE_ISO,
      updatedAt: BASE_ISO,
      completedAt: null,
    });
    env.memoryStore.updateDelegationStatus(humanPerm.delegationId, {
      status: "completed",
      completedAt: BASE_ISO,
      updatedAt: BASE_ISO,
    });

    const oldIso = new Date(BASE_MS - CALLBACK_DELIVERY_TTL_MS - 10_000).toISOString();
    const humanTtl = env.memoryStore.createDelegation({
      delegationId: "del_human_ttl",
      callerAgentId: "ag_human_ws",
      callerWorkspaceId: "ws-1",
      callerTitle: "Human Session",
      callerBotId: null,
      botId: workerBot.id,
      botName: workerBot.name,
      botThreadId: "thr_worker_human",
      botAgentId: "ag_worker_human",
      actorMemberId: "alice",
      taskSummary: "Expired human delegation",
      mode: "async",
      status: "running",
      resultSummary: null,
      callbackDelivered: false,
      createdAt: oldIso,
      updatedAt: oldIso,
      completedAt: null,
    });
    env.memoryStore.updateDelegationStatus(humanTtl.delegationId, {
      status: "completed",
      completedAt: oldIso,
      updatedAt: oldIso,
    });

    const paseoStub = {
      agents: {
        ref: () => ({
          send: async () => {
            const err = new Error("Human caller agent archived") as Error & { code?: string };
            err.code = "AGENT_NOT_FOUND";
            throw err;
          },
          refresh: async () => null,
        }),
      },
    } as never;

    await coordinator.retryPendingCallbacks(paseoStub, BASE_MS);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.title).toContain("del_human_perm");
    expect(calls[0]?.targetMemberIds).toEqual(["alice"]);
    expect(env.memoryStore.getDelegation("del_human_ttl")?.callbackLastError).toBe(
      CALLBACK_EXPIRED_TTL_ERROR,
    );
    const ttlSuppressLogs = warnSpy.mock.calls.filter((args) =>
      String(args[0] ?? "").includes("Suppressing per-row delegation callback TTL expiry"),
    );
    expect(ttlSuppressLogs).toHaveLength(1);
    coordinator.dispose();
  });

  it("dispatch onPermanentOrExhaustedFailure notifies owner once, keeps onUnavailable hook, and suppresses TTL storms", async () => {
    const bot = makeBotDefinition({
      id: "src-bot",
      name: "Source Bot",
      scope: "personal",
      ownerMemberId: "alice",
      primaryAgentId: "ag_src_pri",
    });
    env.botStore.upsertBot(bot);
    env.memoryStore.upsertThread({
      threadId: "thr_src",
      botId: bot.id,
      agentId: "ag_src_pri",
      title: "Main",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: BASE_ISO,
      lastActivityAt: BASE_ISO,
    });

    const { notifier, calls } = makeFakeNotifier();
    const unavailableCalls: Array<{ id: string; reason: string }> = [];
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const runtime = new BotRuntime({
      botStore: env.botStore,
      memoryStore: env.memoryStore,
      secretStore: { getBotSecret: () => null } as never,
      botNotifier: notifier,
      getHostId: () => "host-1",
      getRosterMembers: () => env.members,
    });
    runtime.setDispatchWakeupHooks({
      onUnavailable: (dsp, reason) => {
        unavailableCalls.push({ id: dsp.dispatchId, reason });
      },
    });

    const oldIso = new Date(BASE_MS - CALLBACK_DELIVERY_TTL_MS - 5_000).toISOString();
    for (const id of ["dsp_ttl_a", "dsp_ttl_b"]) {
      env.memoryStore.createBotDispatch({
        dispatchId: id,
        sourceBotId: bot.id,
        sourceThreadId: "thr_src",
        targetAgentId: `ag_${id}`,
        action: "send",
        notifyOnComplete: true,
        createdAt: oldIso,
      });
      env.memoryStore.updateBotDispatchStatus(id, {
        status: "completed",
        completedAt: oldIso,
        updatedAt: oldIso,
      });
    }

    env.memoryStore.createBotDispatch({
      dispatchId: "dsp_perm_notify",
      sourceBotId: bot.id,
      sourceThreadId: "thr_src",
      targetAgentId: "ag_perm_notify",
      action: "send",
      notifyOnComplete: true,
      createdAt: BASE_ISO,
    });
    env.memoryStore.updateBotDispatchStatus("dsp_perm_notify", {
      status: "completed",
      completedAt: BASE_ISO,
      updatedAt: BASE_ISO,
      resultSummary: "Finished",
    });

    const paseoStub = {
      agents: {
        ref: () => ({
          send: async () => {
            const err = new Error("Agent missing") as Error & { code?: string };
            err.code = "AGENT_NOT_FOUND";
            throw err;
          },
          refresh: async () => null,
        }),
      },
    } as never;

    await runtime.retryPendingDispatchCallbacks(paseoStub, BASE_MS);

    // Existing onUnavailable hook still fires for all 3
    expect(unavailableCalls.map((c) => c.id).sort()).toEqual([
      "dsp_perm_notify",
      "dsp_ttl_a",
      "dsp_ttl_b",
    ]);
    // Only the non-TTL permanent failure triggers notifyTeammates
    expect(calls).toHaveLength(1);
    expect(calls[0]?.title).toContain("dsp_perm_notify");
    expect(calls[0]?.targetMemberIds).toEqual(["alice"]);
    const ttlSuppressLogs = warnSpy.mock.calls.filter((args) =>
      String(args[0] ?? "").includes("Suppressing per-row dispatch callback TTL expiry"),
    );
    expect(ttlSuppressLogs).toHaveLength(1);

    // Duplicate notification for same dispatchId + category is deduped
    await (
      runtime as unknown as {
        notifyPermanentDispatchCallbackFailure: (
          dsp: ReturnType<BotMemoryStore["getBotDispatch"]> extends infer T
            ? NonNullable<T>
            : never,
          reason: string,
        ) => Promise<void>;
      }
    ).notifyPermanentDispatchCallbackFailure(
      env.memoryStore.getBotDispatch("dsp_perm_notify")!,
      "Agent missing",
    );
    expect(calls).toHaveLength(1);
    runtime.dispose();
  });
});

describe("P1a: delegation_fetch / delegation_cancel / delegation_nudge RPCs", () => {
  let env: ReturnType<typeof createTestEnv>;

  beforeEach(() => {
    env = createTestEnv();
  });

  afterEach(() => {
    env.cleanup();
  });

  it("validates RPC contract metadata, permissions, and Zod input bounds", () => {
    expect(teamCollabBotsDelegationFetchRpc.name).toBe("team_collab.bots.delegation_fetch.request");
    expect(teamCollabBotsDelegationFetchRpc.permissions).toEqual(["workspace.read"]);
    expect(teamCollabBotsDelegationCancelRpc.name).toBe(
      "team_collab.bots.delegation_cancel.request",
    );
    expect(teamCollabBotsDelegationCancelRpc.permissions).toEqual(["workspace.write"]);
    expect(teamCollabBotsDelegationNudgeRpc.name).toBe("team_collab.bots.delegation_nudge.request");
    expect(teamCollabBotsDelegationNudgeRpc.permissions).toEqual(["workspace.write"]);

    expect(teamCollabBotsDelegationFetchRpc.input.safeParse({ delegationId: "   " }).success).toBe(
      false,
    );
    expect(
      teamCollabBotsDelegationCancelRpc.input.safeParse({
        delegationId: "del_1",
        actorMemberId: "",
      }).success,
    ).toBe(false);
    expect(
      teamCollabBotsDelegationCancelRpc.input.safeParse({
        delegationId: "del_1",
        actorMemberId: "alice",
        reason: "x".repeat(501),
      }).success,
    ).toBe(false);
    expect(
      teamCollabBotsDelegationNudgeRpc.input.safeParse({
        delegationId: "del_1",
        actorMemberId: "alice",
        message: "x".repeat(1001),
      }).success,
    ).toBe(false);
  });

  it("enforces auth, idempotency, cooldown, secret redaction, and explicit error branches", async () => {
    const teamBot = makeBotDefinition({
      id: "team-worker",
      name: "Team Worker",
      scope: "team",
      ownerMemberId: "alice",
      teamSlug: "core",
      maintainerMemberIds: [],
      primaryAgentId: "ag_team_worker",
    });
    env.botStore.upsertBot(teamBot);
    env.memoryStore.upsertThread({
      threadId: "thr_team_worker",
      botId: teamBot.id,
      agentId: "ag_team_worker",
      title: "Delegated work",
      isPrimary: false,
      createdByMemberId: "alice",
      createdAt: BASE_ISO,
      lastActivityAt: BASE_ISO,
    });
    const task = env.memoryStore.createTask({
      title: "Verify P1a RPCs",
      status: "in_progress",
      ownerBotId: teamBot.id,
      requesterKind: "member",
      requesterId: "alice",
      autoCreated: false,
    });
    const del = env.memoryStore.createDelegation({
      delegationId: "del_rpc_1",
      callerAgentId: "ag_caller",
      callerWorkspaceId: null,
      callerTitle: null,
      botId: teamBot.id,
      botName: teamBot.name,
      botThreadId: "thr_team_worker",
      botAgentId: "ag_team_worker",
      actorMemberId: "alice",
      taskSummary: "Check token sk-secret-summary-1234567890",
      mode: "async",
      status: "running",
      resultSummary: null,
      callbackDelivered: false,
      createdAt: BASE_ISO,
      updatedAt: BASE_ISO,
      completedAt: null,
      taskId: task.taskId,
    });
    env.memoryStore.updateDelegationStatus(del.delegationId, {
      status: "running",
      resultSummary: "Working with Bearer sk-secret-result-1234567890",
      updatedAt: BASE_ISO,
    });

    const sendMessageSpy = vi.fn(async () => ({
      ok: true,
      threadId: "thr_team_worker",
      agentId: "ag_team_worker",
    }));
    const mockRuntime = { sendMessage: sendMessageSpy } as unknown as BotRuntime;

    const coordinator = new BotDelegationCoordinator({
      botStore: env.botStore,
      memoryStore: env.memoryStore,
      botRuntime: mockRuntime,
      getScheduler: () => null,
      getHostId: () => "host-1",
      getRosterMembers: () => env.members,
    });

    // Not found branches
    expect(
      coordinator.fetchDelegationForMember({
        delegationId: "del_missing",
        actorMemberId: "alice",
      }),
    ).toEqual({
      found: false,
      delegation: null,
      task: null,
      canEdit: false,
      canCancel: false,
      canNudge: false,
    });
    expect(
      coordinator.cancelDelegationForMember(
        { delegationId: "del_missing", actorMemberId: "alice" },
        undefined,
      ),
    ).toMatchObject({ ok: false, found: false, canceled: false, alreadyTerminal: false });
    expect(
      await coordinator.nudgeDelegationForMember(
        { delegationId: "del_missing", actorMemberId: "alice" },
        undefined,
      ),
    ).toMatchObject({ ok: false, found: false, action: "not_found" });

    // Outsider cannot view, cancel, or nudge
    expect(() =>
      coordinator.fetchDelegationForMember({
        delegationId: "del_rpc_1",
        actorMemberId: "charlie",
      }),
    ).toThrow(/Permission denied/);
    expect(() =>
      coordinator.cancelDelegationForMember(
        { delegationId: "del_rpc_1", actorMemberId: "charlie" },
        undefined,
      ),
    ).toThrow(/Permission denied/);
    await expect(
      coordinator.nudgeDelegationForMember(
        { delegationId: "del_rpc_1", actorMemberId: "charlie" },
        undefined,
      ),
    ).rejects.toThrow(/Permission denied/);

    // Same-team non-maintainer (bob) can view redacted detail, cannot cancel/nudge
    const bobView = coordinator.fetchDelegationForMember({
      delegationId: "del_rpc_1",
      actorMemberId: "bob",
    });
    expect(bobView.found).toBe(true);
    expect(bobView.canEdit).toBe(false);
    expect(bobView.canCancel).toBe(false);
    expect(bobView.canNudge).toBe(false);
    expect(bobView.delegation?.taskSummary).not.toContain("sk-secret-summary-1234567890");
    expect(bobView.delegation?.resultSummary).not.toContain("sk-secret-result-1234567890");
    expect(bobView.task?.taskId).toBe(task.taskId);

    expect(() =>
      coordinator.cancelDelegationForMember(
        { delegationId: "del_rpc_1", actorMemberId: "bob" },
        undefined,
      ),
    ).toThrow(/Permission denied/);
    await expect(
      coordinator.nudgeDelegationForMember(
        { delegationId: "del_rpc_1", actorMemberId: "bob" },
        undefined,
      ),
    ).rejects.toThrow(/Permission denied/);
    expect(sendMessageSpy).not.toHaveBeenCalled();

    // Owner (alice) fetch shows action flags true
    const aliceView = coordinator.fetchDelegationForMember({
      delegationId: "del_rpc_1",
      actorMemberId: "alice",
    });
    expect(aliceView.canEdit).toBe(true);
    expect(aliceView.canCancel).toBe(true);
    expect(aliceView.canNudge).toBe(true);

    // Failed nudge does NOT arm cooldown
    sendMessageSpy.mockRejectedValueOnce(new Error("Paseo unavailable sk-secret-err-1234567890"));
    const failedNudge = await coordinator.nudgeDelegationForMember(
      { delegationId: "del_rpc_1", actorMemberId: "alice", message: "status?" },
      undefined,
      BASE_MS,
    );
    expect(failedNudge.ok).toBe(false);
    expect(failedNudge.action).toBe("failed");
    expect(failedNudge.delivered).toBe(false);
    expect(failedNudge.error).not.toContain("sk-secret-err-1234567890");

    // Successful nudge arms cooldown
    const okNudge = await coordinator.nudgeDelegationForMember(
      { delegationId: "del_rpc_1", actorMemberId: "alice", message: "please check in" },
      undefined,
      BASE_MS + 1_000,
    );
    expect(okNudge).toMatchObject({ ok: true, found: true, action: "nudged", delivered: true });

    const cooledNudge = await coordinator.nudgeDelegationForMember(
      { delegationId: "del_rpc_1", actorMemberId: "alice" },
      undefined,
      BASE_MS + 5_000,
    );
    expect(cooledNudge.ok).toBe(false);
    expect(cooledNudge.action).toBe("cooldown");
    expect(cooledNudge.retryAfterMs).toBeGreaterThan(0);

    // After cooldown expires, concurrent nudges admit exactly 1 and pass reopenSoftArchived: false
    let releaseSend!: () => void;
    sendMessageSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseSend = () =>
            resolve({ ok: true, threadId: "thr_team_worker", agentId: "ag_team_worker" });
        }),
    );
    const concurrentP = Promise.all([
      coordinator.nudgeDelegationForMember(
        { delegationId: "del_rpc_1", actorMemberId: "alice" },
        undefined,
        BASE_MS + 35_000,
      ),
      coordinator.nudgeDelegationForMember(
        { delegationId: "del_rpc_1", actorMemberId: "alice" },
        undefined,
        BASE_MS + 35_000,
      ),
    ]);
    await Promise.resolve();
    releaseSend();
    const [nudgeA, nudgeB] = await concurrentP;
    const actions = [nudgeA.action, nudgeB.action].sort();
    expect(actions).toEqual(["cooldown", "nudged"]);
    expect(sendMessageSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ reopenSoftArchived: false }),
      undefined,
    );

    // Cancel active delegation: secret in reason is redacted, and returned snapshot
    // does not expose transient callback claim placeholder (callbackDelivered: true, deliveredAt: null)
    let holdCallbackSend!: () => void;
    const slowPaseoStub = {
      agents: {
        ref: () => ({
          send: () =>
            new Promise<void>((resolve) => {
              holdCallbackSend = resolve;
            }),
          refresh: async () => null,
        }),
      },
    } as never;
    const firstCancel = coordinator.cancelDelegationForMember(
      {
        delegationId: "del_rpc_1",
        actorMemberId: "alice",
        reason: "No longer needed sk-secret-cancel-reason-123456",
      },
      slowPaseoStub,
    );
    expect(firstCancel.ok).toBe(true);
    expect(firstCancel.canceled).toBe(true);
    expect(firstCancel.alreadyTerminal).toBe(false);
    expect(firstCancel.delegation?.status).toBe("canceled");
    expect(firstCancel.delegation?.resultSummary).toContain("No longer needed");
    expect(firstCancel.delegation?.resultSummary).not.toContain("sk-secret-cancel-reason-123456");
    expect(firstCancel.delegation?.callbackDelivered).toBe(false);
    expect(firstCancel.delegation?.callbackDeliveredAt).toBeNull();
    holdCallbackSend?.();
    await Promise.resolve();

    // Repeat cancel is idempotent
    const secondCancel = coordinator.cancelDelegationForMember(
      { delegationId: "del_rpc_1", actorMemberId: "alice", reason: "duplicate" },
      undefined,
    );
    expect(secondCancel.ok).toBe(true);
    expect(secondCancel.canceled).toBe(false);
    expect(secondCancel.alreadyTerminal).toBe(true);
    expect(secondCancel.delegation?.resultSummary).toContain("No longer needed");

    // Nudge on terminal delegation returns already_terminal
    const terminalNudge = await coordinator.nudgeDelegationForMember(
      { delegationId: "del_rpc_1", actorMemberId: "alice" },
      undefined,
      BASE_MS + 100_000,
    );
    expect(terminalNudge).toMatchObject({
      ok: false,
      found: true,
      action: "already_terminal",
    });

    coordinator.dispose();
  });
});
