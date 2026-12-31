// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotGraphService } from "../server/bot-graph-service.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import { BotTaskService } from "../server/bot-task-service.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  aggregateFoldedTopologyEdges,
  BotGraphTopologyPayloadSchema,
  dedupeCrossKindEdgeItems,
  inferOrgArchetype,
  type BotGraphTopologyEdge,
} from "../shared/bot-graph-model.js";
import { DEFAULT_BOT_GUARDRAILS, type BotDefinition } from "../shared/bots.js";
import type { TeamMemberProfile } from "../shared/settings.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

function makeMember(id: string, name: string, teams: string[]): TeamMemberProfile {
  return {
    id,
    name,
    email: `${id}@example.com`,
    teams,
    enabled: true,
  };
}

function makeTeamBot(
  id: string,
  name: string,
  ownerMemberId: string,
  teamSlug = "platform",
): BotDefinition {
  return makeBotDefinition({
    id,
    name,
    shortName: name.slice(0, 6),
    scope: "team",
    teamSlug,
    ownerMemberId,
    primaryAgentId: `ag_${id}`,
    guardrails: { ...DEFAULT_BOT_GUARDRAILS, writePolicy: "safe-auto" },
  });
}

function makePersonalBot(id: string, name: string, ownerMemberId: string): BotDefinition {
  return makeBotDefinition({
    id,
    name,
    shortName: name.slice(0, 6),
    scope: "personal",
    teamSlug: null,
    ownerMemberId,
    primaryAgentId: `ag_${id}`,
    guardrails: { ...DEFAULT_BOT_GUARDRAILS, writePolicy: "safe-auto" },
  });
}

