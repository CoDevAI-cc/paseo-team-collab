// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginCleanup, PluginRpcContract } from "@getpaseo/plugin";
import type {
  PluginHookAgent,
  PluginHookPayload,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY,
  TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY,
  TEAM_COLLAB_MODE_GUARD_META_KEY,
  TEAM_COLLAB_OWNER_META_KEY,
  TEAM_COLLAB_TASK_ID_META_KEY,
  teamCollabBotsTaskCreateRpc,
  teamCollabBotsTaskGetRpc,
  teamCollabBotsTaskUpdateRpc,
} from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

function createContractMockServer() {
  const registeredRpcHandlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const registeredHooks = new Map<string, Array<(payload: unknown, ctx: unknown) => unknown>>();
  const pendingReads: Promise<unknown>[] = [];

  const server: PluginServerContext = {
    registerSettings(definition) {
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
    handle(contract: PluginRpcContract | { name: string }, handler) {
      if ("output" in contract) {
        registeredRpcHandlers.set(
          contract.name,
          handler as (input: unknown, ctx: unknown) => unknown,
        );
      }
    },
    addHook(name, handler) {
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
  };

  return {
    server,
    registeredRpcHandlers,
    registeredHooks,
    flushInitialReads: async () => {
      await Promise.allSettled(pendingReads);
      await new Promise((resolve) => setTimeout(resolve, 25));
    },
  };
}

function makeStrictHostAgent(overrides: Partial<PluginHookAgent> & { id: string; cwd: string }) {
  const agent = {
    id: overrides.id,
    workspaceId: overrides.workspaceId ?? null,
    parentAgentId: overrides.parentAgentId ?? null,
    provider: overrides.provider ?? "antigravity/gemini-4-hydrogen",
    cwd: overrides.cwd,
    title: overrides.title ?? null,
    background: overrides.background ?? true,
    metadata: overrides.metadata ?? {},
  } satisfies PluginHookAgent;
  expect("labels" in agent).toBe(false);
  return agent;
}

describe("host real-payload lifecycle contracts (@getpaseo/plugin/server)", () => {
  let tmpDir: string;
  let teardown: PluginCleanup | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-host-contracts-"));
    teardown = undefined;
  });

  afterEach(async () => {
    if (typeof teardown === "function") {
      await teardown();
      teardown = undefined;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function seedBots(dataDir: string) {
    const botStore = new BotStore({ dataDir });
    const memoryStore = new BotMemoryStore(botStore);
    botStore.upsertBot(
      makeBotDefinition({
        id: "bot-alpha",
        ownerMemberId: "alice",
        primaryAgentId: "ag_alpha_pri",
        provider: "antigravity",
        guardrails: {
          dailyBudgetUsd: 5,
          maxAutoRunsPerHour: 12,
          eventCooldownSec: 60,
          writePolicy: "safe-auto",
          allowedProjectKeys: [],
          pausedByGuardrail: false,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
        },
      }),
    );
    botStore.upsertBot(
      makeBotDefinition({
        id: "bot-beta",
        ownerMemberId: "bob",
        scope: "personal",
        primaryAgentId: "ag_beta_pri",
        provider: "glm-acp-agent",
        guardrails: {
          dailyBudgetUsd: 5,
          maxAutoRunsPerHour: 12,
          eventCooldownSec: 60,
          writePolicy: "safe-auto",
          allowedProjectKeys: [],
          pausedByGuardrail: false,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
        },
      }),
    );
    memoryStore.upsertThread({
      threadId: "thr_alpha_pri",
      botId: "bot-alpha",
      agentId: "ag_alpha_pri",
      title: "Alpha Primary",
      isPrimary: true,
      kind: "human",
      createdByMemberId: "alice",
      createdAt: "2026-12-18T00:00:00.000Z",
      lastActivityAt: "2026-12-18T00:00:00.000Z",
    });
    memoryStore.close();
  }

  const providerSnapshot = async () => ({
    entries: [
      {
        provider: "antigravity",
        enabled: true,
        status: "ready",
        defaultModeId: "auto",
        modes: [
          { id: "plan", isUnattended: false },
          { id: "auto", isUnattended: false },
          { id: "full-access", isUnattended: true },
        ],
      },
      {
        provider: "glm-acp-agent",
        enabled: true,
        status: "ready",
        defaultModeId: "default",
        modes: [{ id: "default" }, { id: "accept_edits" }],
      },
      {
        provider: "pi",
        enabled: true,
        status: "ready",
        modes: [],
      },
    ],
  });

  it("1. bridges background create.before -> label-less create.after without agents.ref", async () => {
    const mock = createContractMockServer();
    teardown = contribute(mock.server, { dataDir: tmpDir });
    await mock.flushInitialReads();
    seedBots(tmpDir);

    const createTask = mock.registeredRpcHandlers.get(teamCollabBotsTaskCreateRpc.name)!;
    const getTask = mock.registeredRpcHandlers.get(teamCollabBotsTaskGetRpc.name)!;
    const beforeHook = mock.registeredHooks.get("agent.create.before")![0]!;
    const afterHook = mock.registeredHooks.get("agent.create.after")![0]!;

    const created = (await createTask(
      {
        actorMemberId: "alice",
        ownerBotId: "bot-alpha",
        title: "Strict BG Task",
        status: "pending",
      },
      { paseo: {} },
    )) as { task: { taskId: string } };

    const beforeRes = (await beforeHook(
      {
        request: {
          config: { provider: "antigravity/gemini-4-hydrogen", cwd: tmpDir },
          workspaceId: "ws-bg",
          background: true,
          parentAgentId: "ag_alpha_pri",
          metadata: { caller: "bot" },
          labels: { [TEAM_COLLAB_TASK_ID_META_KEY]: created.task.taskId },
        },
      },
      { paseo: { providers: { snapshot: providerSnapshot } } },
    )) as { config?: { modeId?: string }; metadata?: Record<string, unknown> };
    expect(beforeRes.metadata?.[TEAM_COLLAB_TASK_ID_META_KEY]).toBe(created.task.taskId);
    expect(beforeRes.config?.modeId).toBe("full-access");

    const afterPayload = {
      agent: makeStrictHostAgent({
        id: "ag_bg_strict_1",
        workspaceId: "ws-bg",
        parentAgentId: "ag_alpha_pri",
        cwd: tmpDir,
        background: true,
        metadata: (beforeRes.metadata ?? {}) as PluginHookAgent["metadata"],
      }),
    } satisfies PluginHookPayload<"agent.create.after">;
    expect("labels" in afterPayload.agent).toBe(false);

    await afterHook(afterPayload, { paseo: {} });

    const detail = (await getTask(
      { actorMemberId: "alice", taskId: created.task.taskId },
      { paseo: {} },
    )) as {
      detail: {
        task: { status: string; autoCreated: boolean; links: Array<{ targetId: string }> };
      };
    };
    expect(detail.detail.task.autoCreated).toBe(false);
    expect(detail.detail.task.status).toBe("in_progress");
    expect(detail.detail.task.links.some((l) => l.targetId === "ag_bg_strict_1")).toBe(true);
  });

  it("2. preserves config, env, mode-guard, and task-id across foreground attribution chain", async () => {
    const mock = createContractMockServer();
    teardown = contribute(mock.server, { dataDir: tmpDir });
    await mock.flushInitialReads();
    seedBots(tmpDir);

    const createTask = mock.registeredRpcHandlers.get(teamCollabBotsTaskCreateRpc.name)!;
    const beforeHook = mock.registeredHooks.get("agent.create.before")![0]!;
    const afterHook = mock.registeredHooks.get("agent.create.after")![0]!;

    const created = (await createTask(
      {
        actorMemberId: "alice",
        ownerBotId: "bot-alpha",
        title: "Strict FG Task",
        status: "pending",
      },
      { paseo: {} },
    )) as { task: { taskId: string } };

    const fgCtx = {
      paseo: {
        providers: { snapshot: providerSnapshot },
        workspaces: {
          ref: () => ({
            refresh: async () => ({
              id: "ws-fg",
              cwd: tmpDir,
              metadata: {
                [TEAM_COLLAB_OWNER_META_KEY]: { kind: "member", id: "alice", name: "Alice" },
              },
            }),
            current: () => ({
              id: "ws-fg",
              cwd: tmpDir,
              metadata: {
                [TEAM_COLLAB_OWNER_META_KEY]: { kind: "member", id: "alice", name: "Alice" },
              },
            }),
          }),
        },
      },
    };

    const beforeRes = (await beforeHook(
      {
        request: {
          config: { provider: "glm-acp-agent", modeId: "default", cwd: tmpDir },
          env: { CUSTOM_ENV: "keep" },
          workspaceId: "ws-fg",
          background: false,
          parentAgentId: "ag_alpha_pri",
          metadata: { trace: "fg" },
          labels: { [TEAM_COLLAB_TASK_ID_META_KEY]: created.task.taskId },
        },
      },
      fgCtx,
    )) as {
      config?: { modeId?: string };
      env?: Record<string, string>;
      metadata?: Record<string, unknown>;
    };
    expect(beforeRes.config?.modeId).toBe("accept_edits");
    expect(beforeRes.env?.CUSTOM_ENV).toBe("keep");
    expect(beforeRes.metadata?.trace).toBe("fg");
    expect(beforeRes.metadata?.[TEAM_COLLAB_TASK_ID_META_KEY]).toBe(created.task.taskId);
    expect(String(beforeRes.metadata?.[TEAM_COLLAB_MODE_GUARD_META_KEY] ?? "")).toContain(
      '"to":"accept_edits"',
    );

    const afterPayload = {
      agent: makeStrictHostAgent({
        id: "ag_fg_strict_1",
        workspaceId: "ws-fg",
        parentAgentId: "ag_alpha_pri",
        provider: "glm-acp-agent",
        cwd: tmpDir,
        background: false,
        metadata: (beforeRes.metadata ?? {}) as PluginHookAgent["metadata"],
      }),
    } satisfies PluginHookPayload<"agent.create.after">;
    expect("labels" in afterPayload.agent).toBe(false);
    await afterHook(afterPayload, fgCtx);

    const getTask = mock.registeredRpcHandlers.get(teamCollabBotsTaskGetRpc.name)!;
    const fgDetail = (await getTask(
      { actorMemberId: "alice", taskId: created.task.taskId },
      fgCtx,
    )) as {
      detail: {
        task: { status: string; autoCreated: boolean; links: Array<{ targetId: string }> };
      };
    };
    expect(fgDetail.detail.task.autoCreated).toBe(false);
    expect(fgDetail.detail.task.status).toBe("in_progress");
    expect(fgDetail.detail.task.links.some((l) => l.targetId === "ag_fg_strict_1")).toBe(true);
    const botStoreCheck = new BotStore({ dataDir: tmpDir });
    const memStoreCheck = new BotMemoryStore(botStoreCheck);
    expect(memStoreCheck.findTaskIdsByLink("agent", "ag_fg_strict_1")).toEqual([
      created.task.taskId,
    ]);
    memStoreCheck.close();
  });

  it("3. bridges quoted task-id label key", async () => {
    const mock = createContractMockServer();
    teardown = contribute(mock.server, { dataDir: tmpDir });
    await mock.flushInitialReads();
    seedBots(tmpDir);

    const beforeHook = mock.registeredHooks.get("agent.create.before")![0]!;
    const beforeRes = (await beforeHook(
      {
        request: {
          config: { provider: "pi", cwd: tmpDir },
          background: true,
          parentAgentId: "ag_alpha_pri",
          metadata: {},
          labels: { '"team-collab.task-id"': "tsk_quoted_contract" },
        },
      },
      { paseo: { providers: { snapshot: providerSnapshot } } },
    )) as { metadata?: Record<string, unknown>; config?: { modeId?: string } };
    expect(beforeRes.metadata?.[TEAM_COLLAB_TASK_ID_META_KEY]).toBe("tsk_quoted_contract");
    expect("modeId" in (beforeRes.config ?? {})).toBe(false);
  });

  it("4. negative proof: skipping before bridge auto-creates a separate task on label-less after", async () => {
    const mock = createContractMockServer();
    teardown = contribute(mock.server, { dataDir: tmpDir });
    await mock.flushInitialReads();
    seedBots(tmpDir);

    const afterHook = mock.registeredHooks.get("agent.create.after")![0]!;
    const afterPayload = {
      agent: makeStrictHostAgent({
        id: "ag_unbridged_1",
        workspaceId: "ws-nobridge",
        parentAgentId: "ag_alpha_pri",
        cwd: tmpDir,
        title: "Unbridged Worker",
        background: true,
        metadata: {},
      }),
    } satisfies PluginHookPayload<"agent.create.after">;
    expect("labels" in afterPayload.agent).toBe(false);
    await afterHook(afterPayload, { paseo: {} });

    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    const ids = memoryStore.findTaskIdsByLink("agent", "ag_unbridged_1");
    expect(ids).toHaveLength(1);
    expect(memoryStore.getTask(ids[0]!)?.autoCreated).toBe(true);
    memoryStore.close();
  });

  it("5. rejects cross-bot forged task-id and clears stale metadata via setMetadata", async () => {
    const mock = createContractMockServer();
    teardown = contribute(mock.server, { dataDir: tmpDir });
    await mock.flushInitialReads();
    seedBots(tmpDir);

    const createTask = mock.registeredRpcHandlers.get(teamCollabBotsTaskCreateRpc.name)!;
    const afterHook = mock.registeredHooks.get("agent.create.after")![0]!;
    const clearedMetadataCalls: Array<Record<string, unknown>> = [];

    const betaTask = (await createTask(
      {
        actorMemberId: "bob",
        ownerBotId: "bot-beta",
        title: "Beta Private Task",
        status: "pending",
      },
      { paseo: {} },
    )) as { task: { taskId: string } };

    // Forged metadata task-id pointing to bot-beta's private task while spawned under bot-alpha
    const afterPayload = {
      agent: makeStrictHostAgent({
        id: "ag_forged_1",
        workspaceId: "ws-forged",
        parentAgentId: "ag_alpha_pri",
        cwd: tmpDir,
        background: true,
        metadata: { [TEAM_COLLAB_TASK_ID_META_KEY]: betaTask.task.taskId },
      }),
    } satisfies PluginHookPayload<"agent.create.after">;
    expect("labels" in afterPayload.agent).toBe(false);

    // Note: when ownerBot is bot-alpha, it falls through to autoCreated under bot-alpha;
    // test metadata cleanup path with non-bot owner carrying a forged task-id.
    await afterHook(
      {
        agent: makeStrictHostAgent({
          id: "ag_forged_human",
          workspaceId: "ws-forged-h",
          parentAgentId: null,
          cwd: tmpDir,
          background: false,
          metadata: {
            [TEAM_COLLAB_TASK_ID_META_KEY]: betaTask.task.taskId,
            [TEAM_COLLAB_OWNER_META_KEY]: { kind: "member", id: "alice", name: "Alice" },
          },
        }),
      } satisfies PluginHookPayload<"agent.create.after">,
      {
        paseo: {
          agents: {
            ref: () => ({
              setMetadata: async (meta: Record<string, unknown>) => {
                clearedMetadataCalls.push(meta);
              },
            }),
          },
        },
      },
    );
    expect(clearedMetadataCalls).toEqual([{ [TEAM_COLLAB_TASK_ID_META_KEY]: null }]);

    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    expect(memoryStore.findTaskIdsByLink("agent", "ag_forged_human")).toEqual([]);
    expect(memoryStore.getTask(betaTask.task.taskId)?.status).toBe("pending");
    memoryStore.close();

    // Ensure strict payload check on bot-child forged case does not attach to betaTask
    await afterHook(afterPayload, { paseo: {} });
    const botStore2 = new BotStore({ dataDir: tmpDir });
    const memoryStore2 = new BotMemoryStore(botStore2);
    expect(memoryStore2.findTaskIdsByLink("agent", "ag_forged_1")).not.toContain(
      betaTask.task.taskId,
    );
    memoryStore2.close();
  });

  it("6. enforces real-payload modeId guard matrix (antigravity, glm-acp-agent, pi, escape hatch, human foreground)", async () => {
    const mock = createContractMockServer();
    teardown = contribute(mock.server, { dataDir: tmpDir });
    await mock.flushInitialReads();
    seedBots(tmpDir);

    const beforeHook = mock.registeredHooks.get("agent.create.before")![0]!;
    const ctx = {
      paseo: {
        providers: { snapshot: providerSnapshot },
        workspaces: {
          ref: () => ({
            refresh: async () => ({
              id: "ws-human-mat",
              metadata: { [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: "bot-alpha" },
            }),
            current: () => ({
              id: "ws-human-mat",
              metadata: { [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: "bot-alpha" },
            }),
          }),
        },
      },
    };

    const agRes = (await beforeHook(
      {
        request: {
          config: { provider: "antigravity", modeId: "auto", cwd: tmpDir },
          background: true,
          parentAgentId: "ag_alpha_pri",
          metadata: {},
        },
      },
      ctx,
    )) as { config?: { modeId?: string } };
    expect(agRes.config?.modeId).toBe("full-access");

    const glmRes = (await beforeHook(
      {
        request: {
          config: { provider: "glm-acp-agent", cwd: tmpDir },
          background: true,
          parentAgentId: "ag_alpha_pri",
          metadata: {},
        },
      },
      ctx,
    )) as { config?: { modeId?: string } };
    expect(glmRes.config?.modeId).toBe("accept_edits");

    expect(
      await beforeHook(
        {
          request: {
            config: { provider: "pi", cwd: tmpDir },
            background: true,
            parentAgentId: "ag_alpha_pri",
            metadata: {},
          },
        },
        ctx,
      ),
    ).toBeUndefined();

    expect(
      await beforeHook(
        {
          request: {
            config: { provider: "antigravity", modeId: "plan", cwd: tmpDir },
            background: true,
            parentAgentId: "ag_alpha_pri",
            metadata: { [TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY]: true },
          },
        },
        ctx,
      ),
    ).toBeUndefined();

    const humanRes = (await beforeHook(
      {
        request: {
          config: { provider: "antigravity", modeId: "plan", cwd: tmpDir },
          workspaceId: "ws-human-mat",
          background: false,
          metadata: {},
        },
      },
      ctx,
    )) as { config?: { modeId?: string } } | undefined;
    expect(humanRes?.config?.modeId).not.toBe("full-access");
  });

  it("7. verifies turn.after tiering and terminal lingering sub-agent detection with protection boundaries", async () => {
    const mock = createContractMockServer();
    teardown = contribute(mock.server, { dataDir: tmpDir });
    await mock.flushInitialReads();
    seedBots(tmpDir);

    const createTask = mock.registeredRpcHandlers.get(teamCollabBotsTaskCreateRpc.name)!;
    const updateTask = mock.registeredRpcHandlers.get(teamCollabBotsTaskUpdateRpc.name)!;
    const afterHook = mock.registeredHooks.get("agent.create.after")![0]!;
    const turnAfterHook = mock.registeredHooks.get("agent.turn.after")![0]!;

    const taskOk = (await createTask(
      {
        actorMemberId: "alice",
        ownerBotId: "bot-alpha",
        title: "Clean Finish Task",
        status: "in_progress",
      },
      { paseo: {} },
    )) as { task: { taskId: string } };
    const taskActiveOther = (await createTask(
      {
        actorMemberId: "alice",
        ownerBotId: "bot-alpha",
        title: "Other Active Task",
        status: "in_progress",
      },
      { paseo: {} },
    )) as { task: { taskId: string } };

    const archivedIds: string[] = [];
    const liveAgents = new Map<string, Record<string, unknown>>([
      [
        "ag_ok_worker",
        {
          id: "ag_ok_worker",
          title: "OK Worker",
          status: "idle",
          workspaceId: "ws-1",
          updatedAt: new Date(Date.now() - 120_000).toISOString(),
          pendingPermissions: [],
        },
      ],
      [
        "ag_lingering_free",
        {
          id: "ag_lingering_free",
          title: "Free Runner",
          status: "running",
          workspaceId: "ws-1",
          updatedAt: new Date().toISOString(),
          pendingPermissions: [],
        },
      ],
      [
        "ag_lingering_shared",
        {
          id: "ag_lingering_shared",
          title: "Shared Runner",
          status: "running",
          workspaceId: "ws-1",
          updatedAt: new Date().toISOString(),
          pendingPermissions: [],
        },
      ],
    ]);

    const paseoMock = {
      agents: {
        list: async () => ({
          entries: Array.from(liveAgents.values()),
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: (id: string) => ({
          current: () => liveAgents.get(id) ?? null,
          archive: async () => {
            archivedIds.push(id);
            return { archivedAt: new Date().toISOString() };
          },
        }),
      },
    };

    const okAgent = makeStrictHostAgent({
      id: "ag_ok_worker",
      workspaceId: "ws-1",
      parentAgentId: "ag_alpha_pri",
      cwd: tmpDir,
      metadata: { [TEAM_COLLAB_TASK_ID_META_KEY]: taskOk.task.taskId },
    });
    const t0 = Date.parse("2026-12-20T10:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(t0);
      await afterHook({ agent: okAgent } satisfies PluginHookPayload<"agent.create.after">, {
        paseo: paseoMock,
      });
      await turnAfterHook(
        {
          agent: okAgent,
          turnId: "turn_ok",
          outcome: { kind: "completed" },
        } satisfies PluginHookPayload<"agent.turn.after">,
        { paseo: paseoMock },
      );

      // Advance past 15s idle grace and assert pending_confirm + persisted lastTerminalAt BEFORE adding running lingering agents
      vi.setSystemTime(t0 + 20_000);
      const getTask = mock.registeredRpcHandlers.get(teamCollabBotsTaskGetRpc.name)!;
      const beforeLingering = (await getTask(
        { actorMemberId: "alice", taskId: taskOk.task.taskId },
        { paseo: paseoMock },
      )) as {
        detail: {
          task: {
            driftState: string;
            driftReason: string | null;
            links: Array<{ targetId: string; lastTerminalAt?: string | null }>;
          };
        };
      };
      expect(beforeLingering.detail.task.driftState).toBe("pending_confirm");
      expect(beforeLingering.detail.task.driftReason).toBe("execution_finished_unconfirmed");
      expect(
        beforeLingering.detail.task.links.find((l) => l.targetId === "ag_ok_worker")
          ?.lastTerminalAt,
      ).toBe(new Date(t0).toISOString());
    } finally {
      vi.useRealTimers();
    }

    // Give ag_lingering_free genuine bot-child lineage so HIGH #1 ownership check passes
    liveAgents.set("ag_lingering_free", {
      ...liveAgents.get("ag_lingering_free")!,
      parentAgentId: "ag_alpha_pri",
      metadata: { [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: "bot-alpha" },
    });

    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    memoryStore.addTaskLink({
      taskId: taskOk.task.taskId,
      kind: "agent",
      targetId: "ag_lingering_free",
      relation: "executes",
    });
    memoryStore.addTaskLink({
      taskId: taskOk.task.taskId,
      kind: "agent",
      targetId: "ag_lingering_shared",
      relation: "executes",
    });
    memoryStore.addTaskLink({
      taskId: taskOk.task.taskId,
      kind: "agent",
      targetId: "ag_alpha_pri",
      relation: "executes",
    });
    memoryStore.addTaskLink({
      taskId: taskActiveOther.task.taskId,
      kind: "agent",
      targetId: "ag_lingering_shared",
      relation: "executes",
    });
    liveAgents.set("ag_alpha_pri", {
      id: "ag_alpha_pri",
      title: "Alpha Primary",
      status: "running",
      workspaceId: "bot:bot-alpha",
      updatedAt: new Date().toISOString(),
      pendingPermissions: [],
    });
    memoryStore.close();

    // Default close: warns only, archives nothing
    const closeDefault = (await updateTask(
      {
        actorMemberId: "alice",
        taskId: taskOk.task.taskId,
        status: "done",
      },
      { paseo: paseoMock },
    )) as {
      lingeringAgents?: Array<{
        agentId: string;
        archived: boolean;
        protectedReason: string | null;
      }>;
    };
    expect(archivedIds).toEqual([]);
    expect(closeDefault.lingeringAgents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          agentId: "ag_lingering_free",
          archived: false,
          protectedReason: null,
        }),
        expect.objectContaining({
          agentId: "ag_lingering_shared",
          archived: false,
          protectedReason: "shared_with_active_task",
        }),
        expect.objectContaining({
          agentId: "ag_alpha_pri",
          archived: false,
          protectedReason: "managed_bot_thread",
        }),
      ]),
    );

    // Opt-in archive on already-terminal task archives ONLY the unprotected agent
    const closeArchive = (await updateTask(
      {
        actorMemberId: "alice",
        taskId: taskOk.task.taskId,
        archiveLingeringAgents: true,
      },
      { paseo: paseoMock },
    )) as {
      lingeringAgents?: Array<{
        agentId: string;
        archived: boolean;
        protectedReason: string | null;
      }>;
    };
    expect(archivedIds).toEqual(["ag_lingering_free"]);
    expect(
      closeArchive.lingeringAgents?.find((a) => a.agentId === "ag_lingering_free")?.archived,
    ).toBe(true);
    expect(
      closeArchive.lingeringAgents?.find((a) => a.agentId === "ag_lingering_shared")
        ?.protectedReason,
    ).toBe("shared_with_active_task");
    expect(
      closeArchive.lingeringAgents?.find((a) => a.agentId === "ag_alpha_pri")?.protectedReason,
    ).toBe("managed_bot_thread");
  });
});
