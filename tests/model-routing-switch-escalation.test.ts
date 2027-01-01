// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotDelegationCoordinator } from "../server/bot-delegation.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import type { BotNotifier } from "../server/bot-notifier.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotScheduler } from "../server/bot-scheduler.js";
import { BotStore } from "../server/bot-store.js";
import { createBotBuiltinTools } from "../server/bot-tools.js";
import { DISPATCH_LEAF_STRIPPED_TOOLS } from "../server/dispatch-guards.js";
import { applySameProviderModelSwitch, ModelRouter } from "../server/model-router.js";
import {
  buildEscalationHandoffPrompt,
  isLoopLiveIssueKey,
  RoutingEscalationService,
} from "../server/routing-escalation.js";
import { MUTATING_BOT_OR_MCP_TOOLS, RoutingFailoverManager } from "../server/routing-failover.js";
import { SecretStore } from "../server/secret-store.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  cloneDefaultHostModelRoutingSettings,
  formatRoutingEscalationHeadline,
  formatRoutingSwitchHeadline,
  parseAgentRoutingMetadata,
  TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY,
  TEAM_COLLAB_ATTACHED_BOTS_META_KEY,
  TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY,
  TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY,
  TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY,
  TEAM_COLLAB_OWNER_META_KEY,
  TEAM_COLLAB_ROUTING_META_KEY,
  TEAM_COLLAB_TASK_ID_META_KEY,
  type AgentRoutingMetadata,
  type BotDefinition,
  type HostModelRoutingSettings,
  type LiveIssue,
} from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