describe("Command Center v3 PR-1 backend snapshot, auth, aggregation, and cache", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let taskService: BotTaskService;
  let usageLedger: UsageLedger;

  const roster: TeamMemberProfile[] = [
    makeMember("member-a", "Alice", ["team-alpha"]),
    makeMember("member-b", "Bob", ["team-beta"]),
  ];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-v3-backend-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "host-test",
      getRosterMembers: () => roster,
    });
    usageLedger = new UsageLedger({ dataDir: tmpDir });
  });

  afterEach(() => {
    vi.useRealTimers();
    usageLedger.close();
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("prioritizes active and blocked items ahead of terminal history and reports droppedCounts/droppedActiveCount", async () => {
    const bot = makeTeamBot("ops-bot", "Ops", "member-a", "team-alpha");
    botStore.upsertBot(bot);
    const baseMs = Date.parse("2026-12-30T10:00:00.000Z");

    // Create 502 completed tasks newer than 2 blocked/active tasks
    for (let i = 0; i < 502; i += 1) {
      const ts = new Date(baseMs - i * 1000).toISOString();
      const row = memoryStore.createTask({
        ownerBotId: bot.id,
        title: `Completed ${i}`,
        status: "done",
        priority: "normal",
        nowIso: ts,
      });
      memoryStore.updateTask(row.taskId, { status: "done", nowIso: ts });
    }
    const oldTs = new Date(baseMs - 20 * 24 * 60 * 60 * 1000).toISOString();
    const blockedTask = memoryStore.createTask({
      ownerBotId: bot.id,
      title: "Blocked Deploy",
      status: "blocked",
      blockedReason: "Waiting on secret rotation",
      priority: "urgent",
      nowIso: oldTs,
    });
    const inProgressTask = memoryStore.createTask({
      ownerBotId: bot.id,
      title: "Active Migration",
      status: "in_progress",
      priority: "high",
      nowIso: oldTs,
    });

    const graphService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      usageLedger,
      getHostId: () => "host-test",
      getRosterMembers: () => roster,
      topologyCacheTtlMs: 0,
    });

    const payload = await graphService.getTopology({
      actorMemberId: "member-a",
      mode: "full",
      nowMs: baseMs,
    });

    const parsed = BotGraphTopologyPayloadSchema.parse(payload);
    const taskIds = new Set((parsed.tasks ?? []).map((t) => t.taskId));
    expect(taskIds.has(blockedTask.taskId)).toBe(true);
    expect(taskIds.has(inProgressTask.taskId)).toBe(true);
    expect(parsed.truncated?.tasks).toBe(true);
    expect(parsed.droppedCounts?.tasks).toBe(4);
    expect(parsed.droppedActiveCount).toBe(0);

    // Also verify countRecentTasksForBots matches active-first list contract
    const sinceIso = new Date(baseMs - 30 * 24 * 60 * 60 * 1000).toISOString();
    expect(memoryStore.countRecentTasksForBots([bot.id], sinceIso)).toEqual({
      total: 504,
      active: 2,
    });
  });

  it("blocks cross-member workspace handoff leakage via usageLedger.listWorkspaceHandoffs", async () => {
    const teamBotA = makeTeamBot("bot-alpha", "Alpha", "member-a", "team-alpha");
    botStore.upsertBot(teamBotA);
    const personalBotB = makePersonalBot("bot-b-priv", "BobPrivate", "member-b");
    botStore.upsertBot(personalBotB);
    const nowIso = "2026-12-30T09:00:00.000Z";
    const nowMs = Date.parse("2026-12-30T10:00:00.000Z");

    // Handoff 1: member-b's private workspace handed off from shared-looking/previous bot to member-b's private bot
    usageLedger.recordWorkspaceHandoff({
      workspaceId: "wks_secret_b",
      previousOwner: { id: `bot:${teamBotA.id}`, name: "Alpha" },
      currentOwner: { id: `bot:${personalBotB.id}`, name: "BobPrivate" },
      assignedAt: nowIso,
    });
    // Handoff 2: member-b's member-owned workspace handed off from teamBotA to member-b (different team)
    usageLedger.recordWorkspaceHandoff({
      workspaceId: "wks_member_b",
      previousOwner: { id: `bot:${teamBotA.id}`, name: "Alpha" },
      currentOwner: { id: "member:member-b", name: "Bob" },
      assignedAt: nowIso,
    });
    // Handoff 3: member-a's own visible workspace handed off from teamBotA to member-a
    usageLedger.recordWorkspaceHandoff({
      workspaceId: "wks_member_a",
      previousOwner: { id: `bot:${teamBotA.id}`, name: "Alpha" },
      currentOwner: { id: "member:member-a", name: "Alice" },
      assignedAt: nowIso,
    });

    const listHandoffsSpy = vi.spyOn(usageLedger, "listWorkspaceHandoffs");

    const graphService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      usageLedger,
      getHostId: () => "host-test",
      getRosterMembers: () => roster,
      listWorkspaces: async () => [
        {
          id: "wks_secret_b",
          name: "TopSecretBetaRepo",
          metadata: {
            "team-collab.owner": {
              kind: "bot",
              id: personalBotB.id,
              name: "BobPrivate",
              email: "bot@local",
              assignedAt: nowIso,
            },
          },
        },
        {
          id: "wks_member_b",
          name: "MemberBPrivateWork",
          metadata: {
            "team-collab.owner": {
              kind: "member",
              id: "member-b",
              name: "Bob",
              email: "member-b@example.com",
              assignedAt: nowIso,
            },
          },
        },
        {
          id: "wks_member_a",
          name: "MemberAVisibleWork",
          metadata: {
            "team-collab.owner": {
              kind: "member",
              id: "member-a",
              name: "Alice",
              email: "member-a@example.com",
              assignedAt: nowIso,
            },
          },
        },
      ],
      topologyCacheTtlMs: 0,
    });

    const payloadA = await graphService.getTopology({
      actorMemberId: "member-a",
      mode: "full",
      includeHistory30d: true,
      nowMs,
    });

    // Must pass explicit filtered workspaceIds (never undefined)
    expect(listHandoffsSpy).toHaveBeenCalledTimes(1);
    expect(listHandoffsSpy.mock.calls[0]?.[0]).toEqual(["wks_member_a"]);

    const serialized = JSON.stringify(payloadA);
    expect(serialized).not.toContain("wks_secret_b");
    expect(serialized).not.toContain("TopSecretBetaRepo");
    expect(serialized).not.toContain("wks_member_b");
    expect(serialized).not.toContain("MemberBPrivateWork");
    expect(serialized).not.toContain("handoff_member:member-b");
    expect(serialized).toContain("MemberAVisibleWork");
    expect(serialized).toContain("handoff_member:member-a");

    // When zero workspaces are visible, listWorkspaceHandoffs must NOT be called unfiltered
    listHandoffsSpy.mockClear();
    const emptyWsService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      usageLedger,
      getHostId: () => "host-test",
      getRosterMembers: () => roster,
      listWorkspaces: async () => [
        {
          id: "wks_member_b",
          name: "MemberBPrivateWork",
          metadata: {
            "team-collab.owner": {
              kind: "member",
              id: "member-b",
              name: "Bob",
              email: "member-b@example.com",
              assignedAt: nowIso,
            },
          },
        },
      ],
      topologyCacheTtlMs: 0,
    });
    const emptyWsPayload = await emptyWsService.getTopology({
      actorMemberId: "member-a",
      mode: "full",
      includeHistory30d: true,
      nowMs,
    });
    expect(listHandoffsSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(emptyWsPayload)).not.toContain("MemberBPrivateWork");
  });

  it("folds thread/task endpoints in inferOrgArchetype and deduplicates cross-kind task counts", () => {
    const result = inferOrgArchetype({
      bots: [
        { nodeKey: "bot:cto", scope: "team", ownerMemberId: "member-a", teamSlug: "platform" },
        { nodeKey: "bot:ops", scope: "team", ownerMemberId: "member-a", teamSlug: "platform" },
      ],
      threads: [
        { threadId: "thr_cto", botId: "cto" },
        { threadId: "thr_ops", botId: "ops" },
      ],
      tasks: [{ taskId: "tsk_1", ownerBotId: "cto" }],
      edges: [
        {
          kind: "delegation",
          fromNodeKey: "thread:thr_cto",
          toNodeKey: "thread:thr_ops",
          layer: "active",
        },
        {
          kind: "cross_bot_task",
          fromNodeKey: "task:tsk_1",
          toNodeKey: "thread:thr_ops",
          layer: "active",
        },
        // Duplicate same kind after folding should not double-count collabEdgeCount
        {
          kind: "delegation",
          fromNodeKey: "bot:cto",
          toNodeKey: "bot:ops",
          layer: "active",
        },
      ],
    });
    expect(result.archetype).toBe("hub_spoke");
    expect(result.hubBotNodeKeys).toEqual(["bot:cto"]);
    expect(result.collabEdgeCount).toBe(2);

    // PR #213 empty-edge branch remains intact
    const flatResult = inferOrgArchetype({
      bots: [
        { nodeKey: "bot:a", scope: "team", ownerMemberId: "member-a", teamSlug: "platform" },
        { nodeKey: "bot:b", scope: "team", ownerMemberId: "member-a", teamSlug: "platform" },
      ],
      edges: [],
    });
    expect(flatResult.archetype).toBe("flat");

    // Cross-kind dedupe: same taskId across delegation and cross_bot_task counts as 1
    const multiKindEdges: BotGraphTopologyEdge[] = [
      {
        edgeKey: "e1",
        kind: "delegation",
        layer: "active",
        fromNodeKey: "thread:thr_cto",
        toNodeKey: "thread:thr_ops",
        count: 1,
        severity: "normal",
        rootTaskIds: ["tsk_1"],
        items: [
          {
            kind: "task",
            id: "tsk_1",
            title: "Ship PR-1",
            status: "in_progress",
            rootTaskId: "tsk_1",
            createdAt: "2026-12-30T08:00:00.000Z",
          },
        ],
      },
      {
        edgeKey: "e2",
        kind: "cross_bot_task",
        layer: "active",
        fromNodeKey: "task:tsk_1",
        toNodeKey: "thread:thr_ops",
        count: 1,
        severity: "warning",
        rootTaskIds: ["tsk_1"],
        items: [
          {
            kind: "delegation",
            id: "del_99",
            title: "Delegate Ship PR-1",
            status: "running",
            rootTaskId: "tsk_1",
            createdAt: "2026-12-30T08:05:00.000Z",
          },
        ],
      },
    ];
    const deduped = dedupeCrossKindEdgeItems(multiKindEdges);
    expect(deduped.dedupedTaskCount).toBe(1);
    expect(deduped.dedupedCount).toBe(1);

    const folded = aggregateFoldedTopologyEdges(
      [multiKindEdges[0]!, { ...multiKindEdges[1]!, kind: "delegation" }],
      (k) => (k.startsWith("thread:thr_cto") || k.startsWith("task:") ? "bot:cto" : "bot:ops"),
    );
    expect(folded).toHaveLength(1);
    expect(folded[0]?.count).toBe(2); // backwards-compatible count preserved
    expect(folded[0]?.dedupedTaskCount).toBe(1);
    expect(folded[0]?.dedupedCount).toBe(1);
  });

  it("guards trigger run pruning and summarizes sanitized top fallback reasons", async () => {
    const bot = makeTeamBot("sched-bot", "Sched", "member-a", "team-alpha");
    botStore.upsertBot(bot);
    const nowMs = Date.parse("2026-12-30T10:00:00.000Z");
    const dayMs = 24 * 60 * 60 * 1000;

    // Expired settled completed run -> should be pruned
    memoryStore.recordTriggerRun({
      runId: "run_old_ok",
      botId: bot.id,
      source: "schedule",
      triggerId: "sch_1",
      status: "completed",
      summary: "ok",
      createdAt: new Date(nowMs - 45 * dayMs).toISOString(),
    });
    // Old queued run -> MUST be protected
    memoryStore.recordTriggerRun({
      runId: "run_old_queued",
      botId: bot.id,
      source: "schedule",
      triggerId: "sch_1",
      status: "queued",
      summary: "queued",
      createdAt: new Date(nowMs - 60 * dayMs).toISOString(),
    });
    // Old unsettled run -> MUST be protected
    memoryStore.recordTriggerRun(
      {
        runId: "run_old_unsettled",
        botId: bot.id,
        source: "schedule",
        triggerId: "sch_1",
        status: "completed",
        summary: "pending settle",
        createdAt: new Date(nowMs - 60 * dayMs).toISOString(),
      },
      { settlementStatus: "waiting_permission", settledAt: null },
    );
    // Recent fallback run with secret token -> MUST be protected & redacted in summary
    memoryStore.recordTriggerRun({
      runId: "run_recent_fallback_1",
      botId: bot.id,
      source: "schedule",
      triggerId: "sch_1",
      status: "completed",
      summary: "fell back",
      fallbackReason: "dedicated_unavailable token=sk-1234567890abcdef1234567890abcdef",
      createdAt: new Date(nowMs - 10 * dayMs).toISOString(),
    });
    memoryStore.recordTriggerRun({
      runId: "run_recent_fallback_2",
      botId: bot.id,
      source: "schedule",
      triggerId: "sch_1",
      status: "failed",
      summary: "boom",
      fallbackReason: "dedicated_unavailable token=sk-1234567890abcdef1234567890abcdef",
      createdAt: new Date(nowMs - 10 * dayMs).toISOString(),
    });

    const pruneRes = memoryStore.pruneExpiredTriggerRuns({
      retentionDays: 14,
      errorRetentionDays: 30,
      nowMs,
      maxDelete: 100,
    });
    expect(pruneRes.deleted).toBe(1);

    const graphService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      usageLedger,
      getHostId: () => "host-test",
      getRosterMembers: () => roster,
      topologyCacheTtlMs: 0,
    });
    const payload = await graphService.getTopology({
      actorMemberId: "member-a",
      mode: "full",
      nowMs,
    });

    expect(payload.triggerRunSummary).toBeDefined();
    expect(payload.triggerRunSummary?.total).toBe(4);
    expect(payload.triggerRunSummary?.succeeded).toBe(2);
    expect(payload.triggerRunSummary?.failed).toBe(1);
    expect(payload.triggerRunSummary?.unsettled).toBe(2);
    expect(payload.triggerRunSummary?.fallbackCount).toBe(2);
    expect(payload.triggerRunSummary?.topFallbackReasons).toHaveLength(1);
    const reasonText = payload.triggerRunSummary?.topFallbackReasons[0]?.reason ?? "";
    expect(reasonText).not.toContain("sk-1234567890abcdef");
    expect(payload.triggerRunSummary?.topFallbackReasons[0]?.count).toBe(2);
  });

  it("computes commandCenterSummary distinguishing root tasks, subtasks, and cross-bot ownership", async () => {
    const botA = makeTeamBot("bot-a", "BotA", "member-a", "team-alpha");
    botStore.upsertBot(botA);
    const botB = makeTeamBot("bot-b", "BotB", "member-a", "team-alpha");
    botStore.upsertBot(botB);
    const botC = makeTeamBot("bot-c", "BotC", "member-a", "team-alpha");
    botStore.upsertBot(botC);
    const nowMs = Date.parse("2026-12-30T10:00:00.000Z");
    const nowIso = new Date(nowMs).toISOString();

    memoryStore.upsertThread({
      botId: botA.id,
      threadId: "thr_a_main",
      agentId: "ag_thr_a",
      title: "Root Thread",
      isPrimary: true,
      createdByMemberId: "member-a",
      createdAt: nowIso,
      lastActivityAt: nowIso,
    });
    memoryStore.recordThreadTurnCompletion("thr_a_main", {
      stopKind: "asks_user",
      asksUser: true,
      completedAt: nowIso,
    });

    const root = memoryStore.createTask({
      ownerBotId: botA.id,
      title: "Launch v3",
      status: "in_progress",
      sourceThreadId: "thr_a_main",
      nowIso,
    });
    const subB = memoryStore.createTask({
      ownerBotId: botB.id,
      parentTaskId: root.taskId,
      title: "Backend API",
      status: "done",
      nowIso,
    });
    memoryStore.updateTask(subB.taskId, { status: "done", nowIso });
    memoryStore.createTask({
      ownerBotId: botC.id,
      parentTaskId: root.taskId,
      title: "Frontend Polish",
      status: "blocked",
      blockedReason: "Waiting on icon decision",
      nowIso,
    });

    const graphService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      usageLedger,
      getHostId: () => "host-test",
      getRosterMembers: () => roster,
      topologyCacheTtlMs: 0,
    });
    const payload = await graphService.getTopology({
      actorMemberId: "member-a",
      mode: "full",
      nowMs,
    });

    expect(payload.commandCenterSummary).toEqual({
      rootThreads: {
        total: 1,
        settled: 0,
        active: 0,
        needsReply: 1,
      },
      rootTasks: {
        total: 1,
        done: 0,
        inProgress: 1,
        pendingConfirm: 0,
        blocked: 0,
        cancelled: 0,
      },
      subtasks: {
        total: 2,
        done: 1,
        inProgress: 0,
        pendingConfirm: 0,
        blocked: 1,
        cancelled: 0,
      },
      crossBotOwnership: [
        {
          ownerBotId: botB.id,
          totalSubtasks: 1,
          done: 1,
          inProgress: 0,
          pendingConfirm: 0,
          blocked: 0,
        },
        {
          ownerBotId: botC.id,
          totalSubtasks: 1,
          done: 0,
          inProgress: 0,
          pendingConfirm: 0,
          blocked: 1,
        },
      ],
    });
  });

  it("coalesces concurrent requests, serves TTL cache, invalidates on writeGeneration, isolates member cache, and batches thread queries", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-30T10:00:00.000Z"));

    botStore.upsertBot(makeTeamBot("team-bot-1", "Team1", "member-a", "team-alpha"));
    botStore.upsertBot(makePersonalBot("priv-a", "PrivA", "member-a"));
    botStore.upsertBot(makePersonalBot("priv-b", "PrivB", "member-b"));

    let workspaceFetchCount = 0;
    const listThreadsSpy = vi.spyOn(memoryStore, "listThreads");
    const listThreadsForBotsSpy = vi.spyOn(memoryStore, "listThreadsForBots");

    const graphService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      usageLedger,
      getHostId: () => "host-test",
      getRosterMembers: () => roster,
      topologyCacheTtlMs: 3_000,
      listWorkspaces: async () => {
        workspaceFetchCount += 1;
        await Promise.resolve();
        return [];
      },
    });

    // 1. Concurrent coalescing for memberA
    const [p1, p2] = await Promise.all([
      graphService.getTopology({ actorMemberId: "member-a", mode: "full" }),
      graphService.getTopology({ actorMemberId: "member-a", mode: "full" }),
    ]);
    expect(workspaceFetchCount).toBe(1);
    expect(p1).toEqual(p2);
    // Batch thread query used instead of per-bot listThreads N+1
    expect(listThreadsForBotsSpy).toHaveBeenCalledTimes(1);
    expect(listThreadsSpy).not.toHaveBeenCalled();

    // 2. Within TTL -> cached hit
    vi.advanceTimersByTime(1_500);
    await graphService.getTopology({ actorMemberId: "member-a", mode: "full" });
    expect(workspaceFetchCount).toBe(1);

    // 3. Different memberId -> strictly isolated cache entry
    const payloadB = await graphService.getTopology({ actorMemberId: "member-b", mode: "full" });
    expect(workspaceFetchCount).toBe(2);
    expect(payloadB.bots.some((b) => b.botId === "priv-b")).toBe(true);
    expect(payloadB.bots.some((b) => b.botId === "priv-a")).toBe(false);
    expect(p1.bots.some((b) => b.botId === "priv-a")).toBe(true);
    expect(p1.bots.some((b) => b.botId === "priv-b")).toBe(false);

    // 4. Write generation invalidation busts TTL immediately
    const prevGen = graphService.getWriteGeneration();
    const nextGen = graphService.invalidateTopologyCache();
    expect(nextGen).toBe(prevGen + 1);
    await graphService.getTopology({ actorMemberId: "member-a", mode: "full" });
    expect(workspaceFetchCount).toBe(3);

    // 5. After TTL expiry -> refreshes again
    vi.advanceTimersByTime(3_100);
    await graphService.getTopology({ actorMemberId: "member-a", mode: "full" });
    expect(workspaceFetchCount).toBe(4);
  });
});
