// @vitest-environment node
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  handleAgentTurnAfter,
  parseOptionalTurnDurationMs,
  parseOptionalTurnTimestampMs,
  resolveTurnTiming,
  type AgentTurnAfterContext,
  type AgentTurnAfterDeps,
  type AgentTurnAfterPayload,
} from "../server/agent-turn-after.js";
import { BotNotifier } from "../server/bot-notifier.js";
import { BotScheduler } from "../server/bot-scheduler.js";
import {
  captureReadonlyBaseline,
  clearDispatchToolCallBudget,
  clearReadonlyViolationDedup,
  evaluateReadonlyDispatchPermissionGuard,
  recordObservedTurnToolCalls,
  verifyReadonlyWorkingTree,
} from "../server/dispatch-guards.js";
import { ModelRouter } from "../server/model-router.js";
import type { SecretStore } from "../server/secret-store.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  pickLatestReadonlyBaseline,
  TEAM_COLLAB_BOT_ID_META_KEY,
  TEAM_COLLAB_BOT_THREAD_ID_META_KEY,
  TEAM_COLLAB_INTERNAL_META_KEY,
  TEAM_COLLAB_INTERNAL_OPTIMIZER_VALUE,
  TEAM_COLLAB_ROUTING_META_KEY,
} from "../shared/contracts.js";
import { TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY } from "../shared/model-routing.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

function makeTimelineForTurn(params: {
  turnId: string;
  prompt?: string;
  assistantText?: string;
  prUrl?: string;
  errorMessage?: string;
}) {
  const entries: Array<{ turnId: string; item: Record<string, unknown> }> = [
    {
      turnId: params.turnId,
      item: {
        type: "user_message",
        text: params.prompt ?? "Run task",
      },
    },
  ];
  if (params.prUrl) {
    entries.push({
      turnId: params.turnId,
      item: {
        type: "tool_call",
        callId: "c_pr",
        name: "bash",
        status: "completed",
        error: null,
        detail: {
          type: "shell",
          command: "gh pr create --title 'PR'",
          output: params.prUrl,
          exitCode: 0,
        },
      },
    });
  }
  if (params.assistantText !== undefined) {
    entries.push({
      turnId: params.turnId,
      item: {
        type: "assistant_message",
        text: params.assistantText,
      },
    });
  }
  if (params.errorMessage) {
    entries.push({
      turnId: params.turnId,
      item: {
        type: "error",
        message: params.errorMessage,
      },
    });
  }
  return {
    entries,
    pageInfo: { hasMore: false },
  };
}

function createDepsHarness(overrides?: Partial<AgentTurnAfterDeps>) {
  const calls: string[] = [];
  const turnStartedAtMsByKey = new Map<string, number>();
  const servicePaseo = { tag: "service-paseo" } as unknown as AgentTurnAfterContext["paseo"];
  const contextPaseo = {
    tag: "context-paseo",
    agents: {
      ref: vi.fn(() => ({
        refresh: vi.fn().mockResolvedValue({
          agent: {
            provider: "codex",
            model: "gpt-5",
            title: "Snap Title",
            labels: {},
            metadata: {},
            lastUsage: { inputTokens: 10, outputTokens: 20 },
          },
        }),
        current: vi.fn().mockReturnValue(null),
      })),
    },
  } as unknown as AgentTurnAfterContext["paseo"];

  const deps: AgentTurnAfterDeps = {
    resolveServicePaseo: vi.fn(() => servicePaseo),
    capturePaseo: vi.fn(() => {
      calls.push("capturePaseo");
    }),
    fetchTimelineForTurn: vi.fn(async (_handle, turnId) => {
      calls.push("fetchTimelineForTurn");
      return makeTimelineForTurn({
        turnId: turnId ?? "turn_1",
        prompt: "Implement PR-E",
        assistantText: "Done implementing PR-E.",
      });
    }),
    fetchWorkspaceSnapshot: vi.fn(async () => {
      calls.push("fetchWorkspaceSnapshot");
      return {
        id: "ws_1",
        name: "ws-main",
        title: "Workspace Main",
        projectName: "team-collab",
        labels: [],
        workspaceDirectory: "/repo",
        projectRootPath: "/repo",
        branch: "main",
        metadata: {},
      };
    }),
    ensureHostIdentity: vi.fn(async () => {
      calls.push("ensureHostIdentity");
      return { hostId: "host_1", hostLabel: "Host One" };
    }),
    getCachedHostId: vi.fn(() => "host_1"),
    getCachedSettings: vi.fn(() => DEFAULT_TEAM_COLLAB_SETTINGS),
    getCachedSoundSettingsRevision: vi.fn(() => "rev_1"),
    getWorkspaceSoundMeta: vi.fn(() => undefined),
    turnStartedAtMsByKey,
    markSnapshotBriefsDirty: vi.fn(() => {
      calls.push("markSnapshotBriefsDirty");
    }),
    invalidateSnapshotCache: vi.fn(() => {
      calls.push("invalidateSnapshotCache");
    }),
    recordObservedTurnToolCalls: vi.fn(() => {
      calls.push("recordObservedTurnToolCalls");
      return {
        count: 0,
        turnCount: 0,
        exceeded: false,
        softExceeded: false,
        shouldAbort: false,
      };
    }),
    routingFailover: {
      onTurnEnd: vi.fn(() => {
        calls.push("routingFailover.onTurnEnd");
        return false;
      }),
    },
    botTaskService: {
      hasLinkedTaskForAgent: vi.fn(() => false),
      handleLinkedAgentTurnAfter: vi.fn(async () => {
        calls.push("botTaskService.handleLinkedAgentTurnAfter");
      }),
    },
    triageMonitor: {
      markAgentLive: vi.fn(() => {
        calls.push("triageMonitor.markAgentLive");
      }),
      clearLiveIssueForAgent: vi.fn(() => {
        calls.push("triageMonitor.clearLiveIssueForAgent");
      }),
      consumeRecentUserInterrupt: vi.fn(() => {
        calls.push("triageMonitor.consumeRecentUserInterrupt");
        return false;
      }),
      evaluateAndNotifyBudgets: vi.fn(() => {
        calls.push("triageMonitor.evaluateAndNotifyBudgets");
      }),
      bumpRevision: vi.fn(() => {
        calls.push("triageMonitor.bumpRevision");
        return "rev_next";
      }),
    },
    attributionGuard: {
      resolveAgentEffectiveOwner: vi.fn(async () => {
        calls.push("attributionGuard.resolveAgentEffectiveOwner");
        return {
          owner: {
            kind: "member" as const,
            id: "alice",
            name: "Alice",
            email: "alice@example.com",
            assignedAt: "2026-12-01T00:00:00.000Z",
          },
          workspaceId: "ws_1",
          cwd: "/repo",
        };
      }),
      handleAgentTurnAfterReloadIfNeeded: vi.fn(async () => {
        calls.push("attributionGuard.handleAgentTurnAfterReloadIfNeeded");
        return false;
      }),
    },
    botMemoryStore: {
      getThreadByAgentId: vi.fn(() => null),
      listThreads: vi.fn(() => []),
      recordThreadTurnCompletion: vi.fn(() => {
        calls.push("botMemoryStore.recordThreadTurnCompletion");
        return null;
      }),
      getThread: vi.fn(() => null),
      appendLearnedPreferenceIfNovel: vi.fn(() => ({ appended: false, relPath: "" })),
      deliveryGate: {
        claimEmittedPrEvent: vi.fn(() => {
          calls.push("deliveryGate.claimEmittedPrEvent");
          return true;
        }),
      },
    },
    botStore: {
      getBot: vi.fn(() => null),
      upsertBot: vi.fn(),
    },
    secretStore: {
      getEffectiveRoster: vi.fn(() => []),
    },
    usageLedger: {
      registerRepoDirectory: vi.fn(() => {
        calls.push("usageLedger.registerRepoDirectory");
      }),
      recordTurnEnd: vi.fn(() => {
        calls.push("usageLedger.recordTurnEnd");
      }),
      recordAuditEvent: vi.fn(() => {
        calls.push("usageLedger.recordAuditEvent");
        return {} as ReturnType<UsageLedger["recordAuditEvent"]>;
      }),
    },
    gitConfigurator: {
      inspectGitDirectory: vi.fn(async () => {
        calls.push("gitConfigurator.inspectGitDirectory");
        return { isGitRepo: true, currentBranch: "main" } as Awaited<
          ReturnType<AgentTurnAfterDeps["gitConfigurator"]["inspectGitDirectory"]>
        >;
      }),
      listRemoteUrls: vi.fn(async () => []),
    },
    modelRouter: {
      getActiveRouting: vi.fn(() => null),
    },
    circuitBreaker: {
      recordSuccess: vi.fn(() => {
        calls.push("circuitBreaker.recordSuccess");
      }),
      recordFailure: vi.fn(() => {
        calls.push("circuitBreaker.recordFailure");
        return null;
      }),
    },
    botRuntime: {
      rolloverThreadForProviderRelay: vi.fn(async () => {
        calls.push("botRuntime.rolloverThreadForProviderRelay");
        return { relayed: false as const };
      }),
      relayDispatchedChildAgent: vi.fn(async () => {
        calls.push("botRuntime.relayDispatchedChildAgent");
        return { relayed: false as const };
      }),
      maybeAutoNameThreadFromMessage: vi.fn(async () => {
        calls.push("botRuntime.maybeAutoNameThreadFromMessage");
        return null;
      }),
      maybeAdoptHostThreadTitle: vi.fn(() => {
        calls.push("botRuntime.maybeAdoptHostThreadTitle");
        return null;
      }),
      handleScheduledRunTurnAfter: vi.fn(async () => {
        calls.push("botRuntime.handleScheduledRunTurnAfter");
        return { settledRunId: null, notified: false };
      }),
      handleDispatchedAgentTurnAfter: vi.fn(async () => {
        calls.push("botRuntime.handleDispatchedAgentTurnAfter");
      }),
    },
    botDelegation: {
      handleBotTurnAfter: vi.fn(async () => {
        calls.push("botDelegation.handleBotTurnAfter");
      }),
      handleCallerTurnAfter: vi.fn(async () => {
        calls.push("botDelegation.handleCallerTurnAfter");
      }),
      clearTurnMutatedTasks: vi.fn(() => {
        calls.push("botDelegation.clearTurnMutatedTasks");
      }),
    },
    botScheduler: {
      evaluatePostTurnBudget: vi.fn(async () => {
        calls.push("botScheduler.evaluatePostTurnBudget");
        return false;
      }),
      handlePluginEvent: vi.fn(async () => {
        calls.push("botScheduler.handlePluginEvent");
        return [];
      }),
    },
    soundAlertHub: {
      emitTurnStopAlert: vi.fn(() => {
        calls.push("soundAlertHub.emitTurnStopAlert");
        return null;
      }),
    },
    namingManager: {
      isInternalAgent: vi.fn(() => false),
      handleAgentTurnPrompt: vi.fn(() => {
        calls.push("namingManager.handleAgentTurnPrompt");
      }),
    },
    routingEscalation: {
      handleOuterTaskTurnOutcome: vi.fn(async () => {
        calls.push("routingEscalation.handleOuterTaskTurnOutcome");
      }),
    },
    now: () => 1_700_000_010_000,
    ...overrides,
  };

  const context: AgentTurnAfterContext = {
    paseo: contextPaseo,
    signal: new AbortController().signal,
  };

  return { deps, calls, context, servicePaseo, contextPaseo, turnStartedAtMsByKey };
}

function makePayload(overrides?: Partial<AgentTurnAfterPayload>): AgentTurnAfterPayload {
  return {
    agent: {
      id: "ag_1",
      workspaceId: "ws_1",
      parentAgentId: null,
      cwd: "/repo",
      title: "Agent One",
      provider: "codex",
      background: false,
      metadata: {},
    } as NonNullable<AgentTurnAfterPayload["agent"]>,
    turnId: "turn_1",
    outcome: { kind: "completed" },
    ...overrides,
  };
}

