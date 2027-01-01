// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotGraphService, type BotGraphTopologyTiming } from "../server/bot-graph-service.js";
import { normalizeActiveTurnStartedAt } from "../server/host-snapshot-service.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import { BotTaskService } from "../server/bot-task-service.js";
import {
  DEFAULT_BOT_GUARDRAILS,
  TEAM_COLLAB_OWNER_META_KEY,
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
      topology.edges.filter(
        (e) =>
          e.kind === "delegation" ||
          e.kind === "cross_bot_task" ||
          e.kind === "bot_bot_active" ||
          e.kind === "bot_bot_history_30d",
      ),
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
        (e) =>
          e.kind === "cross_bot_task" &&
          e.layer === "active" &&
          e.toNodeKey === "task:tsk_priv_sub",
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
        e.kind === "delegation" &&
        e.layer === "active" &&
        e.fromNodeKey === "thread:thr_cond" &&
        e.toNodeKey === "bot:bot-rev",
    );
    expect(activeEdge).toBeDefined();
    expect(activeEdge?.severity).toBe("danger");
    expect(activeEdge?.items.map((i) => i.id)).toEqual(["del_active"]);

    const histEdge = topoWithHist.edges.find(
      (e) =>
        e.kind === "delegation" &&
        e.layer === "history_30d" &&
        e.fromNodeKey === "thread:thr_cond" &&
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
    expect(
      topoWithoutHist.edges.some(
        (e) => e.layer === "history_30d" || e.kind === "bot_bot_history_30d",
      ),
    ).toBe(false);
    expect(topoWithoutHist.hiddenHistoryEdgeCount).toBeGreaterThanOrEqual(1);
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

  it("records non-primary thread pendingPermissionEntries, prunes multi-hop invisible agents and private root leaks, supports GraphQL pagination, and maps trigger/archived roots (HIGH #3, #4, MEDIUM #7, LOW #13)", async () => {
    const teamBot = makeTeamBot("bot-team", "Team Bot", "alice");
    const bobPriv = makeBotDefinition({
      id: "bob-priv",
      name: "Bob Private Secret Bot",
      scope: "personal",
      ownerMemberId: "bob",
      primaryAgentId: "ag_bob_priv",
    });
    botStore.upsertBot(teamBot);
    botStore.upsertBot(bobPriv);

    // Non-primary thread on teamBot holds a pending permission while primary has none
    memoryStore.upsertThread({
      threadId: "thr_team_primary",
      botId: teamBot.id,
      agentId: "ag_team_primary",
      title: "Main Thread",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-18T09:00:00.000Z",
      lastActivityAt: "2026-12-18T09:00:00.000Z",
    });
    memoryStore.upsertThread({
      threadId: "thr_team_side",
      botId: teamBot.id,
      agentId: "ag_team_side",
      title: "Side Thread",
      isPrimary: false,
      createdByMemberId: "alice",
      createdAt: "2026-12-18T09:10:00.000Z",
      lastActivityAt: "2026-12-18T11:20:00.000Z",
    });

    // Private root owned by bobPriv -> visible child owned by teamBot + private link/subagent/workspace
    const privRoot = memoryStore.createTask({
      title: "SECRET_PRIVATE_ROOT",
      status: "in_progress",
      ownerBotId: bobPriv.id,
      requesterKind: "member",
      requesterId: "bob",
      nowIso: "2026-12-18T10:00:00.000Z",
    });
    const visibleChild = memoryStore.createTask({
      title: "Public Team Child Task",
      parentTaskId: privRoot.taskId,
      status: "in_progress",
      ownerBotId: teamBot.id,
      requesterKind: "member",
      requesterId: "alice",
      nowIso: "2026-12-18T10:15:00.000Z",
    });
    // Cross-link referencing bobPriv & bobPriv's workspace directly on visibleChild
    memoryStore.addTaskLink({
      taskId: visibleChild.taskId,
      kind: "agent",
      targetId: "ag_priv_grandchild",
      targetBotId: bobPriv.id,
      workspaceId: "ws-bob-priv",
      relation: "delegates",
      label: "SECRET_PRIV_LABEL",
      nowIso: "2026-12-18T10:20:00.000Z",
    });
    memoryStore.addTaskLink({
      taskId: visibleChild.taskId,
      kind: "workspace",
      targetId: "ws-bob-priv",
      workspaceId: "ws-bob-priv",
      relation: "observes",
      nowIso: "2026-12-18T10:20:00.000Z",
    });
    // Also test kind="workspace" with omitted/null workspaceId referencing private bot's workspace via targetId
    memoryStore.addTaskLink({
      taskId: visibleChild.taskId,
      kind: "workspace",
      targetId: "ws-bob-priv-2",
      workspaceId: null,
      relation: "observes",
      nowIso: "2026-12-18T10:21:00.000Z",
    });
    // Archived agent linked to child task & Trigger run linked to child task (LOW #13 rootTaskId mapping)
    memoryStore.addTaskLink({
      taskId: visibleChild.taskId,
      kind: "agent",
      targetId: "ag_arch_team",
      workspaceId: "ws-team-shared",
      targetBotId: teamBot.id,
      relation: "executes",
      nowIso: "2026-12-18T10:25:00.000Z",
    });
    memoryStore.recordTriggerRun({
      runId: "run_trig_1",
      botId: teamBot.id,
      source: "schedule",
      triggerId: "sch_daily",
      status: "queued",
      summary: "Daily check",
      taskId: visibleChild.taskId,
      createdAt: "2026-12-18T10:30:00.000Z",
    });

    const graphService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
    });

    // Multi-page workspaces via GraphQL hasNextPage/endCursor (MEDIUM #7) and multi-hop grandchild ordered BEFORE parent (HIGH #4)
    const mockPaseo = {
      workspaces: {
        list: async ({ page }: { page?: { cursor?: string } } = {}) => {
          if (!page?.cursor) {
            return {
              entries: [
                {
                  id: "ws-bob-priv",
                  name: "bob-private-ws",
                  metadata: {
                    [TEAM_COLLAB_OWNER_META_KEY]: {
                      id: "bob-priv",
                      name: "Bob Private",
                      email: "bob-priv@acme.example",
                      kind: "bot",
                      assignedAt: "2026-12-18T00:00:00.000Z",
                    },
                  },
                },
                {
                  id: "ws-bob-priv-2",
                  name: "bob-private-ws-2",
                  metadata: {
                    [TEAM_COLLAB_OWNER_META_KEY]: {
                      id: "bob-priv",
                      name: "Bob Private",
                      email: "bob-priv@acme.example",
                      kind: "bot",
                      assignedAt: "2026-12-18T00:00:00.000Z",
                    },
                  },
                },
              ],
              pageInfo: { hasNextPage: true, endCursor: "page2" },
            };
          }
          return {
            entries: [
              {
                id: "ws-team-shared",
                name: "team-shared-ws",
                branch: "main",
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          };
        },
      },
      agents: {
        list: async () => ({
          entries: [
            // Grandchild ordered BEFORE parent in Map!
            {
              id: "ag_priv_grandchild",
              title: "Grandchild under priv",
              parentAgentId: "ag_priv_child",
              status: "running",
            },
            {
              id: "ag_priv_child",
              title: "Child under priv bot",
              parentAgentId: "ag_bob_priv",
              status: "running",
            },
            {
              id: "ag_arch_team",
              title: "Archived team worker",
              workspaceId: "ws-team-shared",
              archivedAt: "2026-12-18T10:28:00.000Z",
              status: "closed",
            },
            {
              id: "ag_team_primary",
              title: "Team Primary",
              status: "idle",
            },
            {
              id: "ag_team_side",
              title: "Team Side Thread",
              status: "idle",
              pendingPermissions: [
                { id: "perm_side_1", kind: "tool", name: "bash", title: "Run side deploy" },
              ],
            },
          ],
        }),
      },
    };

    const topo = await graphService.getTopology({
      actorMemberId: "alice",
      paseo: mockPaseo as never,
      nowMs: Date.parse("2026-12-18T11:30:00.000Z"),
    });

    // HIGH #3: pendingPermissionEntries preserves true non-primary agentId
    const teamNode = topo.bots.find((b) => b.botId === teamBot.id)!;
    expect(teamNode.pendingPermissionEntries).toEqual([
      expect.objectContaining({
        agentId: "ag_team_side",
        permission: expect.objectContaining({ requestId: "perm_side_1" }),
      }),
    ]);

    // MEDIUM #7 & HIGH #4: ws-team-shared fetched from page 2, ws-bob-priv & ws-bob-priv-2 excluded from nodes & edges
    expect(topo.workspaceGroups.some((wg) => wg.workspaceId === "ws-team-shared")).toBe(true);
    expect(topo.workspaceGroups.some((wg) => wg.workspaceId === "ws-bob-priv")).toBe(false);
    expect(topo.workspaceGroups.some((wg) => wg.workspaceId === "ws-bob-priv-2")).toBe(false);
    expect(topo.edges.some((e) => e.toNodeKey === "ws:ws-bob-priv")).toBe(false);
    expect(topo.edges.some((e) => e.toNodeKey === "ws:ws-bob-priv-2")).toBe(false);

    // HIGH #4: private root ID must NEVER appear in rootTaskChoices or edges
    expect(topo.rootTaskChoices.some((c) => c.rootTaskId === privRoot.taskId)).toBe(false);
    expect(topo.rootTaskChoices.some((c) => c.rootTaskId === visibleChild.taskId)).toBe(true);

    // LOW #13: trigger & archived agent edges map to visible rootTaskId (visibleChild.taskId alias)
    const trigEdge = topo.edges.find(
      (e) => e.kind === "trigger_thread" && e.rootTaskIds.includes(visibleChild.taskId),
    );
    expect(trigEdge?.rootTaskIds).toContain(visibleChild.taskId);
    const archWsEdge = topo.edges.find(
      (e) => e.kind === "workspace_link" && e.toNodeKey === "ws:ws-team-shared",
    );
    expect(archWsEdge?.rootTaskIds).toContain(visibleChild.taskId);

    // HIGH #4: direct access to invisible privRoot throws with original requestedId, never exposing anything
    await expect(
      graphService.getTaskFlow({
        actorMemberId: "alice",
        rootTaskId: privRoot.taskId,
        paseo: mockPaseo as never,
      }),
    ).rejects.toThrow(`Permission denied: cannot view task flow '${privRoot.taskId}'.`);

    // HIGH #4: opening from visibleChild returns visible subgraph and filters invisible links/agents
    const childFlow = await graphService.getTaskFlow({
      actorMemberId: "alice",
      rootTaskId: visibleChild.taskId,
      paseo: mockPaseo as never,
      nowMs: Date.parse("2026-12-18T11:30:00.000Z"),
    });
    expect(childFlow.rootTaskId).toBe(visibleChild.taskId);
    const childFlowNode = childFlow.tasks[0]!;
    expect(childFlowNode.rootTaskId).toBe(visibleChild.taskId);
    expect(childFlowNode.links.some((l) => l.targetId === "ag_priv_grandchild")).toBe(false);
    expect(
      childFlowNode.links.some(
        (l) =>
          l.kind === "workspace" &&
          (l.targetId === "ws-bob-priv" || l.targetId === "ws-bob-priv-2"),
      ),
    ).toBe(false);
    expect(childFlowNode.executionSummary.links.some((l) => l.targetBotId === bobPriv.id)).toBe(
      false,
    );
    expect(
      childFlowNode.executionSummary.links.some(
        (l) =>
          l.kind === "workspace" &&
          (l.targetId === "ws-bob-priv" || l.targetId === "ws-bob-priv-2"),
      ),
    ).toBe(false);
    expect(childFlowNode.mountedAgents.some((a) => a.agentId === "ag_priv_grandchild")).toBe(false);
    expect(childFlowNode.mountedAgents.some((a) => a.agentId === "ag_arch_team")).toBe(true);
  });

  it("populates sourceThreadId and visibility-filtered linkedThreads on getTaskFlow without adding Thread nodes", async () => {
    const teamBot = makeTeamBot("bot-flow-team", "Flow Team", "alice");
    const bobPriv = makeBotDefinition({
      id: "bot-flow-bob-priv",
      name: "Bob Private Flow",
      scope: "personal",
      ownerMemberId: "bob",
      teamSlug: null,
      primaryAgentId: "ag_bob_flow_priv",
    });
    botStore.upsertBot(teamBot);
    botStore.upsertBot(bobPriv);

    const ts = "2026-12-18T10:00:00.000Z";
    memoryStore.upsertThread({
      threadId: "thr_flow_ready",
      botId: teamBot.id,
      agentId: "ag_flow_ready",
      title: "Release Cutover",
      isPrimary: false,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
    });
    memoryStore.upsertThread({
      threadId: "thr_flow_arch",
      botId: teamBot.id,
      agentId: "ag_flow_arch",
      title: "Old Handoff",
      isPrimary: false,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
      archivedAt: ts,
      archivedReason: "tasks_completed",
    });
    memoryStore.upsertThread({
      threadId: "thr_flow_priv",
      botId: bobPriv.id,
      agentId: "ag_flow_priv",
      title: "Bob Secret Thread",
      isPrimary: false,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "bob",
      createdAt: ts,
      lastActivityAt: ts,
    });

    const root = memoryStore.createTask({
      title: "Done flow root",
      status: "done",
      ownerBotId: teamBot.id,
      requesterKind: "member",
      requesterId: "alice",
      sourceThreadId: "thr_flow_ready",
      initialLinks: [
        {
          kind: "thread",
          targetId: "thr_flow_ready",
          hostId: "mac-studio-01",
          targetBotId: teamBot.id,
          relation: "origin",
          label: "Release Cutover",
        },
        {
          kind: "thread",
          targetId: "thr_flow_arch",
          hostId: "mac-studio-01",
          targetBotId: teamBot.id,
          relation: "observes",
          label: "Old Handoff",
        },
        {
          kind: "thread",
          targetId: "thr_flow_priv",
          hostId: "mac-studio-01",
          targetBotId: bobPriv.id,
          relation: "observes",
          label: "Bob Secret Thread",
        },
      ],
      eventActorKind: "member",
      eventActorId: "alice",
    });

    const privTask = memoryStore.createTask({
      title: "Private root with secret source",
      status: "in_progress",
      ownerBotId: teamBot.id,
      requesterKind: "member",
      requesterId: "alice",
      sourceThreadId: "thr_flow_priv",
      eventActorKind: "member",
      eventActorId: "alice",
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
    });
    expect(flow.tasks).toHaveLength(1);
    const node = flow.tasks[0]!;
    expect(node.sourceThreadId).toBe("thr_flow_ready");
    expect(node.linkedThreads?.map((t) => ({ id: t.threadId, state: t.lifecycleState }))).toEqual([
      { id: "thr_flow_ready", state: "ready_to_archive" },
      { id: "thr_flow_arch", state: "archived" },
    ]);
    // No standalone thread nodes or thread edges added
    expect(flow.edges).toEqual([]);

    // H1: serialized flow payloads must contain zero private thread IDs or titles (including node.links)
    const flowJson = JSON.stringify(flow);
    expect(flowJson).not.toContain("thr_flow_priv");
    expect(flowJson).not.toContain("Bob Secret Thread");

    // Invisible sourceThreadId is redacted to null (fail-closed)
    const privFlow = await graphService.getTaskFlow({
      actorMemberId: "alice",
      rootTaskId: privTask.taskId,
    });
    expect(privFlow.tasks[0]?.sourceThreadId).toBeNull();
    expect(privFlow.tasks[0]?.linkedThreads).toEqual([]);
    const privFlowJson = JSON.stringify(privFlow);
    expect(privFlowJson).not.toContain("thr_flow_priv");
    expect(privFlowJson).not.toContain("Bob Secret Thread");

    // H1 after deleting private Bot: private tombstone still hides its thread link in node.links
    memoryStore.deleteBotData(bobPriv.id, bobPriv);
    botStore.removeBotRecord(bobPriv.id);
    const flowAfterDelete = await graphService.getTaskFlow({
      actorMemberId: "alice",
      rootTaskId: root.taskId,
    });
    const afterDeleteJson = JSON.stringify(flowAfterDelete);
    expect(afterDeleteJson).not.toContain("thr_flow_priv");
    expect(afterDeleteJson).not.toContain("Bob Secret Thread");
    expect(flowAfterDelete.tasks[0]?.links.some((l) => l.targetId === "thr_flow_priv")).toBe(false);

    // R2-L2: thread link pointing to a visible team thread but carrying an invisible private bot workspaceId is filtered out of BOTH links and linkedThreads
    const bobPrivWsBot = makeBotDefinition({
      id: "bot-bob-priv-ws",
      name: "Bob WS Bot",
      scope: "personal",
      ownerMemberId: "bob",
      teamSlug: null,
      primaryAgentId: "ag_bob_priv_ws",
    });
    botStore.upsertBot(bobPrivWsBot);
    memoryStore.upsertThread({
      threadId: "thr_flow_ws_hidden",
      botId: teamBot.id,
      agentId: "ag_flow_ws_hidden",
      title: "Team Thread On Private WS",
      isPrimary: false,
      kind: "human",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
    });
    memoryStore.addTaskLink({
      taskId: root.taskId,
      kind: "thread",
      targetId: "thr_flow_ws_hidden",
      hostId: "mac-studio-01",
      workspaceId: "ws_bob_priv",
      targetBotId: teamBot.id,
      relation: "observes",
      label: "Team Thread On Private WS",
      actorKind: "member",
      actorId: "alice",
    });
    const graphWithWs = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [
        {
          id: "ws_bob_priv",
          name: "bob-private-ws",
          metadata: {
            "team-collab.owner": {
              id: bobPrivWsBot.id,
              name: bobPrivWsBot.name,
              email: "bot@acme.example",
              kind: "bot",
              assignedAt: ts,
            },
          },
        },
      ],
    });
    const wsFilteredFlow = await graphWithWs.getTaskFlow({
      actorMemberId: "alice",
      rootTaskId: root.taskId,
    });
    const wsNode = wsFilteredFlow.tasks[0]!;
    expect(wsNode.sourceThreadId).toBe("thr_flow_ready");
    expect(wsNode.links.some((l) => l.targetId === "thr_flow_ws_hidden")).toBe(false);
    expect(wsNode.linkedThreads?.some((t) => t.threadId === "thr_flow_ws_hidden")).toBe(false);
    expect(wsNode.linkedThreads?.map((t) => t.threadId)).toEqual([
      "thr_flow_ready",
      "thr_flow_arch",
    ]);
  });

  it("excludes dispatch:* one-off runs from trigger nodes while preserving real triggers and dispatch agent grouping", async () => {
    const cond = makeBotDefinition({
      ...makeTeamBot("bot-denoise", "Denoise Bot", "alice"),
      schedules: [
        {
          id: "sch_morning",
          name: "Morning Check",
          kind: "interval",
          intervalMinutes: 60,
          prompt: "Check status",
          enabled: true,
        },
      ],
      eventSubscriptions: [
        {
          id: "sub_handoff",
          eventKind: "handoff.returned",
          promptTemplate: "Review handoff",
          enabled: true,
        },
      ],
    });
    botStore.upsertBot(cond);

    const nowIso = "2026-12-18T12:00:00.000Z";
    const nowMs = Date.parse(nowIso);

    memoryStore.recordTriggerRun({
      runId: "run_dsp_1",
      botId: cond.id,
      source: "event",
      triggerId: "dispatch:dsp_001",
      status: "queued",
      summary: "Dispatch callback 1",
      createdAt: "2026-12-18T11:50:00.000Z",
    });
    memoryStore.recordTriggerRun({
      runId: "run_dsp_2",
      botId: cond.id,
      source: "event",
      triggerId: "dispatch:dsp_002",
      status: "failed",
      summary: "Dispatch callback 2",
      createdAt: "2026-12-18T11:51:00.000Z",
    });
    memoryStore.recordTriggerRun({
      runId: "run_sch_1",
      botId: cond.id,
      source: "schedule",
      triggerId: "sch_morning",
      status: "queued",
      summary: "Scheduled morning run",
      createdAt: "2026-12-18T11:40:00.000Z",
    });
    memoryStore.recordTriggerRun({
      runId: "run_evt_1",
      botId: cond.id,
      source: "event",
      triggerId: "sub_handoff",
      status: "queued",
      summary: "Handoff event run",
      createdAt: "2026-12-18T11:45:00.000Z",
    });
    memoryStore.createBotDispatch({
      dispatchId: "dsp_001",
      sourceBotId: cond.id,
      sourceThreadId: "thr_denoise_main",
      targetAgentId: "ag_dsp_worker",
      workspaceId: "ws-dsp",
      action: "create",
      promptPreview: "Run verification",
      createdAt: "2026-12-18T11:30:00.000Z",
    });

    const graphService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [{ id: "ws-dsp", name: "dsp-repo", branch: "main" }],
    });

    const topo = await graphService.getTopology({
      actorMemberId: "alice",
      nowMs,
      paseo: {
        agents: {
          list: async () => ({
            entries: [
              {
                id: "ag_dsp_worker",
                title: "Dispatch Worker",
                status: "running",
                workspaceId: "ws-dsp",
              },
            ],
          }),
        },
      },
    });

    expect(
      topo.triggers.some(
        (tr) =>
          tr.nodeKey.includes("dispatch:") ||
          tr.nodeKey.includes("dsp_") ||
          tr.label.includes("dispatch:") ||
          tr.label.includes("dsp_"),
      ),
    ).toBe(false);
    expect(
      topo.edges.some(
        (e) =>
          (e.kind === "trigger_thread" || e.kind === "trigger_bot") &&
          e.fromNodeKey.includes("dispatch:"),
      ),
    ).toBe(false);

    const schTrig = topo.triggers.find(
      (tr) => tr.nodeKey === `trig:schedule:${cond.id}:sch_morning`,
    );
    expect(schTrig?.recentRunCount).toBe(1);
    const evtTrig = topo.triggers.find((tr) => tr.nodeKey === `trig:event:${cond.id}:sub_handoff`);
    expect(evtTrig?.recentRunCount).toBe(1);

    const wsGroup = topo.workspaceGroups.find((wg) => wg.workspaceId === "ws-dsp");
    expect(wsGroup?.activeAgents.some((ag) => ag.agentId === "ag_dsp_worker")).toBe(true);
  });

  it("derives member lifecycleSummary strictly from owned Tier-1 bots without activeTaskCount", async () => {
    const botRunning = makeTeamBot("bot-mem-run", "Runner", "alice");
    const botNeedsInput = makeTeamBot("bot-mem-input", "Asker", "alice");
    const botPaused = makeBotDefinition({
      ...makeTeamBot("bot-mem-paused", "Paused", "bob"),
      guardrails: {
        ...DEFAULT_BOT_GUARDRAILS,
        pausedByGuardrail: true,
      },
    });
    botStore.upsertBot(botRunning);
    botStore.upsertBot(botNeedsInput);
    botStore.upsertBot(botPaused);

    const ts = "2026-12-18T11:00:00.000Z";
    memoryStore.upsertThread({
      threadId: "thr_mem_run",
      botId: botRunning.id,
      agentId: "ag_mem_run",
      title: "Run Thread",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
    });
    memoryStore.upsertThread({
      threadId: "thr_mem_input",
      botId: botNeedsInput.id,
      agentId: "ag_mem_input",
      title: "Input Thread",
      isPrimary: true,
      lastTurnAsksUser: true,
      lastTurnStopKind: "asks_user",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
    });

    memoryStore.createTask({
      taskId: "tsk_mem_1",
      title: "Alice active task",
      ownerBotId: botRunning.id,
      requesterKind: "member",
      requesterId: "alice",
      status: "in_progress",
      nowIso: ts,
    });

    const graphService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [],
    });

    const topo = await graphService.getTopology({
      actorMemberId: "alice",
      nowMs: Date.parse("2026-12-18T12:00:00.000Z"),
      paseo: {
        agents: {
          list: async () => ({
            entries: [
              { id: "ag_mem_run", title: "Runner Agent", status: "running" },
              { id: "ag_mem_input", title: "Asker Agent", status: "idle" },
            ],
          }),
        },
      },
    });

    const aliceNode = topo.members.find((m) => m.memberId === "alice")!;
    expect("activeTaskCount" in aliceNode).toBe(false);
    expect(aliceNode.activeBotCount).toBe(2);
    expect(aliceNode.lifecycleSummary).toEqual({
      totalBots: 2,
      runningBots: 1,
      needsReplyBots: 1,
      needsReplyBotCount: 1,
      needsReplyThreadCount: 1,
      waitingPermissionBots: 0,
      errorBots: 0,
      unreadBots: 0,
      delegationWaitingBots: 0,
      pausedBots: 0,
      idleBots: 0,
    });

    const bobNode = topo.members.find((m) => m.memberId === "bob")!;
    expect("activeTaskCount" in bobNode).toBe(false);
    expect(bobNode.activeBotCount).toBe(0);
    expect(bobNode.lifecycleSummary).toEqual({
      totalBots: 1,
      runningBots: 0,
      needsReplyBots: 0,
      needsReplyBotCount: 0,
      needsReplyThreadCount: 0,
      waitingPermissionBots: 0,
      errorBots: 0,
      unreadBots: 0,
      delegationWaitingBots: 0,
      pausedBots: 1,
      idleBots: 0,
    });
  });

  it("populates sorted, capped threadSummaries and extraThreads while filtering archived threads", async () => {
    const bot = makeTeamBot("bot-threads", "Threaded Bot", "alice");
    botStore.upsertBot(bot);

    const nowIso = "2026-12-18T12:00:00.000Z";
    const nowMs = Date.parse(nowIso);

    // 1 archived thread (must be filtered out)
    memoryStore.upsertThread({
      threadId: "thr_archived",
      botId: bot.id,
      agentId: "ag_archived",
      title: "Archived Thread",
      isPrimary: false,
      kind: "human",
      archivedAt: "2026-12-18T10:00:00.000Z",
      archivedReason: "tasks_completed",
      createdByMemberId: "alice",
      createdAt: "2026-12-18T09:00:00.000Z",
      lastActivityAt: "2026-12-18T10:00:00.000Z",
    });

    // 7 active/ready threads
    memoryStore.upsertThread({
      threadId: "thr_perm",
      botId: bot.id,
      agentId: "ag_perm",
      title: "Permission Thread",
      isPrimary: false,
      kind: "delegation",
      createdByMemberId: "alice",
      createdAt: "2026-12-18T09:00:00.000Z",
      lastActivityAt: "2026-12-18T11:50:00.000Z",
    });
    memoryStore.upsertThread({
      threadId: "thr_reply_old",
      botId: bot.id,
      agentId: "ag_reply_old",
      title: "Needs Reply Oldest",
      isPrimary: false,
      kind: "human",
      lastTurnAsksUser: true,
      lastTurnStopKind: "asks_user",
      lastTurnCompletedAt: "2026-12-18T11:10:00.000Z",
      createdByMemberId: "alice",
      createdAt: "2026-12-18T09:00:00.000Z",
      lastActivityAt: "2026-12-18T11:10:00.000Z",
    });
    memoryStore.upsertThread({
      threadId: "thr_reply_new",
      botId: bot.id,
      agentId: "ag_reply_new",
      title: "Needs Reply Newer",
      isPrimary: false,
      kind: "human",
      lastTurnAsksUser: true,
      lastTurnStopKind: "asks_user",
      lastTurnCompletedAt: "2026-12-18T11:45:00.000Z",
      createdByMemberId: "alice",
      createdAt: "2026-12-18T09:00:00.000Z",
      lastActivityAt: "2026-12-18T11:45:00.000Z",
    });
    memoryStore.upsertThread({
      threadId: "thr_running",
      botId: bot.id,
      agentId: "ag_running",
      title: "Running Thread",
      isPrimary: true,
      kind: "human",
      createdByMemberId: "alice",
      createdAt: "2026-12-18T09:00:00.000Z",
      lastActivityAt: "2026-12-18T11:30:00.000Z",
    });
    memoryStore.upsertThread({
      threadId: "thr_active_new",
      botId: bot.id,
      agentId: "ag_active_new",
      title: "Active Schedule",
      isPrimary: false,
      kind: "schedule",
      createdByMemberId: "alice",
      createdAt: "2026-12-18T09:00:00.000Z",
      lastActivityAt: "2026-12-18T11:40:00.000Z",
    });
    memoryStore.upsertThread({
      threadId: "thr_active_old",
      botId: bot.id,
      agentId: "ag_active_old",
      title: "Active Older",
      isPrimary: false,
      kind: "human",
      createdByMemberId: "alice",
      createdAt: "2026-12-18T09:00:00.000Z",
      lastActivityAt: "2026-12-18T10:30:00.000Z",
    });
    memoryStore.upsertThread({
      threadId: "thr_ready",
      botId: bot.id,
      agentId: "ag_ready",
      title: "Ready To Archive",
      isPrimary: false,
      kind: "human",
      createdByMemberId: "alice",
      createdAt: "2026-12-18T09:00:00.000Z",
      lastActivityAt: "2026-12-18T11:55:00.000Z",
    });
    memoryStore.createTask({
      taskId: "tsk_ready_done",
      title: "Done task for ready thread",
      ownerBotId: bot.id,
      requesterKind: "member",
      requesterId: "alice",
      sourceThreadId: "thr_ready",
      status: "done",
      nowIso: "2026-12-18T11:50:00.000Z",
    });

    const graphService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [],
    });

    const topo = await graphService.getTopology({
      actorMemberId: "alice",
      nowMs,
      paseo: {
        agents: {
          list: async () => ({
            entries: [
              {
                id: "ag_perm",
                title: "Perm Agent",
                status: "idle",
                pendingPermissions: [{ id: "perm_1", kind: "tool", name: "Bash", title: "Run" }],
              },
              { id: "ag_running", title: "Running Agent", status: "running" },
            ],
          }),
        },
      },
    });

    const botNode = topo.bots.find((b) => b.botId === bot.id)!;
    expect(botNode.activeThreadCount).toBe(7);
    expect(botNode.needsReplyThreadCount).toBe(2);
    expect(botNode.threadSummaries).toHaveLength(5);
    expect(botNode.extraThreads).toHaveLength(2);
    expect(botNode.threadSummaries.map((t) => t.threadId)).toEqual([
      "thr_perm",
      "thr_reply_old",
      "thr_reply_new",
      "thr_running",
      "thr_active_new",
    ]);
    expect(botNode.extraThreads.map((t) => t.threadId)).toEqual(["thr_active_old", "thr_ready"]);
    expect(botNode.extraThreads[1]?.lifecycleState).toBe("ready_to_archive");
    expect(
      [...botNode.threadSummaries, ...botNode.extraThreads].some(
        (t) => t.threadId === "thr_archived",
      ),
    ).toBe(false);
    expect(botNode.threadSummaries[1]?.waitingDurationMs).toBe(50 * 60_000);
    expect(botNode.threadSummaries[2]?.waitingDurationMs).toBe(15 * 60_000);
  });

  it("uses live.lastActivityAt for waiting_permission waitingSince instead of stale lastTurnCompletedAt", async () => {
    const bot = makeTeamBot("bot-perm-wait", "Perm Wait Bot", "alice");
    botStore.upsertBot(bot);

    const nowIso = "2026-12-18T12:00:00.000Z";
    const nowMs = Date.parse(nowIso);
    const fiveMinAgo = "2026-12-18T11:55:00.000Z";
    const twentyMinAgo = "2026-12-18T11:40:00.000Z";
    const sixHoursAgo = "2026-12-18T06:00:00.000Z";

    memoryStore.upsertThread({
      threadId: "thr_perm_stale_turn",
      botId: bot.id,
      agentId: "ag_perm_stale_turn",
      title: "Permission With Old Last Turn",
      isPrimary: false,
      kind: "human",
      lastTurnCompletedAt: sixHoursAgo,
      createdByMemberId: "alice",
      createdAt: "2026-12-18T05:00:00.000Z",
      lastActivityAt: "2026-12-18T11:54:00.000Z",
    });
    memoryStore.upsertThread({
      threadId: "thr_perm_longer_wait",
      botId: bot.id,
      agentId: "ag_perm_longer_wait",
      title: "Permission Waiting Longer",
      isPrimary: false,
      kind: "human",
      lastTurnCompletedAt: null,
      createdByMemberId: "alice",
      createdAt: "2026-12-18T10:00:00.000Z",
      lastActivityAt: "2026-12-18T11:39:00.000Z",
    });

    const graphService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [],
    });

    const topo = await graphService.getTopology({
      actorMemberId: "alice",
      nowMs,
      paseo: {
        agents: {
          list: async () => ({
            entries: [
              {
                id: "ag_perm_stale_turn",
                title: "Stale Turn Perm Agent",
                status: "idle",
                lastActivityAt: fiveMinAgo,
                pendingPermissions: [{ id: "p_a", kind: "tool", name: "Bash", title: "A" }],
              },
              {
                id: "ag_perm_longer_wait",
                title: "Longer Wait Perm Agent",
                status: "idle",
                lastActivityAt: twentyMinAgo,
                pendingPermissions: [{ id: "p_b", kind: "tool", name: "Bash", title: "B" }],
              },
            ],
          }),
        },
      },
    });

    const botNode = topo.bots.find((b) => b.botId === bot.id)!;
    expect(botNode.threadSummaries.map((t) => t.threadId)).toEqual([
      "thr_perm_longer_wait",
      "thr_perm_stale_turn",
    ]);
    expect(botNode.threadSummaries[0]?.waitingSince).toBe(twentyMinAgo);
    expect(botNode.threadSummaries[0]?.waitingDurationMs).toBe(20 * 60_000);
    expect(botNode.threadSummaries[1]?.waitingSince).toBe(fiveMinAgo);
    expect(botNode.threadSummaries[1]?.waitingDurationMs).toBe(5 * 60_000);
  });

  it("excludes dispatch:* runs inside SQL LIMIT 100 so real triggers are never crowded out", async () => {
    const bot = makeBotDefinition({
      ...makeTeamBot("bot-sql-limit", "SQL Limit Bot", "alice"),
      schedules: [
        {
          id: "sch_real",
          name: "Real Schedule",
          kind: "interval",
          intervalMinutes: 60,
          prompt: "Run check",
          enabled: true,
        },
      ],
      eventSubscriptions: [
        {
          id: "sub_real",
          eventKind: "handoff.returned",
          promptTemplate: "Review",
          enabled: true,
        },
      ],
    });
    botStore.upsertBot(bot);

    const baseMs = Date.parse("2026-12-18T10:00:00.000Z");
    const sinceIso = "2026-12-10T00:00:00.000Z";

    // Older real schedule + event runs
    memoryStore.recordTriggerRun({
      runId: "run_real_sch",
      botId: bot.id,
      source: "schedule",
      triggerId: "sch_real",
      status: "queued",
      summary: "Real schedule run",
      createdAt: new Date(baseMs).toISOString(),
    });
    memoryStore.recordTriggerRun({
      runId: "run_real_evt",
      botId: bot.id,
      source: "event",
      triggerId: "sub_real",
      status: "queued",
      summary: "Real event run",
      createdAt: new Date(baseMs + 1000).toISOString(),
    });

    // 110 newer dispatch:* runs (total 112 < 200 retention cap, > 100 LIMIT window)
    for (let i = 0; i < 110; i += 1) {
      memoryStore.recordTriggerRun({
        runId: `run_dsp_crowd_${i}`,
        botId: bot.id,
        source: "event",
        triggerId: `dispatch:dsp_crowd_${i}`,
        status: "queued",
        summary: `Dispatch callback ${i}`,
        createdAt: new Date(baseMs + 2000 + i * 1000).toISOString(),
      });
    }

    const recent = memoryStore.listRecentTriggerRunsForBots([bot.id], sinceIso, 100);
    expect(recent.some((r) => (r.triggerId ?? "").startsWith("dispatch:"))).toBe(false);
    expect(recent.map((r) => r.runId).sort()).toEqual(["run_real_evt", "run_real_sch"]);

    const graphService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [],
    });
    const topo = await graphService.getTopology({
      actorMemberId: "alice",
      nowMs: baseMs + 200_000,
    });

    expect(topo.triggers.some((tr) => tr.nodeKey.includes("dispatch:"))).toBe(false);
    const schNode = topo.triggers.find((tr) => tr.nodeKey === `trig:schedule:${bot.id}:sch_real`);
    const evtNode = topo.triggers.find((tr) => tr.nodeKey === `trig:event:${bot.id}:sub_real`);
    expect(schNode?.recentRunCount).toBe(1);
    expect(evtNode?.recentRunCount).toBe(1);

    const schEdge = topo.edges.find(
      (e) =>
        e.kind === "trigger_thread" &&
        e.fromNodeKey === `trig:schedule:${bot.id}:sch_real` &&
        e.items.some((item) => item.id === "run_real_sch"),
    );
    const evtEdge = topo.edges.find(
      (e) =>
        e.kind === "trigger_thread" &&
        e.fromNodeKey === `trig:event:${bot.id}:sub_real` &&
        e.items.some((item) => item.id === "run_real_evt"),
    );
    expect(schEdge?.items.map((item) => item.id)).toContain("run_real_sch");
    expect(evtEdge?.items.map((item) => item.id)).toContain("run_real_evt");
  });

  it("caps extraThreads at 45 for >50 active threads and falls back blank thread titles to threadId", async () => {
    const bot = makeTeamBot("bot-many-threads", "Many Threads Bot", "alice");
    botStore.upsertBot(bot);

    const baseMs = Date.parse("2026-12-18T10:00:00.000Z");
    for (let i = 0; i < 55; i += 1) {
      const ts = new Date(baseMs + i * 1000).toISOString();
      memoryStore.upsertThread({
        threadId: `thr_many_${i}`,
        botId: bot.id,
        agentId: `ag_many_${i}`,
        title: i === 54 ? "   " : `Thread #${i}`,
        isPrimary: i === 0,
        kind: "human",
        createdByMemberId: "alice",
        createdAt: ts,
        lastActivityAt: ts,
      });
    }

    const graphService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [],
    });

    const topo = await graphService.getTopology({
      actorMemberId: "alice",
      nowMs: baseMs + 120_000,
    });
    const botNode = topo.bots.find((b) => b.botId === bot.id)!;
    expect(botNode.activeThreadCount).toBe(55);
    expect(botNode.threadSummaries).toHaveLength(5);
    expect(botNode.extraThreads).toHaveLength(45);
    expect(botNode.threadSummaries[0]?.threadId).toBe("thr_many_54");
    expect(botNode.threadSummaries[0]?.title).toBe("thr_many_54");
  });

  it("filters hidden bots by default and retains them when includeHidden = true", async () => {
    const visibleBot = makeTeamBot("bot-topo-vis", "Visible Bot", "alice");
    const hiddenBot = makeBotDefinition({
      id: "bot-topo-hid",
      name: "Hidden Curator",
      scope: "team",
      ownerMemberId: "alice",
      hidden: true,
    });
    botStore.upsertBot(visibleBot);
    botStore.upsertBot(hiddenBot);

    memoryStore.upsertThread({
      threadId: "thr_hid_only",
      botId: hiddenBot.id,
      agentId: "ag_hid_only",
      title: "Hidden Thread",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-20T09:00:00.000Z",
      lastActivityAt: "2026-12-20T09:00:00.000Z",
    });

    const graphSvc = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [],
    });

    const defaultTopo = await graphSvc.getTopology({ actorMemberId: "alice" });
    expect(defaultTopo.includeHidden).toBe(false);
    expect(defaultTopo.bots.find((b) => b.botId === "bot-topo-vis")?.hidden).toBe(false);
    expect(defaultTopo.bots.find((b) => b.botId === "bot-topo-hid")).toBeUndefined();
    expect(defaultTopo.threads?.some((t) => t.botId === "bot-topo-hid")).toBe(false);
    expect(
      defaultTopo.edges.some(
        (e) =>
          e.fromNodeKey.includes("bot-topo-hid") ||
          e.toNodeKey.includes("bot-topo-hid") ||
          e.toNodeKey.includes("thr_hid_only"),
      ),
    ).toBe(false);

    const includedTopo = await graphSvc.getTopology({
      actorMemberId: "alice",
      includeHidden: true,
    });
    expect(includedTopo.includeHidden).toBe(true);
    expect(includedTopo.bots.find((b) => b.botId === "bot-topo-vis")?.hidden).toBe(false);
    expect(includedTopo.bots.find((b) => b.botId === "bot-topo-hid")?.hidden).toBe(true);
  });

  it("Batch 3.1/3.2: unifies outbound task list, deduplicates follow-ups, returns Class O1 orphans, redacts private delegations, and keeps 50 chronological events", async () => {
    const botA = makeTeamBot("bot-a", "Bot A", "alice");
    const botB = makeTeamBot("bot-b", "Bot B", "bob");
    const alicePriv = makeBotDefinition({
      id: "bot-alice-priv",
      name: "Alice Secret Bot",
      scope: "personal",
      ownerMemberId: "alice",
      teamSlug: null,
      primaryAgentId: "ag_priv",
    });
    botStore.upsertBot(botA);
    botStore.upsertBot(botB);
    botStore.upsertBot(alicePriv);

    // Task 1: delegated to Bot B with 3 follow-up delegations
    const t1 = memoryStore.createTask({
      taskId: "tsk_out_bot",
      title: "Delegate review",
      ownerBotId: "bot-a",
      requesterKind: "member",
      requesterId: "alice",
      status: "in_progress",
      nowIso: "2026-12-20T09:00:00.000Z",
    });
    for (let i = 0; i < 3; i += 1) {
      const delId = `del_out_${i}`;
      let verdict: "revise" | "approve" | null = null;
      if (i === 0) verdict = "revise";
      else if (i === 1) verdict = "approve";
      memoryStore.createDelegation({
        delegationId: delId,
        callerAgentId: "ag_bot-a",
        callerWorkspaceId: null,
        callerBotId: "bot-a",
        callerThreadId: "thr_a",
        callerTaskId: t1.taskId,
        callerTitle: "Main",
        botId: "bot-b",
        botName: "Bot B",
        botThreadId: "thr_b",
        botAgentId: "ag_bot-b",
        actorMemberId: "alice",
        taskSummary: `Attempt ${i + 1}`,
        intent: "review_changes",
        mode: "auto",
        status: i < 2 ? "completed" : "running",
        verdict,
        resultSummary: i < 2 ? `Result ${i + 1}` : null,
        callbackDelivered: i < 2,
        callbackAttempts: i === 0 ? 2 : 0,
        callbackLastError: i === 0 ? "timeout" : null,
        lastNotifiedTaskStatus: i === 0 ? "in_progress" : null,
        depth: 2,
        taskId: t1.taskId,
        createdAt: `2026-12-20T09:0${i}:00.000Z`,
        updatedAt: `2026-12-20T09:0${i}:30.000Z`,
        completedAt: i < 2 ? `2026-12-20T09:0${i}:30.000Z` : null,
      });
      memoryStore.addTaskLink({
        taskId: t1.taskId,
        kind: "delegation",
        targetId: delId,
        targetBotId: "bot-b",
        relation: "delegates",
        nowIso: `2026-12-20T09:0${i}:05.000Z`,
      });
    }
    memoryStore.deliveryGate.releaseDelegationDeliveryForRetry("del_out_0", {
      attempts: 2,
      lastError: "timeout",
    });
    memoryStore.setDelegationLastNotifiedTaskStatus("del_out_0", "in_progress");
    // Private delegation that Bob MUST NOT see
    memoryStore.createDelegation({
      delegationId: "del_priv_secret",
      callerAgentId: "ag_bot-a",
      callerWorkspaceId: null,
      callerBotId: "bot-a",
      callerTaskId: t1.taskId,
      callerTitle: "Secret",
      botId: "bot-alice-priv",
      botName: "Alice Secret Bot",
      botThreadId: "thr_priv",
      botAgentId: "ag_priv",
      actorMemberId: "alice",
      taskSummary: "Secret run",
      intent: "review_changes",
      mode: "auto",
      status: "completed",
      resultSummary: "TOP SECRET SUMMARY",
      callbackDelivered: true,
      taskId: t1.taskId,
      createdAt: "2026-12-20T09:05:00.000Z",
      updatedAt: "2026-12-20T09:06:00.000Z",
      completedAt: "2026-12-20T09:06:00.000Z",
    });

    // Reopen history + 60 total events on t1
    memoryStore.appendTaskEvent({
      taskId: t1.taskId,
      eventKind: "status_changed",
      actorKind: "member",
      actorId: "alice",
      fromStatus: "done",
      toStatus: "in_progress",
      summary: "Reopened task",
      createdAt: "2026-12-20T09:10:00.000Z",
    });
    for (let i = 0; i < 60; i += 1) {
      memoryStore.appendTaskEvent({
        taskId: t1.taskId,
        eventKind: "updated",
        actorKind: "member",
        actorId: "alice",
        summary: `Event #${i}`,
        createdAt: `2026-12-20T10:${String(i).padStart(2, "0")}:00.000Z`,
      });
    }

    // Task 2: dispatched to Agent
    const t2 = memoryStore.createTask({
      taskId: "tsk_out_agent",
      title: "Dispatch coding agent",
      ownerBotId: "bot-a",
      requesterKind: "member",
      requesterId: "alice",
      status: "in_progress",
      nowIso: "2026-12-20T09:20:00.000Z",
    });
    memoryStore.createBotDispatch({
      dispatchId: "dsp_out_1",
      sourceBotId: "bot-a",
      targetAgentId: "ag_worker_out",
      workspaceId: "ws-1",
      action: "create",
      promptPreview: "Fix CI",
      taskId: t2.taskId,
      createdAt: "2026-12-20T09:20:00.000Z",
    });
    memoryStore.addTaskLink({
      taskId: t2.taskId,
      kind: "dispatch",
      targetId: "dsp_out_1",
      relation: "executes",
      label: "CI Fixer",
    });

    // Task 3: handed off to member Bob
    const t3 = memoryStore.createTask({
      taskId: "tsk_out_handoff",
      title: "Hand off deploy",
      ownerBotId: "bot-a",
      requesterKind: "member",
      requesterId: "alice",
      status: "in_progress",
      nowIso: "2026-12-20T09:30:00.000Z",
    });
    memoryStore.addTaskLink({
      taskId: t3.taskId,
      kind: "handoff",
      targetId: "member:bob",
      relation: "hands_off",
      label: "Bob Patel",
    });

    // Task 4: Class O2 unattached rootless task on Bot B requested by Bot A
    memoryStore.createTask({
      taskId: "tsk_o2_legacy",
      title: "Rootless legacy child",
      ownerBotId: "bot-b",
      requesterKind: "bot",
      requesterId: "bot:bot-a",
      status: "in_progress",
      nowIso: "2026-12-20T09:40:00.000Z",
    });

    // Class O1 orphan delegation (task_id = null) + private orphan delegation
    memoryStore.createDelegation({
      delegationId: "del_o1_pub",
      callerAgentId: "ag_bot-a",
      callerWorkspaceId: null,
      callerBotId: "bot-a",
      callerTitle: "Old call",
      botId: "bot-b",
      botName: "Bot B",
      botThreadId: "thr_old",
      botAgentId: "ag_old",
      actorMemberId: "alice",
      taskSummary: "Public orphan",
      intent: "decision",
      mode: "auto",
      status: "completed",
      resultSummary: "Done",
      callbackDelivered: true,
      taskId: null,
      createdAt: "2026-12-19T10:00:00.000Z",
      updatedAt: "2026-12-19T10:01:00.000Z",
      completedAt: "2026-12-19T10:01:00.000Z",
    });
    memoryStore.createDelegation({
      delegationId: "del_o1_priv",
      callerAgentId: "ag_bot-a",
      callerWorkspaceId: null,
      callerBotId: "bot-a",
      callerTitle: "Private call",
      botId: "bot-alice-priv",
      botName: "Alice Secret Bot",
      botThreadId: "thr_priv",
      botAgentId: "ag_priv",
      actorMemberId: "alice",
      taskSummary: "Private orphan",
      intent: "decision",
      mode: "auto",
      status: "completed",
      resultSummary: "PRIVATE ORPHAN RESULT",
      callbackDelivered: true,
      taskId: null,
      createdAt: "2026-12-19T10:02:00.000Z",
      updatedAt: "2026-12-19T10:03:00.000Z",
      completedAt: "2026-12-19T10:03:00.000Z",
    });

    const bobOut = await taskService.listTasksForMember({
      actorMemberId: "bob",
      botId: "bot-a",
      direction: "outbound",
    });
    expect(bobOut.tasks.map((t) => t.taskId).sort()).toEqual([
      "tsk_o2_legacy",
      "tsk_out_agent",
      "tsk_out_bot",
      "tsk_out_handoff",
    ]);
    expect(bobOut.counts.receivedActive).toBe(3);
    expect(bobOut.counts.outboundActive).toBe(4);
    expect(bobOut.legacyUnlinkedDelegations.map((d) => d.delegationId)).toEqual(["del_o1_pub"]);

    const outT1 = bobOut.tasks.find((t) => t.taskId === "tsk_out_bot")!;
    expect(outT1.executorKind).toBe("bot");
    expect(outT1.executorTargetLabel).toBe("Bot B");
    expect(outT1.delegationRunCount).toBe(3);
    expect(outT1.latestDelegationVerdict).toBe("approve");
    expect(outT1.delegationDepth).toBe(2);
    expect(outT1.delegationDepthLimitReached).toBe(true);
    expect(outT1.reopenCount).toBe(1);
    expect(outT1.outboundGroupKind).toBe("root");
    expect(outT1.rootTaskTitle).toBe("Delegate review");
    expect(bobOut.tasks.find((t) => t.taskId === "tsk_o2_legacy")?.outboundGroupKind).toBe(
      "unattached_legacy",
    );

    const bobDetail = await taskService.getTaskForMember({
      actorMemberId: "bob",
      taskId: t1.taskId,
    });
    expect(bobDetail.detail?.delegations?.map((d) => d.delegationId)).toEqual([
      "del_out_0",
      "del_out_1",
      "del_out_2",
    ]);
    expect(bobDetail.detail?.delegations?.map((d) => d.attemptIndex)).toEqual([1, 2, 3]);
    expect(bobDetail.detail?.delegations?.[0]?.durationMs).toBe(30_000);
    expect(bobDetail.detail?.delegations?.[0]?.callbackAttempts).toBe(2);
    expect(bobDetail.detail?.delegations?.[0]?.callbackLastError).toBe("timeout");
    expect(bobDetail.detail?.delegations?.[0]?.lastNotifiedTaskStatus).toBe("in_progress");
    expect(bobDetail.detail?.outboundDelegations?.map((d) => d.delegationId)).toEqual([
      "del_out_0",
      "del_out_1",
      "del_out_2",
    ]);
    expect(bobDetail.detail?.events).toHaveLength(50);
    expect(bobDetail.detail?.events?.[0]?.summary).toBe("Event #10");
    expect(bobDetail.detail?.events?.[49]?.summary).toBe("Event #59");
  });

  it("Batch 3.3/3.4: splits 4 cross-bot edge kinds, redacts canViewTask-hidden tasks, enforces fold thresholds, and supports multi-root TaskFlow truncation", async () => {
    const botA = makeTeamBot("bot-a", "Bot A", "alice");
    const botB = makeTeamBot("bot-b", "Bot B", "alice");
    botStore.upsertBot(botA);
    botStore.upsertBot(botB);

    const nowMs = Date.parse("2026-12-20T12:00:00.000Z");
    const r1 = memoryStore.createTask({
      taskId: "tsk_mr_1",
      title: "Root 1",
      ownerBotId: "bot-a",
      requesterKind: "member",
      requesterId: "alice",
      status: "in_progress",
      nowIso: "2026-12-20T11:00:00.000Z",
    });
    const r2 = memoryStore.createTask({
      taskId: "tsk_mr_2",
      title: "Root 2",
      ownerBotId: "bot-b",
      requesterKind: "bot",
      requesterId: "bot:bot-a",
      status: "in_progress",
      dependsOn: [r1.taskId],
      nowIso: "2026-12-20T11:05:00.000Z",
    });
    const hiddenTask = memoryStore.createTask({
      taskId: "tsk_hidden_by_fn",
      title: "Hidden Task",
      ownerBotId: "bot-a",
      requesterKind: "member",
      requesterId: "alice",
      status: "in_progress",
      nowIso: "2026-12-20T11:06:00.000Z",
    });
    memoryStore.createDelegation({
      delegationId: "del_split_1",
      callerAgentId: "ag_bot-a",
      callerWorkspaceId: null,
      callerBotId: "bot-a",
      callerTaskId: r1.taskId,
      callerTitle: "Main",
      botId: "bot-b",
      botName: "Bot B",
      botThreadId: "thr_b",
      botAgentId: "ag_bot-b",
      actorMemberId: "alice",
      taskSummary: "Split test",
      intent: "review_changes",
      mode: "auto",
      status: "running",
      resultSummary: null,
      callbackDelivered: false,
      taskId: r2.taskId,
      createdAt: "2026-12-20T11:05:00.000Z",
      updatedAt: "2026-12-20T11:05:00.000Z",
      completedAt: null,
    });
    memoryStore.appendTaskEvent({
      taskId: r2.taskId,
      eventKind: "reassigned",
      actorKind: "member",
      actorId: "alice",
      fromBotId: "bot-a",
      toBotId: "bot-b",
      summary: "Reassigned to Bot B",
      createdAt: "2026-12-20T11:07:00.000Z",
    });
    memoryStore.addTaskLink({
      taskId: r1.taskId,
      kind: "handoff",
      targetId: "member:bob",
      relation: "hands_off",
      label: "Bob Patel",
    });

    const graphSvc = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [],
      canViewTask: (row) => row.taskId !== hiddenTask.taskId,
    });

    const topo = await graphSvc.getTopology({
      actorMemberId: "alice",
      focusRootTaskIds: [r1.taskId, r2.taskId],
      nowMs,
    });
    expect(topo.tasks?.some((t) => t.taskId === hiddenTask.taskId)).toBe(false);
    expect(
      topo.edges.some(
        (e) =>
          e.fromNodeKey === `task:${hiddenTask.taskId}` ||
          e.toNodeKey === `task:${hiddenTask.taskId}`,
      ),
    ).toBe(false);
    expect(topo.edges.some((e) => e.kind === "delegation")).toBe(true);
    expect(topo.edges.some((e) => e.kind === "cross_bot_task")).toBe(true);
    expect(topo.edges.some((e) => e.kind === "task_event")).toBe(true);
    expect(topo.edges.some((e) => e.kind === "handoff")).toBe(true);
    expect(topo.handoffTargets?.map((ht) => ht.nodeKey)).toEqual(["handoff_member:bob"]);

    // Multi-root TaskFlow with cross-root depends_on edge
    const multiFlow = await graphSvc.getTaskFlow({
      actorMemberId: "alice",
      rootTaskIds: [r1.taskId, r2.taskId],
      nowMs,
    });
    expect(multiFlow.rootTaskIds).toEqual([r1.taskId, r2.taskId]);
    expect(multiFlow.rootGroups).toHaveLength(2);
    expect(multiFlow.crossRootEdges).toHaveLength(1);
    expect(multiFlow.crossRootEdges?.[0]?.fromTaskId).toBe(r1.taskId);
    expect(multiFlow.crossRootEdges?.[0]?.toTaskId).toBe(r2.taskId);

    // > 180 nodes truncation preserves active/root tasks and drops completed leaves
    const bigRoot = memoryStore.createTask({
      taskId: "tsk_big_root",
      title: "Big Root",
      ownerBotId: "bot-a",
      requesterKind: "member",
      requesterId: "alice",
      status: "in_progress",
      nowIso: "2026-12-20T08:00:00.000Z",
    });
    const blockedLeaf = memoryStore.createTask({
      taskId: "tsk_big_blocked",
      parentTaskId: bigRoot.taskId,
      title: "Blocked leaf",
      ownerBotId: "bot-a",
      requesterKind: "bot",
      requesterId: "bot:bot-a",
      status: "blocked",
      nowIso: "2026-12-20T08:01:00.000Z",
    });
    for (let i = 0; i < 190; i += 1) {
      const doneLeaf = memoryStore.createTask({
        taskId: `tsk_done_${i}`,
        parentTaskId: bigRoot.taskId,
        title: `Done leaf ${i}`,
        ownerBotId: "bot-a",
        requesterKind: "bot",
        requesterId: "bot:bot-a",
        status: "in_progress",
        nowIso: "2026-12-20T08:02:00.000Z",
      });
      memoryStore.updateTask(doneLeaf.taskId, {
        status: "done",
        nowIso: `2026-12-20T09:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
      });
    }
    const bigFlow = await graphSvc.getTaskFlow({
      actorMemberId: "alice",
      rootTaskId: bigRoot.taskId,
      nowMs,
    });
    expect(bigFlow.tasks).toHaveLength(180);
    expect(bigFlow.truncatedTaskCount).toBe(12);
    expect(bigFlow.tasks.some((t) => t.taskId === bigRoot.taskId)).toBe(true);
    expect(bigFlow.tasks.some((t) => t.taskId === blockedLeaf.taskId)).toBe(true);
  });

  it("sets autoFolded = true when active threads exceed 24", async () => {
    const bot = makeTeamBot("bot-fold-cap", "Fold Bot", "alice");
    botStore.upsertBot(bot);
    for (let i = 0; i < 26; i += 1) {
      memoryStore.upsertThread({
        threadId: `thr_fold_${i}`,
        botId: bot.id,
        agentId: `ag_fold_${i}`,
        title: `Thread ${i}`,
        isPrimary: i === 0,
        createdByMemberId: "alice",
        createdAt: "2026-12-20T10:00:00.000Z",
        lastActivityAt: `2026-12-20T10:${String(i).padStart(2, "0")}:00.000Z`,
      });
    }
    const graphSvc = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [],
    });
    const topo = await graphSvc.getTopology({ actorMemberId: "alice" });
    expect(topo.autoFolded).toBe(true);
    expect(topo.foldedThreadCount).toBe(26);
  });

  it("populates topology task driftReason and separates pendingConfirmTasks from subtreePendingRollupTasks", async () => {
    const bot = makeTeamBot("bot-drift", "Drift Bot", "alice");
    botStore.upsertBot(bot);
    const botTarget = makeTeamBot("bot-drift-sub", "Drift Sub", "alice");
    botStore.upsertBot(botTarget);

    const t0 = Date.parse("2026-12-20T10:00:00.000Z");
    const isoAt = (offsetMs: number) => new Date(t0 + offsetMs).toISOString();
    const nowMs = t0 + 60_000;

    // Root A: completed delegation (>15s ago) + blocked child -> execution_finished_unconfirmed (NOT rollup)
    const rootA = memoryStore.createTask({
      taskId: "tsk_root_exec_drift",
      title: "Root A exec finish",
      ownerBotId: bot.id,
      requesterKind: "member",
      requesterId: "alice",
      status: "in_progress",
      nowIso: isoAt(0),
    });
    memoryStore.createDelegation({
      delegationId: "del_root_exec_done",
      callerAgentId: "ag_bot-drift",
      callerWorkspaceId: null,
      callerBotId: bot.id,
      callerTaskId: rootA.taskId,
      callerTitle: "Main",
      botId: botTarget.id,
      botName: botTarget.name,
      botThreadId: "thr_drift_sub",
      botAgentId: "ag_bot-drift-sub",
      actorMemberId: "alice",
      taskSummary: "Finished delegation",
      intent: "task",
      mode: "auto",
      status: "completed",
      resultSummary: "Done",
      callbackDelivered: true,
      taskId: null,
      createdAt: isoAt(0),
      updatedAt: isoAt(1_000),
      completedAt: isoAt(1_000),
    });
    memoryStore.addTaskLink({
      taskId: rootA.taskId,
      kind: "delegation",
      targetId: "del_root_exec_done",
      targetBotId: botTarget.id,
      relation: "delegates",
      label: "Finished delegation",
      nowIso: isoAt(0),
    });
    const childBlocked = memoryStore.createTask({
      taskId: "tsk_root_exec_blocked_child",
      parentTaskId: rootA.taskId,
      title: "Blocked child",
      ownerBotId: bot.id,
      requesterKind: "bot",
      requesterId: `bot:${bot.id}`,
      status: "blocked",
      nowIso: isoAt(2_000),
    });

    // Root B: 2 done child subtasks (>15s ago) -> subtree_finished_unconfirmed (rollup!)
    const rootB = memoryStore.createTask({
      taskId: "tsk_root_subtree_drift",
      title: "Root B subtree done",
      ownerBotId: bot.id,
      requesterKind: "member",
      requesterId: "alice",
      status: "in_progress",
      nowIso: isoAt(0),
    });
    for (const id of ["tsk_root_sub_done_1", "tsk_root_sub_done_2"]) {
      memoryStore.createTask({
        taskId: id,
        parentTaskId: rootB.taskId,
        title: `Done ${id}`,
        ownerBotId: bot.id,
        requesterKind: "bot",
        requesterId: `bot:${bot.id}`,
        status: "in_progress",
        nowIso: isoAt(0),
      });
      memoryStore.updateTask(id, { status: "done", nowIso: isoAt(1_000) });
    }

    const graphSvc = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [],
    });

    const topo = await graphSvc.getTopology({ actorMemberId: "alice", nowMs });
    const taskNodeA = topo.tasks?.find((t) => t.taskId === rootA.taskId);
    const taskNodeB = topo.tasks?.find((t) => t.taskId === rootB.taskId);
    const taskNodeBlocked = topo.tasks?.find((t) => t.taskId === childBlocked.taskId);
    expect(taskNodeA?.driftState).toBe("pending_confirm");
    expect(taskNodeA?.driftReason).toBe("execution_finished_unconfirmed");
    expect(taskNodeB?.driftState).toBe("pending_confirm");
    expect(taskNodeB?.driftReason).toBe("subtree_finished_unconfirmed");
    expect(taskNodeBlocked?.driftState).toBe("none");
    expect(taskNodeBlocked?.driftReason).toBeNull();

    const choiceA = topo.rootTaskChoices.find((c) => c.rootTaskId === rootA.taskId);
    const choiceB = topo.rootTaskChoices.find((c) => c.rootTaskId === rootB.taskId);
    expect(choiceA?.pendingConfirmTasks).toBe(1);
    expect(choiceA?.subtreePendingRollupTasks).toBe(0);
    expect(choiceB?.pendingConfirmTasks).toBe(1);
    expect(choiceB?.subtreePendingRollupTasks).toBe(1);
  });

  it("aggregates task_reconcile:<taskId> runs per bot while preserving per-run details and normal triggers", async () => {
    const botA = makeBotDefinition({
      ...makeTeamBot("bot-rec-a", "Alpha", "alice"),
      schedules: [
        {
          id: "sch_daily",
          name: "Daily Digest",
          kind: "interval",
          intervalMinutes: 60,
          prompt: "daily digest",
          enabled: true,
        },
      ],
    });
    const botB = makeTeamBot("bot-rec-b", "Beta", "alice");
    botStore.upsertBot(botA);
    botStore.upsertBot(botB);

    const taskA1 = memoryStore.createTask({
      taskId: "tsk_rec_a1",
      title: "Alpha task 1",
      ownerBotId: botA.id,
      requesterKind: "member",
      requesterId: "alice",
      status: "in_progress",
      nowIso: "2026-12-20T09:00:00.000Z",
    });
    const taskA2 = memoryStore.createTask({
      taskId: "tsk_rec_a2",
      title: "Alpha task 2",
      ownerBotId: botA.id,
      requesterKind: "member",
      requesterId: "alice",
      status: "in_progress",
      nowIso: "2026-12-20T09:01:00.000Z",
    });
    const taskB1 = memoryStore.createTask({
      taskId: "tsk_rec_b1",
      title: "Beta task 1",
      ownerBotId: botB.id,
      requesterKind: "member",
      requesterId: "alice",
      status: "in_progress",
      nowIso: "2026-12-20T09:02:00.000Z",
    });

    // Two task_reconcile runs for botA (one with summary, one without summary)
    memoryStore.recordTriggerRun({
      runId: "run_rec_a1",
      botId: botA.id,
      source: "event",
      triggerId: `task_reconcile:${taskA1.taskId}`,
      status: "completed",
      summary: "Reconciled alpha task 1",
      taskId: taskA1.taskId,
      createdAt: "2026-12-20T09:10:00.000Z",
    });
    memoryStore.recordTriggerRun({
      runId: "run_rec_a2",
      botId: botA.id,
      source: "event",
      triggerId: `task_reconcile:${taskA2.taskId}`,
      status: "completed",
      summary: "",
      taskId: taskA2.taskId,
      createdAt: "2026-12-20T09:11:00.000Z",
    });
    // One task_reconcile run for botB (must stay separate from botA)
    memoryStore.recordTriggerRun({
      runId: "run_rec_b1",
      botId: botB.id,
      source: "event",
      triggerId: `task_reconcile:${taskB1.taskId}`,
      status: "completed",
      summary: "",
      taskId: taskB1.taskId,
      createdAt: "2026-12-20T09:12:00.000Z",
    });
    // Normal schedule and event triggers must retain existing behavior
    memoryStore.recordTriggerRun({
      runId: "run_sch_a1",
      botId: botA.id,
      source: "schedule",
      triggerId: "sch_daily",
      status: "completed",
      summary: "Digest sent",
      createdAt: "2026-12-20T09:13:00.000Z",
    });
    memoryStore.recordTriggerRun({
      runId: "run_evt_a1",
      botId: botA.id,
      source: "event",
      triggerId: "evt_custom",
      status: "completed",
      summary: "",
      createdAt: "2026-12-20T09:14:00.000Z",
    });

    const graphSvc = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [],
    });

    const topo = await graphSvc.getTopology({
      actorMemberId: "alice",
      nowMs: Date.parse("2026-12-20T10:00:00.000Z"),
    });

    const recTriggers = topo.triggers.filter((t) => t.nodeKey.endsWith(":task_reconcile"));
    expect(recTriggers).toHaveLength(2);

    const recA = topo.triggers.find((t) => t.nodeKey === `trig:event:${botA.id}:task_reconcile`);
    expect(recA).toBeDefined();
    expect(recA?.label).toBe(`Task Reconciliation (${botA.shortName})`);
    expect(recA?.recentRunCount).toBe(2);

    const recB = topo.triggers.find((t) => t.nodeKey === `trig:event:${botB.id}:task_reconcile`);
    expect(recB).toBeDefined();
    expect(recB?.label).toBe(`Task Reconciliation (${botB.shortName})`);
    expect(recB?.recentRunCount).toBe(1);

    const recAEdgeItems = topo.edges
      .filter((e) => e.kind === "trigger_thread" && e.fromNodeKey === recA?.nodeKey)
      .flatMap((e) => e.items);
    expect(recAEdgeItems.map((i) => i.id).sort()).toEqual(["run_rec_a1", "run_rec_a2"]);
    expect(recAEdgeItems.find((i) => i.id === "run_rec_a1")?.title).toBe("Reconciled alpha task 1");
    expect(recAEdgeItems.find((i) => i.id === "run_rec_a2")?.title).toBe(
      `event:task_reconcile:${taskA2.taskId}`,
    );

    const recBEdgeItems = topo.edges
      .filter((e) => e.kind === "trigger_thread" && e.fromNodeKey === recB?.nodeKey)
      .flatMap((e) => e.items);
    expect(recBEdgeItems.map((i) => i.id)).toEqual(["run_rec_b1"]);
    expect(recBEdgeItems[0]?.title).toBe(`event:task_reconcile:${taskB1.taskId}`);

    // Normal triggers unchanged
    const schA = topo.triggers.find((t) => t.nodeKey === `trig:schedule:${botA.id}:sch_daily`);
    expect(schA?.label).toBe(`Daily Digest (${botA.shortName})`);
    expect(schA?.recentRunCount).toBe(1);

    const evtA = topo.triggers.find((t) => t.nodeKey === `trig:event:${botA.id}:evt_custom`);
    expect(evtA?.label).toBe(`evt_custom (${botA.shortName})`);
    expect(evtA?.recentRunCount).toBe(1);
    const evtAItems = topo.edges
      .filter((e) => e.kind === "trigger_thread" && e.fromNodeKey === evtA?.nodeKey)
      .flatMap((e) => e.items);
    expect(evtAItems.map((i) => i.title)).toEqual(["event:evt_custom"]);
  });

  it("supports mode=live/full/triggers/archived/history_30d pruning, structured triggers, workspace labels, reservation fields, dual needs-reply counts, and stage timing logs", async () => {
    const nowIso = "2026-12-20T10:00:00.000Z";
    const nowMs = Date.parse(nowIso);

    const alicePriv = makeBotDefinition({
      id: "bot-alice-priv",
      name: "Alice Private",
      scope: "personal",
      ownerMemberId: "alice",
      isPrimaryPersonalBot: true,
      primaryAgentId: "ag_alice_priv",
    });
    const bobPriv = makeBotDefinition({
      id: "bot-bob-priv",
      name: "Bob Secret Bot",
      scope: "personal",
      ownerMemberId: "bob",
      primaryAgentId: "ag_bob_priv",
    });
    const teamBot = makeBotDefinition({
      ...makeTeamBot("bot-pr1-team", "Team Ops", "alice"),
      allowedDelegateBotIds: [alicePriv.id, bobPriv.id],
      schedules: [
        {
          id: "sch_active",
          name: "Hourly Sync",
          kind: "interval",
          intervalMinutes: 60,
          prompt: "Sync",
          enabled: true,
        },
        {
          id: "sch_zero",
          name: "Zero Run Schedule",
          kind: "cron",
          intervalMinutes: 60,
          cronExpr: "0 3 * * *",
          prompt: "Idle",
          enabled: true,
        },
      ],
      eventSubscriptions: [
        {
          id: "sub_zero",
          eventKind: "turn.failed",
          promptTemplate: "Triage",
          enabled: true,
        },
      ],
    });
    botStore.upsertBot(alicePriv);
    botStore.upsertBot(bobPriv);
    botStore.upsertBot(teamBot);

    memoryStore.upsertThread({
      threadId: "thr_reply_1",
      botId: teamBot.id,
      agentId: "ag_reply_1",
      title: "Reply Thread 1",
      isPrimary: true,
      createdByMemberId: "alice",
      lastTurnAsksUser: true,
      lastTurnStopKind: "asks_user",
      lastTurnCompletedAt: "2026-12-20T09:50:00.000Z",
      createdAt: "2026-12-20T09:00:00.000Z",
      lastActivityAt: "2026-12-20T09:50:00.000Z",
    });
    memoryStore.upsertThread({
      threadId: "thr_reply_2",
      botId: teamBot.id,
      agentId: "ag_reply_2",
      title: "Reply Thread 2",
      isPrimary: false,
      createdByMemberId: "alice",
      lastTurnAsksUser: true,
      lastTurnStopKind: "asks_user",
      lastTurnCompletedAt: "2026-12-20T09:55:00.000Z",
      createdAt: "2026-12-20T09:00:00.000Z",
      lastActivityAt: "2026-12-20T09:55:00.000Z",
    });

    const activeTask = memoryStore.createTask({
      ownerBotId: teamBot.id,
      title: "Active Deploy Task",
      status: "in_progress",
      requesterKind: "member",
      requesterId: "alice",
      nowIso: "2026-12-20T09:00:00.000Z",
    });
    const doneTask = memoryStore.createTask({
      ownerBotId: teamBot.id,
      title: "Done Historical Task",
      status: "done",
      requesterKind: "member",
      requesterId: "alice",
      nowIso: "2026-12-19T10:00:00.000Z",
    });
    memoryStore.recordTriggerRun({
      runId: "run_sch_active_1",
      botId: teamBot.id,
      source: "schedule",
      triggerId: "sch_active",
      status: "completed",
      summary: "Synced",
      createdAt: "2026-12-20T09:40:00.000Z",
    });
    memoryStore.createBotDispatch({
      dispatchId: "dsp_closed_1",
      sourceBotId: teamBot.id,
      targetAgentId: "ag_closed_1",
      action: "create",
      promptPreview: "Historical dispatch",
      workspaceId: "ws_dup_111111",
      createdAt: "2026-12-19T07:55:00.000Z",
    });
    memoryStore.updateBotDispatchStatus("dsp_closed_1", {
      status: "completed",
      completedAt: "2026-12-19T08:00:00.000Z",
      updatedAt: "2026-12-19T08:00:00.000Z",
    });
    memoryStore.appendTaskEvent({
      taskId: doneTask.taskId,
      eventKind: "reassigned",
      actorKind: "member",
      actorId: "alice",
      fromBotId: teamBot.id,
      toBotId: alicePriv.id,
      summary: "Moved",
      createdAt: "2026-12-19T09:00:00.000Z",
    });

    const timings: BotGraphTopologyTiming[] = [];
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
    try {
      const graphSvc = new BotGraphService({
        botStore,
        memoryStore,
        taskService,
        getHostId: () => "mac-studio-01",
        getHostName: () => "Mac Studio",
        getRosterMembers: () => members,
        onTiming: (t) => timings.push(t),
        listWorkspaces: async () => [
          {
            id: "ws_dup_111111",
            name: "wt-a",
            projectDisplayName: "paseo-team-collab",
            branch: "main",
            metadata: {
              [TEAM_COLLAB_OWNER_META_KEY]: {
                kind: "bot",
                id: teamBot.id,
                name: teamBot.name,
                email: "team@acme.example",
                assignedAt: "2026-12-19T00:00:00.000Z",
              },
            },
          },
          {
            id: "ws_dup_222222",
            name: "wt-b",
            projectRootPath: "/repo/paseo-team-collab",
            branch: "main",
            metadata: {
              [TEAM_COLLAB_OWNER_META_KEY]: {
                kind: "bot",
                id: teamBot.id,
                name: teamBot.name,
                email: "team@acme.example",
                assignedAt: "2026-12-19T00:00:00.000Z",
              },
            },
          },
        ],
      });

      const fullTopo = await graphSvc.getTopology({ actorMemberId: "alice", nowMs });
      expect(fullTopo.mode).toBe("full");
      expect(fullTopo.hostName).toBe("Mac Studio");
      expect(fullTopo.triggers.some((t) => t.triggerId === "sch_zero")).toBe(true);
      expect(fullTopo.tasks?.some((t) => t.taskId === doneTask.taskId)).toBe(true);

      // Dual needs-reply counts: 1 bot with 2 needs-reply threads
      expect(fullTopo.needsReplyBotCount).toBe(1);
      expect(fullTopo.needsReplyThreadCount).toBe(2);
      const aliceMember = fullTopo.members.find((m) => m.memberId === "alice")!;
      expect(aliceMember.lifecycleSummary.needsReplyBots).toBe(1);
      expect(aliceMember.lifecycleSummary.needsReplyBotCount).toBe(1);
      expect(aliceMember.lifecycleSummary.needsReplyThreadCount).toBe(2);

      // Reservation fields strictly filter out invisible private delegate targets
      const teamNode = fullTopo.bots.find((b) => b.botId === teamBot.id)!;
      expect(teamNode.ownerMemberId).toBe("alice");
      expect(teamNode.isPrimaryPersonalBot).toBe(false);
      expect(teamNode.allowedDelegateBotIds).toEqual([alicePriv.id]);
      expect(teamNode.hostName).toBe("Mac Studio");
      expect(teamNode.roomKey).toBe("team:release");
      const privNode = fullTopo.bots.find((b) => b.botId === alicePriv.id)!;
      expect(privNode.isPrimaryPersonalBot).toBe(true);
      expect(privNode.roomKey).toBe("member:alice");
      expect(fullTopo.bots.some((b) => b.botId === bobPriv.id)).toBe(false);

      // Workspace labels & duplicate short ID disambiguation
      expect(fullTopo.workspaceGroups.map((w) => w.projectName)).toEqual([
        "paseo-team-collab",
        "paseo-team-collab",
      ]);
      expect(fullTopo.workspaceGroups.map((w) => w.displayLabel).sort()).toEqual([
        "paseo-team-collab / main · 111111",
        "paseo-team-collab / main · 222222",
      ]);

      // Structured trigger fields while retaining legacy label
      const schActive = fullTopo.triggers.find((t) => t.triggerId === "sch_active")!;
      expect(schActive.label).toBe("Hourly Sync (Team Ops)");
      expect(schActive.sourceKind).toBe("schedule");
      expect(schActive.name).toBe("Hourly Sync");
      expect(schActive.schedule).toBe("every 60m");
      expect(schActive.enabled).toBe(true);
      expect(schActive.status).toBe("active");
      expect(schActive.runs).toBe(1);
      expect(schActive.lastRunAt).toBe("2026-12-20T09:40:00.000Z");
      expect(schActive.lastRunStatus).toBe("completed");

      const liveTopo = await graphSvc.getTopology({
        actorMemberId: "alice",
        mode: "live",
        includeHistory30d: true,
        nowMs,
      });
      expect(liveTopo.mode).toBe("live");
      expect(liveTopo.triggers).toEqual([]);
      expect(liveTopo.hiddenSummary?.omittedTriggers).toBeGreaterThanOrEqual(1);
      expect(liveTopo.tasks?.some((t) => t.taskId === activeTask.taskId)).toBe(true);
      expect(liveTopo.tasks?.some((t) => t.taskId === doneTask.taskId)).toBe(false);
      expect(liveTopo.edges.some((e) => e.layer === "history_30d")).toBe(false);
      expect(liveTopo.workspaceGroups.every((w) => w.archivedAgents.length === 0)).toBe(true);
      expect(liveTopo.truncated?.taskEvents).toBe(false);

      const trigTopo = await graphSvc.getTopology({
        actorMemberId: "alice",
        mode: "triggers",
        nowMs,
      });
      expect(trigTopo.triggers.some((t) => t.triggerId === "sch_zero")).toBe(true);
      expect(trigTopo.workspaceGroups.every((w) => w.archivedAgents.length === 0)).toBe(true);

      const archTopo = await graphSvc.getTopology({
        actorMemberId: "alice",
        mode: "archived",
        nowMs,
      });
      expect(archTopo.triggers.some((t) => t.triggerId === "sch_zero")).toBe(false);
      expect(archTopo.tasks?.some((t) => t.taskId === doneTask.taskId)).toBe(true);
      expect(archTopo.tasks?.some((t) => t.taskId === activeTask.taskId)).toBe(false);
      expect(archTopo.workspaceGroups.some((w) => w.archivedAgents.length > 0)).toBe(true);

      const histTopo = await graphSvc.getTopology({
        actorMemberId: "alice",
        mode: "history_30d",
        nowMs,
      });
      expect(histTopo.edges.some((e) => e.layer === "history_30d")).toBe(true);

      // Stage timing telemetry
      expect(timings.length).toBeGreaterThanOrEqual(5);
      for (const timing of timings) {
        expect(Number.isFinite(timing.hostSnapshotMs) && timing.hostSnapshotMs >= 0).toBe(true);
        expect(Number.isFinite(timing.sqlMs) && timing.sqlMs >= 0).toBe(true);
        expect(Number.isFinite(timing.hydrateMs) && timing.hydrateMs >= 0).toBe(true);
        expect(Number.isFinite(timing.layoutMs) && timing.layoutMs >= 0).toBe(true);
      }
      expect(debugSpy).toHaveBeenCalled();
      const firstLog = String(debugSpy.mock.calls[0]?.[0] ?? "");
      expect(firstLog).toContain("hostSnapshotMs=");
      expect(firstLog).toContain("sqlMs=");
      expect(firstLog).toContain("hydrateMs=");
      expect(firstLog).toContain("layoutMs=");
      expect(firstLog).not.toContain("Active Deploy Task");
      expect(firstLog).not.toContain("Bob Secret Bot");
    } finally {
      debugSpy.mockRestore();
    }
  });

  it("lifts trigger-run clamp to 500 and accurately reports truncated flags across all 5 sources", async () => {
    const bot1 = makeTeamBot("bot-trunc-1", "Trunc One", "alice");
    const bot2 = makeTeamBot("bot-trunc-2", "Trunc Two", "alice");
    const bot3 = makeTeamBot("bot-trunc-3", "Trunc Three", "alice");
    botStore.upsertBot(bot1);
    botStore.upsertBot(bot2);
    botStore.upsertBot(bot3);

    const baseMs = Date.parse("2026-12-20T00:00:00.000Z");
    const sinceIso = "2026-12-01T00:00:00.000Z";

    // First verify 120 runs are returned without the old 100 hard clamp
    for (let i = 0; i < 120; i += 1) {
      memoryStore.recordTriggerRun({
        runId: `run_120_${i}`,
        botId: bot1.id,
        source: "schedule",
        triggerId: "sch_bulk",
        status: "completed",
        summary: `Run ${i}`,
        createdAt: new Date(baseMs + i * 1000).toISOString(),
      });
    }
    const runs120 = memoryStore.listRecentTriggerRunsForBots([bot1.id], sinceIso, 500);
    expect(runs120).toHaveLength(120);

    const graphSvc = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [],
    });
    const underLimitTopo = await graphSvc.getTopology({
      actorMemberId: "alice",
      nowMs: baseMs + 600_000,
    });
    expect(underLimitTopo.truncated).toEqual({
      tasks: false,
      dispatches: false,
      delegations: false,
      triggerRuns: false,
      taskEvents: false,
    });

    // Exceed triggerRuns (> 500 across 3 bots to stay under per-bot 200 retention cap)
    for (let i = 0; i < 180; i += 1) {
      memoryStore.recordTriggerRun({
        runId: `run_b2_${i}`,
        botId: bot2.id,
        source: "schedule",
        triggerId: "sch_bulk",
        status: "completed",
        summary: "Run",
        createdAt: new Date(baseMs + i * 1000).toISOString(),
      });
      memoryStore.recordTriggerRun({
        runId: `run_b3_${i}`,
        botId: bot3.id,
        source: "schedule",
        triggerId: "sch_bulk",
        status: "completed",
        summary: "Run",
        createdAt: new Date(baseMs + i * 1000).toISOString(),
      });
      if (i < 60) {
        memoryStore.recordTriggerRun({
          runId: `run_b1_extra_${i}`,
          botId: bot1.id,
          source: "schedule",
          triggerId: "sch_bulk",
          status: "completed",
          summary: "Run",
          createdAt: new Date(baseMs + 200_000 + i * 1000).toISOString(),
        });
      }
    }

    // Exceed tasks (505), dispatches (205), delegations (205), taskEvents (305)
    for (let i = 0; i < 505; i += 1) {
      memoryStore.createTask({
        taskId: `tsk_trunc_${i}`,
        ownerBotId: bot1.id,
        title: `Task ${i}`,
        status: "pending",
        priority: "normal",
        requesterKind: "member",
        requesterId: "alice",
        nowIso: new Date(baseMs + i * 10).toISOString(),
      });
    }
    for (let i = 0; i < 205; i += 1) {
      memoryStore.createBotDispatch({
        dispatchId: `dsp_trunc_${i}`,
        sourceBotId: bot1.id,
        targetAgentId: `ag_trunc_${i}`,
        action: "create",
        promptPreview: "Work",
        createdAt: new Date(baseMs + i * 10).toISOString(),
      });
      memoryStore.createDelegation({
        delegationId: `del_trunc_${i}`,
        callerAgentId: `ag_caller_${i}`,
        callerWorkspaceId: null,
        callerBotId: bot1.id,
        callerTitle: "Trunc One",
        botId: bot2.id,
        botName: bot2.name,
        botThreadId: `thr_del_${i}`,
        botAgentId: `ag_del_${i}`,
        actorMemberId: "alice",
        taskSummary: "Delegate",
        intent: "task",
        mode: "auto",
        status: "running",
        resultSummary: null,
        callbackDelivered: false,
        createdAt: new Date(baseMs + i * 10).toISOString(),
        updatedAt: new Date(baseMs + i * 10).toISOString(),
        completedAt: null,
      });
    }
    for (let i = 0; i < 305; i += 1) {
      memoryStore.appendTaskEvent({
        taskId: "tsk_trunc_0",
        eventKind: "reassigned",
        actorKind: "member",
        actorId: "alice",
        fromBotId: bot1.id,
        toBotId: bot2.id,
        summary: "Move",
        createdAt: new Date(baseMs + i * 10).toISOString(),
      });
    }

    const truncTopo = await graphSvc.getTopology({
      actorMemberId: "alice",
      nowMs: baseMs + 600_000,
    });
    expect(truncTopo.truncated).toEqual({
      tasks: true,
      dispatches: true,
      delegations: true,
      triggerRuns: true,
      taskEvents: true,
    });
  });

  it("caches readAvatarDataUri by botId with filePath, mtimeMs, and size validation and invalidates on updates/deletes", () => {
    const bot = makeTeamBot("bot-avatar-cache", "Avatar Bot", "alice");
    botStore.upsertBot(bot);

    const png1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const png2 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const gif1 = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

    const readSpy = vi.spyOn(fs, "readFileSync");
    try {
      // Negative cache for missing avatar
      expect(botStore.readAvatarDataUri(bot.id)).toBeNull();
      expect(botStore.readAvatarDataUri(bot.id)).toBeNull();
      expect(readSpy).toHaveBeenCalledTimes(0);

      // First save invalidates negative cache
      botStore.saveAvatarDataUri(bot.id, `data:image/png;base64,${png1.toString("base64")}`);
      const first = botStore.readAvatarDataUri(bot.id);
      expect(first).toBe(`data:image/png;base64,${png1.toString("base64")}`);
      expect(readSpy).toHaveBeenCalledTimes(1);

      // Second read hits cache (no extra readFileSync)
      expect(botStore.readAvatarDataUri(bot.id)).toBe(first);
      expect(readSpy).toHaveBeenCalledTimes(1);

      // Direct file mtime change invalidates cache even with same path and size
      const botDir = path.join(botStore.botsRootDir, bot.id);
      const pngPath = path.join(botDir, "avatar.png");
      fs.writeFileSync(pngPath, png2);
      const bumped = new Date(Date.now() + 5000);
      fs.utimesSync(pngPath, bumped, bumped);
      const afterMtime = botStore.readAvatarDataUri(bot.id);
      expect(afterMtime).toBe(`data:image/png;base64,${png2.toString("base64")}`);
      expect(readSpy).toHaveBeenCalledTimes(2);

      // Extension/path change invalidates cache even if mtime is matched
      const gifPath = path.join(botDir, "avatar.gif");
      fs.unlinkSync(pngPath);
      fs.writeFileSync(gifPath, gif1);
      fs.utimesSync(gifPath, bumped, bumped);
      const afterPath = botStore.readAvatarDataUri(bot.id);
      expect(afterPath).toBe(`data:image/gif;base64,${gif1.toString("base64")}`);
      expect(readSpy).toHaveBeenCalledTimes(3);

      // Deleting bot dir clears cache
      botStore.deleteBotDir(bot.id);
      expect(botStore.readAvatarDataUri(bot.id)).toBeNull();
    } finally {
      readSpy.mockRestore();
    }
  });

  it("excludes hidden team bot root tasks and threads when includeHidden=false, and exposes them when includeHidden=true", async () => {
    const hiddenRootBot = makeBotDefinition({
      id: "bot-hid-root",
      name: "Hidden Root Owner",
      scope: "team",
      ownerMemberId: "alice",
      hidden: true,
    });
    const visibleChildBot = makeTeamBot("bot-vis-child", "Visible Child Bot", "alice");
    botStore.upsertBot(hiddenRootBot);
    botStore.upsertBot(visibleChildBot);

    memoryStore.upsertThread({
      threadId: "thr_hid_root",
      botId: hiddenRootBot.id,
      agentId: "ag_hid_root",
      title: "Secret Hidden Thread",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-20T09:00:00.000Z",
      lastActivityAt: "2026-12-20T09:00:00.000Z",
    });

    const hiddenRootTask = memoryStore.createTask({
      taskId: "tsk_hid_root",
      ownerBotId: hiddenRootBot.id,
      title: "Hidden Root Task Title",
      status: "in_progress",
      requesterKind: "member",
      requesterId: "alice",
      nowIso: "2026-12-20T09:00:00.000Z",
    });
    const visibleChildTask = memoryStore.createTask({
      taskId: "tsk_vis_child",
      parentTaskId: hiddenRootTask.taskId,
      ownerBotId: visibleChildBot.id,
      title: "Visible Child Task",
      status: "in_progress",
      requesterKind: "member",
      requesterId: "alice",
      nowIso: "2026-12-20T09:05:00.000Z",
    });
    memoryStore.addTaskLink({
      taskId: visibleChildTask.taskId,
      kind: "thread",
      targetId: "thr_hid_root",
      targetBotId: hiddenRootBot.id,
      relation: "observes",
    });

    const graphSvc = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [],
    });

    const hiddenOff = await graphSvc.getTopology({
      actorMemberId: "alice",
      includeHidden: false,
      nowMs: Date.parse("2026-12-20T10:00:00.000Z"),
    });
    expect(hiddenOff.bots.some((b) => b.botId === hiddenRootBot.id)).toBe(false);
    expect(hiddenOff.tasks?.some((t) => t.taskId === hiddenRootTask.taskId)).toBe(false);
    expect(hiddenOff.rootTaskChoices.some((c) => c.ownerBotId === hiddenRootBot.id)).toBe(false);
    expect(hiddenOff.rootTaskChoices.some((c) => c.ownerBotName === hiddenRootBot.name)).toBe(
      false,
    );
    expect(hiddenOff.rootTaskChoices.some((c) => c.title === hiddenRootTask.title)).toBe(false);
    expect(
      hiddenOff.rootTaskChoices.find((c) => c.rootTaskId === visibleChildTask.taskId)?.totalTasks,
    ).toBe(1);
    expect(hiddenOff.threads?.some((t) => t.threadId === "thr_hid_root")).toBe(false);
    expect(
      hiddenOff.edges.some(
        (e) =>
          e.fromNodeKey.includes("thr_hid_root") ||
          e.toNodeKey.includes("thr_hid_root") ||
          e.fromNodeKey.includes(hiddenRootTask.taskId) ||
          e.toNodeKey.includes(hiddenRootTask.taskId),
      ),
    ).toBe(false);

    // Confirm linkedThreads on hydrated child task does not leak hidden thread
    const hiddenOffTasks = taskService.hydrateTasksForGraph({
      rows: [memoryStore.getTask(visibleChildTask.taskId)!],
      liveMap: null,
      nowMs: Date.parse("2026-12-20T10:00:00.000Z"),
      canViewTask: (row) => !botStore.getBot(row.ownerBotId)?.hidden,
      canViewThreadBot: (botId) => !botStore.getBot(botId)?.hidden,
    });
    expect(
      (hiddenOffTasks[0]?.linkedThreads ?? []).some((t) => t.threadId === "thr_hid_root"),
    ).toBe(false);

    const hiddenOn = await graphSvc.getTopology({
      actorMemberId: "alice",
      includeHidden: true,
      nowMs: Date.parse("2026-12-20T10:00:00.000Z"),
    });
    expect(hiddenOn.bots.some((b) => b.botId === hiddenRootBot.id)).toBe(true);
    expect(hiddenOn.rootTaskChoices.some((c) => c.ownerBotId === hiddenRootBot.id)).toBe(true);
    expect(hiddenOn.rootTaskChoices.some((c) => c.title === hiddenRootTask.title)).toBe(true);
    expect(hiddenOn.threads?.some((t) => t.threadId === "thr_hid_root")).toBe(true);
  });

  it("emits zero dangling task:* edges in live and archived modes when parent/root/dep/event tasks are pruned", async () => {
    const botA = makeTeamBot("bot-edge-a", "Edge Bot A", "alice");
    const botB = makeTeamBot("bot-edge-b", "Edge Bot B", "alice");
    botStore.upsertBot(botA);
    botStore.upsertBot(botB);

    const doneRoot = memoryStore.createTask({
      taskId: "tsk_done_root",
      ownerBotId: botA.id,
      title: "Done Root Task",
      status: "done",
      requesterKind: "member",
      requesterId: "alice",
      nowIso: "2026-12-19T10:00:00.000Z",
    });
    const activeChild = memoryStore.createTask({
      taskId: "tsk_active_child",
      parentTaskId: doneRoot.taskId,
      ownerBotId: botB.id,
      title: "Active Child Task",
      status: "in_progress",
      requesterKind: "member",
      requesterId: "alice",
      nowIso: "2026-12-20T09:00:00.000Z",
    });
    const activeRoot = memoryStore.createTask({
      taskId: "tsk_active_root",
      ownerBotId: botA.id,
      title: "Active Root Task",
      status: "in_progress",
      requesterKind: "member",
      requesterId: "alice",
      nowIso: "2026-12-20T09:01:00.000Z",
    });
    const doneChild = memoryStore.createTask({
      taskId: "tsk_done_child",
      parentTaskId: activeRoot.taskId,
      ownerBotId: botB.id,
      title: "Done Child Task",
      status: "done",
      requesterKind: "member",
      requesterId: "alice",
      nowIso: "2026-12-20T09:02:00.000Z",
    });

    memoryStore.createDelegation({
      delegationId: "del_dangling_check",
      callerAgentId: "ag_edge_a",
      callerWorkspaceId: null,
      callerBotId: botA.id,
      callerTaskId: doneRoot.taskId,
      callerTitle: "Edge Bot A",
      botId: botB.id,
      botName: botB.name,
      botThreadId: "thr_edge_b",
      botAgentId: "ag_edge_b",
      actorMemberId: "alice",
      taskSummary: "Check dangling",
      intent: "task",
      mode: "auto",
      status: "running",
      resultSummary: null,
      callbackDelivered: false,
      createdAt: "2026-12-20T09:10:00.000Z",
      updatedAt: "2026-12-20T09:10:00.000Z",
      completedAt: null,
    });
    memoryStore.appendTaskEvent({
      taskId: activeRoot.taskId,
      eventKind: "reassigned",
      actorKind: "member",
      actorId: "alice",
      fromBotId: botA.id,
      toBotId: botB.id,
      summary: "Reassigned active root",
      createdAt: "2026-12-20T09:11:00.000Z",
    });

    const graphSvc = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [],
    });
    const assertNoDanglingTaskEdges = (
      topo: Awaited<ReturnType<BotGraphService["getTopology"]>>,
    ) => {
      const taskKeys = new Set((topo.tasks ?? []).map((t) => t.nodeKey));
      for (const edge of topo.edges) {
        if (edge.fromNodeKey.startsWith("task:")) {
          expect(taskKeys.has(edge.fromNodeKey)).toBe(true);
        }
        if (edge.toNodeKey.startsWith("task:")) {
          expect(taskKeys.has(edge.toNodeKey)).toBe(true);
        }
      }
    };

    const liveTopo = await graphSvc.getTopology({
      actorMemberId: "alice",
      mode: "live",
      nowMs: Date.parse("2026-12-20T10:00:00.000Z"),
    });
    expect(liveTopo.tasks?.some((t) => t.taskId === activeChild.taskId)).toBe(true);
    expect(liveTopo.tasks?.some((t) => t.taskId === doneRoot.taskId)).toBe(false);
    assertNoDanglingTaskEdges(liveTopo);

    const archTopo = await graphSvc.getTopology({
      actorMemberId: "alice",
      mode: "archived",
      nowMs: Date.parse("2026-12-20T10:00:00.000Z"),
    });
    expect(archTopo.tasks?.some((t) => t.taskId === doneChild.taskId)).toBe(true);
    expect(archTopo.tasks?.some((t) => t.taskId === activeRoot.taskId)).toBe(false);
    assertNoDanglingTaskEdges(archTopo);
  });

  it("does not leave empty workspace groups in live mode when an active task links to a completed dispatch", async () => {
    const bot = makeTeamBot("bot-live-ws", "Live WS Bot", "alice");
    botStore.upsertBot(bot);

    const activeTask = memoryStore.createTask({
      taskId: "tsk_live_ws",
      ownerBotId: bot.id,
      title: "Active Task With Completed Dispatch",
      status: "in_progress",
      requesterKind: "member",
      requesterId: "alice",
      nowIso: "2026-12-20T09:00:00.000Z",
    });
    const closedDispatch = memoryStore.createBotDispatch({
      dispatchId: "dsp_live_done_ws",
      sourceBotId: bot.id,
      targetAgentId: "ag_live_done_ws",
      action: "create",
      workspaceId: "ws_completed_only",
      promptPreview: "Done work",
      createdAt: "2026-12-20T08:00:00.000Z",
    });
    memoryStore.updateBotDispatchStatus(closedDispatch.dispatchId, {
      status: "completed",
      completedAt: "2026-12-20T08:10:00.000Z",
      updatedAt: "2026-12-20T08:10:00.000Z",
    });
    memoryStore.addTaskLink({
      taskId: activeTask.taskId,
      kind: "dispatch",
      targetId: closedDispatch.dispatchId,
      relation: "executes",
    });

    const graphSvc = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [{ id: "ws_completed_only", name: "old-ws", branch: "main" }],
    });

    const liveTopo = await graphSvc.getTopology({
      actorMemberId: "alice",
      mode: "live",
      nowMs: Date.parse("2026-12-20T10:00:00.000Z"),
    });
    expect(liveTopo.workspaceGroups.some((w) => w.workspaceId === "ws_completed_only")).toBe(false);
  });

  it("rejects symlink avatars, falls through zero-byte extensions, avoids poisoning cache on transient read errors, and dedupes/tie-breaks trigger run queries", () => {
    const bot = makeTeamBot("bot-avatar-harden", "Avatar Harden Bot", "alice");
    botStore.upsertBot(bot);
    const botDir = path.join(botStore.botsRootDir, bot.id);
    fs.mkdirSync(botDir, { recursive: true });

    const webpBuf = Buffer.from(
      "RIFF\x1a\x00\x00\x00WEBPVP8 \x0e\x00\x00\x00\x00\x00\x00\x00\x00\x00",
      "latin1",
    );
    const realOutside = path.join(tmpDir, "outside-secret.png");
    fs.writeFileSync(realOutside, webpBuf);

    // 1) Symlink avatar is rejected
    const pngLink = path.join(botDir, "avatar.png");
    fs.symlinkSync(realOutside, pngLink);
    expect(botStore.readAvatarDataUri(bot.id)).toBeNull();

    // 2) Zero-byte avatar.png falls through to valid avatar.webp
    fs.unlinkSync(pngLink);
    fs.writeFileSync(path.join(botDir, "avatar.png"), Buffer.alloc(0));
    const webpPath = path.join(botDir, "avatar.webp");
    fs.writeFileSync(webpPath, webpBuf);
    expect(botStore.readAvatarDataUri(bot.id)).toBe(
      `data:image/webp;base64,${webpBuf.toString("base64")}`,
    );

    // 3) Transient readFileSync error does not poison cache
    const freshBot = makeTeamBot("bot-avatar-transient", "Avatar Transient", "alice");
    botStore.upsertBot(freshBot);
    const png1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    botStore.saveAvatarDataUri(freshBot.id, `data:image/png;base64,${png1.toString("base64")}`);
    const origRead = fs.readFileSync.bind(fs);
    const readSpy = vi.spyOn(fs, "readFileSync").mockImplementationOnce(() => {
      throw new Error("EIO transient");
    });
    try {
      expect(botStore.readAvatarDataUri(freshBot.id)).toBeNull();
      readSpy.mockImplementation(origRead);
      expect(botStore.readAvatarDataUri(freshBot.id)).toBe(
        `data:image/png;base64,${png1.toString("base64")}`,
      );
    } finally {
      readSpy.mockRestore();
    }

    // 4) Trigger runs dedupe botIds and tie-break by rowid DESC on identical created_at
    const sameTs = "2026-12-20T09:30:00.000Z";
    memoryStore.recordTriggerRun({
      runId: "run_tie_first",
      botId: bot.id,
      source: "schedule",
      triggerId: "sch_tie",
      status: "completed",
      summary: "First",
      createdAt: sameTs,
    });
    memoryStore.recordTriggerRun({
      runId: "run_tie_second",
      botId: bot.id,
      source: "schedule",
      triggerId: "sch_tie",
      status: "completed",
      summary: "Second",
      createdAt: sameTs,
    });
    const tied = memoryStore.listRecentTriggerRunsForBots(
      [bot.id, ` ${bot.id} `, ""],
      "2026-12-20T00:00:00.000Z",
      10,
    );
    expect(tied.map((r) => r.runId)).toEqual(["run_tie_second", "run_tie_first"]);
    expect(
      memoryStore.hasMoreRecentTriggerRunsForBots([bot.id, bot.id], "2026-12-20T00:00:00.000Z", 1),
    ).toBe(true);
    expect(
      memoryStore.hasMoreRecentTriggerRunsForBots([bot.id, bot.id], "2026-12-20T00:00:00.000Z", 2),
    ).toBe(false);
  });

  it("omits empty workspace groups in live mode when a non-bot-owned workspace only has an archived liveMap agent", async () => {
    const bot = makeTeamBot("bot-live-arch-live", "Live Arch Bot", "alice");
    botStore.upsertBot(bot);
    memoryStore.upsertThread({
      threadId: "thr_live_arch_main",
      botId: bot.id,
      agentId: "ag_bot_live_arch_main",
      title: "Main",
      kind: "human",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-20T09:00:00.000Z",
      lastActivityAt: "2026-12-20T09:00:00.000Z",
    });

    const fakePaseo = {
      agents: {
        list: async () => ({
          entries: [
            {
              id: "ag_bot_live_arch_main",
              title: "Bot Main",
              status: "idle",
              workspaceId: null,
            },
            {
              id: "ag_live_archived_child",
              title: "Old Archived Child",
              status: "idle",
              archivedAt: "2026-12-20T08:00:00.000Z",
              workspaceId: "ws_human_archived_only",
              parentAgentId: "ag_bot_live_arch_main",
            },
          ],
        }),
      },
    };

    const graphSvc = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [
        { id: "ws_human_archived_only", name: "human-ws", branch: "main" },
      ],
    });

    const liveTopo = await graphSvc.getTopology({
      actorMemberId: "alice",
      mode: "live",
      paseo: fakePaseo,
      nowMs: Date.parse("2026-12-20T10:00:00.000Z"),
    });
    expect(liveTopo.workspaceGroups.some((w) => w.workspaceId === "ws_human_archived_only")).toBe(
      false,
    );

    const fullTopo = await graphSvc.getTopology({
      actorMemberId: "alice",
      mode: "full",
      paseo: fakePaseo,
      nowMs: Date.parse("2026-12-20T10:00:00.000Z"),
    });
    expect(fullTopo.workspaceGroups.some((w) => w.workspaceId === "ws_human_archived_only")).toBe(
      true,
    );
  });

  it("includes disabled zero-run schedules and eventSubscriptions in mode=triggers while keeping them out of mode=live", async () => {
    const bot = makeTeamBot("bot-trig-disabled", "Trigger Config Bot", "alice");
    bot.schedules = [
      {
        id: "sch_disabled",
        name: "Paused Nightly Sync",
        kind: "cron",
        cronExpr: "0 3 * * *",
        intervalMinutes: 60,
        prompt: "nightly sync",
        enabled: false,
      },
    ];
    bot.eventSubscriptions = [
      {
        id: "sub_disabled",
        eventKind: "turn.pr_created",
        promptTemplate: "triage pr",
        enabled: false,
      },
    ];
    botStore.upsertBot(bot);

    const graphSvc = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [],
    });

    const trigTopo = await graphSvc.getTopology({
      actorMemberId: "alice",
      mode: "triggers",
      nowMs: Date.parse("2026-12-20T10:00:00.000Z"),
    });
    const disabledSch = trigTopo.triggers.find((t) => t.triggerId === "sch_disabled");
    const disabledSub = trigTopo.triggers.find((t) => t.triggerId === "sub_disabled");
    expect(disabledSch).toBeDefined();
    expect(disabledSch?.enabled).toBe(false);
    expect(disabledSch?.status).toBe("paused");
    expect(disabledSch?.runs).toBe(0);
    expect(disabledSub).toBeDefined();
    expect(disabledSub?.enabled).toBe(false);
    expect(disabledSub?.status).toBe("paused");
    expect(disabledSub?.runs).toBe(0);

    const liveTopo = await graphSvc.getTopology({
      actorMemberId: "alice",
      mode: "live",
      nowMs: Date.parse("2026-12-20T10:00:00.000Z"),
    });
    expect(liveTopo.triggers.some((t) => t.triggerId === "sch_disabled")).toBe(false);
    expect(liveTopo.triggers.some((t) => t.triggerId === "sub_disabled")).toBe(false);
  });

  it("batches child task, reopen count, root tree, and dispatch lookups with identical visibility semantics", async () => {
    const teamBot = makeTeamBot("bot-batch-team", "Batch Team Bot", "alice");
    const privBot = makeBotDefinition({
      id: "bot-batch-priv-bob",
      name: "Bob Private Bot",
      shortName: "BobPriv",
      scope: "personal",
      ownerMemberId: "bob",
      primaryAgentId: "ag_bot-batch-priv-bob",
      guardrails: { ...DEFAULT_BOT_GUARDRAILS, writePolicy: "safe-auto" },
    });
    botStore.upsertBot(teamBot);
    botStore.upsertBot(privBot);

    const root = memoryStore.createTask({
      taskId: "tsk_batch_root",
      ownerBotId: teamBot.id,
      title: "Batch Root",
      status: "in_progress",
      requesterKind: "member",
      requesterId: "alice",
      nowIso: "2026-12-20T08:00:00.000Z",
    });
    const privChild = memoryStore.createTask({
      taskId: "tsk_batch_priv_child",
      ownerBotId: privBot.id,
      parentTaskId: root.taskId,
      title: "Bob Secret Child",
      status: "in_progress",
      requesterKind: "member",
      requesterId: "bob",
      nowIso: "2026-12-20T08:05:00.000Z",
    });
    const missingRefDispatch = memoryStore.createBotDispatch({
      dispatchId: "dsp_batch_exec",
      sourceBotId: teamBot.id,
      targetAgentId: "ag_batch_exec",
      action: "create",
      workspaceId: "ws_batch",
      promptPreview: "batch exec",
      createdAt: "2026-12-20T08:10:00.000Z",
    });
    memoryStore.addTaskLink({
      taskId: root.taskId,
      kind: "dispatch",
      targetId: missingRefDispatch.dispatchId,
      relation: "executes",
    });
    // Record reopen transitions: done -> in_progress (counts), cancelled -> pending (counts), in_progress -> blocked (does not count)
    memoryStore.appendTaskEvent({
      taskId: root.taskId,
      eventKind: "status_changed",
      actorKind: "member",
      actorId: "alice",
      fromStatus: "done",
      toStatus: "in_progress",
      summary: "reopen 1",
      createdAt: "2026-12-20T08:15:00.000Z",
    });
    memoryStore.appendTaskEvent({
      taskId: root.taskId,
      eventKind: "status_changed",
      actorKind: "member",
      actorId: "alice",
      fromStatus: "cancelled",
      toStatus: "pending",
      summary: "reopen 2",
      createdAt: "2026-12-20T08:16:00.000Z",
    });
    memoryStore.appendTaskEvent({
      taskId: root.taskId,
      eventKind: "status_changed",
      actorKind: "member",
      actorId: "alice",
      fromStatus: "in_progress",
      toStatus: "blocked",
      summary: "not a reopen",
      createdAt: "2026-12-20T08:17:00.000Z",
    });
    // Trigger run referencing a deleted/missing taskId is retained while a run referencing Bob's private task is filtered out for Alice
    memoryStore.recordTriggerRun({
      runId: "run_batch_missing_task",
      botId: teamBot.id,
      source: "schedule",
      triggerId: "sch_missing_ref",
      status: "completed",
      summary: "missing ref",
      taskId: "tsk_does_not_exist",
      createdAt: "2026-12-20T09:00:00.000Z",
    });
    memoryStore.recordTriggerRun({
      runId: "run_batch_priv_task",
      botId: teamBot.id,
      source: "schedule",
      triggerId: "sch_priv_ref",
      status: "completed",
      summary: "priv ref",
      taskId: privChild.taskId,
      createdAt: "2026-12-20T09:01:00.000Z",
    });

    // Verify batch memory helpers directly
    const childMap = memoryStore.listChildTasksForParents([root.taskId, "tsk_missing"]);
    expect(childMap.get(root.taskId)?.map((t) => t.taskId)).toEqual([privChild.taskId]);
    expect(childMap.has("tsk_missing")).toBe(false);
    const reopenMap = memoryStore.countReopensForTasks([root.taskId, privChild.taskId], 200);
    expect(reopenMap.get(root.taskId)).toBe(2);
    expect(reopenMap.has(privChild.taskId)).toBe(false);
    const rootTreeMap = memoryStore.listTasksByRootTaskIds([root.taskId, "tsk_missing"], 500);
    expect(rootTreeMap.get(root.taskId)?.map((t) => t.taskId)).toEqual([
      root.taskId,
      privChild.taskId,
    ]);

    const getTaskSpy = vi.spyOn(memoryStore, "getTask");
    const getDispatchSpy = vi.spyOn(memoryStore, "getBotDispatch");
    const listChildSpy = vi.spyOn(memoryStore, "listChildTasks");
    const listEventsSpy = vi.spyOn(memoryStore, "listTaskEvents");

    const graphSvc = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [{ id: "ws_batch", name: "batch-repo", branch: "main" }],
    });

    const aliceTopo = await graphSvc.getTopology({
      actorMemberId: "alice",
      mode: "full",
      nowMs: Date.parse("2026-12-20T10:00:00.000Z"),
    });
    expect(getTaskSpy).not.toHaveBeenCalled();
    expect(getDispatchSpy).not.toHaveBeenCalled();
    expect(listChildSpy).not.toHaveBeenCalled();
    expect(listEventsSpy).not.toHaveBeenCalled();

    // Missing task ref trigger is preserved; private task ref trigger and private child task are hidden from Alice
    expect(aliceTopo.triggers.some((t) => t.triggerId === "sch_missing_ref")).toBe(true);
    expect(aliceTopo.triggers.some((t) => t.triggerId === "sch_priv_ref")).toBe(false);
    expect(aliceTopo.tasks?.some((t) => t.taskId === privChild.taskId)).toBe(false);
    const aliceRoot = aliceTopo.tasks?.find((t) => t.taskId === root.taskId);
    expect(aliceRoot).toBeDefined();
    expect(aliceRoot?.reopenCount).toBe(2);
    // Bob sees his private child task and the private-task trigger run
    const bobTopo = await graphSvc.getTopology({
      actorMemberId: "bob",
      mode: "full",
      nowMs: Date.parse("2026-12-20T10:00:00.000Z"),
    });
    expect(bobTopo.tasks?.some((t) => t.taskId === privChild.taskId)).toBe(true);
    expect(bobTopo.triggers.some((t) => t.triggerId === "sch_priv_ref")).toBe(true);

    getTaskSpy.mockRestore();
    getDispatchSpy.mockRestore();
    listChildSpy.mockRestore();
    listEventsSpy.mockRestore();
  });

  it("coalesces identical concurrent getTopology calls, isolates different viewers/modes/includeHidden/teams/hosts, and clears inflight after rejection", async () => {
    const teamBot = makeTeamBot("bot-dedup-team", "Dedup Team Bot", "alice");
    const alicePriv = makeBotDefinition({
      id: "bot-dedup-alice-priv",
      name: "Alice Secret",
      shortName: "AliceSec",
      scope: "personal",
      ownerMemberId: "alice",
      primaryAgentId: "ag_bot-dedup-alice-priv",
      guardrails: { ...DEFAULT_BOT_GUARDRAILS, writePolicy: "safe-auto" },
    });
    const hiddenTeam = {
      ...makeTeamBot("bot-dedup-hidden", "Hidden Team Bot", "alice"),
      hidden: true,
    };
    botStore.upsertBot(teamBot);
    botStore.upsertBot(alicePriv);
    botStore.upsertBot(hiddenTeam);

    let listWorkspacesCalls = 0;
    let releaseGate!: () => void;
    let gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let shouldFail = false;
    let currentHostId = "host-a";
    let currentRoster = members.map((m) => ({ ...m, teams: [...(m.teams ?? [])] }));

    const graphSvc = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => currentHostId,
      getRosterMembers: () => currentRoster,
      topologyCacheTtlMs: 0,
      listWorkspaces: async () => {
        listWorkspacesCalls += 1;
        await gate;
        if (shouldFail) {
          throw new Error("boom");
        }
        return [];
      },
    });
    const listTasksCountSpy = vi.spyOn(memoryStore, "listRecentTasksForBots");

    // 1) Identical concurrent calls coalesce into 1 execution
    const p1 = graphSvc.getTopology({ actorMemberId: "alice", mode: "live", includeHidden: false });
    const p2 = graphSvc.getTopology({ actorMemberId: "alice", mode: "live", includeHidden: false });
    const p3 = graphSvc.getTopology({ actorMemberId: "alice", mode: "live", includeHidden: false });
    releaseGate();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r2).toBe(r1);
    expect(r3).toBe(r1);
    expect(listWorkspacesCalls).toBe(1);
    expect(listTasksCountSpy).toHaveBeenCalledTimes(1);

    // 2) Different viewer, includeHidden, and mode NEVER share inflight results
    listWorkspacesCalls = 0;
    listTasksCountSpy.mockClear();
    gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const pAliceLive = graphSvc.getTopology({
      actorMemberId: "alice",
      mode: "live",
      includeHidden: false,
    });
    const pBobLive = graphSvc.getTopology({
      actorMemberId: "bob",
      mode: "live",
      includeHidden: false,
    });
    const pAliceHidden = graphSvc.getTopology({
      actorMemberId: "alice",
      mode: "live",
      includeHidden: true,
    });
    const pAliceFull = graphSvc.getTopology({
      actorMemberId: "alice",
      mode: "full",
      includeHidden: false,
    });
    releaseGate();
    const [resAliceLive, resBobLive, resAliceHidden, resAliceFull] = await Promise.all([
      pAliceLive,
      pBobLive,
      pAliceHidden,
      pAliceFull,
    ]);
    expect(listWorkspacesCalls).toBe(4);
    expect(resAliceLive.bots.some((b) => b.botId === alicePriv.id)).toBe(true);
    expect(resBobLive.bots.some((b) => b.botId === alicePriv.id)).toBe(false);
    expect(resAliceLive.bots.some((b) => b.botId === hiddenTeam.id)).toBe(false);
    expect(resAliceHidden.bots.some((b) => b.botId === hiddenTeam.id)).toBe(true);
    expect(resAliceFull.mode).toBe("full");

    // 3) Roster team change and hostId change produce distinct flight keys
    listWorkspacesCalls = 0;
    gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const pTeamBefore = graphSvc.getTopology({ actorMemberId: "bob", mode: "live" });
    currentRoster = currentRoster.map((m) =>
      m.id === "bob" ? { ...m, teams: ["platform", "ops"] } : m,
    );
    const pTeamAfter = graphSvc.getTopology({ actorMemberId: "bob", mode: "live" });
    currentHostId = "host-b";
    const pOtherHost = graphSvc.getTopology({ actorMemberId: "bob", mode: "live" });
    releaseGate();
    const [, , resOtherHost] = await Promise.all([pTeamBefore, pTeamAfter, pOtherHost]);
    expect(listWorkspacesCalls).toBe(3);
    expect(resOtherHost.hostId).toBe("host-b");

    // 4) Rejection clears inflight entry and does not poison subsequent requests
    const listTasksSpy = vi
      .spyOn(memoryStore, "listRecentTasksForBots")
      .mockImplementationOnce(() => {
        throw new Error("sqlite transient failure");
      });
    gate = Promise.resolve();
    shouldFail = false;
    await expect(
      graphSvc.getTopology({ actorMemberId: "alice", mode: "live", includeHidden: false }),
    ).rejects.toThrow("sqlite transient failure");
    listTasksSpy.mockRestore();
    const recovered = await graphSvc.getTopology({
      actorMemberId: "alice",
      mode: "live",
      includeHidden: false,
    });
    expect(recovered.bots.some((b) => b.botId === teamBot.id)).toBe(true);

    listTasksCountSpy.mockRestore();
  });

  it("chunks >400 IDs in getTasksByIds/listTaskLinksForTasks, handles countReopensForTasks tie-break and non-finite limits, and isolates botStore/actor/param changes during inflight dedup", async () => {
    const teamBot = makeTeamBot("bot-chunk-team", "Chunk Team Bot", "alice");
    const extraBot = makeTeamBot("bot-chunk-extra", "Chunk Extra Bot", "alice");
    botStore.upsertBot(teamBot);
    botStore.upsertBot(extraBot);

    // 1) >400 chunking for getTasksByIds & listTaskLinksForTasks
    const manyTaskIds: string[] = [];
    for (let i = 0; i < 450; i += 1) {
      const tid = `tsk_chunk_${String(i).padStart(3, "0")}`;
      manyTaskIds.push(tid);
      memoryStore.createTask({
        taskId: tid,
        ownerBotId: teamBot.id,
        title: `Chunk task ${i}`,
        status: "in_progress",
        requesterKind: "member",
        requesterId: "alice",
        nowIso: "2026-12-20T08:00:00.000Z",
      });
      memoryStore.addTaskLink({
        taskId: tid,
        kind: "workspace",
        targetId: `ws_chunk_${i}`,
        relation: "observes",
        nowIso: "2026-12-20T08:00:00.000Z",
      });
    }
    const fetchedManyTasks = memoryStore.getTasksByIds(manyTaskIds);
    expect(fetchedManyTasks).toHaveLength(450);
    const fetchedManyLinks = memoryStore.listTaskLinksForTasks(manyTaskIds);
    expect(fetchedManyLinks.size).toBe(450);
    expect(fetchedManyLinks.get("tsk_chunk_449")?.[0]?.targetId).toBe("ws_chunk_449");

    // 2) countReopensForTasks same-ms rowid tie-break and NaN/Infinity fallback
    const tieTaskId = "tsk_chunk_000";
    const sameTs = "2026-12-20T09:00:00.000Z";
    memoryStore.appendTaskEvent({
      taskId: tieTaskId,
      eventKind: "status_changed",
      actorKind: "member",
      actorId: "alice",
      fromStatus: "in_progress",
      toStatus: "blocked",
      summary: "older same-ms non-reopen",
      createdAt: sameTs,
    });
    memoryStore.appendTaskEvent({
      taskId: tieTaskId,
      eventKind: "status_changed",
      actorKind: "member",
      actorId: "alice",
      fromStatus: "done",
      toStatus: "in_progress",
      summary: "newer same-ms reopen",
      createdAt: sameTs,
    });
    expect(memoryStore.countReopensForTasks([tieTaskId], 1).get(tieTaskId)).toBe(1);
    expect(memoryStore.countReopensForTasks([tieTaskId], Number.NaN).get(tieTaskId)).toBe(1);
    expect(
      memoryStore.countReopensForTasks([tieTaskId], Number.POSITIVE_INFINITY).get(tieTaskId),
    ).toBe(1);

    // 3) botStore mutation during inflight window (hidden: true / scope change) must NOT reuse stale flight
    let listWorkspacesCalls = 0;
    let releaseGate!: () => void;
    let gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const graphSvc = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "host-iso",
      getRosterMembers: () => members,
      listWorkspaces: async () => {
        listWorkspacesCalls += 1;
        await gate;
        return [];
      },
    });

    const pBeforeHide = graphSvc.getTopology({
      actorMemberId: "bob",
      mode: "live",
      includeHidden: false,
    });
    botStore.upsertBot({ ...extraBot, hidden: true });
    const pAfterHide = graphSvc.getTopology({
      actorMemberId: "bob",
      mode: "live",
      includeHidden: false,
    });
    botStore.upsertBot({
      ...extraBot,
      hidden: false,
      scope: "personal",
      ownerMemberId: "alice",
    });
    const pAfterPrivate = graphSvc.getTopology({
      actorMemberId: "bob",
      mode: "live",
      includeHidden: false,
    });
    botStore.upsertBot({
      ...extraBot,
      hidden: false,
      scope: "team",
      teamSlug: "alpha-only",
      ownerMemberId: "alice",
      maintainerMemberIds: [],
    });
    const pAfterTeamRestricted = graphSvc.getTopology({
      actorMemberId: "bob",
      mode: "live",
      includeHidden: false,
    });
    botStore.upsertBot({
      ...extraBot,
      hidden: false,
      scope: "team",
      teamSlug: "alpha-only",
      ownerMemberId: "alice",
      maintainerMemberIds: ["bob"],
    });
    const pAfterGrantMaintainer = graphSvc.getTopology({
      actorMemberId: "bob",
      mode: "live",
      includeHidden: false,
    });
    releaseGate();
    const [rBeforeHide, rAfterHide, rAfterPrivate, rAfterTeamRestricted, rAfterGrantMaintainer] =
      await Promise.all([
        pBeforeHide,
        pAfterHide,
        pAfterPrivate,
        pAfterTeamRestricted,
        pAfterGrantMaintainer,
      ]);
    expect(listWorkspacesCalls).toBe(5);
    expect(rBeforeHide.bots.some((b) => b.botId === extraBot.id)).toBe(true);
    expect(rAfterHide.bots.some((b) => b.botId === extraBot.id)).toBe(false);
    expect(rAfterPrivate.bots.some((b) => b.botId === extraBot.id)).toBe(false);
    expect(rAfterTeamRestricted.bots.some((b) => b.botId === extraBot.id)).toBe(false);
    expect(rAfterGrantMaintainer.bots.some((b) => b.botId === extraBot.id)).toBe(true);

    // 4) actorMemberId whitespace normalization coalesces cleanly
    listWorkspacesCalls = 0;
    gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const pTrim1 = graphSvc.getTopology({ actorMemberId: " alice ", mode: "live" });
    const pTrim2 = graphSvc.getTopology({ actorMemberId: "alice", mode: "live" });
    releaseGate();
    const [rTrim1, rTrim2] = await Promise.all([pTrim1, pTrim2]);
    expect(listWorkspacesCalls).toBe(1);
    expect(rTrim2).toBe(rTrim1);
    expect(rTrim1.bots.some((b) => b.botId === extraBot.id)).toBe(true);

    // 5) focusRootTaskIds, includeHistory30d, explicit nowMs, and distinct paseo instances do not share flights
    listWorkspacesCalls = 0;
    gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const paseoA = { workspaces: { list: async () => ({ entries: [] }) } };
    const paseoB = { workspaces: { list: async () => ({ entries: [] }) } };
    const pBase = graphSvc.getTopology({
      actorMemberId: "alice",
      mode: "full",
      includeHistory30d: false,
      focusRootTaskIds: ["tsk_chunk_000"],
      nowMs: 1_000,
      paseo: paseoA,
    });
    const pDiffFocus = graphSvc.getTopology({
      actorMemberId: "alice",
      mode: "full",
      includeHistory30d: false,
      focusRootTaskIds: ["tsk_chunk_001"],
      nowMs: 1_000,
      paseo: paseoA,
    });
    const pDiffHistory = graphSvc.getTopology({
      actorMemberId: "alice",
      mode: "full",
      includeHistory30d: true,
      focusRootTaskIds: ["tsk_chunk_000"],
      nowMs: 1_000,
      paseo: paseoA,
    });
    const pDiffNow = graphSvc.getTopology({
      actorMemberId: "alice",
      mode: "full",
      includeHistory30d: false,
      focusRootTaskIds: ["tsk_chunk_000"],
      nowMs: 2_000,
      paseo: paseoA,
    });
    const pDiffPaseo = graphSvc.getTopology({
      actorMemberId: "alice",
      mode: "full",
      includeHistory30d: false,
      focusRootTaskIds: ["tsk_chunk_000"],
      nowMs: 1_000,
      paseo: paseoB,
    });
    releaseGate();
    await Promise.all([pBase, pDiffFocus, pDiffHistory, pDiffNow, pDiffPaseo]);
    expect(listWorkspacesCalls).toBe(5);
  });

  describe("digital office roomPresence privacy & compatibility", () => {
    it("emits exact 5-key frosted summary when enabled and leaks zero private fields", async () => {
      const sharedBot = makeTeamBot("bot-shared-room", "Shared Room Bot", "alice");
      const alicePriv = makeBotDefinition({
        id: "bot-alice-secret-id",
        name: "UltraSecretBotName",
        officeRoom: "secret-project-vault",
        roleLabel: "ConfidentialRole",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: null,
        primaryAgentId: "ag_alice_secret",
      });
      const mysteryEmailOwner = makeBotDefinition({
        id: "bot-mystery-email",
        name: "HiddenEmailOwnerBot",
        scope: "personal",
        ownerMemberId: "private-user@corp.example",
        teamSlug: null,
        primaryAgentId: "ag_mystery_email",
      });
      const hiddenAlicePriv = makeBotDefinition({
        id: "bot-alice-hidden",
        name: "HiddenBotShouldIgnore",
        scope: "personal",
        hidden: true,
        ownerMemberId: "alice",
        teamSlug: null,
        primaryAgentId: "ag_alice_hidden",
      });
      botStore.upsertBot(sharedBot);
      botStore.upsertBot(alicePriv);
      botStore.upsertBot(mysteryEmailOwner);
      botStore.upsertBot(hiddenAlicePriv);

      memoryStore.upsertThread({
        threadId: "thr_secret_chat_999",
        botId: alicePriv.id,
        agentId: "ag_alice_secret",
        title: "Secret Conversation Message Body",
        isPrimary: true,
        createdByMemberId: "alice",
        lastTurnAsksUser: true,
        lastTurnStopKind: "asks_user",
        createdAt: "2026-12-28T10:00:00.000Z",
        lastActivityAt: "2026-12-28T10:00:00.000Z",
      });
      memoryStore.createTask({
        taskId: "tsk_secret_blocked_1",
        title: "Confidential Acquisition Plan",
        ownerBotId: alicePriv.id,
        requesterKind: "member",
        requesterId: "alice",
        status: "blocked",
        nowIso: "2026-12-28T10:05:00.000Z",
      });

      const fakePaseo = {
        agents: {
          list: async () => ({
            entries: [
              {
                id: "ag_alice_secret",
                title: "Secret Agent",
                status: "idle",
                workspaceId: "ws-secret-repo-77",
              },
            ],
          }),
        },
        workspaces: {
          list: async () => ({
            entries: [
              {
                id: "ws-secret-repo-77",
                name: "top-secret-repo",
                metadata: {
                  owner: { id: "bot:bot-alice-secret-id", kind: "bot", name: "UltraSecretBotName" },
                },
              },
            ],
          }),
        },
      };

      const graphSvc = new BotGraphService({
        botStore,
        memoryStore,
        taskService,
        getHostId: () => "mac-studio-01",
        getRosterMembers: () => members,
      });

      const bobTopo = await graphSvc.getTopology({
        actorMemberId: "bob",
        viewerHostId: "mac-studio-01",
        mode: "live",
        paseo: fakePaseo,
        nowMs: Date.parse("2026-12-28T12:00:00.000Z"),
      });

      expect(bobTopo.roomPresence).toHaveLength(2);
      const aliceRoom = bobTopo.roomPresence!.find((r) => r.roomKey === "member:alice")!;
      expect(aliceRoom).toBeDefined();
      expect(Object.keys(aliceRoom).sort()).toEqual([
        "activeCount",
        "blockedCount",
        "hasPendingReply",
        "memberDisplayName",
        "roomKey",
      ]);
      expect(aliceRoom.memberDisplayName).toBe("Alice Chen");
      expect(aliceRoom.activeCount).toBe(1);
      expect(aliceRoom.blockedCount).toBe(1);
      expect(aliceRoom.hasPendingReply).toBe(true);

      const redactedRoom = bobTopo.roomPresence!.find((r) =>
        r.roomKey.startsWith("member:redacted-"),
      )!;
      expect(redactedRoom).toBeDefined();
      expect(Object.keys(redactedRoom).sort()).toEqual([
        "activeCount",
        "blockedCount",
        "hasPendingReply",
        "memberDisplayName",
        "roomKey",
      ]);
      expect(redactedRoom.memberDisplayName).toBe("Member");

      const serialized = JSON.stringify(bobTopo.roomPresence);
      for (const forbidden of [
        "bot-alice-secret-id",
        "UltraSecretBotName",
        "secret-project-vault",
        "ConfidentialRole",
        "Confidential Acquisition Plan",
        "top-secret-repo",
        "ws-secret-repo-77",
        "Secret Conversation Message Body",
        "thr_secret_chat_999",
        "alice@acme.example",
        "private-user@corp.example",
        "HiddenBotShouldIgnore",
        "bot-alice-hidden",
        "bot-mystery-email",
        "HiddenEmailOwnerBot",
      ]) {
        expect(serialized).not.toContain(forbidden);
      }
    });

    it("returns empty roomPresence when office.sharePresenceSummary is false and never shares inflight cache", async () => {
      const alicePriv = makeBotDefinition({
        id: "bot-alice-priv-toggle",
        name: "Alice Private Toggle",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: null,
      });
      const sharedBot = makeTeamBot("bot-shared-toggle", "Shared Toggle", "alice");
      botStore.upsertBot(alicePriv);
      botStore.upsertBot(sharedBot);

      let shareEnabled = false;
      const graphSvc = new BotGraphService({
        botStore,
        memoryStore,
        taskService,
        getHostId: () => "mac-studio-01",
        getSharePresenceSummary: () => shareEnabled,
        getRosterMembers: () => members,
        listWorkspaces: async () => [],
      });

      const disabledTopo = await graphSvc.getTopology({
        actorMemberId: "bob",
        viewerHostId: "mac-studio-01",
        mode: "live",
      });
      expect(disabledTopo.roomPresence).toEqual([]);

      // Concurrent toggle check: inflight key isolates true vs false
      let releaseGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      let wsCalls = 0;
      const racingSvc = new BotGraphService({
        botStore,
        memoryStore,
        taskService,
        getHostId: () => "mac-studio-01",
        getSharePresenceSummary: () => shareEnabled,
        getRosterMembers: () => members,
        listWorkspaces: async () => {
          wsCalls += 1;
          await gate;
          return [];
        },
      });
      shareEnabled = false;
      const pOff = racingSvc.getTopology({
        actorMemberId: "bob",
        viewerHostId: "mac-studio-01",
        mode: "live",
      });
      shareEnabled = true;
      const pOn = racingSvc.getTopology({
        actorMemberId: "bob",
        viewerHostId: "mac-studio-01",
        mode: "live",
      });
      releaseGate();
      const [resOff, resOn] = await Promise.all([pOff, pOn]);
      expect(wsCalls).toBe(2);
      expect(resOff.roomPresence).toEqual([]);
      expect(resOn.roomPresence).toHaveLength(1);
    });

    it("returns empty roomPresence across hosts/environments and isolates inflight cache by viewerHostId", async () => {
      const alicePriv = makeBotDefinition({
        id: "bot-alice-xhost",
        name: "Alice CrossHost",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: null,
      });
      const sharedBot = makeTeamBot("bot-shared-xhost", "Shared CrossHost", "alice");
      botStore.upsertBot(alicePriv);
      botStore.upsertBot(sharedBot);

      let releaseGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      let wsCalls = 0;
      const graphSvc = new BotGraphService({
        botStore,
        memoryStore,
        taskService,
        getHostId: () => "mac-studio-01",
        getRosterMembers: () => members,
        listWorkspaces: async () => {
          wsCalls += 1;
          await gate;
          return [];
        },
      });

      const pSame = graphSvc.getTopology({
        actorMemberId: "bob",
        viewerHostId: "mac-studio-01",
        mode: "live",
      });
      const pOther = graphSvc.getTopology({
        actorMemberId: "bob",
        viewerHostId: "remote-env-99",
        mode: "live",
      });
      const pOmitted = graphSvc.getTopology({
        actorMemberId: "bob",
        mode: "live",
      });
      releaseGate();
      const [sameHost, otherHost, omittedHost] = await Promise.all([pSame, pOther, pOmitted]);
      expect(wsCalls).toBe(3);
      expect(sameHost.roomPresence).toHaveLength(1);
      expect(otherHost.roomPresence).toEqual([]);
      expect(omittedHost.roomPresence).toEqual([]);
    });

    it("never duplicates a viewer's own visible rooms in roomPresence and still summarizes others when viewer owns zero bots", async () => {
      const alicePriv = makeBotDefinition({
        id: "bot-alice-self-room",
        name: "Alice Self Room",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: null,
      });
      botStore.upsertBot(alicePriv);

      const graphSvc = new BotGraphService({
        botStore,
        memoryStore,
        taskService,
        getHostId: () => "mac-studio-01",
        getRosterMembers: () => members,
        listWorkspaces: async () => [],
      });

      const aliceTopo = await graphSvc.getTopology({ actorMemberId: "alice", mode: "live" });
      expect(aliceTopo.bots.map((b) => b.botId)).toEqual(["bot-alice-self-room"]);
      expect(aliceTopo.roomPresence).toEqual([]);

      // Bob sees zero bots on this host, yet still gets Alice's non-sensitive 5-key roomPresence
      const bobZeroBotTopo = await graphSvc.getTopology({
        actorMemberId: "bob",
        viewerHostId: "mac-studio-01",
        mode: "live",
      });
      expect(bobZeroBotTopo.bots).toEqual([]);
      expect(bobZeroBotTopo.roomPresence).toEqual([
        {
          roomKey: "member:alice",
          memberDisplayName: "Alice Chen",
          activeCount: 0,
          blockedCount: 0,
          hasPendingReply: false,
        },
      ]);
    });

    it("handles legacy bot definitions without officeRoom or roleLabel while surfacing configured ones on visible bots", async () => {
      const legacyBot = makeBotDefinition({
        id: "bot-legacy-plain",
        name: "Legacy Plain",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "release",
      });
      const configuredBot = makeBotDefinition({
        id: "bot-office-cfg",
        name: "Office Configured",
        officeRoom: "room-north",
        roleLabel: "Coordinator",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "release",
      });
      botStore.upsertBot(legacyBot);
      botStore.upsertBot(configuredBot);

      const graphSvc = new BotGraphService({
        botStore,
        memoryStore,
        taskService,
        getHostId: () => "mac-studio-01",
        getRosterMembers: () => members,
        listWorkspaces: async () => [],
      });

      const topo = await graphSvc.getTopology({ actorMemberId: "alice", mode: "live" });
      const legacyNode = topo.bots.find((b) => b.botId === "bot-legacy-plain")!;
      const cfgNode = topo.bots.find((b) => b.botId === "bot-office-cfg")!;
      expect(legacyNode.officeRoom).toBeUndefined();
      expect(legacyNode.roleLabel).toBeUndefined();
      expect(cfgNode.officeRoom).toBe("room-north");
      expect(cfgNode.roleLabel).toBe("Coordinator");
    });

    it("ignores legacy teamSlug on personal bots and deduplicates email-shaped ownerMemberId via toSafePrivateRoomKey", async () => {
      // Shared team bot visible to Bob gives visibleRoomKeySet = { "team:release" }
      const sharedTeamBot = makeTeamBot("bot-team-release", "Team Release", "alice");
      // Alice's personal bot with a legacy teamSlug="release" must still map to member:alice (not falsely deduped by team:release)
      const aliceLegacyPersonal = makeBotDefinition({
        id: "bot-alice-legacy-team-slug",
        name: "Alice Legacy Personal",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: "release",
      });
      // Email-shaped owner has one visible personal bot (so viewer already occupies their redacted roomKey) and one private personal bot
      const emailOwnerVisible = makeBotDefinition({
        id: "bot-email-visible",
        name: "Email Owner Visible",
        scope: "personal",
        ownerMemberId: "dual-user@corp.example",
        teamSlug: null,
        maintainerMemberIds: ["bob"],
      });
      const emailOwnerPrivate = makeBotDefinition({
        id: "bot-email-private",
        name: "Email Owner Private",
        scope: "personal",
        ownerMemberId: "dual-user@corp.example",
        teamSlug: null,
      });

      botStore.upsertBot(sharedTeamBot);
      botStore.upsertBot(aliceLegacyPersonal);
      botStore.upsertBot(emailOwnerVisible);
      botStore.upsertBot(emailOwnerPrivate);

      const graphSvc = new BotGraphService({
        botStore,
        memoryStore,
        taskService,
        getHostId: () => "mac-studio-01",
        getRosterMembers: () => [
          ...members,
          {
            id: "dual-user@corp.example",
            name: "Dual User",
            email: "dual-user@corp.example",
            teams: ["release"],
            enabled: true,
          },
        ],
        listWorkspaces: async () => [],
      });

      // Simulate a future ACL or shared-personal rule where Bob can view one personal bot of dual-user@corp.example
      // while the second personal bot remains invisible: both share the same redacted roomKey so it must deduplicate.
      const origCanView = taskService.canMemberViewBotRecord.bind(taskService);
      const canViewSpy = vi
        .spyOn(taskService, "canMemberViewBotRecord")
        .mockImplementation((bot, actor, requesterId) => {
          if (bot?.id === "bot-email-visible" && actor === "bob") return true;
          return origCanView(bot, actor, requesterId);
        });

      const bobTopo = await graphSvc
        .getTopology({
          actorMemberId: "bob",
          viewerHostId: "mac-studio-01",
          mode: "live",
        })
        .finally(() => {
          canViewSpy.mockRestore();
        });

      expect(bobTopo.bots.map((b) => b.botId)).toContain("bot-email-visible");
      expect(bobTopo.roomPresence?.map((r) => r.roomKey)).toEqual(["member:alice"]);
      expect(JSON.stringify(bobTopo.roomPresence)).not.toContain("dual-user@corp.example");
      expect(JSON.stringify(bobTopo.roomPresence)).not.toContain("redacted-");
    });

    it("measures non-negative real sqlMs when viewer has zero visible bots and private candidates exist", async () => {
      const alicePriv = makeBotDefinition({
        id: "bot-alice-sql-timing",
        name: "Alice Timing",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: null,
      });
      botStore.upsertBot(alicePriv);
      const timings: BotGraphTopologyTiming[] = [];
      const graphSvc = new BotGraphService({
        botStore,
        memoryStore,
        taskService,
        getHostId: () => "mac-studio-01",
        getRosterMembers: () => members,
        listWorkspaces: async () => [],
        onTiming: (t) => timings.push(t),
      });

      const bobTopo = await graphSvc.getTopology({
        actorMemberId: "bob",
        viewerHostId: "mac-studio-01",
        mode: "live",
      });
      expect(bobTopo.bots).toEqual([]);
      expect(bobTopo.roomPresence).toHaveLength(1);
      expect(timings).toHaveLength(1);
      expect(Number.isFinite(timings[0]!.sqlMs)).toBe(true);
      expect(timings[0]!.sqlMs).toBeGreaterThanOrEqual(0);
    });
  });

  describe("status semantics split (Bug 1, Bug 2, multi-hop blockers, room presence)", () => {
    it("emits unread for normal completed human turns and clears immediately on markRead + cache invalidate (Bug 1)", async () => {
      const bot = makeTeamBot("bot-unread-bug1", "Reader Bot");
      botStore.upsertBot(bot);
      memoryStore.upsertThread({
        threadId: "thr_unread_1",
        botId: bot.id,
        agentId: "ag_unread_1",
        title: "Daily summary",
        kind: "human",
        isPrimary: true,
        createdByMemberId: "alice",
        createdAt: "2026-12-30T09:00:00.000Z",
        lastActivityAt: "2026-12-30T10:00:00.000Z",
      });
      memoryStore.recordThreadTurnCompletion("thr_unread_1", {
        stopKind: "completed",
        asksUser: false,
        completedAt: "2026-12-30T10:00:00.000Z",
      });

      const graphSvc = new BotGraphService({
        botStore,
        memoryStore,
        taskService,
        getHostId: () => "mac-studio-01",
        getRosterMembers: () => members,
        listWorkspaces: async () => [],
        topologyCacheTtlMs: 3_000,
      });

      const before = await graphSvc.getTopology({ actorMemberId: "alice" });
      const nodeBefore = before.bots.find((b) => b.botId === bot.id)!;
      expect(nodeBefore.status).toBe("unread");
      expect(nodeBefore.unreadThreadCount).toBe(1);
      expect(nodeBefore.needsReplyThreadCount).toBe(0);
      expect(nodeBefore.threadSummaries[0]?.runtimeStatus).toBe("unread");
      expect(nodeBefore.threadSummaries[0]?.needsReply).toBe(false);

      // Mark read for Alice + invalidate topology cache -> immediately idle for Alice, still unread for Bob
      memoryStore.markThreadRead(bot.id, "alice", "thr_unread_1", "2026-12-30T10:05:00.000Z");
      graphSvc.invalidateTopologyCache();

      const afterAlice = await graphSvc.getTopology({ actorMemberId: "alice" });
      const nodeAlice = afterAlice.bots.find((b) => b.botId === bot.id)!;
      expect(nodeAlice.status).toBe("idle");
      expect(nodeAlice.unreadThreadCount).toBe(0);
      expect(nodeAlice.threadSummaries[0]?.runtimeStatus).toBe("idle");

      const afterBob = await graphSvc.getTopology({ actorMemberId: "bob" });
      const nodeBob = afterBob.bots.find((b) => b.botId === bot.id)!;
      expect(nodeBob.status).toBe("unread");
      expect(nodeBob.unreadThreadCount).toBe(1);
    });

    it("excludes delegation threads from commandCenterSummary.rootThreads and avoids multi-hop double-counting (Bug 2)", async () => {
      const coo = makeTeamBot("bot-coo", "COO");
      const cto = makeTeamBot("bot-cto", "CTO");
      const ops = makeTeamBot("bot-ops", "OPS");
      botStore.upsertBot(coo);
      botStore.upsertBot(cto);
      botStore.upsertBot(ops);

      // COO human root thread asking user
      memoryStore.upsertThread({
        threadId: "thr_coo_human",
        botId: coo.id,
        agentId: "ag_coo_human",
        title: "Release decision",
        kind: "human",
        isPrimary: true,
        createdByMemberId: "alice",
        createdAt: "2026-12-30T09:00:00.000Z",
        lastActivityAt: "2026-12-30T10:00:00.000Z",
      });
      memoryStore.recordThreadTurnCompletion("thr_coo_human", {
        stopKind: "asks_user",
        asksUser: true,
        completedAt: "2026-12-30T10:00:00.000Z",
      });

      // CTO delegation thread from COO (running)
      memoryStore.upsertThread({
        threadId: "thr_cto_del",
        botId: cto.id,
        agentId: "ag_cto_del",
        title: "Investigate prod",
        kind: "delegation",
        isPrimary: true,
        createdByMemberId: "alice",
        createdAt: "2026-12-30T09:05:00.000Z",
        lastActivityAt: "2026-12-30T10:05:00.000Z",
      });

      // OPS delegation thread from CTO (asks caller)
      memoryStore.upsertThread({
        threadId: "thr_ops_del",
        botId: ops.id,
        agentId: "ag_ops_del",
        title: "Check cluster",
        kind: "delegation",
        isPrimary: true,
        createdByMemberId: "alice",
        createdAt: "2026-12-30T09:10:00.000Z",
        lastActivityAt: "2026-12-30T10:10:00.000Z",
      });
      memoryStore.recordThreadTurnCompletion("thr_ops_del", {
        stopKind: "asks_user",
        asksUser: true,
        completedAt: "2026-12-30T10:10:00.000Z",
      });

      // Propagated pause on both hops: del_1 (COO -> CTO) and del_2 (CTO -> OPS)
      memoryStore.createDelegation({
        delegationId: "del_hop_1",
        callerAgentId: "ag_coo_human",
        callerWorkspaceId: null,
        callerBotId: coo.id,
        callerTitle: "Release decision",
        botId: cto.id,
        botName: "CTO",
        botThreadId: "thr_cto_del",
        botAgentId: "ag_cto_del",
        actorMemberId: "alice",
        taskSummary: "Investigate prod",
        intent: "task",
        mode: "auto",
        status: "needs_input",
        resultSummary: null,
        callbackDelivered: false,
        updatedAt: "2026-12-30T10:10:00.000Z",
        completedAt: null,
        createdAt: "2026-12-30T09:05:00.000Z",
      });
      memoryStore.createDelegation({
        delegationId: "del_hop_2",
        callerAgentId: "ag_cto_del",
        callerWorkspaceId: null,
        callerBotId: cto.id,
        callerTitle: "Investigate prod",
        botId: ops.id,
        botName: "OPS",
        botThreadId: "thr_ops_del",
        botAgentId: "ag_ops_del",
        actorMemberId: "alice",
        taskSummary: "Check cluster",
        intent: "task",
        mode: "auto",
        status: "needs_input",
        resultSummary: null,
        callbackDelivered: false,
        updatedAt: "2026-12-30T10:10:00.000Z",
        completedAt: null,
        createdAt: "2026-12-30T09:10:00.000Z",
      });

      const graphSvc = new BotGraphService({
        botStore,
        memoryStore,
        taskService,
        getHostId: () => "mac-studio-01",
        getRosterMembers: () => members,
        listWorkspaces: async () => [],
        topologyCacheTtlMs: 0,
      });

      const topology = await graphSvc.getTopology({ actorMemberId: "alice" });
      // Bug 2: rootThreads counts ONLY thr_coo_human, excluding both delegation threads
      expect(topology.commandCenterSummary?.rootThreads).toEqual({
        total: 1,
        settled: 0,
        needsReply: 1,
        active: 0,
      });
      expect(topology.needsReplyBotCount).toBe(1);
      expect(topology.needsReplyThreadCount).toBe(1);

      const cooNode = topology.bots.find((b) => b.botId === coo.id)!;
      const ctoNode = topology.bots.find((b) => b.botId === cto.id)!;
      const opsNode = topology.bots.find((b) => b.botId === ops.id)!;

      expect(cooNode.needsReplyThreadCount).toBe(1);
      expect(cooNode.blockedByCalleeCount).toBe(1); // direct edge del_hop_1 only (no double-count)
      expect(ctoNode.needsReplyThreadCount).toBe(0);
      expect(ctoNode.blockedByCalleeCount).toBe(1); // direct edge del_hop_2 only
      expect(opsNode.status).toBe("delegation_waiting");
      expect(opsNode.delegationWaitingCount).toBe(1);
      expect(opsNode.needsReplyThreadCount).toBe(0);
      expect(opsNode.blockedByCalleeCount).toBe(0);
      expect(opsNode.threadSummaries[0]?.runtimeStatus).toBe("delegation_waiting");
      expect(opsNode.threadSummaries[0]?.needsReply).toBe(false);
    });

    it("uses bot.ownerMemberId read cursor and excludes delegation threads in buildRoomPresenceSummaries", async () => {
      const alicePrivate = makeBotDefinition({
        id: "bot-alice-presence",
        name: "Alice Private",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: null,
      });
      botStore.upsertBot(alicePrivate);
      memoryStore.upsertThread({
        threadId: "thr_priv_human",
        botId: alicePrivate.id,
        agentId: "ag_priv_human",
        title: "Human ask",
        kind: "human",
        isPrimary: true,
        createdByMemberId: "alice",
        createdAt: "2026-12-30T09:00:00.000Z",
        lastActivityAt: "2026-12-30T10:00:00.000Z",
      });
      memoryStore.upsertThread({
        threadId: "thr_priv_del",
        botId: alicePrivate.id,
        agentId: "ag_priv_del",
        title: "Delegated ask",
        kind: "delegation",
        isPrimary: false,
        createdByMemberId: "alice",
        createdAt: "2026-12-30T09:05:00.000Z",
        lastActivityAt: "2026-12-30T10:05:00.000Z",
      });
      memoryStore.recordThreadTurnCompletion("thr_priv_human", {
        stopKind: "asks_user",
        asksUser: true,
        completedAt: "2026-12-30T10:00:00.000Z",
      });
      memoryStore.recordThreadTurnCompletion("thr_priv_del", {
        stopKind: "asks_user",
        asksUser: true,
        completedAt: "2026-12-30T10:05:00.000Z",
      });

      const graphSvc = new BotGraphService({
        botStore,
        memoryStore,
        taskService,
        getHostId: () => "mac-studio-01",
        getRosterMembers: () => members,
        listWorkspaces: async () => [],
        topologyCacheTtlMs: 0,
      });

      // Before Alice reads the human thread, Bob sees hasPendingReply = true
      const before = await graphSvc.getTopology({
        actorMemberId: "bob",
        viewerHostId: "mac-studio-01",
        mode: "live",
      });
      expect(before.roomPresence?.[0]?.hasPendingReply).toBe(true);

      // Alice marks the human thread read (Bob has NOT marked anything read).
      // Delegation thread remains unread with asks_user, yet hasPendingReply must become false.
      memoryStore.markThreadRead(
        alicePrivate.id,
        "alice",
        "thr_priv_human",
        "2026-12-30T10:10:00.000Z",
      );
      const after = await graphSvc.getTopology({
        actorMemberId: "bob",
        viewerHostId: "mac-studio-01",
        mode: "live",
      });
      expect(after.roomPresence?.[0]?.hasPendingReply).toBe(false);
    });

    it("obeys canonical mixed priority and preserves waiting_permission on delegation threads", async () => {
      const bot = makeTeamBot("bot-mixed", "Mixed Bot");
      botStore.upsertBot(bot);
      memoryStore.upsertThread({
        threadId: "thr_mix_run",
        botId: bot.id,
        agentId: "ag_mix_run",
        title: "Running work",
        kind: "human",
        isPrimary: true,
        createdByMemberId: "alice",
        createdAt: "2026-12-30T09:00:00.000Z",
        lastActivityAt: "2026-12-30T10:00:00.000Z",
      });
      memoryStore.upsertThread({
        threadId: "thr_mix_ask",
        botId: bot.id,
        agentId: "ag_mix_ask",
        title: "Question",
        kind: "human",
        isPrimary: false,
        createdByMemberId: "alice",
        createdAt: "2026-12-30T09:01:00.000Z",
        lastActivityAt: "2026-12-30T10:01:00.000Z",
      });
      memoryStore.recordThreadTurnCompletion("thr_mix_ask", {
        stopKind: "asks_user",
        asksUser: true,
        completedAt: "2026-12-30T10:01:00.000Z",
      });
      memoryStore.upsertThread({
        threadId: "thr_mix_unread",
        botId: bot.id,
        agentId: "ag_mix_unread",
        title: "Done note",
        kind: "human",
        isPrimary: false,
        createdByMemberId: "alice",
        createdAt: "2026-12-30T09:02:00.000Z",
        lastActivityAt: "2026-12-30T10:02:00.000Z",
      });
      memoryStore.recordThreadTurnCompletion("thr_mix_unread", {
        stopKind: "completed",
        asksUser: false,
        completedAt: "2026-12-30T10:02:00.000Z",
      });
      memoryStore.upsertThread({
        threadId: "thr_mix_del_perm",
        botId: bot.id,
        agentId: "ag_mix_del_perm",
        title: "Delegated task",
        kind: "delegation",
        isPrimary: false,
        createdByMemberId: "alice",
        createdAt: "2026-12-30T09:03:00.000Z",
        lastActivityAt: "2026-12-30T10:03:00.000Z",
      });

      const liveEntries: Array<Record<string, unknown>> = [{ id: "ag_mix_run", status: "running" }];
      const mockPaseo = {
        agents: { list: async () => ({ entries: liveEntries }) },
      };

      const graphSvc = new BotGraphService({
        botStore,
        memoryStore,
        taskService,
        getHostId: () => "mac-studio-01",
        getRosterMembers: () => members,
        listWorkspaces: async () => [],
        topologyCacheTtlMs: 0,
      });

      const topoRun = await graphSvc.getTopology({
        actorMemberId: "alice",
        paseo: mockPaseo as never,
      });
      const nodeRun = topoRun.bots.find((b) => b.botId === bot.id)!;
      expect(nodeRun.status).toBe("running");
      expect(nodeRun.needsReplyThreadCount).toBe(1);
      expect(nodeRun.unreadThreadCount).toBe(1);

      // Permission on delegation thread elevates status to waiting_permission without inflating needsReplyThreadCount
      liveEntries.push({
        id: "ag_mix_del_perm",
        status: "idle",
        pendingPermissions: [{ id: "perm_del_1", toolName: "shell" }],
      });
      const mockPaseoPerm = {
        agents: { list: async () => ({ entries: liveEntries }) },
      };
      const topoPerm = await graphSvc.getTopology({
        actorMemberId: "alice",
        paseo: mockPaseoPerm as never,
        nowMs: Date.now() + 60_000,
      });
      const nodePerm = topoPerm.bots.find((b) => b.botId === bot.id)!;
      expect(nodePerm.status).toBe("waiting_permission");
      expect(nodePerm.waitingPermissionCount).toBe(1);
      expect(nodePerm.needsReplyThreadCount).toBe(1);
    });

    it("derives PR-C additive thread fields from real tables with secret redaction, URL validation, and batched non-N+1 queries", async () => {
      const coo = makeTeamBot("coo", "Acme COO");
      const ops = makeTeamBot("ops", "Acme OPS");
      const hiddenBot: BotDefinition = {
        ...makeTeamBot("secret_bot", "Hidden Bot"),
        hidden: true,
      };
      botStore.upsertBot(coo);
      botStore.upsertBot(ops);
      botStore.upsertBot(hiddenBot);

      // Thread 1: delegated from coo -> ops, with result_summary containing secrets & valid PR deliverable
      memoryStore.upsertThread({
        threadId: "thr_coo_main",
        botId: coo.id,
        agentId: "ag_coo_main",
        title: "COO main",
        kind: "human",
        isPrimary: true,
        createdByMemberId: "alice",
        createdAt: "2026-12-30T08:00:00.000Z",
        lastActivityAt: "2026-12-30T09:00:00.000Z",
      });
      memoryStore.upsertThread({
        threadId: "thr_ops_del",
        botId: ops.id,
        agentId: "ag_ops_del",
        title: "Staging token rollout",
        kind: "delegation",
        isPrimary: false,
        createdByMemberId: null,
        createdAt: "2026-12-30T08:30:00.000Z",
        lastActivityAt: "2026-12-30T09:50:00.000Z",
      });
      memoryStore.recordThreadTurnCompletion("thr_ops_del", {
        stopKind: "asks_user",
        asksUser: true,
        completedAt: "2026-12-30T09:50:00.000Z",
      });
      memoryStore.createDelegation({
        delegationId: "del_prc_1",
        callerAgentId: "ag_coo_main",
        callerWorkspaceId: null,
        callerTitle: "COO main",
        callerBotId: coo.id,
        callerThreadId: "thr_coo_main",
        callerTaskId: null,
        depth: 1,
        delegationChain: [coo.id],
        botId: ops.id,
        botName: ops.name,
        botThreadId: "thr_ops_del",
        botAgentId: "ag_ops_del",
        actorMemberId: "alice",
        taskSummary: "Verify staging token rotation",
        intent: "task",
        mode: "async",
        status: "running",
        verdict: null,
        resultSummary:
          "Verified with Bearer secret_tok_987654321\nand token=abcd1234567890 ok for deploy",
        outcomeKind: null,
        callbackDelivered: false,
        callbackDeliveredAt: null,
        callbackAttempts: 0,
        callbackLastError: null,
        callbackRetryability: null,
        callbackNextRetryAt: null,
        syncFallback: false,
        lastNotifiedTaskStatus: null,
        taskId: null,
        createdAt: "2026-12-30T08:31:00.000Z",
        updatedAt: "2026-12-30T09:49:00.000Z",
        completedAt: null,
      });
      const task1 = memoryStore.createTask({
        title: "Ops staging task",
        ownerBotId: ops.id,
        requesterKind: "bot",
        requesterId: coo.id,
        sourceThreadId: "thr_ops_del",
        status: "in_progress",
        nowIso: "2026-12-30T08:32:00.000Z",
      });
      memoryStore.addTaskDeliverable(task1.taskId, {
        kind: "pr",
        label: "Malicious link",
        ref: "javascript:alert(1)",
        createdBy: ops.id,
      });
      memoryStore.addTaskDeliverable(task1.taskId, {
        kind: "pr",
        label: "Valid PR",
        ref: "https://github.com/acme/platform/pull/233",
        createdBy: ops.id,
      });

      // Thread 2: created by hidden bot -> originBotId must NOT leak hidden bot ID
      memoryStore.upsertThread({
        threadId: "thr_ops_hidden_origin",
        botId: ops.id,
        agentId: "ag_ops_hidden_origin",
        title: "Internal check",
        kind: "delegation",
        isPrimary: false,
        createdByMemberId: null,
        createdAt: "2026-12-30T08:40:00.000Z",
        lastActivityAt: "2026-12-30T08:45:00.000Z",
      });
      memoryStore.createDelegation({
        delegationId: "del_prc_hidden",
        callerAgentId: "ag_hidden",
        callerWorkspaceId: null,
        callerTitle: "Hidden",
        callerBotId: hiddenBot.id,
        callerThreadId: null,
        callerTaskId: null,
        depth: 1,
        delegationChain: [hiddenBot.id],
        botId: ops.id,
        botName: ops.name,
        botThreadId: "thr_ops_hidden_origin",
        botAgentId: "ag_ops_hidden_origin",
        actorMemberId: "alice",
        taskSummary: "Hidden caller check",
        intent: "task",
        mode: "async",
        status: "completed",
        verdict: null,
        resultSummary: null,
        outcomeKind: null,
        callbackDelivered: true,
        callbackDeliveredAt: "2026-12-30T08:45:00.000Z",
        callbackAttempts: 1,
        callbackLastError: null,
        callbackRetryability: null,
        callbackNextRetryAt: null,
        syncFallback: false,
        lastNotifiedTaskStatus: null,
        taskId: null,
        createdAt: "2026-12-30T08:40:00.000Z",
        updatedAt: "2026-12-30T08:45:00.000Z",
        completedAt: "2026-12-30T08:45:00.000Z",
      });

      // Thread 3: member-originated thread with non-PR deliverable (must NOT populate relatedPrUrl) & task event snippet
      memoryStore.upsertThread({
        threadId: "thr_ops_member",
        botId: ops.id,
        agentId: "ag_ops_member",
        title: "Member question",
        kind: "human",
        isPrimary: true,
        createdByMemberId: "alice",
        createdAt: "2026-12-30T08:00:00.000Z",
        lastActivityAt: "2026-12-30T09:00:00.000Z",
      });
      const taskMember = memoryStore.createTask({
        title: "Member task",
        ownerBotId: ops.id,
        requesterKind: "member",
        requesterId: "alice",
        sourceThreadId: "thr_ops_member",
        status: "in_progress",
        nowIso: "2026-12-30T08:10:00.000Z",
      });
      memoryStore.addTaskDeliverable(taskMember.taskId, {
        kind: "url",
        label: "Design doc",
        ref: "https://docs.acme.example/specs/pr-c",
        createdBy: ops.id,
      });
      memoryStore.addTaskDeliverable(taskMember.taskId, {
        kind: "artifact",
        label: "Build artifact",
        ref: "https://artifacts.acme.example/builds/101",
        createdBy: ops.id,
      });
      memoryStore.addTaskDeliverable(taskMember.taskId, {
        kind: "note",
        label: "Reference note",
        ref: "https://notes.acme.example/runbook",
        createdBy: ops.id,
      });
      memoryStore.appendTaskEvent({
        taskId: taskMember.taskId,
        eventKind: "progress_note",
        actorKind: "bot",
        actorId: ops.id,
        summary: "Draft ready with api_key=sk-live-secret987654321",
        createdAt: "2026-12-30T09:10:00.000Z",
      });

      // Add 96 more threads to assert batch queries stay O(1) calls (no N+1)
      for (let i = 0; i < 96; i += 1) {
        memoryStore.upsertThread({
          threadId: `thr_ops_scale_${i}`,
          botId: ops.id,
          agentId: `ag_ops_scale_${i}`,
          title: `Scale thread ${i}`,
          kind: "human",
          isPrimary: false,
          createdByMemberId: "alice",
          createdAt: "2026-12-30T07:00:00.000Z",
          lastActivityAt: "2026-12-30T07:30:00.000Z",
        });
      }

      const spyDelegations = vi.spyOn(memoryStore, "listDelegationsForThreads");
      const spyDeliverables = vi.spyOn(memoryStore, "listTaskDeliverablesForTasks");
      const spyEvents = vi.spyOn(memoryStore, "listLatestTaskEventsForTasks");

      const graphSvc = new BotGraphService({
        botStore,
        memoryStore,
        taskService,
        getHostId: () => "mac-studio-01",
        getRosterMembers: () => members,
        listWorkspaces: async () => [],
        topologyCacheTtlMs: 0,
      });

      const topo = await graphSvc.getTopology({ actorMemberId: "alice" });
      expect(spyDelegations).toHaveBeenCalledTimes(1);
      expect(spyDeliverables).toHaveBeenCalledTimes(1);
      expect(spyEvents).toHaveBeenCalledTimes(1);

      const opsNode = topo.bots.find((b) => b.botId === ops.id)!;
      const allOpsThreads = [...opsNode.threadSummaries, ...opsNode.extraThreads];
      const delThr = allOpsThreads.find((t) => t.threadId === "thr_ops_del")!;
      expect(delThr.originBotId).toBe(coo.id);
      expect(delThr.originMemberId).toBe("alice");
      expect(delThr.edgeKey).toBe("bot:coo->bot:ops:a");
      expect(delThr.waitingOnLabel).toBe(coo.shortName);
      expect(delThr.lastReplySnippet).toContain("Bearer [REDACTED]");
      expect(delThr.lastReplySnippet).toContain("token=[REDACTED]");
      expect(delThr.lastReplySnippet).not.toContain("secret_tok_987654321");
      expect(delThr.lastReplySnippet).not.toContain("abcd1234567890");
      expect(delThr.relatedPrUrl).toBe("https://github.com/acme/platform/pull/233");

      const hiddenOriginThr = allOpsThreads.find((t) => t.threadId === "thr_ops_hidden_origin")!;
      expect(hiddenOriginThr.originBotId).toBeUndefined();
      // LOW-3: hidden bot delegation must not leak actorMemberId into a direct member edge
      expect(hiddenOriginThr.originMemberId).toBeUndefined();
      expect(hiddenOriginThr.edgeKey).toBeUndefined();

      const memberThr = allOpsThreads.find((t) => t.threadId === "thr_ops_member")!;
      expect(memberThr.originMemberId).toBe("alice");
      expect(memberThr.edgeKey).toBe("member:alice->bot:ops:a");
      expect(memberThr.lastReplySnippet).toContain("[REDACTED_KEY]");
      expect(memberThr.lastReplySnippet).not.toContain("sk-live-secret987654321");
      // MEDIUM-2: non-PR deliverable (kind: "doc") must NOT populate relatedPrUrl
      expect(memberThr.relatedPrUrl).toBeUndefined();
    });

    it("sorts listDelegationsForThreads globally descending across >200 thread batches", () => {
      const bot = makeTeamBot("ops_batch", "Ops Batch");
      botStore.upsertBot(bot);
      const threadIds: string[] = [];
      for (let i = 0; i < 205; i += 1) {
        threadIds.push(`thr_batch_${String(i).padStart(3, "0")}`);
      }
      // Older delegation in batch 1 (index 0)
      memoryStore.createDelegation({
        delegationId: "del_batch_old",
        callerAgentId: "ag_caller",
        callerWorkspaceId: null,
        callerTitle: "Old",
        callerBotId: null,
        callerThreadId: null,
        callerTaskId: null,
        depth: 0,
        delegationChain: [],
        botId: bot.id,
        botName: bot.name,
        botThreadId: threadIds[0]!,
        botAgentId: "ag_old",
        actorMemberId: "alice",
        taskSummary: "Old batch 1",
        intent: "task",
        mode: "async",
        status: "completed",
        verdict: null,
        resultSummary: "old",
        outcomeKind: null,
        callbackDelivered: true,
        callbackDeliveredAt: "2026-12-30T01:00:00.000Z",
        callbackAttempts: 1,
        callbackLastError: null,
        callbackRetryability: null,
        callbackNextRetryAt: null,
        syncFallback: false,
        lastNotifiedTaskStatus: null,
        taskId: null,
        createdAt: "2026-12-30T01:00:00.000Z",
        updatedAt: "2026-12-30T01:00:00.000Z",
        completedAt: "2026-12-30T01:00:00.000Z",
      });
      // Newer delegation in batch 2 (index 203)
      memoryStore.createDelegation({
        delegationId: "del_batch_new",
        callerAgentId: "ag_caller",
        callerWorkspaceId: null,
        callerTitle: "New",
        callerBotId: null,
        callerThreadId: null,
        callerTaskId: null,
        depth: 0,
        delegationChain: [],
        botId: bot.id,
        botName: bot.name,
        botThreadId: threadIds[203]!,
        botAgentId: "ag_new",
        actorMemberId: "alice",
        taskSummary: "New batch 2",
        intent: "task",
        mode: "async",
        status: "completed",
        verdict: null,
        resultSummary: "new",
        outcomeKind: null,
        callbackDelivered: true,
        callbackDeliveredAt: "2026-12-30T12:00:00.000Z",
        callbackAttempts: 1,
        callbackLastError: null,
        callbackRetryability: null,
        callbackNextRetryAt: null,
        syncFallback: false,
        lastNotifiedTaskStatus: null,
        taskId: null,
        createdAt: "2026-12-30T12:00:00.000Z",
        updatedAt: "2026-12-30T12:00:00.000Z",
        completedAt: "2026-12-30T12:00:00.000Z",
      });

      const merged = memoryStore.listDelegationsForThreads(threadIds);
      expect(merged.map((d) => d.delegationId)).toEqual(["del_batch_new", "del_batch_old"]);
    });
  });

  describe("PR-E1: read-only workspace card batch enrichment & zero N+1", () => {
    it("enriches workspace cards with batch joins, single hosts.list call, listThreadsForBots, privacy guards, and strict PR URL sanitization", async () => {
      const cto = makeTeamBot("bot-cto", "CTO", "alice");
      const ops = makeTeamBot("bot-ops", "OPS", "alice");
      const alicePriv = makeBotDefinition({
        id: "bot-alice-secret",
        name: "Alice Private Bot",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: null,
        primaryAgentId: "ag_secret_primary",
      });
      botStore.upsertBot(cto);
      botStore.upsertBot(ops);
      botStore.upsertBot(alicePriv);

      const nowMs = Date.parse("2027-01-01T12:00:00.000Z");
      const startedAtIso = "2027-01-01T11:42:00.000Z";

      memoryStore.upsertThread({
        threadId: "thr_cto",
        botId: cto.id,
        agentId: cto.primaryAgentId!,
        title: "CTO main",
        isPrimary: true,
        createdByMemberId: "alice",
        createdAt: "2027-01-01T10:00:00.000Z",
        lastActivityAt: "2027-01-01T11:50:00.000Z",
      });
      memoryStore.upsertThread({
        threadId: "thr_ops",
        botId: ops.id,
        agentId: ops.primaryAgentId!,
        title: "OPS main",
        isPrimary: true,
        createdByMemberId: "alice",
        createdAt: "2027-01-01T10:00:00.000Z",
        lastActivityAt: "2027-01-01T11:50:00.000Z",
      });

      const longTitle = `Sync multi-host topology cards ${"detail ".repeat(24)}end`;
      const visTask = memoryStore.createTask({
        taskId: "tsk_ws_e1_a",
        title: longTitle,
        ownerBotId: ops.id,
        requesterKind: "bot",
        requesterId: `bot:${cto.id}`,
        sourceThreadId: "thr_cto",
        status: "in_progress",
        nowIso: "2027-01-01T11:55:00.000Z",
      });
      memoryStore.addTaskLink({
        taskId: visTask.taskId,
        kind: "workspace",
        targetId: "ws-e1-1",
        workspaceId: "ws-e1-1",
        relation: "executes",
        nowIso: "2027-01-01T11:00:00.000Z",
      });

      const privTask = memoryStore.createTask({
        taskId: "tsk_ws_e1_secret",
        title: "TOP SECRET PRIVATE TASK",
        ownerBotId: alicePriv.id,
        requesterKind: "member",
        requesterId: "alice",
        status: "in_progress",
        nowIso: "2027-01-01T11:59:00.000Z",
      });
      memoryStore.addTaskLink({
        taskId: privTask.taskId,
        kind: "workspace",
        targetId: "ws-e1-2",
        workspaceId: "ws-e1-2",
        relation: "executes",
        nowIso: "2027-01-01T11:00:00.000Z",
      });

      memoryStore.createBotDispatch({
        dispatchId: "dsp_e1_1",
        sourceBotId: cto.id,
        sourceThreadId: "thr_cto",
        targetAgentId: "ag_worker_1",
        workspaceId: "ws-e1-1",
        targetServerId: "build-node-01",
        originServerId: "mac-studio-01",
        action: "create",
        promptPreview: "Implement PR-E1",
        createdAt: "2027-01-01T11:40:00.000Z",
      });
      memoryStore.createBotDispatch({
        dispatchId: "dsp_e1_2",
        sourceBotId: ops.id,
        sourceThreadId: "thr_ops",
        targetAgentId: "ag_worker_2",
        workspaceId: "ws-e1-2",
        targetServerId: "build-node-02",
        originServerId: "mac-studio-01",
        action: "create",
        promptPreview: "Inspect offline host",
        createdAt: "2027-01-01T11:45:00.000Z",
      });

      const listThreadsForBotsSpy = vi.spyOn(memoryStore, "listThreadsForBots");
      const listThreadsSpy = vi.spyOn(memoryStore, "listThreads");
      const listWsTasksSpy = vi.spyOn(memoryStore, "listTaskSummariesByWorkspaceIds");
      const listWsDispatchesSpy = vi.spyOn(memoryStore, "listLatestDispatchesByWorkspaceIds");
      const hostsListMock = vi.fn(async () => ({
        self: { serverId: "mac-studio-01", label: "Mac Studio" },
        hosts: [
          { serverId: "build-node-01", label: "Node 1", status: "online" },
          { serverId: "build-node-02", label: "Node 2", status: "offline" },
        ],
      }));

      const graphService = new BotGraphService({
        botStore,
        memoryStore,
        taskService,
        getHostId: () => "mac-studio-01",
        getRosterMembers: () => members,
        getPaseo: () => ({
          hosts: { list: hostsListMock },
          agents: {
            list: async () => ({
              entries: [
                {
                  id: "ag_worker_1",
                  title: "Worker 1",
                  status: "running",
                  workspaceId: "ws-e1-1",
                  provider: "antigravity",
                  model: "gemini-helium",
                  thinkingOptionId: "high",
                  activeTurn: { id: "turn_1", startedAt: startedAtIso },
                },
                {
                  id: "ag_worker_2",
                  title: "Worker 2",
                  status: "running",
                  workspaceId: "ws-e1-2",
                  provider: "codex",
                  model: "gpt-5.4",
                  thinkingOptionId: "medium",
                  activeTurn: { id: "turn_2", startedAt: "2027-01-01T11:50:00.000Z" },
                },
              ],
            }),
          },
          workspaces: {
            list: async () => ({
              entries: [
                {
                  id: "ws-e1-1",
                  name: "platform-hub",
                  projectDisplayName: "platform-hub",
                  branch: "feat/ws-cards",
                  hostId: "build-node-01",
                  isDirty: true,
                  changeRequest: {
                    state: "open",
                    url: "https://github.com/acme-corp/platform-hub/pull/412",
                  },
                },
                {
                  id: "ws-e1-2",
                  name: "ops-runner",
                  projectDisplayName: "ops-runner",
                  branch: "fix/offline",
                  hostId: "build-node-02",
                  isDirty: false,
                  changeRequest: {
                    state: "draft",
                    url: "javascript:alert(1)",
                  },
                },
              ],
            }),
          },
        }),
      });

      const topo = await graphService.getTopology({
        actorMemberId: "bob",
        mode: "live",
        nowMs,
      });

      // Zero N+1 checks on getThreadsByBotMap, hosts.list, and workspace batch joins
      expect(hostsListMock).toHaveBeenCalledTimes(1);
      expect(listThreadsForBotsSpy).toHaveBeenCalled();
      const batchedBotIds = listThreadsForBotsSpy.mock.calls.flatMap((args) => args[0] ?? []);
      expect(batchedBotIds).toContain(cto.id);
      expect(batchedBotIds).toContain(ops.id);
      // Note: bot-task-service.ts TaskHydrationContext.getCachedThreadsForBot may call listThreads
      // once per uncached bot task owner (outside getThreadsByBotMap).
      expect(listThreadsSpy.mock.calls.length).toBeLessThanOrEqual(1);
      expect(listWsTasksSpy).toHaveBeenCalledTimes(1);
      expect(listWsDispatchesSpy).toHaveBeenCalledTimes(1);

      const ws1 = topo.workspaceGroups.find((w) => w.workspaceId === "ws-e1-1");
      const ws2 = topo.workspaceGroups.find((w) => w.workspaceId === "ws-e1-2");
      expect(ws1).toBeDefined();
      expect(ws2).toBeDefined();

      expect(ws1!.hostId).toBe("build-node-01");
      expect(ws1!.hostStatus).toBe("online");
      expect(ws1!.callerBotId).toBe(cto.id);
      expect(ws1!.requester).toBe("CTO");
      expect(ws1!.sourceThreadId).toBe("thr_cto");
      expect(ws1!.originServerId).toBe("mac-studio-01");
      expect(ws1!.activeTaskTitle).toBeDefined();
      expect(Array.from(ws1!.activeTaskTitle!).length).toBeLessThanOrEqual(120);
      expect(ws1!.activeTaskTitle!.endsWith("…")).toBe(true);
      expect(ws1!.activeTurnStartedAt).toBe(startedAtIso);
      expect(ws1!.provider).toBe("antigravity");
      expect(ws1!.model).toBe("gemini-helium");
      expect(ws1!.thinkingOptionId).toBe("high");
      expect(ws1!.concurrency).toEqual({ running: 1, total: 1, globalRunning: 2 });
      expect(ws1!.relatedPrUrl).toBe("https://github.com/acme-corp/platform-hub/pull/412");
      expect(ws1!.prState).toBe("open");
      expect(ws1!.isDirty).toBe(true);

      // Unsafe PR URL rejected & private task title NOT leaked to bob
      expect(ws2!.hostStatus).toBe("offline");
      expect(ws2!.relatedPrUrl).toBeUndefined();
      expect(ws2!.prState).toBe("draft");
      expect(ws2!.isDirty).toBe(false);
      expect(ws2!.activeTaskTitle).not.toBe("TOP SECRET PRIVATE TASK");
    });

    it("degrades gracefully when paseo.hosts.list throws or is absent", async () => {
      const ops = makeTeamBot("bot-ops-fallback", "OPS", "alice");
      botStore.upsertBot(ops);
      memoryStore.createBotDispatch({
        dispatchId: "dsp_fb",
        sourceBotId: ops.id,
        sourceThreadId: null,
        targetAgentId: "ag_fb",
        workspaceId: "ws-fb",
        targetServerId: "node-x",
        originServerId: null,
        action: "create",
        promptPreview: "Fallback check",
        createdAt: "2027-01-01T11:45:00.000Z",
      });

      const throwingHosts = vi.fn(async () => {
        throw new Error("host directory unavailable");
      });
      const graphService = new BotGraphService({
        botStore,
        memoryStore,
        taskService,
        getHostId: () => "mac-studio-01",
        getRosterMembers: () => members,
        getPaseo: () => ({
          hosts: { list: throwingHosts },
          agents: {
            list: async () => ({
              entries: [{ id: "ag_fb", title: "FB", status: "running", workspaceId: "ws-fb" }],
            }),
          },
          workspaces: {
            list: async () => ({
              entries: [{ id: "ws-fb", name: "fallback-repo", branch: "main" }],
            }),
          },
        }),
      });

      const topo = await graphService.getTopology({ actorMemberId: "alice", mode: "live" });
      expect(throwingHosts).toHaveBeenCalledTimes(1);
      const ws = topo.workspaceGroups.find((w) => w.workspaceId === "ws-fb");
      expect(ws).toBeDefined();
      expect(ws!.hostStatus).toBeUndefined();
    });

    it("guards Round 1 privacy, overflow timestamps, chunking >400, task_id ASC tie-breaker, >5 hidden tasks, and globalRunningAgents parity", async () => {
      // 1. normalizeActiveTurnStartedAt rejects overflow / negative / 1969 ISO without throwing
      expect(normalizeActiveTurnStartedAt(9e15)).toBeNull();
      expect(normalizeActiveTurnStartedAt(Number.MAX_SAFE_INTEGER)).toBeNull();
      expect(normalizeActiveTurnStartedAt(-1000)).toBeNull();
      expect(normalizeActiveTurnStartedAt(0)).toBeNull();
      expect(normalizeActiveTurnStartedAt("1969-12-31T23:59:59.000Z")).toBeNull();
      expect(normalizeActiveTurnStartedAt("not-a-date")).toBeNull();
      expect(normalizeActiveTurnStartedAt("2027-01-01T12:00:00.000Z")).toBe(
        "2027-01-01T12:00:00.000Z",
      );

      // 2. Empty array & >400 chunking & task_id ASC tie-breaker
      expect(memoryStore.listTaskSummariesByWorkspaceIds([]).size).toBe(0);
      expect(memoryStore.listLatestDispatchesByWorkspaceIds([]).size).toBe(0);

      const sharedBot = makeTeamBot("bot-r1-shared", "Shared", "alice");
      const alicePriv = makeBotDefinition({
        id: "bot-r1-priv",
        name: "Alice Private",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: null,
        primaryAgentId: "ag_r1_priv",
      });
      botStore.upsertBot(sharedBot);
      botStore.upsertBot(alicePriv);

      const chunkWsIds = Array.from({ length: 420 }, (_, i) => `ws-chunk-${i}`);
      const tieTaskB = memoryStore.createTask({
        taskId: "tsk_tie_b",
        title: "Tie B",
        ownerBotId: sharedBot.id,
        requesterKind: "member",
        requesterId: "bob",
        status: "in_progress",
        nowIso: "2027-01-01T11:00:00.000Z",
      });
      const tieTaskA = memoryStore.createTask({
        taskId: "tsk_tie_a",
        title: "Tie A",
        ownerBotId: sharedBot.id,
        requesterKind: "member",
        requesterId: "bob",
        status: "in_progress",
        nowIso: "2027-01-01T11:00:00.000Z",
      });
      memoryStore.addTaskLink({
        taskId: tieTaskB.taskId,
        kind: "workspace",
        targetId: chunkWsIds[415]!,
        workspaceId: chunkWsIds[415]!,
        relation: "executes",
        nowIso: "2027-01-01T11:00:00.000Z",
      });
      memoryStore.addTaskLink({
        taskId: tieTaskA.taskId,
        kind: "workspace",
        targetId: chunkWsIds[415]!,
        workspaceId: chunkWsIds[415]!,
        relation: "executes",
        nowIso: "2027-01-01T11:00:00.000Z",
      });
      // Duplicate link for deduplication
      memoryStore.addTaskLink({
        taskId: tieTaskA.taskId,
        kind: "agent",
        targetId: "ag_dedup",
        workspaceId: chunkWsIds[415]!,
        relation: "executes",
        nowIso: "2027-01-01T11:01:00.000Z",
      });
      memoryStore.createBotDispatch({
        dispatchId: "dsp_chunk_415",
        sourceBotId: sharedBot.id,
        targetAgentId: "ag_chunk_415",
        workspaceId: chunkWsIds[415]!,
        action: "create",
        promptPreview: "chunk check",
        createdAt: "2027-01-01T11:05:00.000Z",
      });

      const chunkedTasks = memoryStore.listTaskSummariesByWorkspaceIds(chunkWsIds, {
        perWorkspaceLimit: 10,
      });
      const ws415Tasks = chunkedTasks.get(chunkWsIds[415]!) ?? [];
      expect(ws415Tasks.map((r) => r.taskId)).toEqual(["tsk_tie_a", "tsk_tie_b"]);
      const chunkedDispatches = memoryStore.listLatestDispatchesByWorkspaceIds(chunkWsIds);
      expect(chunkedDispatches.get(chunkWsIds[415]!)?.dispatchId).toBe("dsp_chunk_415");
      memoryStore.updateBotDispatchStatus("dsp_chunk_415", { status: "completed" });

      // 3. Invisible callerBotId delegation doesn't leak callerThreadId or actorMemberId
      memoryStore.createDelegation({
        delegationId: "del_priv_caller",
        callerAgentId: "ag_r1_priv",
        callerWorkspaceId: "ws-r1-sec",
        callerTitle: "Secret",
        callerBotId: alicePriv.id,
        callerThreadId: "thr_secret_caller",
        callerTaskId: null,
        depth: 0,
        delegationChain: [],
        botId: sharedBot.id,
        botName: sharedBot.name,
        botThreadId: "thr_r1_shared",
        botAgentId: "ag_r1_priv_del",
        actorMemberId: "secret-member-id",
        taskSummary: "Secret delegation",
        intent: "task",
        mode: "async",
        status: "running",
        verdict: null,
        resultSummary: null,
        outcomeKind: null,
        callbackDelivered: false,
        callbackDeliveredAt: null,
        callbackAttempts: 0,
        callbackLastError: null,
        callbackRetryability: null,
        callbackNextRetryAt: null,
        syncFallback: false,
        lastNotifiedTaskStatus: null,
        taskId: null,
        createdAt: "2027-01-01T11:50:00.000Z",
        updatedAt: "2027-01-01T11:55:00.000Z",
        completedAt: null,
      });

      // 4. >5 newer hidden tasks on ws-r1-sec must NOT mask visible task title (perWorkspaceLimit=10)
      const visR1 = memoryStore.createTask({
        taskId: "tsk_r1_visible",
        title: "Visible Release Title",
        ownerBotId: sharedBot.id,
        requesterKind: "member",
        requesterId: "bob",
        status: "in_progress",
        nowIso: "2027-01-01T11:00:00.000Z",
      });
      memoryStore.addTaskLink({
        taskId: visR1.taskId,
        kind: "workspace",
        targetId: "ws-r1-sec",
        workspaceId: "ws-r1-sec",
        relation: "executes",
        nowIso: "2027-01-01T11:00:00.000Z",
      });
      for (let i = 0; i < 6; i += 1) {
        const hiddenTask = memoryStore.createTask({
          taskId: `tsk_r1_hid_${i}`,
          title: `HIDDEN SECRET ${i}`,
          ownerBotId: alicePriv.id,
          requesterKind: "member",
          requesterId: "alice",
          status: "in_progress",
          nowIso: `2027-01-01T11:5${i}:00.000Z`,
        });
        memoryStore.addTaskLink({
          taskId: hiddenTask.taskId,
          kind: "workspace",
          targetId: "ws-r1-sec",
          workspaceId: "ws-r1-sec",
          relation: "executes",
          nowIso: `2027-01-01T11:5${i}:00.000Z`,
        });
      }

      // 5. globalRunningAgents skips invisible agents and matches fallback mode
      memoryStore.createBotDispatch({
        dispatchId: "dsp_r1_vis",
        sourceBotId: sharedBot.id,
        targetAgentId: "ag_r1_worker",
        workspaceId: "ws-r1-sec",
        action: "create",
        promptPreview: "Visible worker",
        createdAt: "2027-01-01T11:50:00.000Z",
      });
      const graphWithLive = new BotGraphService({
        botStore,
        memoryStore,
        taskService,
        getHostId: () => "mac-studio-01",
        getRosterMembers: () => members,
        getPaseo: () => ({
          agents: {
            list: async () => ({
              entries: [
                {
                  id: "ag_r1_worker",
                  title: "Visible Worker",
                  status: "running",
                  workspaceId: "ws-r1-sec",
                  activeTurn: { startedAt: Number.MAX_SAFE_INTEGER },
                },
                {
                  id: "ag_r1_priv_running",
                  title: "Private Running",
                  status: "running",
                  workspaceId: "ws-r1-priv",
                },
              ],
            }),
          },
          workspaces: {
            list: async () => ({
              entries: [
                { id: "ws-r1-sec", name: "sec-repo", branch: "main" },
                {
                  id: "ws-r1-priv",
                  name: "priv-repo",
                  branch: "main",
                  metadata: {
                    [TEAM_COLLAB_OWNER_META_KEY]: {
                      id: `bot:${alicePriv.id}`,
                      kind: "bot",
                      name: "Alice Private",
                    },
                  },
                },
              ],
            }),
          },
        }),
      });
      const topoLive = await graphWithLive.getTopology({ actorMemberId: "bob", mode: "live" });
      const wsLive = topoLive.workspaceGroups.find((w) => w.workspaceId === "ws-r1-sec");
      expect(wsLive).toBeDefined();
      expect(wsLive!.activeTaskTitle).toBe("Visible Release Title");
      expect(wsLive!.sourceThreadId).not.toBe("thr_secret_caller");
      expect(wsLive!.requester).not.toBe("secret-member-id");
      expect(wsLive!.activeTurnStartedAt).toBeUndefined();
      expect(wsLive!.concurrency?.globalRunning).toBe(1);

      const graphNoLive = new BotGraphService({
        botStore,
        memoryStore,
        taskService,
        getHostId: () => "mac-studio-01",
        getRosterMembers: () => members,
        listWorkspaces: async () => [{ id: "ws-r1-sec", name: "sec-repo", branch: "main" }],
      });
      const topoFallback = await graphNoLive.getTopology({ actorMemberId: "bob", mode: "live" });
      const wsFallback = topoFallback.workspaceGroups.find((w) => w.workspaceId === "ws-r1-sec");
      expect(wsFallback?.concurrency?.globalRunning).toBe(1);
    });
  });
});
