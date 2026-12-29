import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cloneDefaultHostModelRoutingSettings,
  TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY,
  TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY,
  TEAM_COLLAB_ROUTING_META_KEY,
  type AgentRoutingMetadata,
  type BotDefinition,
  type HostModelRoutingSettings,
} from "../shared/contracts.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import { ModelRouter } from "../server/model-router.js";
import { RoutingExecutionKernel } from "../server/routing-execution-kernel.js";
import { ProviderCircuitBreaker, RoutingFailoverManager } from "../server/routing-failover.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

function makeMultiProviderSnapshot(
  entries: Array<{
    provider: string;
    models: Array<{ id: string }>;
    modes?: Array<{ id: string }>;
  }>,
) {
  return {
    providers: {
      snapshot: async () => ({
        providers: entries.map((e) => ({
          id: e.provider,
          provider: e.provider,
          enabled: true,
          status: "available",
          models: e.models,
          ...(e.modes ? { modes: e.modes } : {}),
        })),
      }),
    },
  };
}

function makeRoutingSettings(): HostModelRoutingSettings {
  const base = cloneDefaultHostModelRoutingSettings();
  return {
    ...base,
    enabled: true,
    circuitBreaker: {
      ...base.circuitBreaker,
      failureThreshold: 2,
      cooldownSec: 60,
      quotaMaxCooldownSec: 120,
    },
    presets: {
      ...base.presets,
      impl: {
        ...base.presets.impl!,
        preferredModels: ["claude/sonnet"],
        fallbackChain: [
          { provider: "codex/gpt-5", strategy: "peer_first" },
          { provider: "gemini/pro-2", strategy: "tier_down" },
        ],
        maxToolCalls: 20,
        softMaxToolCalls: 12,
        maxTurns: 6,
      },
      review: {
        ...base.presets.review!,
        preferredModels: ["claude/sonnet"],
        fallbackChain: [{ provider: "codex/gpt-5", strategy: "peer_first" }],
        readonly: true,
        maxToolCalls: 15,
        softMaxToolCalls: 10,
        maxTurns: 4,
      },
      scheduled: {
        ...base.presets.scheduled!,
        preferredModels: ["claude/sonnet"],
        fallbackChain: [{ provider: "codex/gpt-5", strategy: "peer_first" }],
      },
    },
    catalog: {
      "claude/sonnet": {
        enabled: true,
        family: "anthropic",
        tier: "standard",
        caps: {},
        excludePresets: [],
      },
      "codex/gpt-5": {
        enabled: true,
        family: "openai",
        tier: "standard",
        caps: {},
        excludePresets: [],
      },
      "gemini/pro-2": {
        enabled: true,
        family: "google",
        tier: "standard",
        caps: {},
        excludePresets: [],
      },
    },
  };
}

function makeBaseDecision(
  provider: string,
  overrides?: Partial<AgentRoutingMetadata>,
): AgentRoutingMetadata {
  const family = provider.split("/")[0] ?? "unknown";
  return {
    presetId: "impl",
    tier: "standard",
    plannedProvider: provider,
    actualProvider: provider,
    providerFamily: family,
    readonly: false,
    leaf: false,
    heterogeneous: false,
    heterogeneousDegraded: false,
    fallbackUsed: false,
    reason: "test_route",
    failoverHops: 0,
    relayDepth: 0,
    triggerSource: "manual",
    risk: "low",
    decidedAt: "2026-12-29T00:00:00.000Z",
    ...overrides,
  };
}

function makeBaseAdapted(
  provider: string,
  modeCandidates: Array<string | undefined> = ["full-access"],
) {
  return {
    providerSpec: provider,
    providerId: provider.split("/")[0]!,
    modelId: provider.split("/")[1],
    modeId: modeCandidates[0],
    modeCandidates,
    modeStripped: modeCandidates.length === 1 && modeCandidates[0] === undefined,
    modeGuard: {
      outcome: "pass" as const,
      reason: "default_selected",
      requestedModeId: modeCandidates[0] ?? null,
      candidates: modeCandidates.filter((m): m is string => typeof m === "string"),
    },
    thinkingStripped: false,
  };
}

