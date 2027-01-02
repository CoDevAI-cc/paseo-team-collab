import {
  BOT_GRAPH_LIVE_WS_MAX_DIRECT_DISPATCH_ROWS,
  formatLiveTopologyEdgeKey,
  formatTaskDurationCompact,
  inferOrgArchetype,
  isBareTopologyId,
  isBareWorkspaceId,
  isStructuredCoordinatorCandidate,
  resolveThreadWaitingDurationMs,
  traceConnectedChain,
  type BotGraphArchetypeInferenceResult,
  type BotGraphChainTraceResult,
  type BotGraphHostStatus,
  type BotGraphOrgArchetype,
  type BotGraphRecentDispatch,
  type BotGraphRootTaskChoice,
  type BotGraphTopologyBotNode,
  type BotGraphTopologyEdge,
  type BotGraphTopologyPayload,
  type BotGraphTopologyWorkspaceGroup,
  type BotGraphUpcomingSchedule,
  type BotGraphWorkspacePrState,
} from "../shared/contracts.js";

export type LiveEdgeSemantic = "delegate" | "handoff" | "subagent" | "blocked";

export const LIVE_NODE_PORT_BADGE_HEIGHT = 18;
export const LIVE_NODE_PORT_BADGE_INSET_X = 6;
export const LIVE_NODE_PORT_BADGE_OVERHANG_Y = 9;
export const LIVE_NODE_HIST_BADGE_MAX_WIDTH = 58;
export const LIVE_EDGE_CAP_MIN_WIDTH = 26;
export const LIVE_EDGE_CAP_HEIGHT = 20;
export const LIVE_EDGE_CAP_MIN_GAP_Y = 8;
export const LIVE_CANVAS_ZOOM_MIN = 0.5;
export const LIVE_CANVAS_ZOOM_MAX = 2.0;
export const LIVE_CANVAS_ZOOM_STEP = 0.15;
export const LIVE_GRAPH_COL_HEADER_TOP = 12;
export const LIVE_GRAPH_PAD_X = 14;
export const LIVE_GRAPH_OWNER_MIN_W = 96;
export const LIVE_GRAPH_BOT_MIN_W = 196;
export const LIVE_GRAPH_WS_MIN_W = 182;
export const LIVE_GRAPH_COL_MIN_GAP = 58;
export const LIVE_GRAPH_MIN_WIDTH_3COL =
  LIVE_GRAPH_PAD_X * 2 +
  LIVE_GRAPH_OWNER_MIN_W +
  LIVE_GRAPH_BOT_MIN_W +
  LIVE_GRAPH_WS_MIN_W +
  LIVE_GRAPH_COL_MIN_GAP * 2;
export const LIVE_GRAPH_MIN_WIDTH_4COL =
  LIVE_GRAPH_PAD_X * 2 +
  LIVE_GRAPH_OWNER_MIN_W +
  LIVE_GRAPH_BOT_MIN_W * 2 +
  LIVE_GRAPH_WS_MIN_W +
  LIVE_GRAPH_COL_MIN_GAP * 3;
export const LIVE_ANOMALY_WAITING_THRESHOLD_MS = 48 * 60 * 60 * 1000;

export type LiveWorkspaceDirectDispatchStatus =
  | "running"
  | "waiting_permission"
  | "completed"
  | "failed"
  | "aborted"
  | "closed"
  | "idle";

export interface LiveWorkspaceDirectDispatchRow {
  readonly key: string;
  readonly dispatchId: string | null;
  readonly targetAgentId: string;
  readonly title: string;
  readonly status: LiveWorkspaceDirectDispatchStatus;
  readonly sourceBotId: string | null;
  readonly sourceBotLabel: string | null;
  readonly timestamp: string | null;
}

export interface LiveWorkspaceDirectDispatchPreview {
  readonly rows: readonly LiveWorkspaceDirectDispatchRow[];
  readonly overflowCount: number;
  readonly totalCount: number;
  readonly primaryBotId: string | null;
}

export function getBotDirectDispatchCounts(
  bot: Pick<
    BotGraphTopologyBotNode,
    "recentDispatches" | "recentDispatchesTotal" | "runningDispatchCount"
  >,
): { items: readonly BotGraphRecentDispatch[]; total: number; running: number } {
  const items = bot.recentDispatches ?? [];
  const total = Math.max(
    typeof bot.recentDispatchesTotal === "number" && Number.isFinite(bot.recentDispatchesTotal)
      ? Math.max(0, Math.floor(bot.recentDispatchesTotal))
      : 0,
    items.length,
  );
  const runningFromItems = items.filter((d) => d.status === "running").length;
  const running =
    typeof bot.runningDispatchCount === "number" && Number.isFinite(bot.runningDispatchCount)
      ? Math.max(0, Math.floor(bot.runningDispatchCount))
      : runningFromItems;
  return { items, total, running };
}

function rankDirectDispatchStatus(status: LiveWorkspaceDirectDispatchStatus): number {
  if (status === "running") return 0;
  if (status === "waiting_permission") return 1;
  if (status === "failed") return 2;
  if (status === "aborted") return 3;
  if (status === "completed") return 4;
  if (status === "closed") return 5;
  return 6;
}

function mapAgentStatusToDirectDispatchStatus(
  rawStatus: string,
  hasPendingPermissions: boolean,
): LiveWorkspaceDirectDispatchStatus {
  if (hasPendingPermissions || rawStatus === "waiting_permission") return "waiting_permission";
  if (rawStatus === "running" || rawStatus === "initializing") return "running";
  if (rawStatus === "failed" || rawStatus === "error") return "failed";
  if (rawStatus === "aborted" || rawStatus === "canceled" || rawStatus === "cancelled") {
    return "aborted";
  }
  if (rawStatus === "completed") return "completed";
  if (rawStatus === "closed" || rawStatus === "archived") return "closed";
  return "idle";
}

function toTimestampMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function selectWorkspaceDirectDispatchRows(
  workspace: Pick<BotGraphTopologyWorkspaceGroup, "workspaceId" | "ownerId" | "activeAgents">,
  bots: readonly BotGraphTopologyBotNode[],
  maxRows: number = BOT_GRAPH_LIVE_WS_MAX_DIRECT_DISPATCH_ROWS,
): LiveWorkspaceDirectDispatchPreview {
  const safeMax = Math.max(1, Math.floor(maxRows));
  const byAgentId = new Map<string, LiveWorkspaceDirectDispatchRow>();
  const botLabelById = new Map<string, string>();
  bots.forEach((bot) => {
    botLabelById.set(bot.botId, getBotDisplayShortLabel(bot));
  });

  if (workspace.workspaceId) {
    bots.forEach((bot) => {
      const sourceLabel = botLabelById.get(bot.botId) ?? bot.botId;
      (bot.recentDispatches ?? []).forEach((d) => {
        if (d.workspaceId !== workspace.workspaceId) return;
        const cleanTitle =
          sanitizeLiveText(d.taskTitle) || sanitizeLiveText(d.agentTitle) || d.targetAgentId;
        const timestamp = d.completedAt ?? d.createdAt ?? null;
        const nextRow: LiveWorkspaceDirectDispatchRow = {
          key: d.dispatchId,
          dispatchId: d.dispatchId,
          targetAgentId: d.targetAgentId,
          title: cleanTitle,
          status: d.status,
          sourceBotId: bot.botId,
          sourceBotLabel: sourceLabel,
          timestamp,
        };
        const existing = byAgentId.get(d.targetAgentId);
        if (!existing) {
          byAgentId.set(d.targetAgentId, nextRow);
          return;
        }
        const nextRank = rankDirectDispatchStatus(nextRow.status);
        const curRank = rankDirectDispatchStatus(existing.status);
        if (
          nextRank < curRank ||
          (nextRank === curRank &&
            toTimestampMs(nextRow.timestamp) > toTimestampMs(existing.timestamp))
        ) {
          byAgentId.set(d.targetAgentId, nextRow);
        }
      });
    });
  }

  workspace.activeAgents.forEach((ag) => {
    const existing = byAgentId.get(ag.agentId);
    const mappedStatus = mapAgentStatusToDirectDispatchStatus(
      ag.runtimeStatus,
      ag.pendingPermissions.length > 0,
    );
    const fallbackTitle =
      sanitizeLiveText(ag.taskTitle) || sanitizeLiveText(ag.title) || ag.agentId;
    const ownerBotId = ag.ownerBotId ?? null;
    const ownerLabel = ownerBotId ? (botLabelById.get(ownerBotId) ?? ownerBotId) : null;
    if (existing) {
      let upgradedStatus = existing.status;
      if (mappedStatus === "waiting_permission") {
        upgradedStatus = "waiting_permission";
      } else if (existing.status === "running" && mappedStatus === "failed") {
        upgradedStatus = "failed";
      }
      const upgradedTitle =
        existing.title === existing.targetAgentId && fallbackTitle !== ag.agentId
          ? fallbackTitle
          : existing.title;
      if (upgradedStatus !== existing.status || upgradedTitle !== existing.title) {
        byAgentId.set(ag.agentId, {
          ...existing,
          status: upgradedStatus,
          title: upgradedTitle,
        });
      }
      return;
    }
    byAgentId.set(ag.agentId, {
      key: `agent:${ag.agentId}`,
      dispatchId: null,
      targetAgentId: ag.agentId,
      title: fallbackTitle,
      status: mappedStatus,
      sourceBotId: ownerBotId,
      sourceBotLabel: ownerLabel,
      timestamp: ag.lastActivityAt ?? ag.startedAt ?? null,
    });
  });

  const sorted = Array.from(byAgentId.values()).sort((a, b) => {
    const rankDiff = rankDirectDispatchStatus(a.status) - rankDirectDispatchStatus(b.status);
    if (rankDiff !== 0) return rankDiff;
    const timeDiff = toTimestampMs(b.timestamp) - toTimestampMs(a.timestamp);
    if (timeDiff !== 0) return timeDiff;
    return a.key.localeCompare(b.key);
  });

  const rows = sorted.slice(0, safeMax);
  const wsOwnerBotId = workspace.ownerId?.startsWith("bot:") ? workspace.ownerId.slice(4) : null;
  const primaryBotId =
    sorted.find((r) => r.sourceBotId)?.sourceBotId ??
    (wsOwnerBotId && botLabelById.has(wsOwnerBotId) ? wsOwnerBotId : null);

  return {
    rows,
    overflowCount: Math.max(0, sorted.length - safeMax),
    totalCount: sorted.length,
    primaryBotId,
  };
}

export function computeLiveWorkspaceCardHeight(params: {
  rowCount: number;
  overflowCount: number;
}): number {
  const baseH = 116;
  if (params.rowCount <= 0) return baseH;
  // 4px grid: 16px section/border overhead + 20px per dispatch row + 20px for "+N" + 12px bottom port-badge clearance
  return baseH + 16 + params.rowCount * 20 + (params.overflowCount > 0 ? 20 : 0) + 12;
}

export function computeLiveGraphMinWidth(columnCount: 3 | 4): number {
  return columnCount === 4 ? LIVE_GRAPH_MIN_WIDTH_4COL : LIVE_GRAPH_MIN_WIDTH_3COL;
}

export function formatLiveElapsedDuration(
  startedAt: string | number | null | undefined,
  nowMs: number = Date.now(),
): string | null {
  if (startedAt === null || startedAt === undefined) return null;
  const startMs = typeof startedAt === "number" ? startedAt : Date.parse(startedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(nowMs) || startMs <= 0) return null;
  const elapsedMs = Math.max(0, nowMs - startMs);
  return formatTaskDurationCompact(elapsedMs);
}

export function formatCompactModelLabel(
  provider?: string | null,
  model?: string | null,
  thinkingOptionId?: string | null,
): string | null {
  const cleanModel = model?.trim() || "";
  const cleanProvider = provider?.trim() || "";
  const cleanThinking = thinkingOptionId?.trim() || "";
  const base = cleanModel || cleanProvider;
  if (!base) return null;
  const shortModel = cleanModel.includes("/")
    ? cleanModel.slice(cleanModel.lastIndexOf("/") + 1)
    : cleanModel;
  const label = cleanModel ? shortModel || cleanModel : cleanProvider;
  return cleanThinking ? `${label} · ${cleanThinking}` : label;
}

export function getWorkspaceHostStatusLabelKey(
  status: BotGraphHostStatus | null | undefined,
):
  | "botGraph.liveWsHostOnline"
  | "botGraph.liveWsHostOffline"
  | "botGraph.liveWsHostError"
  | "botGraph.liveWsHostConnecting"
  | "botGraph.liveWsHostUnknown"
  | null {
  if (!status) return null;
  if (status === "online") return "botGraph.liveWsHostOnline";
  if (status === "offline") return "botGraph.liveWsHostOffline";
  if (status === "error") return "botGraph.liveWsHostError";
  if (status === "connecting") return "botGraph.liveWsHostConnecting";
  return "botGraph.liveWsHostUnknown";
}

export function getWorkspacePrStateLabelKey(
  state: BotGraphWorkspacePrState | null | undefined,
):
  | "botGraph.liveWsPrOpen"
  | "botGraph.liveWsPrDraft"
  | "botGraph.liveWsPrMerged"
  | "botGraph.liveWsPrClosed"
  | null {
  if (!state) return null;
  if (state === "open") return "botGraph.liveWsPrOpen";
  if (state === "draft") return "botGraph.liveWsPrDraft";
  if (state === "merged") return "botGraph.liveWsPrMerged";
  return "botGraph.liveWsPrClosed";
}

function toFiniteNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function clampCanvasPan(params: {
  x: number;
  y: number;
  layoutWidth: number;
  layoutHeight: number;
  zoom: number;
  viewportWidth: number;
  viewportHeight: number;
}): { x: number; y: number } {
  const safeZoom = clampCanvasZoom(params.zoom);
  const safeLayoutW = Math.max(0, toFiniteNumber(params.layoutWidth, 0));
  const safeLayoutH = Math.max(0, toFiniteNumber(params.layoutHeight, 0));
  const scaledW = Math.max(0, safeLayoutW * safeZoom);
  const scaledH = Math.max(0, safeLayoutH * safeZoom);
  const rawVpW = toFiniteNumber(params.viewportWidth, 0);
  const rawVpH = toFiniteNumber(params.viewportHeight, 0);
  const vpW = rawVpW > 0 ? rawVpW : scaledW;
  const vpH = rawVpH > 0 ? rawVpH : scaledH;
  // Lower bound stays >= 0 so zooming/panning never pushes column headers or left nodes
  // past the scrollable top/left origin where the user cannot scroll back.
  const minX = 0;
  const maxX = Math.round(Math.max(120, vpW * 0.6));
  const minY = 0;
  const maxY = Math.round(Math.max(120, vpH * 0.6));
  const safeX = toFiniteNumber(params.x, 0);
  const safeY = toFiniteNumber(params.y, 0);
  return {
    x: Math.round(Math.min(maxX, Math.max(minX, safeX))),
    y: Math.round(Math.min(maxY, Math.max(minY, safeY))),
  };
}

export function computeCanvasSpacerSize(params: {
  layoutWidth: number;
  layoutHeight: number;
  zoom: number;
  pan: { x: number; y: number };
}): { width: number; height: number } {
  const safeZoom = clampCanvasZoom(params.zoom);
  const safeLayoutW = Math.max(0, toFiniteNumber(params.layoutWidth, 0));
  const safeLayoutH = Math.max(0, toFiniteNumber(params.layoutHeight, 0));
  const baseW = Math.max(0, Math.round(safeLayoutW * safeZoom));
  const baseH = Math.max(0, Math.round(safeLayoutH * safeZoom));
  const extraX = Math.max(0, Math.round(toFiniteNumber(params.pan?.x, 0)));
  const extraY = Math.max(0, Math.round(toFiniteNumber(params.pan?.y, 0)));
  return {
    width: baseW + extraX,
    height: baseH + extraY,
  };
}

export function computeZoomAroundPoint(params: {
  prevZoom: number;
  nextZoom: number;
  prevPan: { x: number; y: number };
  anchorX: number;
  anchorY: number;
  scrollLeft?: number;
  scrollTop?: number;
  stageOffsetX?: number;
  stageOffsetY?: number;
  layoutWidth: number;
  layoutHeight: number;
  viewportWidth: number;
  viewportHeight: number;
}): { zoom: number; pan: { x: number; y: number }; scroll: { x: number; y: number } } {
  const prevZoom = clampCanvasZoom(params.prevZoom);
  const nextZoom = clampCanvasZoom(params.nextZoom);
  const curScrollX = Math.max(0, toFiniteNumber(params.scrollLeft, 0));
  const curScrollY = Math.max(0, toFiniteNumber(params.scrollTop, 0));
  const safeStageOffsetX = Math.max(0, toFiniteNumber(params.stageOffsetX, 0));
  const safeStageOffsetY = Math.max(0, toFiniteNumber(params.stageOffsetY, 0));
  const safeLayoutW = Math.max(0, toFiniteNumber(params.layoutWidth, 0));
  const safeLayoutH = Math.max(0, toFiniteNumber(params.layoutHeight, 0));
  const safeVpW = Math.max(0, toFiniteNumber(params.viewportWidth, 0));
  const safeVpH = Math.max(0, toFiniteNumber(params.viewportHeight, 0));
  const safePrevPanX = Math.max(0, toFiniteNumber(params.prevPan?.x, 0));
  const safePrevPanY = Math.max(0, toFiniteNumber(params.prevPan?.y, 0));
  const safeAnchorX = toFiniteNumber(params.anchorX, curScrollX);
  const safeAnchorY = toFiniteNumber(params.anchorY, curScrollY);
  if (Math.abs(nextZoom - prevZoom) < 0.0001) {
    return {
      zoom: prevZoom,
      pan: clampCanvasPan({
        x: safePrevPanX,
        y: safePrevPanY,
        layoutWidth: safeLayoutW,
        layoutHeight: safeLayoutH,
        zoom: prevZoom,
        viewportWidth: safeVpW,
        viewportHeight: safeVpH,
      }),
      scroll: { x: Math.round(curScrollX), y: Math.round(curScrollY) },
    };
  }
  const vpAnchorX = safeAnchorX - curScrollX + safeStageOffsetX;
  const vpAnchorY = safeAnchorY - curScrollY + safeStageOffsetY;
  const worldX = (safeAnchorX - safePrevPanX) / prevZoom;
  const worldY = (safeAnchorY - safePrevPanY) / prevZoom;
  const desiredContentX = worldX * nextZoom - vpAnchorX;
  const desiredContentY = worldY * nextZoom - vpAnchorY;

  let nextScrollX = 0;
  let nextPanX = 0;
  if (desiredContentX >= 0) {
    nextScrollX = Math.round(desiredContentX);
    nextPanX = 0;
  } else {
    nextScrollX = 0;
    nextPanX = Math.round(-desiredContentX);
  }
  let nextScrollY = 0;
  let nextPanY = 0;
  if (desiredContentY >= 0) {
    nextScrollY = Math.round(desiredContentY);
    nextPanY = 0;
  } else {
    nextScrollY = 0;
    nextPanY = Math.round(-desiredContentY);
  }

  const nextPan = clampCanvasPan({
    x: nextPanX,
    y: nextPanY,
    layoutWidth: safeLayoutW,
    layoutHeight: safeLayoutH,
    zoom: nextZoom,
    viewportWidth: safeVpW,
    viewportHeight: safeVpH,
  });
  const maxScrollX =
    safeVpW > 0 ? Math.max(0, Math.round(safeLayoutW * nextZoom + nextPan.x - safeVpW)) : null;
  const maxScrollY =
    safeVpH > 0 ? Math.max(0, Math.round(safeLayoutH * nextZoom + nextPan.y - safeVpH)) : null;
  const clampedScrollX =
    maxScrollX !== null ? Math.min(maxScrollX, Math.max(0, nextScrollX)) : Math.max(0, nextScrollX);
  const clampedScrollY =
    maxScrollY !== null ? Math.min(maxScrollY, Math.max(0, nextScrollY)) : Math.max(0, nextScrollY);

  return {
    zoom: nextZoom,
    pan: nextPan,
    scroll: { x: clampedScrollX, y: clampedScrollY },
  };
}

