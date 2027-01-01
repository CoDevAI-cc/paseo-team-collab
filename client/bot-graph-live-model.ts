import {
  formatLiveTopologyEdgeKey,
  inferOrgArchetype,
  isBareTopologyId,
  isBareWorkspaceId,
  isStructuredCoordinatorCandidate,
  resolveThreadWaitingDurationMs,
  traceConnectedChain,
  type BotGraphArchetypeInferenceResult,
  type BotGraphChainTraceResult,
  type BotGraphOrgArchetype,
  type BotGraphRootTaskChoice,
  type BotGraphTopologyBotNode,
  type BotGraphTopologyEdge,
  type BotGraphTopologyPayload,
  type BotGraphTopologyWorkspaceGroup,
  type BotGraphUpcomingSchedule,
} from "../shared/contracts.js";

export type LiveEdgeSemantic = "delegate" | "handoff" | "subagent" | "blocked";

export type LiveBusinessStage =
  | "pending_confirm"
  | "in_progress"
  | "pending_review"
  | "blocked"
  | "done";

const STAGE_URGENCY_RANK: Readonly<Record<LiveBusinessStage, number>> = {
  blocked: 0,
  pending_confirm: 1,
  pending_review: 2,
  in_progress: 3,
  done: 4,
};

export interface LiveRootTaskProgressInfo {
  readonly tasksDone: number;
  readonly tasksTotal: number;
  readonly hasTaskCounts: boolean;
  readonly runsDone: number;
  readonly runsTotal: number;
  readonly runsActive: number;
  readonly hasRunCounts: boolean;
  readonly isRunsStoppedWithOpenTasks: boolean;
  readonly taskPct: number;
}

export interface LiveRootTaskItem {
  readonly choice: BotGraphRootTaskChoice;
  readonly stage: LiveBusinessStage;
  readonly progress: LiveRootTaskProgressInfo;
}

export type LiveP0Kind = "permission" | "error" | "reply" | "review";

export interface LiveP0Item {
  readonly botId: string;
  readonly bot: BotGraphTopologyBotNode;
  readonly botLabel: string;
  readonly kind: LiveP0Kind;
  readonly count: number;
  readonly waitingDurationMs: number | null;
  readonly targetThreadId: string | null;
}

export interface LiveBotStatusBadgeInfo {
  readonly kind:
    | "waiting_permission"
    | "blocked"
    | "pending"
    | "downstream"
    | "upstream"
    | "unread"
    | "running"
    | "idle";
  readonly count: number;
}

export interface LiveBotCornerBadges {
  readonly schedules: readonly BotGraphUpcomingSchedule[];
  readonly firstScheduleTime: string | null;
  readonly extraScheduleCount: number;
  readonly status: LiveBotStatusBadgeInfo;
  readonly outgoingLabel: string | null;
  readonly historyCount: number;
}

export interface LiveWorkspaceStatusInfo {
  readonly totalAgents: number;
  readonly runningCount: number;
  readonly idleCount: number;
  readonly pendingPermissionCount: number;
  readonly failedCount: number;
  readonly state: "running" | "attention" | "idle";
}

