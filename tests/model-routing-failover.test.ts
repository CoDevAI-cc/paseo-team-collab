// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginCleanup, SettingsDefinition } from "@getpaseo/plugin";
import type { AgentToolContext, PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotScheduler } from "../server/bot-scheduler.js";
import { BotStore } from "../server/bot-store.js";
import { createBotBuiltinTools } from "../server/bot-tools.js";
import {
  applyDispatchOpenBeforeGuard,
  clearDispatchToolCallBudget,
  evaluateReadonlyDispatchPermissionGuard,
} from "../server/dispatch-guards.js";
import { ModelRouter } from "../server/model-router.js";
import {
  buildChildRelayKey,
  buildCrossProviderRelayPrompt,
  classifyFailoverError,
  inspectTurnSideEffects,
  ProviderCircuitBreaker,
  RoutingFailoverManager,
} from "../server/routing-failover.js";
import { SecretStore } from "../server/secret-store.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  cloneDefaultHostModelRoutingSettings,
  DEFAULT_TEAM_COLLAB_SETTINGS,
  TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY,
  TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY,
  TEAM_COLLAB_ROUTING_META_KEY,
  type AgentRoutingMetadata,
  type HostModelRoutingSettings,
  type TeamCollabSettings,
} from "../shared/contracts.js";
import { extractTurnArtifacts } from "../shared/turn-classifier.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

function makeMultiProviderSnapshot(
  entries: Array<{
    provider: string;
    enabled?: boolean;
    status?: string;
    modes?: Array<{ id: string; isUnattended?: boolean }>;
    models?: Array<{ id: string; thinkingOptions?: Array<{ id: string; isDefault?: boolean }> }>;
  }>,
) {
  return {
    providers: {
      snapshot: async () => ({
        entries: entries.map((e) => ({
          provider: e.provider,
          enabled: e.enabled ?? true,
          status: e.status ?? "ready",
          modes: e.modes ?? [
            { id: "plan", isUnattended: false },
            { id: "auto", isUnattended: true },
          ],
          models: e.models ?? [{ id: "default" }],
        })),
      }),
    },
  };
}

function makeTestRoutingSettings(
  overrides?: Partial<HostModelRoutingSettings>,
): HostModelRoutingSettings {
  const base = cloneDefaultHostModelRoutingSettings();
  return {
    ...base,
    catalog: {
      "claude/sonnet": {
        enabled: true,
        family: "anthropic",
        tier: "standard",
        caps: { tools: true },
        excludePresets: [],
      },
      "claude/opus": {
        enabled: true,
        family: "anthropic",
        tier: "plan",
        caps: { tools: true },
        excludePresets: [],
      },
      "codex/gpt-5": {
        enabled: true,
        family: "openai",
        tier: "standard",
        caps: { tools: true },
        excludePresets: [],
      },
      "pi/deepseek": {
        enabled: true,
        family: "deepseek",
        tier: "standard",
        caps: { tools: true },
        excludePresets: [],
      },
      "gemini/flash": {
        enabled: true,
        family: "google",
        tier: "fast",
        caps: { tools: true },
        excludePresets: [],
      },
      "codex/gpt-5-mini": {
        enabled: true,
        family: "openai",
        tier: "fast",
        caps: { tools: true },
        excludePresets: [],
      },
    },
    presets: {
      ...base.presets,
      impl: {
        ...base.presets.impl!,
        primary: "claude/sonnet",
        fallbackChain: [
          { provider: "codex/gpt-5", strategy: "peer_first" },
          { provider: "pi/deepseek", strategy: "tier_down" },
        ],
        firstByteTimeoutSec: 5,
      },
      scheduled: {
        ...base.presets.scheduled!,
        tier: "fast",
        primary: "gemini/flash",
        fallbackChain: [{ provider: "codex/gpt-5-mini", strategy: "peer_first" }],
        firstByteTimeoutSec: 5,
      },
    },
    ...overrides,
  };
}

function createMockServer(settings: Partial<TeamCollabSettings> = {}) {
  const registeredHooks = new Map<string, Array<(payload: unknown, ctx: unknown) => unknown>>();
  const pendingReads: Promise<unknown>[] = [];
  const mergedSettings = {
    ...DEFAULT_TEAM_COLLAB_SETTINGS,
    ...settings,
  };

  const server: PluginServerContext = {
    registerSettings(definition: SettingsDefinition) {
      return {
        read: () => {
          const p = Promise.resolve({
            status: "ready" as const,
            revision: "rev_1",
            values: definition.schema.parse(mergedSettings),
          });
          pendingReads.push(p);
          return p;
        },
        subscribe: () => () => {},
      };
    },
    handle() {},
    addHook(name: string, handler: (...args: never[]) => unknown) {
      const list = registeredHooks.get(name) ?? [];
      list.push(handler as (payload: unknown, ctx: unknown) => unknown);
      registeredHooks.set(name, list);
      return () => {};
    },
    on() {
      return () => {};
    },
    before() {
      return () => {};
    },
    registerProvider() {},
    registerUsageSource() {},
    registerWorktreeManager() {
      return () => {};
    },
    registerTunnelProvider() {
      return () => {};
    },
    notifications: {
      send: async () => ({ status: "deduplicated" }),
    },
  } as unknown as PluginServerContext;

  return {
    server,
    registeredHooks,
    flushInitialReads: async () => {
      await Promise.allSettled(pendingReads);
      await new Promise((resolve) => setTimeout(resolve, 25));
    },
  };
}