export interface EdgePreviewPlacement {
  readonly left: number;
  readonly top: number;
  readonly width: number;
}

export function computeEdgePreviewPosition(params: {
  edgeMidX: number;
  edgeMidY: number;
  viewportWidth: number;
  viewportHeight: number;
  scrollLeft: number;
  scrollTop: number;
  stageOffsetX?: number;
  stageOffsetY?: number;
  canvasZoom: number;
  canvasPan: { x: number; y: number };
  previewHeight: number;
  nodeRects: readonly LiveGraphNodeRect[];
  margin?: number;
}): EdgePreviewPlacement {
  const margin = Math.max(0, toFiniteNumber(params.margin, 8));
  const vpW = Math.max(240, toFiniteNumber(params.viewportWidth, 240));
  const vpH = Math.max(180, toFiniteNumber(params.viewportHeight, 180));
  const safeZoom = clampCanvasZoom(params.canvasZoom);
  const safePanX = toFiniteNumber(params.canvasPan?.x, 0);
  const safePanY = toFiniteNumber(params.canvasPan?.y, 0);
  const safeScrollX = Math.max(0, toFiniteNumber(params.scrollLeft, 0));
  const safeScrollY = Math.max(0, toFiniteNumber(params.scrollTop, 0));
  const safeOffsetX = toFiniteNumber(params.stageOffsetX, 0);
  const safeOffsetY = toFiniteNumber(params.stageOffsetY, 0);
  const safeMidX = toFiniteNumber(params.edgeMidX, 0);
  const safeMidY = toFiniteNumber(params.edgeMidY, 0);
  const previewWidth = vpW < 1060 ? Math.min(220, vpW - margin * 2) : 244;
  const previewHeight = Math.max(48, toFiniteNumber(params.previewHeight, 64));
  const anchorX = safeMidX * safeZoom + safePanX + safeOffsetX - safeScrollX;
  const anchorY = safeMidY * safeZoom + safePanY + safeOffsetY - safeScrollY;

  const badgePadY = LIVE_NODE_PORT_BADGE_OVERHANG_Y + 4;
  const vpNodes = params.nodeRects.map((r) => ({
    left: toFiniteNumber(r.x, 0) * safeZoom + safePanX + safeOffsetX - safeScrollX - 4,
    right:
      (toFiniteNumber(r.x, 0) + Math.max(0, toFiniteNumber(r.width, 0))) * safeZoom +
      safePanX +
      safeOffsetX -
      safeScrollX +
      4,
    top: toFiniteNumber(r.y, 0) * safeZoom + safePanY + safeOffsetY - safeScrollY - badgePadY,
    bottom:
      (toFiniteNumber(r.y, 0) + Math.max(0, toFiniteNumber(r.height, 0))) * safeZoom +
      safePanY +
      safeOffsetY -
      safeScrollY +
      badgePadY,
  }));

  const clampX = (raw: number) =>
    Math.max(margin, Math.min(Math.max(margin, vpW - previewWidth - margin), Math.round(raw)));
  const clampY = (raw: number) =>
    Math.max(margin, Math.min(Math.max(margin, vpH - previewHeight - margin), Math.round(raw)));

  const gapY = 14;
  const gapX = 14;
  const candidates: Array<{ left: number; top: number; pref: number }> = [
    { left: clampX(anchorX - previewWidth / 2), top: clampY(anchorY + gapY), pref: 0 },
    {
      left: clampX(anchorX - previewWidth / 2),
      top: clampY(anchorY - previewHeight - gapY),
      pref: 1,
    },
    { left: clampX(anchorX + gapX), top: clampY(anchorY - previewHeight / 2), pref: 2 },
    {
      left: clampX(anchorX - previewWidth - gapX),
      top: clampY(anchorY - previewHeight / 2),
      pref: 3,
    },
    { left: clampX(anchorX + gapX), top: clampY(anchorY + gapY), pref: 4 },
    { left: clampX(anchorX - previewWidth - gapX), top: clampY(anchorY + gapY), pref: 5 },
    { left: clampX(anchorX + gapX), top: clampY(anchorY - previewHeight - gapY), pref: 6 },
    {
      left: clampX(anchorX - previewWidth - gapX),
      top: clampY(anchorY - previewHeight - gapY),
      pref: 7,
    },
  ];

  const overlapArea = (c: { left: number; top: number }): number => {
    const right = c.left + previewWidth;
    const bottom = c.top + previewHeight;
    let total = 0;
    for (let i = 0; i < vpNodes.length; i += 1) {
      const n = vpNodes[i]!;
      const ox = Math.min(right, n.right) - Math.max(c.left, n.left);
      const oy = Math.min(bottom, n.bottom) - Math.max(c.top, n.top);
      if (ox > 0 && oy > 0) {
        total += ox * oy;
      }
    }
    return total;
  };

  let best = candidates[0]!;
  let bestOverlap = overlapArea(best);
  let bestDist = Math.hypot(
    best.left + previewWidth / 2 - anchorX,
    best.top + previewHeight / 2 - anchorY,
  );
  for (let i = 1; i < candidates.length; i += 1) {
    const cand = candidates[i]!;
    const ov = overlapArea(cand);
    const dist = Math.hypot(
      cand.left + previewWidth / 2 - anchorX,
      cand.top + previewHeight / 2 - anchorY,
    );
    if (
      ov < bestOverlap - 1 ||
      (Math.abs(ov - bestOverlap) <= 1 && dist < bestDist - 8) ||
      (Math.abs(ov - bestOverlap) <= 1 && Math.abs(dist - bestDist) <= 8 && cand.pref < best.pref)
    ) {
      best = cand;
      bestOverlap = ov;
      bestDist = dist;
    }
  }

  return { left: best.left, top: best.top, width: previewWidth };
}

export type LiveAnomalyReason =
  | "blocked"
  | "pending_confirm"
  | "waiting_permission"
  | "trigger_anomaly"
  | "waiting_over_48h"
  | "agent_anomaly";

export interface LiveAnomalyFocusResult {
  readonly anomalyNodeKeys: ReadonlySet<string>;
  readonly anomalyEdgeKeys: ReadonlySet<string>;
  readonly reasonsByNodeKey: ReadonlyMap<string, readonly LiveAnomalyReason[]>;
  readonly anomalyBotCount: number;
  readonly anomalyWorkspaceCount: number;
  readonly anomalyEdgeCount: number;
  readonly orphanAnomalyEdgeCount: number;
  readonly anomalyTriggerCount: number;
  readonly hasVisibleCanvasAnomaly: boolean;
  readonly anomalyCount: number;
  readonly hasAnyAnomaly: boolean;
}

