// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotDelegationCoordinator } from "../server/bot-delegation.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotNotifier } from "../server/bot-notifier.js";
import {
  BotRuntime,
  computeDelegationThreadId,
  computeTaskDelegationThreadId,
} from "../server/bot-runtime.js";
import { BotScheduler } from "../server/bot-scheduler.js";
import { BotStore } from "../server/bot-store.js";
import { BotTaskService } from "../server/bot-task-service.js";
import { SecretStore } from "../server/secret-store.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  DEFAULT_BOT_GUARDRAILS,
  parseBotReviewVerdict,
  resolveBotThreadKind,
  TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY,
  TEAM_COLLAB_ATTACHED_BOTS_META_KEY,
  TEAM_COLLAB_ATTACHED_BOTS_SYNC_META_KEY,
  TEAM_COLLAB_BOT_ID_META_KEY,
} from "../shared/bots.js";
import { BOT_TASK_MAX_TREE_DEPTH } from "../shared/contracts.js";
import { TEAM_COLLAB_OWNER_META_KEY, type TeamMemberProfile } from "../shared/settings.js";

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

const ALICE_OWNER_META = {
  id: "alice",
  name: "Alice",
  email: "alice@example.com",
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
  status: "idle" | "running" | "error" | "closed";
  background?: boolean;
  archivedAt?: string | null;
  lastActivityAt?: string;
  labels: Record<string, string>;
  metadata: Record<string, unknown>;
  pendingPermissions: Array<{ id: string }>;
  capabilities?: { tools?: boolean };
  waitingOn?: number;
  localWaitingOn?: number;
  backgroundItems?: Array<{ id: string; status?: string }>;
}

function createMockPaseoHarness(options?: { failReloadAgentIds?: Set<string> }) {
  let seq = 1;
  const agents = new Map<string, MockAgentState>();
  const workspaces = new Map<
    string,
    {
      id: string;
      name: string;
      projectId: string;
      projectName: string;
      workspaceDirectory: string;
      branch?: string;
      metadata?: Record<string, unknown>;
    }
  >([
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
    [
      "ws_other",
      {
        id: "ws_other",
        name: "billing-svc",
        projectId: "proj_other",
        projectName: "billing-svc",
        workspaceDirectory: "/repos/billing-svc",
        branch: "main",
        metadata: { [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER_META },
      },
    ],
  ]);
  const sentMessages: Array<{ agentId: string; text: string; options?: unknown }> = [];
  const reloadCalls: string[] = [];

  const toAgentObj = (ag: MockAgentState) => ({
    id: ag.id,
    workspaceId: ag.workspaceId,
    parentAgentId: ag.parentAgentId ?? null,
    provider: ag.provider ?? "claude",
    cwd: ag.cwd,
    title: ag.title,
    status: ag.status,
    background: Boolean(ag.background),
    archivedAt: ag.archivedAt ?? null,
    lastActivityAt: ag.lastActivityAt ?? null,
    labels: ag.labels,
    metadata: ag.metadata,
    pendingPermissions: ag.pendingPermissions,
    capabilities: ag.capabilities ?? { tools: true },
    waitingOn: ag.waitingOn ?? 0,
    localWaitingOn: ag.localWaitingOn ?? 0,
  });

  const makeRef = (agentId: string) => ({
    id: agentId,
    backgroundWork: {
      list: async () => agents.get(agentId)?.backgroundItems ?? [],
    },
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
    send: async (text: string, sendOptions?: unknown) => {
      sentMessages.push({ agentId, text, options: sendOptions });
    },
    setMetadata: async (patch: Record<string, unknown>) => {
      const ag = agents.get(agentId);
      if (!ag) throw new Error(`Unknown agent ${agentId}`);
      const next = { ...ag.metadata };
      for (const [k, v] of Object.entries(patch)) {
        if (v === null) {
          delete next[k];
        } else {
          next[k] = v;
        }
      }
      ag.metadata = next;
      return { agent: toAgentObj(ag) };
    },
    reload: async () => {
      reloadCalls.push(agentId);
      if (options?.failReloadAgentIds?.has(agentId)) {
        throw new Error("Transient reload failure");
      }
    },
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
        const id = `ag_bot_${seq++}`;
        const state: MockAgentState = {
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
        };
        agents.set(id, state);
        return makeRef(id);
      },
      get: async (id: string) => {
        const ag = agents.get(id);
        return ag ? { agent: toAgentObj(ag) } : null;
      },
      list: async (opts?: { includeBackground?: boolean }) => ({
        entries: Array.from(agents.values())
          .filter((ag) => opts?.includeBackground === true || !ag.background)
          .map((ag) => ({ agent: toAgentObj(ag) })),
        pageInfo: { hasNextPage: false, endCursor: null },
      }),
      ref: (id: string) => makeRef(id),
    },
  } as unknown as PluginHookContext["paseo"];

  return {
    paseo,
    agents,
    workspaces,
    sentMessages,
    reloadCalls,
    registerAgent(state: MockAgentState) {
      agents.set(state.id, state);
    },
  };
}

