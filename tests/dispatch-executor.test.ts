import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cloneDefaultHostModelRoutingSettings,
  TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY,
  TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY,
  TEAM_COLLAB_MODE_GUARD_META_KEY,
  TEAM_COLLAB_ROUTING_META_KEY,
  TEAM_COLLAB_TASK_ID_META_KEY,
  type AgentRoutingMetadata,
  type HostModelRoutingSettings,
} from "../shared/contracts.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import { DispatchExecutor } from "../server/dispatch-executor.js";
import * as dispatchGuards from "../server/dispatch-guards.js";
import { ModelRouter } from "../server/model-router.js";
import { RoutingExecutionKernel } from "../server/routing-execution-kernel.js";
import { ProviderCircuitBreaker, RoutingFailoverManager } from "../server/routing-failover.js";
import { UsageLedger } from "../server/usage-ledger.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

type PaseoApi = PluginHookContext["paseo"];

function makeProviderSnapshot(
  entries: Array<{
    provider: string;
    models: Array<{ id: string }>;
    defaultModeId?: string;
    modes?: Array<{ id: string; isUnattended?: boolean }>;
  }>,
) {
  return {
    providers: {
      snapshot: async () => ({
        entries: entries.map((e) => ({
          id: e.provider,
          provider: e.provider,
          enabled: true,
          status: "ready",
          models: e.models,
          ...(e.defaultModeId ? { defaultModeId: e.defaultModeId } : {}),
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
    providerConcurrencyLimits: {
      claude: 2,
      codex: 2,
      pi: 2,
    },
    circuitBreaker: {
      ...base.circuitBreaker,
      failureThreshold: 3,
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
          { provider: "pi/deepseek", strategy: "tier_down" },
        ],
        firstByteTimeoutSec: 5,
        maxToolCalls: 20,
        softMaxToolCalls: 12,
        maxTurns: 6,
      },
      review: {
        ...base.presets.review!,
        preferredModels: ["codex/gpt-5"],
        fallbackChain: [
          { provider: "claude/sonnet", strategy: "peer_first" },
          { provider: "pi/deepseek", strategy: "tier_down" },
        ],
        readonly: true,
        firstByteTimeoutSec: 5,
        maxToolCalls: 15,
        softMaxToolCalls: 10,
        maxTurns: 4,
      },
    },
  };
}

describe("DispatchExecutor (C6)", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let usageLedger: UsageLedger;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-dispatch-exec-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    usageLedger = new UsageLedger({ dataDir: tmpDir });
  });

  afterEach(() => {
    vi.useRealTimers();
    try {
      memoryStore.close();
    } catch {
      // ignore
    }
    try {
      usageLedger.close();
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns explicit send error codes for agent_not_found, agent_unavailable, and agent_archived", async () => {
    const bot = makeBotDefinition({ id: "exec-send-bot" });
    botStore.upsertBot(bot);
    const executor = new DispatchExecutor({
      hostId: "host-1",
      botStore,
      memoryStore,
      usageLedger,
      getLiveBot: () => botStore.getBot(bot.id) ?? bot,
    });

    // 1. Missing agent -> agent_not_found
    const missingPaseo = {
      agents: {
        ref: () => ({
          refresh: async () => ({ agent: null }),
          current: () => null,
          send: vi.fn(),
        }),
      },
    } as unknown as PaseoApi;
    const missingRes = await executor.executeSend({
      agentId: "ag_missing",
      prompt: "hi",
      notifyOnComplete: true,
      paseo: missingPaseo,
    });
    expect(missingRes.isError).toBe(true);
    expect(missingRes.structuredContent).toMatchObject({
      action: "send",
      agentId: "ag_missing",
      ok: false,
      errorCode: "agent_not_found",
    });

    // 2. 404 refresh error ignores stale current() snapshot -> agent_not_found
    const notFoundErrPaseo = {
      agents: {
        ref: () => ({
          refresh: async () => {
            throw new Error("404 Agent not found");
          },
          current: () => ({ id: "ag_stale", workspaceId: "ws_1", cwd: tmpDir }),
          send: vi.fn(),
        }),
      },
    } as unknown as PaseoApi;
    const notFoundErrRes = await executor.executeSend({
      agentId: "ag_stale",
      prompt: "hi",
      notifyOnComplete: true,
      paseo: notFoundErrPaseo,
    });
    expect(notFoundErrRes.isError).toBe(true);
    expect(notFoundErrRes.structuredContent).toMatchObject({
      action: "send",
      agentId: "ag_stale",
      ok: false,
      errorCode: "agent_not_found",
    });

    // 3. Transient refresh error without current() -> agent_unavailable
    const unavailablePaseo = {
      agents: {
        ref: () => ({
          refresh: async () => {
            throw new Error("Transport timeout connecting to host");
          },
          current: () => null,
          send: vi.fn(),
        }),
      },
    } as unknown as PaseoApi;
    const unavailRes = await executor.executeSend({
      agentId: "ag_unavail",
      prompt: "hi",
      notifyOnComplete: true,
      paseo: unavailablePaseo,
    });
    expect(unavailRes.isError).toBe(true);
    expect(unavailRes.structuredContent).toMatchObject({
      action: "send",
      agentId: "ag_unavail",
      ok: false,
      errorCode: "agent_unavailable",
    });

    // 4. Archived agent -> agent_archived
    const archivedAt = "2026-12-20T00:00:00.000Z";
    const archivedPaseo = {
      agents: {
        ref: () => ({
          refresh: async () => ({
            agent: { id: "ag_arch", workspaceId: "ws_1", cwd: tmpDir, archivedAt },
          }),
          current: () => null,
          send: vi.fn(),
        }),
      },
    } as unknown as PaseoApi;
    const archRes = await executor.executeSend({
      agentId: "ag_arch",
      prompt: "hi",
      notifyOnComplete: true,
      paseo: archivedPaseo,
    });
    expect(archRes.isError).toBe(true);
    expect(archRes.structuredContent).toMatchObject({
      action: "send",
      agentId: "ag_arch",
      ok: false,
      errorCode: "agent_archived",
      archivedAt,
    });

    // 5. Failed ref.send marks dispatch failed and does not clear tool call budget
    const clearBudgetSpy = vi.spyOn(dispatchGuards, "clearDispatchToolCallBudget");
    const failSendPaseo = {
      agents: {
        ref: () => ({
          refresh: async () => ({
            agent: { id: "ag_budget", workspaceId: "ws_1", cwd: tmpDir },
          }),
          current: () => null,
          send: vi.fn(async () => {
            throw new Error("socket closed");
          }),
        }),
      },
    } as unknown as PaseoApi;
    await expect(
      executor.executeSend({
        agentId: "ag_budget",
        prompt: "run",
        notifyOnComplete: true,
        paseo: failSendPaseo,
      }),
    ).rejects.toThrow("socket closed");
    expect(clearBudgetSpy).not.toHaveBeenCalled();
    clearBudgetSpy.mockRestore();
  });

  it("runs multi-hop create failover through RoutingExecutionKernel with zero slot leaks and concise reason code", async () => {
    const bot = makeBotDefinition({ id: "exec-create-bot", provider: "claude", model: "sonnet" });
    botStore.upsertBot(bot);
    const task = memoryStore.createTask({
      title: "Multi-hop dispatch task",
      ownerBotId: bot.id,
      status: "in_progress",
    });
    const settings = makeRoutingSettings();
    const breaker = new ProviderCircuitBreaker({
      getSettings: () => settings.circuitBreaker,
    });
    const failover = new RoutingFailoverManager({
      getProviderConcurrencyLimits: () => settings.providerConcurrencyLimits,
      circuitBreaker: breaker,
    });
    const router = new ModelRouter({
      getHostModelRoutingSettings: () => settings,
      routingFailover: failover,
      circuitBreaker: breaker,
    });
    const kernel = new RoutingExecutionKernel({
      botStore,
      memoryStore,
      modelRouter: router,
      routingFailover: failover,
      usageLedger,
      getHostModelRoutingSettings: () => settings,
      getHostId: () => "host-1",
    });
    const kernelSpy = vi.spyOn(kernel, "executeRoutedCreate");

    const createCalls: Array<{
      config: { provider: string; modeId?: string };
      prompt: string;
      metadata?: Record<string, string>;
    }> = [];
    const paseo = {
      ...makeProviderSnapshot([
        { provider: "claude", models: [{ id: "sonnet" }], modes: [{ id: "auto" }] },
        { provider: "codex", models: [{ id: "gpt-5" }], modes: [{ id: "auto" }] },
        { provider: "pi", models: [{ id: "deepseek" }], modes: [] },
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
              if (req.config.provider === "claude/sonnet") {
                throw new Error("Request timeout while spawning claude");
              }
              if (req.config.provider === "codex/gpt-5") {
                throw new Error("503 overloaded");
              }
              return { id: "ag_hop2_ok" };
            },
          },
        }),
      },
    } as unknown as PaseoApi;

    const executor = new DispatchExecutor({
      hostId: "host-1",
      botStore,
      memoryStore,
      usageLedger,
      modelRouter: router,
      routingFailover: failover,
      routingKernel: kernel,
      getLiveBot: () => botStore.getBot(bot.id) ?? bot,
      getHostModelRoutingSettings: () => settings,
    });

    const res = await executor.executeCreate({
      workspaceId: "ws_1",
      prompt: "Ship dispatch executor",
      profile: "impl",
      modeId: "auto",
      taskId: task.taskId,
      taskTitle: "Multi-hop dispatch task",
      notifyOnComplete: true,
      callerAgentId: "ag_parent",
      paseo,
    });

    expect(kernelSpy).toHaveBeenCalledTimes(1);
    expect(res.isError).toBeFalsy();
    expect(createCalls).toHaveLength(3);
    expect(createCalls[0]!.config.provider).toBe("claude/sonnet");
    expect(createCalls[1]!.config.provider).toBe("codex/gpt-5");
    expect(createCalls[2]!.config.provider).toBe("pi/deepseek");
    expect(createCalls[2]!.config.modeId).toBeUndefined();
    expect(createCalls[2]!.prompt).toMatch(
      /^\[Routing\] 原计划 claude\/sonnet -> 实际 pi\/deepseek（availability）/,
    );
    expect(createCalls[1]!.prompt).toMatch(
      /^\[Routing\] 原计划 claude\/sonnet -> 实际 codex\/gpt-5（timeout）/,
    );
    expect(createCalls[2]!.metadata?.[TEAM_COLLAB_TASK_ID_META_KEY]).toBe(task.taskId);
    expect(res.structuredContent).toMatchObject({
      action: "create",
      agentId: "ag_hop2_ok",
      workspaceId: "ws_1",
      routing: {
        plannedProvider: "claude/sonnet",
        actualProvider: "pi/deepseek",
        failoverHops: 2,
        fallbackUsed: true,
      },
    });

    // Only the final surviving agent holds a concurrency slot; failed hops leaked 0 slots.
    expect(failover.getInFlightCount("claude")).toBe(0);
    expect(failover.getInFlightCount("codex")).toBe(0);
    expect(failover.getInFlightCount("pi")).toBe(1);
    failover.dispose();
  });

  it("distinguishes default_selected from coerced in mode guard metadata and audits", async () => {
    const bot = makeBotDefinition({
      id: "exec-mode-bot",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      guardrails: {
        dailyBudgetUsd: 5,
        maxAutoRunsPerHour: 12,
        eventCooldownSec: 120,
        writePolicy: "safe-auto",
        allowedProjectKeys: [],
        pausedByGuardrail: false,
        taskReconcileGraceMinutes: 10,
        unattendedChildModeGuard: "coerce",
      },
    });
    botStore.upsertBot(bot);

    const created: Array<{
      config: { modeId?: string };
      metadata?: Record<string, string>;
    }> = [];
    const paseo = {
      ...makeProviderSnapshot([
        {
          provider: "antigravity",
          models: [{ id: "gemini-4-hydrogen" }],
          defaultModeId: "auto",
          modes: [
            { id: "auto", isUnattended: false },
            { id: "full-access", isUnattended: true },
          ],
        },
      ]),
      workspaces: {
        ref: (wsId: string) => ({
          refresh: async () => ({ id: wsId, projectName: "repo", workspaceDirectory: tmpDir }),
          current: () => ({ id: wsId, projectName: "repo", workspaceDirectory: tmpDir }),
          agents: {
            create: async (req: {
              config: { modeId?: string };
              metadata?: Record<string, string>;
            }) => {
              created.push(req);
              return { id: `ag_mode_${created.length}` };
            },
          },
        }),
      },
    } as unknown as PaseoApi;

    const executor = new DispatchExecutor({
      hostId: "host-1",
      botStore,
      memoryStore,
      usageLedger,
      getLiveBot: () => botStore.getBot(bot.id) ?? bot,
    });

    // Omitted modeId -> default_selected, no coerced audit
    await executor.executeCreate({
      workspaceId: "ws_1",
      prompt: "Omitted modeId",
      provider: "antigravity",
      notifyOnComplete: true,
      paseo,
    });
    expect(created[0]?.config.modeId).toBe("full-access");
    expect(created[0]?.metadata?.[TEAM_COLLAB_MODE_GUARD_META_KEY]).toContain(
      '"action":"default_selected"',
    );
    expect(
      usageLedger
        .queryAuditEvents({ category: "policy_guard", limit: 20 })
        .events.some(
          (e) => e.agentId === "ag_mode_1" && e.action === "bot.child_mode_guard.coerced",
        ),
    ).toBe(false);

    // Explicit interactive modeId -> coerced + coerced audit
    await executor.executeCreate({
      workspaceId: "ws_1",
      prompt: "Explicit interactive modeId",
      provider: "antigravity",
      modeId: "auto",
      notifyOnComplete: true,
      paseo,
    });
    expect(created[1]?.config.modeId).toBe("full-access");
    expect(created[1]?.metadata?.[TEAM_COLLAB_MODE_GUARD_META_KEY]).toContain('"action":"coerced"');
    expect(
      usageLedger
        .queryAuditEvents({ category: "policy_guard", limit: 20 })
        .events.some(
          (e) => e.agentId === "ag_mode_2" && e.action === "bot.child_mode_guard.coerced",
        ),
    ).toBe(true);
  });

  it("continues first-byte timeout across providers via RoutingExecutionKernel and propagates task links and review guardrails", async () => {
    vi.useFakeTimers();
    const bot = makeBotDefinition({ id: "exec-watch-bot", provider: "codex", model: "gpt-5" });
    botStore.upsertBot(bot);
    const task = memoryStore.createTask({
      title: "Review watch task",
      ownerBotId: bot.id,
      status: "in_progress",
    });
    const settings = makeRoutingSettings();
    const breaker = new ProviderCircuitBreaker({
      getSettings: () => settings.circuitBreaker,
    });
    const failover = new RoutingFailoverManager({
      getProviderConcurrencyLimits: () => settings.providerConcurrencyLimits,
      circuitBreaker: breaker,
    });
    const router = new ModelRouter({
      getHostModelRoutingSettings: () => settings,
      routingFailover: failover,
      circuitBreaker: breaker,
    });
    const kernel = new RoutingExecutionKernel({
      botStore,
      memoryStore,
      modelRouter: router,
      routingFailover: failover,
      usageLedger,
      getHostModelRoutingSettings: () => settings,
      getHostId: () => "host-1",
    });
    const kernelSpy = vi.spyOn(kernel, "executeRoutedCreate");

    const createdAgents: Array<{
      id: string;
      config: { provider: string; systemPrompt?: string };
      prompt: string;
      labels?: Record<string, string>;
      metadata?: Record<string, string>;
    }> = [];
    const archivedIds: string[] = [];
    let seq = 0;

    const paseo = {
      ...makeProviderSnapshot([
        { provider: "codex", models: [{ id: "gpt-5" }] },
        { provider: "claude", models: [{ id: "sonnet" }] },
        { provider: "pi", models: [{ id: "deepseek" }], modes: [] },
      ]),
      workspaces: {
        ref: (wsId: string) => ({
          refresh: async () => ({ id: wsId, projectName: "repo", workspaceDirectory: tmpDir }),
          current: () => ({ id: wsId, projectName: "repo", workspaceDirectory: tmpDir }),
          agents: {
            create: async (req: {
              config: { provider: string; systemPrompt?: string };
              prompt: string;
              labels?: Record<string, string>;
              metadata?: Record<string, string>;
            }) => {
              seq += 1;
              const id = `ag_w_${seq}`;
              createdAgents.push({ id, ...req });
              return { id };
            },
          },
        }),
      },
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { id, status: "running" } }),
          current: () => ({ id, status: "running" }),
          timeline: { refetch: async () => ({ entries: [] }) },
          archive: async () => {
            archivedIds.push(id);
          },
        }),
      },
    } as unknown as PaseoApi;

    const executor = new DispatchExecutor({
      hostId: "host-1",
      botStore,
      memoryStore,
      usageLedger,
      modelRouter: router,
      routingFailover: failover,
      routingKernel: kernel,
      getLiveBot: () => botStore.getBot(bot.id) ?? bot,
      getHostModelRoutingSettings: () => settings,
    });

    const initial = await executor.executeCreate({
      workspaceId: "ws_watch",
      prompt: "Audit diff carefully",
      profile: "review",
      readonly: true,
      leaf: true,
      producerProvider: "gemini/pro-2",
      reviewMode: "full",
      taskId: task.taskId,
      notifyOnComplete: true,
      callerAgentId: "ag_coord",
      paseo,
    });
    const firstAgentId = String(initial.structuredContent?.agentId);
    const firstDispatchId = String(initial.structuredContent?.dispatchId);

    // Hop 0 -> timeout -> Hop 1
    await vi.advanceTimersByTimeAsync(5_500);
    await vi.waitFor(() => {
      expect(createdAgents).toHaveLength(2);
    });
    expect(kernelSpy).toHaveBeenCalledTimes(2);
    expect(kernelSpy.mock.calls[1]![0]).toMatchObject({
      reservationPrefix: "watch",
      initialHop: 1,
      maxHops: 2,
      beforeCreateWorkspaceId: "ws_watch",
    });
    expect(archivedIds).toContain(firstAgentId);
    expect(memoryStore.getBotDispatch(firstDispatchId)?.status).toBe("aborted");

    const hop1 = createdAgents[1]!;
    const hop1Meta = JSON.parse(
      hop1.metadata?.[TEAM_COLLAB_ROUTING_META_KEY] ?? "{}",
    ) as AgentRoutingMetadata;
    expect(hop1Meta.failoverHops).toBe(1);
    expect(hop1Meta.readonly).toBe(true);
    expect(hop1Meta.leaf).toBe(true);
    expect(hop1Meta.reviewMode).toBe("full");
    expect(hop1.labels?.[TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY]).toBe("true");
    expect(hop1.labels?.[TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY]).toBe("true");
    expect(hop1.config.systemPrompt).toContain("NO_APPROVE / budget exceeded");
    expect(memoryStore.findTaskIdsByLink("agent", hop1.id)).toContain(task.taskId);
    const hop1DispatchLinks = memoryStore
      .listTaskLinks(task.taskId)
      .filter((link) => link.kind === "dispatch");
    expect(
      hop1DispatchLinks.some(
        (link) => memoryStore.getBotDispatch(link.targetId)?.targetAgentId === hop1.id,
      ),
    ).toBe(true);

    // Hop 1 -> timeout -> Hop 2 (final allowed hop)
    await vi.advanceTimersByTimeAsync(5_500);
    await vi.waitFor(() => {
      expect(createdAgents).toHaveLength(3);
    });
    expect(kernelSpy.mock.calls[2]![0]).toMatchObject({
      reservationPrefix: "watch",
      initialHop: 2,
      maxHops: 1,
    });
    const hop2Meta = JSON.parse(
      createdAgents[2]!.metadata?.[TEAM_COLLAB_ROUTING_META_KEY] ?? "{}",
    ) as AgentRoutingMetadata;
    expect(hop2Meta.failoverHops).toBe(2);
    expect(createdAgents[2]!.config.provider).not.toBe(hop1.config.provider);

    // No watch armed beyond MAX_DISPATCH_FAILOVER_HOPS
    await vi.advanceTimersByTimeAsync(10_000);
    expect(createdAgents).toHaveLength(3);

    failover.dispose();
  });

  it("removes DispatchFirstByteWatchParams and armDispatchFirstByteWatch from bot-tools.ts", () => {
    const botToolsSrc = fs.readFileSync(path.resolve(process.cwd(), "server/bot-tools.ts"), "utf8");
    expect(botToolsSrc).not.toContain("DispatchFirstByteWatchParams");
    expect(botToolsSrc).not.toContain("function armDispatchFirstByteWatch");
  });

  it("does not reuse a modelRouter-less routingKernel when constructing an ephemeral ModelRouter", async () => {
    const bot = makeBotDefinition({
      id: "exec-ephemeral-bot",
      provider: "claude",
      model: "sonnet",
    });
    botStore.upsertBot(bot);
    const settings = makeRoutingSettings();
    const emptyKernel = new RoutingExecutionKernel({
      botStore,
      memoryStore,
      getHostModelRoutingSettings: () => settings,
      getHostId: () => "host-1",
    });
    const emptyKernelSpy = vi.spyOn(emptyKernel, "executeRoutedCreate");
    const paseo = {
      ...makeProviderSnapshot([
        { provider: "claude", models: [{ id: "sonnet" }] },
        { provider: "codex", models: [{ id: "gpt-5" }] },
      ]),
      workspaces: {
        ref: (wsId: string) => ({
          refresh: async () => ({ id: wsId, projectName: "repo", workspaceDirectory: tmpDir }),
          current: () => ({ id: wsId, projectName: "repo", workspaceDirectory: tmpDir }),
          agents: {
            create: async (req: { config: { provider: string } }) => {
              if (req.config.provider === "claude/sonnet") {
                throw new Error("503 overloaded");
              }
              return { id: "ag_ephemeral_ok" };
            },
          },
        }),
      },
    } as unknown as PaseoApi;

    const executor = new DispatchExecutor({
      hostId: "host-1",
      botStore,
      memoryStore,
      usageLedger,
      routingKernel: emptyKernel,
      getLiveBot: () => botStore.getBot(bot.id) ?? bot,
      getHostModelRoutingSettings: () => settings,
    });
    const res = await executor.executeCreate({
      workspaceId: "ws_1",
      prompt: "Ephemeral router check",
      profile: "impl",
      notifyOnComplete: true,
      paseo,
    });
    expect(res.isError).toBeFalsy();
    expect(emptyKernelSpy).not.toHaveBeenCalled();
  });

  it("re-reads live bot config from botStore during first-byte timeout continuation", async () => {
    vi.useFakeTimers();
    const bot = makeBotDefinition({ id: "exec-livebot-bot", provider: "claude", model: "sonnet" });
    botStore.upsertBot(bot);
    const settings = makeRoutingSettings();
    const failover = new RoutingFailoverManager({
      getProviderConcurrencyLimits: () => settings.providerConcurrencyLimits,
    });
    const router = new ModelRouter({
      getHostModelRoutingSettings: () => settings,
      routingFailover: failover,
    });
    const kernel = new RoutingExecutionKernel({
      botStore,
      memoryStore,
      modelRouter: router,
      routingFailover: failover,
      usageLedger,
      getHostModelRoutingSettings: () => settings,
      getHostId: () => "host-1",
    });
    let seq = 0;
    const paseo = {
      ...makeProviderSnapshot([
        { provider: "claude", models: [{ id: "sonnet" }] },
        { provider: "codex", models: [{ id: "gpt-5" }] },
      ]),
      workspaces: {
        ref: (wsId: string) => ({
          refresh: async () => ({ id: wsId, projectName: "repo", workspaceDirectory: tmpDir }),
          current: () => ({ id: wsId, projectName: "repo", workspaceDirectory: tmpDir }),
          agents: {
            create: async () => ({ id: `ag_live_${++seq}` }),
          },
        }),
      },
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { id, status: "running" } }),
          current: () => ({ id, status: "running" }),
          timeline: { refetch: async () => ({ entries: [] }) },
          archive: async () => ({}),
        }),
      },
    } as unknown as PaseoApi;

    const getBotSpy = vi.spyOn(botStore, "getBot");
    const executor = new DispatchExecutor({
      hostId: "host-1",
      botStore,
      memoryStore,
      usageLedger,
      modelRouter: router,
      routingFailover: failover,
      routingKernel: kernel,
      // Intentionally return stale bot object to prove armFirstByteWatch reads botStore directly.
      getLiveBot: () => bot,
      getHostModelRoutingSettings: () => settings,
    });
    await executor.executeCreate({
      workspaceId: "ws_live",
      prompt: "Watch live bot",
      profile: "impl",
      notifyOnComplete: true,
      paseo,
    });
    const updatedBot = { ...bot, name: "Renamed Live Bot" };
    botStore.upsertBot(updatedBot);
    getBotSpy.mockClear();

    await vi.advanceTimersByTimeAsync(5_500);
    await vi.waitFor(() => {
      expect(seq).toBe(2);
    });
    expect(getBotSpy).toHaveBeenCalledWith(bot.id);
    const fallbackAudit = usageLedger
      .queryAuditEvents({ category: "policy_guard", limit: 20 })
      .events.find((e) => e.agentId === "ag_live_2" && e.action === "bot.routing.fallback");
    expect(fallbackAudit?.actorName).toBe("Renamed Live Bot");
    failover.dispose();
  });

  it("rethrows non_retryable create errors without emitting bot.routing.fallback audit", async () => {
    const bot = makeBotDefinition({ id: "exec-nonretry-bot", provider: "claude", model: "sonnet" });
    botStore.upsertBot(bot);
    const settings = makeRoutingSettings();
    const failover = new RoutingFailoverManager({
      getProviderConcurrencyLimits: () => settings.providerConcurrencyLimits,
    });
    const router = new ModelRouter({
      getHostModelRoutingSettings: () => settings,
      routingFailover: failover,
    });
    const kernel = new RoutingExecutionKernel({
      botStore,
      memoryStore,
      modelRouter: router,
      routingFailover: failover,
      usageLedger,
      getHostModelRoutingSettings: () => settings,
      getHostId: () => "host-1",
    });
    const paseo = {
      ...makeProviderSnapshot([
        { provider: "claude", models: [{ id: "sonnet" }] },
        { provider: "codex", models: [{ id: "gpt-5" }] },
      ]),
      workspaces: {
        ref: (wsId: string) => ({
          refresh: async () => ({ id: wsId, projectName: "repo", workspaceDirectory: tmpDir }),
          current: () => ({ id: wsId, projectName: "repo", workspaceDirectory: tmpDir }),
          agents: {
            create: async () => {
              throw new Error("Invalid parameter: prompt schema validation failed");
            },
          },
        }),
      },
    } as unknown as PaseoApi;

    const executor = new DispatchExecutor({
      hostId: "host-1",
      botStore,
      memoryStore,
      usageLedger,
      modelRouter: router,
      routingFailover: failover,
      routingKernel: kernel,
      getLiveBot: () => botStore.getBot(bot.id) ?? bot,
      getHostModelRoutingSettings: () => settings,
    });

    await expect(
      executor.executeCreate({
        workspaceId: "ws_1",
        prompt: "Bad payload",
        profile: "impl",
        notifyOnComplete: true,
        paseo,
      }),
    ).rejects.toThrow("Invalid parameter");
    const fallbackAudits = usageLedger
      .queryAuditEvents({ category: "policy_guard", limit: 20 })
      .events.filter((e) => e.action === "bot.routing.fallback");
    expect(fallbackAudits).toHaveLength(0);
    failover.dispose();
  });

  it("logs detailed mode_blocked audit without bot.routing.fallback on hop-0 route failure", async () => {
    const bot = makeBotDefinition({
      id: "exec-modeblock-bot",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      guardrails: {
        dailyBudgetUsd: 5,
        maxAutoRunsPerHour: 12,
        eventCooldownSec: 120,
        writePolicy: "safe-auto",
        allowedProjectKeys: [],
        pausedByGuardrail: false,
        taskReconcileGraceMinutes: 10,
        unattendedChildModeGuard: "block",
      },
    });
    botStore.upsertBot(bot);
    const settings = makeRoutingSettings();
    const router = new ModelRouter({
      getHostModelRoutingSettings: () => settings,
    });
    const kernel = new RoutingExecutionKernel({
      botStore,
      memoryStore,
      modelRouter: router,
      usageLedger,
      getHostModelRoutingSettings: () => settings,
      getHostId: () => "host-1",
    });
    const paseo = {
      ...makeProviderSnapshot([
        {
          provider: "antigravity",
          models: [{ id: "gemini-4-hydrogen" }],
          defaultModeId: "plan",
          modes: [
            { id: "plan", isUnattended: false },
            { id: "full-access", isUnattended: true },
          ],
        },
      ]),
      workspaces: {
        ref: (wsId: string) => ({
          refresh: async () => ({ id: wsId, projectName: "repo", workspaceDirectory: tmpDir }),
          current: () => ({ id: wsId, projectName: "repo", workspaceDirectory: tmpDir }),
          agents: { create: vi.fn() },
        }),
      },
    } as unknown as PaseoApi;

    const executor = new DispatchExecutor({
      hostId: "host-1",
      botStore,
      memoryStore,
      usageLedger,
      modelRouter: router,
      routingKernel: kernel,
      getLiveBot: () => botStore.getBot(bot.id) ?? bot,
      getHostModelRoutingSettings: () => settings,
    });

    const res = await executor.executeCreate({
      workspaceId: "ws_1",
      prompt: "Blocked mode test",
      provider: "antigravity",
      modeId: "plan",
      profile: "impl",
      notifyOnComplete: true,
      paseo,
    });
    expect(res.isError).toBe(true);
    const audits = usageLedger.queryAuditEvents({ category: "policy_guard", limit: 20 }).events;
    expect(audits.some((e) => e.action === "bot.routing.fallback")).toBe(false);
    const blocked = audits.find((e) => e.action === "bot.child_mode_guard.blocked");
    expect(blocked?.summary).toContain("'plan'");
    expect(blocked?.summary).toContain(`bot '${bot.id}'`);
    expect(blocked?.summary).toMatch(/\([^)]+\)$/);
  });

  it("reuses the same fallback ModelRouter instance across executeCreate and armFirstByteWatch", async () => {
    vi.useFakeTimers();
    const bot = makeBotDefinition({ id: "exec-reuse-bot", provider: "claude", model: "sonnet" });
    botStore.upsertBot(bot);
    const settings = makeRoutingSettings();
    const failover = new RoutingFailoverManager({
      getProviderConcurrencyLimits: () => settings.providerConcurrencyLimits,
    });
    let seq = 0;
    const paseo = {
      ...makeProviderSnapshot([
        { provider: "claude", models: [{ id: "sonnet" }] },
        { provider: "codex", models: [{ id: "gpt-5" }] },
      ]),
      workspaces: {
        ref: (wsId: string) => ({
          refresh: async () => ({ id: wsId, projectName: "repo", workspaceDirectory: tmpDir }),
          current: () => ({ id: wsId, projectName: "repo", workspaceDirectory: tmpDir }),
          agents: {
            create: async () => ({ id: `ag_reuse_${++seq}` }),
          },
        }),
      },
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { id, status: "running" } }),
          current: () => ({ id, status: "running" }),
          timeline: { refetch: async () => ({ entries: [] }) },
          archive: async () => ({}),
        }),
      },
    } as unknown as PaseoApi;

    const registerSpy = vi.spyOn(ModelRouter.prototype, "registerActiveRouting");
    const forgetSpy = vi.spyOn(ModelRouter.prototype, "forgetActiveRouting");
    try {
      const executor = new DispatchExecutor({
        hostId: "host-1",
        botStore,
        memoryStore,
        usageLedger,
        routingFailover: failover,
        getLiveBot: () => botStore.getBot(bot.id) ?? bot,
        getHostModelRoutingSettings: () => settings,
      });

      await executor.executeCreate({
        workspaceId: "ws_reuse",
        prompt: "Reuse fallback router",
        profile: "impl",
        notifyOnComplete: true,
        paseo,
      });
      await vi.advanceTimersByTimeAsync(5_500);
      await vi.waitFor(() => {
        expect(seq).toBe(2);
      });

      expect(registerSpy).toHaveBeenCalledTimes(2);
      expect(forgetSpy).toHaveBeenCalledTimes(1);
      expect(forgetSpy.mock.instances[0]).toBe(registerSpy.mock.instances[0]);
      expect(registerSpy.mock.instances[1]).toBe(registerSpy.mock.instances[0]);
    } finally {
      registerSpy.mockRestore();
      forgetSpy.mockRestore();
      failover.dispose();
    }
  });

  it("binds initial activeTurn id on executeCreate main path and failover path", async () => {
    vi.useFakeTimers();
    const bot = botStore.upsertBot(
      makeBotDefinition({
        id: "bot-turn-bind",
        name: "Turn Bind Bot",
        provider: "claude",
        model: "sonnet",
      }),
    );
    const settings = makeRoutingSettings();
    const failover = new RoutingFailoverManager({
      getProviderConcurrencyLimits: () => settings.providerConcurrencyLimits,
    });
    let seq = 0;
    const paseo = {
      ...makeProviderSnapshot([
        { provider: "claude", models: [{ id: "sonnet" }] },
        { provider: "codex", models: [{ id: "gpt-5" }] },
      ]),
      workspaces: {
        ref: (wsId: string) => ({
          refresh: async () => ({ id: wsId, projectName: "repo", workspaceDirectory: tmpDir }),
          current: () => ({ id: wsId, projectName: "repo", workspaceDirectory: tmpDir }),
          agents: {
            create: async () => {
              seq += 1;
              const id = `ag_turn_${seq}`;
              return {
                id,
                current: () =>
                  seq === 1
                    ? { id, activeTurn: { turnId: "turn_main_1" } }
                    : { id, activeTurn: { id: "turn_failover_2" } },
              };
            },
          },
        }),
      },
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { id, status: "running" } }),
          current: () => ({ id, status: "running" }),
          timeline: { refetch: async () => ({ entries: [] }) },
          archive: async () => ({}),
        }),
      },
    } as unknown as PaseoApi;

    try {
      const executor = new DispatchExecutor({
        hostId: "host-1",
        botStore,
        memoryStore,
        usageLedger,
        routingFailover: failover,
        getLiveBot: () => botStore.getBot(bot.id) ?? bot,
        getHostModelRoutingSettings: () => settings,
      });

      const res = await executor.executeCreate({
        workspaceId: "ws_turn_bind",
        prompt: "Bind active turn on create",
        profile: "impl",
        notifyOnComplete: true,
        paseo,
      });
      const mainDispatchId = String((res.structuredContent as Record<string, unknown>).dispatchId);
      expect(memoryStore.getBotDispatch(mainDispatchId)?.turnId).toBe("turn_main_1");

      await vi.advanceTimersByTimeAsync(5_500);
      await vi.waitFor(() => {
        expect(seq).toBe(2);
      });
      const failoverRows = memoryStore.listDispatchesByTargetAgentId("ag_turn_2");
      expect(failoverRows).toHaveLength(1);
      expect(failoverRows[0]?.turnId).toBe("turn_failover_2");
    } finally {
      failover.dispose();
    }
  });

  it("preserves Prompt Cache session stickiness on executeSend without invoking ModelRouter even if L3 scenario or saturation changes", async () => {
    const bot = botStore.upsertBot(
      makeBotDefinition({
        id: "bot_sticky_send",
        ownerMemberId: "alex",
      }),
    );
    const settings = cloneDefaultHostModelRoutingSettings();
    settings.scenarios = {
      "impl-fullstack": {
        id: "impl-fullstack",
        enabled: true,
        matchRecipes: [],
        matchTags: ["coding"],
        preferredModels: ["prov-b/new-preferred"],
        requiredCaps: ["coding"],
      },
    };
    const router = new ModelRouter({ getHostModelRoutingSettings: () => settings });
    const resolveSpy = vi.spyOn(router, "resolve");
    const sendSpy = vi.fn(async () => ({}));
    const setModelSpy = vi.fn(async () => ({}));
    const paseo = {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({
            agent: {
              id,
              workspaceId: "ws_sticky",
              cwd: "/tmp/sticky",
              provider: "prov-a/original",
              status: "idle",
            },
          }),
          current: () => ({
            id,
            workspaceId: "ws_sticky",
            cwd: "/tmp/sticky",
            provider: "prov-a/original",
            status: "idle",
          }),
          send: sendSpy,
          setModel: setModelSpy,
        }),
      },
    } as unknown as PaseoApi;

    const executor = new DispatchExecutor({
      hostId: "host-1",
      botStore,
      memoryStore,
      usageLedger,
      modelRouter: router,
      getLiveBot: () => botStore.getBot(bot.id) ?? bot,
      getHostModelRoutingSettings: () => settings,
    });

    const outcome = await executor.executeSend({
      agentId: "ag_sticky_1",
      prompt: "Follow-up task keeping KV cache warm",
      notifyOnComplete: true,
      paseo,
    });

    expect(outcome.isError).toBeUndefined();
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(setModelSpy).not.toHaveBeenCalled();
  });

  it("preserves recipeId and labels during first-byte timeout relay so L3 scenario and readonly remain enforced", async () => {
    vi.useFakeTimers();
    const bot = botStore.upsertBot(
      makeBotDefinition({
        id: "bot_relay_l3",
        ownerMemberId: "alex",
      }),
    );
    const settings = cloneDefaultHostModelRoutingSettings();
    settings.catalog = {
      "prov-a/m1": {
        enabled: true,
        family: "alpha",
        tiers: ["standard"],
        caps: { tools: true, vision: true },
        excludePresets: [],
      },
      "prov-b/m2": {
        enabled: true,
        family: "beta",
        tiers: ["standard"],
        caps: { tools: true, vision: true },
        excludePresets: [],
      },
      "prov-auto/m3": {
        enabled: true,
        family: "gamma",
        tiers: ["standard"],
        caps: { tools: true, vision: true },
        excludePresets: [],
      },
    };
    settings.tierModels.standard = ["prov-a/m1", "prov-auto/m3", "prov-b/m2"];
    settings.presets.impl = {
      ...settings.presets.impl!,
      firstByteTimeoutSec: 5,
      readonly: false,
    };
    settings.scenarios = {
      "ui-visual-qa": {
        id: "ui-visual-qa",
        enabled: true,
        matchRecipes: ["cto-ui-visual-qa"],
        matchTags: ["visual"],
        preferredModels: ["prov-a/m1", "prov-auto/m3", "prov-b/m2"],
        requiredCaps: ["vision"],
        readonly: true,
      },
    };

    const failover = new RoutingFailoverManager({ getCatalog: () => settings.catalog });
    const created: Array<{
      provider: string;
      labels?: Record<string, string>;
      readonly?: boolean;
    }> = [];
    let seq = 0;
    const paseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            {
              id: "prov-a",
              provider: "prov-a",
              enabled: true,
              status: "ready",
              models: [{ id: "m1" }],
              modes: [
                { id: "read-only", isReadonly: true, isUnattended: true },
                { id: "full-access", isUnattended: true },
              ],
            },
            {
              id: "prov-auto",
              provider: "prov-auto",
              enabled: true,
              status: "ready",
              models: [{ id: "m3" }],
              modes: [{ id: "auto" }, { id: "full-access" }],
            },
            {
              id: "prov-b",
              provider: "prov-b",
              enabled: true,
              status: "ready",
              models: [{ id: "m2" }],
              modes: [
                { id: "read-only", isReadonly: true, isUnattended: true },
                { id: "full-access", isUnattended: true },
              ],
            },
          ],
        }),
      },
      workspaces: {
        ref: () => ({
          id: "ws_relay_l3",
          refresh: async () => ({
            id: "ws_relay_l3",
            projectDisplayName: "Proj",
            workspaceDirectory: "/tmp/relay-l3",
          }),
          agents: {
            create: async (req: {
              config: { provider: string };
              labels?: Record<string, string>;
              metadata?: Record<string, string>;
            }) => {
              seq += 1;
              const rawMeta = req.metadata?.[TEAM_COLLAB_ROUTING_META_KEY];
              const parsedMeta = rawMeta ? (JSON.parse(rawMeta) as { readonly?: boolean }) : {};
              created.push({
                provider: req.config.provider,
                labels: req.labels,
                readonly: parsedMeta.readonly,
              });
              return { id: `ag_relay_l3_${seq}`, turnId: `turn_${seq}` };
            },
          },
        }),
      },
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({ agent: { id, status: "running" } }),
          current: () => ({ id, status: "running" }),
          timeline: { refetch: async () => ({ entries: [] }) },
          archive: async () => ({}),
        }),
      },
    } as unknown as PaseoApi;

    try {
      const executor = new DispatchExecutor({
        hostId: "host-1",
        botStore,
        memoryStore,
        usageLedger,
        routingFailover: failover,
        getLiveBot: () => botStore.getBot(bot.id) ?? bot,
        getHostModelRoutingSettings: () => settings,
      });

      await executor.executeCreate({
        workspaceId: "ws_relay_l3",
        prompt: "Visual QA via recipe only",
        recipeId: "cto-ui-visual-qa@v2",
        labels: { tags: "visual" },
        notifyOnComplete: true,
        paseo,
      });

      expect(created[0]?.provider).toBe("prov-a/m1");
      expect(created[0]?.readonly).toBe(true);

      await vi.advanceTimersByTimeAsync(5_500);
      await vi.waitFor(() => {
        expect(created).toHaveLength(2);
      });

      // Relay hop MUST preserve recipe/labels -> L3 scenario -> readonly=true, skipping prompt_only prov-auto/m3
      expect(created[1]?.provider).toBe("prov-b/m2");
      expect(created[1]?.readonly).toBe(true);
      expect(created[1]?.labels?.[TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY]).toBe("true");
    } finally {
      failover.dispose();
    }
  });
});