describe("server/agent-turn-after.ts", () => {
  it("early-exits for missing, internal optimizer, decision proxy, and naming-internal agents without hitting downstream deps", async () => {
    const cases: AgentTurnAfterPayload[] = [
      {
        agent: undefined,
        turnId: "t0",
        outcome: { kind: "completed" },
      } as unknown as AgentTurnAfterPayload,
      makePayload({
        agent: {
          ...makePayload().agent!,
          metadata: { [TEAM_COLLAB_INTERNAL_META_KEY]: TEAM_COLLAB_INTERNAL_OPTIMIZER_VALUE },
        },
      }),
      makePayload({
        agent: {
          ...makePayload().agent!,
          metadata: { [TEAM_COLLAB_INTERNAL_META_KEY]: "decision-proxy" },
        },
      }),
    ];

    for (const payload of cases) {
      const h = createDepsHarness();
      await handleAgentTurnAfter(payload, h.context, h.deps);
      expect(h.calls).toEqual([]);
    }

    const namingInternal = createDepsHarness({
      namingManager: {
        isInternalAgent: vi.fn(() => true),
        handleAgentTurnPrompt: vi.fn(),
      },
    });
    await handleAgentTurnAfter(makePayload(), namingInternal.context, namingInternal.deps);
    expect(namingInternal.calls).toEqual([]);
  });

  it("handles non-bot background agent via linked task hook only and skips full settlement pipeline", async () => {
    const h = createDepsHarness();
    vi.mocked(h.deps.botTaskService.hasLinkedTaskForAgent).mockReturnValue(true);

    await handleAgentTurnAfter(
      makePayload({
        agent: { ...makePayload().agent!, background: true },
        outcome: { kind: "failed", error: { message: "boom" } } as AgentTurnAfterPayload["outcome"],
      }),
      h.context,
      h.deps,
    );

    expect(h.calls).toEqual([
      "routingFailover.onTurnEnd",
      "botTaskService.handleLinkedAgentTurnAfter",
    ]);
    expect(h.deps.botTaskService.handleLinkedAgentTurnAfter).toHaveBeenCalledWith({
      agentId: "ag_1",
      workspaceId: "ws_1",
      outcomeKind: "failed",
      paseo: h.servicePaseo,
    });
  });

  it("resolves turn timing precedence and clears exact and __active__ keys", () => {
    expect(parseOptionalTurnTimestampMs(1234.6)).toBe(1235);
    expect(parseOptionalTurnTimestampMs("invalid")).toBeUndefined();
    expect(parseOptionalTurnDurationMs(456.4)).toBe(456);
    expect(parseOptionalTurnDurationMs(-1)).toBeNull();

    const map = new Map<string, number>([
      ["ag_1:t1", 1000],
      ["ag_1:__active__", 500],
    ]);
    const fromDuration = resolveTurnTiming({
      payload: {
        ...makePayload({ turnId: "t1" }),
        durationMs: 250,
        startedAt: 900,
      } as AgentTurnAfterPayload,
      agentId: "ag_1",
      turnId: "t1",
      turnStartedAtMsByKey: map,
      nowMs: 2000,
    });
    expect(fromDuration).toEqual({
      turnDurationMs: 250,
      explicitTurnDurationMs: 250,
      explicitTurnStartMs: 900,
      recordedStartMs: 1000,
    });
    expect(map.size).toBe(0);

    map.set("ag_1:__active__", 1200);
    const fromMap = resolveTurnTiming({
      payload: makePayload({ turnId: "t2" }),
      agentId: "ag_1",
      turnId: "t2",
      turnStartedAtMsByKey: map,
      nowMs: 2000,
    });
    expect(fromMap).toEqual({
      turnDurationMs: 800,
      explicitTurnDurationMs: null,
      explicitTurnStartMs: undefined,
      recordedStartMs: 1200,
    });
    expect(map.size).toBe(0);
  });

  it("executes normal human turn settlement steps in exact order", async () => {
    const h = createDepsHarness();
    vi.mocked(h.deps.botTaskService.hasLinkedTaskForAgent).mockReturnValue(true);

    await handleAgentTurnAfter(makePayload(), h.context, h.deps);

    expect(h.calls).toEqual([
      "routingFailover.onTurnEnd",
      "triageMonitor.markAgentLive",
      "triageMonitor.clearLiveIssueForAgent",
      "triageMonitor.consumeRecentUserInterrupt",
      "fetchTimelineForTurn",
      "capturePaseo",
      "attributionGuard.resolveAgentEffectiveOwner",
      "usageLedger.registerRepoDirectory",
      "gitConfigurator.inspectGitDirectory",
      "circuitBreaker.recordSuccess",
      "usageLedger.recordTurnEnd",
      "botDelegation.handleCallerTurnAfter",
      "triageMonitor.evaluateAndNotifyBudgets",
      "fetchWorkspaceSnapshot",
      "ensureHostIdentity",
      "soundAlertHub.emitTurnStopAlert",
      "triageMonitor.bumpRevision",
      "markSnapshotBriefsDirty",
      "botRuntime.handleDispatchedAgentTurnAfter",
      "invalidateSnapshotCache",
      "triageMonitor.bumpRevision",
      "attributionGuard.handleAgentTurnAfterReloadIfNeeded",
      "namingManager.handleAgentTurnPrompt",
      "botTaskService.handleLinkedAgentTurnAfter",
      "routingEscalation.handleOuterTaskTurnOutcome",
    ]);
    expect(h.deps.botDelegation.clearTurnMutatedTasks).not.toHaveBeenCalled();
  });

  it("runs managed bot settlement, skips human-only steps, and clears turn-mutated tasks in finally", async () => {
    const bot = makeBotDefinition({
      id: "bot_alpha",
      name: "Alpha",
      primaryAgentId: "ag_bot_1",
      provider: "codex",
    });
    const thread = {
      threadId: "thr_1",
      botId: "bot_alpha",
      agentId: "ag_bot_1",
      title: "Main",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-01T00:00:00.000Z",
      lastActivityAt: "2026-12-01T00:00:00.000Z",
    };
    const h = createDepsHarness();
    vi.mocked(h.deps.botStore.getBot).mockReturnValue(bot);
    vi.mocked(h.deps.botMemoryStore.getThreadByAgentId).mockReturnValue(thread as never);
    vi.mocked(h.deps.botMemoryStore.getThread).mockReturnValue(thread as never);
    vi.mocked(h.deps.botTaskService.hasLinkedTaskForAgent).mockReturnValue(true);

    const longAssistant = `${"x".repeat(300)} full-markdown-marker`;
    vi.mocked(h.deps.fetchTimelineForTurn).mockResolvedValueOnce(
      makeTimelineForTurn({
        turnId: "turn_bot",
        prompt: "Do work",
        assistantText: longAssistant,
      }),
    );

    await handleAgentTurnAfter(
      makePayload({
        agent: {
          ...makePayload().agent!,
          id: "ag_bot_1",
          metadata: {
            [TEAM_COLLAB_BOT_ID_META_KEY]: "bot_alpha",
            [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_1",
          },
        },
        turnId: "turn_bot",
      }),
      h.context,
      h.deps,
    );

    expect(h.deps.botDelegation.handleBotTurnAfter).toHaveBeenCalledWith(
      expect.objectContaining({
        botAgentId: "ag_bot_1",
        resultText: longAssistant,
        paseo: h.servicePaseo,
      }),
    );
    expect(h.deps.botRuntime.handleScheduledRunTurnAfter).toHaveBeenCalledWith(
      expect.objectContaining({
        botId: "bot_alpha",
        threadId: "thr_1",
        resultSummary: longAssistant,
      }),
    );
    expect(h.deps.botDelegation.handleCallerTurnAfter).not.toHaveBeenCalled();
    expect(h.deps.soundAlertHub.emitTurnStopAlert).not.toHaveBeenCalled();
    expect(h.deps.botRuntime.handleDispatchedAgentTurnAfter).not.toHaveBeenCalled();
    expect(h.deps.botScheduler.evaluatePostTurnBudget).toHaveBeenCalledWith("bot_alpha");
    expect(h.deps.botDelegation.clearTurnMutatedTasks).toHaveBeenCalledWith("ag_bot_1");
    expect(h.calls.at(-1)).toBe("botDelegation.clearTurnMutatedTasks");
  });

  it("gates downstream settlement when provider relay succeeds (managed bot and dispatched child)", async () => {
    const bot = makeBotDefinition({ id: "bot_relay", primaryAgentId: "ag_relay_bot" });
    const hBot = createDepsHarness();
    vi.mocked(hBot.deps.botStore.getBot).mockReturnValue(bot);
    vi.mocked(hBot.deps.botRuntime.rolloverThreadForProviderRelay).mockResolvedValue({
      relayed: true,
    } as never);
    vi.mocked(hBot.deps.botTaskService.hasLinkedTaskForAgent).mockReturnValue(true);
    vi.mocked(hBot.deps.fetchTimelineForTurn).mockResolvedValueOnce(
      makeTimelineForTurn({
        turnId: "turn_fail",
        prompt: "Read only check",
        errorMessage: "429 rate limit exceeded",
      }),
    );

    await handleAgentTurnAfter(
      makePayload({
        agent: {
          ...makePayload().agent!,
          id: "ag_relay_bot",
          provider: "codex",
          metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "bot_relay" },
        },
        turnId: "turn_fail",
        outcome: {
          kind: "failed",
          error: { message: "429 rate limit exceeded" },
        } as AgentTurnAfterPayload["outcome"],
      }),
      hBot.context,
      hBot.deps,
    );

    expect(hBot.deps.circuitBreaker.recordFailure).toHaveBeenCalledTimes(1);
    expect(hBot.deps.usageLedger.recordTurnEnd).toHaveBeenCalledTimes(1);
    expect(hBot.deps.botDelegation.handleBotTurnAfter).not.toHaveBeenCalled();
    expect(hBot.deps.botRuntime.handleScheduledRunTurnAfter).not.toHaveBeenCalled();
    expect(hBot.deps.botTaskService.handleLinkedAgentTurnAfter).not.toHaveBeenCalled();
    expect(hBot.deps.routingEscalation.handleOuterTaskTurnOutcome).not.toHaveBeenCalled();
    expect(hBot.deps.botScheduler.evaluatePostTurnBudget).toHaveBeenCalledWith("bot_relay");
    expect(hBot.deps.botDelegation.clearTurnMutatedTasks).toHaveBeenCalledWith("ag_relay_bot");

    const hChild = createDepsHarness();
    vi.mocked(hChild.deps.botRuntime.relayDispatchedChildAgent).mockResolvedValue({
      relayed: true,
    } as never);
    vi.mocked(hChild.deps.botTaskService.hasLinkedTaskForAgent).mockReturnValue(true);
    vi.mocked(hChild.deps.fetchTimelineForTurn).mockResolvedValueOnce(
      makeTimelineForTurn({
        turnId: "turn_child_fail",
        prompt: "Inspect code",
        errorMessage: "503 service unavailable",
      }),
    );

    await handleAgentTurnAfter(
      makePayload({
        turnId: "turn_child_fail",
        outcome: {
          kind: "failed",
          error: { message: "503 service unavailable" },
        } as AgentTurnAfterPayload["outcome"],
      }),
      hChild.context,
      hChild.deps,
    );

    expect(hChild.deps.botScheduler.handlePluginEvent).not.toHaveBeenCalled();
    expect(hChild.deps.botRuntime.handleDispatchedAgentTurnAfter).not.toHaveBeenCalled();
    expect(hChild.deps.botTaskService.handleLinkedAgentTurnAfter).not.toHaveBeenCalled();
    expect(hChild.deps.routingEscalation.handleOuterTaskTurnOutcome).not.toHaveBeenCalled();
  });

  it("isolates step exceptions and always runs clearTurnMutatedTasks in finally", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const bot = makeBotDefinition({ id: "bot_iso", primaryAgentId: "ag_iso" });
      const h = createDepsHarness();
      vi.mocked(h.deps.botStore.getBot).mockReturnValue(bot);
      vi.mocked(h.deps.usageLedger.recordTurnEnd).mockImplementation(() => {
        throw new Error("ledger boom");
      });
      vi.mocked(h.deps.botRuntime.handleScheduledRunTurnAfter).mockRejectedValue(
        new Error("scheduled boom"),
      );
      vi.mocked(h.deps.routingEscalation.handleOuterTaskTurnOutcome).mockRejectedValue(
        new Error("escalation boom"),
      );

      await expect(
        handleAgentTurnAfter(
          makePayload({
            agent: {
              ...makePayload().agent!,
              id: "ag_iso",
              metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "bot_iso" },
            },
          }),
          h.context,
          h.deps,
        ),
      ).resolves.toBeUndefined();

      expect(h.deps.botDelegation.handleBotTurnAfter).toHaveBeenCalledTimes(1);
      expect(h.deps.botScheduler.evaluatePostTurnBudget).toHaveBeenCalledWith("bot_iso");
      expect(h.deps.botDelegation.clearTurnMutatedTasks).toHaveBeenCalledWith("ag_iso");
      expect(errorSpy).toHaveBeenCalledWith(
        "[TeamCollab] Failed to record turn usage:",
        expect.any(Error),
      );
      expect(errorSpy).toHaveBeenCalledWith(
        "[TeamCollab] Failed to settle scheduled run after turn:",
        expect.any(Error),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        "[TeamCollab] Routing escalation outer turn check failed for 'ag_iso':",
        expect.any(Error),
      );

      // Even if an earlier unguarded step throws, finally still clears mutated tasks for managed bot.
      const hThrow = createDepsHarness();
      vi.mocked(hThrow.deps.attributionGuard.resolveAgentEffectiveOwner).mockRejectedValue(
        new Error("owner boom"),
      );
      await expect(
        handleAgentTurnAfter(
          makePayload({
            agent: {
              ...makePayload().agent!,
              id: "ag_throw",
              metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "bot_iso" },
            },
          }),
          hThrow.context,
          hThrow.deps,
        ),
      ).rejects.toThrow("owner boom");
      expect(hThrow.deps.botDelegation.clearTurnMutatedTasks).toHaveBeenCalledWith("ag_throw");
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("gates turn.pr_created via deliveryGate and continues safely when claimEmittedPrEvent throws", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const prUrl = "https://github.com/acme/repo/pull/42";
      const hClaimed = createDepsHarness();
      vi.mocked(hClaimed.deps.gitConfigurator.listRemoteUrls).mockResolvedValue([
        "git@github.com:acme/repo.git",
      ]);
      vi.mocked(hClaimed.deps.fetchTimelineForTurn).mockResolvedValueOnce(
        makeTimelineForTurn({
          turnId: "turn_pr_ok",
          prompt: "Open PR",
          prUrl,
        }),
      );
      await handleAgentTurnAfter(
        makePayload({ turnId: "turn_pr_ok" }),
        hClaimed.context,
        hClaimed.deps,
      );
      expect(hClaimed.deps.botMemoryStore.deliveryGate.claimEmittedPrEvent).toHaveBeenCalledTimes(
        1,
      );
      expect(hClaimed.deps.botScheduler.handlePluginEvent).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "turn.pr_created", prUrl }),
        hClaimed.servicePaseo,
      );

      const hDup = createDepsHarness();
      vi.mocked(hDup.deps.gitConfigurator.listRemoteUrls).mockResolvedValue([
        "git@github.com:acme/repo.git",
      ]);
      vi.mocked(hDup.deps.botMemoryStore.deliveryGate.claimEmittedPrEvent).mockReturnValue(false);
      vi.mocked(hDup.deps.fetchTimelineForTurn).mockResolvedValueOnce(
        makeTimelineForTurn({
          turnId: "turn_pr_dup",
          prompt: "Open PR",
          prUrl,
        }),
      );
      await handleAgentTurnAfter(makePayload({ turnId: "turn_pr_dup" }), hDup.context, hDup.deps);
      expect(hDup.deps.botScheduler.handlePluginEvent).not.toHaveBeenCalled();

      const h = createDepsHarness();
      vi.mocked(h.deps.gitConfigurator.listRemoteUrls).mockResolvedValue([
        "git@github.com:acme/repo.git",
      ]);
      vi.mocked(h.deps.fetchTimelineForTurn).mockResolvedValueOnce(
        makeTimelineForTurn({
          turnId: "turn_pr",
          prompt: "Open PR",
          prUrl,
        }),
      );
      vi.mocked(h.deps.botMemoryStore.deliveryGate.claimEmittedPrEvent).mockImplementation(() => {
        throw new Error("sqlite busy");
      });

      await expect(
        handleAgentTurnAfter(makePayload({ turnId: "turn_pr" }), h.context, h.deps),
      ).resolves.toBeUndefined();

      expect(h.deps.botScheduler.handlePluginEvent).not.toHaveBeenCalled();
      expect(h.deps.botRuntime.handleDispatchedAgentTurnAfter).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(
        "[TeamCollab] Failed to claim emitted PR event:",
        expect.any(Error),
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("redacts secrets before truncating in BotNotifier.sendInAppNotification while preserving newlines", async () => {
    const sent: Array<{ title: string; body: string }> = [];
    const notifier = new BotNotifier({
      secretStore: {} as SecretStore,
      notifications: {
        send: async (msg) => {
          sent.push({ title: msg.title, body: msg.body });
          return { status: "sent", notificationId: "notif_1" };
        },
      },
    });
    const secret = "sk-live1234567890abcdefghijklmnop";
    const ok = await notifier.sendInAppNotification({
      hostId: "host_1",
      botId: "bot_1",
      botName: "Helper",
      title: "Alert",
      body: `Line 1\nToken=${secret}\n${"a".repeat(420)}`,
      targetMemberIds: ["alice"],
    });
    expect(ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toContain("\n");
    expect(sent[0]!.body).not.toContain(secret);
    expect(sent[0]!.body.length).toBeLessThanOrEqual(400);
  });

  it("redacts secrets before truncating in BotScheduler.handlePluginEvent queued and failed summaries", async () => {
    const recorded: Array<{ status: string; summary: string }> = [];
    const secret = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
    const bot = makeBotDefinition({
      id: "bot_sched",
      eventSubscriptions: [
        {
          id: "sub_1",
          enabled: true,
          eventKind: "turn.failed",
          promptTemplate: "Check {summary}",
          threadMode: "dedicated",
        },
      ],
      guardrails: {
        dailyBudgetUsd: 10,
        maxAutoRunsPerHour: 10,
        eventCooldownSec: 0,
        writePolicy: "confirm",
        allowedProjectKeys: [],
        pausedByGuardrail: false,
        taskReconcileGraceMinutes: 10,
        unattendedChildModeGuard: "coerce",
      },
    });

    const scheduler = new BotScheduler({
      botStore: { listBots: () => [bot], getBot: () => bot } as never,
      memoryStore: {
        getLastTriggerRunAtForCooldown: () => null,
        countAutoRunsSince: () => 0,
        recordTriggerRun: (rec: { status: string; summary: string }) => {
          recorded.push({ status: rec.status, summary: rec.summary });
        },
        markTriggerRunDispatchFailed: (_id: string, patch: { summary: string }) => {
          recorded.push({ status: "failed", summary: patch.summary });
        },
        patchTriggerRunDispatch: vi.fn(),
      } as never,
      botRuntime: {
        resolveEventTargetThread: vi.fn(async () => ({
          thread: { threadId: "thr_ev", title: "Event", agentId: "ag_ev" },
          delivery: "dedicated" as const,
        })),
        registerActiveRunTarget: vi.fn(),
        refreshActiveRunTarget: vi.fn(),
        sendAutomatedMessage: vi.fn(async () => {
          throw new Error(`send failed Bearer ${secret} ${"x".repeat(300)}`);
        }),
      } as never,
      getHostId: () => "host_1",
    });

    const runs = await scheduler.handlePluginEvent(
      {
        kind: "turn.failed",
        hostId: "host_1",
        summary: `Boom token=${secret} ${"y".repeat(300)}`,
        isBotOrigin: false,
      },
      {} as never,
      1_700_000_000_000,
    );

    expect(runs).toHaveLength(1);
    expect(recorded.length).toBeGreaterThanOrEqual(2);
    for (const rec of recorded) {
      expect(rec.summary).not.toContain(secret);
      expect(rec.summary.length).toBeLessThanOrEqual(240);
    }
  });

  it("reuses isChildSubagentAgent(agent, snapshot.snapLabels) for soundAlertHub isSubagent", async () => {
    const emitTurnStopAlert = vi.fn(() => null);
    const { deps, context, contextPaseo } = createDepsHarness({
      soundAlertHub: { emitTurnStopAlert },
    });

    // 1. snapLabels carrying paseo.parent-agent-id -> isSubagent: true
    (contextPaseo.agents.ref as ReturnType<typeof vi.fn>).mockReturnValueOnce({
      refresh: vi.fn().mockResolvedValue({
        agent: {
          provider: "codex",
          model: "gpt-5",
          title: "Child",
          labels: { "paseo.parent-agent-id": "ag_parent_1" },
          metadata: {},
        },
      }),
      current: vi.fn().mockReturnValue(null),
    });
    await handleAgentTurnAfter(
      makePayload({
        agent: {
          ...makePayload().agent!,
          id: "ag_child_snap",
          parentAgentId: null,
        },
      }),
      context,
      deps,
    );
    expect(emitTurnStopAlert).toHaveBeenLastCalledWith(
      expect.objectContaining({ agentId: "ag_child_snap", isSubagent: true }),
    );

    // 2. Empty snapLabels preserves exact snapLabels-only semantics (does not read agent.labels)
    (contextPaseo.agents.ref as ReturnType<typeof vi.fn>).mockReturnValueOnce({
      refresh: vi.fn().mockResolvedValue({
        agent: {
          provider: "codex",
          model: "gpt-5",
          title: "Top",
          labels: {},
          metadata: {},
        },
      }),
      current: vi.fn().mockReturnValue(null),
    });
    await handleAgentTurnAfter(
      makePayload({
        agent: {
          ...makePayload().agent!,
          id: "ag_top_empty_snap",
          parentAgentId: null,
          labels: { "paseo.parent-agent-id": "ag_parent_ignored" },
        } as unknown as NonNullable<AgentTurnAfterPayload["agent"]>,
      }),
      context,
      deps,
    );
    expect(emitTurnStopAlert).toHaveBeenLastCalledWith(
      expect.objectContaining({ agentId: "ag_top_empty_snap", isSubagent: false }),
    );
  });

  it("emits soft limit once, triggers tool/turn hard breakers once with stop/aborted/NO_APPROVE, dedupes turnId, and ignores presets without maxTurns", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "tc-hard-breaker-"));
    const ledger = new UsageLedger({ dataDir: tmpDir });
    try {
      // 1. Soft limit fires audit once only; duplicate turnId does not double-count turnCount
      const softAgentId = "ag_hb_soft";
      clearDispatchToolCallBudget(softAgentId);
      const r1 = recordObservedTurnToolCalls({
        agentId: softAgentId,
        turnId: "t1",
        toolCallCount: 35,
        softMaxToolCalls: 35,
        maxToolCalls: 50,
        maxTurns: 40,
        usageLedger: ledger,
      });
      expect(r1).toMatchObject({
        count: 35,
        turnCount: 1,
        softExceeded: true,
        exceeded: false,
        shouldAbort: false,
      });
      const r1Dup = recordObservedTurnToolCalls({
        agentId: softAgentId,
        turnId: "t1",
        toolCallCount: 35,
        softMaxToolCalls: 35,
        maxToolCalls: 50,
        maxTurns: 40,
        usageLedger: ledger,
      });
      expect(r1Dup).toMatchObject({
        count: 35,
        turnCount: 1,
        softExceeded: true,
        shouldAbort: false,
      });
      const r2 = recordObservedTurnToolCalls({
        agentId: softAgentId,
        turnId: "t2",
        toolCallCount: 5,
        softMaxToolCalls: 35,
        maxToolCalls: 50,
        maxTurns: 40,
        usageLedger: ledger,
      });
      expect(r2).toMatchObject({ count: 40, turnCount: 2, softExceeded: true, shouldAbort: false });

      const softAudits = ledger
        .queryAuditEvents({ category: "policy_guard", limit: 50 })
        .events.filter(
          (e) => e.agentId === softAgentId && (e.detail ?? "").includes("turn_after_soft_limit"),
        );
      expect(softAudits).toHaveLength(1);
      clearDispatchToolCallBudget(softAgentId);

      // 2. Tool hard limit (>50) triggers stop(), marks dispatch canceled/aborted with NO_APPROVE, skips relay, and never fires twice
      const toolAgentId = "ag_hb_tool";
      clearDispatchToolCallBudget(toolAgentId);
      const stopSpy = vi.fn().mockResolvedValue(undefined);
      const relaySpy = vi.fn().mockResolvedValue(false);
      const dispatchAfterSpy = vi.fn().mockResolvedValue(undefined);
      const reviewMeta = {
        [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify({
          presetId: "review",
          tier: "review",
          plannedProvider: "pi/custom/glm-5.4",
          actualProvider: "pi/custom/glm-5.4",
          providerFamily: "zhipu",
          readonly: true,
          leaf: true,
          heterogeneous: true,
          heterogeneousDegraded: false,
          fallbackUsed: false,
          reason: "preset:review",
          triggerSource: "dispatch",
          risk: "normal",
          softMaxToolCalls: 35,
          maxToolCalls: 50,
          maxTurns: 40,
          decidedAt: "2026-12-26T00:00:00.000Z",
        }),
      };
      const servicePaseo = {
        agents: {
          ref: vi.fn(() => ({ stop: stopSpy })),
        },
      } as unknown as AgentTurnAfterContext["paseo"];
      const { deps, contextPaseo } = createDepsHarness({
        resolveServicePaseo: vi.fn(() => servicePaseo),
        recordObservedTurnToolCalls: (p) =>
          recordObservedTurnToolCalls({ ...p, usageLedger: ledger }),
        fetchTimelineForTurn: vi.fn(async (_h, turnId) => ({
          entries: [
            { turnId: turnId ?? "t1", item: { type: "user_message", text: "Review diff" } },
            ...Array.from({ length: 52 }, (_, idx) => ({
              turnId: turnId ?? "t1",
              item: {
                type: "tool_call",
                callId: `c_${idx}`,
                name: "read_file",
                status: "completed",
                detail: { type: "read", filePath: `src/f_${idx}.ts` },
              },
            })),
            {
              turnId: turnId ?? "t1",
              item: { type: "assistant_message", text: "Still reading..." },
            },
          ],
          pageInfo: { hasMore: false },
        })),
        botRuntime: {
          ...createDepsHarness().deps.botRuntime,
          relayDispatchedChildAgent: relaySpy,
          handleDispatchedAgentTurnAfter: dispatchAfterSpy,
        },
      });
      (contextPaseo.agents.ref as ReturnType<typeof vi.fn>).mockReturnValue({
        refresh: vi.fn().mockResolvedValue({
          agent: {
            provider: "pi",
            model: "custom/glm-5.4",
            title: "Review",
            labels: {},
            metadata: reviewMeta,
          },
        }),
        current: vi.fn().mockReturnValue(null),
      });

      const payload = makePayload({
        agent: { ...makePayload().agent!, id: toolAgentId, metadata: reviewMeta },
        turnId: "t_over_50",
        outcome: { kind: "completed" },
      });
      await handleAgentTurnAfter(
        payload,
        { paseo: contextPaseo, signal: new AbortController().signal },
        deps,
      );
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(relaySpy).not.toHaveBeenCalled();
      expect(dispatchAfterSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: toolAgentId,
          outcomeKind: "canceled",
          asksUser: false,
          resultSummary: expect.stringContaining("tool_calls 52/50"),
          errorMessage: expect.stringContaining("NO_APPROVE"),
        }),
      );

      // Repeat turn.after does not invoke stop() a second time
      await handleAgentTurnAfter(
        { ...payload, turnId: "t_after_breaker" },
        { paseo: contextPaseo, signal: new AbortController().signal },
        deps,
      );
      expect(stopSpy).toHaveBeenCalledTimes(1);
      const hardAudits = ledger
        .queryAuditEvents({ category: "policy_guard", limit: 50 })
        .events.filter(
          (e) => e.agentId === toolAgentId && (e.detail ?? "").includes("turn_after_hard_breaker"),
        );
      expect(hardAudits).toHaveLength(1);
      clearDispatchToolCallBudget(toolAgentId);

      // 3. maxTurns=40 triggers hard breaker abort on turn 40 even with 0 tool calls
      const turnAgentId = "ag_hb_turns";
      clearDispatchToolCallBudget(turnAgentId);
      const turnStopSpy = vi.fn().mockResolvedValue(undefined);
      const turnDispatchAfterSpy = vi.fn().mockResolvedValue(undefined);
      const turnServicePaseo = {
        agents: { ref: vi.fn(() => ({ cancel: turnStopSpy })) },
      } as unknown as AgentTurnAfterContext["paseo"];
      const { deps: turnDeps, contextPaseo: turnCtxPaseo } = createDepsHarness({
        resolveServicePaseo: vi.fn(() => turnServicePaseo),
        recordObservedTurnToolCalls: (p) =>
          recordObservedTurnToolCalls({ ...p, usageLedger: ledger }),
        fetchTimelineForTurn: vi.fn(async (_h, turnId) =>
          makeTimelineForTurn({ turnId: turnId ?? "t", assistantText: "checking" }),
        ),
        botRuntime: {
          ...createDepsHarness().deps.botRuntime,
          handleDispatchedAgentTurnAfter: turnDispatchAfterSpy,
        },
      });
      (turnCtxPaseo.agents.ref as ReturnType<typeof vi.fn>).mockReturnValue({
        refresh: vi.fn().mockResolvedValue({
          agent: {
            provider: "pi",
            model: "custom/glm-5.4",
            title: "Review",
            labels: {},
            metadata: reviewMeta,
          },
        }),
        current: vi.fn().mockReturnValue(null),
      });
      for (let i = 1; i <= 39; i += 1) {
        await handleAgentTurnAfter(
          makePayload({
            agent: { ...makePayload().agent!, id: turnAgentId, metadata: reviewMeta },
            turnId: `t_${i}`,
            outcome: { kind: "completed" },
          }),
          { paseo: turnCtxPaseo, signal: new AbortController().signal },
          turnDeps,
        );
      }
      expect(turnStopSpy).not.toHaveBeenCalled();
      await handleAgentTurnAfter(
        makePayload({
          agent: { ...makePayload().agent!, id: turnAgentId, metadata: reviewMeta },
          turnId: "t_40",
          outcome: { kind: "completed" },
        }),
        { paseo: turnCtxPaseo, signal: new AbortController().signal },
        turnDeps,
      );
      expect(turnStopSpy).toHaveBeenCalledTimes(1);
      expect(turnDispatchAfterSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          agentId: turnAgentId,
          outcomeKind: "canceled",
          asksUser: false,
          resultSummary: expect.stringContaining("turns 40/40"),
          errorMessage: expect.stringContaining("NO_APPROVE"),
        }),
      );
      clearDispatchToolCallBudget(turnAgentId);

      // 4. Preset without maxTurns / maxToolCalls never triggers hard breaker
      const implAgentId = "ag_hb_impl";
      clearDispatchToolCallBudget(implAgentId);
      const implMeta = {
        [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify({
          presetId: "impl",
          tier: "standard",
          plannedProvider: "codex/gpt-5",
          actualProvider: "codex/gpt-5",
          providerFamily: "openai",
          readonly: false,
          leaf: true,
          heterogeneous: false,
          heterogeneousDegraded: false,
          fallbackUsed: false,
          reason: "preset:impl",
          triggerSource: "dispatch",
          risk: "normal",
          decidedAt: "2026-12-26T00:00:00.000Z",
        }),
      };
      const recordSpy = vi.fn(() => ({
        count: 0,
        turnCount: 0,
        exceeded: false,
        softExceeded: false,
        shouldAbort: false,
      }));
      const { deps: implDeps, contextPaseo: implCtxPaseo } = createDepsHarness({
        recordObservedTurnToolCalls: recordSpy,
      });
      (implCtxPaseo.agents.ref as ReturnType<typeof vi.fn>).mockReturnValue({
        refresh: vi.fn().mockResolvedValue({
          agent: {
            provider: "codex",
            model: "gpt-5",
            title: "Impl",
            labels: {},
            metadata: implMeta,
          },
        }),
        current: vi.fn().mockReturnValue(null),
      });
      await handleAgentTurnAfter(
        makePayload({
          agent: { ...makePayload().agent!, id: implAgentId, metadata: implMeta },
          turnId: "t_impl_1",
        }),
        { paseo: implCtxPaseo, signal: new AbortController().signal },
        implDeps,
      );
      expect(recordSpy).not.toHaveBeenCalled();
      clearDispatchToolCallBudget(implAgentId);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("wires deps.usageLedger into recordObservedTurnToolCalls, falls back stop->cancel->archive independently, denies post-breaker tools except plan, and bounds seenTurnIds/seenTurnCounts", async () => {
    const reviewMeta = {
      [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify({
        presetId: "review",
        tier: "review",
        plannedProvider: "pi/custom/glm-5.4",
        actualProvider: "pi/custom/glm-5.4",
        providerFamily: "zhipu",
        readonly: true,
        leaf: true,
        heterogeneous: true,
        heterogeneousDegraded: false,
        fallbackUsed: false,
        reason: "preset:review",
        triggerSource: "dispatch",
        risk: "normal",
        softMaxToolCalls: 35,
        maxToolCalls: 50,
        maxTurns: 40,
        decidedAt: "2026-12-26T00:00:00.000Z",
      }),
    };

    const makeTimelineWithTools = (turnId: string, count: number) => ({
      entries: [
        { turnId, item: { type: "user_message", text: "Review diff" } },
        ...Array.from({ length: count }, (_, idx) => ({
          turnId,
          item: {
            type: "tool_call",
            callId: `c_${turnId}_${idx}`,
            name: "read_file",
            status: "completed",
            detail: { type: "read", filePath: `src/f_${idx}.ts` },
          },
        })),
        { turnId, item: { type: "assistant_message", text: "partial" } },
      ],
      pageInfo: { hasMore: false },
    });

    const attachRefresh = (ctxPaseo: AgentTurnAfterContext["paseo"]) => {
      (ctxPaseo.agents.ref as ReturnType<typeof vi.fn>).mockReturnValue({
        refresh: vi.fn().mockResolvedValue({
          agent: {
            provider: "pi",
            model: "custom/glm-5.4",
            title: "Review",
            labels: {},
            metadata: reviewMeta,
          },
        }),
        current: vi.fn().mockReturnValue(null),
      });
    };

    // 1. Wiring check: pass real recordObservedTurnToolCalls directly without wrapping usageLedger.
    //    Also covers stop throwing -> fallback to cancel succeeding (no abort_unavailable).
    const wiredAgentId = "ag_hb_wired_stop_to_cancel";
    clearDispatchToolCallBudget(wiredAgentId);
    const stopFailSpy = vi.fn().mockRejectedValue(new Error("stop boom"));
    const cancelOkSpy = vi.fn().mockResolvedValue(undefined);
    const dispatchAfterWired = vi.fn().mockResolvedValue(undefined);
    const auditSpy = vi.fn();
    let currentToolCount = 35;
    const wiredServicePaseo = {
      agents: { ref: vi.fn(() => ({ stop: stopFailSpy, cancel: cancelOkSpy })) },
    } as unknown as AgentTurnAfterContext["paseo"];
    const wiredHarness = createDepsHarness({
      resolveServicePaseo: vi.fn(() => wiredServicePaseo),
      recordObservedTurnToolCalls,
      fetchTimelineForTurn: vi.fn(async (_h, turnId) =>
        makeTimelineWithTools(turnId ?? "t_w", currentToolCount),
      ),
      usageLedger: {
        registerRepoDirectory: vi.fn(),
        recordTurnEnd: vi.fn(),
        recordAuditEvent: auditSpy,
      },
      botRuntime: {
        ...createDepsHarness().deps.botRuntime,
        handleDispatchedAgentTurnAfter: dispatchAfterWired,
      },
    });
    attachRefresh(wiredHarness.contextPaseo);

    // Turn 1 hits soft limit (35/35) -> emits turn_after_soft_limit via deps.usageLedger
    await handleAgentTurnAfter(
      makePayload({
        agent: { ...makePayload().agent!, id: wiredAgentId, metadata: reviewMeta },
        turnId: "t_soft",
      }),
      { paseo: wiredHarness.contextPaseo, signal: new AbortController().signal },
      wiredHarness.deps,
    );
    // Turn 2 adds 20 tools (total 55 > 50) -> emits turn_after_hard_breaker, stop fails -> cancel succeeds
    currentToolCount = 20;
    await handleAgentTurnAfter(
      makePayload({
        agent: { ...makePayload().agent!, id: wiredAgentId, metadata: reviewMeta },
        turnId: "t_hard",
      }),
      { paseo: wiredHarness.contextPaseo, signal: new AbortController().signal },
      wiredHarness.deps,
    );

    const auditDetails = auditSpy.mock.calls.map((c) => String(c[0]?.detail ?? ""));
    expect(auditDetails.some((d) => d.includes("turn_after_soft_limit"))).toBe(true);
    expect(auditDetails.some((d) => d.includes("turn_after_hard_breaker"))).toBe(true);
    expect(stopFailSpy).toHaveBeenCalledTimes(1);
    expect(cancelOkSpy).toHaveBeenCalledTimes(1);
    expect(dispatchAfterWired).toHaveBeenLastCalledWith(
      expect.objectContaining({
        agentId: wiredAgentId,
        outcomeKind: "canceled",
        resultSummary: expect.stringContaining("tool_calls 55/50"),
      }),
    );
    expect(dispatchAfterWired.mock.calls.at(-1)?.[0]?.resultSummary).not.toContain(
      "abort_unavailable",
    );

    // 2. Post-breaker permission guard denies subsequent tool call with reason, while kind==="plan" still passes
    const router = new ModelRouter();
    const postBreakerDeny = evaluateReadonlyDispatchPermissionGuard({
      payload: {
        agent: { id: wiredAgentId, workspaceId: "ws_1", metadata: reviewMeta },
        request: { id: "req_post_1", kind: "read", name: "read_file" },
      } as never,
      modelRouter: router,
      agentMetadata: reviewMeta,
    });
    expect(postBreakerDeny?.type).toBe("deny");
    expect(postBreakerDeny?.message).toContain("tool_calls 55/50");
    expect(postBreakerDeny?.message).toContain("NO_APPROVE");
    const planPass = evaluateReadonlyDispatchPermissionGuard({
      payload: {
        agent: { id: wiredAgentId, workspaceId: "ws_1", metadata: reviewMeta },
        request: { id: "req_plan_1", kind: "plan", name: "exit_plan_mode" },
      } as never,
      modelRouter: router,
      agentMetadata: reviewMeta,
    });
    expect(planPass).toBeUndefined();
    clearDispatchToolCallBudget(wiredAgentId);

    // 3. stop & cancel fail -> falls back to archive (no abort_unavailable)
    const archiveAgentId = "ag_hb_archive_fallback";
    clearDispatchToolCallBudget(archiveAgentId);
    const stopErr2 = vi.fn().mockRejectedValue(new Error("no stop"));
    const cancelErr2 = vi.fn().mockRejectedValue(new Error("no cancel"));
    const archiveOk = vi.fn().mockResolvedValue(undefined);
    const dispatchAfterArchive = vi.fn().mockResolvedValue(undefined);
    const archiveServicePaseo = {
      agents: {
        ref: vi.fn(() => ({ stop: stopErr2, cancel: cancelErr2, archive: archiveOk })),
      },
    } as unknown as AgentTurnAfterContext["paseo"];
    const archiveHarness = createDepsHarness({
      resolveServicePaseo: vi.fn(() => archiveServicePaseo),
      recordObservedTurnToolCalls,
      fetchTimelineForTurn: vi.fn(async (_h, turnId) => makeTimelineWithTools(turnId ?? "t_a", 51)),
      botRuntime: {
        ...createDepsHarness().deps.botRuntime,
        handleDispatchedAgentTurnAfter: dispatchAfterArchive,
      },
    });
    attachRefresh(archiveHarness.contextPaseo);
    await handleAgentTurnAfter(
      makePayload({
        agent: { ...makePayload().agent!, id: archiveAgentId, metadata: reviewMeta },
        turnId: "t_archive",
      }),
      { paseo: archiveHarness.contextPaseo, signal: new AbortController().signal },
      archiveHarness.deps,
    );
    expect(stopErr2).toHaveBeenCalledTimes(1);
    expect(cancelErr2).toHaveBeenCalledTimes(1);
    expect(archiveOk).toHaveBeenCalledTimes(1);
    expect(dispatchAfterArchive.mock.calls.at(-1)?.[0]?.resultSummary).not.toContain(
      "abort_unavailable",
    );
    clearDispatchToolCallBudget(archiveAgentId);

    // 4. All abort methods throw -> returns false and appends abort_unavailable to abort reason
    const failAgentId = "ag_hb_all_abort_fail";
    clearDispatchToolCallBudget(failAgentId);
    const allFailServicePaseo = {
      agents: {
        ref: vi.fn(() => ({
          stop: vi.fn().mockRejectedValue(new Error("stop fail")),
          cancel: vi.fn().mockRejectedValue(new Error("cancel fail")),
          archive: vi.fn().mockRejectedValue(new Error("archive fail")),
        })),
      },
    } as unknown as AgentTurnAfterContext["paseo"];
    const dispatchAfterAllFail = vi.fn().mockResolvedValue(undefined);
    const allFailHarness = createDepsHarness({
      resolveServicePaseo: vi.fn(() => allFailServicePaseo),
      recordObservedTurnToolCalls,
      fetchTimelineForTurn: vi.fn(async (_h, turnId) => makeTimelineWithTools(turnId ?? "t_f", 51)),
      botRuntime: {
        ...createDepsHarness().deps.botRuntime,
        handleDispatchedAgentTurnAfter: dispatchAfterAllFail,
      },
    });
    attachRefresh(allFailHarness.contextPaseo);
    await handleAgentTurnAfter(
      makePayload({
        agent: { ...makePayload().agent!, id: failAgentId, metadata: reviewMeta },
        turnId: "t_all_fail",
      }),
      { paseo: allFailHarness.contextPaseo, signal: new AbortController().signal },
      allFailHarness.deps,
    );
    expect(dispatchAfterAllFail).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: failAgentId,
        outcomeKind: "canceled",
        resultSummary: expect.stringContaining("abort_unavailable"),
        errorMessage: expect.stringContaining("abort_unavailable"),
      }),
    );
    clearDispatchToolCallBudget(failAgentId);

    // 5. Bounded FIFO eviction of seenTurnIds/seenTurnCounts (> 100 distinct turnIds)
    const evictAgentId = "ag_hb_evict";
    clearDispatchToolCallBudget(evictAgentId);
    for (let i = 1; i <= 105; i += 1) {
      recordObservedTurnToolCalls({
        agentId: evictAgentId,
        turnId: `evict_${i}`,
        toolCallCount: 1,
        maxTurns: 500,
      });
    }
    // Latest turnId is still tracked -> duplicate call does not increment count or turnCount
    const dupLatest = recordObservedTurnToolCalls({
      agentId: evictAgentId,
      turnId: "evict_105",
      toolCallCount: 1,
      maxTurns: 500,
    });
    expect(dupLatest).toMatchObject({ count: 105, turnCount: 105 });
    // Oldest evicted turnId (evict_1) is no longer tracked -> re-reporting is treated as a new entry
    const evictedOld = recordObservedTurnToolCalls({
      agentId: evictAgentId,
      turnId: "evict_1",
      toolCallCount: 1,
      maxTurns: 500,
    });
    expect(evictedOld).toMatchObject({ count: 106, turnCount: 106 });
    clearDispatchToolCallBudget(evictAgentId);
  });

  it("decouples non-readonly (impl/scout) budget exceeded from readonly_blocked, NO_APPROVE, and abort", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "tc-budget-non-readonly-"));
    const ledger = new UsageLedger({ dataDir: tmpDir });
    try {
      const implAgentId = "ag_impl_over_budget";
      clearDispatchToolCallBudget(implAgentId);
      const stopSpy = vi.fn().mockResolvedValue(undefined);
      const dispatchAfterSpy = vi.fn().mockResolvedValue(undefined);
      const implMeta = {
        [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify({
          presetId: "impl",
          tier: "standard",
          plannedProvider: "antigravity/gemini-helium",
          actualProvider: "antigravity/gemini-helium",
          providerFamily: "google",
          readonly: false,
          leaf: true,
          heterogeneous: false,
          heterogeneousDegraded: false,
          fallbackUsed: false,
          reason: "preset:impl",
          triggerSource: "dispatch",
          risk: "normal",
          softMaxToolCalls: 100,
          maxToolCalls: 120,
          decidedAt: "2026-12-28T00:00:00.000Z",
        }),
      };
      const servicePaseo = {
        agents: {
          ref: vi.fn(() => ({ stop: stopSpy })),
        },
      } as unknown as AgentTurnAfterContext["paseo"];
      const { deps, contextPaseo } = createDepsHarness({
        resolveServicePaseo: vi.fn(() => servicePaseo),
        usageLedger: ledger,
        recordObservedTurnToolCalls,
        fetchTimelineForTurn: vi.fn(async (_h, turnId) => ({
          entries: [
            { turnId: turnId ?? "t_impl", item: { type: "user_message", text: "Fix bug" } },
            ...Array.from({ length: 125 }, (_, i) => ({
              turnId: turnId ?? "t_impl",
              item: { type: "tool_call", name: "edit_file", status: "completed", id: `tc_${i}` },
            })),
            {
              turnId: turnId ?? "t_impl",
              item: { type: "assistant_message", text: "READY_FOR_REVIEW" },
            },
          ],
          hasOlder: false,
        })),
        botRuntime: {
          handleDispatchedAgentTurnAfter: dispatchAfterSpy,
        } as unknown as AgentTurnAfterDeps["botRuntime"],
      });

      await handleAgentTurnAfter(
        makePayload({
          agent: { ...makePayload().agent!, id: implAgentId, metadata: implMeta },
          turnId: "t_impl",
        }),
        { paseo: contextPaseo, signal: new AbortController().signal },
        deps,
      );

      // Must NOT abort or rewrite completed impl work as canceled / NO_APPROVE
      expect(stopSpy).not.toHaveBeenCalled();
      expect(dispatchAfterSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: implAgentId,
          outcomeKind: "completed",
        }),
      );
      expect(dispatchAfterSpy.mock.calls[0]?.[0]?.resultSummary ?? "").not.toContain("NO_APPROVE");
      const events = ledger
        .queryAuditEvents({ category: "policy_guard", limit: 50 })
        .events.filter((e) => e.agentId === implAgentId);
      expect(events.some((e) => e.action === "bot.dispatch.readonly_blocked")).toBe(false);
      expect(
        events.some(
          (e) =>
            e.action === "bot.dispatch.budget_exceeded" &&
            !e.summary.includes("NO_APPROVE") &&
            (e.detail ?? "").includes("turn_after_budget_exceeded"),
        ),
      ).toBe(true);

      // Re-checking permission.before on non-readonly over budget uses budget_exceeded without NO_APPROVE
      const router = new ModelRouter();
      const overDecision = evaluateReadonlyDispatchPermissionGuard({
        payload: {
          agent: { id: implAgentId, workspaceId: "ws_1", metadata: implMeta },
          request: { id: "req_impl_126", kind: "read", name: "read_file" },
        } as never,
        modelRouter: router,
        usageLedger: ledger,
        agentMetadata: implMeta,
      });
      expect(overDecision?.type).toBe("deny");
      expect(overDecision?.message).not.toContain("NO_APPROVE");
      expect(overDecision?.message).not.toContain("Review incomplete");
      clearDispatchToolCallBudget(implAgentId);
    } finally {
      ledger.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces maxTurns on non-readonly dispatches in permission.before and keeps 3-source readonly fail-closed in agent-turn-after", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "tc-maxturns-readonly-3src-"));
    const ledger = new UsageLedger({ dataDir: tmpDir });
    try {
      // 1. Non-readonly dispatch hits maxTurns: turn_after preserves work (shouldAbort: false), permission.before denies with budget_exceeded
      const nonReadonlyAgentId = "ag_non_ro_maxturns";
      clearDispatchToolCallBudget(nonReadonlyAgentId);
      const nonReadonlyMeta = {
        [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify({
          presetId: "impl",
          tier: "standard",
          plannedProvider: "antigravity/gemini-helium",
          actualProvider: "antigravity/gemini-helium",
          providerFamily: "google",
          readonly: false,
          leaf: true,
          heterogeneous: false,
          heterogeneousDegraded: false,
          fallbackUsed: false,
          reason: "preset:impl",
          triggerSource: "dispatch",
          risk: "normal",
          maxToolCalls: 120,
          maxTurns: 2,
          decidedAt: "2026-12-28T00:00:00.000Z",
        }),
      };
      recordObservedTurnToolCalls({
        agentId: nonReadonlyAgentId,
        turnId: "t1",
        toolCallCount: 1,
        maxToolCalls: 120,
        maxTurns: 2,
        readonly: false,
        usageLedger: ledger,
      });
      const turn2 = recordObservedTurnToolCalls({
        agentId: nonReadonlyAgentId,
        turnId: "t2",
        toolCallCount: 1,
        maxToolCalls: 120,
        maxTurns: 2,
        readonly: false,
        usageLedger: ledger,
      });
      expect(turn2.exceeded).toBe(true);
      expect(turn2.shouldAbort).toBe(false);

      const router = new ModelRouter();
      const maxTurnsDeny = evaluateReadonlyDispatchPermissionGuard({
        payload: {
          agent: { id: nonReadonlyAgentId, workspaceId: "ws_1", metadata: nonReadonlyMeta },
          request: { id: "req_turn3", kind: "read", name: "read_file" },
        } as never,
        modelRouter: router,
        usageLedger: ledger,
        agentMetadata: nonReadonlyMeta,
      });
      expect(maxTurnsDeny?.type).toBe("deny");
      expect(maxTurnsDeny?.message).toContain("Turn budget exceeded (2/2 max turns)");
      expect(maxTurnsDeny?.message).not.toContain("NO_APPROVE");
      const maxTurnsEvents = ledger
        .queryAuditEvents({ category: "policy_guard", limit: 50 })
        .events.filter(
          (e) => e.agentId === nonReadonlyAgentId && e.detail?.includes('"maxTurns":2'),
        );
      expect(maxTurnsEvents.some((e) => e.action === "bot.dispatch.budget_exceeded")).toBe(true);
      expect(maxTurnsEvents.some((e) => e.action === "bot.dispatch.readonly_blocked")).toBe(false);
      clearDispatchToolCallBudget(nonReadonlyAgentId);

      // 2. Three-source readonly fail-closed: metadata has readonly=false, ONLY label is true
      const labelAgentId = "ag_ro_label_only";
      clearDispatchToolCallBudget(labelAgentId);
      const nonRoMetaWithCap = {
        [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify({
          presetId: "review",
          tier: "review",
          plannedProvider: "glm-acp-agent/glm-5.4",
          actualProvider: "glm-acp-agent/glm-5.4",
          providerFamily: "zhipu",
          readonly: false,
          leaf: true,
          heterogeneous: false,
          heterogeneousDegraded: false,
          fallbackUsed: false,
          reason: "preset:review",
          triggerSource: "dispatch",
          risk: "normal",
          maxToolCalls: 2,
          decidedAt: "2026-12-28T00:00:00.000Z",
        }),
      };
      const labelStopSpy = vi.fn().mockResolvedValue(undefined);
      const labelServicePaseo = {
        agents: { ref: vi.fn(() => ({ stop: labelStopSpy })) },
      } as unknown as AgentTurnAfterContext["paseo"];
      const labelHarness = createDepsHarness({
        resolveServicePaseo: vi.fn(() => labelServicePaseo),
        usageLedger: ledger,
        recordObservedTurnToolCalls,
        fetchTimelineForTurn: vi.fn(async (_h, turnId) => ({
          entries: [
            { turnId: turnId ?? "t_lbl", item: { type: "user_message", text: "Review" } },
            ...Array.from({ length: 4 }, (_, i) => ({
              turnId: turnId ?? "t_lbl",
              item: { type: "tool_call", name: "read_file", status: "completed", id: `tc_${i}` },
            })),
            { turnId: turnId ?? "t_lbl", item: { type: "assistant_message", text: "Done" } },
          ],
          hasOlder: false,
        })),
      });
      await handleAgentTurnAfter(
        makePayload({
          agent: {
            ...makePayload().agent!,
            id: labelAgentId,
            metadata: nonRoMetaWithCap,
            labels: { [TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY]: "true" },
          } as unknown as NonNullable<AgentTurnAfterPayload["agent"]>,
          turnId: "t_lbl",
        }),
        { paseo: labelHarness.contextPaseo, signal: new AbortController().signal },
        labelHarness.deps,
      );
      expect(labelStopSpy).toHaveBeenCalledTimes(1);
      expect(
        ledger
          .queryAuditEvents({ category: "policy_guard", limit: 50 })
          .events.some(
            (e) => e.agentId === labelAgentId && e.action === "bot.dispatch.readonly_blocked",
          ),
      ).toBe(true);
      clearDispatchToolCallBudget(labelAgentId);

      // 3. Three-source readonly fail-closed: metadata has readonly=false, ONLY activeRouting has readonly: true
      const registryAgentId = "ag_ro_registry_only";
      clearDispatchToolCallBudget(registryAgentId);
      const regStopSpy = vi.fn().mockResolvedValue(undefined);
      const regServicePaseo = {
        agents: { ref: vi.fn(() => ({ stop: regStopSpy })) },
      } as unknown as AgentTurnAfterContext["paseo"];
      const regHarness = createDepsHarness({
        resolveServicePaseo: vi.fn(() => regServicePaseo),
        usageLedger: ledger,
        recordObservedTurnToolCalls,
        modelRouter: {
          getActiveRouting: vi.fn(() => ({
            presetId: "review",
            tier: "review" as const,
            plannedProvider: "glm-acp-agent/glm-5.4",
            actualProvider: "glm-acp-agent/glm-5.4",
            providerFamily: "zhipu",
            readonly: true,
            leaf: true,
            heterogeneous: false,
            heterogeneousDegraded: false,
            fallbackUsed: false,
            reason: "preset:review",
            triggerSource: "dispatch" as const,
            risk: "normal" as const,
            decidedAt: "2026-12-28T00:00:00.000Z",
          })),
        },
        fetchTimelineForTurn: vi.fn(async (_h, turnId) => ({
          entries: [
            { turnId: turnId ?? "t_reg", item: { type: "user_message", text: "Review" } },
            ...Array.from({ length: 4 }, (_, i) => ({
              turnId: turnId ?? "t_reg",
              item: { type: "tool_call", name: "read_file", status: "completed", id: `tc_${i}` },
            })),
            { turnId: turnId ?? "t_reg", item: { type: "assistant_message", text: "Done" } },
          ],
          hasOlder: false,
        })),
      });
      await handleAgentTurnAfter(
        makePayload({
          agent: {
            ...makePayload().agent!,
            id: registryAgentId,
            metadata: nonRoMetaWithCap,
          },
          turnId: "t_reg",
        }),
        { paseo: regHarness.contextPaseo, signal: new AbortController().signal },
        regHarness.deps,
      );
      expect(regStopSpy).toHaveBeenCalledTimes(1);
      expect(
        ledger
          .queryAuditEvents({ category: "policy_guard", limit: 50 })
          .events.some(
            (e) => e.agentId === registryAgentId && e.action === "bot.dispatch.readonly_blocked",
          ),
      ).toBe(true);
      clearDispatchToolCallBudget(registryAgentId);
    } finally {
      ledger.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("calls flushCallerTurnFooterCards on both managed bot and human/dispatched turns without calling handleCallerTurnAfter on managed bots", async () => {
    // 1. Human / Dispatched branch
    const hHuman = createDepsHarness();
    const humanFlushSpy = vi.fn(async () => ["del_h1"]);
    hHuman.deps.botDelegation.flushCallerTurnFooterCards = humanFlushSpy;
    await handleAgentTurnAfter(
      makePayload({ turnId: "t_human_flush" }),
      hHuman.context,
      hHuman.deps,
    );
    expect(hHuman.deps.botDelegation.handleCallerTurnAfter).toHaveBeenCalledTimes(1);
    expect(humanFlushSpy).toHaveBeenCalledWith(
      "ag_1",
      hHuman.servicePaseo,
      expect.objectContaining({ turnId: "t_human_flush" }),
    );

    // 2. Managed Bot branch (non-relayed)
    const bot = makeBotDefinition({ id: "coo_bot", primaryAgentId: "ag_coo_1" });
    const hBot = createDepsHarness();
    const botFlushSpy = vi.fn(async () => ["del_b1"]);
    hBot.deps.botDelegation.flushCallerTurnFooterCards = botFlushSpy;
    vi.mocked(hBot.deps.botStore.getBot).mockReturnValue(bot);
    await handleAgentTurnAfter(
      makePayload({
        agent: {
          ...makePayload().agent!,
          id: "ag_coo_1",
          metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "coo_bot" },
        },
        turnId: "t_bot_flush",
      }),
      hBot.context,
      hBot.deps,
    );
    expect(hBot.deps.botDelegation.handleCallerTurnAfter).not.toHaveBeenCalled();
    expect(botFlushSpy).toHaveBeenCalledWith(
      "ag_coo_1",
      hBot.servicePaseo,
      expect.objectContaining({ turnId: "t_bot_flush" }),
    );

    // 3. Exception isolation (HIGH-1): flushCallerTurnFooterCards rejection never aborts downstream settlement
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const hBotErr = createDepsHarness();
      hBotErr.deps.botDelegation.flushCallerTurnFooterCards = vi.fn(async () => {
        throw new Error("bot footer flush boom");
      });
      vi.mocked(hBotErr.deps.botStore.getBot).mockReturnValue(bot);
      vi.mocked(hBotErr.deps.botTaskService.hasLinkedTaskForAgent).mockReturnValue(true);
      await expect(
        handleAgentTurnAfter(
          makePayload({
            agent: {
              ...makePayload().agent!,
              id: "ag_coo_1",
              metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "coo_bot" },
            },
            turnId: "t_bot_flush_err",
          }),
          hBotErr.context,
          hBotErr.deps,
        ),
      ).resolves.toBeUndefined();
      expect(hBotErr.deps.botDelegation.handleBotTurnAfter).toHaveBeenCalledTimes(1);
      expect(hBotErr.deps.botRuntime.handleScheduledRunTurnAfter).toHaveBeenCalledTimes(1);
      expect(hBotErr.deps.botTaskService.handleLinkedAgentTurnAfter).toHaveBeenCalledTimes(1);

      const hHumanErr = createDepsHarness();
      hHumanErr.deps.botDelegation.flushCallerTurnFooterCards = vi.fn(async () => {
        throw new Error("human footer flush boom");
      });
      vi.mocked(hHumanErr.deps.botTaskService.hasLinkedTaskForAgent).mockReturnValue(true);
      await expect(
        handleAgentTurnAfter(
          makePayload({ turnId: "t_human_flush_err" }),
          hHumanErr.context,
          hHumanErr.deps,
        ),
      ).resolves.toBeUndefined();
      expect(hHumanErr.deps.botRuntime.handleDispatchedAgentTurnAfter).toHaveBeenCalledTimes(1);
      expect(hHumanErr.deps.botTaskService.handleLinkedAgentTurnAfter).toHaveBeenCalledTimes(1);
      expect(hHumanErr.deps.routingEscalation.handleOuterTaskTurnOutcome).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("forwards asksUserSource='heuristic', attentionReason, and pendingPermissions count to handleDispatchedAgentTurnAfter", async () => {
    const h = createDepsHarness();
    vi.spyOn(h.contextPaseo.agents, "ref").mockReturnValue({
      refresh: vi.fn(async () => ({
        agent: {
          attentionReason: "asks_user",
          pendingPermissions: [{ id: "perm_1" }, { id: "perm_2" }],
        },
      })),
      current: vi.fn(() => null),
      timeline: { refetch: vi.fn(async () => ({ entries: [] })) },
    } as never);
    await handleAgentTurnAfter(makePayload({ turnId: "t_pause_meta" }), h.context, h.deps);
    expect(h.deps.botRuntime.handleDispatchedAgentTurnAfter).toHaveBeenCalledWith(
      expect.objectContaining({
        asksUserSource: "heuristic",
        attentionReason: "asks_user",
        pendingPermissions: 2,
      }),
    );
  });

  it("decouples readonly preset=scout budget exceeded from review hard-breaker and NO_APPROVE while preserving write protection and review <=25 breaker", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "tc-budget-scout-vs-review-"));
    const ledger = new UsageLedger({ dataDir: tmpDir });
    const scoutAgentId = "ag_scout_over_30";
    const reviewAgentId = "ag_review_over_25";
    try {
      clearDispatchToolCallBudget(scoutAgentId);
      clearDispatchToolCallBudget(reviewAgentId);
      const router = new ModelRouter();

      const scoutMeta = {
        [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify({
          presetId: "scout",
          tier: "fast",
          plannedProvider: "glm-acp-agent/glm-5.3-flash",
          actualProvider: "glm-acp-agent/glm-5.3-flash",
          providerFamily: "zhipu",
          readonly: true,
          leaf: true,
          heterogeneous: false,
          heterogeneousDegraded: false,
          fallbackUsed: false,
          reason: "preset:scout",
          triggerSource: "dispatch",
          risk: "normal",
          softMaxToolCalls: 25,
          maxToolCalls: 30,
          decidedAt: "2026-12-30T00:00:00.000Z",
        }),
      };
      const scoutStopSpy = vi.fn().mockResolvedValue(undefined);
      const scoutDispatchAfterSpy = vi.fn().mockResolvedValue(undefined);
      const scoutHarness = createDepsHarness({
        resolveServicePaseo: vi.fn(
          () =>
            ({
              agents: { ref: vi.fn(() => ({ stop: scoutStopSpy })) },
            }) as unknown as AgentTurnAfterContext["paseo"],
        ),
        usageLedger: ledger,
        recordObservedTurnToolCalls,
        fetchTimelineForTurn: vi.fn(async (_h, turnId) => ({
          entries: [
            { turnId: turnId ?? "t_scout", item: { type: "user_message", text: "Explore repo" } },
            ...Array.from({ length: 35 }, (_, i) => ({
              turnId: turnId ?? "t_scout",
              item: { type: "tool_call", name: "read_file", status: "completed", id: `sc_${i}` },
            })),
            {
              turnId: turnId ?? "t_scout",
              item: { type: "assistant_message", text: "SCOUT_DONE" },
            },
          ],
          hasOlder: false,
        })),
        botRuntime: {
          handleDispatchedAgentTurnAfter: scoutDispatchAfterSpy,
        } as unknown as AgentTurnAfterDeps["botRuntime"],
      });

      await handleAgentTurnAfter(
        makePayload({
          agent: { ...makePayload().agent!, id: scoutAgentId, metadata: scoutMeta },
          turnId: "t_scout",
        }),
        { paseo: scoutHarness.contextPaseo, signal: new AbortController().signal },
        scoutHarness.deps,
      );

      expect(scoutStopSpy).not.toHaveBeenCalled();
      expect(scoutDispatchAfterSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: scoutAgentId,
          outcomeKind: "completed",
        }),
      );
      expect(scoutDispatchAfterSpy.mock.calls[0]?.[0]?.resultSummary ?? "").not.toContain(
        "NO_APPROVE",
      );
      const scoutEvents = ledger
        .queryAuditEvents({ category: "policy_guard", limit: 50 })
        .events.filter((e) => e.agentId === scoutAgentId);
      expect(scoutEvents.some((e) => e.action === "bot.dispatch.readonly_blocked")).toBe(false);
      expect(
        scoutEvents.some(
          (e) =>
            e.action === "bot.dispatch.budget_exceeded" &&
            !e.summary.includes("NO_APPROVE") &&
            (e.detail ?? "").includes('"presetId":"scout"'),
        ),
      ).toBe(true);

      // Scout over maxToolCalls still allows read tools (soft-limit only) but blocks write/edit tools
      const scoutReadDecision = evaluateReadonlyDispatchPermissionGuard({
        payload: {
          agent: { id: scoutAgentId, workspaceId: "ws_1", metadata: scoutMeta },
          request: { id: "req_scout_36", kind: "read", name: "read_file" },
        } as never,
        modelRouter: router,
        usageLedger: ledger,
        agentMetadata: scoutMeta,
        observedToolCallCount: 36,
      });
      expect(scoutReadDecision).toBeUndefined();

      const scoutWriteDecision = evaluateReadonlyDispatchPermissionGuard({
        payload: {
          agent: { id: scoutAgentId, workspaceId: "ws_1", metadata: scoutMeta },
          request: { id: "req_scout_write", kind: "edit", name: "edit_file" },
        } as never,
        modelRouter: router,
        usageLedger: ledger,
        agentMetadata: scoutMeta,
      });
      expect(scoutWriteDecision?.type).toBe("deny");

      // Review preset keeps <=25 hard breaker, abort, readonly_blocked, and NO_APPROVE
      const reviewMeta = {
        [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify({
          presetId: "review",
          tier: "review",
          plannedProvider: "antigravity/gemini-4-neon",
          actualProvider: "antigravity/gemini-4-neon",
          providerFamily: "google",
          readonly: true,
          leaf: true,
          heterogeneous: true,
          heterogeneousDegraded: false,
          fallbackUsed: false,
          reason: "preset:review",
          triggerSource: "dispatch",
          risk: "normal",
          softMaxToolCalls: 15,
          maxToolCalls: 25,
          decidedAt: "2026-12-30T00:00:00.000Z",
        }),
      };
      const reviewStopSpy = vi.fn().mockResolvedValue(undefined);
      const reviewDispatchAfterSpy = vi.fn().mockResolvedValue(undefined);
      const reviewHarness = createDepsHarness({
        resolveServicePaseo: vi.fn(
          () =>
            ({
              agents: { ref: vi.fn(() => ({ stop: reviewStopSpy })) },
            }) as unknown as AgentTurnAfterContext["paseo"],
        ),
        usageLedger: ledger,
        recordObservedTurnToolCalls,
        fetchTimelineForTurn: vi.fn(async (_h, turnId) => ({
          entries: [
            { turnId: turnId ?? "t_rev", item: { type: "user_message", text: "Review PR" } },
            ...Array.from({ length: 26 }, (_, i) => ({
              turnId: turnId ?? "t_rev",
              item: { type: "tool_call", name: "read_file", status: "completed", id: `rv_${i}` },
            })),
            {
              turnId: turnId ?? "t_rev",
              item: { type: "assistant_message", text: "APPROVE" },
            },
          ],
          hasOlder: false,
        })),
        botRuntime: {
          handleDispatchedAgentTurnAfter: reviewDispatchAfterSpy,
        } as unknown as AgentTurnAfterDeps["botRuntime"],
      });

      await handleAgentTurnAfter(
        makePayload({
          agent: { ...makePayload().agent!, id: reviewAgentId, metadata: reviewMeta },
          turnId: "t_rev",
        }),
        { paseo: reviewHarness.contextPaseo, signal: new AbortController().signal },
        reviewHarness.deps,
      );

      expect(reviewStopSpy).toHaveBeenCalledTimes(1);
      expect(reviewDispatchAfterSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: reviewAgentId,
          outcomeKind: "canceled",
          errorMessage: expect.stringContaining("NO_APPROVE"),
        }),
      );
      const reviewEvents = ledger
        .queryAuditEvents({ category: "policy_guard", limit: 50 })
        .events.filter((e) => e.agentId === reviewAgentId);
      expect(reviewEvents.some((e) => e.action === "bot.dispatch.readonly_blocked")).toBe(true);
      expect(reviewEvents.some((e) => e.summary.includes("NO_APPROVE"))).toBe(true);
    } finally {
      clearDispatchToolCallBudget(scoutAgentId);
      clearDispatchToolCallBudget(reviewAgentId);
      ledger.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("isolates findDispatchIdForAgentTurn errors and still records turn_events and settles dispatch", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "tc-ata-dsp-err-"));
    const ledger = new UsageLedger({ dataDir: tmpDir });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dispatchAfterSpy = vi.fn().mockResolvedValue(undefined);
    const recordTurnEndSpy = vi.spyOn(ledger, "recordTurnEnd");
    try {
      const h = createDepsHarness({
        usageLedger: ledger,
        botMemoryStore: {
          getThreadByAgentId: vi.fn().mockReturnValue(null),
          listThreads: vi.fn().mockReturnValue([]),
          recordThreadTurnCompletion: vi.fn(),
          getThread: vi.fn().mockReturnValue(null),
          appendLearnedPreferenceIfNovel: vi.fn(),
          findDispatchIdForAgentTurn: vi.fn(() => {
            throw new Error("sqlite busy");
          }),
          deliveryGate: { claimEmittedPrEvent: vi.fn().mockReturnValue(true) },
        } as unknown as AgentTurnAfterDeps["botMemoryStore"],
        botRuntime: {
          handleDispatchedAgentTurnAfter: dispatchAfterSpy,
        } as unknown as AgentTurnAfterDeps["botRuntime"],
      });

      await handleAgentTurnAfter(
        makePayload({
          agent: { ...makePayload().agent!, id: "ag-dsp-err" },
          turnId: "t-dsp-err",
        }),
        { paseo: h.contextPaseo, signal: new AbortController().signal },
        h.deps,
      );

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Failed to look up dispatchId for turn_events"),
        expect.any(Error),
      );
      expect(recordTurnEndSpy).toHaveBeenCalledTimes(1);
      expect(recordTurnEndSpy.mock.calls[0]![0].dispatchId).toBeUndefined();
      expect(dispatchAfterSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
      ledger.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("falls back to bindUniqueUnboundCreateDispatchToTurn when findDispatchIdForAgentTurn returns null", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "tc-ata-dsp-fb-"));
    const ledger = new UsageLedger({ dataDir: tmpDir });
    const recordTurnEndSpy = vi.spyOn(ledger, "recordTurnEnd");
    const findSpy = vi.fn().mockReturnValue(null);
    const bindFallbackSpy = vi.fn().mockReturnValue("dsp_bound_unique");
    try {
      const h = createDepsHarness({
        usageLedger: ledger,
        botMemoryStore: {
          getThreadByAgentId: vi.fn().mockReturnValue(null),
          listThreads: vi.fn().mockReturnValue([]),
          recordThreadTurnCompletion: vi.fn(),
          getThread: vi.fn().mockReturnValue(null),
          appendLearnedPreferenceIfNovel: vi.fn(),
          findDispatchIdForAgentTurn: findSpy,
          bindUniqueUnboundCreateDispatchToTurn: bindFallbackSpy,
          deliveryGate: { claimEmittedPrEvent: vi.fn().mockReturnValue(true) },
        } as unknown as AgentTurnAfterDeps["botMemoryStore"],
      });

      await handleAgentTurnAfter(
        makePayload({
          agent: { ...makePayload().agent!, id: "ag-dsp-fb" },
          turnId: "t-dsp-fb",
        }),
        { paseo: h.contextPaseo, signal: new AbortController().signal },
        h.deps,
      );

      expect(findSpy).toHaveBeenCalledWith("ag-dsp-fb", "t-dsp-fb");
      expect(bindFallbackSpy).toHaveBeenCalledWith("ag-dsp-fb", "t-dsp-fb");
      expect(recordTurnEndSpy.mock.calls[0]![0].dispatchId).toBe("dsp_bound_unique");

      // When findDispatchIdForAgentTurn hits directly, fallback must not be called
      findSpy.mockReturnValueOnce("dsp_direct");
      bindFallbackSpy.mockClear();
      await handleAgentTurnAfter(
        makePayload({
          agent: { ...makePayload().agent!, id: "ag-dsp-fb" },
          turnId: "t-dsp-fb-2",
        }),
        { paseo: h.contextPaseo, signal: new AbortController().signal },
        h.deps,
      );
      expect(bindFallbackSpy).not.toHaveBeenCalled();
      expect(recordTurnEndSpy.mock.calls[1]![0].dispatchId).toBe("dsp_direct");
    } finally {
      ledger.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("emits bot.dispatch.readonly_violation and injects [READONLY_VIOLATION -> NO_APPROVE] on dirty changes, and stays silent when clean", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "tc-ata-ro-dirty-"));
    const repoDir = join(tmpDir, "repo");
    const ledger = new UsageLedger({ dataDir: tmpDir });
    const agentId = "ag-ro-dirty-1";
    const cleanAgentId = "ag-ro-clean-1";
    try {
      execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "ignore" });
      execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"], { stdio: "ignore" });
      execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"], {
        stdio: "ignore",
      });
      writeFileSync(join(repoDir, "tracked.txt"), "initial\n", "utf8");
      execFileSync("git", ["-C", repoDir, "add", "tracked.txt"], { stdio: "ignore" });
      execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });

      const baseline = await captureReadonlyBaseline(repoDir, { agentId });
      expect(baseline).not.toBeNull();

      const makeMeta = () => ({
        [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify({
          presetId: "review",
          tier: "review",
          plannedProvider: "prov-a/m1",
          actualProvider: "prov-a/m1",
          providerFamily: "google",
          readonly: true,
          readonlyBaseline: baseline!,
          leaf: true,
          heterogeneous: true,
          heterogeneousDegraded: false,
          fallbackUsed: false,
          reason: "preset:review",
          triggerSource: "dispatch",
          risk: "normal",
          decidedAt: "2027-01-01T00:00:00.000Z",
        }),
      });

      const makeFetchWorkspace = (wsId: string) =>
        vi.fn(async () => ({
          id: wsId,
          name: "ws-ro",
          title: "Readonly Workspace",
          projectName: "team-collab",
          labels: [],
          workspaceDirectory: repoDir,
          projectRootPath: repoDir,
          branch: "main",
          metadata: {},
        }));

      const makeAttributionGuard = (wsId: string) =>
        ({
          resolveAgentEffectiveOwner: vi.fn(async () => ({
            owner: null,
            workspaceId: wsId,
            cwd: repoDir,
          })),
          handleAgentTurnAfterReloadIfNeeded: vi.fn(async () => {}),
        }) as unknown as AgentTurnAfterDeps["attributionGuard"];

      const cleanDispatchAfterSpy = vi.fn().mockResolvedValue(undefined);
      const cleanHarness = createDepsHarness({
        usageLedger: ledger,
        attributionGuard: makeAttributionGuard("ws_ro_clean"),
        fetchWorkspaceSnapshot: makeFetchWorkspace("ws_ro_clean"),
        botRuntime: {
          handleDispatchedAgentTurnAfter: cleanDispatchAfterSpy,
        } as unknown as AgentTurnAfterDeps["botRuntime"],
        fetchTimelineForTurn: vi.fn(async (_h, turnId) => ({
          entries: [
            { turnId: turnId ?? "t_clean", item: { type: "user_message", text: "Review" } },
            { turnId: turnId ?? "t_clean", item: { type: "assistant_message", text: "APPROVE" } },
          ],
          hasOlder: false,
        })),
      });
      await handleAgentTurnAfter(
        makePayload({
          agent: {
            ...makePayload().agent!,
            id: cleanAgentId,
            cwd: repoDir,
            metadata: makeMeta(),
          },
          turnId: "t_clean",
        }),
        { paseo: cleanHarness.contextPaseo, signal: new AbortController().signal },
        cleanHarness.deps,
      );
      expect(cleanDispatchAfterSpy.mock.calls[0]?.[0]?.resultSummary).toBe("APPROVE");
      expect(
        ledger
          .queryAuditEvents({ category: "policy_guard", limit: 50 })
          .events.filter((e) => e.action === "bot.dispatch.readonly_violation"),
      ).toHaveLength(0);

      // Mutate working tree with secret-like content; audit MUST redact and NEVER leak file content
      const secretContent = "SECRET_TOKEN=sk-1234567890abcdefghijklmnop\n";
      writeFileSync(join(repoDir, "tracked.txt"), `modified\n${secretContent}`, "utf8");
      const dirtyDispatchAfterSpy = vi.fn().mockResolvedValue(undefined);
      const dirtyRecordTurnEndSpy = vi.spyOn(ledger, "recordTurnEnd");
      const dirtyHarness = createDepsHarness({
        usageLedger: ledger,
        attributionGuard: makeAttributionGuard("ws_ro_dirty"),
        fetchWorkspaceSnapshot: makeFetchWorkspace("ws_ro_dirty"),
        botRuntime: {
          handleDispatchedAgentTurnAfter: dirtyDispatchAfterSpy,
        } as unknown as AgentTurnAfterDeps["botRuntime"],
        fetchTimelineForTurn: vi.fn(async (_h, turnId) => ({
          entries: [
            { turnId: turnId ?? "t_dirty", item: { type: "user_message", text: "Review" } },
            { turnId: turnId ?? "t_dirty", item: { type: "assistant_message", text: "APPROVE" } },
          ],
          hasOlder: false,
        })),
      });
      await handleAgentTurnAfter(
        makePayload({
          agent: {
            ...makePayload().agent!,
            id: agentId,
            cwd: repoDir,
            metadata: makeMeta(),
          },
          turnId: "t_dirty",
        }),
        { paseo: dirtyHarness.contextPaseo, signal: new AbortController().signal },
        dirtyHarness.deps,
      );

      expect(dirtyDispatchAfterSpy.mock.calls[0]?.[0]?.resultSummary).toContain(
        "[READONLY_VIOLATION -> NO_APPROVE]",
      );
      expect(dirtyRecordTurnEndSpy.mock.calls[0]?.[0]?.resultSummary).toContain(
        "[READONLY_VIOLATION -> NO_APPROVE]",
      );
      const violationEvents = ledger
        .queryAuditEvents({ category: "policy_guard", limit: 50 })
        .events.filter(
          (e) => e.agentId === agentId && e.action === "bot.dispatch.readonly_violation",
        );
      expect(violationEvents).toHaveLength(1);
      expect(violationEvents[0]?.actorSource).toBe("policy_guard");
      expect(violationEvents[0]?.riskLevel).toBe("high");
      expect(violationEvents[0]?.summary).toContain("[READONLY_VIOLATION -> NO_APPROVE]");
      expect(violationEvents[0]?.detail ?? "").not.toContain("sk-1234567890abcdefghijklmnop");
      expect(violationEvents[0]?.detail ?? "").not.toContain("modified");
    } finally {
      clearReadonlyViolationDedup(agentId);
      clearReadonlyViolationDedup(cleanAgentId);
      ledger.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("picks latest readonlyBaseline by capturedAt and scopes violation dedup key by capturedAt", async () => {
    const older = {
      workingTreeDigest: "1".repeat(64),
      capturedAt: "2027-01-01T00:00:00.000Z",
    };
    const newer = {
      workingTreeDigest: "2".repeat(64),
      capturedAt: "2027-01-01T00:05:00.000Z",
    };
    const invalid = {
      workingTreeDigest: "3".repeat(64),
      capturedAt: "not-a-date",
    };
    expect(pickLatestReadonlyBaseline(older, newer)).toBe(newer);
    expect(pickLatestReadonlyBaseline(newer, older)).toBe(newer);
    expect(pickLatestReadonlyBaseline(invalid, older)).toBe(older);
    expect(pickLatestReadonlyBaseline(older, invalid)).toBe(older);
    expect(pickLatestReadonlyBaseline(null, undefined)).toBeNull();

    const tmpDir = mkdtempSync(join(tmpdir(), "tc-ata-ro-dedup-"));
    const repoDir = join(tmpDir, "repo");
    const ledger = new UsageLedger({ dataDir: tmpDir });
    const agentId = "ag-ro-dedup-round";
    try {
      execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "ignore" });
      execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"], { stdio: "ignore" });
      execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"], {
        stdio: "ignore",
      });
      writeFileSync(join(repoDir, "file.txt"), "clean\n", "utf8");
      execFileSync("git", ["-C", repoDir, "add", "file.txt"], { stdio: "ignore" });
      execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });

      const baseRound1 = await captureReadonlyBaseline(repoDir, {
        agentId,
        nowIso: "2027-01-01T00:01:00.000Z",
      });
      const baseRound2 = await captureReadonlyBaseline(repoDir, {
        agentId,
        nowIso: "2027-01-01T00:02:00.000Z",
      });
      expect(baseRound1?.workingTreeDigest).toBe(baseRound2?.workingTreeDigest);

      writeFileSync(join(repoDir, "file.txt"), "dirty\n", "utf8");
      const first = await verifyReadonlyWorkingTree({
        agentId,
        cwd: repoDir,
        baseline: baseRound1,
        source: "turn_after",
        usageLedger: ledger,
      });
      const dupSameRound = await verifyReadonlyWorkingTree({
        agentId,
        cwd: repoDir,
        baseline: baseRound1,
        source: "close_after",
        usageLedger: ledger,
      });
      const secondRound = await verifyReadonlyWorkingTree({
        agentId,
        cwd: repoDir,
        baseline: baseRound2,
        source: "turn_after",
        usageLedger: ledger,
      });
      expect(first.violated && !first.duplicate).toBe(true);
      expect(dupSameRound.violated && dupSameRound.duplicate).toBe(true);
      expect(secondRound.violated && !secondRound.duplicate).toBe(true);

      const events = ledger
        .queryAuditEvents({ category: "policy_guard", limit: 50 })
        .events.filter(
          (e) => e.agentId === agentId && e.action === "bot.dispatch.readonly_violation",
        );
      expect(events).toHaveLength(2);
    } finally {
      clearReadonlyViolationDedup(agentId);
      ledger.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
