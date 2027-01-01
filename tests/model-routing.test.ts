// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginCleanup, SettingsDefinition } from "@getpaseo/plugin";
import type {
  PluginHookContext,
  PluginHookPayload,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import contribute from "../index.server.js";
import { BotDelegationCoordinator } from "../server/bot-delegation.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotStore } from "../server/bot-store.js";
import { createBotBuiltinTools } from "../server/bot-tools.js";
import {
  applyDispatchOpenBeforeGuard,
  beginDispatchToolCallTurn,
  clearDispatchToolCallBudget,
  DISPATCH_LEAF_STRIPPED_TOOLS,
  evaluateReadonlyDispatchPermissionGuard,
  extractObservedToolCallCountFromSnapshot,
  isStrictlyReadonlyShellCommand,
  recordObservedTurnToolCalls,
} from "../server/dispatch-guards.js";
import {
  adaptProviderParams,
  matchesHighRiskPaths,
  ModelRouter,
  RepoTeamCollabConfigLoader,
  sanitizeLazyToolConfig,
} from "../server/model-router.js";
import { SecretStore } from "../server/secret-store.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  bumpRoutingTier,
  cloneDefaultHostModelRoutingSettings,
  DEFAULT_HOST_MODEL_ROUTING_SETTINGS,
  DEFAULT_TEAM_COLLAB_SETTINGS,
  evaluateUnattendedChildModeGuard,
  formatRoutingDecisionSummary,
  NOOP_BUDGET_ROUTING_ADVISOR,
  parseAgentRoutingMetadata,
  TEAM_COLLAB_DISPATCH_LEAF_ENV,
  TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY,
  TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY,
  TEAM_COLLAB_ROUTING_META_KEY,
  teamCollabSettings,
  TeamCollabSettingsSchema,
  type AgentRoutingMetadata,
  type BudgetRoutingAdvisor,
  type HostModelRoutingSettings,
} from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

function makePermissionPayload(params: {
  id?: string;
  agentId: string;
  workspaceId?: string;
  cwd?: string;
  kind?: string;
  name?: string;
  command?: string;
  detail?: Record<string, unknown>;
  input?: Record<string, unknown> | string;
  metadata?: Record<string, unknown>;
}): PluginHookPayload<"agent.permission.before"> {
  let detail: Record<string, unknown> | undefined = params.detail;
  if (!detail && params.command !== undefined) {
    detail = { type: "shell", command: params.command };
  }
  return {
    agent: {
      id: params.agentId,
      workspaceId: params.workspaceId ?? "ws_1",
      parentAgentId: "ag_parent",
      provider: "claude",
      cwd: params.cwd ?? "/tmp/repo",
      title: "Worker",
      background: false,
      metadata: params.metadata ?? {},
    },
    request: {
      id: params.id ?? "perm_1",
      kind: (params.kind ?? "tool") as "tool",
      name: params.name ?? "bash",
      ...(detail ? { detail } : {}),
      ...(params.input !== undefined ? { input: params.input } : {}),
    },
  } as unknown as PluginHookPayload<"agent.permission.before">;
}

function makeRoutingMetadata(overrides: Partial<AgentRoutingMetadata> = {}): AgentRoutingMetadata {
  return {
    presetId: "review",
    tier: "review",
    plannedProvider: "codex/gpt-5",
    actualProvider: "codex/gpt-5",
    providerFamily: "openai",
    readonly: true,
    leaf: true,
    heterogeneous: true,
    heterogeneousDegraded: false,
    fallbackUsed: false,
    reason: "profile:review",
    triggerSource: "dispatch",
    risk: "normal",
    decidedAt: "2026-12-23T00:00:00.000Z",
    ...overrides,
  };
}

