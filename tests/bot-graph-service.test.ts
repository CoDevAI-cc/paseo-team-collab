// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BotGraphService } from "../server/bot-graph-service.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import { BotTaskService } from "../server/bot-task-service.js";
import {
  DEFAULT_BOT_GUARDRAILS,
  type BotDefinition,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

function makeTeamBot(id: string, name: string, ownerMemberId = "alice"): BotDefinition {
  return makeBotDefinition({
    id,
    name,
    shortName: name.slice(0, 8),
    scope: "team",
    ownerMemberId,
    teamSlug: "release",
    primaryAgentId: `ag_${id}`,
    guardrails: {
      ...DEFAULT_BOT_GUARDRAILS,
      writePolicy: "safe-auto",
    },
  });
}

describe("Team Bots Phase 3: BotGraphService", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let taskService: BotTaskService;
  const members: TeamMemberProfile[] = [
    {
      id: "alice",
      name: "Alice Chen",
      email: "alice@acme.example",
      teams: ["release"],
      enabled: true,
    },
    { id: "bob", name: "Bob Patel", email: "bob@acme.example", teams: ["release"], enabled: true },
  ];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-bot-graph-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
    });
  });

  afterEach(() => {
    taskService.dispose();
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("never draws static Bot<->Bot edges from allowedDelegateBotIds when no real collaboration exists", async () => {
    const cond = makeBotDefinition({
      ...makeTeamBot("bot-cond", "Conductor"),
      allowedDelegateBotIds: ["bot-rev", "bot-qa"],
    });
    const rev = makeTeamBot("bot-rev", "Reviewer");
    const qa = makeTeamBot("bot-qa", "QA Lead");
    botStore.upsertBot(cond);
    botStore.upsertBot(rev);
    botStore.upsertBot(qa);

    const graphService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [],
    });

    const topology = await graphService.getTopology({ actorMemberId: "alice" });
    expect(topology.bots).toHaveLength(3);
    expect(
      topology.edges.filter((e) => e.kind === "bot_bot_active" || e.kind === "bot_bot_history_30d"),
    ).toHaveLength(0);
  });

  it("strictly prunes invisible private bots, cross-bot edges, agents, and private subtasks via canMemberViewBot", async () => {
    const sharedBot = makeTeamBot("bot-shared", "Shared Ops", "alice");
    const sharedPeer = makeTeamBot("bot-peer", "Shared QA", "bob");
    const alicePriv = makeBotDefinition({
      id: "bot-alice-priv",
      name: "Alice Private Assistant",
      scope: "personal",
      ownerMemberId: "alice",
      teamSlug: null,
      primaryAgentId: "ag_priv",
      schedules: [
        {
          id: "sch-priv",
          name: "Private Sync",
          kind: "interval",
          intervalMinutes: 60,
          prompt: "sync private notes",
          enabled: true,
        },
      ],
    });
    botStore.upsertBot(sharedBot);
    botStore.upsertBot(sharedPeer);
    botStore.upsertBot(alicePriv);

    memoryStore.upsertThread({
      threadId: "thr_priv",
      botId: "bot-alice-priv",
      agentId: "ag_priv",
      title: "Private Thread",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-18T10:00:00.000Z",
      lastActivityAt: "2026-12-18T10:00:00.000Z",
    });

    const rootShared = memoryStore.createTask({
      taskId: "tsk_shared_root",
      title: "Shared Release Task",
      ownerBotId: "bot-shared",
      requesterKind: "member",
      requesterId: "alice",
      status: "in_progress",
      nowIso: "2026-12-18T10:00:00.000Z",
    });
    memoryStore.createTask({
      taskId: "tsk_priv_sub",
      parentTaskId: rootShared.taskId,
      title: "Secret Alice Subtask",
      ownerBotId: "bot-alice-priv",
      requesterKind: "bot",
      requesterId: "bot:bot-shared",
      status: "in_progress",
      nowIso: "2026-12-18T10:05:00.000Z",
    });
    const privOnlyRoot = memoryStore.createTask({
      taskId: "tsk_priv_root",
      title: "Secret Root Task",
      ownerBotId: "bot-alice-priv",
      requesterKind: "member",
      requesterId: "alice",
      status: "in_progress",
      nowIso: "2026-12-18T10:06:00.000Z",
    });

    const fakePaseo = {
      agents: {
        list: async () => ({
          entries: [
            {
              id: "ag_priv_worker",
              title: "Secret Worker",
              status: "running",
              workspaceId: "ws-priv",
              parentAgentId: "ag_priv",
            },
          ],
        }),
      },
    };
    const graphService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [
        {
          id: "ws-priv",
          name: "secret-repo",
          metadata: { owner: { id: "bot:bot-alice-priv", kind: "bot", name: "Alice Priv" } },
        },
      ],
    });

    // Bob should NOT see Alice's private bot, trigger, workspace, worker agent, cross-bot edge, or subtask
    const bobTopo = await graphService.getTopology({ actorMemberId: "bob", paseo: fakePaseo });
    expect(bobTopo.bots.map((b) => b.botId).sort()).toEqual(["bot-peer", "bot-shared"]);
    expect(bobTopo.triggers).toHaveLength(0);
    expect(bobTopo.workspaceGroups).toHaveLength(0);
    expect(bobTopo.edges.some((e) => e.toNodeKey.includes("bot-alice-priv"))).toBe(false);
    expect(bobTopo.rootTaskChoices.map((r) => r.rootTaskId)).toEqual(["tsk_shared_root"]);

    // Bob querying private task flow throws permission denied
    await expect(
      graphService.getTaskFlow({ actorMemberId: "bob", rootTaskId: privOnlyRoot.taskId }),
    ).rejects.toThrow(/Permission denied/i);

    // Bob querying shared root task flow omits private child task owned by bot-alice-priv
    const bobFlow = await graphService.getTaskFlow({
      actorMemberId: "bob",
      rootTaskId: rootShared.taskId,
    });
    expect(bobFlow.tasks.map((t) => t.taskId)).toEqual(["tsk_shared_root"]);
    expect(bobFlow.edges).toHaveLength(0);

    // Alice DOES see everything including her private bot and subtask
    const aliceTopo = await graphService.getTopology({ actorMemberId: "alice", paseo: fakePaseo });
    expect(aliceTopo.bots.map((b) => b.botId).sort()).toEqual([
      "bot-alice-priv",
      "bot-peer",
      "bot-shared",
    ]);
    expect(aliceTopo.workspaceGroups.some((w) => w.workspaceId === "ws-priv")).toBe(true);
    expect(
      aliceTopo.edges.some(
        (e) => e.kind === "bot_bot_active" && e.toNodeKey === "bot:bot-alice-priv",
      ),
    ).toBe(true);

    const aliceFlow = await graphService.getTaskFlow({
      actorMemberId: "alice",
      rootTaskId: rootShared.taskId,
    });
    expect(aliceFlow.tasks.map((t) => t.taskId).sort()).toEqual([
      "tsk_priv_sub",
      "tsk_shared_root",
    ]);
    expect(aliceFlow.edges).toHaveLength(1);
    expect(aliceFlow.edges[0]?.crossBot).toBe(true);
  });

  it("aggregates active + 30d history dual-layer edges, folds archived agents, and extracts pending permissions", async () => {
    const cond = makeTeamBot("bot-cond", "Conductor");
    const rev = makeTeamBot("bot-rev", "Reviewer");
    botStore.upsertBot(cond);
    botStore.upsertBot(rev);
    memoryStore.upsertThread({
      threadId: "thr_cond",
      botId: "bot-cond",
      agentId: "ag_cond_main",
      title: "Conductor Main",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-18T10:00:00.000Z",
      lastActivityAt: "2026-12-18T10:00:00.000Z",
    });

    const nowIso = "2026-12-18T12:00:00.000Z";
    const nowMs = Date.parse(nowIso);

    // Active delegation waiting permission
    memoryStore.createDelegation({
      delegationId: "del_active",
      callerAgentId: "ag_cond_main",
      callerWorkspaceId: null,
      callerBotId: "bot-cond",
      callerTitle: "Conductor Main",
      botId: "bot-rev",
      botName: "Reviewer",
      botThreadId: "thr_del_1",
      botAgentId: "ag_rev_del_1",
      actorMemberId: "alice",
      taskSummary: "Security Review",
      intent: "review_changes",
      mode: "auto",
      status: "waiting_permission",
      resultSummary: null,
      callbackDelivered: false,
      updatedAt: "2026-12-18T11:50:00.000Z",
      completedAt: null,
      createdAt: "2026-12-18T11:50:00.000Z",
    });

    // Recent 5d completed delegation
    memoryStore.createDelegation({
      delegationId: "del_recent",
      callerAgentId: "ag_cond_main",
      callerWorkspaceId: null,
      callerBotId: "bot-cond",
      callerTitle: "Conductor Main",
      botId: "bot-rev",
      botName: "Reviewer",
      botThreadId: "thr_del_2",
      botAgentId: "ag_rev_del_2",
      actorMemberId: "alice",
      taskSummary: "Old Review 5d ago",
      intent: "review_changes",
      mode: "auto",
      status: "completed",
      resultSummary: "Approved",
      callbackDelivered: true,
      updatedAt: "2026-12-13T12:00:00.000Z",
      completedAt: "2026-12-13T12:00:00.000Z",
      createdAt: "2026-12-13T11:50:00.000Z",
    });

    // Stale 45d completed delegation (MUST NOT appear in 30d history)
    memoryStore.createDelegation({
      delegationId: "del_stale_45d",
      callerAgentId: "ag_cond_main",
      callerWorkspaceId: null,
      callerBotId: "bot-cond",
      callerTitle: "Conductor Main",
      botId: "bot-rev",
      botName: "Reviewer",
      botThreadId: "thr_del_3",
      botAgentId: "ag_rev_del_3",
      actorMemberId: "alice",
      taskSummary: "Ancient Review 45d ago",
      intent: "review_changes",
      mode: "auto",
      status: "completed",
      resultSummary: "Old approval",
      callbackDelivered: true,
      updatedAt: "2026-11-03T12:00:00.000Z",
      completedAt: "2026-11-03T12:00:00.000Z",
      createdAt: "2026-11-03T11:50:00.000Z",
    });

    // Active dispatch with 1 live agent having pendingPermission + 2 archived dispatches in same workspace
    memoryStore.createBotDispatch({
      dispatchId: "dsp_live",
      sourceBotId: "bot-cond",
      sourceThreadId: "thr_cond",
      targetAgentId: "ag_worker_live",
      workspaceId: "ws-api",
      action: "create",
      promptPreview: "Run DB migration",
      createdAt: "2026-12-18T11:40:00.000Z",
    });
    const dspClosed = memoryStore.createBotDispatch({
      dispatchId: "dsp_arch_1",
      sourceBotId: "bot-cond",
      sourceThreadId: "thr_cond",
      targetAgentId: "ag_worker_arch1",
      workspaceId: "ws-api",
      action: "create",
      promptPreview: "Old run 1",
      createdAt: "2026-12-17T11:40:00.000Z",
    });
    memoryStore.updateBotDispatchStatus(dspClosed.dispatchId, {
      status: "completed",
      completedAt: "2026-12-17T11:45:00.000Z",
      updatedAt: "2026-12-17T11:45:00.000Z",
    });

    const fakePaseo = {
      agents: {
        list: async () => ({
          entries: [
            {
              id: "ag_worker_live",
              title: "DB Migration Worker",
              status: "idle",
              workspaceId: "ws-api",
              pendingPermissions: [
                {
                  id: "perm_1",
                  kind: "tool",
                  name: "Bash",
                  title: "Run alembic upgrade",
                  input: { command: "alembic upgrade head" },
                },
              ],
            },
            {
              id: "ag_worker_arch2",
              title: "Archived Worker 2",
              status: "idle",
              archivedAt: "2026-12-18T08:00:00.000Z",
              workspaceId: "ws-api",
              parentAgentId: "ag_cond_main",
            },
          ],
        }),
      },
    };

    const graphService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [{ id: "ws-api", name: "api-service", branch: "main" }],
    });

    const topoWithHist = await graphService.getTopology({
      actorMemberId: "alice",
      includeHistory30d: true,
      paseo: fakePaseo,
      nowMs,
    });

    const activeEdge = topoWithHist.edges.find(
      (e) =>
        e.kind === "bot_bot_active" &&
        e.fromNodeKey === "bot:bot-cond" &&
        e.toNodeKey === "bot:bot-rev",
    );
    expect(activeEdge).toBeDefined();
    expect(activeEdge?.severity).toBe("danger");
    expect(activeEdge?.items.map((i) => i.id)).toEqual(["del_active"]);

    const histEdge = topoWithHist.edges.find(
      (e) =>
        e.kind === "bot_bot_history_30d" &&
        e.fromNodeKey === "bot:bot-cond" &&
        e.toNodeKey === "bot:bot-rev",
    );
    expect(histEdge).toBeDefined();
    expect(histEdge?.items.map((i) => i.id)).toEqual(["del_recent"]);

    const wsGroup = topoWithHist.workspaceGroups.find((w) => w.workspaceId === "ws-api");
    expect(wsGroup).toBeDefined();
    expect(wsGroup?.activeAgents).toHaveLength(1);
    expect(wsGroup?.activeAgents[0]?.pendingPermissions).toHaveLength(1);
    expect(wsGroup?.activeAgents[0]?.pendingPermissions[0]?.canApproveInPlace).toBe(true);
    expect(wsGroup?.archivedCount).toBe(2);

    const topoWithoutHist = await graphService.getTopology({
      actorMemberId: "alice",
      includeHistory30d: false,
      paseo: fakePaseo,
      nowMs,
    });
    expect(topoWithoutHist.edges.some((e) => e.kind === "bot_bot_history_30d")).toBe(false);
  });

  it("builds Task Flow swimlanes, dependency satisfaction, mounted agents, and durationMs", async () => {
    const cond = makeTeamBot("bot-cond", "Conductor");
    const eng = makeTeamBot("bot-eng", "Backend Eng");
    botStore.upsertBot(cond);
    botStore.upsertBot(eng);

    const root = memoryStore.createTask({
      taskId: "tsk_flow_root",
      title: "Release v0.8.0",
      ownerBotId: "bot-cond",
      requesterKind: "member",
      requesterId: "alice",
      status: "in_progress",
      nowIso: "2026-12-18T11:00:00.000Z",
    });
    const depDone = memoryStore.createTask({
      taskId: "tsk_flow_api",
      parentTaskId: root.taskId,
      title: "Publish API schema",
      ownerBotId: "bot-eng",
      requesterKind: "bot",
      requesterId: "bot:bot-cond",
      status: "in_progress",
      nowIso: "2026-12-18T11:05:00.000Z",
    });
    memoryStore.updateTask(depDone.taskId, {
      status: "done",
      nowIso: "2026-12-18T11:15:00.000Z",
    });
    const blockedChild = memoryStore.createTask({
      taskId: "tsk_flow_ui",
      parentTaskId: root.taskId,
      title: "Wire UI graph",
      ownerBotId: "bot-cond",
      requesterKind: "bot",
      requesterId: "bot:bot-cond",
      status: "blocked",
      blockedReason: "Pending integration verification",
      dependsOn: [depDone.taskId],
      nowIso: "2026-12-18T11:20:00.000Z",
    });
    memoryStore.addTaskLink({
      taskId: blockedChild.taskId,
      kind: "agent",
      targetId: "ag_ui_runner",
      workspaceId: "ws-web",
      relation: "executes",
      label: "UI Runner",
      nowIso: "2026-12-18T11:20:00.000Z",
    });

    const graphService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [],
    });

    const flow = await graphService.getTaskFlow({
      actorMemberId: "alice",
      rootTaskId: root.taskId,
      paseo: {
        agents: {
          list: async () => ({
            entries: [
              {
                id: "ag_ui_runner",
                title: "UI Runner Live",
                status: "running",
                workspaceId: "ws-web",
              },
            ],
          }),
        },
      },
      nowMs: Date.parse("2026-12-18T11:30:00.000Z"),
    });

    expect(flow.rootTaskId).toBe(root.taskId);
    expect(flow.lanes.map((l) => l.botId)).toEqual(["bot-cond", "bot-eng"]);
    expect(flow.tasks.find((t) => t.taskId === root.taskId)?.columnIndex).toBe(0);
    expect(flow.tasks.find((t) => t.taskId === depDone.taskId)?.columnIndex).toBe(1);
    expect(flow.tasks.find((t) => t.taskId === blockedChild.taskId)?.columnIndex).toBe(2);
    expect(flow.tasks.find((t) => t.taskId === depDone.taskId)?.durationMs).toBe(600_000);
    expect(
      flow.tasks.find((t) => t.taskId === blockedChild.taskId)?.mountedAgents[0]?.runtimeStatus,
    ).toBe("running");

    const depEdge = flow.edges.find((e) => e.kind === "depends_on");
    expect(depEdge?.satisfied).toBe(true);
    expect(depEdge?.crossBot).toBe(true);
  });
});
