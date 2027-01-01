// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  BotGraphBotThreadSummarySchema,
  BotGraphFutureViewModeSchema,
  BotGraphHiddenSummarySchema,
  BotGraphOfficePresenceSummarySchema,
  OfficeRoomPresenceSchema,
  BotGraphOutgoingSummarySchema,
  BotGraphRootTaskChoiceSchema,
  BotGraphTopologyAgentSummarySchema,
  BotGraphTopologyModeSchema,
  BotGraphTopologyPayloadSchema,
  BotGraphTopologyTaskNodeSchema,
  BotGraphTopologyTruncatedSchema,
  BotGraphTopologyWorkspaceGroupSchema,
  BotGraphUpcomingScheduleSchema,
  isBareTopologyId,
  isBareWorkspaceId,
  aggregateFoldedTopologyEdges,
  buildSplitTopologyEdges,
  computeTaskFlowCanvasLayout,
  computeTaskFlowDagLayers,
  computeTopologyCanvasLayout,
  computeTopologyHighlightSubgraph,
  computeTopologyNeedsReplySummary,
  deriveBotRoomKey,
  filterTopologyEdgesByHistoryToggle,
  filterTopologyEdgesByKind,
  foldArchivedAgentsByWorkspace,
  formatCronHumanReadable,
  formatLiveTopologyEdgeKey,
  formatTaskDurationCompact,
  formatWorkspaceDisplayLabel,
  getActiveTopologyTruncationKeys,
  hasAnyTopologyTruncation,
  mergeDynamicBotToBotEdges,
  sanitizeRelatedPrUrl,
  sanitizeThreadReplySnippet,
  sortBotGraphThreadSummaries,
  sortBotGraphTopologyThreads,
  summarizeMemberBotLifecycle,
  type BotGraphBotThreadSummary,
  type BotGraphTaskFlowEdge,
  type BotGraphTaskFlowLane,
  type BotGraphTaskFlowNode,
  type BotGraphTaskFlowPayload,
  type BotGraphTopologyAgentSummary,
  type BotGraphTopologyPayload,
  type BotGraphTopologyThreadNode,
  type WorkspaceMetadataLike,
} from "../shared/contracts.js";

function makeAgent(
  overrides: Partial<BotGraphTopologyAgentSummary> & { agentId: string },
): BotGraphTopologyAgentSummary {
  return {
    nodeKey: `agent:${overrides.agentId}`,
    title: overrides.title ?? overrides.agentId,
    workspaceId: overrides.workspaceId ?? null,
    ownerBotId: overrides.ownerBotId ?? "bot-1",
    runtimeStatus: overrides.runtimeStatus ?? "running",
    isArchived: overrides.isArchived ?? false,
    pendingPermissions: overrides.pendingPermissions ?? [],
    relatedTaskIds: overrides.relatedTaskIds ?? [],
    lastActivityAt: overrides.lastActivityAt ?? "2026-12-18T10:00:00.000Z",
    ...overrides,
  };
}

