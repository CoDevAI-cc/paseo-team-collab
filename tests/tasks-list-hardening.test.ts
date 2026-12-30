// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PluginRpcContract, SettingsDefinition } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { BOT_MEMORY_SCHEMA_VERSION, BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotStore } from "../server/bot-store.js";
import { BotTaskService } from "../server/bot-task-service.js";
import { HostSnapshotService } from "../server/host-snapshot-service.js";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  TEAM_COLLAB_BOT_ID_META_KEY,
  TEAM_COLLAB_TASK_ID_META_KEY,
  teamCollabBotsBrainReadRpc,
  teamCollabBotsGetRpc,
  teamCollabBotsListRpc,
  teamCollabBotsMarkReadRpc,
  teamCollabBotsTaskCreateRpc,
  teamCollabBotsTasksListRpc,
  teamCollabBotsTaskUpdateRpc,
  teamCollabBotsUpdateRpc,
  teamCollabSidebarSnapshotRpc,
} from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

function createTestPluginServer() {
  const rpcs = new Map<string, PluginRpcContract>();
  const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
  const hooks = new Map<string, Array<(payload: unknown, ctx: unknown) => unknown>>();

  const server: PluginServerContext = {
    registerSettings(definition: SettingsDefinition) {
      return {
        read: async () => ({
          status: "ready" as const,
          revision: "rev_1",
          values: definition.schema.parse({
            ...DEFAULT_TEAM_COLLAB_SETTINGS,
            members: [
              {
                id: "jerry",
                name: "Jerry",
                email: "jerry@acme.example",
                teams: ["core"],
                enabled: true,
              },
              {
                id: "alice",
                name: "Alice",
                email: "alice@acme.example",
                teams: ["ops"],
                enabled: true,
              },
            ],
          }),
        }),
        subscribe: () => () => {},
      };
    },
    handle(
      contract: PluginRpcContract | { name: string },
      handler: (input: unknown, ctx: unknown) => Promise<unknown>,
    ) {
      if ("output" in contract) {
        rpcs.set(contract.name, contract);
        handlers.set(contract.name, handler);
      }
    },
    addHook(name: string, handler: (payload: unknown, ctx: unknown) => unknown) {
      const list = hooks.get(name) ?? [];
      list.push(handler);
      hooks.set(name, list);
      return () => {};
    },
    on() {
      return () => {};
    },
    before() {
      return () => {};
    },
    notifications: {
      send: () => {},
    },
    logger: {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    },
    paseo: null,
  } as unknown as PluginServerContext;

  return { server, rpcs, handlers, hooks };
}

function makeDelegation(
  overrides: Partial<import("../shared/contracts.js").BotDelegationRecord> & {
    delegationId: string;
    callerAgentId: string;
    botId: string;
    botName: string;
    botThreadId: string;
    botAgentId: string;
    taskSummary: string;
    mode: "sync" | "async";
    status: import("../shared/contracts.js").BotDelegationRecord["status"];
  },
): import("../shared/contracts.js").BotDelegationRecord {
  const nowIso = "2026-12-29T00:00:00.000Z";
  return {
    callerWorkspaceId: null,
    callerTitle: null,
    actorMemberId: "jerry",
    resultSummary: null,
    callbackDelivered: false,
    callbackAttempts: 0,
    callbackLastError: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    completedAt: null,
    ...overrides,
  };
}

