// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotDelegationCoordinator } from "../server/bot-delegation.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotScheduler } from "../server/bot-scheduler.js";
import { BotStore } from "../server/bot-store.js";
import { createBotBuiltinTools } from "../server/bot-tools.js";
import { SecretStore } from "../server/secret-store.js";
import type { UsageLedger } from "../server/usage-ledger.js";
import {
  AuditActorSourceSchema,
  BOT_CREATE_STARTER_PRESETS,
  BOT_STARTER_TEMPLATES,
  BotTemplateIdSchema,
  canBotDelegateToTarget,
  isPrimaryPersonalBotDefaultDelegateScope,
  makeBotDockKey,
  resolveCreateStarterPresetId,
  resolvePreferredPrimaryBotKey,
  resolvePrimaryPersonalBotSelection,
  sortBotsForDock,
  TEAM_COLLAB_ATTACHED_BOTS_META_KEY,
  TEAM_COLLAB_BOT_ID_META_KEY,
  TEAM_COLLAB_BOT_THREAD_ID_META_KEY,
  TEAM_COLLAB_OWNER_META_KEY,
  type BotDefinition,
  type TeamMemberProfile,
} from "../shared/contracts.js";

const ROSTER: TeamMemberProfile[] = [
  { id: "jerry", name: "Jerry", email: "jerry@example.com", teams: ["core"], enabled: true },
  { id: "alice", name: "Alice", email: "alice@example.com", teams: ["design"], enabled: true },
];

const JERRY_OWNER_META = {
  id: "jerry",
  name: "Jerry",
  email: "jerry@example.com",
  kind: "member" as const,
  assignedAt: "2026-12-16T00:00:00.000Z",
};

interface MockAgentState {
  id: string;
  workspaceId: string | null;
  parentAgentId?: string | null;
  provider?: string;
  cwd: string;
  title: string | null;
  status: "idle" | "running" | "error";
  background?: boolean;
  labels: Record<string, string>;
  metadata: Record<string, unknown>;
  pendingPermissions: Array<{ id: string }>;
  capabilities?: { tools?: boolean; disabledTools?: string[]; appendSystemPrompt?: boolean };
}

