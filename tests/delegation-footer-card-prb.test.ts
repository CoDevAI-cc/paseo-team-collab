// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PluginCleanup } from "@getpaseo/plugin";
import type { AgentToolDefinition, PluginHookContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contributeServer from "../index.server.js";
import { BotDelegationCoordinator } from "../server/bot-delegation.js";
import { BOT_MEMORY_SCHEMA_VERSION, BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotScheduler } from "../server/bot-scheduler.js";
import { BotStore } from "../server/bot-store.js";
import { SecretStore } from "../server/secret-store.js";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  TEAM_COLLAB_ATTACHED_BOTS_META_KEY,
  TEAM_COLLAB_BOT_ID_META_KEY,
  TEAM_COLLAB_BOT_THREAD_ID_META_KEY,
  TEAM_COLLAB_OWNER_META_KEY,
  teamCollabBotsDelegationFooterEventsSubscription,
  teamCollabBotsDelegationFooterStateRpc,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import {
  DELEGATION_FOOTER_STATE_MAX_IDS,
  TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND,
  type DelegationCardPluginTimelineItem,
  type DelegationFooterStateSnapshot,
} from "../shared/delegation-card-model.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

const STRICT_RPC_NAME_RE = /^[a-z][a-z0-9.-]*$/;

const ROSTER: TeamMemberProfile[] = [
  { id: "jerry", name: "Jerry", email: "jerry@example.com", teams: ["core"], enabled: true },
];

const JERRY_OWNER = {
  id: "jerry",
  name: "Jerry",
  email: "jerry@example.com",
  kind: "member" as const,
  assignedAt: "2026-12-29T00:00:00.000Z",
};

interface MockTimelineAgent {
  id: string;
  workspaceId: string | null;
  cwd: string;
  title: string | null;
  status: "idle" | "running" | "closed";
  archivedAt?: string | null;
  labels: Record<string, string>;
  metadata: Record<string, unknown>;
  appendedItems: DelegationCardPluginTimelineItem[];
  timelineEntries: Array<Record<string, unknown>>;
  appendBehavior?: (item: unknown) => Promise<void>;
}

function createFooterTestPaseo() {
  let seq = 1;
  const agents = new Map<string, MockTimelineAgent>();
  const sentMessages: Array<{ agentId: string; text: string }> = [];

  const toSnap = (ag: MockTimelineAgent) => ({
    id: ag.id,
    workspaceId: ag.workspaceId,
    provider: "claude",
    cwd: ag.cwd,
    title: ag.title,
    status: ag.status,
    background: false,
    archivedAt: ag.archivedAt ?? null,
    labels: ag.labels,
    metadata: ag.metadata,
    pendingPermissions: [],
    capabilities: { tools: true },
    waitingOn: 0,
    localWaitingOn: 0,
  });

  const makeRef = (agentId: string) => ({
    id: agentId,
    backgroundWork: { list: async () => [] },
    current: () => {
      const ag = agents.get(agentId);
      return ag ? toSnap(ag) : null;
    },
    refresh: async () => {
      const ag = agents.get(agentId);
      return ag ? { agent: toSnap(ag) } : null;
    },
    get: async () => {
      const ag = agents.get(agentId);
      return ag ? { agent: toSnap(ag) } : null;
    },
    send: async (text: string) => {
      sentMessages.push({ agentId, text });
    },
    setMetadata: async (patch: Record<string, unknown>) => {
      const ag = agents.get(agentId);
      if (!ag) throw new Error(`Missing agent ${agentId}`);
      ag.metadata = { ...ag.metadata, ...patch };
      return { agent: toSnap(ag) };
    },
    timeline: {
      append: async (item: unknown) => {
        const ag = agents.get(agentId);
        if (!ag) throw new Error(`Missing agent ${agentId}`);
        if (ag.appendBehavior) {
          await ag.appendBehavior(item);
        }
        ag.appendedItems.push(item as DelegationCardPluginTimelineItem);
      },
      refetch: async () => {
        const ag = agents.get(agentId);
        return { entries: ag?.timelineEntries ?? [], pageInfo: { hasMore: false } };
      },
    },
  });

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "m4", label: "Mac Studio" },
        hosts: [],
      }),
    },
    providers: {
      snapshot: async () => ({
        entries: [
          { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
        ],
      }),
    },
    workspaces: {
      list: async () => ({
        records: [
          {
            workspace: {
              id: "ws_main",
              name: "paseo-team-collab",
              projectId: "proj_main",
              projectName: "paseo-team-collab",
              workspaceDirectory: "/repos/paseo-team-collab",
              branch: "feat/delegation-card-p1b2-prb",
              metadata: { [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER },
            },
          },
        ],
        pageInfo: { hasNextPage: false, endCursor: null },
      }),
      get: async () => ({
        workspace: {
          id: "ws_main",
          name: "paseo-team-collab",
          projectId: "proj_main",
          projectName: "paseo-team-collab",
          workspaceDirectory: "/repos/paseo-team-collab",
          branch: "feat/delegation-card-p1b2-prb",
          metadata: { [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER },
        },
      }),
      ref: () => ({
        current: () => ({
          id: "ws_main",
          name: "paseo-team-collab",
          projectId: "proj_main",
          projectName: "paseo-team-collab",
          workspaceDirectory: "/repos/paseo-team-collab",
          branch: "feat/delegation-card-p1b2-prb",
          metadata: { [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER },
        }),
        refresh: async () => ({
          id: "ws_main",
          name: "paseo-team-collab",
          projectId: "proj_main",
          projectName: "paseo-team-collab",
          workspaceDirectory: "/repos/paseo-team-collab",
          branch: "feat/delegation-card-p1b2-prb",
          metadata: { [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER },
        }),
      }),
    },
    agents: {
      create: async (input: {
        workspaceId?: string | null;
        cwd?: string;
        title?: string;
        labels?: Record<string, string>;
        metadata?: Record<string, unknown>;
      }) => {
        const id = `ag_sub_${seq++}`;
        agents.set(id, {
          id,
          workspaceId: input.workspaceId ?? null,
          cwd: input.cwd ?? "/tmp/bot",
          title: input.title ?? null,
          status: "idle",
          labels: input.labels ?? {},
          metadata: input.metadata ?? {},
          appendedItems: [],
          timelineEntries: [],
        });
        return makeRef(id);
      },
      get: async (id: string) => {
        const ag = agents.get(id);
        return ag ? { agent: toSnap(ag) } : null;
      },
      list: async () => ({
        entries: Array.from(agents.values()).map((ag) => ({ agent: toSnap(ag) })),
        pageInfo: { hasNextPage: false, endCursor: null },
      }),
      ref: (id: string) => makeRef(id),
    },
  } as unknown as PluginHookContext["paseo"];

  return {
    paseo,
    agents,
    sentMessages,
    registerAgent(
      init: Omit<MockTimelineAgent, "appendedItems" | "timelineEntries"> & {
        timelineEntries?: Array<Record<string, unknown>>;
      },
    ): MockTimelineAgent {
      const state: MockTimelineAgent = {
        ...init,
        appendedItems: [],
        timelineEntries: init.timelineEntries ?? [],
      };
      agents.set(state.id, state);
      return state;
    },
  };
}

function makeDelegateToolCallEntry(params: {
  turnId: string;
  callId: string;
  delegationId: string;
  botId: string;
  botName: string;
  threadId: string;
  threadTitle: string;
  task: string;
}) {
  return {
    turnId: params.turnId,
    item: {
      type: "tool_call",
      callId: params.callId,
      name: "team_bot_delegate",
      status: "completed",
      detail: {
        type: "unknown",
        input: {
          botId: params.botId,
          task: params.task,
          mode: "async",
        },
        output: {
          structuredContent: {
            delegationId: params.delegationId,
            botId: params.botId,
            botName: params.botName,
            threadId: params.threadId,
            threadTitle: params.threadTitle,
            intent: "task",
            mode: "async",
            status: "running",
          },
        },
      },
    },
  };
}

describe("P1b-2 PR-B: server bottom delegation live card queue, flush & dedup persistence", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let secretStore: SecretStore;
  let runtime: BotRuntime;
  let scheduler: BotScheduler;
  let coordinator: BotDelegationCoordinator;

  const buildCoordinator = () =>
    new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getScheduler: () => scheduler,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });

  const getDelegateTool = (coord: BotDelegationCoordinator): AgentToolDefinition => {
    const tools = (
      coord as unknown as {
        createAgentDelegationTools(): AgentToolDefinition[];
      }
    ).createAgentDelegationTools();
    const found = tools.find((t) => t.name === "team_bot_delegate");
    if (!found) {
      throw new Error("Missing team_bot_delegate tool");
    }
    return found;
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-prb-footer-"));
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
    coordinator = buildCoordinator();
  });

  afterEach(() => {
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("keeps RPC/subscription names strictly within ^[a-z][a-z0-9.-]*$ and performs zero DB schema migration", async () => {
    expect(STRICT_RPC_NAME_RE.test(teamCollabBotsDelegationFooterStateRpc.name)).toBe(true);
    expect(STRICT_RPC_NAME_RE.test(teamCollabBotsDelegationFooterEventsSubscription.name)).toBe(
      true,
    );

    const dbPath = path.join(botStore.botsRootDir, "bots.sqlite");
    const dbBefore = new DatabaseSync(dbPath, { readOnly: true });
    const tablesBefore = (
      dbBefore
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC`)
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    const colsBefore = dbBefore.prepare(`PRAGMA table_info(bot_delegations)`).all() as Array<{
      name: string;
    }>;
    const verBefore = (dbBefore.prepare(`PRAGMA user_version`).get() as { user_version: number })
      .user_version;
    dbBefore.close();

    expect(verBefore).toBe(20);
    expect(BOT_MEMORY_SCHEMA_VERSION).toBe(20);
    expect(colsBefore).toHaveLength(33);

    const harness = createFooterTestPaseo();
    const caller = harness.registerAgent({
      id: "ag_nomig_caller",
      workspaceId: "ws_main",
      cwd: "/repos/paseo-team-collab",
      title: "No Migration Check",
      status: "idle",
      labels: {},
      metadata: { [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER },
    });
    coordinator.enqueueCallerFooterCard(caller.id, {
      delegationId: "del_nomig_1",
      callId: "call_nomig_1",
      taskId: null,
      botId: "qa",
      botName: "QA",
      threadId: "thr_1",
      threadTitle: "Check",
      intent: "task",
      mode: "async",
      title: null,
      rawTask: "## 目标\n验证零数据库迁移",
      taskSummary: "验证零数据库迁移",
      initialStatus: "running",
      verdict: null,
      resultSummary: null,
      isError: false,
    });
    const flushed = await coordinator.flushCallerTurnFooterCards(caller.id, harness.paseo);
    expect(flushed).toEqual(["del_nomig_1"]);

    const statePath = path.join(botStore.botsRootDir, "delegation-footer-state.json");
    expect(fs.existsSync(statePath)).toBe(true);

    const dbAfter = new DatabaseSync(dbPath, { readOnly: true });
    const tablesAfter = (
      dbAfter
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC`)
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    const colsAfter = dbAfter.prepare(`PRAGMA table_info(bot_delegations)`).all() as Array<{
      name: string;
    }>;
    const verAfter = (dbAfter.prepare(`PRAGMA user_version`).get() as { user_version: number })
      .user_version;
    dbAfter.close();

    expect(verAfter).toBe(20);
    expect(tablesAfter).toEqual(tablesBefore);
    expect(colsAfter).toHaveLength(33);
  });

  it("enqueues footer cards across all 4 team_bot_delegate return paths (async, terminal, paused, async_fallback) and includes Delegation ID in terminal text", async () => {
    const harness = createFooterTestPaseo();
    const qaBot = makeBotDefinition({
      id: "qa-bot",
      name: "QA Sentinel",
      ownerMemberId: "jerry",
      scope: "personal",
    });
    botStore.upsertBot(qaBot);

    const caller = harness.registerAgent({
      id: "ag_human_caller",
      workspaceId: "ws_main",
      cwd: "/repos/paseo-team-collab",
      title: "Feature Session",
      status: "idle",
      labels: {},
      metadata: {
        [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER,
        [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["qa-bot"],
      },
    });

    const delegateTool = getDelegateTool(coordinator);
    const makeCtx = (callId?: string, signal?: AbortSignal) =>
      ({
        ...(callId ? { callId } : {}),
        agent: {
          id: caller.id,
          workspaceId: caller.workspaceId,
          parentAgentId: null,
          provider: "claude",
          cwd: caller.cwd,
          title: caller.title,
          background: false,
          metadata: caller.metadata as never,
        },
        paseo: harness.paseo,
        signal: signal ?? new AbortController().signal,
      }) as Parameters<AgentToolDefinition["execute"]>[1];

    // Path 1: async
    const asyncRes = await delegateTool.execute(
      {
        botId: "qa-bot",
        task: "## 目标\n验证异步路径底部委派卡",
        mode: "async",
        threadMode: "new_thread",
      },
      makeCtx("call_path_async"),
    );
    const delAsync = (asyncRes.structuredContent as { delegationId: string }).delegationId;

    // Path 2: sync terminal (includes · Delegation ID: <id> in [Bot Result ...])
    const termPromise = delegateTool.execute(
      {
        botId: "qa-bot",
        task: "目标：验证同步完成路径",
        mode: "sync",
        timeoutSec: 10,
        threadMode: "new_thread",
      },
      makeCtx("call_path_terminal"),
    );
    await new Promise((r) => setTimeout(r, 20));
    const activeTerm = memoryStore
      .listDelegationsForCaller(caller.id, 10)
      .find((d) => d.delegationId !== delAsync)!;
    await coordinator.handleBotTurnAfter({
      botAgentId: activeTerm.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "Sync terminal passed.",
      paseo: harness.paseo,
    });
    const termRes = await termPromise;
    expect(termRes.text).toContain(`· Delegation ID: ${activeTerm.delegationId}`);

    // Path 3: sync paused (waiting_permission)
    const pausedPromise = delegateTool.execute(
      {
        botId: "qa-bot",
        task: "目标：验证暂停审批路径",
        mode: "sync",
        timeoutSec: 10,
        threadMode: "new_thread",
      },
      makeCtx("call_path_paused"),
    );
    await new Promise((r) => setTimeout(r, 20));
    const activePaused = memoryStore
      .listDelegationsForCaller(caller.id, 10)
      .find(
        (d) =>
          d.delegationId !== delAsync &&
          d.delegationId !== activeTerm.delegationId &&
          d.status === "running",
      )!;
    coordinator.handleBotPermissionRequested(activePaused.botAgentId);
    const pausedRes = await pausedPromise;
    expect(pausedRes.text).toContain("waiting for user approval");

    // Path 4: sync -> async_fallback (signal aborted / timeout)
    const fallbackAbort = new AbortController();
    const fallbackPromise = delegateTool.execute(
      {
        botId: "qa-bot",
        task: "目标：验证同步超时转异步路径",
        mode: "sync",
        timeoutSec: 10,
        threadMode: "new_thread",
      },
      makeCtx("call_path_fallback", fallbackAbort.signal),
    );
    await new Promise((r) => setTimeout(r, 20));
    fallbackAbort.abort();
    const fallbackRes = await fallbackPromise;
    const delFallback = (fallbackRes.structuredContent as { delegationId: string }).delegationId;
    expect((fallbackRes.structuredContent as { mode: string }).mode).toBe("async_fallback");

    // Flush caller turn footer cards -> all 4 appended to caller (0 appended to any sub-bot!)
    const flushedIds = await coordinator.flushCallerTurnFooterCards(caller.id, harness.paseo);
    expect(flushedIds).toEqual([
      delAsync,
      activeTerm.delegationId,
      activePaused.delegationId,
      delFallback,
    ]);
    expect(caller.appendedItems.map((it) => it.id)).toEqual([
      `dcard_${delAsync}`,
      `dcard_${activeTerm.delegationId}`,
      `dcard_${activePaused.delegationId}`,
      `dcard_${delFallback}`,
    ]);
    for (const item of caller.appendedItems) {
      expect(item.kind).toBe(TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND);
      expect(item.data.placement).toBe("footer");
    }

    for (const [id, ag] of harness.agents.entries()) {
      if (id !== caller.id) {
        expect(ag.appendedItems).toHaveLength(0);
      }
    }

    const state = coordinator.getDelegationFooterState();
    expect(state.cutoffAtMs).toEqual(expect.any(Number));
    expect(state.cutoffAtMs!).toBeGreaterThan(1e12);
    expect(state.delegationIds).toEqual(flushedIds);
    expect(state.callIds).toEqual([
      "call_path_async",
      "call_path_terminal",
      "call_path_paused",
      "call_path_fallback",
    ]);
  });

  it("bounds per-agent queue at 32 with delegationId dedup, clears on releaseAgentRuntimeState, and enforces idempotency across concurrency/restart/errors", async () => {
    const harness = createFooterTestPaseo();
    const caller = harness.registerAgent({
      id: "ag_queue_caller",
      workspaceId: "ws_main",
      cwd: "/repos/paseo-team-collab",
      title: "Queue Session",
      status: "idle",
      labels: {},
      metadata: { [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER },
    });

    // 1. Cap at 32 + dedup on same delegationId
    for (let i = 0; i < 36; i += 1) {
      coordinator.enqueueCallerFooterCard(caller.id, {
        delegationId: `del_q_${i}`,
        callId: `call_q_${i}`,
        taskId: null,
        botId: "qa",
        botName: "QA",
        threadId: "thr_q",
        threadTitle: "Q",
        intent: "task",
        mode: "async",
        title: `Title ${i}`,
        rawTask: `Task ${i}`,
        taskSummary: `Task ${i}`,
        initialStatus: "running",
        verdict: null,
        resultSummary: null,
        isError: false,
      });
    }
    // Re-enqueue del_q_10 with updated callId -> deduplicated in-place
    coordinator.enqueueCallerFooterCard(caller.id, {
      delegationId: "del_q_10",
      callId: "call_q_10_updated",
      taskId: null,
      botId: "qa",
      botName: "QA",
      threadId: "thr_q",
      threadTitle: "Q",
      intent: "task",
      mode: "async",
      title: "Title 10 Updated",
      rawTask: "Task 10",
      taskSummary: "Task 10",
      initialStatus: "running",
      verdict: null,
      resultSummary: null,
      isError: false,
    });

    const flushed32 = await coordinator.flushCallerTurnFooterCards(caller.id, harness.paseo);
    expect(flushed32).toHaveLength(32);
    expect(flushed32[0]).toBe("del_q_4");
    expect(coordinator.getDelegationFooterState().callIds).toContain("call_q_10_updated");

    // 2. releaseAgentRuntimeState clears pending queue
    coordinator.enqueueCallerFooterCard(caller.id, {
      delegationId: "del_released",
      callId: "call_released",
      taskId: null,
      botId: "qa",
      botName: "QA",
      threadId: "thr_q",
      threadTitle: "Q",
      intent: "task",
      mode: "async",
      title: null,
      rawTask: "Task",
      taskSummary: "Task",
      initialStatus: "running",
      verdict: null,
      resultSummary: null,
      isError: false,
    });
    coordinator.releaseAgentRuntimeState(caller.id);
    expect(await coordinator.flushCallerTurnFooterCards(caller.id, harness.paseo)).toEqual([]);

    // 3. Closed / archived / transient append error do NOT persist idempotency marker
    caller.appendedItems.length = 0;
    caller.status = "closed";
    coordinator.enqueueCallerFooterCard(caller.id, {
      delegationId: "del_closed_skip",
      callId: "call_closed_skip",
      taskId: null,
      botId: "qa",
      botName: "QA",
      threadId: "thr_q",
      threadTitle: "Q",
      intent: "task",
      mode: "async",
      title: null,
      rawTask: "Task",
      taskSummary: "Task",
      initialStatus: "running",
      verdict: null,
      resultSummary: null,
      isError: false,
    });
    expect(await coordinator.flushCallerTurnFooterCards(caller.id, harness.paseo)).toEqual([]);
    expect(coordinator.hasAppendedDelegationFooterCard("del_closed_skip")).toBe(false);

    caller.status = "idle";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    caller.appendBehavior = async () => {
      throw new Error("transient append failure");
    };
    coordinator.enqueueCallerFooterCard(caller.id, {
      delegationId: "del_err_retry",
      callId: "call_err_retry",
      taskId: null,
      botId: "qa",
      botName: "QA",
      threadId: "thr_q",
      threadTitle: "Q",
      intent: "task",
      mode: "async",
      title: null,
      rawTask: "Task",
      taskSummary: "Task",
      initialStatus: "running",
      verdict: null,
      resultSummary: null,
      isError: false,
    });
    expect(await coordinator.flushCallerTurnFooterCards(caller.id, harness.paseo)).toEqual([]);
    expect(coordinator.hasAppendedDelegationFooterCard("del_err_retry")).toBe(false);

    // 4. Recovery + concurrent in-flight lock + daemon restart persistence
    let slowAppends = 0;
    caller.appendBehavior = async () => {
      slowAppends += 1;
      await new Promise((r) => setTimeout(r, 25));
    };
    coordinator.enqueueCallerFooterCard(caller.id, {
      delegationId: "del_err_retry",
      callId: "call_err_retry",
      taskId: null,
      botId: "qa",
      botName: "QA",
      threadId: "thr_q",
      threadTitle: "Q",
      intent: "task",
      mode: "async",
      title: null,
      rawTask: "Task",
      taskSummary: "Task",
      initialStatus: "running",
      verdict: null,
      resultSummary: null,
      isError: false,
    });
    const flush1 = coordinator.flushCallerTurnFooterCards(caller.id, harness.paseo);
    // Re-enqueue same ID while flush1 is still awaiting timeline.append
    coordinator.enqueueCallerFooterCard(caller.id, {
      delegationId: "del_err_retry",
      callId: "call_err_retry",
      taskId: null,
      botId: "qa",
      botName: "QA",
      threadId: "thr_q",
      threadTitle: "Q",
      intent: "task",
      mode: "async",
      title: null,
      rawTask: "Task",
      taskSummary: "Task",
      initialStatus: "running",
      verdict: null,
      resultSummary: null,
      isError: false,
    });
    const flush2 = coordinator.flushCallerTurnFooterCards(caller.id, harness.paseo);
    const [r1, r2] = await Promise.all([flush1, flush2]);
    expect(r1).toEqual(["del_err_retry"]);
    expect(r2).toEqual([]);
    expect(slowAppends).toBe(1);

    // Daemon restart: new coordinator reads <dataDir>/bots/delegation-footer-state.json
    const restarted = buildCoordinator();
    expect(restarted.hasAppendedDelegationFooterCard("del_err_retry")).toBe(true);
    restarted.enqueueCallerFooterCard(caller.id, {
      delegationId: "del_err_retry",
      callId: "call_err_retry",
      taskId: null,
      botId: "qa",
      botName: "QA",
      threadId: "thr_q",
      threadTitle: "Q",
      intent: "task",
      mode: "async",
      title: null,
      rawTask: "Task",
      taskSummary: "Task",
      initialStatus: "running",
      verdict: null,
      resultSummary: null,
      isError: false,
    });
    expect(await restarted.flushCallerTurnFooterCards(caller.id, harness.paseo)).toEqual([]);
    expect(slowAppends).toBe(1);
    warnSpy.mockRestore();
  });

  it("caps persisted delegationIds and callIds at 2000 FIFO in delegation-footer-state.json", () => {
    const statePath = path.join(botStore.botsRootDir, "delegation-footer-state.json");
    const overIds = Array.from(
      { length: DELEGATION_FOOTER_STATE_MAX_IDS + 20 },
      (_, idx) => `del_fifo_${idx}`,
    );
    const overCalls = Array.from(
      { length: DELEGATION_FOOTER_STATE_MAX_IDS + 20 },
      (_, idx) => `call_fifo_${idx}`,
    );
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        cutoffAtMs: 1_700_000_000, // seconds -> normalized to ms
        delegationIds: overIds,
        callIds: overCalls,
      }),
    );

    const reloaded = buildCoordinator().getDelegationFooterState();
    expect(reloaded.cutoffAtMs).toBe(1_700_000_000_000);
    expect(reloaded.delegationIds).toHaveLength(DELEGATION_FOOTER_STATE_MAX_IDS);
    expect(reloaded.callIds).toHaveLength(DELEGATION_FOOTER_STATE_MAX_IDS);
    expect(reloaded.delegationIds[0]).toBe("del_fifo_20");
    expect(reloaded.callIds[0]).toBe("call_fifo_20");
  });

  it("flushes footer cards in index.server.ts agent.turn.after for BOTH Human-as-caller and Managed-Bot-as-caller (COO -> CTO)", async () => {
    const serverDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-prb-e2e-"));
    const harness = createFooterTestPaseo();
    const rpcHandlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const subHandlers = new Map<
      string,
      (input: unknown, ctx: { push: (ev: unknown) => void; signal: AbortSignal }) => void
    >();
    const hooks = new Map<string, Array<(payload: unknown, ctx: unknown) => Promise<unknown>>>();

    // Pre-seed COO and CTO bots in serverDir before starting server
    const seedStore = new BotStore({ dataDir: serverDir });
    seedStore.upsertBot(
      makeBotDefinition({
        id: "coo-bot",
        name: "COO",
        ownerMemberId: "jerry",
        scope: "personal",
        isPrimaryPersonalBot: true,
        primaryAgentId: "ag_coo_primary",
        allowedDelegateBotIds: ["cto-bot"],
      }),
    );
    seedStore.upsertBot(
      makeBotDefinition({
        id: "cto-bot",
        name: "CTO",
        ownerMemberId: "jerry",
        scope: "personal",
      }),
    );
    const seedMem = new BotMemoryStore(seedStore);
    seedMem.upsertThread({
      threadId: "thr_coo_primary",
      botId: "coo-bot",
      agentId: "ag_coo_primary",
      title: "COO Main",
      isPrimary: true,
      createdByMemberId: "jerry",
      createdAt: "2026-12-29T00:00:00.000Z",
      lastActivityAt: "2026-12-29T00:00:00.000Z",
    });
    seedMem.close();

    const serverCleanup: PluginCleanup = contributeServer(
      {
        registerSettings: (def) => ({
          read: async () => ({
            status: "ready" as const,
            revision: "r1",
            values: def.schema.parse({
              ...DEFAULT_TEAM_COLLAB_SETTINGS,
              members: ROSTER,
            }),
          }),
          subscribe: () => () => {},
        }),
        handle: (contract, handler) => {
          if ("output" in contract) {
            rpcHandlers.set(contract.name, handler as never);
          } else {
            subHandlers.set(contract.name, handler as never);
          }
        },
        addHook: (name, handler) => {
          const arr = hooks.get(name) ?? [];
          arr.push(handler as never);
          hooks.set(name, arr);
          return () => {};
        },
        on: () => () => {},
        before: (name, handler) => {
          const arr = hooks.get(name) ?? [];
          arr.push(handler as never);
          hooks.set(name, arr);
          return () => {};
        },
        registerProvider: () => {},
        registerUsageSource: () => {},
        registerWorktreeManager: () => () => {},
        registerTunnelProvider: () => () => {},
        notifications: { send: async () => ({ status: "deduplicated" }) },
      },
      { dataDir: serverDir },
    );

    try {
      const openBeforeHook = hooks.get("agent.open.before")?.[0];
      const turnAfterHook = hooks.get("agent.turn.after")?.[0];
      expect(openBeforeHook).toBeTypeOf("function");
      expect(turnAfterHook).toBeTypeOf("function");

      // 1. Managed Bot-as-caller (COO -> CTO)
      const cooAgent = harness.registerAgent({
        id: "ag_coo_primary",
        workspaceId: null,
        cwd: path.join(seedStore.botsRootDir, "coo-bot"),
        title: "COO Primary",
        status: "idle",
        labels: {},
        metadata: {
          [TEAM_COLLAB_BOT_ID_META_KEY]: "coo-bot",
          [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_coo_primary",
        },
      });
      const openRes = (await openBeforeHook!(
        {
          request: {
            agentId: cooAgent.id,
            workspaceId: null,
            cwd: cooAgent.cwd,
            metadata: cooAgent.metadata,
            tools: [],
          },
        },
        { paseo: harness.paseo },
      )) as { tools?: AgentToolDefinition[] };
      const liveDelegateTool = openRes?.tools?.find((t) => t.name === "team_bot_delegate");
      expect(liveDelegateTool).toBeDefined();

      const cooDelOut = await liveDelegateTool!.execute(
        {
          botId: "cto-bot",
          task: "请 CTO 审核 P1b-2 PR-B 方案",
          mode: "async",
        },
        {
          agent: {
            id: cooAgent.id,
            workspaceId: null,
            parentAgentId: null,
            provider: "claude",
            cwd: cooAgent.cwd,
            title: cooAgent.title,
            background: false,
            metadata: cooAgent.metadata as never,
          },
          paseo: harness.paseo,
          signal: new AbortController().signal,
        },
      );
      const cooDelStruct = cooDelOut.structuredContent as {
        delegationId: string;
        threadId: string;
      };
      cooAgent.timelineEntries = [
        makeDelegateToolCallEntry({
          turnId: "turn_coo_1",
          callId: "call_coo_to_cto_1",
          delegationId: cooDelStruct.delegationId,
          botId: "cto-bot",
          botName: "CTO",
          threadId: cooDelStruct.threadId,
          threadTitle: "审核方案",
          task: "请 CTO 审核 P1b-2 PR-B 方案",
        }),
        { turnId: "turn_coo_1", item: { type: "assistant_message", text: "已转交 CTO 审核。" } },
      ];

      await turnAfterHook!(
        {
          agent: {
            id: cooAgent.id,
            workspaceId: null,
            parentAgentId: null,
            provider: "claude",
            cwd: cooAgent.cwd,
            title: cooAgent.title,
            background: false,
            metadata: cooAgent.metadata,
          },
          turnId: "turn_coo_1",
          outcome: { kind: "completed" },
        },
        { paseo: harness.paseo },
      );

      expect(cooAgent.appendedItems).toHaveLength(1);
      expect(cooAgent.appendedItems[0]?.id).toBe(`dcard_${cooDelStruct.delegationId}`);
      expect(cooAgent.appendedItems[0]?.data.callId).toBe("call_coo_to_cto_1");

      // 2. Human-as-caller -> CTO
      const humanCaller = harness.registerAgent({
        id: "ag_human_e2e",
        workspaceId: "ws_main",
        cwd: serverDir,
        title: "Human Caller",
        status: "idle",
        labels: {},
        metadata: {
          [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER,
          [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["cto-bot"],
        },
      });
      const humanDelOut = await liveDelegateTool!.execute(
        {
          botId: "cto-bot",
          task: "检查人类会话底部活卡",
          mode: "async",
          threadMode: "new_thread",
        },
        {
          agent: {
            id: humanCaller.id,
            workspaceId: "ws_main",
            parentAgentId: null,
            provider: "claude",
            cwd: serverDir,
            title: "Human Caller",
            background: false,
            metadata: humanCaller.metadata as never,
          },
          paseo: harness.paseo,
          signal: new AbortController().signal,
        },
      );
      const humanDelStruct = humanDelOut.structuredContent as {
        delegationId: string;
        threadId: string;
      };
      humanCaller.timelineEntries = [
        makeDelegateToolCallEntry({
          turnId: "turn_human_1",
          callId: "call_human_to_cto_1",
          delegationId: humanDelStruct.delegationId,
          botId: "cto-bot",
          botName: "CTO",
          threadId: humanDelStruct.threadId,
          threadTitle: "检查人类会话底部活卡",
          task: "检查人类会话底部活卡",
        }),
        { turnId: "turn_human_1", item: { type: "assistant_message", text: "已委派 CTO。" } },
      ];

      await turnAfterHook!(
        {
          agent: {
            id: humanCaller.id,
            workspaceId: "ws_main",
            parentAgentId: null,
            provider: "claude",
            cwd: serverDir,
            title: "Human Caller",
            background: false,
            metadata: humanCaller.metadata,
          },
          turnId: "turn_human_1",
          outcome: { kind: "completed" },
        },
        { paseo: harness.paseo },
      );

      expect(humanCaller.appendedItems).toHaveLength(1);
      expect(humanCaller.appendedItems[0]?.id).toBe(`dcard_${humanDelStruct.delegationId}`);

      const footerRpc = rpcHandlers.get(teamCollabBotsDelegationFooterStateRpc.name)!;
      const rpcState = (await footerRpc(
        {},
        { paseo: harness.paseo },
      )) as DelegationFooterStateSnapshot;
      expect(rpcState.cutoffAtMs).toEqual(expect.any(Number));
      expect(rpcState.delegationIds).toEqual([
        cooDelStruct.delegationId,
        humanDelStruct.delegationId,
      ]);
      expect(rpcState.callIds).toEqual(["call_coo_to_cto_1", "call_human_to_cto_1"]);
    } finally {
      await serverCleanup();
      fs.rmSync(serverDir, { recursive: true, force: true });
    }
  });

  it("isolates current()/getDelegation() exceptions per entry without blocking sibling cards (HIGH-1) and clears state on dispose() (MEDIUM-3)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const harness = createFooterTestPaseo();
    const caller = harness.registerAgent({
      id: "ag_high1_caller",
      workspaceId: "ws_main",
      cwd: "/repos/paseo-team-collab",
      title: "Isolation Session",
      status: "idle",
      labels: {},
      metadata: { [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER },
    });

    // 1. handle.current() throwing resolves [] cleanly without persisting
    const brokenRefPaseo = {
      agents: {
        ref: () => ({
          current: () => {
            throw new Error("current() exploded");
          },
          timeline: { append: async () => {} },
        }),
      },
    } as unknown as PluginHookContext["paseo"];
    coordinator.enqueueCallerFooterCard(caller.id, {
      delegationId: "del_curr_boom",
      callId: "call_curr_boom",
      taskId: null,
      botId: "qa",
      botName: "QA",
      threadId: "thr_1",
      threadTitle: "T1",
      intent: "task",
      mode: "async",
      title: null,
      rawTask: "Task",
      taskSummary: "Task",
      initialStatus: "running",
      verdict: null,
      resultSummary: null,
      isError: false,
    });
    await expect(
      coordinator.flushCallerTurnFooterCards(caller.id, brokenRefPaseo),
    ).resolves.toEqual([]);
    expect(coordinator.hasAppendedDelegationFooterCard("del_curr_boom")).toBe(false);

    // 2. Per-entry getDelegation() throwing on entry #1 does NOT block entry #2 in the same turn
    coordinator.enqueueCallerFooterCard(caller.id, {
      delegationId: "del_bad_entry",
      callId: "call_bad_entry",
      taskId: null,
      botId: "qa",
      botName: "QA",
      threadId: "thr_1",
      threadTitle: "T1",
      intent: "task",
      mode: "async",
      title: null,
      rawTask: "Bad Task",
      taskSummary: "Bad Task",
      initialStatus: "running",
      verdict: null,
      resultSummary: null,
      isError: false,
    });
    coordinator.enqueueCallerFooterCard(caller.id, {
      delegationId: "del_good_entry",
      callId: "call_good_entry",
      taskId: null,
      botId: "qa",
      botName: "QA",
      threadId: "thr_1",
      threadTitle: "T1",
      intent: "task",
      mode: "async",
      title: "健康委派卡",
      rawTask: "Good Task",
      taskSummary: "Good Task",
      initialStatus: "running",
      verdict: null,
      resultSummary: null,
      isError: false,
    });

    const origGetDel = memoryStore.getDelegation.bind(memoryStore);
    const getDelSpy = vi.spyOn(memoryStore, "getDelegation").mockImplementation((id: string) => {
      if (id === "del_bad_entry") {
        throw new Error("sqlite transient read error on del_bad_entry");
      }
      return origGetDel(id);
    });

    const flushed = await coordinator.flushCallerTurnFooterCards(caller.id, harness.paseo);
    expect(flushed).toEqual(["del_good_entry"]);
    expect(caller.appendedItems.map((i) => i.id)).toEqual(["dcard_del_good_entry"]);
    expect(coordinator.hasAppendedDelegationFooterCard("del_bad_entry")).toBe(false);
    expect(coordinator.hasAppendedDelegationFooterCard("del_good_entry")).toBe(true);
    getDelSpy.mockRestore();

    // 3. dispose() clears footerStateSubscribers and pendingFooterCardsByCallerAgentId (MEDIUM-3)
    const pushed: DelegationFooterStateSnapshot[] = [];
    const subAbort = new AbortController();
    coordinator.subscribeDelegationFooterState((snap) => pushed.push(snap), subAbort.signal);
    await Promise.resolve();
    expect(pushed).toHaveLength(1);

    coordinator.enqueueCallerFooterCard(caller.id, {
      delegationId: "del_disposed_pending",
      callId: "call_disposed_pending",
      taskId: null,
      botId: "qa",
      botName: "QA",
      threadId: "thr_1",
      threadTitle: "T1",
      intent: "task",
      mode: "async",
      title: null,
      rawTask: "Disposed",
      taskSummary: "Disposed",
      initialStatus: "running",
      verdict: null,
      resultSummary: null,
      isError: false,
    });
    coordinator.dispose();

    const internal = coordinator as unknown as {
      footerStateSubscribers: Set<unknown>;
      pendingFooterCardsByCallerAgentId: Map<string, unknown>;
    };
    expect(internal.footerStateSubscribers.size).toBe(0);
    expect(internal.pendingFooterCardsByCallerAgentId.size).toBe(0);
    expect(await coordinator.flushCallerTurnFooterCards(caller.id, harness.paseo)).toEqual([]);

    subAbort.abort();
    warnSpy.mockRestore();
  });
});