function makeSnapshot(
  entries: Array<{
    provider: string;
    modes?: Array<{ id: string; isUnattended?: boolean }>;
    models?: Array<{
      id: string;
      thinkingOptions?: Array<{ id: string; isDefault?: boolean }>;
      defaultThinkingOptionId?: string;
    }>;
  }>,
) {
  return {
    providers: {
      snapshot: async () => ({
        entries: entries.map((e) => ({
          provider: e.provider,
          enabled: true,
          status: "ready",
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

function makeRoutingSettings(
  overrides?: Partial<HostModelRoutingSettings>,
): HostModelRoutingSettings {
  const base = cloneDefaultHostModelRoutingSettings();
  return {
    ...base,
    catalog: {
      "claude/haiku": {
        enabled: true,
        family: "anthropic",
        tier: "fast",
        caps: { tools: true },
        excludePresets: [],
      },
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
      "claude/opus-max": {
        enabled: true,
        family: "anthropic",
        tier: "max",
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
      "codex/gpt-5-pro": {
        enabled: true,
        family: "openai",
        tier: "max",
        caps: { tools: true },
        excludePresets: [],
      },
    },
    presets: {
      ...base.presets,
      scout: {
        ...base.presets.scout!,
        tier: "fast",
        primary: "claude/haiku",
      },
      impl: {
        ...base.presets.impl!,
        tier: "standard",
        primary: "claude/sonnet",
      },
      plan: {
        ...base.presets.plan!,
        tier: "plan",
        primary: "claude/opus",
        thinkingOptionId: "high",
        stepDownOnPlanApprove: "impl",
      },
      architect: {
        ...base.presets.architect!,
        tier: "plan",
        primary: "claude/opus",
        thinkingOptionId: "high",
        stepDownOnPlanApprove: "impl",
      },
      peak: {
        ...base.presets.peak!,
        tier: "max",
        primary: "claude/opus-max",
      },
    },
    ...overrides,
  };
}

function makeRoutingMeta(overrides: Partial<AgentRoutingMetadata> = {}): AgentRoutingMetadata {
  return {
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
    decidedAt: "2026-12-23T04:00:00.000Z",
    ...overrides,
  };
}

function createHarness(
  tmpDir: string,
  options?: {
    hostSettings?: HostModelRoutingSettings;
    budgetAdvisor?: ConstructorParameters<typeof ModelRouter>[0] extends infer T
      ? T extends { budgetAdvisor?: infer B }
        ? B
        : never
      : never;
    botOverrides?: Partial<BotDefinition>;
    sendInAppNotification?: ReturnType<typeof vi.fn>;
    dailySpendUsd?: number;
  },
) {
  const hostSettings = options?.hostSettings ?? makeRoutingSettings();
  const botStore = new BotStore({ dataDir: tmpDir });
  const memoryStore = new BotMemoryStore(botStore);
  const secretStore = new SecretStore({ dataDir: tmpDir });
  const usageLedger = new UsageLedger({ dataDir: tmpDir });
  const sendInAppNotification = options?.sendInAppNotification ?? vi.fn(async () => true);
  const botNotifier = {
    sendInAppNotification,
  } as unknown as BotNotifier;
  const routingFailover = new RoutingFailoverManager();
  const modelRouter = new ModelRouter({
    getHostModelRoutingSettings: () => hostSettings,
    circuitBreaker: routingFailover.getCircuitBreaker(),
    ...(options?.budgetAdvisor ? { budgetAdvisor: options.budgetAdvisor } : {}),
  });

  const bot = makeBotDefinition({
    id: "dev-bot",
    name: "Dev Bot",
    provider: "claude",
    model: "sonnet",
    ownerMemberId: "alex",
    enabledBuiltinToolGroups: ["ops", "orchestration"],
    ...options?.botOverrides,
  });
  botStore.upsertBot(bot);

  const botScheduler = new BotScheduler({
    botStore,
    memoryStore,
    botRuntime: {} as BotRuntime,
    usageLedger,
    botNotifier,
    getHostId: () => "host-1",
  });

  if (options?.dailySpendUsd !== undefined && options.dailySpendUsd > 0) {
    vi.spyOn(usageLedger, "getDailyBotSpendUsd").mockReturnValue(options.dailySpendUsd);
  }

  const routingEscalation = new RoutingEscalationService({
    botStore,
    memoryStore,
    modelRouter,
    usageLedger,
    botNotifier,
    getScheduler: () => botScheduler,
    getHostModelRoutingSettings: () => hostSettings,
    getHostId: () => "host-1",
  });

  const botRuntime = new BotRuntime({
    botStore,
    memoryStore,
    secretStore,
    modelRouter,
    routingFailover,
    routingEscalation,
    getHostModelRoutingSettings: () => hostSettings,
    getHostId: () => "host-1",
    getRosterMembers: () => [],
    usageLedger,
    botNotifier,
    getScheduler: () => botScheduler,
  });

  return {
    botStore,
    memoryStore,
    secretStore,
    usageLedger,
    botNotifier,
    sendInAppNotification,
    botScheduler,
    modelRouter,
    routingFailover,
    routingEscalation,
    botRuntime,
    bot,
    hostSettings,
  };
}

describe("model routing switching, plan step-down, and auto-escalation (PR-3)", () => {
  let tmpDir: string;
  const openCleanups: Array<() => void> = [];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-routing-pr3-"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    while (openCleanups.length > 0) {
      openCleanups.pop()?.();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("1. switches same-provider in-place (setModel+setThinkingOption, setOptions fallback, error/missing API honesty) and cross-provider via rollover/relay without mutating BotDefinition", async () => {
    const h = createHarness(tmpDir);
    openCleanups.push(() => {
      h.routingEscalation.dispose();
      h.routingFailover.dispose();
      h.memoryStore.close();
      h.usageLedger.close();
    });

    const originalBotJson = JSON.stringify(h.botStore.getBot(h.bot.id));

    // Shared headline formatters + metadata schema roundtrip
    expect(formatRoutingSwitchHeadline("claude/opus", "claude/sonnet", "plan_done")).toBe(
      "[Routing] 切换 claude/opus -> claude/sonnet（plan_done）",
    );
    expect(
      formatRoutingEscalationHeadline("advisor", "claude/sonnet", "claude/opus", "loop:repeat", 1),
    ).toBe("[Routing] 自动升档(advisor#1) claude/sonnet -> claude/opus（loop:repeat）");
    expect(
      parseAgentRoutingMetadata(
        makeRoutingMeta({
          escalationMode: "advisor",
          escalationSource: "loop:repeat",
          switchedFromProvider: "claude/haiku",
        }),
      ),
    ).toMatchObject({
      escalationMode: "advisor",
      escalationSource: "loop:repeat",
      switchedFromProvider: "claude/haiku",
    });

    // 1a. applySameProviderModelSwitch: setModel + setThinkingOption path
    const calls: string[] = [];
    const setMetadata = vi.fn(async () => {});
    const okRes = await applySameProviderModelSwitch(
      {
        setModel: async (m) => {
          calls.push(`setModel:${m}`);
        },
        setThinkingOption: async (t) => {
          calls.push(`setThinking:${String(t)}`);
          return null;
        },
        setMode: async (mode) => {
          calls.push(`setMode:${mode}`);
          return null;
        },
        setMetadata,
      },
      {
        agentId: "ag_inplace_1",
        modelId: "sonnet",
        thinkingOptionId: null,
        modeId: "auto",
        nextDecision: makeRoutingMeta({ actualProvider: "claude/sonnet" }),
        modelRouter: h.modelRouter,
      },
    );
    expect(okRes).toEqual({ ok: true, via: "setModel", metadataSynced: true });
    expect(calls).toEqual(["setModel:sonnet", "setThinking:null", "setMode:auto"]);
    expect(setMetadata).toHaveBeenCalledTimes(1);
    expect(h.modelRouter.getActiveRouting("ag_inplace_1")?.actualProvider).toBe("claude/sonnet");

    // 1b. setOptions fallback path when setModel is absent
    const setOptions = vi.fn(async () => null);
    const optRes = await applySameProviderModelSwitch(
      { setOptions },
      {
        agentId: "ag_inplace_2",
        modelId: "haiku",
        thinkingOptionId: "low",
        nextDecision: makeRoutingMeta({ actualProvider: "claude/haiku" }),
        modelRouter: h.modelRouter,
      },
    );
    expect(optRes).toEqual({ ok: true, via: "setOptions", metadataSynced: false });
    expect(setOptions).toHaveBeenCalledWith({ model: "haiku", thinkingOptionId: "low" });

    // 1c. Missing APIs and notice.type === "error" MUST NOT fake ok: true
    const missingRes = await applySameProviderModelSwitch(
      {},
      {
        agentId: "ag_missing",
        modelId: "sonnet",
        nextDecision: makeRoutingMeta(),
      },
    );
    expect(missingRes.ok).toBe(false);

    const errNoticeRes = await applySameProviderModelSwitch(
      {
        setModel: async () => {},
        setThinkingOption: async () => ({ type: "error", message: "Unsupported thinking level" }),
      },
      {
        agentId: "ag_err_notice",
        modelId: "sonnet",
        thinkingOptionId: "extreme",
        nextDecision: makeRoutingMeta(),
      },
    );
    expect(errNoticeRes).toEqual({ ok: false, error: "Unsupported thinking level" });
    expect(h.modelRouter.getActiveRouting("ag_err_notice")).toBeNull();

    // 1d. bot_switch_model_tier: same-provider switch on managed thread
    h.memoryStore.upsertThread({
      threadId: "thr_switch",
      botId: h.bot.id,
      agentId: "ag_thr_switch",
      title: "Switch Thread",
      isPrimary: true,
      createdByMemberId: "alex",
      createdAt: "2026-12-23T04:00:00.000Z",
      lastActivityAt: "2026-12-23T04:00:00.000Z",
    });
    const threadTask = h.memoryStore.createTask({
      title: "Switch Task",
      ownerBotId: h.bot.id,
      sourceThreadId: "thr_switch",
      status: "in_progress",
    });

    const threadSetModel = vi.fn(async () => {});
    const threadSetThinking = vi.fn(async () => null);
    const threadSetMeta = vi.fn(async () => {});
    const archivedIds: string[] = [];
    const createdAgents: Array<{ id: string; req: Record<string, unknown> }> = [];
    let nextCreatedSeq = 1;

    const mockPaseo = {
      ...makeSnapshot([
        {
          provider: "claude",
          models: [
            { id: "haiku" },
            { id: "sonnet" },
            {
              id: "opus",
              thinkingOptions: [{ id: "high", isDefault: true }],
              defaultThinkingOptionId: "high",
            },
            { id: "opus-max" },
          ],
        },
        { provider: "codex", models: [{ id: "gpt-5" }, { id: "gpt-5-pro" }] },
      ]),
      agents: {
        create: async (req: Record<string, unknown>) => {
          const id = `ag_new_${nextCreatedSeq++}`;
          createdAgents.push({ id, req });
          return { id };
        },
        ref: (agentId: string) => ({
          refresh: async () => {
            if (agentId === "ag_thr_switch") {
              return {
                agent: {
                  id: agentId,
                  provider: "claude",
                  model: "opus",
                  metadata: {
                    [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(
                      makeRoutingMeta({
                        presetId: "plan",
                        tier: "plan",
                        actualProvider: "claude/opus",
                        thinkingOptionId: "high",
                      }),
                    ),
                  },
                },
              };
            }
            if (agentId === "ag_child_cross") {
              return {
                agent: {
                  id: agentId,
                  workspaceId: "ws_1",
                  cwd: tmpDir,
                  provider: "claude",
                  model: "sonnet",
                  metadata: {
                    [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: h.bot.id,
                    [TEAM_COLLAB_TASK_ID_META_KEY]: threadTask.taskId,
                    [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(
                      makeRoutingMeta({
                        actualProvider: "claude/sonnet",
                        relayDepth: 1,
                        failoverHops: 2,
                      }),
                    ),
                  },
                },
              };
            }
            return { agent: { id: agentId, provider: "claude", model: "sonnet", metadata: {} } };
          },
          current: () =>
            agentId === "ag_thr_switch"
              ? { id: agentId, provider: "claude", model: "opus", metadata: {} }
              : null,
          setModel: threadSetModel,
          setThinkingOption: threadSetThinking,
          setMetadata: threadSetMeta,
          send: async () => {},
          archive: async () => {
            archivedIds.push(agentId);
          },
        }),
      },
      workspaces: {
        ref: () => ({
          refresh: async () => ({ id: "ws_1", projectName: "demo", workspaceDirectory: tmpDir }),
          current: () => ({ id: "ws_1", projectName: "demo", workspaceDirectory: tmpDir }),
          agents: {
            create: async (req: Record<string, unknown>) => {
              const id = `ag_ws_new_${nextCreatedSeq++}`;
              createdAgents.push({ id, req });
              return { id };
            },
          },
        }),
      },
    };

    const tools = createBotBuiltinTools({
      bot: h.bot,
      hostId: "host-1",
      botStore: h.botStore,
      memoryStore: h.memoryStore,
      usageLedger: h.usageLedger,
      modelRouter: h.modelRouter,
      routingFailover: h.routingFailover,
      routingEscalation: h.routingEscalation,
      switchAgentModelTier: (swInput, p) =>
        h.botRuntime.switchAgentModelTier({ ...swInput, botId: h.bot.id, paseo: p }),
      getHostModelRoutingSettings: () => h.hostSettings,
    });
    const switchTool = tools.find((t) => t.name === "bot_switch_model_tier")!;
    const toolCtx = {
      agent: { id: "ag_thr_switch", metadata: {} },
      paseo: mockPaseo,
      signal: new AbortController().signal,
    } as unknown as AgentToolContext;

    const inPlaceToolRes = await switchTool.execute(
      {
        targetAgentId: "ag_thr_switch",
        profile: "impl",
        reason: "done_planning",
        taskId: threadTask.taskId,
        confirmed: true,
      },
      toolCtx,
    );
    expect(inPlaceToolRes.isError).toBeUndefined();
    expect(threadSetModel).toHaveBeenCalledWith("sonnet");
    expect(threadSetThinking).toHaveBeenCalledWith(null);
    expect(h.memoryStore.countTaskRoutingEvents(threadTask.taskId, "switched")).toBe(1);
    expect(
      h.usageLedger
        .queryAuditEvents({ limit: 20 })
        .events.some((e) => e.action === "bot.routing.switched"),
    ).toBe(true);

    // 1e. Cross-provider switch on managed bot thread reuses rolloverThreadForProviderRelay
    const crossThreadRes = await switchTool.execute(
      {
        targetAgentId: "ag_thr_switch",
        provider: "codex/gpt-5",
        reason: "switch_to_codex",
        taskId: threadTask.taskId,
        confirmed: true,
      },
      toolCtx,
    );
    expect(crossThreadRes.isError).toBeUndefined();
    expect((crossThreadRes.structuredContent as { mode: string }).mode).toBe("rollover");
    expect(archivedIds).toContain("ag_thr_switch");
    expect(createdAgents[0]?.req.config).toMatchObject({ provider: "codex/gpt-5" });

    // 1f. Cross-provider switch on dispatched child reuses relayDispatchedChildAgent (bypassing relayDepth>=1 limit)
    h.memoryStore.createBotDispatch({
      sourceBotId: h.bot.id,
      sourceThreadId: "thr_switch",
      targetAgentId: "ag_child_cross",
      workspaceId: "ws_1",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "run task",
      taskId: threadTask.taskId,
    });
    const crossChildRes = await switchTool.execute(
      {
        targetAgentId: "ag_child_cross",
        provider: "codex/gpt-5",
        reason: "explicit_cross_switch",
        taskId: threadTask.taskId,
        confirmed: true,
      },
      toolCtx,
    );
    expect(crossChildRes.isError).toBeUndefined();
    expect((crossChildRes.structuredContent as { mode: string }).mode).toBe("relay");
    expect(archivedIds).toContain("ag_child_cross");
    expect(h.memoryStore.countTaskRoutingEvents(threadTask.taskId, "switched")).toBe(3);

    // BotDefinition routing/model defaults MUST remain untouched (primaryAgentId may follow primary thread rollover)
    const afterBot = h.botStore.getBot(h.bot.id)!;
    const beforeBot = JSON.parse(originalBotJson) as BotDefinition;
    expect(afterBot.provider).toBe(beforeBot.provider);
    expect(afterBot.model).toBe(beforeBot.model);
    expect(afterBot.thinkingOptionId).toBe(beforeBot.thinkingOptionId);
    expect(afterBot.routingPolicy).toEqual(beforeBot.routingPolicy);
    expect(afterBot.guardrails).toEqual(beforeBot.guardrails);
    expect(afterBot.primaryAgentId).toBe("ag_new_1");
  });

  it("2. Plan Gate APPROVE triggers stepDownOnPlanApprove strictly from structured metadata, skips unmanaged cross-provider safely, and never fails allow", async () => {
    const h = createHarness(tmpDir);
    openCleanups.push(() => {
      h.routingEscalation.dispose();
      h.routingFailover.dispose();
      h.memoryStore.close();
      h.usageLedger.close();
    });

    const approverBot = makeBotDefinition({
      id: "approver-bot",
      name: "Approver",
      ownerMemberId: "alex",
      provider: "claude",
      model: "sonnet",
      planGateEnabled: true,
    });
    h.botStore.upsertBot(approverBot);

    const delegation = new BotDelegationCoordinator({
      botStore: h.botStore,
      memoryStore: h.memoryStore,
      botRuntime: h.botRuntime,
      getScheduler: () => h.botScheduler,
      usageLedger: h.usageLedger,
      botNotifier: h.botNotifier,
      modelRouter: h.modelRouter,
      getHostModelRoutingSettings: () => h.hostSettings,
      getHostId: () => "host-1",
      getRosterMembers: () => [
        { id: "alex", name: "Alex", email: "alex@example.com", teams: [], enabled: true },
      ],
    });

    const runApproveCase = async (params: {
      agentId: string;
      requestId: string;
      routingMeta?: AgentRoutingMetadata;
      dispatched?: boolean;
      targetProvider?: string;
      planTitle?: string;
      failSetModel?: boolean;
    }) => {
      const task = h.memoryStore.createTask({
        title: "Plan Gate Task",
        ownerBotId: h.bot.id,
        status: "in_progress",
      });
      const allowCalls: unknown[] = [];
      const setModel = vi.fn(async () => {
        if (params.failSetModel) {
          throw new Error("boom setModel");
        }
      });
      const setThinkingOption = vi.fn(async () => null);
      const archive = vi.fn(async () => {});

      const meta: Record<string, unknown> = {
        [TEAM_COLLAB_OWNER_META_KEY]: {
          id: "alex",
          name: "Alex",
          email: "alex@example.com",
          kind: "member",
          assignedAt: "2026-12-23T04:00:00.000Z",
        },
        [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: [approverBot.id],
        [TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]: { [approverBot.id]: "approver" },
        [TEAM_COLLAB_TASK_ID_META_KEY]: task.taskId,
        ...(params.dispatched ? { [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: h.bot.id } : {}),
        ...(params.routingMeta
          ? { [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(params.routingMeta) }
          : {}),
      };

      h.memoryStore.upsertThread({
        threadId: `thr_del_${params.requestId}`,
        botId: approverBot.id,
        agentId: `ag_approver_${params.requestId}`,
        title: "Plan Review",
        isPrimary: false,
        kind: "delegation",
        createdByMemberId: "alex",
        createdAt: "2026-12-23T04:00:00.000Z",
        lastActivityAt: "2026-12-23T04:00:00.000Z",
      });
      vi.spyOn(h.botRuntime, "ensureDelegationThread").mockResolvedValueOnce(
        h.memoryStore.getThread(`thr_del_${params.requestId}`)!,
      );
      vi.spyOn(h.botRuntime, "dispatchDelegatedTurn").mockImplementationOnce(async () => {
        setTimeout(() => {
          void delegation.handleBotTurnAfter({
            botAgentId: `ag_approver_${params.requestId}`,
            outcomeKind: "completed",
            stopKind: "completed",
            asksUser: false,
            resultText: "Looks good.\nVERDICT: APPROVE",
            paseo: mockPaseo as never,
          });
        }, 5);
      });

      const mockPaseo = {
        ...makeSnapshot([
          {
            provider: "claude",
            models: [
              { id: "sonnet" },
              { id: "opus", thinkingOptions: [{ id: "high", isDefault: true }] },
            ],
          },
          { provider: "codex", models: [{ id: "gpt-5" }] },
        ]),
        agents: {
          ref: (id: string) => ({
            refresh: async () => ({
              agent:
                id === params.agentId
                  ? {
                      id,
                      workspaceId: "ws_plan",
                      cwd: tmpDir,
                      provider: params.targetProvider ?? "claude",
                      model: "opus",
                      metadata: meta,
                    }
                  : { id, metadata: {} },
            }),
            current: () =>
              id === params.agentId
                ? {
                    id,
                    workspaceId: "ws_plan",
                    cwd: tmpDir,
                    provider: params.targetProvider ?? "claude",
                    model: "opus",
                    metadata: meta,
                  }
                : null,
            respondToPermission: async (req: unknown) => {
              allowCalls.push(req);
            },
            setModel,
            setThinkingOption,
            setMetadata: async () => {},
            archive,
          }),
        },
        workspaces: {
          ref: () => ({
            refresh: async () => ({
              id: "ws_plan",
              projectName: "demo",
              workspaceDirectory: tmpDir,
            }),
            current: () => ({ id: "ws_plan", projectName: "demo", workspaceDirectory: tmpDir }),
          }),
        },
      };

      const handled = await delegation.handleCallerPermissionBefore({
        agent: {
          id: params.agentId,
          workspaceId: "ws_plan",
          cwd: tmpDir,
          title: params.planTitle ?? "Implement feature",
          metadata: meta,
        },
        request: {
          id: params.requestId,
          kind: "plan",
          name: "ExitPlanMode",
          title: params.planTitle ?? "Plan phase ready",
        },
        paseo: mockPaseo as never,
        blockedByGuard: false,
      });
      return { handled, task, allowCalls, setModel, setThinkingOption, archive };
    };

    // 2a. plan preset steps down to impl
    const resPlan = await runApproveCase({
      agentId: "ag_plan_1",
      requestId: "req_plan_1",
      routingMeta: makeRoutingMeta({
        presetId: "plan",
        tier: "plan",
        actualProvider: "claude/opus",
        thinkingOptionId: "high",
      }),
      dispatched: true,
    });
    expect(resPlan.handled).toBe(true);
    expect(resPlan.allowCalls).toHaveLength(1);
    expect(resPlan.setModel).toHaveBeenCalledWith("sonnet");
    expect(resPlan.setThinkingOption).toHaveBeenCalledWith(null);
    expect(h.memoryStore.countTaskRoutingEvents(resPlan.task.taskId, "stepped_down")).toBe(1);
    expect(
      h.usageLedger
        .queryAuditEvents({ limit: 50 })
        .events.some((e) => e.action === "bot.routing.step_down"),
    ).toBe(true);

    // 2b. No routing metadata with keyword-rich plan title MUST NOT trigger step-down
    const resKeyword = await runApproveCase({
      agentId: "ag_keyword_1",
      requestId: "req_keyword_1",
      planTitle: "plan architect design phase finished",
    });
    expect(resKeyword.handled).toBe(true);
    expect(resKeyword.allowCalls).toHaveLength(1);
    expect(resKeyword.setModel).not.toHaveBeenCalled();

    // 2c. Preset without stepDownOnPlanApprove MUST NOT trigger step-down
    const resImpl = await runApproveCase({
      agentId: "ag_impl_1",
      requestId: "req_impl_1",
      routingMeta: makeRoutingMeta({ presetId: "impl", actualProvider: "claude/sonnet" }),
      dispatched: true,
    });
    expect(resImpl.setModel).not.toHaveBeenCalled();

    // 2d. Unmanaged interactive human session crossing providers skips safely and NEVER archives
    const resUnmanaged = await runApproveCase({
      agentId: "ag_human_codex",
      requestId: "req_human_codex",
      targetProvider: "codex/gpt-5",
      routingMeta: makeRoutingMeta({
        presetId: "architect",
        tier: "plan",
        actualProvider: "codex/gpt-5",
      }),
      dispatched: false,
    });
    expect(resUnmanaged.allowCalls).toHaveLength(1);
    expect(resUnmanaged.archive).not.toHaveBeenCalled();
    expect(
      h.usageLedger
        .queryAuditEvents({ limit: 50 })
        .events.some((e) => e.action === "bot.routing.step_down_skipped"),
    ).toBe(true);

    // 2e. Step-down error logs bot.routing.step_down_failed without breaking allow
    const resErr = await runApproveCase({
      agentId: "ag_plan_err",
      requestId: "req_plan_err",
      routingMeta: makeRoutingMeta({
        presetId: "plan",
        tier: "plan",
        actualProvider: "claude/opus",
      }),
      dispatched: true,
      failSetModel: true,
    });
    expect(resErr.allowCalls).toHaveLength(1);
    expect(
      h.usageLedger
        .queryAuditEvents({ limit: 50 })
        .events.some((e) => e.action === "bot.routing.step_down_failed"),
    ).toBe(true);

    delegation.dispose();
  });

  it("3 & 4. triggers read-only advisor for loop:* (deduped, non-recursive, redacted 4-section handoff) and ignores stuck:*", async () => {
    const h = createHarness(tmpDir);
    openCleanups.push(() => {
      h.routingEscalation.dispose();
      h.routingFailover.dispose();
      h.memoryStore.close();
      h.usageLedger.close();
    });

    expect(isLoopLiveIssueKey({ kind: "looping", key: "loop:contract:edit_file" })).toBe(true);
    expect(isLoopLiveIssueKey({ kind: "looping", key: "loop:repeat:rg:abc" })).toBe(true);
    expect(isLoopLiveIssueKey({ kind: "looping", key: "loop:pingpong:a+b" })).toBe(true);
    expect(isLoopLiveIssueKey({ kind: "stuck", key: "stuck:10m" })).toBe(false);
    expect(isLoopLiveIssueKey({ kind: "stuck", key: "stuck:45m" })).toBe(false);

    const task = h.memoryStore.createTask({
      title: "Fix flaky parser",
      summary: "Handle token sk-ant-api03-SECRETVALUE1234567890 properly",
      ownerBotId: h.bot.id,
      status: "in_progress",
      initialLinks: [
        { kind: "agent", targetId: "ag_loop_1", workspaceId: "ws_1", targetBotId: h.bot.id },
      ],
    });

    const created: Array<{ id: string; req: Record<string, unknown> }> = [];
    const archive = vi.fn(async () => {});
    const mockPaseo = {
      ...makeSnapshot([
        {
          provider: "claude",
          models: [{ id: "sonnet" }, { id: "opus" }, { id: "opus-max" }],
        },
      ]),
      agents: {
        ref: () => ({ archive }),
      },
      workspaces: {
        ref: () => ({
          agents: {
            create: async (req: Record<string, unknown>) => {
              const id = `ag_advisor_${created.length + 1}`;
              created.push({ id, req });
              return { id };
            },
          },
        }),
      },
    };

    const stuckIssues: LiveIssue[] = [
      {
        kind: "stuck",
        key: "stuck:10m",
        toolName: null,
        repeatCount: null,
        silentMs: 600_000,
        summary: "No progress for 10m",
        detectedAt: "2026-12-23T04:00:00.000Z",
      },
      {
        kind: "stuck",
        key: "stuck:45m",
        toolName: null,
        repeatCount: null,
        silentMs: 2_700_000,
        summary: "No progress for 45m",
        detectedAt: "2026-12-23T04:30:00.000Z",
      },
    ];
    for (const issue of stuckIssues) {
      await h.routingEscalation.handleLiveIssue({
        agent: { id: "ag_loop_1", workspaceId: "ws_1", provider: "claude/sonnet" },
        liveIssue: issue,
        paseo: mockPaseo as never,
      });
    }
    expect(created).toHaveLength(0);

    const loopIssue: LiveIssue = {
      kind: "looping",
      key: "loop:repeat:edit_file:deadbeef",
      toolName: "edit_file",
      repeatCount: 4,
      silentMs: null,
      summary: "Repeated edit_file with token sk-ant-api03-ANOTHERSECRET987654321",
      detectedAt: "2026-12-23T04:35:00.000Z",
    };

    await h.routingEscalation.handleLiveIssue({
      agent: { id: "ag_loop_1", workspaceId: "ws_1", provider: "claude/sonnet" },
      liveIssue: loopIssue,
      paseo: mockPaseo as never,
    });
    // Duplicate same key MUST be ignored
    await h.routingEscalation.handleLiveIssue({
      agent: { id: "ag_loop_1", workspaceId: "ws_1", provider: "claude/sonnet" },
      liveIssue: loopIssue,
      paseo: mockPaseo as never,
    });
    expect(created).toHaveLength(1);
    expect(archive).not.toHaveBeenCalled();

    const advisorReq = created[0]!.req;
    expect(advisorReq.background).toBe(false);
    expect(advisorReq.labels).toMatchObject({
      [TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY]: "true",
      [TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY]: "true",
    });
    const prompt = String(advisorReq.prompt);
    expect(prompt).toContain("## 1. 目标与验收标准");
    expect(prompt).toContain("## 2. 已核实硬事实");
    expect(prompt).toContain("## 3. 已试无效路线");
    expect(prompt).toContain("## 4. 当前卡点");
    expect(prompt).not.toContain("sk-ant-api03-SECRETVALUE1234567890");
    expect(prompt).not.toContain("sk-ant-api03-ANOTHERSECRET987654321");

    const advisorMeta = parseAgentRoutingMetadata(advisorReq.metadata);
    expect(advisorMeta).toMatchObject({
      readonly: true,
      leaf: true,
      triggerSource: "escalation",
      escalationMode: "advisor",
      escalationSource: "loop:repeat:edit_file:deadbeef",
    });

    // Advisor itself hitting a loop MUST NOT recurse
    await h.routingEscalation.handleLiveIssue({
      agent: {
        id: created[0]!.id,
        workspaceId: "ws_1",
        provider: "claude/opus",
        metadata: advisorReq.metadata,
      },
      liveIssue: { ...loopIssue, key: "loop:contract:read_file" },
      paseo: mockPaseo as never,
    });
    expect(created).toHaveLength(1);
    expect(h.memoryStore.countTaskRoutingEvents(task.taskId, "escalated")).toBe(1);
  });

  it("5. outer failure streak triggers takeover strictly AFTER archiving old session, resets on success, and ignores cancel/userInterrupted", async () => {
    const h = createHarness(tmpDir);
    openCleanups.push(() => {
      h.routingEscalation.dispose();
      h.routingFailover.dispose();
      h.memoryStore.close();
      h.usageLedger.close();
    });

    const task = h.memoryStore.createTask({
      title: "Outer failure task",
      ownerBotId: h.bot.id,
      status: "in_progress",
      initialLinks: [
        { kind: "agent", targetId: "ag_outer_1", workspaceId: "ws_1", targetBotId: h.bot.id },
      ],
    });
    const order: string[] = [];
    const created: Array<{ id: string; req: Record<string, unknown> }> = [];
    const mockPaseo = {
      ...makeSnapshot([{ provider: "claude", models: [{ id: "sonnet" }, { id: "opus" }] }]),
      agents: {
        ref: (agentId: string) => ({
          archive: async () => {
            order.push(`archive:${agentId}`);
          },
        }),
      },
      workspaces: {
        ref: () => ({
          agents: {
            create: async (req: Record<string, unknown>) => {
              const id = `ag_takeover_${created.length + 1}`;
              order.push(`create:${id}`);
              created.push({ id, req });
              return { id };
            },
          },
        }),
      },
    };

    // 1st failure does NOT trigger
    await h.routingEscalation.handleOuterTaskTurnOutcome({
      agentId: "ag_outer_1",
      workspaceId: "ws_1",
      outcomeKind: "failed",
      stopKind: "failed",
      errorMessage: "test failed #1",
      provider: "claude/sonnet",
      paseo: mockPaseo as never,
    });
    expect(created).toHaveLength(0);

    // Success resets streak
    await h.routingEscalation.handleOuterTaskTurnOutcome({
      agentId: "ag_outer_1",
      workspaceId: "ws_1",
      outcomeKind: "completed",
      stopKind: "completed",
      provider: "claude/sonnet",
      paseo: mockPaseo as never,
    });

    // Cancel and userInterrupted do NOT increment streak
    await h.routingEscalation.handleOuterTaskTurnOutcome({
      agentId: "ag_outer_1",
      workspaceId: "ws_1",
      outcomeKind: "canceled",
      stopKind: "canceled",
      provider: "claude/sonnet",
      paseo: mockPaseo as never,
    });
    await h.routingEscalation.handleOuterTaskTurnOutcome({
      agentId: "ag_outer_1",
      workspaceId: "ws_1",
      outcomeKind: "failed",
      stopKind: "failed",
      userInterrupted: true,
      provider: "claude/sonnet",
      paseo: mockPaseo as never,
    });

    // 1 failure after reset still does NOT trigger
    await h.routingEscalation.handleOuterTaskTurnOutcome({
      agentId: "ag_outer_1",
      workspaceId: "ws_1",
      outcomeKind: "failed",
      stopKind: "failed",
      errorMessage: "test failed #2",
      provider: "claude/sonnet",
      paseo: mockPaseo as never,
    });
    expect(created).toHaveLength(0);

    // 2nd consecutive failure triggers takeover: archive MUST precede create!
    await h.routingEscalation.handleOuterTaskTurnOutcome({
      agentId: "ag_outer_1",
      workspaceId: "ws_1",
      outcomeKind: "failed",
      stopKind: "failed",
      errorMessage: "test failed #3",
      provider: "claude/sonnet",
      paseo: mockPaseo as never,
    });
    expect(created).toHaveLength(1);
    expect(order).toEqual(["archive:ag_outer_1", "create:ag_takeover_1"]);
    expect(created[0]!.req.background).toBe(false);
    expect(created[0]!.req.labels).toMatchObject({
      [TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY]: "true",
    });
    expect(
      (created[0]!.req.labels as Record<string, string>)[TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY],
    ).toBeUndefined();
    expect(parseAgentRoutingMetadata(created[0]!.req.metadata)).toMatchObject({
      readonly: false,
      leaf: true,
      escalationMode: "takeover",
      triggerSource: "escalation",
    });
    expect(h.memoryStore.countTaskRoutingEvents(task.taskId, "escalated")).toBe(1);
  });

  it("6. supports explicit bot_escalate_task and blocks leaf callers for both new tools", async () => {
    expect(DISPATCH_LEAF_STRIPPED_TOOLS.has("bot_switch_model_tier")).toBe(true);
    expect(DISPATCH_LEAF_STRIPPED_TOOLS.has("bot_escalate_task")).toBe(true);
    expect(MUTATING_BOT_OR_MCP_TOOLS.has("bot_switch_model_tier")).toBe(true);
    expect(MUTATING_BOT_OR_MCP_TOOLS.has("bot_escalate_task")).toBe(true);

    const h = createHarness(tmpDir, {
      hostSettings: makeRoutingSettings({
        escalation: {
          maxAutoStepsPerTask: 2,
          failureStreakThreshold: 2,
          loopDefaultMode: "advisor",
          outerFailureDefaultMode: "takeover",
        },
      }),
    });
    openCleanups.push(() => {
      h.routingEscalation.dispose();
      h.routingFailover.dispose();
      h.memoryStore.close();
      h.usageLedger.close();
    });

    const task = h.memoryStore.createTask({
      title: "Explicit Escalate",
      ownerBotId: h.bot.id,
      status: "in_progress",
      initialLinks: [
        { kind: "agent", targetId: "ag_src_1", workspaceId: "ws_1", targetBotId: h.bot.id },
      ],
    });
    const tools = createBotBuiltinTools({
      bot: h.bot,
      hostId: "host-1",
      botStore: h.botStore,
      memoryStore: h.memoryStore,
      usageLedger: h.usageLedger,
      modelRouter: h.modelRouter,
      routingFailover: h.routingFailover,
      routingEscalation: h.routingEscalation,
      switchAgentModelTier: (swInput, p) =>
        h.botRuntime.switchAgentModelTier({ ...swInput, botId: h.bot.id, paseo: p }),
      getHostModelRoutingSettings: () => h.hostSettings,
    });
    const switchTool = tools.find((t) => t.name === "bot_switch_model_tier")!;
    const escalateTool = tools.find((t) => t.name === "bot_escalate_task")!;

    const mockPaseo = {
      ...makeSnapshot([{ provider: "claude", models: [{ id: "sonnet" }, { id: "opus" }] }]),
      agents: {
        ref: (id: string) => ({
          current: () => ({ id, workspaceId: "ws_1", provider: "claude/sonnet", metadata: {} }),
          archive: async () => {},
        }),
      },
      workspaces: {
        ref: () => ({
          agents: {
            create: async () => ({ id: `ag_esc_${Math.random().toString(36).slice(2, 8)}` }),
          },
        }),
      },
    };

    // Leaf caller MUST be blocked for both tools
    const leafCtx = {
      agent: {
        id: "ag_leaf_caller",
        labels: { [TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY]: "true" },
        metadata: {},
      },
      paseo: mockPaseo,
      signal: new AbortController().signal,
    } as unknown as AgentToolContext;

    const leafSwitchRes = await switchTool.execute({ profile: "impl", confirmed: true }, leafCtx);
    expect(leafSwitchRes.isError).toBe(true);
    const leafEscRes = await escalateTool.execute(
      { taskId: task.taskId, mode: "advisor", currentBlocker: "stuck", confirmed: true },
      leafCtx,
    );
    expect(leafEscRes.isError).toBe(true);
    expect(
      h.usageLedger
        .queryAuditEvents({ limit: 20 })
        .events.filter((e) => e.action === "bot.dispatch.leaf_blocked").length,
    ).toBe(2);

    // Non-leaf caller can invoke advisor & takeover
    const normalCtx = {
      agent: { id: "ag_caller_ok", metadata: {} },
      paseo: mockPaseo,
      signal: new AbortController().signal,
    } as unknown as AgentToolContext;
    const advRes = await escalateTool.execute(
      {
        taskId: task.taskId,
        mode: "advisor",
        targetAgentId: "ag_src_1",
        currentBlocker: "need diagnosis",
        confirmed: true,
      },
      normalCtx,
    );
    expect(advRes.isError).toBeUndefined();
    const toRes = await escalateTool.execute(
      {
        taskId: task.taskId,
        mode: "takeover",
        targetAgentId: "ag_src_1",
        currentBlocker: "need takeover",
        confirmed: true,
      },
      normalCtx,
    );
    expect(toRes.isError).toBeUndefined();
    expect(h.memoryStore.countTaskRoutingEvents(task.taskId, "escalated")).toBe(2);
  });

  it("7. blocks task and notifies owner when exceeding maxAutoStepsPerTask or when escalated session fails", async () => {
    const h = createHarness(tmpDir);
    openCleanups.push(() => {
      h.routingEscalation.dispose();
      h.routingFailover.dispose();
      h.memoryStore.close();
      h.usageLedger.close();
    });

    const task = h.memoryStore.createTask({
      title: "Capped Task",
      ownerBotId: h.bot.id,
      status: "in_progress",
    });
    const mockPaseo = {
      ...makeSnapshot([{ provider: "claude", models: [{ id: "sonnet" }, { id: "opus" }] }]),
      agents: { ref: () => ({ archive: async () => {} }) },
      workspaces: {
        ref: () => ({
          agents: { create: async () => ({ id: "ag_esc_cap_1" }) },
        }),
      },
    };

    const first = await h.routingEscalation.escalateTask({
      taskId: task.taskId,
      mode: "advisor",
      trigger: "loop:repeat:rg:1",
      sourceAgentId: "ag_orig",
      workspaceId: "ws_1",
      currentBlocker: "looping",
      paseo: mockPaseo as never,
    });
    expect(first.escalated).toBe(true);

    // 2nd escalation blocked
    const second = await h.routingEscalation.escalateTask({
      taskId: task.taskId,
      mode: "takeover",
      trigger: "outer_failure:2",
      sourceAgentId: "ag_orig",
      workspaceId: "ws_1",
      currentBlocker: "still failing",
      paseo: mockPaseo as never,
    });
    expect(second).toMatchObject({
      escalated: false,
      blocked: true,
      reason: "max_escalation_steps_reached",
    });
    expect(h.memoryStore.getTask(task.taskId)?.status).toBe("blocked");
    expect(h.memoryStore.countTaskRoutingEvents(task.taskId, "escalation_blocked")).toBe(1);
    expect(h.sendInAppNotification).toHaveBeenCalledWith(
      expect.objectContaining({ targetMemberIds: ["alex"], severity: "urgent" }),
    );
    expect(
      h.usageLedger
        .queryAuditEvents({ limit: 20 })
        .events.some((e) => e.action === "bot.routing.escalation_blocked"),
    ).toBe(true);

    // Escalated session itself failing at cap also blocks task
    const task2 = h.memoryStore.createTask({
      title: "Escalated failure",
      ownerBotId: h.bot.id,
      status: "in_progress",
      initialLinks: [
        { kind: "agent", targetId: "ag_esc_cap_2", workspaceId: "ws_1", targetBotId: h.bot.id },
      ],
    });
    h.memoryStore.appendTaskEvent({
      taskId: task2.taskId,
      eventKind: "updated",
      actorKind: "system",
      actorId: `bot:${h.bot.id}`,
      summary: "already escalated",
      detailJson: JSON.stringify({ routingEvent: "escalated" }),
    });
    await h.routingEscalation.handleOuterTaskTurnOutcome({
      agentId: "ag_esc_cap_2",
      workspaceId: "ws_1",
      outcomeKind: "failed",
      stopKind: "failed",
      errorMessage: "fatal error",
      metadata: {
        [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(
          makeRoutingMeta({ triggerSource: "escalation", escalationMode: "takeover" }),
        ),
      },
      paseo: mockPaseo as never,
    });
    expect(h.memoryStore.getTask(task2.taskId)?.status).toBe("blocked");
    expect(h.memoryStore.countTaskRoutingEvents(task2.taskId, "escalation_blocked")).toBe(1);
  });

  it("8. blocks escalation when daily budget exceeded, pausedByGuardrail, or BudgetRoutingAdvisor forbids escalation", async () => {
    // 8a. Daily budget exceeded
    const hBudget = createHarness(tmpDir, {
      dailySpendUsd: 5.5,
      botOverrides: {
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
      },
    });
    openCleanups.push(() => {
      hBudget.routingEscalation.dispose();
      hBudget.routingFailover.dispose();
      hBudget.memoryStore.close();
      hBudget.usageLedger.close();
    });

    const t1 = hBudget.memoryStore.createTask({
      title: "Over budget",
      ownerBotId: hBudget.bot.id,
      status: "in_progress",
    });
    const r1 = await hBudget.routingEscalation.escalateTask({
      taskId: t1.taskId,
      mode: "advisor",
      trigger: "loop:repeat:rg:1",
      workspaceId: "ws_1",
      currentBlocker: "stuck",
      paseo: makeSnapshot([{ provider: "claude", models: [{ id: "opus" }] }]) as never,
    });
    expect(r1).toMatchObject({ escalated: false, blocked: true, reason: "budget_exceeded" });
    expect(hBudget.memoryStore.getTask(t1.taskId)?.status).toBe("blocked");
    expect(hBudget.sendInAppNotification).toHaveBeenCalledTimes(1);

    // 8b. Paused by guardrail
    const pausedDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-paused-"));
    const hPaused = createHarness(pausedDir, {
      botOverrides: {
        guardrails: {
          dailyBudgetUsd: 50,
          maxAutoRunsPerHour: 12,
          eventCooldownSec: 120,
          writePolicy: "safe-auto",
          allowedProjectKeys: [],
          pausedByGuardrail: true,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
        },
      },
    });
    openCleanups.push(() => {
      hPaused.routingEscalation.dispose();
      hPaused.routingFailover.dispose();
      hPaused.memoryStore.close();
      hPaused.usageLedger.close();
      fs.rmSync(pausedDir, { recursive: true, force: true });
    });
    const t2 = hPaused.memoryStore.createTask({
      title: "Paused bot",
      ownerBotId: hPaused.bot.id,
      status: "in_progress",
    });
    const r2 = await hPaused.routingEscalation.escalateTask({
      taskId: t2.taskId,
      mode: "takeover",
      trigger: "outer_failure:2",
      workspaceId: "ws_1",
      currentBlocker: "paused",
      paseo: makeSnapshot([{ provider: "claude", models: [{ id: "opus" }] }]) as never,
    });
    expect(r2).toMatchObject({ escalated: false, blocked: true, reason: "budget_exceeded" });
    expect(hPaused.memoryStore.getTask(t2.taskId)?.status).toBe("blocked");

    // 8c. Custom BudgetRoutingAdvisor returns forbidEscalation: true
    const advisorEval = vi.fn(() => ({ forbidEscalation: true, reason: "near_cap" }));
    const advDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-adv-"));
    const hAdv = createHarness(advDir, {
      budgetAdvisor: { evaluate: advisorEval },
    });
    openCleanups.push(() => {
      hAdv.routingEscalation.dispose();
      hAdv.routingFailover.dispose();
      hAdv.memoryStore.close();
      hAdv.usageLedger.close();
      fs.rmSync(advDir, { recursive: true, force: true });
    });
    const t3 = hAdv.memoryStore.createTask({
      title: "Advisor denied",
      ownerBotId: hAdv.bot.id,
      status: "in_progress",
    });
    const r3 = await hAdv.routingEscalation.escalateTask({
      taskId: t3.taskId,
      mode: "advisor",
      trigger: "manual_tool",
      workspaceId: "ws_1",
      currentBlocker: "check budget",
      paseo: makeSnapshot([{ provider: "claude", models: [{ id: "opus" }] }]) as never,
    });
    expect(r3).toMatchObject({ escalated: false, blocked: true, reason: "budget_exceeded" });
    expect(advisorEval).toHaveBeenCalledWith(expect.objectContaining({ isEscalation: true }));
    expect(hAdv.memoryStore.getTask(t3.taskId)?.status).toBe("blocked");
  });

  it("9. redacts secrets in handoff prompt and resets escalation state cleanly after terminal task so new tasks fall back to default tier", async () => {
    const h = createHarness(tmpDir);
    openCleanups.push(() => {
      h.routingEscalation.dispose();
      h.routingFailover.dispose();
      h.memoryStore.close();
      h.usageLedger.close();
    });

    const prompt = buildEscalationHandoffPrompt({
      goalAndAcceptance: "Verify token ghp_1234567890abcdefghijklmnop1234567890",
      verifiedFacts: "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def",
      failedAttempts: "Tried password=supersecretvalue",
      currentBlocker: "Auth API failed with sk-proj-012345678901234567890123",
    });
    expect(prompt).not.toContain("ghp_1234567890abcdefghijklmnop1234567890");
    expect(prompt).not.toContain("sk-proj-012345678901234567890123");
    expect(prompt).toContain("## 1. 目标与验收标准");
    expect(prompt).toContain("## 2. 已核实硬事实");
    expect(prompt).toContain("## 3. 已试无效路线");
    expect(prompt).toContain("## 4. 当前卡点");

    const beforeBotJson = JSON.stringify(h.botStore.getBot(h.bot.id));

    const task1 = h.memoryStore.createTask({
      title: "Task 1",
      ownerBotId: h.bot.id,
      status: "in_progress",
      initialLinks: [
        { kind: "agent", targetId: "ag_t1", workspaceId: "ws_1", targetBotId: h.bot.id },
      ],
    });
    const mockPaseo = {
      ...makeSnapshot([{ provider: "claude", models: [{ id: "sonnet" }, { id: "opus" }] }]),
      agents: { ref: () => ({ archive: async () => {} }) },
      workspaces: {
        ref: () => ({
          agents: { create: async () => ({ id: "ag_t1_esc" }) },
        }),
      },
    };
    const esc = await h.routingEscalation.escalateTask({
      taskId: task1.taskId,
      mode: "advisor",
      trigger: "loop:repeat:rg:1",
      sourceAgentId: "ag_t1",
      workspaceId: "ws_1",
      currentBlocker: "looping",
      paseo: mockPaseo as never,
    });
    expect(esc.escalated).toBe(true);

    // Terminal task clears in-memory state; new task resolves back to default standard tier
    h.memoryStore.updateTask(task1.taskId, { status: "done" });
    h.routingEscalation.clearTaskState(task1.taskId);

    const newTaskRoute = await h.modelRouter.resolve({
      bot: h.botStore.getBot(h.bot.id)!,
      paseo: mockPaseo as never,
      triggerSource: "dispatch",
    });
    expect(newTaskRoute.ok).toBe(true);
    if (newTaskRoute.ok) {
      expect(newTaskRoute.decision.tier).toBe("standard");
      expect(newTaskRoute.decision.actualProvider).toBe("claude/sonnet");
    }
    expect(JSON.stringify(h.botStore.getBot(h.bot.id))).toBe(beforeBotJson);
  });

  it("10. R1 regression: read-only advisor failure logs advisor_failed without blocking or touching streak, and advisor success never clears primary streak", async () => {
    const h = createHarness(tmpDir);
    openCleanups.push(() => {
      h.routingEscalation.dispose();
      h.routingFailover.dispose();
      h.memoryStore.close();
      h.usageLedger.close();
    });

    const task = h.memoryStore.createTask({
      title: "Advisor isolation task",
      ownerBotId: h.bot.id,
      status: "in_progress",
      initialLinks: [
        { kind: "agent", targetId: "ag_exec_main", workspaceId: "ws_1", targetBotId: h.bot.id },
        {
          kind: "agent",
          targetId: "ag_adv_ro",
          workspaceId: "ws_1",
          targetBotId: h.bot.id,
          relation: "observes",
        },
      ],
    });
    h.memoryStore.appendTaskEvent({
      taskId: task.taskId,
      eventKind: "updated",
      actorKind: "system",
      actorId: `bot:${h.bot.id}`,
      summary: "already escalated once",
      detailJson: JSON.stringify({ routingEvent: "escalated" }),
    });

    const advisorMeta = {
      [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(
        makeRoutingMeta({
          triggerSource: "escalation",
          escalationMode: "advisor",
          readonly: true,
        }),
      ),
    };
    const created: string[] = [];
    const mockPaseo = {
      ...makeSnapshot([{ provider: "claude", models: [{ id: "sonnet" }, { id: "opus" }] }]),
      agents: { ref: () => ({ archive: async () => {} }) },
      workspaces: {
        ref: () => ({
          agents: {
            create: async () => {
              const id = `ag_to_${created.length + 1}`;
              created.push(id);
              return { id };
            },
          },
        }),
      },
    };

    // Main executor fails once (streak = 1 < threshold 2)
    await h.routingEscalation.handleOuterTaskTurnOutcome({
      agentId: "ag_exec_main",
      workspaceId: "ws_1",
      outcomeKind: "failed",
      stopKind: "failed",
      errorMessage: "exec fail 1",
      paseo: mockPaseo as never,
    });
    expect(h.memoryStore.getTask(task.taskId)?.status).toBe("in_progress");

    // Advisor fails -> MUST NOT block task, notify urgent, or increment streak; MUST audit advisor_failed
    await h.routingEscalation.handleOuterTaskTurnOutcome({
      agentId: "ag_adv_ro",
      workspaceId: "ws_1",
      outcomeKind: "failed",
      stopKind: "failed",
      errorMessage: "advisor error with sk-ant-api03-SECRET999999999999",
      metadata: advisorMeta,
      paseo: mockPaseo as never,
    });
    expect(h.memoryStore.getTask(task.taskId)?.status).toBe("in_progress");
    expect(h.sendInAppNotification).not.toHaveBeenCalled();
    expect(h.memoryStore.countTaskRoutingEvents(task.taskId, "outer_failure")).toBe(1);
    const advisorFailAudit = h.usageLedger
      .queryAuditEvents({ limit: 20 })
      .events.find((e) => e.action === "bot.routing.advisor_failed");
    expect(advisorFailAudit).toBeDefined();
    expect(advisorFailAudit?.summary).not.toContain("sk-ant-api03-SECRET999999999999");

    // Advisor completes -> MUST NOT reset main executor's failure streak
    await h.routingEscalation.handleOuterTaskTurnOutcome({
      agentId: "ag_adv_ro",
      workspaceId: "ws_1",
      outcomeKind: "completed",
      stopKind: "completed",
      metadata: advisorMeta,
      paseo: mockPaseo as never,
    });

    // Main executor fails a 2nd time -> streak hits threshold 2 (blocked because already at maxAutoSteps=1)
    await h.routingEscalation.handleOuterTaskTurnOutcome({
      agentId: "ag_exec_main",
      workspaceId: "ws_1",
      outcomeKind: "failed",
      stopKind: "failed",
      errorMessage: "exec fail 2",
      paseo: mockPaseo as never,
    });
    expect(h.memoryStore.countTaskRoutingEvents(task.taskId, "outer_failure")).toBe(2);
    expect(h.memoryStore.getTask(task.taskId)?.status).toBe("blocked");
    expect(h.memoryStore.countTaskRoutingEvents(task.taskId, "escalation_blocked")).toBe(1);
  });

  it("11. R1 regression: explicit cross-provider switch respects allowCrossProviderRelay=false and autoRolloverPrimaryThreads=false, and Plan Gate logs step_down_skipped", async () => {
    const h = createHarness(tmpDir, {
      botOverrides: {
        routingPolicy: {
          allowCrossProviderRelay: false,
        },
      },
    });
    openCleanups.push(() => {
      h.routingEscalation.dispose();
      h.routingFailover.dispose();
      h.memoryStore.close();
      h.usageLedger.close();
    });

    const mockPaseo = {
      ...makeSnapshot([
        { provider: "claude", models: [{ id: "sonnet" }, { id: "opus" }] },
        { provider: "codex", models: [{ id: "gpt-5" }] },
      ]),
      agents: {
        create: vi.fn(async () => ({ id: "ag_should_not_create" })),
        ref: (id: string) => ({
          refresh: async () => ({
            agent: {
              id,
              workspaceId: "ws_1",
              cwd: tmpDir,
              provider: "claude",
              model: "opus",
              metadata: {
                [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: h.bot.id,
                [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(
                  makeRoutingMeta({
                    presetId: "plan",
                    tier: "plan",
                    actualProvider: "claude/opus",
                  }),
                ),
              },
            },
          }),
          current: () => ({ id, workspaceId: "ws_1", cwd: tmpDir, metadata: {} }),
          archive: vi.fn(async () => {}),
          respondToPermission: vi.fn(async () => {}),
        }),
      },
      workspaces: {
        ref: () => ({
          refresh: async () => ({ id: "ws_1", projectName: "demo", workspaceDirectory: tmpDir }),
          current: () => ({ id: "ws_1", projectName: "demo", workspaceDirectory: tmpDir }),
          agents: { create: vi.fn(async () => ({ id: "ag_ws_nope" })) },
        }),
      },
    };

    // Managed thread with allowCrossProviderRelay: false
    h.memoryStore.upsertThread({
      threadId: "thr_no_relay",
      botId: h.bot.id,
      agentId: "ag_no_relay",
      title: "No Relay",
      isPrimary: true,
      createdByMemberId: "alex",
      createdAt: "2026-12-23T04:00:00.000Z",
      lastActivityAt: "2026-12-23T04:00:00.000Z",
    });
    const noRelayRes = await h.botRuntime.switchAgentModelTier({
      botId: h.bot.id,
      targetAgentId: "ag_no_relay",
      provider: "codex/gpt-5",
      paseo: mockPaseo as never,
    });
    expect(noRelayRes).toMatchObject({
      ok: false,
      mode: "skipped",
      reason: "relay_disabled",
    });

    // Dispatched child with allowCrossProviderRelay: false
    const noRelayChildRes = await h.botRuntime.switchAgentModelTier({
      botId: h.bot.id,
      targetAgentId: "ag_child_no_relay",
      provider: "codex/gpt-5",
      paseo: mockPaseo as never,
    });
    expect(noRelayChildRes).toMatchObject({
      ok: false,
      mode: "skipped",
      reason: "relay_disabled",
    });

    // Primary thread with autoRolloverPrimaryThreads: false
    h.botStore.patchBot(h.bot.id, (current) => ({
      ...current,
      routingPolicy: {
        allowCrossProviderRelay: true,
        autoRolloverPrimaryThreads: false,
      },
    }));
    const noRolloverRes = await h.botRuntime.switchAgentModelTier({
      botId: h.bot.id,
      targetAgentId: "ag_no_relay",
      provider: "codex/gpt-5",
      paseo: mockPaseo as never,
    });
    expect(noRolloverRes).toMatchObject({
      ok: false,
      mode: "skipped",
      reason: "primary_rollover_disabled",
    });

    // Plan Gate step-down on that primary thread safely skips and writes step_down_skipped audit
    const approverBot = makeBotDefinition({
      id: "approver-skip",
      name: "Approver Skip",
      ownerMemberId: "alex",
      provider: "claude",
      model: "sonnet",
      planGateEnabled: true,
    });
    h.botStore.upsertBot(approverBot);
    h.hostSettings.presets.impl = {
      ...h.hostSettings.presets.impl!,
      primary: "codex/gpt-5",
    };
    const delegation = new BotDelegationCoordinator({
      botStore: h.botStore,
      memoryStore: h.memoryStore,
      botRuntime: h.botRuntime,
      getScheduler: () => h.botScheduler,
      usageLedger: h.usageLedger,
      botNotifier: h.botNotifier,
      modelRouter: h.modelRouter,
      getHostModelRoutingSettings: () => h.hostSettings,
      getHostId: () => "host-1",
      getRosterMembers: () => [
        { id: "alex", name: "Alex", email: "alex@example.com", teams: [], enabled: true },
      ],
    });
    h.memoryStore.upsertThread({
      threadId: "thr_del_pg_skip",
      botId: approverBot.id,
      agentId: "ag_del_pg_skip",
      title: "PG Skip",
      isPrimary: false,
      kind: "delegation",
      createdByMemberId: "alex",
      createdAt: "2026-12-23T04:00:00.000Z",
      lastActivityAt: "2026-12-23T04:00:00.000Z",
    });
    vi.spyOn(h.botRuntime, "ensureDelegationThread").mockResolvedValueOnce(
      h.memoryStore.getThread("thr_del_pg_skip")!,
    );
    vi.spyOn(h.botRuntime, "dispatchDelegatedTurn").mockImplementationOnce(async () => {
      setTimeout(() => {
        void delegation.handleBotTurnAfter({
          botAgentId: "ag_del_pg_skip",
          outcomeKind: "completed",
          stopKind: "completed",
          asksUser: false,
          resultText: "VERDICT: APPROVE",
          paseo: mockPaseo as never,
        });
      }, 5);
    });
    const meta: Record<string, unknown> = {
      [TEAM_COLLAB_OWNER_META_KEY]: {
        id: "alex",
        name: "Alex",
        email: "alex@example.com",
        kind: "member",
        assignedAt: "2026-12-23T04:00:00.000Z",
      },
      [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: [approverBot.id],
      [TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]: { [approverBot.id]: "approver" },
      [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(
        makeRoutingMeta({ presetId: "plan", tier: "plan", actualProvider: "claude/opus" }),
      ),
    };
    const handled = await delegation.handleCallerPermissionBefore({
      agent: {
        id: "ag_no_relay",
        workspaceId: "ws_1",
        cwd: tmpDir,
        title: "Plan Skip Test",
        metadata: meta,
      },
      request: { id: "req_pg_skip", kind: "plan", name: "ExitPlanMode", title: "Plan" },
      paseo: mockPaseo as never,
      blockedByGuard: false,
    });
    expect(handled).toBe(true);
    expect(
      h.usageLedger
        .queryAuditEvents({ limit: 30 })
        .events.some((e) => e.action === "bot.routing.step_down_skipped"),
    ).toBe(true);
    delegation.dispose();
  });

  it("12. R1 regression: explicit cross-provider switch keeps relayDepth and child failoverHops at 0 so subsequent auto-failover succeeds", async () => {
    const h = createHarness(tmpDir);
    openCleanups.push(() => {
      h.routingEscalation.dispose();
      h.routingFailover.dispose();
      h.memoryStore.close();
      h.usageLedger.close();
    });

    let seq = 1;
    const createdByAgent = new Map<string, Record<string, unknown>>();
    const mockPaseo = {
      ...makeSnapshot([
        { provider: "claude", models: [{ id: "sonnet" }] },
        { provider: "codex", models: [{ id: "gpt-5" }] },
      ]),
      agents: {
        create: async (req: Record<string, unknown>) => {
          const id = `ag_thr_${seq++}`;
          createdByAgent.set(id, req);
          return { id };
        },
        ref: (id: string) => ({
          refresh: async () => ({
            agent: {
              id,
              workspaceId: "ws_1",
              cwd: tmpDir,
              provider: "claude",
              model: "sonnet",
              metadata: createdByAgent.get(id)?.metadata ?? {
                [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: h.bot.id,
                [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(
                  makeRoutingMeta({
                    actualProvider: "claude/sonnet",
                    relayDepth: 0,
                    failoverHops: 0,
                  }),
                ),
              },
            },
          }),
          current: () => ({ id, workspaceId: "ws_1", cwd: tmpDir, metadata: {} }),
          send: async () => {},
          archive: async () => {},
        }),
      },
      workspaces: {
        ref: () => ({
          refresh: async () => ({ id: "ws_1", projectName: "demo", workspaceDirectory: tmpDir }),
          current: () => ({ id: "ws_1", projectName: "demo", workspaceDirectory: tmpDir }),
          agents: {
            create: async (req: Record<string, unknown>) => {
              const id = `ag_ch_${seq++}`;
              createdByAgent.set(id, req);
              return { id };
            },
          },
        }),
      },
    };

    // Managed thread explicit switch -> relayDepth remains 0 -> subsequent auto-failover relays to depth 1
    h.memoryStore.upsertThread({
      threadId: "thr_depth_0",
      botId: h.bot.id,
      agentId: "ag_thr_orig",
      title: "Depth Test",
      isPrimary: false,
      createdByMemberId: "alex",
      createdAt: "2026-12-23T04:00:00.000Z",
      lastActivityAt: "2026-12-23T04:00:00.000Z",
    });
    const swThr = await h.botRuntime.switchAgentModelTier({
      botId: h.bot.id,
      targetAgentId: "ag_thr_orig",
      provider: "codex/gpt-5",
      paseo: mockPaseo as never,
    });
    expect(swThr.ok).toBe(true);
    expect(swThr.decision?.relayDepth).toBe(0);
    expect(swThr.decision?.plannedProvider).toBe("codex/gpt-5");

    const autoThrRelay = await h.botRuntime.rolloverThreadForProviderRelay({
      botId: h.bot.id,
      sourceThreadId: swThr.newThreadId!,
      sourceAgentId: swThr.toAgentId!,
      failedProvider: "codex/gpt-5",
      reason: "timeout",
      sourceMetadata: createdByAgent.get(swThr.toAgentId!)?.metadata,
      paseo: mockPaseo as never,
    });
    expect(autoThrRelay.relayed).toBe(true);
    expect(autoThrRelay.relayDepth).toBe(1);

    // Dispatched child explicit switch -> relayDepth & failoverHops remain 0 -> auto-failover relays to depth 1
    h.memoryStore.createBotDispatch({
      sourceBotId: h.bot.id,
      sourceThreadId: "thr_depth_0",
      targetAgentId: "ag_ch_orig",
      workspaceId: "ws_1",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "work",
    });
    const swCh = await h.botRuntime.switchAgentModelTier({
      botId: h.bot.id,
      targetAgentId: "ag_ch_orig",
      provider: "codex/gpt-5",
      paseo: mockPaseo as never,
    });
    expect(swCh.ok).toBe(true);
    expect(swCh.decision?.relayDepth).toBe(0);
    expect(swCh.decision?.failoverHops).toBe(0);
    expect(swCh.decision?.plannedProvider).toBe("codex/gpt-5");

    const autoChRelay = await h.botRuntime.relayDispatchedChildAgent({
      agentId: swCh.toAgentId!,
      workspaceId: "ws_1",
      failedProvider: "codex/gpt-5",
      reason: "availability",
      metadata: createdByAgent.get(swCh.toAgentId!)?.metadata,
      paseo: mockPaseo as never,
    });
    expect(autoChRelay.relayed).toBe(true);
    expect(autoChRelay.relayDepth).toBe(1);
    expect(autoChRelay.failoverHops).toBe(1);
  });

  it("13. R1 regression: takeover create_failed after archive blocks task and notifies owner", async () => {
    const h = createHarness(tmpDir);
    openCleanups.push(() => {
      h.routingEscalation.dispose();
      h.routingFailover.dispose();
      h.memoryStore.close();
      h.usageLedger.close();
    });

    const task = h.memoryStore.createTask({
      title: "Takeover create failure",
      ownerBotId: h.bot.id,
      status: "in_progress",
      initialLinks: [
        { kind: "agent", targetId: "ag_old_exec", workspaceId: "ws_1", targetBotId: h.bot.id },
      ],
    });
    const archived: string[] = [];
    const mockPaseo = {
      ...makeSnapshot([{ provider: "claude", models: [{ id: "sonnet" }, { id: "opus" }] }]),
      agents: {
        ref: (id: string) => ({
          archive: async () => {
            archived.push(id);
          },
        }),
      },
      workspaces: {
        ref: () => ({
          agents: {
            create: async () => {
              throw new Error("upstream 503 create down");
            },
          },
        }),
      },
    };

    const res = await h.routingEscalation.escalateTask({
      taskId: task.taskId,
      mode: "takeover",
      trigger: "outer_failure:2",
      sourceAgentId: "ag_old_exec",
      workspaceId: "ws_1",
      currentBlocker: "stuck",
      paseo: mockPaseo as never,
    });
    expect(archived).toEqual(["ag_old_exec"]);
    expect(res).toMatchObject({
      escalated: false,
      blocked: true,
      reason: "takeover_create_failed",
    });
    expect(h.memoryStore.getTask(task.taskId)?.status).toBe("blocked");
    expect(h.memoryStore.countTaskRoutingEvents(task.taskId, "escalation_blocked")).toBe(1);
    expect(
      h.usageLedger
        .queryAuditEvents({ limit: 20 })
        .events.some((e) => e.action === "bot.routing.escalation_blocked"),
    ).toBe(true);
    expect(h.sendInAppNotification).toHaveBeenCalledWith(
      expect.objectContaining({ targetMemberIds: ["alex"], severity: "urgent" }),
    );
  });

  it("14. R1 regression: redacts dispatch promptPreview, skips observes/advisor when inferring sourceAgentId, locks concurrent escalations, and fails closed on advisor error", async () => {
    const h = createHarness(tmpDir);
    openCleanups.push(() => {
      h.routingEscalation.dispose();
      h.routingFailover.dispose();
      h.memoryStore.close();
      h.usageLedger.close();
    });

    const task = h.memoryStore.createTask({
      title: "Inference & redaction task",
      ownerBotId: h.bot.id,
      status: "in_progress",
      initialLinks: [
        { kind: "agent", targetId: "ag_exec_real", workspaceId: "ws_1", targetBotId: h.bot.id },
        {
          kind: "agent",
          targetId: "ag_adv_obs",
          workspaceId: "ws_1",
          targetBotId: h.bot.id,
          relation: "observes",
        },
        { kind: "agent", targetId: "ag_adv_active", workspaceId: "ws_1", targetBotId: h.bot.id },
      ],
    });
    h.modelRouter.registerActiveRouting(
      "ag_adv_active",
      makeRoutingMeta({ escalationMode: "advisor", readonly: true, triggerSource: "escalation" }),
    );

    const archived: string[] = [];
    let releaseCreate!: () => void;
    let createStarted = false;
    const mockPaseo = {
      ...makeSnapshot([{ provider: "claude", models: [{ id: "sonnet" }, { id: "opus" }] }]),
      agents: {
        ref: (id: string) => ({
          archive: async () => {
            archived.push(id);
          },
        }),
      },
      workspaces: {
        ref: () => ({
          agents: {
            create: async () => {
              createStarted = true;
              await new Promise<void>((resolve) => {
                releaseCreate = resolve;
              });
              return { id: "ag_takeover_ok" };
            },
          },
        }),
      },
    };

    const p1 = h.routingEscalation.escalateTask({
      taskId: task.taskId,
      mode: "takeover",
      trigger: "manual_tool",
      workspaceId: "ws_1",
      currentBlocker: "API crashed with ghp_1234567890abcdefghijklmnop1234567890",
      paseo: mockPaseo as never,
    });
    // Wait until archive completes and create is in-flight
    for (let i = 0; i < 20 && !createStarted; i += 1) {
      await new Promise((r) => setTimeout(r, 2));
    }
    const p2 = await h.routingEscalation.escalateTask({
      taskId: task.taskId,
      mode: "advisor",
      trigger: "loop:repeat:rg:1",
      workspaceId: "ws_1",
      currentBlocker: "concurrent call",
      paseo: mockPaseo as never,
    });
    expect(p2).toEqual({ escalated: false, reason: "escalation_in_flight" });

    releaseCreate();
    const r1 = await p1;
    expect(r1.escalated).toBe(true);
    // MUST archive real executor, NOT observes/advisor agents
    expect(archived).toEqual(["ag_exec_real"]);

    // promptPreview MUST be redacted
    const dsp = h.memoryStore.listActiveDispatchesByTargetAgentId("ag_takeover_ok")[0]!;
    expect(dsp.promptPreview).not.toContain("ghp_1234567890abcdefghijklmnop1234567890");

    // BudgetRoutingAdvisor throwing MUST fail closed
    const advErrDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-adverr-"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const hErr = createHarness(advErrDir, {
      budgetAdvisor: {
        evaluate: () => {
          throw new Error("advisor db down");
        },
      },
    });
    openCleanups.push(() => {
      hErr.routingEscalation.dispose();
      hErr.routingFailover.dispose();
      hErr.memoryStore.close();
      hErr.usageLedger.close();
      fs.rmSync(advErrDir, { recursive: true, force: true });
    });
    const tErr = hErr.memoryStore.createTask({
      title: "Advisor throw fail-closed",
      ownerBotId: hErr.bot.id,
      status: "in_progress",
    });
    const rErr = await hErr.routingEscalation.escalateTask({
      taskId: tErr.taskId,
      mode: "advisor",
      trigger: "manual_tool",
      workspaceId: "ws_1",
      currentBlocker: "test fail-closed",
      paseo: makeSnapshot([{ provider: "claude", models: [{ id: "opus" }] }]) as never,
    });
    expect(rErr).toMatchObject({
      escalated: false,
      blocked: true,
      reason: "budget_exceeded",
    });
    expect(hErr.memoryStore.getTask(tErr.taskId)?.status).toBe("blocked");
    expect(warnSpy).toHaveBeenCalled();
    const blockEvent = hErr.memoryStore
      .listTaskEvents(tErr.taskId, 10)
      .find((e) => e.detailJson?.includes("budget_advisor_error"));
    expect(blockEvent).toBeDefined();
  });

  it("blocks same-model in-place escalation (e.g. claude-opus-5-5 -> claude-opus-5-5)", async () => {
    const sameDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-samemodel-"));
    const h = createHarness(sameDir);
    openCleanups.push(() => {
      h.routingEscalation.dispose();
      h.routingFailover.dispose();
      h.memoryStore.close();
      h.usageLedger.close();
      fs.rmSync(sameDir, { recursive: true, force: true });
    });
    const task = h.memoryStore.createTask({
      title: "Already on max model",
      ownerBotId: h.bot.id,
      status: "in_progress",
      initialLinks: [
        { kind: "agent", targetId: "ag_opus_same", workspaceId: "ws_1", targetBotId: h.bot.id },
      ],
    });
    const createSpy = vi.fn(async () => ({ id: "ag_dup_should_not_create" }));
    const res = await h.routingEscalation.escalateTask({
      taskId: task.taskId,
      mode: "advisor",
      trigger: "manual_tool",
      sourceAgentId: "ag_opus_same",
      sourceProvider: "antigravity/claude-opus-5-5",
      explicitTargetProvider: "antigravity/claude-opus-5-5",
      workspaceId: "ws_1",
      currentBlocker: "Still investigating",
      paseo: {
        ...makeSnapshot([{ provider: "antigravity", models: [{ id: "claude-opus-5-5" }] }]),
        workspaces: { ref: () => ({ agents: { create: createSpy } }) },
      } as never,
    });
    expect(res).toMatchObject({ escalated: false, reason: "same_model_noop" });
    expect(createSpy).not.toHaveBeenCalled();
  });

  it("auto-recovers max_escalation_steps_reached blocked tasks on healthy completion or new dispatch without overriding manual or failed blocks", async () => {
    const recDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-escalation-recovery-"));
    const h = createHarness(recDir);
    const notifyTaskUpdated = vi.fn();
    const fakeTaskService = {
      beginPluginDispatchCreate: vi.fn(),
      endPluginDispatchCreate: vi.fn(),
      notifyTaskUpdated,
    };
    const escWithTaskService = new RoutingEscalationService({
      botStore: h.botStore,
      memoryStore: h.memoryStore,
      modelRouter: h.modelRouter,
      usageLedger: h.usageLedger,
      botNotifier: h.botNotifier,
      botTaskService: fakeTaskService as never,
      getScheduler: () => h.botScheduler,
      getHostModelRoutingSettings: () => h.hostSettings,
      getHostId: () => "host-1",
    });
    openCleanups.push(() => {
      escWithTaskService.dispose();
      h.routingEscalation.dispose();
      h.routingFailover.dispose();
      h.memoryStore.close();
      h.usageLedger.close();
      fs.rmSync(recDir, { recursive: true, force: true });
    });

    const mockPaseo = {
      ...makeSnapshot([{ provider: "claude", models: [{ id: "sonnet" }, { id: "opus" }] }]),
      agents: { ref: () => ({ archive: async () => {} }) },
      workspaces: {
        ref: () => ({
          agents: { create: async () => ({ id: "ag_esc_rec_adv" }) },
        }),
      },
    };

    const blockViaStepLimit = async (taskId: string, baseMs: number) => {
      await escWithTaskService.escalateTask({
        taskId,
        mode: "advisor",
        trigger: "loop:repeat:read_file:1",
        sourceAgentId: "ag_orig",
        workspaceId: "ws_1",
        currentBlocker: "looping",
        paseo: mockPaseo as never,
        nowMs: baseMs,
      });
      await escWithTaskService.escalateTask({
        taskId,
        mode: "takeover",
        trigger: "outer_failure:2",
        sourceAgentId: "ag_orig",
        workspaceId: "ws_1",
        currentBlocker: "still failing",
        paseo: mockPaseo as never,
        nowMs: baseMs + 1000,
      });
      expect(h.memoryStore.getTask(taskId)?.status).toBe("blocked");
    };

    const t0 = Date.parse("2026-12-29T09:17:45.000Z");

    // 1. Linked dispatch completes cleanly (even after dispatch status already flipped to completed
    // and pre-block failure exists before the block event) -> auto-recovers once and emits notifyTaskUpdated.
    const tRecoverComplete = h.memoryStore.createTask({
      title: "Recover on clean completion",
      ownerBotId: h.bot.id,
      status: "in_progress",
    });
    const oldFailedDsp = h.memoryStore.createBotDispatch({
      sourceBotId: h.bot.id,
      targetAgentId: "ag_old_fail",
      workspaceId: "ws_1",
      action: "create",
      taskId: tRecoverComplete.taskId,
      createdAt: new Date(t0 - 60_000).toISOString(),
    });
    h.memoryStore.updateBotDispatchStatus(oldFailedDsp.dispatchId, {
      status: "failed",
      completedAt: new Date(t0 - 30_000).toISOString(),
      updatedAt: new Date(t0 - 30_000).toISOString(),
    });
    await blockViaStepLimit(tRecoverComplete.taskId, t0);

    const healthyDsp = h.memoryStore.createBotDispatch({
      sourceBotId: h.bot.id,
      targetAgentId: "ag_impl_clean",
      workspaceId: "ws_1",
      action: "create",
      taskId: tRecoverComplete.taskId,
      createdAt: new Date(t0 + 2000).toISOString(),
    });
    h.memoryStore.updateBotDispatchStatus(healthyDsp.dispatchId, {
      status: "completed",
      completedAt: new Date(t0 + 5000).toISOString(),
      updatedAt: new Date(t0 + 5000).toISOString(),
    });

    // Read-only advisor completion must NOT auto-recover
    await escWithTaskService.handleOuterTaskTurnOutcome({
      agentId: "ag_esc_rec_adv",
      workspaceId: "ws_1",
      outcomeKind: "completed",
      stopKind: "completed",
      metadata: {
        [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(
          makeRoutingMeta({
            triggerSource: "escalation",
            escalationMode: "advisor",
            readonly: true,
          }),
        ),
        [TEAM_COLLAB_TASK_ID_META_KEY]: tRecoverComplete.taskId,
      },
      paseo: mockPaseo as never,
      nowMs: t0 + 4000,
    });
    expect(h.memoryStore.getTask(tRecoverComplete.taskId)?.status).toBe("blocked");

    // Healthy implementation completion recovers task
    await escWithTaskService.handleOuterTaskTurnOutcome({
      agentId: "ag_impl_clean",
      workspaceId: "ws_1",
      outcomeKind: "completed",
      stopKind: "completed",
      paseo: mockPaseo as never,
      nowMs: t0 + 5000,
    });
    const recoveredTask = h.memoryStore.getTask(tRecoverComplete.taskId);
    expect(recoveredTask?.status).toBe("in_progress");
    expect(recoveredTask?.blockedReason).toBeNull();
    expect(
      h.memoryStore.countTaskRoutingEvents(tRecoverComplete.taskId, "escalation_recovered"),
    ).toBe(1);
    expect(notifyTaskUpdated).toHaveBeenCalledWith(
      tRecoverComplete.taskId,
      h.bot.id,
      new Date(t0 + 5000).toISOString(),
    );

    // Second healthy completion is an idempotent no-op
    await escWithTaskService.handleOuterTaskTurnOutcome({
      agentId: "ag_impl_clean",
      workspaceId: "ws_1",
      outcomeKind: "completed",
      stopKind: "completed",
      paseo: mockPaseo as never,
      nowMs: t0 + 6000,
    });
    expect(
      h.memoryStore.countTaskRoutingEvents(tRecoverComplete.taskId, "escalation_recovered"),
    ).toBe(1);

    // 2. Direct dispatch_started recovery helper succeeds when healthy dispatch starts after block
    const tRecoverDispatch = h.memoryStore.createTask({
      title: "Recover on dispatch start",
      ownerBotId: h.bot.id,
      status: "in_progress",
    });
    await blockViaStepLimit(tRecoverDispatch.taskId, t0);
    const dispRecover = h.memoryStore.recoverAutoEscalationBlockedTask({
      taskId: tRecoverDispatch.taskId,
      actorId: `bot:${h.bot.id}`,
      trigger: "dispatch_started",
      nowIso: new Date(t0 + 3000).toISOString(),
    });
    expect(dispRecover?.task.status).toBe("in_progress");
    expect(dispRecover?.task.blockedReason).toBeNull();

    // 3. Negative guard: manual member block is NEVER auto-recovered
    const tManual = h.memoryStore.createTask({
      title: "Manual block",
      ownerBotId: h.bot.id,
      status: "in_progress",
      initialLinks: [
        { kind: "agent", targetId: "ag_manual_ok", workspaceId: "ws_1", targetBotId: h.bot.id },
      ],
    });
    h.memoryStore.updateTask(tManual.taskId, {
      status: "blocked",
      blockedReason: "Waiting on vendor key",
      eventKind: "status_changed",
      eventActorKind: "member",
      eventActorId: "alex",
      eventSummary: "Waiting on vendor key",
    });
    await escWithTaskService.handleOuterTaskTurnOutcome({
      agentId: "ag_manual_ok",
      workspaceId: "ws_1",
      outcomeKind: "completed",
      stopKind: "completed",
      paseo: mockPaseo as never,
      nowMs: t0 + 8000,
    });
    expect(h.memoryStore.getTask(tManual.taskId)?.status).toBe("blocked");
    expect(h.memoryStore.getTask(tManual.taskId)?.blockedReason).toBe("Waiting on vendor key");

    // 4. Negative guard: manually edited blockedReason after escalation_blocked is NOT recovered
    const tEdited = h.memoryStore.createTask({
      title: "Edited block reason",
      ownerBotId: h.bot.id,
      status: "in_progress",
      initialLinks: [
        { kind: "agent", targetId: "ag_edited_ok", workspaceId: "ws_1", targetBotId: h.bot.id },
      ],
    });
    await blockViaStepLimit(tEdited.taskId, t0);
    h.memoryStore.updateTask(tEdited.taskId, {
      blockedReason: "Human took over: wait for staging DB",
      eventKind: "updated",
      eventActorKind: "member",
      eventActorId: "alex",
      eventSummary: "Updated blocked reason",
    });
    await escWithTaskService.handleOuterTaskTurnOutcome({
      agentId: "ag_edited_ok",
      workspaceId: "ws_1",
      outcomeKind: "completed",
      stopKind: "completed",
      paseo: mockPaseo as never,
      nowMs: t0 + 9000,
    });
    expect(h.memoryStore.getTask(tEdited.taskId)?.status).toBe("blocked");

    // 5. Negative guard: failure at or after escalation_blocked prevents auto-recovery
    const tNewFail = h.memoryStore.createTask({
      title: "Post-block failure",
      ownerBotId: h.bot.id,
      status: "in_progress",
      initialLinks: [
        { kind: "agent", targetId: "ag_after_fail_ok", workspaceId: "ws_1", targetBotId: h.bot.id },
      ],
    });
    await blockViaStepLimit(tNewFail.taskId, t0);
    const postBlockFailedDsp = h.memoryStore.createBotDispatch({
      sourceBotId: h.bot.id,
      targetAgentId: "ag_post_fail",
      workspaceId: "ws_1",
      action: "create",
      taskId: tNewFail.taskId,
      createdAt: new Date(t0 + 1500).toISOString(),
    });
    h.memoryStore.updateBotDispatchStatus(postBlockFailedDsp.dispatchId, {
      status: "failed",
      completedAt: new Date(t0 + 2000).toISOString(),
      updatedAt: new Date(t0 + 2000).toISOString(),
    });
    await escWithTaskService.handleOuterTaskTurnOutcome({
      agentId: "ag_after_fail_ok",
      workspaceId: "ws_1",
      outcomeKind: "completed",
      stopKind: "completed",
      paseo: mockPaseo as never,
      nowMs: t0 + 5000,
    });
    expect(h.memoryStore.getTask(tNewFail.taskId)?.status).toBe("blocked");

    // 6. Negative guard: budget_exceeded / escalated_session_failed are NOT auto-recovered
    const tEscFail = h.memoryStore.createTask({
      title: "Escalated failure stays blocked",
      ownerBotId: h.bot.id,
      status: "in_progress",
      initialLinks: [
        { kind: "agent", targetId: "ag_esc_fail_x", workspaceId: "ws_1", targetBotId: h.bot.id },
      ],
    });
    h.memoryStore.appendTaskEvent({
      taskId: tEscFail.taskId,
      eventKind: "updated",
      actorKind: "system",
      actorId: `bot:${h.bot.id}`,
      summary: "already escalated",
      detailJson: JSON.stringify({ routingEvent: "escalated" }),
    });
    await escWithTaskService.handleOuterTaskTurnOutcome({
      agentId: "ag_esc_fail_x",
      workspaceId: "ws_1",
      outcomeKind: "failed",
      stopKind: "failed",
      errorMessage: "fatal",
      metadata: {
        [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(
          makeRoutingMeta({ triggerSource: "escalation", escalationMode: "takeover" }),
        ),
      },
      paseo: mockPaseo as never,
      nowMs: t0 + 1000,
    });
    expect(h.memoryStore.getTask(tEscFail.taskId)?.status).toBe("blocked");
    await escWithTaskService.handleOuterTaskTurnOutcome({
      agentId: "ag_esc_fail_x",
      workspaceId: "ws_1",
      outcomeKind: "completed",
      stopKind: "completed",
      paseo: mockPaseo as never,
      nowMs: t0 + 4000,
    });
    expect(h.memoryStore.getTask(tEscFail.taskId)?.status).toBe("blocked");

    // 7. Negative guard: outbound failed delegation via caller_task_id after block prevents recovery
    const tCallerTask = h.memoryStore.createTask({
      title: "Parent task with failed outbound delegation",
      ownerBotId: h.bot.id,
      status: "in_progress",
      initialLinks: [
        { kind: "agent", targetId: "ag_parent_ok", workspaceId: "ws_1", targetBotId: h.bot.id },
      ],
    });
    await blockViaStepLimit(tCallerTask.taskId, t0);
    h.memoryStore.createDelegation({
      delegationId: "del_caller_fail_1",
      callerAgentId: "ag_parent_ok",
      callerWorkspaceId: "ws_1",
      callerTitle: "Parent",
      callerBotId: h.bot.id,
      callerTaskId: tCallerTask.taskId,
      botId: "child-bot",
      botName: "Child Bot",
      botThreadId: "thr_child_fail_1",
      botAgentId: "ag_child_fail_1",
      actorMemberId: "alex",
      taskSummary: "Run verification",
      intent: "task",
      mode: "async",
      status: "failed",
      resultSummary: "Child failed",
      callbackDelivered: true,
      taskId: "tsk_child_other_1",
      createdAt: new Date(t0 + 1500).toISOString(),
      updatedAt: new Date(t0 + 2500).toISOString(),
      completedAt: new Date(t0 + 2500).toISOString(),
    });
    await escWithTaskService.handleOuterTaskTurnOutcome({
      agentId: "ag_parent_ok",
      workspaceId: "ws_1",
      outcomeKind: "completed",
      stopKind: "completed",
      paseo: mockPaseo as never,
      nowMs: t0 + 5000,
    });
    expect(h.memoryStore.getTask(tCallerTask.taskId)?.status).toBe("blocked");

    // 8. Negative guard: reused worker completing unrelated T_new must NOT recover T_old
    // whose only completed dispatch happened strictly before T_old was blocked
    const tOldBlocked = h.memoryStore.createTask({
      title: "Old blocked task",
      ownerBotId: h.bot.id,
      status: "in_progress",
    });
    const tNewUnrelated = h.memoryStore.createTask({
      title: "New unrelated task",
      ownerBotId: h.bot.id,
      status: "in_progress",
    });
    const preBlockOldDsp = h.memoryStore.createBotDispatch({
      sourceBotId: h.bot.id,
      targetAgentId: "ag_reused_worker",
      workspaceId: "ws_1",
      action: "create",
      taskId: tOldBlocked.taskId,
      createdAt: new Date(t0 - 20_000).toISOString(),
    });
    h.memoryStore.updateBotDispatchStatus(preBlockOldDsp.dispatchId, {
      status: "completed",
      completedAt: new Date(t0 - 10_000).toISOString(),
      updatedAt: new Date(t0 - 10_000).toISOString(),
    });
    await blockViaStepLimit(tOldBlocked.taskId, t0);
    const newDsp = h.memoryStore.createBotDispatch({
      sourceBotId: h.bot.id,
      targetAgentId: "ag_reused_worker",
      workspaceId: "ws_1",
      action: "send",
      taskId: tNewUnrelated.taskId,
      createdAt: new Date(t0 + 2000).toISOString(),
    });
    h.memoryStore.updateBotDispatchStatus(newDsp.dispatchId, {
      status: "completed",
      completedAt: new Date(t0 + 5000).toISOString(),
      updatedAt: new Date(t0 + 5000).toISOString(),
    });
    await escWithTaskService.handleOuterTaskTurnOutcome({
      agentId: "ag_reused_worker",
      workspaceId: "ws_1",
      outcomeKind: "completed",
      stopKind: "completed",
      paseo: mockPaseo as never,
      nowMs: t0 + 5000,
    });
    expect(h.memoryStore.getTask(tOldBlocked.taskId)?.status).toBe("blocked");

    // 9. Negative guard: userInterrupted=true and stopKind='canceled' never trigger auto-recovery
    const tInterrupted = h.memoryStore.createTask({
      title: "Interrupted completion",
      ownerBotId: h.bot.id,
      status: "in_progress",
      initialLinks: [
        { kind: "agent", targetId: "ag_int_worker", workspaceId: "ws_1", targetBotId: h.bot.id },
      ],
    });
    await blockViaStepLimit(tInterrupted.taskId, t0);
    await escWithTaskService.handleOuterTaskTurnOutcome({
      agentId: "ag_int_worker",
      workspaceId: "ws_1",
      outcomeKind: "completed",
      stopKind: "completed",
      userInterrupted: true,
      paseo: mockPaseo as never,
      nowMs: t0 + 4000,
    });
    expect(h.memoryStore.getTask(tInterrupted.taskId)?.status).toBe("blocked");
    await escWithTaskService.handleOuterTaskTurnOutcome({
      agentId: "ag_int_worker",
      workspaceId: "ws_1",
      outcomeKind: "completed",
      stopKind: "canceled",
      paseo: mockPaseo as never,
      nowMs: t0 + 5000,
    });
    expect(h.memoryStore.getTask(tInterrupted.taskId)?.status).toBe("blocked");

    // 10. Negative guard: budget_exceeded block is NOT auto-recovered
    const tBudgetBlocked = h.memoryStore.createTask({
      title: "Budget blocked task",
      ownerBotId: h.bot.id,
      status: "in_progress",
      initialLinks: [
        { kind: "agent", targetId: "ag_budget_worker", workspaceId: "ws_1", targetBotId: h.bot.id },
      ],
    });
    const budgetMsg = "Daily budget exceeded for escalation.";
    h.memoryStore.updateTask(tBudgetBlocked.taskId, {
      status: "blocked",
      blockedReason: budgetMsg,
      eventKind: "status_changed",
      eventActorKind: "system",
      eventActorId: `bot:${h.bot.id}`,
      eventSummary: budgetMsg,
      eventDetailJson: JSON.stringify({
        routingEvent: "escalation_blocked",
        reason: "budget_exceeded",
      }),
    });
    await escWithTaskService.handleOuterTaskTurnOutcome({
      agentId: "ag_budget_worker",
      workspaceId: "ws_1",
      outcomeKind: "completed",
      stopKind: "completed",
      paseo: mockPaseo as never,
      nowMs: t0 + 6000,
    });
    expect(h.memoryStore.getTask(tBudgetBlocked.taskId)?.status).toBe("blocked");
  });

  it("does not clear failureStreak or recover blocked tasks on silent or unfinished outer stops", async () => {
    const h = createHarness(tmpDir);
    const notifyTaskUpdated = vi.fn();
    const escWithTaskService = new RoutingEscalationService({
      memoryStore: h.memoryStore,
      botStore: h.botStore,
      modelRouter: h.modelRouter,
      usageLedger: h.usageLedger,
      botNotifier: h.botNotifier,
      getScheduler: () => h.botScheduler,
      getHostModelRoutingSettings: () => h.hostSettings,
      getHostId: () => "host-1",
      botTaskService: { notifyTaskUpdated } as never,
    });
    openCleanups.push(() => {
      escWithTaskService.dispose();
      h.routingEscalation.dispose();
      h.routingFailover.dispose();
      h.memoryStore.close();
      h.usageLedger.close();
    });

    const t0 = Date.parse("2026-12-23T02:00:00.000Z");
    const mockPaseo = makeSnapshot([{ provider: "claude", models: [{ id: "sonnet" }] }]);

    // 1. silent/unfinished do NOT clear failureStreakByTaskId (next real failure still reaches threshold=2)
    const tStreak = h.memoryStore.createTask({
      title: "Streak preserved task",
      ownerBotId: h.bot.id,
      status: "in_progress",
      initialLinks: [
        { kind: "agent", targetId: "ag_silent_streak", workspaceId: "ws_1", targetBotId: h.bot.id },
      ],
    });
    const escalatedSpy = vi.spyOn(h.memoryStore, "countTaskRoutingEvents").mockReturnValue(0);
    await escWithTaskService.handleOuterTaskTurnOutcome({
      agentId: "ag_silent_streak",
      workspaceId: "ws_1",
      outcomeKind: "failed",
      stopKind: "failed",
      errorMessage: "real failure #1",
      paseo: mockPaseo as never,
      nowMs: t0,
    });
    expect(
      (
        escWithTaskService as unknown as { failureStreakByTaskId: Map<string, number> }
      ).failureStreakByTaskId.get(tStreak.taskId),
    ).toBe(1);

    await escWithTaskService.handleOuterTaskTurnOutcome({
      agentId: "ag_silent_streak",
      workspaceId: "ws_1",
      outcomeKind: "completed",
      stopKind: "silent",
      paseo: mockPaseo as never,
      nowMs: t0 + 1000,
    });
    await escWithTaskService.handleOuterTaskTurnOutcome({
      agentId: "ag_silent_streak",
      workspaceId: "ws_1",
      outcomeKind: "completed",
      stopKind: "unfinished",
      paseo: mockPaseo as never,
      nowMs: t0 + 2000,
    });
    expect(
      (
        escWithTaskService as unknown as { failureStreakByTaskId: Map<string, number> }
      ).failureStreakByTaskId.get(tStreak.taskId),
    ).toBe(1);
    escalatedSpy.mockRestore();

    // 2. silent/unfinished do NOT recover auto-escalation blocked task
    const tBlocked = h.memoryStore.createTask({
      title: "Blocked on escalation",
      ownerBotId: h.bot.id,
      status: "in_progress",
      initialLinks: [
        {
          kind: "agent",
          targetId: "ag_silent_blocked",
          workspaceId: "ws_1",
          targetBotId: h.bot.id,
        },
      ],
    });
    h.memoryStore.updateTask(tBlocked.taskId, {
      status: "blocked",
      blockedReason: "Auto escalation limit reached.",
      eventKind: "status_changed",
      eventActorKind: "system",
      eventActorId: `bot:${h.bot.id}`,
      eventSummary: "Auto escalation limit reached.",
      eventDetailJson: JSON.stringify({
        routingEvent: "escalation_blocked",
        reason: "max_auto_steps",
      }),
    });
    const recoverSpy = vi.spyOn(h.memoryStore, "recoverAutoEscalationBlockedTask");

    for (const stopKind of ["silent", "unfinished"] as const) {
      await escWithTaskService.handleOuterTaskTurnOutcome({
        agentId: "ag_silent_blocked",
        workspaceId: "ws_1",
        outcomeKind: "completed",
        stopKind,
        paseo: mockPaseo as never,
        nowMs: t0 + 3000,
      });
    }
    expect(recoverSpy).not.toHaveBeenCalled();
    expect(notifyTaskUpdated).not.toHaveBeenCalled();
    expect(h.memoryStore.getTask(tBlocked.taskId)?.status).toBe("blocked");
    recoverSpy.mockRestore();
  });

  it("scopes loop advisor quota per (taskId, sourceAgentId) and skips with low-risk audit without blocking the task", async () => {
    const h = createHarness(tmpDir);
    openCleanups.push(() => {
      h.routingEscalation.dispose();
      h.routingFailover.dispose();
      h.memoryStore.close();
      h.usageLedger.close();
    });

    const task1 = h.memoryStore.createTask({
      title: "Loop advisor quota task 1",
      ownerBotId: h.bot.id,
      status: "in_progress",
    });
    const task2 = h.memoryStore.createTask({
      title: "Loop advisor quota task 2",
      ownerBotId: h.bot.id,
      status: "in_progress",
    });
    let seq = 0;
    const mockPaseo = {
      ...makeSnapshot([{ provider: "claude", models: [{ id: "sonnet" }, { id: "opus" }] }]),
      agents: { ref: () => ({ archive: async () => {} }) },
      workspaces: {
        ref: () => ({
          agents: {
            create: async () => {
              seq += 1;
              return { id: `ag_adv_${seq}` };
            },
          },
        }),
      },
    };

    // 1. (task1, ag_a) gets its first loop advisor
    const firstA = await h.routingEscalation.escalateTask({
      taskId: task1.taskId,
      mode: "advisor",
      trigger: "loop:repeat:read_file:1",
      sourceAgentId: "ag_a",
      workspaceId: "ws_1",
      currentBlocker: "repeated read",
      paseo: mockPaseo as never,
    });
    expect(firstA).toMatchObject({ escalated: true, newAgentId: "ag_adv_1", stepNumber: 1 });

    // 2. (task1, ag_b) has an isolated quota -> ALSO gets its first loop advisor
    const firstB = await h.routingEscalation.escalateTask({
      taskId: task1.taskId,
      mode: "advisor",
      trigger: "loop:repeat:read_file:2",
      sourceAgentId: "ag_b",
      workspaceId: "ws_1",
      currentBlocker: "repeated read on sibling worker",
      paseo: mockPaseo as never,
    });
    expect(firstB).toMatchObject({ escalated: true, newAgentId: "ag_adv_2", stepNumber: 1 });

    // 3. (task2, ag_a) has an isolated quota -> ALSO gets its first loop advisor
    const task2A = await h.routingEscalation.escalateTask({
      taskId: task2.taskId,
      mode: "advisor",
      trigger: "loop:repeat:read_file:3",
      sourceAgentId: "ag_a",
      workspaceId: "ws_1",
      currentBlocker: "repeated read on another task",
      paseo: mockPaseo as never,
    });
    expect(task2A).toMatchObject({ escalated: true, newAgentId: "ag_adv_3", stepNumber: 1 });

    // 4. (task1, ag_a) hitting cap skips with audit: NOT blocked, NO urgent alert
    const secondA = await h.routingEscalation.escalateTask({
      taskId: task1.taskId,
      mode: "advisor",
      trigger: "loop:pingpong:read_file+edit_file",
      sourceAgentId: "ag_a",
      workspaceId: "ws_1",
      currentBlocker: "still looping",
      paseo: mockPaseo as never,
    });
    expect(secondA).toMatchObject({
      escalated: false,
      blocked: false,
      reason: "max_loop_advisor_steps_reached",
    });
    expect(seq).toBe(3);
    expect(h.memoryStore.getTask(task1.taskId)?.status).toBe("in_progress");
    expect(h.memoryStore.countTaskRoutingEvents(task1.taskId, "escalation_blocked")).toBe(0);
    expect(h.memoryStore.countTaskRoutingEvents(task1.taskId, "escalation_skipped")).toBe(1);
    expect(h.sendInAppNotification).not.toHaveBeenCalled();

    const skipAudit = h.usageLedger
      .queryAuditEvents({ limit: 50 })
      .events.find((e) => e.action === "bot.routing.escalation_skipped");
    expect(skipAudit).toMatchObject({
      category: "policy_guard",
      riskLevel: "info",
      agentId: "ag_a",
    });
    expect(
      h.usageLedger
        .queryAuditEvents({ limit: 50 })
        .events.some((e) => e.action === "bot.routing.escalation_blocked"),
    ).toBe(false);

    // 5. Fresh service instance (simulating restart) still enforces persisted quota per (taskId, sourceAgentId)
    const restarted = new RoutingEscalationService({
      botStore: h.botStore,
      memoryStore: h.memoryStore,
      modelRouter: h.modelRouter,
      usageLedger: h.usageLedger,
      botNotifier: h.botNotifier,
      getScheduler: () => h.botScheduler,
      getHostModelRoutingSettings: () => h.hostSettings,
      getHostId: () => "host-1",
    });
    try {
      const afterRestartSkip = await restarted.escalateTask({
        taskId: task1.taskId,
        mode: "advisor",
        trigger: "loop:contract:edit_file",
        sourceAgentId: "ag_a",
        workspaceId: "ws_1",
        currentBlocker: "loop after restart",
        paseo: mockPaseo as never,
      });
      expect(afterRestartSkip).toMatchObject({
        escalated: false,
        blocked: false,
        reason: "max_loop_advisor_steps_reached",
      });
      expect(h.memoryStore.getTask(task1.taskId)?.status).toBe("in_progress");
      expect(seq).toBe(3);

      // Different source agent on task1 still has quota after restart
      const afterRestartC = await restarted.escalateTask({
        taskId: task1.taskId,
        mode: "advisor",
        trigger: "loop:contract:edit_file",
        sourceAgentId: "ag_c",
        workspaceId: "ws_1",
        currentBlocker: "first loop for ag_c",
        paseo: mockPaseo as never,
      });
      expect(afterRestartC).toMatchObject({
        escalated: true,
        newAgentId: "ag_adv_4",
        stepNumber: 1,
      });
    } finally {
      restarted.dispose();
    }
  });

  it("resolves multi-tier catalog entries without legacy tier and supports preset ID escalationTarget", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-esc-target-"));
    const settings = cloneDefaultHostModelRoutingSettings();
    settings.catalog = {
      "prov-a/base": {
        enabled: true,
        family: "alpha",
        tiers: ["standard"],
        caps: { tools: true },
        excludePresets: [],
      },
      "prov-a/heavy": {
        enabled: true,
        family: "alpha",
        tiers: ["max", "plan"],
        caps: { tools: true },
        excludePresets: [],
      },
      "prov-b/peak-model": {
        enabled: true,
        family: "beta",
        tiers: ["max"],
        caps: { tools: true },
        excludePresets: [],
      },
    };
    settings.tierModels = {
      fast: [],
      standard: ["prov-a/base"],
      plan: ["prov-a/heavy"],
      review: [],
      max: ["prov-b/peak-model", "prov-a/heavy"],
    };
    settings.presets.impl = {
      ...settings.presets.impl!,
      escalationTarget: "peak",
    };

    const h = createHarness(dir, { hostSettings: settings });
    openCleanups.push(() => {
      h.routingEscalation.dispose();
      h.routingFailover.dispose();
      h.memoryStore.close();
      h.usageLedger.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const createdProviders: string[] = [];
    const mockPaseo = {
      ...makeSnapshot([
        { provider: "prov-a", models: [{ id: "base" }, { id: "heavy" }] },
        { provider: "prov-b", models: [{ id: "peak-model" }] },
      ]),
      workspaces: {
        ref: () => ({
          agents: {
            create: async (req: { config: { provider: string } }) => {
              createdProviders.push(req.config.provider);
              return { id: `ag_esc_${createdProviders.length}` };
            },
          },
        }),
      },
    };

    // 1. Preset ID escalationTarget="peak" resolves via hostSettings.presets.peak (tier="max")
    h.modelRouter.registerActiveRouting(
      "ag_base_1",
      makeRoutingMeta({ presetId: "impl", tier: "standard", actualProvider: "prov-a/base" }),
    );
    const t1 = h.memoryStore.createTask({
      title: "Escalate via preset target",
      ownerBotId: h.bot.id,
      status: "in_progress",
      initialLinks: [
        { kind: "agent", targetId: "ag_base_1", workspaceId: "ws_1", targetBotId: h.bot.id },
      ],
    });
    const resPreset = await h.routingEscalation.escalateTask({
      taskId: t1.taskId,
      mode: "advisor",
      trigger: "manual_tool",
      sourceAgentId: "ag_base_1",
      sourceProvider: "prov-a/base",
      workspaceId: "ws_1",
      currentBlocker: "needs peak advisor",
      paseo: mockPaseo as never,
    });
    expect(resPreset.escalated).toBe(true);
    expect(createdProviders[0]).toBe("prov-b/peak-model");

    // 2. Explicit provider/model target resolves tier via tiers[] without legacy catalog.tier
    const t2 = h.memoryStore.createTask({
      title: "Escalate via multi-tier catalog spec",
      ownerBotId: h.bot.id,
      status: "in_progress",
      initialLinks: [
        { kind: "agent", targetId: "ag_base_2", workspaceId: "ws_1", targetBotId: h.bot.id },
      ],
    });
    const resSpec = await h.routingEscalation.escalateTask({
      taskId: t2.taskId,
      mode: "advisor",
      trigger: "manual_tool",
      sourceAgentId: "ag_base_2",
      sourceProvider: "prov-a/base",
      explicitTargetProvider: "prov-a/heavy",
      workspaceId: "ws_1",
      currentBlocker: "needs heavy spec",
      paseo: mockPaseo as never,
    });
    expect(resSpec.escalated).toBe(true);
    expect(createdProviders[1]).toBe("prov-a/heavy");

    // 3. Preset ID escalationTarget respects bot.routingPolicy.presetOverrides[presetId].tier
    h.botStore.upsertBot({
      ...h.bot,
      routingPolicy: {
        ...h.bot.routingPolicy,
        presetOverrides: {
          peak: {
            tier: "plan",
          },
        },
      },
    });
    h.modelRouter.registerActiveRouting(
      "ag_base_3",
      makeRoutingMeta({ presetId: "impl", tier: "standard", actualProvider: "prov-a/base" }),
    );
    const t3 = h.memoryStore.createTask({
      title: "Escalate respecting bot preset override",
      ownerBotId: h.bot.id,
      status: "in_progress",
      initialLinks: [
        { kind: "agent", targetId: "ag_base_3", workspaceId: "ws_1", targetBotId: h.bot.id },
      ],
    });
    const resBotOverride = await h.routingEscalation.escalateTask({
      taskId: t3.taskId,
      mode: "advisor",
      trigger: "manual_tool",
      sourceAgentId: "ag_base_3",
      sourceProvider: "prov-a/base",
      workspaceId: "ws_1",
      currentBlocker: "needs overridden peak tier (plan)",
      paseo: mockPaseo as never,
    });
    expect(resBotOverride.escalated).toBe(true);
    expect(createdProviders[2]).toBe("prov-a/heavy");
  });
});
