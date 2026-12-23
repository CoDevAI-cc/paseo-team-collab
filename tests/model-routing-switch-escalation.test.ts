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
          modes: e.modes ?? [{ id: "auto", isUnattended: true }],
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
      "claude/haiku": { family: "anthropic", tier: "fast", caps: { tools: true } },
      "claude/sonnet": { family: "anthropic", tier: "standard", caps: { tools: true } },
      "claude/opus": { family: "anthropic", tier: "plan", caps: { tools: true } },
      "claude/opus-max": { family: "anthropic", tier: "max", caps: { tools: true } },
      "codex/gpt-5": { family: "openai", tier: "standard", caps: { tools: true } },
      "codex/gpt-5-pro": { family: "openai", tier: "max", caps: { tools: true } },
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
});