function createPhase2Harness() {
  let seq = 1;
  const agents = new Map<string, MockAgentState>();
  const workspaces = new Map([
    [
      "ws_app",
      {
        id: "ws_app",
        name: "paseo-app",
        projectId: "proj_app",
        projectName: "paseo-app",
        workspaceDirectory: "/repos/paseo-app",
        branch: "feat/bots",
        metadata: { [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER_META },
      },
    ],
  ]);
  const sentMessages: Array<{ agentId: string; text: string }> = [];
  const cancelCalls: string[] = [];
  const wsCreateCalls: Array<{ workspaceId: string } & Record<string, unknown>> = [];

  const toAgentObj = (ag: MockAgentState) => ({
    id: ag.id,
    workspaceId: ag.workspaceId,
    parentAgentId: ag.parentAgentId ?? null,
    provider: ag.provider ?? "claude",
    cwd: ag.cwd,
    title: ag.title,
    status: ag.status,
    background: Boolean(ag.background),
    labels: ag.labels,
    metadata: ag.metadata,
    pendingPermissions: ag.pendingPermissions,
    capabilities: ag.capabilities ?? { tools: true },
  });

  const makeRef = (agentId: string) => ({
    id: agentId,
    backgroundWork: { list: async () => [] },
    current: () => {
      const ag = agents.get(agentId);
      return ag ? toAgentObj(ag) : null;
    },
    refresh: async () => {
      const ag = agents.get(agentId);
      if (!ag) throw new Error(`Unknown agent ${agentId}`);
      return { agent: toAgentObj(ag) };
    },
    get: async () => {
      const ag = agents.get(agentId);
      if (!ag) throw new Error(`Unknown agent ${agentId}`);
      return { agent: toAgentObj(ag) };
    },
    send: async (text: string) => {
      sentMessages.push({ agentId, text });
    },
    cancel: async () => {
      cancelCalls.push(agentId);
    },
    setMetadata: async (patch: Record<string, unknown>) => {
      const ag = agents.get(agentId);
      if (!ag) throw new Error(`Unknown agent ${agentId}`);
      const next = { ...ag.metadata };
      for (const [k, v] of Object.entries(patch)) {
        if (v === null) delete next[k];
        else next[k] = v;
      }
      ag.metadata = next;
      return { agent: toAgentObj(ag) };
    },
    reload: async () => {},
    archive: async () => ({ archivedAt: new Date().toISOString() }),
  });

  const paseo = {
    providers: {
      snapshot: async () => ({
        entries: [
          { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
        ],
      }),
    },
    workspaces: {
      list: async () => ({
        records: Array.from(workspaces.values()).map((ws) => ({ workspace: ws })),
        pageInfo: { hasNextPage: false, endCursor: null },
      }),
      get: async (id: string) => {
        const ws = workspaces.get(id);
        return ws ? { workspace: ws } : null;
      },
      ref: (id: string) => ({
        current: () => workspaces.get(id) ?? null,
        get: async () => {
          const ws = workspaces.get(id);
          return ws ? { workspace: ws } : null;
        },
        refresh: async () => workspaces.get(id) ?? null,
        agents: {
          create: async (input: Record<string, unknown>) => {
            wsCreateCalls.push({ workspaceId: id, ...input });
            const agentId = `ag_p2_${seq++}`;
            agents.set(agentId, {
              id: agentId,
              workspaceId: id,
              provider:
                typeof (input.config as { provider?: unknown } | undefined)?.provider === "string"
                  ? (input.config as { provider: string }).provider
                  : "claude",
              cwd: workspaces.get(id)?.workspaceDirectory ?? "/repos/paseo-app",
              title: typeof input.title === "string" ? input.title : null,
              status: "idle",
              background: Boolean(input.background),
              labels: {},
              metadata: {},
              pendingPermissions: [],
              capabilities: { tools: true },
            });
            return makeRef(agentId);
          },
        },
      }),
    },
    agents: {
      create: async (input: {
        workspaceId?: string | null;
        provider?: string;
        cwd?: string;
        title?: string;
        background?: boolean;
        labels?: Record<string, string>;
        metadata?: Record<string, unknown>;
      }) => {
        const id = `ag_p2_${seq++}`;
        agents.set(id, {
          id,
          workspaceId: input.workspaceId ?? null,
          provider: input.provider ?? "claude",
          cwd: input.cwd ?? "/tmp/bot",
          title: input.title ?? null,
          status: "idle",
          background: input.background ?? false,
          labels: input.labels ?? {},
          metadata: input.metadata ?? {},
          pendingPermissions: [],
          capabilities: { tools: true },
        });
        return makeRef(id);
      },
      get: async (id: string) => {
        const ag = agents.get(id);
        return ag ? { agent: toAgentObj(ag) } : null;
      },
      list: async () => ({
        entries: Array.from(agents.values()).map((ag) => ({ agent: toAgentObj(ag) })),
        pageInfo: { hasNextPage: false, endCursor: null },
      }),
      ref: (id: string) => makeRef(id),
    },
  } as unknown as PluginHookContext["paseo"];

  return {
    paseo,
    agents,
    sentMessages,
    cancelCalls,
    wsCreateCalls,
    registerAgent(state: MockAgentState) {
      agents.set(state.id, state);
    },
  };
}

function makeToolCtx(ag: MockAgentState, paseo: PluginHookContext["paseo"]) {
  return {
    agent: {
      id: ag.id,
      workspaceId: ag.workspaceId,
      parentAgentId: ag.parentAgentId ?? null,
      provider: ag.provider ?? "claude",
      cwd: ag.cwd,
      title: ag.title,
      background: Boolean(ag.background),
      labels: ag.labels,
      metadata: ag.metadata,
    },
    paseo,
    signal: new AbortController().signal,
  };
}

describe("Team Bots Phase 2: Primary Personal Bot & Controlled Bot-to-Bot Delegation", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let secretStore: SecretStore;
  let scheduler: BotScheduler;
  let runtime: BotRuntime;
  let coordinator: BotDelegationCoordinator;
  let auditEvents: Array<Record<string, unknown>>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-p2-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    secretStore = new SecretStore({ dataDir: tmpDir });
    auditEvents = [];
    const usageLedger = {
      recordAuditEvent: (evt: Record<string, unknown>) => {
        auditEvents.push(evt);
      },
    } as unknown as UsageLedger;

    runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      usageLedger,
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
      usageLedger,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    coordinator.dispose();
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("P2.1: enforces atomic primary exclusivity, clears flag when switching to team, supports ensurePrimaryBot claim/lazy create, and breaks multi-host ties deterministically", async () => {
    const harness = createPhase2Harness();

    await runtime.createBot(
      {
        id: "jerry-bot-a",
        name: "Jerry A",
        templateId: "conductor",
        scope: "personal",
        actorMemberId: "jerry",
        isPrimaryPersonalBot: true,
      },
      harness.paseo,
    );
    await runtime.createBot(
      {
        id: "alice-bot-a",
        name: "Alice A",
        templateId: "messenger",
        scope: "personal",
        actorMemberId: "alice",
        isPrimaryPersonalBot: true,
      },
      harness.paseo,
    );
    await runtime.createBot(
      {
        id: "team-shared",
        name: "Shared Ops",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        isPrimaryPersonalBot: true, // must be cleared on team scope
      },
      harness.paseo,
    );

    expect(botStore.getBot("jerry-bot-a")?.isPrimaryPersonalBot).toBe(true);
    expect(botStore.getBot("alice-bot-a")?.isPrimaryPersonalBot).toBe(true);
    expect(botStore.getBot("team-shared")?.isPrimaryPersonalBot).toBe(false);

    // Promote a second personal bot for jerry -> old primary atomically demoted, alice untouched
    await runtime.createBot(
      {
        id: "jerry-bot-b",
        name: "Jerry B",
        templateId: "ops",
        scope: "personal",
        actorMemberId: "jerry",
        isPrimaryPersonalBot: false,
      },
      harness.paseo,
    );

    const claimRes = await runtime.ensurePrimaryBot(
      { actorMemberId: "jerry", claimBotId: "jerry-bot-b", createIfMissing: false },
      harness.paseo,
    );
    expect(claimRes.created).toBe(false);
    expect(claimRes.summary?.bot.id).toBe("jerry-bot-b");
    expect(claimRes.summary?.bot.isPrimaryPersonalBot).toBe(true);
    expect(botStore.getBot("jerry-bot-a")?.isPrimaryPersonalBot).toBe(false);
    expect(botStore.getBot("alice-bot-a")?.isPrimaryPersonalBot).toBe(true);

    // Idempotent read without claimBotId returns existing primary without creating
    const idempotent = await runtime.ensurePrimaryBot(
      { actorMemberId: "jerry", createIfMissing: true },
      harness.paseo,
    );
    expect(idempotent.created).toBe(false);
    expect(idempotent.summary?.bot.id).toBe("jerry-bot-b");

    // Rejects claiming a team bot or another member's personal bot
    await expect(
      runtime.ensurePrimaryBot(
        { actorMemberId: "jerry", claimBotId: "team-shared", createIfMissing: false },
        harness.paseo,
      ),
    ).rejects.toThrow("Only personal bots");
    await expect(
      runtime.ensurePrimaryBot(
        { actorMemberId: "jerry", claimBotId: "alice-bot-a", createIfMissing: false },
        harness.paseo,
      ),
    ).rejects.toThrow();

    // Switching primary personal bot to scope="team" clears isPrimaryPersonalBot
    await runtime.updateBot(
      { botId: "jerry-bot-b", actorMemberId: "jerry", scope: "team" },
      harness.paseo,
    );
    expect(botStore.getBot("jerry-bot-b")?.scope).toBe("team");
    expect(botStore.getBot("jerry-bot-b")?.isPrimaryPersonalBot).toBe(false);

    // createIfMissing: false returns null when jerry has no primary personal bot
    const noneMissing = await runtime.ensurePrimaryBot(
      { actorMemberId: "jerry", createIfMissing: false },
      harness.paseo,
    );
    expect(noneMissing.created).toBe(false);
    expect(noneMissing.summary).toBeNull();

    // Lazy creation for jerry creates lightweight conductor primary bot
    const lazyCreated = await runtime.ensurePrimaryBot(
      { actorMemberId: "jerry", createIfMissing: true },
      harness.paseo,
    );
    expect(lazyCreated.created).toBe(true);
    expect(lazyCreated.summary?.bot.templateId).toBe("conductor");
    expect(lazyCreated.summary?.bot.scope).toBe("personal");
    expect(lazyCreated.summary?.bot.isPrimaryPersonalBot).toBe(true);
    expect(lazyCreated.summary?.bot.allowedDelegateBotIds ?? []).toEqual([]);

    // Deterministic dock tie-breaker across multi-host duplicates
    const makeCandidate = (hostId: string, id: string, isPrimary = true) => ({
      hostId,
      bot: {
        id,
        scope: "personal" as const,
        ownerMemberId: "jerry",
        isPrimaryPersonalBot: isPrimary,
      },
    });
    const pickLocal = resolvePrimaryPersonalBotSelection(
      [makeCandidate("ez-dev1", "a-bot"), makeCandidate("m4", "z-bot")],
      "jerry",
      new Set(["m4"]),
    );
    expect(makeBotDockKey(pickLocal!.hostId, pickLocal!.bot.id)).toBe("m4:z-bot");

    const pickLexHost = resolvePrimaryPersonalBotSelection(
      [makeCandidate("ez-dev2", "a-bot"), makeCandidate("ez-dev1", "z-bot")],
      "jerry",
      new Set(),
    );
    expect(makeBotDockKey(pickLexHost!.hostId, pickLexHost!.bot.id)).toBe("ez-dev1:z-bot");
  });

  it("P2.2 helper matrix: canBotDelegateToTarget enforces allowlist, depth, cycle, and isolation boundaries", () => {
    const baseBot = (overrides: Partial<BotDefinition>): BotDefinition => ({
      id: "b1",
      name: "Bot",
      templateId: "custom",
      avatar: { kind: "preset", presetId: "conductor", color: "indigo" },
      scope: "personal",
      ownerMemberId: "jerry",
      teamSlug: null,
      maintainerMemberIds: [],
      primaryAgentId: null,
      memoryPolicy: {
        mode: "local",
        externalMcpIds: [],
        autoExtractMemory: false,
        coreMemoryMaxBytes: 8192,
      },
      mcpBindings: [],
      enabledHostSkillIds: [],
      enabledBuiltinToolGroups: [],
      webhooks: [],
      schedules: [],
      eventSubscriptions: [],
      guardrails: {
        dailyBudgetUsd: 5,
        maxAutoRunsPerHour: 10,
        eventCooldownSec: 60,
        writePolicy: "safe-auto",
        allowedProjectKeys: [],
        pausedByGuardrail: false,
        taskReconcileGraceMinutes: 10,
        unattendedChildModeGuard: "coerce",
      },
      planGateEnabled: true,
      hidden: false,
      quickActions: [],
      createdAt: "2026-12-16T00:00:00.000Z",
      updatedAt: "2026-12-16T00:00:00.000Z",
      ...overrides,
    });

    const jerryPersonal = baseBot({
      id: "jerry-main",
      scope: "personal",
      ownerMemberId: "jerry",
      allowedDelegateBotIds: ["alice-personal", "team-core", "team-design"],
    });
    const alicePersonal = baseBot({
      id: "alice-personal",
      scope: "personal",
      ownerMemberId: "alice",
    });
    const teamCore = baseBot({
      id: "team-core",
      scope: "team",
      ownerMemberId: "jerry",
      teamSlug: "core",
      allowedDelegateBotIds: ["alice-personal", "team-core-b", "team-design"],
    });
    const teamCoreB = baseBot({
      id: "team-core-b",
      scope: "team",
      ownerMemberId: "alice",
      teamSlug: "core",
    });
    const teamDesign = baseBot({
      id: "team-design",
      scope: "team",
      ownerMemberId: "alice",
      teamSlug: "design",
    });

    // Self & non-allowlisted
    expect(
      canBotDelegateToTarget({ callerBot: jerryPersonal, targetBot: jerryPersonal }),
    ).toMatchObject({
      ok: false,
      errorCode: "self_delegation",
    });
    expect(
      canBotDelegateToTarget({ callerBot: jerryPersonal, targetBot: teamCoreB }),
    ).toMatchObject({
      ok: false,
      errorCode: "not_allowlisted",
    });

    // Team -> personal strictly blocked even when allowlisted
    expect(
      canBotDelegateToTarget({
        callerBot: teamCore,
        targetBot: alicePersonal,
        actorMemberId: "alice",
      }),
    ).toMatchObject({ ok: false, errorCode: "forbidden_scope" });

    // Personal -> another member's personal blocked
    expect(
      canBotDelegateToTarget({
        callerBot: jerryPersonal,
        targetBot: alicePersonal,
        actorMemberId: "jerry",
      }),
    ).toMatchObject({ ok: false, errorCode: "forbidden_scope" });

    // Team -> exact same teamSlug allowed even without actorTeams shortcut
    expect(
      canBotDelegateToTarget({ callerBot: teamCore, targetBot: teamCoreB, actorMemberId: null }),
    ).toEqual({ ok: true, nextDepth: 1, nextChain: ["team-core", "team-core-b"] });

    // Team -> different teamSlug denied without actor membership, allowed when actor has membership
    expect(
      canBotDelegateToTarget({
        callerBot: teamCore,
        targetBot: teamDesign,
        actorMemberId: "jerry",
        actorTeams: ["core"],
      }),
    ).toMatchObject({ ok: false, errorCode: "forbidden_scope" });
    expect(
      canBotDelegateToTarget({
        callerBot: teamCore,
        targetBot: teamDesign,
        actorMemberId: "alice",
        actorTeams: ["design"],
      }),
    ).toMatchObject({ ok: true, nextDepth: 1 });

    // Cycle checked before depth limit
    expect(
      canBotDelegateToTarget({
        callerBot: jerryPersonal,
        targetBot: teamCore,
        actorMemberId: "jerry",
        actorTeams: ["core"],
        currentDepth: 2,
        delegationChain: ["team-core", "jerry-main"],
      }),
    ).toMatchObject({ ok: false, errorCode: "cycle_detected" });
  });

  it("P2.2 runtime: chains handleManagedBotOpenBefore cleanly, enforces depth<=2/cycles/bot_busy/audit, defers settlement, propagates pause, cascades cancel, and keeps bot_dispatch_agent blocked", async () => {
    const harness = createPhase2Harness();

    await runtime.createBot(
      {
        id: "leaf-ops",
        name: "Leaf Ops",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        allowedDelegateBotIds: [],
      },
      harness.paseo,
    );
    await runtime.createBot(
      {
        id: "mid-cto",
        name: "Mid CTO",
        templateId: "conductor",
        scope: "team",
        actorMemberId: "jerry",
        allowedDelegateBotIds: ["leaf-ops", "main-chief"],
      },
      harness.paseo,
    );
    await runtime.createBot(
      {
        id: "main-chief",
        name: "Main Chief",
        templateId: "conductor",
        scope: "personal",
        actorMemberId: "jerry",
        isPrimaryPersonalBot: true,
        allowedDelegateBotIds: ["mid-cto", "leaf-ops"],
      },
      harness.paseo,
    );

    const mainBot = botStore.getBot("main-chief")!;
    const mainThread = memoryStore.listThreads("main-chief")[0]!;

    // 1. handleManagedBotOpenBefore: leaf bot gets zero delegation tools, even with undefined runtimeResult
    const leafThread = memoryStore.listThreads("leaf-ops")[0]!;
    const leafOpen = await coordinator.handleManagedBotOpenBefore(
      {
        request: {
          agentId: leafThread.agentId,
          cwd: botStore.resolveBotDir("leaf-ops"),
          purpose: "interactive",
          tools: [],
          metadata: {
            [TEAM_COLLAB_BOT_ID_META_KEY]: "leaf-ops",
            [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: leafThread.threadId,
          },
          capabilities: { tools: true },
        },
      } as never,
      undefined,
      { paseo: harness.paseo } as never,
    );
    expect(leafOpen).toBeUndefined();

    // Disabled tools honored
    const disabledOpen = await coordinator.handleManagedBotOpenBefore(
      {
        request: {
          agentId: mainThread.agentId,
          cwd: botStore.resolveBotDir("main-chief"),
          purpose: "interactive",
          tools: [],
          metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "main-chief" },
          capabilities: { tools: false },
        },
      } as never,
      { tools: [{ name: "existing_tool" }], appendSystemPrompt: ["base"] } as never,
      { paseo: harness.paseo } as never,
    );
    expect((disabledOpen as { tools: unknown[] }).tools).toHaveLength(1);

    // Non-leaf orchestrator bot receives team_bot_* tools & prompt
    const mainOpen = await coordinator.handleManagedBotOpenBefore(
      {
        request: {
          agentId: mainThread.agentId,
          cwd: botStore.resolveBotDir("main-chief"),
          purpose: "interactive",
          tools: [],
          metadata: {
            [TEAM_COLLAB_BOT_ID_META_KEY]: "main-chief",
            [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: mainThread.threadId,
          },
          capabilities: { tools: true },
        },
      } as never,
      {
        agentId: mainThread.agentId,
        cwd: botStore.resolveBotDir("main-chief"),
        tools: [],
        appendSystemPrompt: ["Bot Base"],
        metadata: {
          [TEAM_COLLAB_BOT_ID_META_KEY]: "main-chief",
          [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: mainThread.threadId,
        },
        capabilities: { tools: true },
      } as never,
      { paseo: harness.paseo } as never,
    );
    const managedListTool = (
      mainOpen as { tools: Array<{ name: string; execute: Function }> }
    ).tools.find((t) => t.name === "team_bot_list")!;
    const managedDelegateTool = (
      mainOpen as { tools: Array<{ name: string; execute: Function }> }
    ).tools.find((t) => t.name === "team_bot_delegate")!;
    expect(managedListTool).toBeDefined();
    expect(managedDelegateTool).toBeDefined();

    // Direct human thread on MainBot -> team_bot_list lists only allowlisted bots, no availableUnattachedBots
    const listOut = await managedListTool.execute(
      {},
      makeToolCtx(harness.agents.get(mainThread.agentId)!, harness.paseo),
    );
    expect(listOut.structuredContent.availableUnattachedBots).toEqual([]);
    expect(listOut.structuredContent.bots.map((b: { id: string }) => b.id)).toEqual([
      "mid-cto",
      "leaf-ops",
    ]);

    // 2. Human -> MainBot (depth 0) -> Mid CTO (depth 1) -> Leaf Ops (depth 2) succeeds; Leaf -> next blocked
    const delCtoRes = await managedDelegateTool.execute(
      { botId: "mid-cto", task: "Review plan at depth 1", mode: "async" },
      makeToolCtx(harness.agents.get(mainThread.agentId)!, harness.paseo),
    );
    expect(delCtoRes.isError).not.toBe(true);
    const ctoDel = memoryStore.listDelegationsForCaller(mainThread.agentId)[0]!;
    expect(ctoDel.callerBotId).toBe("main-chief");
    expect(ctoDel.depth).toBe(1);
    expect(ctoDel.delegationChain).toEqual(["main-chief", "mid-cto"]);

    // Mid CTO running under ctoDel (context.agent.id === ctoDel.botAgentId) -> Leaf Ops (depth=2) allowed
    const delLeafRes = await managedDelegateTool.execute(
      { botId: "leaf-ops", task: "Inspect CI at depth 2", mode: "async" },
      makeToolCtx(harness.agents.get(ctoDel.botAgentId)!, harness.paseo),
    );
    expect(delLeafRes.isError).not.toBe(true);
    const leafDel = memoryStore.listDelegationsForCaller(ctoDel.botAgentId)[0]!;
    expect(leafDel.callerBotId).toBe("mid-cto");
    expect(leafDel.depth).toBe(2);
    expect(leafDel.delegationChain).toEqual(["main-chief", "mid-cto", "leaf-ops"]);

    // Cycle check: Mid CTO trying to delegate back to main-chief is rejected as cycle_detected
    const cycleRes = await managedDelegateTool.execute(
      { botId: "main-chief", task: "Loop back", mode: "async" },
      makeToolCtx(harness.agents.get(ctoDel.botAgentId)!, harness.paseo),
    );
    expect(cycleRes.isError).toBe(true);
    expect(cycleRes.structuredContent.errorCode).toBe("cycle_detected");

    // 3. Pause propagation & resume (Condition 3b) on Mid CTO -> Leaf Ops
    coordinator.handleBotPermissionRequested(leafDel.botAgentId);
    expect(memoryStore.getDelegation(leafDel.delegationId)?.status).toBe("waiting_permission");
    expect(memoryStore.getDelegation(ctoDel.delegationId)?.status).toBe("waiting_permission");

    coordinator.handleBotPermissionResolved(leafDel.botAgentId);
    expect(memoryStore.getDelegation(leafDel.delegationId)?.status).toBe("running");
    expect(memoryStore.getDelegation(ctoDel.delegationId)?.status).toBe("running");

    // asks_user pause propagates to Mid CTO, and completes -> resumes Mid CTO to running before callback
    await coordinator.handleBotTurnAfter({
      botAgentId: leafDel.botAgentId,
      outcomeKind: "completed",
      stopKind: "asks_user",
      asksUser: true,
      resultText: "Confirm deploy env?",
      paseo: harness.paseo,
    });
    expect(memoryStore.getDelegation(leafDel.delegationId)?.status).toBe("needs_input");
    expect(memoryStore.getDelegation(ctoDel.delegationId)?.status).toBe("needs_input");

    await coordinator.handleBotTurnAfter({
      botAgentId: leafDel.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "CI green",
      paseo: harness.paseo,
    });
    expect(memoryStore.getDelegation(leafDel.delegationId)?.status).toBe("completed");
    expect(memoryStore.getDelegation(ctoDel.delegationId)?.status).toBe("running");

    // Complete ctoDel
    await coordinator.handleBotTurnAfter({
      botAgentId: ctoDel.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "Plan + CI verified",
      paseo: harness.paseo,
    });
    expect(memoryStore.getDelegation(ctoDel.delegationId)?.status).toBe("completed");

    // 4. Session -> MainBot (depth=1, callerBotId=null) -> Mid CTO (depth=2) -> Leaf Ops (depth=3 BLOCKED)
    // Also verifies Deferred Settlement (3a), bot_busy, AuditActorSourceSchema, and Cascade Cancel (3c)
    const devSession: MockAgentState = {
      id: "ag_dev_session",
      workspaceId: "ws_app",
      cwd: "/repos/paseo-app",
      title: "Feature Session",
      status: "running",
      labels: { owner: "jerry" },
      metadata: { [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["main-chief"] },
      pendingPermissions: [],
    };
    harness.registerAgent(devSession);
    const sessionOpen = await coordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: devSession.id,
          workspaceId: devSession.workspaceId,
          cwd: devSession.cwd,
          reason: "create",
          purpose: "interactive",
          title: devSession.title,
          background: false,
          labels: devSession.labels,
          metadata: devSession.metadata,
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      { paseo: harness.paseo } as never,
    );
    const sessionDelegate = (
      sessionOpen as { tools: Array<{ name: string; execute: Function }> }
    ).tools.find((t) => t.name === "team_bot_delegate")!;

    // Start Session -> MainBot synchronously with a child delegation spawned in async mode
    const sessionDelRes = await sessionDelegate.execute(
      { botId: "main-chief", task: "Coordinate release check", mode: "async" },
      makeToolCtx(devSession, harness.paseo),
    );
    expect(sessionDelRes.isError).not.toBe(true);
    const delSessionToMain = memoryStore.listDelegationsForCaller(devSession.id)[0]!;
    expect(delSessionToMain.callerBotId).toBeNull();
    expect(delSessionToMain.depth).toBe(1);
    expect(delSessionToMain.delegationChain).toEqual(["main-chief"]);

    // Concurrent delegation to same busy MainBot thread rejects with bot_busy
    const busyRes = await sessionDelegate.execute(
      { botId: "main-chief", task: "Parallel duplicate", mode: "async" },
      makeToolCtx(devSession, harness.paseo),
    );
    expect(busyRes.isError).toBe(true);
    expect(busyRes.structuredContent.errorCode).toBe("bot_busy");

    // MainBot -> Mid CTO (depth=2) allowed
    const mainToCto2 = await managedDelegateTool.execute(
      { botId: "mid-cto", task: "Second hop from session", mode: "async" },
      makeToolCtx(harness.agents.get(delSessionToMain.botAgentId)!, harness.paseo),
    );
    expect(mainToCto2.isError).not.toBe(true);
    const delMainToCto2 = memoryStore.listDelegationsForCaller(delSessionToMain.botAgentId)[0]!;
    expect(delMainToCto2.depth).toBe(2);

    // Mid CTO (at depth=2) -> Leaf Ops (hop 3) MUST fail closed with depth_limit_exceeded!
    const hop3Blocked = await managedDelegateTool.execute(
      { botId: "leaf-ops", task: "Third hop blocked", mode: "async" },
      makeToolCtx(harness.agents.get(delMainToCto2.botAgentId)!, harness.paseo),
    );
    expect(hop3Blocked.isError).toBe(true);
    expect(hop3Blocked.structuredContent.errorCode).toBe("depth_limit_exceeded");

    // Validate recorded audit actorSource values match AuditActorSourceSchema cleanly
    const dispatchAudits = auditEvents.filter((e) => e.action === "bot.delegation.dispatch");
    expect(dispatchAudits.some((e) => e.actorSource === "native_session")).toBe(true);
    expect(dispatchAudits.some((e) => e.actorSource === "system")).toBe(true);
    for (const evt of dispatchAudits) {
      expect(AuditActorSourceSchema.safeParse(evt.actorSource).success).toBe(true);
    }

    // Condition 3a: MainBot turn completes while child Mid CTO is still running -> deferred settlement!
    await coordinator.handleBotTurnAfter({
      botAgentId: delSessionToMain.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "Waiting for CTO...",
      paseo: harness.paseo,
    });
    expect(memoryStore.getDelegation(delSessionToMain.delegationId)?.status).toBe("running");
    expect(memoryStore.getDelegation(delSessionToMain.delegationId)?.callbackDelivered).toBe(false);
    expect(memoryStore.getThread(delSessionToMain.botThreadId)?.delegationSettledAt).toBeNull();
    expect(harness.sentMessages.filter((m) => m.agentId === devSession.id)).toHaveLength(0);

    // Mid CTO finishes -> callback wakes MainBot -> MainBot finishes Turn 2 -> Session receives final result
    await coordinator.handleBotTurnAfter({
      botAgentId: delMainToCto2.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "CTO approved",
      paseo: harness.paseo,
    });
    expect(
      harness.sentMessages.some(
        (m) => m.agentId === delSessionToMain.botAgentId && m.text.includes("CTO approved"),
      ),
    ).toBe(true);
    await coordinator.handleBotTurnAfter({
      botAgentId: delSessionToMain.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "All checks synthesized",
      paseo: harness.paseo,
    });
    expect(memoryStore.getDelegation(delSessionToMain.delegationId)?.status).toBe("completed");
    expect(
      harness.sentMessages.some(
        (m) => m.agentId === devSession.id && m.text.includes("All checks synthesized"),
      ),
    ).toBe(true);

    // Condition 3b sync-waiter wakeup: child waiting_permission immediately resolves parent's mode="sync" waiter
    const syncParentPromise = sessionDelegate.execute(
      {
        botId: "main-chief",
        task: "Sync pause propagation test",
        mode: "sync",
        timeoutSec: 30,
      },
      makeToolCtx(devSession, harness.paseo),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    const syncParentDel = memoryStore.listDelegationsForCaller(devSession.id)[0]!;
    await managedDelegateTool.execute(
      { botId: "mid-cto", task: "Child permission wait", mode: "async" },
      makeToolCtx(harness.agents.get(syncParentDel.botAgentId)!, harness.paseo),
    );
    const syncChildDel = memoryStore.listDelegationsForCaller(syncParentDel.botAgentId)[0]!;

    coordinator.handleBotPermissionRequested(syncChildDel.botAgentId);
    const syncPausedOut = await syncParentPromise;
    expect(syncPausedOut.structuredContent?.status).toBe("waiting_permission");
    expect(memoryStore.getDelegation(syncParentDel.delegationId)?.status).toBe(
      "waiting_permission",
    );

    coordinator.handleBotPermissionResolved(syncChildDel.botAgentId);
    expect(memoryStore.getDelegation(syncChildDel.delegationId)?.status).toBe("running");
    expect(memoryStore.getDelegation(syncParentDel.delegationId)?.status).toBe("running");

    await coordinator.handleBotTurnAfter({
      botAgentId: syncChildDel.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "Permission approved result",
      paseo: harness.paseo,
    });
    await coordinator.handleBotTurnAfter({
      botAgentId: syncParentDel.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "Sync pause test done",
      paseo: harness.paseo,
    });

    // Condition 3c: Parent fails while child still running -> child cascade-canceled & stopped
    await sessionDelegate.execute(
      { botId: "main-chief", task: "Failure cascade test", mode: "async" },
      makeToolCtx(devSession, harness.paseo),
    );
    const delFailParent = memoryStore.listDelegationsForCaller(devSession.id)[0]!;
    await managedDelegateTool.execute(
      { botId: "mid-cto", task: "Orphan candidate", mode: "async" },
      makeToolCtx(harness.agents.get(delFailParent.botAgentId)!, harness.paseo),
    );
    const delOrphanChild = memoryStore.listDelegationsForCaller(delFailParent.botAgentId)[0]!;

    const sentBeforeFail = harness.sentMessages.length;
    await coordinator.handleBotTurnAfter({
      botAgentId: delFailParent.botAgentId,
      outcomeKind: "error",
      stopKind: "error",
      asksUser: false,
      resultText: null,
      errorMessage: "Parent crashed",
      paseo: harness.paseo,
    });
    expect(memoryStore.getDelegation(delFailParent.delegationId)?.status).toBe("failed");
    expect(memoryStore.getDelegation(delOrphanChild.delegationId)?.status).toBe("canceled");
    expect(memoryStore.getDelegation(delOrphanChild.delegationId)?.callbackDelivered).toBe(true);
    expect(harness.cancelCalls).toContain(delOrphanChild.botAgentId);
    // Child cancel must not re-wake the failed parent
    expect(
      harness.sentMessages
        .slice(sentBeforeFail)
        .filter((m) => m.agentId === delFailParent.botAgentId),
    ).toHaveLength(0);

    // 5. Built-in dispatch/stop/inspect tools remain strictly blocked against managed bot threads
    const builtinTools = createBotBuiltinTools({
      bot: { ...mainBot, enabledBuiltinToolGroups: ["orchestration", "ops", "notify"] },
      hostId: "m4",
      botStore,
      memoryStore,
    });
    const inspectTool = builtinTools.find((t) => t.name === "bot_inspect_agent")!;
    const stopTool = builtinTools.find((t) => t.name === "bot_stop_agent")!;
    const dispatchTool = builtinTools.find((t) => t.name === "bot_dispatch_agent")!;
    const toolCtx = makeToolCtx(harness.agents.get(mainThread.agentId)!, harness.paseo);

    expect(
      (await inspectTool.execute({ agentId: leafThread.agentId }, toolCtx as never)).isError,
    ).toBe(true);
    expect(
      (await stopTool.execute({ agentId: leafThread.agentId }, toolCtx as never)).isError,
    ).toBe(true);
    expect(
      (
        await dispatchTool.execute(
          { action: "send", agentId: leafThread.agentId, message: "bypass" },
          toolCtx as never,
        )
      ).isError,
    ).toBe(true);
  });

  it("P2.2 review regressions: shared team primary thread never inherits creator cross-team scope, callback failure converges deferred parent, and sync open during create honors depth", async () => {
    const harness = createPhase2Harness();

    await runtime.createBot(
      {
        id: "team-design-target",
        name: "Design Bot",
        templateId: "ops",
        scope: "team",
        teamSlug: "design",
        actorMemberId: "alice",
        allowedDelegateBotIds: [],
      },
      harness.paseo,
    );
    await runtime.createBot(
      {
        id: "team-core-peer",
        name: "Core Peer",
        templateId: "ops",
        scope: "team",
        teamSlug: "core",
        actorMemberId: "jerry",
        allowedDelegateBotIds: [],
      },
      harness.paseo,
    );
    // Created by alice (teams=["design"]) for teamSlug="core" -> primary thread createdByMemberId="alice"
    await runtime.createBot(
      {
        id: "team-core-hub",
        name: "Core Hub",
        templateId: "conductor",
        scope: "team",
        teamSlug: "core",
        actorMemberId: "alice",
        allowedDelegateBotIds: ["team-design-target", "team-core-peer"],
      },
      harness.paseo,
    );

    const coreHubThread = memoryStore.listThreads("team-core-hub")[0]!;
    expect(coreHubThread.isPrimary).toBe(true);
    expect(coreHubThread.createdByMemberId).toBe("alice");

    const openHub = await coordinator.handleManagedBotOpenBefore(
      {
        request: {
          agentId: coreHubThread.agentId,
          cwd: botStore.resolveBotDir("team-core-hub"),
          purpose: "interactive",
          tools: [],
          metadata: {
            [TEAM_COLLAB_BOT_ID_META_KEY]: "team-core-hub",
            [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: coreHubThread.threadId,
          },
          capabilities: { tools: true },
        },
      } as never,
      undefined,
      { paseo: harness.paseo } as never,
    );
    const hubTools = (openHub as { tools: Array<{ name: string; execute: Function }> }).tools;
    const hubList = hubTools.find((t) => t.name === "team_bot_list")!;
    const hubDelegate = hubTools.find((t) => t.name === "team_bot_delegate")!;

    // 1. Shared team primary thread must NOT expose team-design-target via creator's "design" team
    const listOut = await hubList.execute(
      {},
      makeToolCtx(harness.agents.get(coreHubThread.agentId)!, harness.paseo),
    );
    expect(listOut.structuredContent.bots.map((b: { id: string }) => b.id)).toEqual([
      "team-core-peer",
    ]);

    const crossTeamBlocked = await hubDelegate.execute(
      { botId: "team-design-target", task: "Leak across team", mode: "async" },
      makeToolCtx(harness.agents.get(coreHubThread.agentId)!, harness.paseo),
    );
    expect(crossTeamBlocked.isError).toBe(true);
    expect(crossTeamBlocked.structuredContent.errorCode).toBe("forbidden_scope");

    // Same teamSlug delegation succeeds even without creator inheritance
    const sameTeamOk = await hubDelegate.execute(
      { botId: "team-core-peer", task: "Work within core", mode: "async" },
      makeToolCtx(harness.agents.get(coreHubThread.agentId)!, harness.paseo),
    );
    expect(sameTeamOk.isError).not.toBe(true);

    // 2. Callback delivery failure converges deferred parent to failed instead of stalling in running
    await runtime.createBot(
      {
        id: "p2-parent",
        name: "Parent Bot",
        templateId: "conductor",
        scope: "personal",
        actorMemberId: "jerry",
        allowedDelegateBotIds: ["team-core-hub"],
      },
      harness.paseo,
    );
    await runtime.createBot(
      {
        id: "p2-sub",
        name: "Sub Bot",
        templateId: "conductor",
        scope: "team",
        teamSlug: "core",
        actorMemberId: "jerry",
        allowedDelegateBotIds: ["team-core-peer"],
      },
      harness.paseo,
    );
    await runtime.updateBot(
      {
        botId: "p2-parent",
        actorMemberId: "jerry",
        allowedDelegateBotIds: ["p2-sub"],
      },
      harness.paseo,
    );

    const callerSession: MockAgentState = {
      id: "ag_sess_cb_fail",
      workspaceId: "ws_app",
      cwd: "/repos/paseo-app",
      title: "Session",
      status: "running",
      labels: { owner: "jerry" },
      metadata: { [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["p2-parent"] },
      pendingPermissions: [],
    };
    harness.registerAgent(callerSession);

    const sessOpen = await coordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: callerSession.id,
          workspaceId: callerSession.workspaceId,
          cwd: callerSession.cwd,
          reason: "create",
          purpose: "interactive",
          title: callerSession.title,
          background: false,
          labels: callerSession.labels,
          metadata: callerSession.metadata,
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      { paseo: harness.paseo } as never,
    );
    const sessDelegate = (
      sessOpen as { tools: Array<{ name: string; execute: Function }> }
    ).tools.find((t) => t.name === "team_bot_delegate")!;

    await sessDelegate.execute(
      { botId: "p2-parent", task: "Run parent", mode: "async" },
      makeToolCtx(callerSession, harness.paseo),
    );
    const parentDel = memoryStore.listDelegationsForCaller(callerSession.id)[0]!;

    // Verify synchronous agent.open.before during ensureDelegationThread sees pending depth=2
    let syncOpenResultAtCreate: unknown = "unset";
    const origAgentsCreate = harness.paseo.agents.create.bind(harness.paseo.agents);
    vi.spyOn(harness.paseo.agents, "create").mockImplementation(async (input) => {
      const ref = await origAgentsCreate(input);
      syncOpenResultAtCreate = await coordinator.handleManagedBotOpenBefore(
        {
          request: {
            agentId: ref.id,
            cwd: input.cwd ?? "",
            purpose: "interactive",
            tools: [],
            metadata: input.metadata ?? {},
            capabilities: { tools: true },
          },
        } as never,
        undefined,
        { paseo: harness.paseo } as never,
      );
      return ref;
    });

    await hubDelegate.execute(
      { botId: "p2-sub", task: "Spawn sub at depth 2", mode: "async" },
      makeToolCtx(harness.agents.get(parentDel.botAgentId)!, harness.paseo),
    );
    expect(syncOpenResultAtCreate).toBeUndefined();

    const childDel = memoryStore.listDelegationsForCaller(parentDel.botAgentId)[0]!;

    // Parent finishes turn 1 while child running -> deferred
    await coordinator.handleBotTurnAfter({
      botAgentId: parentDel.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "Waiting",
      paseo: harness.paseo,
    });
    expect(memoryStore.getDelegation(parentDel.delegationId)?.status).toBe("running");

    // Make sending callback back to parentDel.botAgentId fail
    const origRef = harness.paseo.agents.ref.bind(harness.paseo.agents);
    vi.spyOn(harness.paseo.agents, "ref").mockImplementation((id) => {
      const handle = origRef(id);
      if (id === parentDel.botAgentId) {
        return {
          ...handle,
          refresh: async () =>
            ({
              agent: {
                id: parentDel.botAgentId,
                archivedAt: "2026-12-25T10:00:00.000Z",
              },
            }) as never,
          send: async () => {
            throw new Error("Agent is archived: " + parentDel.botAgentId);
          },
        };
      }
      return handle;
    });

    await expect(
      coordinator.handleBotTurnAfter({
        botAgentId: childDel.botAgentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Child finished",
        paseo: harness.paseo,
      }),
    ).resolves.toBeUndefined();

    expect(memoryStore.getDelegation(parentDel.delegationId)?.status).toBe("failed");
    expect(memoryStore.getDelegation(parentDel.delegationId)?.callbackDelivered).toBe(true);
  });

  it("Primary Bot behavioral differentiation: default host-wide visible delegation + narrowing subset vs leaf opt-in, hook-silent reconcile, and Dock slot-0 anchoring", async () => {
    const harness = createPhase2Harness();
    const changeEvents: Array<{
      memberId: string;
      primaryBotKey: string | null;
      clearedBotKey: string | null;
    }> = [];
    const trackedRuntime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
      getScheduler: () => scheduler,
      onPrimaryPersonalBotChanged: (evt) => {
        changeEvents.push({
          memberId: evt.memberId,
          primaryBotKey: evt.primaryBotKey,
          clearedBotKey: evt.clearedBotKey,
        });
      },
    });
    const trackedCoord = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: trackedRuntime,
      getScheduler: () => scheduler,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });

    try {
      await trackedRuntime.createBot(
        {
          id: "jerry-primary-wide",
          name: "Jerry Chief",
          templateId: "conductor",
          scope: "personal",
          actorMemberId: "jerry",
          isPrimaryPersonalBot: true,
          allowedDelegateBotIds: [],
        },
        harness.paseo,
      );
      await trackedRuntime.createBot(
        {
          id: "jerry-personal-peer",
          name: "Jerry Peer",
          templateId: "ops",
          scope: "personal",
          actorMemberId: "jerry",
          isPrimaryPersonalBot: false,
          allowedDelegateBotIds: [],
        },
        harness.paseo,
      );
      await trackedRuntime.createBot(
        {
          id: "alice-private",
          name: "Alice Private",
          templateId: "ops",
          scope: "personal",
          actorMemberId: "alice",
          isPrimaryPersonalBot: false,
          allowedDelegateBotIds: [],
        },
        harness.paseo,
      );
      await trackedRuntime.createBot(
        {
          id: "team-core-bot",
          name: "Core Bot",
          templateId: "ops",
          scope: "team",
          teamSlug: "core",
          actorMemberId: "jerry",
          allowedDelegateBotIds: [],
        },
        harness.paseo,
      );
      await trackedRuntime.createBot(
        {
          id: "team-design-only",
          name: "Design Bot",
          templateId: "ops",
          scope: "team",
          teamSlug: "design",
          actorMemberId: "alice",
          allowedDelegateBotIds: [],
        },
        harness.paseo,
      );

      // Primary with empty allowlist has default host-wide scope
      expect(isPrimaryPersonalBotDefaultDelegateScope(botStore.getBot("jerry-primary-wide")!)).toBe(
        true,
      );
      expect(
        isPrimaryPersonalBotDefaultDelegateScope(botStore.getBot("jerry-personal-peer")!),
      ).toBe(false);

      const primaryThread = memoryStore.listThreads("jerry-primary-wide")[0]!;
      const primaryAgent = harness.agents.get(primaryThread.agentId)!;
      const openRes = await trackedCoord.handleManagedBotOpenBefore(
        {
          request: {
            agentId: primaryAgent.id,
            cwd: primaryAgent.cwd,
            purpose: "interactive",
            tools: [],
            metadata: primaryAgent.metadata,
            capabilities: { tools: true },
          },
        } as never,
        undefined,
        { paseo: harness.paseo } as never,
      );
      const injected =
        (openRes as { tools: Array<{ name: string; execute: Function }> })?.tools ?? [];
      expect(injected.map((t) => t.name).sort()).toEqual([
        "team_bot_delegate",
        "team_bot_delegation_status",
        "team_bot_list",
      ]);

      // team_bot_list on Primary sees own personal peer + core team bot, NEVER alice's private or design-only team bot
      const listTool = injected.find((t) => t.name === "team_bot_list")!;
      const listRes = (await listTool.execute({}, makeToolCtx(primaryAgent, harness.paseo))) as {
        structuredContent: { bots: Array<{ id: string }> };
      };
      expect(listRes.structuredContent.bots.map((b) => b.id).sort()).toEqual([
        "jerry-personal-peer",
        "team-core-bot",
      ]);

      // Direct team_bot_delegate to alice-private or team-design-only is strictly forbidden_scope
      const delegateTool = injected.find((t) => t.name === "team_bot_delegate")!;
      const blockedAlice = (await delegateTool.execute(
        { botId: "alice-private", task: "peek", mode: "async" },
        makeToolCtx(primaryAgent, harness.paseo),
      )) as { isError?: boolean; structuredContent?: { errorCode?: string } };
      expect(blockedAlice.isError).toBe(true);
      expect(blockedAlice.structuredContent?.errorCode).toBe("forbidden_scope");

      const blockedDesign = (await delegateTool.execute(
        { botId: "team-design-only", task: "peek", mode: "async" },
        makeToolCtx(primaryAgent, harness.paseo),
      )) as { isError?: boolean; structuredContent?: { errorCode?: string } };
      expect(blockedDesign.isError).toBe(true);
      expect(blockedDesign.structuredContent?.errorCode).toBe("forbidden_scope");

      // Non-primary standard bot with [] remains strict leaf (0 tools injected)
      const peerThread = memoryStore.listThreads("jerry-personal-peer")[0]!;
      const peerAgent = harness.agents.get(peerThread.agentId)!;
      const peerOpen = await trackedCoord.handleManagedBotOpenBefore(
        {
          request: {
            agentId: peerAgent.id,
            cwd: peerAgent.cwd,
            purpose: "interactive",
            tools: [],
            metadata: peerAgent.metadata,
            capabilities: { tools: true },
          },
        } as never,
        undefined,
        { paseo: harness.paseo } as never,
      );
      expect(peerOpen).toBeUndefined();

      // Narrowing Primary Bot to explicit subset restricts delegation to that subset only
      await trackedRuntime.updateBot(
        {
          botId: "jerry-primary-wide",
          actorMemberId: "jerry",
          allowedDelegateBotIds: ["team-core-bot"],
        },
        harness.paseo,
      );
      expect(isPrimaryPersonalBotDefaultDelegateScope(botStore.getBot("jerry-primary-wide")!)).toBe(
        false,
      );
      const blockedNarrowed = (await delegateTool.execute(
        { botId: "jerry-personal-peer", task: "not in subset", mode: "async" },
        makeToolCtx(primaryAgent, harness.paseo),
      )) as { isError?: boolean; structuredContent?: { errorCode?: string } };
      expect(blockedNarrowed.isError).toBe(true);
      expect(blockedNarrowed.structuredContent?.errorCode).toBe("not_allowlisted");

      // Reconcile is hook-silent on BOTH promote and clear, and idempotent when already clean
      const eventsBeforeReconcile = changeEvents.length;
      const clearRes = trackedRuntime.reconcilePrimaryPersonalBotFromPrefs(
        "jerry",
        "ez-dev1:remote-primary",
        "2026-12-17T12:00:00.000Z",
      );
      expect(clearRes).toEqual({
        changed: true,
        demotedBotIds: ["jerry-primary-wide"],
        promotedBotId: null,
      });
      expect(botStore.getBot("jerry-primary-wide")?.isPrimaryPersonalBot).toBe(false);
      expect(changeEvents.length).toBe(eventsBeforeReconcile);

      // Idempotent second clear does not write
      expect(
        trackedRuntime.reconcilePrimaryPersonalBotFromPrefs(
          "jerry",
          "ez-dev1:remote-primary",
          "2026-12-17T12:00:00.000Z",
        ),
      ).toEqual({ changed: false, demotedBotIds: [], promotedBotId: null });

      // Promote back silently via reconcile
      const promoteRes = trackedRuntime.reconcilePrimaryPersonalBotFromPrefs(
        "jerry",
        "m4:jerry-personal-peer",
        "2026-12-17T12:05:00.000Z",
      );
      expect(promoteRes).toEqual({
        changed: true,
        demotedBotIds: [],
        promotedBotId: "jerry-personal-peer",
      });
      expect(botStore.getBot("jerry-personal-peer")?.isPrimaryPersonalBot).toBe(true);
      expect(changeEvents.length).toBe(eventsBeforeReconcile);

      // CTO Trap A: resolvePreferredPrimaryBotKey + resolvePrimaryPersonalBotSelection
      expect(
        resolvePreferredPrimaryBotKey({ primaryBotKey: null, primaryBotUpdatedAt: null }),
      ).toBeUndefined();
      expect(
        resolvePreferredPrimaryBotKey({
          primaryBotKey: null,
          primaryBotUpdatedAt: "2026-12-17T12:00:00.000Z",
        }),
      ).toBeNull();
      expect(
        resolvePreferredPrimaryBotKey({
          primaryBotKey: "ez-dev1:chief",
          primaryBotUpdatedAt: "2026-12-17T12:00:00.000Z",
        }),
      ).toBe("ez-dev1:chief");

      const legacyCandidates = [
        {
          hostId: "m4",
          bot: {
            id: "b-local",
            name: "Local",
            scope: "personal" as const,
            ownerMemberId: "jerry",
            isPrimaryPersonalBot: true,
            createdAt: "2026-12-16T00:00:00.000Z",
          },
        },
        {
          hostId: "ez-dev1",
          bot: {
            id: "a-remote",
            name: "Remote",
            scope: "personal" as const,
            ownerMemberId: "jerry",
            isPrimaryPersonalBot: false,
            createdAt: "2026-12-15T00:00:00.000Z",
          },
        },
      ];
      // Legacy device (primaryBotUpdatedAt: null -> undefined) preserves local primary badge
      expect(
        resolvePrimaryPersonalBotSelection(
          legacyCandidates,
          "jerry",
          new Set(["m4"]),
          resolvePreferredPrimaryBotKey({ primaryBotKey: null, primaryBotUpdatedAt: null }),
        )?.bot.id,
      ).toBe("b-local");
      // Explicit cleared sync returns null
      expect(
        resolvePrimaryPersonalBotSelection(
          legacyCandidates,
          "jerry",
          new Set(["m4"]),
          resolvePreferredPrimaryBotKey({
            primaryBotKey: null,
            primaryBotUpdatedAt: "2026-12-17T12:00:00.000Z",
          }),
        ),
      ).toBeNull();
      // Synced key picks remote primary & sortBotsForDock anchors it at slot 0 ahead of pinned items
      const pickedRemote = resolvePrimaryPersonalBotSelection(
        legacyCandidates,
        "jerry",
        new Set(["m4"]),
        "ez-dev1:a-remote",
      );
      expect(pickedRemote?.bot.id).toBe("a-remote");
      const sortedWithAnchor = sortBotsForDock(
        legacyCandidates,
        ["m4:b-local"],
        ["m4:b-local"],
        makeBotDockKey(pickedRemote!.hostId, pickedRemote!.bot.id),
      );
      expect(sortedWithAnchor.map((i) => i.bot.id)).toEqual(["a-remote", "b-local"]);
    } finally {
      trackedCoord.dispose();
    }
  });

  it("BOT_CREATE_STARTER_PRESETS deprecates fixed 3-type create taxonomy, adds reviewer starter pack, reuses single source of truth for ops/conductor, and keeps version: 1 messenger compat", () => {
    expect(BOT_CREATE_STARTER_PRESETS.map((p) => p.id)).toEqual([
      "custom",
      "reviewer",
      "ops",
      "conductor",
    ]);
    expect(resolveCreateStarterPresetId("messenger")).toBe("custom");
    expect(resolveCreateStarterPresetId(undefined)).toBe("custom");
    expect(BotTemplateIdSchema.parse("messenger")).toBe("messenger");

    const reviewer = BOT_CREATE_STARTER_PRESETS.find((p) => p.id === "reviewer")!;
    expect(reviewer.baseTemplateId).toBe("custom");
    expect(reviewer.defaultAttachmentRole).toBe("approver");
    expect(reviewer.planGateEnabled).toBe(true);
    expect(reviewer.recommendedToolGroups).toEqual(["ops", "notify"]);
    expect(reviewer.defaultSoulMarkdown.trim().length).toBeGreaterThan(20);
    expect(reviewer.defaultAgentsMarkdown.trim().length).toBeGreaterThan(20);

    const opsLegacy = BOT_STARTER_TEMPLATES.find((t) => t.id === "ops")!;
    const opsCreate = BOT_CREATE_STARTER_PRESETS.find((p) => p.id === "ops")!;
    expect(opsCreate.defaultSoulMarkdown).toBe(opsLegacy.defaultSoulMarkdown);
    expect(opsCreate.defaultAgentsMarkdown).toBe(opsLegacy.defaultAgentsMarkdown);
    expect(opsCreate.recommendedToolGroups).toBe(opsLegacy.recommendedToolGroups);

    const condLegacy = BOT_STARTER_TEMPLATES.find((t) => t.id === "conductor")!;
    const condCreate = BOT_CREATE_STARTER_PRESETS.find((p) => p.id === "conductor")!;
    expect(condCreate.defaultSoulMarkdown).toBe(condLegacy.defaultSoulMarkdown);
    expect(condCreate.defaultAgentsMarkdown).toBe(condLegacy.defaultAgentsMarkdown);
    expect(condCreate.recommendedToolGroups).toBe(condLegacy.recommendedToolGroups);
  });

  it("bot_dispatch_agent action='create' passes background: false explicitly to workspace agents.create", async () => {
    const harness = createPhase2Harness();
    const created = await runtime.createBot(
      {
        id: "dispatch-fg-bot",
        name: "Dispatch Foreground Bot",
        templateId: "conductor",
        scope: "personal",
        actorMemberId: "jerry",
        enabledBuiltinToolGroups: ["orchestration"],
      },
      harness.paseo,
    );
    const bot = botStore.getBot(created.summary.bot.id)!;
    const primaryThread = memoryStore.listThreads(bot.id)[0]!;
    const botAgent = harness.agents.get(primaryThread.agentId)!;
    const tools = createBotBuiltinTools({
      bot,
      hostId: "m4",
      botStore,
      memoryStore,
    });
    const dispatchTool = tools.find((t) => t.name === "bot_dispatch_agent")!;
    const res = await dispatchTool.execute(
      {
        action: "create",
        workspaceId: "ws_app",
        prompt: "Run foreground evaluation task",
        title: "Eval Task",
        provider: "claude/sonnet",
        confirmed: true,
      },
      makeToolCtx(botAgent, harness.paseo) as never,
    );

    expect(res.isError).toBeUndefined();
    expect(harness.wsCreateCalls).toHaveLength(1);
    expect(harness.wsCreateCalls[0]?.workspaceId).toBe("ws_app");
    expect(harness.wsCreateCalls[0]?.background).toBe(false);
  });

  it("preserves depth<=2 chain deferred settlement when leaf bot dispatches workspace worker", async () => {
    const harness = createPhase2Harness();
    await runtime.createBot(
      {
        id: "chain-leaf",
        name: "Chain Leaf",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        allowedDelegateBotIds: [],
      },
      harness.paseo,
    );
    await runtime.createBot(
      {
        id: "chain-mid",
        name: "Chain Mid",
        templateId: "conductor",
        scope: "team",
        actorMemberId: "jerry",
        allowedDelegateBotIds: ["chain-leaf"],
      },
      harness.paseo,
    );
    const session: MockAgentState = {
      id: "ag_chain_session",
      workspaceId: "ws_app",
      cwd: "/repos/paseo-app",
      title: "Chain Session",
      status: "running",
      labels: { owner: "jerry" },
      metadata: { [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["chain-mid"] },
      pendingPermissions: [],
    };
    harness.registerAgent(session);

    const openSess = await coordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: session.id,
          workspaceId: session.workspaceId,
          cwd: session.cwd,
          reason: "create",
          purpose: "interactive",
          title: session.title,
          background: false,
          labels: session.labels,
          metadata: session.metadata,
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      { paseo: harness.paseo } as never,
    );
    const sessDelegate = (
      openSess as { tools: Array<{ name: string; execute: Function }> }
    ).tools.find((t) => t.name === "team_bot_delegate")!;

    await sessDelegate.execute(
      { botId: "chain-mid", task: "Orchestrate fix", mode: "async" },
      makeToolCtx(session, harness.paseo),
    );
    const midDel = memoryStore.listDelegationsForCaller(session.id)[0]!;
    expect(midDel.depth).toBe(1);

    const midOpen = await coordinator.handleManagedBotOpenBefore(
      {
        request: {
          agentId: midDel.botAgentId,
          cwd: botStore.resolveBotDir("chain-mid"),
          purpose: "interactive",
          tools: [],
          metadata: {
            [TEAM_COLLAB_BOT_ID_META_KEY]: "chain-mid",
            [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: midDel.botThreadId,
          },
          capabilities: { tools: true },
        },
      } as never,
      undefined,
      { paseo: harness.paseo } as never,
    );
    const midDelegate = (
      midOpen as { tools: Array<{ name: string; execute: Function }> }
    ).tools.find((t) => t.name === "team_bot_delegate")!;

    await midDelegate.execute(
      { botId: "chain-leaf", task: "Dispatch worker fix", mode: "async" },
      makeToolCtx(harness.agents.get(midDel.botAgentId)!, harness.paseo),
    );
    const leafDel = memoryStore.listDelegationsForCaller(midDel.botAgentId)[0]!;
    expect(leafDel.depth).toBe(2);

    // Leaf bot dispatches a workspace worker and finishes turn 1 -> stays running (mid also stays running)
    memoryStore.createBotDispatch({
      sourceBotId: "chain-leaf",
      sourceThreadId: leafDel.botThreadId,
      targetAgentId: "ag_chain_worker",
      workspaceId: "ws_app",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "Apply patch",
    });
    await coordinator.handleBotTurnAfter({
      botAgentId: leafDel.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "Worker dispatched",
      paseo: harness.paseo,
    });
    await coordinator.handleBotTurnAfter({
      botAgentId: midDel.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "Waiting for leaf",
      paseo: harness.paseo,
    });
    expect(memoryStore.getDelegation(leafDel.delegationId)?.status).toBe("running");
    expect(memoryStore.getDelegation(midDel.delegationId)?.status).toBe("running");
    expect(harness.sentMessages.filter((m) => m.agentId === session.id)).toHaveLength(0);

    // Worker completes -> leaf settles -> mid settles -> session receives final result
    await runtime.handleDispatchedAgentTurnAfter({
      agentId: "ag_chain_worker",
      workspaceId: "ws_app",
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultSummary: "Patch green",
      paseo: harness.paseo,
    });
    await coordinator.handleBotTurnAfter({
      botAgentId: leafDel.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "Leaf verified patch green",
      paseo: harness.paseo,
    });
    expect(memoryStore.getDelegation(leafDel.delegationId)?.status).toBe("completed");
    expect(memoryStore.getDelegation(midDel.delegationId)?.status).toBe("running");

    await coordinator.handleBotTurnAfter({
      botAgentId: midDel.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "Chain complete: patch green",
      paseo: harness.paseo,
    });
    expect(memoryStore.getDelegation(midDel.delegationId)?.status).toBe("completed");
    expect(
      harness.sentMessages.some(
        (m) => m.agentId === session.id && m.text.includes("Chain complete: patch green"),
      ),
    ).toBe(true);
  });

  it("inherits depth=2 and delegationChain from settled delegation thread history and blocks 3rd hop on follow-up", async () => {
    const harness = createPhase2Harness();
    await runtime.createBot(
      {
        id: "d2-leaf",
        name: "D2 Leaf",
        templateId: "ops",
        scope: "team",
        teamSlug: "core",
        actorMemberId: "jerry",
      },
      harness.paseo,
    );
    await runtime.createBot(
      {
        id: "d2-mid",
        name: "D2 Mid",
        templateId: "conductor",
        scope: "team",
        teamSlug: "core",
        actorMemberId: "jerry",
        allowedDelegateBotIds: ["d2-leaf"],
      },
      harness.paseo,
    );
    await runtime.createBot(
      {
        id: "d2-root",
        name: "D2 Root",
        templateId: "conductor",
        scope: "personal",
        actorMemberId: "jerry",
        allowedDelegateBotIds: ["d2-mid"],
      },
      harness.paseo,
    );

    const midDelThread = "thr_del_settled_d2";
    const midDelAgentId = "ag_settled_d2";
    memoryStore.upsertThread({
      threadId: midDelThread,
      botId: "d2-mid",
      agentId: midDelAgentId,
      title: "Delegate · D2 settled",
      isPrimary: false,
      createdByMemberId: "jerry",
      kind: "delegation",
      createdAt: "2026-12-21T00:00:00.000Z",
      lastActivityAt: "2026-12-21T00:10:00.000Z",
    });
    memoryStore.createDelegation({
      delegationId: "del_settled_d2",
      callerAgentId: "ag_root_src",
      callerWorkspaceId: null,
      callerTitle: "Root",
      callerBotId: "d2-root",
      depth: 2,
      delegationChain: ["d2-root", "d2-mid"],
      botId: "d2-mid",
      botName: "D2 Mid",
      botThreadId: midDelThread,
      botAgentId: midDelAgentId,
      actorMemberId: "jerry",
      taskSummary: "Already settled depth 2 work",
      intent: "task",
      mode: "async",
      status: "completed",
      resultSummary: "Completed earlier",
      callbackDelivered: true,
      createdAt: "2026-12-21T00:00:00.000Z",
      updatedAt: "2026-12-21T00:10:00.000Z",
      completedAt: "2026-12-21T00:10:00.000Z",
    });

    const midAgent = {
      id: midDelAgentId,
      cwd: "",
      title: "Delegate · D2 settled",
      metadata: {
        "team-collab.bot-id": "d2-mid",
        "team-collab.bot-thread-id": midDelThread,
      },
      labels: {},
    };
    const openMid = await coordinator.handleManagedBotOpenBefore(
      {
        request: {
          agentId: midAgent.id,
          cwd: midAgent.cwd,
          purpose: "interactive",
          tools: [],
          metadata: midAgent.metadata,
          capabilities: { tools: true },
        },
      } as never,
      undefined,
      { paseo: harness.paseo } as never,
    );
    // Settled depth=2 thread inherits depth=2 so open.before withholds delegation tools
    const midTools =
      (openMid as { tools?: Array<{ name: string; execute: Function }> })?.tools ?? [];
    expect(midTools.find((t) => t.name === "team_bot_delegate")).toBeUndefined();

    // Even if team_bot_delegate is invoked directly from that settled depth=2 thread,
    // runtime execution still hard-blocks hop 3 with depth_limit_exceeded.
    const rootThread = memoryStore.listThreads("d2-root")[0]!;
    const rootAgent = harness.agents.get(rootThread.agentId)!;
    const openRoot = await coordinator.handleManagedBotOpenBefore(
      {
        request: {
          agentId: rootAgent.id,
          cwd: rootAgent.cwd,
          purpose: "interactive",
          tools: [],
          metadata: rootAgent.metadata,
          capabilities: { tools: true },
        },
      } as never,
      undefined,
      { paseo: harness.paseo } as never,
    );
    const rootTools =
      (openRoot as { tools?: Array<{ name: string; execute: Function }> })?.tools ?? [];
    const delegateTool = rootTools.find((t) => t.name === "team_bot_delegate");
    expect(delegateTool).toBeDefined();
    const hop3Res = (await delegateTool!.execute(
      { botId: "d2-leaf", task: "Attempt 3rd hop after settlement", mode: "async" },
      makeToolCtx(midAgent as never, harness.paseo) as never,
    )) as { isError?: boolean; structuredContent?: { errorCode?: string; currentDepth?: number } };
    expect(hop3Res.isError).toBe(true);
    expect(hop3Res.structuredContent?.errorCode).toBe("depth_limit_exceeded");
    expect(hop3Res.structuredContent?.currentDepth).toBe(2);
  });
});
