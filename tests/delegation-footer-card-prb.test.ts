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
import { DelegationFooterCardStore } from "../server/delegation-footer-store.js";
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

describe("P1b-2 PR-B: server bottom delegation live card append & dedup state", () => {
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

  it("keeps RPC/subscription names strictly within ^[a-z][a-z0-9.-]*$ and performs zero DB schema migration", () => {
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

    expect(verBefore).toBe(17);
    expect(BOT_MEMORY_SCHEMA_VERSION).toBe(17);
    expect(colsBefore).toHaveLength(33);

    const store = new DelegationFooterCardStore(botStore.botsRootDir);
    store.registerPendingDelegation({
      delegationId: "del_nomig_1",
      callerAgentId: "ag_caller_1",
      rawTask: "## 目标\n验证零数据库迁移",
      createdAtMs: 1_700_000_000_000,
    });
    store.commitAppendedBatch(
      [{ delegationId: "del_nomig_1", callId: "call_nomig_1", createdAtMs: 1_700_000_000_000 }],
      "m4",
    );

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

    expect(verAfter).toBe(17);
    expect(tablesAfter).toEqual(tablesBefore);
    expect(colsAfter).toHaveLength(33);
  });

  it("appends dcard_<delegationId> to Human/Dispatched caller timeline bottom (never to sub-bot) and broadcasts footer state", async () => {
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

    const pushedSnapshots: DelegationFooterStateSnapshot[] = [];
    const subAbort = new AbortController();
    coordinator.subscribeDelegationFooterState((snap) => {
      pushedSnapshots.push(snap);
    }, subAbort.signal);
    await Promise.resolve();
    expect(pushedSnapshots).toHaveLength(1);
    expect(pushedSnapshots[0]?.footerCutoffAtMs).toBeNull();
    expect(pushedSnapshots[0]?.footerDelegationIds).toEqual([]);

    const delegateTool = getDelegateTool(coordinator);
    const toolRes = await delegateTool.execute(
      {
        botId: "qa-bot",
        task: "## 目标\n验证普通会话底部委派卡追加\n\n## 背景\n不应追加到子 Bot。",
        mode: "async",
      },
      {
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
        signal: new AbortController().signal,
      },
    );

    const structured = toolRes.structuredContent as {
      delegationId: string;
      threadId: string;
    };
    expect(structured.delegationId).toMatch(/^del_/);
    const delRecord = memoryStore.getDelegation(structured.delegationId)!;
    expect(delRecord.callerAgentId).toBe("ag_human_caller");
    expect(delRecord.botAgentId).not.toBe("ag_human_caller");

    caller.timelineEntries = [
      { turnId: "turn_h1", item: { type: "user_message", text: "请让 QA 跑一下验证" } },
      makeDelegateToolCallEntry({
        turnId: "turn_h1",
        callId: "call_human_delegate_01",
        delegationId: structured.delegationId,
        botId: "qa-bot",
        botName: "QA Sentinel",
        threadId: structured.threadId,
        threadTitle: "验证普通会话底部委派卡追加",
        task: "## 目标\n验证普通会话底部委派卡追加",
      }),
      { turnId: "turn_h1", item: { type: "assistant_message", text: "已委派给 QA Sentinel。" } },
    ];

    expect(caller.appendedItems).toHaveLength(0);

    await coordinator.handleCallerTurnAfter(caller.id, harness.paseo, {
      turnId: "turn_h1",
      timelinePage: { entries: caller.timelineEntries },
    });

    expect(caller.appendedItems).toHaveLength(1);
    const appended = caller.appendedItems[0]!;
    expect(appended.id).toBe(`dcard_${structured.delegationId}`);
    expect(appended.kind).toBe(TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND);
    expect(appended.data.isFooterCard).toBe(true);
    expect(appended.data.delegationId).toBe(structured.delegationId);
    expect(appended.data.callId).toBe("call_human_delegate_01");
    expect(appended.data.title).toBe("验证普通会话底部委派卡追加");

    // Sub-bot timeline MUST have zero appended footer cards, even after sub-bot finishes its own turn!
    const subBotAgent = harness.agents.get(delRecord.botAgentId)!;
    expect(subBotAgent.appendedItems).toHaveLength(0);
    await coordinator.handleBotTurnAfter({
      botAgentId: delRecord.botAgentId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "QA checks passed.",
      turnId: "turn_sub_1",
      paseo: harness.paseo,
    });
    expect(subBotAgent.appendedItems).toHaveLength(0);

    const latestState = coordinator.getDelegationFooterState();
    expect(latestState.revision).toBe(1);
    expect(latestState.footerCutoffAtMs).toEqual(expect.any(Number));
    expect(latestState.footerCutoffAtMs!).toBeGreaterThan(1e12);
    expect(latestState.footerDelegationIds).toContain(structured.delegationId);
    expect(latestState.footerCallIds).toContain("call_human_delegate_01");
    expect(pushedSnapshots.at(-1)).toEqual(latestState);

    subAbort.abort();
  });

  it("appends dcard_<delegationId> to Managed Bot-as-caller timeline bottom in handleBotTurnAfter (never to child bot)", async () => {
    const harness = createFooterTestPaseo();
    const ctoBot = makeBotDefinition({
      id: "cto-bot",
      name: "CTO",
      ownerMemberId: "jerry",
      scope: "personal",
      isPrimaryPersonalBot: true,
      primaryAgentId: "ag_cto_primary",
      allowedDelegateBotIds: ["be-bot"],
    });
    const beBot = makeBotDefinition({
      id: "be-bot",
      name: "Backend Engineer",
      ownerMemberId: "jerry",
      scope: "personal",
    });
    botStore.upsertBot(ctoBot);
    botStore.upsertBot(beBot);

    const ctoAgent = harness.registerAgent({
      id: "ag_cto_primary",
      workspaceId: null,
      cwd: path.join(botStore.botsRootDir, "cto-bot"),
      title: "CTO Primary",
      status: "idle",
      labels: {},
      metadata: {
        [TEAM_COLLAB_BOT_ID_META_KEY]: "cto-bot",
        [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_cto_primary",
      },
    });
    memoryStore.upsertThread({
      threadId: "thr_cto_primary",
      botId: "cto-bot",
      agentId: "ag_cto_primary",
      title: "Main",
      isPrimary: true,
      createdByMemberId: "jerry",
      createdAt: "2026-12-29T00:00:00.000Z",
      lastActivityAt: "2026-12-29T00:00:00.000Z",
    });

    const delegateTool = getDelegateTool(coordinator);
    const res = await delegateTool.execute(
      {
        botId: "be-bot",
        task: "目标：实现订单幂等锁与单测",
        mode: "async",
      },
      {
        agent: {
          id: ctoAgent.id,
          workspaceId: null,
          parentAgentId: null,
          provider: "claude",
          cwd: ctoAgent.cwd,
          title: ctoAgent.title,
          background: false,
          metadata: ctoAgent.metadata as never,
        },
        paseo: harness.paseo,
        signal: new AbortController().signal,
      },
    );

    const structured = res.structuredContent as { delegationId: string; threadId: string };
    const delRecord = memoryStore.getDelegation(structured.delegationId)!;

    ctoAgent.timelineEntries = [
      makeDelegateToolCallEntry({
        turnId: "turn_cto_1",
        callId: "call_cto_del_01",
        delegationId: structured.delegationId,
        botId: "be-bot",
        botName: "Backend Engineer",
        threadId: structured.threadId,
        threadTitle: "实现订单幂等锁与单测",
        task: "目标：实现订单幂等锁与单测",
      }),
      {
        turnId: "turn_cto_1",
        item: { type: "assistant_message", text: "我已派发给 Backend Engineer 执行。" },
      },
    ];

    await coordinator.handleBotTurnAfter({
      botAgentId: ctoAgent.id,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultText: "我已派发给 Backend Engineer 执行。",
      turnId: "turn_cto_1",
      timelinePage: { entries: ctoAgent.timelineEntries },
      paseo: harness.paseo,
    });

    expect(ctoAgent.appendedItems).toHaveLength(1);
    expect(ctoAgent.appendedItems[0]?.id).toBe(`dcard_${structured.delegationId}`);
    expect(ctoAgent.appendedItems[0]?.data.callId).toBe("call_cto_del_01");

    const beAgent = harness.agents.get(delRecord.botAgentId)!;
    expect(beAgent.appendedItems).toHaveLength(0);
  });

  it("enforces idempotency across turn-after replays, concurrent calls, daemon restarts, transient errors, and closed/archived callers", async () => {
    const harness = createFooterTestPaseo();
    const workerBot = makeBotDefinition({
      id: "worker-bot",
      name: "Worker",
      ownerMemberId: "jerry",
      scope: "personal",
    });
    botStore.upsertBot(workerBot);

    const caller = harness.registerAgent({
      id: "ag_idem_caller",
      workspaceId: "ws_main",
      cwd: "/repos/paseo-team-collab",
      title: "Idempotency Session",
      status: "closed",
      labels: {},
      metadata: {
        [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER,
        [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["worker-bot"],
      },
    });

    const delegateTool = getDelegateTool(coordinator);
    const res = await delegateTool.execute(
      {
        botId: "worker-bot",
        task: "修复并发与重启幂等测试",
        mode: "async",
      },
      {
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
        signal: new AbortController().signal,
      },
    );
    const { delegationId, threadId } = res.structuredContent as {
      delegationId: string;
      threadId: string;
    };

    const timelineEntries = [
      makeDelegateToolCallEntry({
        turnId: "turn_idem_1",
        callId: "call_idem_01",
        delegationId,
        botId: "worker-bot",
        botName: "Worker",
        threadId,
        threadTitle: "修复并发与重启幂等测试",
        task: "修复并发与重启幂等测试",
      }),
    ];

    // 0. Closed caller agent: skipped safely without appending or marking footerDelegationIds
    await coordinator.handleCallerTurnAfter(caller.id, harness.paseo, {
      turnId: "turn_idem_1",
      timelinePage: { entries: timelineEntries },
    });
    expect(caller.appendedItems).toHaveLength(0);
    expect(coordinator.hasAppendedDelegationFooterCard(delegationId)).toBe(false);

    // Reopen caller agent, test archived guard too
    caller.status = "idle";
    caller.archivedAt = "2026-12-29T01:00:00.000Z";
    await coordinator.handleCallerTurnAfter(caller.id, harness.paseo, {
      turnId: "turn_idem_1",
      timelinePage: { entries: timelineEntries },
    });
    expect(caller.appendedItems).toHaveLength(0);
    expect(coordinator.hasAppendedDelegationFooterCard(delegationId)).toBe(false);
    caller.archivedAt = null;

    // 1. Transient append error on attempt 1: must NOT throw, must NOT persist idempotency marker!
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    caller.appendBehavior = async () => {
      throw new Error("transient timeline write timeout");
    };
    await expect(
      coordinator.handleCallerTurnAfter(caller.id, harness.paseo, {
        turnId: "turn_idem_1",
        timelinePage: { entries: timelineEntries },
      }),
    ).resolves.toBeUndefined();

    expect(caller.appendedItems).toHaveLength(0);
    expect(coordinator.hasAppendedDelegationFooterCard(delegationId)).toBe(false);
    expect(coordinator.getDelegationFooterState().footerDelegationIds).toEqual([]);
    expect(coordinator.getDelegationFooterState().footerCallIds).toEqual([]);

    // 2. Concurrent turn-after calls once append recovers: slow append runs ONLY ONCE!
    let appendInvocations = 0;
    caller.appendBehavior = async () => {
      appendInvocations += 1;
      await new Promise((resolve) => setTimeout(resolve, 25));
    };

    await Promise.all([
      coordinator.handleCallerTurnAfter(caller.id, harness.paseo, {
        turnId: "turn_idem_1",
        timelinePage: { entries: timelineEntries },
      }),
      coordinator.handleCallerTurnAfter(caller.id, harness.paseo, {
        turnId: "turn_idem_1",
        timelinePage: { entries: timelineEntries },
      }),
    ]);

    expect(appendInvocations).toBe(1);
    expect(caller.appendedItems).toHaveLength(1);
    expect(coordinator.hasAppendedDelegationFooterCard(delegationId)).toBe(true);

    // 3. Same-process replay: still 1
    await coordinator.handleCallerTurnAfter(caller.id, harness.paseo, {
      turnId: "turn_idem_1",
      timelinePage: { entries: timelineEntries },
    });
    expect(appendInvocations).toBe(1);

    // 4. Simulated daemon restart (brand-new coordinator reading persisted delegation-footer-cards.json): still 1!
    const restartedCoordinator = buildCoordinator();
    expect(restartedCoordinator.hasAppendedDelegationFooterCard(delegationId)).toBe(true);
    expect(restartedCoordinator.getDelegationFooterState().footerDelegationIds).toEqual([
      delegationId,
    ]);
    expect(restartedCoordinator.getDelegationFooterState().footerCallIds).toEqual(["call_idem_01"]);

    await restartedCoordinator.handleCallerTurnAfter(caller.id, harness.paseo, {
      turnId: "turn_idem_1",
      timelinePage: { entries: timelineEntries },
    });
    expect(appendInvocations).toBe(1);
    expect(caller.appendedItems).toHaveLength(1);
    warnSpy.mockRestore();
  });

  it("caps persisted footerDelegationIds and footerCallIds at DELEGATION_FOOTER_STATE_MAX_IDS", () => {
    const store = new DelegationFooterCardStore(botStore.botsRootDir);
    const batch = Array.from({ length: DELEGATION_FOOTER_STATE_MAX_IDS + 25 }, (_, idx) => ({
      delegationId: `del_cap_${idx}`,
      callId: `call_cap_${idx}`,
      createdAtMs: 1_700_000_000_000 + idx,
      appendedAtMs: 1_700_000_001_000 + idx,
    }));
    const snap = store.commitAppendedBatch(batch, "m4")!;
    expect(snap.footerDelegationIds).toHaveLength(DELEGATION_FOOTER_STATE_MAX_IDS);
    expect(snap.footerCallIds).toHaveLength(DELEGATION_FOOTER_STATE_MAX_IDS);
    expect(snap.footerDelegationIds[0]).toBe("del_cap_25");
    expect(snap.footerDelegationIds.at(-1)).toBe(`del_cap_${DELEGATION_FOOTER_STATE_MAX_IDS + 24}`);

    const reloaded = new DelegationFooterCardStore(botStore.botsRootDir).getSnapshot("m4");
    expect(reloaded.footerDelegationIds).toHaveLength(DELEGATION_FOOTER_STATE_MAX_IDS);
    expect(reloaded.footerCallIds).toHaveLength(DELEGATION_FOOTER_STATE_MAX_IDS);
  });

  it("wires index.server.ts RPC, subscription, and agent.turn.after hook end-to-end", async () => {
    const serverDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-prb-entry-"));
    const harness = createFooterTestPaseo();
    const rpcHandlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const subHandlers = new Map<
      string,
      (input: unknown, ctx: { push: (ev: unknown) => void; signal: AbortSignal }) => void
    >();
    const hooks = new Map<string, Array<(payload: unknown, ctx: unknown) => Promise<unknown>>>();

    const serverCleanup: PluginCleanup = contributeServer(
      {
        registerSettings: (def) => ({
          read: async () => ({
            status: "ready" as const,
            revision: "r1",
            values: def.schema.parse(DEFAULT_TEAM_COLLAB_SETTINGS),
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
        before: () => () => {},
        registerProvider: () => {},
        registerUsageSource: () => {},
        registerWorktreeManager: () => () => {},
        registerTunnelProvider: () => () => {},
        notifications: { send: async () => ({ status: "deduplicated" }) },
      },
      { dataDir: serverDir },
    );

    try {
      const footerRpc = rpcHandlers.get(teamCollabBotsDelegationFooterStateRpc.name)!;
      expect(footerRpc).toBeTypeOf("function");
      const initialRpcState = (await footerRpc(
        {},
        { paseo: harness.paseo },
      )) as DelegationFooterStateSnapshot;
      expect(initialRpcState.revision).toBe(0);
      expect(initialRpcState.footerDelegationIds).toEqual([]);

      const footerSub = subHandlers.get(teamCollabBotsDelegationFooterEventsSubscription.name)!;
      expect(footerSub).toBeTypeOf("function");
      const pushedFromServer: DelegationFooterStateSnapshot[] = [];
      const serverSubAbort = new AbortController();
      footerSub(
        {},
        { push: (ev) => pushedFromServer.push(ev as never), signal: serverSubAbort.signal },
      );
      await Promise.resolve();
      expect(pushedFromServer).toHaveLength(1);

      // Trigger real agent.turn.after hook on human caller whose turn timeline contains a team_bot_delegate tool_call
      const caller = harness.registerAgent({
        id: "ag_e2e_caller",
        workspaceId: "ws_main",
        cwd: serverDir,
        title: "E2E Caller",
        status: "idle",
        labels: {},
        metadata: { [TEAM_COLLAB_OWNER_META_KEY]: JERRY_OWNER },
        timelineEntries: [
          makeDelegateToolCallEntry({
            turnId: "turn_e2e_1",
            callId: "call_e2e_1",
            delegationId: "del_e2e_1",
            botId: "qa-bot",
            botName: "QA",
            threadId: "thr_e2e_1",
            threadTitle: "E2E Delegation",
            task: "Run E2E verification",
          }),
          { turnId: "turn_e2e_1", item: { type: "assistant_message", text: "Delegated to QA." } },
        ],
      });

      const turnAfterHook = hooks.get("agent.turn.after")?.[0];
      expect(turnAfterHook).toBeTypeOf("function");
      await turnAfterHook!(
        {
          agent: {
            id: caller.id,
            workspaceId: "ws_main",
            parentAgentId: null,
            provider: "claude",
            cwd: serverDir,
            title: "E2E Caller",
            background: false,
            metadata: caller.metadata as never,
          },
          turnId: "turn_e2e_1",
          outcome: { kind: "completed" },
        },
        { paseo: harness.paseo },
      );

      expect(caller.appendedItems).toHaveLength(1);
      expect(caller.appendedItems[0]?.id).toBe("dcard_del_e2e_1");
      expect(pushedFromServer.at(-1)?.footerDelegationIds).toEqual(["del_e2e_1"]);
      expect(pushedFromServer.at(-1)?.footerCallIds).toEqual(["call_e2e_1"]);

      const afterRpcState = (await footerRpc(
        {},
        { paseo: harness.paseo },
      )) as DelegationFooterStateSnapshot;
      expect(afterRpcState.revision).toBe(1);
      expect(afterRpcState.footerDelegationIds).toEqual(["del_e2e_1"]);
      expect(afterRpcState.footerCallIds).toEqual(["call_e2e_1"]);

      serverSubAbort.abort();
    } finally {
      await serverCleanup();
      fs.rmSync(serverDir, { recursive: true, force: true });
    }
  });
});
