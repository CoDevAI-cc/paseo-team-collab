import {
  isBareTopologyId,
  isBareWorkspaceId,
  resolveThreadWaitingDurationMs,
  type BotGraphRootTaskChoice,
  type BotGraphTopologyBotNode,
  type BotGraphTopologyEdge,
  type BotGraphTopologyPayload,
  type BotGraphTopologyWorkspaceGroup,
  type BotGraphUpcomingSchedule,
} from "../shared/contracts.js";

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
  readonly kind: "blocked" | "pending" | "running" | "idle";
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
}

export interface LiveGraphLayout {
  readonly width: number;
  readonly height: number;
  readonly columnCount: 3 | 4;
  readonly columns: readonly LiveGraphColumnHeader[];
  readonly ownerRects: readonly LiveGraphNodeRect[];
  readonly botRects: readonly LiveGraphNodeRect[];
  readonly workspaceRects: readonly LiveGraphNodeRect[];
  readonly edgePaths: readonly LiveGraphEdgePath[];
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

export function formatOutgoingSummaryLabel(
  summary: BotGraphTopologyBotNode["outgoingSummary"],
  formatters: {
    wsAgents(ws: number, agents: number): string;
    agents(agents: number): string;
    blocked(count: number): string;
  },
): string | null {
  if (!summary) return null;
  const ws = typeof summary.workspaceCount === "number" ? summary.workspaceCount : 0;
  const agents = typeof summary.agentCount === "number" ? summary.agentCount : 0;
  const blocked = typeof summary.blockedCount === "number" ? summary.blockedCount : 0;
  if (ws > 0 && agents > 0) {
    return formatters.wsAgents(ws, agents);
  }
  if (blocked > 0) {
    return formatters.blocked(blocked);
  }
  if (agents > 0) {
    return formatters.agents(agents);
  }
  const cleanLabel = sanitizeLiveText(summary.label);
  return cleanLabel || null;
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
    choice.blockedTasks > 0 ||
    (subtree?.blocked ?? 0) > 0 ||
    Boolean(subtree?.stuck)
  ) {
    return "blocked";
  }
  if (choice.status === "done" || choice.status === "cancelled") {
    return "done";
  }
  if ((choice.pendingConfirmTasks ?? 0) > 0 || (choice.subtreePendingRollupTasks ?? 0) > 0) {
    return "pending_confirm";
  }
  if (choice.driftAlertTasks > 0 || progress.isRunsStoppedWithOpenTasks) {
    return "pending_review";
  }
  return "in_progress";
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
      allThreads.find((t) => t.needsReply || t.runtimeStatus === "waiting_permission") ?? null;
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
  if (
    bot.waitingPermissionCount > 0 ||
    bot.status === "waiting_permission" ||
    bot.status === "error" ||
    bot.driftAlertTaskCount > 0
  ) {
    status = {
      kind: "blocked",
      count: Math.max(1, bot.waitingPermissionCount || bot.driftAlertTaskCount),
    };
  } else if ((bot.needsReplyThreadCount ?? 0) > 0 || bot.status === "needs_input") {
    status = {
      kind: "pending",
      count: Math.max(1, bot.needsReplyThreadCount ?? 0),
    };
  } else if (bot.status === "running") {
    status = { kind: "running", count: 1 };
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

function isCoordinatorBotCandidate(
  bot: BotGraphTopologyBotNode,
  visibleBotKeySet: ReadonlySet<string>,
  edges: readonly BotGraphTopologyEdge[],
): boolean {
  let hasOutgoingToBot = false;
  edges.forEach((edge) => {
    if (
      (edge.kind === "delegation" ||
        edge.kind === "cross_bot_task" ||
        edge.kind === "bot_bot_active") &&
      edge.fromNodeKey === bot.nodeKey &&
      visibleBotKeySet.has(edge.toNodeKey) &&
      edge.toNodeKey !== bot.nodeKey
    ) {
      hasOutgoingToBot = true;
    }
  });
  if (hasOutgoingToBot) return true;
  const tag = `${bot.shortName ?? ""} ${bot.botId}`.toLowerCase();
  return /\b(coo|coord|coordinator|conductor|orchestrator)\b/.test(tag);
}

/**
 * Deterministic 4-column (or 3-column if no coordinator) Live canvas layout.
 * Completely decoupled from `edges.length > 120` / `autoFolded`:
 * - Never renders trigger nodes (`liveTriggerNodes === 0`)
 * - Bypasses intermediate column cards with clean curved arcs (e.g. Owner -> OPS)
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

  const visibleBotKeySet = new Set(visibleBots.map((b) => b.nodeKey));
  const coordBots: BotGraphTopologyBotNode[] = [];
  const execBots: BotGraphTopologyBotNode[] = [];

  if (visibleBots.length >= 2) {
    visibleBots.forEach((bot) => {
      if (isCoordinatorBotCandidate(bot, visibleBotKeySet, topology.edges)) {
        coordBots.push(bot);
      } else {
        execBots.push(bot);
      }
    });
  } else {
    visibleBots.forEach((bot) => execBots.push(bot));
  }

  // Keep at least one execution bot so the 4-column layout stays balanced.
  if (coordBots.length > 0 && execBots.length === 0) {
    const moved = coordBots.pop();
    if (moved) execBots.push(moved);
  }

  const hasCoordinator = coordBots.length > 0;
  const columnCount: 3 | 4 = hasCoordinator ? 4 : 3;

  const padX = 20;
  const topY = 44;
  const bottomPad = 32;

  const ownerW = Math.min(126, Math.max(102, Math.round(totalWidth * 0.14)));
  const wsW = Math.min(238, Math.max(188, Math.round(totalWidth * 0.28)));
  const botW = Math.min(176, Math.max(144, Math.round(totalWidth * 0.19)));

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
      { col: 1, role: "exec", x: execX, width: botW },
      { col: 2, role: "ws", x: wsX, width: wsW },
    );
  }

  const ownerH = 66;
  const botH = 74;
  const wsH = 76;
  const gapY = 36;

  // Estimate vertical stage height from largest column
  const ownerCount = Math.max(1, topology.members.length);
  const coordCount = coordBots.length;
  const execCount = execBots.length;
  const wsCount = visibleWorkspaces.length;

  const colHeight = (n: number, h: number) => (n > 0 ? n * h + (n - 1) * gapY : 0);
  const contentHeight = Math.max(
    360,
    colHeight(ownerCount, ownerH),
    colHeight(coordCount, botH),
    colHeight(execCount, botH),
    colHeight(wsCount, wsH) + 32,
  );
  const stageHeight = topY + contentHeight + bottomPad;

  const distributeColumn = (count: number, itemH: number, extraTopOffset = 0): number[] => {
    if (count <= 0) return [];
    const totalItemsH = colHeight(count, itemH);
    const startY =
      topY + extraTopOffset + Math.max(0, Math.round((contentHeight - totalItemsH) / 2));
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

  // Sort execution bots: waiting/attention first so bypass arc curves cleanly above coord
  const sortedExecBots = [...execBots].sort((a, b) => {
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

    const pairKey = `${fromKey}->${toKey}:${isHist ? "h" : "a"}`;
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

  // Compute SVG edge paths, arcing cleanly around intermediate column cards
  const edgePaths: LiveGraphEdgePath[] = [];
  let maxTopShift = 0;
  let maxBottomY = stageHeight;
  let maxRightX = totalWidth;
  const maxColIndex: 2 | 3 = hasCoordinator ? 3 : 2;
  const minArcTopY = 36;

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
    edgePaths.push({
      edgeKey: pairKey,
      fromNodeKey: bucket.fromNodeKey,
      toNodeKey: bucket.toNodeKey,
      count: bucket.count,
      severity: bucket.severity,
      isBypass: false,
      isHistory: bucket.isHistory,
      sourceEdges: bucket.sourceEdges,
      d,
      arrowPoints: buildArrowPoints(endX, endY, c2x, endY),
      midX: (startX + endX) / 2,
      midY: (startY + endY) / 2,
    });
  });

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
    columns,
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