export interface LiveGraphNodeRect {
  readonly nodeKey: string;
  readonly kind: "owner" | "bot" | "workspace";
  readonly col: 0 | 1 | 2 | 3;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface LiveGraphEdgePath {
  readonly edgeKey: string;
  readonly fromNodeKey: string;
  readonly toNodeKey: string;
  readonly count: number;
  readonly severity: BotGraphTopologyEdge["severity"];
  readonly semantic: LiveEdgeSemantic;
  readonly isBypass: boolean;
  readonly isHistory: boolean;
  readonly sourceEdges: readonly BotGraphTopologyEdge[];
  readonly d: string;
  readonly arrowPoints: string;
  readonly midX: number;
  readonly midY: number;
}

export interface LiveGraphColumnHeader {
  readonly col: 0 | 1 | 2 | 3;
  readonly role: "owner" | "coord" | "exec" | "ws";
  readonly x: number;
  readonly width: number;
  readonly labelVariant?: "subagents" | "parallel_exec";
}

export interface LiveGraphGroupBox {
  readonly groupKey: string;
  readonly kind: "personal" | "team";
  readonly count: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface LiveChainHighlightResult {
  readonly active: boolean;
  readonly trace: BotGraphChainTraceResult | null;
  readonly highlightedNodeKeys: ReadonlySet<string>;
  readonly highlightedEdgeKeys: ReadonlySet<string>;
  readonly nodeCount: number;
  readonly edgeCount: number;
}

export interface LiveGraphLayout {
  readonly width: number;
  readonly height: number;
  readonly columnCount: 3 | 4;
  readonly archetype: BotGraphOrgArchetype;
  readonly archetypeInfo: BotGraphArchetypeInferenceResult;
  readonly columns: readonly LiveGraphColumnHeader[];
  readonly groupBoxes: readonly LiveGraphGroupBox[];
  readonly ownerRects: readonly LiveGraphNodeRect[];
  readonly botRects: readonly LiveGraphNodeRect[];
  readonly workspaceRects: readonly LiveGraphNodeRect[];
  readonly edgePaths: readonly LiveGraphEdgePath[];
}

export function formatTriggerFallbackReasonLabel(
  reason: string,
  t: (
    key:
      | "botGraph.fallbackReasonRateLimitBackoff"
      | "botGraph.fallbackReasonProviderTimeoutRetry"
      | "botGraph.fallbackReasonRedacted",
  ) => string,
): string {
  const norm = reason.trim().toLowerCase();
  if (norm === "rate_limit_backoff") return t("botGraph.fallbackReasonRateLimitBackoff");
  if (norm === "provider_timeout_retry") return t("botGraph.fallbackReasonProviderTimeoutRetry");
  if (norm === "redacted") return t("botGraph.fallbackReasonRedacted");
  return reason;
}

export function sanitizeLiveText(raw: string | null | undefined): string {
  const clean = typeof raw === "string" ? raw.trim() : "";
  if (!clean) return "";
  if (isBareTopologyId(clean) || isBareWorkspaceId(clean)) {
    return "";
  }
  return clean;
}

export function getBotDisplayShortLabel(
  bot: BotGraphTopologyBotNode,
  fallback: string = "Bot",
): string {
  return sanitizeLiveText(bot.shortName) || sanitizeLiveText(bot.name) || fallback;
}

export type OutgoingSummaryKind = "ws_agents" | "blocked" | "agents" | "active_tasks" | "label";

export interface OutgoingSummaryFormatters {
  wsAgents(ws: number, agents: number): string;
  agents(agents: number): string;
  blocked(count: number): string;
  activeTasks?(count: number): string;
}

const LEGACY_ZH_ACTIVE_TASKS_RE = /^(\d+)\s*进行中任务$/;

export function shouldShowBotSubtitle(
  bot: Pick<BotGraphTopologyBotNode, "name" | "shortName">,
  fallback: string = "Bot",
): boolean {
  const shortLabel = getBotDisplayShortLabel(bot as BotGraphTopologyBotNode, fallback);
  const fullName = sanitizeLiveText(bot.name);
  if (!fullName) return false;
  return fullName.trim().toLowerCase() !== shortLabel.trim().toLowerCase();
}

export function resolveOutgoingSummaryKind(
  summary: BotGraphTopologyBotNode["outgoingSummary"],
): OutgoingSummaryKind | null {
  if (!summary) return null;
  const ws = typeof summary.workspaceCount === "number" ? summary.workspaceCount : 0;
  const agents = typeof summary.agentCount === "number" ? summary.agentCount : 0;
  const blocked = typeof summary.blockedCount === "number" ? summary.blockedCount : 0;
  const activeTasks = typeof summary.activeTaskCount === "number" ? summary.activeTaskCount : 0;
  if (ws > 0 && agents > 0) return "ws_agents";
  if (blocked > 0) return "blocked";
  if (agents > 0) return "agents";
  if (activeTasks > 0) return "active_tasks";
  const cleanLabel = sanitizeLiveText(summary.label);
  if (!cleanLabel) return null;
  if (LEGACY_ZH_ACTIVE_TASKS_RE.test(cleanLabel)) return "active_tasks";
  return "label";
}

export function formatOutgoingSummaryLabel(
  summary: BotGraphTopologyBotNode["outgoingSummary"],
  formatters: OutgoingSummaryFormatters,
): string | null {
  if (!summary) return null;
  const ws = typeof summary.workspaceCount === "number" ? summary.workspaceCount : 0;
  const agents = typeof summary.agentCount === "number" ? summary.agentCount : 0;
  const blocked = typeof summary.blockedCount === "number" ? summary.blockedCount : 0;
  const activeTasks = typeof summary.activeTaskCount === "number" ? summary.activeTaskCount : 0;
  if (ws > 0 && agents > 0) {
    return formatters.wsAgents(ws, agents);
  }
  if (blocked > 0) {
    return formatters.blocked(blocked);
  }
  if (agents > 0) {
    return formatters.agents(agents);
  }
  if (activeTasks > 0 && formatters.activeTasks) {
    return formatters.activeTasks(activeTasks);
  }
  const cleanLabel = sanitizeLiveText(summary.label);
  if (!cleanLabel) return null;
  const legacyActiveMatch = LEGACY_ZH_ACTIVE_TASKS_RE.exec(cleanLabel);
  if (legacyActiveMatch && formatters.activeTasks) {
    return formatters.activeTasks(Number(legacyActiveMatch[1]));
  }
  return cleanLabel;
}

export function computeP1ScrollHintInfo(params: {
  total: number;
  containerHeight: number;
  contentHeight: number;
  avgCardHeight?: number;
  headerHeight?: number;
  cardGap?: number;
  measuredCardHeights?: readonly number[];
  fallbackVisibleCount?: number;
}): { shown: number; total: number } | null {
  const { total, containerHeight, contentHeight } = params;
  if (total <= 1) return null;
  const fallbackVisibleCount = params.fallbackVisibleCount ?? 4;
  if (containerHeight > 0 && contentHeight > 0) {
    if (contentHeight <= containerHeight + 8) return null;
    const headerHeight = params.headerHeight ?? 40;
    const availableHeight = Math.max(0, containerHeight - headerHeight);
    const hasMeasuredArray =
      Array.isArray(params.measuredCardHeights) && params.measuredCardHeights.length > 0;
    if (hasMeasuredArray) {
      const cardGap = params.cardGap ?? 8;
      const validHeights = params.measuredCardHeights!.filter((h) => h > 0);
      const fallbackCardHeight =
        validHeights.length > 0
          ? validHeights.reduce((sum, h) => sum + h, 0) / validHeights.length
          : (params.avgCardHeight ?? 68);
      let usedHeight = 0;
      let visibleCount = 0;
      for (let i = 0; i < total; i += 1) {
        const rawH = params.measuredCardHeights![i];
        const cardH = typeof rawH === "number" && rawH > 0 ? rawH : fallbackCardHeight;
        const nextUsed = visibleCount === 0 ? cardH : usedHeight + cardGap + cardH;
        if (nextUsed <= availableHeight + 2) {
          usedHeight = nextUsed;
          visibleCount += 1;
        } else {
          break;
        }
      }
      const shown = Math.max(1, Math.min(total - 1, visibleCount));
      return { shown, total };
    }
    const usesLegacyAvgCardHeight =
      params.avgCardHeight !== undefined && params.cardGap === undefined;
    const cardGap = usesLegacyAvgCardHeight ? 0 : (params.cardGap ?? 8);
    const cardHeight = params.avgCardHeight ?? 68;
    const stride = Math.max(1, cardHeight + cardGap);
    const rawFit = Math.floor((availableHeight + cardGap + 2) / stride);
    const shown = Math.max(1, Math.min(total - 1, rawFit));
    return { shown, total };
  }
  if (total > fallbackVisibleCount) {
    return { shown: fallbackVisibleCount, total };
  }
  return null;
}

export function computeCubicBezierPoint(
  p0x: number,
  p0y: number,
  p1x: number,
  p1y: number,
  p2x: number,
  p2y: number,
  p3x: number,
  p3y: number,
  t: number,
): { x: number; y: number } {
  const u = 1 - t;
  const tt = t * t;
  const uu = u * u;
  const uuu = uu * u;
  const ttt = tt * t;
  return {
    x: uuu * p0x + 3 * uu * t * p1x + 3 * u * tt * p2x + ttt * p3x,
    y: uuu * p0y + 3 * uu * t * p1y + 3 * u * tt * p2y + ttt * p3y,
  };
}

export function buildRootTaskProgressInfo(
  choice: BotGraphRootTaskChoice,
): LiveRootTaskProgressInfo {
  const subtree = choice.progress?.subtree;
  const exec = choice.progress?.execution;

  let tasksDone = 0;
  let tasksTotal = 0;
  let hasTaskCounts = false;
  if (subtree && subtree.total > 0) {
    tasksTotal = Math.max(0, subtree.effectiveTotal || subtree.total);
    tasksDone = Math.max(0, Math.min(tasksTotal, subtree.done));
    hasTaskCounts = tasksTotal > 0;
  } else if (choice.totalTasks > 0) {
    tasksTotal = Math.max(0, choice.totalTasks);
    tasksDone = Math.max(0, Math.min(tasksTotal, choice.totalTasks - choice.activeTasks));
    hasTaskCounts = true;
  }

  let runsDone = 0;
  let runsActive = 0;
  let runsTotal = 0;
  let hasRunCounts = false;
  if (exec) {
    runsDone = exec.agentTerminal + exec.delegationSettled + exec.handoffSettled;
    runsActive = exec.agentActive + exec.delegationActive + exec.handoffActive;
    runsTotal = runsDone + runsActive;
    hasRunCounts = runsTotal > 0;
  }

  const isRunsStoppedWithOpenTasks =
    hasRunCounts && runsActive === 0 && hasTaskCounts && tasksDone < tasksTotal;
  const taskPct = hasTaskCounts
    ? Math.max(0, Math.min(100, Math.round((tasksDone / tasksTotal) * 100)))
    : 0;

  return {
    tasksDone,
    tasksTotal,
    hasTaskCounts,
    runsDone,
    runsTotal,
    runsActive,
    hasRunCounts,
    isRunsStoppedWithOpenTasks,
    taskPct,
  };
}

export function deriveRootTaskBusinessStage(choice: BotGraphRootTaskChoice): LiveBusinessStage {
  const subtree = choice.progress?.subtree;
  const progress = buildRootTaskProgressInfo(choice);

  if (
    choice.status === "blocked" ||
    String(choice.status) === "failed" ||
    choice.blockedTasks > 0 ||
    (subtree?.blocked ?? 0) > 0 ||
    (subtree?.failed ?? 0) > 0 ||
    Boolean(subtree?.stuck)
  ) {
    return "blocked";
  }
  if (choice.status === "done" || choice.status === "cancelled") {
    return "done";
  }
  if (
    choice.status === "pending" ||
    (choice.pendingConfirmTasks ?? 0) > 0 ||
    (choice.subtreePendingRollupTasks ?? 0) > 0
  ) {
    return "pending_confirm";
  }
  if (
    choice.status === "waiting" ||
    choice.driftAlertTasks > 0 ||
    progress.isRunsStoppedWithOpenTasks
  ) {
    return "pending_review";
  }
  return "in_progress";
}

export function deriveTaskFlowBusinessStage(task: {
  status: string;
  driftState?: string | null;
}): LiveBusinessStage {
  if (task.status === "blocked" || task.status === "failed") return "blocked";
  if (task.status === "done" || task.status === "cancelled") return "done";
  if (task.driftState === "pending_confirm" || task.status === "pending") {
    return "pending_confirm";
  }
  if (task.driftState === "needs_review" || task.status === "waiting") {
    return "pending_review";
  }
  return "in_progress";
}

export function resolveLiveEdgeSemantic(bucket: {
  severity: BotGraphTopologyEdge["severity"];
  isHistory?: boolean;
  sourceEdges: readonly BotGraphTopologyEdge[];
}): LiveEdgeSemantic {
  if (bucket.isHistory) {
    return "delegate";
  }
  const hasBlockedEdge = bucket.sourceEdges.some(
    (edge) =>
      edge.items.some((item) => item.status.trim().toLowerCase() === "blocked") ||
      (edge.severity === "danger" && edge.items.length === 0),
  );
  if (hasBlockedEdge) {
    return "blocked";
  }
  if (bucket.sourceEdges.some((edge) => edge.kind === "handoff")) {
    return "handoff";
  }
  if (
    bucket.sourceEdges.some(
      (edge) =>
        edge.kind === "agent_dispatch" ||
        edge.kind === "bot_agent" ||
        edge.kind === "workspace_link" ||
        edge.kind === "bot_workspace",
    )
  ) {
    return "subagent";
  }
  return "delegate";
}

export function computeLiveChainHighlight(params: {
  layout: Pick<LiveGraphLayout, "ownerRects" | "botRects" | "workspaceRects" | "edgePaths">;
  focusNodeKey?: string | null;
  focusEdgeKey?: string | null;
}): LiveChainHighlightResult {
  const focusNode = params.focusNodeKey?.trim() || null;
  const focusEdge = params.focusEdgeKey?.trim() || null;
  if (!focusNode && !focusEdge) {
    return {
      active: false,
      trace: null,
      highlightedNodeKeys: new Set<string>(),
      highlightedEdgeKeys: new Set<string>(),
      nodeCount: 0,
      edgeCount: 0,
    };
  }

  const allNodes = [
    ...params.layout.ownerRects.map((r) => ({ nodeKey: r.nodeKey })),
    ...params.layout.botRects.map((r) => ({ nodeKey: r.nodeKey })),
    ...params.layout.workspaceRects.map((r) => ({ nodeKey: r.nodeKey })),
  ];
  const focusIsHistoryEdge = focusEdge
    ? params.layout.edgePaths.some((e) => e.edgeKey === focusEdge && e.isHistory)
    : false;
  const candidateEdges = params.layout.edgePaths
    .filter((e) => focusIsHistoryEdge || !e.isHistory)
    .map((e) => ({
      edgeKey: e.edgeKey,
      fromNodeKey: e.fromNodeKey,
      toNodeKey: e.toNodeKey,
      kind: e.semantic,
    }));

  const trace = traceConnectedChain({
    nodes: allNodes,
    edges: candidateEdges,
    startNodeKey: focusNode,
    startEdgeKey: focusNode ? null : focusEdge,
  });

  if (!trace.found) {
    return {
      active: false,
      trace: null,
      highlightedNodeKeys: new Set<string>(),
      highlightedEdgeKeys: new Set<string>(),
      nodeCount: 0,
      edgeCount: 0,
    };
  }

  const highlightedNodeKeys = new Set<string>(trace.allNodeKeys);
  const highlightedEdgeKeys = new Set<string>(trace.allEdgeKeys);
  return {
    active: true,
    trace,
    highlightedNodeKeys,
    highlightedEdgeKeys,
    nodeCount: highlightedNodeKeys.size,
    edgeCount: highlightedEdgeKeys.size,
  };
}

export function sortRootTasksByUrgency(
  choices: readonly BotGraphRootTaskChoice[],
): LiveRootTaskItem[] {
  return choices
    .map((choice) => ({
      choice,
      stage: deriveRootTaskBusinessStage(choice),
      progress: buildRootTaskProgressInfo(choice),
    }))
    .sort((a, b) => {
      const rankDiff = STAGE_URGENCY_RANK[a.stage] - STAGE_URGENCY_RANK[b.stage];
      if (rankDiff !== 0) return rankDiff;
      if (b.choice.blockedTasks !== a.choice.blockedTasks) {
        return b.choice.blockedTasks - a.choice.blockedTasks;
      }
      return b.choice.updatedAt.localeCompare(a.choice.updatedAt);
    });
}

function getEarliestWaitingMs(bot: BotGraphTopologyBotNode, referenceIso?: string): number | null {
  let maxWait: number | null = null;
  const allThreads = [...(bot.threadSummaries ?? []), ...(bot.extraThreads ?? [])];
  allThreads.forEach((thr) => {
    if (thr.kind === "delegation") return;
    if (!thr.needsReply && thr.runtimeStatus !== "needs_input") return;
    const ms = resolveThreadWaitingDurationMs(thr, referenceIso);
    if (ms !== null && (maxWait === null || ms > maxWait)) {
      maxWait = ms;
    }
  });
  return maxWait;
}

export function extractLiveP0Items(topology: BotGraphTopologyPayload): LiveP0Item[] {
  const items: LiveP0Item[] = [];
  topology.bots.forEach((bot) => {
    const waitingPerm = bot.waitingPermissionCount;
    const needsReply = Math.max(
      bot.needsReplyThreadCount ?? 0,
      bot.status === "needs_input" ? 1 : 0,
    );
    const allThreads = [...(bot.threadSummaries ?? []), ...(bot.extraThreads ?? [])];
    const targetThread =
      allThreads.find(
        (t) =>
          (t.needsReply && t.kind !== "delegation") || t.runtimeStatus === "waiting_permission",
      ) ?? null;
    const targetThreadId = targetThread?.threadId ?? bot.primaryThreadId ?? null;
    const waitingDurationMs = getEarliestWaitingMs(bot, topology.generatedAt);
    const botLabel = getBotDisplayShortLabel(bot);

    if (waitingPerm > 0 || bot.status === "waiting_permission") {
      items.push({
        botId: bot.botId,
        bot,
        botLabel,
        kind: "permission",
        count: Math.max(1, waitingPerm),
        waitingDurationMs,
        targetThreadId,
      });
      return;
    }
    if (bot.status === "error") {
      items.push({
        botId: bot.botId,
        bot,
        botLabel,
        kind: "error",
        count: 1,
        waitingDurationMs,
        targetThreadId,
      });
      return;
    }
    if (needsReply > 0) {
      items.push({
        botId: bot.botId,
        bot,
        botLabel,
        kind: "reply",
        count: needsReply,
        waitingDurationMs,
        targetThreadId,
      });
      return;
    }
    if (bot.driftAlertTaskCount > 0) {
      items.push({
        botId: bot.botId,
        bot,
        botLabel,
        kind: "review",
        count: bot.driftAlertTaskCount,
        waitingDurationMs: null,
        targetThreadId,
      });
    }
  });

  const p0Rank: Readonly<Record<LiveP0Kind, number>> = {
    permission: 0,
    error: 1,
    reply: 2,
    review: 3,
  };
  return items.sort((a, b) => {
    const r = p0Rank[a.kind] - p0Rank[b.kind];
    if (r !== 0) return r;
    if (b.count !== a.count) return b.count - a.count;
    return a.botLabel.localeCompare(b.botLabel);
  });
}

function isBareWorkspaceGroup(wsGroup: BotGraphTopologyWorkspaceGroup): boolean {
  if (wsGroup.workspaceId === null) return false;
  const hasMeta = Boolean(wsGroup.projectName?.trim() || wsGroup.branch?.trim());
  const label = (wsGroup.displayLabel ?? wsGroup.name).trim();
  if (!hasMeta && (isBareWorkspaceId(wsGroup.name) || isBareWorkspaceId(label))) {
    return true;
  }
  return isBareWorkspaceId(label);
}

export function filterLiveWorkspaces(workspaceGroups: readonly BotGraphTopologyWorkspaceGroup[]): {
  visible: BotGraphTopologyWorkspaceGroup[];
  omittedCount: number;
} {
  const visible: BotGraphTopologyWorkspaceGroup[] = [];
  let omittedCount = 0;
  workspaceGroups.forEach((wg) => {
    const hasAgents = wg.activeAgents.length > 0;
    const finalLabel = (wg.displayLabel ?? wg.name ?? wg.workspaceId ?? "").trim();
    if (!hasAgents || !finalLabel || isBareWorkspaceGroup(wg)) {
      omittedCount += 1;
      return;
    }
    visible.push(wg);
  });
  return { visible, omittedCount };
}

export function isSilentIdleBot(
  bot: BotGraphTopologyBotNode,
  visibleWorkspaces: readonly BotGraphTopologyWorkspaceGroup[],
): boolean {
  if (bot.status !== "idle") return false;
  if ((bot.needsReplyThreadCount ?? 0) > 0) return false;
  if (bot.waitingPermissionCount > 0) return false;
  if ((bot.blockedByCalleeCount ?? 0) > 0) return false;
  if ((bot.delegationWaitingCount ?? 0) > 0) return false;
  if ((bot.unreadThreadCount ?? 0) > 0) return false;
  if (bot.activeTaskCount > 0) return false;
  if (bot.driftAlertTaskCount > 0) return false;
  return !visibleWorkspaces.some((ws) => ws.activeAgents.some((ag) => ag.ownerBotId === bot.botId));
}

export function computeLiveWorkspaceStatus(
  ws: BotGraphTopologyWorkspaceGroup,
): LiveWorkspaceStatusInfo {
  let runningCount = 0;
  let idleCount = 0;
  let pendingPermissionCount = 0;
  let failedCount = 0;

  ws.activeAgents.forEach((ag) => {
    if (ag.pendingPermissions.length > 0 || ag.runtimeStatus === "waiting_permission") {
      pendingPermissionCount += ag.pendingPermissions.length > 0 ? ag.pendingPermissions.length : 1;
    }
    if (ag.runtimeStatus === "failed") {
      failedCount += 1;
    }
    if (ag.runtimeStatus === "running" || ag.runtimeStatus === "initializing") {
      runningCount += 1;
    } else {
      idleCount += 1;
    }
  });

  let state: LiveWorkspaceStatusInfo["state"] = "idle";
  if (pendingPermissionCount > 0 || failedCount > 0) {
    state = "attention";
  } else if (runningCount > 0) {
    state = "running";
  }

  return {
    totalAgents: ws.activeAgents.length,
    runningCount,
    idleCount,
    pendingPermissionCount,
    failedCount,
    state,
  };
}

export function computeLiveRunningAgentCount(
  visibleWorkspaces: readonly BotGraphTopologyWorkspaceGroup[],
): number {
  let total = 0;
  visibleWorkspaces.forEach((ws) => {
    ws.activeAgents.forEach((ag) => {
      if (ag.runtimeStatus === "running" || ag.runtimeStatus === "initializing") {
        total += 1;
      }
    });
  });
  return total;
}

export function formatScheduleClockBadge(
  iso: string,
  referenceIso?: string | null,
): { hhmm: string; dayOffset: number } {
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) {
    return { hhmm: "--:--", dayOffset: 0 };
  }
  const d = new Date(targetMs);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const hhmm = `${hh}:${mm}`;