function getActiveSlotCount(failover: RoutingFailoverManager, providers: string[]): number {
  let total = 0;
  for (const p of providers) {
    total += failover.getCandidateConcurrency(p).modelActive;
  }
  return total;
}

describe("RoutingExecutionKernel", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let bot: BotDefinition;
  let settings: HostModelRoutingSettings;
  let breaker: ProviderCircuitBreaker;
  let failover: RoutingFailoverManager;
  let router: ModelRouter;
  let beginCreateSpy: ReturnType<typeof vi.fn<(workspaceId: string) => void>>;
  let endCreateSpy: ReturnType<typeof vi.fn<(workspaceId: string) => void>>;
  let kernel: RoutingExecutionKernel;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "routing-kernel-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    bot = makeBotDefinition({
      id: "kernel-bot",
      name: "Kernel Bot",
      provider: "claude",
      model: "sonnet",
      primaryAgentId: "ag_old_1",
      schedules: [],
    });
    botStore.upsertBot(bot);
    settings = makeRoutingSettings();
    breaker = new ProviderCircuitBreaker({ getSettings: () => settings.circuitBreaker });
    failover = new RoutingFailoverManager({ circuitBreaker: breaker });
    router = new ModelRouter({
      getHostModelRoutingSettings: () => settings,
      circuitBreaker: breaker,
      routingFailover: failover,
    });
    beginCreateSpy = vi.fn<(workspaceId: string) => void>();
    endCreateSpy = vi.fn<(workspaceId: string) => void>();
    kernel = new RoutingExecutionKernel({
      botStore,
      memoryStore,
      modelRouter: router,
      routingFailover: failover,
      botTaskService: {
        beginPluginDispatchCreate: beginCreateSpy,
        endPluginDispatchCreate: endCreateSpy,
      },
      getHostModelRoutingSettings: () => settings,
      getHostId: () => "host-1",
    });
  });

  afterEach(() => {
    failover.dispose();
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("1. pairs concurrency slots and begin/endPluginDispatchCreate with zero leaks across success, mode downgrade, create error, and route exhaustion", async () => {
    const providers = ["claude/sonnet", "codex/gpt-5", "gemini/pro-2"];

    // (a) Success transfers reservation slot to handle.id and releases pending key.
    const okRes = await kernel.executeRoutedCreate({
      bot,
      paseo: {} as never,
      scope: "dispatched_child",
      reservationPrefix: "dispatch",
      maxHops: 3,
      beforeCreateWorkspaceId: "ws_ok",
      resolveRoute: async () => ({
        ok: true,
        decision: makeBaseDecision("claude/sonnet"),
        adapted: makeBaseAdapted("claude/sonnet", ["full-access"]),
        repoConfig: null,
        summary: "ok",
        firstByteTimeoutSec: 30,
      }),
      createAgent: async () => ({ id: "ag_ok_1" }),
    });
    expect(okRes.ok).toBe(true);
    expect(getActiveSlotCount(failover, providers)).toBe(1);
    expect(beginCreateSpy).toHaveBeenCalledWith("ws_ok");
    expect(endCreateSpy).toHaveBeenCalledWith("ws_ok");
    failover.releaseConcurrencySlot("ag_ok_1");
    expect(getActiveSlotCount(failover, providers)).toBe(0);

    // (b) Mode downgrade retries candidate mode within the same slot and transfers once.
    const triedModes: Array<string | undefined> = [];
    const downgradeRes = await kernel.executeRoutedCreate({
      bot,
      paseo: {} as never,
      scope: "dispatched_child",
      reservationPrefix: "dispatch",
      maxHops: 1,
      beforeCreateWorkspaceId: "ws_mode",
      resolveRoute: async () => ({
        ok: true,
        decision: makeBaseDecision("codex/gpt-5"),
        adapted: makeBaseAdapted("codex/gpt-5", ["full-access", "default", undefined]),
        repoConfig: null,
        summary: "downgrade",
        firstByteTimeoutSec: 30,
      }),
      createAgent: async (_attempt, candidateMode) => {
        triedModes.push(candidateMode);
        if (candidateMode === "full-access") {
          throw new Error("Unsupported modeId: full-access");
        }
        return { id: "ag_mode_1" };
      },
    });
    expect(downgradeRes.ok).toBe(true);
    if (downgradeRes.ok) {
      expect(downgradeRes.appliedMode).toBe("default");
    }
    expect(triedModes).toEqual(["full-access", "default"]);
    expect(getActiveSlotCount(failover, providers)).toBe(1);
    expect(beginCreateSpy).toHaveBeenCalledWith("ws_mode");
    expect(endCreateSpy).toHaveBeenCalledWith("ws_mode");
    failover.releaseConcurrencySlot("ag_mode_1");
    expect(getActiveSlotCount(failover, providers)).toBe(0);

    // (c) Create exception releases reservation slot and balances endPluginDispatchCreate.
    const failRes = await kernel.executeRoutedCreate({
      bot,
      paseo: {} as never,
      scope: "dispatched_child",
      reservationPrefix: "dispatch",
      maxHops: 2,
      beforeCreateWorkspaceId: "ws_fail",
      resolveRoute: async ({ hop }) => ({
        ok: true,
        decision: makeBaseDecision(hop === 0 ? "claude/sonnet" : "codex/gpt-5"),
        adapted: makeBaseAdapted(hop === 0 ? "claude/sonnet" : "codex/gpt-5", ["default"]),
        repoConfig: null,
        summary: "fail",
        firstByteTimeoutSec: 30,
      }),
      createAgent: async () => {
        throw new Error("503 service unavailable");
      },
    });
    expect(failRes.ok).toBe(false);
    expect(getActiveSlotCount(failover, providers)).toBe(0);
    expect(beginCreateSpy.mock.calls.filter(([ws]) => ws === "ws_fail")).toHaveLength(2);
    expect(endCreateSpy.mock.calls.filter(([ws]) => ws === "ws_fail")).toHaveLength(2);

    // (d) Route exhaustion allocates zero slots and never invokes begin/endPluginDispatchCreate.
    const beforeBegin = beginCreateSpy.mock.calls.length;
    const exhaustedRes = await kernel.executeRoutedCreate({
      bot,
      paseo: {} as never,
      scope: "managed_thread",
      reservationPrefix: "managed",
      maxHops: 3,
      beforeCreateWorkspaceId: "ws_exhaust",
      resolveRoute: async () => ({
        ok: false,
        reason: "circuit_open",
        message: "all providers unavailable",
      }),
      createAgent: async () => ({ id: "never" }),
    });
    expect(exhaustedRes.ok).toBe(false);
    if (!exhaustedRes.ok) {
      expect(exhaustedRes.routeResolutionFailed).toBe(true);
      expect(exhaustedRes.failedAtHop).toBe(0);
    }
    expect(getActiveSlotCount(failover, providers)).toBe(0);
    expect(beginCreateSpy.mock.calls.length).toBe(beforeBegin);
  });

  it("2. performs 3-hop failover on retryable errors and skips circuit breaker on non-retryable errors", async () => {
    const hopSequence = ["claude/sonnet", "codex/gpt-5", "gemini/pro-2"];
    const res = await kernel.executeRoutedCreate({
      bot,
      paseo: {} as never,
      scope: "managed_thread",
      reservationPrefix: "managed",
      maxHops: 3,
      resolveRoute: async ({ hop, plannedProvider }) => {
        const provider = hopSequence[hop]!;
        return {
          ok: true,
          decision: makeBaseDecision(provider, {
            plannedProvider: plannedProvider ?? provider,
          }),
          adapted: makeBaseAdapted(provider, ["default"]),
          repoConfig: null,
          summary: `hop-${hop}`,
          firstByteTimeoutSec: 30,
        };
      },
      createAgent: async (attempt) => {
        if (attempt.hop === 0) throw new Error("429 quota exceeded");
        if (attempt.hop === 1) throw new Error("503 backend unavailable");
        return { id: "ag_hop_2" };
      },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.hop).toBe(2);
      expect(res.handle.id).toBe("ag_hop_2");
      expect(res.decision.plannedProvider).toBe("claude/sonnet");
      expect(res.decision.actualProvider).toBe("gemini/pro-2");
      expect(res.decision.fallbackUsed).toBe(true);
      expect(res.triedProviders).toEqual(["claude/sonnet", "codex/gpt-5"]);
    }
    expect(breaker.getState("claude/sonnet").consecutiveFailures).toBe(1);
    expect(breaker.getState("codex/gpt-5").consecutiveFailures).toBe(1);
    expect(breaker.getState("gemini/pro-2").consecutiveFailures).toBe(0);
    failover.releaseConcurrencySlot("ag_hop_2");

    // Non-retryable error must NOT record circuit failure and must stop immediately at hop 0.
    const nonRetryBreaker = new ProviderCircuitBreaker({
      getSettings: () => settings.circuitBreaker,
    });
    const nonRetryFailover = new RoutingFailoverManager({ circuitBreaker: nonRetryBreaker });
    const nonRetryKernel = new RoutingExecutionKernel({
      botStore,
      memoryStore,
      modelRouter: new ModelRouter({
        getHostModelRoutingSettings: () => settings,
        circuitBreaker: nonRetryBreaker,
        routingFailover: nonRetryFailover,
      }),
      routingFailover: nonRetryFailover,
      getHostModelRoutingSettings: () => settings,
      getHostId: () => "host-1",
    });
    const onExhausted = vi.fn();
    const nonRetryRes = await nonRetryKernel.executeRoutedCreate({
      bot,
      paseo: {} as never,
      scope: "dispatched_child",
      reservationPrefix: "dispatch",
      maxHops: 3,
      onRouteExhausted: onExhausted,
      resolveRoute: async ({ hop }) => ({
        ok: true,
        decision: makeBaseDecision(hopSequence[hop]!),
        adapted: makeBaseAdapted(hopSequence[hop]!, ["default"]),
        repoConfig: null,
        summary: "non-retry",
        firstByteTimeoutSec: 30,
      }),
      createAgent: async () => {
        throw new Error("validation error: invalid thinkingOptionId");
      },
    });
    expect(nonRetryRes.ok).toBe(false);
    if (!nonRetryRes.ok) {
      expect(nonRetryRes.reason).toBe("non_retryable");
      expect(nonRetryRes.failedAtHop).toBe(0);
    }
    expect(nonRetryBreaker.getState("claude/sonnet").consecutiveFailures).toBe(0);
    expect(onExhausted).toHaveBeenCalledTimes(1);
    nonRetryFailover.dispose();
  });

  it("3. does not record circuit breaker failure or trigger relay on hard breaker abort", async () => {
    const createSpy = vi.fn(async () => ({ id: "should_not_create" }));
    const paseo = {
      ...makeMultiProviderSnapshot([
        { provider: "claude", models: [{ id: "sonnet" }] },
        { provider: "codex", models: [{ id: "gpt-5" }] },
      ]),
      agents: {
        create: createSpy,
        ref: () => ({ archive: async () => {}, send: async () => {} }),
      },
      workspaces: {
        ref: () => ({ agents: { create: createSpy } }),
      },
    };

    const execRes = await kernel.executeRoutedCreate({
      bot,
      paseo: paseo as never,
      scope: "dispatched_child",
      reservationPrefix: "dispatch",
      maxHops: 3,
      isHardBreakerAbort: () => true,
      resolveRoute: async () => ({
        ok: true,
        decision: makeBaseDecision("claude/sonnet"),
        adapted: makeBaseAdapted("claude/sonnet", ["default"]),
        repoConfig: null,
        summary: "hb",
        firstByteTimeoutSec: 30,
      }),
      createAgent: async () => {
        throw new Error("503 would normally retry");
      },
    });
    expect(execRes.ok).toBe(false);
    if (!execRes.ok) {
      expect(execRes.reason).toBe("hard_breaker");
    }
    expect(breaker.getState("claude/sonnet").consecutiveFailures).toBe(0);

    memoryStore.upsertThread({
      threadId: "thr_hb_1",
      botId: bot.id,
      agentId: "ag_old_1",
      title: "HB Thread",
      isPrimary: true,
      kind: "human",
      createdByMemberId: "alex",
      createdAt: "2026-12-29T00:00:00.000Z",
      lastActivityAt: "2026-12-29T00:00:00.000Z",
    });

    const rolloverRes = await kernel.rolloverManagedThread({
      botId: bot.id,
      sourceThreadId: "thr_hb_1",
      sourceAgentId: "ag_old_1",
      failedProvider: "claude/sonnet",
      reason: "budget_exceeded",
      hardBreakerAbortReason: "Hard breaker triggered: maxToolCalls exceeded",
      paseo: paseo as never,
    });
    expect(rolloverRes).toEqual({ relayed: false, reason: "hard_breaker" });

    const childRes = await kernel.relayDispatchedChild({
      agentId: "ag_child_hb",
      workspaceId: "ws_1",
      failedProvider: "claude/sonnet",
      reason: "budget_exceeded",
      hardBreakerAbortReason: "Hard breaker triggered: maxTurns exceeded",
      metadata: { [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: bot.id },
      paseo: paseo as never,
    });
    expect(childRes).toEqual({ relayed: false, reason: "hard_breaker" });
    expect(createSpy).not.toHaveBeenCalled();
    expect(breaker.getState("claude/sonnet").consecutiveFailures).toBe(0);
    expect(getActiveSlotCount(failover, ["claude/sonnet", "codex/gpt-5"])).toBe(0);
  });

  it("4. forwards readonly (including three-source merge) to appendToolCallBudgetSystemPrompt during child relay", async () => {
    const capturedRequests: Array<{
      config: { systemPrompt?: string };
      labels?: Record<string, string>;
      metadata?: Record<string, string>;
    }> = [];
    let seq = 1;
    const paseo = {
      ...makeMultiProviderSnapshot([
        { provider: "claude", models: [{ id: "sonnet" }] },
        { provider: "codex", models: [{ id: "gpt-5" }] },
      ]),
      workspaces: {
        ref: () => ({
          agents: {
            create: async (req: {
              config: { systemPrompt?: string };
              labels?: Record<string, string>;
              metadata?: Record<string, string>;
            }) => {
              capturedRequests.push(req);
              return { id: `ag_relayed_${seq++}` };
            },
          },
        }),
      },
      agents: {
        ref: () => ({ archive: async () => {}, send: async () => {} }),
      },
    };

    // Case A: readonly=false from metadata must produce non-abort budget guidance (fixes missing readonly passthrough).
    const rwMeta = makeBaseDecision("claude/sonnet", {
      presetId: "impl",
      readonly: false,
      maxToolCalls: 20,
      softMaxToolCalls: 12,
      maxTurns: 6,
    });
    const rwRes = await kernel.relayDispatchedChild({
      agentId: "ag_rw_child",
      workspaceId: "ws_rw",
      failedProvider: "claude/sonnet",
      reason: "quota:429",
      metadata: {
        [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: bot.id,
        [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(rwMeta),
      },
      paseo: paseo as never,
    });
    expect(rwRes.relayed).toBe(true);
    const rwSysPrompt = capturedRequests[0]?.config.systemPrompt ?? "";
    expect(rwSysPrompt).toContain("stops further tool calls (budget exceeded)");
    expect(rwSysPrompt).not.toContain("NO_APPROVE / budget exceeded");
    expect(capturedRequests[0]?.labels?.[TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY]).toBeUndefined();

    // Case B: label-only readonly=true merges across sources and keeps NO_APPROVE abort guidance + readonly label.
    const roLabelMeta = makeBaseDecision("claude/sonnet", {
      presetId: "impl",
      maxToolCalls: 15,
      softMaxToolCalls: 10,
      maxTurns: 4,
    });
    const roRes = await kernel.relayDispatchedChild({
      agentId: "ag_ro_child",
      workspaceId: "ws_ro",
      failedProvider: "claude/sonnet",
      reason: "quota:429",
      labels: { [TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY]: "true" },
      metadata: {
        [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: bot.id,
        [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(roLabelMeta),
      },
      paseo: paseo as never,
    });
    expect(roRes.relayed).toBe(true);
    const roSysPrompt = capturedRequests[1]?.config.systemPrompt ?? "";
    expect(roSysPrompt).toContain("NO_APPROVE / budget exceeded");
    expect(capturedRequests[1]?.labels?.[TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY]).toBe("true");
  });

  it("5. atomically preserves old session, bindings, and slots when managed thread rollover creation or DB commit fails", async () => {
    memoryStore.upsertThread({
      threadId: "thr_atomic_1",
      botId: bot.id,
      agentId: "ag_old_1",
      title: "Atomic Main",
      isPrimary: true,
      kind: "human",
      createdByMemberId: "alex",
      createdAt: "2026-12-29T00:00:00.000Z",
      lastActivityAt: "2026-12-29T00:00:00.000Z",
    });
    router.registerActiveRouting("ag_old_1", makeBaseDecision("claude/sonnet"));
    failover.acquireConcurrencySlot("ag_old_1", "claude/sonnet");

    const archivedIds: string[] = [];
    const failCreatePaseo = {
      ...makeMultiProviderSnapshot([
        { provider: "claude", models: [{ id: "sonnet" }] },
        { provider: "codex", models: [{ id: "gpt-5" }] },
      ]),
      agents: {
        create: async () => {
          throw new Error("host unreachable");
        },
        ref: (id: string) => ({
          archive: async () => {
            archivedIds.push(id);
          },
          send: async () => {},
        }),
      },
    };

    // (a) Create failure: old agent never archived, old slot & routing & DB bindings intact, zero pending slot leak.
    const createFailRes = await kernel.rolloverManagedThread({
      botId: bot.id,
      sourceThreadId: "thr_atomic_1",
      sourceAgentId: "ag_old_1",
      failedProvider: "claude/sonnet",
      reason: "quota:429",
      paseo: failCreatePaseo as never,
    });
    expect(createFailRes).toEqual({ relayed: false, reason: "create_failed" });
    expect(archivedIds).toEqual([]);
    expect(memoryStore.getThread("thr_atomic_1")?.archivedAt).toBeFalsy();
    expect(botStore.getBot(bot.id)?.primaryAgentId).toBe("ag_old_1");
    expect(router.getActiveRouting("ag_old_1")?.actualProvider).toBe("claude/sonnet");
    expect(getActiveSlotCount(failover, ["claude/sonnet", "codex/gpt-5"])).toBe(1);

    // (b) DB commit failure AFTER new agent creation: rolls back new agent & DB state, keeps old agent/bindings intact.
    const createdIds: string[] = [];
    const commitFailPaseo = {
      ...makeMultiProviderSnapshot([
        { provider: "claude", models: [{ id: "sonnet" }] },
        { provider: "codex", models: [{ id: "gpt-5" }] },
      ]),
      agents: {
        create: async () => {
          const id = "ag_new_orphan";
          createdIds.push(id);
          return { id };
        },
        ref: (id: string) => ({
          archive: async () => {
            archivedIds.push(id);
          },
          send: async () => {},
        }),
      },
    };
    const upsertSpy = vi.spyOn(memoryStore, "upsertThread").mockImplementationOnce(() => {
      throw new Error("sqlite disk full");
    });
    const commitFailRes = await kernel.rolloverManagedThread({
      botId: bot.id,
      sourceThreadId: "thr_atomic_1",
      sourceAgentId: "ag_old_1",
      failedProvider: "claude/sonnet",
      reason: "quota:429",
      paseo: commitFailPaseo as never,
    });
    upsertSpy.mockRestore();

    expect(commitFailRes).toEqual({ relayed: false, reason: "commit_failed" });
    expect(createdIds).toEqual(["ag_new_orphan"]);
    expect(archivedIds).toEqual(["ag_new_orphan"]);
    expect(memoryStore.getThread("thr_atomic_1")?.archivedAt).toBeFalsy();
    expect(botStore.getBot(bot.id)?.primaryAgentId).toBe("ag_old_1");
    expect(router.getActiveRouting("ag_old_1")?.actualProvider).toBe("claude/sonnet");
    expect(router.getActiveRouting("ag_new_orphan")).toBeNull();
    expect(getActiveSlotCount(failover, ["claude/sonnet", "codex/gpt-5"])).toBe(1);
    expect(failover.getCandidateConcurrency("codex/gpt-5").modelActive).toBe(0);
  });
});
