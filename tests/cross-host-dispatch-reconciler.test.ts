import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotStore } from "../server/bot-store.js";
import { RemoteDispatchReconciler } from "../server/remote-dispatch-reconciler.js";
import { SecretStore } from "../server/secret-store.js";
import { UsageLedger } from "../server/usage-ledger.js";
import { REMOTE_STATE_UNKNOWN_PREFIX } from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function setupHarness() {
  const dataDir = makeTempDir("team-collab-remote-rec-");
  const botStore = new BotStore({ dataDir });
  const memoryStore = new BotMemoryStore(botStore);
  const secretStore = new SecretStore({ dataDir });
  const usageLedger = new UsageLedger({ dataDir });
  const bot = makeBotDefinition({ id: "bot-cto", ownerMemberId: "alice" });
  botStore.upsertBot(bot);

  const runtime = new BotRuntime({
    botStore,
    memoryStore,
    secretStore,
    usageLedger,
    getHostId: () => "m4",
    getRosterMembers: () => [],
  });

  const task = memoryStore.createTask({
    title: "Remote verify task",
    ownerBotId: "bot-cto",
    requesterKind: "member",
    requesterId: "alice",
  });

  return { dataDir, botStore, memoryStore, usageLedger, runtime, task };
}

describe("RemoteDispatchReconciler & local orphan sweep isolation", () => {
  it("skips remote dispatches in local sweepOrphanRunningDispatches", async () => {
    const { memoryStore, runtime, usageLedger } = setupHarness();
    const dsp = memoryStore.createBotDispatch({
      dispatchId: "dsp_remote_keep",
      sourceBotId: "bot-cto",
      targetAgentId: "ag_remote_1",
      workspaceId: "ws_remote_1",
      targetServerId: "ez-dev1",
      originServerId: "m4",
      action: "create",
      createdAt: "2026-12-30T00:00:00.000Z",
    });

    const localPaseo = {
      agents: {
        list: async () => ({ items: [] }),
        ref: () => ({ refresh: async () => null, current: () => null }),
      },
    } as never;

    const sweepRes = await runtime.sweepOrphanRunningDispatches(localPaseo, Date.now(), {
      liveMap: new Map(),
    });
    expect(sweepRes.scanned).toBe(0);
    expect(memoryStore.getBotDispatch(dsp.dispatchId)?.status).toBe("running");

    runtime.dispose();
    memoryStore.close();
    usageLedger.close();
  });

  it("ignores conservative settled hints while remote agent is running and never calls timeline.refetch on closed/null", async () => {
    const { memoryStore, runtime, usageLedger } = setupHarness();
    const dspRunning = memoryStore.createBotDispatch({
      dispatchId: "dsp_still_running",
      sourceBotId: "bot-cto",
      targetAgentId: "ag_r1",
      targetServerId: "ez-dev1",
      originServerId: "m4",
      action: "create",
      createdAt: "2026-12-30T00:00:00.000Z",
    });
    const dspClosed = memoryStore.createBotDispatch({
      dispatchId: "dsp_closed_no_refetch",
      sourceBotId: "bot-cto",
      targetAgentId: "ag_r2",
      targetServerId: "ez-dev1",
      originServerId: "m4",
      action: "create",
      createdAt: "2026-12-30T00:00:00.000Z",
    });
    const dspNull = memoryStore.createBotDispatch({
      dispatchId: "dsp_null_no_refetch",
      sourceBotId: "bot-cto",
      targetAgentId: "ag_r3",
      targetServerId: "ez-dev1",
      originServerId: "m4",
      action: "create",
      createdAt: "2026-12-30T00:00:00.000Z",
    });

    const refetchClosed = vi.fn(async () => ({ items: [] }));
    const refetchNull = vi.fn(async () => ({ items: [] }));
    const dispose = vi.fn(async () => {});

    const paseo = {
      hosts: {
        client: async () => ({
          agents: {
            ref: (id: string) => {
              if (id === "ag_r1") {
                return {
                  refresh: async () => ({ id, status: "running", activeTurn: { id: "t1" } }),
                  timeline: { refetch: vi.fn() },
                };
              }
              if (id === "ag_r2") {
                return {
                  refresh: async () => ({
                    id,
                    status: "closed",
                    lastActivityAt: "2026-12-30T00:00:00.000Z",
                  }),
                  timeline: { refetch: refetchClosed },
                };
              }
              return {
                refresh: async () => ({ id, status: null }),
                timeline: { refetch: refetchNull },
              };
            },
          },
          dispose,
        }),
      },
    } as never;

    const reconciler = new RemoteDispatchReconciler({
      memoryStore,
      usageLedger,
      getPaseo: () => paseo,
      evaluateTimelineForDispatch: (d, page, last) =>
        runtime.evaluateRemoteDispatchTimeline(d, page, last),
      isWithinClosedGrace: (d, last, now) =>
        runtime.isRemoteDispatchWithinClosedGrace(d, last, now),
      markDispatchPaused: (id) => runtime.markRemoteDispatchPaused(id),
      clearDispatchPaused: (id) => runtime.clearRemoteDispatchPaused(id),
      onVerifiedCompleted: async () => {
        throw new Error("must not complete");
      },
      onVerifiedTerminal: async (p) => runtime.settleRemoteDispatchTerminal(p),
      maxConsecutiveFailures: 5,
    });

    reconciler.notifyHint(dspRunning.dispatchId, paseo);
    await new Promise((r) => setTimeout(r, 20));
    expect(memoryStore.getBotDispatch(dspRunning.dispatchId)?.status).toBe("running");
    expect(memoryStore.getBotDispatch(dspClosed.dispatchId)?.status).toBe("closed");
    expect(memoryStore.getBotDispatch(dspNull.dispatchId)?.status).toBe("running");
    expect(refetchClosed).not.toHaveBeenCalled();
    expect(refetchNull).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalled();

    reconciler.dispose();
    runtime.dispose();
    memoryStore.close();
    usageLedger.close();
  });

  it("retries unreachable remote host and settles as failed [remote_state_unknown] (never completed)", async () => {
    const { memoryStore, runtime, usageLedger } = setupHarness();
    const dsp = memoryStore.createBotDispatch({
      dispatchId: "dsp_unreachable",
      sourceBotId: "bot-cto",
      targetAgentId: "ag_down",
      targetServerId: "ez-dev1",
      originServerId: "m4",
      action: "create",
      notifyOnComplete: false,
      createdAt: "2026-12-30T00:00:00.000Z",
    });

    const paseo = {
      hosts: {
        client: async () => {
          throw new Error("ECONNREFUSED");
        },
      },
    } as never;

    const reconciler = new RemoteDispatchReconciler({
      memoryStore,
      usageLedger,
      getPaseo: () => paseo,
      evaluateTimelineForDispatch: (d, page, last) =>
        runtime.evaluateRemoteDispatchTimeline(d, page, last),
      isWithinClosedGrace: (d, last, now) =>
        runtime.isRemoteDispatchWithinClosedGrace(d, last, now),
      markDispatchPaused: (id) => runtime.markRemoteDispatchPaused(id),
      clearDispatchPaused: (id) => runtime.clearRemoteDispatchPaused(id),
      onVerifiedCompleted: async () => {
        throw new Error("must never fabricate completed");
      },
      onVerifiedTerminal: async (p) => runtime.settleRemoteDispatchTerminal(p),
      maxConsecutiveFailures: 2,
    });

    const baseMs = Date.parse("2026-12-30T00:05:00.000Z");
    await reconciler.reconcileOnce(paseo, baseMs);
    expect(memoryStore.getBotDispatch(dsp.dispatchId)?.status).toBe("running");

    await reconciler.reconcileOnce(paseo, baseMs + 60_000);
    const final = memoryStore.getBotDispatch(dsp.dispatchId);
    expect(final?.status).toBe("failed");
    expect(final?.resultSummary?.startsWith(REMOTE_STATE_UNKNOWN_PREFIX)).toBe(true);
    const audits = usageLedger.queryAuditEvents({ limit: 20 }).events;
    expect(audits.some((e) => e.action === "bot.dispatch_agent.remote_verify_unknown")).toBe(true);

    reconciler.dispose();
    runtime.dispose();
    memoryStore.close();
    usageLedger.close();
  });

  it("settles verified idle turn as completed, triggers callback hook, and ingests SCORE line", async () => {
    const { memoryStore, runtime, usageLedger, task } = setupHarness();
    const dsp = memoryStore.createBotDispatch({
      dispatchId: "dsp_score_ok",
      sourceBotId: "bot-cto",
      targetAgentId: "ag_ok",
      targetServerId: "ez-dev1",
      originServerId: "m4",
      action: "create",
      taskId: task.taskId,
      recipeId: "code-review",
      recipeVersion: "v2",
      notifyOnComplete: false,
      createdAt: "2026-12-30T00:00:00.000Z",
    });

    const onVerifiedCompleted = vi.fn(async (params) => {
      await runtime.handleDispatchedAgentTurnAfter({
        agentId: params.dispatch.targetAgentId,
        dispatchId: params.dispatch.dispatchId,
        workspaceId: params.dispatch.workspaceId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultSummary: params.resultSummary,
        prUrl: params.prUrl,
        changedFiles: params.changedFiles,
        turnId: params.turnId,
        paseo: params.paseo,
        nowMs: params.nowMs,
      });
    });

    const paseo = {
      hosts: {
        client: async () => ({
          agents: {
            ref: () => ({
              refresh: async () => ({
                id: "ag_ok",
                status: "idle",
                activeTurn: null,
                lastActivityAt: "2026-12-30T00:01:00.000Z",
              }),
              timeline: {
                refetch: async () => ({
                  entries: [
                    {
                      type: "user_message",
                      turnId: "turn_1",
                      text: "review PR",
                      timestamp: "2026-12-30T00:00:10.000Z",
                    },
                    {
                      type: "assistant_message",
                      turnId: "turn_1",
                      text: "All checks passed.\nSCORE: code-review@v2 | pass | 92 | miss=none",
                      timestamp: "2026-12-30T00:01:00.000Z",
                    },
                  ],
                }),
              },
            }),
          },
          dispose: async () => {},
        }),
      },
    } as never;

    const reconciler = new RemoteDispatchReconciler({
      memoryStore,
      usageLedger,
      getPaseo: () => paseo,
      evaluateTimelineForDispatch: (d, page, last) =>
        runtime.evaluateRemoteDispatchTimeline(d, page, last),
      isWithinClosedGrace: (d, last, now) =>
        runtime.isRemoteDispatchWithinClosedGrace(d, last, now),
      markDispatchPaused: (id) => runtime.markRemoteDispatchPaused(id),
      clearDispatchPaused: (id) => runtime.clearRemoteDispatchPaused(id),
      onVerifiedCompleted,
      onVerifiedTerminal: async (p) => runtime.settleRemoteDispatchTerminal(p),
    });

    const res = await reconciler.reconcileOnce(paseo, Date.parse("2026-12-30T00:02:00.000Z"));
    expect(res.completed).toBe(1);
    expect(onVerifiedCompleted).toHaveBeenCalledTimes(1);

    const updated = memoryStore.getBotDispatch(dsp.dispatchId);
    expect(updated?.status).toBe("completed");
    expect(updated?.reviewScore).toBe(92);
    expect(updated?.reviewOutcome).toBe("pass");

    reconciler.dispose();
    runtime.dispose();
    memoryStore.close();
    usageLedger.close();
  });
});