describe("shared/bot-graph-model", () => {
  it("folds archived and closed agents per workspace and includes empty referenced workspaces", () => {
    const workspaces = new Map<string, WorkspaceMetadataLike>([
      [
        "ws-api",
        {
          workspaceId: "ws-api",
          name: "api-server",
          branch: "main",
          ownerId: "bot:bot-1",
          ownerName: "Conductor",
        },
      ],
      [
        "ws-web",
        {
          workspaceId: "ws-web",
          name: "web-app",
          branch: "feat/graph",
          ownerId: "member:alice",
          ownerName: "Alice",
        },
      ],
    ]);

    const groups = foldArchivedAgentsByWorkspace({
      agents: [
        makeAgent({
          agentId: "ag-active",
          workspaceId: "ws-api",
          runtimeStatus: "running",
          isArchived: false,
        }),
        makeAgent({
          agentId: "ag-arch-1",
          workspaceId: "ws-api",
          runtimeStatus: "archived",
          isArchived: true,
          lastActivityAt: "2026-12-18T09:00:00.000Z",
        }),
        makeAgent({
          agentId: "ag-arch-2",
          workspaceId: "ws-api",
          runtimeStatus: "closed",
          isArchived: false,
          lastActivityAt: "2026-12-18T11:00:00.000Z",
        }),
        makeAgent({
          agentId: "ag-direct",
          workspaceId: null,
          runtimeStatus: "idle",
          isArchived: false,
        }),
      ],
      workspacesById: workspaces,
      referencedWorkspaceIds: new Set(["ws-api", "ws-web"]),
    });

    expect(groups.map((g) => g.nodeKey)).toEqual(["ws:ws-api", "ws:ws-web", "ws:__direct__"]);
    const apiGroup = groups[0]!;
    expect(apiGroup.activeAgents.map((a) => a.agentId)).toEqual(["ag-active"]);
    expect(apiGroup.archivedCount).toBe(2);
    expect(apiGroup.archivedAgents.map((a) => a.agentId)).toEqual(["ag-arch-2", "ag-arch-1"]);

    const webGroup = groups[1]!;
    expect(webGroup.activeAgents).toHaveLength(0);
    expect(webGroup.archivedCount).toBe(0);

    const directGroup = groups[2]!;
    expect(directGroup.workspaceId).toBeNull();
    expect(directGroup.activeAgents.map((a) => a.agentId)).toEqual(["ag-direct"]);
  });

  it("merges dynamic Bot<->Bot edge signals with deduplication, max severity on active, and history toggle filtering", () => {
    const merged = mergeDynamicBotToBotEdges([
      {
        fromBotId: "bot-a",
        toBotId: "bot-b",
        layer: "active",
        severity: "normal",
        item: {
          kind: "delegation",
          id: "del-1",
          title: "Delegate API",
          status: "running",
          rootTaskId: "tsk-1",
          createdAt: "2026-12-18T09:00:00.000Z",
        },
      },
      {
        fromBotId: "bot-a",
        toBotId: "bot-b",
        layer: "active",
        severity: "danger",
        item: {
          kind: "task",
          id: "tsk-2",
          title: "Blocked PR",
          status: "blocked",
          rootTaskId: "tsk-1",
          createdAt: "2026-12-18T10:00:00.000Z",
        },
      },
      {
        fromBotId: "bot-a",
        toBotId: "bot-b",
        layer: "active",
        severity: "normal",
        item: {
          kind: "task",
          id: "tsk-2",
          title: "Duplicate task entry",
          status: "blocked",
          rootTaskId: "tsk-1",
          createdAt: "2026-12-18T10:00:00.000Z",
        },
      },
      {
        fromBotId: "bot-b",
        toBotId: "bot-a",
        layer: "history_30d",
        severity: "danger",
        item: {
          kind: "delegation",
          id: "del-old",
          title: "Past review",
          status: "completed",
          rootTaskId: "tsk-old",
          createdAt: "2026-12-10T10:00:00.000Z",
        },
      },
      {
        fromBotId: "bot-a",
        toBotId: "bot-a",
        layer: "active",
        severity: "danger",
        item: {
          kind: "task",
          id: "self",
          title: "Self edge ignored",
          status: "blocked",
          rootTaskId: null,
          createdAt: "2026-12-18T10:00:00.000Z",
        },
      },
    ]);

    expect(merged).toHaveLength(2);
    expect(merged[0]?.kind).toBe("bot_bot_active");
    expect(merged[0]?.count).toBe(2);
    expect(merged[0]?.severity).toBe("danger");
    expect(merged[0]?.rootTaskIds).toEqual(["tsk-1"]);

    expect(merged[1]?.kind).toBe("bot_bot_history_30d");
    expect(merged[1]?.severity).toBe("normal");

    const activeOnly = filterTopologyEdgesByHistoryToggle(merged, false);
    expect(activeOnly).toHaveLength(1);
    expect(activeOnly[0]?.kind).toBe("bot_bot_active");
  });

  it("computes deterministic 3-tier topology layout with non-overlapping rects and highlight subgraph", () => {
    const payload: BotGraphTopologyPayload = {
      hostId: "mac-studio-01",
      generatedAt: "2026-12-18T12:00:00.000Z",
      members: [
        {
          nodeKey: "member:alice",
          memberId: "alice",
          name: "Alice",
          activeBotCount: 2,
          lifecycleSummary: {
            totalBots: 2,
            runningBots: 1,
            needsReplyBots: 0,
            waitingPermissionBots: 0,
            errorBots: 0,
            pausedBots: 0,
            idleBots: 1,
          },
        },
      ],
      triggers: [
        {
          nodeKey: "trig:schedule:bot-1:nightly",
          kind: "schedule",
          label: "Nightly",
          activeTaskCount: 1,
          recentRunCount: 2,
        },
      ],
      bots: [
        {
          nodeKey: "bot:bot-1",
          botId: "bot-1",
          name: "Conductor",
          shortName: "Cond",
          scope: "team",
          hidden: false,
          teamSlug: "release",
          avatar: { kind: "preset", presetId: "ops", color: "teal" },
          avatarDataUri: null,
          status: "running",
          activeTaskCount: 2,
          driftAlertTaskCount: 0,
          waitingPermissionCount: 0,
          activeThreadCount: 0,
          needsReplyThreadCount: 0,
          threadSummaries: [],
          extraThreads: [],
          primaryThreadId: "thr-1",
          primaryAgentId: "ag-bot-1",
          pendingPermissions: [],
          pendingPermissionEntries: [],
          relatedTaskIds: ["tsk-root"],
        },
        {
          nodeKey: "bot:bot-2",
          botId: "bot-2",
          name: "Reviewer",
          shortName: "Rev",
          scope: "team",
          hidden: false,
          teamSlug: "release",
          avatar: { kind: "preset", presetId: "conductor", color: "blue" },
          avatarDataUri: null,
          status: "idle",
          activeTaskCount: 1,
          driftAlertTaskCount: 0,
          waitingPermissionCount: 0,
          activeThreadCount: 0,
          needsReplyThreadCount: 0,
          threadSummaries: [],
          extraThreads: [],
          primaryThreadId: "thr-2",
          primaryAgentId: "ag-bot-2",
          pendingPermissions: [],
          pendingPermissionEntries: [],
          relatedTaskIds: ["tsk-sub"],
        },
      ],
      workspaceGroups: [
        {
          nodeKey: "ws:ws-1",
          workspaceId: "ws-1",
          name: "api-repo",
          branch: "main",
          ownerId: "bot:bot-1",
          ownerName: "Conductor",
          activeAgents: [makeAgent({ agentId: "ag-w1", workspaceId: "ws-1", ownerBotId: "bot-1" })],
          archivedAgents: [
            makeAgent({
              agentId: "ag-w0",
              workspaceId: "ws-1",
              ownerBotId: "bot-1",
              isArchived: true,
              runtimeStatus: "archived",
            }),
          ],
          archivedCount: 1,
        },
      ],
      edges: [
        {
          edgeKey: "member_bot:member:alice->bot:bot-1",
          kind: "member_bot",
          fromNodeKey: "member:alice",
          toNodeKey: "bot:bot-1",
          count: 1,
          severity: "normal",
          rootTaskIds: ["tsk-root"],
          items: [],
        },
        {
          edgeKey: "bot_bot_active:bot-1->bot-2",
          kind: "bot_bot_active",
          fromNodeKey: "bot:bot-1",
          toNodeKey: "bot:bot-2",
          count: 1,
          severity: "normal",
          rootTaskIds: ["tsk-root"],
          items: [],
        },
        {
          edgeKey: "bot_bot_history_30d:bot-2->bot-1",
          kind: "bot_bot_history_30d",
          fromNodeKey: "bot:bot-2",
          toNodeKey: "bot:bot-1",
          count: 2,
          severity: "normal",
          rootTaskIds: [],
          items: [],
        },
        {
          edgeKey: "bot_agent:bot:bot-1->agent:ag-w1",
          kind: "bot_agent",
          fromNodeKey: "bot:bot-1",
          toNodeKey: "agent:ag-w1",
          count: 1,
          severity: "normal",
          rootTaskIds: ["tsk-root"],
          items: [],
        },
      ],
      rootTaskChoices: [],
    };

    const withHistory = computeTopologyCanvasLayout(payload, { width: 1000, showHistory30d: true });
    expect(withHistory.tierHeaders[0]!.x).toBeLessThan(withHistory.tierHeaders[1]!.x);
    expect(withHistory.tierHeaders[1]!.x).toBeLessThan(withHistory.tierHeaders[2]!.x);
    expect(withHistory.botRects[0]!.y + withHistory.botRects[0]!.height).toBeLessThanOrEqual(
      withHistory.botRects[1]!.y,
    );
    expect(withHistory.edgePaths).toHaveLength(4);
    expect(
      withHistory.edgePaths.some((p) => p.edge.kind === "bot_bot_history_30d" && p.isDashed),
    ).toBe(true);

    const botBotActivePath = withHistory.edgePaths.find((p) => p.edge.kind === "bot_bot_active")!;
    const botBotHistPath = withHistory.edgePaths.find(
      (p) => p.edge.kind === "bot_bot_history_30d",
    )!;
    const botAgentPath = withHistory.edgePaths.find((p) => p.edge.kind === "bot_agent")!;
    const arcSep = Math.hypot(
      botBotActivePath.midX - botBotHistPath.midX,
      botBotActivePath.midY - botBotHistPath.midY,
    );
    const arcToAgentSep = Math.hypot(
      botBotActivePath.midX - botAgentPath.midX,
      botBotActivePath.midY - botAgentPath.midY,
    );
    expect(arcSep).toBeGreaterThanOrEqual(18);
    expect(arcToAgentSep).toBeGreaterThanOrEqual(18);

    const withoutHistory = computeTopologyCanvasLayout(payload, {
      width: 1000,
      showHistory30d: false,
    });
    expect(withoutHistory.edgePaths).toHaveLength(3);
    expect(withoutHistory.edgePaths.some((p) => p.edge.kind === "bot_bot_history_30d")).toBe(false);

    const focus = computeTopologyHighlightSubgraph(payload, { focusRootTaskId: "tsk-root" });
    expect(focus.active).toBe(true);
    expect(focus.highlightedNodeKeys.has("bot:bot-1")).toBe(true);
    expect(focus.highlightedNodeKeys.has("agent:ag-w1")).toBe(true);
    expect(focus.highlightedEdgeKeys.has("bot_bot_history_30d:bot-2->bot-1")).toBe(false);
  });

  it("layers Task Flow DAG deterministically with cycle tolerance and builds non-overlapping swimlane/tree layouts", () => {
    const tasks: BotGraphTaskFlowNode[] = [
      {
        taskId: "tsk-root",
        rootTaskId: "tsk-root",
        parentTaskId: null,
        title: "Root Release",
        summary: "",
        status: "in_progress",
        priority: "high",
        ownerBotId: "bot-cond",
        ownerBotName: "Conductor",
        driftState: "none",
        driftReason: null,
        blockedReason: null,
        unmetDependencies: [],
        links: [],
        deliverables: [],
        executionSummary: {
          activeCount: 0,
          terminalCount: 0,
          failedCount: 0,
          lastTerminalAt: null,
          links: [],
        },
        startedAt: "2026-12-18T10:00:00.000Z",
        completedAt: null,
        createdAt: "2026-12-18T10:00:00.000Z",
        updatedAt: "2026-12-18T10:00:00.000Z",
        durationMs: 900_000,
        columnIndex: 0,
        laneIndex: 0,
        treeRowIndex: 0,
        mountedAgents: [],
      },
      {
        taskId: "tsk-api",
        rootTaskId: "tsk-root",
        parentTaskId: "tsk-root",
        title: "Build API",
        summary: "",
        status: "done",
        priority: "normal",
        ownerBotId: "bot-eng",
        ownerBotName: "Backend Eng",
        driftState: "none",
        driftReason: null,
        blockedReason: null,
        unmetDependencies: [],
        links: [],
        deliverables: [],
        executionSummary: {
          activeCount: 0,
          terminalCount: 0,
          failedCount: 0,
          lastTerminalAt: null,
          links: [],
        },
        startedAt: "2026-12-18T10:02:00.000Z",
        completedAt: "2026-12-18T10:07:00.000Z",
        createdAt: "2026-12-18T10:01:00.000Z",
        updatedAt: "2026-12-18T10:07:00.000Z",
        durationMs: 300_000,
        columnIndex: 0,
        laneIndex: 1,
        treeRowIndex: 1,
        mountedAgents: [],
      },
      {
        taskId: "tsk-verify",
        rootTaskId: "tsk-root",
        parentTaskId: "tsk-root",
        title: "Verify E2E",
        summary: "",
        status: "blocked",
        priority: "urgent",
        ownerBotId: "bot-cond",
        ownerBotName: "Conductor",
        driftState: "pending_confirm",
        driftReason: "execution_finished_unconfirmed",
        blockedReason: "Waiting on API merge",
        unmetDependencies: [],
        links: [],
        deliverables: [],
        executionSummary: {
          activeCount: 0,
          terminalCount: 1,
          failedCount: 0,
          lastTerminalAt: null,
          links: [],
        },
        startedAt: "2026-12-18T10:08:00.000Z",
        completedAt: null,
        createdAt: "2026-12-18T10:02:00.000Z",
        updatedAt: "2026-12-18T10:08:00.000Z",
        durationMs: 420_000,
        columnIndex: 0,
        laneIndex: 0,
        treeRowIndex: 2,
        mountedAgents: [],
      },
    ];

    const edges: BotGraphTaskFlowEdge[] = [
      {
        edgeKey: "p1",
        kind: "parent",
        fromTaskId: "tsk-root",
        toTaskId: "tsk-api",
        crossBot: true,
      },
      {
        edgeKey: "p2",
        kind: "parent",
        fromTaskId: "tsk-root",
        toTaskId: "tsk-verify",
        crossBot: false,
      },
      {
        edgeKey: "d1",
        kind: "depends_on",
        fromTaskId: "tsk-api",
        toTaskId: "tsk-verify",
        satisfied: false,
        crossBot: true,
      },
    ];

    const layered = computeTaskFlowDagLayers(tasks, edges);
    expect(layered.columnByTaskId.get("tsk-root")).toBe(0);
    expect(layered.columnByTaskId.get("tsk-api")).toBe(1);
    expect(layered.columnByTaskId.get("tsk-verify")).toBe(2);

    // Cycle safety: introducing a back-edge does not infinite-loop
    const cyclic = computeTaskFlowDagLayers(tasks, [
      ...edges,
      {
        edgeKey: "cyc",
        kind: "depends_on",
        fromTaskId: "tsk-verify",
        toTaskId: "tsk-root",
        crossBot: false,
      },
    ]);
    expect(cyclic.columnByTaskId.size).toBe(3);

    const hydratedTasks = tasks.map((t) => ({
      ...t,
      columnIndex: layered.columnByTaskId.get(t.taskId) ?? 0,
      treeRowIndex: layered.treeRowByTaskId.get(t.taskId) ?? 0,
    }));
    const lanes: BotGraphTaskFlowLane[] = [
      { botId: "bot-cond", botName: "Conductor", laneIndex: 0 },
      { botId: "bot-eng", botName: "Backend Eng", laneIndex: 1 },
    ];
    const flowPayload: BotGraphTaskFlowPayload = {
      hostId: "mac-studio-01",
      generatedAt: "2026-12-18T10:15:00.000Z",
      rootTaskId: "tsk-root",
      rootTask: hydratedTasks[0]!,
      tasks: hydratedTasks,
      edges,
      lanes,
    };

    const swim = computeTaskFlowCanvasLayout(flowPayload, { mode: "swimlane" });
    expect(swim.swimlanes).toHaveLength(2);
    expect(swim.nodeRects).toHaveLength(3);
    const rRoot = swim.nodeRects.find((r) => r.node.taskId === "tsk-root")!;
    const rApi = swim.nodeRects.find((r) => r.node.taskId === "tsk-api")!;
    const rVerify = swim.nodeRects.find((r) => r.node.taskId === "tsk-verify")!;
    expect(rRoot.x + rRoot.width).toBeLessThanOrEqual(rApi.x);
    expect(rApi.x + rApi.width).toBeLessThanOrEqual(rVerify.x);
    expect(rRoot.y).toBeLessThan(rApi.y);
    expect(swim.edgePaths.find((e) => e.edge.kind === "depends_on")?.isDashed).toBe(true);

    const tree = computeTaskFlowCanvasLayout(flowPayload, { mode: "tree" });
    expect(tree.swimlanes).toHaveLength(0);
    expect(tree.nodeRects[0]!.y + tree.nodeRects[0]!.height).toBeLessThan(tree.nodeRects[1]!.y);

    expect(formatTaskDurationCompact(null)).toBe("--");
    expect(formatTaskDurationCompact(45_000)).toBe("45s");
    expect(formatTaskDurationCompact(5 * 60_000)).toBe("5m");
    expect(formatTaskDurationCompact(90 * 60_000)).toBe("1h 30m");
    expect(formatTaskDurationCompact(27 * 3600_000)).toBe("1d 3h");
  });

  it("highlights edgeless standalone root tasks on associated bot nodes and workspace agents (LOW #13)", () => {
    const edgelessTopology: BotGraphTopologyPayload = {
      hostId: "mac-studio-01",
      generatedAt: "2026-12-18T10:00:00.000Z",
      members: [],
      triggers: [],
      bots: [
        {
          nodeKey: "bot:solo-bot",
          botId: "solo-bot",
          name: "Solo Bot",
          shortName: "Solo",
          scope: "team",
          hidden: false,
          teamSlug: "release",
          avatar: { kind: "preset", presetId: "conductor", color: "blue" },
          avatarDataUri: null,
          status: "idle",
          activeTaskCount: 1,
          driftAlertTaskCount: 0,
          waitingPermissionCount: 0,
          activeThreadCount: 0,
          needsReplyThreadCount: 0,
          threadSummaries: [],
          extraThreads: [],
          primaryThreadId: "thr-solo",
          primaryAgentId: "ag-solo",
          pendingPermissions: [],
          pendingPermissionEntries: [],
          relatedTaskIds: ["tsk_edgeless_root"],
        },
      ],
      workspaceGroups: [
        {
          nodeKey: "ws:ws-solo",
          workspaceId: "ws-solo",
          name: "solo-ws",
          branch: "main",
          ownerId: null,
          ownerName: null,
          activeAgents: [
            makeAgent({
              agentId: "ag-worker-solo",
              ownerBotId: "solo-bot",
              relatedTaskIds: ["tsk_edgeless_root"],
            }),
          ],
          archivedAgents: [],
          archivedCount: 0,
        },
      ],
      edges: [],
      rootTaskChoices: [
        {
          rootTaskId: "tsk_edgeless_root",
          title: "Standalone root task",
          status: "pending",
          priority: "normal",
          ownerBotId: "solo-bot",
          ownerBotName: "Solo Bot",
          totalTasks: 1,
          activeTasks: 1,
          blockedTasks: 0,
          driftAlertTasks: 0,
          updatedAt: "2026-12-18T10:00:00.000Z",
        },
      ],
    };

    const res = computeTopologyHighlightSubgraph(edgelessTopology, {
      focusRootTaskId: "tsk_edgeless_root",
    });
    expect(res.active).toBe(true);
    expect(res.highlightedNodeKeys.has("bot:solo-bot")).toBe(true);
    expect(res.highlightedNodeKeys.has("agent:ag-worker-solo")).toBe(true);
  });

  it("summarizes member bot lifecycle counts across all runtime statuses", () => {
    const summary = summarizeMemberBotLifecycle([
      { status: "running" },
      { status: "needs_input" },
      { status: "waiting_permission" },
      { status: "error" },
      { status: "delegation_waiting" },
      { status: "paused" },
      { status: "idle" },
      { status: "unread" },
    ]);
    expect(summary).toEqual({
      totalBots: 8,
      runningBots: 1,
      needsReplyBots: 1,
      needsReplyBotCount: 1,
      needsReplyThreadCount: 0,
      waitingPermissionBots: 1,
      errorBots: 1,
      unreadBots: 1,
      delegationWaitingBots: 1,
      pausedBots: 1,
      idleBots: 1,
    });
  });

  it("sorts bot thread summaries by urgency and waitingSince asc, and expands layout height without overlap", () => {
    const mkThread = (
      overrides: Partial<BotGraphBotThreadSummary> & { threadId: string },
    ): BotGraphBotThreadSummary => ({
      botId: "bot-1",
      agentId: `ag-${overrides.threadId}`,
      title: overrides.threadId,
      kind: "human",
      lifecycleState: "active",
      runtimeStatus: "idle",
      isPrimary: false,
      needsReply: false,
      waitingSince: null,
      waitingDurationMs: null,
      lastActivityAt: "2026-12-18T11:00:00.000Z",
      ...overrides,
    });

    const sorted = sortBotGraphThreadSummaries([
      mkThread({
        threadId: "thr-ready",
        lifecycleState: "ready_to_archive",
        lastActivityAt: "2026-12-18T11:50:00.000Z",
      }),
      mkThread({
        threadId: "thr-active-old",
        lastActivityAt: "2026-12-18T10:00:00.000Z",
      }),
      mkThread({
        threadId: "thr-active-new",
        lastActivityAt: "2026-12-18T11:30:00.000Z",
      }),
      mkThread({
        threadId: "thr-run",
        runtimeStatus: "running",
        lastActivityAt: "2026-12-18T11:20:00.000Z",
      }),
      mkThread({
        threadId: "thr-error",
        runtimeStatus: "error",
        lastActivityAt: "2026-12-18T10:15:00.000Z",
      }),
      mkThread({
        threadId: "thr-reply-newer",
        runtimeStatus: "needs_input",
        needsReply: true,
        waitingSince: "2026-12-18T11:45:00.000Z",
      }),
      mkThread({
        threadId: "thr-reply-oldest",
        runtimeStatus: "needs_input",
        needsReply: true,
        waitingSince: "2026-12-18T11:10:00.000Z",
      }),
      mkThread({
        threadId: "thr-perm",
        runtimeStatus: "waiting_permission",
        waitingSince: "2026-12-18T11:40:00.000Z",
      }),
    ]);

    expect(sorted.map((t) => t.threadId)).toEqual([
      "thr-perm",
      "thr-reply-oldest",
      "thr-reply-newer",
      "thr-error",
      "thr-run",
      "thr-active-new",
      "thr-active-old",
      "thr-ready",
    ]);

    const payload: BotGraphTopologyPayload = {
      hostId: "mac-studio-01",
      generatedAt: "2026-12-18T12:00:00.000Z",
      members: [],
      triggers: [],
      bots: [
        {
          nodeKey: "bot:bot-1",
          botId: "bot-1",
          name: "Bot 1",
          shortName: null,
          scope: "team",
          hidden: false,
          teamSlug: null,
          avatar: { kind: "preset", presetId: "ops", color: "teal" },
          avatarDataUri: null,
          status: "needs_input",
          activeTaskCount: 0,
          driftAlertTaskCount: 0,
          waitingPermissionCount: 0,
          activeThreadCount: 7,
          needsReplyThreadCount: 2,
          threadSummaries: sorted.slice(0, 5),
          extraThreads: sorted.slice(5),
          primaryThreadId: "thr-active-new",
          primaryAgentId: "ag-bot-1",
          pendingPermissions: [],
          pendingPermissionEntries: [],
          relatedTaskIds: [],
        },
        {
          nodeKey: "bot:bot-2",
          botId: "bot-2",
          name: "Bot 2",
          shortName: null,
          scope: "team",
          hidden: false,
          teamSlug: null,
          avatar: { kind: "preset", presetId: "conductor", color: "blue" },
          avatarDataUri: null,
          status: "idle",
          activeTaskCount: 0,
          driftAlertTaskCount: 0,
          waitingPermissionCount: 0,
          activeThreadCount: 0,
          needsReplyThreadCount: 0,
          threadSummaries: [],
          extraThreads: [],
          primaryThreadId: null,
          primaryAgentId: null,
          pendingPermissions: [],
          pendingPermissionEntries: [],
          relatedTaskIds: [],
        },
      ],
      workspaceGroups: [],
      edges: [],
      rootTaskChoices: [],
    };

    const collapsed = computeTopologyCanvasLayout(payload, { width: 1000, showHistory30d: true });
    const expanded = computeTopologyCanvasLayout(payload, {
      width: 1000,
      showHistory30d: true,
      expandedBotKeys: new Set(["bot:bot-1"]),
    });
    expect(expanded.botRects[0]!.height).toBeGreaterThan(collapsed.botRects[0]!.height);
    expect(expanded.botRects[0]!.y + expanded.botRects[0]!.height).toBeLessThanOrEqual(
      expanded.botRects[1]!.y,
    );
  });

  it("parses legacy topology payloads with missing or null lifecycleSummary and thread fields safely", () => {
    const emptyLifecycle = {
      totalBots: 0,
      runningBots: 0,
      needsReplyBots: 0,
      needsReplyBotCount: 0,
      needsReplyThreadCount: 0,
      waitingPermissionBots: 0,
      errorBots: 0,
      unreadBots: 0,
      delegationWaitingBots: 0,
      pausedBots: 0,
      idleBots: 0,
    };

    const parsedMissing = BotGraphTopologyPayloadSchema.parse({
      hostId: "legacy-host",
      generatedAt: "2026-12-18T12:00:00.000Z",
      members: [{ nodeKey: "member:alice", memberId: "alice", name: "Alice", activeBotCount: 2 }],
      bots: [{ nodeKey: "bot:b1", botId: "b1", name: "Legacy Bot" }],
    });
    expect(parsedMissing.members[0]?.lifecycleSummary).toEqual(emptyLifecycle);
    expect(parsedMissing.bots[0]?.activeThreadCount).toBe(0);
    expect(parsedMissing.bots[0]?.needsReplyThreadCount).toBe(0);
    expect(parsedMissing.bots[0]?.threadSummaries).toEqual([]);
    expect(parsedMissing.bots[0]?.extraThreads).toEqual([]);

    const parsedNull = BotGraphTopologyPayloadSchema.parse({
      hostId: "legacy-host",
      generatedAt: "2026-12-18T12:00:00.000Z",
      members: [
        {
          nodeKey: "member:bob",
          memberId: "bob",
          name: "Bob",
          activeBotCount: 1,
          lifecycleSummary: null,
        },
      ],
      bots: [
        {
          nodeKey: "bot:b2",
          botId: "b2",
          name: "Null Fields Bot",
          activeThreadCount: null,
          needsReplyThreadCount: null,
          threadSummaries: null,
          extraThreads: null,
        },
      ],
    });
    expect(parsedNull.members[0]?.lifecycleSummary).toEqual(emptyLifecycle);
    expect(parsedNull.bots[0]?.activeThreadCount).toBe(0);
    expect(parsedNull.bots[0]?.needsReplyThreadCount).toBe(0);
    expect(parsedNull.bots[0]?.threadSummaries).toEqual([]);
    expect(parsedNull.bots[0]?.extraThreads).toEqual([]);
  });

  it("splits semantic edges by kind and layer, filters by history/kind, and sorts topology threads by 7 urgency ranks", () => {
    const split = buildSplitTopologyEdges([
      {
        kind: "delegation",
        layer: "active",
        fromNodeKey: "task:t1",
        toNodeKey: "thread:thr_b",
        severity: "normal",
        rootTaskId: "r1",
        item: {
          kind: "delegation",
          id: "d1",
          title: "Review PR",
          status: "running",
          rootTaskId: "r1",
          createdAt: "2026-12-20T10:00:00.000Z",
        },
      },
      {
        kind: "cross_bot_task",
        layer: "active",
        fromNodeKey: "task:t1",
        toNodeKey: "task:t2",
        severity: "warning",
        rootTaskId: "r1",
        item: {
          kind: "task",
          id: "t2",
          title: "Child task",
          status: "waiting",
          rootTaskId: "r1",
          createdAt: "2026-12-20T10:01:00.000Z",
        },
      },
      {
        kind: "delegation",
        layer: "history_30d",
        fromNodeKey: "task:t1",
        toNodeKey: "thread:thr_b",
        severity: "danger",
        rootTaskId: "r1",
        item: {
          kind: "delegation",
          id: "d_old",
          title: "Old review",
          status: "completed",
          rootTaskId: "r1",
          createdAt: "2026-12-01T10:00:00.000Z",
        },
      },
      {
        kind: "trigger_thread",
        layer: "active",
        fromNodeKey: "trig:schedule:b1:nightly",
        toNodeKey: "thread:thr_a",
      },
    ]);
    expect(split).toHaveLength(4);
    expect(split.find((e) => e.kind === "delegation" && e.layer === "history_30d")?.severity).toBe(
      "normal",
    );
    const activeOnly = filterTopologyEdgesByHistoryToggle(split, false);
    expect(activeOnly).toHaveLength(3);
    expect(filterTopologyEdgesByKind(activeOnly, "trigger").map((e) => e.kind)).toEqual([
      "trigger_thread",
    ]);
    expect(filterTopologyEdgesByKind(activeOnly, "cross_bot_task").map((e) => e.kind)).toEqual([
      "cross_bot_task",
    ]);

    const makeThr = (
      id: string,
      over: Partial<BotGraphTopologyThreadNode>,
    ): BotGraphTopologyThreadNode => ({
      nodeKey: `thread:${id}`,
      threadId: id,
      botId: "b1",
      agentId: `ag_${id}`,
      title: id,
      kind: "human",
      triggerSource: "member",
      lifecycleState: "active",
      runtimeStatus: "idle",
      isPrimary: false,
      needsReply: false,
      waitingSince: null,
      waitingDurationMs: null,
      lastActivityAt: "2026-12-20T10:00:00.000Z",
      taskCount: 0,
      outboundCount: 0,
      foldedTaskCount: 0,
      isExpanded: true,
      relatedRootTaskIds: [],
      ...over,
    });
    const sorted = sortBotGraphTopologyThreads([
      makeThr("ready", { lifecycleState: "ready_to_archive" }),
      makeThr("active", {}),
      makeThr("running", { runtimeStatus: "running" }),
      makeThr("outbound", { outboundCount: 1 }),
      makeThr("error", { runtimeStatus: "error" }),
      makeThr("input", { runtimeStatus: "needs_input", needsReply: true }),
      makeThr("perm", { runtimeStatus: "waiting_permission" }),
    ]);
    expect(sorted.map((t) => t.threadId)).toEqual([
      "perm",
      "input",
      "error",
      "outbound",
      "running",
      "active",
      "ready",
    ]);
  });

  it("computes 4-stage topology layout with anchor fallback, multi-root focus highlight, and stacked multi-root task flow layout", () => {
    const payload: BotGraphTopologyPayload = {
      hostId: "h1",
      generatedAt: "2026-12-20T12:00:00.000Z",
      members: [
        {
          nodeKey: "member:alice",
          memberId: "alice",
          name: "Alice",
          activeBotCount: 1,
          lifecycleSummary: {
            totalBots: 1,
            runningBots: 1,
            needsReplyBots: 0,
            waitingPermissionBots: 0,
            errorBots: 0,
            pausedBots: 0,
            idleBots: 0,
          },
        },
      ],
      triggers: [],
      bots: [
        {
          nodeKey: "bot:b1",
          botId: "b1",
          name: "Bot 1",
          shortName: "B1",
          scope: "team",
          hidden: false,
          teamSlug: "eng",
          avatar: { kind: "preset", presetId: "ops", color: "teal" },
          avatarDataUri: null,
          status: "running",
          activeTaskCount: 1,
          driftAlertTaskCount: 0,
          waitingPermissionCount: 0,
          activeThreadCount: 2,
          needsReplyThreadCount: 0,
          threadSummaries: [],
          extraThreads: [],
          primaryThreadId: "thr_1",
          primaryAgentId: "ag_1",
          pendingPermissions: [],
          pendingPermissionEntries: [],
          relatedTaskIds: ["tsk_1"],
        },
      ],
      threads: [
        {
          nodeKey: "thread:thr_1",
          threadId: "thr_1",
          botId: "b1",
          agentId: "ag_1",
          title: "Expanded Thread",
          kind: "human",
          triggerSource: "member",
          lifecycleState: "active",
          runtimeStatus: "running",
          isPrimary: true,
          needsReply: false,
          waitingSince: null,
          waitingDurationMs: null,
          lastActivityAt: "2026-12-20T12:00:00.000Z",
          taskCount: 1,
          outboundCount: 1,
          foldedTaskCount: 0,
          isExpanded: true,
          relatedRootTaskIds: ["r1"],
        },
        {
          nodeKey: "thread:thr_folded",
          threadId: "thr_folded",
          botId: "b1",
          agentId: "ag_f",
          title: "Folded Thread",
          kind: "human",
          triggerSource: "member",
          lifecycleState: "active",
          runtimeStatus: "idle",
          isPrimary: false,
          needsReply: false,
          waitingSince: null,
          waitingDurationMs: null,
          lastActivityAt: "2026-12-20T11:00:00.000Z",
          taskCount: 0,
          outboundCount: 0,
          foldedTaskCount: 0,
          isExpanded: false,
          relatedRootTaskIds: ["r2"],
        },
      ],
      tasks: [
        {
          nodeKey: "task:tsk_1",
          taskId: "tsk_1",
          rootTaskId: "r1",
          threadId: "thr_1",
          ownerBotId: "b1",
          title: "Task 1",
          status: "in_progress",
          driftState: "none",
          executorKind: "member",
          delegationDepth: 0,
          delegationDepthLimitReached: false,
          delegationRunCount: 0,
          reopenCount: 0,
          isExpanded: true,
        },
      ],
      handoffTargets: [
        {
          nodeKey: "handoff_member:bob",
          targetKind: "member",
          targetId: "bob",
          label: "Bob",
          activeCount: 1,
          relatedTaskIds: ["tsk_1"],
          relatedRootTaskIds: ["r1"],
        },
      ],
      workspaceGroups: [],
      edges: [
        {
          edgeKey: "member_thread:active:member:alice->thread:thr_folded",
          kind: "member_thread",
          layer: "active",
          fromNodeKey: "member:alice",
          toNodeKey: "thread:thr_folded",
          count: 1,
          severity: "normal",
          rootTaskIds: ["r2"],
          items: [],
        },
        {
          edgeKey: "handoff:history_30d:task:tsk_1->handoff_member:bob",
          kind: "handoff",
          layer: "history_30d",
          fromNodeKey: "task:tsk_1",
          toNodeKey: "handoff_member:bob",
          count: 1,
          severity: "normal",
          rootTaskIds: ["r1"],
          items: [],
        },
      ],
      rootTaskChoices: [],
    };

    const layout = computeTopologyCanvasLayout(payload, { width: 1280, showHistory30d: true });
    expect(layout.tierHeaders).toHaveLength(4);
    expect(layout.threadRects).toHaveLength(1);
    expect(layout.taskRects).toHaveLength(1);
    expect(layout.handoffTargetRects).toHaveLength(1);
    expect(layout.autoFolded).toBe(false);
    // Folded thread edge falls back to owning bot:b1 rect and preserves original edge in sourceEdges
    const fallbackEdge = layout.edgePaths.find(
      (p) =>
        p.edge.toNodeKey === "bot:b1" &&
        p.sourceEdges?.some((se) => se.toNodeKey === "thread:thr_folded"),
    )!;
    expect(fallbackEdge.endX).toBe(layout.botRects[0]!.x);
    expect(layout.edgePaths.find((p) => p.edge.kind === "handoff")?.isDashed).toBe(true);

    const hl = computeTopologyHighlightSubgraph(payload, { focusRootTaskIds: ["r1", "r2"] });
    expect(hl.highlightedNodeKeys.has("thread:thr_1")).toBe(true);
    expect(hl.highlightedNodeKeys.has("thread:thr_folded")).toBe(true);
    expect(hl.highlightedNodeKeys.has("handoff_member:bob")).toBe(true);

    const makeFlowNode = (taskId: string, rootTaskId: string): BotGraphTaskFlowNode => ({
      taskId,
      rootTaskId,
      parentTaskId: null,
      title: taskId,
      summary: "",
      status: "in_progress",
      priority: "normal",
      ownerBotId: "b1",
      ownerBotName: "Bot 1",
      driftState: "none",
      driftReason: null,
      blockedReason: null,
      unmetDependencies: [],
      links: [],
      deliverables: [],
      executionSummary: {
        activeCount: 0,
        terminalCount: 0,
        failedCount: 0,
        lastTerminalAt: null,
        links: [],
      },
      startedAt: null,
      completedAt: null,
      createdAt: "2026-12-20T10:00:00.000Z",
      updatedAt: "2026-12-20T10:00:00.000Z",
      durationMs: null,
      columnIndex: 0,
      laneIndex: 0,
      treeRowIndex: 0,
      mountedAgents: [],
    });
    const r1 = makeFlowNode("r1", "r1");
    const r2 = makeFlowNode("r2", "r2");
    const crossEdge: BotGraphTaskFlowEdge = {
      edgeKey: "depends_on:r1->r2",
      kind: "depends_on",
      fromTaskId: "r1",
      toTaskId: "r2",
      satisfied: false,
      crossBot: false,
    };
    const multiPayload: BotGraphTaskFlowPayload = {
      hostId: "h1",
      generatedAt: "2026-12-20T12:00:00.000Z",
      rootTaskId: "r1",
      rootTask: r1,
      tasks: [r1, r2],
      edges: [crossEdge],
      lanes: [{ botId: "b1", botName: "Bot 1", laneIndex: 0 }],
      rootTaskIds: ["r1", "r2"],
      rootGroups: [
        {
          rootTaskId: "r1",
          rootTask: r1,
          tasks: [r1],
          lanes: [{ botId: "b1", botName: "Bot 1", laneIndex: 0 }],
          edges: [],
        },
        {
          rootTaskId: "r2",
          rootTask: r2,
          tasks: [r2],
          lanes: [{ botId: "b1", botName: "Bot 1", laneIndex: 0 }],
          edges: [],
        },
      ],
      crossRootEdges: [crossEdge],
    };
    const stacked = computeTaskFlowCanvasLayout(multiPayload, { mode: "swimlane" });
    expect(stacked.rootBlocks).toHaveLength(2);
    expect(stacked.rootBlocks![0]!.headerHeight).toBe(44);
    expect(stacked.rootBlocks![1]!.y).toBeGreaterThan(
      stacked.rootBlocks![0]!.y + stacked.rootBlocks![0]!.height,
    );
    expect(stacked.edgePaths).toHaveLength(1);
    expect(stacked.edgePaths[0]!.isDashed).toBe(true);
  });

  it("keeps topology driftReason and root subtreePendingRollupTasks optional and backward-compatible", () => {
    const baseTask = {
      nodeKey: "task:t1",
      taskId: "t1",
      rootTaskId: "t1",
      ownerBotId: "b1",
      title: "Task 1",
      status: "in_progress",
    };
    expect(BotGraphTopologyTaskNodeSchema.parse(baseTask).driftReason).toBeUndefined();
    expect(
      BotGraphTopologyTaskNodeSchema.parse({ ...baseTask, driftReason: "invalid_reason" })
        .driftReason,
    ).toBeNull();
    expect(
      BotGraphTopologyTaskNodeSchema.parse({
        ...baseTask,
        driftReason: "subtree_finished_unconfirmed",
      }).driftReason,
    ).toBe("subtree_finished_unconfirmed");

    const baseChoice = {
      rootTaskId: "r1",
      title: "Root 1",
      status: "in_progress",
      priority: "normal",
      ownerBotId: "b1",
      ownerBotName: "Bot 1",
      updatedAt: "2026-12-22T01:00:00.000Z",
    };
    expect(
      BotGraphRootTaskChoiceSchema.parse(baseChoice).subtreePendingRollupTasks,
    ).toBeUndefined();
    expect(
      BotGraphRootTaskChoiceSchema.parse({ ...baseChoice, subtreePendingRollupTasks: -2 })
        .subtreePendingRollupTasks,
    ).toBe(0);
    expect(
      BotGraphRootTaskChoiceSchema.parse({ ...baseChoice, subtreePendingRollupTasks: 2 })
        .subtreePendingRollupTasks,
    ).toBe(2);
  });

  it("derives deterministic roomKey, formats workspace labels with duplicate short IDs, splits needsReply counters, and validates Phase 1/3 contracts", () => {
    expect(deriveBotRoomKey({ teamSlug: "Release", ownerMemberId: "alice", scope: "team" })).toBe(
      "team:release",
    );
    expect(deriveBotRoomKey({ teamSlug: null, ownerMemberId: "Alice", scope: "personal" })).toBe(
      "member:alice",
    );
    expect(deriveBotRoomKey({ teamSlug: "  ", ownerMemberId: "", scope: "team" })).toBe(
      "team:default",
    );

    expect(
      formatWorkspaceDisplayLabel({
        projectName: "paseo-team-collab",
        name: "worktree-a",
        branch: "feat/live",
        workspaceId: "ws_1234567890",
      }),
    ).toBe("paseo-team-collab / feat/live");
    expect(
      formatWorkspaceDisplayLabel({
        projectName: null,
        name: "worktree-a",
        branch: null,
        workspaceId: "ws_1234567890",
      }),
    ).toBe("worktree-a");

    const dupWorkspaces = new Map<string, WorkspaceMetadataLike>([
      [
        "ws_alpha_111111",
        {
          workspaceId: "ws_alpha_111111",
          name: "wt-1",
          projectName: "acme-app",
          branch: "main",
        },
      ],
      [
        "ws_alpha_222222",
        {
          workspaceId: "ws_alpha_222222",
          name: "wt-2",
          projectName: "acme-app",
          branch: "main",
        },
      ],
    ]);
    const folded = foldArchivedAgentsByWorkspace({
      agents: [],
      workspacesById: dupWorkspaces,
      referencedWorkspaceIds: new Set(["ws_alpha_111111", "ws_alpha_222222"]),
    });
    expect(folded.map((g) => g.projectName)).toEqual(["acme-app", "acme-app"]);
    expect(folded.map((g) => g.displayLabel)).toEqual([
      "acme-app / main · 111111",
      "acme-app / main · 222222",
    ]);

    const lifecycle = summarizeMemberBotLifecycle([
      { status: "needs_input", needsReplyThreadCount: 3 },
      { status: "running", needsReplyThreadCount: 1 },
      { status: "idle", needsReplyThreadCount: 0 },
    ]);
    expect(lifecycle.needsReplyBots).toBe(1);
    expect(lifecycle.needsReplyBotCount).toBe(2);
    expect(lifecycle.needsReplyThreadCount).toBe(4);

    expect(BotGraphTopologyModeSchema.parse("live")).toBe("live");
    expect(BotGraphFutureViewModeSchema.parse("office")).toBe("office");
    expect(BotGraphTopologyTruncatedSchema.parse({})).toEqual({
      tasks: false,
      dispatches: false,
      delegations: false,
      triggerRuns: false,
      taskEvents: false,
    });
    expect(OfficeRoomPresenceSchema).toBe(BotGraphOfficePresenceSummarySchema);
    const validPresence = BotGraphOfficePresenceSummarySchema.parse({
      roomKey: "member:bob",
      memberDisplayName: "Bob",
      activeCount: 2,
      blockedCount: 1,
      hasPendingReply: true,
    });
    expect(Object.keys(validPresence).sort()).toEqual([
      "activeCount",
      "blockedCount",
      "hasPendingReply",
      "memberDisplayName",
      "roomKey",
    ]);
    const rejectedExtra = BotGraphOfficePresenceSummarySchema.safeParse({
      roomKey: "member:bob",
      memberDisplayName: "Bob",
      activeCount: 2,
      blockedCount: 1,
      hasPendingReply: true,
      botName: "SHOULD_BE_REJECTED",
      taskTitle: "SECRET_TASK",
    });
    expect(rejectedExtra.success).toBe(false);
    const parsedWithRoomPresence = BotGraphTopologyPayloadSchema.parse({
      hostId: "h1",
      generatedAt: "2026-12-30T00:00:00.000Z",
      roomPresence: [validPresence],
    });
    expect(parsedWithRoomPresence.roomPresence).toEqual([validPresence]);
  });

  it("aggregates folded topology edges by (sourceVisibleId, targetVisibleId, primaryKind, layer) and preserves sourceEdges", () => {
    const edges = [
      {
        edgeKey: "e1",
        kind: "delegation" as const,
        layer: "active" as const,
        fromNodeKey: "thread:a1",
        toNodeKey: "thread:b1",
        count: 2,
        severity: "normal" as const,
        rootTaskIds: ["r1"],
        items: [
          {
            kind: "delegation" as const,
            id: "d1",
            title: "Older",
            status: "completed",
            rootTaskId: "r1",
            createdAt: "2026-12-20T08:00:00.000Z",
          },
        ],
      },
      {
        edgeKey: "e2",
        kind: "delegation" as const,
        layer: "active" as const,
        fromNodeKey: "thread:a2",
        toNodeKey: "thread:b2",
        count: 3,
        severity: "danger" as const,
        rootTaskIds: ["r1", "r2"],
        items: [
          {
            kind: "delegation" as const,
            id: "d1",
            title: "Older dup",
            status: "completed",
            rootTaskId: "r1",
            createdAt: "2026-12-20T08:00:00.000Z",
          },
          {
            kind: "delegation" as const,
            id: "d2",
            title: "Newer",
            status: "waiting_permission",
            rootTaskId: "r2",
            createdAt: "2026-12-20T09:00:00.000Z",
          },
        ],
      },
      // Self-loop after folding must be dropped
      {
        edgeKey: "e_self",
        kind: "thread_task" as const,
        layer: "active" as const,
        fromNodeKey: "thread:a1",
        toNodeKey: "thread:a2",
        count: 1,
        severity: "normal" as const,
        rootTaskIds: [],
        items: [],
      },
      // Unresolvable endpoint must be dropped
      {
        edgeKey: "e_missing",
        kind: "agent_dispatch" as const,
        layer: "active" as const,
        fromNodeKey: "thread:a1",
        toNodeKey: "agent:gone",
        count: 1,
        severity: "normal" as const,
        rootTaskIds: [],
        items: [],
      },
      // Single edge keeps original edgeKey
      {
        edgeKey: "e_single_hist",
        kind: "delegation" as const,
        layer: "history_30d" as const,
        fromNodeKey: "thread:a1",
        toNodeKey: "thread:b1",
        count: 4,
        severity: "normal" as const,
        rootTaskIds: [],
        items: [],
      },
    ];
    const map: Record<string, string> = {
      "thread:a1": "bot:a",
      "thread:a2": "bot:a",
      "thread:b1": "bot:b",
      "thread:b2": "bot:b",
    };
    const aggregated = aggregateFoldedTopologyEdges(edges, (k) => map[k]);
    expect(aggregated).toHaveLength(2);
    const activeAgg = aggregated[0]!;
    expect(activeAgg.edgeKey).toBe("agg:delegation:active:bot:a->bot:b");
    expect(activeAgg.count).toBe(5);
    expect(activeAgg.severity).toBe("danger");
    expect(activeAgg.rootTaskIds.sort()).toEqual(["r1", "r2"]);
    expect(activeAgg.items.map((i) => i.id)).toEqual(["d2", "d1"]);
    expect(activeAgg.sourceEdges).toHaveLength(2);

    const histSingle = aggregated[1]!;
    expect(histSingle.edgeKey).toBe("e_single_hist");
    expect(histSingle.count).toBe(4);
    expect(histSingle.sourceEdges).toHaveLength(1);
  });

  it("collapses parallel folded edges into a single canvas path and computes needs-reply & truncation helpers", () => {
    const payload: BotGraphTopologyPayload = {
      hostId: "h1",
      generatedAt: "2026-12-20T10:00:00.000Z",
      members: [],
      triggers: [],
      bots: [
        {
          nodeKey: "bot:a",
          botId: "a",
          name: "Bot A",
          shortName: "A",
          scope: "team",
          hidden: false,
          teamSlug: null,
          avatar: { kind: "preset", presetId: "conductor", color: "indigo" },
          avatarDataUri: null,
          status: "needs_input",
          activeTaskCount: 0,
          driftAlertTaskCount: 0,
          waitingPermissionCount: 0,
          activeThreadCount: 2,
          needsReplyThreadCount: 2,
          threadSummaries: [],
          extraThreads: [],
          primaryThreadId: null,
          primaryAgentId: null,
          pendingPermissions: [],
          pendingPermissionEntries: [],
          relatedTaskIds: [],
        },
        {
          nodeKey: "bot:b",
          botId: "b",
          name: "Bot B",
          shortName: "B",
          scope: "team",
          hidden: false,
          teamSlug: null,
          avatar: { kind: "preset", presetId: "ops", color: "emerald" },
          avatarDataUri: null,
          status: "running",
          activeTaskCount: 0,
          driftAlertTaskCount: 0,
          waitingPermissionCount: 0,
          activeThreadCount: 2,
          needsReplyThreadCount: 1,
          threadSummaries: [],
          extraThreads: [],
          primaryThreadId: null,
          primaryAgentId: null,
          pendingPermissions: [],
          pendingPermissionEntries: [],
          relatedTaskIds: [],
        },
      ],
      threads: [
        {
          nodeKey: "thread:a1",
          threadId: "a1",
          botId: "a",
          agentId: "ag_a1",
          title: "A1",
          kind: "human",
          triggerSource: "member",
          lifecycleState: "active",
          runtimeStatus: "idle",
          isPrimary: true,
          needsReply: false,
          waitingSince: null,
          waitingDurationMs: null,
          lastActivityAt: "2026-12-20T10:00:00.000Z",
          taskCount: 0,
          outboundCount: 1,
          foldedTaskCount: 0,
          isExpanded: false,
          relatedRootTaskIds: [],
        },
        {
          nodeKey: "thread:a2",
          threadId: "a2",
          botId: "a",
          agentId: "ag_a2",
          title: "A2",
          kind: "human",
          triggerSource: "member",
          lifecycleState: "active",
          runtimeStatus: "idle",
          isPrimary: false,
          needsReply: false,
          waitingSince: null,
          waitingDurationMs: null,
          lastActivityAt: "2026-12-20T10:00:00.000Z",
          taskCount: 0,
          outboundCount: 1,
          foldedTaskCount: 0,
          isExpanded: false,
          relatedRootTaskIds: [],
        },
        {
          nodeKey: "thread:b1",
          threadId: "b1",
          botId: "b",
          agentId: "ag_b1",
          title: "B1",
          kind: "delegation",
          triggerSource: "delegation",
          lifecycleState: "active",
          runtimeStatus: "idle",
          isPrimary: false,
          needsReply: false,
          waitingSince: null,
          waitingDurationMs: null,
          lastActivityAt: "2026-12-20T10:00:00.000Z",
          taskCount: 0,
          outboundCount: 0,
          foldedTaskCount: 0,
          isExpanded: false,
          relatedRootTaskIds: [],
        },
        {
          nodeKey: "thread:b2",
          threadId: "b2",
          botId: "b",
          agentId: "ag_b2",
          title: "B2",
          kind: "delegation",
          triggerSource: "delegation",
          lifecycleState: "active",
          runtimeStatus: "idle",
          isPrimary: false,
          needsReply: false,
          waitingSince: null,
          waitingDurationMs: null,
          lastActivityAt: "2026-12-20T10:00:00.000Z",
          taskCount: 0,
          outboundCount: 0,
          foldedTaskCount: 0,
          isExpanded: false,
          relatedRootTaskIds: [],
        },
      ],
      workspaceGroups: [],
      edges: [
        {
          edgeKey: "del_1",
          kind: "delegation",
          layer: "active",
          fromNodeKey: "thread:a1",
          toNodeKey: "thread:b1",
          count: 1,
          severity: "normal",
          rootTaskIds: ["r1"],
          items: [],
        },
        {
          edgeKey: "del_2",
          kind: "delegation",
          layer: "active",
          fromNodeKey: "thread:a2",
          toNodeKey: "thread:b2",
          count: 1,
          severity: "warning",
          rootTaskIds: ["r2"],
          items: [],
        },
      ],
      rootTaskChoices: [],
    };
    const layout = computeTopologyCanvasLayout(payload, { width: 1040, showHistory30d: false });
    expect(layout.edgePaths).toHaveLength(1);
    expect(layout.edgePaths[0]!.edge.count).toBe(2);
    expect(layout.edgePaths[0]!.edge.severity).toBe("warning");
    expect(layout.edgePaths[0]!.sourceEdges).toHaveLength(2);

    // Fallback when explicit counts are omitted (counts bots with pending threads even when status is preempted by running)
    expect(computeTopologyNeedsReplySummary(payload)).toEqual({ botCount: 2, threadCount: 3 });
    // Explicit PR 1 counters take precedence
    expect(
      computeTopologyNeedsReplySummary({
        ...payload,
        needsReplyBotCount: 2,
        needsReplyThreadCount: 5,
      }),
    ).toEqual({ botCount: 2, threadCount: 5 });

    expect(hasAnyTopologyTruncation(undefined)).toBe(false);
    expect(
      getActiveTopologyTruncationKeys({
        tasks: false,
        dispatches: true,
        delegations: false,
        triggerRuns: true,
        taskEvents: false,
      }),
    ).toEqual(["dispatches", "triggerRuns"]);
  });

  it("formats common cron expressions cleanly, spreads parallel kinds on the same pair, and counts needs_input bots on fallback", () => {
    expect(formatCronHumanReadable("0 9 * * 1-5", "zh")).toBe("工作日 09:00");
    expect(formatCronHumanReadable("0 9 * * 1-5", "en")).toBe("Weekdays 09:00");
    expect(formatCronHumanReadable("30 8 * * *", "zh")).toBe("每天 08:30");
    expect(formatCronHumanReadable("*/15 * * * *", "en")).toBe("Every 15 min");
    expect(formatCronHumanReadable("0 */2 * * *", "zh")).toBe("每 2 小时");
    expect(formatCronHumanReadable("15 */2 * * *", "zh")).toBe("15 */2 * * *");
    expect(formatCronHumanReadable("15 */2 * * *", "en")).toBe("15 */2 * * *");
    expect(formatCronHumanReadable("0 10 * * 0,6", "zh")).toBe("周末 10:00");
    expect(formatCronHumanReadable("0 8 * * 1", "zh")).toBe("每周一 08:00");
    expect(formatCronHumanReadable("0 * * * *", "zh")).toBe("每小时");
    expect(formatCronHumanReadable("0 * * * *", "en")).toBe("Hourly");
    expect(formatCronHumanReadable("0 */2 * * 1-5", "zh")).toBe("工作日每 2 小时");
    expect(formatCronHumanReadable("0 */2 * * 1-5", "en")).toBe("Weekdays every 2 hr");
    expect(formatCronHumanReadable("0 */3 * * 0,6", "zh")).toBe("周末每 3 小时");
    expect(formatCronHumanReadable("0 13,22 * * *", "zh")).toBe("每天 13:00、22:00");
    expect(formatCronHumanReadable("0 13,22 * * *", "en")).toBe("Daily 13:00, 22:00");
    expect(formatCronHumanReadable("every 30m", "zh")).toBe("每 30 分钟");
    expect(formatCronHumanReadable("every 30m", "en")).toBe("Every 30 min");
    expect(formatCronHumanReadable("every 1440m", "zh")).toBe("每 24 小时");
    expect(formatCronHumanReadable("every 1440m", "en")).toBe("Every 24 hr");
    expect(formatCronHumanReadable("0 8 1 * *", "en")).toBe("0 8 1 * *");
    expect(formatCronHumanReadable("0 9-17/2 * * 1,3,5", "zh")).toBe("0 9-17/2 * * 1,3,5");
    expect(formatCronHumanReadable("0 */0x2 * * *", "zh")).toBe("0 */0x2 * * *");
    expect(formatCronHumanReadable("0 */99 * * *", "en")).toBe("0 */99 * * *");
    expect(formatCronHumanReadable("*/60 * * * *", "zh")).toBe("*/60 * * * *");
    expect(formatCronHumanReadable("*/0 * * * *", "en")).toBe("*/0 * * * *");
    expect(formatCronHumanReadable("0 */0 * * *", "zh")).toBe("0 */0 * * *");
    expect(formatCronHumanReadable(null, "zh")).toBeNull();

    // C3: fallback counts visible topology.bots with needs_input or needsReplyThreadCount > 0 even if member summary differs
    const botFallbackSummary = computeTopologyNeedsReplySummary({
      members: [
        {
          nodeKey: "member:alice",
          memberId: "alice",
          name: "Alice",
          activeBotCount: 1,
          lifecycleSummary: {
            totalBots: 1,
            runningBots: 0,
            needsReplyBots: 9,
            waitingPermissionBots: 0,
            errorBots: 0,
            pausedBots: 0,
            idleBots: 0,
          },
        },
      ],
      bots: [
        { status: "needs_input", needsReplyThreadCount: 2 } as BotGraphTopologyPayload["bots"][0],
        { status: "running", needsReplyThreadCount: 1 } as BotGraphTopologyPayload["bots"][0],
      ],
    });
    expect(botFallbackSummary).toEqual({ botCount: 2, threadCount: 3 });

    // C1: two different primaryKind edges sharing (bot:a, bot:b, active) spread deterministically
    const multiKindPayload: BotGraphTopologyPayload = {
      hostId: "h1",
      generatedAt: "2026-12-20T10:00:00.000Z",
      members: [],
      triggers: [],
      bots: [
        {
          nodeKey: "bot:a",
          botId: "a",
          name: "Bot A",
          shortName: "A",
          scope: "team",
          hidden: false,
          teamSlug: null,
          avatar: { kind: "preset", presetId: "conductor", color: "indigo" },
          avatarDataUri: null,
          status: "running",
          activeTaskCount: 0,
          driftAlertTaskCount: 0,
          waitingPermissionCount: 0,
          activeThreadCount: 0,
          needsReplyThreadCount: 0,
          threadSummaries: [],
          extraThreads: [],
          primaryThreadId: null,
          primaryAgentId: null,
          pendingPermissions: [],
          pendingPermissionEntries: [],
          relatedTaskIds: [],
        },
        {
          nodeKey: "bot:b",
          botId: "b",
          name: "Bot B",
          shortName: "B",
          scope: "team",
          hidden: false,
          teamSlug: null,
          avatar: { kind: "preset", presetId: "ops", color: "emerald" },
          avatarDataUri: null,
          status: "running",
          activeTaskCount: 0,
          driftAlertTaskCount: 0,
          waitingPermissionCount: 0,
          activeThreadCount: 0,
          needsReplyThreadCount: 0,
          threadSummaries: [],
          extraThreads: [],
          primaryThreadId: null,
          primaryAgentId: null,
          pendingPermissions: [],
          pendingPermissionEntries: [],
          relatedTaskIds: [],
        },
      ],
      workspaceGroups: [],
      edges: [
        {
          edgeKey: "e_del",
          kind: "delegation",
          layer: "active",
          fromNodeKey: "bot:a",
          toNodeKey: "bot:b",
          count: 2,
          severity: "normal",
          rootTaskIds: [],
          items: [],
        },
        {
          edgeKey: "e_evt",
          kind: "task_event",
          layer: "active",
          fromNodeKey: "bot:a",
          toNodeKey: "bot:b",
          count: 1,
          severity: "warning",
          rootTaskIds: [],
          items: [],
        },
      ],
      rootTaskChoices: [],
    };
    const multiLayout = computeTopologyCanvasLayout(multiKindPayload, {
      width: 1040,
      showHistory30d: false,
    });
    expect(multiLayout.edgePaths).toHaveLength(2);
    expect(multiLayout.edgePaths[0]!.d).not.toBe(multiLayout.edgePaths[1]!.d);
    expect(multiLayout.edgePaths[0]!.midY).not.toBe(multiLayout.edgePaths[1]!.midY);
  });

  it("validates PR-A bare-ID helpers and optional corner-badge / hiddenSummary schemas", () => {
    expect(isBareTopologyId("sch 89415736")).toBe(true);
    expect(isBareTopologyId("task_reconcile:abc")).toBe(true);
    expect(isBareTopologyId("guardrail:budget")).toBe(true);
    expect(isBareTopologyId("Nightly Audit")).toBe(false);
    expect(isBareWorkspaceId("wks_71fdb1b75a6d8425")).toBe(true);
    expect(isBareWorkspaceId("acme-web / main")).toBe(false);

    expect(
      BotGraphUpcomingScheduleSchema.parse({
        id: "sch_morning",
        label: "Morning Check",
        nextRunAt: "2026-12-31T01:00:00.000Z",
        scheduleSummary: "0 1 * * *",
      }),
    ).toEqual({
      id: "sch_morning",
      label: "Morning Check",
      nextRunAt: "2026-12-31T01:00:00.000Z",
      scheduleSummary: "0 1 * * *",
    });
    expect(
      BotGraphOutgoingSummarySchema.parse({
        label: "3 工作区 · 7 代理",
        workspaceCount: 3,
        agentCount: 7,
        blockedCount: 0,
      }),
    ).toMatchObject({ workspaceCount: 3, agentCount: 7, blockedCount: 0 });
    expect(
      BotGraphHiddenSummarySchema.parse({
        omittedTriggers: 20,
        omittedEmptyWorkspaces: 10,
        omittedIdleBots: 2,
      }),
    ).toEqual({ omittedTriggers: 20, omittedEmptyWorkspaces: 10, omittedIdleBots: 2 });
  });

  it("supports PR-C optional thread summary fields with backward compatibility, secret redaction, and strict PR URL validation", () => {
    // Old client payload without any PR-C optional fields parses cleanly
    const legacy = BotGraphBotThreadSummarySchema.parse({
      threadId: "thr_legacy_1",
      botId: "ops",
      agentId: "ag_ops",
      title: "Legacy thread",
      lastActivityAt: "2026-12-30T10:00:00.000Z",
    });
    expect(legacy.originMemberId).toBeUndefined();
    expect(legacy.originBotId).toBeUndefined();
    expect(legacy.edgeKey).toBeUndefined();
    expect(legacy.waitingOnLabel).toBeUndefined();
    expect(legacy.lastReplySnippet).toBeUndefined();
    expect(legacy.relatedPrUrl).toBeUndefined();

    // Canonical edge key format matches live canvas pairKey
    expect(formatLiveTopologyEdgeKey("bot:coo", "bot:ops")).toBe("bot:coo->bot:ops:a");
    expect(formatLiveTopologyEdgeKey("bot:coo", "bot:ops", true)).toBe("bot:coo->bot:ops:h");

    // Secret redaction & safe truncation
    expect(
      sanitizeThreadReplySnippet("auth Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123\nnext line"),
    ).toBe("auth Bearer [REDACTED] next line");
    expect(sanitizeThreadReplySnippet("key=sk-proj-1234567890abcdef1234")).toBe(
      "key=[REDACTED_KEY]",
    );
    expect(sanitizeThreadReplySnippet("gh=ghp_1234567890abcdef1234")).toBe("gh=[REDACTED_TOKEN]");
    expect(sanitizeThreadReplySnippet("aws=AKIAIOSFODNN7EXAMPLE")).toBe("aws=[REDACTED_KEY]");
    expect(
      sanitizeThreadReplySnippet("token=mysecretvalue123 password=pass1234 secret=s3cr3tval"),
    ).toBe("token=[REDACTED] password=[REDACTED] secret=[REDACTED]");
    expect(
      sanitizeThreadReplySnippet(
        "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQE\n-----END RSA PRIVATE KEY-----\ndone",
      ),
    ).toBe("[REDACTED_PRIVATE_KEY] done");

    // Truncation must not leave half of [REDACTED...] or a dangling sensitive prefix
    const padPrefix = "a".repeat(29);
    const truncated = sanitizeThreadReplySnippet(`${padPrefix} Bearer supersecrettoken123`, 40);
    expect(truncated).not.toBeNull();
    expect(truncated!.length).toBeLessThanOrEqual(40);
    expect(truncated).not.toContain("supersecrettoken123");
    expect(truncated).not.toMatch(/\[R(?:E(?:D(?:A(?:C(?:T(?:E(?:D)?)?)?)?)?)?)?$/);
    expect(truncated).not.toMatch(/\bBearer…$/);

    // HIGH-1: >600 char access_token JWT must be redacted completely (zero tail leakage)
    const longJwt = `eyJhbGciOiJSUzI1NiJ9.${"a".repeat(580)}.TAIL_SECRET_XYZ`;
    const redactedLong = sanitizeThreadReplySnippet(`ok access_token=${longJwt} done`, 140);
    expect(redactedLong).toBe("ok access_token=[REDACTED] done");
    expect(redactedLong).not.toContain("TAIL_SECRET_XYZ");
    expect(redactedLong).not.toContain("a".repeat(20));

    // MEDIUM-4: trimEnd before stripping extended sensitive assignment prefixes + optional quote
    const prefixCut1 = sanitizeThreadReplySnippet(
      `${"x".repeat(24)} access_token="secretvalue123"`,
      40,
    );
    expect(prefixCut1).not.toMatch(/access_token=.*…$/i);
    const prefixCut2 = sanitizeThreadReplySnippet(
      `${"x".repeat(22)} client_secret: supersecret`,
      40,
    );
    expect(prefixCut2).not.toMatch(/client_secret:.*…$/i);
    const prefixCut3 = sanitizeThreadReplySnippet(`${"x".repeat(25)} api_key= mysecretval`, 40);
    expect(prefixCut3).not.toMatch(/api_key=.*…$/i);

    // Strict PR URL validation
    expect(sanitizeRelatedPrUrl("https://github.com/acme/web/pull/42")).toBe(
      "https://github.com/acme/web/pull/42",
    );
    expect(sanitizeRelatedPrUrl("http://git.internal.local/acme/api/pulls/7")).toBe(
      "http://git.internal.local/acme/api/pulls/7",
    );
    expect(sanitizeRelatedPrUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeRelatedPrUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeRelatedPrUrl("//github.com/acme/web/pull/42")).toBeNull();
    expect(sanitizeRelatedPrUrl("https://user:pass@github.com/acme/web/pull/42")).toBeNull();
    expect(sanitizeRelatedPrUrl("https://@github.com/acme/web/pull/42")).toBeNull();
    expect(sanitizeRelatedPrUrl("https://github.com/acme/web/pull/42\nEvil")).toBeNull();
    expect(sanitizeRelatedPrUrl("not-a-url")).toBeNull();
    expect(sanitizeRelatedPrUrl("")).toBeNull();
  });

  it("supports PR-E1 optional workspace and agent summary fields with backward compatibility and vbscript URL rejection", () => {
    const legacyAgent = BotGraphTopologyAgentSummarySchema.parse({
      nodeKey: "agent:ag_legacy",
      agentId: "ag_legacy",
      title: "Legacy agent",
    });
    expect(legacyAgent.provider).toBeUndefined();
    expect(legacyAgent.model).toBeUndefined();
    expect(legacyAgent.thinkingOptionId).toBeUndefined();
    expect(legacyAgent.startedAt).toBeUndefined();
    expect(legacyAgent.callerBotId).toBeUndefined();
    expect(legacyAgent.requester).toBeUndefined();
    expect(legacyAgent.sourceThreadId).toBeUndefined();
    expect(legacyAgent.originServerId).toBeUndefined();
    expect(legacyAgent.taskTitle).toBeUndefined();

    const legacyWs = BotGraphTopologyWorkspaceGroupSchema.parse({
      nodeKey: "ws:ws_legacy",
      workspaceId: "ws_legacy",
      name: "legacy-repo",
    });
    expect(legacyWs.hostId).toBeUndefined();
    expect(legacyWs.hostStatus).toBeUndefined();
    expect(legacyWs.callerBotId).toBeUndefined();
    expect(legacyWs.requester).toBeUndefined();
    expect(legacyWs.sourceThreadId).toBeUndefined();
    expect(legacyWs.originServerId).toBeUndefined();
    expect(legacyWs.activeTaskTitle).toBeUndefined();
    expect(legacyWs.activeTurnStartedAt).toBeUndefined();
    expect(legacyWs.provider).toBeUndefined();
    expect(legacyWs.model).toBeUndefined();
    expect(legacyWs.thinkingOptionId).toBeUndefined();
    expect(legacyWs.concurrency).toBeUndefined();
    expect(legacyWs.relatedPrUrl).toBeUndefined();
    expect(legacyWs.prState).toBeUndefined();
    expect(legacyWs.isDirty).toBeUndefined();

    const enrichedWs = BotGraphTopologyWorkspaceGroupSchema.parse({
      nodeKey: "ws:ws_e1",
      workspaceId: "ws_e1",
      name: "platform-hub",
      hostId: "build-node-01",
      hostStatus: "online",
      callerBotId: "acme-cto",
      requester: "CTO",
      sourceThreadId: "thr_src_1",
      originServerId: "mac-studio-01",
      activeTaskTitle: "Enrich workspace card metadata",
      activeTurnStartedAt: "2027-01-01T07:00:00.000Z",
      provider: "antigravity",
      model: "gemini-helium",
      thinkingOptionId: "high",
      concurrency: { running: 2, total: 3, globalRunning: 5 },
      relatedPrUrl: "https://github.com/acme-corp/platform-hub/pull/412",
      prState: "open",
      isDirty: true,
    });
    expect(enrichedWs.hostStatus).toBe("online");
    expect(enrichedWs.concurrency).toEqual({ running: 2, total: 3, globalRunning: 5 });
    expect(enrichedWs.prState).toBe("open");
    expect(enrichedWs.isDirty).toBe(true);

    // Reject vbscript:, relative, and malformed URLs
    expect(sanitizeRelatedPrUrl("vbscript:msgbox(1)")).toBeNull();
    expect(sanitizeRelatedPrUrl("/pull/412")).toBeNull();
    expect(sanitizeRelatedPrUrl("http://")).toBeNull();
  });
});
