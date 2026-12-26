// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  handleAgentTurnAfter,
  type AgentTurnAfterContext,
  type AgentTurnAfterDeps,
  type AgentTurnAfterPayload,
} from "../server/agent-turn-after.js";
import { BotDelegationCoordinator } from "../server/bot-delegation.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotScheduler } from "../server/bot-scheduler.js";
import { BotStore } from "../server/bot-store.js";
import { SecretStore } from "../server/secret-store.js";
import {
  isChildSubagentAgent,
  isTurnStaleForRecord,
  resolveManagedThreadContext,
  type ManagedThreadLike,
} from "../server/turn-routing.js";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  TEAM_COLLAB_BOT_ID_META_KEY,
  TEAM_COLLAB_BOT_SCOPE_META_KEY,
  TEAM_COLLAB_BOT_THREAD_ID_META_KEY,
} from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

const ROSTER = [
  { id: "jerry", name: "Jerry", email: "jerry@example.com", teams: ["core"], enabled: true },
];

function makeManagedMeta(params: {
  botId: string;
  threadId?: string;
  scope?: "team" | "personal";
}) {
  return {
    [TEAM_COLLAB_BOT_ID_META_KEY]: params.botId,
    ...(params.scope ? { [TEAM_COLLAB_BOT_SCOPE_META_KEY]: params.scope } : {}),
    ...(params.threadId ? { [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: params.threadId } : {}),
  };
}

function makeTurnAfterHarness(params: {
  agentId: string;
  metadata?: Record<string, unknown>;
  labels?: Record<string, string>;
  parentAgentId?: string | null;
  outcomeKind?: "completed" | "failed" | "canceled";
  errorMessage?: string;
  botMemoryStore: Partial<AgentTurnAfterDeps["botMemoryStore"]>;
  botStore: Partial<AgentTurnAfterDeps["botStore"]>;
}) {
  const servicePaseo = { tag: "service-paseo" } as unknown as AgentTurnAfterContext["paseo"];
  const contextPaseo = {
    tag: "context-paseo",
    agents: {
      ref: vi.fn(() => ({
        refresh: vi.fn().mockResolvedValue({
          agent: {
            provider: "codex",
            model: "gpt-5",
            title: "Bot Thread",
            labels: params.labels ?? {},
            metadata: params.metadata ?? {},
            lastUsage: { inputTokens: 1, outputTokens: 1 },
          },
        }),
        current: vi.fn().mockReturnValue(null),
      })),
    },
  } as unknown as AgentTurnAfterContext["paseo"];

  const rolloverThreadForProviderRelay = vi.fn(async () => ({ relayed: false as const }));
  const recordThreadTurnCompletion = vi.fn(() => null);
  const deps: AgentTurnAfterDeps = {
    resolveServicePaseo: vi.fn(() => servicePaseo),
    capturePaseo: vi.fn(),
    fetchTimelineForTurn: vi.fn(async () => ({
      entries: [
        { turnId: "turn_1", item: { type: "user_message", text: "Run check" } },
        ...(params.outcomeKind === "failed"
          ? [
              {
                turnId: "turn_1",
                item: { type: "error", message: params.errorMessage ?? "429 quota exceeded" },
              },
            ]
          : [
              {
                turnId: "turn_1",
                item: { type: "assistant_message", text: "All good." },
              },
            ]),
      ],
      pageInfo: { hasMore: false },
    })),
    fetchWorkspaceSnapshot: vi.fn(async () => null),
    ensureHostIdentity: vi.fn(async () => ({ hostId: "m4", hostLabel: "M4" })),
    getCachedHostId: vi.fn(() => "m4"),
    getCachedSettings: vi.fn(() => DEFAULT_TEAM_COLLAB_SETTINGS),
    getCachedSoundSettingsRevision: vi.fn(() => "rev_1"),
    getWorkspaceSoundMeta: vi.fn(() => undefined),
    turnStartedAtMsByKey: new Map(),
    markSnapshotBriefsDirty: vi.fn(),
    invalidateSnapshotCache: vi.fn(),
    recordObservedTurnToolCalls: vi.fn(() => ({
      count: 0,
      turnCount: 0,
      exceeded: false,
      softExceeded: false,
      shouldAbort: false,
    })),
    routingFailover: { onTurnEnd: vi.fn(() => false) },
    botTaskService: {
      hasLinkedTaskForAgent: vi.fn(() => false),
      handleLinkedAgentTurnAfter: vi.fn(async () => undefined),
    },
    triageMonitor: {
      markAgentLive: vi.fn(),
      clearLiveIssueForAgent: vi.fn(),
      consumeRecentUserInterrupt: vi.fn(() => false),
      evaluateAndNotifyBudgets: vi.fn(),
      bumpRevision: vi.fn(() => "rev_2"),
    },
    attributionGuard: {
      resolveAgentEffectiveOwner: vi.fn(async () => ({
        owner: null,
        workspaceId: null,
        cwd: null,
      })),
      handleAgentTurnAfterReloadIfNeeded: vi.fn(async () => false),
    },
    botMemoryStore: {
      getThreadByAgentId: vi.fn(() => null),
      getThread: vi.fn(() => null),
      listThreads: vi.fn(() => []),
      recordThreadTurnCompletion,
      appendLearnedPreferenceIfNovel: vi.fn(() => ({ appended: false, relPath: "" })),
      deliveryGate: { claimEmittedPrEvent: vi.fn(() => false) },
      ...params.botMemoryStore,
    },
    botStore: {
      getBot: vi.fn(() => null),
      upsertBot: vi.fn(),
      ...params.botStore,
    },
    secretStore: { getEffectiveRoster: vi.fn(() => ROSTER) },
    usageLedger: {
      registerRepoDirectory: vi.fn(),
      recordTurnEnd: vi.fn(),
      recordAuditEvent: vi.fn(),
    },
    gitConfigurator: {
      inspectGitDirectory: vi.fn(async () => ({ isGitRepo: false, currentBranch: null }) as never),
      listRemoteUrls: vi.fn(async () => []),
    },
    modelRouter: { getActiveRouting: vi.fn(() => null) },
    circuitBreaker: { recordSuccess: vi.fn(), recordFailure: vi.fn(() => null) },
    botRuntime: {
      rolloverThreadForProviderRelay,
      relayDispatchedChildAgent: vi.fn(async () => ({ relayed: false as const })),
      maybeAutoNameThreadFromMessage: vi.fn(async () => null),
      maybeAdoptHostThreadTitle: vi.fn(() => null),
      handleScheduledRunTurnAfter: vi.fn(async () => ({ settledRunId: null, notified: false })),
      handleDispatchedAgentTurnAfter: vi.fn(async () => undefined),
    },
    botDelegation: {
      handleBotTurnAfter: vi.fn(async () => undefined),
      handleCallerTurnAfter: vi.fn(async () => undefined),
      clearTurnMutatedTasks: vi.fn(),
    },
    botScheduler: {
      evaluatePostTurnBudget: vi.fn(async () => false),
      handlePluginEvent: vi.fn(async () => []),
    },
    soundAlertHub: { emitTurnStopAlert: vi.fn(() => null) },
    namingManager: { isInternalAgent: vi.fn(() => false), handleAgentTurnPrompt: vi.fn() },
    routingEscalation: { handleOuterTaskTurnOutcome: vi.fn(async () => undefined) },
    now: () => 1_700_000_010_000,
  };

  const payload = {
    agent: {
      id: params.agentId,
      workspaceId: null,
      parentAgentId: params.parentAgentId ?? null,
      cwd: "/tmp/bot",
      title: "Bot Thread",
      provider: "codex",
      background: false,
      metadata: params.metadata ?? {},
      labels: params.labels ?? {},
    },
    turnId: "turn_1",
    outcome:
      params.outcomeKind === "failed"
        ? { kind: "failed", error: { message: params.errorMessage ?? "429 quota exceeded" } }
        : { kind: params.outcomeKind ?? "completed" },
  } as unknown as AgentTurnAfterPayload;

  return {
    deps,
    payload,
    context: { paseo: contextPaseo, signal: new AbortController().signal },
    rolloverThreadForProviderRelay,
    recordThreadTurnCompletion,
  };
}

describe("server/turn-routing.ts", () => {
  it("stays pure with zero node:* imports", () => {
    const src = fs.readFileSync(path.resolve("server/turn-routing.ts"), "utf8");
    expect(src).not.toMatch(/from\s+["']node:/);
  });

  describe("resolveManagedThreadContext", () => {
    it("prefers getThreadByAgentId over meta.threadId and skips secondary lookups on hit", () => {
      const thrByAgent: ManagedThreadLike = {
        threadId: "thr_agent",
        botId: "bot_thread",
        agentId: "ag_1",
      };
      const getThreadByAgentId = vi.fn(() => thrByAgent);
      const getThread = vi.fn(() => ({ threadId: "thr_meta", botId: "bot_meta", agentId: "ag_x" }));
      const listThreadsForBot = vi.fn(() => []);

      const res = resolveManagedThreadContext({
        agentId: "ag_1",
        metadata: makeManagedMeta({ botId: "bot_meta", threadId: "thr_meta" }),
        getThreadByAgentId,
        getThread,
        listThreadsForBot,
      });

      expect(res).toEqual({
        thread: thrByAgent,
        threadId: "thr_agent",
        botId: "bot_meta",
      });
      expect(getThreadByAgentId).toHaveBeenCalledWith("ag_1");
      expect(getThread).not.toHaveBeenCalled();
      expect(listThreadsForBot).not.toHaveBeenCalled();
    });

    it("falls back to meta.threadId, preserves meta.botId precedence, and skips listThreadsForBot", () => {
      const thrMeta: ManagedThreadLike = {
        threadId: "thr_meta",
        botId: "bot_from_thread",
        agentId: "ag_old",
      };
      const getThread = vi.fn(() => thrMeta);
      const listThreadsForBot = vi.fn(() => []);

      const res = resolveManagedThreadContext({
        agentId: "ag_1",
        metadata: makeManagedMeta({ botId: "bot_meta", threadId: "thr_meta" }),
        getThreadByAgentId: () => null,
        getThread,
        listThreadsForBot,
      });

      expect(res).toEqual({
        thread: thrMeta,
        threadId: "thr_meta",
        botId: "bot_meta",
      });
      expect(getThread).toHaveBeenCalledWith("thr_meta");
      expect(listThreadsForBot).not.toHaveBeenCalled();
    });

    it("scans listThreadsForBot only when the first two lookups miss and botId is known", () => {
      const thrListed: ManagedThreadLike = {
        threadId: "thr_listed",
        botId: "bot_meta",
        agentId: "ag_1",
      };
      const listThreadsForBot = vi.fn(() => [
        { threadId: "thr_other", botId: "bot_meta", agentId: "ag_other" },
        thrListed,
      ]);

      const res = resolveManagedThreadContext({
        agentId: "ag_1",
        metadata: makeManagedMeta({ botId: "bot_meta", threadId: "thr_stale" }),
        getThreadByAgentId: () => null,
        getThread: () => null,
        listThreadsForBot,
      });

      expect(listThreadsForBot).toHaveBeenCalledWith("bot_meta");
      expect(res).toEqual({
        thread: thrListed,
        threadId: "thr_listed",
        botId: "bot_meta",
      });
    });

    it("returns all nulls when metadata and thread lookups all miss", () => {
      const getThread = vi.fn(() => null);
      const listThreadsForBot = vi.fn(() => []);

      const res = resolveManagedThreadContext({
        agentId: "ag_unknown",
        metadata: {},
        getThreadByAgentId: () => null,
        getThread,
        listThreadsForBot,
      });

      expect(res).toEqual({ thread: null, threadId: null, botId: null });
      expect(getThread).not.toHaveBeenCalled();
      expect(listThreadsForBot).not.toHaveBeenCalled();
    });

    it("falls back to thread.botId when metadata lacks botId", () => {
      const thr: ManagedThreadLike = { threadId: "thr_1", botId: "bot_1", agentId: "ag_1" };
      const res = resolveManagedThreadContext({
        agentId: "ag_1",
        metadata: null,
        getThreadByAgentId: () => thr,
        getThread: () => null,
      });
      expect(res).toEqual({ thread: thr, threadId: "thr_1", botId: "bot_1" });
    });

    it("keeps meta.threadId and botId when listThreadsForBot is omitted and getThread misses", () => {
      const res = resolveManagedThreadContext({
        agentId: "ag_1",
        metadata: makeManagedMeta({ botId: "bot_meta", threadId: "thr_meta" }),
        getThreadByAgentId: () => null,
        getThread: () => null,
      });
      expect(res).toEqual({ thread: null, threadId: "thr_meta", botId: "bot_meta" });
    });
  });

  describe("isTurnStaleForRecord", () => {
    const baseIso = "2026-12-25T00:00:10.000Z";
    const baseMs = Date.parse(baseIso);

    it("returns true only when turnStartedAtMs is strictly earlier than recordCreatedAt", () => {
      expect(isTurnStaleForRecord({ turnStartedAtMs: baseMs - 1, recordCreatedAt: baseIso })).toBe(
        true,
      );
      expect(isTurnStaleForRecord({ turnStartedAtMs: baseMs - 1, recordCreatedAt: baseMs })).toBe(
        true,
      );
    });

    it("returns false for equal, later, missing, or invalid inputs", () => {
      expect(isTurnStaleForRecord({ turnStartedAtMs: baseMs, recordCreatedAt: baseIso })).toBe(
        false,
      );
      expect(isTurnStaleForRecord({ turnStartedAtMs: baseMs + 1, recordCreatedAt: baseIso })).toBe(
        false,
      );
      expect(isTurnStaleForRecord({ turnStartedAtMs: null, recordCreatedAt: baseIso })).toBe(false);
      expect(isTurnStaleForRecord({ turnStartedAtMs: undefined, recordCreatedAt: baseIso })).toBe(
        false,
      );
      expect(isTurnStaleForRecord({ turnStartedAtMs: Number.NaN, recordCreatedAt: baseIso })).toBe(
        false,
      );
      expect(
        isTurnStaleForRecord({
          turnStartedAtMs: Number.POSITIVE_INFINITY,
          recordCreatedAt: baseIso,
        }),
      ).toBe(false);
      expect(isTurnStaleForRecord({ turnStartedAtMs: baseMs - 1, recordCreatedAt: null })).toBe(
        false,
      );
      expect(
        isTurnStaleForRecord({ turnStartedAtMs: baseMs - 1, recordCreatedAt: undefined }),
      ).toBe(false);
      expect(
        isTurnStaleForRecord({ turnStartedAtMs: baseMs - 1, recordCreatedAt: Number.NaN }),
      ).toBe(false);
      expect(isTurnStaleForRecord({ turnStartedAtMs: baseMs - 1, recordCreatedAt: "   " })).toBe(
        false,
      );
      expect(
        isTurnStaleForRecord({ turnStartedAtMs: baseMs - 1, recordCreatedAt: "not-a-date" }),
      ).toBe(false);
    });
  });

  describe("isChildSubagentAgent", () => {
    it("detects parentAgentId and paseo.parent-agent-id label while ignoring blanks", () => {
      expect(isChildSubagentAgent({ parentAgentId: "ag_parent" })).toBe(true);
      expect(
        isChildSubagentAgent({ parentAgentId: null }, { "paseo.parent-agent-id": "ag_parent" }),
      ).toBe(true);
      expect(isChildSubagentAgent({ parentAgentId: "  " }, { "paseo.parent-agent-id": "  " })).toBe(
        false,
      );
      expect(isChildSubagentAgent({ parentAgentId: null }, null)).toBe(false);
      expect(isChildSubagentAgent({})).toBe(false);
    });
  });

  describe("cross-path consistency", () => {
    let tmpDir: string;
    let botStore: BotStore;
    let memoryStore: BotMemoryStore;
    let secretStore: SecretStore;
    let scheduler: BotScheduler;
    let runtime: BotRuntime;
    let coordinator: BotDelegationCoordinator;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-turn-routing-"));
      botStore = new BotStore({ dataDir: tmpDir });
      memoryStore = new BotMemoryStore(botStore);
      secretStore = new SecretStore({ dataDir: tmpDir });
      runtime = new BotRuntime({
        botStore,
        memoryStore,
        secretStore,
        getHostId: () => "m4",
        getRosterMembers: () => ROSTER,
        getScheduler: () => scheduler,
      });
      scheduler = new BotScheduler({
        botStore,
        memoryStore,
        botRuntime: runtime,
        getHostId: () => "m4",
      });
      coordinator = new BotDelegationCoordinator({
        botStore,
        memoryStore,
        botRuntime: runtime,
        getScheduler: () => scheduler,
        getHostId: () => "m4",
        getRosterMembers: () => ROSTER,
      });
    });

    afterEach(() => {
      coordinator.dispose();
      memoryStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("rejects stale turns and accepts reload turns without turnStartedAtMs consistently across delegation and dispatch", async () => {
      const bot = makeBotDefinition({ id: "ops-bot", name: "Ops Bot", scope: "team" });
      botStore.upsertBot(bot);
      const createdAt = "2026-12-25T00:01:00.000Z";
      const createdAtMs = Date.parse(createdAt);

      const del = memoryStore.createDelegation({
        delegationId: "del_stale_1",
        botId: bot.id,
        botName: bot.name,
        botThreadId: "thr_del_1",
        botAgentId: "ag_bot_1",
        callerAgentId: "ag_caller_1",
        callerWorkspaceId: "ws_1",
        callerTitle: "Caller",
        actorMemberId: "jerry",
        taskSummary: "Stale check",
        mode: "async",
        status: "running",
        resultSummary: null,
        callbackDelivered: false,
        createdAt,
        updatedAt: createdAt,
        completedAt: null,
      });
      const dsp = memoryStore.createBotDispatch({
        dispatchId: "dsp_stale_1",
        sourceBotId: bot.id,
        sourceThreadId: "thr_src_1",
        targetAgentId: "ag_worker_1",
        workspaceId: "ws_1",
        action: "send",
        notifyOnComplete: false,
        promptPreview: "Stale dispatch check",
        createdAt,
      });

      // Stale turn started before record creation: both paths ignore it.
      await coordinator.handleBotTurnAfter({
        botAgentId: "ag_bot_1",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Stale output",
        turnStartedAtMs: createdAtMs - 5_000,
        paseo: null,
      });
      await runtime.handleDispatchedAgentTurnAfter({
        agentId: "ag_worker_1",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultSummary: "Stale output",
        turnStartedAtMs: createdAtMs - 5_000,
        paseo: null,
      });

      expect(memoryStore.getDelegation(del.delegationId)?.status).toBe("running");
      expect(memoryStore.getBotDispatch(dsp.dispatchId)?.status).toBe("running");

      // Reload fallback without turnStartedAtMs: both paths settle the record.
      await coordinator.handleBotTurnAfter({
        botAgentId: "ag_bot_1",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Fresh output",
        turnStartedAtMs: null,
        paseo: null,
      });
      await runtime.handleDispatchedAgentTurnAfter({
        agentId: "ag_worker_1",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultSummary: "Fresh output",
        turnStartedAtMs: null,
        paseo: null,
      });

      expect(memoryStore.getDelegation(del.delegationId)?.status).toBe("completed");
      expect(memoryStore.getBotDispatch(dsp.dispatchId)?.status).toBe("completed");
    });

    it("resolves identical sourceThreadId and activeThreadId in agent-turn-after for meta-only and listThreads-only threads", async () => {
      const bot = makeBotDefinition({ id: "ops-bot", name: "Ops Bot", scope: "team" });
      const metaOnlyThread = {
        threadId: "thr_meta_only",
        botId: bot.id,
        agentId: "ag_old",
        isPrimary: false,
        createdByMemberId: "jerry",
      };
      const hMeta = makeTurnAfterHarness({
        agentId: "ag_new_meta",
        metadata: makeManagedMeta({ botId: bot.id, threadId: "thr_meta_only", scope: "team" }),
        outcomeKind: "failed",
        errorMessage: "429 quota exceeded",
        botMemoryStore: {
          getThreadByAgentId: vi.fn(() => null),
          getThread: vi.fn((id: string) =>
            id === "thr_meta_only" ? (metaOnlyThread as never) : null,
          ),
          listThreads: vi.fn(() => []),
        },
        botStore: { getBot: vi.fn(() => bot) },
      });
      await handleAgentTurnAfter(hMeta.payload, hMeta.context, hMeta.deps);
      expect(hMeta.rolloverThreadForProviderRelay).toHaveBeenCalledWith(
        expect.objectContaining({ sourceThreadId: "thr_meta_only" }),
      );
      expect(hMeta.recordThreadTurnCompletion).toHaveBeenCalledWith(
        "thr_meta_only",
        expect.anything(),
      );

      // listThreads-only thread: both relay sourceThreadId and settle activeThreadId resolve thr_listed.
      const listedThread = {
        threadId: "thr_listed",
        botId: bot.id,
        agentId: "ag_listed",
        isPrimary: false,
        createdByMemberId: "jerry",
      };
      const hListed = makeTurnAfterHarness({
        agentId: "ag_listed",
        metadata: makeManagedMeta({ botId: bot.id, threadId: "thr_stale_meta", scope: "team" }),
        outcomeKind: "failed",
        errorMessage: "429 quota exceeded",
        botMemoryStore: {
          getThreadByAgentId: vi.fn(() => null),
          getThread: vi.fn(() => null),
          listThreads: vi.fn(() => [listedThread as never]),
        },
        botStore: { getBot: vi.fn(() => bot) },
      });
      await handleAgentTurnAfter(hListed.payload, hListed.context, hListed.deps);
      expect(hListed.rolloverThreadForProviderRelay).toHaveBeenCalledWith(
        expect.objectContaining({ sourceThreadId: "thr_listed" }),
      );
      expect(hListed.recordThreadTurnCompletion).toHaveBeenCalledWith(
        "thr_listed",
        expect.anything(),
      );
    });

    it("resolves managed caller context in bot-delegation consistently with meta-only and omits listThreadsForBot scan", () => {
      const bot = makeBotDefinition({ id: "ops-bot", name: "Ops Bot", scope: "team" });
      botStore.upsertBot(bot);
      memoryStore.upsertThread({
        threadId: "thr_meta_caller",
        botId: bot.id,
        agentId: "ag_thread_owner",
        title: "Meta thread",
        isPrimary: false,
        kind: "human",
        createdByMemberId: "jerry",
        createdAt: "2026-12-25T00:00:00.000Z",
        lastActivityAt: "2026-12-25T00:00:00.000Z",
      });
      const listThreadsSpy = vi.spyOn(memoryStore, "listThreads");

      const resolveCaller = (
        coordinator as unknown as {
          resolveManagedCallerContext: (params: { agentId: string; metadata?: unknown }) => {
            ok: boolean;
            callerBot?: { id: string };
            callerThreadId?: string | null;
          };
        }
      ).resolveManagedCallerContext.bind(coordinator);

      const metaOnly = resolveCaller({
        agentId: "ag_different",
        metadata: makeManagedMeta({ botId: bot.id, threadId: "thr_meta_caller", scope: "team" }),
      });
      expect(metaOnly).toMatchObject({
        ok: true,
        callerBot: { id: bot.id },
        callerThreadId: "thr_meta_caller",
      });

      const unknownWithMetaBot = resolveCaller({
        agentId: "ag_missing",
        metadata: makeManagedMeta({ botId: bot.id, scope: "team" }),
      });
      expect(unknownWithMetaBot).toMatchObject({
        ok: true,
        callerBot: { id: bot.id },
        callerThreadId: null,
      });
      expect(listThreadsSpy).not.toHaveBeenCalled();
    });

    it("treats parentAgentId and paseo.parent-agent-id label identically as child subagents in agent-turn-after", async () => {
      const bot = makeBotDefinition({ id: "ops-bot", name: "Ops Bot", scope: "team" });
      const variants: Array<{ parentAgentId: string | null; labels: Record<string, string> }> = [
        { parentAgentId: "ag_parent", labels: {} },
        { parentAgentId: null, labels: { "paseo.parent-agent-id": "ag_parent" } },
      ];
      for (const variant of variants) {
        const h = makeTurnAfterHarness({
          agentId: "ag_child",
          metadata: makeManagedMeta({ botId: bot.id, threadId: "thr_child", scope: "team" }),
          parentAgentId: variant.parentAgentId,
          labels: variant.labels,
          outcomeKind: "failed",
          errorMessage: "429 quota exceeded",
          botMemoryStore: {
            getThreadByAgentId: vi.fn(() => null),
            getThread: vi.fn(() => null),
          },
          botStore: { getBot: vi.fn(() => bot) },
        });
        await handleAgentTurnAfter(h.payload, h.context, h.deps);
        expect(h.rolloverThreadForProviderRelay).not.toHaveBeenCalled();
        expect(h.recordThreadTurnCompletion).not.toHaveBeenCalled();
      }
    });
  });
});