function createMockServer(options?: { blockingPermission?: boolean }) {
  const registeredHooks = new Map<string, Array<(payload: unknown, ctx: unknown) => unknown>>();
  const pendingReads: Promise<unknown>[] = [];

  const server: PluginServerContext = {
    registerSettings(definition: SettingsDefinition) {
      return {
        read: () => {
          const p = Promise.resolve({
            status: "ready" as const,
            revision: "rev_1",
            values: definition.schema.parse(DEFAULT_TEAM_COLLAB_SETTINGS),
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
    ...(options?.blockingPermission ? { registerAccessAuthenticator: () => () => {} } : {}),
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

describe("unified dispatch & dynamic model routing (PR-1)", () => {
  let tmpDir: string;
  let teardown: PluginCleanup | undefined;
  let usageLedger: UsageLedger | undefined;
  let memoryStore: BotMemoryStore | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-model-routing-"));
    teardown = undefined;
    usageLedger = undefined;
    memoryStore = undefined;
  });

  afterEach(async () => {
    if (typeof teardown === "function") {
      await teardown();
      teardown = undefined;
    }
    memoryStore?.close();
    usageLedger?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("1. keeps teamCollabSettings at version=1, defaults corrupt modelRouting safely, and generates JSON Schema", () => {
    expect(teamCollabSettings.version).toBe(1);
    expect(teamCollabSettings.schema.parse({}).modelRouting).toEqual(
      DEFAULT_HOST_MODEL_ROUTING_SETTINGS,
    );

    const parsed = TeamCollabSettingsSchema.parse({
      retentionDays: 45,
      modelRouting: {
        enabled: "not-a-bool",
        catalog: {
          "claude/sonnet": { family: "anthropic", tier: "bogus", caps: { vision: "yes" } },
        },
        triggerRules: {
          scheduledTier: "future-tier",
          backgroundTier: "standard",
          highRiskBumpOneTier: "bad",
        },
        circuitBreaker: { failureThreshold: 0, cooldownSec: -5, quotaMaxCooldownSec: 999999 },
        escalation: {
          maxAutoStepsPerTask: -1,
          failureStreakThreshold: 50,
          loopDefaultMode: "invalid",
          outerFailureDefaultMode: "advisor",
        },
        allowHeterogeneousDegradation: "no",
        autoRolloverPrimaryThreads: 42,
      },
    });

    expect(parsed.retentionDays).toBe(45);
    expect(parsed.modelRouting.enabled).toBe(true);
    expect(parsed.modelRouting.catalog["claude/sonnet"]).toEqual({
      enabled: true,
      family: "anthropic",
      tier: undefined,
      caps: { vision: undefined },
      excludePresets: [],
    });
    expect(parsed.modelRouting.triggerRules).toEqual({
      scheduledTier: "fast",
      backgroundTier: "standard",
      highRiskBumpOneTier: true,
    });
    expect(parsed.modelRouting.circuitBreaker).toEqual({
      failureThreshold: 2,
      cooldownSec: 300,
      quotaMaxCooldownSec: 1800,
    });
    expect(parsed.modelRouting.escalation).toEqual({
      maxAutoStepsPerTask: 1,
      failureStreakThreshold: 2,
      loopDefaultMode: "advisor",
      outerFailureDefaultMode: "advisor",
    });
    expect(parsed.modelRouting.allowHeterogeneousDegradation).toBe(true);
    expect(parsed.modelRouting.autoRolloverPrimaryThreads).toBe(true);

    const jsonSchema = z.toJSONSchema(teamCollabSettings.schema);
    expect(jsonSchema).toMatchObject({
      type: "object",
      properties: expect.objectContaining({
        modelRouting: expect.any(Object),
      }),
    });
  });

  it("2. never drops a Bot when routingPolicy or nested overrides are corrupt and clears explicitly with null", async () => {
    const botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    const secretStore = new SecretStore({ dataDir: tmpDir });
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "test-host",
      getRosterMembers: () => [
        { id: "alex", name: "Alex", email: "alex@acme.example", teams: [], enabled: true },
      ],
    });

    const baseBot = makeBotDefinition({ id: "corrupt-policy-bot", ownerMemberId: "alex" });
    botStore.writeRegistry(
      [
        {
          ...baseBot,
          routingPolicy: "totally-corrupt" as never,
        },
        {
          ...makeBotDefinition({ id: "partial-override-bot", ownerMemberId: "alex" }),
          routingPolicy: {
            defaultPresetId: "review",
            presetOverrides: {
              badEntry: 123 as never,
              review: {
                tier: "invalid-tier" as never,
                primary: "codex/gpt-5",
                firstByteTimeoutSec: 99999 as never,
              },
            },
            escalationEnabled: "yes" as never,
          } as never,
        },
      ],
      [],
    );

    const listed = botStore.listBots();
    expect(listed.map((b) => b.id).sort()).toEqual(["corrupt-policy-bot", "partial-override-bot"]);
    expect(botStore.getBot("corrupt-policy-bot")?.routingPolicy).toBeUndefined();
    const partial = botStore.getBot("partial-override-bot");
    expect(partial?.routingPolicy?.defaultPresetId).toBe("review");
    expect(partial?.routingPolicy?.presetOverrides?.badEntry).toBeUndefined();
    expect(partial?.routingPolicy?.presetOverrides?.review).toEqual({
      tier: undefined,
      primary: "codex/gpt-5",
      firstByteTimeoutSec: undefined,
    });
    expect(partial?.routingPolicy?.escalationEnabled).toBeUndefined();

    // Explicit null clear via BotStore.setBotRoutingPolicy
    const clearedStore = botStore.setBotRoutingPolicy("partial-override-bot", null);
    expect("routingPolicy" in (clearedStore ?? {})).toBe(false);
    expect(botStore.getBot("partial-override-bot")?.routingPolicy).toBeUndefined();

    // Set and clear via BotRuntime.updateBot
    await runtime.updateBot(
      {
        botId: "corrupt-policy-bot",
        actorMemberId: "alex",
        routingPolicy: { defaultPresetId: "peak", escalationEnabled: true },
      },
      null,
    );
    expect(botStore.getBot("corrupt-policy-bot")?.routingPolicy?.defaultPresetId).toBe("peak");

    await runtime.updateBot(
      {
        botId: "corrupt-policy-bot",
        actorMemberId: "alex",
        routingPolicy: null,
      },
      null,
    );
    const afterClear = botStore.getBot("corrupt-policy-bot");
    expect(afterClear?.routingPolicy).toBeUndefined();
    expect("routingPolicy" in (afterClear ?? {})).toBe(false);
  });

  it("3. caches repo config by cwd+mtimeMs, ignores missing/corrupt JSON, rejects traversal, and bumps high-risk tier", async () => {
    const repoRoot = path.join(tmpDir, "repo-cfg");
    const subDir = path.join(repoRoot, "src", "auth");
    const paseoDir = path.join(repoRoot, ".paseo");
    fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });

    const loader = new RepoTeamCollabConfigLoader();
    expect(loader.load(subDir)).toBeNull();

    fs.mkdirSync(paseoDir, { recursive: true });
    const cfgPath = path.join(paseoDir, "team-collab.json");
    fs.writeFileSync(cfgPath, "{not-valid-json", "utf8");
    expect(loader.load(subDir)).toBeNull();

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        reviewGateMode: "strict",
        docsFocus: ["docs/security.md"],
        highRiskPaths: ["src/auth/**", "packages/protocol"],
      }),
      "utf8",
    );
    const futureTime1 = new Date(Date.now() + 2_000);
    fs.utimesSync(cfgPath, futureTime1, futureTime1);

    const cfg1 = loader.load(subDir);
    expect(cfg1).toEqual({
      reviewGateMode: "strict",
      docsFocus: ["docs/security.md"],
      highRiskPaths: ["src/auth/**", "packages/protocol"],
    });
    const readCountAfterFirst = loader.fileReadCount;
    expect(loader.load(subDir)).toEqual(cfg1);
    expect(loader.fileReadCount).toBe(readCountAfterFirst);

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        reviewGateMode: "risk-based",
        highRiskPaths: ["src/auth/**"],
      }),
      "utf8",
    );
    const futureTime2 = new Date(Date.now() + 5_000);
    fs.utimesSync(cfgPath, futureTime2, futureTime2);
    const cfg2 = loader.load(subDir);
    expect(cfg2?.reviewGateMode).toBe("risk-based");
    expect(loader.fileReadCount).toBe(readCountAfterFirst + 1);

    // Reject traversal / null bytes
    expect(matchesHighRiskPaths(["../secret.ts", "src/auth\0/x.ts"], ["src/auth/**"])).toEqual([]);
    expect(matchesHighRiskPaths(["src/auth/login.ts"], ["src/auth/**"])).toEqual([
      "src/auth/login.ts",
    ]);

    // H-1: linear/DP glob matcher resists ReDoS and keeps glob semantics
    const redosStart = performance.now();
    const redosRes = matchesHighRiskPaths(["a".repeat(400)], [`${"*".repeat(50)}z`]);
    const redosElapsedMs = performance.now() - redosStart;
    expect(redosRes).toEqual([]);
    expect(redosElapsedMs).toBeLessThan(50);

    const altStart = performance.now();
    expect(matchesHighRiskPaths(["a".repeat(400)], [`${"*a".repeat(25)}z`])).toEqual([]);
    expect(performance.now() - altStart).toBeLessThan(50);

    // Oversized targets (>512 chars) are skipped safely
    expect(matchesHighRiskPaths([`src/auth/${"a".repeat(520)}.ts`], ["src/auth/**"])).toEqual([]);
    // Glob semantics: **/, *, ?
    expect(matchesHighRiskPaths(["src/login.ts"], ["src/**/login.ts"])).toEqual(["src/login.ts"]);
    expect(matchesHighRiskPaths(["src/a/b/login.ts"], ["src/**/login.ts"])).toEqual([
      "src/a/b/login.ts",
    ]);
    expect(matchesHighRiskPaths(["src/xlogin.ts"], ["src/**/login.ts"])).toEqual([]);
    expect(matchesHighRiskPaths(["src/a/b.ts"], ["src/*.ts"])).toEqual([]);
    expect(matchesHighRiskPaths(["a/x.ts"], ["a/?.ts"])).toEqual(["a/x.ts"]);
    expect(matchesHighRiskPaths(["a/xy.ts"], ["a/?.ts"])).toEqual([]);
    expect(bumpRoutingTier("fast", 1)).toBe("standard");
    expect(bumpRoutingTier("standard", 1)).toBe("plan");
    expect(bumpRoutingTier("plan", 1)).toBe("max");
    expect(bumpRoutingTier("review", 1)).toBe("max");
    expect(bumpRoutingTier("max", 1)).toBe("max");

    const settings = cloneDefaultHostModelRoutingSettings();
    settings.presets.impl!.primary = "claude/sonnet";
    settings.presets.plan!.primary = "claude/opus";
    const router = new ModelRouter({
      getHostModelRoutingSettings: () => settings,
      repoConfigLoader: loader,
    });
    const res = await router.resolve({
      bot: makeBotDefinition(),
      cwd: subDir,
      targetPaths: ["src/auth/session.ts"],
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.decision.tier).toBe("plan");
      expect(res.decision.actualProvider).toBe("claude/opus");
      expect(res.decision.reason).toContain("high_risk_path_bump:plan");
    }
  });

  it("4. ProviderParamAdapter strips modeId on pi, maps/strips unsupported thinkingOptionId, and preserves unattended guard", () => {
    const catalog = [
      {
        provider: "claude",
        available: true,
        models: ["sonnet", "haiku"],
        modelOptions: [
          {
            id: "sonnet",
            defaultThinkingOptionId: "medium",
            thinkingOptions: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium", isDefault: true },
            ],
          },
          {
            id: "haiku",
            thinkingOptions: [],
          },
        ],
      },
      {
        provider: "pi",
        available: true,
        models: ["pi-fast"],
        modelOptions: [{ id: "pi-fast", thinkingOptions: [] }],
      },
    ];

    const piAdapted = adaptProviderParams({
      providerSpec: "pi/pi-fast",
      requestedModeId: "auto",
      requestedThinkingOptionId: "xhigh",
      writePolicy: "safe-auto",
      unattendedGuardAction: "coerce",
      catalog,
      modeCapabilities: { modes: [], defaultModeId: null },
    });
    expect(piAdapted.modeId).toBeUndefined();
    expect(piAdapted.modeCandidates).toEqual([undefined]);
    expect(piAdapted.modeStripped).toBe(true);
    expect(piAdapted.thinkingOptionId).toBeUndefined();
    expect(piAdapted.thinkingStripped).toBe(true);

    const mappedThinking = adaptProviderParams({
      providerSpec: "claude/sonnet",
      requestedModeId: "plan",
      requestedThinkingOptionId: "xhigh",
      writePolicy: "safe-auto",
      unattendedGuardAction: "coerce",
      catalog,
      modeCapabilities: {
        modes: [
          { id: "plan", isUnattended: false },
          { id: "full-access", isUnattended: true },
        ],
        defaultModeId: "plan",
      },
    });
    expect(mappedThinking.modeId).toBe("full-access");
    expect(mappedThinking.modeGuard.outcome).toBe("coerce");
    expect(mappedThinking.thinkingOptionId).toBe("medium");
    expect(mappedThinking.thinkingMappedFrom).toBe("xhigh");

    const blocked = adaptProviderParams({
      providerSpec: "claude/sonnet",
      requestedModeId: "plan",
      writePolicy: "safe-auto",
      unattendedGuardAction: "block",
      catalog,
      modeCapabilities: {
        modes: [{ id: "plan", isUnattended: false }],
        defaultModeId: "plan",
      },
    });
    expect(blocked.modeGuard.outcome).toBe("block");
  });

  it("5. ModelRouter handles compact+expanded snapshots, TTL cache without caching failures, precedence, caps, heterogeneous review & degradation, and BudgetRoutingAdvisor", async () => {
    const settings: HostModelRoutingSettings = cloneDefaultHostModelRoutingSettings();
    settings.catalog = {
      "claude/opus": {
        enabled: true,
        family: "anthropic",
        tier: "plan",
        caps: { tools: true, longContext: true },
        excludePresets: [],
      },
      "claude/sonnet": {
        enabled: true,
        family: "anthropic",
        tier: "standard",
        caps: { tools: true, vision: false },
        excludePresets: [],
      },
      "codex/gpt-5": {
        enabled: true,
        family: "openai",
        tier: "review",
        caps: { tools: true, vision: true },
        excludePresets: [],
      },
      "gemini/flash": {
        enabled: true,
        family: "google",
        tier: "fast",
        caps: { tools: true, vision: true },
        excludePresets: [],
      },
    };
    settings.presets.review = {
      ...settings.presets.review!,
      primary: "claude/opus",
      fallbackChain: [{ provider: "codex/gpt-5", strategy: "peer_first" }],
    };
    settings.presets.scheduled = {
      ...settings.presets.scheduled!,
      primary: "gemini/flash",
    };

    const compactSnapFn = vi.fn().mockResolvedValue({
      entries: [],
      compactSnapshot: {
        thinkingSets: [
          {
            defaultOptionId: "high",
            options: [{ id: "high", label: "High", isDefault: true }],
          },
        ],
        entries: [
          {
            provider: "claude",
            enabled: true,
            status: "ready",
            modes: [
              { id: "plan", isUnattended: false },
              { id: "auto", isUnattended: true },
            ],
            models: [{ id: "opus", thinkingSet: 0 }, { id: "sonnet" }],
          },
          {
            provider: "codex",
            enabled: true,
            status: "ready",
            modes: [
              { id: "read-only", isReadonly: true },
              { id: "full-access", isUnattended: true },
            ],
            models: [{ id: "gpt-5", thinkingSet: 0 }],
          },
          {
            provider: "gemini",
            enabled: true,
            status: "ready",
            modes: [
              { id: "plan", isUnattended: false },
              { id: "auto", isUnattended: true },
            ],
            models: [{ id: "flash" }],
          },
        ],
      },
    });
    const compactPaseo = { providers: { snapshot: compactSnapFn } };

    let currentSettings = settings;
    const router = new ModelRouter({
      getHostModelRoutingSettings: () => currentSettings,
      snapshotTtlMs: 30_000,
      snapshotTimeoutMs: 2_000,
    });

    // Heterogeneous review picks codex/gpt-5 (openai) when producer is claude/sonnet (anthropic)
    const heteroRes = await router.resolve({
      bot: makeBotDefinition({
        routingPolicy: {
          defaultPresetId: "scheduled",
          presetOverrides: { review: { thinkingOptionId: "high" } },
        },
      }),
      paseo: compactPaseo,
      profile: "review",
      producerProvider: "claude/sonnet",
    });
    expect(heteroRes.ok).toBe(true);
    if (heteroRes.ok) {
      expect(heteroRes.decision.actualProvider).toBe("codex/gpt-5");
      expect(heteroRes.decision.thinkingOptionId).toBe("high");
      expect(heteroRes.decision.heterogeneousDegraded).toBe(false);
      expect(heteroRes.decision.fallbackUsed).toBe(true);
    }

    // Second call hits 30s TTL cache
    const scheduledRes = await router.resolve({
      bot: makeBotDefinition({ routingPolicy: { defaultPresetId: "impl" } }),
      paseo: compactPaseo,
      triggerSource: "scheduled",
    });
    expect(scheduledRes.ok).toBe(true);
    if (scheduledRes.ok) {
      expect(scheduledRes.decision.presetId).toBe("scheduled");
      expect(scheduledRes.decision.actualProvider).toBe("gemini/flash");
    }
    expect(compactSnapFn).toHaveBeenCalledTimes(1);

    // Failed/timed-out snapshots are NOT cached
    const flakySnapFn = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({
        entries: [
          {
            provider: "claude",
            enabled: true,
            status: "ready",
            modes: [
              { id: "plan", isUnattended: false },
              { id: "auto", isUnattended: true },
            ],
            models: [{ id: "opus" }],
          },
          {
            provider: "codex",
            enabled: false,
            status: "unavailable",
            modes: [],
            models: [{ id: "gpt-5" }],
          },
        ],
      });
    const flakyPaseo = { providers: { snapshot: flakySnapFn } };
    const sameFamilyBot = makeBotDefinition({ provider: "claude", model: "sonnet" });
    await router.resolve({
      bot: sameFamilyBot,
      paseo: flakyPaseo,
      profile: "review",
      producerProvider: "claude/sonnet",
    });
    const degradedRes = await router.resolve({
      bot: sameFamilyBot,
      paseo: flakyPaseo,
      profile: "review",
      producerProvider: "claude/sonnet",
    });
    expect(flakySnapFn).toHaveBeenCalledTimes(2);
    expect(degradedRes.ok).toBe(true);
    if (degradedRes.ok) {
      expect(degradedRes.decision.heterogeneousDegraded).toBe(true);
      expect(degradedRes.decision.reason).toContain("heterogeneous_degraded");
      expect(degradedRes.summary).toContain("heterogeneous_degraded");
      expect(formatRoutingDecisionSummary(degradedRes.decision)).toContain(
        "heterogeneous_degraded",
      );
    }

    // Strict heterogeneous block when allowHeterogeneousDegradation=false
    currentSettings = { ...settings, allowHeterogeneousDegradation: false };
    const strictBlocked = await router.resolve({
      bot: sameFamilyBot,
      paseo: flakyPaseo,
      profile: "review",
      producerProvider: "claude/sonnet",
    });
    expect(strictBlocked).toMatchObject({ ok: false, reason: "heterogeneous_unavailable" });

    // Capability hard filter
    currentSettings = {
      ...settings,
      presets: {
        ...settings.presets,
        impl: {
          ...settings.presets.impl!,
          primary: "claude/sonnet",
          fallbackChain: [{ provider: "codex/gpt-5", strategy: "peer_first" }],
        },
      },
    };
    const capRes = await router.resolve({
      bot: sameFamilyBot,
      paseo: compactPaseo,
      profile: "impl",
      requiredCaps: ["vision"],
    });
    expect(capRes.ok).toBe(true);
    if (capRes.ok) {
      expect(capRes.decision.actualProvider).toBe("codex/gpt-5");
      expect(capRes.decision.fallbackUsed).toBe(true);
    }
    currentSettings = {
      ...settings,
      presets: {
        ...settings.presets,
        impl: { ...settings.presets.impl!, primary: "claude/sonnet", fallbackChain: [] },
      },
      catalog: {
        "claude/sonnet": {
          enabled: true,
          family: "anthropic",
          tier: "standard",
          caps: { tools: true, vision: false },
          excludePresets: [],
        },
      },
    };
    const capBlocked = await router.resolve({
      bot: makeBotDefinition({ provider: "claude", model: "sonnet" }),
      paseo: {
        providers: {
          snapshot: async () => ({
            entries: [
              { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
            ],
          }),
        },
      },
      profile: "impl",
      requiredCaps: ["vision"],
    });
    expect(capBlocked).toMatchObject({ ok: false, reason: "capability_unavailable" });

    // BudgetRoutingAdvisor: Noop keeps tier; custom mock downgrades tier
    expect(
      NOOP_BUDGET_ROUTING_ADVISOR.evaluate({
        botId: "b1",
        triggerSource: "dispatch",
        dailySpentUsd: 10,
        dailyBudgetUsd: 5,
        requestedTier: "plan",
        isEscalation: false,
      }),
    ).toEqual({ forbidEscalation: false });

    const customAdvisor: BudgetRoutingAdvisor = {
      evaluate: () => ({ downgradeToTier: "fast", forbidEscalation: true, reason: "near_cap" }),
    };
    const budgetRouter = new ModelRouter({
      getHostModelRoutingSettings: () => settings,
      budgetAdvisor: customAdvisor,
    });
    const budgetRes = await budgetRouter.resolve({
      bot: makeBotDefinition(),
      paseo: compactPaseo,
      profile: "plan",
      dailySpentUsd: 4.9,
    });
    expect(budgetRes.ok).toBe(true);
    if (budgetRes.ok) {
      expect(budgetRes.decision.tier).toBe("fast");
      expect(budgetRes.decision.actualProvider).toBe("gemini/flash");
      expect(budgetRes.decision.reason).toContain("budget_downgrade:fast");
    }

    // M-2: heterogeneous check without producer emits explicit marker
    const noProducerRes = await router.resolve({
      bot: makeBotDefinition(),
      paseo: compactPaseo,
      profile: "review",
    });
    expect(noProducerRes.ok).toBe(true);
    if (noProducerRes.ok) {
      expect(noProducerRes.decision.reason).toContain("heterogeneous_skipped:no_producer");
    }

    // L-5: unknown explicit profile emits explicit marker
    const unknownProfileRes = await router.resolve({
      bot: makeBotDefinition(),
      paseo: compactPaseo,
      profile: "custom-unknown",
    });
    expect(unknownProfileRes.ok).toBe(true);
    if (unknownProfileRes.ok) {
      expect(unknownProfileRes.decision.reason).toContain("unknown_profile:custom-unknown");
    }

    // L-1: throwing BudgetRoutingAdvisor fails safe without crashing resolve()
    const throwingAdvisorRouter = new ModelRouter({
      getHostModelRoutingSettings: () => settings,
      budgetAdvisor: {
        evaluate: () => {
          throw new Error("advisor exploded");
        },
      },
    });
    const safeRes = await throwingAdvisorRouter.resolve({
      bot: makeBotDefinition(),
      paseo: compactPaseo,
      profile: "impl",
    });
    expect(safeRes.ok).toBe(true);

    // L-2: BudgetRoutingAdvisor downgradeToTier never bumps tier upward
    const buggyAdvisorRouter = new ModelRouter({
      getHostModelRoutingSettings: () => settings,
      budgetAdvisor: {
        evaluate: () => ({ downgradeToTier: "max", forbidEscalation: false }),
      },
    });
    const noBumpRes = await buggyAdvisorRouter.resolve({
      bot: makeBotDefinition(),
      paseo: compactPaseo,
      profile: "impl",
    });
    expect(noBumpRes.ok).toBe(true);
    if (noBumpRes.ok) {
      expect(noBumpRes.decision.tier).toBe("standard");
      expect(noBumpRes.decision.reason).not.toContain("budget_downgrade");
    }
  });

  it("6. enforces Scheme B leaf isolation, tool stripping, nested dispatch refusal, and LAZY_TOOL_CONFIG sanitization", async () => {
    expect(sanitizeLazyToolConfig("review.yaml")).toEqual({ ok: true, value: "review.yaml" });
    expect(sanitizeLazyToolConfig("profiles/review.yaml")).toEqual({
      ok: true,
      value: "profiles/review.yaml",
    });
    expect(sanitizeLazyToolConfig("../evil.yaml").ok).toBe(false);
    expect(sanitizeLazyToolConfig("/etc/passwd").ok).toBe(false);
    expect(sanitizeLazyToolConfig("bad\0.yaml").ok).toBe(false);
    expect(sanitizeLazyToolConfig("bad\n.yaml").ok).toBe(false);
    expect(sanitizeLazyToolConfig("review.yaml; rm -rf /").ok).toBe(false);
    expect(sanitizeLazyToolConfig("   ").ok).toBe(false);

    const botStore = new BotStore({ dataDir: tmpDir });
    usageLedger = new UsageLedger({ dataDir: tmpDir });
    const router = new ModelRouter();
    const repoRoot = path.join(tmpDir, "guidance-repo");
    fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, ".paseo"), { recursive: true });
    fs.writeFileSync(
      path.join(repoRoot, ".paseo", "team-collab.json"),
      JSON.stringify({ reviewGateMode: "strict", docsFocus: ["CODING_STANDARDS.md"] }),
      "utf8",
    );

    const routingMeta = makeRoutingMetadata({
      leaf: true,
      readonly: true,
      lazyToolConfig: "profiles/review.yaml",
    });
    const openResult = applyDispatchOpenBeforeGuard({
      request: {
        agentId: "ag_leaf_1",
        cwd: repoRoot,
        workspaceId: "ws_1",
        purpose: "interactive",
        metadata: { [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(routingMeta) },
        env: {} as Record<string, string>,
        tools: [
          ...Array.from(DISPATCH_LEAF_STRIPPED_TOOLS).map((name) => ({ name })),
          { name: "read_file" },
        ],
        appendSystemPrompt: [],
      },
      modelRouter: router,
      usageLedger,
    });

    expect(openResult).toBeDefined();
    expect(DISPATCH_LEAF_STRIPPED_TOOLS.has("invoke_subagent")).toBe(true);
    expect(DISPATCH_LEAF_STRIPPED_TOOLS.has("define_subagent")).toBe(true);
    expect(DISPATCH_LEAF_STRIPPED_TOOLS.has("swarm")).toBe(true);
    expect(DISPATCH_LEAF_STRIPPED_TOOLS.has("run_workflow")).toBe(true);
    expect(openResult?.env?.[TEAM_COLLAB_DISPATCH_LEAF_ENV]).toBe("1");
    expect(openResult?.env?.LAZY_TOOL_CONFIG).toBe("profiles/review.yaml");
    expect(openResult?.tools?.map((t) => t.name)).toEqual(["read_file"]);
    const appendedPrompt = openResult?.appendSystemPrompt?.join("\n") ?? "";

    // Readonly guard strips write tools even when leaf is false
    const readonlyOnlyResult = applyDispatchOpenBeforeGuard({
      request: {
        agentId: "ag_ro_strip_1",
        cwd: repoRoot,
        workspaceId: "ws_1",
        purpose: "interactive",
        metadata: {
          [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(
            makeRoutingMetadata({ leaf: false, readonly: true }),
          ),
        },
        env: {} as Record<string, string>,
        tools: [{ name: "read_file" }, { name: "write_file" }, { name: "edit_file" }],
        appendSystemPrompt: [],
      },
      modelRouter: router,
      usageLedger,
    });
    expect(readonlyOnlyResult?.tools?.map((t) => t.name)).toEqual(["read_file"]);
    expect(readonlyOnlyResult?.appendSystemPrompt?.join("\n") ?? "").toContain(
      "[Read-Only Dispatch Guard]",
    );
    expect(appendedPrompt).toContain("[Repo Team Collab Guidance]");
    expect(appendedPrompt).toContain("[Leaf Dispatch Guard]");
    for (const forbiddenTool of [
      "bot_dispatch_agent",
      "create_agent",
      "invoke_subagent",
      "define_subagent",
      "swarm",
      "run_workflow",
    ]) {
      expect(appendedPrompt).toContain(forbiddenTool);
    }
    expect(appendedPrompt).toContain("[Read-Only Dispatch Guard]");

    const leafNoPromptResult = applyDispatchOpenBeforeGuard({
      request: {
        agentId: "ag_leaf_no_prompt",
        cwd: repoRoot,
        workspaceId: "ws_1",
        purpose: "interactive",
        metadata: { [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(routingMeta) },
        env: {} as Record<string, string>,
        tools: [{ name: "invoke_subagent" }, { name: "swarm" }, { name: "read_file" }],
        appendSystemPrompt: [],
        capabilities: { appendSystemPrompt: false },
      },
      modelRouter: router,
      usageLedger,
    });
    expect(leafNoPromptResult?.tools?.map((t) => t.name)).toEqual(["read_file"]);
    expect(leafNoPromptResult?.appendSystemPrompt).toEqual([]);

    const leafAudits = usageLedger
      .queryAuditEvents({ category: "policy_guard", limit: 20 })
      .events.filter((e) => e.action === "bot.dispatch.leaf_blocked");
    expect(leafAudits.length).toBeGreaterThanOrEqual(1);

    // Nested bot_dispatch_agent refused for both send and create
    const bot = botStore.upsertBot(
      makeBotDefinition({ id: "leaf-test-bot", ownerMemberId: "alex" }),
    );
    const tools = createBotBuiltinTools({
      bot,
      hostId: "test-host",
      botStore,
      usageLedger,
      modelRouter: router,
    });
    const dispatchTool = tools.find((t) => t.name === "bot_dispatch_agent")!;
    const leafCtx = {
      agent: { id: "ag_leaf_1", env: { [TEAM_COLLAB_DISPATCH_LEAF_ENV]: "1" } },
      paseo: {},
      signal: new AbortController().signal,
    } as unknown as Parameters<typeof dispatchTool.execute>[1];

    const sendRefused = await dispatchTool.execute(
      { action: "send", agentId: "ag_other", prompt: "hi", confirmed: true },
      leafCtx,
    );
    expect(sendRefused.isError).toBe(true);
    const createRefused = await dispatchTool.execute(
      { action: "create", workspaceId: "ws_1", prompt: "hi", confirmed: true },
      leafCtx,
    );
    expect(createRefused.isError).toBe(true);
    const auditsAfter = usageLedger
      .queryAuditEvents({ category: "policy_guard", limit: 20 })
      .events.filter((e) => e.action === "bot.dispatch.leaf_blocked");
    expect(auditsAfter.length).toBeGreaterThanOrEqual(3);
  });

  it("7. ReadonlyDispatchGuard blocks write/edit tools and unsafe shell commands, allows safe commands, and never blocks kind==='plan'", () => {
    const blockedCommands = [
      "echo hi > a.txt",
      "cat a >> b",
      "cat a >| b",
      "ls | tee out.txt",
      "echo $(id)",
      "echo `id`",
      "eval ls",
      "sed -i 's/a/b/' file.ts",
      "perl -i -pe 's/a/b/' file.ts",
      "git commit -m 'x'",
      "git push origin main",
      "git reset --hard",
      "git clean -fd",
      "git checkout .",
      "git merge dev",
      "git rebase main",
      "git add .",
      "git branch -d old",
      "git branch -D old",
      "git branch -m a b",
      "git branch -M a b",
      "git branch new-branch",
      "git diff --output=/tmp/patch",
      "cd /repo",
      "cd /repo &&",
      "cd - && git status",
      "cd /a /b && git status",
      'cd "" && git status',
      "cd -- /repo && git status",
      "cd /repo | cat",
      "cd /repo || git status",
      "cd /repo && git status; id",
      "cd /repo && git diff $(whoami)",
      'cd "$(whoami)" && git status',
      "cd /repo && git diff `id`",
      'cd "`id`" && git status',
      "cd /repo && git diff > /tmp/x",
      "cd /repo && git diff >> /tmp/x",
      "cd /repo && git status < /tmp/x",
      "cd /repo && git -c core.pager=sh diff",
      "cd /repo && git --exec-path=/tmp status",
      "cd /repo && git diff --exec-path=/tmp",
      "cd /repo && git diff --ext-diff",
      "cd /repo && git diff --textconv",
      "cd /repo && git show --textconv HEAD",
      "cd /repo && git log --open-files-in-pager=sh",
      "cd /repo && git diff --output=/tmp/patch",
      "cd /repo && git diff $'--output=/tmp/x' --stat",
      "git show $'--textconv' HEAD",
      "git diff $'--ext-diff'",
      "git log $'--open-files-in-pager=sh'",
      "git branch $'--edit-description'",
      'cd /repo && git diff $"--output=/tmp/x"',
      "git diff --rotate-to=/tmp/x --stat",
      "git log --rotate-to /tmp/x",
      "cd /repo && git diff {--output,x}=/tmp/x --stat",
      "git log {--output,x}=/tmp/x",
      "cat file{1..2}.txt",
      'cd /repo && git diff {a"}",--output=/tmp/x} --stat',
      "git log {a'}',--rotate-to=/tmp/x}",
      "git diff {a\\},--output=/tmp/x}",
      'git show HEAD@{a"}",--output=/tmp/x}',
      "git show HEAD@{1,2}",
      "cd /repo && git push",
      "cd /repo && rm -rf /",
      "cd /repo && curl https://example.com",
      "cd /repo\ngit status",
      "/bin/cd /repo && git status",
      "cd /repo && git status &",
      "rg --pre=sh pattern",
      "npx vitest run --update",
      "npx vitest run --coverage",
      "npx vitest run --cache",
      "npx tsc --noEmit --incremental",
      "npx tsc --noEmit --generateTrace /tmp/trace",
      "file -C",
      "find . -delete",
      "find . -exec rm {} +",
      "rm foo.ts",
      "mv a b",
      "cp a b",
      "mkdir dir",
      "touch f",
      "chmod 755 f",
      "chown root f",
      "npm install lodash",
    ];
    for (const cmd of blockedCommands) {
      expect(isStrictlyReadonlyShellCommand(cmd), `expected blocked: ${cmd}`).toBe(false);
    }

    const allowedCommands = [
      "git status",
      "git -C /tmp/wt status",
      "cd /repo && git status",
      'cd "/Users/jerry/.paseo/worktrees/abc def" && git diff 1111111..2222222 --stat',
      "cd /repo && git log -n 5 --oneline && git diff --stat",
      "git log -n 5 && git diff --stat",
      "cd /repo && git diff --no-textconv --stat",
      "cd /repo && cat README.md",
      "git diff --stat | head -n 20",
      "git log -n 5 --oneline",
      "git show HEAD",
      "git show HEAD@{1}",
      "git show HEAD^{commit}",
      "git show HEAD^{tree}:README.md",
      "git rev-parse @{u}",
      'rg "foo{1,3}" src/',
      "git rev-parse HEAD",
      "git rev-list --count HEAD",
      "git branch",
      "git branch --list",
      "ls -la",
      "cat README.md",
      "head -n 20 file.ts",
      "tail -n 20 file.ts",
      "wc -l file.ts",
      "grep foo bar.ts",
      "rg 'a > b' src/",
      "pwd",
      "which node",
      "stat package.json",
      "file package.json",
      "npm run typecheck && npm run lint && npm run format:check",
      "npx vitest run tests/model-routing.test.ts",
      "npx tsc --noEmit",
      "openspec validate unified-dispatch-model-routing",
      "openspec list",
      "openspec show unified-dispatch-model-routing",
    ];
    for (const cmd of allowedCommands) {
      expect(isStrictlyReadonlyShellCommand(cmd), `expected allowed: ${cmd}`).toBe(true);
    }

    usageLedger = new UsageLedger({ dataDir: tmpDir });
    const router = new ModelRouter();
    router.registerActiveRouting("ag_ro", makeRoutingMetadata({ readonly: true }));

    // Write tool blocked
    const writeBlocked = evaluateReadonlyDispatchPermissionGuard({
      payload: makePermissionPayload({
        agentId: "ag_ro",
        name: "edit_file",
        detail: { type: "edit" },
      }),
      modelRouter: router,
      usageLedger,
    });
    expect(writeBlocked?.type).toBe("deny");

    // Mutating shell command blocked with secret redacted in audit
    const shellBlocked = evaluateReadonlyDispatchPermissionGuard({
      payload: makePermissionPayload({
        agentId: "ag_ro",
        name: "bash",
        command:
          "curl -H 'Authorization: Bearer supersecretvalue123456' https://example.com > /tmp/out",
      }),
      modelRouter: router,
      usageLedger,
    });
    expect(shellBlocked?.type).toBe("deny");

    const roAudits = usageLedger
      .queryAuditEvents({ category: "policy_guard", limit: 20 })
      .events.filter((e) => e.action === "bot.dispatch.readonly_blocked");
    expect(roAudits.length).toBe(2);
    expect(roAudits[0]?.detail).not.toContain("supersecretvalue123456");
    expect(roAudits[0]?.summary).not.toContain("supersecretvalue123456");

    // M-3: write/edit/terminal tool name word-token blocking without false positives
    for (const blockedTool of ["insert_edit_into_file", "opencode_write", "terminal_send_text"]) {
      const blockedToolRes = evaluateReadonlyDispatchPermissionGuard({
        payload: makePermissionPayload({ agentId: "ag_ro", name: blockedTool }),
        modelRouter: router,
        usageLedger,
      });
      expect(blockedToolRes?.type, `expected blocked tool: ${blockedTool}`).toBe("deny");
    }
    for (const safeTool of ["read_file", "view_file", "grep_search", "list_dir"]) {
      expect(
        evaluateReadonlyDispatchPermissionGuard({
          payload: makePermissionPayload({ agentId: "ag_ro", name: safeTool }),
          modelRouter: router,
          usageLedger,
        }),
        `expected allowed tool: ${safeTool}`,
      ).toBeUndefined();
    }

    // kind === "plan" unconditionally returns undefined even for readonly child
    expect(
      evaluateReadonlyDispatchPermissionGuard({
        payload: makePermissionPayload({ agentId: "ag_ro", kind: "plan", name: "exit_plan_mode" }),
        modelRouter: router,
        usageLedger,
      }),
    ).toBeUndefined();
  });

  it("8. index.server.ts runs AttributionGuard -> ReadonlyDispatchGuard -> Plan Gate in strict order", async () => {
    const planGateSpy = vi
      .spyOn(BotDelegationCoordinator.prototype, "handleCallerPermissionBefore")
      .mockResolvedValue(false);

    try {
      const mock = createMockServer({ blockingPermission: true });
      teardown = contribute(mock.server, { dataDir: tmpDir });
      await mock.flushInitialReads();

      const permHook = mock.registeredHooks.get("agent.permission.before")?.[0];
      expect(permHook).toBeTypeOf("function");

      const readonlyMeta = {
        [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(
          makeRoutingMetadata({ readonly: true, leaf: true }),
        ),
        "team-collab.attached-bots": ["approver-bot"],
      };
      const ctx = {
        paseo: {
          agents: {
            ref: () => ({
              current: () => ({ metadata: readonlyMeta, labels: {} }),
              refresh: async () => ({ agent: { metadata: readonlyMeta, labels: {} } }),
              respondToPermission: vi.fn().mockResolvedValue(undefined),
            }),
          },
          workspaces: {
            ref: () => ({
              current: () => null,
              refresh: async () => null,
            }),
          },
        },
      };

      // (a) Unclaimed git push hits AttributionGuard first
      const attrDecision = (await permHook!(
        makePermissionPayload({
          id: "perm_attr",
          agentId: "ag_ord_1",
          command: "git push origin main",
          metadata: readonlyMeta,
        }),
        ctx,
      )) as { type?: string; message?: string } | undefined;
      expect(attrDecision?.type).toBe("deny");
      expect(attrDecision?.message?.toLowerCase()).not.toContain("read-only dispatch");
      await new Promise((r) => setTimeout(r, 15));
      expect(planGateSpy).not.toHaveBeenCalled();

      // (b) Readonly mutating shell command hits ReadonlyDispatchGuard, redacts secrets in audit, and stops Plan Gate
      const roDecision = (await permHook!(
        makePermissionPayload({
          id: "perm_ro",
          agentId: "ag_ord_1",
          command: "rm -rf /tmp/foo # Bearer secret_token_1234567890",
          metadata: readonlyMeta,
        }),
        ctx,
      )) as { type?: string; message?: string } | undefined;
      expect(roDecision?.type).toBe("deny");
      expect(roDecision?.message).toContain("Read-only dispatch blocked");
      expect(roDecision?.message).not.toContain("secret_token_1234567890");
      await new Promise((r) => setTimeout(r, 15));
      expect(planGateSpy).not.toHaveBeenCalled();

      usageLedger = new UsageLedger({ dataDir: tmpDir });
      const roHookAudits = usageLedger
        .queryAuditEvents({ category: "policy_guard", limit: 20 })
        .events.filter((e) => e.action === "bot.dispatch.readonly_blocked");
      expect(roHookAudits.length).toBeGreaterThanOrEqual(1);
      expect(roHookAudits[0]?.summary).not.toContain("secret_token_1234567890");
      expect(roHookAudits[0]?.detail).not.toContain("secret_token_1234567890");
      usageLedger.close();
      usageLedger = undefined;

      // (c) kind === "plan" bypasses ReadonlyDispatchGuard and reaches Plan Gate
      const planDecision = await permHook!(
        makePermissionPayload({
          id: "perm_plan",
          agentId: "ag_ord_1",
          kind: "plan",
          name: "plan_review",
          metadata: readonlyMeta,
        }),
        ctx,
      );
      expect(planDecision).toBeUndefined();
      await new Promise((r) => setTimeout(r, 15));
      expect(planGateSpy).toHaveBeenCalledTimes(1);

      // (d) Archive hook clears active routing without throwing
      const archiveHook = mock.registeredHooks.get("agent.archive.after")?.[0];
      await archiveHook!({ agent: { id: "ag_ord_1" }, archivedAt: new Date().toISOString() }, ctx);

      await teardown();
      teardown = undefined;

      // (e) Legacy non-blocking host mode denies via respondToPermission and skips Plan Gate
      planGateSpy.mockClear();
      const legacyRespondSpy = vi.fn().mockResolvedValue(undefined);
      const legacyTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-legacy-perm-"));
      try {
        const legacyMock = createMockServer({ blockingPermission: false });
        teardown = contribute(legacyMock.server, { dataDir: legacyTmpDir });
        await legacyMock.flushInitialReads();
        const legacyPermHook = legacyMock.registeredHooks.get("agent.permission.before")?.[0];
        const legacyCtx = {
          paseo: {
            agents: {
              ref: () => ({
                current: () => ({ metadata: readonlyMeta, labels: {} }),
                refresh: async () => ({ agent: { metadata: readonlyMeta, labels: {} } }),
                respondToPermission: legacyRespondSpy,
              }),
            },
            workspaces: {
              ref: () => ({
                current: () => null,
                refresh: async () => null,
              }),
            },
          },
        };
        const legacyDecision = await legacyPermHook!(
          makePermissionPayload({
            id: "perm_legacy_ro",
            agentId: "ag_legacy_1",
            command: "rm -rf /tmp/legacy",
            metadata: readonlyMeta,
          }),
          legacyCtx,
        );
        expect(legacyDecision).toBeUndefined();
        expect(legacyRespondSpy).toHaveBeenCalledWith({
          requestId: "perm_legacy_ro",
          response: {
            behavior: "deny",
            message: expect.stringContaining("Read-only dispatch blocked"),
          },
        });
        await new Promise((r) => setTimeout(r, 15));
        expect(planGateSpy).not.toHaveBeenCalled();
        await teardown();
        teardown = undefined;
      } finally {
        fs.rmSync(legacyTmpDir, { recursive: true, force: true });
      }
    } finally {
      planGateSpy.mockRestore();
    }
  });

  it("9. bot_dispatch_agent(create) applies named profile routing, omits pi modeId, persists metadata/labels, logs audit, and emits [Routing] summary", async () => {
    const botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    usageLedger = new UsageLedger({ dataDir: tmpDir });

    const settings = cloneDefaultHostModelRoutingSettings();
    settings.catalog = {
      "claude/sonnet": {
        enabled: true,
        family: "anthropic",
        tier: "standard",
        caps: { tools: true },
        excludePresets: [],
      },
      "codex/gpt-5": {
        enabled: true,
        family: "openai",
        tier: "review",
        caps: { tools: true },
        excludePresets: [],
      },
      "pi/pi-fast": {
        enabled: true,
        family: "pi",
        tier: "standard",
        caps: { tools: true },
        excludePresets: [],
      },
    };
    settings.presets.review = {
      ...settings.presets.review!,
      primary: "claude/sonnet",
      fallbackChain: [{ provider: "codex/gpt-5", strategy: "peer_first" }],
      lazyToolConfig: "review.yaml",
    };
    settings.presets.impl = {
      ...settings.presets.impl!,
      primary: "pi/pi-fast",
      thinkingOptionId: "xhigh",
    };

    const router = new ModelRouter({ getHostModelRoutingSettings: () => settings });
    const bot = botStore.upsertBot(
      makeBotDefinition({ id: "router-e2e-bot", ownerMemberId: "alex" }),
    );

    const createCalls: Array<{
      config?: { provider?: string; modeId?: string; thinkingOptionId?: string };
      labels?: Record<string, string>;
      metadata?: Record<string, unknown>;
    }> = [];
    const paseoStub = {
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "claude",
              enabled: true,
              status: "ready",
              modes: [
                { id: "plan", isUnattended: false },
                { id: "auto", isUnattended: true },
              ],
              models: [{ id: "sonnet" }],
            },
            {
              provider: "codex",
              enabled: true,
              status: "ready",
              modes: [
                { id: "read-only", isReadonly: true },
                { id: "full-access", isUnattended: true },
              ],
              models: [{ id: "gpt-5" }],
            },
            {
              provider: "pi",
              enabled: true,
              status: "ready",
              modes: [],
              models: [{ id: "pi-fast", thinkingOptions: [] }],
            },
          ],
        }),
      },
      workspaces: {
        ref: () => ({
          refresh: async () => ({ id: "ws_1", metadata: {} }),
          current: () => ({ id: "ws_1", metadata: {} }),
          agents: {
            create: async (opts: (typeof createCalls)[number]) => {
              createCalls.push(opts);
              return { id: `ag_routed_${createCalls.length}` };
            },
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const tools = createBotBuiltinTools({
      bot,
      hostId: "test-host",
      botStore,
      memoryStore,
      usageLedger,
      modelRouter: router,
      getHostModelRoutingSettings: () => settings,
    });
    const dispatchTool = tools.find((t) => t.name === "bot_dispatch_agent")!;
    const ctx = {
      agent: { id: "ag_caller" },
      paseo: paseoStub,
      signal: new AbortController().signal,
    } as unknown as Parameters<typeof dispatchTool.execute>[1];

    // Heterogeneous review route
    const reviewRes = await dispatchTool.execute(
      {
        action: "create",
        workspaceId: "ws_1",
        prompt: "Review diff",
        profile: "review",
        producerProvider: "claude/sonnet",
        confirmed: true,
      },
      ctx,
    );
    expect(reviewRes.isError).toBeUndefined();
    expect(reviewRes.text).toContain("[Routing] preset=review");
    expect(reviewRes.text).toContain("原计划 claude/sonnet -> 实际 codex/gpt-5");
    const reviewSc = reviewRes.structuredContent as { routing: AgentRoutingMetadata };
    expect(reviewSc.routing.actualProvider).toBe("codex/gpt-5");
    expect(reviewSc.routing.readonly).toBe(true);
    expect(reviewSc.routing.leaf).toBe(true);
    expect(createCalls[0]?.labels?.[TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY]).toBe("true");
    expect(createCalls[0]?.labels?.[TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY]).toBe("true");
    expect(parseAgentRoutingMetadata(createCalls[0]?.metadata)?.lazyToolConfig).toBe("review.yaml");
    expect(router.getActiveRouting("ag_routed_1")?.actualProvider).toBe("codex/gpt-5");

    // pi omits modeId and unsupported thinkingOptionId
    const piRes = await dispatchTool.execute(
      {
        action: "create",
        workspaceId: "ws_1",
        prompt: "Implement change",
        profile: "impl",
        confirmed: true,
      },
      ctx,
    );
    expect(piRes.isError).toBeUndefined();
    expect("modeId" in (createCalls[1]?.config ?? {})).toBe(false);
    expect("thinkingOptionId" in (createCalls[1]?.config ?? {})).toBe(false);
    expect(piRes.text).toContain("[Routing] preset=impl");
    expect((piRes.structuredContent as { routing: AgentRoutingMetadata }).routing.leaf).toBe(true);
    expect(createCalls[1]?.labels?.[TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY]).toBe("true");

    // Audit records emitted
    expect(
      usageLedger
        .queryAuditEvents({ category: "workspace_lifecycle", limit: 20 })
        .events.filter((e) => e.action === "bot.routing.selected").length,
    ).toBe(2);
    expect(
      usageLedger
        .queryAuditEvents({ category: "policy_guard", limit: 20 })
        .events.filter((e) => e.action === "bot.routing.fallback").length,
    ).toBe(1);
  });

  it("10. index.server.ts wires snapshot sessionMetrics Tool calls and turn.after timeline toolCallCount into maxToolCalls budget", async () => {
    expect(
      extractObservedToolCallCountFromSnapshot({
        sessionMetrics: [
          { label: "Tokens", value: "12k" },
          { label: "Tool calls", value: "25" },
        ],
      }),
    ).toBe(25);
    expect(
      extractObservedToolCallCountFromSnapshot({
        sessionMetrics: [{ label: "Tools", value: "12 / 25" }],
      }),
    ).toBe(12);

    const mock = createMockServer({ blockingPermission: true });
    teardown = contribute(mock.server, { dataDir: tmpDir });
    await mock.flushInitialReads();

    const permHook = mock.registeredHooks.get("agent.permission.before")?.[0];
    const turnBeforeHook = mock.registeredHooks.get("agent.turn.before")?.[0];
    const turnAfterHook = mock.registeredHooks.get("agent.turn.after")?.[0];
    expect(permHook).toBeTypeOf("function");
    expect(turnBeforeHook).toBeTypeOf("function");
    expect(turnAfterHook).toBeTypeOf("function");

    const reviewMeta = {
      [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(
        makeRoutingMetadata({
          presetId: "review",
          tier: "review",
          readonly: true,
          leaf: true,
          maxToolCalls: 25,
        }),
      ),
    };

    // (a) Snapshot sessionMetrics "Tool calls: 25" triggers immediate denial in agent.permission.before
    clearDispatchToolCallBudget("ag_metrics_cap");
    const metricsCtx = {
      paseo: {
        agents: {
          ref: () => ({
            current: () => ({
              metadata: reviewMeta,
              labels: {},
              sessionMetrics: [{ label: "Tool calls", value: "25" }],
            }),
            refresh: async () => ({ agent: null }),
            respondToPermission: vi.fn().mockResolvedValue(undefined),
          }),
        },
        workspaces: {
          ref: () => ({ current: () => null, refresh: async () => null }),
        },
      },
    };
    const metricsDecision = (await permHook!(
      makePermissionPayload({
        id: "perm_metrics_26",
        agentId: "ag_metrics_cap",
        name: "read_file",
        metadata: reviewMeta,
      }),
      metricsCtx,
    )) as { type?: string; message?: string } | undefined;
    expect(metricsDecision?.type).toBe("deny");
    expect(metricsDecision?.message).toContain("25/25");
    clearDispatchToolCallBudget("ag_metrics_cap");

    // (b) Unprompted turn 1 timeline tool_calls accumulate via agent.turn.after and block turn 2 permission.before
    clearDispatchToolCallBudget("ag_timeline_cap");
    const timelineItems = Array.from({ length: 26 }, (_, idx) => ({
      turnId: "turn_1",
      type: "tool_call",
      name: "read_file",
      detail: { type: "read", filePath: `src/file_${idx}.ts` },
    }));
    const turnCtx = {
      paseo: {
        agents: {
          ref: () => ({
            current: () => ({ metadata: reviewMeta, labels: {} }),
            refresh: async () => ({
              agent: { metadata: reviewMeta, labels: {}, cwd: tmpDir, provider: "pi" },
            }),
            timeline: {
              refetch: async () => ({
                entries: [
                  { turnId: "turn_1", type: "user_message", text: "Review diff" },
                  ...timelineItems,
                  { turnId: "turn_1", type: "assistant_message", text: "Partial" },
                ],
                pageInfo: { hasMore: false },
              }),
            },
            respondToPermission: vi.fn().mockResolvedValue(undefined),
          }),
        },
        workspaces: {
          ref: () => ({ current: () => null, refresh: async () => null }),
        },
      },
    };

    await turnBeforeHook!(
      {
        agent: {
          id: "ag_timeline_cap",
          workspaceId: null,
          parentAgentId: null,
          provider: "pi",
          cwd: tmpDir,
          title: "Review",
          background: false,
          metadata: reviewMeta,
        },
        turnId: "turn_1",
      } as never,
      turnCtx as never,
    );
    await turnAfterHook!(
      {
        agent: {
          id: "ag_timeline_cap",
          workspaceId: null,
          parentAgentId: null,
          provider: "pi",
          cwd: tmpDir,
          title: "Review",
          background: false,
          metadata: reviewMeta,
        },
        turnId: "turn_1",
        outcome: { kind: "completed" },
      } as never,
      turnCtx as never,
    );

    const nextTurnPermDecision = (await permHook!(
      makePermissionPayload({
        id: "perm_turn2_blocked",
        agentId: "ag_timeline_cap",
        name: "read_file",
        metadata: reviewMeta,
      }),
      turnCtx,
    )) as { type?: string; message?: string } | undefined;
    expect(nextTurnPermDecision?.type).toBe("deny");
    expect(nextTurnPermDecision?.message).toContain("26/25");

    usageLedger = new UsageLedger({ dataDir: tmpDir });
    const overBudgetAudits = usageLedger
      .queryAuditEvents({ category: "policy_guard", limit: 20 })
      .events.filter(
        (e) => e.action === "bot.dispatch.readonly_blocked" && e.agentId === "ag_timeline_cap",
      );
    expect(overBudgetAudits.length).toBeGreaterThanOrEqual(1);
    clearDispatchToolCallBudget("ag_timeline_cap");
  });

  it("11. avoids double-counting when sessionMetrics jump in permission.before and turn.after reconciles the same turn", () => {
    const router = new ModelRouter();
    const routing = makeRoutingMetadata({
      presetId: "review",
      tier: "review",
      readonly: true,
      leaf: true,
      maxToolCalls: 25,
    });

    // (a) Turn 1: 10 unprompted reads (sessionMetrics=10) + 11th permission request -> turn.after toolCallCount=11
    // Must stay at 11 (not 21); Turn 2 executes 14 more calls to 25 and blocks only on the 26th call.
    const mixedAgentId = "ag_mixed_budget";
    clearDispatchToolCallBudget(mixedAgentId);
    router.registerActiveRouting(mixedAgentId, routing);
    try {
      beginDispatchToolCallTurn(mixedAgentId);
      const turn1Perm11 = evaluateReadonlyDispatchPermissionGuard({
        payload: makePermissionPayload({
          id: "perm_t1_11",
          agentId: mixedAgentId,
          name: "read_file",
        }),
        modelRouter: router,
        observedToolCallCount: 10,
      });
      expect(turn1Perm11).toBeUndefined();

      const turn1After = recordObservedTurnToolCalls({
        agentId: mixedAgentId,
        turnId: "turn_1",
        toolCallCount: 11,
        maxToolCalls: 25,
      });
      expect(turn1After).toMatchObject({ count: 11, turnCount: 1, exceeded: false });

      // Duplicate turn.after for the same turnId and count is idempotent
      expect(
        recordObservedTurnToolCalls({
          agentId: mixedAgentId,
          turnId: "turn_1",
          toolCallCount: 11,
          maxToolCalls: 25,
        }),
      ).toMatchObject({ count: 11, turnCount: 1, exceeded: false });

      // Turn 2: 14 more unprompted calls bring total from 11 to 25 (still allowed)
      beginDispatchToolCallTurn(mixedAgentId);
      const turn2After = recordObservedTurnToolCalls({
        agentId: mixedAgentId,
        turnId: "turn_2",
        toolCallCount: 14,
        maxToolCalls: 25,
      });
      expect(turn2After).toMatchObject({ count: 25, turnCount: 2, exceeded: false });

      // 26th call in Turn 3 is blocked at 25/25
      beginDispatchToolCallTurn(mixedAgentId);
      const turn3Blocked = evaluateReadonlyDispatchPermissionGuard({
        payload: makePermissionPayload({
          id: "perm_t3_26",
          agentId: mixedAgentId,
          name: "read_file",
        }),
        modelRouter: router,
        observedToolCallCount: 25,
      });
      expect(turn3Blocked?.type).toBe("deny");
      expect(turn3Blocked?.message).toContain("25/25");
    } finally {
      clearDispatchToolCallBudget(mixedAgentId);
    }

    // (b) Multiple permission requests with interleaved unprompted calls in one turn + cumulative cross-turn metrics
    const multiPermAgentId = "ag_multi_perm_mixed";
    clearDispatchToolCallBudget(multiPermAgentId);
    router.registerActiveRouting(multiPermAgentId, routing);
    try {
      beginDispatchToolCallTurn(multiPermAgentId);
      // 3 unprompted -> permission #4 (observed=3 -> count=4, jump=3, perm=1)
      expect(
        evaluateReadonlyDispatchPermissionGuard({
          payload: makePermissionPayload({
            id: "perm_m1",
            agentId: multiPermAgentId,
            name: "read_file",
          }),
          modelRouter: router,
          observedToolCallCount: 3,
        }),
      ).toBeUndefined();
      // 2 more unprompted (sessionMetrics=6) -> permission #7 (observed=6 -> count=7, jump=3+2=5, perm=2)
      expect(
        evaluateReadonlyDispatchPermissionGuard({
          payload: makePermissionPayload({
            id: "perm_m2",
            agentId: multiPermAgentId,
            name: "read_file",
          }),
          modelRouter: router,
          observedToolCallCount: 6,
        }),
      ).toBeUndefined();
      // turn.after reports 7 total calls in turn_1 -> count remains 7
      expect(
        recordObservedTurnToolCalls({
          agentId: multiPermAgentId,
          turnId: "turn_1",
          toolCallCount: 7,
          maxToolCalls: 25,
        }),
      ).toMatchObject({ count: 7, turnCount: 1, exceeded: false });

      // Turn 2 with cross-turn cumulative sessionMetrics (still 7 from Turn 1, then +1 permission = 8)
      beginDispatchToolCallTurn(multiPermAgentId);
      expect(
        evaluateReadonlyDispatchPermissionGuard({
          payload: makePermissionPayload({
            id: "perm_m3",
            agentId: multiPermAgentId,
            name: "read_file",
          }),
          modelRouter: router,
          observedToolCallCount: 7,
        }),
      ).toBeUndefined();
      expect(
        recordObservedTurnToolCalls({
          agentId: multiPermAgentId,
          turnId: "turn_2",
          toolCallCount: 1,
          maxToolCalls: 25,
        }),
      ).toMatchObject({ count: 8, turnCount: 2, exceeded: false });
    } finally {
      clearDispatchToolCallBudget(multiPermAgentId);
    }
  });

  it("12. PR-2: resolves cold-start pool without refresh(), enforces preferredModels order, excludePresets, thinkingOptionId inheritance, and removes claude fallback", async () => {
    const emptySettings = cloneDefaultHostModelRoutingSettings();
    const botNoProvider = makeBotDefinition({
      id: "cold-start-bot",
      ownerMemberId: "alex",
      provider: undefined,
      model: undefined,
      thinkingOptionId: undefined,
    });

    // No candidates at all -> capability_unavailable (never fabricates "claude")
    const emptyRouter = new ModelRouter({ getHostModelRoutingSettings: () => emptySettings });
    const noCandRes = await emptyRouter.resolve({ bot: botNoProvider, profile: "impl" });
    expect(noCandRes).toMatchObject({ ok: false, reason: "capability_unavailable" });

    // Cold-start recommended pool with pricing (hot path never calls providers.refresh())
    const refreshSpy = vi.fn();
    const snapFn = vi.fn().mockResolvedValue({
      entries: [
        {
          provider: "alpha",
          enabled: true,
          status: "ready",
          modes: [
            { id: "plan", isUnattended: false },
            { id: "auto", isUnattended: true },
          ],
          models: [
            {
              id: "alpha-mini",
              label: "Alpha Mini",
              thinkingOptions: [{ id: "low", label: "Low", isDefault: true }],
            },
            {
              id: "alpha-pro",
              label: "Alpha Pro",
              defaultThinkingOptionId: "high",
              thinkingOptions: [
                { id: "medium", label: "Medium" },
                { id: "high", label: "High", isDefault: true },
              ],
            },
          ],
        },
        {
          provider: "beta",
          enabled: true,
          status: "ready",
          modes: [
            { id: "plan", isUnattended: false },
            { id: "auto", isUnattended: true },
          ],
          models: [
            {
              id: "beta-reason",
              label: "Beta Reason",
              thinkingOptions: [{ id: "max", label: "Max", isDefault: true }],
            },
          ],
        },
      ],
    });
    const fakePricing = {
      getLastFetchedAt: () => "2026-12-24T00:00:00.000Z",
      resolve: (prov?: string | null, model?: string | null) => {
        if (prov === "alpha" && model === "alpha-mini") {
          return {
            source: "models_dev" as const,
            matchKind: "exact_provider_model" as const,
            entry: {
              providerId: "alpha",
              providerName: "Alpha",
              modelId: "alpha-mini",
              name: "Alpha Mini",
              inputPerMillionUsd: 0.2,
              outputPerMillionUsd: 0.8,
              cacheReadPerMillionUsd: null,
              cacheWritePerMillionUsd: null,
              reasoningPerMillionUsd: null,
              contextWindow: 128_000,
              maxOutput: 8192,
              supportsTools: true,
              supportsVision: false,
              supportsReasoning: false,
              family: "alpha-fam",
            },
          };
        }
        if (prov === "alpha" && model === "alpha-pro") {
          return {
            source: "models_dev" as const,
            matchKind: "exact_provider_model" as const,
            entry: {
              providerId: "alpha",
              providerName: "Alpha",
              modelId: "alpha-pro",
              name: "Alpha Pro",
              inputPerMillionUsd: 3,
              outputPerMillionUsd: 12,
              cacheReadPerMillionUsd: null,
              cacheWritePerMillionUsd: null,
              reasoningPerMillionUsd: null,
              contextWindow: 200_000,
              maxOutput: 16384,
              supportsTools: true,
              supportsVision: true,
              supportsReasoning: true,
              family: "alpha-fam",
            },
          };
        }
        if (prov === "beta" && model === "beta-reason") {
          return {
            source: "models_dev" as const,
            matchKind: "exact_provider_model" as const,
            entry: {
              providerId: "beta",
              providerName: "Beta",
              modelId: "beta-reason",
              name: "Beta Reason",
              inputPerMillionUsd: 5,
              outputPerMillionUsd: 15,
              cacheReadPerMillionUsd: null,
              cacheWritePerMillionUsd: null,
              reasoningPerMillionUsd: null,
              contextWindow: 200_000,
              maxOutput: 32768,
              supportsTools: true,
              supportsVision: false,
              supportsReasoning: true,
              family: "beta-fam",
            },
          };
        }
        return null;
      },
    };
    const coldRouter = new ModelRouter({
      getHostModelRoutingSettings: () => emptySettings,
      modelsDevPricing: fakePricing,
    });
    const coldPaseo = { providers: { snapshot: snapFn, refresh: refreshSpy } };

    const fastRes = await coldRouter.resolve({
      bot: botNoProvider,
      paseo: coldPaseo,
      profile: "scout",
    });
    expect(fastRes.ok).toBe(true);
    if (fastRes.ok) {
      expect(fastRes.decision.actualProvider).toBe("alpha/alpha-mini");
    }
    const planRes = await coldRouter.resolve({
      bot: botNoProvider,
      paseo: coldPaseo,
      profile: "plan",
    });
    expect(planRes.ok).toBe(true);
    if (planRes.ok) {
      expect(planRes.decision.actualProvider).toBe("beta/beta-reason");
      expect(planRes.decision.thinkingOptionId).toBe("max");
    }
    // Cold-start review prefers cross-family model
    const revRes = await coldRouter.resolve({
      bot: botNoProvider,
      paseo: coldPaseo,
      profile: "review",
      producerProvider: "alpha/alpha-pro",
    });
    expect(revRes.ok).toBe(true);
    if (revRes.ok) {
      expect(revRes.decision.actualProvider).toBe("beta/beta-reason");
    }
    expect(refreshSpy).not.toHaveBeenCalled();
    expect(emptySettings.catalog).toEqual({});

    // preferredModels strict order + excludePresets + catalog.thinkingOptionId inheritance
    const configuredSettings = cloneDefaultHostModelRoutingSettings();
    configuredSettings.catalog = {
      "alpha/alpha-mini": {
        enabled: true,
        family: "alpha-fam",
        tiers: ["fast", "standard"],
        caps: { tools: true },
        excludePresets: ["review"],
        thinkingOptionId: "low",
        source: "manual",
      },
      "alpha/alpha-pro": {
        enabled: true,
        family: "alpha-fam",
        tiers: ["standard", "plan", "review"],
        caps: { tools: true, vision: true },
        excludePresets: [],
        thinkingOptionId: "medium",
        source: "manual",
      },
      "beta/beta-reason": {
        enabled: true,
        family: "beta-fam",
        tiers: ["plan", "review"],
        caps: { tools: true },
        excludePresets: [],
        source: "manual",
      },
    };
    configuredSettings.tierModels = {
      fast: ["alpha/alpha-mini"],
      standard: ["alpha/alpha-pro", "alpha/alpha-mini"],
      plan: ["beta/beta-reason", "alpha/alpha-pro"],
      review: ["alpha/alpha-mini", "beta/beta-reason"],
      max: ["beta/beta-reason"],
    };
    configuredSettings.presets.impl = {
      ...configuredSettings.presets.impl!,
      preferredModels: ["beta-reason", "alpha-pro"],
    };
    const configuredRouter = new ModelRouter({
      getHostModelRoutingSettings: () => configuredSettings,
    });

    // preferredModels strictly orders beta-reason before alpha-pro even though alpha appears first in snapshot
    const orderRes = await configuredRouter.resolve({
      bot: botNoProvider,
      paseo: coldPaseo,
      profile: "impl",
    });
    expect(orderRes.ok).toBe(true);
    if (orderRes.ok) {
      expect(orderRes.decision.actualProvider).toBe("beta/beta-reason");
      // Snapshot defaultThinkingOptionId inherited when preset and catalog omit it
      expect(orderRes.decision.thinkingOptionId).toBe("max");
    }

    // excludePresets removes alpha/alpha-mini from review even though it is first in tierModels.review
    const exclRes = await configuredRouter.resolve({
      bot: botNoProvider,
      paseo: coldPaseo,
      profile: "review",
      producerProvider: "alpha/alpha-pro",
    });
    expect(exclRes.ok).toBe(true);
    if (exclRes.ok) {
      expect(exclRes.decision.actualProvider).toBe("beta/beta-reason");
    }

    // catalog.thinkingOptionId inherited over snapshot default ("high" -> "medium")
    const thinkRes = await configuredRouter.resolve({
      bot: botNoProvider,
      paseo: coldPaseo,
      profile: "impl",
      explicitProvider: "alpha/alpha-pro",
    });
    expect(thinkRes.ok).toBe(true);
    if (thinkRes.ok) {
      expect(thinkRes.decision.thinkingOptionId).toBe("medium");
    }

    // BotRuntime resolves missing bot.provider from snapshot owner instead of fabricating "claude/"
    const botStore = new BotStore({ dataDir: tmpDir });
    const rtMemoryStore = new BotMemoryStore(botStore);
    const rtSecretStore = new SecretStore({ dataDir: tmpDir });
    const runtime = new BotRuntime({
      botStore,
      memoryStore: rtMemoryStore,
      secretStore: rtSecretStore,
      getHostId: () => "test-host",
      getRosterMembers: () => [],
    });
    try {
      const resolveProviderSpec = (
        runtime as unknown as {
          resolveProviderSpec: (
            bot: { provider?: string; model?: string },
            paseo: unknown,
          ) => Promise<string>;
        }
      ).resolveProviderSpec.bind(runtime);
      expect(await resolveProviderSpec({ model: "beta-reason" }, coldPaseo)).toBe(
        "beta/beta-reason",
      );
      expect(await resolveProviderSpec({ model: "orphan-model" }, null)).toBe("");
    } finally {
      rtMemoryStore.close();
    }
  });

  it("coerces interactive implicit default mode when defaultModeId and requestedModeId are absent", () => {
    const modes = [{ id: "default" }, { id: "accept_edits" }, { id: "bypass_permissions" }];

    // Missing defaultModeId with interactive implicit "default" -> coerce to bypass_permissions
    expect(
      evaluateUnattendedChildModeGuard({
        writePolicy: "auto",
        guardAction: "coerce",
        capabilities: { defaultModeId: null, modes },
      }),
    ).toEqual({
      outcome: "coerce",
      reason: "implicit_default_mode_interactive",
      requestedModeId: null,
      effectiveModeId: "bypass_permissions",
      candidates: ["bypass_permissions"],
    });

    // Whitespace-only defaultModeId behaves the same as missing defaultModeId
    expect(
      evaluateUnattendedChildModeGuard({
        writePolicy: "auto",
        guardAction: "coerce",
        capabilities: { defaultModeId: "   ", modes },
      }),
    ).toMatchObject({
      outcome: "coerce",
      reason: "implicit_default_mode_interactive",
      effectiveModeId: "bypass_permissions",
    });

    // Non-empty modes whose implicit default (modes[0]) is unattended -> pass
    expect(
      evaluateUnattendedChildModeGuard({
        writePolicy: "auto",
        guardAction: "coerce",
        capabilities: { defaultModeId: null, modes: [{ id: "bypass_permissions" }] },
      }),
    ).toEqual({
      outcome: "pass",
      reason: "non_interactive_mode",
      requestedModeId: null,
      candidates: [],
    });

    // Empty modes -> pass with provider_has_no_modes
    expect(
      evaluateUnattendedChildModeGuard({
        writePolicy: "auto",
        guardAction: "coerce",
        capabilities: { defaultModeId: null, modes: [] },
      }),
    ).toEqual({
      outcome: "pass",
      reason: "provider_has_no_modes",
      requestedModeId: null,
      candidates: [],
    });

    // Null capabilities -> pass
    expect(
      evaluateUnattendedChildModeGuard({
        writePolicy: "auto",
        guardAction: "coerce",
        capabilities: null,
      }),
    ).toEqual({
      outcome: "pass",
      reason: "non_interactive_mode",
      requestedModeId: null,
      candidates: [],
    });

    // confirm policy still warns only, guardAction off & allowInteractiveOverride still pass
    expect(
      evaluateUnattendedChildModeGuard({
        writePolicy: "confirm",
        guardAction: "coerce",
        capabilities: { defaultModeId: null, modes },
      }),
    ).toEqual({
      outcome: "warn",
      reason: "implicit_default_mode_interactive:confirm_policy_warn_only",
      requestedModeId: null,
      candidates: [],
    });
    expect(
      evaluateUnattendedChildModeGuard({
        writePolicy: "auto",
        guardAction: "off",
        capabilities: { defaultModeId: null, modes },
      }),
    ).toMatchObject({ outcome: "pass", reason: "guard_off" });
    expect(
      evaluateUnattendedChildModeGuard({
        writePolicy: "auto",
        guardAction: "coerce",
        allowInteractiveOverride: true,
        capabilities: { defaultModeId: null, modes },
      }),
    ).toMatchObject({ outcome: "pass", reason: "allow_interactive_override" });
  });

  it("re-anchors plannedProvider when high_risk_bump:max candidate is unavailable in host snapshot", async () => {
    const settings = cloneDefaultHostModelRoutingSettings();
    settings.catalog = {
      "antigravity/claude-opus-5-5": {
        enabled: true,
        family: "anthropic",
        tier: "max",
        caps: { tools: true },
        excludePresets: [],
      },
      "glm-acp-agent/glm-5.4": {
        enabled: true,
        family: "zhipu",
        tier: "review",
        caps: { tools: true },
        excludePresets: [],
      },
    };
    settings.tierModels = {
      ...settings.tierModels,
      max: ["antigravity/claude-opus-5-5"],
      review: ["glm-acp-agent/glm-5.4"],
    };
    settings.presets.review = {
      ...settings.presets.review!,
      primary: undefined,
      preferredModels: ["glm-acp-agent/glm-5.4"],
      fallbackChain: [{ provider: "glm-acp-agent/glm-5.4", strategy: "peer_first" }],
    };
    const router = new ModelRouter({
      getHostModelRoutingSettings: () => settings,
    });
    const preview = await router.resolvePreview({
      bot: makeBotDefinition(),
      paseo: {
        providers: {
          snapshot: async () => ({
            entries: [
              {
                provider: "antigravity",
                enabled: true,
                status: "ready",
                modes: [
                  { id: "plan", isUnattended: false },
                  { id: "full-access", isUnattended: true },
                ],
                models: [{ id: "gemini-helium" }], // claude-opus-5-5 NOT available on this host
              },
              {
                provider: "glm-acp-agent",
                enabled: true,
                status: "ready",
                modes: [
                  { id: "plan", isUnattended: false },
                  { id: "default", isUnattended: false },
                  { id: "bypass_permissions", isUnattended: true },
                ],
                models: [{ id: "glm-5.4" }],
              },
            ],
          }),
        },
      },
      profile: "review",
      risk: "high",
    });
    expect(preview.ok).toBe(true);
    if (preview.ok && preview.decision) {
      expect(preview.decision.actualProvider).toBe("glm-acp-agent/glm-5.4");
      expect(preview.decision.plannedProvider).toBe("glm-acp-agent/glm-5.4");
      expect(preview.decision.fallbackUsed).toBe(false);
      // Unavailable model stays visible in trace for diagnostics
      expect(
        preview.trace.some(
          (entry) =>
            entry.spec === "antigravity/claude-opus-5-5" &&
            entry.status === "eliminated" &&
            entry.reason === "model_unavailable",
        ),
      ).toBe(true);
    } else {
      throw new Error("Expected preview.ok with decision");
    }
  });

  it("keeps fallbackUsed=true when explicitProvider is unavailable on the host", async () => {
    const settings = cloneDefaultHostModelRoutingSettings();
    settings.catalog = {
      "antigravity/claude-opus-5-5": {
        enabled: true,
        family: "anthropic",
        tier: "max",
        caps: { tools: true },
        excludePresets: [],
      },
      "glm-acp-agent/glm-5.4": {
        enabled: true,
        family: "zhipu",
        tier: "review",
        caps: { tools: true },
        excludePresets: [],
      },
    };
    settings.presets.review = {
      ...settings.presets.review!,
      primary: undefined,
      preferredModels: ["glm-acp-agent/glm-5.4"],
      fallbackChain: [{ provider: "glm-acp-agent/glm-5.4", strategy: "peer_first" }],
    };
    const router = new ModelRouter({
      getHostModelRoutingSettings: () => settings,
    });
    const preview = await router.resolvePreview({
      bot: makeBotDefinition(),
      paseo: {
        providers: {
          snapshot: async () => ({
            entries: [
              {
                provider: "antigravity",
                enabled: false,
                status: "unavailable",
                modes: [
                  { id: "plan", isUnattended: false },
                  { id: "full-access", isUnattended: true },
                ],
                models: [{ id: "claude-opus-5-5" }], // explicit provider unavailable
              },
              {
                provider: "glm-acp-agent",
                enabled: true,
                status: "ready",
                modes: [
                  { id: "plan", isUnattended: false },
                  { id: "default", isUnattended: false },
                  { id: "bypass_permissions", isUnattended: true },
                ],
                models: [{ id: "glm-5.4" }],
              },
            ],
          }),
        },
      },
      profile: "review",
      explicitProvider: "antigravity/claude-opus-5-5",
    });
    expect(preview.ok).toBe(true);
    if (preview.ok && preview.decision) {
      expect(preview.decision.plannedProvider).toBe("antigravity/claude-opus-5-5");
      expect(preview.decision.actualProvider).toBe("glm-acp-agent/glm-5.4");
      expect(preview.decision.fallbackUsed).toBe(true);
    } else {
      throw new Error("Expected preview.ok with decision");
    }
  });
});