function makeFakePaseo(
  agents: Array<{ id: string; status?: string; title?: string; pendingPermissions?: unknown[] }>,
  onList?: () => Promise<void> | void,
) {
  return {
    host: {
      get: async () => ({ id: "m4-test", label: "M4 Test" }),
    },
    workspaces: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      create: async () => ({ id: "ws_1" }),
    },
    agents: {
      list: async () => {
        if (onList) await onList();
        return {
          entries: agents.map((a) => ({
            id: a.id,
            title: a.title ?? a.id,
            status: a.status ?? "running",
            archivedAt: null,
            background: false,
            workspaceId: "ws_1",
            pendingPermissions: a.pendingPermissions ?? [],
          })),
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
      ref: () => ({
        refresh: async () => null,
        archive: async () => ({ archivedAt: new Date().toISOString() }),
      }),
    },
    providers: {
      snapshot: async () => ({ entries: [] }),
    },
  } as unknown as Parameters<BotTaskService["listTasksForMember"]>[0]["paseo"];
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

describe("BotMemoryStore PR-3 partial indexes and batched lookups", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-mem-pr3-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
  });

  afterEach(() => {
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("creates partial indexes idempotently on user_version = 16 with zero schema changes and usable query plans", () => {
    expect(BOT_MEMORY_SCHEMA_VERSION).toBe(18);
    const dbPath = memoryStore.dbPath;
    memoryStore.close();

    // Verify existing user_version=16 DB without the two new indexes gets them on re-open.
    const rawPre = new DatabaseSync(dbPath);
    rawPre.exec(`
      DROP INDEX IF EXISTS idx_bot_task_links_exec_task;
      DROP INDEX IF EXISTS idx_bot_task_events_progress_note;
      PRAGMA user_version = 16;
    `);
    const colsBefore = {
      tasks: (rawPre.prepare(`PRAGMA table_info(bot_tasks)`).all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
      links: (
        rawPre.prepare(`PRAGMA table_info(bot_task_links)`).all() as Array<{ name: string }>
      ).map((c) => c.name),
      events: (
        rawPre.prepare(`PRAGMA table_info(bot_task_events)`).all() as Array<{ name: string }>
      ).map((c) => c.name),
      dispatches: (
        rawPre.prepare(`PRAGMA table_info(bot_dispatches)`).all() as Array<{ name: string }>
      ).map((c) => c.name),
      delegations: (
        rawPre.prepare(`PRAGMA table_info(bot_delegations)`).all() as Array<{ name: string }>
      ).map((c) => c.name),
    };
    rawPre.close();

    // Re-open twice to verify idempotency.
    const reopened1 = new BotMemoryStore(botStore);
    reopened1.close();
    const reopened2 = new BotMemoryStore(botStore);
    reopened2.close();

    const rawPost = new DatabaseSync(dbPath);
    try {
      const version = Number(
        (rawPost.prepare(`PRAGMA user_version`).get() as { user_version?: number }).user_version ??
          0,
      );
      expect(version).toBe(18);

      const indexes = rawPost
        .prepare(
          `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name IN ('idx_bot_task_links_exec_task', 'idx_bot_task_events_progress_note') ORDER BY name ASC`,
        )
        .all() as Array<{ name: string; sql: string }>;
      expect(indexes.map((i) => i.name)).toEqual([
        "idx_bot_task_events_progress_note",
        "idx_bot_task_links_exec_task",
      ]);
      expect(indexes[0]!.sql).toContain("WHERE event_kind = 'progress_note'");
      expect(indexes[1]!.sql).toContain(
        "WHERE relation IN ('executes', 'delegates') AND kind IN ('agent', 'dispatch', 'delegation')",
      );

      // Verify zero column changes on any task table.
      expect(
        (rawPost.prepare(`PRAGMA table_info(bot_tasks)`).all() as Array<{ name: string }>).map(
          (c) => c.name,
        ),
      ).toEqual(colsBefore.tasks);
      expect(
        (rawPost.prepare(`PRAGMA table_info(bot_task_links)`).all() as Array<{ name: string }>).map(
          (c) => c.name,
        ),
      ).toEqual(colsBefore.links);
      expect(
        (
          rawPost.prepare(`PRAGMA table_info(bot_task_events)`).all() as Array<{ name: string }>
        ).map((c) => c.name),
      ).toEqual(colsBefore.events);
      expect(
        (rawPost.prepare(`PRAGMA table_info(bot_dispatches)`).all() as Array<{ name: string }>).map(
          (c) => c.name,
        ),
      ).toEqual(colsBefore.dispatches);
      expect(
        (
          rawPost.prepare(`PRAGMA table_info(bot_delegations)`).all() as Array<{ name: string }>
        ).map((c) => c.name),
      ).toEqual(colsBefore.delegations);

      // Seed multi-bot, multi-status rows + mixed link kinds + ANALYZE for realistic selectivity.
      const insTask = rawPost.prepare(
        `INSERT INTO bot_tasks (task_id, root_task_id, title, summary, status, priority, owner_bot_id, created_at, updated_at)
         VALUES (?, ?, 't', 's', ?, 'normal', ?, '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z')`,
      );
      const insLink = rawPost.prepare(
        `INSERT INTO bot_task_links (link_id, task_id, kind, target_id, relation, created_at)
         VALUES (?, ?, ?, ?, ?, '2026-12-29T00:00:00.000Z')`,
      );
      const insEvent = rawPost.prepare(
        `INSERT INTO bot_task_events (event_id, task_id, event_kind, actor_kind, summary, created_at)
         VALUES (?, ?, ?, 'bot', 'ev', '2026-12-29T00:00:00.000Z')`,
      );
      const bots = ["bot-a", "bot-b", "bot-c", "bot-d", "bot-e"];
      for (let i = 0; i < 60; i += 1) {
        const tid = `tsk_eqp_${i}`;
        const owner = bots[i % bots.length]!;
        const status = i % 3 === 0 ? "in_progress" : "done";
        insTask.run(tid, tid, status, owner);
        insLink.run(`lnk_exec_${i}`, tid, "dispatch", `disp_${i}`, "executes");
        insLink.run(`lnk_thr_${i}`, tid, "thread", `thr_${i}`, "origin");
        insLink.run(`lnk_ws_${i}`, tid, "workspace", `ws_${i}`, "reference");
        insEvent.run(`ev_note_${i}`, tid, "progress_note");
        insEvent.run(`ev_other_${i}`, tid, "updated");
      }
      rawPost.exec(`ANALYZE;`);

      // Verify EXPLAIN QUERY PLAN without INDEXED BY has no full-table SCAN.
      const execPlanNatural = rawPost
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT t.task_id FROM bot_tasks t
           WHERE t.owner_bot_id IN ('bot-a')
             AND t.status IN ('pending', 'in_progress', 'waiting', 'blocked')
             AND EXISTS (
               SELECT 1 FROM bot_task_links l
               WHERE l.task_id = t.task_id
                 AND l.relation IN ('executes', 'delegates')
                 AND l.kind IN ('agent', 'dispatch', 'delegation')
             )`,
        )
        .all() as Array<{ detail: string }>;
      const execPlanNaturalText = execPlanNatural.map((r) => r.detail).join(" | ");
      console.info(`[PR-3 EQP natural EXISTS] ${execPlanNaturalText}`);
      expect(execPlanNaturalText).not.toMatch(/\bSCAN\s+[lt]\b/);
      expect(execPlanNaturalText).toMatch(
        /idx_bot_task_links_exec_task|sqlite_autoindex_bot_task_links_2/,
      );

      // Verify partial index predicate strictly covers the EXISTS query.
      const execPlanForced = rawPost
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT t.task_id FROM bot_tasks t
           WHERE t.owner_bot_id IN ('bot-a')
             AND t.status IN ('pending', 'in_progress', 'waiting', 'blocked')
             AND EXISTS (
               SELECT 1 FROM bot_task_links l INDEXED BY idx_bot_task_links_exec_task
               WHERE l.task_id = t.task_id
                 AND l.relation IN ('executes', 'delegates')
                 AND l.kind IN ('agent', 'dispatch', 'delegation')
             )`,
        )
        .all() as Array<{ detail: string }>;
      expect(execPlanForced.map((r) => r.detail).join(" | ")).toContain(
        "idx_bot_task_links_exec_task",
      );

      const notePlan = rawPost
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT task_id, summary FROM bot_task_events
           WHERE task_id IN ('tsk_eqp_1', 'tsk_eqp_2') AND event_kind = 'progress_note'
           ORDER BY created_at DESC`,
        )
        .all() as Array<{ detail: string }>;
      expect(notePlan.map((r) => r.detail).join(" | ")).toContain(
        "idx_bot_task_events_progress_note",
      );
    } finally {
      rawPost.close();
      memoryStore = new BotMemoryStore(botStore);
    }
  });

  it("chunks getBotDispatchesByIds, getDelegationsByIds, requesterIds, and listCrossBotDelegationTaskIds", () => {
    const dispatchIds: string[] = [];
    const delegationIds: string[] = [];
    for (let i = 0; i < 420; i += 1) {
      const disp = memoryStore.createBotDispatch({
        sourceBotId: "bot-a",
        sourceThreadId: "thr-a",
        targetAgentId: `ag-${i}`,
        action: "send",
        promptPreview: `p-${i}`,
      });
      dispatchIds.push(disp.dispatchId);
      const del = memoryStore.createDelegation(
        makeDelegation({
          delegationId: `del_${i}`,
          callerAgentId: "ag-caller",
          callerBotId: "bot-a",
          botId: "bot-b",
          botName: "Bot B",
          botThreadId: `thr-del-${i}`,
          botAgentId: `ag-del-${i}`,
          taskSummary: `sum-${i}`,
          mode: "sync",
          status: "completed",
        }),
      );
      delegationIds.push(del.delegationId);
    }

    const dispMap = memoryStore.getBotDispatchesByIds([
      ...dispatchIds,
      dispatchIds[0]!,
      "   ",
      "missing_disp",
    ]);
    expect(dispMap.size).toBe(420);
    expect(dispMap.get(dispatchIds[419]!)?.targetAgentId).toBe("ag-419");

    const delMap = memoryStore.getDelegationsByIds([
      ...delegationIds,
      delegationIds[0]!,
      "",
      "missing_del",
    ]);
    expect(delMap.size).toBe(420);
    expect(delMap.get("del_419")?.botAgentId).toBe("ag-del-419");

    // Cross-bot delegation task lookup & requesterIds filtering
    const tActive = memoryStore.createTask({
      taskId: "tsk_cross_active",
      title: "Cross active",
      ownerBotId: "bot-b",
      status: "in_progress",
      requesterKind: "bot",
      requesterId: "bot:bot-a",
    });
    const tDone = memoryStore.createTask({
      taskId: "tsk_cross_done",
      title: "Cross done",
      ownerBotId: "bot-b",
      status: "done",
      requesterKind: "bot",
      requesterId: "bot:bot-c",
    });
    const tChild = memoryStore.createTask({
      taskId: "tsk_cross_child",
      parentTaskId: tActive.taskId,
      title: "Cross child",
      ownerBotId: "bot-b",
      status: "in_progress",
    });
    memoryStore.createDelegation(
      makeDelegation({
        delegationId: "del_cross_1",
        callerAgentId: "ag-c",
        callerBotId: "bot-a",
        botId: "bot-b",
        botName: "Bot B",
        botThreadId: "thr-cb-1",
        botAgentId: "ag-cb-1",
        taskId: tActive.taskId,
        taskSummary: "active cross",
        mode: "sync",
        status: "completed",
      }),
    );
    memoryStore.createDelegation(
      makeDelegation({
        delegationId: "del_cross_2",
        callerAgentId: "ag-c",
        callerBotId: "bot-a",
        botId: "bot-b",
        botName: "Bot B",
        botThreadId: "thr-cb-2",
        botAgentId: "ag-cb-2",
        taskId: tDone.taskId,
        taskSummary: "done cross",
        mode: "sync",
        status: "completed",
      }),
    );
    memoryStore.createDelegation(
      makeDelegation({
        delegationId: "del_cross_child",
        callerAgentId: "ag-c",
        callerBotId: "bot-a",
        botId: "bot-b",
        botName: "Bot B",
        botThreadId: "thr-cb-3",
        botAgentId: "ag-cb-3",
        taskId: tChild.taskId,
        taskSummary: "child cross",
        mode: "sync",
        status: "running",
      }),
    );

    const activeCross = memoryStore.listCrossBotDelegationTaskIds(["bot-a"], {
      activeOnly: true,
    });
    expect(Array.from(activeCross.keys())).toEqual([tActive.taskId]);
    expect(Array.from(activeCross.get(tActive.taskId) ?? [])).toEqual(["bot-a"]);

    const allCross = memoryStore.listCrossBotDelegationTaskIds(["bot-a"], {
      activeOnly: false,
    });
    expect(Array.from(allCross.keys()).sort()).toEqual([tActive.taskId, tDone.taskId]);

    const reqMatches = memoryStore.listTasks({
      requesterIds: ["bot:bot-a", "bot:bot-c"],
      includeClosed: true,
    });
    expect(reqMatches.rows.map((r) => r.taskId).sort()).toEqual([tActive.taskId, tDone.taskId]);
    expect(memoryStore.listTasks({ requesterIds: ["  "] }).rows).toEqual([]);

    // Cross-chunk (> 400 callerBotIds) limit boundary check
    const manyCallers: string[] = [];
    for (let i = 0; i < 420; i += 1) {
      const callerId = `caller-${String(i).padStart(3, "0")}`;
      manyCallers.push(callerId);
      const taskId = `tsk_mc_${i}`;
      memoryStore.createTask({
        taskId,
        title: `Multi caller ${i}`,
        ownerBotId: "owner-z",
        status: "in_progress",
      });
      memoryStore.createDelegation(
        makeDelegation({
          delegationId: `del_mc_${i}`,
          callerAgentId: `ag-mc-c-${i}`,
          callerBotId: callerId,
          botId: "owner-z",
          botName: "Owner Z",
          botThreadId: `thr-mc-${i}`,
          botAgentId: `ag-mc-${i}`,
          taskId,
          taskSummary: `mc ${i}`,
          mode: "sync",
          status: "completed",
        }),
      );
    }
    const crossLimit5 = memoryStore.listCrossBotDelegationTaskIds(manyCallers, {
      activeOnly: true,
      limit: 5,
    });
    expect(crossLimit5.size).toBe(5);
    const crossLimit405 = memoryStore.listCrossBotDelegationTaskIds(manyCallers, {
      activeOnly: true,
      limit: 405,
    });
    expect(crossLimit405.size).toBe(405);
  });
});

describe("BotTaskService PR-3 deduplicated hydration, counts cache, and burst benchmark", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let hostSnapshotService: HostSnapshotService;
  let taskService: BotTaskService;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-task-pr3-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    hostSnapshotService = new HostSnapshotService();
    taskService = new BotTaskService({
      botStore,
      memoryStore,
      hostSnapshotService,
      getHostId: () => "m4-test",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", teams: ["core"] },
        { id: "alice", name: "Alice", teams: ["ops"] },
      ],
    });
    for (const botId of ["bot-a", "bot-b", "bot-c", "bot-d"]) {
      botStore.upsertBot(
        makeBotDefinition({
          id: botId,
          name: `Bot ${botId}`,
          scope: "team",
          teamSlug: "core",
          ownerMemberId: "jerry",
          primaryAgentId: `ag-primary-${botId}`,
        }),
      );
      memoryStore.upsertThread({
        threadId: `thr-primary-${botId}`,
        botId,
        agentId: `ag-primary-${botId}`,
        title: "Primary",
        titleSource: "user",
        isPrimary: true,
        createdByMemberId: "jerry",
        createdAt: "2026-12-20T00:00:00.000Z",
        lastActivityAt: "2026-12-20T00:00:00.000Z",
      });
    }
  });

  afterEach(() => {
    taskService.dispose();
    hostSnapshotService.dispose();
    memoryStore.close();
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function seedFiftyTasksWithLinks(): { liveAgents: Array<{ id: string; status: string }> } {
    const liveAgents: Array<{ id: string; status: string }> = [
      { id: "ag-primary-bot-a", status: "idle" },
      { id: "ag-primary-bot-b", status: "idle" },
    ];
    for (let i = 0; i < 50; i += 1) {
      const ownerBotId = i % 2 === 0 ? "bot-a" : "bot-b";
      const task = memoryStore.createTask({
        taskId: `tsk_seed_${String(i).padStart(2, "0")}`,
        title: `Seeded task ${i}`,
        summary: `Summary for task ${i}`,
        ownerBotId,
        status: i % 5 === 0 ? "done" : "in_progress",
        priority: i % 3 === 0 ? "high" : "normal",
        requesterKind: i % 4 === 0 ? "bot" : "member",
        requesterId: i % 4 === 0 ? `bot:${ownerBotId === "bot-a" ? "bot-b" : "bot-a"}` : "jerry",
      });
      if (i < 40) {
        const disp = memoryStore.createBotDispatch({
          sourceBotId: ownerBotId,
          sourceThreadId: `thr-primary-${ownerBotId}`,
          targetAgentId: `ag-disp-${i}`,
          taskId: task.taskId,
          action: "send",
          promptPreview: `dispatch ${i}`,
        });
        memoryStore.addTaskLink({
          taskId: task.taskId,
          kind: "dispatch",
          targetId: disp.dispatchId,
          targetBotId: ownerBotId,
          relation: "executes",
        });
        liveAgents.push({ id: `ag-disp-${i}`, status: i % 6 === 0 ? "idle" : "running" });
      }
      if (i < 30) {
        const targetBotId = ownerBotId === "bot-a" ? "bot-b" : "bot-a";
        const del = memoryStore.createDelegation(
          makeDelegation({
            delegationId: `del_seed_${i}`,
            callerAgentId: `ag-primary-${ownerBotId}`,
            callerBotId: ownerBotId,
            botId: targetBotId,
            botName: `Bot ${targetBotId}`,
            botThreadId: `thr-del-${i}`,
            botAgentId: `ag-del-${i}`,
            taskId: task.taskId,
            taskSummary: `delegate ${i}`,
            mode: "async",
            status: i % 3 === 0 ? "completed" : "running",
            createdAt: "2026-12-28T00:00:00.000Z",
            updatedAt: "2026-12-28T00:00:00.000Z",
          }),
        );
        memoryStore.addTaskLink({
          taskId: task.taskId,
          kind: "delegation",
          targetId: del.delegationId,
          targetBotId,
          relation: "delegates",
        });
        liveAgents.push({ id: `ag-del-${i}`, status: "running" });
      }
      if (i % 2 === 0) {
        memoryStore.appendTaskEvent({
          taskId: task.taskId,
          eventKind: "progress_note",
          actorKind: "bot",
          actorId: ownerBotId,
          summary: `note ${i}`,
        });
      }
    }
    return { liveAgents };
  }

  it("hydrates 50 multi-link tasks across many root trees with zero N+1 dispatch/delegation queries and 1 listBots() call", async () => {
    const { liveAgents } = seedFiftyTasksWithLinks();
    const paseo = makeFakePaseo(liveAgents);

    const getDispatchSpy = vi.spyOn(memoryStore, "getBotDispatch");
    const getDelegationSpy = vi.spyOn(memoryStore, "getDelegation");
    const getDispatchesBatchSpy = vi.spyOn(memoryStore, "getBotDispatchesByIds");
    const getDelegationsBatchSpy = vi.spyOn(memoryStore, "getDelegationsByIds");
    const listBotsSpy = vi.spyOn(botStore, "listBots");
    const getBotSpy = vi.spyOn(botStore, "getBot");
    const recentDelGraphSpy = vi.spyOn(memoryStore, "listRecentDelegationsForGraph");
    const listTasksSpy = vi.spyOn(memoryStore, "listTasks");
    const depsBatchSpy = vi.spyOn(memoryStore, "listTaskDependenciesForTasks");

    const res = await taskService.listTasksForMember({
      actorMemberId: "jerry",
      direction: "received",
      limit: 50,
      paseo,
    });

    expect(res.tasks.length).toBe(40);
    expect(res.counts.total).toBe(50);
    expect(res.counts.active).toBe(40);
    expect(getDispatchSpy).toHaveBeenCalledTimes(0);
    expect(getDelegationSpy).toHaveBeenCalledTimes(0);
    expect(getDispatchesBatchSpy.mock.calls.length).toBeLessThanOrEqual(2);
    expect(getDelegationsBatchSpy.mock.calls.length).toBeLessThanOrEqual(2);
    expect(listBotsSpy).toHaveBeenCalledTimes(1);
    expect(getBotSpy).toHaveBeenCalledTimes(0);
    expect(recentDelGraphSpy).toHaveBeenCalledTimes(0);

    // requesterIds batched once instead of N per-bot loops
    const requesterIdSingleCalls = listTasksSpy.mock.calls.filter(
      (call) => typeof call[0]?.requesterId === "string",
    );
    const requesterIdsBatchCalls = listTasksSpy.mock.calls.filter((call) =>
      Array.isArray(call[0]?.requesterIds),
    );
    expect(requesterIdSingleCalls.length).toBe(0);
    expect(requesterIdsBatchCalls.length).toBe(1);

    // Each active received row is hydrated at most once across counts + page hydration
    const hydratedTaskIds = depsBatchSpy.mock.calls.flatMap((call) => call[0]);
    expect(new Set(hydratedTaskIds).size).toBe(hydratedTaskIds.length);
  });

  it("reuses derived counts & HostAgentsSnapshot across pagination/filter switches and invalidates on writes, errors, and races", async () => {
    const { liveAgents } = seedFiftyTasksWithLinks();
    let agentListCalls = 0;
    const paseo = makeFakePaseo(liveAgents, () => {
      agentListCalls += 1;
    });
    const countsSpy = vi.spyOn(memoryStore, "getTaskCountsForBots");

    const baseNow = 1_700_000_000_000;
    const page1 = await taskService.listTasksForMember({
      actorMemberId: "jerry",
      direction: "received",
      limit: 10,
      paseo,
      nowMs: baseNow,
    });
    expect(page1.tasks.length).toBe(10);
    expect(page1.nextCursor).toBe("10");
    expect(agentListCalls).toBe(1);
    expect(countsSpy).toHaveBeenCalledTimes(1);

    // Mutate returned counts copy to verify cache isolation
    page1.counts.active = 99999;

    const page2 = await taskService.listTasksForMember({
      actorMemberId: "jerry",
      direction: "received",
      limit: 10,
      cursor: "10",
      paseo,
      nowMs: baseNow + 200,
    });
    const outbound = await taskService.listTasksForMember({
      actorMemberId: "jerry",
      direction: "outbound",
      limit: 20,
      paseo,
      nowMs: baseNow + 400,
    });
    const allDir = await taskService.listTasksForMember({
      actorMemberId: "jerry",
      direction: "all",
      limit: 20,
      paseo,
      nowMs: baseNow + 500,
    });
    expect(page2.counts.active).toBe(40);
    expect(outbound.counts.active).toBe(40);
    expect(allDir.counts.active).toBe(40);
    expect(agentListCalls).toBe(1);
    expect(countsSpy).toHaveBeenCalledTimes(1);

    // Task write immediately invalidates counts via taskWriteGen
    memoryStore.createTask({
      taskId: "tsk_new_after_cache",
      title: "New task",
      ownerBotId: "bot-a",
      status: "in_progress",
    });
    const afterCreate = await taskService.listTasksForMember({
      actorMemberId: "jerry",
      direction: "received",
      limit: 10,
      paseo,
      nowMs: baseNow + 600,
    });
    expect(afterCreate.counts.total).toBe(51);
    expect(afterCreate.counts.active).toBe(41);
    expect(countsSpy).toHaveBeenCalledTimes(2);

    // Error during counts computation is NOT negative-cached
    const failOnceSpy = vi.spyOn(memoryStore, "getTaskCountsForBots").mockImplementationOnce(() => {
      throw new Error("transient sqlite busy");
    });
    await expect(
      taskService.listTasksForMember({
        actorMemberId: "jerry",
        direction: "received",
        limit: 10,
        paseo,
        nowMs: baseNow + 5_000,
      }),
    ).rejects.toThrow("transient sqlite busy");
    failOnceSpy.mockRestore();

    const recovered = await taskService.listTasksForMember({
      actorMemberId: "jerry",
      direction: "received",
      limit: 10,
      paseo,
      nowMs: baseNow + 5_010,
    });
    expect(recovered.counts.total).toBe(51);

    // In-flight invalidation race: stale resolved counts must NOT overwrite cache
    const svcAny = taskService as unknown as {
      getOrComputeDerivedTaskCounts: (
        key: string,
        nowMs: number,
        loader: () => Promise<Record<string, number>> | Record<string, number>,
      ) => Promise<Record<string, number>>;
    };
    let resolveStale!: (v: Record<string, number>) => void;
    const stalePromise = svcAny.getOrComputeDerivedTaskCounts(
      "race-key",
      baseNow,
      () =>
        new Promise<Record<string, number>>((res) => {
          resolveStale = res;
        }),
    );
    // Write happens while in-flight
    memoryStore.createTask({
      taskId: "tsk_race_write",
      title: "Race task",
      ownerBotId: "bot-a",
      status: "pending",
    });
    resolveStale({ total: 1, active: 1 });
    await stalePromise;

    // Next call must NOT see stale { total: 1 }
    const freshVal = await svcAny.getOrComputeDerivedTaskCounts("race-key", baseNow + 100, () => ({
      total: 52,
      active: 42,
    }));
    expect(freshVal).toEqual({ total: 52, active: 42 });

    // Clock rollback must bypass and refresh cached entry instead of keeping it indefinitely
    const rbHit = await svcAny.getOrComputeDerivedTaskCounts("rb-key", baseNow + 10_000, () => ({
      total: 10,
      active: 10,
    }));
    expect(rbHit).toEqual({ total: 10, active: 10 });
    const rbSame = await svcAny.getOrComputeDerivedTaskCounts("rb-key", baseNow + 10_500, () => ({
      total: 99,
      active: 99,
    }));
    expect(rbSame).toEqual({ total: 10, active: 10 });
    const rbRolledBack = await svcAny.getOrComputeDerivedTaskCounts(
      "rb-key",
      baseNow + 9_999,
      () => ({
        total: 20,
        active: 20,
      }),
    );
    expect(rbRolledBack).toEqual({ total: 20, active: 20 });

    // notifyDelegationUpdated, handleLinkedAgentTurnAfter, and emitTaskChange invalidate taskCountsCache
    memoryStore.addTaskLink({
      taskId: "tsk_seed_00",
      kind: "agent",
      targetId: "ag-turn-link",
      targetBotId: "bot-a",
      relation: "executes",
    });
    const hookCountsSpy = vi.spyOn(memoryStore, "getTaskCountsForBots");
    const warm1 = await taskService.listTasksForMember({
      actorMemberId: "jerry",
      direction: "received",
      limit: 10,
      paseo,
      nowMs: baseNow + 20_000,
    });
    expect(warm1.counts.total).toBe(52);
    expect(hookCountsSpy).toHaveBeenCalledTimes(1);

    taskService.notifyDelegationUpdated({
      delegationId: "del_missing_hook",
      botId: "bot-a",
      botAgentId: "ag-del-hook",
      status: "completed",
    });
    await taskService.listTasksForMember({
      actorMemberId: "jerry",
      direction: "received",
      limit: 10,
      paseo,
      nowMs: baseNow + 20_100,
    });
    expect(hookCountsSpy).toHaveBeenCalledTimes(2);

    await taskService.handleLinkedAgentTurnAfter({
      agentId: "ag-turn-link",
      workspaceId: "ws_1",
      outcomeKind: "completed",
      paseo,
    });
    await taskService.listTasksForMember({
      actorMemberId: "jerry",
      direction: "received",
      limit: 10,
      paseo,
      nowMs: baseNow + 20_200,
    });
    expect(hookCountsSpy).toHaveBeenCalledTimes(3);

    (
      taskService as unknown as {
        emitTaskChange: (p: { botIds: string[]; taskId?: string }) => void;
      }
    ).emitTaskChange({ botIds: ["bot-a"], taskId: "tsk_seed_00" });
    await taskService.listTasksForMember({
      actorMemberId: "jerry",
      direction: "received",
      limit: 10,
      paseo,
      nowMs: baseNow + 20_300,
    });
    expect(hookCountsSpy).toHaveBeenCalledTimes(4);
  });

  it("handles 24 concurrent mixed-filter tasks_list requests without storming agents.list or counts", async () => {
    const { liveAgents } = seedFiftyTasksWithLinks();
    let agentListCalls = 0;
    const paseo = makeFakePaseo(liveAgents, async () => {
      agentListCalls += 1;
      await new Promise((res) => setTimeout(res, 15));
    });
    const countsSpy = vi.spyOn(memoryStore, "getTaskCountsForBots");

    // Note: jerry sees team:core bots (bot-a..d), alice is in team:ops.
    botStore.upsertBot(
      makeBotDefinition({
        id: "bot-ops",
        name: "Bot Ops",
        scope: "team",
        teamSlug: "ops",
        ownerMemberId: "alice",
        primaryAgentId: "ag-primary-bot-ops",
      }),
    );
    memoryStore.createTask({
      taskId: "tsk_ops_only",
      title: "Ops private task",
      ownerBotId: "bot-ops",
      status: "in_progress",
    });

    const requests: Array<{
      actorMemberId: string;
      direction: "received" | "outbound" | "all";
      limit: number;
      cursor?: string;
      statuses?: Array<"pending" | "in_progress" | "done">;
      onlyDriftAlert?: boolean;
    }> = [
      { actorMemberId: "jerry", direction: "received", limit: 10 },
      { actorMemberId: "jerry", direction: "received", limit: 10, cursor: "10" },
      { actorMemberId: "jerry", direction: "received", limit: 20, cursor: "20" },
      { actorMemberId: "jerry", direction: "received", limit: 50 },
      { actorMemberId: "jerry", direction: "outbound", limit: 10 },
      { actorMemberId: "jerry", direction: "outbound", limit: 20, cursor: "10" },
      { actorMemberId: "jerry", direction: "outbound", limit: 50 },
      { actorMemberId: "jerry", direction: "all", limit: 10 },
      { actorMemberId: "jerry", direction: "all", limit: 20, cursor: "10" },
      { actorMemberId: "jerry", direction: "all", limit: 50 },
      { actorMemberId: "jerry", direction: "received", limit: 20, statuses: ["in_progress"] },
      { actorMemberId: "jerry", direction: "received", limit: 20, statuses: ["done"] },
      { actorMemberId: "jerry", direction: "received", limit: 20, onlyDriftAlert: true },
      { actorMemberId: "jerry", direction: "outbound", limit: 20, statuses: ["in_progress"] },
      { actorMemberId: "jerry", direction: "all", limit: 20, statuses: ["done"] },
      { actorMemberId: "jerry", direction: "received", limit: 15 },
      { actorMemberId: "jerry", direction: "received", limit: 15, cursor: "15" },
      { actorMemberId: "jerry", direction: "outbound", limit: 15 },
      { actorMemberId: "jerry", direction: "all", limit: 15 },
      { actorMemberId: "jerry", direction: "received", limit: 25, cursor: "5" },
      { actorMemberId: "jerry", direction: "received", limit: 50, onlyDriftAlert: true },
      { actorMemberId: "alice", direction: "received", limit: 50 },
      { actorMemberId: "alice", direction: "outbound", limit: 50 },
      { actorMemberId: "alice", direction: "all", limit: 50 },
    ];

    const durationsMs: number[] = [];
    const results = await Promise.all(
      requests.map(async (req) => {
        const start = performance.now();
        const res = await taskService.listTasksForMember({ ...req, paseo });
        durationsMs.push(performance.now() - start);
        return { req, res };
      }),
    );

    const sorted = [...durationsMs].sort((a, b) => a - b);
    const p50 = percentile(sorted, 50);
    const p95 = percentile(sorted, 95);
    const max = sorted[sorted.length - 1] ?? 0;

    console.info(
      `[PR-3 benchmark] 24 concurrent mixed-filter requests: p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms max=${max.toFixed(1)}ms agents.list=${agentListCalls} getTaskCountsForBots=${countsSpy.mock.calls.length}`,
    );

    expect(results).toHaveLength(24);
    expect(agentListCalls).toBe(1);
    // Strict member isolation: jerry never sees ops task; alice sees only ops task.
    for (const { req, res } of results) {
      const ids = res.tasks.map((t) => t.taskId);
      if (req.actorMemberId === "jerry") {
        expect(ids).not.toContain("tsk_ops_only");
        expect(res.counts.total).toBe(50);
      } else {
        expect(ids).toEqual(req.direction === "outbound" ? [] : ["tsk_ops_only"]);
        expect(res.counts.total).toBe(1);
      }
    }
    // 24 concurrent requests across 2 actors -> at most 2 counts recomputations!
    expect(countsSpy.mock.calls.length).toBeLessThanOrEqual(2);
    expect(p95).toBeLessThan(500);
  });
});

describe("index.server.ts direct tasks_list read path and narrow taskCountsCache invalidation", () => {
  let tmpDir: string;
  let cleanup: (() => void) | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-tasks-rpc-pr4-"));
  });

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("bypasses outer RpcReadCache for tasks_list while keeping inner taskCountsCache isolation and closing permission.after lag", async () => {
    const { server, handlers, hooks } = createTestPluginServer();
    const res = contribute(server, { dataDir: tmpDir });
    cleanup = typeof res === "function" ? res : undefined;

    let agentListCalls = 0;
    const paseo = makeFakePaseo([{ id: "bot1_ag_0", status: "idle" }], () => {
      agentListCalls += 1;
    });
    const ctx = { paseo };
    const callRpc = (contract: PluginRpcContract, input: unknown) => {
      const handler = handlers.get(contract.name);
      if (!handler) throw new Error(`Missing handler for ${contract.name}`);
      return handler(input, ctx);
    };
    const fireHook = async (name: string, payload: unknown) => {
      for (const h of hooks.get(name) ?? []) {
        await h(payload, ctx);
      }
    };

    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    let taskId = "";
    try {
      botStore.upsertBot(
        makeBotDefinition({
          id: "bot-1",
          name: "Bot 1",
          scope: "personal",
          ownerMemberId: "jerry",
          primaryAgentId: "bot1_ag_0",
        }),
      );
      memoryStore.upsertThread({
        threadId: "thr_bot1",
        botId: "bot-1",
        agentId: "bot1_ag_0",
        title: "Main",
        titleSource: "user",
        isPrimary: true,
        createdByMemberId: "jerry",
        createdAt: "2026-12-20T00:00:00.000Z",
        lastActivityAt: "2026-12-20T00:00:00.000Z",
      });
      const created = (await callRpc(teamCollabBotsTaskCreateRpc, {
        title: "Initial task",
        ownerBotId: "bot-1",
        actorMemberId: "jerry",
      })) as { task: { taskId: string } };
      taskId = created.task.taskId;
      memoryStore.addTaskLink({
        taskId,
        kind: "agent",
        targetId: "ag-linked-db",
        targetBotId: "bot-1",
        relation: "executes",
      });
    } finally {
      memoryStore.close();
    }

    const listSpy = vi.spyOn(BotTaskService.prototype, "listTasksForMember");
    const invalidateCountsSpy = vi.spyOn(BotTaskService.prototype, "invalidateTaskCountsCache");
    const dbCountsSpy = vi.spyOn(BotMemoryStore.prototype, "getTaskCountsForBots");

    // Outer RpcReadCache bucket is gone: repeated RPC calls penetrate to listTasksForMember,
    // while inner taskCountsCache + HostSnapshotService serve warm hits without extra DB/IPC work.
    const warmRef = await callRpc(teamCollabBotsTasksListRpc, {
      actorMemberId: "jerry",
      direction: "received",
    });
    const hitRef = await callRpc(teamCollabBotsTasksListRpc, {
      actorMemberId: "jerry",
      direction: "received",
    });
    expect(hitRef).not.toBe(warmRef);
    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(dbCountsSpy).toHaveBeenCalledTimes(1);
    expect(agentListCalls).toBe(1);
    expect(invalidateCountsSpy).toHaveBeenCalledTimes(0);

    // 1. bots.mark_read MUST NOT invalidate taskCountsCache
    await callRpc(teamCollabBotsMarkReadRpc, { botId: "bot-1", actorMemberId: "jerry" });
    await callRpc(teamCollabBotsTasksListRpc, {
      actorMemberId: "jerry",
      direction: "received",
    });
    expect(invalidateCountsSpy).toHaveBeenCalledTimes(0);
    expect(dbCountsSpy).toHaveBeenCalledTimes(1);
    expect(agentListCalls).toBe(1);

    // 2. Unlinked ordinary agent lifecycle hooks MUST NOT invalidate taskCountsCache
    await fireHook("agent.create.after", { agent: { id: "human-1", metadata: {}, labels: {} } });
    await fireHook("agent.permission.before", {
      agent: { id: "human-1", metadata: {}, labels: {} },
      request: { id: "p-1", name: "Bash", actions: [] },
    });
    await fireHook("agent.close.after", { agent: { id: "human-1", metadata: {}, labels: {} } });
    await fireHook("agent.archive.after", {
      agent: { id: "human-1", metadata: {}, labels: {} },
      archivedAt: new Date().toISOString(),
    });
    expect(invalidateCountsSpy).toHaveBeenCalledTimes(0);

    // 3. Metadata task-id agent create MUST invalidate taskCountsCache
    let prevInvalidations = invalidateCountsSpy.mock.calls.length;
    await fireHook("agent.create.after", {
      agent: { id: "ag-meta-task", metadata: { [TEAM_COLLAB_TASK_ID_META_KEY]: taskId } },
    });
    expect(invalidateCountsSpy.mock.calls.length).toBeGreaterThan(prevInvalidations);

    // 4. DB-linked agent permission.before MUST invalidate taskCountsCache
    prevInvalidations = invalidateCountsSpy.mock.calls.length;
    await fireHook("agent.permission.before", {
      agent: { id: "ag-linked-db", metadata: {}, labels: {} },
      request: { id: "p-2", name: "Bash", actions: [] },
    });
    expect(invalidateCountsSpy.mock.calls.length).toBeGreaterThan(prevInvalidations);

    // 5. DB-linked agent close.after MUST invalidate taskCountsCache
    prevInvalidations = invalidateCountsSpy.mock.calls.length;
    await fireHook("agent.close.after", {
      agent: { id: "ag-linked-db", metadata: {}, labels: {} },
    });
    expect(invalidateCountsSpy.mock.calls.length).toBeGreaterThan(prevInvalidations);

    // 6. Managed bot archive.after MUST invalidate taskCountsCache
    prevInvalidations = invalidateCountsSpy.mock.calls.length;
    await fireHook("agent.archive.after", {
      agent: { id: "bot1_ag_0", metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "bot-1" } },
      archivedAt: new Date().toISOString(),
    });
    expect(invalidateCountsSpy.mock.calls.length).toBeGreaterThan(prevInvalidations);

    // 7. Task update RPC MUST invalidate taskCountsCache and immediately reflect updated title
    prevInvalidations = invalidateCountsSpy.mock.calls.length;
    await callRpc(teamCollabBotsTaskUpdateRpc, {
      taskId,
      title: "Updated task title",
      actorMemberId: "jerry",
    });
    expect(invalidateCountsSpy.mock.calls.length).toBeGreaterThan(prevInvalidations);
    const afterUpdate = (await callRpc(teamCollabBotsTasksListRpc, {
      actorMemberId: "jerry",
      direction: "received",
    })) as { tasks: Array<{ title: string }> };
    expect(afterUpdate.tasks[0]?.title).toBe("Updated task title");

    // 8. Fail-safe: if BotMemoryStore.hasTaskAssociationForAgent throws, conservatively invalidate
    prevInvalidations = invalidateCountsSpy.mock.calls.length;
    const assocSpy = vi
      .spyOn(BotMemoryStore.prototype, "hasTaskAssociationForAgent")
      .mockImplementationOnce(() => {
        throw new Error("db error");
      });
    await fireHook("agent.permission.before", {
      agent: { id: "unknown-ag", metadata: {}, labels: {} },
      request: { id: "p-3", name: "Bash", actions: [] },
    });
    assocSpy.mockRestore();
    expect(invalidateCountsSpy.mock.calls.length).toBeGreaterThan(prevInvalidations);

    // 9. Managed bot agent.permission.before MUST invalidate taskCountsCache even without task link/meta
    prevInvalidations = invalidateCountsSpy.mock.calls.length;
    await fireHook("agent.permission.before", {
      agent: { id: "unlinked-managed-ag", metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "bot-1" } },
      request: { id: "p-4", name: "Bash", actions: [] },
    });
    expect(invalidateCountsSpy.mock.calls.length).toBeGreaterThan(prevInvalidations);

    // 10. Managed bot agent.permission.after MUST invalidate taskCountsCache immediately even with no active delegation
    prevInvalidations = invalidateCountsSpy.mock.calls.length;
    const prevDbCounts = dbCountsSpy.mock.calls.length;
    await fireHook("agent.permission.after", {
      agent: { id: "unlinked-managed-ag", metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "bot-1" } },
      requestId: "p-4",
      resolution: { behavior: "allow", selectedActionId: "allow" },
    });
    expect(invalidateCountsSpy.mock.calls.length).toBeGreaterThan(prevInvalidations);
    await callRpc(teamCollabBotsTasksListRpc, {
      actorMemberId: "jerry",
      direction: "received",
    });
    expect(dbCountsSpy.mock.calls.length).toBeGreaterThan(prevDbCounts);

    // 11. Non-managed agent linked ONLY via bot_threads.agent_id -> bot_tasks.source_thread_id MUST invalidate
    const memThread = new BotMemoryStore(new BotStore({ dataDir: tmpDir }));
    try {
      memThread.upsertThread({
        threadId: "thr_src_only",
        botId: "bot-1",
        agentId: "ag-src-thread-only",
        title: "Source thread",
        titleSource: "user",
        isPrimary: false,
        createdByMemberId: "jerry",
        createdAt: "2026-12-20T00:00:00.000Z",
        lastActivityAt: "2026-12-20T00:00:00.000Z",
      });
      memThread.createTask({
        taskId: "tsk_src_thread_only",
        title: "Src thread task",
        ownerBotId: "bot-1",
        status: "in_progress",
        sourceThreadId: "thr_src_only",
      });
    } finally {
      memThread.close();
    }
    prevInvalidations = invalidateCountsSpy.mock.calls.length;
    await fireHook("agent.permission.before", {
      agent: { id: "ag-src-thread-only", metadata: {}, labels: {} },
      request: { id: "p-5", name: "Bash", actions: [] },
    });
    expect(invalidateCountsSpy.mock.calls.length).toBeGreaterThan(prevInvalidations);

    // 12. Bot profile update RPC MUST invalidate taskCountsCache
    prevInvalidations = invalidateCountsSpy.mock.calls.length;
    await callRpc(teamCollabBotsUpdateRpc, {
      botId: "bot-1",
      name: "Bot 1 Renamed",
      actorMemberId: "jerry",
    });
    expect(invalidateCountsSpy.mock.calls.length).toBeGreaterThan(prevInvalidations);
  });

  it("clears waiting_permission immediately after managed bot agent.permission.after with zero 2s cache lag", async () => {
    const { server, handlers, hooks } = createTestPluginServer();
    const res = contribute(server, { dataDir: tmpDir });
    cleanup = typeof res === "function" ? res : undefined;

    const agents: Array<{
      id: string;
      status?: string;
      title?: string;
      pendingPermissions?: unknown[];
    }> = [{ id: "bot1_ag_perm", status: "idle", pendingPermissions: [] }];
    const paseo = makeFakePaseo(agents);
    const ctx = { paseo };
    const callRpc = (contract: PluginRpcContract, input: unknown) => {
      const handler = handlers.get(contract.name);
      if (!handler) throw new Error(`Missing handler for ${contract.name}`);
      return handler(input, ctx);
    };
    const fireHook = async (name: string, payload: unknown) => {
      for (const h of hooks.get(name) ?? []) {
        await h(payload, ctx);
      }
    };

    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    let taskId = "";
    try {
      botStore.upsertBot(
        makeBotDefinition({
          id: "bot-1",
          name: "Bot 1",
          scope: "personal",
          ownerMemberId: "jerry",
          primaryAgentId: "bot1_ag_perm",
        }),
      );
      memoryStore.upsertThread({
        threadId: "thr_perm",
        botId: "bot-1",
        agentId: "bot1_ag_perm",
        title: "Perm thread",
        titleSource: "user",
        isPrimary: true,
        createdByMemberId: "jerry",
        createdAt: "2026-12-20T00:00:00.000Z",
        lastActivityAt: "2026-12-20T00:00:00.000Z",
      });
      const created = (await callRpc(teamCollabBotsTaskCreateRpc, {
        title: "Perm gated task",
        ownerBotId: "bot-1",
        actorMemberId: "jerry",
      })) as { task: { taskId: string } };
      taskId = created.task.taskId;
      memoryStore.createDelegation(
        makeDelegation({
          delegationId: "del_perm_1",
          callerAgentId: "human-caller",
          botId: "bot-1",
          botName: "Bot 1",
          botThreadId: "thr_perm",
          botAgentId: "bot1_ag_perm",
          taskId,
          taskSummary: "Run command",
          status: "running",
          mode: "async",
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-20T00:00:00.000Z",
        }),
      );
      memoryStore.addTaskLink({
        taskId,
        kind: "delegation",
        targetId: "del_perm_1",
        targetBotId: "bot-1",
        relation: "executes",
      });
    } finally {
      memoryStore.close();
    }

    agents[0]!.pendingPermissions = [{ id: "req_perm_1", name: "Bash", actions: [] }];
    await fireHook("agent.permission.before", {
      agent: { id: "bot1_ag_perm", metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "bot-1" } },
      request: { id: "req_perm_1", name: "Bash", actions: [] },
    });
    const beforeAfter = (await callRpc(teamCollabBotsTasksListRpc, {
      actorMemberId: "jerry",
      direction: "received",
    })) as {
      counts: { waitingPermission: number };
      tasks: Array<{
        taskId: string;
        executionSummary: {
          links: Array<{ kind: string; targetId: string; runtimeStatus?: string }>;
        };
      }>;
    };
    expect(beforeAfter.counts.waitingPermission).toBe(1);
    expect(
      beforeAfter.tasks
        .find((t) => t.taskId === taskId)
        ?.executionSummary.links.find((l) => l.kind === "delegation" && l.targetId === "del_perm_1")
        ?.runtimeStatus,
    ).toBe("waiting_permission");

    // Resolve permission: must immediately flip delegation back to running with no 2s outer/inner lag.
    agents[0]!.pendingPermissions = [];
    await fireHook("agent.permission.after", {
      agent: { id: "bot1_ag_perm", metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "bot-1" } },
      requestId: "req_perm_1",
      resolution: { behavior: "allow", selectedActionId: "allow" },
    });
    const afterResolve = (await callRpc(teamCollabBotsTasksListRpc, {
      actorMemberId: "jerry",
      direction: "received",
    })) as {
      counts: { waitingPermission: number };
      tasks: Array<{
        taskId: string;
        executionSummary: {
          links: Array<{ kind: string; targetId: string; runtimeStatus?: string }>;
        };
      }>;
    };
    expect(afterResolve.counts.waitingPermission).toBe(0);
    expect(
      afterResolve.tasks
        .find((t) => t.taskId === taskId)
        ?.executionSummary.links.find((l) => l.kind === "delegation" && l.targetId === "del_perm_1")
        ?.runtimeStatus,
    ).toBe("running");
  });

  it("narrows unrelated agent lifecycle invalidation to snapshot buckets while keeping bot and task caches fresh", async () => {
    const { server, handlers, hooks } = createTestPluginServer();
    const res = contribute(server, { dataDir: tmpDir });
    cleanup = typeof res === "function" ? res : undefined;

    const paseo = makeFakePaseo([{ id: "bot1_ag_0", status: "idle" }]);
    const ctx = { paseo };
    const callRpc = (contract: PluginRpcContract, input: unknown) => {
      const handler = handlers.get(contract.name);
      if (!handler) throw new Error(`Missing handler for ${contract.name}`);
      return handler(input, ctx);
    };
    const fireHook = async (name: string, payload: unknown) => {
      for (const h of hooks.get(name) ?? []) {
        await h(payload, ctx);
      }
    };

    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    try {
      botStore.upsertBot(
        makeBotDefinition({
          id: "bot-narrow",
          name: "Bot Narrow",
          scope: "personal",
          ownerMemberId: "jerry",
          primaryAgentId: "bot1_ag_0",
        }),
      );
      memoryStore.upsertThread({
        threadId: "thr_bot_narrow",
        botId: "bot-narrow",
        agentId: "bot1_ag_0",
        title: "Main",
        titleSource: "user",
        isPrimary: true,
        createdByMemberId: "jerry",
        createdAt: "2026-12-20T00:00:00.000Z",
        lastActivityAt: "2026-12-20T00:00:00.000Z",
      });
    } finally {
      memoryStore.close();
    }

    const listBotsSpy = vi.spyOn(BotRuntime.prototype, "listBots");
    const getBotSpy = vi.spyOn(BotRuntime.prototype, "getBot");
    const brainSpy = vi.spyOn(BotRuntime.prototype, "readBrain");
    const invalidateCountsSpy = vi.spyOn(BotTaskService.prototype, "invalidateTaskCountsCache");
    const listTasksSpy = vi.spyOn(BotTaskService.prototype, "listTasksForMember");

    const warmAll = async () => {
      await callRpc(teamCollabBotsListRpc, { actorMemberId: "jerry" });
      await callRpc(teamCollabBotsGetRpc, { botId: "bot-narrow", actorMemberId: "jerry" });
      await callRpc(teamCollabBotsBrainReadRpc, { botId: "bot-narrow", actorMemberId: "jerry" });
      await callRpc(teamCollabBotsTasksListRpc, {
        actorMemberId: "jerry",
        direction: "received",
      });
      await callRpc(teamCollabSidebarSnapshotRpc, {});
    };

    await warmAll();
    const afterWarm = {
      listBots: listBotsSpy.mock.calls.length,
      getBot: getBotSpy.mock.calls.length,
      brain: brainSpy.mock.calls.length,
      invalidateCounts: invalidateCountsSpy.mock.calls.length,
      listTasks: listTasksSpy.mock.calls.length,
    };

    // Unrelated human/ordinary agent create/close/archive must NOT flush bots.list, bots.get,
    // bots.brain_read, or call invalidateTaskCountsCache (snapshot buckets still invalidate;
    // hostSnapshotService.invalidateAgents() also bumps liveSnapshotVersion for tasks_list).
    await fireHook("agent.create.after", {
      agent: { id: "unrelated-1", metadata: {}, labels: {} },
    });
    await fireHook("agent.close.after", { agent: { id: "unrelated-1", metadata: {}, labels: {} } });
    await fireHook("agent.archive.after", {
      agent: { id: "unrelated-1", metadata: {}, labels: {} },
      archivedAt: new Date().toISOString(),
    });
    await warmAll();
    expect(listBotsSpy.mock.calls.length).toBe(afterWarm.listBots);
    expect(getBotSpy.mock.calls.length).toBe(afterWarm.getBot);
    expect(brainSpy.mock.calls.length).toBe(afterWarm.brain);
    expect(invalidateCountsSpy.mock.calls.length).toBe(afterWarm.invalidateCounts);
    expect(listTasksSpy.mock.calls.length).toBe(afterWarm.listTasks + 1);

    // Non-managed task-linked agent MUST invalidate taskCountsCache + bots.list + bots.get,
    // while keeping bots.brain_read warm.
    await fireHook("agent.close.after", {
      agent: {
        id: "task-linked-ag",
        metadata: { [TEAM_COLLAB_TASK_ID_META_KEY]: "tsk_ext_1" },
      },
    });
    await warmAll();
    expect(invalidateCountsSpy.mock.calls.length).toBeGreaterThan(afterWarm.invalidateCounts);
    expect(listBotsSpy.mock.calls.length).toBe(afterWarm.listBots + 1);
    expect(getBotSpy.mock.calls.length).toBe(afterWarm.getBot + 1);
    expect(brainSpy.mock.calls.length).toBe(afterWarm.brain);

    // Managed bot lifecycle event MUST invalidate taskCountsCache + bots.list + bots.get + bots.brain_read.
    const beforeManaged = {
      listBots: listBotsSpy.mock.calls.length,
      getBot: getBotSpy.mock.calls.length,
      brain: brainSpy.mock.calls.length,
      invalidateCounts: invalidateCountsSpy.mock.calls.length,
    };
    await fireHook("agent.archive.after", {
      agent: { id: "bot1_ag_0", metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "bot-narrow" } },
      archivedAt: new Date().toISOString(),
    });
    await warmAll();
    expect(invalidateCountsSpy.mock.calls.length).toBeGreaterThan(beforeManaged.invalidateCounts);
    expect(listBotsSpy.mock.calls.length).toBe(beforeManaged.listBots + 1);
    expect(getBotSpy.mock.calls.length).toBe(beforeManaged.getBot + 1);
    expect(brainSpy.mock.calls.length).toBe(beforeManaged.brain + 1);
  });
});