export interface LiveEdgePreviewItem {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly kind: "item" | "thread" | "agent" | "task";
}

export interface LiveEdgePreviewDetail {
  readonly edgeKey: string;
  readonly fromNodeKey: string;
  readonly toNodeKey: string;
  readonly fromLabel: string;
  readonly toLabel: string;
  readonly count: number;
  readonly totalCount: number;
  readonly semantic: LiveEdgeSemantic;
  readonly isHistory: boolean;
  readonly topItems: readonly LiveEdgePreviewItem[];
  readonly remainingCount: number;
}

export function clampCanvasZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  const clamped = Math.min(LIVE_CANVAS_ZOOM_MAX, Math.max(LIVE_CANVAS_ZOOM_MIN, zoom));
  return Math.round(clamped * 100) / 100;
}

export function formatClockHms(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const ms = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function computeLivePortBadgeMaxWidth(cardWidth: number, side: "single" | "paired"): number {
  const usable = Math.max(40, Math.floor(cardWidth - LIVE_NODE_PORT_BADGE_INSET_X * 2));
  if (side === "single") {
    return usable;
  }
  // Reserve a 6px horizontal gap between left and right corner badges on the same row.
  return Math.max(32, Math.floor((usable - 6) / 2));
}

export function computeLiveBottomPortBadgeMaxWidths(
  cardWidth: number,
  hasHistoryBadge: boolean,
): { histMaxWidth: number; outMaxWidth: number } {
  const usable = Math.max(64, Math.floor(cardWidth - LIVE_NODE_PORT_BADGE_INSET_X * 2));
  if (!hasHistoryBadge) {
    return { histMaxWidth: 0, outMaxWidth: usable };
  }
  const histMaxWidth = Math.min(LIVE_NODE_HIST_BADGE_MAX_WIDTH, Math.floor(usable * 0.32));
  const outMaxWidth = Math.max(64, usable - histMaxWidth - 6);
  return { histMaxWidth, outMaxWidth };
}

export function computeLiveAnomalyFocus(params: {
  topology: BotGraphTopologyPayload;
  layout: Pick<LiveGraphLayout, "ownerRects" | "botRects" | "workspaceRects" | "edgePaths">;
  triggerRunSummary?: BotGraphTopologyPayload["triggerRunSummary"];
  referenceIso?: string;
}): LiveAnomalyFocusResult {
  const { topology, layout } = params;
  const refIso = params.referenceIso ?? topology.generatedAt;
  const anomalyNodeKeys = new Set<string>();
  const anomalyEdgeKeys = new Set<string>();
  const reasonsByNodeKey = new Map<string, LiveAnomalyReason[]>();

  const addReason = (nodeKey: string, reason: LiveAnomalyReason) => {
    anomalyNodeKeys.add(nodeKey);
    const list = reasonsByNodeKey.get(nodeKey) ?? [];
    if (!list.includes(reason)) {
      list.push(reason);
      reasonsByNodeKey.set(nodeKey, list);
    }
  };

  const blockedTaskOwnerIds = new Set<string>();
  (topology.tasks ?? []).forEach((task) => {
    if (task.status === "blocked" || String(task.status) === "failed") {
      blockedTaskOwnerIds.add(task.ownerBotId);
    }
  });

  const blockedRootOwnerIds = new Set<string>();
  const pendingRootOwnerIds = new Set<string>();
  topology.rootTaskChoices.forEach((choice) => {
    if (choice.status === "blocked" || choice.blockedTasks > 0) {
      blockedRootOwnerIds.add(choice.ownerBotId);
    }
    if (
      choice.status === "pending" ||
      (choice.pendingConfirmTasks ?? 0) > 0 ||
      (choice.subtreePendingRollupTasks ?? 0) > 0
    ) {
      pendingRootOwnerIds.add(choice.ownerBotId);
    }
  });

  const triggerAnomalyBotIds = new Set<string>();
  let perTriggerAnomalyCount = 0;
  topology.triggers.forEach((tr) => {
    if (tr.status === "warning" || tr.lastRunStatus === "failed") {
      perTriggerAnomalyCount += 1;
      if (tr.botId) {
        triggerAnomalyBotIds.add(tr.botId);
      }
    }
  });
  const effectiveTriggerSummary = params.triggerRunSummary ?? topology.triggerRunSummary;
  const summaryAnomalyCount = effectiveTriggerSummary
    ? Math.max(0, effectiveTriggerSummary.failed + effectiveTriggerSummary.fallbackCount)
    : 0;
  const anomalyTriggerCount = Math.max(perTriggerAnomalyCount, summaryAnomalyCount);

  const waitingOver48hBotIds = new Set<string>();
  const checkThreadWaiting = (
    botId: string,
    thr: {
      needsReply?: boolean;
      runtimeStatus?: string;
      waitingSince?: string | null;
      waitingDurationMs?: number | null;
      lastActivityAt?: string | null;
    },
  ) => {
    const isWaiting =
      thr.needsReply === true ||
      thr.runtimeStatus === "needs_input" ||
      thr.runtimeStatus === "waiting_permission" ||
      thr.runtimeStatus === "delegation_waiting";
    if (!isWaiting) return;
    const ms = resolveThreadWaitingDurationMs(
      {
        waitingSince: thr.waitingSince ?? null,
        waitingDurationMs: thr.waitingDurationMs ?? null,
      },
      refIso,
    );
    if (ms !== null && ms > LIVE_ANOMALY_WAITING_THRESHOLD_MS) {
      waitingOver48hBotIds.add(botId);
    }
  };

  (topology.threads ?? []).forEach((thr) => checkThreadWaiting(thr.botId, thr));
  topology.bots.forEach((bot) => {
    (bot.threadSummaries ?? []).forEach((thr) => checkThreadWaiting(bot.botId, thr));
    (bot.extraThreads ?? []).forEach((thr) => checkThreadWaiting(bot.botId, thr));
  });

  const visibleBotKeys = new Set(layout.botRects.map((r) => r.nodeKey));
  let anomalyBotCount = 0;
  topology.bots.forEach((bot) => {
    if (!visibleBotKeys.has(bot.nodeKey)) return;
    if (
      bot.status === "error" ||
      bot.driftAlertTaskCount > 0 ||
      (bot.outgoingSummary?.blockedCount ?? 0) > 0 ||
      (bot.blockedByCalleeCount ?? 0) > 0 ||
      blockedTaskOwnerIds.has(bot.botId) ||
      blockedRootOwnerIds.has(bot.botId)
    ) {
      addReason(bot.nodeKey, "blocked");
    }
    if (bot.waitingPermissionCount > 0 || bot.status === "waiting_permission") {
      addReason(bot.nodeKey, "waiting_permission");
    }
    if (
      (bot.pendingConfirmTaskCount ?? 0) > 0 ||
      (bot.needsReplyThreadCount ?? 0) > 0 ||
      bot.status === "needs_input" ||
      pendingRootOwnerIds.has(bot.botId)
    ) {
      addReason(bot.nodeKey, "pending_confirm");
    }
    if (triggerAnomalyBotIds.has(bot.botId)) {
      addReason(bot.nodeKey, "trigger_anomaly");
    }
    if (waitingOver48hBotIds.has(bot.botId)) {
      addReason(bot.nodeKey, "waiting_over_48h");
    }
    if (anomalyNodeKeys.has(bot.nodeKey)) {
      anomalyBotCount += 1;
    }
  });

  const visibleWsKeys = new Set(layout.workspaceRects.map((r) => r.nodeKey));
  let anomalyWorkspaceCount = 0;
  topology.workspaceGroups.forEach((ws) => {
    if (!visibleWsKeys.has(ws.nodeKey)) return;
    if ((ws.outgoingSummary?.blockedCount ?? 0) > 0) {
      addReason(ws.nodeKey, "blocked");
    }
    if (
      ws.activeAgents.some(
        (ag) =>
          ag.pendingPermissions.length > 0 ||
          ag.runtimeStatus === "waiting_permission" ||
          ag.runtimeStatus === "failed",
      )
    ) {
      addReason(ws.nodeKey, "agent_anomaly");
    }
    if (anomalyNodeKeys.has(ws.nodeKey)) {
      anomalyWorkspaceCount += 1;
    }
  });

  const initialAnomalyNodeKeys = new Set(anomalyNodeKeys);
  let orphanAnomalyEdgeCount = 0;
  layout.edgePaths.forEach((ep) => {
    if (ep.isHistory) return;
    const isBlockedEdge = ep.semantic === "blocked" || ep.severity === "danger";
    const connectsAnomalyPair =
      initialAnomalyNodeKeys.has(ep.fromNodeKey) && initialAnomalyNodeKeys.has(ep.toNodeKey);
    const entersAnomalyWs =
      initialAnomalyNodeKeys.has(ep.toNodeKey) && ep.toNodeKey.startsWith("ws:");
    if (isBlockedEdge || connectsAnomalyPair || entersAnomalyWs) {
      anomalyEdgeKeys.add(ep.edgeKey);
      const attachedToKnownNode =
        initialAnomalyNodeKeys.has(ep.fromNodeKey) || initialAnomalyNodeKeys.has(ep.toNodeKey);
      if (isBlockedEdge && !attachedToKnownNode) {
        orphanAnomalyEdgeCount += 1;
      }
      anomalyNodeKeys.add(ep.fromNodeKey);
      anomalyNodeKeys.add(ep.toNodeKey);
    }
  });

  const hasVisibleCanvasAnomaly = anomalyNodeKeys.size > 0 || anomalyEdgeKeys.size > 0;
  const hasUnattributedTriggerAnomaly =
    triggerAnomalyBotIds.size === 0 ||
    Array.from(triggerAnomalyBotIds).every((id) => !visibleBotKeys.has(`bot:${id}`));
  const unattributedTriggerAnomaly =
    hasUnattributedTriggerAnomaly && anomalyTriggerCount > 0 ? 1 : 0;
  const anomalyCount =
    anomalyBotCount + anomalyWorkspaceCount + orphanAnomalyEdgeCount + unattributedTriggerAnomaly;
  const hasAnyAnomaly = hasVisibleCanvasAnomaly || anomalyTriggerCount > 0;

  return {
    anomalyNodeKeys,
    anomalyEdgeKeys,
    reasonsByNodeKey,
    anomalyBotCount,
    anomalyWorkspaceCount,
    anomalyEdgeCount: anomalyEdgeKeys.size,
    orphanAnomalyEdgeCount,
    anomalyTriggerCount,
    hasVisibleCanvasAnomaly,
    anomalyCount,
    hasAnyAnomaly,
  };
}

function rankPreviewStatus(status: string): number {
  const s = status.trim().toLowerCase();
  if (s === "blocked" || s === "failed" || s === "error") return 0;
  if (s === "waiting_permission" || s === "needs_input" || s === "pending") return 1;
  if (s === "delegation_waiting" || s === "waiting") return 2;
  if (s === "running" || s === "initializing" || s === "in_progress") return 3;
  return 4;
}

export function buildEdgePreviewDetail(params: {
  edgePath: LiveGraphEdgePath;
  topology: BotGraphTopologyPayload;
  fromLabel: string;
  toLabel: string;
  maxItems?: number;
}): LiveEdgePreviewDetail {
  const { edgePath, topology, fromLabel, toLabel } = params;
  const maxItems = params.maxItems ?? 3;
  const candidates: Array<{ item: LiveEdgePreviewItem; rank: number }> = [];
  const seenIds = new Set<string>();
  const pushCandidate = (item: LiveEdgePreviewItem) => {
    const key = `${item.kind}:${item.id}`;
    if (seenIds.has(key)) return;
    seenIds.add(key);
    const cleanTitle = sanitizeLiveText(item.title);
    if (!cleanTitle) return;
    candidates.push({
      item: { ...item, title: cleanTitle },
      rank: rankPreviewStatus(item.status),
    });
  };

  // 1. Direct edge items (delegations / tasks / handoffs)
  edgePath.sourceEdges.forEach((se) => {
    se.items.forEach((it) => {
      pushCandidate({
        id: it.id,
        title: it.title,
        status: it.status,
        kind: "item",
      });
    });
  });

  // 2. Match ALL threads linked to this edgeKey or (origin -> target) pair before sorting & slicing
  const fromBotId = edgePath.fromNodeKey.startsWith("bot:") ? edgePath.fromNodeKey.slice(4) : null;
  const fromMemberId = edgePath.fromNodeKey.startsWith("member:")
    ? edgePath.fromNodeKey.slice(7)
    : null;
  const toBotId = edgePath.toNodeKey.startsWith("bot:") ? edgePath.toNodeKey.slice(4) : null;
  if (toBotId) {
    const targetBot = topology.bots.find((b) => b.botId === toBotId);
    const pool = [...(targetBot?.threadSummaries ?? []), ...(targetBot?.extraThreads ?? [])];
    pool.forEach((thr) => {
      const exactEdge = thr.edgeKey === edgePath.edgeKey;
      const matchBot = fromBotId && thr.originBotId === fromBotId;
      const matchMember = fromMemberId && thr.originMemberId === fromMemberId;
      if (!exactEdge && !matchBot && !matchMember) return;
      const effectiveStatus = thr.needsReply ? "needs_input" : thr.runtimeStatus;
      pushCandidate({
        id: thr.threadId,
        title: thr.title,
        status: effectiveStatus,
        kind: "thread",
      });
    });
  }

  // 3. Match ALL workspace agents when pointing to a workspace node
  if (edgePath.toNodeKey.startsWith("ws:")) {
    const ws = topology.workspaceGroups.find((w) => w.nodeKey === edgePath.toNodeKey);
    if (ws) {
      ws.activeAgents.forEach((ag) => {
        if (fromBotId && ag.ownerBotId && ag.ownerBotId !== fromBotId) return;
        const effectiveStatus =
          ag.pendingPermissions.length > 0 ? "waiting_permission" : ag.runtimeStatus;
        pushCandidate({
          id: ag.agentId,
          title: ag.title,
          status: effectiveStatus,
          kind: "agent",
        });
      });
    }
  }

  // 4. Include ALL rootTaskChoices referenced by sourceEdges.rootTaskIds
  const rootIds = new Set(edgePath.sourceEdges.flatMap((se) => se.rootTaskIds));
  if (rootIds.size > 0) {
    topology.rootTaskChoices.forEach((choice) => {
      if (!rootIds.has(choice.rootTaskId)) return;
      pushCandidate({
        id: choice.rootTaskId,
        title: choice.title,
        status: choice.status,
        kind: "task",
      });
    });
  }

  candidates.sort((a, b) => a.rank - b.rank || a.item.title.localeCompare(b.item.title));
  const topItems = candidates.slice(0, maxItems).map((c) => c.item);
  const totalCount = Math.max(edgePath.count, candidates.length);
  const remainingCount = Math.max(0, totalCount - topItems.length);

  return {
    edgeKey: edgePath.edgeKey,
    fromNodeKey: edgePath.fromNodeKey,
    toNodeKey: edgePath.toNodeKey,
    fromLabel,
    toLabel,
    count: edgePath.count,
    totalCount,
    semantic: edgePath.semantic,
    isHistory: edgePath.isHistory,
    topItems,
    remainingCount,
  };
}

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
  readonly y: number;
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
  readonly topShift: number;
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

  const isCompactWidth = columnCount === 4 && totalWidth < LIVE_GRAPH_MIN_WIDTH_4COL;
  const padX = isCompactWidth ? 12 : LIVE_GRAPH_PAD_X;
  const topY = archetype === "hybrid" ? 56 : 44;
  const bottomPad = archetype === "hybrid" ? 40 : 32;

  let ownerW = Math.min(114, Math.max(LIVE_GRAPH_OWNER_MIN_W, Math.round(totalWidth * 0.115)));
  let wsW = Math.min(210, Math.max(LIVE_GRAPH_WS_MIN_W, Math.round(totalWidth * 0.2)));
  let botW = Math.min(218, Math.max(LIVE_GRAPH_BOT_MIN_W, Math.round(totalWidth * 0.216)));
  if (isCompactWidth) {
    ownerW = Math.min(96, Math.max(84, Math.round(totalWidth * 0.11)));
    wsW = Math.min(182, Math.max(162, Math.round(totalWidth * 0.212)));
    botW = Math.min(196, Math.max(168, Math.round(totalWidth * 0.222)));
  }

  const columns: LiveGraphColumnHeader[] = [];
  let ownerX = padX;
  let coordX = 0;
  let execX = 0;
  let wsX = 0;

  if (columnCount === 4) {
    const minGap = isCompactWidth ? 40 : LIVE_GRAPH_COL_MIN_GAP;
    const remaining = Math.max(minGap * 3, totalWidth - padX * 2 - ownerW - botW * 2 - wsW);
    const gap = Math.max(minGap, Math.floor(remaining / 3));
    ownerX = padX;
    coordX = ownerX + ownerW + gap;
    execX = coordX + botW + gap;
    wsX = execX + botW + gap;
    columns.push(
      { col: 0, role: "owner", x: ownerX, y: LIVE_GRAPH_COL_HEADER_TOP, width: ownerW },
      { col: 1, role: "coord", x: coordX, y: LIVE_GRAPH_COL_HEADER_TOP, width: botW },
      { col: 2, role: "exec", x: execX, y: LIVE_GRAPH_COL_HEADER_TOP, width: botW },
      { col: 3, role: "ws", x: wsX, y: LIVE_GRAPH_COL_HEADER_TOP, width: wsW },
    );
  } else {
    const remaining = Math.max(84, totalWidth - padX * 2 - ownerW - botW - wsW);
    const gap = Math.max(LIVE_GRAPH_COL_MIN_GAP, Math.floor(remaining / 2));
    ownerX = padX;
    execX = ownerX + ownerW + gap;
    wsX = execX + botW + gap;
    columns.push(
      { col: 0, role: "owner", x: ownerX, y: LIVE_GRAPH_COL_HEADER_TOP, width: ownerW },
      {
        col: 1,
        role: "exec",
        x: execX,
        y: LIVE_GRAPH_COL_HEADER_TOP,
        width: botW,
        ...(archetype === "flat" ? { labelVariant: "parallel_exec" as const } : {}),
      },
      {
        col: 2,
        role: "ws",
        x: wsX,
        y: LIVE_GRAPH_COL_HEADER_TOP,
        width: wsW,
        ...(archetype === "single" ? { labelVariant: "subagents" as const } : {}),
      },
    );
  }

  const ownerH = 68;
  const botH = 84;
  const wsH = 116;
  const gapY = archetype === "hybrid" ? 44 : 36;
  const wsHeights = visibleWorkspaces.map((ws) => {
    const preview = selectWorkspaceDirectDispatchRows(
      ws,
      topology.bots,
      BOT_GRAPH_LIVE_WS_MAX_DIRECT_DISPATCH_ROWS,
    );
    return computeLiveWorkspaceCardHeight({
      rowCount: preview.rows.length,
      overflowCount: preview.overflowCount,
    });
  });
  const wsTotalColH =
    wsHeights.reduce((sum, h) => sum + h, 0) + Math.max(0, visibleWorkspaces.length - 1) * gapY;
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
    wsCount > 0 ? wsTotalColH + 32 : 0,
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
  const wsCenteredOffset = Math.max(0, Math.round((contentHeight - wsTotalColH) / 2));
  const wsViewportAnchor = Math.max(
    0,
    Math.round((Math.min(contentHeight, 540) - wsTotalColH) / 2),
  );
  let cursorWsY = topY + (contentHeight > 620 ? wsViewportAnchor : wsCenteredOffset);
  visibleWorkspaces.forEach((ws, idx) => {
    const cardH = wsHeights[idx] ?? wsH;
    const rect: LiveGraphNodeRect = {
      nodeKey: ws.nodeKey,
      kind: "workspace",
      col: wsColIndex,
      x: wsX,
      y: cursorWsY,
      width: wsW,
      height: cardH,
    };
    workspaceRects.push(rect);
    rectByKey.set(rect.nodeKey, rect);
    cursorWsY += cardH + gapY;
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
  let maxRightX = Math.max(totalWidth, wsX + wsW + padX);
  const maxColIndex: 2 | 3 = hasCoordinator ? 3 : 2;
  const minArcTopY = 36;
  const minEdgeCapClearance = 30;
  const badgeHaloY = LIVE_NODE_PORT_BADGE_OVERHANG_Y + 8;
  const allNodeRects = [...ownerRects, ...botRects, ...workspaceRects];

  const quadHitsAnyRect = (
    p0x: number,
    p0y: number,
    cx: number,
    cy: number,
    p2x: number,
    p2y: number,
    rects: readonly LiveGraphNodeRect[],
    padX: number,
    padY: number,
  ): boolean => {
    for (let step = 1; step <= 11; step += 1) {
      const t = step / 12;
      const mt = 1 - t;
      const px = mt * mt * p0x + 2 * mt * t * cx + t * t * p2x;
      const py = mt * mt * p0y + 2 * mt * t * cy + t * t * p2y;
      for (let rIdx = 0; rIdx < rects.length; rIdx += 1) {
        const r = rects[rIdx]!;
        if (
          px >= r.x - padX &&
          px <= r.x + r.width + padX &&
          py >= r.y - padY &&
          py <= r.y + r.height + padY
        ) {
          return true;
        }
      }
    }
    return false;
  };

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
      const ctrlX = curveLeft ? Math.min(startX, endX) - 52 : Math.max(startX, endX) + 52;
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
      // Exit and enter strictly from vertical midpoints on card sides so arcs never cross corner badges.
      const startX = forward ? fromRect.x + fromRect.width : fromRect.x;
      const startY = fromRect.y + Math.round(fromRect.height * 0.5);
      const endX = forward ? toRect.x : toRect.x + toRect.width;
      const endY = toRect.y + Math.round(toRect.height * 0.5);

      const middleRects = allNodeRects.filter((r) =>
        forward
          ? r.col > fromRect.col && r.col < toRect.col
          : r.col < fromRect.col && r.col > toRect.col,
      );
      const avgMidY =
        middleRects.length > 0
          ? middleRects.reduce((s, r) => s + r.y + r.height / 2, 0) / middleRects.length
          : (startY + endY) / 2;
      const goAbove = middleRects.length === 0 || (startY + endY) / 2 <= avgMidY;

      const ctrlX = startX + (endX - startX) * 0.42;
      let ctrlY: number;
      if (goAbove) {
        const minMidY = middleRects.reduce(
          (m, r) => Math.min(m, r.y),
          Math.min(fromRect.y, toRect.y),
        );
        ctrlY = Math.min(startY - 72, endY - 72, minMidY - 68);
      } else {
        const maxMidY = middleRects.reduce(
          (m, r) => Math.max(m, r.y + r.height),
          Math.max(fromRect.y + fromRect.height, toRect.y + toRect.height),
        );
        ctrlY = Math.max(startY + 72, endY + 72, maxMidY + 68);
      }

      // Push control Y outward until the sampled quadratic arc clears every intermediate node & badge halo.
      for (let iter = 0; iter < 10; iter += 1) {
        if (
          !quadHitsAnyRect(startX, startY, ctrlX, ctrlY, endX, endY, middleRects, 6, badgeHaloY)
        ) {
          break;
        }
        ctrlY += goAbove ? -44 : 44;
      }

      if (goAbove && ctrlY < minArcTopY) {
        maxTopShift = Math.max(maxTopShift, minArcTopY - ctrlY);
      }
      const d = `M ${startX} ${startY} Q ${ctrlX} ${ctrlY}, ${endX} ${endY}`;
      const midX = 0.25 * startX + 0.5 * ctrlX + 0.25 * endX;
      const midY = 0.25 * startY + 0.5 * ctrlY + 0.25 * endY;
      maxBottomY = Math.max(maxBottomY, startY + 24, endY + 24, midY + 32);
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
  // Final multi-pass relaxation so no edge count capsule overlaps another capsule (min vertical gap >= 8px) OR any node/badge halo
  const capMinDx = LIVE_EDGE_CAP_MIN_WIDTH + 8;
  const capMinDy = LIVE_EDGE_CAP_HEIGHT + LIVE_EDGE_CAP_MIN_GAP_Y;
  const capHalfW = LIVE_EDGE_CAP_MIN_WIDTH / 2 + 2;
  const capHalfH = LIVE_EDGE_CAP_HEIGHT / 2 + 2;
  const nodePadX = 8;
  const nodePadY = LIVE_NODE_PORT_BADGE_OVERHANG_Y + 6;
  const pushCapsOffNodes = (): boolean => {
    let moved = false;
    for (let i = 0; i < resolvedCaps.length; i += 1) {
      const cap = resolvedCaps[i]!;
      for (let rIdx = 0; rIdx < allNodeRects.length; rIdx += 1) {
        const r = allNodeRects[rIdx]!;
        const left = r.x - nodePadX - capHalfW;
        const right = r.x + r.width + nodePadX + capHalfW;
        const top = r.y - nodePadY - capHalfH;
        const bottom = r.y + r.height + nodePadY + capHalfH;
        if (cap.x > left && cap.x < right && cap.y > top && cap.y < bottom) {
          const distTop = cap.y - top;
          const distBottom = bottom - cap.y;
          const nextY = distTop <= distBottom ? Math.max(14, top) : bottom;
          if (Math.abs(nextY - cap.y) > 0.5) {
            cap.y = nextY;
            moved = true;
          }
          maxBottomY = Math.max(maxBottomY, cap.y + 24);
        }
      }
    }
    return moved;
  };
  for (let pass = 0; pass < 8; pass += 1) {
    let moved = pushCapsOffNodes();
    for (let i = 0; i < resolvedCaps.length; i += 1) {
      for (let j = i + 1; j < resolvedCaps.length; j += 1) {
        const ca = resolvedCaps[i]!;
        const cb = resolvedCaps[j]!;
        const dx = cb.x - ca.x;
        const dy = cb.y - ca.y;
        if (Math.abs(dx) < capMinDx && Math.abs(dy) < capMinDy) {
          const pushY = Math.ceil((capMinDy - Math.abs(dy)) / 2) + 1;
          if (dy >= 0) {
            ca.y = Math.max(14, ca.y - pushY);
            cb.y += pushY;
          } else {
            ca.y += pushY;
            cb.y = Math.max(14, cb.y - pushY);
          }
          moved = true;
          maxBottomY = Math.max(maxBottomY, ca.y + 24, cb.y + 24);
        }
      }
    }
    if (pushCapsOffNodes()) {
      moved = true;
    }
    if (!moved) break;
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
    topShift: maxTopShift,
    columnCount,
    archetype,
    archetypeInfo,
    columns: columns.map((col) => (maxTopShift > 0 ? { ...col, y: col.y + maxTopShift } : col)),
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