  const refMs = referenceIso ? Date.parse(referenceIso) : Date.now();
  if (!Number.isFinite(refMs)) {
    return { hhmm, dayOffset: 0 };
  }
  const refDate = new Date(refMs);
  const startOfRef = new Date(
    refDate.getFullYear(),
    refDate.getMonth(),
    refDate.getDate(),
  ).getTime();
  const startOfTarget = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const dayOffset = Math.max(0, Math.round((startOfTarget - startOfRef) / 86_400_000));
  return { hhmm, dayOffset };
}

export function computeHistoryCountsByBot(
  topology: BotGraphTopologyPayload,
  extraEdges?: readonly BotGraphTopologyEdge[],
): Map<string, number> {
  const counts = new Map<string, number>();
  const allEdges = extraEdges ? [...topology.edges, ...extraEdges] : topology.edges;
  const seenKeys = new Set<string>();
  allEdges.forEach((edge) => {
    const isHist = edge.layer === "history_30d" || edge.kind === "bot_bot_history_30d";
    if (!isHist) return;
    if (seenKeys.has(edge.edgeKey)) return;
    seenKeys.add(edge.edgeKey);
    if (edge.fromNodeKey.startsWith("bot:")) {
      const id = edge.fromNodeKey.slice(4);
      counts.set(id, (counts.get(id) ?? 0) + Math.max(1, edge.count));
    }
    if (edge.toNodeKey.startsWith("bot:")) {
      const id = edge.toNodeKey.slice(4);
      counts.set(id, (counts.get(id) ?? 0) + Math.max(1, edge.count));
    }
  });
  return counts;
}

export function filterCleanUpcomingSchedules(
  schedules: readonly BotGraphUpcomingSchedule[] | undefined,
): BotGraphUpcomingSchedule[] {
  if (!schedules || schedules.length === 0) return [];
  return schedules.filter(
    (s) =>
      !isBareTopologyId(s.id) &&
      !isBareWorkspaceId(s.id) &&
      !isBareTopologyId(s.label) &&
      !isBareWorkspaceId(s.label) &&
      !isBareTopologyId(s.scheduleSummary) &&
      !isBareWorkspaceId(s.scheduleSummary),
  );
}

export function computeLiveBotCornerBadges(params: {
  bot: BotGraphTopologyBotNode;
  historyCount: number;
  referenceIso?: string;
}): LiveBotCornerBadges {
  const { bot, historyCount, referenceIso } = params;
  const schedules = filterCleanUpcomingSchedules(bot.upcomingSchedules);
  const first = schedules[0] ?? null;
  const firstScheduleTime = first
    ? formatScheduleClockBadge(first.nextRunAt, referenceIso).hhmm
    : null;

  let status: LiveBotStatusBadgeInfo;
  if (bot.waitingPermissionCount > 0 || bot.status === "waiting_permission") {
    status = {
      kind: "waiting_permission",
      count: Math.max(1, bot.waitingPermissionCount),
    };
  } else if (bot.status === "error" || bot.driftAlertTaskCount > 0) {
    status = {
      kind: "blocked",
      count: Math.max(1, bot.driftAlertTaskCount),
    };
  } else if ((bot.needsReplyThreadCount ?? 0) > 0 || bot.status === "needs_input") {
    status = {
      kind: "pending",
      count: Math.max(1, bot.needsReplyThreadCount ?? 0),
    };
  } else if (bot.status === "running") {
    status = { kind: "running", count: 1 };
  } else if ((bot.blockedByCalleeCount ?? 0) > 0) {
    status = {
      kind: "downstream",
      count: Math.max(1, bot.blockedByCalleeCount ?? 0),
    };
  } else if ((bot.delegationWaitingCount ?? 0) > 0 || bot.status === "delegation_waiting") {
    status = {
      kind: "upstream",
      count: Math.max(1, bot.delegationWaitingCount ?? 0),
    };
  } else if ((bot.unreadThreadCount ?? 0) > 0 || bot.status === "unread") {
    status = {
      kind: "unread",
      count: Math.max(1, bot.unreadThreadCount ?? 0),
    };
  } else {
    status = { kind: "idle", count: 0 };
  }

  const rawOutLabel = sanitizeLiveText(bot.outgoingSummary?.label);
  return {
    schedules,
    firstScheduleTime,
    extraScheduleCount: Math.max(0, schedules.length - 1),
    status,
    outgoingLabel: rawOutLabel || null,
    historyCount: Math.max(0, historyCount),
  };
}

function buildArrowPoints(tipX: number, tipY: number, fromX: number, fromY: number): string {
  const dx = tipX - fromX;
  const dy = tipY - fromY;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const size = 7;
  const wing = 4;
  const baseX = tipX - ux * size;
  const baseY = tipY - uy * size;
  const leftX = baseX - uy * wing;
  const leftY = baseY + ux * wing;
  const rightX = baseX + uy * wing;
  const rightY = baseY - ux * wing;
  return `${tipX.toFixed(1)},${tipY.toFixed(1)} ${leftX.toFixed(1)},${leftY.toFixed(1)} ${rightX.toFixed(1)},${rightY.toFixed(1)}`;
}

export function buildTopologyNodeToBotResolver(
  topology: Pick<BotGraphTopologyPayload, "bots" | "threads" | "tasks">,
): (nodeKey: string) => string | null {
  const ownerMap = new Map<string, string>();
  topology.bots.forEach((bot) => {
    const botKey = bot.nodeKey.trim();
    if (botKey) {
      ownerMap.set(botKey, botKey);
    }
    (bot.threadSummaries ?? []).forEach((thr) => {
      if (thr.threadId) {
        ownerMap.set(`thread:${thr.threadId}`, botKey);
      }
    });
    (bot.extraThreads ?? []).forEach((thr) => {
      if (thr.threadId) {
        ownerMap.set(`thread:${thr.threadId}`, botKey);
      }
    });
  });
  (topology.threads ?? []).forEach((thr) => {
    const botId = thr.botId.trim();
    if (!botId) return;
    const botKey = botId.startsWith("bot:") ? botId : `bot:${botId}`;
    if (thr.nodeKey) ownerMap.set(thr.nodeKey.trim(), botKey);
    if (thr.threadId) ownerMap.set(`thread:${thr.threadId}`, botKey);
  });
  (topology.tasks ?? []).forEach((task) => {
    const botId = task.ownerBotId.trim();
    if (!botId) return;
    const botKey = botId.startsWith("bot:") ? botId : `bot:${botId}`;
    if (task.nodeKey) ownerMap.set(task.nodeKey.trim(), botKey);
    if (task.taskId) ownerMap.set(`task:${task.taskId}`, botKey);
  });
  return (rawKey: string): string | null => {
    const key = rawKey.trim();
    if (!key) return null;
    return ownerMap.get(key) ?? (key.startsWith("bot:") ? key : null);
  };
}

function isCoordinatorBotCandidate(
  bot: BotGraphTopologyBotNode,
  visibleBotKeySet: ReadonlySet<string>,
  edges: readonly BotGraphTopologyEdge[],
  resolveNodeToBotKey?: (nodeKey: string) => string | null,
): boolean {
  return isStructuredCoordinatorCandidate(bot, visibleBotKeySet, edges, resolveNodeToBotKey);
}

/**
 * Archetype-aware Live canvas layout driven by `inferOrgArchetype`:
 * - `single`: 1 primary bot + subagent/workspace strip (omits coordinator column)
 * - `flat`: omits coordinator column, owner connects straight to parallel assistants
 * - `hub_spoke`: keeps 4 columns (owner -> coordinator -> execution -> workspaces)
 * - `hybrid`: separates personal vs shared-team groups with subtle hairline bands
 * Completely decoupled from `edges.length > 120` / `autoFolded`:
 * - Never renders trigger nodes (`liveTriggerNodes === 0`)
 * - Bypasses intermediate column cards with clean curved arcs
 */
export function computeLiveGraphLayout(params: {
  topology: BotGraphTopologyPayload;
  extraEdges?: readonly BotGraphTopologyEdge[];
  visibleBots: readonly BotGraphTopologyBotNode[];
  visibleWorkspaces: readonly BotGraphTopologyWorkspaceGroup[];
  show30dOverlay: boolean;
  width: number;
}): LiveGraphLayout {
  const { topology, extraEdges, visibleBots, visibleWorkspaces, show30dOverlay } = params;
  const safeWidth = Number.isFinite(params.width) ? params.width : 960;
  const totalWidth = Math.max(760, Math.round(safeWidth));
  const combinedEdges = extraEdges ? [...topology.edges, ...extraEdges] : topology.edges;
  const resolveNodeToBotKey = buildTopologyNodeToBotResolver(topology);

  const archetypeInfo = inferOrgArchetype({
    bots: visibleBots,
    edges: topology.edges,
    threads: topology.threads,
    tasks: topology.tasks,
    resolveNodeToBotKey,
  });
  const archetype = archetypeInfo.archetype;

  const visibleBotKeySet = new Set(visibleBots.map((b) => b.nodeKey));
  const coordBots: BotGraphTopologyBotNode[] = [];
  const execBots: BotGraphTopologyBotNode[] = [];

  if (archetype === "single" || archetype === "flat") {
    visibleBots.forEach((bot) => execBots.push(bot));
  } else if (visibleBots.length >= 2) {
    visibleBots.forEach((bot) => {
      if (isCoordinatorBotCandidate(bot, visibleBotKeySet, topology.edges, resolveNodeToBotKey)) {
        coordBots.push(bot);
      } else {
        execBots.push(bot);
      }
    });
  } else {
    visibleBots.forEach((bot) => execBots.push(bot));
  }

  // Keep at least one execution bot so the layout stays balanced.
  if (coordBots.length > 0 && execBots.length === 0) {
    const moved = coordBots.pop();
    if (moved) execBots.push(moved);
  }

  const hasCoordinator = coordBots.length > 0 && archetype !== "single" && archetype !== "flat";
  const columnCount: 3 | 4 = hasCoordinator ? 4 : 3;

  const padX = 20;
  const topY = archetype === "hybrid" ? 56 : 44;
  const bottomPad = archetype === "hybrid" ? 40 : 32;

  const ownerW = Math.min(136, Math.max(112, Math.round(totalWidth * 0.14)));
  const wsW = Math.min(220, Math.max(182, Math.round(totalWidth * 0.24)));
  const botW = Math.min(196, Math.max(168, Math.round(totalWidth * 0.2)));

  const columns: LiveGraphColumnHeader[] = [];
  let ownerX = padX;
  let coordX = 0;
  let execX = 0;
  let wsX = 0;

  if (columnCount === 4) {
    const remaining = Math.max(84, totalWidth - padX * 2 - ownerW - botW * 2 - wsW);
    const gap = Math.round(remaining / 3);
    ownerX = padX;
    coordX = ownerX + ownerW + gap;
    execX = coordX + botW + gap;
    wsX = totalWidth - padX - wsW;
    columns.push(
      { col: 0, role: "owner", x: ownerX, width: ownerW },
      { col: 1, role: "coord", x: coordX, width: botW },
      { col: 2, role: "exec", x: execX, width: botW },
      { col: 3, role: "ws", x: wsX, width: wsW },
    );
  } else {
    const remaining = Math.max(84, totalWidth - padX * 2 - ownerW - botW - wsW);
    const gap = Math.round(remaining / 2);
    ownerX = padX;
    execX = ownerX + ownerW + gap;
    wsX = totalWidth - padX - wsW;
    columns.push(
      { col: 0, role: "owner", x: ownerX, width: ownerW },
      {
        col: 1,
        role: "exec",
        x: execX,
        width: botW,
        ...(archetype === "flat" ? { labelVariant: "parallel_exec" as const } : {}),
      },
      {
        col: 2,
        role: "ws",
        x: wsX,
        width: wsW,
        ...(archetype === "single" ? { labelVariant: "subagents" as const } : {}),
      },
    );
  }

  const ownerH = 66;
  const botH = 74;
  const wsH = 76;
  const gapY = archetype === "hybrid" ? 42 : 28;
  const hybridGroupGap = 40;
  // Reserve headroom inside each hybrid band: 6px pad + 18px label + 20px gap + 12px top port badge overhang = 56px.
  const hybridBandTopPad = 56;
  const hybridBandBottomPad = 24;

  // Estimate vertical stage height from largest column
  const ownerCount = Math.max(1, topology.members.length);
  const coordCount = coordBots.length;
  const execCount = execBots.length;
  const wsCount = visibleWorkspaces.length;

  const colHeight = (n: number, h: number) => (n > 0 ? n * h + (n - 1) * gapY : 0);
  const personalVisibleBots = visibleBots.filter((b) => b.scope === "personal");
  const teamVisibleBots = visibleBots.filter((b) => b.scope !== "personal");
  const hasHybridScopeSplit =
    archetype === "hybrid" && personalVisibleBots.length > 0 && teamVisibleBots.length > 0;

  const hybridPersonalBandH = hasHybridScopeSplit
    ? hybridBandTopPad +
      colHeight(
        Math.max(
          personalVisibleBots.filter((b) => coordBots.includes(b)).length,
          personalVisibleBots.filter((b) => !coordBots.includes(b)).length,
          1,
        ),
        botH,
      ) +
      hybridBandBottomPad
    : 0;
  const hybridTeamBandH = hasHybridScopeSplit
    ? hybridBandTopPad +
      colHeight(
        Math.max(
          teamVisibleBots.filter((b) => coordBots.includes(b)).length,
          teamVisibleBots.filter((b) => !coordBots.includes(b)).length,
          1,
        ),
        botH,
      ) +
      hybridBandBottomPad
    : 0;

  const contentHeight = Math.max(
    hasHybridScopeSplit ? hybridPersonalBandH + hybridGroupGap + hybridTeamBandH + 24 : 360,
    colHeight(ownerCount, ownerH),
    colHeight(coordCount, botH),
    colHeight(execCount, botH),
    colHeight(wsCount, wsH) + 32,
  );
  const stageHeight = topY + contentHeight + bottomPad;

  const distributeColumn = (count: number, itemH: number, extraTopOffset = 0): number[] => {
    if (count <= 0) return [];
    const totalItemsH = colHeight(count, itemH);
    // Keep columns near the top of the viewport when the workspace column is tall (>540px)
    // so Owner & all active Bots stay visible above the fold on 1280x800 / 1440x900 / 1920x1080.
    const centeredOffset = Math.max(0, Math.round((contentHeight - totalItemsH) / 2));
    const maxViewportAnchor = Math.max(
      0,
      Math.round((Math.min(contentHeight, 540) - totalItemsH) / 2),
    );
    const startY =
      topY + extraTopOffset + (contentHeight > 620 ? maxViewportAnchor : centeredOffset);
    return Array.from({ length: count }, (_, idx) => startY + idx * (itemH + gapY));
  };

  const rectByKey = new Map<string, LiveGraphNodeRect>();
  const ownerRects: LiveGraphNodeRect[] = [];
  const ownerYs = distributeColumn(topology.members.length, ownerH);
  topology.members.forEach((m, idx) => {
    const rect: LiveGraphNodeRect = {
      nodeKey: m.nodeKey,
      kind: "owner",
      col: 0,
      x: ownerX,
      y: ownerYs[idx]!,
      width: ownerW,
      height: ownerH,
    };
    ownerRects.push(rect);
    rectByKey.set(rect.nodeKey, rect);
  });

  const botRects: LiveGraphNodeRect[] = [];
  const groupBoxes: LiveGraphGroupBox[] = [];
  const sortExecList = (list: readonly BotGraphTopologyBotNode[]) =>
    [...list].sort((a, b) => {
      const aUrgent =
        a.waitingPermissionCount > 0 ||
        (a.needsReplyThreadCount ?? 0) > 0 ||
        a.status === "needs_input"
          ? 0
          : 1;
      const bUrgent =
        b.waitingPermissionCount > 0 ||
        (b.needsReplyThreadCount ?? 0) > 0 ||
        b.status === "needs_input"
          ? 0
          : 1;
      if (aUrgent !== bUrgent) return aUrgent - bUrgent;
      return getBotDisplayShortLabel(a).localeCompare(getBotDisplayShortLabel(b));
    });

  const execColIndex: 1 | 2 = hasCoordinator ? 2 : 1;

  if (hasHybridScopeSplit) {
    const personalTopY = topY + 12;
    const teamTopY = personalTopY + hybridPersonalBandH + hybridGroupGap;
    const bandX = (hasCoordinator ? coordX : execX) - 18;
    const bandRight = execX + botW + 18;
    const bandW = Math.max(botW + 36, bandRight - bandX);

    const placeBand = (
      kind: "personal" | "team",
      bandBots: readonly BotGraphTopologyBotNode[],
      bandTop: number,
      bandH: number,
    ) => {
      const bandCoords = bandBots.filter((b) => coordBots.includes(b));
      const bandExecs = sortExecList(bandBots.filter((b) => !coordBots.includes(b)));

      const placeSubCol = (items: readonly BotGraphTopologyBotNode[], col: 1 | 2, xPos: number) => {
        if (items.length === 0) return;
        const innerH = colHeight(items.length, botH);
        const availableH = bandH - hybridBandTopPad - hybridBandBottomPad;
        const startY =
          bandTop + hybridBandTopPad + Math.max(0, Math.round((availableH - innerH) / 2));
        items.forEach((b, idx) => {
          const rect: LiveGraphNodeRect = {
            nodeKey: b.nodeKey,
            kind: "bot",
            col,
            x: xPos,
            y: startY + idx * (botH + gapY),
            width: botW,
            height: botH,
          };
          botRects.push(rect);
          rectByKey.set(rect.nodeKey, rect);
        });
      };

      if (hasCoordinator) {
        placeSubCol(bandCoords, 1, coordX);
      }
      placeSubCol(bandExecs, execColIndex, execX);

      groupBoxes.push({
        groupKey: `group:${kind}`,
        kind,
        count: bandBots.length,
        x: bandX,
        y: bandTop,
        width: bandW,
        height: bandH,
      });
    };

    placeBand("personal", personalVisibleBots, personalTopY, hybridPersonalBandH);
    placeBand("team", teamVisibleBots, teamTopY, hybridTeamBandH);
  } else {
    if (hasCoordinator) {
      const coordYs = distributeColumn(coordBots.length, botH);
      coordBots.forEach((b, idx) => {
        const rect: LiveGraphNodeRect = {
          nodeKey: b.nodeKey,
          kind: "bot",
          col: 1,
          x: coordX,
          y: coordYs[idx]!,
          width: botW,
          height: botH,
        };
        botRects.push(rect);
        rectByKey.set(rect.nodeKey, rect);
      });
    }

    const sortedExecBots = sortExecList(execBots);
    const execYs = distributeColumn(sortedExecBots.length, botH);
    sortedExecBots.forEach((b, idx) => {
      const rect: LiveGraphNodeRect = {
        nodeKey: b.nodeKey,
        kind: "bot",
        col: execColIndex,
        x: execX,
        y: execYs[idx]!,
        width: botW,
        height: botH,
      };
      botRects.push(rect);
      rectByKey.set(rect.nodeKey, rect);
    });
  }

  const wsColIndex: 2 | 3 = hasCoordinator ? 3 : 2;
  const workspaceRects: LiveGraphNodeRect[] = [];
  const wsYs = distributeColumn(visibleWorkspaces.length, wsH);
  visibleWorkspaces.forEach((ws, idx) => {
    const rect: LiveGraphNodeRect = {
      nodeKey: ws.nodeKey,
      kind: "workspace",
      col: wsColIndex,
      x: wsX,
      y: wsYs[idx]!,
      width: wsW,
      height: wsH,
    };
    workspaceRects.push(rect);
    rectByKey.set(rect.nodeKey, rect);
  });

  // Map thread/agent/task node keys back to visible Live card keys
  const ownerBotKeyByNodeKey = new Map<string, string>();
  topology.bots.forEach((b) => {
    (b.threadSummaries ?? []).forEach((t) =>
      ownerBotKeyByNodeKey.set(`thread:${t.threadId}`, b.nodeKey),
    );
    (b.extraThreads ?? []).forEach((t) =>
      ownerBotKeyByNodeKey.set(`thread:${t.threadId}`, b.nodeKey),
    );
  });
  (topology.threads ?? []).forEach((t) => ownerBotKeyByNodeKey.set(t.nodeKey, `bot:${t.botId}`));
  (topology.tasks ?? []).forEach((t) => ownerBotKeyByNodeKey.set(t.nodeKey, `bot:${t.ownerBotId}`));
  visibleWorkspaces.forEach((ws) => {
    ws.activeAgents.forEach((ag) => ownerBotKeyByNodeKey.set(ag.nodeKey, ws.nodeKey));
  });

  const resolveLiveNodeKey = (rawKey: string): string | null => {
    if (rectByKey.has(rawKey)) return rawKey;
    const mapped = ownerBotKeyByNodeKey.get(rawKey);
    if (mapped && rectByKey.has(mapped)) return mapped;
    return null;
  };

  // Aggregate edges strictly between visible Live nodes (skip trigger edges & self-loops)
  const bucketMap = new Map<
    string,
    {
      fromNodeKey: string;
      toNodeKey: string;
      count: number;
      severity: BotGraphTopologyEdge["severity"];
      isHistory: boolean;
      sourceEdges: BotGraphTopologyEdge[];
    }
  >();

  const sevRank = (s: BotGraphTopologyEdge["severity"]): number => {
    if (s === "danger") return 2;
    if (s === "warning") return 1;
    return 0;
  };

  const seenEdgeKeys = new Set<string>();
  combinedEdges.forEach((edge) => {
    if (seenEdgeKeys.has(edge.edgeKey)) return;
    seenEdgeKeys.add(edge.edgeKey);
    if (
      edge.kind === "trigger_bot" ||
      edge.kind === "trigger_thread" ||
      edge.fromNodeKey.startsWith("trig:")
    ) {
      return;
    }
    const isHist = edge.layer === "history_30d" || edge.kind === "bot_bot_history_30d";
    if (isHist && !show30dOverlay) return;

    const fromKey = resolveLiveNodeKey(edge.fromNodeKey);
    const toKey = resolveLiveNodeKey(edge.toNodeKey);
    if (!fromKey || !toKey || fromKey === toKey) return;

    const pairKey = formatLiveTopologyEdgeKey(fromKey, toKey, isHist);
    const existing = bucketMap.get(pairKey);
    if (existing) {
      existing.count += Math.max(1, edge.count);
      existing.sourceEdges.push(edge);
      if (sevRank(edge.severity) > sevRank(existing.severity)) {
        existing.severity = edge.severity;
      }
    } else {
      bucketMap.set(pairKey, {
        fromNodeKey: fromKey,
        toNodeKey: toKey,
        count: Math.max(1, edge.count),
        severity: isHist ? "normal" : edge.severity,
        isHistory: isHist,
        sourceEdges: [edge],
      });
    }
  });

  // Pre-compute sibling counts for adjacent edges sharing the same source so capsules stagger cleanly
  const adjacentSiblingGroups = new Map<string, Array<{ pairKey: string; targetY: number }>>();
  bucketMap.forEach((bucket, pairKey) => {
    const fromRect = rectByKey.get(bucket.fromNodeKey)!;
    const toRect = rectByKey.get(bucket.toNodeKey)!;
    const colSpan = Math.abs(toRect.col - fromRect.col);
    if (colSpan !== 1) return;
    const groupKey = `${bucket.fromNodeKey}->col:${toRect.col}`;
    const list = adjacentSiblingGroups.get(groupKey) ?? [];
    list.push({ pairKey, targetY: toRect.y + toRect.height / 2 });
    adjacentSiblingGroups.set(groupKey, list);
  });
  const staggeredTByPairKey = new Map<string, number>();
  adjacentSiblingGroups.forEach((entries) => {
    if (entries.length < 2) return;
    entries.sort((a, b) => a.targetY - b.targetY || a.pairKey.localeCompare(b.pairKey));
    const n = entries.length;
    entries.forEach((entry, idx) => {
      // Spread along [0.60 .. 0.40] for top-to-bottom fan-out so adjacent capsules stay separated
      const ratio = n === 1 ? 0.5 : idx / (n - 1);
      const t = 0.6 - ratio * 0.2;
      staggeredTByPairKey.set(entry.pairKey, t);
    });
  });

  // Compute SVG edge paths, arcing cleanly around intermediate column cards
  const edgePaths: LiveGraphEdgePath[] = [];
  const adjacentBezierMeta = new Map<
    string,
    {
      index: number;
      startX: number;
      startY: number;
      c1x: number;
      c2x: number;
      endX: number;
      endY: number;
      minX: number;
      maxX: number;
      colKey: string;
      slopeSign: number;
    }
  >();
  let maxTopShift = 0;
  let maxBottomY = stageHeight;
  let maxRightX = totalWidth;
  const maxColIndex: 2 | 3 = hasCoordinator ? 3 : 2;
  const minArcTopY = 36;
  const minEdgeCapClearance = 22;

  bucketMap.forEach((bucket, pairKey) => {
    const fromRect = rectByKey.get(bucket.fromNodeKey)!;
    const toRect = rectByKey.get(bucket.toNodeKey)!;
    const forward = fromRect.col <= toRect.col;
    const colSpan = Math.abs(toRect.col - fromRect.col);
    const isBypass = colSpan >= 2;

    if (fromRect.col === toRect.col) {
      const curveLeft = fromRect.col === maxColIndex;
      const startX = curveLeft ? fromRect.x : fromRect.x + fromRect.width;
      const startY = fromRect.y + fromRect.height / 2;
      const endX = curveLeft ? toRect.x : toRect.x + toRect.width;
      const endY = toRect.y + toRect.height / 2;
      const ctrlX = curveLeft ? Math.min(startX, endX) - 46 : Math.max(startX, endX) + 46;
      if (!curveLeft) {
        maxRightX = Math.max(maxRightX, ctrlX + 24);
      }
      const d = `M ${startX} ${startY} C ${ctrlX} ${startY}, ${ctrlX} ${endY}, ${endX} ${endY}`;
      const midY = (startY + endY) / 2;
      maxBottomY = Math.max(maxBottomY, startY + 24, endY + 24, midY + 28);
      edgePaths.push({
        edgeKey: pairKey,
        fromNodeKey: bucket.fromNodeKey,
        toNodeKey: bucket.toNodeKey,
        count: bucket.count,
        severity: bucket.severity,
        semantic: resolveLiveEdgeSemantic(bucket),
        isBypass: false,
        isHistory: bucket.isHistory,
        sourceEdges: bucket.sourceEdges,
        d,
        arrowPoints: buildArrowPoints(endX, endY, ctrlX, endY),
        midX: 0.125 * startX + 0.75 * ctrlX + 0.125 * endX,
        midY,
      });
      return;
    }

    if (isBypass) {
      // Curved bypass arc clearing every intermediate column card's corner badges
      const startX = fromRect.x + Math.round(fromRect.width * 0.52);
      const endX = forward ? toRect.x : toRect.x + toRect.width;
      const endY = toRect.y + Math.round(toRect.height * 0.5);

      const middleRects = [...ownerRects, ...botRects, ...workspaceRects].filter((r) =>
        forward
          ? r.col > fromRect.col && r.col < toRect.col
          : r.col < fromRect.col && r.col > toRect.col,
      );
      const goAbove =
        middleRects.length === 0 ||
        toRect.y + toRect.height / 2 <=
          middleRects.reduce((s, r) => s + r.y + r.height / 2, 0) / middleRects.length;

      let startY: number;
      let ctrlY: number;
      if (goAbove) {
        startY = fromRect.y;
        const minMidY = middleRects.reduce((m, r) => Math.min(m, r.y), toRect.y);
        ctrlY = Math.min(startY - 64, minMidY - 76, endY - 40);
        if (ctrlY < minArcTopY) {
          maxTopShift = Math.max(maxTopShift, minArcTopY - ctrlY);
        }
      } else {
        startY = fromRect.y + fromRect.height;
        const maxMidY = middleRects.reduce(
          (m, r) => Math.max(m, r.y + r.height),
          toRect.y + toRect.height,
        );
        ctrlY = Math.max(startY + 64, maxMidY + 76, endY + 40);
      }
      const ctrlX = startX + (endX - startX) * 0.36;
      const d = `M ${startX} ${startY} Q ${ctrlX} ${ctrlY}, ${endX} ${endY}`;
      const midX = 0.25 * startX + 0.5 * ctrlX + 0.25 * endX;
      const midY = 0.25 * startY + 0.5 * ctrlY + 0.25 * endY;
      maxBottomY = Math.max(maxBottomY, startY + 24, ctrlY + 24, endY + 24, midY + 28);
      edgePaths.push({
        edgeKey: pairKey,
        fromNodeKey: bucket.fromNodeKey,
        toNodeKey: bucket.toNodeKey,
        count: bucket.count,
        severity: bucket.severity,
        semantic: resolveLiveEdgeSemantic(bucket),
        isBypass: true,
        isHistory: bucket.isHistory,
        sourceEdges: bucket.sourceEdges,
        d,
        arrowPoints: buildArrowPoints(endX, endY, ctrlX, ctrlY),
        midX,
        midY,
      });
      return;
    }

    const startX = forward ? fromRect.x + fromRect.width : fromRect.x;
    const startY = fromRect.y + Math.round(fromRect.height / 2);
    const endX = forward ? toRect.x : toRect.x + toRect.width;
    const endY = toRect.y + Math.round(toRect.height / 2);
    const dx = Math.abs(endX - startX);
    const dir = forward ? 1 : -1;
    const c1x = startX + dir * Math.max(24, dx * 0.45);
    const c2x = endX - dir * Math.max(24, dx * 0.45);
    const d = `M ${startX} ${startY} C ${c1x} ${startY}, ${c2x} ${endY}, ${endX} ${endY}`;
    const bezierT = staggeredTByPairKey.get(pairKey) ?? 0.5;
    const pt = computeCubicBezierPoint(startX, startY, c1x, startY, c2x, endY, endX, endY, bezierT);
    const minX = Math.min(startX, endX) + minEdgeCapClearance;
    const maxX = Math.max(startX, endX) - minEdgeCapClearance;
    const safeMidX = minX <= maxX ? Math.min(maxX, Math.max(minX, pt.x)) : (startX + endX) / 2;
    const edgeIndex = edgePaths.length;
    adjacentBezierMeta.set(pairKey, {
      index: edgeIndex,
      startX,
      startY,
      c1x,
      c2x,
      endX,
      endY,
      minX,
      maxX,
      colKey: `${fromRect.col}->${toRect.col}`,
      slopeSign: endY - startY,
    });
    edgePaths.push({
      edgeKey: pairKey,
      fromNodeKey: bucket.fromNodeKey,
      toNodeKey: bucket.toNodeKey,
      count: bucket.count,
      severity: bucket.severity,
      semantic: resolveLiveEdgeSemantic(bucket),
      isBypass: false,
      isHistory: bucket.isHistory,
      sourceEdges: bucket.sourceEdges,
      d,
      arrowPoints: buildArrowPoints(endX, endY, c2x, endY),
      midX: safeMidX,
      midY: pt.y,
    });
  });

  // Resolve crossing edges & nearby capsule collisions deterministically (e.g. flat diagonal crossings)
  const resolvedCaps = edgePaths.map((ep) => ({ x: ep.midX, y: ep.midY }));
  const metaList = Array.from(adjacentBezierMeta.values());
  const staggeredCrossing = new Set<number>();
  for (let i = 0; i < metaList.length; i += 1) {
    const a = metaList[i]!;
    for (let j = i + 1; j < metaList.length; j += 1) {
      const b = metaList[j]!;
      if (a.colKey !== b.colKey) continue;
      const startDiff = a.startY - b.startY;
      const endDiff = a.endY - b.endY;
      const crosses = startDiff !== 0 && endDiff !== 0 && startDiff * endDiff < 0;
      const closeMid =
        Math.abs(resolvedCaps[a.index]!.x - resolvedCaps[b.index]!.x) < 30 &&
        Math.abs(resolvedCaps[a.index]!.y - resolvedCaps[b.index]!.y) < 24;
      if (!crosses && !closeMid) continue;
      const upper = a.startY <= b.startY ? a : b;
      const lower = upper === a ? b : a;
      if (!staggeredCrossing.has(upper.index)) {
        const ptUpper = computeCubicBezierPoint(
          upper.startX,
          upper.startY,
          upper.c1x,
          upper.startY,
          upper.c2x,
          upper.endY,
          upper.endX,
          upper.endY,
          0.32,
        );
        resolvedCaps[upper.index] = {
          x:
            upper.minX <= upper.maxX
              ? Math.min(upper.maxX, Math.max(upper.minX, ptUpper.x))
              : ptUpper.x,
          y: ptUpper.y,
        };
        staggeredCrossing.add(upper.index);
      }
      if (!staggeredCrossing.has(lower.index)) {
        const ptLower = computeCubicBezierPoint(
          lower.startX,
          lower.startY,
          lower.c1x,
          lower.startY,
          lower.c2x,
          lower.endY,
          lower.endX,
          lower.endY,
          0.68,
        );
        resolvedCaps[lower.index] = {
          x:
            lower.minX <= lower.maxX
              ? Math.min(lower.maxX, Math.max(lower.minX, ptLower.x))
              : ptLower.x,
          y: ptLower.y,
        };
        staggeredCrossing.add(lower.index);
      }
    }
  }
  // Final light nudge pass so no two edge count capsules overlap
  const capMinDx = 28;
  const capMinDy = 22;
  for (let i = 0; i < resolvedCaps.length; i += 1) {
    for (let j = i + 1; j < resolvedCaps.length; j += 1) {
      const ca = resolvedCaps[i]!;
      const cb = resolvedCaps[j]!;
      const dx = cb.x - ca.x;
      const dy = cb.y - ca.y;
      if (Math.abs(dx) < capMinDx && Math.abs(dy) < capMinDy) {
        const pushY = Math.ceil((capMinDy - Math.abs(dy)) / 2) + 2;
        if (dy >= 0) {
          ca.y = Math.max(12, ca.y - pushY);
          cb.y += pushY;
        } else {
          ca.y += pushY;
          cb.y = Math.max(12, cb.y - pushY);
        }
        maxBottomY = Math.max(maxBottomY, ca.y + 24, cb.y + 24);
      }
    }
  }
  for (let i = 0; i < edgePaths.length; i += 1) {
    edgePaths[i] = {
      ...edgePaths[i]!,
      midX: resolvedCaps[i]!.x,
      midY: resolvedCaps[i]!.y,
    };
  }

  // Shift every rect and SVG path down uniformly when a top bypass arc needs extra headroom
  const shiftRect = (r: LiveGraphNodeRect): LiveGraphNodeRect =>
    maxTopShift > 0 ? { ...r, y: r.y + maxTopShift } : r;
  const shiftPathD = (d: string): string => {
    if (maxTopShift <= 0) return d;
    const segments = d.match(/[MQC]\s+[^MQC]+/g);
    if (!segments) return d;
    return segments
      .map((seg) => {
        const cmd = seg[0]!;
        const rest = seg.slice(1).trim();
        const shiftedPairs = rest.split(/\s*,\s*/).map((pair) => {
          const parts = pair.trim().split(/\s+/);
          if (parts.length !== 2) return pair.trim();
          const y = Number(parts[1]);
          return `${parts[0]} ${Number.isFinite(y) ? y + maxTopShift : parts[1]}`;
        });
        return `${cmd} ${shiftedPairs.join(", ")}`;
      })
      .join(" ");
  };
  const shiftArrow = (pts: string): string => {
    if (maxTopShift <= 0) return pts;
    return pts
      .split(/\s+/)
      .map((pt) => {
        const [px, py] = pt.split(",");
        const y = Number(py);
        return `${px},${Number.isFinite(y) ? (y + maxTopShift).toFixed(1) : py}`;
      })
      .join(" ");
  };

  return {
    width: Math.max(totalWidth, Math.round(maxRightX)),
    height: Math.max(stageHeight, Math.ceil(maxBottomY)) + maxTopShift,
    columnCount,
    archetype,
    archetypeInfo,
    columns,
    groupBoxes: groupBoxes.map((gb) => (maxTopShift > 0 ? { ...gb, y: gb.y + maxTopShift } : gb)),
    ownerRects: ownerRects.map(shiftRect),
    botRects: botRects.map(shiftRect),
    workspaceRects: workspaceRects.map(shiftRect),
    edgePaths: edgePaths.map((ep) =>
      maxTopShift > 0
        ? {
            ...ep,
            d: shiftPathD(ep.d),
            arrowPoints: shiftArrow(ep.arrowPoints),
            midY: ep.midY + maxTopShift,
          }
        : ep,
    ),
  };
}