describe("model routing failover, circuit breaker & cross-provider relay (PR-2)", () => {
  let tmpDir: string;
  let teardown: PluginCleanup | undefined;
  let memoryStore: BotMemoryStore | undefined;
  let usageLedger: UsageLedger | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-routing-pr2-"));
    teardown = undefined;
    memoryStore = undefined;
    usageLedger = undefined;
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (typeof teardown === "function") {
      await teardown();
      teardown = undefined;
    }
    memoryStore?.close();
    usageLedger?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("1. enforces circuit breaker threshold, half-open probing, quota backoff, and ModelRouter preflight", async () => {
    let nowMs = 1_000_000;
    const breaker = new ProviderCircuitBreaker({
      now: () => nowMs,
      getSettings: () => ({
        failureThreshold: 2,
        cooldownSec: 300,
        quotaMaxCooldownSec: 1800,
      }),
    });

    // 1st availability failure keeps circuit closed
    breaker.recordFailure("claude/sonnet", { kind: "availability", errorMessage: "HTTP 503" });
    expect(breaker.isOpen("claude/sonnet")).toBe(false);
    expect(breaker.getState("claude").consecutiveFailures).toBe(1);

    // 2nd availability failure opens circuit for 300s
    breaker.recordFailure("claude/opus", { kind: "availability", errorMessage: "overloaded" });
    expect(breaker.isOpen("claude/sonnet")).toBe(true);
    expect(breaker.getState("claude").openUntilMs).toBe(nowMs + 300_000);

    // After cooldown -> half-open (isOpen=false); failure re-opens immediately
    nowMs += 300_000;
    expect(breaker.isOpen("claude/sonnet")).toBe(false);
    expect(breaker.getState("claude").halfOpen).toBe(true);
    breaker.recordFailure("claude", { kind: "timeout", errorMessage: "timed out" });
    expect(breaker.isOpen("claude")).toBe(true);
    expect(breaker.getState("claude").openUntilMs).toBe(nowMs + 300_000);

    // After cooldown -> half-open success resets counter
    nowMs += 300_000;
    breaker.recordSuccess("claude/sonnet");
    expect(breaker.isOpen("claude")).toBe(false);
    expect(breaker.getState("claude").consecutiveFailures).toBe(0);

    // Quota opens immediately, respects parseQuotaResetAt capped at 1800s
    const farReset = new Date(nowMs + 7_200_000).toISOString();
    breaker.recordFailure("codex/gpt-5", {
      kind: "quota",
      errorMessage: `429 quota exceeded, resets at ${farReset}`,
    });
    expect(breaker.isOpen("codex")).toBe(true);
    expect(breaker.getState("codex").openUntilMs).toBe(nowMs + 1_800_000);

    // M-4: subsequent shorter availability failures MUST NOT shorten or clear an active quota window
    const quota25mReset = new Date(nowMs + 1_500_000).toISOString();
    breaker.recordFailure("gemini/flash", {
      kind: "quota",
      errorMessage: `429 quota exceeded, resets at ${quota25mReset}`,
    });
    const expected25m = nowMs + 1_500_000;
    expect(breaker.getState("gemini").openUntilMs).toBe(expected25m);
    breaker.recordFailure("gemini/flash", { kind: "availability", errorMessage: "HTTP 503" });
    expect(breaker.getState("gemini").openUntilMs).toBe(expected25m);
    breaker.recordFailure("gemini/flash", { kind: "availability", errorMessage: "HTTP 502" });
    expect(breaker.getState("gemini").openUntilMs).toBe(expected25m);

    // Quota without reset timestamp uses exponential backoff capped at quotaMaxCooldownSec
    breaker.recordFailure("pi/deepseek", { kind: "quota", errorMessage: "insufficient_quota" });
    expect(breaker.getState("pi").openUntilMs).toBe(nowMs + 300_000);
    breaker.recordFailure("pi/deepseek", { kind: "quota", errorMessage: "insufficient_quota" });
    expect(breaker.getState("pi").openUntilMs).toBe(nowMs + 600_000);
    breaker.recordFailure("pi/deepseek", { kind: "quota", errorMessage: "insufficient_quota" });
    expect(breaker.getState("pi").openUntilMs).toBe(nowMs + 1_200_000);
    breaker.recordFailure("pi/deepseek", { kind: "quota", errorMessage: "insufficient_quota" });
    expect(breaker.getState("pi").openUntilMs).toBe(nowMs + 1_800_000);

    // ModelRouter skips circuit-open planned provider and marks fallbackUsed=true
    const settings = makeTestRoutingSettings();
    const router = new ModelRouter({
      getHostModelRoutingSettings: () => settings,
      circuitBreaker: breaker,
    });
    breaker.clear();
    breaker.recordFailure("claude/sonnet", { kind: "quota", errorMessage: "429" });
    const paseo = makeMultiProviderSnapshot([
      { provider: "claude", models: [{ id: "sonnet" }] },
      { provider: "codex", models: [{ id: "gpt-5" }] },
      { provider: "pi", modes: [], models: [{ id: "deepseek" }] },
    ]);
    const bot = makeBotDefinition({ provider: "claude", model: "sonnet" });
    const resolved = await router.resolve({ bot, paseo, profile: "impl" });
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.decision.plannedProvider).toBe("claude/sonnet");
      expect(resolved.decision.actualProvider).toBe("codex/gpt-5");
      expect(resolved.decision.fallbackUsed).toBe(true);
      expect(resolved.decision.reason).toContain("circuit_open:claude/sonnet");
      expect(resolved.firstByteTimeoutSec).toBe(5);
    }

    // All candidates circuit-open -> ok:false reason:circuit_open
    breaker.recordFailure("codex", { kind: "quota", errorMessage: "429" });
    breaker.recordFailure("pi", { kind: "quota", errorMessage: "429" });
    breaker.recordFailure("gemini", { kind: "quota", errorMessage: "429" });
    const allOpen = await router.resolve({ bot, paseo, profile: "impl" });
    expect(allOpen).toMatchObject({ ok: false, reason: "circuit_open" });
  });

  it("2. fails over bot_dispatch_agent(create) up to 2 hops, strips modeId for pi, writes task & audit events, and reports exhaustion", async () => {
    const botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    usageLedger = new UsageLedger({ dataDir: tmpDir });
    const bot = makeBotDefinition({
      id: "dispatch-bot",
      provider: "claude",
      model: "sonnet",
      guardrails: {
        dailyBudgetUsd: 10,
        maxAutoRunsPerHour: 20,
        eventCooldownSec: 60,
        writePolicy: "safe-auto",
        allowedProjectKeys: [],
        pausedByGuardrail: false,
        taskReconcileGraceMinutes: 10,
        unattendedChildModeGuard: "coerce",
      },
    });
    botStore.upsertBot(bot);
    const task = memoryStore.createTask({
      title: "Implement routing PR-2",
      summary: "Wire failover",
      ownerBotId: bot.id,
      status: "in_progress",
    });

    const settings = makeTestRoutingSettings();
    const breaker = new ProviderCircuitBreaker({
      getSettings: () => settings.circuitBreaker,
    });
    const failover = new RoutingFailoverManager({ circuitBreaker: breaker });
    const router = new ModelRouter({
      getHostModelRoutingSettings: () => settings,
      circuitBreaker: breaker,
    });

    const createCalls: Array<{
      config: { provider: string; modeId?: string };
      prompt: string;
      metadata?: Record<string, string>;
    }> = [];
    let attempt = 0;
    const paseo = {
      ...makeMultiProviderSnapshot([
        {
          provider: "claude",
          modes: [{ id: "auto", isUnattended: true }],
          models: [{ id: "sonnet" }],
        },
        {
          provider: "codex",
          modes: [{ id: "auto", isUnattended: true }],
          models: [{ id: "gpt-5" }],
        },
        { provider: "pi", modes: [], models: [{ id: "deepseek" }] },
      ]),
      workspaces: {
        ref: (wsId: string) => ({
          refresh: async () => ({ id: wsId, projectName: "repo", workspaceDirectory: tmpDir }),
          current: () => ({ id: wsId, projectName: "repo", workspaceDirectory: tmpDir }),
          agents: {
            create: async (req: {
              config: { provider: string; modeId?: string };
              prompt: string;
              metadata?: Record<string, string>;
            }) => {
              createCalls.push(req);
              attempt += 1;
              if (attempt === 1) throw new Error("HTTP 503 service unavailable");
              if (attempt === 2) throw new Error("queue timeout");
              return { id: "ag_pi_ok" };
            },
          },
        }),
      },
      agents: {
        ref: () => ({ current: () => null, refresh: async () => null, archive: async () => {} }),
      },
    };

    const tools = createBotBuiltinTools({
      bot,
      hostId: "host-1",
      botStore,
      memoryStore,
      usageLedger,
      modelRouter: router,
      routingFailover: failover,
      getHostModelRoutingSettings: () => settings,
    });
    const dispatchTool = tools.find((t) => t.name === "bot_dispatch_agent")!;
    const res = (await dispatchTool.execute(
      {
        action: "create",
        workspaceId: "ws_1",
        prompt: "Ship PR-2 changes",
        profile: "impl",
        taskId: task.taskId,
        modeId: "auto",
      } as never,
      { agent: { id: "ag_parent" }, paseo } as unknown as AgentToolContext,
    )) as {
      text: string;
      isError?: boolean;
      structuredContent?: { routing?: AgentRoutingMetadata };
    };

    expect(res.isError).toBeFalsy();
    expect(createCalls).toHaveLength(3);
    expect(createCalls[0]!.config.provider).toBe("claude/sonnet");
    expect(createCalls[1]!.config.provider).toBe("codex/gpt-5");
    expect(createCalls[2]!.config.provider).toBe("pi/deepseek");
    // Stripped modeId on pi
    expect(createCalls[2]!.config.modeId).toBeUndefined();
    expect(createCalls[2]!.prompt).toMatch(
      /^\[Routing\] 原计划 claude\/sonnet -> 实际 pi\/deepseek（timeout）/,
    );
    expect(res.structuredContent?.routing).toMatchObject({
      plannedProvider: "claude/sonnet",
      actualProvider: "pi/deepseek",
      failoverHops: 2,
      fallbackUsed: true,
    });

    const events = memoryStore.listTaskEvents(task.taskId, 20);
    expect(events.some((e) => e.eventKind === "updated" && e.summary.includes("[Routing]"))).toBe(
      true,
    );
    const audits = usageLedger.queryAuditEvents({ limit: 50 });
    expect(audits.events.filter((e) => e.action === "bot.routing.fallback").length).toBeGreaterThan(
      0,
    );

    // Exhausting all 2 hops returns clear isError=true
    breaker.clear();
    const failAllPaseo = {
      ...paseo,
      workspaces: {
        ref: (wsId: string) => ({
          refresh: async () => ({ id: wsId, projectName: "repo", workspaceDirectory: tmpDir }),
          current: () => ({ id: wsId, projectName: "repo", workspaceDirectory: tmpDir }),
          agents: {
            create: async () => {
              throw new Error("503 upstream overloaded");
            },
          },
        }),
      },
    };
    const exhaustedRes = (await dispatchTool.execute(
      {
        action: "create",
        workspaceId: "ws_1",
        prompt: "Will exhaust",
        profile: "impl",
        taskId: task.taskId,
      } as never,
      { agent: { id: "ag_parent" }, paseo: failAllPaseo } as unknown as AgentToolContext,
    )) as { text: string; isError?: boolean };
    expect(exhaustedRes.isError).toBe(true);
    expect(exhaustedRes.text).toMatch(/exhausted/i);
    failover.dispose();
  });

  it("3. triggers firstByteTimeoutSec failover only on confirmed zero progress and cancels when progress exists", async () => {
    vi.useFakeTimers();
    const botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    usageLedger = new UsageLedger({ dataDir: tmpDir });
    const bot = makeBotDefinition({ id: "timeout-bot", provider: "claude", model: "sonnet" });
    botStore.upsertBot(bot);
    const task = memoryStore.createTask({
      title: "Timeout test task",
      ownerBotId: bot.id,
      status: "in_progress",
    });

    const settings = makeTestRoutingSettings();
    const breaker = new ProviderCircuitBreaker({ getSettings: () => settings.circuitBreaker });
    const failover = new RoutingFailoverManager({ circuitBreaker: breaker });
    const router = new ModelRouter({
      getHostModelRoutingSettings: () => settings,
      circuitBreaker: breaker,
    });

    const archivedIds: string[] = [];
    const createdAgents: Array<{
      id: string;
      workspaceId: string;
      config: { provider: string };
      prompt: string;
    }> = [];
    let nextSeq = 1;
    let progressTimeline: { entries: Array<Record<string, unknown>> } = { entries: [] };
    let progressStatus = "running";

    const paseo = {
      ...makeMultiProviderSnapshot([
        { provider: "claude", models: [{ id: "sonnet" }] },
        { provider: "codex", models: [{ id: "gpt-5" }] },
        { provider: "pi", modes: [], models: [{ id: "deepseek" }] },
      ]),
      workspaces: {
        ref: (wsId: string) => ({
          refresh: async () => ({ id: wsId, projectName: "repo", workspaceDirectory: tmpDir }),
          current: () => ({ id: wsId, projectName: "repo", workspaceDirectory: tmpDir }),
          agents: {
            create: async (req: { config: { provider: string }; prompt: string }) => {
              const id = `ag_fb_${nextSeq++}`;
              createdAgents.push({ id, workspaceId: wsId, config: req.config, prompt: req.prompt });
              return { id };
            },
          },
        }),
      },
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { id, status: progressStatus } }),
          current: () => ({ id, status: progressStatus }),
          timeline: {
            refetch: async () => progressTimeline,
          },
          archive: async () => {
            archivedIds.push(id);
          },
        }),
      },
    };

    const tools = createBotBuiltinTools({
      bot,
      hostId: "host-1",
      botStore,
      memoryStore,
      usageLedger,
      modelRouter: router,
      routingFailover: failover,
      getHostModelRoutingSettings: () => settings,
    });
    const dispatchTool = tools.find((t) => t.name === "bot_dispatch_agent")!;

    // Scenario A: zero progress -> archives stalled session, creates successor in same workspace/task
    const resA = (await dispatchTool.execute(
      {
        action: "create",
        workspaceId: "ws_same",
        prompt: "Run analysis",
        profile: "impl",
        taskId: task.taskId,
      } as never,
      { agent: { id: "ag_parent" }, paseo } as unknown as AgentToolContext,
    )) as { structuredContent: { agentId: string; dispatchId: string } };

    const firstAgentId = resA.structuredContent.agentId;
    const firstDispatchId = resA.structuredContent.dispatchId;

    await vi.advanceTimersByTimeAsync(5_500);
    await vi.waitFor(() => {
      expect(createdAgents.length).toBe(2);
    });

    expect(archivedIds).toContain(firstAgentId);
    expect(memoryStore.getBotDispatch(firstDispatchId)?.status).toBe("aborted");
    expect(createdAgents[1]!.workspaceId).toBe("ws_same");
    expect(createdAgents[1]!.config.provider).toBe("codex/gpt-5");
    expect(createdAgents[1]!.prompt).toMatch(
      /^\[Routing\] 原计划 claude\/sonnet -> 实际 codex\/gpt-5（first_byte_timeout:5s）/,
    );
    expect(memoryStore.findTaskIdsByLink("agent", createdAgents[1]!.id)).toContain(task.taskId);
    expect(
      memoryStore
        .listTaskEvents(task.taskId, 20)
        .some((e) => e.summary.includes("first_byte_timeout:5s")),
    ).toBe(true);

    // Scenario B: assistant progress exists -> cancels failover
    progressTimeline = {
      entries: [
        { type: "user_message", text: "Run analysis" },
        { type: "assistant_message", text: "Working on it..." },
      ],
    };
    const countBefore = createdAgents.length;
    await vi.advanceTimersByTimeAsync(5_500);
    expect(createdAgents.length).toBe(countBefore);

    // Scenario C: tool_call progress exists -> cancels failover
    progressTimeline = {
      entries: [
        { type: "user_message", text: "Hi" },
        { type: "tool_call", name: "read_file", detail: { type: "read" } },
      ],
    };
    breaker.clear();
    const resC = (await dispatchTool.execute(
      {
        action: "create",
        workspaceId: "ws_same",
        prompt: "Inspect files",
        profile: "impl",
        taskId: task.taskId,
      } as never,
      { agent: { id: "ag_parent" }, paseo } as unknown as AgentToolContext,
    )) as { structuredContent: { agentId: string } };
    const countAfterC = createdAgents.length;
    await vi.advanceTimersByTimeAsync(5_500);
    expect(createdAgents.length).toBe(countAfterC);
    expect(archivedIds).not.toContain(resC.structuredContent.agentId);

    // Scenario D: markProgress called while ref.refresh() is still in flight cancels onTimeout
    let resolveInFlightRefresh!: (val: { agent: { id: string; status: string } }) => void;
    const inFlightRefresh = new Promise<{ agent: { id: string; status: string } }>((resolve) => {
      resolveInFlightRefresh = resolve;
    });
    const raceOnTimeout = vi.fn();
    failover.watchFirstByte({
      agentId: "ag_race",
      timeoutSec: 5,
      paseo: {
        agents: {
          ref: () => ({
            refresh: () => inFlightRefresh,
            current: () => ({ id: "ag_race", status: "running" }),
            timeline: { refetch: async () => ({ entries: [] }) },
          }),
        },
      },
      onTimeout: raceOnTimeout,
    });
    await vi.advanceTimersByTimeAsync(5_000);
    failover.markProgress("ag_race");
    resolveInFlightRefresh({ agent: { id: "ag_race", status: "running" } });
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(100);
    expect(raceOnTimeout).not.toHaveBeenCalled();

    // L-4: hung ref.refresh() times out cleanly after probeTimeoutMs and still triggers onTimeout
    const hungOnTimeout = vi.fn();
    failover.watchFirstByte({
      agentId: "ag_hung",
      timeoutSec: 5,
      paseo: {
        agents: {
          ref: () => ({
            refresh: () => new Promise(() => {}),
            current: () => ({ id: "ag_hung", status: "running" }),
            timeline: { refetch: () => new Promise(() => {}) },
          }),
        },
      },
      onTimeout: hungOnTimeout,
    });
    await vi.advanceTimersByTimeAsync(10_100);
    await vi.waitFor(() => {
      expect(hungOnTimeout).toHaveBeenCalledTimes(1);
    });

    failover.dispose();
  });

  it("4. enforces fail-closed side-effect inspection and agent.turn.after retry gating", async () => {
    // Unit checks on classifyFailoverError
    expect(classifyFailoverError(new Error("user interrupted")).retryable).toBe(false);
    expect(classifyFailoverError(new Error("validation error: bad input")).retryable).toBe(false);
    expect(classifyFailoverError(new Error("429 quota exceeded")).kind).toBe("quota");
    expect(classifyFailoverError(new Error("HTTP 502 bad gateway")).kind).toBe("availability");
    expect(classifyFailoverError(new Error("queue timeout")).kind).toBe("timeout");

    // 4a. Pure readonly tools with no changedFiles -> safeToRetry=true
    const readonlyTimeline = {
      entries: [
        { turnId: "t1", item: { type: "user_message", text: "Check repo" } },
        {
          turnId: "t1",
          item: {
            type: "tool_call",
            name: "read_file",
            detail: { type: "read", filePath: "README.md" },
          },
        },
        {
          turnId: "t1",
          item: {
            type: "tool_call",
            name: "bash",
            detail: { type: "shell", command: "git status" },
          },
        },
      ],
    };
    const readonlyArtifacts = extractTurnArtifacts(readonlyTimeline, "t1", tmpDir);
    expect(inspectTurnSideEffects(readonlyTimeline, "t1", readonlyArtifacts)).toMatchObject({
      safeToRetry: true,
    });

    // 4b. Non-empty changedFiles -> safeToRetry=false
    const editedTimeline = {
      entries: [
        {
          turnId: "t2",
          item: {
            type: "tool_call",
            name: "edit_file",
            detail: { type: "edit", filePath: "a.ts" },
          },
        },
      ],
    };
    const editedArtifacts = extractTurnArtifacts(editedTimeline, "t2", tmpDir);
    expect(inspectTurnSideEffects(editedTimeline, "t2", editedArtifacts).safeToRetry).toBe(false);

    // 4c. Write/mutating tools with empty changedFiles -> safeToRetry=false
    for (const toolName of ["write_file", "edit_file", "bot_task_update"]) {
      const tl = {
        entries: [{ turnId: "t3", item: { type: "tool_call", name: toolName, detail: {} } }],
      };
      const emptyFilesArtifacts = {
        ...extractTurnArtifacts(tl, "t3", tmpDir),
        changedFiles: null,
      };
      expect(inspectTurnSideEffects(tl, "t3", emptyFilesArtifacts).safeToRetry).toBe(false);
    }

    // 4d. Mutating shell commands -> safeToRetry=false
    for (const cmd of ["sed -i 's/a/b/' x.txt", "echo x > a.txt", "rm foo", "git commit -m hi"]) {
      const tl = {
        entries: [
          {
            turnId: "t4",
            item: { type: "tool_call", name: "bash", detail: { type: "shell", command: cmd } },
          },
        ],
      };
      const art = extractTurnArtifacts(tl, "t4", tmpDir);
      expect(inspectTurnSideEffects(tl, "t4", art).safeToRetry).toBe(false);
    }

    // 4e. Missing timeline when toolCallCount > 0 -> fail-closed safeToRetry=false
    expect(
      inspectTurnSideEffects(null, "t5", {
        promptPreview: "Do work",
        promptExtractText: "Do work",
        assistantText: null,
        resultSummary: null,
        changedFiles: null,
        toolCallCount: 2,
        hasAssistantMessage: false,
        turnMatched: false,
        prUrl: null,
        createdPrUrl: null,
        createdPrKey: null,
        errorMessage: "503",
      }).safeToRetry,
    ).toBe(false);

    // HIGH-1: missing timeline with toolCallCount=0 and changedFiles=null MUST still fail-closed
    expect(
      inspectTurnSideEffects(null, "t_missing", {
        promptPreview: null,
        promptExtractText: null,
        assistantText: null,
        resultSummary: null,
        changedFiles: null,
        toolCallCount: 0,
        hasAssistantMessage: false,
        turnMatched: false,
        prUrl: null,
        createdPrUrl: null,
        createdPrKey: null,
        errorMessage: "429 quota exceeded",
      }),
    ).toMatchObject({ safeToRetry: false, reason: "timeline_missing" });

    // 4f. E2E through contribute(server) agent.turn.after hook
    const dataDir = path.join(tmpDir, "plugin-data");
    fs.mkdirSync(dataDir, { recursive: true });
    const botStore = new BotStore({ dataDir });
    const bot = makeBotDefinition({ id: "e2e-bot", provider: "claude", model: "sonnet" });
    botStore.upsertBot(bot);

    const mock = createMockServer({ modelRouting: makeTestRoutingSettings() });
    teardown = contribute(mock.server, { dataDir });
    await mock.flushInitialReads();

    const turnAfter = mock.registeredHooks.get("agent.turn.after")?.[0];
    if (!turnAfter) {
      throw new Error("Missing agent.turn.after hook");
    }
    const createdChildren: Array<{
      id: string;
      config: { provider: string; systemPrompt?: string };
      prompt: string;
      title?: string;
      metadata?: Record<string, string>;
    }> = [];
    const archivedChildren: string[] = [];
    let currentTimeline: { entries: Array<Record<string, unknown>> } = { entries: [] };

    const childMeta: Record<string, unknown> = {
      [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: bot.id,
      [TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY]: "true",
      [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify({
        presetId: "impl",
        tier: "standard",
        plannedProvider: "claude/sonnet",
        actualProvider: "claude/sonnet",
        providerFamily: "anthropic",
        readonly: false,
        leaf: true,
        heterogeneous: false,
        heterogeneousDegraded: false,
        fallbackUsed: false,
        reason: "preset:impl",
        triggerSource: "dispatch",
        risk: "normal",
        failoverHops: 0,
        relayDepth: 0,
        decidedAt: new Date().toISOString(),
      }),
    };

    const e2ePaseo = {
      ...makeMultiProviderSnapshot([
        { provider: "claude", models: [{ id: "sonnet" }] },
        { provider: "codex", models: [{ id: "gpt-5" }] },
      ]),
      workspaces: {
        ref: (wsId: string) => ({
          id: wsId,
          refresh: async () => ({ id: wsId, workspaceDirectory: tmpDir, projectName: "repo" }),
          current: () => ({ id: wsId, workspaceDirectory: tmpDir, projectName: "repo" }),
          agents: {
            create: async (req: {
              config: { provider: string; systemPrompt?: string };
              prompt: string;
              title?: string;
              metadata?: Record<string, string>;
            }) => {
              const id = `ag_child_new_${createdChildren.length + 1}`;
              createdChildren.push({
                id,
                config: req.config,
                prompt: req.prompt,
                title: req.title,
                metadata: req.metadata,
              });
              return { id };
            },
          },
        }),
      },
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({
            agent: {
              id,
              workspaceId: "ws_e2e",
              provider: "claude/sonnet",
              cwd: tmpDir,
              title: "Original Child Title",
              config: { systemPrompt: "Keep output concise and safe" },
              metadata: childMeta,
              labels: {},
            },
          }),
          current: () => ({
            id,
            workspaceId: "ws_e2e",
            provider: "claude/sonnet",
            cwd: tmpDir,
            title: "Original Child Title",
            config: { systemPrompt: "Keep output concise and safe" },
            metadata: childMeta,
            labels: {},
          }),
          timeline: {
            refetch: async () => currentTimeline,
          },
          archive: async () => {
            archivedChildren.push(id);
          },
        }),
      },
    };

    // Case 1: clean quota failure -> automatic relay preserving full user instruction & metadata (M-3)
    const longInstruction = `Summarize repository status thoroughly with full details ${"A".repeat(120)} END_MARKER`;
    currentTimeline = {
      entries: [
        {
          turnId: "t_quota",
          item: { type: "user_message", text: longInstruction },
        },
        {
          turnId: "t_quota",
          item: {
            type: "tool_call",
            name: "bash",
            detail: { type: "shell", command: "git status" },
          },
        },
      ],
    };
    await turnAfter(
      {
        agent: {
          id: "ag_child_1",
          workspaceId: "ws_e2e",
          provider: "claude/sonnet",
          cwd: tmpDir,
          title: "Original Child Title",
          background: false,
          metadata: childMeta,
        },
        turnId: "t_quota",
        outcome: { kind: "failed", error: { message: "429 quota exceeded" } },
      },
      { paseo: e2ePaseo },
    );
    expect(createdChildren).toHaveLength(1);
    expect(createdChildren[0]!.config.provider).toBe("codex/gpt-5");
    expect(createdChildren[0]!.config.systemPrompt).toBe("Keep output concise and safe");
    expect(createdChildren[0]!.title).toBe("Original Child Title");
    expect(createdChildren[0]!.metadata?.[TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY]).toBe("true");
    expect(createdChildren[0]!.prompt).toMatch(
      /^\[Routing\] 原计划 claude\/sonnet -> 实际 codex\/gpt-5/,
    );
    expect(createdChildren[0]!.prompt).toContain("END_MARKER");
    expect(archivedChildren).toContain("ag_child_1");

    // Case 2: mutating tool_call failure -> MUST NOT relay
    currentTimeline = {
      entries: [
        {
          turnId: "t_write",
          item: { type: "user_message", text: "Modify file" },
        },
        {
          turnId: "t_write",
          item: { type: "tool_call", name: "write_file", detail: { type: "write" } },
        },
      ],
    };
    await turnAfter(
      {
        agent: {
          id: "ag_child_2",
          workspaceId: "ws_e2e",
          provider: "claude/sonnet",
          cwd: tmpDir,
          title: "Child 2",
          background: false,
          metadata: childMeta,
        },
        turnId: "t_write",
        outcome: { kind: "failed", error: { message: "503 service unavailable" } },
      },
      { paseo: e2ePaseo },
    );
    expect(createdChildren).toHaveLength(1);
    expect(archivedChildren).not.toContain("ag_child_2");

    // Case 3 (HIGH-1 E2E): missing timeline with non-empty turnId -> MUST NOT relay
    currentTimeline = { entries: [] };
    await turnAfter(
      {
        agent: {
          id: "ag_child_3",
          workspaceId: "ws_e2e",
          provider: "claude/sonnet",
          cwd: tmpDir,
          title: "Child 3",
          background: false,
          metadata: childMeta,
        },
        turnId: "t_missing_e2e",
        outcome: { kind: "failed", error: { message: "429 quota exceeded" } },
      },
      { paseo: e2ePaseo },
    );
    expect(createdChildren).toHaveLength(1);
    expect(archivedChildren).not.toContain("ag_child_3");
  });

  it("5. rolls over human and automated primary threads preserving history, redacting secrets, capping at 3000 chars, and enforcing relayDepth <= 1", async () => {
    const botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    usageLedger = new UsageLedger({ dataDir: tmpDir });
    const secretStore = new SecretStore({ dataDir: tmpDir });
    const bot = makeBotDefinition({
      id: "relay-bot",
      provider: "claude",
      model: "sonnet",
      primaryAgentId: "ag_pri_1",
      schedules: [
        {
          id: "sched_daily",
          name: "Daily Patrol",
          kind: "interval",
          intervalMinutes: 60,
          prompt: "Check alerts",
          enabled: true,
          threadMode: "primary",
        },
      ],
    });
    botStore.upsertBot(bot);
    memoryStore.upsertThread({
      threadId: "thr_pri_1",
      botId: bot.id,
      agentId: "ag_pri_1",
      title: "Main Thread",
      isPrimary: true,
      kind: "human",
      createdByMemberId: "alex",
      createdAt: "2026-12-23T00:00:00.000Z",
      lastActivityAt: "2026-12-23T00:00:00.000Z",
    });

    const task = memoryStore.createTask({
      title: "Auth Refactor",
      summary: "Migrate auth token check with key sk-proj-1234567890abcdef1234",
      ownerBotId: bot.id,
      status: "in_progress",
      acceptanceCriteria: [{ text: "Reject expired Bearer token", done: false }],
    });
    memoryStore.addTaskLink({
      taskId: task.taskId,
      kind: "thread",
      targetId: "thr_pri_1",
      targetBotId: bot.id,
      relation: "origin",
    });
    memoryStore.addTaskLink({
      taskId: task.taskId,
      kind: "agent",
      targetId: "ag_pri_1",
      targetBotId: bot.id,
      relation: "executes",
    });
    memoryStore.addTaskDeliverable(task.taskId, {
      kind: "pr",
      label: "PR #99",
      ref: "https://git.example.com/org/repo/pulls/99",
    });

    // Seed usageLedger turns for fallback test
    usageLedger.recordTurnEnd({
      agentId: "ag_pri_1",
      turnId: "prev_1",
      owner: {
        kind: "bot",
        id: `bot:${bot.id}`,
        name: bot.name,
        email: "bot@local",
        assignedAt: "2026-12-23T00:00:00.000Z",
      },
      workspaceId: `bot:${bot.id}`,
      provider: "claude/sonnet",
      model: "sonnet",
      outcome: "completed",
      promptPreview: "Round 1 prompt with Bearer supersecrettoken12345",
      resultSummary: "Round 1 done ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456",
      toolCallCount: 1,
    });
    usageLedger.recordTurnEnd({
      agentId: "ag_pri_1",
      turnId: "prev_2",
      owner: {
        kind: "bot",
        id: `bot:${bot.id}`,
        name: bot.name,
        email: "bot@local",
        assignedAt: "2026-12-23T00:00:00.000Z",
      },
      workspaceId: `bot:${bot.id}`,
      provider: "claude/sonnet",
      model: "sonnet",
      outcome: "completed",
      promptPreview: "Round 2 prompt",
      resultSummary: `Round 2 long summary ${"x".repeat(3500)}`,
      toolCallCount: 0,
    });

    // Record active automated scheduled run on primary thread
    memoryStore.recordTriggerRun(
      {
        runId: "run_sched_1",
        botId: bot.id,
        source: "schedule",
        triggerId: "sched_daily",
        status: "queued",
        summary: "Queued",
        delivery: "primary",
        threadId: "thr_pri_1",
        createdAt: new Date().toISOString(),
      },
      {
        threadId: "thr_pri_1",
        threadTitle: "Main Thread",
        agentId: "ag_pri_1",
        delivery: "primary",
        settlementStatus: "queued",
        settledAt: null,
      },
    );

    const settings = makeTestRoutingSettings();
    const breaker = new ProviderCircuitBreaker({ getSettings: () => settings.circuitBreaker });
    const failover = new RoutingFailoverManager({ circuitBreaker: breaker });
    const router = new ModelRouter({
      getHostModelRoutingSettings: () => settings,
      circuitBreaker: breaker,
    });
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      modelRouter: router,
      routingFailover: failover,
      usageLedger,
      getHostModelRoutingSettings: () => settings,
      getHostId: () => "host-1",
      getRosterMembers: () => [],
    });

    const sentPrompts = new Map<string, string[]>();
    const lifecycleOrder: string[] = [];
    let seq = 2;
    const paseo = {
      ...makeMultiProviderSnapshot([
        { provider: "claude", models: [{ id: "sonnet" }] },
        { provider: "codex", models: [{ id: "gpt-5" }] },
        { provider: "pi", modes: [], models: [{ id: "deepseek" }] },
      ]),
      agents: {
        create: async () => {
          const id = `ag_pri_${seq++}`;
          lifecycleOrder.push(`create:${id}`);
          return { id };
        },
        ref: (id: string) => ({
          send: async (text: string) => {
            const list = sentPrompts.get(id) ?? [];
            list.push(text);
            sentPrompts.set(id, list);
          },
          archive: async () => {
            lifecycleOrder.push(`archive:${id}`);
            // HIGH-2: simulate archive hook firing synchronously during rollover
            runtime.handleManagedAgentArchived(id);
            await runtime.handleScheduledRunAgentClosedOrArchived(id);
          },
          current: () => null,
          refresh: async () => null,
        }),
      },
    };

    // Rollover automated/human primary thread: create idle continuation agent BEFORE archiving old agent
    // (atomic rollback if creation fails; archive runs before relay prompt send so no dual runs; hooks suppressed)
    const relay1 = await runtime.rolloverThreadForProviderRelay({
      botId: bot.id,
      sourceThreadId: "thr_pri_1",
      sourceAgentId: "ag_pri_1",
      failedProvider: "claude/sonnet",
      reason: "quota:429",
      interruptedPrompt: `Continue with ${"z".repeat(1500)} sk-proj-9999999999abcdef9999`,
      paseo: paseo as never,
    });
    expect(relay1.relayed).toBe(true);
    expect(lifecycleOrder[0]).toBe(`create:${relay1.newAgentId}`);
    expect(lifecycleOrder[1]).toBe("archive:ag_pri_1");
    expect(memoryStore.getTriggerRunTracking("run_sched_1")?.settledAt).toBeNull();
    expect(relay1.plannedProvider).toBe("claude/sonnet");
    expect(relay1.actualProvider).toBe("codex/gpt-5");
    expect(relay1.relayDepth).toBe(1);

    // Original thread is archived, not deleted, and remains readable
    const oldThread = memoryStore.getThread("thr_pri_1");
    expect(oldThread?.archivedAt).toBeTruthy();
    expect(oldThread?.agentId).toBe("ag_pri_1");

    // New thread inherits primary and syncs bot.primaryAgentId
    const newThread = memoryStore.getThread(relay1.newThreadId!);
    expect(newThread?.isPrimary).toBe(true);
    expect(botStore.getBot(bot.id)?.primaryAgentId).toBe(relay1.newAgentId);

    // Task links and events updated
    expect(memoryStore.findTaskIdsByLink("thread", relay1.newThreadId!)).toContain(task.taskId);
    expect(memoryStore.findTaskIdsByLink("agent", relay1.newAgentId!)).toContain(task.taskId);
    expect(
      memoryStore.listTaskEvents(task.taskId, 20).some((e) => e.summary.includes("[Routing]")),
    ).toBe(true);

    // Prompt headline, redaction, length cap <= 3000, task context & recent turns
    const sentPrompt = sentPrompts.get(relay1.newAgentId!)?.[0] ?? "";
    expect(
      sentPrompt.startsWith("[Routing] 原计划 claude/sonnet -> 实际 codex/gpt-5（quota:429）"),
    ).toBe(true);
    expect(sentPrompt).toContain(task.taskId);
    expect(sentPrompt).toContain("Reject expired Bearer token");
    expect(sentPrompt).toContain("PR #99");
    expect(sentPrompt).toContain("Round 1");
    expect(sentPrompt).not.toContain("sk-proj-1234567890abcdef1234");
    expect(sentPrompt).not.toContain("sk-proj-9999999999abcdef9999");
    expect(sentPrompt).not.toContain("supersecrettoken12345");
    expect(sentPrompt).not.toContain("ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456");
    expect(Array.from(sentPrompt).length).toBeLessThanOrEqual(3000);

    // Active scheduled run synced to continuation thread & settles cleanly on [Routing] prompt
    const trackedRun = memoryStore.getTriggerRunTracking("run_sched_1");
    expect(trackedRun?.threadId).toBe(relay1.newThreadId);
    expect(trackedRun?.agentId).toBe(relay1.newAgentId);
    expect(trackedRun?.fallbackReason).toContain("[Routing]");
    const settled = await runtime.handleScheduledRunTurnAfter({
      botId: bot.id,
      botAgentId: relay1.newAgentId!,
      threadId: relay1.newThreadId!,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      promptText: sentPrompt,
      resultSummary: "All alerts green",
    });
    expect(settled.settledRunId).toBe("run_sched_1");

    // Audit event written
    expect(
      usageLedger
        .queryAuditEvents({ limit: 50 })
        .events.filter((e) => e.action === "bot.routing.fallback").length,
    ).toBe(1);

    // Second failure on relayed continuation thread MUST be refused (relayDepth <= 1)
    const relay2 = await runtime.rolloverThreadForProviderRelay({
      botId: bot.id,
      sourceThreadId: relay1.newThreadId!,
      sourceAgentId: relay1.newAgentId!,
      failedProvider: "codex/gpt-5",
      reason: "availability:503",
      interruptedPrompt: "Retry again",
      paseo: paseo as never,
    });
    expect(relay2).toEqual({ relayed: false, reason: "relay_depth_exceeded" });
    expect(memoryStore.listThreads(bot.id, { includeArchived: true })).toHaveLength(2);

    // Pure human primary thread rollover (no active scheduled run)
    const humanBot = makeBotDefinition({
      id: "human-relay-bot",
      provider: "claude",
      model: "sonnet",
      primaryAgentId: "ag_human_1",
      schedules: [],
    });
    botStore.upsertBot(humanBot);
    memoryStore.upsertThread({
      threadId: "thr_human_1",
      botId: humanBot.id,
      agentId: "ag_human_1",
      title: "Human Main",
      isPrimary: true,
      kind: "human",
      createdByMemberId: "alex",
      createdAt: "2026-12-23T00:00:00.000Z",
      lastActivityAt: "2026-12-23T00:00:00.000Z",
    });
    const humanRelay = await runtime.rolloverThreadForProviderRelay({
      botId: humanBot.id,
      sourceThreadId: "thr_human_1",
      sourceAgentId: "ag_human_1",
      failedProvider: "claude/sonnet",
      reason: "availability:503",
      interruptedPrompt: "Fix login check with Bearer humansecret987654321",
      paseo: paseo as never,
    });
    expect(humanRelay.relayed).toBe(true);
    expect(memoryStore.getThread("thr_human_1")?.archivedAt).toBeTruthy();
    expect(memoryStore.getThread(humanRelay.newThreadId!)?.isPrimary).toBe(true);
    expect(botStore.getBot(humanBot.id)?.primaryAgentId).toBe(humanRelay.newAgentId);
    const humanPrompt = sentPrompts.get(humanRelay.newAgentId!)?.[0] ?? "";
    expect(
      humanPrompt.startsWith(
        "[Routing] 原计划 claude/sonnet -> 实际 codex/gpt-5（availability:503）",
      ),
    ).toBe(true);
    expect(humanPrompt).not.toContain("humansecret987654321");
    expect(Array.from(humanPrompt).length).toBeLessThanOrEqual(3000);

    // Standalone buildCrossProviderRelayPrompt prefers rawTimeline over recentTurns
    const timelinePrompt = buildCrossProviderRelayPrompt({
      plannedProvider: "claude/sonnet",
      actualProvider: "codex/gpt-5",
      reason: "quota",
      rawTimeline: {
        entries: [
          { turnId: "x1", item: { type: "user_message", text: "Hello timeline" } },
          { turnId: "x1", item: { type: "assistant_message", text: "Timeline conclusion 1" } },
        ],
      },
      recentTurns: [],
      interruptedPrompt: "Interrupted request",
    });
    expect(timelinePrompt).toContain("Timeline conclusion 1");
    failover.dispose();
  });

  it("6. routes scheduled and background runs to fast tier by default and falls back when fast primary is circuit-open", async () => {
    const botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    usageLedger = new UsageLedger({ dataDir: tmpDir });
    const secretStore = new SecretStore({ dataDir: tmpDir });
    const bot = makeBotDefinition({
      id: "sched-fast-bot",
      provider: "claude",
      model: "opus",
      schedules: [
        {
          id: "daily_fast",
          name: "Daily Fast",
          kind: "interval",
          intervalMinutes: 60,
          prompt: "Summarize logs",
          enabled: true,
          threadMode: "dedicated",
        },
      ],
      eventSubscriptions: [
        {
          id: "evt_fast",
          eventKind: "turn.failed",
          promptTemplate: "Inspect {summary}",
          enabled: true,
          threadMode: "dedicated",
        },
      ],
    });
    botStore.upsertBot(bot);

    const settings = makeTestRoutingSettings();
    const breaker = new ProviderCircuitBreaker({ getSettings: () => settings.circuitBreaker });
    const failover = new RoutingFailoverManager({ circuitBreaker: breaker });
    const router = new ModelRouter({
      getHostModelRoutingSettings: () => settings,
      circuitBreaker: breaker,
    });
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      modelRouter: router,
      routingFailover: failover,
      usageLedger,
      getHostModelRoutingSettings: () => settings,
      getHostId: () => "host-1",
      getRosterMembers: () => [],
    });
    const scheduler = new BotScheduler({
      botStore,
      memoryStore,
      botRuntime: runtime,
      usageLedger,
      routingFailover: failover,
      getHostId: () => "host-1",
    });

    const createdProviders: string[] = [];
    let seq = 1;
    const paseo = {
      ...makeMultiProviderSnapshot([
        { provider: "claude", models: [{ id: "opus" }] },
        { provider: "gemini", models: [{ id: "flash" }] },
        { provider: "codex", models: [{ id: "gpt-5-mini" }] },
      ]),
      agents: {
        create: async (req: { config: { provider: string } }) => {
          createdProviders.push(req.config.provider);
          return { id: `ag_fast_${seq++}` };
        },
        ref: () => ({
          send: async () => {},
          current: () => null,
          refresh: async () => null,
        }),
      },
    };

    // Scheduled tick hits fast tier (gemini/flash), NOT bot's default claude/opus
    const tickRuns = await scheduler.tick(paseo as never, Date.now());
    expect(tickRuns.length).toBe(1);
    expect(createdProviders[0]).toBe("gemini/flash");

    // Circuit-open gemini -> background event falls back to next fast candidate (codex/gpt-5-mini)
    breaker.recordFailure("gemini/flash", { kind: "quota", errorMessage: "429" });
    const evtRuns = await scheduler.handlePluginEvent(
      {
        kind: "turn.failed",
        hostId: "host-1",
        summary: "Build broke",
        workspaceId: "ws_1",
      },
      paseo as never,
      Date.now(),
    );
    expect(evtRuns.length).toBe(1);
    expect(createdProviders[1]).toBe("codex/gpt-5-mini");

    // L-1: scheduled tick where gemini/flash throws 503 on hop 0 keeps scheduled (fast) preset -> codex/gpt-5-mini
    const retryCreated: string[] = [];
    let failFirstFast = true;
    const retryPaseo = {
      ...makeMultiProviderSnapshot([
        { provider: "claude", models: [{ id: "opus" }, { id: "sonnet" }] },
        { provider: "gemini", models: [{ id: "flash" }] },
        { provider: "codex", models: [{ id: "gpt-5-mini" }, { id: "gpt-5" }] },
      ]),
      agents: {
        create: async (req: { config: { provider: string } }) => {
          retryCreated.push(req.config.provider);
          if (failFirstFast) {
            failFirstFast = false;
            throw new Error("HTTP 503 service unavailable");
          }
          return { id: "ag_fast_retry_ok" };
        },
        ref: () => ({
          send: async () => {},
          current: () => null,
          refresh: async () => null,
        }),
      },
    };
    const fastRetryBot = makeBotDefinition({
      id: "sched-retry-fast-bot",
      provider: "claude",
      model: "opus",
      schedules: [
        {
          id: "retry_sched",
          name: "Retry Fast",
          kind: "interval",
          intervalMinutes: 60,
          prompt: "Check fast retry",
          enabled: true,
          threadMode: "dedicated",
        },
      ],
    });
    botStore.upsertBot(fastRetryBot);
    breaker.clear();
    const fastRetryRuns = await scheduler.tick(retryPaseo as never, Date.now() + 60_000);
    expect(fastRetryRuns.some((r) => r.botId === fastRetryBot.id && r.status === "queued")).toBe(
      true,
    );
    expect(retryCreated).toEqual(["gemini/flash", "codex/gpt-5-mini"]);

    scheduler.dispose();
    failover.dispose();
  });

  it("7. unifies child relay dedupe (M-1), preserves old dispatch on create failure (M-2), and ignores non-retryable circuit failures (M-5)", async () => {
    const botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    usageLedger = new UsageLedger({ dataDir: tmpDir });
    const secretStore = new SecretStore({ dataDir: tmpDir });
    const bot = makeBotDefinition({
      id: "child-fix-bot",
      provider: "claude",
      model: "sonnet",
      primaryAgentId: "ag_parent_fix",
    });
    botStore.upsertBot(bot);
    memoryStore.upsertThread({
      threadId: "thr_parent_fix",
      botId: bot.id,
      agentId: "ag_parent_fix",
      title: "Parent Thread",
      isPrimary: true,
      kind: "human",
      createdByMemberId: "alex",
      createdAt: "2026-12-23T00:00:00.000Z",
      lastActivityAt: "2026-12-23T00:00:00.000Z",
    });

    const settings = makeTestRoutingSettings();
    const breaker = new ProviderCircuitBreaker({ getSettings: () => settings.circuitBreaker });
    const failover = new RoutingFailoverManager({ circuitBreaker: breaker });
    const router = new ModelRouter({
      getHostModelRoutingSettings: () => settings,
      circuitBreaker: breaker,
    });
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      modelRouter: router,
      routingFailover: failover,
      usageLedger,
      getHostModelRoutingSettings: () => settings,
      getHostId: () => "host-1",
      getRosterMembers: () => [],
    });

    // M-1: concurrent tryBeginRelay with shared buildChildRelayKey allows only 1 winner
    const sharedKey = buildChildRelayKey("ag_dup_1");
    expect(failover.tryBeginRelay(sharedKey)).toBe(true);
    const blockedRelay = await runtime.relayDispatchedChildAgent({
      agentId: "ag_dup_1",
      workspaceId: "ws_1",
      failedProvider: "claude/sonnet",
      reason: "quota:429",
      metadata: { [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: bot.id },
      paseo: {
        ...makeMultiProviderSnapshot([
          { provider: "claude", models: [{ id: "sonnet" }] },
          { provider: "codex", models: [{ id: "gpt-5" }] },
        ]),
        workspaces: {
          ref: () => ({ agents: { create: async () => ({ id: "should_not_run" }) } }),
        },
      } as never,
    });
    expect(blockedRelay).toEqual({ relayed: false, reason: "relay_in_flight" });
    failover.endRelay(sharedKey);

    // M-2 + M-5: non-retryable create error keeps old dispatch running for failure notification & does NOT pollute circuit breaker
    const dsp = memoryStore.createBotDispatch({
      sourceBotId: bot.id,
      sourceThreadId: "thr_parent_fix",
      targetAgentId: "ag_child_fail",
      workspaceId: "ws_1",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "Original task",
      taskId: null,
    });
    const sentToParent: string[] = [];
    const archivedIds: string[] = [];
    const failPaseo = {
      ...makeMultiProviderSnapshot([
        { provider: "claude", models: [{ id: "sonnet" }] },
        { provider: "codex", models: [{ id: "gpt-5" }] },
      ]),
      workspaces: {
        ref: (wsId: string) => ({
          id: wsId,
          agents: {
            create: async () => {
              throw new Error("validation error: invalid thinkingOptionId");
            },
          },
        }),
      },
      agents: {
        ref: (id: string) => ({
          archive: async () => {
            archivedIds.push(id);
          },
          send: async (text: string) => {
            sentToParent.push(`${id}:${text}`);
          },
          current: () => null,
          refresh: async () => null,
        }),
      },
    };
    const failedRelay = await runtime.relayDispatchedChildAgent({
      agentId: "ag_child_fail",
      workspaceId: "ws_1",
      failedProvider: "claude/sonnet",
      reason: "quota:429",
      metadata: { [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: bot.id },
      paseo: failPaseo as never,
    });
    expect(failedRelay).toEqual({ relayed: false, reason: "create_failed" });
    expect(archivedIds).toEqual([]);
    expect(memoryStore.getBotDispatch(dsp.dispatchId)?.status).toBe("running");
    expect(breaker.getState("codex/gpt-5").consecutiveFailures).toBe(0);
    expect(breaker.isOpen("codex/gpt-5")).toBe(false);

    await runtime.handleDispatchedAgentTurnAfter({
      agentId: "ag_child_fail",
      workspaceId: "ws_1",
      outcomeKind: "failed",
      stopKind: "failed",
      asksUser: false,
      errorMessage: "429 quota exceeded",
      paseo: failPaseo as never,
    });
    expect(memoryStore.getBotDispatch(dsp.dispatchId)?.status).toBe("failed");
    expect(sentToParent.some((msg) => msg.includes("ag_parent_fix"))).toBe(true);

    failover.dispose();
  });

  it("applies default tiered preferences, pi concurrency breaker (=2 -> gemini-4-neon), review 45s timeout, disallowed orchestrator-neon, and maxToolCalls<=25", async () => {
    const botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    usageLedger = new UsageLedger({ dataDir: tmpDir });

    const defaultSettings = cloneDefaultHostModelRoutingSettings();
    defaultSettings.providerConcurrencyLimits = { pi: 2 };
    defaultSettings.presets.plan = {
      ...defaultSettings.presets.plan!,
      preferredModels: ["gemini-4-neon"],
      fallbackChain: [{ provider: "orchestrator-neon", strategy: "tier_down" }],
    };
    defaultSettings.presets.impl = {
      ...defaultSettings.presets.impl!,
      preferredModels: ["gemini-4-hydrogen"],
    };
    defaultSettings.presets.review = {
      ...defaultSettings.presets.review!,
      preferredModels: ["pi/custom/glm-5.4"],
      fallbackChain: [{ provider: "gemini-4-neon", strategy: "peer_first" }],
      disallowedFallbacks: ["orchestrator-neon"],
    };
    const failover = new RoutingFailoverManager({
      getCircuitBreakerSettings: () => defaultSettings.circuitBreaker,
      getProviderConcurrencyLimits: () => defaultSettings.providerConcurrencyLimits,
    });
    const router = new ModelRouter({
      getHostModelRoutingSettings: () => defaultSettings,
      routingFailover: failover,
    });

    const multiPaseo = makeMultiProviderSnapshot([
      { provider: "pi", models: [{ id: "custom/glm-5.4" }], modes: [] },
      {
        provider: "antigravity",
        models: [
          { id: "gemini-4-hydrogen" },
          { id: "gemini-4-neon" },
          { id: "gemini-pro-orchestrator-neon" },
        ],
      },
    ]);
    const bot = botStore.upsertBot(
      makeBotDefinition({ id: "defaults-bot", ownerMemberId: "alex" }),
    );

    // 1. Default tier preferences
    const planRes = await router.resolve({ bot, paseo: multiPaseo, profile: "plan" });
    expect(planRes.ok).toBe(true);
    if (planRes.ok) {
      expect(planRes.decision.actualProvider).toBe("antigravity/gemini-4-neon");
      expect(planRes.firstByteTimeoutSec).toBe(60);
    }

    const implRes = await router.resolve({ bot, paseo: multiPaseo, profile: "impl" });
    expect(implRes.ok).toBe(true);
    if (implRes.ok) {
      expect(implRes.decision.actualProvider).toBe("antigravity/gemini-4-hydrogen");
    }

    const reviewRes = await router.resolve({
      bot,
      paseo: multiPaseo,
      profile: "review",
      producerProvider: "antigravity/gemini-4-hydrogen",
    });
    expect(reviewRes.ok).toBe(true);
    if (reviewRes.ok) {
      expect(reviewRes.decision.actualProvider).toBe("pi/custom/glm-5.4");
      expect(reviewRes.firstByteTimeoutSec).toBe(45);
      expect(reviewRes.decision.softMaxToolCalls).toBe(35);
      expect(reviewRes.decision.maxToolCalls).toBe(50);
      expect(reviewRes.decision.maxTurns).toBe(40);
    }

    const incReviewRes = await router.resolve({
      bot,
      paseo: multiPaseo,
      profile: "review",
      reviewMode: "incremental",
      producerProvider: "antigravity/gemini-4-hydrogen",
    });
    expect(incReviewRes.ok).toBe(true);
    if (incReviewRes.ok) {
      expect(incReviewRes.decision.reviewMode).toBe("incremental");
      expect(incReviewRes.decision.softMaxToolCalls).toBe(15);
      expect(incReviewRes.decision.maxToolCalls).toBe(25);
      expect(incReviewRes.decision.maxTurns).toBe(40);
    }

    // 2. Plan ultimate fallback allows orchestrator-neon only when other candidates are unavailable
    const onlyOrchestratorPaseo = makeMultiProviderSnapshot([
      { provider: "orchestrator-neon", models: [{ id: "default" }] },
    ]);
    const planUltimateFallback = await router.resolve({
      bot: makeBotDefinition({
        id: "plan-only-bot",
        ownerMemberId: "alex",
        provider: undefined,
        model: undefined,
      }),
      paseo: onlyOrchestratorPaseo,
      profile: "plan",
    });
    expect(planUltimateFallback.ok).toBe(true);
    if (planUltimateFallback.ok) {
      expect(planUltimateFallback.decision.actualProvider).toContain("orchestrator-neon");
    }

    // 3. Review explicitly forbids selecting or falling back to orchestrator-neon
    const reviewNoOrchestrator = await router.resolve({
      bot: makeBotDefinition({
        id: "rev-only-bot",
        ownerMemberId: "alex",
        provider: undefined,
        model: undefined,
      }),
      paseo: onlyOrchestratorPaseo,
      profile: "review",
      producerProvider: "claude/sonnet",
    });
    expect(reviewNoOrchestrator.ok).toBe(false);

    // 4. pi concurrency breaker skips pi when in-flight >= 2 and routes to gemini-4-neon, then restores on release
    let seq = 0;
    const createdAgents: Array<{
      id: string;
      provider?: string;
      systemPrompt?: string;
      routing?: AgentRoutingMetadata | null;
    }> = [];
    const dispatchPaseo = {
      ...multiPaseo,
      workspaces: {
        ref: () => ({
          refresh: async () => ({ id: "ws_1", metadata: {} }),
          current: () => ({ id: "ws_1", metadata: {} }),
          agents: {
            create: async (opts: {
              config?: { provider?: string; systemPrompt?: string };
              metadata?: Record<string, unknown>;
            }) => {
              seq += 1;
              const id = `ag_pi_${seq}`;
              createdAgents.push({
                id,
                provider: opts.config?.provider,
                systemPrompt: opts.config?.systemPrompt,
                routing: opts.metadata?.[TEAM_COLLAB_ROUTING_META_KEY]
                  ? (JSON.parse(
                      String(opts.metadata[TEAM_COLLAB_ROUTING_META_KEY]),
                    ) as AgentRoutingMetadata)
                  : null,
              });
              return { id };
            },
          },
        }),
      },
      agents: {
        ref: () => ({
          refresh: async () => ({ agent: null }),
          current: () => null,
          timeline: { refetch: async () => ({ entries: [] }) },
          archive: async () => ({}),
        }),
      },
    };
    const tools = createBotBuiltinTools({
      bot,
      hostId: "host-1",
      botStore,
      memoryStore,
      usageLedger,
      modelRouter: router,
      routingFailover: failover,
      getHostModelRoutingSettings: () => defaultSettings,
    });
    const dispatchTool = tools.find((t) => t.name === "bot_dispatch_agent")!;
    const toolCtx = {
      agent: { id: "ag_coordinator" },
      paseo: dispatchPaseo,
      signal: new AbortController().signal,
    } as unknown as Parameters<typeof dispatchTool.execute>[1];

    const r1 = await dispatchTool.execute(
      {
        action: "create",
        workspaceId: "ws_1",
        prompt: "Review 1",
        profile: "review",
        producerProvider: "antigravity/gemini-4-hydrogen",
        confirmed: true,
      },
      toolCtx,
    );
    const r2 = await dispatchTool.execute(
      {
        action: "create",
        workspaceId: "ws_1",
        prompt: "Review 2",
        profile: "review",
        producerProvider: "antigravity/gemini-4-hydrogen",
        confirmed: true,
      },
      toolCtx,
    );
    const r3 = await dispatchTool.execute(
      {
        action: "create",
        workspaceId: "ws_1",
        prompt: "Review 3",
        profile: "review",
        producerProvider: "antigravity/gemini-4-hydrogen",
        confirmed: true,
      },
      toolCtx,
    );
    expect(r1.isError).toBeUndefined();
    expect(r2.isError).toBeUndefined();
    expect(r3.isError).toBeUndefined();
    expect(createdAgents[0]?.provider).toBe("pi/custom/glm-5.4");
    expect(createdAgents[0]?.systemPrompt).toContain("softMaxToolCalls=35");
    expect(createdAgents[0]?.systemPrompt).toContain("maxToolCalls=50");
    expect(createdAgents[0]?.systemPrompt).toContain("maxTurns=40");
    expect(createdAgents[1]?.provider).toBe("pi/custom/glm-5.4");
    expect(createdAgents[2]?.provider).toBe("antigravity/gemini-4-neon");
    expect(failover.getInFlightCount("pi")).toBe(2);

    // Release one slot via forgetAgent (simulating close/archive/turn.after) -> pi capacity recovers
    failover.forgetAgent(createdAgents[0]!.id);
    expect(failover.getInFlightCount("pi")).toBe(1);
    const r4 = await dispatchTool.execute(
      {
        action: "create",
        workspaceId: "ws_1",
        prompt: "Review 4",
        profile: "review",
        producerProvider: "antigravity/gemini-4-hydrogen",
        confirmed: true,
      },
      toolCtx,
    );
    expect(r4.isError).toBeUndefined();
    expect(createdAgents[3]?.provider).toBe("pi/custom/glm-5.4");

    // 5. 45s first-byte timeout triggers failover from pi/custom/glm-5.4 to antigravity/gemini-4-neon and releases pi slot
    vi.useFakeTimers();
    try {
      failover.forgetAgent(createdAgents[1]!.id);
      failover.forgetAgent(createdAgents[3]!.id);
      expect(failover.getInFlightCount("pi")).toBe(0);

      const rTimeout = await dispatchTool.execute(
        {
          action: "create",
          workspaceId: "ws_1",
          prompt: "Review timeout",
          profile: "review",
          producerProvider: "antigravity/gemini-4-hydrogen",
          confirmed: true,
        },
        toolCtx,
      );
      expect(rTimeout.isError).toBeUndefined();
      const timedAgent = createdAgents[4]!;
      expect(timedAgent.provider).toBe("pi/custom/glm-5.4");
      expect(failover.getInFlightCount("pi")).toBe(1);

      // Advance 44.9s: not timed out yet
      await vi.advanceTimersByTimeAsync(44_900);
      expect(createdAgents.length).toBe(5);

      // Advance past 45s: triggers failover to antigravity/gemini-4-neon and releases pi slot
      await vi.advanceTimersByTimeAsync(200);
      expect(createdAgents.length).toBe(6);
      expect(createdAgents[5]?.provider).toBe("antigravity/gemini-4-neon");
      expect(failover.getInFlightCount("pi")).toBe(0);
    } finally {
      vi.useRealTimers();
    }

    // 6. maxToolCalls=25 enforcement on open.before prompt & permission.before runtime count
    const reviewRoutingMeta = createdAgents[0]!.routing!;
    const openGuardRes = applyDispatchOpenBeforeGuard({
      request: {
        agentId: "ag_budget_1",
        purpose: "interactive",
        metadata: { [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(reviewRoutingMeta) },
        env: {},
        appendSystemPrompt: [],
      },
      modelRouter: router,
      usageLedger,
    });
    expect(openGuardRes?.appendSystemPrompt?.join("\n")).toContain("softMaxToolCalls=35");
    expect(openGuardRes?.appendSystemPrompt?.join("\n")).toContain("maxToolCalls=50");
    expect(openGuardRes?.appendSystemPrompt?.join("\n")).toContain("maxTurns=40");

    clearDispatchToolCallBudget("ag_budget_1");
    for (let i = 1; i <= 50; i += 1) {
      const decision = evaluateReadonlyDispatchPermissionGuard({
        payload: {
          agent: { id: "ag_budget_1", workspaceId: "ws_1", metadata: {} },
          request: { id: `req_${i}`, kind: "read", name: "read_file" },
        } as never,
        modelRouter: router,
        usageLedger,
        agentMetadata: { [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(reviewRoutingMeta) },
      });
      expect(decision).toBeUndefined();
    }
    const overLimitDecision = evaluateReadonlyDispatchPermissionGuard({
      payload: {
        agent: { id: "ag_budget_1", workspaceId: "ws_1", metadata: {} },
        request: { id: "req_51", kind: "read", name: "read_file" },
      } as never,
      modelRouter: router,
      usageLedger,
      agentMetadata: { [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(reviewRoutingMeta) },
    });
    expect(overLimitDecision?.type).toBe("deny");
    expect(overLimitDecision?.message).toContain("50/50");
    expect(overLimitDecision?.message).toContain("NO_APPROVE");
    clearDispatchToolCallBudget("ag_budget_1");

    failover.dispose();
  });

  it("does not leak pi concurrency slot when agent.turn.after fires before transferConcurrencySlot and ranks exact modelTail above loose includes", async () => {
    const botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    usageLedger = new UsageLedger({ dataDir: tmpDir });

    let nowMs = 1_000;
    const defaultSettings = cloneDefaultHostModelRoutingSettings();
    defaultSettings.providerConcurrencyLimits = { pi: 2 };
    defaultSettings.presets.review = {
      ...defaultSettings.presets.review!,
      preferredModels: ["pi/custom/glm-5.4"],
      fallbackChain: [{ provider: "gemini-4-neon", strategy: "peer_first" }],
      disallowedFallbacks: ["orchestrator-neon"],
    };
    const failover = new RoutingFailoverManager({
      now: () => nowMs,
      getCircuitBreakerSettings: () => defaultSettings.circuitBreaker,
      getProviderConcurrencyLimits: () => defaultSettings.providerConcurrencyLimits,
    });
    const router = new ModelRouter({
      getHostModelRoutingSettings: () => defaultSettings,
      routingFailover: failover,
    });

    // 1. Exact tail match (pi/glm-5.4) strictly outscores loose substring (pi/glm-5.4-air)
    const tieBreakPaseo = makeMultiProviderSnapshot([
      { provider: "pi", models: [{ id: "glm-5.4-air" }, { id: "glm-5.4" }], modes: [] },
      { provider: "antigravity", models: [{ id: "gemini-4-neon" }] },
    ]);
    const bot = botStore.upsertBot(
      makeBotDefinition({ id: "race-slot-bot", ownerMemberId: "alex" }),
    );
    const exactTailRes = await router.resolve({
      bot,
      paseo: tieBreakPaseo,
      profile: "review",
      producerProvider: "antigravity/gemini-4-hydrogen",
    });
    expect(exactTailRes.ok).toBe(true);
    if (exactTailRes.ok) {
      expect(exactTailRes.decision.actualProvider).toBe("pi/glm-5.4");
    }

    // 2. Unit race: pending slot acquired -> turn ends (onTurnEnd) -> transferConcurrencySlot releases pending without re-acquiring agentId
    expect(failover.acquireConcurrencySlot("pending:race:1", "pi/glm-5.4")).toBe(true);
    expect(failover.getInFlightCount("pi")).toBe(1);
    nowMs = 1_050;
    failover.onTurnEnd("ag_fast_finish");
    expect(failover.transferConcurrencySlot("pending:race:1", "ag_fast_finish")).toBe(false);
    expect(failover.getInFlightCount("pi")).toBe(0);

    // 3. Snapshot fallback race: handle.current() already shows idle + lastUsage (first turn completed)
    expect(failover.acquireConcurrencySlot("pending:race:2", "pi/glm-5.4")).toBe(true);
    expect(
      failover.transferConcurrencySlot("pending:race:2", "ag_snap_done", {
        snapshot: {
          status: "idle",
          activeTurn: null,
          lastUsage: { inputTokens: 100, outputTokens: 20 },
        },
      }),
    ).toBe(false);
    expect(failover.getInFlightCount("pi")).toBe(0);

    // 4. End-to-end bot_dispatch_agent: agents.create completes turn before resolving -> slot is 0, 3rd dispatch still gets pi
    let seq = 0;
    const dispatchedProviders: string[] = [];
    const racePaseo = {
      ...tieBreakPaseo,
      workspaces: {
        ref: () => ({
          refresh: async () => ({ id: "ws_1", metadata: {} }),
          current: () => ({ id: "ws_1", metadata: {} }),
          agents: {
            create: async (opts: { config?: { provider?: string } }) => {
              seq += 1;
              const id = `ag_fast_${seq}`;
              dispatchedProviders.push(opts.config?.provider ?? "");
              nowMs += 10;
              failover.onTurnStart(id, opts.config?.provider);
              nowMs += 10;
              failover.onTurnEnd(id);
              return { id };
            },
          },
        }),
      },
      agents: {
        ref: () => ({
          refresh: async () => ({ agent: null }),
          current: () => null,
          timeline: { refetch: async () => ({ entries: [] }) },
          archive: async () => ({}),
        }),
      },
    };
    const tools = createBotBuiltinTools({
      bot,
      hostId: "host-1",
      botStore,
      memoryStore,
      usageLedger,
      modelRouter: router,
      routingFailover: failover,
      getHostModelRoutingSettings: () => defaultSettings,
    });
    const dispatchTool = tools.find((t) => t.name === "bot_dispatch_agent")!;
    const toolCtx = {
      agent: { id: "ag_coordinator" },
      paseo: racePaseo,
      signal: new AbortController().signal,
    } as unknown as Parameters<typeof dispatchTool.execute>[1];

    for (let i = 0; i < 3; i += 1) {
      nowMs += 100;
      const res = await dispatchTool.execute(
        {
          action: "create",
          workspaceId: "ws_1",
          prompt: `Fast review ${i}`,
          profile: "review",
          producerProvider: "antigravity/gemini-4-hydrogen",
          confirmed: true,
        },
        toolCtx,
      );
      expect(res.isError).toBeUndefined();
      expect(failover.getInFlightCount("pi")).toBe(0);
    }
    expect(dispatchedProviders).toEqual(["pi/glm-5.4", "pi/glm-5.4", "pi/glm-5.4"]);

    failover.dispose();
  });
});