function makeToolContext(ag: MockAgentState, paseo: PluginHookContext["paseo"]) {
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

describe("BotDelegationCoordinator and bot_delegations store", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let secretStore: SecretStore;
  let scheduler: BotScheduler;
  let runtime: BotRuntime;
  let coordinator: BotDelegationCoordinator;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-delegation-"));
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
    vi.useRealTimers();
  });

  it("supports bot_delegations CRUD, atomic delivery claims, countAutoRunsSince, and deleteBotData cleanup", () => {
    const nowIso = "2026-12-16T00:00:00.000Z";
    const record = memoryStore.createDelegation({
      delegationId: "del_1",
      botId: "ops-bot",
      botName: "Ops Bot",
      botThreadId: "thr_del_1",
      botAgentId: "ag_bot_1",
      callerAgentId: "ag_caller_1",
      callerWorkspaceId: "ws_app",
      callerTitle: "Fix checkout race",
      actorMemberId: "jerry",
      taskSummary: "Check CI queue",
      mode: "sync",
      status: "running",
      resultSummary: null,
      callbackDelivered: false,
      createdAt: nowIso,
      updatedAt: nowIso,
      completedAt: null,
    });
    expect(record.delegationId).toBe("del_1");
    expect(record.status).toBe("running");
    expect(record.callbackDelivered).toBe(false);

    expect(memoryStore.getDelegation("del_1")?.taskSummary).toBe("Check CI queue");
    expect(memoryStore.listDelegationsForCaller("ag_caller_1")).toHaveLength(1);
    expect(memoryStore.getOldestActiveDelegationByBotAgentId("ag_bot_1")?.delegationId).toBe(
      "del_1",
    );

    const updated = memoryStore.updateDelegationStatus("del_1", {
      status: "waiting_permission",
      resultSummary: "Needs bash permission",
    });
    expect(updated?.status).toBe("waiting_permission");
    expect(memoryStore.getOldestActiveDelegationByBotAgentId("ag_bot_1")?.status).toBe(
      "waiting_permission",
    );

    const finished = memoryStore.updateDelegationStatus("del_1", {
      status: "completed",
      resultSummary: "All checks green",
      completedAt: new Date().toISOString(),
    });
    expect(finished?.status).toBe("completed");
    expect(memoryStore.getOldestActiveDelegationByBotAgentId("ag_bot_1")).toBeNull();

    // Only the first atomic claim wins
    expect(memoryStore.deliveryGate.claimDelegationDelivery("del_1")).toBe(true);
    expect(memoryStore.deliveryGate.claimDelegationDelivery("del_1")).toBe(false);
    expect(memoryStore.getDelegation("del_1")?.callbackDelivered).toBe(true);

    // countAutoRunsSince includes "delegation"
    memoryStore.recordTriggerRun({
      runId: "run_del_1",
      botId: "ops-bot",
      source: "delegation",
      triggerId: "del_1",
      status: "queued",
      summary: "Delegated run",
      createdAt: new Date().toISOString(),
    });
    const hourAgo = new Date(Date.now() - 3600_000).toISOString();
    expect(memoryStore.countAutoRunsSince("ops-bot", hourAgo)).toBe(1);

    memoryStore.deleteBotData("ops-bot");
    expect(memoryStore.getDelegation("del_1")).toBeNull();
    expect(memoryStore.listDelegationsForCaller("ag_caller_1")).toHaveLength(0);
  });

  it("auto-attaches visible bots on agent.create.before honoring scope, project guardrails, explicit metadata, and skipping subagents/bots", async () => {
    const harness = createMockPaseoHarness();
    await runtime.createBot(
      {
        id: "bot-all",
        name: "Global Liaison",
        templateId: "conductor",
        scope: "team",
        actorMemberId: "jerry",
        autoAttachToAgents: "all",
      },
      harness.paseo,
    );
    await runtime.createBot(
      {
        id: "bot-scoped",
        name: "App Ops",
        templateId: "ops",
        scope: "personal",
        actorMemberId: "jerry",
        autoAttachToAgents: "allowed_projects",
        guardrails: { ...DEFAULT_BOT_GUARDRAILS, allowedProjectKeys: ["ws_app"] },
      },
      harness.paseo,
    );
    await runtime.createBot(
      {
        id: "bot-off",
        name: "Manual Bot",
        templateId: "custom",
        scope: "team",
        actorMemberId: "jerry",
        autoAttachToAgents: "off",
      },
      harness.paseo,
    );

    // Non-matching project excludes allowed_projects bot, keeps "all" bot
    const otherRes = await coordinator.handleAgentCreateBefore(
      {
        request: {
          workspaceId: "ws_other",
          config: { cwd: "/repos/billing-svc" },
          parentAgentId: null,
          background: false,
          labels: {},
          metadata: { [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER_META },
        },
      } as never,
      { paseo: harness.paseo, signal: new AbortController().signal } as never,
    );
    expect(otherRes?.metadata?.[TEAM_COLLAB_ATTACHED_BOTS_META_KEY]).toEqual(["bot-all"]);

    // Matching project + Jerry includes both; Alice cannot see Jerry's personal bot
    const appResJerry = await coordinator.handleAgentCreateBefore(
      {
        request: {
          workspaceId: "ws_app",
          config: { cwd: "/repos/paseo-app" },
          parentAgentId: null,
          background: false,
          labels: {},
          metadata: { [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER_META },
        },
      } as never,
      { paseo: harness.paseo, signal: new AbortController().signal } as never,
    );
    expect(appResJerry?.metadata?.[TEAM_COLLAB_ATTACHED_BOTS_META_KEY]).toEqual([
      "bot-all",
      "bot-scoped",
    ]);

    const appResAlice = await coordinator.handleAgentCreateBefore(
      {
        request: {
          workspaceId: "ws_app",
          config: { cwd: "/repos/paseo-app" },
          parentAgentId: null,
          background: false,
          labels: {},
          metadata: { [TEAM_COLLAB_OWNER_META_KEY]: ALICE_OWNER_META },
        },
      } as never,
      { paseo: harness.paseo, signal: new AbortController().signal } as never,
    );
    expect(appResAlice?.metadata?.[TEAM_COLLAB_ATTACHED_BOTS_META_KEY]).toEqual(["bot-all"]);

    // Explicit opt-out or selection skips auto-attach override
    const explicitEmpty = await coordinator.handleAgentCreateBefore(
      {
        request: {
          workspaceId: "ws_app",
          config: { cwd: "/repos/paseo-app" },
          parentAgentId: null,
          background: false,
          labels: {},
          metadata: {
            [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER_META,
            [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: [],
          },
        },
      } as never,
      { paseo: harness.paseo, signal: new AbortController().signal } as never,
    );
    expect(explicitEmpty).toBeUndefined();

    // Child subagent is skipped
    const childRes = await coordinator.handleAgentCreateBefore(
      {
        request: {
          workspaceId: "ws_app",
          cwd: "/repos/paseo-app",
          parentAgentId: "ag_parent",
          background: false,
          labels: {},
          metadata: {},
        },
      } as never,
      { paseo: harness.paseo, signal: new AbortController().signal } as never,
    );
    expect(childRes).toBeUndefined();

    // Managed bot session is skipped
    const botSessionRes = await coordinator.handleAgentCreateBefore(
      {
        request: {
          workspaceId: null,
          cwd: botStore.resolveBotDir("bot-all"),
          parentAgentId: null,
          background: false,
          labels: {},
          metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "bot-all" },
        },
      } as never,
      { paseo: harness.paseo, signal: new AbortController().signal } as never,
    );
    expect(botSessionRes).toBeUndefined();
  });

  it("injects delegation tools and prompt on agent.open.before only when bots are attached and tools are enabled", async () => {
    const harness = createMockPaseoHarness();
    await runtime.createBot(
      {
        id: "ops-helper",
        name: "Ops Helper",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
      },
      harness.paseo,
    );

    const openNone = await coordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_none",
          workspaceId: "ws_app",
          cwd: "/repos/paseo-app",
          reason: "create",
          purpose: "interactive",
          title: "No Bots",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      { paseo: harness.paseo, signal: new AbortController().signal } as never,
    );
    expect(openNone).toBeUndefined();

    const openNoToolsCap = await coordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_disabled_tools",
          workspaceId: "ws_app",
          cwd: "/repos/paseo-app",
          reason: "create",
          purpose: "interactive",
          title: "Disabled Tools",
          background: false,
          labels: {},
          metadata: { [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["ops-helper"] },
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: false },
        },
      } as never,
      { paseo: harness.paseo, signal: new AbortController().signal } as never,
    );
    expect(openNoToolsCap).toBeUndefined();

    const openAttached = await coordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_caller",
          workspaceId: "ws_app",
          cwd: "/repos/paseo-app",
          reason: "create",
          purpose: "interactive",
          title: "Main Feature",
          background: false,
          labels: {},
          metadata: { [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["ops-helper"] },
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      { paseo: harness.paseo, signal: new AbortController().signal } as never,
    );
    expect(openAttached).toBeDefined();
    expect(openAttached?.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["team_bot_list", "team_bot_delegate", "team_bot_delegation_status"]),
    );
    expect(openAttached?.appendSystemPrompt?.[0]).toContain("ops-helper");
  });

  it("handles sync inline completion, dedicated thread reuse, and avoids double callback delivery", async () => {
    const harness = createMockPaseoHarness();
    await runtime.createBot(
      {
        id: "ops-helper",
        name: "Ops Helper",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
      },
      harness.paseo,
    );

    const callerAgent: MockAgentState = {
      id: "ag_caller_sync",
      workspaceId: "ws_app",
      cwd: "/repos/paseo-app",
      title: "Deploy Fix",
      status: "running",
      labels: { owner: "jerry" },
      metadata: { [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["ops-helper"] },
      pendingPermissions: [],
    };
    harness.registerAgent(callerAgent);

    const openRes = await coordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: callerAgent.id,
          workspaceId: callerAgent.workspaceId,
          cwd: callerAgent.cwd,
          reason: "create",
          purpose: "interactive",
          title: callerAgent.title,
          background: false,
          labels: callerAgent.labels,
          metadata: callerAgent.metadata,
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      { paseo: harness.paseo, signal: new AbortController().signal } as never,
    );
    const listTool = openRes!.tools.find((t) => t.name === "team_bot_list")!;
    const delegateTool = openRes!.tools.find((t) => t.name === "team_bot_delegate")!;
    const statusTool = openRes!.tools.find((t) => t.name === "team_bot_delegation_status")!;
    const ctx = makeToolContext(callerAgent, harness.paseo);

    const listResult = await listTool.execute({}, ctx as never);
    expect(listResult.text).toContain("ops-helper");
    expect(listResult.text).toContain("Ops Helper");

    // 1. Sync inline completion returns result without sending queued [Bot Result]
    const syncPromise = delegateTool.execute(
      {
        botId: "ops-helper",
        task: "Inspect CI logs for PR #42",
        contextSummary: "Branch feat/bots failed smoke check.",
        mode: "sync",
        timeoutSec: 30,
      },
      ctx as never,
    );
    await new Promise((resolve) => setTimeout(resolve, 25));

    const delegationsAfterDispatch = memoryStore.listDelegationsForCaller(callerAgent.id);
    expect(delegationsAfterDispatch).toHaveLength(1);
    const firstDel = delegationsAfterDispatch[0]!;
    expect(harness.sentMessages.some((m) => m.agentId === firstDel.botAgentId)).toBe(true);

    await coordinator.handleBotTurnAfter({
      botAgentId: firstDel.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "CI lint check failed on line 18 of preview.tsx",
      paseo: harness.paseo,
    });

    const syncOut = await syncPromise;
    expect(syncOut.isError).not.toBe(true);
    expect(syncOut.text).toContain("completed");
    expect(syncOut.text).toContain("CI lint check failed on line 18 of preview.tsx");
    expect(harness.sentMessages.filter((m) => m.agentId === callerAgent.id)).toHaveLength(0);

    // Calling handleBotTurnAfter again later does not duplicate delivery
    await coordinator.handleBotTurnAfter({
      botAgentId: firstDel.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "Duplicate",
      paseo: harness.paseo,
    });
    expect(harness.sentMessages.filter((m) => m.agentId === callerAgent.id)).toHaveLength(0);

    // 2. Second delegation from same caller to same bot reuses the exact same thread & botAgentId
    const asyncOut = await delegateTool.execute(
      {
        botId: "ops-helper",
        task: "Check staging container health",
        mode: "async",
      },
      ctx as never,
    );
    expect(asyncOut.isError).not.toBe(true);
    expect(asyncOut.text).toContain("Running asynchronously");
    expect(
      (asyncOut as { structuredContent?: { status?: string } }).structuredContent?.status,
    ).toBe("running");

    const allCallerDels = memoryStore.listDelegationsForCaller(callerAgent.id);
    expect(allCallerDels).toHaveLength(2);
    expect(allCallerDels[0]?.botThreadId).toBe(firstDel.botThreadId);
    expect(allCallerDels[0]?.botAgentId).toBe(firstDel.botAgentId);

    const brainThreads = memoryStore.listThreads("ops-helper");
    const delThreads = brainThreads.filter((t) => resolveBotThreadKind(t) === "delegation");
    expect(delThreads).toHaveLength(1);
    expect(delThreads[0]?.title).toBe("Inspect CI logs for PR #42");

    const statusOut = await statusTool.execute(
      { delegationId: allCallerDels[0]!.delegationId },
      ctx as never,
    );
    expect(statusOut.text).toContain(allCallerDels[0]!.delegationId);
    expect(statusOut.text).toContain("running");

    // Completing async delegation queues exactly one [Bot Result] back into callerAgent
    await coordinator.handleBotTurnAfter({
      botAgentId: firstDel.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "Staging pod healthy (200 OK)",
      paseo: harness.paseo,
    });
    const callbacks = harness.sentMessages.filter((m) => m.agentId === callerAgent.id);
    expect(callbacks).toHaveLength(1);
    expect(callbacks[0]?.text).toContain("[Bot Result ·");
    expect(callbacks[0]?.text).toContain("Staging pod healthy (200 OK)");
    expect(callbacks[0]?.options).toEqual({ activeTurnBehavior: "queue" });
  });

  it("falls back cleanly from sync timeout, waiting_permission, and asks_user to delayed async delivery", async () => {
    vi.useFakeTimers();
    const harness = createMockPaseoHarness();
    await runtime.createBot(
      {
        id: "ops-helper",
        name: "Ops Helper",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
      },
      harness.paseo,
    );

    const callerAgent: MockAgentState = {
      id: "ag_caller_async",
      workspaceId: "ws_app",
      cwd: "/repos/paseo-app",
      title: "Timeout & Pause Tests",
      status: "running",
      labels: { owner: "jerry" },
      metadata: { [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["ops-helper"] },
      pendingPermissions: [],
    };
    harness.registerAgent(callerAgent);

    const openRes = await coordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: callerAgent.id,
          workspaceId: callerAgent.workspaceId,
          cwd: callerAgent.cwd,
          reason: "create",
          purpose: "interactive",
          title: callerAgent.title,
          background: false,
          labels: callerAgent.labels,
          metadata: callerAgent.metadata,
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      { paseo: harness.paseo, signal: new AbortController().signal } as never,
    );
    const delegateTool = openRes!.tools.find((t) => t.name === "team_bot_delegate")!;
    const ctx = makeToolContext(callerAgent, harness.paseo);

    // A. Sync timeout -> returns async handoff notice, then completes via queue callback
    const timeoutPromise = delegateTool.execute(
      {
        botId: "ops-helper",
        task: "Long build diagnostic",
        mode: "sync",
        timeoutSec: 5,
      },
      ctx as never,
    );
    await vi.advanceTimersByTimeAsync(5100);
    const timedOutResult = await timeoutPromise;
    expect(timedOutResult.isError).not.toBe(true);
    expect(timedOutResult.text).toContain("is still working");
    expect(
      (timedOutResult as { structuredContent?: { mode?: string } }).structuredContent?.mode,
    ).toBe("async_fallback");
    const delA = memoryStore.listDelegationsForCaller(callerAgent.id)[0]!;
    expect(delA.syncFallback).toBe(true);

    await coordinator.handleBotTurnAfter({
      botAgentId: delA.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "Finished after timeout",
      paseo: harness.paseo,
    });
    expect(memoryStore.getDelegation(delA.delegationId)?.callbackDeliveredAt).toBeTruthy();
    expect(harness.sentMessages.filter((m) => m.agentId === callerAgent.id)).toHaveLength(1);
    expect(harness.sentMessages.filter((m) => m.agentId === callerAgent.id)[0]?.text).toContain(
      "Finished after timeout",
    );

    // B. waiting_permission pauses sync waiter, resumes on handleBotPermissionResolved, delivers after completion
    const permPromise = delegateTool.execute(
      {
        botId: "ops-helper",
        task: "Restart staging worker",
        mode: "auto",
        timeoutSec: 60,
      },
      ctx as never,
    );
    await vi.advanceTimersByTimeAsync(20);
    const delB = memoryStore.listDelegationsForCaller(callerAgent.id)[0]!;
    coordinator.handleBotPermissionRequested(delB.botAgentId);
    const pausedOut = await permPromise;
    expect(memoryStore.getDelegation(delB.delegationId)?.syncFallback).toBe(true);
    expect(pausedOut.text).toContain("waiting for user approval");
    expect(
      (pausedOut as { structuredContent?: { status?: string } }).structuredContent?.status,
    ).toBe("waiting_permission");
    expect(memoryStore.getDelegation(delB.delegationId)?.status).toBe("waiting_permission");

    coordinator.handleBotPermissionResolved(delB.botAgentId);
    expect(memoryStore.getDelegation(delB.delegationId)?.status).toBe("running");

    await coordinator.handleBotTurnAfter({
      botAgentId: delB.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "Worker restarted after user approval",
      paseo: harness.paseo,
    });
    expect(harness.sentMessages.filter((m) => m.agentId === callerAgent.id)).toHaveLength(2);
    expect(harness.sentMessages.filter((m) => m.agentId === callerAgent.id)[1]?.text).toContain(
      "Worker restarted after user approval",
    );

    // C. asks_user sets needs_input and resolves waiter immediately, then delivers once user responds & bot completes
    const askPromise = delegateTool.execute(
      {
        botId: "ops-helper",
        task: "Pick release environment",
        mode: "sync",
        timeoutSec: 60,
      },
      ctx as never,
    );
    await vi.advanceTimersByTimeAsync(20);
    const delC = memoryStore.listDelegationsForCaller(callerAgent.id)[0]!;
    await coordinator.handleBotTurnAfter({
      botAgentId: delC.botAgentId,
      outcomeKind: "completed",
      stopKind: "asks_user",
      asksUser: true,
      resultText: "Deploy to canary or prod?",
      paseo: harness.paseo,
    });
    const askOut = await askPromise;
    expect(askOut.text).toContain("waiting for user reply");
    expect((askOut as { structuredContent?: { status?: string } }).structuredContent?.status).toBe(
      "needs_input",
    );
    expect(askOut.text).toContain("Deploy to canary or prod?");
    expect(memoryStore.getDelegation(delC.delegationId)?.status).toBe("needs_input");
    expect(harness.sentMessages.filter((m) => m.agentId === callerAgent.id)).toHaveLength(2);

    await coordinator.handleBotTurnAfter({
      botAgentId: delC.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "Deployed to canary",
      paseo: harness.paseo,
    });
    expect(harness.sentMessages.filter((m) => m.agentId === callerAgent.id)).toHaveLength(3);
    expect(harness.sentMessages.filter((m) => m.agentId === callerAgent.id)[2]?.text).toContain(
      "Deployed to canary",
    );
  });

  it("enforces depth=1, project, budget/rate guardrails, and cancels active delegations on agent archive/close", async () => {
    const harness = createMockPaseoHarness();
    await runtime.createBot(
      {
        id: "ops-scoped",
        name: "Scoped Ops",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        guardrails: {
          ...DEFAULT_BOT_GUARDRAILS,
          allowedProjectKeys: ["ws_app"],
          maxAutoRunsPerHour: 1,
        },
      },
      harness.paseo,
    );

    const callerOtherProject: MockAgentState = {
      id: "ag_wrong_ws",
      workspaceId: "ws_other",
      cwd: "/repos/billing-svc",
      title: "Other Service",
      status: "running",
      labels: { owner: "jerry" },
      metadata: { [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["ops-scoped"] },
      pendingPermissions: [],
    };
    harness.registerAgent(callerOtherProject);

    const openOther = await coordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: callerOtherProject.id,
          workspaceId: callerOtherProject.workspaceId,
          cwd: callerOtherProject.cwd,
          reason: "create",
          purpose: "interactive",
          title: callerOtherProject.title,
          background: false,
          labels: callerOtherProject.labels,
          metadata: callerOtherProject.metadata,
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      { paseo: harness.paseo, signal: new AbortController().signal } as never,
    );
    const delegateOther = openOther!.tools.find((t) => t.name === "team_bot_delegate")!;

    // Project guardrail blocks ws_other
    const projBlocked = await delegateOther.execute(
      { botId: "ops-scoped", task: "Do work", mode: "async" },
      makeToolContext(callerOtherProject, harness.paseo) as never,
    );
    expect(projBlocked.isError).toBe(true);
    expect(projBlocked.text).toContain("allowedProjectKeys");

    // Depth=1 blocks delegation if invoked from inside a bot session context
    const botCtxAgent: MockAgentState = {
      id: "ag_bot_caller",
      workspaceId: null,
      cwd: botStore.resolveBotDir("ops-scoped"),
      title: "Ops Bot",
      status: "running",
      labels: {},
      metadata: {
        [TEAM_COLLAB_BOT_ID_META_KEY]: "ops-scoped",
        [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["ops-scoped"],
      },
      pendingPermissions: [],
    };
    const depthBlocked = await delegateOther.execute(
      { botId: "ops-scoped", task: "Recurse", mode: "async" },
      makeToolContext(botCtxAgent, harness.paseo) as never,
    );
    expect(depthBlocked.isError).toBe(true);
    expect(depthBlocked.text).toContain("cannot delegate to itself");
    expect(
      (depthBlocked as { structuredContent?: { errorCode?: string } }).structuredContent?.errorCode,
    ).toBe("self_delegation");

    // Rate limit blocks after maxAutoRunsPerHour=1
    const callerAllowed: MockAgentState = {
      id: "ag_app_caller",
      workspaceId: "ws_app",
      cwd: "/repos/paseo-app",
      title: "App Work",
      status: "running",
      labels: { owner: "jerry" },
      metadata: { [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["ops-scoped"] },
      pendingPermissions: [],
    };
    harness.registerAgent(callerAllowed);
    const openApp = await coordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: callerAllowed.id,
          workspaceId: callerAllowed.workspaceId,
          cwd: callerAllowed.cwd,
          reason: "create",
          purpose: "interactive",
          title: callerAllowed.title,
          background: false,
          labels: callerAllowed.labels,
          metadata: callerAllowed.metadata,
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      { paseo: harness.paseo, signal: new AbortController().signal } as never,
    );
    const delegateApp = openApp!.tools.find((t) => t.name === "team_bot_delegate")!;
    const firstAllowed = await delegateApp.execute(
      { botId: "ops-scoped", task: "First task", mode: "async" },
      makeToolContext(callerAllowed, harness.paseo) as never,
    );
    expect(firstAllowed.isError).not.toBe(true);

    const secondRateLimited = await delegateApp.execute(
      { botId: "ops-scoped", task: "Second task", mode: "async" },
      makeToolContext(callerAllowed, harness.paseo) as never,
    );
    expect(secondRateLimited.isError).toBe(true);
    expect(secondRateLimited.text).toMatch(/rate|limit|hour|guardrail/i);

    // Archiving caller agent cancels active delegation and suppresses future caller delivery
    const activeDel = memoryStore.listDelegationsForCaller(callerAllowed.id)[0]!;
    expect(activeDel.status).toBe("running");
    coordinator.handleAgentArchived(callerAllowed.id, harness.paseo);
    const canceledByCaller = memoryStore.getDelegation(activeDel.delegationId);
    expect(canceledByCaller?.status).toBe("canceled");
    expect(canceledByCaller?.callbackDelivered).toBe(true);
    expect(harness.sentMessages.filter((m) => m.agentId === callerAllowed.id)).toHaveLength(0);

    // Archiving a bot delegation thread agent cancels the active delegation and notifies caller
    const botArchiveCaller: MockAgentState = {
      id: "ag_bot_archive_caller",
      workspaceId: "ws_app",
      cwd: "/repos/paseo-app",
      title: "Bot Thread Archive Test",
      status: "running",
      labels: { owner: "jerry" },
      metadata: { [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["ops-archive-test"] },
      pendingPermissions: [],
    };
    await runtime.createBot(
      {
        id: "ops-archive-test",
        name: "Archive Ops",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
      },
      harness.paseo,
    );
    harness.registerAgent(botArchiveCaller);
    const openArchive = await coordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: botArchiveCaller.id,
          workspaceId: botArchiveCaller.workspaceId,
          cwd: botArchiveCaller.cwd,
          reason: "create",
          purpose: "interactive",
          title: botArchiveCaller.title,
          background: false,
          labels: botArchiveCaller.labels,
          metadata: botArchiveCaller.metadata,
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      { paseo: harness.paseo, signal: new AbortController().signal } as never,
    );
    const delegateArchive = openArchive!.tools.find((t) => t.name === "team_bot_delegate")!;
    await delegateArchive.execute(
      { botId: "ops-archive-test", task: "Check thread archive", mode: "async" },
      makeToolContext(botArchiveCaller, harness.paseo) as never,
    );
    const botDel = memoryStore.listDelegationsForCaller(botArchiveCaller.id)[0]!;
    coordinator.handleAgentArchived(botDel.botAgentId, harness.paseo);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(memoryStore.getDelegation(botDel.delegationId)?.status).toBe("canceled");
    const archiveCallbacks = harness.sentMessages.filter((m) => m.agentId === botArchiveCaller.id);
    expect(archiveCallbacks).toHaveLength(1);
    expect(archiveCallbacks[0]?.text).toContain("Status: canceled");
  });

  it("supports getAgentBots and setAgentBots across syncNonce, idle reload, busy deferred reload, and failed reload retry", async () => {
    const harness = createMockPaseoHarness({ failReloadAgentIds: new Set(["ag_fail_reload"]) });
    await runtime.createBot(
      {
        id: "ops-helper",
        name: "Ops Helper",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
      },
      harness.paseo,
    );

    const idleAgent: MockAgentState = {
      id: "ag_idle",
      workspaceId: "ws_app",
      cwd: "/repos/paseo-app",
      title: "Idle Agent",
      status: "idle",
      labels: { owner: "jerry" },
      metadata: {
        [TEAM_COLLAB_ATTACHED_BOTS_SYNC_META_KEY]: "nonce_abc",
      },
      pendingPermissions: [],
    };
    harness.registerAgent(idleAgent);

    // 1. setAgentBots via syncNonce finds ag_idle, clears syncNonce, and reloads idle agent
    const setByNonce = await coordinator.setAgentBots(
      {
        syncNonce: "nonce_abc",
        botIds: ["ops-helper"],
        actorMemberId: "jerry",
      },
      harness.paseo,
    );
    expect(setByNonce.ok).toBe(true);
    expect(setByNonce.agentId).toBe("ag_idle");
    expect(setByNonce.attachedBotIds).toEqual(["ops-helper"]);
    expect(setByNonce.reloadStatus).toBe("reloaded");
    expect(idleAgent.metadata[TEAM_COLLAB_ATTACHED_BOTS_SYNC_META_KEY]).toBeUndefined();
    expect(harness.reloadCalls).toEqual(["ag_idle"]);

    const fetched = await coordinator.getAgentBots(
      { agentId: "ag_idle", actorMemberId: "jerry" },
      harness.paseo,
    );
    expect(fetched.attachedBotIds).toEqual(["ops-helper"]);
    expect(fetched.attachedBots).toHaveLength(1);

    // 2. Running agent defers reload until turn end, then handleCallerTurnAfter triggers reload
    const runningAgent: MockAgentState = {
      id: "ag_busy",
      workspaceId: "ws_app",
      cwd: "/repos/paseo-app",
      title: "Busy Agent",
      status: "running",
      labels: { owner: "jerry" },
      metadata: {},
      pendingPermissions: [],
    };
    harness.registerAgent(runningAgent);

    const setBusy = await coordinator.setAgentBots(
      {
        agentId: "ag_busy",
        botIds: ["ops-helper"],
        actorMemberId: "jerry",
      },
      harness.paseo,
    );
    expect(setBusy.reloadStatus).toBe("deferred_until_turn_end");
    expect(harness.reloadCalls).toEqual(["ag_idle"]);

    await coordinator.handleCallerTurnAfter("ag_busy", harness.paseo);
    expect(harness.reloadCalls).toEqual(["ag_idle", "ag_busy"]);

    // 3. Failed reload adds agent to pendingReloadAgents and falls back to deferred_until_turn_end
    const failReloadAgent: MockAgentState = {
      id: "ag_fail_reload",
      workspaceId: "ws_app",
      cwd: "/repos/paseo-app",
      title: "Fail Reload Agent",
      status: "idle",
      labels: { owner: "jerry" },
      metadata: {},
      pendingPermissions: [],
    };
    harness.registerAgent(failReloadAgent);

    const setFail = await coordinator.setAgentBots(
      {
        agentId: "ag_fail_reload",
        botIds: ["ops-helper"],
        actorMemberId: "jerry",
      },
      harness.paseo,
    );
    expect(setFail.ok).toBe(true);
    expect(setFail.reloadStatus).toBe("deferred_until_turn_end");
    expect(harness.reloadCalls).toEqual(["ag_idle", "ag_busy", "ag_fail_reload"]);

    // handleCallerTurnAfter attempts deferred reload again cleanly without throwing
    await coordinator.handleCallerTurnAfter("ag_fail_reload", harness.paseo);
    expect(harness.reloadCalls).toEqual(["ag_idle", "ag_busy", "ag_fail_reload", "ag_fail_reload"]);

    // 4. Removing all bots cancels any queued deferred reload for that agent
    await coordinator.setAgentBots(
      { agentId: "ag_busy", botIds: ["ops-helper"], actorMemberId: "jerry" },
      harness.paseo,
    );
    const cleared = await coordinator.setAgentBots(
      { agentId: "ag_busy", botIds: [], actorMemberId: "jerry" },
      harness.paseo,
    );
    expect(cleared.reloadStatus).toBe("live");
    const callsBeforeTurnEnd = harness.reloadCalls.length;
    await coordinator.handleCallerTurnAfter("ag_busy", harness.paseo);
    expect(harness.reloadCalls.length).toBe(callsBeforeTurnEnd);
  });

  it("finds syncNonce across paginated hasMore/nextCursor pages and stops on repeated cursors", async () => {
    const harness = createMockPaseoHarness();
    await runtime.createBot(
      {
        id: "ops-helper",
        name: "Ops Helper",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
      },
      harness.paseo,
    );

    const page1Agent: MockAgentState = {
      id: "ag_page1",
      workspaceId: "ws_app",
      cwd: "/repos/paseo-app",
      title: "Page 1",
      status: "idle",
      labels: {},
      metadata: {},
      pendingPermissions: [],
    };
    const page2Agent: MockAgentState = {
      id: "ag_page2",
      workspaceId: "ws_app",
      cwd: "/repos/paseo-app",
      title: "Page 2",
      status: "idle",
      labels: {},
      metadata: { [TEAM_COLLAB_ATTACHED_BOTS_SYNC_META_KEY]: "nonce_page2" },
      pendingPermissions: [],
    };
    harness.registerAgent(page1Agent);
    harness.registerAgent(page2Agent);

    const seenCursors: Array<string | undefined> = [];
    const paginatedPaseo = {
      ...harness.paseo,
      agents: {
        ...(harness.paseo.agents as object),
        list: async (opts?: { page?: { limit?: number; cursor?: string } }) => {
          const cursor = opts?.page?.cursor;
          seenCursors.push(cursor);
          if (!cursor) {
            return {
              entries: [{ agent: page1Agent }],
              pageInfo: { hasMore: true, nextCursor: "cursor_2" },
            };
          }
          if (cursor === "cursor_2") {
            return {
              entries: [{ agent: page2Agent }],
              pageInfo: { hasMore: false, nextCursor: null },
            };
          }
          return { entries: [], pageInfo: { hasMore: false, nextCursor: null } };
        },
      },
    } as unknown as PluginHookContext["paseo"];

    const res = await coordinator.setAgentBots(
      { syncNonce: "nonce_page2", botIds: ["ops-helper"], actorMemberId: "jerry" },
      paginatedPaseo,
    );
    expect(res.ok).toBe(true);
    expect(res.agentId).toBe("ag_page2");
    expect(seenCursors.slice(0, 2)).toEqual([undefined, "cursor_2"]);
  });

  it("enforces authoritative workspace/agent owner across getAgentBots, setAgentBots, and handleAgentCreateBefore", async () => {
    const harness = createMockPaseoHarness();
    await runtime.createBot(
      {
        id: "team-open",
        name: "Team Open",
        templateId: "conductor",
        scope: "team",
        actorMemberId: "jerry",
      },
      harness.paseo,
    );
    await runtime.createBot(
      {
        id: "team-core",
        name: "Team Core Only",
        templateId: "ops",
        scope: "team",
        teamSlug: "core",
        actorMemberId: "jerry",
      },
      harness.paseo,
    );
    await runtime.createBot(
      {
        id: "personal-jerry",
        name: "Jerry Personal",
        templateId: "custom",
        scope: "personal",
        actorMemberId: "jerry",
      },
      harness.paseo,
    );

    const unclaimedAgent: MockAgentState = {
      id: "ag_unclaimed",
      workspaceId: null,
      cwd: "/tmp/unclaimed",
      title: "Unclaimed",
      status: "idle",
      labels: {},
      metadata: {},
      pendingPermissions: [],
    };
    const aliceAgent: MockAgentState = {
      id: "ag_alice",
      workspaceId: null,
      cwd: "/tmp/alice",
      title: "Alice Session",
      status: "idle",
      labels: {},
      metadata: { [TEAM_COLLAB_OWNER_META_KEY]: ALICE_OWNER_META },
      pendingPermissions: [],
    };
    harness.registerAgent(unclaimedAgent);
    harness.registerAgent(aliceAgent);

    // Even if client passes actorMemberId: "jerry", unclaimed workspace rejects personal & teamSlug bots
    await expect(
      coordinator.setAgentBots(
        { agentId: "ag_unclaimed", botIds: ["personal-jerry"], actorMemberId: "jerry" },
        harness.paseo,
      ),
    ).rejects.toThrow(/unclaimed/i);
    await expect(
      coordinator.setAgentBots(
        { agentId: "ag_unclaimed", botIds: ["team-core"], actorMemberId: "jerry" },
        harness.paseo,
      ),
    ).rejects.toThrow(/unclaimed/i);

    // Unrestricted team bot succeeds on unclaimed workspace
    const okUnclaimed = await coordinator.setAgentBots(
      { agentId: "ag_unclaimed", botIds: ["team-open"], actorMemberId: "jerry" },
      harness.paseo,
    );
    expect(okUnclaimed.attachedBotIds).toEqual(["team-open"]);

    // getAgentBots returns only unrestricted team bots for unclaimed agent (matching agent.open.before)
    const unclaimedView = await coordinator.getAgentBots(
      { agentId: "ag_unclaimed", actorMemberId: "jerry" },
      harness.paseo,
    );
    expect(unclaimedView.availableBots.map((b) => b.bot.id)).toEqual(["team-open"]);

    // handleAgentCreateBefore strips restricted bots from explicit selection on unclaimed workspace
    const createExplicitUnclaimed = await coordinator.handleAgentCreateBefore(
      {
        request: {
          workspaceId: null,
          config: { cwd: "/tmp/unclaimed" },
          parentAgentId: null,
          background: false,
          labels: {},
          metadata: {
            [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["personal-jerry", "team-open"],
          },
        },
      } as never,
      { paseo: harness.paseo, signal: new AbortController().signal } as never,
    );
    expect(createExplicitUnclaimed?.metadata?.[TEAM_COLLAB_ATTACHED_BOTS_META_KEY]).toEqual([
      "team-open",
    ]);

    // Cross-member workspace owned by Alice rejects Jerry's personal bot even if client claims jerry
    await expect(
      coordinator.setAgentBots(
        { agentId: "ag_alice", botIds: ["personal-jerry"], actorMemberId: "jerry" },
        harness.paseo,
      ),
    ).rejects.toThrow(/Permission denied/i);
  });

  it("reloads an already-opened agent when attached bot list changes, and skips reload when unchanged", async () => {
    const harness = createMockPaseoHarness();
    await runtime.createBot(
      { id: "bot-a", name: "Bot A", templateId: "ops", scope: "team", actorMemberId: "jerry" },
      harness.paseo,
    );
    await runtime.createBot(
      {
        id: "bot-b",
        name: "Bot B",
        templateId: "conductor",
        scope: "team",
        actorMemberId: "jerry",
      },
      harness.paseo,
    );

    const openedAgent: MockAgentState = {
      id: "ag_opened",
      workspaceId: "ws_app",
      cwd: "/repos/paseo-app",
      title: "Opened Session",
      status: "idle",
      labels: {},
      metadata: { [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["bot-a"] },
      pendingPermissions: [],
    };
    harness.registerAgent(openedAgent);

    await coordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_opened",
          workspaceId: "ws_app",
          cwd: "/repos/paseo-app",
          reason: "create",
          purpose: "interactive",
          title: "Opened Session",
          background: false,
          labels: {},
          metadata: openedAgent.metadata,
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      { paseo: harness.paseo, signal: new AbortController().signal } as never,
    );

    // Unchanged set stays "live" with no reload call
    const unchanged = await coordinator.setAgentBots(
      { agentId: "ag_opened", botIds: ["bot-a"] },
      harness.paseo,
    );
    expect(unchanged.reloadStatus).toBe("live");
    expect(harness.reloadCalls).toHaveLength(0);

    // Adding bot-b triggers reload so [Attached Team Bots] refreshes
    const incrementalIdle = await coordinator.setAgentBots(
      { agentId: "ag_opened", botIds: ["bot-a", "bot-b"] },
      harness.paseo,
    );
    expect(incrementalIdle.reloadStatus).toBe("reloaded");
    expect(harness.reloadCalls).toEqual(["ag_opened"]);

    // While running, replacing bots defers reload until turn end
    openedAgent.status = "running";
    const incrementalBusy = await coordinator.setAgentBots(
      { agentId: "ag_opened", botIds: ["bot-b"] },
      harness.paseo,
    );
    expect(incrementalBusy.reloadStatus).toBe("deferred_until_turn_end");
    await coordinator.handleCallerTurnAfter("ag_opened", harness.paseo);
    expect(harness.reloadCalls).toEqual(["ag_opened", "ag_opened"]);

    // Detaching all bots after tools were opened also triggers reload to drop stale prompt/tools
    openedAgent.status = "idle";
    const detachAll = await coordinator.setAgentBots(
      { agentId: "ag_opened", botIds: [] },
      harness.paseo,
    );
    expect(detachAll.reloadStatus).toBe("reloaded");
    expect(harness.reloadCalls).toEqual(["ag_opened", "ag_opened", "ag_opened"]);

    // Simulates AgentBotComposerItem syncNonce flow where composer.setMetadata mutates metadata BEFORE setAgentBots
    await coordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_opened",
          workspaceId: "ws_app",
          cwd: "/repos/paseo-app",
          reason: "resume",
          purpose: "interactive",
          title: "Opened Session",
          background: false,
          labels: {},
          metadata: { [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["bot-a"] },
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      { paseo: harness.paseo, signal: new AbortController().signal } as never,
    );
    openedAgent.metadata = {
      [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["bot-a", "bot-b"],
      [TEAM_COLLAB_ATTACHED_BOTS_SYNC_META_KEY]: "nonce_composer_add",
    };
    const composerAppend = await coordinator.setAgentBots(
      { syncNonce: "nonce_composer_add", botIds: ["bot-a", "bot-b"] },
      harness.paseo,
    );
    expect(composerAppend.reloadStatus).toBe("reloaded");
    expect(harness.reloadCalls).toEqual(["ag_opened", "ag_opened", "ag_opened", "ag_opened"]);

    openedAgent.metadata = {
      [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: [],
      [TEAM_COLLAB_ATTACHED_BOTS_SYNC_META_KEY]: "nonce_composer_clear",
    };
    const composerClear = await coordinator.setAgentBots(
      { syncNonce: "nonce_composer_clear", botIds: [] },
      harness.paseo,
    );
    expect(composerClear.reloadStatus).toBe("reloaded");
    expect(harness.reloadCalls).toEqual([
      "ag_opened",
      "ag_opened",
      "ag_opened",
      "ag_opened",
      "ag_opened",
    ]);

    // Subsequent empty no-op stays live with no extra reload
    const composerEmptyNoop = await coordinator.setAgentBots(
      { agentId: "ag_opened", botIds: [] },
      harness.paseo,
    );
    expect(composerEmptyNoop.reloadStatus).toBe("live");
    expect(harness.reloadCalls).toHaveLength(5);
  });

  it("blocks concurrent delegation on shared thread while paused, prioritizes running over paused, and handles failed dispatch / deleteBot cleanup / archived thread reuse", async () => {
    runtime.setBeforeDeleteBotHook((botId, paseo) =>
      coordinator.cancelDelegationsForBot(botId, paseo),
    );
    const harness = createMockPaseoHarness();
    await runtime.createBot(
      {
        id: "ops-guard",
        name: "Guarded Ops",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        guardrails: { ...DEFAULT_BOT_GUARDRAILS, maxAutoRunsPerHour: 2 },
      },
      harness.paseo,
    );

    const callerAgent: MockAgentState = {
      id: "ag_caller_guard",
      workspaceId: "ws_app",
      cwd: "/repos/paseo-app",
      title: "Guard Test",
      status: "running",
      labels: {},
      metadata: { [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["ops-guard"] },
      pendingPermissions: [],
    };
    harness.registerAgent(callerAgent);

    const openRes = await coordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: callerAgent.id,
          workspaceId: callerAgent.workspaceId,
          cwd: callerAgent.cwd,
          reason: "create",
          purpose: "interactive",
          title: callerAgent.title,
          background: false,
          labels: {},
          metadata: callerAgent.metadata,
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      { paseo: harness.paseo, signal: new AbortController().signal } as never,
    );
    const delegateTool = openRes!.tools.find((t) => t.name === "team_bot_delegate")!;
    const ctx = makeToolContext(callerAgent, harness.paseo);

    // 1. Dispatch failure does NOT consume maxAutoRunsPerHour quota
    const spyDispatch = vi
      .spyOn(runtime, "dispatchDelegatedTurn")
      .mockRejectedValueOnce(new Error("Transient send error"));
    const failedDispatch = await delegateTool.execute(
      { botId: "ops-guard", task: "First attempt fails", mode: "async" },
      ctx as never,
    );
    expect(failedDispatch.isError).toBe(true);
    spyDispatch.mockRestore();

    const hourAgo = new Date(Date.now() - 3600_000).toISOString();
    expect(memoryStore.countAutoRunsSince("ops-guard", hourAgo)).toBe(0);

    // Following delegation succeeds since failed dispatch didn't burn quota
    const validAsync = await delegateTool.execute(
      { botId: "ops-guard", task: "Needs human input", mode: "async" },
      ctx as never,
    );
    expect(validAsync.isError).not.toBe(true);
    expect(memoryStore.countAutoRunsSince("ops-guard", hourAgo)).toBe(1);
    const dispatchAuditRows = memoryStore
      .listTriggerRuns("ops-guard", 10)
      .filter((r) => r.source === "delegation" && r.status !== "failed");
    expect(dispatchAuditRows).toHaveLength(1);
    expect(dispatchAuditRows[0]?.status).toBe("completed");
    expect(dispatchAuditRows[0]?.summary).toMatch(/^\[audit:dispatched\] /);

    const activeDel = memoryStore.listDelegationsForCaller(callerAgent.id)[0]!;
    await coordinator.handleBotTurnAfter({
      botAgentId: activeDel.botAgentId,
      outcomeKind: "completed",
      stopKind: "asks_user",
      asksUser: true,
      resultText: "Confirm env?",
      paseo: harness.paseo,
    });
    expect(memoryStore.getDelegation(activeDel.delegationId)?.status).toBe("needs_input");

    // 2. Concurrent delegation on same shared thread while needs_input is blocked
    const concurrentBlocked = await delegateTool.execute(
      { botId: "ops-guard", task: "Second task while paused", mode: "async" },
      ctx as never,
    );
    expect(concurrentBlocked.isError).toBe(true);
    expect(concurrentBlocked.text).toContain("needs_input");
    expect(concurrentBlocked.text).toContain(activeDel.delegationId);

    // Also verify listActiveDelegationsByBotAgentId prioritizes running over needs_input
    memoryStore.createDelegation({
      delegationId: "del_running_newer",
      callerAgentId: callerAgent.id,
      callerWorkspaceId: "ws_app",
      callerTitle: "Guard Test",
      botId: "ops-guard",
      botName: "Guarded Ops",
      botThreadId: activeDel.botThreadId,
      botAgentId: activeDel.botAgentId,
      actorMemberId: "jerry",
      taskSummary: "Newer running row",
      mode: "async",
      status: "running",
      resultSummary: null,
      callbackDelivered: false,
      createdAt: "2099-01-01T00:00:00.000Z",
      updatedAt: "2099-01-01T00:00:00.000Z",
      completedAt: null,
    });
    expect(
      memoryStore.getOldestActiveDelegationByBotAgentId(activeDel.botAgentId)?.delegationId,
    ).toBe("del_running_newer");

    // 3. deleteBot cancels active delegations & notifies caller BEFORE wiping SQLite rows
    await runtime.deleteBot({ botId: "ops-guard", actorMemberId: "jerry" }, harness.paseo);
    expect(memoryStore.listDelegationsForCaller(callerAgent.id)).toHaveLength(0);
    const deleteCallbacks = harness.sentMessages.filter((m) => m.agentId === callerAgent.id);
    expect(deleteCallbacks.length).toBeGreaterThanOrEqual(1);
    expect(deleteCallbacks.some((c) => c.text.includes("Status: canceled"))).toBe(true);

    // 4. Archiving a delegation thread spawns one replacement and subsequently reuses it by sourceAgentRef
    const createdReuse = await runtime.createBot(
      {
        id: "ops-reuse",
        name: "Reuse Ops",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
      },
      harness.paseo,
    );
    const th1 = await runtime.ensureDelegationThread({
      bot: createdReuse.summary.bot,
      callerAgentId: "ag_reuse_caller",
      callerTitle: "Refactor Auth",
      actorMemberId: "jerry",
      threadMode: "reuse_caller",
      paseo: harness.paseo,
    });
    memoryStore.markThreadArchivedByAgentId(th1.agentId, new Date().toISOString());

    const th2 = await runtime.ensureDelegationThread({
      bot: createdReuse.summary.bot,
      callerAgentId: "ag_reuse_caller",
      callerTitle: "Refactor Auth",
      actorMemberId: "jerry",
      threadMode: "reuse_caller",
      paseo: harness.paseo,
    });
    expect(th2.threadId).not.toBe(th1.threadId);
    expect(th2.title).toBe(th1.title);

    const th3 = await runtime.ensureDelegationThread({
      bot: createdReuse.summary.bot,
      callerAgentId: "ag_reuse_caller",
      callerTitle: "Refactor Auth",
      actorMemberId: "jerry",
      threadMode: "reuse_caller",
      paseo: harness.paseo,
    });
    expect(th3.threadId).toBe(th2.threadId);
  });

  it("parses review verdicts cleanly, migrates legacy bot_delegations tables, and protects running background work during reload", async () => {
    // 1. parseBotReviewVerdict edge cases
    expect(parseBotReviewVerdict("All good.\nVERDICT: APPROVE")).toBe("approve");
    expect(parseBotReviewVerdict("DECISION: REVISE")).toBe("revise");
    expect(parseBotReviewVerdict("需要你拍板。\n裁决：ESCALATE_TO_USER")).toBe("escalate_to_user");
    expect(parseBotReviewVerdict("DECISION: ESCALATE")).toBe("escalate_to_user");
    expect(
      parseBotReviewVerdict(
        "Rules mention VERDICT: REVISE earlier in prose.\n\nFinal decision:\nVERDICT: APPROVE",
      ),
    ).toBe("approve");
    expect(parseBotReviewVerdict("**VERDICT: APPROVE**")).toBe("approve");
    expect(parseBotReviewVerdict("[DECISION: REVISE]")).toBe("revise");
    expect(parseBotReviewVerdict("General status update with no verdict line.")).toBeNull();
    expect(parseBotReviewVerdict("- Decision: approve or revise depending on CI")).toBeNull();
    expect(parseBotReviewVerdict("VERDICT: APPROVE if tests pass")).toBeNull();
    expect(parseBotReviewVerdict("```markdown\nVERDICT: APPROVE\n```\nDone.")).toBeNull();
    expect(parseBotReviewVerdict("~~~\nDECISION: REVISE\n~~~\nPending.")).toBeNull();

    // 2. Additive SQLite migration on legacy table without intent/verdict columns
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-legacy-del-"));
    try {
      const legacyStore = new BotStore({ dataDir: legacyDir });
      const rawDb = new DatabaseSync(path.join(legacyStore.botsRootDir, "bots.sqlite"));
      rawDb.exec(`
        CREATE TABLE bot_delegations (
          delegation_id TEXT PRIMARY KEY,
          caller_agent_id TEXT NOT NULL,
          caller_workspace_id TEXT,
          caller_title TEXT,
          bot_id TEXT NOT NULL,
          bot_name TEXT NOT NULL,
          bot_thread_id TEXT NOT NULL,
          bot_agent_id TEXT NOT NULL,
          actor_member_id TEXT,
          task_summary TEXT NOT NULL,
          mode TEXT NOT NULL,
          status TEXT NOT NULL,
          result_summary TEXT,
          callback_delivered INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        );
        INSERT INTO bot_delegations (
          delegation_id, caller_agent_id, bot_id, bot_name, bot_thread_id, bot_agent_id,
          task_summary, mode, status, callback_delivered, created_at, updated_at
        ) VALUES (
          'del_legacy_1', 'ag_old', 'cto-bot', 'CTO', 'thr_1', 'ag_b1',
          'Legacy row', 'auto', 'completed', 1, '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z'
        );
      `);
      rawDb.close();

      const migratedMemory = new BotMemoryStore(legacyStore);
      const migratedRow = migratedMemory.getDelegation("del_legacy_1");
      expect(migratedRow?.intent).toBe("task");
      expect(migratedRow?.verdict).toBeNull();
      migratedMemory.close();
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }

    // 3. Approver auto-attach, Antigravity MCP prompt, role toggle reload, [Review & Decision Protocol], and verdicts
    const harness = createMockPaseoHarness();
    await runtime.createBot(
      {
        id: "cto-bot",
        name: "Product CTO",
        description: "Approves plans and architectural choices",
        templateId: "conductor",
        scope: "team",
        actorMemberId: "jerry",
        autoAttachToAgents: "all",
        defaultAttachmentRole: "approver",
      },
      harness.paseo,
    );

    const createRes = await coordinator.handleAgentCreateBefore(
      {
        request: {
          workspaceId: "ws_app",
          config: { cwd: "/repos/paseo-app" },
          parentAgentId: null,
          background: false,
          labels: {},
          metadata: {},
        },
      } as never,
      { paseo: harness.paseo, signal: new AbortController().signal } as never,
    );
    expect(createRes?.metadata?.[TEAM_COLLAB_ATTACHED_BOTS_META_KEY]).toEqual(["cto-bot"]);
    expect(createRes?.metadata?.[TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]).toEqual({
      "cto-bot": "approver",
    });

    const agApprover: MockAgentState = {
      id: "ag_antigravity",
      workspaceId: "ws_app",
      provider: "antigravity",
      cwd: "/repos/paseo-app",
      title: "SEO Optimization",
      status: "running",
      labels: {},
      metadata: {
        [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["cto-bot"],
        [TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]: { "cto-bot": "approver" },
      },
      pendingPermissions: [],
    };
    harness.registerAgent(agApprover);

    const openRes = await coordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: agApprover.id,
          workspaceId: agApprover.workspaceId,
          provider: "antigravity",
          cwd: agApprover.cwd,
          reason: "create",
          purpose: "interactive",
          title: agApprover.title,
          background: false,
          labels: {},
          metadata: agApprover.metadata,
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      { paseo: harness.paseo, signal: new AbortController().signal } as never,
    );
    const promptText = openRes?.appendSystemPrompt?.[0] ?? "";
    expect(promptText).toContain("[Delegated Approval & Review Authority]");
    expect(promptText).toContain('ServerName="paseo"');
    expect(promptText).toContain("role=approver");

    const listTool = openRes!.tools.find((t) => t.name === "team_bot_list")!;
    const delegateTool = openRes!.tools.find((t) => t.name === "team_bot_delegate")!;
    const statusTool = openRes!.tools.find((t) => t.name === "team_bot_delegation_status")!;
    const ctx = makeToolContext(agApprover, harness.paseo);

    const listedOut = await listTool.execute({}, ctx as never);
    expect(listedOut.text).toContain("role=approver");

    // Defaults intent to review_plan for approver bot, injects [Review & Decision Protocol], captures APPROVE verdict
    const approvePromise = delegateTool.execute(
      {
        botId: "cto-bot",
        task: "Review SEO/GEO optimization plan and pick robots.txt & H1 options",
        mode: "sync",
        timeoutSec: 30,
      },
      ctx as never,
    );
    await new Promise((resolve) => setTimeout(resolve, 25));

    const firstDel = memoryStore.listDelegationsForCaller(agApprover.id)[0]!;
    expect(firstDel.intent).toBe("review_plan");
    const sentToBot = harness.sentMessages.find((m) => m.agentId === firstDel.botAgentId);
    expect(sentToBot?.text).toContain("[Review & Decision Protocol]");

    await coordinator.handleBotTurnAfter({
      botAgentId: firstDel.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "1. Allow all crawlers.\n2. Overview /docs/.\nVERDICT: APPROVE",
      paseo: harness.paseo,
    });
    const approveOut = await approvePromise;
    expect(approveOut.text).toContain("verdict=APPROVE");
    expect(
      (approveOut as { structuredContent?: { verdict?: string } }).structuredContent?.verdict,
    ).toBe("approve");
    expect(memoryStore.getDelegation(firstDel.delegationId)?.verdict).toBe("approve");

    const statusCheck = await statusTool.execute(
      { delegationId: firstDel.delegationId },
      ctx as never,
    );
    expect(statusCheck.text).toContain("verdict=APPROVE");

    // Async verdict delivery carries Verdict: REVISE in [Bot Result]
    await delegateTool.execute(
      {
        botId: "cto-bot",
        task: "Review PR diff before merge",
        intent: "review_changes",
        mode: "async",
      },
      ctx as never,
    );
    const secondDel = memoryStore.listDelegationsForCaller(agApprover.id)[0]!;
    expect(secondDel.intent).toBe("review_changes");
    await coordinator.handleBotTurnAfter({
      botAgentId: secondDel.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "Fix canonical tag first.\n裁决：REVISE",
      paseo: harness.paseo,
    });
    const callerCallback = harness.sentMessages.find(
      (m) => m.agentId === agApprover.id && m.text.includes(secondDel.delegationId),
    );
    expect(callerCallback?.text).toContain("Verdict: REVISE");
    expect(memoryStore.getDelegation(secondDel.delegationId)?.verdict).toBe("revise");

    // Flipping collaborator <-> approver triggers reload on idle session
    agApprover.status = "idle";
    const toggleRoleRes = await coordinator.setAgentBots(
      {
        agentId: agApprover.id,
        botIds: ["cto-bot"],
        botRoles: { "cto-bot": "collaborator" },
      },
      harness.paseo,
    );
    expect(toggleRoleRes.reloadStatus).toBe("reloaded");
    expect(toggleRoleRes.attachedBotRoles).toEqual({ "cto-bot": "collaborator" });

    // Background-task-safe reload: running background server blocks unforced reload AND handleCallerTurnAfter
    agApprover.backgroundItems = [{ id: "bg_preview_srv", status: "running" }];
    const reloadsBeforeDeferred = harness.reloadCalls.length;
    const deferredBg = await coordinator.setAgentBots(
      {
        agentId: agApprover.id,
        botIds: ["cto-bot"],
        botRoles: { "cto-bot": "approver" },
      },
      harness.paseo,
    );
    expect(deferredBg.reloadStatus).toBe("deferred_background_tasks");
    expect(
      (await coordinator.getAgentBots({ agentId: agApprover.id }, harness.paseo)).pendingReload,
    ).toBe(true);

    // Next turn ending MUST NOT reload or kill running background work
    await coordinator.handleCallerTurnAfter(agApprover.id, harness.paseo);
    expect(harness.reloadCalls.length).toBe(reloadsBeforeDeferred);
    expect(
      (await coordinator.getAgentBots({ agentId: agApprover.id }, harness.paseo)).pendingReload,
    ).toBe(true);

    // Reverting back to opened signature clears pendingReload without spurious reload
    const revertedRes = await coordinator.setAgentBots(
      {
        agentId: agApprover.id,
        botIds: ["cto-bot"],
        botRoles: { "cto-bot": "collaborator" },
      },
      harness.paseo,
    );
    expect(revertedRes.reloadStatus).toBe("live");
    expect(
      (await coordinator.getAgentBots({ agentId: agApprover.id }, harness.paseo)).pendingReload,
    ).toBe(false);
    await coordinator.handleCallerTurnAfter(agApprover.id, harness.paseo);
    expect(harness.reloadCalls.length).toBe(reloadsBeforeDeferred);

    // Once background work becomes terminal ("cancelled"), handleCallerTurnAfter completes queued reload
    const deferredAgain = await coordinator.setAgentBots(
      {
        agentId: agApprover.id,
        botIds: ["cto-bot"],
        botRoles: { "cto-bot": "approver" },
      },
      harness.paseo,
    );
    expect(deferredAgain.reloadStatus).toBe("deferred_background_tasks");
    agApprover.backgroundItems = [{ id: "bg_preview_srv", status: "cancelled" }];
    await coordinator.handleCallerTurnAfter(agApprover.id, harness.paseo);
    expect(harness.reloadCalls.length).toBe(reloadsBeforeDeferred + 1);
    expect(
      (await coordinator.getAgentBots({ agentId: agApprover.id }, harness.paseo)).pendingReload,
    ).toBe(false);

    // Collaborator task-intent does not falsely attach verdict; forceReload overrides active background work and clears pendingReload
    agApprover.backgroundItems = [{ id: "bg_preview_srv_2", status: "running" }];
    const queuedBeforeForce = await coordinator.setAgentBots(
      {
        agentId: agApprover.id,
        botIds: ["cto-bot"],
        botRoles: { "cto-bot": "collaborator" },
      },
      harness.paseo,
    );
    expect(queuedBeforeForce.reloadStatus).toBe("deferred_background_tasks");
    expect(
      (await coordinator.getAgentBots({ agentId: agApprover.id }, harness.paseo)).pendingReload,
    ).toBe(true);

    const forcedReload = await coordinator.setAgentBots(
      {
        agentId: agApprover.id,
        botIds: ["cto-bot"],
        botRoles: { "cto-bot": "collaborator" },
        forceReload: true,
      },
      harness.paseo,
    );
    expect(forcedReload.reloadStatus).toBe("reloaded");
    expect(harness.reloadCalls.length).toBe(reloadsBeforeDeferred + 2);
    expect(
      (await coordinator.getAgentBots({ agentId: agApprover.id }, harness.paseo)).pendingReload,
    ).toBe(false);

    // Subsequent turn end must not trigger a redundant reload after forceReload already cleared it
    agApprover.backgroundItems = [{ id: "bg_preview_srv_2", status: "completed" }];
    await coordinator.handleCallerTurnAfter(agApprover.id, harness.paseo);
    expect(harness.reloadCalls.length).toBe(reloadsBeforeDeferred + 2);
    const taskRes = await delegateTool.execute(
      {
        botId: "cto-bot",
        task: "Run script only",
        intent: "task",
        mode: "async",
      },
      ctx as never,
    );
    expect((taskRes.structuredContent as { intent?: string }).intent).toBe("task");
    const taskDel = memoryStore.listDelegationsForCaller(agApprover.id)[0]!;
    await coordinator.handleBotTurnAfter({
      botAgentId: taskDel.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "VERDICT: APPROVE",
      paseo: harness.paseo,
    });
    expect(memoryStore.getDelegation(taskDel.delegationId)?.verdict).toBeNull();
  });

  it("includes shortName alias in attached bot prompt block and notifies caller on permission wait, needs_input, and escalate_to_user", async () => {
    const notifications: Array<{
      title: string;
      body: string;
      open?: unknown;
      data?: Record<string, unknown>;
    }> = [];
    const localNotifier = new BotNotifier({
      secretStore,
      notifications: {
        send: async (input) => {
          notifications.push({
            title: input.title,
            body: input.body,
            open: input.open,
            data: input.data as Record<string, unknown> | undefined,
          });
          return { status: "sent", notificationId: `n_${notifications.length}` };
        },
      },
    });
    const notifyCoordinator = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getScheduler: () => scheduler,
      botNotifier: localNotifier,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });

    const harness = createMockPaseoHarness();
    await runtime.createBot(
      {
        id: "cto-alias-bot",
        name: "Product CTO",
        shortName: "cto",
        description: "Architectural gatekeeper",
        templateId: "conductor",
        scope: "team",
        actorMemberId: "jerry",
      },
      harness.paseo,
    );

    const callerAgent: MockAgentState = {
      id: "ag_caller_notify",
      workspaceId: "ws_app",
      cwd: "/repos/paseo-app",
      title: "Notify Escalation Caller",
      status: "running",
      labels: { owner: "jerry" },
      metadata: {
        [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["cto-alias-bot"],
      },
      pendingPermissions: [],
    };
    harness.registerAgent(callerAgent);

    const openRes = await notifyCoordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: callerAgent.id,
          workspaceId: callerAgent.workspaceId,
          cwd: callerAgent.cwd,
          reason: "create",
          purpose: "interactive",
          title: callerAgent.title,
          background: false,
          labels: callerAgent.labels,
          metadata: callerAgent.metadata,
          tools: [],
          env: {},
          mcpServers: {},
        },
      } as never,
      { paseo: harness.paseo } as never,
    );
    expect(openRes?.appendSystemPrompt?.[0]).toContain("cto-alias-bot (Product CTO / @cto");

    const delegateTool = openRes!.tools!.find((t) => t.name === "team_bot_delegate")!;
    const ctx = makeToolContext(callerAgent, harness.paseo);

    // 1. waiting_permission emits urgent alert pointing to bot thread
    await delegateTool.execute(
      { botId: "cto-alias-bot", task: "Check prod release", intent: "review_plan", mode: "async" },
      ctx as never,
    );
    const del1 = memoryStore.listDelegationsForCaller(callerAgent.id)[0]!;
    notifyCoordinator.handleBotPermissionRequested(del1.botAgentId);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(notifications[0]?.data?.severity).toBe("urgent");
    expect(notifications[0]?.data?.threadId).toBe(del1.botThreadId);

    // 2. needs_input emits warning alert with threadId
    await notifyCoordinator.handleBotTurnAfter({
      botAgentId: del1.botAgentId,
      outcomeKind: "completed",
      stopKind: "asks_user",
      asksUser: true,
      resultText: "Which deployment ring should I inspect?",
      paseo: harness.paseo,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(notifications[1]?.data?.severity).toBe("warning");
    expect(notifications[1]?.data?.threadId).toBe(del1.botThreadId);

    // 3. escalate_to_user emits urgent alert with threadId
    await notifyCoordinator.handleBotTurnAfter({
      botAgentId: del1.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "Requires VP approval.\n\nVERDICT: ESCALATE_TO_USER",
      paseo: harness.paseo,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(notifications[2]?.data?.severity).toBe("urgent");
    expect(notifications[2]?.data?.threadId).toBe(del1.botThreadId);
    notifyCoordinator.dispose();
  });

  it("handles native Plan Approval Gate across APPROVE, REVISE x2 -> ESCALATE, ESCALATE_TO_USER, timeout, null path, and human resolution", async () => {
    const notifications: Array<{
      title: string;
      body: string;
      data?: Record<string, unknown>;
    }> = [];
    const gateLedger = new UsageLedger({
      dataDir: tmpDir,
      getRetentionDays: () => 30,
      getAuditRetentionDays: () => 90,
    });
    const gateNotifier = new BotNotifier({
      secretStore,
      notifications: {
        send: async (input) => {
          notifications.push({
            title: input.title,
            body: input.body,
            data: input.data as Record<string, unknown> | undefined,
          });
          return { status: "sent", notificationId: `n_pg_${notifications.length}` };
        },
      },
    });
    const gateCoordinator = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getScheduler: () => scheduler,
      usageLedger: gateLedger,
      botNotifier: gateNotifier,
      planGateTimeoutMs: 50,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });

    try {
      const harness = createMockPaseoHarness();
      const permissionCalls: Array<{
        agentId: string;
        requestId: string;
        response: { behavior: string; message?: string; updatedPermissions?: unknown };
      }> = [];
      const wrappedPaseo = {
        ...harness.paseo,
        agents: {
          ...harness.paseo.agents,
          ref: (agentId: string) => ({
            ...harness.paseo.agents.ref(agentId),
            respondToPermission: async (opts: {
              requestId: string;
              response: { behavior: string; message?: string; updatedPermissions?: unknown };
            }) => {
              permissionCalls.push({
                agentId,
                requestId: opts.requestId,
                response: opts.response,
              });
            },
          }),
        },
      } as unknown as PluginHookContext["paseo"];

      await runtime.createBot(
        {
          id: "plan-approver",
          name: "CTO Gatekeeper",
          templateId: "conductor",
          scope: "team",
          actorMemberId: "jerry",
          planGateEnabled: true,
          defaultAttachmentRole: "approver",
        },
        wrappedPaseo,
      );
      await runtime.createBot(
        {
          id: "collab-only",
          name: "Collab Helper",
          templateId: "ops",
          scope: "team",
          actorMemberId: "jerry",
          planGateEnabled: true,
          defaultAttachmentRole: "collaborator",
        },
        wrappedPaseo,
      );
      await runtime.createBot(
        {
          id: "disabled-approver",
          name: "Disabled Approver",
          templateId: "conductor",
          scope: "team",
          actorMemberId: "jerry",
          planGateEnabled: false,
          defaultAttachmentRole: "approver",
        },
        wrappedPaseo,
      );

      const waitForNewDelegation = async (agentId: string, prevCount: number) => {
        for (let i = 0; i < 40; i += 1) {
          const list = memoryStore.listDelegationsForCaller(agentId, 50);
          if (list.length > prevCount) {
            return list[0]!;
          }
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
        throw new Error(`Timed out waiting for plan gate delegation on ${agentId}`);
      };

      const callerApprover: MockAgentState = {
        id: "ag_plan_caller",
        workspaceId: "ws_app",
        cwd: "/repos/paseo-app",
        title: "Plan Gate Caller",
        status: "running",
        labels: { owner: "jerry" },
        metadata: {
          [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["plan-approver"],
          [TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]: { "plan-approver": "approver" },
        },
        pendingPermissions: [],
      };
      harness.registerAgent(callerApprover);

      // 1. APPROVE path -> non-persistent allow + audit + consumePlanGateRespondedRequest
      const p1 = gateCoordinator.handleCallerPermissionBefore({
        agent: callerApprover,
        request: {
          id: "perm_plan_1",
          kind: "plan",
          name: "ExitPlanMode",
          title: "Migration Plan",
          input: "Step 1: migrate",
        },
        paseo: wrappedPaseo,
        blockedByGuard: false,
      });
      const delApprove = await waitForNewDelegation(callerApprover.id, 0);
      await gateCoordinator.handleBotTurnAfter({
        botAgentId: delApprove.botAgentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Looks clean.\nVERDICT: APPROVE",
        paseo: wrappedPaseo,
      });
      expect(await p1).toBe(true);
      expect(permissionCalls).toHaveLength(1);
      expect(permissionCalls[0]?.response).toEqual({ behavior: "allow" });
      expect(permissionCalls[0]?.response.updatedPermissions).toBeUndefined();
      expect(gateCoordinator.consumePlanGateRespondedRequest("perm_plan_1")).toBe(true);
      expect(gateCoordinator.consumePlanGateRespondedRequest("perm_plan_1")).toBe(false);

      // 2. REVISE x 2 -> deny with feedback; 3rd REVISE exceeds cap and escalates to human
      for (const round of [1, 2] as const) {
        const prev = memoryStore.listDelegationsForCaller(callerApprover.id, 50).length;
        const pRev = gateCoordinator.handleCallerPermissionBefore({
          agent: callerApprover,
          request: {
            id: `perm_rev_${round}`,
            kind: "plan",
            name: "ExitPlanMode",
            title: `Plan v${round}`,
          },
          paseo: wrappedPaseo,
          blockedByGuard: false,
        });
        const delRev = await waitForNewDelegation(callerApprover.id, prev);
        await gateCoordinator.handleBotTurnAfter({
          botAgentId: delRev.botAgentId,
          outcomeKind: "completed",
          stopKind: "completed",
          asksUser: false,
          resultText: `Missing rollback steps (round ${round}).\nVERDICT: REVISE`,
          paseo: wrappedPaseo,
        });
        expect(await pRev).toBe(true);
        expect(permissionCalls.at(-1)?.requestId).toBe(`perm_rev_${round}`);
        expect(permissionCalls.at(-1)?.response.behavior).toBe("deny");
        expect(permissionCalls.at(-1)?.response.message).toContain(`REVISE ${round}/2`);
      }

      const callsAfterTwoRevises = permissionCalls.length;
      const notifsBeforeThirdRevise = notifications.length;
      const prev3 = memoryStore.listDelegationsForCaller(callerApprover.id, 50).length;
      const pRev3 = gateCoordinator.handleCallerPermissionBefore({
        agent: callerApprover,
        request: { id: "perm_rev_3", kind: "plan", name: "ExitPlanMode", title: "Plan v3" },
        paseo: wrappedPaseo,
        blockedByGuard: false,
      });
      const delRev3 = await waitForNewDelegation(callerApprover.id, prev3);
      await gateCoordinator.handleBotTurnAfter({
        botAgentId: delRev3.botAgentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Still incomplete.\nVERDICT: REVISE",
        paseo: wrappedPaseo,
      });
      expect(await pRev3).toBe(true);
      expect(permissionCalls).toHaveLength(callsAfterTwoRevises);
      expect(notifications.length).toBeGreaterThan(notifsBeforeThirdRevise);
      expect(notifications.at(-1)?.data?.agentId).toBe(callerApprover.id);

      // 3. ESCALATE_TO_USER path -> leaves permission for human + urgent alert + audit
      const prevEsc = memoryStore.listDelegationsForCaller(callerApprover.id, 50).length;
      const notifsBeforeEsc = notifications.length;
      const pEsc = gateCoordinator.handleCallerPermissionBefore({
        agent: callerApprover,
        request: {
          id: "perm_esc_1",
          kind: "plan",
          name: "ExitPlanMode",
          title: "Risky Schema Drop",
        },
        paseo: wrappedPaseo,
        blockedByGuard: false,
      });
      const delEsc = await waitForNewDelegation(callerApprover.id, prevEsc);
      await gateCoordinator.handleBotTurnAfter({
        botAgentId: delEsc.botAgentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Destructive DB migration.\nVERDICT: ESCALATE_TO_USER",
        paseo: wrappedPaseo,
      });
      expect(await pEsc).toBe(true);
      expect(permissionCalls).toHaveLength(callsAfterTwoRevises);
      expect(notifications.length).toBe(notifsBeforeEsc + 1);
      expect(notifications.at(-1)?.data?.severity).toBe("urgent");

      // 4. Timeout path -> escalates + claims delivery so late bot turn sends NO callback to caller
      const prevTo = memoryStore.listDelegationsForCaller(callerApprover.id, 50).length;
      const sentBeforeTimeout = harness.sentMessages.filter(
        (m) => m.agentId === callerApprover.id,
      ).length;
      const pTimeout = gateCoordinator.handleCallerPermissionBefore({
        agent: callerApprover,
        request: {
          id: "perm_timeout_1",
          kind: "plan",
          name: "ExitPlanMode",
          title: "Slow Review Plan",
        },
        paseo: wrappedPaseo,
        blockedByGuard: false,
      });
      const delTimeout = await waitForNewDelegation(callerApprover.id, prevTo);
      expect(await pTimeout).toBe(true);
      expect(permissionCalls).toHaveLength(callsAfterTwoRevises);
      await gateCoordinator.handleBotTurnAfter({
        botAgentId: delTimeout.botAgentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Late approval\nVERDICT: APPROVE",
        paseo: wrappedPaseo,
      });
      expect(permissionCalls).toHaveLength(callsAfterTwoRevises);
      expect(harness.sentMessages.filter((m) => m.agentId === callerApprover.id)).toHaveLength(
        sentBeforeTimeout,
      );

      // 5. Null paths -> non-plan kind, blockedByGuard, no approver attached, planGateEnabled=false
      expect(
        await gateCoordinator.handleCallerPermissionBefore({
          agent: callerApprover,
          request: { id: "perm_tool_1", kind: "tool", name: "Bash", title: "Run shell" },
          paseo: wrappedPaseo,
          blockedByGuard: false,
        }),
      ).toBe(false);
      expect(
        await gateCoordinator.handleCallerPermissionBefore({
          agent: callerApprover,
          request: { id: "perm_blocked_1", kind: "plan", name: "ExitPlanMode", title: "Plan" },
          paseo: wrappedPaseo,
          blockedByGuard: true,
        }),
      ).toBe(false);
      const callerNoApprover: MockAgentState = {
        ...callerApprover,
        id: "ag_no_approver",
        metadata: {
          [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["collab-only", "disabled-approver"],
          [TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]: {
            "collab-only": "collaborator",
            "disabled-approver": "approver",
          },
        },
      };
      harness.registerAgent(callerNoApprover);
      expect(
        await gateCoordinator.handleCallerPermissionBefore({
          agent: callerNoApprover,
          request: { id: "perm_null_2", kind: "plan", name: "ExitPlanMode", title: "Plan" },
          paseo: wrappedPaseo,
          blockedByGuard: false,
        }),
      ).toBe(false);

      // 6. Human resolves early -> in-flight bot approval discarded (single-response idempotency)
      const prevHuman = memoryStore.listDelegationsForCaller(callerApprover.id, 50).length;
      const pHuman = gateCoordinator.handleCallerPermissionBefore({
        agent: callerApprover,
        request: {
          id: "perm_human_first",
          kind: "plan",
          name: "ExitPlanMode",
          title: "Human First Plan",
        },
        paseo: wrappedPaseo,
        blockedByGuard: false,
      });
      const delHuman = await waitForNewDelegation(callerApprover.id, prevHuman);
      gateCoordinator.handleCallerPermissionResolved("perm_human_first");
      expect(await pHuman).toBe(true);
      await gateCoordinator.handleBotTurnAfter({
        botAgentId: delHuman.botAgentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "VERDICT: APPROVE",
        paseo: wrappedPaseo,
      });
      expect(permissionCalls).toHaveLength(callsAfterTwoRevises);
      expect(gateCoordinator.consumePlanGateRespondedRequest("perm_human_first")).toBe(false);

      const audits = gateLedger.queryAuditEvents({ category: "permission", limit: 30 }).events;
      const auditActions = audits.map((a) => a.action);
      expect(auditActions).toEqual(
        expect.arrayContaining([
          "bot.plan_gate.allow",
          "bot.plan_gate.revise",
          "bot.plan_gate.escalate",
          "bot.plan_gate.timeout",
        ]),
      );
    } finally {
      gateCoordinator.dispose();
      gateLedger.close();
    }
  });

  it("formats delegation title with task snippet, sets delegation_settled_at on completion/cancel, and clears it on next delegation", async () => {
    const harness = createMockPaseoHarness();
    const created = await runtime.createBot(
      {
        id: "ops-m2",
        name: "M2 Ops",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
      },
      harness.paseo,
    );

    const caller: MockAgentState = {
      id: "ag_caller_m2",
      cwd: path.join(tmpDir, "repo"),
      workspaceId: "ws_app",
      title: "Feature Worker",
      status: "idle",
      labels: {},
      pendingPermissions: [],
      metadata: {
        [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER_META,
        [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: [created.summary.bot.id],
        [TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]: { [created.summary.bot.id]: "collaborator" },
      },
    };
    harness.registerAgent(caller);

    const opened = await coordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: caller.id,
          cwd: caller.cwd,
          workspaceId: caller.workspaceId,
          title: caller.title,
          metadata: caller.metadata,
          tools: [],
          appendSystemPrompt: [],
          mcpServers: {},
          env: {},
        },
      } as never,
      { paseo: harness.paseo } as never,
    );
    const delegateTool = opened!.tools!.find((tool) => tool.name === "team_bot_delegate")!;

    const ctx = makeToolContext(caller, harness.paseo) as never;

    const dispatchRes = await delegateTool.execute(
      {
        botId: created.summary.bot.id,
        task: "Check CI flake in sqlite test runner",
        mode: "async",
      },
      ctx,
    );
    const firstDel = memoryStore.listDelegationsForCaller(caller.id, 5)[0]!;
    expect(firstDel.status).toBe("running");

    const threadAfterDispatch = memoryStore.getThread(firstDel.botThreadId)!;
    expect(threadAfterDispatch.title).toBe("Check CI flake in sqlite test…");
    expect(threadAfterDispatch.kind).toBe("delegation");
    expect(threadAfterDispatch.sourceAgentRef).toBe("m4:ag_caller_m2");
    expect(threadAfterDispatch.delegationSettledAt).toBeNull();
    expect(dispatchRes.text).toContain("Running asynchronously");

    await coordinator.handleBotTurnAfter({
      botAgentId: firstDel.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "CI flake isolated to shared temp path.",
      paseo: harness.paseo,
    });

    const settledThread = memoryStore.getThread(firstDel.botThreadId)!;
    expect(settledThread.delegationSettledAt).toBeTruthy();

    // Subsequent delegation clears delegationSettledAt while running, and cancel marks it settled again
    await delegateTool.execute(
      {
        botId: created.summary.bot.id,
        task: "Follow up on teardown",
        mode: "async",
      },
      ctx,
    );
    const secondDel = memoryStore.listDelegationsForCaller(caller.id, 5)[0]!;
    expect(secondDel.delegationId).not.toBe(firstDel.delegationId);
    expect(memoryStore.getThread(secondDel.botThreadId)?.delegationSettledAt).toBeNull();

    coordinator.handleAgentArchived(caller.id, harness.paseo);
    expect(memoryStore.getThread(secondDel.botThreadId)?.delegationSettledAt).toBeTruthy();
  });

  it("lists visible unattached bots in team_bot_list and returns non-leaking attach_required guidance in team_bot_delegate", async () => {
    const harness = createMockPaseoHarness();
    await runtime.createBot(
      {
        id: "attached-ops",
        name: "Attached Ops",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
      },
      harness.paseo,
    );
    await runtime.createBot(
      {
        id: "visible-cto",
        name: "CTO Bot",
        shortName: "cto",
        description: "Reviews specs and architecture",
        templateId: "conductor",
        scope: "team",
        actorMemberId: "jerry",
        defaultAttachmentRole: "approver",
      },
      harness.paseo,
    );
    await runtime.createBot(
      {
        id: "jerry-private",
        name: "Jerry Private",
        templateId: "conductor",
        scope: "personal",
        actorMemberId: "jerry",
      },
      harness.paseo,
    );
    await runtime.createBot(
      {
        id: "bob-private",
        name: "Bob Secret Bot",
        templateId: "conductor",
        scope: "personal",
        actorMemberId: "bob",
      },
      harness.paseo,
    );

    const callerPartial: MockAgentState = {
      id: "ag_caller_partial",
      workspaceId: "ws_app",
      cwd: "/repos/paseo-app",
      title: "Partial Attached Caller",
      status: "running",
      labels: { owner: "jerry" },
      metadata: {
        [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["attached-ops"],
      },
      pendingPermissions: [],
    };
    harness.registerAgent(callerPartial);
    const openPartial = await coordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: callerPartial.id,
          workspaceId: callerPartial.workspaceId,
          cwd: callerPartial.cwd,
          reason: "create",
          purpose: "interactive",
          title: callerPartial.title,
          background: false,
          labels: callerPartial.labels,
          metadata: callerPartial.metadata,
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      { paseo: harness.paseo, signal: new AbortController().signal } as never,
    );
    const listTool = openPartial!.tools!.find((t) => t.name === "team_bot_list")!;
    const delegateTool = openPartial!.tools!.find((t) => t.name === "team_bot_delegate")!;
    const ctx = makeToolContext(callerPartial, harness.paseo) as never;

    // 1. Caller with 1 attached bot discovers remaining visible unattached bots (excludes bob-private)
    const listPartialRes = await listTool.execute({}, ctx);
    const partialStruct = listPartialRes.structuredContent as {
      bots: Array<{ id: string }>;
      availableUnattachedBots: Array<{ id: string; defaultRole: string; shortName: string | null }>;
    };
    expect(partialStruct.bots.map((b) => b.id)).toEqual(["attached-ops"]);
    expect(partialStruct.availableUnattachedBots.map((b) => b.id).sort()).toEqual([
      "jerry-private",
      "visible-cto",
    ]);
    const ctoHint = partialStruct.availableUnattachedBots.find((b) => b.id === "visible-cto")!;
    expect(ctoHint.shortName).toBe("cto");
    expect(ctoHint.defaultRole).toBe("approver");
    expect(listPartialRes.text).toContain("/ @cto");
    expect(listPartialRes.text).not.toContain("bob-private");

    // 2. Delegating to visible unattached bot returns actionable attach_required guidance
    const attachRequiredRes = await delegateTool.execute(
      { botId: "visible-cto", task: "Review design", mode: "async" },
      ctx,
    );
    expect(attachRequiredRes.isError).toBe(true);
    expect(attachRequiredRes.text).toContain("+ Bot");
    expect(attachRequiredRes.text).toContain("CTO Bot");
    expect(attachRequiredRes.structuredContent).toEqual({
      errorCode: "attach_required",
      attachRequired: true,
      botId: "visible-cto",
      botName: "CTO Bot",
      shortName: "cto",
      scope: "team",
      defaultRole: "approver",
      attachedBotIds: ["attached-ops"],
      actionHint: expect.stringContaining("+ Bot"),
    });

    // 3. After detaching all bots dynamically, summaries.length === 0 branch still lists visible bots
    callerPartial.metadata = {};
    const listEmptyRes = await listTool.execute({}, ctx);
    const emptyStruct = listEmptyRes.structuredContent as {
      bots: unknown[];
      availableUnattachedBots: Array<{ id: string }>;
    };
    expect(emptyStruct.bots).toEqual([]);
    expect(emptyStruct.availableUnattachedBots.map((b) => b.id).sort()).toEqual([
      "attached-ops",
      "jerry-private",
      "visible-cto",
    ]);
    expect(listEmptyRes.text).toContain("visible-cto");
    expect(listEmptyRes.text).not.toContain("bob-private");

    // 4. Invisible private bot (bob-private) and unknown bot produce identical generic non-leaking errors
    const privateErr = await delegateTool.execute(
      { botId: "bob-private", task: "Inspect private", mode: "async" },
      ctx,
    );
    const missingErr = await delegateTool.execute(
      { botId: "nonexistent-bot", task: "Inspect missing", mode: "async" },
      ctx,
    );
    expect(privateErr.isError).toBe(true);
    expect(privateErr.structuredContent).toBeUndefined();
    expect(privateErr.text).not.toContain("Bob Secret Bot");
    expect(privateErr.text).toBe(
      "Bot 'bob-private' is not attached to this agent. Attached bots: none.",
    );
    expect(missingErr.isError).toBe(true);
    expect(missingErr.structuredContent).toBeUndefined();
    expect(missingErr.text).toBe(
      "Bot 'nonexistent-bot' is not attached to this agent. Attached bots: none.",
    );
  });

  it("includes incremental review_changes budget guidance in approver prompt and task envelope, but not collaborator task envelopes", async () => {
    const harness = createMockPaseoHarness();
    await runtime.createBot(
      {
        id: "review-cto",
        name: "Review CTO",
        shortName: "cto",
        templateId: "conductor",
        scope: "team",
        actorMemberId: "jerry",
        defaultAttachmentRole: "approver",
      },
      harness.paseo,
    );
    await runtime.createBot(
      {
        id: "helper-ops",
        name: "Helper Ops",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        defaultAttachmentRole: "collaborator",
      },
      harness.paseo,
    );

    const callerAgent: MockAgentState = {
      id: "ag_caller_review_budget",
      workspaceId: "ws_app",
      cwd: "/repos/paseo-app",
      title: "Review Budget Caller",
      status: "running",
      labels: { owner: "jerry" },
      metadata: {
        [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["review-cto", "helper-ops"],
        [TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]: {
          "review-cto": "approver",
          "helper-ops": "collaborator",
        },
      },
      pendingPermissions: [],
    };
    harness.registerAgent(callerAgent);

    const openRes = await coordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: callerAgent.id,
          workspaceId: callerAgent.workspaceId,
          cwd: callerAgent.cwd,
          reason: "create",
          purpose: "interactive",
          title: callerAgent.title,
          background: false,
          labels: callerAgent.labels,
          metadata: callerAgent.metadata,
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      { paseo: harness.paseo } as never,
    );

    const systemPrompt = openRes?.appendSystemPrompt?.[0] ?? "";
    expect(systemPrompt).toContain('intent="review_changes"');
    expect(systemPrompt).toContain("changed-file list");
    expect(systemPrompt).toContain("already-green verification");

    const delegateTool = openRes!.tools!.find((t) => t.name === "team_bot_delegate")!;
    const ctx = makeToolContext(callerAgent, harness.paseo);

    await delegateTool.execute(
      {
        botId: "review-cto",
        task: "Audit changed files cleanly",
        intent: "review_changes",
        mode: "async",
      },
      ctx as never,
    );
    const reviewDel = memoryStore
      .listDelegationsForCaller(callerAgent.id)
      .find((d) => d.botId === "review-cto")!;
    const reviewMessage =
      harness.sentMessages.find((m) => m.agentId === reviewDel.botAgentId)?.text ?? "";
    expect(reviewMessage).toContain("[Review & Decision Protocol]");
    expect(reviewMessage).toContain("Incremental review budget");
    expect(reviewMessage).toContain("Do not re-run full build/test suites");
    expect(reviewMessage).toContain("Converge within ~10-15 targeted read-only calls");

    await delegateTool.execute(
      {
        botId: "helper-ops",
        task: "Run regular collaborator lookup",
        intent: "task",
        mode: "async",
      },
      ctx as never,
    );
    const taskDel = memoryStore
      .listDelegationsForCaller(callerAgent.id)
      .find((d) => d.botId === "helper-ops")!;
    const taskMessage =
      harness.sentMessages.find((m) => m.agentId === taskDel.botAgentId)?.text ?? "";
    expect(taskMessage).not.toContain("[Review & Decision Protocol]");
    expect(taskMessage).not.toContain("Incremental review budget");
    expect(taskMessage).not.toContain("Do not re-run full build/test suites");
  });

  it("enforces task write permissions on team_bot_delegate and cleans up running delegations if ensureTaskForDelegation fails (HIGH #2, #5)", async () => {
    const harness = createMockPaseoHarness();
    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    const localCoordinator = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      botTaskService: taskService,
      getScheduler: () => scheduler,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });

    const targetCreated = await runtime.createBot(
      {
        actorMemberId: "jerry",
        name: "Helper Ops",
        templateId: "ops",
        scope: "team",
        teamSlug: "core",
      },
      harness.paseo,
    );
    const foreignOwnerTask = memoryStore.createTask({
      title: "Alice personal task",
      ownerBotId: "alice-only-bot",
      requesterKind: "member",
      requesterId: "alice",
    });

    const caller: MockAgentState = {
      id: "ag_caller_sec",
      cwd: path.join(tmpDir, "repo"),
      workspaceId: "ws_sec",
      title: "Jerry Agent",
      status: "idle",
      labels: {},
      pendingPermissions: [],
      capabilities: { tools: true },
      metadata: {
        [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER_META,
        [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: [targetCreated.summary.bot.id],
        [TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]: {
          [targetCreated.summary.bot.id]: "collaborator",
        },
      },
    };
    harness.registerAgent(caller);

    const openRes = await localCoordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: caller.id,
          cwd: caller.cwd,
          workspaceId: caller.workspaceId,
          title: caller.title,
          metadata: caller.metadata,
          tools: [],
          appendSystemPrompt: [],
          mcpServers: {},
          env: {},
        },
      } as never,
      { paseo: harness.paseo } as never,
    );
    const delegateTool = openRes!.tools!.find((t) => t.name === "team_bot_delegate")!;
    const ctx = makeToolContext(caller, harness.paseo) as never;

    // Member cannot bind unauthorized foreign task via team_bot_delegate
    const deniedRes = await delegateTool.execute(
      {
        botId: targetCreated.summary.bot.id,
        task: "Try hijack",
        taskId: foreignOwnerTask.taskId,
        parentTaskId: foreignOwnerTask.taskId,
        mode: "async",
      },
      ctx,
    );
    expect(deniedRes.isError).toBe(true);
    expect(deniedRes.text).toMatch(/Permission denied|not found/i);

    // Parent depth >= BOT_TASK_MAX_TREE_DEPTH rejected cleanly
    let deepTask = memoryStore.createTask({
      title: "Root 1",
      ownerBotId: targetCreated.summary.bot.id,
      requesterKind: "member",
      requesterId: "jerry",
    });
    for (let d = 2; d <= BOT_TASK_MAX_TREE_DEPTH; d += 1) {
      deepTask = memoryStore.createTask({
        title: `Level ${d}`,
        ownerBotId: targetCreated.summary.bot.id,
        requesterKind: "member",
        requesterId: "jerry",
        parentTaskId: deepTask.taskId,
      });
    }
    const depthRes = await delegateTool.execute(
      {
        botId: targetCreated.summary.bot.id,
        task: "Too deep",
        parentTaskId: deepTask.taskId,
        mode: "async",
      },
      ctx,
    );
    expect(depthRes.isError).toBe(true);
    expect(depthRes.text).toMatch(/depth exceeds/i);

    // If ensureTaskForDelegation throws after delegation record creation, mark delegation failed so thread isn't deadlocked
    const ensureSpy = vi
      .spyOn(taskService, "ensureTaskForDelegation")
      .mockRejectedValueOnce(new Error("Simulated SQLite task bind failure"));
    const bindFailRes = await delegateTool.execute(
      {
        botId: targetCreated.summary.bot.id,
        task: "First attempt fails binding",
        mode: "async",
      },
      ctx,
    );
    expect(bindFailRes.isError).toBe(true);
    expect(bindFailRes.text).toContain("Simulated SQLite task bind failure");
    const failedDel = memoryStore.listDelegationsForCaller(caller.id, 5)[0]!;
    expect(failedDel.status).toBe("failed");

    ensureSpy.mockRestore();
    // Next delegation on the SAME thread succeeds (not blocked by runningConflict)
    const retryRes = await delegateTool.execute(
      {
        botId: targetCreated.summary.bot.id,
        task: "Second attempt succeeds",
        mode: "async",
      },
      ctx,
    );
    expect(retryRes.isError).not.toBe(true);
    localCoordinator.dispose();
  });

  it("delivers in-flight delegation callbacks strictly to original caller thread even when both bots switch Primary mid-flight", async () => {
    const harness = createMockPaseoHarness();
    const botA = (
      await runtime.createBot(
        {
          id: "bot-chain-a",
          name: "Bot A",
          templateId: "conductor",
          scope: "personal",
          actorMemberId: "jerry",
          allowedDelegateBotIds: ["bot-chain-b"],
        },
        harness.paseo,
      )
    ).summary.bot;
    const botB = (
      await runtime.createBot(
        {
          id: "bot-chain-b",
          name: "Bot B",
          templateId: "ops",
          scope: "personal",
          actorMemberId: "jerry",
        },
        harness.paseo,
      )
    ).summary.bot;

    const thrA1 = memoryStore.listThreads(botA.id)[0]!;
    const thrA2 = (
      await runtime.createThread(
        { botId: botA.id, actorMemberId: "jerry", title: "A2" },
        harness.paseo,
      )
    ).thread;
    const thrB2 = (
      await runtime.createThread(
        { botId: botB.id, actorMemberId: "jerry", title: "B2" },
        harness.paseo,
      )
    ).thread;

    const agentA1 = harness.agents.get(thrA1.agentId)!;
    const openedA1 = await coordinator.handleManagedBotOpenBefore(
      {
        request: {
          agentId: agentA1.id,
          workspaceId: null,
          cwd: agentA1.cwd,
          reason: "resume",
          purpose: "interactive",
          title: agentA1.title,
          background: false,
          labels: agentA1.labels,
          metadata: agentA1.metadata,
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      undefined,
      { paseo: harness.paseo } as never,
    );
    const delegateTool = openedA1!.tools!.find((t) => t.name === "team_bot_delegate")!;
    const startRes = await delegateTool.execute(
      {
        botId: botB.id,
        task: "Inspect telemetry while primary switches",
        mode: "async",
      },
      makeToolContext(agentA1, harness.paseo) as never,
    );
    expect(startRes.isError).toBeUndefined();
    const delegationId = (startRes.structuredContent as { delegationId: string }).delegationId;
    const delBefore = memoryStore.getDelegation(delegationId)!;
    expect(delBefore.callerAgentId).toBe(thrA1.agentId);

    // Switch Primary on BOTH Bot A (thrA1 -> thrA2) and Bot B (thrB1 -> thrB2) while delegation is in flight
    await runtime.updateThread(
      { botId: botA.id, threadId: thrA2.threadId, actorMemberId: "jerry", setPrimary: true },
      harness.paseo,
    );
    await runtime.updateThread(
      { botId: botB.id, threadId: thrB2.threadId, actorMemberId: "jerry", setPrimary: true },
      harness.paseo,
    );
    expect(botStore.getBot(botA.id)?.primaryAgentId).toBe(thrA2.agentId);
    expect(botStore.getBot(botB.id)?.primaryAgentId).toBe(thrB2.agentId);

    // Complete Bot B's delegated turn -> callback MUST go strictly to thrA1.agentId (NOT thrA2) and reference original botThreadId
    await coordinator.handleBotTurnAfter({
      botAgentId: delBefore.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "Telemetry clean",
      paseo: harness.paseo,
    });

    const delAfter = memoryStore.getDelegation(delegationId)!;
    expect(delAfter.status).toBe("completed");
    expect(delAfter.botThreadId).toBe(delBefore.botThreadId);
    expect(
      harness.sentMessages.some(
        (m) =>
          m.agentId === thrA1.agentId &&
          m.text.includes("[Bot Result") &&
          m.text.includes(`Thread ID: ${delBefore.botThreadId}`),
      ),
    ).toBe(true);
    expect(
      harness.sentMessages.some(
        (m) => m.agentId === thrA2.agentId && m.text.includes("[Bot Result"),
      ),
    ).toBe(false);
  });

  it("blocks delegation callbacks to soft-archived caller bot threads and fails deferred parent cleanly", async () => {
    const harness = createMockPaseoHarness();

    const botChild = (
      await runtime.createBot(
        {
          id: "bot-arch-child",
          name: "Arch Child",
          templateId: "ops",
          scope: "personal",
          actorMemberId: "jerry",
        },
        harness.paseo,
      )
    ).summary.bot;
    const botMid = (
      await runtime.createBot(
        {
          id: "bot-arch-mid",
          name: "Arch Mid",
          templateId: "ops",
          scope: "personal",
          actorMemberId: "jerry",
          allowedDelegateBotIds: [botChild.id],
        },
        harness.paseo,
      )
    ).summary.bot;
    const botRoot = (
      await runtime.createBot(
        {
          id: "bot-arch-root",
          name: "Arch Root",
          templateId: "conductor",
          scope: "personal",
          actorMemberId: "jerry",
          allowedDelegateBotIds: [botMid.id],
        },
        harness.paseo,
      )
    ).summary.bot;

    const thrRoot = memoryStore.listThreads(botRoot.id)[0]!;
    const thrMid1 = memoryStore.listThreads(botMid.id)[0]!;
    const thrMid2 = (
      await runtime.createThread(
        { botId: botMid.id, actorMemberId: "jerry", title: "Mid Secondary" },
        harness.paseo,
      )
    ).thread;
    // Set Mid Secondary as Primary so archiving Mid1 does not have to pick at runtime
    await runtime.updateThread(
      { botId: botMid.id, threadId: thrMid2.threadId, actorMemberId: "jerry", setPrimary: true },
      harness.paseo,
    );

    // 1. Root delegates to Mid -> creates parent delegation on Mid's delegated/main thread; use Mid1 explicitly via tool call
    const openRoot = await coordinator.handleManagedBotOpenBefore(
      {
        request: {
          agentId: thrRoot.agentId,
          workspaceId: null,
          cwd: botStore.resolveBotDir(botRoot.id),
          reason: "resume",
          purpose: "interactive",
          title: thrRoot.title,
          background: false,
          labels: {},
          metadata: {
            "team-collab.bot": botRoot.id,
            "team-collab.bot-scope": "personal",
            "team-collab.bot-thread": thrRoot.threadId,
          },
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      undefined,
      { paseo: harness.paseo } as never,
    );
    const rootDelegateTool = openRoot!.tools!.find((t) => t.name === "team_bot_delegate")!;
    const parentStart = await rootDelegateTool.execute(
      {
        botId: botMid.id,
        task: "Coordinate child check",
        mode: "async",
      },
      makeToolContext(harness.agents.get(thrRoot.agentId)!, harness.paseo) as never,
    );
    const parentDelId = (parentStart.structuredContent as { delegationId: string }).delegationId;
    const parentDel = memoryStore.getDelegation(parentDelId)!;

    // 2. Inside parentDel.botAgentId, Mid delegates to Child
    const midAgent = harness.agents.get(parentDel.botAgentId)!;
    const openMid = await coordinator.handleManagedBotOpenBefore(
      {
        request: {
          agentId: midAgent.id,
          workspaceId: null,
          cwd: midAgent.cwd,
          reason: "resume",
          purpose: "interactive",
          title: midAgent.title,
          background: false,
          labels: midAgent.labels,
          metadata: midAgent.metadata,
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      undefined,
      { paseo: harness.paseo } as never,
    );
    const midDelegateTool = openMid!.tools!.find((t) => t.name === "team_bot_delegate")!;
    const childStart = await midDelegateTool.execute(
      {
        botId: botChild.id,
        task: "Child leaf work",
        mode: "async",
      },
      makeToolContext(midAgent, harness.paseo) as never,
    );
    const childDelId = (childStart.structuredContent as { delegationId: string }).delegationId;
    const childDel = memoryStore.getDelegation(childDelId)!;

    // Mid's turn ends waiting on Child -> parentDel moves to deferred wait
    await coordinator.handleBotTurnAfter({
      botAgentId: parentDel.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "Waiting for child",
      paseo: harness.paseo,
    });

    // Soft-archive Mid's caller thread BEFORE Child completes (underlying Paseo agent still alive in harness!)
    await runtime.updateThread(
      {
        botId: botMid.id,
        threadId: parentDel.botThreadId,
        actorMemberId: "jerry",
        archived: true,
      },
      harness.paseo,
    );
    const sentBeforeChildFinish = harness.sentMessages.length;

    // Child finishes -> must NOT send to soft-archived parentDel.botAgentId or Mid's new Primary thrMid2,
    // and MUST fail deferred parentDel and deliver failure back to live thrRoot.agentId
    await coordinator.handleBotTurnAfter({
      botAgentId: childDel.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "Child finished late",
      paseo: harness.paseo,
    });

    const newMsgs = harness.sentMessages.slice(sentBeforeChildFinish);
    expect(newMsgs.some((m) => m.agentId === parentDel.botAgentId)).toBe(false);
    expect(newMsgs.some((m) => m.agentId === thrMid2.agentId)).toBe(false);
    expect(newMsgs.some((m) => m.agentId === thrMid1.agentId)).toBe(false);
    expect(
      newMsgs.some(
        (m) =>
          m.agentId === thrRoot.agentId &&
          m.text.includes("[Bot Result") &&
          m.text.includes("Status: failed"),
      ),
    ).toBe(true);
    expect(memoryStore.getDelegation(parentDelId)?.status).toBe("failed");

    // Also test cancelDelegationsForBot when Mid human caller thread is soft-archived
    const botChild2 = (
      await runtime.createBot(
        {
          id: "bot-arch-child-2",
          name: "Arch Child 2",
          templateId: "ops",
          scope: "personal",
          actorMemberId: "jerry",
        },
        harness.paseo,
      )
    ).summary.bot;
    botStore.upsertBot({
      ...botStore.getBot(botMid.id)!,
      allowedDelegateBotIds: [botChild.id, botChild2.id],
    });
    const midPrimaryAgent = harness.agents.get(thrMid2.agentId)!;
    const openMid2 = await coordinator.handleManagedBotOpenBefore(
      {
        request: {
          agentId: midPrimaryAgent.id,
          workspaceId: null,
          cwd: midPrimaryAgent.cwd,
          reason: "resume",
          purpose: "interactive",
          title: midPrimaryAgent.title,
          background: false,
          labels: midPrimaryAgent.labels,
          metadata: midPrimaryAgent.metadata,
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      undefined,
      { paseo: harness.paseo } as never,
    );
    const midDelegate2 = openMid2!.tools!.find((t) => t.name === "team_bot_delegate")!;
    await midDelegate2.execute(
      { botId: botChild2.id, task: "Cancel check", mode: "async" },
      makeToolContext(midPrimaryAgent, harness.paseo) as never,
    );
    // Soft-archive thrMid2 (primary fallback promotes thrMid1 if restored? No, thrMid1 is archived too, so create thrMid3 first so Mid has another active Primary)
    const thrMid3 = (
      await runtime.createThread(
        { botId: botMid.id, actorMemberId: "jerry", title: "Mid Third" },
        harness.paseo,
      )
    ).thread;
    await runtime.updateThread(
      { botId: botMid.id, threadId: thrMid2.threadId, actorMemberId: "jerry", archived: true },
      harness.paseo,
    );
    const sentBeforeCancel = harness.sentMessages.length;
    coordinator.cancelDelegationsForBot(botChild2.id, harness.paseo);
    await new Promise((r) => setTimeout(r, 15));
    const cancelMsgs = harness.sentMessages.slice(sentBeforeCancel);
    expect(cancelMsgs.some((m) => m.agentId === thrMid2.agentId)).toBe(false);
    expect(cancelMsgs.some((m) => m.agentId === thrMid3.agentId)).toBe(false);
  });

  it("isolates Bot->Bot parallel delegations by taskId, resumes exact per_task threads on follow-up, honors explicit threadMode, prevents Plan Gate title cross-talk, and rolls back unreachable fresh threads", async () => {
    const harness = createMockPaseoHarness();
    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    const localCoordinator = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      botTaskService: taskService,
      getScheduler: () => scheduler,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
      planGateTimeoutMs: 50,
    });

    try {
      const opsBot = (
        await runtime.createBot(
          {
            id: "ops-iso",
            name: "Iso Ops",
            templateId: "ops",
            scope: "team",
            teamSlug: "core",
            actorMemberId: "jerry",
          },
          harness.paseo,
        )
      ).summary.bot;
      const ctoBot = (
        await runtime.createBot(
          {
            id: "cto-iso",
            name: "Iso CTO",
            templateId: "conductor",
            scope: "personal",
            actorMemberId: "jerry",
            allowedDelegateBotIds: [opsBot.id],
          },
          harness.paseo,
        )
      ).summary.bot;
      const approverBot = (
        await runtime.createBot(
          {
            id: "approver-iso",
            name: "Gatekeeper",
            templateId: "conductor",
            scope: "team",
            teamSlug: "core",
            actorMemberId: "jerry",
            planGateEnabled: true,
            defaultAttachmentRole: "approver",
          },
          harness.paseo,
        )
      ).summary.bot;

      const ctoPrimaryThread = memoryStore.listThreads(ctoBot.id)[0]!;
      const ctoAgent = harness.agents.get(ctoPrimaryThread.agentId)!;
      const openCto = await localCoordinator.handleManagedBotOpenBefore(
        {
          request: {
            agentId: ctoAgent.id,
            workspaceId: null,
            cwd: ctoAgent.cwd,
            reason: "resume",
            purpose: "interactive",
            title: ctoAgent.title,
            background: false,
            labels: ctoAgent.labels,
            metadata: ctoAgent.metadata,
            tools: [],
            env: {},
            mcpServers: {},
            capabilities: { tools: true },
          },
        } as never,
        undefined,
        { paseo: harness.paseo } as never,
      );
      const botDelegateTool = openCto!.tools!.find((t) => t.name === "team_bot_delegate")!;
      const botCtx = makeToolContext(ctoAgent, harness.paseo) as never;

      // Prompt instructs Bot callers to pass returned taskId to resume per-task thread
      expect((openCto!.appendSystemPrompt ?? []).join("\n")).toContain("per-task thread");
      expect((openCto!.appendSystemPrompt ?? []).join("\n")).toContain("[Bot Result]");

      // 1. Two independent Bot->Bot delegations without taskId run in parallel on distinct thr_del_tsk_* threads (no bot_busy)
      const [delA, delB] = await Promise.all([
        botDelegateTool.execute(
          { botId: opsBot.id, task: "Check disk usage", mode: "async" },
          botCtx,
        ),
        botDelegateTool.execute(
          { botId: opsBot.id, task: "Check TLS expiry", mode: "async" },
          botCtx,
        ),
      ]);
      expect(delA.isError).not.toBe(true);
      expect(delB.isError).not.toBe(true);
      const scA = delA.structuredContent as {
        delegationId: string;
        taskId: string;
        threadId: string;
        threadMode: string;
      };
      const scB = delB.structuredContent as {
        delegationId: string;
        taskId: string;
        threadId: string;
        threadMode: string;
      };
      expect(scA.threadMode).toBe("per_task");
      expect(scB.threadMode).toBe("per_task");
      expect(scA.threadId).not.toBe(scB.threadId);
      expect(scA.taskId).not.toBe(scB.taskId);
      expect(scA.threadId).toBe(computeTaskDelegationThreadId(opsBot.id, scA.taskId));
      expect(scB.threadId).toBe(computeTaskDelegationThreadId(opsBot.id, scB.taskId));

      // Duplicate concurrent delegation on SAME taskId still triggers bot_busy
      const dupBusy = await botDelegateTool.execute(
        { botId: opsBot.id, task: "Duplicate on task A", taskId: scA.taskId, mode: "async" },
        botCtx,
      );
      expect(dupBusy.isError).toBe(true);
      expect((dupBusy.structuredContent as { errorCode?: string }).errorCode).toBe("bot_busy");

      // Complete A -> callback includes Task ID; follow-up with returned Task ID lands on exact original thread
      const recA = memoryStore.getDelegation(scA.delegationId)!;
      await localCoordinator.handleBotTurnAfter({
        botAgentId: recA.botAgentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Disk at 82%",
        paseo: harness.paseo,
      });
      const cbA = harness.sentMessages.find(
        (m) => m.agentId === ctoAgent.id && m.text.includes(`Delegation ID: ${scA.delegationId}`),
      );
      expect(cbA?.text).toContain(`Task ID: ${scA.taskId}`);

      const followUpA = await botDelegateTool.execute(
        {
          botId: opsBot.id,
          task: "Clean old logs on /var",
          taskId: scA.taskId,
          mode: "async",
        },
        botCtx,
      );
      expect(followUpA.isError).not.toBe(true);
      expect((followUpA.structuredContent as { threadId: string }).threadId).toBe(scA.threadId);

      // 2. spawnsChild=true: upstream bot passes its own taskId (without parentTaskId) in parallel
      const parentTask = memoryStore.createTask({
        title: "CTO incident umbrella",
        ownerBotId: ctoBot.id,
        requesterKind: "bot",
        requesterId: `bot:${ctoBot.id}`,
      });
      const [child1, child2] = await Promise.all([
        botDelegateTool.execute(
          { botId: opsBot.id, task: "Inspect pod logs", taskId: parentTask.taskId, mode: "async" },
          botCtx,
        ),
        botDelegateTool.execute(
          {
            botId: opsBot.id,
            task: "Inspect ingress 502s",
            taskId: parentTask.taskId,
            mode: "async",
          },
          botCtx,
        ),
      ]);
      expect(child1.isError).not.toBe(true);
      expect(child2.isError).not.toBe(true);
      const scC1 = child1.structuredContent as {
        delegationId: string;
        taskId: string;
        threadId: string;
      };
      const scC2 = child2.structuredContent as {
        delegationId: string;
        taskId: string;
        threadId: string;
      };
      expect(scC1.taskId).not.toBe(parentTask.taskId);
      expect(scC2.taskId).not.toBe(parentTask.taskId);
      expect(scC1.taskId).not.toBe(scC2.taskId);
      expect(scC1.threadId).toBe(computeTaskDelegationThreadId(opsBot.id, scC1.taskId));
      expect(scC2.threadId).toBe(computeTaskDelegationThreadId(opsBot.id, scC2.taskId));

      await localCoordinator.handleBotTurnAfter({
        botAgentId: memoryStore.getDelegation(scC1.delegationId)!.botAgentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Pod logs ready",
        paseo: harness.paseo,
      });
      const child1FollowUp = await botDelegateTool.execute(
        { botId: opsBot.id, task: "Summarize stack trace", taskId: scC1.taskId, mode: "async" },
        botCtx,
      );
      expect(child1FollowUp.isError).not.toBe(true);
      expect((child1FollowUp.structuredContent as { threadId: string }).threadId).toBe(
        scC1.threadId,
      );

      // 3. Invalid/unauthorized taskId under per_task fails BEFORE creating any thread (zero orphans)
      const foreignTask = memoryStore.createTask({
        title: "Foreign alice task",
        ownerBotId: "alice-secret-bot",
        requesterKind: "member",
        requesterId: "alice",
      });
      const threadsBeforeInvalid = memoryStore.listThreads(opsBot.id).length;
      const badTaskRes = await botDelegateTool.execute(
        {
          botId: opsBot.id,
          task: "Unauthorized task ref",
          taskId: foreignTask.taskId,
          threadMode: "per_task",
          mode: "async",
        },
        botCtx,
      );
      expect(badTaskRes.isError).toBe(true);
      expect(memoryStore.listThreads(opsBot.id)).toHaveLength(threadsBeforeInvalid);

      // 4. ensureTaskForDelegation failure on fresh preallocated Bot->Bot thread archives it (both archive() success and fallback)
      const ensureSpy = vi
        .spyOn(taskService, "ensureTaskForDelegation")
        .mockRejectedValueOnce(new Error("Bind boom with archive"));
      const beforeFail1 = new Set(memoryStore.listThreads(opsBot.id).map((t) => t.threadId));
      const failRes1 = await botDelegateTool.execute(
        { botId: opsBot.id, task: "Fail bind #1", mode: "async" },
        botCtx,
      );
      expect(failRes1.isError).toBe(true);
      const afterFail1 = memoryStore.listThreads(opsBot.id).map((t) => t.threadId);
      expect(afterFail1.filter((id) => !beforeFail1.has(id))).toHaveLength(0);
      const archivedAfterFail1 = memoryStore
        .listArchivedThreads(opsBot.id)
        .find((t) => !beforeFail1.has(t.threadId));
      expect(archivedAfterFail1?.archivedReason).toBe("paseo_archived");

      const origRef = harness.paseo.agents.ref.bind(harness.paseo.agents);
      const refSpy = vi.spyOn(harness.paseo.agents, "ref").mockImplementation((id) => {
        const ref = origRef(id);
        return { ...ref, archive: undefined } as unknown as ReturnType<typeof origRef>;
      });
      ensureSpy.mockRejectedValueOnce(new Error("Bind boom without archive"));
      const beforeFail2 = new Set(
        memoryStore.listThreads(opsBot.id, { includeArchived: true }).map((t) => t.threadId),
      );
      const failRes2 = await botDelegateTool.execute(
        { botId: opsBot.id, task: "Fail bind #2", mode: "async" },
        botCtx,
      );
      expect(failRes2.isError).toBe(true);
      const archivedAfterFail2 = memoryStore
        .listArchivedThreads(opsBot.id)
        .find((t) => !beforeFail2.has(t.threadId));
      expect(archivedAfterFail2?.archivedReason).toBe("auto_stale");
      refSpy.mockRestore();

      // 4b. new_thread failure in ensureTaskForDelegation archives newly created empty thread
      ensureSpy.mockRejectedValueOnce(new Error("Bind boom on new_thread"));
      const beforeNewFail = new Set(memoryStore.listThreads(opsBot.id).map((t) => t.threadId));
      const newFailRes = await botDelegateTool.execute(
        { botId: opsBot.id, task: "Fail bind new_thread", threadMode: "new_thread", mode: "async" },
        botCtx,
      );
      expect(newFailRes.isError).toBe(true);
      const afterNewFail = memoryStore.listThreads(opsBot.id).map((t) => t.threadId);
      expect(afterNewFail.filter((id) => !beforeNewFail.has(id))).toHaveLength(0);
      const archivedNewFail = memoryStore
        .listArchivedThreads(opsBot.id)
        .find((t) => !beforeNewFail.has(t.threadId));
      expect(archivedNewFail?.archivedReason).toBe("paseo_archived");

      // 4c. Existing taskId (preallocatedTaskId === null) failure must NOT archive the task thread; retry reuses it
      const existingOpsTask = memoryStore.createTask({
        title: "Existing ops task rollback guard",
        ownerBotId: opsBot.id,
        requesterKind: "bot",
        requesterId: `bot:${ctoBot.id}`,
      });
      const existingTaskThreadId = computeTaskDelegationThreadId(opsBot.id, existingOpsTask.taskId);
      ensureSpy.mockRejectedValueOnce(new Error("Transient bind error on existing task"));
      const existFailRes = await botDelegateTool.execute(
        {
          botId: opsBot.id,
          task: "First try fails binding",
          taskId: existingOpsTask.taskId,
          mode: "async",
        },
        botCtx,
      );
      expect(existFailRes.isError).toBe(true);
      expect(existFailRes.text).toContain("Transient bind error on existing task");
      expect(memoryStore.getThread(existingTaskThreadId)?.archivedAt).toBeNull();
      ensureSpy.mockRestore();

      const existRetryRes = await botDelegateTool.execute(
        {
          botId: opsBot.id,
          task: "Retry reuses existing task thread",
          taskId: existingOpsTask.taskId,
          mode: "async",
        },
        botCtx,
      );
      expect(existRetryRes.isError).not.toBe(true);
      expect((existRetryRes.structuredContent as { threadId?: string }).threadId).toBe(
        existingTaskThreadId,
      );

      // 5. Human agent default reuse_caller, explicit taskId -> per_task, explicit reuse_caller & new_thread
      const humanCaller: MockAgentState = {
        id: "ag_human_iso",
        cwd: path.join(tmpDir, "repo"),
        workspaceId: "ws_human_iso",
        title: "Same Worker Title",
        status: "idle",
        labels: {},
        pendingPermissions: [],
        capabilities: { tools: true },
        metadata: {
          [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER_META,
          [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: [opsBot.id, approverBot.id],
          [TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]: {
            [opsBot.id]: "collaborator",
            [approverBot.id]: "approver",
          },
        },
      };
      harness.registerAgent(humanCaller);
      const openHuman = await localCoordinator.handleAgentOpenBefore(
        {
          request: {
            agentId: humanCaller.id,
            cwd: humanCaller.cwd,
            workspaceId: humanCaller.workspaceId,
            title: humanCaller.title,
            metadata: humanCaller.metadata,
            tools: [],
            appendSystemPrompt: [],
            mcpServers: {},
            env: {},
          },
        } as never,
        { paseo: harness.paseo } as never,
      );
      const humanDelegate = openHuman!.tools!.find((t) => t.name === "team_bot_delegate")!;
      const humanCtx = makeToolContext(humanCaller, harness.paseo) as never;

      const hNew = await humanDelegate.execute(
        { botId: opsBot.id, task: "Fresh thread task", threadMode: "new_thread", mode: "async" },
        humanCtx,
      );
      const hNewSc = hNew.structuredContent as { threadId: string; threadMode: string };
      expect(hNewSc.threadMode).toBe("new_thread");

      const hReuse = await humanDelegate.execute(
        { botId: opsBot.id, task: "Default human caller thread", mode: "async" },
        humanCtx,
      );
      const hReuseSc = hReuse.structuredContent as { threadId: string; threadMode: string };
      expect(hReuseSc.threadMode).toBe("reuse_caller");
      expect(hReuseSc.threadId).toBe(computeDelegationThreadId(opsBot.id, humanCaller.id));
      expect(hReuseSc.threadId).not.toBe(hNewSc.threadId);

      // Concurrent human default delegation hits bot_busy on caller thread
      const hBusy = await humanDelegate.execute(
        { botId: opsBot.id, task: "Second concurrent on caller thread", mode: "async" },
        humanCtx,
      );
      expect(hBusy.isError).toBe(true);
      expect((hBusy.structuredContent as { errorCode?: string }).errorCode).toBe("bot_busy");

      // Explicit taskId on human agent (default auto) switches to per_task in parallel
      const humanTask = memoryStore.createTask({
        title: "Human task-scoped work",
        ownerBotId: opsBot.id,
        requesterKind: "member",
        requesterId: "jerry",
      });
      const hPerTask = await humanDelegate.execute(
        { botId: opsBot.id, task: "Work on task", taskId: humanTask.taskId, mode: "async" },
        humanCtx,
      );
      const hPerTaskSc = hPerTask.structuredContent as { threadId: string; threadMode: string };
      expect(hPerTaskSc.threadMode).toBe("per_task");
      expect(hPerTaskSc.threadId).toBe(computeTaskDelegationThreadId(opsBot.id, humanTask.taskId));

      // Explicit reuse_caller overrides taskId and never hijacks per_task/new_thread
      const hForceReuse = await humanDelegate.execute(
        {
          botId: opsBot.id,
          task: "Force caller thread",
          taskId: humanTask.taskId,
          threadMode: "reuse_caller",
          mode: "async",
        },
        humanCtx,
      );
      expect(hForceReuse.isError).toBe(true);
      expect((hForceReuse.structuredContent as { threadId?: string }).threadId).toBe(
        computeDelegationThreadId(opsBot.id, humanCaller.id),
      );

      // 6. Plan Gate: two callers with identical title & plan title never cross-talk
      const humanCaller2: MockAgentState = {
        ...humanCaller,
        id: "ag_human_iso_2",
        metadata: { ...humanCaller.metadata },
      };
      harness.registerAgent(humanCaller2);
      const gatePromise1 = localCoordinator.handleCallerPermissionBefore({
        agent: humanCaller,
        request: {
          id: "req_pg_1",
          kind: "plan",
          name: "ExitPlanMode",
          title: "Implementation Plan Approval",
        },
        paseo: harness.paseo,
        blockedByGuard: false,
      });
      const gatePromise2 = localCoordinator.handleCallerPermissionBefore({
        agent: humanCaller2,
        request: {
          id: "req_pg_2",
          kind: "plan",
          name: "ExitPlanMode",
          title: "Implementation Plan Approval",
        },
        paseo: harness.paseo,
        blockedByGuard: false,
      });
      await Promise.all([gatePromise1, gatePromise2]);
      const pg1 = memoryStore
        .listDelegationsForCaller(humanCaller.id)
        .find((d) => d.intent === "review_plan" && d.botId === approverBot.id)!;
      const pg2 = memoryStore
        .listDelegationsForCaller(humanCaller2.id)
        .find((d) => d.intent === "review_plan" && d.botId === approverBot.id)!;
      expect(pg1.botThreadId).toBe(computeDelegationThreadId(approverBot.id, humanCaller.id));
      expect(pg2.botThreadId).toBe(computeDelegationThreadId(approverBot.id, humanCaller2.id));
      expect(pg1.botThreadId).not.toBe(pg2.botThreadId);

      // 7. Without BotTaskService, Bot->Bot auto / explicit per_task still creates isolated thr_del_tsk_* threads
      const noTaskCoord = new BotDelegationCoordinator({
        botStore,
        memoryStore,
        botRuntime: runtime,
        getScheduler: () => scheduler,
        getHostId: () => "m4",
        getRosterMembers: () => ROSTER,
      });
      try {
        const openNoTask = await noTaskCoord.handleManagedBotOpenBefore(
          {
            request: {
              agentId: ctoAgent.id,
              workspaceId: null,
              cwd: ctoAgent.cwd,
              reason: "resume",
              purpose: "interactive",
              title: ctoAgent.title,
              background: false,
              labels: ctoAgent.labels,
              metadata: ctoAgent.metadata,
              tools: [],
              env: {},
              mcpServers: {},
              capabilities: { tools: true },
            },
          } as never,
          undefined,
          { paseo: harness.paseo } as never,
        );
        const noTaskDelegate = openNoTask!.tools!.find((t) => t.name === "team_bot_delegate")!;
        const nt1 = await noTaskDelegate.execute(
          { botId: opsBot.id, task: "No task svc 1", mode: "async" },
          botCtx,
        );
        const nt2 = await noTaskDelegate.execute(
          { botId: opsBot.id, task: "No task svc 2", threadMode: "per_task", mode: "async" },
          botCtx,
        );
        expect(nt1.isError).not.toBe(true);
        expect(nt2.isError).not.toBe(true);
        const nt1Sc = nt1.structuredContent as { threadId: string; threadMode: string };
        const nt2Sc = nt2.structuredContent as { threadId: string; threadMode: string };
        expect(nt1Sc.threadMode).toBe("per_task");
        expect(nt2Sc.threadMode).toBe("per_task");
        expect(nt1Sc.threadId.startsWith("thr_del_tsk_")).toBe(true);
        expect(nt2Sc.threadId.startsWith("thr_del_tsk_")).toBe(true);
        expect(nt1Sc.threadId).not.toBe(nt2Sc.threadId);
      } finally {
        noTaskCoord.dispose();
      }

      // 8. Concurrent different-actor/depth delegation to the same (botId, taskId) must NOT pollute pendingOpenContextByThreadId
      const coreLeaf = (
        await runtime.createBot(
          {
            id: "core-leaf-race",
            name: "Core Leaf",
            templateId: "ops",
            scope: "team",
            teamSlug: "core",
            actorMemberId: "jerry",
          },
          harness.paseo,
        )
      ).summary.bot;
      const designLeaf = (
        await runtime.createBot(
          {
            id: "design-leaf-race",
            name: "Design Leaf",
            templateId: "ops",
            scope: "team",
            teamSlug: "design",
            actorMemberId: "alice",
          },
          harness.paseo,
        )
      ).summary.bot;
      const midRace = (
        await runtime.createBot(
          {
            id: "mid-race",
            name: "Mid Race",
            templateId: "conductor",
            scope: "team",
            teamSlug: null,
            actorMemberId: "jerry",
            maintainerMemberIds: ["alice"],
            allowedDelegateBotIds: [coreLeaf.id, designLeaf.id],
          },
          harness.paseo,
        )
      ).summary.bot;
      const aliceCto = (
        await runtime.createBot(
          {
            id: "alice-cto-race",
            name: "Alice CTO",
            templateId: "conductor",
            scope: "personal",
            actorMemberId: "alice",
            allowedDelegateBotIds: [midRace.id],
          },
          harness.paseo,
        )
      ).summary.bot;

      const sharedTask = memoryStore.createTask({
        title: "Shared mid-race task",
        ownerBotId: midRace.id,
        requesterKind: "bot",
        requesterId: `bot:${aliceCto.id}`,
      });

      const aliceThread = memoryStore.listThreads(aliceCto.id)[0]!;
      const aliceAgent = harness.agents.get(aliceThread.agentId)!;
      const nowIso = new Date().toISOString();
      memoryStore.createDelegation({
        delegationId: "del_alice_parent_race",
        callerAgentId: "ag_alice_human_parent",
        callerWorkspaceId: "ws_alice",
        callerTitle: "Alice Session",
        callerBotId: null,
        depth: 1,
        delegationChain: [aliceCto.id],
        botId: aliceCto.id,
        botName: aliceCto.name,
        botThreadId: aliceThread.threadId,
        botAgentId: aliceAgent.id,
        actorMemberId: "alice",
        taskSummary: "Parent delegation at depth 1",
        intent: "task",
        mode: "async",
        status: "running",
        verdict: null,
        resultSummary: null,
        callbackDelivered: false,
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
      });

      const jerryRaceCaller: MockAgentState = {
        id: "ag_jerry_race_caller",
        cwd: path.join(tmpDir, "repo"),
        workspaceId: "ws_jerry_race",
        title: "Jerry Race Caller",
        status: "idle",
        labels: {},
        pendingPermissions: [],
        capabilities: { tools: true },
        metadata: {
          [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER_META,
          [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: [midRace.id],
          [TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]: { [midRace.id]: "collaborator" },
        },
      };
      harness.registerAgent(jerryRaceCaller);

      const openJerryRace = await localCoordinator.handleAgentOpenBefore(
        {
          request: {
            agentId: jerryRaceCaller.id,
            cwd: jerryRaceCaller.cwd,
            workspaceId: jerryRaceCaller.workspaceId,
            title: jerryRaceCaller.title,
            metadata: jerryRaceCaller.metadata,
            tools: [],
            appendSystemPrompt: [],
            mcpServers: {},
            env: {},
          },
        } as never,
        { paseo: harness.paseo } as never,
      );
      const jerryRaceDelegate = openJerryRace!.tools!.find((t) => t.name === "team_bot_delegate")!;

      const openAliceCto = await localCoordinator.handleManagedBotOpenBefore(
        {
          request: {
            agentId: aliceAgent.id,
            workspaceId: null,
            cwd: aliceAgent.cwd,
            reason: "resume",
            purpose: "interactive",
            title: aliceAgent.title,
            background: false,
            labels: aliceAgent.labels,
            metadata: aliceAgent.metadata,
            tools: [],
            env: {},
            mcpServers: {},
            capabilities: { tools: true },
          },
        } as never,
        undefined,
        { paseo: harness.paseo } as never,
      );
      const aliceCtoDelegate = openAliceCto!.tools!.find((t) => t.name === "team_bot_delegate")!;

      let resolveEnteredCreate!: () => void;
      const enteredCreate = new Promise<void>((resolve) => {
        resolveEnteredCreate = resolve;
      });
      let releaseCreateGate!: () => void;
      const createGate = new Promise<void>((resolve) => {
        releaseCreateGate = resolve;
      });
      let syncOpenResultAtCreate: { appendSystemPrompt?: string[] } | undefined;
      const origCreate = harness.paseo.agents.create.bind(harness.paseo.agents);
      const createSpy = vi
        .spyOn(harness.paseo.agents, "create")
        .mockImplementation(async (input) => {
          const meta = input.metadata as Record<string, unknown> | undefined;
          if (meta?.[TEAM_COLLAB_BOT_ID_META_KEY] === midRace.id) {
            resolveEnteredCreate();
            await createGate;
            const ref = await origCreate(input);
            syncOpenResultAtCreate = (await localCoordinator.handleManagedBotOpenBefore(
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
            )) as { appendSystemPrompt?: string[] } | undefined;
            return ref;
          }
          return origCreate(input);
        });

      try {
        const reqA = jerryRaceDelegate.execute(
          {
            botId: midRace.id,
            task: "Request A from jerry at depth 1",
            taskId: sharedTask.taskId,
            mode: "async",
          },
          makeToolContext(jerryRaceCaller, harness.paseo) as never,
        );
        await enteredCreate;

        const reqB = aliceCtoDelegate.execute(
          {
            botId: midRace.id,
            task: "Request B from aliceCto at depth 2",
            taskId: sharedTask.taskId,
            mode: "async",
          },
          makeToolContext(aliceAgent, harness.paseo) as never,
        );
        await new Promise((resolve) => setTimeout(resolve, 15));

        releaseCreateGate();
        const [resA, resB] = await Promise.all([reqA, reqB]);

        expect(syncOpenResultAtCreate).toBeDefined();
        const injectedPrompt = (syncOpenResultAtCreate?.appendSystemPrompt ?? []).join("\n");
        expect(injectedPrompt).toContain("currentDepth=1/2");
        expect(injectedPrompt).toContain(`chain=[${midRace.id}]`);
        expect(injectedPrompt).toContain(coreLeaf.id);
        expect(injectedPrompt).not.toContain(designLeaf.id);
        expect(injectedPrompt).not.toContain(aliceCto.id);

        expect(resA.isError).not.toBe(true);
        expect(resB.isError).toBe(true);
        expect((resB.structuredContent as { errorCode?: string }).errorCode).toBe("bot_busy");
      } finally {
        createSpy.mockRestore();
      }
    } finally {
      localCoordinator.dispose();
    }
  });

  it("exposes hidden bots and hidden field in team_bot_list and still delegates to hidden bots", async () => {
    const harness = createMockPaseoHarness();
    await runtime.createBot(
      {
        id: "bg-attached",
        name: "BG Attached",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        hidden: true,
      },
      harness.paseo,
    );
    await runtime.createBot(
      {
        id: "bg-unattached",
        name: "BG Unattached",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        hidden: true,
      },
      harness.paseo,
    );
    await runtime.createBot(
      {
        id: "caller-chief",
        name: "Caller Chief",
        templateId: "conductor",
        scope: "personal",
        actorMemberId: "jerry",
        isPrimaryPersonalBot: true,
        allowedDelegateBotIds: ["bg-attached"],
      },
      harness.paseo,
    );

    const humanCaller: MockAgentState = {
      id: "ag_human_hidden_list",
      workspaceId: "ws_1",
      cwd: "/tmp/ws_1",
      title: "Human Hidden List Caller",
      status: "running",
      labels: { owner: "jerry" },
      metadata: {
        "team-collab.owner": {
          id: "jerry",
          name: "Jerry",
          email: "jerry@acme.example",
          kind: "member",
          assignedAt: "2026-12-15T00:00:00.000Z",
        },
        [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["bg-attached"],
      },
      pendingPermissions: [],
    };
    harness.registerAgent(humanCaller);
    const openHuman = await coordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: humanCaller.id,
          workspaceId: humanCaller.workspaceId,
          cwd: humanCaller.cwd,
          reason: "create",
          purpose: "interactive",
          title: humanCaller.title,
          background: false,
          labels: humanCaller.labels,
          metadata: humanCaller.metadata,
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      { paseo: harness.paseo, signal: new AbortController().signal } as never,
    );
    const listTool = openHuman!.tools!.find((t) => t.name === "team_bot_list")!;
    const delegateTool = openHuman!.tools!.find((t) => t.name === "team_bot_delegate")!;
    const listRes = await listTool.execute(
      {},
      makeToolContext(humanCaller, harness.paseo) as never,
    );
    const struct = listRes.structuredContent as {
      bots: Array<{ id: string; hidden: boolean }>;
      availableUnattachedBots: Array<{ id: string; hidden: boolean }>;
    };
    expect(struct.bots.find((b) => b.id === "bg-attached")?.hidden).toBe(true);
    expect(struct.availableUnattachedBots.find((b) => b.id === "bg-unattached")?.hidden).toBe(true);
    expect(listRes.text).toContain("hidden=true");

    const delRes = await delegateTool.execute(
      { botId: "bg-attached", task: "Run background check", mode: "async" },
      makeToolContext(humanCaller, harness.paseo) as never,
    );
    expect(delRes.isError).not.toBe(true);
  });

  it("logs warning, releases callback claim for backoff retry, keeps callbackDelivered=false when exhausted, and prevents concurrent duplicate delivery", async () => {
    const harness = createMockPaseoHarness();
    const auditEvents: Array<{ action: string; detail?: string | null; summary: string }> = [];
    const retryCoordinator = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getScheduler: () => scheduler,
      usageLedger: {
        recordAuditEvent: (evt: { action: string; detail?: string | null; summary: string }) => {
          auditEvents.push(evt);
        },
      } as never,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    await runtime.createBot(
      {
        id: "retry-bot",
        name: "Retry Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
      },
      harness.paseo,
    );

    const callerId = "ag_retry_caller";
    harness.registerAgent({
      id: callerId,
      workspaceId: "ws_1",
      cwd: "/tmp/ws_1",
      title: "Retry Caller",
      status: "idle",
      labels: { owner: "jerry" },
      metadata: {},
      pendingPermissions: [],
    });

    const baseMs = Date.parse("2026-12-20T10:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(baseMs);

    const seedDel = (id: string) => {
      const iso = new Date(Date.now()).toISOString();
      memoryStore.createDelegation({
        delegationId: id,
        callerAgentId: callerId,
        callerWorkspaceId: "ws_1",
        callerTitle: "Retry Caller",
        botId: "retry-bot",
        botName: "Retry Bot",
        botThreadId: `thr_${id}`,
        botAgentId: `ag_${id}`,
        actorMemberId: "jerry",
        taskSummary: `Task ${id}`,
        intent: "task",
        mode: "async",
        status: "running",
        verdict: null,
        resultSummary: null,
        callbackDelivered: false,
        createdAt: iso,
        updatedAt: iso,
        completedAt: null,
      });
    };

    const origRef = harness.paseo.agents.ref.bind(harness.paseo.agents);
    let mode: "transient" | "permanent" | "succeed" | "slow_succeed" = "transient";
    let sendCallCount = 0;
    let releaseSlowSend: (() => void) | null = null;
    const triggerReleaseSlowSend = () => {
      releaseSlowSend?.();
    };
    vi.spyOn(harness.paseo.agents, "ref").mockImplementation((id) => {
      const handle = origRef(id);
      if (id !== callerId) return handle;
      return {
        ...handle,
        refresh: async () => {
          if (mode === "permanent") {
            return {
              agent: {
                id: callerId,
                archivedAt: "2026-12-25T10:00:00.000Z",
              },
            } as never;
          }
          return handle.refresh();
        },
        send: async (text: string, options?: unknown) => {
          sendCallCount += 1;
          if (mode === "transient") {
            throw new Error("Temporary network reset");
          }
          if (mode === "permanent") {
            throw new Error("Agent ag_retry_caller was archived");
          }
          if (mode === "slow_succeed") {
            await new Promise<void>((resolve) => {
              releaseSlowSend = resolve;
            });
          }
          harness.sentMessages.push({ agentId: id, text, options });
        },
      };
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // 1. Transient failure releases claim, logs warning + audit, then backs off 30s -> 60s -> succeeds
      seedDel("del_retry_ok");
      await retryCoordinator.handleBotTurnAfter({
        botAgentId: "ag_del_retry_ok",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Retryable output",
        paseo: harness.paseo,
      });
      const afterFirstFail = memoryStore.getDelegation("del_retry_ok")!;
      expect(afterFirstFail.callbackDelivered).toBe(false);
      expect(afterFirstFail.callbackAttempts).toBe(1);
      expect(afterFirstFail.callbackLastError).toBe("Temporary network reset");
      expect(
        warnSpy.mock.calls.some((args) => {
          const line = String(args[0] ?? "");
          return (
            line.includes("del_retry_ok") &&
            line.includes(callerId) &&
            line.includes("Temporary network reset")
          );
        }),
      ).toBe(true);
      expect(auditEvents.some((e) => e.action === "bot.delegation.callback_failed")).toBe(true);

      // Before 30s backoff: no retry
      vi.setSystemTime(baseMs + 29_000);
      expect(await retryCoordinator.retryPendingCallbacks(harness.paseo, Date.now())).toEqual({
        retried: 0,
        delivered: 0,
      });

      // At 30s: attempt 2 fails
      vi.setSystemTime(baseMs + 30_000);
      expect(await retryCoordinator.retryPendingCallbacks(harness.paseo, Date.now())).toEqual({
        retried: 1,
        delivered: 0,
      });
      expect(memoryStore.getDelegation("del_retry_ok")?.callbackAttempts).toBe(2);
      expect(memoryStore.getDelegation("del_retry_ok")?.callbackDelivered).toBe(false);

      // At +60s (90s total): concurrent calls deliver exactly once
      vi.setSystemTime(baseMs + 90_000);
      mode = "slow_succeed";
      const beforeConcurrent = sendCallCount;
      const p1 = retryCoordinator.retryPendingCallbacks(harness.paseo, Date.now());
      const p2 = retryCoordinator.retryPendingCallbacks(harness.paseo, Date.now());
      await Promise.resolve();
      await Promise.resolve();
      triggerReleaseSlowSend();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.delivered + r2.delivered).toBe(1);
      expect(sendCallCount - beforeConcurrent).toBe(1);
      const deliveredDel = memoryStore.getDelegation("del_retry_ok")!;
      expect(deliveredDel.callbackDelivered).toBe(true);
      expect(deliveredDel.callbackDeliveredAt).toBeTruthy();
      expect(deliveredDel.callbackAttempts).toBe(3);
      expect(deliveredDel.callbackLastError).toBeNull();
      expect(deliveredDel.callbackRetryability).toBeNull();
      expect(deliveredDel.callbackNextRetryAt).toBeNull();
      expect(harness.sentMessages.filter((m) => m.agentId === callerId)).toHaveLength(1);

      // 2. Permanent error keeps callbackDelivered=false, writes discrete callbackRetryability='permanent' (no [permanent] prefix), and is skipped on future retries
      mode = "permanent";
      seedDel("del_retry_perm");
      await retryCoordinator.handleBotTurnAfter({
        botAgentId: "ag_del_retry_perm",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Permanent fail output",
        paseo: harness.paseo,
      });
      const permDel = memoryStore.getDelegation("del_retry_perm")!;
      expect(permDel.callbackDelivered).toBe(false);
      expect(permDel.callbackDeliveredAt).toBeNull();
      expect(permDel.callbackAttempts).toBe(1);
      expect(permDel.callbackRetryability).toBe("permanent");
      expect(permDel.callbackNextRetryAt).toBeNull();
      expect(permDel.callbackLastError).toBe("Agent ag_retry_caller was archived");
      expect(permDel.callbackLastError).not.toContain("[permanent]");
      vi.setSystemTime(baseMs + 10 * 60_000);
      expect(await retryCoordinator.retryPendingCallbacks(harness.paseo, Date.now())).toEqual({
        retried: 0,
        delivered: 0,
      });

      // 2b. Legacy pre-v16 row with callbackRetryability=null and [permanent] prefix is still skipped by read-only fallback
      memoryStore.createDelegation({
        delegationId: "del_retry_legacy_perm",
        callerAgentId: callerId,
        callerWorkspaceId: "ws_1",
        callerTitle: "Caller",
        botId: "retry-bot",
        botName: "Retry Bot",
        botThreadId: "thr_legacy_perm",
        botAgentId: "ag_legacy_perm",
        actorMemberId: "jerry",
        taskSummary: "Legacy permanent",
        intent: "task",
        mode: "async",
        status: "completed",
        verdict: null,
        resultSummary: "Legacy output",
        callbackDelivered: false,
        callbackAttempts: 1,
        callbackLastError: "[permanent] Agent archived",
        callbackRetryability: null,
        createdAt: new Date(baseMs).toISOString(),
        updatedAt: new Date(baseMs).toISOString(),
        completedAt: new Date(baseMs).toISOString(),
      });
      expect(await retryCoordinator.retryPendingCallbacks(harness.paseo, Date.now())).toEqual({
        retried: 0,
        delivered: 0,
      });

      // 3. Exhausting 5 transient attempts leaves callbackDelivered=false and stops retrying
      mode = "transient";
      let exhaustNow = baseMs + 20 * 60_000;
      vi.setSystemTime(exhaustNow);
      seedDel("del_retry_exhaust");
      await retryCoordinator.handleBotTurnAfter({
        botAgentId: "ag_del_retry_exhaust",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Exhaust output",
        paseo: harness.paseo,
      });
      const backoffs = [30_000, 60_000, 180_000, 600_000];
      for (const delta of backoffs) {
        exhaustNow += delta;
        vi.setSystemTime(exhaustNow);
        await retryCoordinator.retryPendingCallbacks(harness.paseo, exhaustNow);
      }
      const exhausted = memoryStore.getDelegation("del_retry_exhaust")!;
      expect(exhausted.callbackDelivered).toBe(false);
      expect(exhausted.callbackAttempts).toBe(5);
      exhaustNow += 60 * 60_000;
      vi.setSystemTime(exhaustNow);
      expect(await retryCoordinator.retryPendingCallbacks(harness.paseo, exhaustNow)).toEqual({
        retried: 0,
        delivered: 0,
      });
    } finally {
      warnSpy.mockRestore();
      retryCoordinator.dispose();
    }
  });

  it("treats transport errors like connection closed as retryable without failing parent delegation, while anchored agent not found fails parent immediately", async () => {
    const harness = createMockPaseoHarness();
    const localCoord = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getScheduler: () => scheduler,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await runtime.createBot(
        {
          id: "err-parent-bot",
          name: "Err Parent",
          templateId: "conductor",
          scope: "team",
          actorMemberId: "jerry",
          allowedDelegateBotIds: ["err-child-bot"],
        },
        harness.paseo,
      );
      await runtime.createBot(
        {
          id: "err-child-bot",
          name: "Err Child",
          templateId: "ops",
          scope: "team",
          actorMemberId: "jerry",
        },
        harness.paseo,
      );
      const rootCallerId = "ag_err_root_caller";
      harness.registerAgent({
        id: rootCallerId,
        workspaceId: "ws_1",
        cwd: "/tmp/ws_1",
        title: "Root Caller",
        status: "idle",
        labels: { owner: "jerry" },
        metadata: {},
        pendingPermissions: [],
      });

      const seedPair = async (suffix: string) => {
        const parentThr = await runtime.ensureDelegationThread({
          bot: botStore.getBot("err-parent-bot")!,
          callerAgentId: rootCallerId,
          callerTitle: "Root Caller",
          taskSummary: `Parent ${suffix}`,
          actorMemberId: "jerry",
          threadMode: "new_thread",
          paseo: harness.paseo,
        });
        const childThr = await runtime.ensureDelegationThread({
          bot: botStore.getBot("err-child-bot")!,
          callerAgentId: parentThr.agentId,
          callerTitle: "Err Parent",
          taskSummary: `Child ${suffix}`,
          actorMemberId: "jerry",
          threadMode: "new_thread",
          paseo: harness.paseo,
        });
        const iso = "2026-12-20T18:00:00.000Z";
        memoryStore.createDelegation({
          delegationId: `del_parent_${suffix}`,
          callerAgentId: rootCallerId,
          callerWorkspaceId: "ws_1",
          callerTitle: "Root Caller",
          botId: "err-parent-bot",
          botName: "Err Parent",
          botThreadId: parentThr.threadId,
          botAgentId: parentThr.agentId,
          actorMemberId: "jerry",
          taskSummary: `Parent ${suffix}`,
          intent: "task",
          mode: "async",
          status: "running",
          verdict: null,
          resultSummary: null,
          callbackDelivered: false,
          createdAt: iso,
          updatedAt: iso,
          completedAt: null,
        });
        memoryStore.createDelegation({
          delegationId: `del_child_${suffix}`,
          callerAgentId: parentThr.agentId,
          callerWorkspaceId: "ws_1",
          callerTitle: "Err Parent",
          callerBotId: "err-parent-bot",
          depth: 2,
          delegationChain: ["err-parent-bot", "err-child-bot"],
          botId: "err-child-bot",
          botName: "Err Child",
          botThreadId: childThr.threadId,
          botAgentId: childThr.agentId,
          actorMemberId: "jerry",
          taskSummary: `Child ${suffix}`,
          intent: "task",
          mode: "async",
          status: "running",
          verdict: null,
          resultSummary: null,
          callbackDelivered: false,
          createdAt: iso,
          updatedAt: iso,
          completedAt: null,
        });
        return { parentThr, childThr };
      };

      const errByAgentId = new Map<string, Error>();
      const refreshProbeByAgentId = new Map<
        string,
        () => Promise<{ agent: { archivedAt: string | null } | null } | null>
      >();
      const origRef = harness.paseo.agents.ref.bind(harness.paseo.agents);
      vi.spyOn(harness.paseo.agents, "ref").mockImplementation((id) => {
        const agentId = typeof id === "string" ? id : id.id;
        const handle = origRef(id);
        return {
          ...handle,
          refresh: async () => {
            const probe = refreshProbeByAgentId.get(agentId);
            if (probe) {
              return probe() as never;
            }
            return handle.refresh();
          },
          send: async (text: string, options?: unknown) => {
            const err = errByAgentId.get(agentId);
            if (err) {
              throw err;
            }
            harness.sentMessages.push({ agentId, text, options });
          },
        };
      });

      // 1. Transport / tool / idle-close errors are retryable and must NOT kill parent delegation
      for (const [suffix, message] of [
        ["conn", "connection closed"],
        ["sock", "socket closed"],
        ["file", "file not found"],
        ["ag_closed", "Agent ag_x is closed"],
        ["not_live", "Agent is not live: ag_x"],
        ["msg_closed", "Agent message delivery is closed"],
      ] as const) {
        const { parentThr, childThr } = await seedPair(suffix);
        errByAgentId.set(parentThr.agentId, new Error(message));
        await localCoord.handleBotTurnAfter({
          botAgentId: childThr.agentId,
          outcomeKind: "completed",
          stopKind: "completed",
          asksUser: false,
          resultText: `Done ${suffix}`,
          paseo: harness.paseo,
        });
        const childRec = memoryStore.getDelegation(`del_child_${suffix}`)!;
        expect(childRec.callbackDelivered).toBe(false);
        expect(childRec.callbackDeliveredAt).toBeNull();
        expect(childRec.callbackAttempts).toBe(1);
        expect(childRec.callbackLastError).toBe(message);
        expect(childRec.callbackLastError).not.toContain("[permanent]");
        expect(childRec.callbackRetryability).toBe("retryable");
        expect(childRec.callbackNextRetryAt).toBeTruthy();
        expect(memoryStore.getDelegation(`del_parent_${suffix}`)?.status).toBe("running");
      }

      // 2. Real Paseo SDK permanent signals (refresh() -> null or archivedAt) fail deferred parent immediately
      for (const [suffix, message, probe] of [
        ["perm", "Agent not found", async () => null],
        [
          "perm_arch",
          "Agent ag_x was archived",
          async () => ({ agent: { archivedAt: "2026-12-20T18:00:00.000Z" } }),
        ],
      ] as const) {
        const { parentThr: permParentThr, childThr: permChildThr } = await seedPair(suffix);
        errByAgentId.set(permParentThr.agentId, new Error(message));
        refreshProbeByAgentId.set(permParentThr.agentId, probe);
        await localCoord.handleBotTurnAfter({
          botAgentId: permChildThr.agentId,
          outcomeKind: "completed",
          stopKind: "completed",
          asksUser: false,
          resultText: `Done ${suffix}`,
          paseo: harness.paseo,
        });
        const permChildRec = memoryStore.getDelegation(`del_child_${suffix}`)!;
        expect(permChildRec.callbackDelivered).toBe(false);
        expect(permChildRec.callbackDeliveredAt).toBeNull();
        expect(permChildRec.callbackRetryability).toBe("permanent");
        expect(permChildRec.callbackNextRetryAt).toBeNull();
        expect(permChildRec.callbackLastError).toBe(message);
        expect(permChildRec.callbackLastError).not.toContain("[permanent]");
        const permParentRec = memoryStore.getDelegation(`del_parent_${suffix}`)!;
        expect(permParentRec.status).toBe("failed");
        expect(permParentRec.callbackDelivered).toBe(true);
        expect(permParentRec.callbackDeliveredAt).toBeTruthy();
      }
    } finally {
      warnSpy.mockRestore();
      localCoord.dispose();
    }
  });

  it("defers delegation settlement across active bot_dispatches and fast-worker queued wakeups until final turn, and converges on wakeup failure", async () => {
    const harness = createMockPaseoHarness();
    const localCoord = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getScheduler: () => scheduler,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    runtime.setDispatchWakeupHooks({
      onQueued: (threadId, dispatchId, nowIso) => {
        localCoord.notifyDispatchWakeupQueued(threadId, dispatchId, nowIso);
      },
      onCleared: (threadId, dispatchId) => {
        localCoord.clearDispatchWakeupQueued(threadId, dispatchId);
      },
      onUnavailable: (dispatch, reason, paseo, nowIso) =>
        localCoord.handleDispatchWakeupUnavailable(dispatch, reason, paseo, nowIso),
    });
    try {
      await runtime.createBot(
        {
          id: "cto-dispatch-bot",
          name: "CTO Bot",
          templateId: "conductor",
          scope: "team",
          actorMemberId: "jerry",
        },
        harness.paseo,
      );
      const callerId = "ag_caller_dsp";
      harness.registerAgent({
        id: callerId,
        workspaceId: "ws_1",
        cwd: "/tmp/ws_1",
        title: "Caller",
        status: "idle",
        labels: { owner: "jerry" },
        metadata: {},
        pendingPermissions: [],
      });
      const workerId = "ag_worker_dsp_1";
      harness.registerAgent({
        id: workerId,
        workspaceId: "ws_1",
        cwd: "/tmp/ws_1",
        title: "Worker 1",
        status: "running",
        labels: {},
        metadata: {},
        pendingPermissions: [],
      });
      const thread = await runtime.ensureDelegationThread({
        bot: botStore.getBot("cto-dispatch-bot")!,
        callerAgentId: callerId,
        callerTitle: "Caller",
        taskSummary: "Ship feature",
        actorMemberId: "jerry",
        threadMode: "new_thread",
        paseo: harness.paseo,
      });
      const nowIso = "2026-12-20T12:00:00.000Z";
      memoryStore.createDelegation({
        delegationId: "del_dsp_1",
        callerAgentId: callerId,
        callerWorkspaceId: "ws_1",
        callerTitle: "Caller",
        botId: "cto-dispatch-bot",
        botName: "CTO Bot",
        botThreadId: thread.threadId,
        botAgentId: thread.agentId,
        actorMemberId: "jerry",
        taskSummary: "Ship feature",
        intent: "review_changes",
        mode: "async",
        status: "running",
        verdict: null,
        resultSummary: null,
        callbackDelivered: false,
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
      });

      // Active notifyOnComplete=true dispatch suspends turn 1 settlement
      const dsp = memoryStore.createBotDispatch({
        sourceBotId: "cto-dispatch-bot",
        sourceThreadId: thread.threadId,
        targetAgentId: workerId,
        workspaceId: "ws_1",
        action: "create",
        notifyOnComplete: true,
        promptPreview: "Implement patch",
      });
      await localCoord.handleBotTurnAfter({
        botAgentId: thread.agentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Dispatched worker 1",
        paseo: harness.paseo,
      });
      expect(memoryStore.getDelegation("del_dsp_1")?.status).toBe("running");
      expect(memoryStore.getDelegation("del_dsp_1")?.resultSummary).toBe("Dispatched worker 1");
      expect(harness.sentMessages.filter((m) => m.agentId === callerId)).toHaveLength(0);

      // Fast worker finishes BEFORE bot turn finishes -> queued wakeup keeps delegation running until turn 2 consumes it
      await runtime.handleDispatchedAgentTurnAfter({
        agentId: workerId,
        workspaceId: "ws_1",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultSummary: "Patch ready",
        paseo: harness.paseo,
      });
      expect(memoryStore.getBotDispatch(dsp.dispatchId)?.status).toBe("completed");
      await localCoord.handleBotTurnAfter({
        botAgentId: thread.agentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Still waiting to read wakeup",
        paseo: harness.paseo,
      });
      expect(memoryStore.getDelegation("del_dsp_1")?.status).toBe("running");
      expect(harness.sentMessages.filter((m) => m.agentId === callerId)).toHaveLength(0);

      // Turn 2 starts (consumes queued wakeup) and finishes with VERDICT: APPROVE -> delivers exactly once
      localCoord.handleBotTurnBefore(thread.threadId);
      await localCoord.handleBotTurnAfter({
        botAgentId: thread.agentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Re-review clean.\nVERDICT: APPROVE",
        paseo: harness.paseo,
      });
      const callbacks = harness.sentMessages.filter((m) => m.agentId === callerId);
      expect(callbacks).toHaveLength(1);
      expect(callbacks[0]?.text).toContain("Re-review clean.");
      expect(callbacks[0]?.text).toContain("VERDICT: APPROVE");
      expect(memoryStore.getDelegation("del_dsp_1")?.verdict).toBe("approve");

      // notifyOnComplete=false does NOT block settlement
      const thread2 = await runtime.ensureDelegationThread({
        bot: botStore.getBot("cto-dispatch-bot")!,
        callerAgentId: callerId,
        callerTitle: "Caller",
        taskSummary: "Fire and forget",
        actorMemberId: "jerry",
        threadMode: "new_thread",
        paseo: harness.paseo,
      });
      memoryStore.createDelegation({
        delegationId: "del_dsp_nonotify",
        callerAgentId: callerId,
        callerWorkspaceId: "ws_1",
        callerTitle: "Caller",
        botId: "cto-dispatch-bot",
        botName: "CTO Bot",
        botThreadId: thread2.threadId,
        botAgentId: thread2.agentId,
        actorMemberId: "jerry",
        taskSummary: "Fire and forget",
        intent: "task",
        mode: "async",
        status: "running",
        verdict: null,
        resultSummary: null,
        callbackDelivered: false,
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
      });
      memoryStore.createBotDispatch({
        sourceBotId: "cto-dispatch-bot",
        sourceThreadId: thread2.threadId,
        targetAgentId: "ag_worker_silent",
        workspaceId: "ws_1",
        action: "create",
        notifyOnComplete: false,
        promptPreview: "No callback",
      });
      await localCoord.handleBotTurnAfter({
        botAgentId: thread2.agentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Done immediately",
        paseo: harness.paseo,
      });
      expect(memoryStore.getDelegation("del_dsp_nonotify")?.status).toBe("completed");

      // Guardrail-blocked wakeup converges suspended delegation immediately to failed
      const thread3 = await runtime.ensureDelegationThread({
        bot: botStore.getBot("cto-dispatch-bot")!,
        callerAgentId: callerId,
        callerTitle: "Caller",
        taskSummary: "Blocked wakeup",
        actorMemberId: "jerry",
        threadMode: "new_thread",
        paseo: harness.paseo,
      });
      memoryStore.createDelegation({
        delegationId: "del_dsp_blocked",
        callerAgentId: callerId,
        callerWorkspaceId: "ws_1",
        callerTitle: "Caller",
        botId: "cto-dispatch-bot",
        botName: "CTO Bot",
        botThreadId: thread3.threadId,
        botAgentId: thread3.agentId,
        actorMemberId: "jerry",
        taskSummary: "Blocked wakeup",
        intent: "task",
        mode: "async",
        status: "running",
        verdict: null,
        resultSummary: "Dispatched worker 3",
        callbackDelivered: false,
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
      });
      memoryStore.createBotDispatch({
        sourceBotId: "cto-dispatch-bot",
        sourceThreadId: thread3.threadId,
        targetAgentId: "ag_worker_blocked",
        workspaceId: "ws_1",
        action: "create",
        notifyOnComplete: true,
        promptPreview: "Run check",
      });
      const botDef = botStore.getBot("cto-dispatch-bot")!;
      botStore.upsertBot({
        ...botDef,
        guardrails: { ...botDef.guardrails, pausedByGuardrail: true },
      });
      await runtime.handleDispatchedAgentTurnAfter({
        agentId: "ag_worker_blocked",
        workspaceId: "ws_1",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultSummary: "Worker finished",
        paseo: harness.paseo,
      });
      const blockedDel = memoryStore.getDelegation("del_dsp_blocked")!;
      expect(blockedDel.status).toBe("failed");
      expect(blockedDel.resultSummary).toContain("failed to wake bot thread");
      expect(blockedDel.callbackDelivered).toBe(true);
    } finally {
      runtime.setDispatchWakeupHooks(null);
      localCoord.dispose();
    }
  });

  it("enforces 45m idle-stall failure only with zero active objects, 2h completed TIMEOUT handoff with live worker, and two-branch restart sweep", async () => {
    const harness = createMockPaseoHarness();
    const daemonStartMs = Date.parse("2026-12-20T14:00:00.000Z");
    const localCoord = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getScheduler: () => scheduler,
      daemonStartedAtMs: daemonStartMs,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    runtime.setDispatchWakeupHooks({
      onQueued: (threadId, dispatchId, nowIso) => {
        localCoord.notifyDispatchWakeupQueued(threadId, dispatchId, nowIso);
      },
      onCleared: (threadId, dispatchId) => {
        localCoord.clearDispatchWakeupQueued(threadId, dispatchId);
      },
      onUnavailable: (dispatch, reason, paseo, nowIso) =>
        localCoord.handleDispatchWakeupUnavailable(dispatch, reason, paseo, nowIso),
    });
    try {
      await runtime.createBot(
        {
          id: "sweep-bot",
          name: "Sweep Bot",
          templateId: "conductor",
          scope: "team",
          actorMemberId: "jerry",
        },
        harness.paseo,
      );
      const callerId = "ag_sweep_caller";
      harness.registerAgent({
        id: callerId,
        workspaceId: "ws_1",
        cwd: "/tmp/ws_1",
        title: "Sweep Caller",
        status: "idle",
        labels: { owner: "jerry" },
        metadata: {},
        pendingPermissions: [],
      });
      const makeThreadAndDel = async (
        id: string,
        createdAt: string,
        updatedAt: string,
        taskId: string | null = null,
      ) => {
        const thr = await runtime.ensureDelegationThread({
          bot: botStore.getBot("sweep-bot")!,
          callerAgentId: callerId,
          callerTitle: "Sweep Caller",
          taskSummary: `Task ${id}`,
          actorMemberId: "jerry",
          threadMode: "new_thread",
          paseo: harness.paseo,
        });
        harness.agents.get(thr.agentId)!.status = "idle";
        memoryStore.createDelegation({
          delegationId: id,
          callerAgentId: callerId,
          callerWorkspaceId: "ws_1",
          callerTitle: "Sweep Caller",
          botId: "sweep-bot",
          botName: "Sweep Bot",
          botThreadId: thr.threadId,
          botAgentId: thr.agentId,
          actorMemberId: "jerry",
          taskSummary: `Task ${id}`,
          intent: "task",
          mode: "async",
          status: "running",
          verdict: null,
          resultSummary: null,
          callbackDelivered: false,
          taskId,
          createdAt,
          updatedAt,
          completedAt: null,
        });
        return thr;
      };

      // A. Long running worker past 45m MUST NOT be killed by idle-stall; only 2h cap settles it as completed TIMEOUT
      const thrLong = await makeThreadAndDel(
        "del_long_worker",
        "2026-12-20T14:05:00.000Z",
        "2026-12-20T14:05:00.000Z",
        "tsk_long_1",
      );
      harness.registerAgent({
        id: "ag_long_worker",
        workspaceId: "ws_1",
        cwd: "/tmp/ws_1",
        title: "Nightly Suite",
        status: "running",
        labels: {},
        metadata: {},
        pendingPermissions: [],
      });
      memoryStore.createBotDispatch({
        sourceBotId: "sweep-bot",
        sourceThreadId: thrLong.threadId,
        targetAgentId: "ag_long_worker",
        workspaceId: "ws_1",
        action: "create",
        notifyOnComplete: true,
        promptPreview: "Run full suite",
      });
      await localCoord.sweepActiveDelegations(
        harness.paseo,
        Date.parse("2026-12-20T15:00:00.000Z"),
      );
      expect(memoryStore.getDelegation("del_long_worker")?.status).toBe("running");

      await localCoord.sweepActiveDelegations(
        harness.paseo,
        Date.parse("2026-12-20T16:10:00.000Z"),
      );
      const longAfter2h = memoryStore.getDelegation("del_long_worker")!;
      expect(longAfter2h.status).toBe("completed");
      expect(longAfter2h.outcomeKind).toBe("timeout");
      expect(longAfter2h.resultSummary).not.toMatch(/^TIMEOUT:/);
      expect(longAfter2h.resultSummary).toContain("tsk_long_1");
      expect(longAfter2h.resultSummary).toContain("[Bot Task Update]");

      // B. Truly idle delegation with zero active objects past 45m -> settled as failed
      await makeThreadAndDel(
        "del_stalled_idle",
        "2026-12-20T14:10:00.000Z",
        "2026-12-20T14:10:00.000Z",
      );
      // Worker waiting on permission (status="idle" + pendingPermissions) MUST stay alive past 45m
      const thrPermWait = await makeThreadAndDel(
        "del_perm_worker",
        "2026-12-20T14:10:00.000Z",
        "2026-12-20T14:10:00.000Z",
      );
      harness.registerAgent({
        id: "ag_perm_worker",
        workspaceId: "ws_1",
        cwd: "/tmp/ws_1",
        title: "Approval Worker",
        status: "idle",
        labels: {},
        metadata: {},
        pendingPermissions: [{ id: "perm_1" }],
      });
      memoryStore.createBotDispatch({
        sourceBotId: "sweep-bot",
        sourceThreadId: thrPermWait.threadId,
        targetAgentId: "ag_perm_worker",
        workspaceId: "ws_1",
        action: "create",
        notifyOnComplete: true,
        promptPreview: "Wait for approval",
      });
      await localCoord.sweepActiveDelegations(
        harness.paseo,
        Date.parse("2026-12-20T15:00:00.000Z"),
      );
      expect(memoryStore.getDelegation("del_stalled_idle")?.status).toBe("failed");
      expect(memoryStore.getDelegation("del_perm_worker")?.status).toBe("running");

      // C. Two-branch restart sweep: (1) missing/closed worker, (2) pre-restart idle worker
      const thrClosed = await makeThreadAndDel(
        "del_restart_closed",
        "2026-12-20T13:30:00.000Z",
        "2026-12-20T14:01:00.000Z",
      );
      const dspClosed = memoryStore.createBotDispatch({
        sourceBotId: "sweep-bot",
        sourceThreadId: thrClosed.threadId,
        targetAgentId: "ag_missing_worker",
        workspaceId: "ws_1",
        action: "create",
        notifyOnComplete: true,
        promptPreview: "Vanished worker",
      });
      const thrIdlePre = await makeThreadAndDel(
        "del_restart_idle",
        "2026-12-20T13:00:00.000Z",
        "2026-12-20T14:01:00.000Z",
      );
      harness.registerAgent({
        id: "ag_idle_pre",
        workspaceId: "ws_1",
        cwd: "/tmp/ws_1",
        title: "Pre-restart Worker",
        status: "idle",
        lastActivityAt: "2026-12-20T13:45:00.000Z",
        labels: {},
        metadata: {},
        pendingPermissions: [],
      });
      const dspPreIdle = memoryStore.createBotDispatch({
        sourceBotId: "sweep-bot",
        sourceThreadId: thrIdlePre.threadId,
        targetAgentId: "ag_idle_pre",
        workspaceId: "ws_1",
        action: "create",
        notifyOnComplete: true,
        promptPreview: "Finished before restart",
        createdAt: "2026-12-20T13:10:00.000Z",
      });

      await localCoord.sweepActiveDelegations(
        harness.paseo,
        Date.parse("2026-12-20T14:05:00.000Z"),
      );
      expect(memoryStore.getBotDispatch(dspClosed.dispatchId)?.status).toBe("closed");
      expect(memoryStore.getBotDispatch(dspPreIdle.dispatchId)?.status).toBe("completed");
      expect(
        harness.sentMessages.some(
          (m) => m.agentId === thrClosed.agentId && m.text.includes("[Dispatched Agent Closed]"),
        ),
      ).toBe(true);
      expect(
        harness.sentMessages.some(
          (m) => m.agentId === thrIdlePre.agentId && m.text.includes("prior to daemon restart"),
        ),
      ).toBe(true);
    } finally {
      runtime.setDispatchWakeupHooks(null);
      localCoord.dispose();
    }
  });

  it("notifies caller once per post-settlement task milestone (waiting/blocked/done) with single-column dedup, active-delegation suppression, and loop guards", async () => {
    const harness = createMockPaseoHarness();
    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    const localCoord = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      botTaskService: taskService,
      getScheduler: () => scheduler,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    taskService.setDelegationTaskTransitionHook(async (params) => {
      await localCoord.handleDelegatedTaskStatusChanged({
        ...params,
        paseo: params.paseo as PluginHookContext["paseo"] | null | undefined,
      });
    });
    try {
      await runtime.createBot(
        {
          id: "milestone-bot",
          name: "Milestone Bot",
          templateId: "conductor",
          scope: "team",
          actorMemberId: "jerry",
        },
        harness.paseo,
      );
      const bot = botStore.getBot("milestone-bot")!;
      const callerId = "ag_milestone_caller";
      harness.registerAgent({
        id: callerId,
        workspaceId: "ws_1",
        cwd: "/tmp/ws_1",
        title: "Milestone Caller",
        status: "idle",
        labels: { owner: "jerry" },
        metadata: {},
        pendingPermissions: [],
      });
      const thr = await runtime.ensureDelegationThread({
        bot,
        callerAgentId: callerId,
        callerTitle: "Milestone Caller",
        taskSummary: "PR flow",
        actorMemberId: "jerry",
        threadMode: "new_thread",
        paseo: harness.paseo,
      });
      const task = memoryStore.createTask({
        title: "Ship PR #48",
        status: "in_progress",
        ownerBotId: bot.id,
        requesterKind: "member",
        requesterId: "jerry",
        sourceThreadId: thr.threadId,
        autoCreated: false,
      });
      const nowIso = "2026-12-20T16:00:00.000Z";
      memoryStore.createDelegation({
        delegationId: "del_ms_1",
        callerAgentId: callerId,
        callerWorkspaceId: "ws_1",
        callerTitle: "Milestone Caller",
        botId: bot.id,
        botName: bot.name,
        botThreadId: thr.threadId,
        botAgentId: thr.agentId,
        actorMemberId: "jerry",
        taskSummary: "PR flow",
        intent: "task",
        mode: "async",
        status: "running",
        verdict: null,
        resultSummary: null,
        callbackDelivered: false,
        taskId: task.taskId,
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
      });

      // 1. Active delegation suppresses [Bot Task Update]
      await taskService.updateTaskForBotTool({
        callerBot: bot,
        taskId: task.taskId,
        status: "waiting",
        paseo: harness.paseo,
      });
      expect(
        harness.sentMessages.filter(
          (m) => m.agentId === callerId && m.text.includes("[Bot Task Update"),
        ),
      ).toHaveLength(0);

      // 2. Settlement stamps current milestone ('waiting') so immediate repeat doesn't spam
      await localCoord.handleBotTurnAfter({
        botAgentId: thr.agentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Waiting for CI",
        paseo: harness.paseo,
      });
      expect(memoryStore.getDelegation("del_ms_1")?.lastNotifiedTaskStatus).toBe("waiting");
      await taskService.updateTaskForBotTool({
        callerBot: bot,
        taskId: task.taskId,
        status: "waiting",
        paseo: harness.paseo,
      });
      expect(
        harness.sentMessages.filter(
          (m) => m.agentId === callerId && m.text.includes("[Bot Task Update"),
        ),
      ).toHaveLength(0);

      // 3. waiting -> blocked -> waiting -> done are real transitions and each notifies once
      await taskService.updateTaskForBotTool({
        callerBot: bot,
        taskId: task.taskId,
        status: "blocked",
        blockedReason: "CI flaky",
        paseo: harness.paseo,
      });
      await taskService.updateTaskForBotTool({
        callerBot: bot,
        taskId: task.taskId,
        status: "waiting",
        paseo: harness.paseo,
      });
      await taskService.updateTaskForMember({
        actorMemberId: "jerry",
        taskId: task.taskId,
        status: "done",
        paseo: harness.paseo,
      });
      const updates = harness.sentMessages.filter(
        (m) => m.agentId === callerId && m.text.includes("[Bot Task Update"),
      );
      expect(updates).toHaveLength(3);
      expect(updates[0]?.text).toContain("waiting -> blocked");
      expect(updates[0]?.text).toContain("CI flaky");
      expect(updates[1]?.text).toContain("blocked -> waiting");
      expect(updates[2]?.text).toContain("waiting -> done");

      // 4. New active follow-up delegation suppresses notifications from old settled delegation
      memoryStore.createDelegation({
        delegationId: "del_ms_followup",
        callerAgentId: callerId,
        callerWorkspaceId: "ws_1",
        callerTitle: "Milestone Caller",
        botId: bot.id,
        botName: bot.name,
        botThreadId: thr.threadId,
        botAgentId: thr.agentId,
        actorMemberId: "jerry",
        taskSummary: "Re-open follow-up",
        intent: "task",
        mode: "async",
        status: "running",
        verdict: null,
        resultSummary: null,
        callbackDelivered: false,
        taskId: task.taskId,
        createdAt: "2026-12-20T16:10:00.000Z",
        updatedAt: "2026-12-20T16:10:00.000Z",
        completedAt: null,
      });
      await taskService.updateTaskForMember({
        actorMemberId: "jerry",
        taskId: task.taskId,
        status: "blocked",
        paseo: harness.paseo,
      });
      expect(
        harness.sentMessages.filter(
          (m) => m.agentId === callerId && m.text.includes("[Bot Task Update"),
        ),
      ).toHaveLength(3);
    } finally {
      taskService.setDelegationTaskTransitionHook(null);
      localCoord.dispose();
    }
  });

  it("keeps delegations alive when caller or bot thread is closed by idle GC and delivers callback to closed caller", async () => {
    const harness = createMockPaseoHarness();
    const localCoord = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getScheduler: () => scheduler,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    try {
      await runtime.createBot(
        {
          id: "gc-bot",
          name: "GC Bot",
          templateId: "ops",
          scope: "team",
          actorMemberId: "jerry",
        },
        harness.paseo,
      );
      const bot = botStore.getBot("gc-bot")!;
      const callerId = "ag_gc_caller";
      harness.registerAgent({
        id: callerId,
        workspaceId: "ws_1",
        cwd: "/tmp/ws_1",
        title: "GC Caller",
        status: "idle",
        labels: { owner: "jerry" },
        metadata: {},
        pendingPermissions: [],
      });

      // 4a. Idle close only releases runtime state; delegation stays running and callback delivers to closed caller
      const thrDelivery = await runtime.ensureDelegationThread({
        bot,
        callerAgentId: callerId,
        callerTitle: "GC Caller",
        taskSummary: "Survive idle GC",
        actorMemberId: "jerry",
        threadMode: "new_thread",
        paseo: harness.paseo,
      });
      const createdIso = "2026-12-20T10:00:00.000Z";
      memoryStore.createDelegation({
        delegationId: "del_gc_caller_close",
        callerAgentId: callerId,
        callerWorkspaceId: "ws_1",
        callerTitle: "GC Caller",
        botId: bot.id,
        botName: bot.name,
        botThreadId: thrDelivery.threadId,
        botAgentId: thrDelivery.agentId,
        actorMemberId: "jerry",
        taskSummary: "Survive idle GC",
        intent: "task",
        mode: "async",
        status: "running",
        verdict: null,
        resultSummary: null,
        callbackDelivered: false,
        createdAt: createdIso,
        updatedAt: createdIso,
        completedAt: null,
      });
      localCoord.releaseAgentRuntimeState(callerId);
      const afterClose = memoryStore.getDelegation("del_gc_caller_close")!;
      expect(afterClose.status).toBe("running");
      expect(afterClose.callbackDelivered).toBe(false);
      expect(harness.sentMessages.filter((m) => m.agentId === callerId)).toHaveLength(0);

      // Simulate caller agent runtime closed in Paseo before bot finishes
      harness.agents.get(callerId)!.status = "closed";
      expect(harness.paseo.agents.ref(callerId).current()?.status).toBe("closed");

      await localCoord.handleBotTurnAfter({
        botAgentId: thrDelivery.agentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Final answer",
        paseo: harness.paseo,
      });
      const afterTurn = memoryStore.getDelegation("del_gc_caller_close")!;
      expect(afterTurn.status).toBe("completed");
      expect(afterTurn.callbackDelivered).toBe(true);
      expect(afterTurn.callbackAttempts).toBe(1);
      expect(afterTurn.callbackLastError).toBeNull();
      const deliveredMsgs = harness.sentMessages.filter((m) => m.agentId === callerId);
      expect(deliveredMsgs).toHaveLength(1);
      expect(deliveredMsgs[0]?.text).toContain("Final answer");

      // 4c. Sweep with closed bot thread:
      // (i) live running worker -> untouched past 45m
      const thrClosedWithWorker = await runtime.ensureDelegationThread({
        bot,
        callerAgentId: callerId,
        callerTitle: "GC Caller",
        taskSummary: "Closed bot with live worker",
        actorMemberId: "jerry",
        threadMode: "new_thread",
        paseo: harness.paseo,
      });
      harness.agents.get(thrClosedWithWorker.agentId)!.status = "closed";
      harness.registerAgent({
        id: "ag_gc_live_worker",
        workspaceId: "ws_1",
        cwd: "/tmp/ws_1",
        title: "Live Worker",
        status: "running",
        labels: {},
        metadata: {},
        pendingPermissions: [],
      });
      memoryStore.createDelegation({
        delegationId: "del_gc_closed_worker",
        callerAgentId: callerId,
        callerWorkspaceId: "ws_1",
        callerTitle: "GC Caller",
        botId: bot.id,
        botName: bot.name,
        botThreadId: thrClosedWithWorker.threadId,
        botAgentId: thrClosedWithWorker.agentId,
        actorMemberId: "jerry",
        taskSummary: "Closed bot with live worker",
        intent: "task",
        mode: "async",
        status: "running",
        verdict: null,
        resultSummary: null,
        callbackDelivered: false,
        createdAt: createdIso,
        updatedAt: createdIso,
        completedAt: null,
      });
      memoryStore.createBotDispatch({
        sourceBotId: bot.id,
        sourceThreadId: thrClosedWithWorker.threadId,
        targetAgentId: "ag_gc_live_worker",
        workspaceId: "ws_1",
        action: "create",
        notifyOnComplete: true,
        promptPreview: "Long task",
      });
      const sweepAt50m = await localCoord.sweepActiveDelegations(
        harness.paseo,
        Date.parse("2026-12-20T10:50:00.000Z"),
      );
      expect(sweepAt50m.settled).toBe(0);
      expect(memoryStore.getDelegation("del_gc_closed_worker")?.status).toBe("running");

      // (ii) zero active objects + <45m -> untouched; (iii) >=45m -> failed and notifies caller
      const thrClosedIdle = await runtime.ensureDelegationThread({
        bot,
        callerAgentId: callerId,
        callerTitle: "GC Caller",
        taskSummary: "Closed bot zero active",
        actorMemberId: "jerry",
        threadMode: "new_thread",
        paseo: harness.paseo,
      });
      harness.agents.get(thrClosedIdle.agentId)!.status = "closed";
      memoryStore.createDelegation({
        delegationId: "del_gc_closed_idle",
        callerAgentId: callerId,
        callerWorkspaceId: "ws_1",
        callerTitle: "GC Caller",
        botId: bot.id,
        botName: bot.name,
        botThreadId: thrClosedIdle.threadId,
        botAgentId: thrClosedIdle.agentId,
        actorMemberId: "jerry",
        taskSummary: "Closed bot zero active",
        intent: "task",
        mode: "async",
        status: "running",
        verdict: null,
        resultSummary: null,
        callbackDelivered: false,
        createdAt: createdIso,
        updatedAt: createdIso,
        completedAt: null,
      });

      const sweepAt44m = await localCoord.sweepActiveDelegations(
        harness.paseo,
        Date.parse("2026-12-20T10:44:00.000Z"),
      );
      expect(sweepAt44m.settled).toBe(0);
      expect(memoryStore.getDelegation("del_gc_closed_idle")?.status).toBe("running");

      const sweepAt46m = await localCoord.sweepActiveDelegations(
        harness.paseo,
        Date.parse("2026-12-20T10:46:00.000Z"),
      );
      expect(sweepAt46m.settled).toBe(1);
      const stalledClosed = memoryStore.getDelegation("del_gc_closed_idle")!;
      expect(stalledClosed.status).toBe("failed");
      expect(stalledClosed.callbackDelivered).toBe(true);
      const failedMsgs = harness.sentMessages.filter(
        (m) => m.agentId === callerId && m.text.includes("Status: failed"),
      );
      expect(failedMsgs).toHaveLength(1);
    } finally {
      localCoord.dispose();
    }
  });

  it("passes includeBackground: true during sweepActiveDelegations and double-checks missing agents via ref().refresh()", async () => {
    const harness = createMockPaseoHarness();
    const listCalls: Array<Record<string, unknown> | undefined> = [];
    const omittedFromList = new Set<string>();
    const transientRefreshErrors = new Set<string>();

    const wrappedPaseo = {
      ...harness.paseo,
      agents: {
        ...harness.paseo.agents,
        list: async (opts?: { includeBackground?: boolean; page?: unknown }) => {
          listCalls.push(opts as Record<string, unknown> | undefined);
          const res = (await harness.paseo.agents.list(opts as never)) as unknown as {
            entries: Array<{ agent: { id: string } }>;
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
          };
          return {
            ...res,
            entries: res.entries.filter((entry) => !omittedFromList.has(entry.agent.id)),
          };
        },
        ref: (agentId: string) => {
          const baseRef = harness.paseo.agents.ref(agentId);
          return {
            ...baseRef,
            refresh: async () => {
              if (transientRefreshErrors.has(agentId)) {
                throw new Error("ETIMEDOUT: transient Paseo RPC failure");
              }
              return baseRef.refresh();
            },
          };
        },
      },
    } as unknown as PluginHookContext["paseo"];

    const localCoord = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getScheduler: () => scheduler,
      daemonStartedAtMs: Date.parse("2026-12-20T10:00:00.000Z"),
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    try {
      await runtime.createBot(
        {
          id: "bg-sweep-bot",
          name: "BG Sweep Bot",
          templateId: "conductor",
          scope: "team",
          actorMemberId: "jerry",
        },
        wrappedPaseo,
      );
      const bot = botStore.getBot("bg-sweep-bot")!;
      const callerId = "ag_bg_caller";
      harness.registerAgent({
        id: callerId,
        workspaceId: "ws_app",
        cwd: "/repos/paseo-app",
        title: "BG Caller",
        status: "idle",
        labels: { owner: "jerry" },
        metadata: {},
        pendingPermissions: [],
      });

      const createRunningDel = async (delId: string, createdAt: string) => {
        const thr = await runtime.ensureDelegationThread({
          bot,
          callerAgentId: callerId,
          callerTitle: "BG Caller",
          taskSummary: `Task ${delId}`,
          actorMemberId: "jerry",
          threadMode: "new_thread",
          paseo: wrappedPaseo,
        });
        expect(harness.agents.get(thr.agentId)?.background).toBe(true);
        harness.agents.get(thr.agentId)!.status = "running";
        memoryStore.createDelegation({
          delegationId: delId,
          callerAgentId: callerId,
          callerWorkspaceId: "ws_app",
          callerTitle: "BG Caller",
          botId: bot.id,
          botName: bot.name,
          botThreadId: thr.threadId,
          botAgentId: thr.agentId,
          actorMemberId: "jerry",
          taskSummary: `Task ${delId}`,
          intent: "task",
          mode: "async",
          status: "running",
          verdict: null,
          resultSummary: null,
          callbackDelivered: false,
          createdAt,
          updatedAt: createdAt,
          completedAt: null,
        });
        return thr;
      };

      // Verify mock Paseo agents.list genuinely filters background: true unless includeBackground: true
      const thrBgAlive = await createRunningDel("del_bg_alive", "2026-12-20T10:11:46.000Z");
      const defaultListed = (await harness.paseo.agents.list()) as {
        entries: Array<{ agent: { id: string } }>;
      };
      expect(defaultListed.entries.some((e) => e.agent.id === thrBgAlive.agentId)).toBe(false);

      // Background worker dispatch linked to thrBgAlive
      harness.registerAgent({
        id: "ag_bg_worker",
        workspaceId: "ws_app",
        cwd: "/repos/paseo-app",
        title: "BG Worker",
        status: "running",
        background: true,
        labels: {},
        metadata: {},
        pendingPermissions: [],
      });
      const dspBg = memoryStore.createBotDispatch({
        sourceBotId: bot.id,
        sourceThreadId: thrBgAlive.threadId,
        targetAgentId: "ag_bg_worker",
        workspaceId: "ws_app",
        action: "create",
        notifyOnComplete: true,
        promptPreview: "Background worker task",
      });

      // 1. Background bot thread + background worker stay running across sweep (includeBackground: true)
      // 2. Omitted from liveMap (pagination truncation) but ref().refresh() confirms alive -> stays running
      const thrTruncated = await createRunningDel("del_list_truncated", "2026-12-20T10:11:46.000Z");
      omittedFromList.add(thrTruncated.agentId);
      harness.registerAgent({
        id: "ag_bg_worker_truncated",
        workspaceId: "ws_app",
        cwd: "/repos/paseo-app",
        title: "BG Worker Truncated",
        status: "running",
        background: true,
        labels: {},
        metadata: {},
        pendingPermissions: [],
      });
      omittedFromList.add("ag_bg_worker_truncated");
      const dspTruncated = memoryStore.createBotDispatch({
        sourceBotId: bot.id,
        sourceThreadId: thrTruncated.threadId,
        targetAgentId: "ag_bg_worker_truncated",
        workspaceId: "ws_app",
        action: "create",
        notifyOnComplete: true,
        promptPreview: "Truncated worker task",
      });

      // 3. Omitted from liveMap + ref().refresh() throws transient error -> conservatively skipped
      const thrTransient = await createRunningDel(
        "del_refresh_transient",
        "2026-12-20T10:11:46.000Z",
      );
      omittedFromList.add(thrTransient.agentId);
      transientRefreshErrors.add(thrTransient.agentId);
      harness.registerAgent({
        id: "ag_bg_worker_transient",
        workspaceId: "ws_app",
        cwd: "/repos/paseo-app",
        title: "BG Worker Transient",
        status: "running",
        background: true,
        labels: {},
        metadata: {},
        pendingPermissions: [],
      });
      omittedFromList.add("ag_bg_worker_transient");
      transientRefreshErrors.add("ag_bg_worker_transient");
      const dspTransient = memoryStore.createBotDispatch({
        sourceBotId: bot.id,
        sourceThreadId: thrBgAlive.threadId,
        targetAgentId: "ag_bg_worker_transient",
        workspaceId: "ws_app",
        action: "create",
        notifyOnComplete: true,
        promptPreview: "Transient worker task",
      });

      const firstSweep = await localCoord.sweepActiveDelegations(
        wrappedPaseo,
        Date.parse("2026-12-20T10:12:00.000Z"),
      );
      expect(listCalls.at(-1)).toEqual(expect.objectContaining({ includeBackground: true }));
      expect(firstSweep.settled).toBe(0);
      expect(firstSweep.recoveredDispatches).toBe(0);
      expect(memoryStore.getDelegation("del_bg_alive")?.status).toBe("running");
      expect(memoryStore.getBotDispatch(dspBg.dispatchId)?.status).toBe("running");
      expect(memoryStore.getBotDispatch(dspTruncated.dispatchId)?.status).toBe("running");
      expect(memoryStore.getBotDispatch(dspTransient.dispatchId)?.status).toBe("running");
      expect(memoryStore.getDelegation("del_list_truncated")?.status).toBe("running");
      expect(memoryStore.getDelegation("del_refresh_transient")?.status).toBe("running");

      // 4a. Truly archived (with archivedAt populated in liveMap) -> settled as failed
      const thrArchivedInList = await createRunningDel(
        "del_archived_in_list",
        "2026-12-20T10:11:46.000Z",
      );
      harness.agents.get(thrArchivedInList.agentId)!.archivedAt = "2026-12-20T10:12:10.000Z";
      harness.agents.get(thrArchivedInList.agentId)!.status = "closed";

      // 4b. Missing from liveMap AND ref().refresh() confirms archivedAt -> settled as failed
      const thrArchivedRefresh = await createRunningDel(
        "del_archived_refresh",
        "2026-12-20T10:11:46.000Z",
      );
      omittedFromList.add(thrArchivedRefresh.agentId);
      harness.agents.get(thrArchivedRefresh.agentId)!.archivedAt = "2026-12-20T10:12:10.000Z";
      harness.agents.get(thrArchivedRefresh.agentId)!.status = "closed";

      const secondSweep = await localCoord.sweepActiveDelegations(
        wrappedPaseo,
        Date.parse("2026-12-20T10:12:15.000Z"),
      );
      expect(secondSweep.settled).toBe(2);
      expect(memoryStore.getDelegation("del_archived_in_list")?.status).toBe("failed");
      expect(memoryStore.getDelegation("del_archived_in_list")?.resultSummary).toContain(
        "archived or missing during sweep",
      );
      expect(memoryStore.getDelegation("del_archived_refresh")?.status).toBe("failed");
      expect(memoryStore.getDelegation("del_archived_refresh")?.resultSummary).toContain(
        "archived or missing during sweep",
      );
      expect(memoryStore.getDelegation("del_bg_alive")?.status).toBe("running");
      expect(memoryStore.getDelegation("del_list_truncated")?.status).toBe("running");
      expect(memoryStore.getDelegation("del_refresh_transient")?.status).toBe("running");
    } finally {
      localCoord.dispose();
    }
  });

  it("preserves active Plan Gate on releaseAgentRuntimeState and cancels it on handleAgentArchived", async () => {
    const harness = createMockPaseoHarness();
    const permissionCalls: Array<{
      agentId: string;
      requestId: string;
      response: { behavior: string; message?: string };
    }> = [];
    const wrappedPaseo = {
      ...harness.paseo,
      agents: {
        ...harness.paseo.agents,
        ref: (agentId: string) => ({
          ...harness.paseo.agents.ref(agentId),
          respondToPermission: async (opts: {
            requestId: string;
            response: { behavior: string; message?: string };
          }) => {
            permissionCalls.push({
              agentId,
              requestId: opts.requestId,
              response: opts.response,
            });
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const gateCoordinator = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getScheduler: () => scheduler,
      planGateTimeoutMs: 5_000,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    try {
      await runtime.createBot(
        {
          id: "pg-gc-approver",
          name: "PG GC Approver",
          templateId: "conductor",
          scope: "team",
          actorMemberId: "jerry",
          planGateEnabled: true,
          defaultAttachmentRole: "approver",
        },
        wrappedPaseo,
      );
      const callerApprover: MockAgentState = {
        id: "ag_pg_gc_caller",
        workspaceId: "ws_app",
        cwd: "/repos/paseo-app",
        title: "PG GC Caller",
        status: "running",
        labels: { owner: "jerry" },
        metadata: {
          [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["pg-gc-approver"],
          [TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]: { "pg-gc-approver": "approver" },
        },
        pendingPermissions: [],
      };
      harness.registerAgent(callerApprover);

      const waitForNewDelegation = async (agentId: string, prevCount: number) => {
        for (let i = 0; i < 40; i += 1) {
          const list = memoryStore.listDelegationsForCaller(agentId, 50);
          if (list.length > prevCount) {
            return list[0]!;
          }
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
        throw new Error(`Timed out waiting for plan gate delegation on ${agentId}`);
      };

      const activeGates = (
        gateCoordinator as unknown as {
          activePlanGatesByRequestId: Map<string, { cancelled: boolean; delegationId: string }>;
        }
      ).activePlanGatesByRequestId;

      // (a) releaseAgentRuntimeState keeps active Plan Gate, delegation callbackDelivered=false, and waiter unsettled
      const pClose = gateCoordinator.handleCallerPermissionBefore({
        agent: callerApprover,
        request: {
          id: "perm_close_survive",
          kind: "plan",
          name: "ExitPlanMode",
          title: "Close Survive Plan",
          input: "Step 1",
        },
        paseo: wrappedPaseo,
        blockedByGuard: false,
      });
      let closeSettled = false;
      void pClose.then(() => {
        closeSettled = true;
      });
      const delClose = await waitForNewDelegation(callerApprover.id, 0);

      gateCoordinator.releaseAgentRuntimeState(callerApprover.id);
      await Promise.resolve();
      await Promise.resolve();

      const survivingGate = activeGates.get("perm_close_survive");
      expect(survivingGate).toBeDefined();
      expect(survivingGate?.cancelled).toBe(false);
      expect(memoryStore.getDelegation(delClose.delegationId)?.status).toBe("running");
      expect(memoryStore.getDelegation(delClose.delegationId)?.callbackDelivered).toBe(false);
      expect(closeSettled).toBe(false);

      await gateCoordinator.handleBotTurnAfter({
        botAgentId: delClose.botAgentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Approved after idle close.\nVERDICT: APPROVE",
        paseo: wrappedPaseo,
      });
      expect(await pClose).toBe(true);
      expect(permissionCalls).toEqual([
        {
          agentId: callerApprover.id,
          requestId: "perm_close_survive",
          response: { behavior: "allow" },
        },
      ]);

      // (b) handleAgentArchived cancels active Plan Gate, claims callback delivery, and resolves waiter cancelled
      const pArch = gateCoordinator.handleCallerPermissionBefore({
        agent: callerApprover,
        request: {
          id: "perm_archive_cancel",
          kind: "plan",
          name: "ExitPlanMode",
          title: "Archive Cancel Plan",
          input: "Step 2",
        },
        paseo: wrappedPaseo,
        blockedByGuard: false,
      });
      const delArch = await waitForNewDelegation(callerApprover.id, 1);
      const gateRef = activeGates.get("perm_archive_cancel")!;
      expect(gateRef).toBeDefined();

      const archivedStartMs = Date.now();
      gateCoordinator.handleAgentArchived(callerApprover.id, wrappedPaseo);
      expect(activeGates.has("perm_archive_cancel")).toBe(false);
      expect(gateRef.cancelled).toBe(true);
      expect(memoryStore.getDelegation(delArch.delegationId)?.callbackDelivered).toBe(true);
      expect(memoryStore.getDelegation(delArch.delegationId)?.status).toBe("canceled");
      expect(await pArch).toBe(true);
      expect(Date.now() - archivedStartMs).toBeLessThan(1_000);
      expect(permissionCalls.filter((c) => c.requestId === "perm_archive_cancel")).toHaveLength(0);
    } finally {
      gateCoordinator.dispose();
    }
  });

  it("does not let an earlier running turn hijack a newly queued delegation and settles on the bound turn", async () => {
    const harness = createMockPaseoHarness();
    await runtime.createBot(
      {
        id: "race-guard-bot",
        name: "Race Guard Bot",
        templateId: "conductor",
        scope: "team",
        teamSlug: "core",
        actorMemberId: "jerry",
      },
      harness.paseo,
    );
    const bot = botStore.getBot("race-guard-bot")!;
    const callerAgent: MockAgentState = {
      id: "ag_race_caller",
      workspaceId: "ws_app",
      cwd: "/repos/paseo-app",
      title: "Caller",
      status: "idle",
      labels: {},
      metadata: {
        [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER_META,
        [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: [bot.id],
      },
      pendingPermissions: [],
    };
    harness.registerAgent(callerAgent);

    const opened = await coordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: callerAgent.id,
          workspaceId: callerAgent.workspaceId,
          cwd: callerAgent.cwd,
          reason: "open",
          purpose: "interactive",
          title: callerAgent.title,
          background: false,
          labels: callerAgent.labels,
          metadata: callerAgent.metadata,
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      { paseo: harness.paseo } as never,
    );
    const delegateTool = opened!.tools!.find((t) => t.name === "team_bot_delegate")!;

    const dispatchSpy = vi.spyOn(runtime, "dispatchDelegatedTurn").mockResolvedValue(undefined);
    try {
      const dispatchRes = await delegateTool.execute(
        { botId: bot.id, task: "Inspect flaky job", mode: "async" },
        makeToolContext(callerAgent, harness.paseo) as never,
      );
      expect(dispatchRes.isError).not.toBe(true);
      const delegationId = (dispatchRes.structuredContent as { delegationId: string }).delegationId;
      const del = memoryStore.getDelegation(delegationId)!;
      expect(del.status).toBe("running");
      expect(dispatchSpy).toHaveBeenCalledTimes(1);

      const createdAtMs = Date.parse(del.createdAt);
      await coordinator.handleBotTurnAfter({
        botAgentId: del.botAgentId,
        turnId: "old-turn",
        turnStartedAtMs: createdAtMs - 5_000,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Stale old turn summary",
        paseo: harness.paseo,
      });

      const afterOld = memoryStore.getDelegation(delegationId)!;
      expect(afterOld.status).toBe("running");
      expect(afterOld.resultSummary).toBeNull();
      expect(harness.sentMessages.filter((m) => m.agentId === callerAgent.id)).toHaveLength(0);

      coordinator.bindTurnToPendingDelegation(del.botAgentId, "new-turn", true);
      await coordinator.handleBotTurnAfter({
        botAgentId: del.botAgentId,
        turnId: "new-turn",
        turnStartedAtMs: createdAtMs + 500,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Fresh delegated result",
        paseo: harness.paseo,
      });

      const afterNew = memoryStore.getDelegation(delegationId)!;
      expect(afterNew.status).toBe("completed");
      expect(afterNew.resultSummary).toBe("Fresh delegated result");
      const callbacks = harness.sentMessages.filter((m) => m.agentId === callerAgent.id);
      expect(callbacks).toHaveLength(1);
      expect(callbacks[0]!.text).toContain("Fresh delegated result");
      expect(callbacks[0]!.text).not.toContain("Stale old turn summary");
    } finally {
      dispatchSpy.mockRestore();
    }
  });

  it("rejects delegation with bot_busy(agent_running) when target agent is live running or waitingOn with no active DB delegation", async () => {
    const harness = createMockPaseoHarness();
    await runtime.createBot(
      {
        id: "busy-guard-bot",
        name: "Busy Guard Bot",
        templateId: "conductor",
        scope: "team",
        teamSlug: "core",
        actorMemberId: "jerry",
      },
      harness.paseo,
    );
    const bot = botStore.getBot("busy-guard-bot")!;
    const callerAgent: MockAgentState = {
      id: "ag_busy_caller",
      workspaceId: "ws_app",
      cwd: "/repos/paseo-app",
      title: "Busy Caller",
      status: "idle",
      labels: {},
      metadata: {
        [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER_META,
        [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: [bot.id],
      },
      pendingPermissions: [],
    };
    harness.registerAgent(callerAgent);

    const thr = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: callerAgent.id,
      callerTitle: callerAgent.title,
      taskSummary: "Preexisting thread",
      actorMemberId: "jerry",
      threadMode: "reuse_caller",
      paseo: harness.paseo,
    });
    expect(memoryStore.listActiveDelegationsByBotAgentId(thr.agentId)).toHaveLength(0);

    const opened = await coordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: callerAgent.id,
          workspaceId: callerAgent.workspaceId,
          cwd: callerAgent.cwd,
          reason: "open",
          purpose: "interactive",
          title: callerAgent.title,
          background: false,
          labels: callerAgent.labels,
          metadata: callerAgent.metadata,
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      { paseo: harness.paseo } as never,
    );
    const delegateTool = opened!.tools!.find((t) => t.name === "team_bot_delegate")!;

    harness.agents.get(thr.agentId)!.status = "running";
    const runningRes = await delegateTool.execute(
      { botId: bot.id, task: "Should be rejected while running", mode: "async" },
      makeToolContext(callerAgent, harness.paseo) as never,
    );
    expect(runningRes.isError).toBe(true);
    expect(runningRes.structuredContent).toEqual({
      errorCode: "bot_busy",
      botId: bot.id,
      threadId: thr.threadId,
      activeDelegationId: null,
      reason: "agent_running",
    });
    expect(memoryStore.listActiveDelegationsByBotAgentId(thr.agentId)).toHaveLength(0);
    expect(memoryStore.listDelegationsForCaller(callerAgent.id, 10)).toHaveLength(0);
    expect(harness.sentMessages.filter((m) => m.agentId === thr.agentId)).toHaveLength(0);

    harness.agents.get(thr.agentId)!.status = "idle";
    harness.agents.get(thr.agentId)!.waitingOn = 1;
    const waitingRes = await delegateTool.execute(
      { botId: bot.id, task: "Should be rejected while waitingOn", mode: "async" },
      makeToolContext(callerAgent, harness.paseo) as never,
    );
    expect(waitingRes.isError).toBe(true);
    expect(waitingRes.structuredContent).toEqual({
      errorCode: "bot_busy",
      botId: bot.id,
      threadId: thr.threadId,
      activeDelegationId: null,
      reason: "agent_running",
    });
    expect(memoryStore.listActiveDelegationsByBotAgentId(thr.agentId)).toHaveLength(0);
    expect(memoryStore.listDelegationsForCaller(callerAgent.id, 10)).toHaveLength(0);
    expect(harness.sentMessages.filter((m) => m.agentId === thr.agentId)).toHaveLength(0);
  });

  it("preserves multi-turn deferred delegation settlement and ignores non-delegation turns bound before dispatch", async () => {
    const harness = createMockPaseoHarness();
    await runtime.createBot(
      {
        id: "multiturn-guard-bot",
        name: "Multi-Turn Guard Bot",
        templateId: "conductor",
        scope: "team",
        teamSlug: "core",
        actorMemberId: "jerry",
      },
      harness.paseo,
    );
    const bot = botStore.getBot("multiturn-guard-bot")!;
    const callerAgent: MockAgentState = {
      id: "ag_mt_caller",
      workspaceId: "ws_app",
      cwd: "/repos/paseo-app",
      title: "MT Caller",
      status: "idle",
      labels: {},
      metadata: {
        [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER_META,
        [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: [bot.id],
      },
      pendingPermissions: [],
    };
    harness.registerAgent(callerAgent);

    const thr = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: callerAgent.id,
      callerTitle: callerAgent.title,
      taskSummary: "Multi-turn",
      actorMemberId: "jerry",
      threadMode: "reuse_caller",
      paseo: harness.paseo,
    });

    // Bind a non-delegation turn while DB has no active delegation.
    coordinator.bindTurnToPendingDelegation(thr.agentId, "pre-del-turn", false);

    const opened = await coordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: callerAgent.id,
          workspaceId: callerAgent.workspaceId,
          cwd: callerAgent.cwd,
          reason: "open",
          purpose: "interactive",
          title: callerAgent.title,
          background: false,
          labels: callerAgent.labels,
          metadata: callerAgent.metadata,
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      { paseo: harness.paseo } as never,
    );
    const delegateTool = opened!.tools!.find((t) => t.name === "team_bot_delegate")!;
    const dispatchSpy = vi.spyOn(runtime, "dispatchDelegatedTurn").mockResolvedValue(undefined);
    try {
      const dispatchRes = await delegateTool.execute(
        { botId: bot.id, task: "Run worker then report", mode: "async" },
        makeToolContext(callerAgent, harness.paseo) as never,
      );
      expect(dispatchRes.isError).not.toBe(true);
      const delegationId = (dispatchRes.structuredContent as { delegationId: string }).delegationId;

      // Ending the pre-existing non-delegation turn must not settle the new delegation.
      await coordinator.handleBotTurnAfter({
        botAgentId: thr.agentId,
        turnId: "pre-del-turn",
        turnStartedAtMs: Date.now() + 5_000,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Non-delegation reply",
        paseo: harness.paseo,
      });
      expect(memoryStore.getDelegation(delegationId)?.status).toBe("running");
      expect(harness.sentMessages.filter((m) => m.agentId === callerAgent.id)).toHaveLength(0);

      // Turn 1 consumes pending and defers because of an active wakeup dispatch.
      coordinator.bindTurnToPendingDelegation(thr.agentId, "turn-1", true);
      coordinator.notifyDispatchWakeupQueued(thr.threadId, "dsp_mt_1", new Date().toISOString());
      await coordinator.handleBotTurnAfter({
        botAgentId: thr.agentId,
        turnId: "turn-1",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Dispatched worker, waiting",
        paseo: harness.paseo,
      });
      expect(memoryStore.getDelegation(delegationId)?.status).toBe("running");

      // Turn 2 (automated wakeup continuation, no pending entry) binds to the active delegation and settles.
      coordinator.handleBotTurnBefore(thr.threadId);
      coordinator.bindTurnToPendingDelegation(thr.agentId, "turn-2", true);
      await coordinator.handleBotTurnAfter({
        botAgentId: thr.agentId,
        turnId: "turn-2",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Worker finished cleanly",
        paseo: harness.paseo,
      });
      expect(memoryStore.getDelegation(delegationId)?.status).toBe("completed");
      expect(memoryStore.getDelegation(delegationId)?.resultSummary).toBe(
        "Worker finished cleanly",
      );
      expect(harness.sentMessages.filter((m) => m.agentId === callerAgent.id)).toHaveLength(1);

      // Also confirm a non-automated follow-up (e.g. human reply after needs_input) binds to the active delegation.
      const followUpIso = new Date().toISOString();
      memoryStore.createDelegation({
        delegationId: "del_mt_human_resume",
        callerAgentId: callerAgent.id,
        callerWorkspaceId: "ws_app",
        callerTitle: "MT Caller",
        botId: bot.id,
        botName: bot.name,
        botThreadId: thr.threadId,
        botAgentId: thr.agentId,
        actorMemberId: "jerry",
        taskSummary: "Needs human clarification",
        intent: "task",
        mode: "async",
        status: "needs_input",
        verdict: null,
        resultSummary: "Need clarification",
        callbackDelivered: false,
        createdAt: followUpIso,
        updatedAt: followUpIso,
        completedAt: null,
      });
      coordinator.bindTurnToPendingDelegation(thr.agentId, "turn-3-human", false);
      await coordinator.handleBotTurnAfter({
        botAgentId: thr.agentId,
        turnId: "turn-3-human",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Resolved with user input",
        paseo: harness.paseo,
      });
      expect(memoryStore.getDelegation("del_mt_human_resume")?.status).toBe("completed");
      expect(memoryStore.getDelegation("del_mt_human_resume")?.resultSummary).toBe(
        "Resolved with user input",
      );
    } finally {
      dispatchSpy.mockRestore();
    }
  });

  it("does not settle a newer delegation when the turn owner belonged to a canceled delegation (both public cancel and stale-owner paths)", async () => {
    const harness = createMockPaseoHarness();
    await runtime.createBot(
      {
        id: "canceled-owner-bot",
        name: "Canceled Owner Bot",
        templateId: "conductor",
        scope: "team",
        teamSlug: "core",
        actorMemberId: "jerry",
      },
      harness.paseo,
    );
    const bot = botStore.getBot("canceled-owner-bot")!;
    const callerAgent: MockAgentState = {
      id: "ag_canceled_owner_caller",
      workspaceId: "ws_app",
      cwd: "/repos/paseo-app",
      title: "Canceled Owner Caller",
      status: "idle",
      labels: {},
      metadata: {
        [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER_META,
        [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: [bot.id],
      },
      pendingPermissions: [],
    };
    harness.registerAgent(callerAgent);

    const opened = await coordinator.handleAgentOpenBefore(
      {
        request: {
          agentId: callerAgent.id,
          workspaceId: callerAgent.workspaceId,
          cwd: callerAgent.cwd,
          reason: "open",
          purpose: "interactive",
          title: callerAgent.title,
          background: false,
          labels: callerAgent.labels,
          metadata: callerAgent.metadata,
          tools: [],
          env: {},
          mcpServers: {},
          capabilities: { tools: true },
        },
      } as never,
      { paseo: harness.paseo } as never,
    );
    const delegateTool = opened!.tools!.find((t) => t.name === "team_bot_delegate")!;
    const dispatchSpy = vi.spyOn(runtime, "dispatchDelegatedTurn").mockResolvedValue(undefined);
    try {
      // Part A: public cancel path (clearTurnOwnershipForDelegation preserves t_old as non-delegation owner)
      const oldRes = await delegateTool.execute(
        { botId: bot.id, task: "Old delegation to cancel", mode: "async" },
        makeToolContext(callerAgent, harness.paseo) as never,
      );
      expect(oldRes.isError).not.toBe(true);
      const oldDelId = (oldRes.structuredContent as { delegationId: string }).delegationId;
      const oldDel = memoryStore.getDelegation(oldDelId)!;
      coordinator.bindTurnToPendingDelegation(oldDel.botAgentId, "t_old", true);

      coordinator.cancelDelegationsForBot(bot.id, harness.paseo);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(memoryStore.getDelegation(oldDelId)?.status).toBe("canceled");
      const beforeNewCallbacks = harness.sentMessages.filter(
        (m) => m.agentId === callerAgent.id,
      ).length;

      const newRes = await delegateTool.execute(
        { botId: bot.id, task: "New delegation after cancel", mode: "async" },
        makeToolContext(callerAgent, harness.paseo) as never,
      );
      expect(newRes.isError).not.toBe(true);
      const newDelId = (newRes.structuredContent as { delegationId: string }).delegationId;
      const newDel = memoryStore.getDelegation(newDelId)!;
      expect(newDel.botAgentId).toBe(oldDel.botAgentId);

      // Omit turnStartedAtMs to guarantee ownership resolution uses the owner branch, not timestamp anchor.
      await coordinator.handleBotTurnAfter({
        botAgentId: oldDel.botAgentId,
        turnId: "t_old",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Stale canceled turn reply",
        paseo: harness.paseo,
      });
      expect(memoryStore.getDelegation(newDelId)?.status).toBe("running");
      expect(memoryStore.getDelegation(newDelId)?.resultSummary).toBeNull();
      expect(harness.sentMessages.filter((m) => m.agentId === callerAgent.id)).toHaveLength(
        beforeNewCallbacks,
      );

      coordinator.bindTurnToPendingDelegation(newDel.botAgentId, "t_new", true);
      await coordinator.handleBotTurnAfter({
        botAgentId: newDel.botAgentId,
        turnId: "t_new",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Fresh D_new reply",
        paseo: harness.paseo,
      });
      expect(memoryStore.getDelegation(newDelId)?.status).toBe("completed");
      expect(memoryStore.getDelegation(newDelId)?.resultSummary).toBe("Fresh D_new reply");
      const afterNewCallbacks = harness.sentMessages.filter((m) => m.agentId === callerAgent.id);
      expect(afterNewCallbacks).toHaveLength(beforeNewCallbacks + 1);
      expect(afterNewCallbacks[afterNewCallbacks.length - 1]!.text).toContain("Fresh D_new reply");
      expect(afterNewCallbacks[afterNewCallbacks.length - 1]!.text).not.toContain(
        "Stale canceled turn reply",
      );

      // Part B: symmetric stale-owner path (owner still points at an inactive/canceled delegation)
      const staleOldRes = await delegateTool.execute(
        { botId: bot.id, task: "Stale owner old delegation", mode: "async" },
        makeToolContext(callerAgent, harness.paseo) as never,
      );
      expect(staleOldRes.isError).not.toBe(true);
      const staleOldId = (staleOldRes.structuredContent as { delegationId: string }).delegationId;
      const staleOld = memoryStore.getDelegation(staleOldId)!;
      coordinator.bindTurnToPendingDelegation(staleOld.botAgentId, "t_stale_old", true);

      // Mark canceled directly in DB so turnOwnerByAgentId retains { turnId: "t_stale_old", delegationId: staleOldId }.
      const cancelIso = new Date().toISOString();
      memoryStore.updateDelegationStatus(staleOldId, {
        status: "canceled",
        completedAt: cancelIso,
        updatedAt: cancelIso,
      });
      const beforeStaleNewCallbacks = harness.sentMessages.filter(
        (m) => m.agentId === callerAgent.id,
      ).length;

      const staleNewRes = await delegateTool.execute(
        { botId: bot.id, task: "Stale owner new delegation", mode: "async" },
        makeToolContext(callerAgent, harness.paseo) as never,
      );
      expect(staleNewRes.isError).not.toBe(true);
      const staleNewId = (staleNewRes.structuredContent as { delegationId: string }).delegationId;
      const staleNew = memoryStore.getDelegation(staleNewId)!;
      expect(staleNew.botAgentId).toBe(staleOld.botAgentId);

      // Omit turnStartedAtMs to verify the inactive owned delegation branch drops t_stale_old.
      await coordinator.handleBotTurnAfter({
        botAgentId: staleOld.botAgentId,
        turnId: "t_stale_old",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Should be dropped by inactive owner",
        paseo: harness.paseo,
      });
      expect(memoryStore.getDelegation(staleNewId)?.status).toBe("running");
      expect(memoryStore.getDelegation(staleNewId)?.resultSummary).toBeNull();
      expect(harness.sentMessages.filter((m) => m.agentId === callerAgent.id)).toHaveLength(
        beforeStaleNewCallbacks,
      );

      coordinator.bindTurnToPendingDelegation(staleNew.botAgentId, "t_stale_new", true);
      await coordinator.handleBotTurnAfter({
        botAgentId: staleNew.botAgentId,
        turnId: "t_stale_new",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Settled D_stale_new reply",
        paseo: harness.paseo,
      });
      expect(memoryStore.getDelegation(staleNewId)?.status).toBe("completed");
      expect(memoryStore.getDelegation(staleNewId)?.resultSummary).toBe(
        "Settled D_stale_new reply",
      );
      const afterStaleNewCallbacks = harness.sentMessages.filter(
        (m) => m.agentId === callerAgent.id,
      );
      expect(afterStaleNewCallbacks).toHaveLength(beforeStaleNewCallbacks + 1);
      expect(afterStaleNewCallbacks[afterStaleNewCallbacks.length - 1]!.text).toContain(
        "Settled D_stale_new reply",
      );
      expect(afterStaleNewCallbacks[afterStaleNewCallbacks.length - 1]!.text).not.toContain(
        "Should be dropped by inactive owner",
      );
    } finally {
      dispatchSpy.mockRestore();
    }
  });

  it("suspends delegation on active native create_agent children, avoids 45m stall, handles waiting_permission, and converges abnormal exits after 15s grace", async () => {
    const harness = createMockPaseoHarness();
    const daemonStartMs = Date.parse("2026-12-20T10:00:00.000Z");
    const localCoord = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getScheduler: () => scheduler,
      daemonStartedAtMs: daemonStartMs,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    try {
      await runtime.createBot(
        {
          id: "native-child-bot",
          name: "Native Child Bot",
          templateId: "conductor",
          scope: "team",
          actorMemberId: "jerry",
        },
        harness.paseo,
      );
      const bot = botStore.getBot("native-child-bot")!;
      const callerId = "ag_native_caller";
      harness.registerAgent({
        id: callerId,
        workspaceId: "ws_app",
        cwd: "/repos/paseo-app",
        title: "Native Caller",
        status: "idle",
        labels: {},
        metadata: { [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER_META },
        pendingPermissions: [],
      });

      // Case A: parent bot has live waitingOn > 0 with no direct children yet
      const thrWait = await runtime.ensureDelegationThread({
        bot,
        callerAgentId: callerId,
        callerTitle: "Native Caller",
        taskSummary: "Wait via waitingOn",
        actorMemberId: "jerry",
        threadMode: "new_thread",
        paseo: harness.paseo,
      });
      harness.agents.get(thrWait.agentId)!.waitingOn = 1;
      const t0 = "2026-12-20T11:00:00.000Z";
      memoryStore.createDelegation({
        delegationId: "del_native_wait",
        callerAgentId: callerId,
        callerWorkspaceId: "ws_app",
        callerTitle: "Native Caller",
        botId: bot.id,
        botName: bot.name,
        botThreadId: thrWait.threadId,
        botAgentId: thrWait.agentId,
        actorMemberId: "jerry",
        taskSummary: "Wait via waitingOn",
        intent: "task",
        mode: "async",
        status: "running",
        verdict: null,
        resultSummary: null,
        callbackDelivered: false,
        createdAt: t0,
        updatedAt: t0,
        completedAt: null,
      });
      await localCoord.handleBotTurnAfter({
        botAgentId: thrWait.agentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Spawned native child, awaiting completion",
        paseo: harness.paseo,
      });
      expect(memoryStore.getDelegation("del_native_wait")?.status).toBe("running");
      expect(harness.sentMessages.filter((m) => m.agentId === callerId)).toHaveLength(0);

      // Case B: native child linked via bot_task_links (kind='agent') and parentAgentId
      const thrChild = await runtime.ensureDelegationThread({
        bot,
        callerAgentId: callerId,
        callerTitle: "Native Caller",
        taskSummary: "Native child task",
        actorMemberId: "jerry",
        threadMode: "new_thread",
        paseo: harness.paseo,
      });
      const taskRow = memoryStore.createTask({
        taskId: "tsk_native_child_1",
        title: "Native child task",
        ownerBotId: bot.id,
        sourceThreadId: thrChild.threadId,
        status: "in_progress",
      });
      memoryStore.addTaskLink({
        taskId: taskRow.taskId,
        kind: "agent",
        targetId: "ag_native_worker_1",
        relation: "executes",
      });
      harness.registerAgent({
        id: "ag_native_worker_1",
        workspaceId: "ws_app",
        parentAgentId: thrChild.agentId,
        cwd: "/repos/paseo-app",
        title: "Native Worker 1",
        status: "running",
        labels: { "paseo.parent-agent-id": thrChild.agentId },
        metadata: {},
        pendingPermissions: [],
      });
      memoryStore.createDelegation({
        delegationId: "del_native_child",
        callerAgentId: callerId,
        callerWorkspaceId: "ws_app",
        callerTitle: "Native Caller",
        botId: bot.id,
        botName: bot.name,
        botThreadId: thrChild.threadId,
        botAgentId: thrChild.agentId,
        actorMemberId: "jerry",
        taskSummary: "Native child task",
        intent: "task",
        mode: "async",
        status: "running",
        verdict: null,
        resultSummary: null,
        callbackDelivered: false,
        taskId: taskRow.taskId,
        createdAt: t0,
        updatedAt: t0,
        completedAt: null,
      });
      await localCoord.handleBotTurnAfter({
        botAgentId: thrChild.agentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Started native worker",
        paseo: harness.paseo,
      });
      expect(memoryStore.getDelegation("del_native_child")?.status).toBe("running");

      // handleDispatchWakeupUnavailable must NOT fail parent delegation while native child is running
      const failedDsp = memoryStore.createBotDispatch({
        sourceBotId: bot.id,
        sourceThreadId: thrChild.threadId,
        targetAgentId: "ag_unrelated_dsp",
        workspaceId: "ws_app",
        action: "send",
        notifyOnComplete: true,
        promptPreview: "Side check",
      });
      memoryStore.updateBotDispatchStatus(failedDsp.dispatchId, {
        status: "failed",
        completedAt: t0,
        updatedAt: t0,
      });
      await localCoord.handleDispatchWakeupUnavailable(
        memoryStore.getBotDispatch(failedDsp.dispatchId)!,
        "guardrail paused",
        harness.paseo,
        t0,
      );
      expect(memoryStore.getDelegation("del_native_child")?.status).toBe("running");

      // Sweep past 45m (+50m) MUST NOT mark stalled while native child is still running
      await localCoord.sweepActiveDelegations(
        harness.paseo,
        Date.parse("2026-12-20T11:50:00.000Z"),
      );
      expect(memoryStore.getDelegation("del_native_child")?.status).toBe("running");

      // Native child awaiting permission promotes parent delegation to waiting_permission
      harness.agents.get("ag_native_worker_1")!.status = "idle";
      harness.agents.get("ag_native_worker_1")!.pendingPermissions = [{ id: "perm_native_1" }];
      await localCoord.handleBotTurnAfter({
        botAgentId: thrChild.agentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Worker needs permission",
        paseo: harness.paseo,
      });
      expect(memoryStore.getDelegation("del_native_child")?.status).toBe("waiting_permission");

      // Once native child finishes (idle, no permissions) and bot turn 2 ends -> completed + callback
      harness.agents.get("ag_native_worker_1")!.pendingPermissions = [];
      harness.agents.get("ag_native_worker_1")!.status = "idle";
      localCoord.handleBotTurnBefore(thrChild.threadId);
      await localCoord.handleBotTurnAfter({
        botAgentId: thrChild.agentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Native worker completed cleanly",
        paseo: harness.paseo,
      });
      expect(memoryStore.getDelegation("del_native_child")?.status).toBe("completed");
      expect(harness.sentMessages.filter((m) => m.agentId === callerId)).toHaveLength(1);
      expect(harness.sentMessages.find((m) => m.agentId === callerId)?.text).toContain(
        "Native worker completed cleanly",
      );

      // Case C: abnormal native child close/missing converges to failed after 15s grace period
      const thrAbn = await runtime.ensureDelegationThread({
        bot,
        callerAgentId: callerId,
        callerTitle: "Native Caller",
        taskSummary: "Abnormal child exit",
        actorMemberId: "jerry",
        threadMode: "new_thread",
        paseo: harness.paseo,
      });
      harness.agents.get(thrAbn.agentId)!.status = "idle";
      harness.registerAgent({
        id: "ag_native_crash",
        workspaceId: "ws_app",
        parentAgentId: thrAbn.agentId,
        cwd: "/repos/paseo-app",
        title: "Crash Child",
        status: "running",
        labels: { "paseo.parent-agent-id": thrAbn.agentId },
        metadata: {},
        pendingPermissions: [],
      });
      const abnStart = "2026-12-20T12:00:00.000Z";
      memoryStore.createDelegation({
        delegationId: "del_native_abnormal",
        callerAgentId: callerId,
        callerWorkspaceId: "ws_app",
        callerTitle: "Native Caller",
        botId: bot.id,
        botName: bot.name,
        botThreadId: thrAbn.threadId,
        botAgentId: thrAbn.agentId,
        actorMemberId: "jerry",
        taskSummary: "Abnormal child exit",
        intent: "task",
        mode: "async",
        status: "running",
        verdict: null,
        resultSummary: null,
        callbackDelivered: false,
        createdAt: abnStart,
        updatedAt: abnStart,
        completedAt: null,
      });
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date(abnStart));
        await localCoord.handleBotTurnAfter({
          botAgentId: thrAbn.agentId,
          outcomeKind: "completed",
          stopKind: "completed",
          asksUser: false,
          resultText: "Waiting for crash child",
          paseo: harness.paseo,
        });
        expect(memoryStore.getDelegation("del_native_abnormal")?.status).toBe("running");

        // Child closes abnormally without waking parent
        harness.agents.get("ag_native_crash")!.status = "closed";

        // Within 15s grace (+10s) -> stays running
        await localCoord.sweepActiveDelegations(
          harness.paseo,
          Date.parse("2026-12-20T12:00:10.000Z"),
        );
        expect(memoryStore.getDelegation("del_native_abnormal")?.status).toBe("running");

        // After 15s grace (+20s) -> converges immediately to failed (no 45m wait)
        await localCoord.sweepActiveDelegations(
          harness.paseo,
          Date.parse("2026-12-20T12:00:20.000Z"),
        );
        const abnSettled = memoryStore.getDelegation("del_native_abnormal")!;
        expect(abnSettled.status).toBe("failed");
        expect(abnSettled.resultSummary).toContain("ag_native_crash");
        expect(abnSettled.resultSummary).toContain("without waking the parent bot thread");
      } finally {
        vi.useRealTimers();
      }
    } finally {
      localCoord.dispose();
    }
  });

  it("sweeps orphan running bot_dispatches across all threads with zero running delegations, short prefix matching, silent convergence, uncertain skips, and exact dispatchId scoping", async () => {
    const harness = createMockPaseoHarness();
    const daemonStartedAtMs = Date.parse("2026-12-20T14:00:00.000Z");
    const sweepNowMs = Date.parse("2026-12-20T14:10:00.000Z");
    const sweepNowIso = new Date(sweepNowMs).toISOString();

    const orphanBot = (
      await runtime.createBot(
        {
          id: "orphan-sweep-bot",
          name: "Orphan Sweep Bot",
          templateId: "ops",
          scope: "team",
          actorMemberId: "jerry",
        },
        harness.paseo,
      )
    ).summary.bot;
    const primaryThread = memoryStore.listThreads(orphanBot.id)[0]!;
    harness.registerAgent({
      id: primaryThread.agentId,
      workspaceId: "ws_1",
      cwd: "/tmp/ws_1",
      title: "Orphan Primary",
      status: "idle",
      labels: {},
      metadata: {},
      pendingPermissions: [],
    });

    const localCoord = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getScheduler: () => scheduler,
      daemonStartedAtMs,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });

    try {
      // 1. Settled parent delegation (unarchived delegation thread) -> silent convergence
      const delThreadOpen = await runtime.ensureDelegationThread({
        bot: orphanBot,
        callerAgentId: "ag_caller_settled_1",
        callerTitle: "Settled Caller",
        taskSummary: "Already settled",
        actorMemberId: "jerry",
        threadMode: "new_thread",
        paseo: harness.paseo,
      });
      memoryStore.createDelegation({
        delegationId: "del_already_settled",
        callerAgentId: "ag_caller_settled_1",
        callerWorkspaceId: "ws_1",
        callerTitle: "Settled Caller",
        botId: orphanBot.id,
        botName: orphanBot.name,
        botThreadId: delThreadOpen.threadId,
        botAgentId: delThreadOpen.agentId,
        actorMemberId: "jerry",
        taskSummary: "Already settled",
        intent: "task",
        mode: "async",
        status: "completed",
        verdict: null,
        resultSummary: "Done",
        callbackDelivered: true,
        createdAt: "2026-12-20T12:00:00.000Z",
        updatedAt: "2026-12-20T12:30:00.000Z",
        completedAt: "2026-12-20T12:30:00.000Z",
      });
      const dspDelOrphan = memoryStore.createBotDispatch({
        sourceBotId: orphanBot.id,
        sourceThreadId: delThreadOpen.threadId,
        targetAgentId: "ag_del_orphan_dead",
        workspaceId: "ws_1",
        action: "create",
        notifyOnComplete: true,
        promptPreview: "Orphan under settled delegation",
        createdAt: "2026-12-20T12:10:00.000Z",
      });
      const taskForDelOrphan = memoryStore.createTask({
        title: "Del Orphan Task",
        status: "in_progress",
        ownerBotId: orphanBot.id,
        requesterKind: "member",
        requesterId: "jerry",
        sourceThreadId: delThreadOpen.threadId,
      });
      memoryStore.addTaskLink({
        taskId: taskForDelOrphan.taskId,
        kind: "dispatch",
        targetId: dspDelOrphan.dispatchId,
        relation: "executes",
        label: "Del Orphan",
      });

      // 2a. Archived human thread + 8-char short prefix missing ("No matching agent") -> silent closed, no Primary cross-route, no failed trigger run
      const archHuman = (
        await runtime.createThread(
          { botId: orphanBot.id, actorMemberId: "jerry", title: "Archived Human" },
          harness.paseo,
        )
      ).thread;
      memoryStore.setThreadArchived(archHuman.threadId, true, "user");
      const dspShortMissing = memoryStore.createBotDispatch({
        sourceBotId: orphanBot.id,
        sourceThreadId: archHuman.threadId,
        targetAgentId: "a4ac9bcc",
        workspaceId: "ws_1",
        action: "send",
        notifyOnComplete: true,
        promptPreview: "Short prefix missing",
        createdAt: "2026-12-20T12:15:00.000Z",
      });

      // 2b. Archived human thread + 8-char short prefix uniquely matching a live full ID (closed) -> silent closed
      harness.registerAgent({
        id: "b7ef1234-full-uuid-0001",
        workspaceId: "ws_1",
        cwd: "/tmp/ws_1",
        title: "Short Prefix Full Agent",
        status: "closed",
        labels: {},
        metadata: {},
        pendingPermissions: [],
      });
      const dspShortMatch = memoryStore.createBotDispatch({
        sourceBotId: orphanBot.id,
        sourceThreadId: archHuman.threadId,
        targetAgentId: "b7ef1234",
        workspaceId: "ws_1",
        action: "send",
        notifyOnComplete: true,
        promptPreview: "Short prefix unique match",
        createdAt: "2026-12-20T12:16:00.000Z",
      });

      // 3. Live human thread + pre-restart idle worker (null lastActivityAt) -> completed & wakes source thread once
      const liveHuman = (
        await runtime.createThread(
          { botId: orphanBot.id, actorMemberId: "jerry", title: "Live Human" },
          harness.paseo,
        )
      ).thread;
      harness.registerAgent({
        id: liveHuman.agentId,
        workspaceId: "ws_1",
        cwd: "/tmp/ws_1",
        title: "Live Human Agent",
        status: "idle",
        labels: {},
        metadata: {},
        pendingPermissions: [],
      });
      harness.registerAgent({
        id: "ag_worker_pre_idle_orphan",
        workspaceId: "ws_1",
        cwd: "/tmp/ws_1",
        title: "Pre-restart Idle Worker",
        status: "idle",
        labels: {},
        metadata: {},
        pendingPermissions: [],
      });
      const dspLivePreIdle = memoryStore.createBotDispatch({
        sourceBotId: orphanBot.id,
        sourceThreadId: liveHuman.threadId,
        targetAgentId: "ag_worker_pre_idle_orphan",
        workspaceId: "ws_1",
        action: "create",
        notifyOnComplete: true,
        promptPreview: "Finished before restart",
        createdAt: "2026-12-20T13:10:00.000Z",
      });

      // 4. notifyOnComplete=false orphan -> silent convergence
      const dspSilentFlag = memoryStore.createBotDispatch({
        sourceBotId: orphanBot.id,
        sourceThreadId: liveHuman.threadId,
        targetAgentId: "ag_worker_no_notify",
        workspaceId: "ws_1",
        action: "create",
        notifyOnComplete: false,
        promptPreview: "No notify",
        createdAt: "2026-12-20T13:20:00.000Z",
      });

      // 5a. Transient refresh error on target -> skipped (remains running)
      const dspTargetUncertain = memoryStore.createBotDispatch({
        sourceBotId: orphanBot.id,
        sourceThreadId: liveHuman.threadId,
        targetAgentId: "ag_target_uncertain",
        workspaceId: "ws_1",
        action: "create",
        notifyOnComplete: true,
        promptPreview: "Target refresh timeout",
        createdAt: "2026-12-20T13:25:00.000Z",
      });

      // 5b. Transient refresh error on source agent -> skipped (wakeup NOT silently discarded)
      const srcUncertainHuman = (
        await runtime.createThread(
          { botId: orphanBot.id, actorMemberId: "jerry", title: "Source Uncertain" },
          harness.paseo,
        )
      ).thread;
      const dspSourceUncertain = memoryStore.createBotDispatch({
        sourceBotId: orphanBot.id,
        sourceThreadId: srcUncertainHuman.threadId,
        targetAgentId: "ag_dead_for_uncertain_src",
        workspaceId: "ws_1",
        action: "create",
        notifyOnComplete: true,
        promptPreview: "Source refresh timeout",
        createdAt: "2026-12-20T13:26:00.000Z",
      });

      // 6. Multiple dispatches sharing the same targetAgentId -> exact dispatchId closes ONLY one
      const sharedTargetId = "ag_shared_target_multi";
      const dspSharedKeep = memoryStore.createBotDispatch({
        sourceBotId: orphanBot.id,
        sourceThreadId: liveHuman.threadId,
        targetAgentId: sharedTargetId,
        workspaceId: "ws_1",
        action: "send",
        notifyOnComplete: true,
        promptPreview: "Keep this dispatch running",
        createdAt: "2026-12-20T13:30:00.000Z",
      });
      const dspSharedClose = memoryStore.createBotDispatch({
        sourceBotId: orphanBot.id,
        sourceThreadId: archHuman.threadId,
        targetAgentId: sharedTargetId,
        workspaceId: "ws_1",
        action: "send",
        notifyOnComplete: true,
        promptPreview: "Close only this dispatch",
        createdAt: "2026-12-20T13:31:00.000Z",
      });

      // Wrap Paseo to omit certain agents from list and throw exact error strings on refresh
      const wrappedPaseo = {
        ...harness.paseo,
        agents: {
          ...harness.paseo.agents,
          list: async (input?: unknown) => {
            const base = (await harness.paseo.agents.list(input as never)) as unknown as {
              entries: Array<{ agent?: { id?: string }; id?: string }>;
              pageInfo: unknown;
            };
            return {
              ...base,
              entries: base.entries.filter(
                (e) => (e.agent?.id ?? e.id) !== srcUncertainHuman.agentId,
              ),
            };
          },
          ref: (agentId: string) => {
            if (agentId === "a4ac9bcc") {
              return {
                refresh: async () => {
                  throw new Error("No matching agent for a4ac9bcc");
                },
              };
            }
            if (agentId === "ag_target_uncertain" || agentId === srcUncertainHuman.agentId) {
              return {
                refresh: async () => {
                  throw new Error("ECONNRESET transient socket error");
                },
              };
            }
            return harness.paseo.agents.ref(agentId);
          },
        },
      } as unknown as PluginHookContext["paseo"];

      // First verify exact dispatchId close leaves sibling untouched
      await runtime.handleDispatchedAgentClosedOrArchived(
        sharedTargetId,
        wrappedPaseo,
        sweepNowMs,
        {
          dispatchId: dspSharedClose.dispatchId,
        },
      );
      expect(memoryStore.getBotDispatch(dspSharedClose.dispatchId)?.status).toBe("closed");
      expect(memoryStore.getBotDispatch(dspSharedKeep.dispatchId)?.status).toBe("running");

      // Now sweep with ZERO running delegations via sweepActiveDelegations
      expect(memoryStore.listAllActiveDelegations(200)).toEqual([]);
      const res = await localCoord.sweepActiveDelegations(wrappedPaseo, sweepNowMs);
      expect(res.swept).toBe(0);
      expect(res.settled).toBe(0);
      expect(res.recoveredOrphanDispatches).toBe(6);
      expect(res.recoveredDispatches).toBe(6);

      // Verify outcomes
      expect(memoryStore.getBotDispatch(dspDelOrphan.dispatchId)?.status).toBe("closed");
      expect(memoryStore.getBotDispatch(dspDelOrphan.dispatchId)?.callbackDelivered).toBe(true);
      expect(
        memoryStore
          .listTaskLinks(taskForDelOrphan.taskId)
          .find((l) => l.targetId === dspDelOrphan.dispatchId)?.lastTerminalAt,
      ).toBe(sweepNowIso);

      expect(memoryStore.getBotDispatch(dspShortMissing.dispatchId)?.status).toBe("closed");
      expect(memoryStore.getBotDispatch(dspShortMissing.dispatchId)?.callbackDelivered).toBe(true);
      expect(memoryStore.getBotDispatch(dspShortMatch.dispatchId)?.status).toBe("closed");
      expect(memoryStore.getBotDispatch(dspShortMatch.dispatchId)?.callbackDelivered).toBe(true);

      expect(memoryStore.getBotDispatch(dspSilentFlag.dispatchId)?.status).toBe("closed");
      expect(memoryStore.getBotDispatch(dspSilentFlag.dispatchId)?.callbackDelivered).toBe(true);

      // Live human thread woke up once for pre-restart idle worker & closed shared target
      expect(memoryStore.getBotDispatch(dspLivePreIdle.dispatchId)?.status).toBe("completed");
      expect(memoryStore.getBotDispatch(dspLivePreIdle.dispatchId)?.callbackDelivered).toBe(true);
      expect(memoryStore.getBotDispatch(dspSharedKeep.dispatchId)?.status).toBe("closed");
      expect(memoryStore.getBotDispatch(dspSharedKeep.dispatchId)?.callbackDelivered).toBe(true);

      // Uncertain target and source stayed running (no false close, no discarded wakeup)
      expect(memoryStore.getBotDispatch(dspTargetUncertain.dispatchId)?.status).toBe("running");
      expect(memoryStore.getBotDispatch(dspSourceUncertain.dispatchId)?.status).toBe("running");

      // Zero noise to Primary, zero failed trigger runs for silent orphans, zero wakeup to settled delegation/archived human
      expect(harness.sentMessages.filter((m) => m.agentId === primaryThread.agentId)).toEqual([]);
      expect(harness.sentMessages.filter((m) => m.agentId === delThreadOpen.agentId)).toEqual([]);
      expect(harness.sentMessages.filter((m) => m.agentId === archHuman.agentId)).toEqual([]);
      expect(
        harness.sentMessages.filter(
          (m) => m.agentId === liveHuman.agentId && m.text.includes(dspLivePreIdle.dispatchId),
        ),
      ).toHaveLength(1);
      expect(
        harness.sentMessages.filter(
          (m) => m.agentId === liveHuman.agentId && m.text.includes(dspSharedKeep.dispatchId),
        ),
      ).toHaveLength(1);
      const triggerRuns = memoryStore.listTriggerRuns(orphanBot.id, 50);
      expect(
        triggerRuns.some(
          (r) =>
            (r.triggerId === `dispatch:${dspDelOrphan.dispatchId}` ||
              r.triggerId === `dispatch:${dspShortMissing.dispatchId}` ||
              r.triggerId === `dispatch:${dspShortMatch.dispatchId}` ||
              r.triggerId === `dispatch:${dspSilentFlag.dispatchId}`) &&
            r.status === "failed",
        ),
      ).toBe(false);

      // Verify standalone scheduler.tick sweeps orphans even without BotDelegationCoordinator
      const dspSchedulerOrphan = memoryStore.createBotDispatch({
        sourceBotId: orphanBot.id,
        sourceThreadId: archHuman.threadId,
        targetAgentId: "ag_scheduler_orphan_missing",
        workspaceId: "ws_1",
        action: "create",
        notifyOnComplete: true,
        promptPreview: "Scheduler sweep orphan",
        createdAt: "2026-12-20T13:40:00.000Z",
      });
      await scheduler.tick(wrappedPaseo, sweepNowMs + 60_000);
      expect(memoryStore.getBotDispatch(dspSchedulerOrphan.dispatchId)?.status).toBe("closed");
      expect(memoryStore.getBotDispatch(dspSchedulerOrphan.dispatchId)?.callbackDelivered).toBe(
        true,
      );

      // Verify zero duplicate sweep when onTick already ran sweepActiveDelegations at the same nowMs
      const countBeforeDedupTick = runtime.getOrphanSweepCount();
      const dedupScheduler = new BotScheduler({
        botStore,
        memoryStore,
        botRuntime: runtime,
        getHostId: () => "m4",
        onTick: async (paseo, tickNowMs) => {
          await localCoord.sweepActiveDelegations(paseo, tickNowMs);
        },
      });
      try {
        await dedupScheduler.tick(wrappedPaseo, sweepNowMs + 120_000);
        expect(runtime.getOrphanSweepCount() - countBeforeDedupTick).toBe(1);
      } finally {
        dedupScheduler.dispose();
      }
    } finally {
      localCoord.dispose();
    }
  });

  it("throws instead of falling back to primary when isolated/delegation thread creation fails, and escalates Plan Gate safely", async () => {
    const harness = createMockPaseoHarness();
    let allowCreate = true;
    const origCreate = harness.paseo.agents.create!;
    const wrappedPaseo = {
      ...harness.paseo,
      agents: {
        ...harness.paseo.agents,
        create: async (input: Parameters<typeof origCreate>[0]) => {
          if (!allowCreate) {
            return {};
          }
          return origCreate(input);
        },
      },
    } as unknown as PluginHookContext["paseo"];

    const localLedger = new UsageLedger({
      dataDir: tmpDir,
      getRetentionDays: () => 30,
      getAuditRetentionDays: () => 90,
    });
    const localCoord = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      usageLedger: localLedger,
      getScheduler: () => scheduler,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });

    try {
      const created = await runtime.createBot(
        {
          id: "no-pri-del-bot",
          name: "No Primary Del Bot",
          templateId: "ops",
          scope: "team",
          actorMemberId: "jerry",
          planGateEnabled: true,
          defaultAttachmentRole: "approver",
        },
        wrappedPaseo,
      );
      const bot = created.summary.bot;
      const primaryThread = created.summary.threads[0]!;

      allowCreate = false;
      // Direct ensureDelegationThread throws on all three modes when agents.create returns no id
      for (const mode of ["reuse_caller", "per_task", "new_thread"] as const) {
        await expect(
          runtime.ensureDelegationThread({
            bot,
            callerAgentId: "ag_caller_fail",
            callerTitle: "Caller",
            taskSummary: `Fail ${mode}`,
            actorMemberId: "jerry",
            threadMode: mode,
            ...(mode === "per_task" ? { taskId: "tsk_del_fail_1" } : {}),
            paseo: wrappedPaseo,
          }),
        ).rejects.toThrow(/returned no agent ID/i);
      }

      // team_bot_delegate returns isError=true and never sends to primary
      const callerId = "ag_caller_tool_fail";
      const callerAgent: MockAgentState = {
        id: callerId,
        title: "Tool Caller",
        workspaceId: "ws_app",
        cwd: "/repos/paseo-app",
        status: "running",
        labels: { owner: "jerry" },
        metadata: {
          [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: [bot.id],
          [TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]: { [bot.id]: "approver" },
        },
        pendingPermissions: [],
      };
      harness.registerAgent(callerAgent);
      const tools = (
        localCoord as unknown as {
          createAgentDelegationTools(): Array<{
            name: string;
            execute(input: unknown, ctx: unknown): Promise<{ text: string; isError?: boolean }>;
          }>;
        }
      ).createAgentDelegationTools();
      const delegateTool = tools.find((t) => t.name === "team_bot_delegate")!;
      const toolRes = await delegateTool.execute(
        { botId: bot.id, task: "Do isolated task", mode: "async", threadMode: "new_thread" },
        makeToolContext(callerAgent, wrappedPaseo),
      );
      expect(toolRes.isError).toBe(true);
      expect(toolRes.text).toMatch(/Failed to create delegation thread/i);
      expect(harness.sentMessages.filter((m) => m.agentId === primaryThread.agentId)).toEqual([]);

      // Plan Gate catches thread creation error, escalates to human (returns false), and never touches primary
      const gateRes = await localCoord.handleCallerPermissionBefore({
        agent: callerAgent,
        request: {
          id: "req_pg_fail_1",
          kind: "plan",
          name: "ExitPlanMode",
          title: "Refactor auth",
          description: "Migrate tokens",
        },
        paseo: wrappedPaseo,
        blockedByGuard: false,
      });
      expect(gateRes).toBe(false);
      expect(harness.sentMessages.filter((m) => m.agentId === primaryThread.agentId)).toEqual([]);
      const audits = localLedger.queryAuditEvents({ limit: 20 }).events;
      expect(audits.some((e) => e.action === "bot.plan_gate.escalate")).toBe(true);
    } finally {
      localCoord.dispose();
      localLedger.close();
    }
  });

  it("handles Batch 2 caller disambiguation, backfill, fan-out, TTL/lifecycle cleanup, bot_busy ordering, reopen & 60s dedup", async () => {
    const harness = createMockPaseoHarness();
    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    const reopenedThreadCalls: Array<string[]> = [];
    taskService.setThreadReopener(async ({ threadIds, allowedReasons }) => {
      reopenedThreadCalls.push([...threadIds]);
      const reopenedThreadIds: string[] = [];
      const reopenedBotIds: string[] = [];
      for (const tid of threadIds) {
        const thr = memoryStore.getThread(tid);
        if (thr && thr.archivedReason && allowedReasons.includes(thr.archivedReason)) {
          memoryStore.reopenSoftArchivedThread(tid, { allowedReasons });
          reopenedThreadIds.push(tid);
          reopenedBotIds.push(thr.botId);
        }
      }
      return { reopenedThreadIds, reopenedBotIds, paseoArchivedThreadIds: [] };
    });

    const localCoord = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      botTaskService: taskService,
      getScheduler: () => scheduler,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
      planGateTimeoutMs: 50,
    });

    try {
      const botB = (
        await runtime.createBot(
          {
            id: "worker-b2",
            name: "Worker B2",
            templateId: "ops",
            scope: "team",
            teamSlug: "core",
            actorMemberId: "jerry",
          },
          harness.paseo,
        )
      ).summary.bot;
      const botC = (
        await runtime.createBot(
          {
            id: "worker-c2",
            name: "Worker C2",
            templateId: "ops",
            scope: "team",
            teamSlug: "core",
            actorMemberId: "jerry",
          },
          harness.paseo,
        )
      ).summary.bot;
      const botOther = (
        await runtime.createBot(
          {
            id: "other-b2",
            name: "Other B2",
            templateId: "ops",
            scope: "team",
            teamSlug: "core",
            actorMemberId: "jerry",
          },
          harness.paseo,
        )
      ).summary.bot;
      const callerBot = (
        await runtime.createBot(
          {
            id: "caller-b2",
            name: "Caller B2",
            templateId: "conductor",
            scope: "personal",
            actorMemberId: "jerry",
            allowedDelegateBotIds: [botB.id, botC.id],
          },
          harness.paseo,
        )
      ).summary.bot;

      const callerThread = memoryStore.listThreads(callerBot.id)[0]!;
      const callerAgent = harness.agents.get(callerThread.agentId)!;
      const openCaller = await localCoord.handleManagedBotOpenBefore(
        {
          request: {
            agentId: callerAgent.id,
            workspaceId: null,
            cwd: callerAgent.cwd,
            reason: "resume",
            purpose: "interactive",
            title: callerAgent.title,
            background: false,
            labels: callerAgent.labels,
            metadata: callerAgent.metadata,
            tools: [],
            env: {},
            mcpServers: {},
            capabilities: { tools: true },
          },
        } as never,
        undefined,
        { paseo: harness.paseo } as never,
      );
      const delegateTool = openCaller!.tools!.find((t) => t.name === "team_bot_delegate")!;
      const callerCtx = makeToolContext(callerAgent, harness.paseo) as never;

      // 1. Zero candidates -> auto_backfilled_empty + sequential fan-out shares ONE caller task P
      const fan1 = (await delegateTool.execute(
        { botId: botB.id, task: "Audit nginx config", mode: "async" },
        callerCtx,
      )) as {
        isError?: boolean;
        structuredContent: {
          delegationId: string;
          taskId: string;
          callerTaskId: string;
          callerTaskResolution: string;
        };
      };
      expect(fan1.isError).not.toBe(true);
      expect(fan1.structuredContent.callerTaskResolution).toBe("auto_backfilled_empty");
      const pTaskId = fan1.structuredContent.callerTaskId;
      const pTask = memoryStore.getTask(pTaskId)!;
      expect(pTask.autoCreated).toBe(true);
      expect(pTask.autoCreateSource).toBe("delegation_caller_backfill");
      expect(pTask.status).toBe("in_progress");
      expect(memoryStore.getDelegation(fan1.structuredContent.delegationId)?.callerThreadId).toBe(
        callerThread.threadId,
      );
      expect(memoryStore.getDelegation(fan1.structuredContent.delegationId)?.callerTaskId).toBe(
        pTaskId,
      );
      const pLinks = memoryStore.listTaskLinks(pTaskId);
      expect(
        pLinks.some(
          (l) =>
            l.kind === "thread" && l.targetId === callerThread.threadId && l.relation === "origin",
        ),
      ).toBe(true);
      expect(
        pLinks.some(
          (l) =>
            l.kind === "delegation" &&
            l.targetId === fan1.structuredContent.delegationId &&
            l.relation === "delegates",
        ),
      ).toBe(true);

      const fan2 = (await delegateTool.execute(
        { botId: botC.id, task: "Audit firewall rules", mode: "async" },
        callerCtx,
      )) as {
        isError?: boolean;
        structuredContent: {
          delegationId: string;
          taskId: string;
          callerTaskId: string;
          callerTaskResolution: string;
        };
      };
      expect(fan2.isError).not.toBe(true);
      expect(fan2.structuredContent.callerTaskResolution).toBe("matched_current_turn");
      expect(fan2.structuredContent.callerTaskId).toBe(pTaskId);
      expect(memoryStore.getTask(fan1.structuredContent.taskId)?.rootTaskId).toBe(pTask.rootTaskId);
      expect(memoryStore.getTask(fan2.structuredContent.taskId)?.rootTaskId).toBe(pTask.rootTaskId);

      // 60s duplicate retry on Bot B without taskId reuses target child task row downstream of bot_busy
      const fan1Del = memoryStore.getDelegation(fan1.structuredContent.delegationId)!;
      // Busy while running -> rejected by bot_busy (never bypasses guard!)
      const busyRetry = (await delegateTool.execute(
        { botId: botB.id, task: "Audit nginx config", mode: "async" },
        callerCtx,
      )) as { isError?: boolean; structuredContent?: { errorCode?: string } };
      expect(busyRetry.isError).toBe(true);
      expect(busyRetry.structuredContent?.errorCode).toBe("bot_busy");

      // Settle fan1 -> retry within 60s reuses existing taskId; new_thread bypasses dedup
      await localCoord.handleBotTurnAfter({
        botAgentId: fan1Del.botAgentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "nginx ok",
        paseo: harness.paseo,
      });
      // Backfilled P MUST remain in_progress (never auto-closed to done)
      expect(memoryStore.getTask(pTaskId)?.status).toBe("in_progress");

      const dedupRetry = (await delegateTool.execute(
        { botId: botB.id, task: "Audit   nginx config", mode: "async" },
        callerCtx,
      )) as {
        isError?: boolean;
        structuredContent: { delegationId: string; taskId: string; taskAutoCreated: boolean };
      };
      expect(dedupRetry.isError).not.toBe(true);
      expect(dedupRetry.structuredContent.taskId).toBe(fan1.structuredContent.taskId);
      expect(dedupRetry.structuredContent.taskAutoCreated).toBe(false);
      expect(dedupRetry.structuredContent.delegationId).not.toBe(
        fan1.structuredContent.delegationId,
      );

      const newThreadBypass = (await delegateTool.execute(
        { botId: botB.id, task: "Audit nginx config", threadMode: "new_thread", mode: "async" },
        callerCtx,
      )) as {
        isError?: boolean;
        structuredContent: { taskId: string; taskAutoCreated: boolean };
      };
      expect(newThreadBypass.isError).not.toBe(true);
      expect(newThreadBypass.structuredContent.taskId).not.toBe(fan1.structuredContent.taskId);
      expect(newThreadBypass.structuredContent.taskAutoCreated).toBe(true);

      // 2. Follow-up on terminal target task reopens with { reopen: true, delegationId }
      //    and revives tasks_completed ancestor thread while keeping user-archived thread closed
      const ancestorTaskCompleted = memoryStore.createTask({
        title: "Completed Ancestor",
        ownerBotId: callerBot.id,
        status: "done",
      });
      const childTermTask = memoryStore.createTask({
        title: "Terminal Child",
        parentTaskId: ancestorTaskCompleted.taskId,
        ownerBotId: botB.id,
        requesterKind: "bot",
        requesterId: `bot:${callerBot.id}`,
        status: "done",
      });
      memoryStore.upsertThread({
        threadId: "thr_anc_tc",
        botId: callerBot.id,
        agentId: "ag_anc_tc",
        title: "TC Ancestor",
        isPrimary: false,
        createdByMemberId: "jerry",
        kind: "human",
        archivedAt: "2026-12-20T00:00:00.000Z",
        archivedReason: "tasks_completed",
        createdAt: "2026-12-19T00:00:00.000Z",
        lastActivityAt: "2026-12-19T01:00:00.000Z",
      });
      memoryStore.upsertThread({
        threadId: "thr_anc_user",
        botId: callerBot.id,
        agentId: "ag_anc_user",
        title: "User Archived Ancestor",
        isPrimary: false,
        createdByMemberId: "jerry",
        kind: "human",
        archivedAt: "2026-12-20T00:00:00.000Z",
        archivedReason: "user",
        createdAt: "2026-12-19T00:00:00.000Z",
        lastActivityAt: "2026-12-19T01:00:00.000Z",
      });
      memoryStore.addTaskLink({
        taskId: ancestorTaskCompleted.taskId,
        kind: "thread",
        targetId: "thr_anc_tc",
        targetBotId: callerBot.id,
        relation: "origin",
      });
      memoryStore.addTaskLink({
        taskId: ancestorTaskCompleted.taskId,
        kind: "thread",
        targetId: "thr_anc_user",
        targetBotId: callerBot.id,
        relation: "origin",
      });

      reopenedThreadCalls.length = 0;
      const reopenRes = (await delegateTool.execute(
        {
          botId: botB.id,
          task: "Rework terminal child",
          taskId: childTermTask.taskId,
          mode: "async",
        },
        callerCtx,
      )) as { isError?: boolean; structuredContent: { delegationId: string; taskId: string } };
      expect(reopenRes.isError).not.toBe(true);
      expect(reopenRes.structuredContent.taskId).toBe(childTermTask.taskId);
      expect(memoryStore.getTask(childTermTask.taskId)?.status).toBe("in_progress");
      const reopenEvent = memoryStore
        .listTaskEvents(childTermTask.taskId, 20)
        .find((e) => e.eventKind === "status_changed" && e.detailJson?.includes('"reopen":true'));
      expect(reopenEvent?.detailJson).toContain(reopenRes.structuredContent.delegationId);
      expect(memoryStore.getThread("thr_anc_tc")?.archivedAt).toBeNull();
      expect(memoryStore.getThread("thr_anc_user")?.archivedReason).toBe("user");

      // Busy guard prevents reopening a terminal task when the target thread is already running
      const reopenBusyRes = (await delegateTool.execute(
        {
          botId: botB.id,
          task: "Should fail busy",
          taskId: childTermTask.taskId,
          mode: "async",
        },
        callerCtx,
      )) as { isError?: boolean; structuredContent?: { errorCode?: string } };
      expect(reopenBusyRes.isError).toBe(true);
      expect(reopenBusyRes.structuredContent?.errorCode).toBe("bot_busy");

      // 3. Multi-active ambiguous thread without C_turn -> auto_backfilled_ambiguous
      //    and ambiguousCandidateTaskIds excludes another bot's active task on the same thread!
      localCoord.clearTurnMutatedTasks(callerAgent.id);
      const foreignTask = memoryStore.createTask({
        title: "Other bot task on same thread",
        ownerBotId: botOther.id,
        sourceThreadId: callerThread.threadId,
        status: "in_progress",
      });
      const callerCand1 = memoryStore.createTask({
        title: "Caller cand 1",
        ownerBotId: callerBot.id,
        sourceThreadId: callerThread.threadId,
        status: "in_progress",
      });
      // pTaskId is already active in callerThread -> >= 2 candidates owned by callerBot
      const ambigRes = (await delegateTool.execute(
        { botId: botC.id, task: "Ambiguous check", mode: "async" },
        callerCtx,
      )) as {
        isError?: boolean;
        text: string;
        structuredContent: {
          callerTaskId: string;
          callerTaskResolution: string;
          ambiguousCandidateTaskIds?: string[];
          reparentHint?: string;
        };
      };
      expect(ambigRes.isError).not.toBe(true);
      expect(ambigRes.structuredContent.callerTaskResolution).toBe("auto_backfilled_ambiguous");
      expect(ambigRes.structuredContent.callerTaskId).not.toBe(pTaskId);
      expect(ambigRes.structuredContent.callerTaskId).not.toBe(callerCand1.taskId);
      expect(ambigRes.structuredContent.ambiguousCandidateTaskIds).toContain(callerCand1.taskId);
      expect(ambigRes.structuredContent.ambiguousCandidateTaskIds).not.toContain(
        foreignTask.taskId,
      );
      expect(ambigRes.text).toContain("bot_task_update");
      expect(ambigRes.structuredContent.reparentHint).toContain(
        ambigRes.structuredContent.callerTaskId,
      );

      // 4. Turn mutation tracking picks unique C_turn even with multiple active tasks,
      //    and satisfies all 4 cleanup paths (normal turn end, TTL 30m expiry, release/archive, abort)
      const nowBase = Date.now();
      localCoord.beginTurnMutatedTaskTracking(callerAgent.id, nowBase);
      await taskService.updateTaskForBotTool({
        callerBot,
        taskId: callerCand1.taskId,
        summary: "Updated this turn",
        callerAgentId: callerAgent.id,
        paseo: harness.paseo,
      });
      expect(
        localCoord.getTurnMutatedTaskIds(callerAgent.id, nowBase + 1_000).has(callerCand1.taskId),
      ).toBe(true);

      const cTurnRes = (await delegateTool.execute(
        { botId: botC.id, task: "Uses current turn task", threadMode: "new_thread", mode: "async" },
        callerCtx,
      )) as {
        isError?: boolean;
        structuredContent: { callerTaskId: string; callerTaskResolution: string };
      };
      expect(cTurnRes.isError).not.toBe(true);
      expect(cTurnRes.structuredContent.callerTaskResolution).toBe("matched_current_turn");
      expect(cTurnRes.structuredContent.callerTaskId).toBe(callerCand1.taskId);

      // TTL 30m expiry lazy cleanup
      localCoord.beginTurnMutatedTaskTracking("ag_ttl_test", nowBase);
      localCoord.recordTurnMutatedTask("ag_ttl_test", "tsk_ttl_1", nowBase + 5_000);
      expect(
        localCoord.getTurnMutatedTaskIds("ag_ttl_test", nowBase + 29 * 60_000).has("tsk_ttl_1"),
      ).toBe(true);
      expect(localCoord.getTurnMutatedTaskIds("ag_ttl_test", nowBase + 31 * 60_000).size).toBe(0);

      // Normal turn-after cleanup & close/archive cleanup
      localCoord.recordTurnMutatedTask(callerAgent.id, "tsk_clear_after", nowBase);
      await localCoord.handleBotTurnAfter({
        botAgentId: callerAgent.id,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "done",
        paseo: harness.paseo,
      });
      expect(localCoord.getTurnMutatedTaskIds(callerAgent.id).size).toBe(0);

      localCoord.recordTurnMutatedTask("ag_release_test", "tsk_rel_1", nowBase);
      localCoord.releaseAgentRuntimeState("ag_release_test");
      expect(localCoord.getTurnMutatedTaskIds("ag_release_test").size).toBe(0);

      // Single active task resolution on a fresh thread
      memoryStore.upsertThread({
        threadId: "thr_single_active",
        botId: callerBot.id,
        agentId: "ag_single_active",
        title: "Single active thread",
        isPrimary: false,
        createdByMemberId: "jerry",
        kind: "human",
        createdAt: "2026-12-21T00:00:00.000Z",
        lastActivityAt: "2026-12-21T00:00:00.000Z",
      });
      const singleTask = memoryStore.createTask({
        title: "Only active task",
        ownerBotId: callerBot.id,
        sourceThreadId: "thr_single_active",
        status: "in_progress",
      });
      const singleAgent = {
        ...callerAgent,
        id: "ag_single_active",
        metadata: {
          ...(callerAgent.metadata as Record<string, unknown>),
          "team-collab.bot-thread-id": "thr_single_active",
        },
      };
      const singleRes = (await delegateTool.execute(
        { botId: botC.id, task: "Single active delegate", threadMode: "new_thread", mode: "async" },
        makeToolContext(singleAgent as never, harness.paseo) as never,
      )) as {
        isError?: boolean;
        structuredContent: { callerTaskId: string; callerTaskResolution: string };
      };
      expect(singleRes.isError).not.toBe(true);
      expect(singleRes.structuredContent.callerTaskResolution).toBe("matched_single_active");
      expect(singleRes.structuredContent.callerTaskId).toBe(singleTask.taskId);
    } finally {
      localCoord.dispose();
    }
  });

  it("propagates isCallerInDelegationThread from human vs delegation caller threads in team_bot_delegate", async () => {
    const harness = createMockPaseoHarness();
    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    const localCoord = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      botTaskService: taskService,
      getScheduler: () => scheduler,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
      planGateTimeoutMs: 50,
    });

    try {
      const ctoBot = (
        await runtime.createBot(
          {
            id: "cto-91cc85",
            name: "CTO",
            templateId: "ops",
            scope: "team",
            teamSlug: "core",
            actorMemberId: "jerry",
          },
          harness.paseo,
        )
      ).summary.bot;
      const workerBot = (
        await runtime.createBot(
          {
            id: "bot-1d4ae3",
            name: "Worker",
            templateId: "ops",
            scope: "team",
            teamSlug: "core",
            actorMemberId: "jerry",
          },
          harness.paseo,
        )
      ).summary.bot;
      const coordBot = (
        await runtime.createBot(
          {
            id: "lark-c8a5d3",
            name: "Coordinator",
            templateId: "conductor",
            scope: "personal",
            actorMemberId: "jerry",
            allowedDelegateBotIds: [ctoBot.id, workerBot.id],
          },
          harness.paseo,
        )
      ).summary.bot;

      const rootTask = memoryStore.createTask({
        title: "Coordinator root",
        ownerBotId: ctoBot.id,
        requesterKind: "bot",
        requesterId: `bot:${coordBot.id}`,
        status: "in_progress",
      });

      const humanThread = memoryStore.listThreads(coordBot.id)[0]!;
      const humanAgent = harness.agents.get(humanThread.agentId)!;
      const openCaller = await localCoord.handleManagedBotOpenBefore(
        {
          request: {
            agentId: humanAgent.id,
            workspaceId: null,
            cwd: humanAgent.cwd,
            reason: "resume",
            purpose: "interactive",
            title: humanAgent.title,
            background: false,
            labels: humanAgent.labels,
            metadata: humanAgent.metadata,
            tools: [],
            env: {},
            mcpServers: {},
            capabilities: { tools: true },
          },
        } as never,
        undefined,
        { paseo: harness.paseo } as never,
      );
      const delegateTool = openCaller!.tools!.find((t) => t.name === "team_bot_delegate")!;

      // Human caller thread propagates isCallerInDelegationThread: false
      const ctoRes = (await delegateTool.execute(
        {
          botId: ctoBot.id,
          task: "Subtask for CTO",
          parentTaskId: rootTask.taskId,
          mode: "async",
        },
        makeToolContext(humanAgent, harness.paseo) as never,
      )) as { isError?: boolean; structuredContent: { delegationId: string; taskId: string } };
      expect(ctoRes.isError).not.toBe(true);
      const ctoDel = memoryStore.getDelegation(ctoRes.structuredContent.delegationId)!;
      expect(ctoDel.depth).toBe(1);
      expect(ctoDel.delegationChain).toEqual([coordBot.id, ctoBot.id]);
      expect(memoryStore.getTask(ctoRes.structuredContent.taskId)?.parentTaskId).toBe(
        rootTask.taskId,
      );

      const workerRes = (await delegateTool.execute(
        {
          botId: workerBot.id,
          task: "Subtask for worker",
          parentTaskId: rootTask.taskId,
          mode: "async",
        },
        makeToolContext(humanAgent, harness.paseo) as never,
      )) as { isError?: boolean; structuredContent: { delegationId: string } };
      expect(workerRes.isError).not.toBe(true);
      const workerDel = memoryStore.getDelegation(workerRes.structuredContent.delegationId)!;
      expect(workerDel.depth).toBe(1);
      expect(workerDel.delegationChain).toEqual([coordBot.id, workerBot.id]);

      // Delegation caller thread propagates isCallerInDelegationThread: true
      memoryStore.upsertThread({
        threadId: "thr_del_coord_cycle",
        botId: coordBot.id,
        agentId: "ag_coord_del_cycle",
        title: "Delegate · coord cycle check",
        isPrimary: false,
        createdByMemberId: "jerry",
        kind: "delegation",
        createdAt: "2026-12-22T00:00:00.000Z",
        lastActivityAt: "2026-12-22T00:00:00.000Z",
      });
      const delAgent: MockAgentState = {
        ...humanAgent,
        id: "ag_coord_del_cycle",
        metadata: {
          ...humanAgent.metadata,
          "team-collab.bot-thread-id": "thr_del_coord_cycle",
        },
      };
      harness.registerAgent(delAgent);

      const delCycleRes = (await delegateTool.execute(
        {
          botId: ctoBot.id,
          task: "Cycle from delegation thread",
          parentTaskId: rootTask.taskId,
          mode: "async",
        },
        makeToolContext(delAgent, harness.paseo) as never,
      )) as { isError?: boolean; structuredContent?: { errorCode?: string } };
      expect(delCycleRes.isError).toBe(true);
      expect(delCycleRes.structuredContent?.errorCode).toBe("cycle_detected");
    } finally {
      localCoord.dispose();
    }
  });

  it("auto-completes delegation wrapper tasks on completed settlement with audit & milestone dedup, and skips on guards/timeout/failures", async () => {
    const harness = createMockPaseoHarness();
    const ledger = new UsageLedger({
      dataDir: path.join(tmpDir, "usage-autocomp"),
      getRetentionDays: () => 30,
      getAuditRetentionDays: () => 90,
    });
    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    taskService.setUsageLedger(ledger);
    const localCoord = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      botTaskService: taskService,
      getScheduler: () => scheduler,
      usageLedger: ledger,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    taskService.setDelegationTaskTransitionHook(async (params) => {
      await localCoord.handleDelegatedTaskStatusChanged({
        ...params,
        paseo: params.paseo as PluginHookContext["paseo"] | null | undefined,
      });
    });

    try {
      const bot = (
        await runtime.createBot(
          {
            id: "auto-done-bot",
            name: "Auto Done Bot",
            templateId: "ops",
            scope: "team",
            teamSlug: "core",
            actorMemberId: "jerry",
          },
          harness.paseo,
        )
      ).summary.bot;
      const callerId = "ag_auto_done_caller";
      harness.registerAgent({
        id: callerId,
        workspaceId: "ws_app",
        cwd: "/repos/paseo-app",
        title: "Auto Done Caller",
        status: "idle",
        labels: {},
        metadata: { [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER_META },
        pendingPermissions: [],
      });

      const seedWrapperDel = async (
        id: string,
        opts?: {
          autoCreated?: boolean;
          autoCreateSource?: "delegation" | "delegation_caller_backfill" | null;
          taskStatus?: "pending" | "in_progress" | "waiting" | "blocked";
          intent?: "task" | "review_changes";
          createdAt?: string;
        },
      ) => {
        const thr = await runtime.ensureDelegationThread({
          bot,
          callerAgentId: callerId,
          callerTitle: "Auto Done Caller",
          taskSummary: `Task ${id}`,
          actorMemberId: "jerry",
          threadMode: "new_thread",
          paseo: harness.paseo,
        });
        const task = memoryStore.createTask({
          title: `Wrapper ${id}`,
          ownerBotId: bot.id,
          status: opts?.taskStatus ?? "in_progress",
          sourceThreadId: thr.threadId,
          autoCreated: opts?.autoCreated ?? true,
          autoCreateSource:
            opts?.autoCreateSource !== undefined ? opts.autoCreateSource : "delegation",
        });
        const createdAt = opts?.createdAt ?? "2026-12-23T06:00:00.000Z";
        const del = memoryStore.createDelegation({
          delegationId: id,
          callerAgentId: callerId,
          callerWorkspaceId: "ws_app",
          callerTitle: "Auto Done Caller",
          botId: bot.id,
          botName: bot.name,
          botThreadId: thr.threadId,
          botAgentId: thr.agentId,
          actorMemberId: "jerry",
          taskSummary: `Task ${id}`,
          intent: opts?.intent ?? "task",
          mode: "async",
          status: "running",
          verdict: null,
          resultSummary: null,
          callbackDelivered: false,
          taskId: task.taskId,
          createdAt,
          updatedAt: createdAt,
          completedAt: null,
        });
        return { thr, task, del };
      };

      // 1. Normal completed (no verdict) -> auto-done, eventActorId='delegation-settlement', audit, stamped 'done', no duplicate [Bot Task Update]
      const cNull = await seedWrapperDel("del_ad_null");
      await localCoord.handleBotTurnAfter({
        botAgentId: cNull.thr.agentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Completed cleanly",
        paseo: harness.paseo,
      });
      expect(memoryStore.getTask(cNull.task.taskId)?.status).toBe("done");
      expect(memoryStore.getDelegation("del_ad_null")?.lastNotifiedTaskStatus).toBe("done");
      const nullEvents = memoryStore.listTaskEvents(cNull.task.taskId);
      expect(
        nullEvents.some(
          (e) =>
            e.eventKind === "status_changed" &&
            e.actorKind === "system" &&
            e.actorId === "delegation-settlement" &&
            e.toStatus === "done",
        ),
      ).toBe(true);
      expect(
        harness.sentMessages.filter(
          (m) => m.agentId === callerId && m.text.includes("[Bot Task Update"),
        ),
      ).toHaveLength(0);

      // 2. APPROVE verdict -> auto-done
      const cApprove = await seedWrapperDel("del_ad_approve", { intent: "review_changes" });
      await localCoord.handleBotTurnAfter({
        botAgentId: cApprove.thr.agentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Looks good.\nVERDICT: APPROVE",
        paseo: harness.paseo,
      });
      expect(memoryStore.getTask(cApprove.task.taskId)?.status).toBe("done");
      const audits = ledger.queryAuditEvents({ limit: 50 }).events;
      expect(audits.filter((a) => a.action === "bot.task.delegation_auto_done")).toHaveLength(2);

      // 3. REVISE and ESCALATE_TO_USER stay in_progress
      const cRevise = await seedWrapperDel("del_ad_revise", { intent: "review_changes" });
      await localCoord.handleBotTurnAfter({
        botAgentId: cRevise.thr.agentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Fix race.\nVERDICT: REVISE",
        paseo: harness.paseo,
      });
      expect(memoryStore.getTask(cRevise.task.taskId)?.status).toBe("in_progress");

      const cEsc = await seedWrapperDel("del_ad_escalate", { intent: "review_changes" });
      await localCoord.handleBotTurnAfter({
        botAgentId: cEsc.thr.agentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Need owner call.\nVERDICT: ESCALATE_TO_USER",
        paseo: harness.paseo,
      });
      expect(memoryStore.getTask(cEsc.task.taskId)?.status).toBe("in_progress");

      // 4. Bot-changed statuses (waiting/blocked/pending) preserved
      for (const st of ["waiting", "blocked", "pending"] as const) {
        const cSt = await seedWrapperDel(`del_ad_st_${st}`, { taskStatus: st });
        await localCoord.handleBotTurnAfter({
          botAgentId: cSt.thr.agentId,
          outcomeKind: "completed",
          stopKind: "completed",
          asksUser: false,
          resultText: "Done turn",
          paseo: harness.paseo,
        });
        expect(memoryStore.getTask(cSt.task.taskId)?.status).toBe(st);
      }

      // 5. Manual task & delegation_caller_backfill stay in_progress
      const cManual = await seedWrapperDel("del_ad_manual", {
        autoCreated: false,
        autoCreateSource: null,
      });
      await localCoord.handleBotTurnAfter({
        botAgentId: cManual.thr.agentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Done turn",
        paseo: harness.paseo,
      });
      expect(memoryStore.getTask(cManual.task.taskId)?.status).toBe("in_progress");

      const cBackfill = await seedWrapperDel("del_ad_backfill", {
        autoCreated: true,
        autoCreateSource: "delegation_caller_backfill",
      });
      await localCoord.handleBotTurnAfter({
        botAgentId: cBackfill.thr.agentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Done turn",
        paseo: harness.paseo,
      });
      expect(memoryStore.getTask(cBackfill.task.taskId)?.status).toBe("in_progress");

      // 6. Active child task, active sibling delegation, running dispatch, active exec link, fail-closed liveMap
      const cChild = await seedWrapperDel("del_ad_child");
      memoryStore.createTask({
        title: "Active child",
        parentTaskId: cChild.task.taskId,
        ownerBotId: bot.id,
        status: "in_progress",
      });
      await localCoord.handleBotTurnAfter({
        botAgentId: cChild.thr.agentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Done",
        paseo: harness.paseo,
      });
      expect(memoryStore.getTask(cChild.task.taskId)?.status).toBe("in_progress");

      const cSib = await seedWrapperDel("del_ad_sib");
      memoryStore.createDelegation({
        ...cSib.del,
        delegationId: "del_ad_sib_active",
        status: "running",
      });
      await localCoord.handleBotTurnAfter({
        botAgentId: cSib.thr.agentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Done",
        paseo: harness.paseo,
      });
      expect(memoryStore.getTask(cSib.task.taskId)?.status).toBe("in_progress");

      const cDsp = await seedWrapperDel("del_ad_dsp");
      memoryStore.createBotDispatch({
        sourceBotId: bot.id,
        sourceThreadId: cDsp.thr.threadId,
        targetAgentId: "ag_dsp_running_non_notify",
        workspaceId: "ws_app",
        action: "create",
        notifyOnComplete: false,
        promptPreview: "Background worker",
      });
      await localCoord.handleBotTurnAfter({
        botAgentId: cDsp.thr.agentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Done",
        paseo: harness.paseo,
      });
      expect(memoryStore.getTask(cDsp.task.taskId)?.status).toBe("in_progress");

      // Fail-closed when agents.list fails (liveMap === null)
      const cFailList = await seedWrapperDel("del_ad_live_fail");
      const failingListPaseo = {
        ...harness.paseo,
        agents: {
          ...harness.paseo.agents,
          list: async () => {
            throw new Error("agents.list down");
          },
        },
      };
      await localCoord.handleBotTurnAfter({
        botAgentId: cFailList.thr.agentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Done",
        paseo: failingListPaseo as never,
      });
      expect(memoryStore.getTask(cFailList.task.taskId)?.status).toBe("in_progress");

      // Fail-closed when executes agent link exists and paseo has no agents.list
      const cExecNoList = await seedWrapperDel("del_ad_exec_nolist");
      memoryStore.addTaskLink({
        taskId: cExecNoList.task.taskId,
        kind: "agent",
        targetId: "ag_exec_unknown",
        relation: "executes",
      });
      const noListPaseo = {
        agents: { ref: harness.paseo.agents.ref },
      };
      await localCoord.handleBotTurnAfter({
        botAgentId: cExecNoList.thr.agentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Done",
        paseo: noListPaseo as never,
      });
      expect(memoryStore.getTask(cExecNoList.task.taskId)?.status).toBe("in_progress");

      // 7. Failed, canceled, and 2h timeout sweep do NOT auto-complete
      const cFail = await seedWrapperDel("del_ad_failed");
      await localCoord.handleBotTurnAfter({
        botAgentId: cFail.thr.agentId,
        outcomeKind: "failed",
        stopKind: "error",
        asksUser: false,
        resultText: "Boom",
        paseo: harness.paseo,
      });
      expect(memoryStore.getTask(cFail.task.taskId)?.status).toBe("in_progress");

      const cCancel = await seedWrapperDel("del_ad_canceled");
      await localCoord.handleBotTurnAfter({
        botAgentId: cCancel.thr.agentId,
        outcomeKind: "canceled",
        stopKind: "canceled",
        asksUser: false,
        resultText: "Stopped",
        paseo: harness.paseo,
      });
      expect(memoryStore.getTask(cCancel.task.taskId)?.status).toBe("in_progress");

      const cTimeout = await seedWrapperDel("del_ad_timeout", {
        createdAt: "2026-12-23T01:00:00.000Z",
      });
      harness.agents.get(cTimeout.thr.agentId)!.status = "running";
      await localCoord.sweepActiveDelegations(
        harness.paseo,
        Date.parse("2026-12-23T04:00:00.000Z"),
      );
      const adTimeoutDel = memoryStore.getDelegation("del_ad_timeout")!;
      expect(adTimeoutDel.outcomeKind).toBe("timeout");
      expect(adTimeoutDel.resultSummary).not.toMatch(/^TIMEOUT:/);
      expect(memoryStore.getTask(cTimeout.task.taskId)?.status).toBe("in_progress");
    } finally {
      taskService.setDelegationTaskTransitionHook(null);
      localCoord.dispose();
      ledger.close();
    }
  });

  it("supports trackTask=false notifications without creating wrapper/backfill tasks, rejects conflicting options, and excludes del_nt_* orphans", async () => {
    const harness = createMockPaseoHarness();
    const ledger = new UsageLedger({
      dataDir: path.join(tmpDir, "usage-trackfalse"),
      getRetentionDays: () => 30,
      getAuditRetentionDays: () => 90,
    });
    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    const localCoord = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      botTaskService: taskService,
      getScheduler: () => scheduler,
      usageLedger: ledger,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    try {
      const botA = (
        await runtime.createBot(
          {
            id: "nt-bot-a",
            name: "Notice Caller",
            templateId: "conductor",
            scope: "team",
            teamSlug: "core",
            actorMemberId: "jerry",
            allowedDelegateBotIds: ["nt-bot-b"],
          },
          harness.paseo,
        )
      ).summary.bot;
      const botB = (
        await runtime.createBot(
          {
            id: "nt-bot-b",
            name: "Notice Target",
            templateId: "ops",
            scope: "team",
            teamSlug: "core",
            actorMemberId: "jerry",
          },
          harness.paseo,
        )
      ).summary.bot;

      const thrA = memoryStore.listThreads(botA.id)[0]!;
      const agentA = harness.agents.get(thrA.agentId)!;
      const openedA = await localCoord.handleManagedBotOpenBefore(
        {
          request: {
            agentId: agentA.id,
            workspaceId: null,
            cwd: agentA.cwd,
            reason: "resume",
            purpose: "interactive",
            title: agentA.title,
            background: false,
            labels: agentA.labels,
            metadata: agentA.metadata,
            tools: [],
            env: {},
            mcpServers: {},
            capabilities: { tools: true },
          },
        } as never,
        undefined,
        { paseo: harness.paseo } as never,
      );
      const delegateTool = openedA!.tools!.find((t) => t.name === "team_bot_delegate")!;
      const ctx = makeToolContext(agentA, harness.paseo) as never;
      const tasksBefore = memoryStore.listTasks({ includeClosed: true, limit: 50 }).totalCount;

      // Conflicting taskId / parentTaskId / threadMode="per_task" rejected before creating threads
      const threadsBefore = memoryStore.listThreads(botB.id).length;
      const errTaskId = (await delegateTool.execute(
        { botId: botB.id, task: "Ping", taskId: "tsk_conflict_1", trackTask: false, mode: "async" },
        ctx,
      )) as { isError?: boolean; structuredContent?: { errorCode?: string } };
      expect(errTaskId.isError).toBe(true);
      expect(errTaskId.structuredContent?.errorCode).toBe("invalid_arguments");

      const errParent = (await delegateTool.execute(
        {
          botId: botB.id,
          task: "Ping",
          parentTaskId: "tsk_conflict_2",
          trackTask: false,
          mode: "async",
        },
        ctx,
      )) as { isError?: boolean; structuredContent?: { errorCode?: string } };
      expect(errParent.isError).toBe(true);
      expect(errParent.structuredContent?.errorCode).toBe("invalid_arguments");

      const errPerTask = (await delegateTool.execute(
        {
          botId: botB.id,
          task: "Ping",
          threadMode: "per_task",
          trackTask: false,
          mode: "async",
        },
        ctx,
      )) as { isError?: boolean; structuredContent?: { errorCode?: string } };
      expect(errPerTask.isError).toBe(true);
      expect(errPerTask.structuredContent?.errorCode).toBe("invalid_arguments");
      expect(memoryStore.listThreads(botB.id)).toHaveLength(threadsBefore);

      // Valid trackTask=false with Bot->Bot threadMode="auto" resolves to reuse_caller, del_nt_* prefix, zero tasks created
      const okRes = (await delegateTool.execute(
        { botId: botB.id, task: "Batch close notice", trackTask: false, mode: "async" },
        ctx,
      )) as {
        isError?: boolean;
        structuredContent: Record<string, unknown>;
      };
      expect(okRes.isError).not.toBe(true);
      expect(okRes.structuredContent.trackTask).toBe(false);
      expect(okRes.structuredContent.threadMode).toBe("reuse_caller");
      expect(okRes.structuredContent.taskId).toBeUndefined();
      expect(okRes.structuredContent.taskAutoCreated).toBeUndefined();
      expect(String(okRes.structuredContent.delegationId)).toMatch(/^del_nt_/);
      expect(memoryStore.listTasks({ includeClosed: true, limit: 50 }).totalCount).toBe(
        tasksBefore,
      );
      expect(memoryStore.listOrphanDelegationsByCallerBotId(botA.id)).toEqual([]);

      const dispatchAudit = ledger
        .queryAuditEvents({ limit: 20 })
        .events.find((e) => e.action === "bot.delegation.dispatch");
      expect(JSON.parse(dispatchAudit?.detail ?? "{}")).toMatchObject({ trackTask: false });

      // Complete notification delegation -> callback delivers cleanly without auto-complete issues
      const del = memoryStore.getDelegation(String(okRes.structuredContent.delegationId))!;
      await localCoord.handleBotTurnAfter({
        botAgentId: del.botAgentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Acknowledged",
        paseo: harness.paseo,
      });
      expect(memoryStore.getDelegation(del.delegationId)?.status).toBe("completed");
      expect(memoryStore.listTasks({ includeClosed: true, limit: 50 }).totalCount).toBe(
        tasksBefore,
      );
    } finally {
      localCoord.dispose();
      ledger.close();
    }
  });

  it("backfills canonical GitHub/Gitea PR links on delegation completion and appends a 1-line bot_task_update reminder for missing callerTaskId PRs", async () => {
    const harness = createMockPaseoHarness();
    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    const localCoord = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      botTaskService: taskService,
      getScheduler: () => scheduler,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    try {
      const callerBot = (
        await runtime.createBot(
          {
            id: "pr-caller-bot",
            name: "PR Caller",
            templateId: "conductor",
            scope: "team",
            teamSlug: "core",
            actorMemberId: "jerry",
            allowedDelegateBotIds: ["pr-worker-bot"],
          },
          harness.paseo,
        )
      ).summary.bot;
      const workerBot = (
        await runtime.createBot(
          {
            id: "pr-worker-bot",
            name: "PR Worker",
            templateId: "ops",
            scope: "team",
            teamSlug: "core",
            actorMemberId: "jerry",
          },
          harness.paseo,
        )
      ).summary.bot;

      const callerThr = memoryStore.listThreads(callerBot.id)[0]!;
      const callerAgent = harness.agents.get(callerThr.agentId)!;
      const callerTask = memoryStore.createTask({
        title: "Umbrella PR Task",
        ownerBotId: callerBot.id,
        sourceThreadId: callerThr.threadId,
        status: "waiting",
      });

      const openedCaller = await localCoord.handleManagedBotOpenBefore(
        {
          request: {
            agentId: callerAgent.id,
            workspaceId: null,
            cwd: callerAgent.cwd,
            reason: "resume",
            purpose: "interactive",
            title: callerAgent.title,
            background: false,
            labels: callerAgent.labels,
            metadata: callerAgent.metadata,
            tools: [],
            env: {},
            mcpServers: {},
            capabilities: { tools: true },
          },
        } as never,
        undefined,
        { paseo: harness.paseo } as never,
      );
      const delegateTool = openedCaller!.tools!.find((t) => t.name === "team_bot_delegate")!;
      const callerCtx = makeToolContext(callerAgent, harness.paseo) as never;

      // 1. Async path: backfills valid GitHub/Gitea PR URLs (ignoring placeholders & GitLab), reminds caller in [Bot Result] only
      const asyncRes = (await delegateTool.execute(
        {
          botId: workerBot.id,
          task: "Open PRs",
          parentTaskId: callerTask.taskId,
          mode: "async",
        },
        callerCtx,
      )) as { structuredContent: { delegationId: string; taskId: string } };
      const asyncDel = memoryStore.getDelegation(asyncRes.structuredContent.delegationId)!;
      const resultText = [
        "Opened https://github.com/acme/web/pull/91.",
        "Also https://gitea.corp.io/team/api/pulls/42，",
        "Duplicate https://github.com/acme/web/pull/91",
        "Ignore https://example.com/acme/web/pull/1",
        "Ignore https://github.com/your-org/my-repo/pull/2",
        "Ignore https://github.com/owner/repo/pull/3",
        "Ignore https://gitlab.com/acme/svc/-/merge_requests/4",
      ].join("\n");
      await localCoord.handleBotTurnAfter({
        botAgentId: asyncDel.botAgentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText,
        paseo: harness.paseo,
      });

      const targetPrs = memoryStore.listTaskDeliverables(asyncRes.structuredContent.taskId);
      expect(targetPrs.map((d) => d.ref)).toEqual([
        "https://github.com/acme/web/pull/91",
        "https://gitea.corp.io/team/api/pulls/42",
      ]);
      expect(targetPrs.every((d) => d.createdBy === `delegation:${asyncDel.delegationId}`)).toBe(
        true,
      );
      expect(memoryStore.getDelegation(asyncDel.delegationId)?.resultSummary).not.toContain(
        "PR Link Reminder:",
      );
      const asyncCb = harness.sentMessages.find(
        (m) => m.agentId === callerAgent.id && m.text.includes(asyncDel.delegationId),
      );
      expect(asyncCb?.text).toContain("PR Link Reminder:");
      expect(asyncCb?.text).toContain(`bot_task_update(taskId="${callerTask.taskId}"`);

      // 2. Sync path: returns PR Link Reminder inline, keeps structuredContent.resultSummary clean
      const syncPromise = delegateTool.execute(
        {
          botId: workerBot.id,
          task: "Open PR #92",
          parentTaskId: callerTask.taskId,
          mode: "sync",
          timeoutSec: 10,
        },
        callerCtx,
      ) as Promise<{
        text: string;
        structuredContent: { delegationId: string; resultSummary: string; prLinkReminder?: string };
      }>;
      await vi.waitFor(() => {
        expect(
          memoryStore
            .listDelegationsForCaller(callerAgent.id, 10)
            .some((d) => d.status === "running"),
        ).toBe(true);
      });
      const syncDel = memoryStore
        .listDelegationsForCaller(callerAgent.id, 10)
        .find((d) => d.status === "running")!;
      await localCoord.handleBotTurnAfter({
        botAgentId: syncDel.botAgentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Ready at https://github.com/acme/web/pull/92",
        paseo: harness.paseo,
      });
      const syncRes = await syncPromise;
      expect(syncRes.text).toContain("PR Link Reminder:");
      expect(syncRes.text).toContain(`bot_task_update(taskId="${callerTask.taskId}"`);
      expect(syncRes.structuredContent.resultSummary).toBe(
        "Ready at https://github.com/acme/web/pull/92",
      );
      expect(syncRes.structuredContent.prLinkReminder).toContain("bot_task_update");

      // 3. When callerTask already has the PR deliverable, NO reminder is appended
      memoryStore.addTaskDeliverable(callerTask.taskId, {
        kind: "pr",
        label: "acme/web#93",
        ref: "https://github.com/acme/web/pull/93",
        createdBy: "bot:pr-caller-bot",
      });
      const alreadyRes = (await delegateTool.execute(
        {
          botId: workerBot.id,
          task: "Verify PR #93",
          parentTaskId: callerTask.taskId,
          mode: "async",
        },
        callerCtx,
      )) as { structuredContent: { delegationId: string } };
      const alreadyDel = memoryStore.getDelegation(alreadyRes.structuredContent.delegationId)!;
      await localCoord.handleBotTurnAfter({
        botAgentId: alreadyDel.botAgentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Checked https://github.com/acme/web/pull/93",
        paseo: harness.paseo,
      });
      const alreadyCb = harness.sentMessages.find(
        (m) => m.agentId === callerAgent.id && m.text.includes(alreadyDel.delegationId),
      );
      expect(alreadyCb?.text).not.toContain("PR Link Reminder:");
    } finally {
      localCoord.dispose();
    }
  });

  it("supports explicit title priority, multiline Markdown derivation, and noise fallback in team_bot_delegate", async () => {
    const harness = createMockPaseoHarness();
    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    const localCoord = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      botTaskService: taskService,
      getScheduler: () => scheduler,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    try {
      const callerBotRes = await runtime.createBot(
        {
          name: "Caller Lead",
          templateId: "ops",
          scope: "team",
          teamSlug: "core",
          actorMemberId: "jerry",
          allowedDelegateBotIds: ["worker-title"],
        },
        harness.paseo,
      );
      const workerRes = await runtime.createBot(
        {
          id: "worker-title",
          name: "Worker Title",
          templateId: "ops",
          scope: "team",
          teamSlug: "core",
          actorMemberId: "jerry",
        },
        harness.paseo,
      );
      const callerPrimary = callerBotRes.summary.threads[0]!;
      const callerAgent = harness.agents.get(callerPrimary.agentId)!;

      const openRes = await localCoord.handleManagedBotOpenBefore(
        {
          request: {
            agentId: callerAgent.id,
            workspaceId: null,
            cwd: callerAgent.cwd,
            reason: "resume",
            purpose: "interactive",
            title: callerAgent.title,
            background: false,
            labels: callerAgent.labels,
            metadata: callerAgent.metadata,
            tools: [],
            env: {},
            mcpServers: {},
            capabilities: { tools: true },
          },
        } as never,
        undefined,
        { paseo: harness.paseo } as never,
      );
      const delegateTool = openRes!.tools!.find((t) => t.name === "team_bot_delegate")!;
      const ctx = makeToolContext(callerAgent, harness.paseo) as never;

      // 1. Explicit title (with newlines & >60 chars truncation) wins for thread, target task, and caller backfill
      const longExplicit = `  修复\n${"a".repeat(70)}  `;
      const r1 = (await delegateTool.execute(
        {
          botId: workerRes.summary.bot.id,
          title: longExplicit,
          task: "Detailed task body that should stay in taskSummary",
          mode: "async",
        },
        ctx,
      )) as { structuredContent: { delegationId: string; taskId: string; callerTaskId: string } };
      const del1 = memoryStore.getDelegation(r1.structuredContent.delegationId)!;
      const expectedExplicit = `修复 ${"a".repeat(56)}…`;
      expect(Array.from(expectedExplicit)).toHaveLength(60);
      expect(memoryStore.getThread(del1.botThreadId)?.title).toBe(expectedExplicit);
      expect(memoryStore.getTask(r1.structuredContent.taskId)?.title).toBe(expectedExplicit);
      expect(memoryStore.getTask(r1.structuredContent.callerTaskId)?.title).toBe(expectedExplicit);
      expect(del1.taskSummary).toBe("Detailed task body that should stay in taskSummary");

      // 2. Omitted title derives concise title from multiline Markdown task while keeping full taskSummary
      const r2 = (await delegateTool.execute(
        {
          botId: workerRes.summary.bot.id,
          task: "---\n\n> ## [P0] 修复 `team_bot_delegate` 问题。补充单测\n第二行很长很长的详细背景说明",
          mode: "async",
          threadMode: "new_thread",
        },
        ctx,
      )) as { structuredContent: { delegationId: string; taskId: string } };
      const del2 = memoryStore.getDelegation(r2.structuredContent.delegationId)!;
      expect(memoryStore.getThread(del2.botThreadId)?.title).toBe("P0 修复 team_bot_delegate 问题");
      expect(memoryStore.getTask(r2.structuredContent.taskId)?.title).toBe(
        "P0 修复 team_bot_delegate 问题",
      );
      expect(del2.taskSummary).toContain("第二行很长很长的详细背景说明");

      // 3. Pure Markdown decorative noise & pure punctuation task fall back to `Delegate · <cleanCaller>`
      const r3 = (await delegateTool.execute(
        {
          botId: workerRes.summary.bot.id,
          task: "---\n> #\n- [ ]\n",
          title: "   ",
          mode: "async",
          threadMode: "new_thread",
        },
        ctx,
      )) as { structuredContent: { delegationId: string } };
      const del3 = memoryStore.getDelegation(r3.structuredContent.delegationId)!;
      expect(memoryStore.getThread(del3.botThreadId)?.title).toBe("Delegate · Bot Caller Lead");

      const r4 = (await delegateTool.execute(
        {
          botId: workerRes.summary.bot.id,
          task: "**...**\n。。。",
          mode: "async",
          threadMode: "new_thread",
        },
        ctx,
      )) as { structuredContent: { delegationId: string } };
      const del4 = memoryStore.getDelegation(r4.structuredContent.delegationId)!;
      expect(memoryStore.getThread(del4.botThreadId)?.title).toBe("Delegate · Bot Caller Lead");

      // 4. Fenced code block outside-preference & active per_task title preservation
      const r5 = (await delegateTool.execute(
        {
          botId: workerRes.summary.bot.id,
          task: "```ts\nconst leak = 1;\n```\n修复鉴权中间件",
          mode: "async",
        },
        ctx,
      )) as { structuredContent: { delegationId: string; taskId: string } };
      const del5 = memoryStore.getDelegation(r5.structuredContent.delegationId)!;
      expect(memoryStore.getThread(del5.botThreadId)?.title).toBe("修复鉴权中间件");

      // Settle del5, then verify active thread preserves existing title on follow-up per_task
      await localCoord.handleBotTurnAfter({
        botAgentId: del5.botAgentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "Done",
        paseo: harness.paseo,
      });
      const r5Followup = (await delegateTool.execute(
        {
          botId: workerRes.summary.bot.id,
          taskId: r5.structuredContent.taskId,
          title: "New Followup Title Ignored",
          task: "Follow up on auth middleware",
          mode: "async",
        },
        ctx,
      )) as { structuredContent: { delegationId: string } };
      const del5Followup = memoryStore.getDelegation(r5Followup.structuredContent.delegationId)!;
      expect(del5Followup.botThreadId).toBe(del5.botThreadId);
      expect(memoryStore.getThread(del5Followup.botThreadId)?.title).toBe("修复鉴权中间件");
    } finally {
      localCoord.dispose();
    }
  });

  it("propagates dispatched asks_user (e.g. LEASE_PENDING_APPROVAL) to parent delegation as needs_input and wakes caller", async () => {
    const localHarness = createMockPaseoHarness();
    const localCoord = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getScheduler: () => scheduler,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    runtime.setDispatchWakeupHooks({
      onQueued: (threadId, dispatchId, nowIso) => {
        localCoord.notifyDispatchWakeupQueued(threadId, dispatchId, nowIso);
      },
      onCleared: (threadId, dispatchId) => {
        localCoord.clearDispatchWakeupQueued(threadId, dispatchId);
      },
      onPaused: (dispatch, note, paseo, nowIso) =>
        localCoord.handleDispatchPaused(dispatch, note, paseo, nowIso),
      onUnavailable: (dispatch, reason, paseo, nowIso) =>
        localCoord.handleDispatchWakeupUnavailable(dispatch, reason, paseo, nowIso),
    });
    try {
      const callerBotRes = await runtime.createBot(
        {
          name: "Caller COO",
          templateId: "ops",
          scope: "team",
          teamSlug: "core",
          actorMemberId: "jerry",
          allowedDelegateBotIds: ["worker-cto"],
        },
        localHarness.paseo,
      );
      await runtime.createBot(
        {
          id: "worker-cto",
          name: "Worker CTO",
          templateId: "ops",
          scope: "team",
          teamSlug: "core",
          actorMemberId: "jerry",
        },
        localHarness.paseo,
      );
      const callerAgent = localHarness.agents.get(callerBotRes.summary.threads[0]!.agentId)!;
      const openRes = await localCoord.handleManagedBotOpenBefore(
        {
          request: {
            agentId: callerAgent.id,
            workspaceId: null,
            cwd: callerAgent.cwd,
            reason: "resume",
            purpose: "interactive",
            title: callerAgent.title,
            background: false,
            labels: callerAgent.labels,
            metadata: callerAgent.metadata,
            tools: [],
            env: {},
            mcpServers: {},
            capabilities: { tools: true },
          },
        } as never,
        undefined,
        { paseo: localHarness.paseo } as never,
      );
      const delegateTool = openRes!.tools!.find((t) => t.name === "team_bot_delegate")!;
      const delRes = (await delegateTool.execute(
        {
          botId: "worker-cto",
          task: "Push release tag",
          mode: "async",
        },
        makeToolContext(callerAgent, localHarness.paseo) as never,
      )) as { structuredContent: { delegationId: string; threadId: string } };
      const del = memoryStore.getDelegation(delRes.structuredContent.delegationId)!;
      const dsp = memoryStore.createBotDispatch({
        sourceBotId: del.botId,
        sourceThreadId: del.botThreadId,
        targetAgentId: "ag_child_lease",
        workspaceId: "ws_storefront",
        action: "create",
        notifyOnComplete: true,
        promptPreview: "git push origin v1.2.3",
        taskId: del.taskId ?? null,
      });

      await runtime.handleDispatchedAgentTurnAfter({
        agentId: "ag_child_lease",
        dispatchId: dsp.dispatchId,
        workspaceId: "ws_storefront",
        outcomeKind: "completed",
        stopKind: "asks_user",
        asksUser: true,
        resultSummary: "LEASE_PENDING_APPROVAL: approve push at https://example.test/lease/123",
        paseo: localHarness.paseo,
      });

      const updatedDel = memoryStore.getDelegation(del.delegationId)!;
      expect(updatedDel.status).toBe("needs_input");
      expect(updatedDel.resultSummary).toContain("LEASE_PENDING_APPROVAL");
      expect(updatedDel.resultSummary).toContain(dsp.dispatchId);
      expect(memoryStore.getBotDispatch(dsp.dispatchId)?.status).toBe("running");
      expect(updatedDel.callbackDelivered).toBe(false);
      const wakeupMessages = localHarness.sentMessages.filter(
        (m) => m.agentId === callerAgent.id && m.text.includes("[Bot Needs Input"),
      );
      expect(wakeupMessages).toHaveLength(1);
      expect(wakeupMessages[0]?.text).toContain("LEASE_PENDING_APPROVAL");

      // Repeated asks_user while already needs_input does not spam duplicate wakeups
      await runtime.handleDispatchedAgentTurnAfter({
        agentId: "ag_child_lease",
        dispatchId: dsp.dispatchId,
        workspaceId: "ws_storefront",
        outcomeKind: "completed",
        stopKind: "asks_user",
        asksUser: true,
        resultSummary: "LEASE_PENDING_APPROVAL: still waiting",
        paseo: localHarness.paseo,
      });
      expect(
        localHarness.sentMessages.filter(
          (m) => m.agentId === callerAgent.id && m.text.includes("[Bot Needs Input"),
        ),
      ).toHaveLength(1);

      // notifyOnComplete: false child dispatch with asks_user must NOT invoke onPaused
      const silentDsp = memoryStore.createBotDispatch({
        sourceBotId: del.botId,
        sourceThreadId: del.botThreadId,
        targetAgentId: "ag_child_silent",
        workspaceId: "ws_storefront",
        action: "create",
        notifyOnComplete: false,
        promptPreview: "Silent background check",
        taskId: del.taskId ?? null,
      });
      const onPausedSpy = vi.fn(async () => {});
      runtime.setDispatchWakeupHooks({
        onQueued: (threadId, dispatchId, nowIso) => {
          localCoord.notifyDispatchWakeupQueued(threadId, dispatchId, nowIso);
        },
        onCleared: (threadId, dispatchId) => {
          localCoord.clearDispatchWakeupQueued(threadId, dispatchId);
        },
        onPaused: onPausedSpy,
        onUnavailable: (dispatch, reason, paseo, nowIso) =>
          localCoord.handleDispatchWakeupUnavailable(dispatch, reason, paseo, nowIso),
      });
      await runtime.handleDispatchedAgentTurnAfter({
        agentId: "ag_child_silent",
        dispatchId: silentDsp.dispatchId,
        workspaceId: "ws_storefront",
        outcomeKind: "completed",
        stopKind: "asks_user",
        asksUser: true,
        resultSummary: "Waiting silently",
        paseo: localHarness.paseo,
      });
      expect(onPausedSpy).not.toHaveBeenCalled();

      // Wakeup failure while delegation is in needs_input must settle delegation as failed (no permanent hang)
      memoryStore.updateBotDispatchStatus(dsp.dispatchId, {
        status: "failed",
        resultSummary: "Child exited",
        completedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      memoryStore.updateBotDispatchStatus(silentDsp.dispatchId, {
        status: "failed",
        resultSummary: "Silent child exited",
        completedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      const settledDispatch = memoryStore.getBotDispatch(dsp.dispatchId)!;
      await localCoord.handleDispatchWakeupUnavailable(
        settledDispatch,
        "Scheduler paused",
        localHarness.paseo,
      );
      const afterUnavailable = memoryStore.getDelegation(del.delegationId)!;
      expect(afterUnavailable.status).toBe("failed");
      expect(afterUnavailable.resultSummary).toContain("Scheduler paused");
    } finally {
      runtime.setDispatchWakeupHooks(null);
      localCoord.dispose();
    }
  });

  it("recovers stale dispatch-originated needs_input delegations safely while preserving genuine locks", async () => {
    const localHarness = createMockPaseoHarness();
    const localCoord = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getScheduler: () => scheduler,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    try {
      const chiefRes = await runtime.createBot(
        {
          id: "recover-chief",
          name: "Recover Chief",
          templateId: "ops",
          scope: "team",
          teamSlug: "core",
          actorMemberId: "jerry",
          allowedDelegateBotIds: ["recover-worker"],
        },
        localHarness.paseo,
      );
      await runtime.createBot(
        {
          id: "recover-worker",
          name: "Recover Worker",
          templateId: "ops",
          scope: "team",
          teamSlug: "core",
          actorMemberId: "jerry",
        },
        localHarness.paseo,
      );
      const chiefAgent = localHarness.agents.get(chiefRes.summary.threads[0]!.agentId)!;
      const openChief = await localCoord.handleManagedBotOpenBefore(
        {
          request: {
            agentId: chiefAgent.id,
            workspaceId: null,
            cwd: chiefAgent.cwd,
            reason: "resume",
            purpose: "interactive",
            title: chiefAgent.title,
            background: false,
            labels: chiefAgent.labels,
            metadata: chiefAgent.metadata,
            tools: [],
            env: {},
            mcpServers: {},
            capabilities: { tools: true },
          },
        } as never,
        undefined,
        { paseo: localHarness.paseo } as never,
      );
      const delegateTool = openChief!.tools!.find((t) => t.name === "team_bot_delegate")!;
      const delRes = (await delegateTool.execute(
        {
          botId: "recover-worker",
          task: "Check stale needs_input",
          threadMode: "reuse_caller",
          mode: "async",
        },
        makeToolContext(chiefAgent, localHarness.paseo) as never,
      )) as { structuredContent: { delegationId: string; threadId: string } };
      const workerDel = memoryStore.getDelegation(delRes.structuredContent.delegationId)!;
      const workerAgent = localHarness.agents.get(workerDel.botAgentId)!;
      const nowIso = new Date().toISOString();

      // Create an ancestor delegation paused by propagation
      const parentDelId = "del_parent_stale";
      memoryStore.createDelegation({
        delegationId: parentDelId,
        callerAgentId: "ag_human_root",
        callerWorkspaceId: "ws_storefront",
        callerTitle: "Human Root",
        botId: "recover-chief",
        botName: "Recover Chief",
        botThreadId: chiefRes.summary.threads[0]!.threadId,
        botAgentId: chiefAgent.id,
        actorMemberId: "jerry",
        taskSummary: "Root task",
        intent: "task",
        mode: "async",
        status: "needs_input",
        verdict: null,
        resultSummary: null,
        callbackDelivered: false,
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
      });

      // 1. Legacy false-positive dispatch pause where dispatch is already completed -> sweep recovers both child and parent
      const dspDone = memoryStore.createBotDispatch({
        sourceBotId: workerDel.botId,
        sourceThreadId: workerDel.botThreadId,
        targetAgentId: "ag_stale_worker",
        workspaceId: "ws_storefront",
        action: "create",
        notifyOnComplete: true,
        promptPreview: "Run check",
      });
      memoryStore.updateBotDispatchStatus(dspDone.dispatchId, {
        status: "completed",
        resultSummary: "已完成修复，请确认？",
        completedAt: nowIso,
        updatedAt: nowIso,
      });
      const staleNote = `Dispatched agent ag_stale_worker (dispatch ${dspDone.dispatchId}) needs user input or approval.\n已完成修复，请确认？`;
      memoryStore.updateDelegationStatus(workerDel.delegationId, {
        status: "needs_input",
        resultSummary: staleNote,
        updatedAt: nowIso,
      });
      memoryStore.updateDelegationStatus(parentDelId, {
        status: "needs_input",
        resultSummary: staleNote,
        updatedAt: nowIso,
      });
      localHarness.registerAgent({
        id: "ag_stale_worker",
        workspaceId: "ws_storefront",
        cwd: workerAgent.cwd,
        title: "Stale Worker",
        status: "idle",
        labels: {},
        metadata: {},
        pendingPermissions: [],
      });

      await localCoord.sweepActiveDelegations(localHarness.paseo);
      expect(memoryStore.getDelegation(workerDel.delegationId)?.status).toBe("running");
      expect(memoryStore.getDelegation(parentDelId)?.status).toBe("running");

      // 2. Resolved lease approval (dispatch later completed with clean summary) -> recovers on team_bot_delegate conflict check
      const dspLeaseDone = memoryStore.createBotDispatch({
        sourceBotId: workerDel.botId,
        sourceThreadId: workerDel.botThreadId,
        targetAgentId: "ag_stale_worker",
        workspaceId: "ws_storefront",
        action: "create",
        notifyOnComplete: true,
        promptPreview: "Push tag",
      });
      memoryStore.updateBotDispatchStatus(dspLeaseDone.dispatchId, {
        status: "completed",
        resultSummary: "Push succeeded",
        completedAt: nowIso,
        updatedAt: nowIso,
      });
      memoryStore.updateDelegationStatus(workerDel.delegationId, {
        status: "needs_input",
        resultSummary: `Dispatched agent ag_stale_worker (dispatch ${dspLeaseDone.dispatchId}) needs user input or approval.\nLEASE_PENDING_APPROVAL: approve push`,
        updatedAt: nowIso,
      });
      const afterDelegateCheck = await delegateTool.execute(
        {
          botId: "recover-worker",
          task: "Follow up task",
          threadMode: "reuse_caller",
          mode: "async",
        },
        makeToolContext(chiefAgent, localHarness.paseo) as never,
      );
      expect(afterDelegateCheck.isError).toBe(true);
      expect(
        (afterDelegateCheck as { structuredContent?: { errorCode?: string } }).structuredContent
          ?.errorCode,
      ).toBe("bot_busy");
      expect(memoryStore.getDelegation(workerDel.delegationId)?.status).toBe("running");

      // 3. Negative safety guards: MUST remain needs_input
      // 3a. Direct bot asks_user without dispatch marker
      memoryStore.updateDelegationStatus(workerDel.delegationId, {
        status: "needs_input",
        resultSummary: "Confirm env?",
        updatedAt: nowIso,
      });
      await localCoord.sweepActiveDelegations(localHarness.paseo);
      expect(memoryStore.getDelegation(workerDel.delegationId)?.status).toBe("needs_input");

      // 3b. Dispatch still running
      const dspStillRunning = memoryStore.createBotDispatch({
        sourceBotId: workerDel.botId,
        sourceThreadId: workerDel.botThreadId,
        targetAgentId: "ag_stale_worker",
        workspaceId: "ws_storefront",
        action: "create",
        notifyOnComplete: true,
        promptPreview: "Still running",
      });
      memoryStore.updateDelegationStatus(workerDel.delegationId, {
        status: "needs_input",
        resultSummary: `Dispatched agent ag_stale_worker (dispatch ${dspStillRunning.dispatchId}) needs user input or approval.\nWaiting`,
        updatedAt: nowIso,
      });
      await localCoord.sweepActiveDelegations(localHarness.paseo);
      expect(memoryStore.getDelegation(workerDel.delegationId)?.status).toBe("needs_input");

      // 3c. LEASE_PENDING_APPROVAL on a failed (non-completed) dispatch
      memoryStore.updateBotDispatchStatus(dspStillRunning.dispatchId, {
        status: "failed",
        resultSummary: "Exited before approval",
        completedAt: nowIso,
        updatedAt: nowIso,
      });
      memoryStore.updateDelegationStatus(workerDel.delegationId, {
        status: "needs_input",
        resultSummary: `Dispatched agent ag_stale_worker (dispatch ${dspStillRunning.dispatchId}) needs user input or approval.\nLEASE_PENDING_APPROVAL: approve push`,
        updatedAt: nowIso,
      });
      await localCoord.sweepActiveDelegations(localHarness.paseo);
      expect(memoryStore.getDelegation(workerDel.delegationId)?.status).toBe("needs_input");

      // 3d. Dispatch completed, but live bot agent still has pendingPermissions
      memoryStore.updateDelegationStatus(workerDel.delegationId, {
        status: "needs_input",
        resultSummary: staleNote,
        updatedAt: nowIso,
      });
      workerAgent.pendingPermissions = [{ id: "perm_live_1" }] as never;
      await localCoord.sweepActiveDelegations(localHarness.paseo);
      expect(memoryStore.getDelegation(workerDel.delegationId)?.status).toBe("needs_input");
      workerAgent.pendingPermissions = [];

      // 3e. Live refresh() throws transient non-not-found error -> fail-closed
      const origRef = localHarness.paseo.agents.ref.bind(localHarness.paseo.agents);
      const refSpy = vi
        .spyOn(localHarness.paseo.agents, "ref")
        .mockImplementation((agentRef: unknown) => {
          const id =
            typeof agentRef === "string"
              ? agentRef
              : ((agentRef as { id?: string } | null)?.id ?? "");
          if (id === workerAgent.id) {
            return {
              current: () => null,
              refresh: async () => {
                throw new Error("ECONNRESET");
              },
            } as never;
          }
          return origRef(agentRef as Parameters<typeof origRef>[0]);
        });
      try {
        await localCoord.sweepActiveDelegations(localHarness.paseo);
        expect(memoryStore.getDelegation(workerDel.delegationId)?.status).toBe("needs_input");
      } finally {
        refSpy.mockRestore();
      }

      // 3f. refresh() times out -> fail-closed (must NOT fall back to stale ref.current())
      vi.useFakeTimers();
      const timeoutSpy = vi
        .spyOn(localHarness.paseo.agents, "ref")
        .mockImplementation((agentRef: unknown) => {
          const id =
            typeof agentRef === "string"
              ? agentRef
              : ((agentRef as { id?: string } | null)?.id ?? "");
          if (id === workerAgent.id) {
            return {
              current: () => ({
                id: workerAgent.id,
                status: "idle",
                archivedAt: null,
                pendingPermissions: [],
                attentionReason: null,
              }),
              refresh: () => new Promise(() => {}),
            } as never;
          }
          return origRef(agentRef as Parameters<typeof origRef>[0]);
        });
      try {
        const timeoutSweep = localCoord.sweepActiveDelegations(localHarness.paseo);
        await vi.advanceTimersByTimeAsync(2_500);
        await timeoutSweep;
        expect(memoryStore.getDelegation(workerDel.delegationId)?.status).toBe("needs_input");
      } finally {
        timeoutSpy.mockRestore();
        vi.useRealTimers();
      }

      // 3g. Truncated pause note + closed dispatch with empty resultSummary -> fail-closed
      const dspTrunc = memoryStore.createBotDispatch({
        sourceBotId: workerDel.botId,
        sourceThreadId: workerDel.botThreadId,
        targetAgentId: "ag_stale_worker",
        workspaceId: "ws_storefront",
        action: "create",
        notifyOnComplete: true,
        promptPreview: "Long approval output",
      });
      memoryStore.updateBotDispatchStatus(dspTrunc.dispatchId, {
        status: "closed",
        resultSummary: null,
        completedAt: nowIso,
        updatedAt: nowIso,
      });
      memoryStore.updateDelegationStatus(workerDel.delegationId, {
        status: "needs_input",
        resultSummary: `Dispatched agent ag_stale_worker (dispatch ${dspTrunc.dispatchId}) needs user input or approval.\nLong prefix...\n\n...[truncated (9000 chars) · full output: result-overflow/del_x.md]`,
        updatedAt: nowIso,
      });
      await localCoord.sweepActiveDelegations(localHarness.paseo);
      expect(memoryStore.getDelegation(workerDel.delegationId)?.status).toBe("needs_input");

      // 3h. Target agent missing from preloadedLiveMap must still be probed (fail-closed if uncertain)
      memoryStore.updateDelegationStatus(workerDel.delegationId, {
        status: "needs_input",
        resultSummary: staleNote,
        updatedAt: nowIso,
      });
      const missingAgent = localHarness.agents.get("ag_stale_worker")!;
      localHarness.agents.delete("ag_stale_worker");
      let missingProbed = false;
      const missingSpy = vi
        .spyOn(localHarness.paseo.agents, "ref")
        .mockImplementation((agentRef: unknown) => {
          const id =
            typeof agentRef === "string"
              ? agentRef
              : ((agentRef as { id?: string } | null)?.id ?? "");
          if (id === "ag_stale_worker") {
            missingProbed = true;
            return {
              current: () => null,
              refresh: async () => null,
            } as never;
          }
          return origRef(agentRef as Parameters<typeof origRef>[0]);
        });
      try {
        await localCoord.sweepActiveDelegations(localHarness.paseo);
        expect(missingProbed).toBe(true);
        expect(memoryStore.getDelegation(workerDel.delegationId)?.status).toBe("needs_input");
      } finally {
        missingSpy.mockRestore();
        localHarness.registerAgent(missingAgent);
      }

      // 3i. Concurrent write to resultSummary during await window -> abort recovery (no stale overwrite)
      const raceNote = staleNote;
      memoryStore.updateDelegationStatus(workerDel.delegationId, {
        status: "needs_input",
        resultSummary: raceNote,
        updatedAt: nowIso,
      });
      const raceSpy = vi
        .spyOn(localHarness.paseo.agents, "ref")
        .mockImplementation((agentRef: unknown) => {
          const id =
            typeof agentRef === "string"
              ? agentRef
              : ((agentRef as { id?: string } | null)?.id ?? "");
          if (id === workerAgent.id) {
            return {
              current: () => null,
              refresh: async () => {
                memoryStore.updateDelegationStatus(workerDel.delegationId, {
                  status: "needs_input",
                  resultSummary: `${raceNote}\nLEASE_PENDING_APPROVAL: new approval arrived mid-flight`,
                  updatedAt: new Date(Date.parse(nowIso) + 5_000).toISOString(),
                });
                return {
                  agent: {
                    id: workerAgent.id,
                    status: "idle",
                    archivedAt: null,
                    pendingPermissions: [],
                    attentionReason: null,
                  },
                };
              },
            } as never;
          }
          return origRef(agentRef as Parameters<typeof origRef>[0]);
        });
      try {
        await localCoord.sweepActiveDelegations(localHarness.paseo);
        expect(memoryStore.getDelegation(workerDel.delegationId)?.status).toBe("needs_input");
        expect(memoryStore.getDelegation(workerDel.delegationId)?.resultSummary).toContain(
          "LEASE_PENDING_APPROVAL: new approval arrived mid-flight",
        );
      } finally {
        raceSpy.mockRestore();
      }

      // 3j. Active Plan Gate delegation is never recovered by team_bot_delegate conflict check
      memoryStore.updateDelegationStatus(workerDel.delegationId, {
        status: "needs_input",
        resultSummary: staleNote,
        updatedAt: nowIso,
      });
      const gateMap = (
        localCoord as unknown as {
          activePlanGatesByRequestId: Map<
            string,
            { callerAgentId: string; delegationId: string; botId: string; cancelled: boolean }
          >;
        }
      ).activePlanGatesByRequestId;
      gateMap.set("req_pg_lock", {
        callerAgentId: chiefAgent.id,
        delegationId: workerDel.delegationId,
        botId: "recover-worker",
        cancelled: false,
      });
      try {
        const pgConflict = await delegateTool.execute(
          {
            botId: "recover-worker",
            task: "Should stay blocked by Plan Gate",
            threadMode: "reuse_caller",
            mode: "async",
          },
          makeToolContext(chiefAgent, localHarness.paseo) as never,
        );
        expect(pgConflict.isError).toBe(true);
        expect(pgConflict.text).toContain("needs_input");
        expect(memoryStore.getDelegation(workerDel.delegationId)?.status).toBe("needs_input");
      } finally {
        gateMap.delete("req_pg_lock");
      }

      // Now clean up parentDelId so it doesn't interfere
      memoryStore.updateDelegationStatus(parentDelId, {
        status: "canceled",
        completedAt: nowIso,
        updatedAt: nowIso,
      });
    } finally {
      localCoord.dispose();
    }
  });
});
