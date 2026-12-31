// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  aggregateBotRuntimeStatus,
  deriveBotThreadRuntimeStatus,
  isIsoAfter,
  resolveBotReaderKey,
} from "../shared/bot-status.js";
import {
  BotRuntimeSummarySchema,
  computeBotDockAlertSummary,
  pickQuickJumpThreads,
  sortBotsByUrgency,
  type BotRuntimeSummary,
  type BotThreadSummary,
} from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

function makeThread(
  overrides: Partial<BotThreadSummary> & { threadId: string; botId?: string },
): BotThreadSummary {
  const botId = overrides.botId ?? "bot-1";
  return {
    botId,
    agentId: `ag_${overrides.threadId}`,
    title: overrides.threadId,
    kind: "human",
    isPrimary: false,
    titleSource: "user",
    createdByMemberId: "jerry",
    createdAt: "2026-12-31T09:00:00.000Z",
    lastActivityAt: "2026-12-31T10:00:00.000Z",
    archivedAt: null,
    archivedReason: null,
    lastTurnStopKind: null,
    lastTurnAsksUser: false,
    lastTurnCompletedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

function makeSummary(overrides: Partial<BotRuntimeSummary> & { id: string }): BotRuntimeSummary {
  return {
    bot: makeBotDefinition({
      id: overrides.id,
      name: overrides.id,
      scope: "team",
      teamSlug: "core",
    }),
    hostId: "host-1",
    avatarDataUri: null,
    status: "idle",
    unreadCount: 0,
    activeThreadCount: 0,
    threads: [],
    canEdit: true,
    ...overrides,
  };
}

describe("shared/bot-status", () => {
  it("resolves reader key by actor, then personal owner, then __guest__", () => {
    expect(resolveBotReaderKey({ scope: "personal", ownerMemberId: "Alice" }, " Bob ")).toBe("bob");
    expect(resolveBotReaderKey({ scope: "personal", ownerMemberId: "Alice" }, null)).toBe("alice");
    expect(resolveBotReaderKey({ scope: "team", ownerMemberId: "Alice" }, "")).toBe("__guest__");
  });

  it("compares ISO timestamps safely across formats", () => {
    expect(isIsoAfter(null, null)).toBe(false);
    expect(isIsoAfter("2026-12-31T10:00:00.000Z", null)).toBe(true);
    expect(isIsoAfter("2026-12-31T10:00:00.000Z", "2026-12-31T10:00:00.000Z")).toBe(false);
    expect(isIsoAfter("2026-12-31T18:00:01+08:00", "2026-12-31T10:00:00.000Z")).toBe(true);
  });

  it("resolves normal completed human turns to unread (rule 1a) and clears on read", () => {
    const unread = deriveBotThreadRuntimeStatus({
      threadKind: "human",
      pendingPermissions: 0,
      isLiveRunning: false,
      isLiveError: false,
      lastTurnCompletedAt: "2026-12-31T10:00:00.000Z",
      lastTurnStopKind: "completed",
      lastTurnAsksUser: false,
      lastReadAt: null,
    });
    expect(unread).toEqual({
      runtimeStatus: "unread",
      needsReply: false,
      isCompletedUnread: true,
      countsAsUnread: true,
    });

    const cleared = deriveBotThreadRuntimeStatus({
      threadKind: "human",
      pendingPermissions: 0,
      isLiveRunning: false,
      isLiveError: false,
      lastTurnCompletedAt: "2026-12-31T10:00:00.000Z",
      lastTurnStopKind: "completed",
      lastTurnAsksUser: false,
      lastReadAt: "2026-12-31T10:00:00.000Z",
    });
    expect(cleared).toEqual({
      runtimeStatus: "idle",
      needsReply: false,
      isCompletedUnread: false,
      countsAsUnread: false,
    });
  });

  it("does not raise unread on normal completed schedule or delegation turns", () => {
    const sched = deriveBotThreadRuntimeStatus({
      threadKind: "schedule",
      pendingPermissions: 0,
      isLiveRunning: false,
      isLiveError: false,
      lastTurnCompletedAt: "2026-12-31T10:00:00.000Z",
      lastTurnStopKind: "completed",
      lastTurnAsksUser: false,
      lastReadAt: null,
    });
    expect(sched.runtimeStatus).toBe("idle");
    expect(sched.countsAsUnread).toBe(false);

    const del = deriveBotThreadRuntimeStatus({
      threadKind: "delegation",
      pendingPermissions: 0,
      isLiveRunning: false,
      isLiveError: false,
      lastTurnCompletedAt: "2026-12-31T10:00:00.000Z",
      lastTurnStopKind: "completed",
      lastTurnAsksUser: false,
      lastReadAt: null,
    });
    expect(del.runtimeStatus).toBe("idle");
    expect(del.countsAsUnread).toBe(false);
  });

  it("splits delegation input waits into delegation_waiting while preserving waiting_permission", () => {
    const delAsk = deriveBotThreadRuntimeStatus({
      threadKind: "delegation",
      pendingPermissions: 0,
      isLiveRunning: false,
      isLiveError: false,
      lastTurnCompletedAt: "2026-12-31T10:00:00.000Z",
      lastTurnStopKind: "asks_user",
      lastTurnAsksUser: true,
      lastReadAt: null,
    });
    expect(delAsk).toEqual({
      runtimeStatus: "delegation_waiting",
      needsReply: false,
      isCompletedUnread: true,
      countsAsUnread: false,
    });

    const delLiveQuestion = deriveBotThreadRuntimeStatus({
      threadKind: "delegation",
      pendingPermissions: 0,
      requiresAttention: true,
      attentionReason: "question",
      isLiveRunning: false,
      isLiveError: false,
      lastReadAt: null,
    });
    expect(delLiveQuestion.runtimeStatus).toBe("delegation_waiting");
    expect(delLiveQuestion.needsReply).toBe(false);
    expect(delLiveQuestion.countsAsUnread).toBe(false);

    const delPerm = deriveBotThreadRuntimeStatus({
      threadKind: "delegation",
      pendingPermissions: 1,
      isLiveRunning: false,
      isLiveError: false,
      lastTurnCompletedAt: "2026-12-31T10:00:00.000Z",
      lastTurnAsksUser: true,
      lastReadAt: null,
    });
    expect(delPerm.runtimeStatus).toBe("waiting_permission");
    expect(delPerm.needsReply).toBe(false);

    const delReadByHuman = deriveBotThreadRuntimeStatus({
      threadKind: "delegation",
      pendingPermissions: 0,
      isLiveRunning: false,
      isLiveError: false,
      lastTurnCompletedAt: "2026-12-31T10:00:00.000Z",
      lastTurnStopKind: "asks_user",
      lastTurnAsksUser: true,
      lastReadAt: "2026-12-31T10:05:00.000Z",
    });
    expect(delReadByHuman.runtimeStatus).toBe("delegation_waiting");
    expect(delReadByHuman.needsReply).toBe(false);
    expect(delReadByHuman.countsAsUnread).toBe(false);
  });

  it("handles legacy asks_user without lastTurnCompletedAt and live attention signals", () => {
    const unacked = deriveBotThreadRuntimeStatus({
      threadKind: "human",
      pendingPermissions: 0,
      isLiveRunning: false,
      isLiveError: false,
      lastTurnCompletedAt: null,
      lastTurnAsksUser: true,
      lastReadAt: null,
    });
    expect(unacked.runtimeStatus).toBe("needs_input");
    expect(unacked.needsReply).toBe(true);

    const acked = deriveBotThreadRuntimeStatus({
      threadKind: "human",
      pendingPermissions: 0,
      isLiveRunning: false,
      isLiveError: false,
      lastTurnCompletedAt: null,
      lastTurnAsksUser: true,
      lastReadAt: "2026-12-31T10:01:00.000Z",
    });
    expect(acked.runtimeStatus).toBe("idle");

    const liveInput = deriveBotThreadRuntimeStatus({
      threadKind: "human",
      pendingPermissions: 0,
      requiresAttention: true,
      attentionReason: "input",
      isLiveRunning: false,
      isLiveError: false,
      lastReadAt: "2026-12-31T10:01:00.000Z",
    });
    expect(liveInput.runtimeStatus).toBe("needs_input");
    expect(liveInput.needsReply).toBe(true);
  });

  it("applies canonical aggregate priority order and optional pausePrecedesActiveSignals", () => {
    const base = {
      hasPermission: false,
      hasRunning: false,
      hasNeedsInput: false,
      hasError: false,
      hasDelegationWaiting: false,
      hasUnread: false,
      pendingEvolutionCount: 0,
      pausedByGuardrail: false,
    };

    expect(
      aggregateBotRuntimeStatus({
        ...base,
        hasPermission: true,
        hasRunning: true,
        hasNeedsInput: true,
      }),
    ).toBe("waiting_permission");
    expect(
      aggregateBotRuntimeStatus({
        ...base,
        hasRunning: true,
        hasNeedsInput: true,
        hasUnread: true,
      }),
    ).toBe("running");
    expect(
      aggregateBotRuntimeStatus({
        ...base,
        hasNeedsInput: true,
        hasError: true,
        hasDelegationWaiting: true,
      }),
    ).toBe("needs_input");
    expect(
      aggregateBotRuntimeStatus({
        ...base,
        hasError: true,
        hasDelegationWaiting: true,
        hasUnread: true,
      }),
    ).toBe("error");
    expect(
      aggregateBotRuntimeStatus({
        ...base,
        hasDelegationWaiting: true,
        hasUnread: true,
        pendingEvolutionCount: 2,
      }),
    ).toBe("delegation_waiting");
    expect(aggregateBotRuntimeStatus({ ...base, pendingEvolutionCount: 1 })).toBe("unread");
    expect(aggregateBotRuntimeStatus({ ...base, pausedByGuardrail: true, hasRunning: true })).toBe(
      "running",
    );
    expect(
      aggregateBotRuntimeStatus({
        ...base,
        pausedByGuardrail: true,
        hasRunning: true,
        pausePrecedesActiveSignals: true,
      }),
    ).toBe("paused");
    expect(aggregateBotRuntimeStatus({ ...base, pausedByGuardrail: true })).toBe("paused");
    expect(aggregateBotRuntimeStatus(base)).toBe("idle");
  });

  it("excludes delegation_waiting from dock intervention/unread alerts and ranks it after running", () => {
    const delBot = makeSummary({
      id: "bot-del",
      status: "delegation_waiting",
      delegationWaitingCount: 1,
      threads: [
        makeThread({
          threadId: "thr-del",
          botId: "bot-del",
          kind: "delegation",
          liveStatus: "delegation_waiting",
          unread: true,
        }),
      ],
    });
    const runBot = makeSummary({ id: "bot-run", status: "running" });
    const pausedBot = makeSummary({ id: "bot-paused", status: "paused" });
    const replyBot = makeSummary({ id: "bot-reply", status: "needs_input", needsInputCount: 1 });

    const alert = computeBotDockAlertSummary([delBot]);
    expect(alert.interventionCount).toBe(0);
    expect(alert.unreadMessageCount).toBe(0);
    expect(alert.totalAttentionCount).toBe(0);

    const parsed = BotRuntimeSummarySchema.parse(delBot);
    expect(parsed.status).toBe("delegation_waiting");
    expect(parsed.delegationWaitingCount).toBe(1);

    const sorted = sortBotsByUrgency([pausedBot, delBot, runBot, replyBot], [], []);
    expect(sorted.map((b) => b.bot.id)).toEqual(["bot-reply", "bot-run", "bot-del", "bot-paused"]);

    const quick = pickQuickJumpThreads([
      makeThread({ threadId: "t-primary", isPrimary: true, liveStatus: "idle" }),
      makeThread({
        threadId: "t-del",
        kind: "delegation",
        liveStatus: "delegation_waiting",
        unread: true,
      }),
      makeThread({ threadId: "t-run", liveStatus: "running" }),
    ]);
    expect(quick.map((t) => t.threadId)).toEqual(["t-run", "t-del", "t-primary"]);
  });
});
