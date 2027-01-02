import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Platform, type LayoutChangeEvent, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  BOT_GRAPH_LIVE_WS_MAX_DIRECT_DISPATCH_ROWS,
  sanitizeRelatedPrUrl,
  type BotGraphOrgArchetype,
  type BotGraphRootTaskChoice,
  type BotGraphTopologyAgentSummary,
  type BotGraphTopologyBotNode,
  type BotGraphTopologyEdge,
  type BotGraphTopologyMemberNode,
  type BotGraphTopologyPayload,
  type BotGraphTopologyWorkspaceGroup,
  type BotGraphTriggerRunSummary,
} from "../shared/contracts.js";
import {
  blendOpaqueColor,
  ensureContrastColor,
  isLightSurface,
  pickReadableForeground,
  withColorAlpha,
} from "./appearance.js";
import { BotDigitalOfficeView } from "./bot-digital-office-view.js";
import type { BotGraphSelection } from "./bot-graph-detail-drawer.js";
import {
  LIVE_CANVAS_ZOOM_MAX,
  LIVE_CANVAS_ZOOM_MIN,
  LIVE_CANVAS_ZOOM_STEP,
  LIVE_EDGE_CAP_HEIGHT,
  LIVE_EDGE_CAP_MIN_WIDTH,
  LIVE_NODE_PORT_BADGE_HEIGHT,
  LIVE_NODE_PORT_BADGE_INSET_X,
  LIVE_NODE_PORT_BADGE_OVERHANG_Y,
  buildEdgePreviewDetail,
  clampCanvasPan,
  computeCanvasSpacerSize,
  computeEdgePreviewPosition,
  computeHistoryCountsByBot,
  computeLiveAnomalyFocus,
  computeLiveBotCornerBadges,
  computeLiveBottomPortBadgeMaxWidths,
  computeLiveChainHighlight,
  computeLiveGraphLayout,
  computeLiveGraphMinWidth,
  computeLivePortBadgeMaxWidth,
  computeLiveRunningAgentCount,
  computeLiveWorkspaceStatus,
  computeP1ScrollHintInfo,
  computeZoomAroundPoint,
  filterLiveWorkspaces,
  formatClockHms,
  formatCompactModelLabel,
  formatLiveElapsedDuration,
  formatOutgoingSummaryLabel,
  formatTriggerFallbackReasonLabel,
  getBotDirectDispatchCounts,
  getBotDisplayShortLabel,
  getWorkspaceHostStatusLabelKey,
  getWorkspacePrStateLabelKey,
  isSilentIdleBot,
  resolveOutgoingSummaryKind,
  sanitizeLiveText,
  selectWorkspaceDirectDispatchRows,
  shouldShowBotSubtitle,
  sortRootTasksByUrgency,
  type LiveBusinessStage,
  type LiveEdgeSemantic,
  type LiveGraphEdgePath,
  type LiveWorkspaceDirectDispatchStatus,
} from "./bot-graph-live-model.js";
import { formatWorkspaceLabel } from "./bot-topology-view.js";
import { getTeamCollabHostEntry } from "./host-registry.js";
import { getAgentCancelDisabledReasonLabelKey } from "./workspace-agent-cancel-modal.js";
import {
  translateCount,
  useTeamCollabTranslation,
  type TeamCollabTranslateFn,
} from "./messages.js";
import {
  GraphEdgeSvgOverlay,
  isInteractiveDomElement,
  setWebElementTitle,
  subscribeWebEscapeKey,
  type GraphSvgPathSpec,
} from "./web.js";

export type MobileLivePane = "tasks" | "indicator" | "office";

export interface LiveFilterTag {
  readonly key: string;
  readonly label: string;
  onRemove(): void;
}

export interface BotGraphLiveViewProps {
  topology: BotGraphTopologyPayload;
  hostId?: string;
  historyOverlayEdges?: readonly BotGraphTopologyEdge[];
  triggerRunSummary?: BotGraphTriggerRunSummary;
  show30dOverlay: boolean;
  showIdleBots: boolean;
  anomaliesOnly?: boolean;
  onToggleAnomaliesOnly?(): void;
  autoRefreshEnabled?: boolean;
  onToggleAutoRefresh?(): void;
  lastUpdatedAt?: string | number | null;
  activeFilterTags?: readonly LiveFilterTag[];
  onClearAllFilters?(): void;
  hideRightRail?: boolean;
  isActive?: boolean;
  mobileCompact?: boolean;
  mobileLivePane?: MobileLivePane;
  onChangeMobileLivePane?(next: MobileLivePane): void;
  selectedKey: string | null;
  containerWidth: number;
  theme: PluginHostProps["theme"];
  onToggle30dOverlay(): void;
  onToggleIdleBots(): void;
  onClearSelection?(): void;
  onSelect(selection: BotGraphSelection): void;
  onOpenBotSchedules(bot: BotGraphTopologyBotNode): void;
  onOpenBotWorkspaces?(bot: BotGraphTopologyBotNode): void;
  onOpenBotBlockedTasks?(bot: BotGraphTopologyBotNode): void;
  onRequestCancelAgent?(
    workspace: BotGraphTopologyWorkspaceGroup,
    agent: BotGraphTopologyAgentSummary,
  ): void;
  onOpenBlockedForRoot?(choice: BotGraphRootTaskChoice): void;
  onOpenRootTask(rootTaskId: string): void;
  onJumpToTriggers(): void;
  onJumpToArchivedWorkspaces(): void;
}

function getStageMeta(
  stage: LiveBusinessStage,
  t: TeamCollabTranslateFn,
  theme: PluginHostProps["theme"],
): {
  label: string;
  color: string;
  softBg: string;
  borderColor: string;
} {
  if (stage === "blocked") {
    return {
      label: t("botGraph.liveStageBlocked"),
      color: theme.colors.statusDanger,
      softBg: withColorAlpha(theme.colors.statusDanger, 0.12),
      borderColor: withColorAlpha(theme.colors.statusDanger, 0.38),
    };
  }
  if (stage === "pending_confirm") {
    return {
      label: t("botGraph.liveStagePendingConfirm"),
      color: theme.colors.statusWarning,
      softBg: withColorAlpha(theme.colors.statusWarning, 0.12),
      borderColor: withColorAlpha(theme.colors.statusWarning, 0.38),
    };
  }
  if (stage === "pending_review") {
    return {
      label: t("botGraph.liveStagePendingReview"),
      color: theme.colors.foreground,
      softBg: theme.colors.surface2,
      borderColor: withColorAlpha(theme.colors.foreground, 0.35),
    };
  }
  if (stage === "done") {
    return {
      label: t("botGraph.liveStageDone"),
      color: theme.colors.statusSuccess,
      softBg: withColorAlpha(theme.colors.statusSuccess, 0.12),
      borderColor: withColorAlpha(theme.colors.statusSuccess, 0.38),
    };
  }
  return {
    label: t("botGraph.liveStageInProgress"),
    color: theme.colors.accent,
    softBg: withColorAlpha(theme.colors.accent, 0.12),
    borderColor: withColorAlpha(theme.colors.accent, 0.38),
  };
}

function getArchetypeLabel(archetype: BotGraphOrgArchetype, t: TeamCollabTranslateFn): string {
  if (archetype === "single") return t("botGraph.archetypeSingle");
  if (archetype === "flat") return t("botGraph.archetypeFlat");
  if (archetype === "hybrid") return t("botGraph.archetypeHybrid");
  return t("botGraph.archetypeHubSpoke");
}

function resolveLiveEdgeStyle(
  isHistory: boolean,
  semantic: LiveEdgeSemantic,
  isBypass: boolean,
  theme: PluginHostProps["theme"],
): { stroke: string; strokeWidth: number; strokeDasharray?: string } {
  if (isHistory) {
    return {
      stroke: ensureContrastColor(theme.colors.foregroundMuted, theme.colors.surface0, 3.0),
      strokeWidth: 1.5,
      strokeDasharray: "2 4",
    };
  }
  if (semantic === "blocked") {
    return {
      stroke: ensureContrastColor(theme.colors.statusDanger, theme.colors.surface0, 3.2),
      strokeWidth: isBypass ? 2.5 : 2.25,
    };
  }
  if (semantic === "handoff") {
    return {
      stroke: ensureContrastColor(theme.colors.statusWarning, theme.colors.surface0, 3.0),
      strokeWidth: isBypass ? 2.25 : 2,
      strokeDasharray: "8 4",
    };
  }
  if (semantic === "subagent") {
    return {
      stroke: blendOpaqueColor(theme.colors.surface0, theme.colors.foreground, 0.72),
      strokeWidth: isBypass ? 2.25 : 2,
      strokeDasharray: "6 3",
    };
  }
  return {
    stroke: ensureContrastColor(theme.colors.accent, theme.colors.surface0, 3.2),
    strokeWidth: isBypass ? 2.25 : 2,
  };
}

function getDirectDispatchStatusMeta(
  status: LiveWorkspaceDirectDispatchStatus,
  t: TeamCollabTranslateFn,
  theme: PluginHostProps["theme"],
): { label: string; color: string } {
  if (status === "running") {
    return {
      label: t("botGraph.dispatchStatusRunning"),
      color: ensureContrastColor(theme.colors.statusSuccess, theme.colors.surface1, 4.5),
    };
  }
  if (status === "waiting_permission") {
    return {
      label: t("botGraph.dispatchStatusWaitingPermission"),
      color: ensureContrastColor(theme.colors.statusWarning, theme.colors.surface1, 4.5),
    };
  }
  if (status === "failed") {
    return {
      label: t("botGraph.dispatchStatusFailed"),
      color: ensureContrastColor(theme.colors.statusDanger, theme.colors.surface1, 4.5),
    };
  }
  if (status === "aborted") {
    return {
      label: t("botGraph.dispatchStatusAborted"),
      color: ensureContrastColor(theme.colors.statusDanger, theme.colors.surface1, 4.5),
    };
  }
  if (status === "completed") {
    return {
      label: t("botGraph.dispatchStatusCompleted"),
      color: theme.colors.foregroundMuted,
    };
  }
  if (status === "closed") {
    return {
      label: t("botGraph.dispatchStatusClosed"),
      color: theme.colors.foregroundMuted,
    };
  }
  return {
    label: t("botGraph.dispatchStatusIdle"),
    color: theme.colors.foregroundMuted,
  };
}

function resolveBotStatusBadgeColors(
  kind:
    | "waiting_permission"
    | "blocked"
    | "pending"
    | "downstream"
    | "upstream"
    | "unread"
    | "running"
    | "idle",
  theme: PluginHostProps["theme"],
): { bg: string; fg: string; border: string } {
  if (kind === "waiting_permission") {
    const bg = theme.colors.statusWarning;
    return {
      bg,
      fg: pickReadableForeground(bg, theme.colors.surface0),
      border: bg,
    };
  }
  if (kind === "blocked") {
    const bg = theme.colors.statusDanger;
    return {
      bg,
      fg: pickReadableForeground(bg, theme.colors.surface0),
      border: bg,
    };
  }
  if (kind === "pending") {
    const bg = blendOpaqueColor(theme.colors.surface1, theme.colors.statusWarning, 0.16);
    return {
      bg,
      fg: ensureContrastColor(theme.colors.statusWarning, bg, 4.5),
      border: blendOpaqueColor(theme.colors.surface1, theme.colors.statusWarning, 0.62),
    };
  }
  if (kind === "downstream") {
    const bg = blendOpaqueColor(theme.colors.surface1, theme.colors.statusWarning, 0.16);
    return {
      bg,
      fg: ensureContrastColor(theme.colors.statusWarning, bg, 4.5),
      border: blendOpaqueColor(theme.colors.surface1, theme.colors.statusWarning, 0.55),
    };
  }
  if (kind === "unread") {
    const bg = blendOpaqueColor(theme.colors.surface1, theme.colors.accent, 0.16);
    return {
      bg,
      fg: ensureContrastColor(theme.colors.accent, bg, 4.5),
      border: blendOpaqueColor(theme.colors.surface1, theme.colors.accent, 0.52),
    };
  }
  if (kind === "running") {
    const bg = theme.colors.statusSuccess;
    return {
      bg,
      fg: pickReadableForeground(bg, theme.colors.surface0),
      border: bg,
    };
  }
  return {
    bg: theme.colors.surface2,
    fg: ensureContrastColor(theme.colors.foregroundMuted, theme.colors.surface2, 4.5),
    border: theme.colors.border,
  };
}

function formatWorkspaceParts(
  wg: BotGraphTopologyWorkspaceGroup,
  fallbackWorkspaceLabel: string,
): {
  repo: string;
  branch: string | null;
  fullLabel: string;
} {
  const fullLabel = sanitizeLiveText(formatWorkspaceLabel(wg)) || fallbackWorkspaceLabel;
  const repo = sanitizeLiveText(wg.projectName) || sanitizeLiveText(wg.name) || fullLabel;
  const branch = sanitizeLiveText(wg.branch) || null;
  if (branch && fullLabel.includes(" / ")) {
    const idx = fullLabel.indexOf(" / ");
    return {
      repo: fullLabel.slice(0, idx),
      branch: fullLabel.slice(idx + 3),
      fullLabel,
    };
  }
  return { repo, branch, fullLabel };
}

function synthesizeEdge(
  edgeKey: string,
  fromNodeKey: string,
  toNodeKey: string,
  count: number,
  severity: BotGraphTopologyEdge["severity"],
  sourceEdges: readonly BotGraphTopologyEdge[],
): BotGraphTopologyEdge {
  if (sourceEdges.length === 1) {
    return sourceEdges[0]!;
  }
  const mergedItems = sourceEdges.flatMap((se) => se.items);
  const mergedRoots = Array.from(new Set(sourceEdges.flatMap((se) => se.rootTaskIds)));
  return {
    edgeKey,
    kind: sourceEdges[0]?.kind ?? "delegation",
    layer: sourceEdges[0]?.layer ?? "active",
    fromNodeKey,
    toNodeKey,
    count,
    severity,
    rootTaskIds: mergedRoots,
    items: mergedItems,
  };
}

export function BotGraphLiveView({
  topology,
  hostId,
  historyOverlayEdges,
  triggerRunSummary: triggerRunSummaryProp,
  show30dOverlay,
  showIdleBots,
  anomaliesOnly: anomaliesOnlyProp,
  onToggleAnomaliesOnly,
  autoRefreshEnabled = false,
  onToggleAutoRefresh,
  lastUpdatedAt,
  activeFilterTags,
  onClearAllFilters,
  hideRightRail = false,
  isActive = true,
  mobileCompact = false,
  mobileLivePane,
  onChangeMobileLivePane,
  selectedKey,
  containerWidth,
  theme,
  onToggle30dOverlay,
  onToggleIdleBots,
  onClearSelection,
  onSelect,
  onOpenBotSchedules,
  onOpenBotWorkspaces,
  onOpenBotBlockedTasks,
  onRequestCancelAgent,
  onOpenBlockedForRoot,
  onOpenRootTask,
  onJumpToTriggers,
  onJumpToArchivedWorkspaces,
}: BotGraphLiveViewProps) {
  const { t } = useTeamCollabTranslation();
  const fallbackBotLabel = t("botGraph.liveFallbackBot");
  const fallbackWorkspaceLabel = t("botGraph.liveFallbackWorkspace");
  const readableAccentOnSurface1 = useMemo(
    () => ensureContrastColor(theme.colors.accent, theme.colors.surface1, 4.5),
    [theme.colors.accent, theme.colors.surface1],
  );
  const outgoingFormatters = useMemo(
    () => ({
      wsAgents: (ws: number, agents: number) =>
        t(agents === 1 ? "botGraph.liveOutSummaryWsAgentsOne" : "botGraph.liveOutSummaryWsAgents", {
          ws,
          agents,
        }),
      agents: (agents: number) =>
        translateCount(
          t,
          agents,
          "botGraph.liveOutSummaryAgentsOne",
          "botGraph.liveOutSummaryAgents",
        ),
      blocked: (count: number) => t("botGraph.liveOutSummaryBlocked", { count }),
      activeTasks: (count: number) =>
        translateCount(
          t,
          count,
          "botGraph.liveOutSummaryActiveTasksOne",
          "botGraph.liveOutSummaryActiveTasks",
        ),
    }),
    [t],
  );
  const [hoveredEdgeKey, setHoveredEdgeKey] = useState<string | null>(null);
  const [focusedEdgeKey, setFocusedEdgeKey] = useState<string | null>(null);
  const [hoveredNodeKey, setHoveredNodeKey] = useState<string | null>(null);
  const [showTriggerSummaryDetail, setShowTriggerSummaryDetail] = useState(false);
  const [internalAnomaliesOnly, setInternalAnomaliesOnly] = useState(false);
  const anomaliesOnly = anomaliesOnlyProp ?? internalAnomaliesOnly;
  const handleToggleAnomaliesOnly = useCallback(() => {
    if (onToggleAnomaliesOnly) {
      onToggleAnomaliesOnly();
    } else {
      setInternalAnomaliesOnly((prev) => !prev);
    }
  }, [onToggleAnomaliesOnly]);
  const [canvasZoom, setCanvasZoom] = useState(1);
  const canvasZoomRef = useRef(1);
  canvasZoomRef.current = canvasZoom;
  const [canvasPan, setCanvasPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const canvasPanRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  canvasPanRef.current = canvasPan;
  const [scrollOffset, setScrollOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const scrollOffsetRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  scrollOffsetRef.current = scrollOffset;
  const canvasMetricsRef = useRef<{
    layoutWidth: number;
    layoutHeight: number;
    viewportWidth: number;
    viewportHeight: number;
  }>({ layoutWidth: 872, layoutHeight: 420, viewportWidth: 0, viewportHeight: 0 });
  const stageViewportRef = useRef<View | null>(null);
  const scrollHRef = useRef<{
    scrollTo?: (opts: { x?: number; animated?: boolean }) => void;
  } | null>(null);
  const scrollVRef = useRef<{
    scrollTo?: (opts: { y?: number; animated?: boolean }) => void;
  } | null>(null);
  const stageOffsetRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const pendingScrollRef = useRef<{ x: number; y: number } | null>(null);
  const [scrollCommitSeq, setScrollCommitSeq] = useState(0);
  const prevHostIdRef = useRef<string | undefined>(topology.hostId);
  const canvasStageRef = useRef<View | null>(null);
  const autoRefreshBtnRef = useRef<View | null>(null);
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const panDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);
  const applyZoomAnchored = useCallback(
    (nextZoomRaw: number, anchorX?: number, anchorY?: number) => {
      const metrics = canvasMetricsRef.current;
      const prevZoom = canvasZoomRef.current;
      const prevPan = canvasPanRef.current;
      const scroll = scrollOffsetRef.current;
      const offsetX = stageOffsetRef.current.x;
      const offsetY = stageOffsetRef.current.y;
      const defaultAnchorX =
        (metrics.viewportWidth > 0 ? metrics.viewportWidth : metrics.layoutWidth) / 2 -
        offsetX +
        scroll.x;
      const defaultAnchorY =
        (metrics.viewportHeight > 0 ? metrics.viewportHeight : metrics.layoutHeight) / 2 -
        offsetY +
        scroll.y;
      const res = computeZoomAroundPoint({
        prevZoom,
        nextZoom: nextZoomRaw,
        prevPan,
        anchorX: anchorX ?? defaultAnchorX,
        anchorY: anchorY ?? defaultAnchorY,
        scrollLeft: scroll.x,
        scrollTop: scroll.y,
        stageOffsetX: offsetX,
        stageOffsetY: offsetY,
        layoutWidth: metrics.layoutWidth,
        layoutHeight: metrics.layoutHeight,
        viewportWidth: metrics.viewportWidth,
        viewportHeight: metrics.viewportHeight,
      });
      if (res.zoom === prevZoom && res.pan.x === prevPan.x && res.pan.y === prevPan.y) {
        return;
      }
      canvasZoomRef.current = res.zoom;
      canvasPanRef.current = res.pan;
      scrollOffsetRef.current = res.scroll;
      pendingScrollRef.current = res.scroll;
      setScrollCommitSeq((n) => n + 1);
      setCanvasZoom(res.zoom);
      setCanvasPan(res.pan);
      setScrollOffset(res.scroll);
    },
    [],
  );
  const handleZoomIn = useCallback(() => {
    applyZoomAnchored(canvasZoomRef.current + LIVE_CANVAS_ZOOM_STEP);
  }, [applyZoomAnchored]);
  const handleZoomOut = useCallback(() => {
    applyZoomAnchored(canvasZoomRef.current - LIVE_CANVAS_ZOOM_STEP);
  }, [applyZoomAnchored]);
  const handleZoomReset = useCallback(() => {
    canvasZoomRef.current = 1;
    canvasPanRef.current = { x: 0, y: 0 };
    scrollOffsetRef.current = { x: 0, y: 0 };
    pendingScrollRef.current = { x: 0, y: 0 };
    setScrollCommitSeq((n) => n + 1);
    setCanvasZoom(1);
    setCanvasPan({ x: 0, y: 0 });
    setScrollOffset({ x: 0, y: 0 });
    scrollHRef.current?.scrollTo?.({ x: 0, animated: false });
    scrollVRef.current?.scrollTo?.({ y: 0, animated: false });
  }, []);
  const hasRunningWorkspaceTimer = useMemo(
    () =>
      topology.workspaceGroups.some(
        (wg) =>
          typeof wg.activeTurnStartedAt === "string" &&
          wg.activeTurnStartedAt.trim().length > 0 &&
          wg.activeAgents.some(
            (ag) => ag.runtimeStatus === "running" || ag.runtimeStatus === "initializing",
          ),
      ),
    [topology.workspaceGroups],
  );
  const [elapsedNowMs, setElapsedNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!isActive || !hasRunningWorkspaceTimer) return;
    setElapsedNowMs(Date.now());
    const timer = setInterval(() => {
      setElapsedNowMs(Date.now());
    }, 30_000);
    return () => clearInterval(timer);
  }, [isActive, hasRunningWorkspaceTimer]);
  const [internalMobilePane, setInternalMobilePane] = useState<MobileLivePane>("tasks");
  const [mobileTaskFilter, setMobileTaskFilter] = useState<
    "all" | "blocked" | "pending_confirm" | "in_progress"
  >("all");
  const activeMobilePane: MobileLivePane = mobileLivePane ?? internalMobilePane;
  const setActiveMobilePane = (next: MobileLivePane) => {
    setInternalMobilePane(next);
    onChangeMobileLivePane?.(next);
  };
  const [p1ViewportHeight, setP1ViewportHeight] = useState(0);
  const [p1ContentHeight, setP1ContentHeight] = useState(0);
  const [p1NoteHeight, setP1NoteHeight] = useState(0);
  const [p1CardHeights, setP1CardHeights] = useState<Record<string, number>>({});
  const p1CardHeightsRef = useRef<Record<string, number>>({});

  const recordP1CardHeight = useCallback((rootTaskId: string, rawHeight: number) => {
    const h = Math.round(rawHeight);
    if (h <= 0) return;
    const prev = p1CardHeightsRef.current[rootTaskId];
    if (prev !== undefined && Math.abs(prev - h) < 1) return;
    p1CardHeightsRef.current = { ...p1CardHeightsRef.current, [rootTaskId]: h };
    setP1CardHeights(p1CardHeightsRef.current);
  }, []);

  useEffect(() => {
    if (!isActive) {
      setHoveredEdgeKey(null);
      setFocusedEdgeKey(null);
      setHoveredNodeKey(null);
      setShowTriggerSummaryDetail(false);
    }
  }, [isActive]);

  useEffect(() => {
    const isHostChange = prevHostIdRef.current !== topology.hostId;
    prevHostIdRef.current = topology.hostId;
    panDragRef.current = null;
    setShowTriggerSummaryDetail(false);
    setHoveredEdgeKey(null);
    setFocusedEdgeKey(null);
    if (
      !isHostChange &&
      canvasZoomRef.current === 1 &&
      canvasPanRef.current.x === 0 &&
      canvasPanRef.current.y === 0
    ) {
      return;
    }
    canvasZoomRef.current = 1;
    canvasPanRef.current = { x: 0, y: 0 };
    scrollOffsetRef.current = { x: 0, y: 0 };
    pendingScrollRef.current = { x: 0, y: 0 };
    setScrollCommitSeq((n) => n + 1);
    setCanvasZoom(1);
    setCanvasPan({ x: 0, y: 0 });
    setScrollOffset({ x: 0, y: 0 });
    scrollHRef.current?.scrollTo?.({ x: 0, animated: false });
    scrollVRef.current?.scrollTo?.({ y: 0, animated: false });
  }, [topology.hostId]);

  useEffect(() => {
    if (Platform.OS !== "web") return;
    const btn = autoRefreshBtnRef.current as unknown as {
      setAttribute?: (name: string, value: string) => void;
    } | null;
    btn?.setAttribute?.("aria-pressed", String(autoRefreshEnabled));
  }, [autoRefreshEnabled, mobileCompact]);

  useEffect(() => {
    if (Platform.OS !== "web" || mobileCompact) return;
    const stageNode = canvasStageRef.current as unknown as {
      style?: { transformOrigin?: string };
    } | null;
    if (stageNode?.style) {
      stageNode.style.transformOrigin = "0 0";
    }
  }, [mobileCompact, topology.hostId, canvasZoom]);

  useEffect(() => {
    if (!hoveredEdgeKey && !focusedEdgeKey) return;
    return subscribeWebEscapeKey(() => {
      setHoveredEdgeKey(null);
      setFocusedEdgeKey(null);
    });
  }, [hoveredEdgeKey, focusedEdgeKey]);

  useEffect(() => {
    if (Platform.OS !== "web" || mobileCompact) return;
    const node = stageViewportRef.current as unknown as {
      addEventListener?: (type: string, fn: (ev: unknown) => void, opts?: unknown) => void;
      removeEventListener?: (type: string, fn: (ev: unknown) => void, opts?: unknown) => void;
      style?: { cursor?: string; userSelect?: string };
    } | null;
    if (!node || typeof node.addEventListener !== "function") return;
    if (node.style) {
      node.style.cursor = "grab";
    }

    const onWheel = (rawEv: unknown) => {
      const ev = rawEv as {
        ctrlKey?: boolean;
        metaKey?: boolean;
        deltaY?: number;
        clientX?: number;
        clientY?: number;
        preventDefault?: () => void;
      };
      // Only hijack Ctrl/Meta + wheel so ordinary page vertical scroll passes through untouched.
      if (!ev.ctrlKey && !ev.metaKey) return;
      ev.preventDefault?.();
      const delta = (ev.deltaY ?? 0) < 0 ? LIVE_CANVAS_ZOOM_STEP : -LIVE_CANVAS_ZOOM_STEP;
      const getRect = (node as { getBoundingClientRect?: () => { left: number; top: number } })
        .getBoundingClientRect;
      let anchorX: number | undefined;
      let anchorY: number | undefined;
      if (
        typeof getRect === "function" &&
        typeof ev.clientX === "number" &&
        typeof ev.clientY === "number"
      ) {
        const rect = getRect.call(node);
        anchorX = ev.clientX - rect.left - stageOffsetRef.current.x + scrollOffsetRef.current.x;
        anchorY = ev.clientY - rect.top - stageOffsetRef.current.y + scrollOffsetRef.current.y;
      }
      applyZoomAnchored(canvasZoomRef.current + delta, anchorX, anchorY);
    };

    const onPointerDown = (rawEv: unknown) => {
      const ev = rawEv as {
        button?: number;
        pointerId?: number;
        clientX?: number;
        clientY?: number;
        target?: unknown;
      };
      if (typeof ev.button === "number" && ev.button !== 0) return;
      if (isInteractiveDomElement(ev.target)) return;
      panDragRef.current = {
        pointerId: ev.pointerId ?? 0,
        startX: ev.clientX ?? 0,
        startY: ev.clientY ?? 0,
        originX: canvasPanRef.current.x,
        originY: canvasPanRef.current.y,
        moved: false,
      };
    };

    const onPointerMove = (rawEv: unknown) => {
      const drag = panDragRef.current;
      if (!drag) return;
      const ev = rawEv as { pointerId?: number; clientX?: number; clientY?: number };
      if (typeof ev.pointerId === "number" && ev.pointerId !== drag.pointerId) return;
      const dx = (ev.clientX ?? 0) - drag.startX;
      const dy = (ev.clientY ?? 0) - drag.startY;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      drag.moved = true;
      if (node.style) {
        node.style.cursor = "grabbing";
        node.style.userSelect = "none";
      }
      const metrics = canvasMetricsRef.current;
      const nextPan = clampCanvasPan({
        x: Math.round(drag.originX + dx),
        y: Math.round(drag.originY + dy),
        layoutWidth: metrics.layoutWidth,
        layoutHeight: metrics.layoutHeight,
        zoom: canvasZoomRef.current,
        viewportWidth: metrics.viewportWidth,
        viewportHeight: metrics.viewportHeight,
      });
      canvasPanRef.current = nextPan;
      setCanvasPan(nextPan);
    };

    const endDrag = () => {
      if (!panDragRef.current) return;
      panDragRef.current = null;
      if (node.style) {
        node.style.cursor = "grab";
        node.style.userSelect = "";
      }
    };

    const win = (
      globalThis as {
        window?: {
          addEventListener?: (type: string, fn: () => void) => void;
          removeEventListener?: (type: string, fn: () => void) => void;
        };
      }
    ).window;

    node.addEventListener("wheel", onWheel, { passive: false });
    node.addEventListener("pointerdown", onPointerDown);
    node.addEventListener("pointermove", onPointerMove);
    node.addEventListener("pointerup", endDrag);
    node.addEventListener("pointercancel", endDrag);
    node.addEventListener("pointerleave", endDrag);
    win?.addEventListener?.("blur", endDrag);
    win?.addEventListener?.("pointerup", endDrag);
    return () => {
      node.removeEventListener?.("wheel", onWheel, { passive: false });
      node.removeEventListener?.("pointerdown", onPointerDown);
      node.removeEventListener?.("pointermove", onPointerMove);
      node.removeEventListener?.("pointerup", endDrag);
      node.removeEventListener?.("pointercancel", endDrag);
      node.removeEventListener?.("pointerleave", endDrag);
      win?.removeEventListener?.("blur", endDrag);
      win?.removeEventListener?.("pointerup", endDrag);
      if (node.style) {
        node.style.cursor = "";
        node.style.userSelect = "";
      }
    };
  }, [mobileCompact, applyZoomAnchored]);

  const isWideSplit = containerWidth >= 1020 && !hideRightRail;
  const isCompactHeader = containerWidth < 760;
  const rightRailWidth = isWideSplit
    ? Math.min(400, Math.max(320, Math.round(containerWidth * 0.35)))
    : containerWidth;
  const graphPanelWidth = isWideSplit
    ? Math.max(580, containerWidth - rightRailWidth - 12)
    : containerWidth;

  const { visible: visibleWorkspaces, omittedCount: locallyDroppedWs } = useMemo(
    () => filterLiveWorkspaces(topology.workspaceGroups),
    [topology.workspaceGroups],
  );

  const runningAgentCount = useMemo(
    () => computeLiveRunningAgentCount(visibleWorkspaces),
    [visibleWorkspaces],
  );

  const botLiveRunningStats = useMemo(() => {
    const map = new Map<string, { wsIds: Set<string>; runningAgents: number }>();
    visibleWorkspaces.forEach((wg) => {
      const wsKey = wg.workspaceId ?? wg.nodeKey;
      const wsOwnerBotId = wg.ownerId?.startsWith("bot:") ? wg.ownerId.slice(4) : null;
      if (wsOwnerBotId) {
        const entry = map.get(wsOwnerBotId) ?? { wsIds: new Set<string>(), runningAgents: 0 };
        entry.wsIds.add(wsKey);
        map.set(wsOwnerBotId, entry);
      }
      wg.activeAgents.forEach((ag) => {
        const targetBotId = ag.ownerBotId ?? wsOwnerBotId;
        if (!targetBotId) return;
        const entry = map.get(targetBotId) ?? { wsIds: new Set<string>(), runningAgents: 0 };
        entry.wsIds.add(wsKey);
        if (ag.runtimeStatus === "running") {
          entry.runningAgents += 1;
        }
        map.set(targetBotId, entry);
      });
    });
    return map;
  }, [visibleWorkspaces]);

  const resolveBotOutgoing = useCallback(
    (
      bot: BotGraphTopologyBotNode,
    ): { text: string; isBlocked: boolean; opensWorkspaces: boolean } | null => {
      const liveStats = botLiveRunningStats.get(bot.botId);
      const blocked =
        typeof bot.outgoingSummary?.blockedCount === "number"
          ? bot.outgoingSummary.blockedCount
          : 0;
      const explicitWsCount =
        typeof bot.outgoingSummary?.workspaceCount === "number" &&
        bot.outgoingSummary.workspaceCount > 0
          ? bot.outgoingSummary.workspaceCount
          : 0;
      const wsCount = explicitWsCount > 0 ? explicitWsCount : (liveStats?.wsIds.size ?? 0);
      const runningAgents = liveStats?.runningAgents ?? 0;
      if (blocked > 0 && explicitWsCount === 0) {
        return {
          text: outgoingFormatters.blocked(blocked),
          isBlocked: true,
          opensWorkspaces: false,
        };
      }
      if (wsCount > 0 && runningAgents > 0) {
        return {
          text: t(
            runningAgents === 1
              ? "botGraph.liveOutSummaryWsRunningAgentsOne"
              : "botGraph.liveOutSummaryWsRunningAgents",
            { ws: wsCount, running: runningAgents },
          ),
          isBlocked: false,
          opensWorkspaces: true,
        };
      }
      const text = formatOutgoingSummaryLabel(bot.outgoingSummary, outgoingFormatters);
      if (!text) {
        const dispatchCounts = getBotDirectDispatchCounts(bot);
        if (dispatchCounts.total > 0) {
          return {
            text: translateCount(
              t,
              dispatchCounts.total,
              "botGraph.liveOutSummaryRecentDispatchesOne",
              "botGraph.liveOutSummaryRecentDispatches",
            ),
            isBlocked: false,
            opensWorkspaces: true,
          };
        }
        return null;
      }
      const outKind = resolveOutgoingSummaryKind(bot.outgoingSummary);
      return {
        text,
        isBlocked: outKind === "blocked" && blocked > 0,
        opensWorkspaces: outKind === "ws_agents" || outKind === "agents",
      };
    },
    [botLiveRunningStats, outgoingFormatters, t],
  );

  const silentIdleBots = useMemo(
    () =>
      topology.bots.filter((bot) => bot.hidden !== true && isSilentIdleBot(bot, visibleWorkspaces)),
    [topology.bots, visibleWorkspaces],
  );

  const visibleBots = useMemo(
    () =>
      topology.bots.filter(
        (bot) => bot.hidden !== true && (showIdleBots || !isSilentIdleBot(bot, visibleWorkspaces)),
      ),
    [topology.bots, visibleWorkspaces, showIdleBots],
  );

  const historyCountsByBot = useMemo(
    () => computeHistoryCountsByBot(topology, show30dOverlay ? historyOverlayEdges : undefined),
    [topology, historyOverlayEdges, show30dOverlay],
  );

  const sortedRootTasks = useMemo(
    () => sortRootTasksByUrgency(topology.rootTaskChoices),
    [topology.rootTaskChoices],
  );

  useEffect(() => {
    const activeIds = new Set(sortedRootTasks.map((item) => item.choice.rootTaskId));
    const cur = p1CardHeightsRef.current;
    let pruned = false;
    const next: Record<string, number> = {};
    for (const [id, h] of Object.entries(cur)) {
      if (activeIds.has(id)) {
        next[id] = h;
      } else {
        pruned = true;
      }
    }
    if (pruned) {
      p1CardHeightsRef.current = next;
      setP1CardHeights(next);
    }
  }, [sortedRootTasks]);

  const stoppedMismatchCount = useMemo(
    () => sortedRootTasks.filter((item) => item.progress.isRunsStoppedWithOpenTasks).length,
    [sortedRootTasks],
  );
  const p1ScrollHint = useMemo(() => {
    const measuredCardHeights = sortedRootTasks.map(
      (item) => p1CardHeights[item.choice.rootTaskId] ?? 0,
    );
    const hasMeasuredCard = measuredCardHeights.some((h) => h > 0);
    const headerHeight = p1NoteHeight > 0 ? 10 + p1NoteHeight + 8 : 10;
    return computeP1ScrollHintInfo({
      total: sortedRootTasks.length,
      containerHeight: p1ViewportHeight,
      contentHeight: p1ContentHeight,
      headerHeight,
      cardGap: 8,
      ...(hasMeasuredCard ? { measuredCardHeights } : {}),
    });
  }, [sortedRootTasks, p1ViewportHeight, p1ContentHeight, p1NoteHeight, p1CardHeights]);

  const min3ColWidth = computeLiveGraphMinWidth(3);
  const roughMinWidth = visibleBots.length > 2 ? 760 : min3ColWidth;
  const graphLayoutWidth = isWideSplit
    ? Math.max(roughMinWidth, graphPanelWidth - 2)
    : Math.max(roughMinWidth, containerWidth - 2);
  const canvasLayout = useMemo(
    () =>
      computeLiveGraphLayout({
        topology,
        extraEdges: show30dOverlay ? historyOverlayEdges : undefined,
        visibleBots,
        visibleWorkspaces,
        show30dOverlay,
        width: graphLayoutWidth,
      }),
    [
      topology,
      historyOverlayEdges,
      visibleBots,
      visibleWorkspaces,
      show30dOverlay,
      graphLayoutWidth,
    ],
  );
  canvasMetricsRef.current = {
    layoutWidth: canvasLayout.width,
    layoutHeight: canvasLayout.height,
    viewportWidth: viewportSize.width,
    viewportHeight: viewportSize.height,
  };
  const canvasSpacerSize = computeCanvasSpacerSize({
    layoutWidth: canvasLayout.width,
    layoutHeight: canvasLayout.height,
    zoom: canvasZoom,
    pan: canvasPan,
  });
  const isViewportAtRest = canvasZoom === 1 && canvasPan.x === 0 && canvasPan.y === 0;
  const stageFitsHorizontally =
    viewportSize.width > 0 ? canvasSpacerSize.width <= viewportSize.width : true;
  const stageFitsVertically =
    viewportSize.height > 0 ? canvasSpacerSize.height <= viewportSize.height : true;
  const isCanvasCenteredH = isViewportAtRest && stageFitsHorizontally;
  const isCanvasCenteredV = isViewportAtRest && stageFitsVertically;
  const stageOffsetX =
    isCanvasCenteredH && viewportSize.width > 0
      ? Math.max(0, Math.round((viewportSize.width - canvasSpacerSize.width) / 2))
      : 0;
  const stageOffsetY =
    isCanvasCenteredV && viewportSize.height > 0
      ? Math.max(0, Math.round((viewportSize.height - canvasSpacerSize.height) / 2))
      : 0;
  stageOffsetRef.current = { x: stageOffsetX, y: stageOffsetY };

  // Apply zoom/reset scroll offsets after the new canvasSpacerSize and justifyContent commit.
  useLayoutEffect(() => {
    const pending = pendingScrollRef.current;
    if (!pending) return;
    pendingScrollRef.current = null;
    scrollHRef.current?.scrollTo?.({ x: pending.x, animated: false });
    scrollVRef.current?.scrollTo?.({ y: pending.y, animated: false });
  }, [
    scrollCommitSeq,
    canvasZoom,
    canvasPan.x,
    canvasPan.y,
    canvasSpacerSize.width,
    canvasSpacerSize.height,
  ]);

  const memberByKey = useMemo(
    () => new Map<string, BotGraphTopologyMemberNode>(topology.members.map((m) => [m.nodeKey, m])),
    [topology.members],
  );
  const botByKey = useMemo(
    () => new Map<string, BotGraphTopologyBotNode>(topology.bots.map((b) => [b.nodeKey, b])),
    [topology.bots],
  );
  const wsByKey = useMemo(
    () =>
      new Map<string, BotGraphTopologyWorkspaceGroup>(visibleWorkspaces.map((w) => [w.nodeKey, w])),
    [visibleWorkspaces],
  );

  const selectedEdgeKey = useMemo(
    () =>
      selectedKey && canvasLayout.edgePaths.some((ep) => ep.edgeKey === selectedKey)
        ? selectedKey
        : null,
    [selectedKey, canvasLayout.edgePaths],
  );
  const selectedNodeKey = useMemo(
    () =>
      selectedKey &&
      (memberByKey.has(selectedKey) || botByKey.has(selectedKey) || wsByKey.has(selectedKey))
        ? selectedKey
        : null,
    [selectedKey, memberByKey, botByKey, wsByKey],
  );
  const triggerRunSummary = triggerRunSummaryProp ?? topology.triggerRunSummary;
  const anomalyFocus = useMemo(
    () =>
      computeLiveAnomalyFocus({
        topology,
        layout: canvasLayout,
        triggerRunSummary,
        referenceIso: topology.generatedAt,
      }),
    [topology, canvasLayout, triggerRunSummary],
  );
  const anomalyFocusBadgeCount = anomalyFocus.anomalyCount;
  const activePreviewEdgeKey = hoveredEdgeKey ?? focusedEdgeKey;
  const chainHighlight = useMemo(
    () =>
      computeLiveChainHighlight({
        layout: canvasLayout,
        focusNodeKey: hoveredNodeKey ?? (activePreviewEdgeKey ? null : selectedNodeKey),
        focusEdgeKey: activePreviewEdgeKey ?? (hoveredNodeKey ? null : selectedEdgeKey),
      }),
    [canvasLayout, hoveredNodeKey, activePreviewEdgeKey, selectedNodeKey, selectedEdgeKey],
  );
  const isLightTheme = isLightSurface(theme.colors.surface0);
  const isAnomalyFilterDimming = anomaliesOnly && anomalyFocus.hasVisibleCanvasAnomaly;
  const nodeOpacity = (nodeKey: string): number => {
    if (chainHighlight.active) {
      if (chainHighlight.highlightedNodeKeys.has(nodeKey)) return 1;
      return isLightTheme ? 0.56 : 0.36;
    }
    if (isAnomalyFilterDimming) {
      if (anomalyFocus.anomalyNodeKeys.has(nodeKey)) return 1;
      return isLightTheme ? 0.44 : 0.24;
    }
    return 1;
  };
  const isNodeInChain = (nodeKey: string): boolean =>
    chainHighlight.active && chainHighlight.highlightedNodeKeys.has(nodeKey);
  const isNodeAnomalyHighlighted = (nodeKey: string): boolean =>
    isAnomalyFilterDimming && anomalyFocus.anomalyNodeKeys.has(nodeKey);

  const resolveNodeShortLabel = useCallback(
    (nodeKey: string): string => {
      const member = memberByKey.get(nodeKey);
      if (member) {
        return sanitizeLiveText(member.name) || member.memberId;
      }
      const bot = botByKey.get(nodeKey);
      if (bot) {
        return getBotDisplayShortLabel(bot, fallbackBotLabel);
      }
      const ws = wsByKey.get(nodeKey);
      if (ws) {
        return formatWorkspaceParts(ws, fallbackWorkspaceLabel).repo;
      }
      return nodeKey;
    },
    [memberByKey, botByKey, wsByKey, fallbackBotLabel, fallbackWorkspaceLabel],
  );

  const activeEdgePreview = useMemo(() => {
    if (!activePreviewEdgeKey) return null;
    const ep = canvasLayout.edgePaths.find((item) => item.edgeKey === activePreviewEdgeKey);
    if (!ep) return null;
    return {
      edgePath: ep,
      detail: buildEdgePreviewDetail({
        edgePath: ep,
        topology,
        fromLabel: resolveNodeShortLabel(ep.fromNodeKey),
        toLabel: resolveNodeShortLabel(ep.toNodeKey),
        maxItems: 3,
      }),
    };
  }, [activePreviewEdgeKey, canvasLayout.edgePaths, topology, resolveNodeShortLabel]);
  const lastUpdatedText = useMemo(
    () => formatClockHms(lastUpdatedAt ?? topology.generatedAt),
    [lastUpdatedAt, topology.generatedAt],
  );
  const zoomPercent = Math.round(canvasZoom * 100);
  const isViewportModified = canvasZoom !== 1 || canvasPan.x !== 0 || canvasPan.y !== 0;

  const handleEdgePress = (ep: LiveGraphEdgePath) => {
    if (ep.semantic === "blocked" && onOpenBotBlockedTasks) {
      const fromBot = botByKey.get(ep.fromNodeKey);
      const toBot = botByKey.get(ep.toNodeKey);
      const botHasBlocked = (bot: BotGraphTopologyBotNode | undefined): boolean => {
        if (!bot) return false;
        const hasTask = (topology.tasks ?? []).some(
          (tk) => tk.ownerBotId === bot.botId && tk.status === "blocked",
        );
        return hasTask || (bot.outgoingSummary?.blockedCount ?? 0) > 0;
      };
      const fromBlocked = botHasBlocked(fromBot);
      const toBlocked = botHasBlocked(toBot);
      let targetBot: BotGraphTopologyBotNode | undefined;
      if (fromBlocked && !toBlocked) {
        targetBot = fromBot;
      } else if (toBlocked && !fromBlocked) {
        targetBot = toBot;
      } else {
        targetBot = toBot ?? fromBot;
      }
      if (targetBot) {
        onOpenBotBlockedTasks(targetBot);
        return;
      }
    }
    onSelect({
      kind: "edge",
      edge: synthesizeEdge(
        ep.edgeKey,
        ep.fromNodeKey,
        ep.toNodeKey,
        ep.count,
        ep.severity,
        ep.sourceEdges,
      ),
      ...(ep.sourceEdges.length > 1 ? { sourceEdges: ep.sourceEdges } : {}),
    });
  };

  const omittedTriggers = Math.max(
    topology.hiddenSummary?.omittedTriggers ?? 0,
    topology.triggers.length,
  );
  const triggerAnomalyCount = triggerRunSummary
    ? Math.max(0, triggerRunSummary.failed + triggerRunSummary.fallbackCount)
    : 0;
  const omittedEmptyWorkspaces = Math.max(
    topology.hiddenSummary?.omittedEmptyWorkspaces ?? 0,
    locallyDroppedWs,
  );
  const omittedIdleBotsCount = silentIdleBots.length;
  const totalWorkspaceCount = visibleWorkspaces.length + omittedEmptyWorkspaces;
  const showFooter = omittedTriggers > 0 || omittedEmptyWorkspaces > 0 || triggerAnomalyCount > 0;

  const ownerNameFallback = sanitizeLiveText(topology.hostName) || "";
  const panelTitle = ownerNameFallback
    ? t("botGraph.livePanelTitleWithHost", { host: ownerNameFallback })
    : t("botGraph.livePanelTitle");

  const handleEdgePressRef = useRef<(ep: LiveGraphEdgePath) => void>(() => {});
  handleEdgePressRef.current = handleEdgePress;

  const svgPaths: GraphSvgPathSpec[] = useMemo(
    () =>
      canvasLayout.edgePaths.map((ep) => {
        const edgeStyle = resolveLiveEdgeStyle(ep.isHistory, ep.semantic, ep.isBypass, theme);
        const isDirectActive = activePreviewEdgeKey === ep.edgeKey || selectedKey === ep.edgeKey;
        const isInChain =
          chainHighlight.active && chainHighlight.highlightedEdgeKeys.has(ep.edgeKey);
        const isAnomalyEdge =
          isAnomalyFilterDimming && anomalyFocus.anomalyEdgeKeys.has(ep.edgeKey);
        const isDimmed = chainHighlight.active
          ? !isInChain
          : isAnomalyFilterDimming && !isAnomalyEdge;
        let opacity = 0.9;
        if (isDirectActive || isInChain || isAnomalyEdge) {
          opacity = 1;
        } else if (isDimmed) {
          opacity = isLightTheme && ep.semantic === "subagent" && !ep.isHistory ? 0.45 : 0.22;
        } else if (ep.isHistory) {
          opacity = 0.62;
        }
        return {
          edgeKey: ep.edgeKey,
          d: ep.d,
          stroke: edgeStyle.stroke,
          strokeWidth:
            isDirectActive || isInChain || isAnomalyEdge
              ? edgeStyle.strokeWidth + 0.85
              : edgeStyle.strokeWidth,
          ...(edgeStyle.strokeDasharray ? { strokeDasharray: edgeStyle.strokeDasharray } : {}),
          opacity,
          arrowPoints: ep.arrowPoints,
          onPress: () => handleEdgePressRef.current(ep),
          onHoverIn: () => setHoveredEdgeKey(ep.edgeKey),
          onHoverOut: () => setHoveredEdgeKey((cur) => (cur === ep.edgeKey ? null : cur)),
        };
      }),
    [
      canvasLayout.edgePaths,
      theme,
      activePreviewEdgeKey,
      selectedKey,
      chainHighlight,
      isAnomalyFilterDimming,
      anomalyFocus.anomalyEdgeKeys,
    ],
  );

  const renderColumnLabel = (
    role: "owner" | "coord" | "exec" | "ws",
    labelVariant?: "subagents" | "parallel_exec",
  ): string => {
    if (role === "owner") return t("botGraph.liveColOwner");
    if (role === "coord") return t("botGraph.liveColCoord");
    if (role === "exec") {
      if (labelVariant === "parallel_exec") {
        return t("botGraph.liveColParallelExec", { count: visibleBots.length });
      }
      return t("botGraph.liveColExec");
    }
    if (labelVariant === "subagents") {
      return t("botGraph.liveColSubagents", { count: visibleWorkspaces.length });
    }
    return t("botGraph.liveColWorkspaces", { count: visibleWorkspaces.length });
  };

  const renderRootTaskCard = (
    choice: BotGraphRootTaskChoice,
    stage: LiveBusinessStage,
    progress: ReturnType<typeof sortRootTasksByUrgency>[number]["progress"],
  ) => {
    const meta = getStageMeta(stage, t, theme);
    const title = sanitizeLiveText(choice.title) || t("botGraph.liveP1TitleClean");
    let runsLabel = t("botGraph.liveRunsEmpty");
    if (progress.hasRunCounts) {
      runsLabel =
        progress.runsActive > 0
          ? t("botGraph.liveRunsActive", { done: progress.runsDone, total: progress.runsTotal })
          : t("botGraph.liveRunsStopped", { done: progress.runsDone, total: progress.runsTotal });
    }
    const tasksLabel = progress.hasTaskCounts
      ? t("botGraph.liveTasksProgress", { done: progress.tasksDone, total: progress.tasksTotal })
      : t("botGraph.liveTasksEmpty");

    const isWarningCard = stage === "pending_confirm" || stage === "pending_review";
    let barColor = theme.colors.accent;
    if (stage === "blocked") {
      barColor = theme.colors.statusDanger;
    } else if (isWarningCard) {
      barColor = theme.colors.statusWarning;
    } else if (stage === "done") {
      barColor = theme.colors.statusSuccess;
    }

    const cardContent = (
      <>
        <View style={styles.itemTop}>
          <Text numberOfLines={1} style={[styles.itemTitle, { color: theme.colors.foreground }]}>
            {title}
          </Text>
          <View
            testID={`bot-live-root-stage-${choice.rootTaskId}`}
            style={[
              styles.stagePill,
              { backgroundColor: meta.softBg, borderColor: meta.borderColor },
            ]}
          >
            <Text style={[styles.stagePillText, { color: meta.color }]}>{meta.label}</Text>
          </View>
        </View>
        <View style={styles.itemMetaRow}>
          <Text
            testID={`bot-live-root-runs-${choice.rootTaskId}`}
            numberOfLines={1}
            style={[styles.itemMetaText, { color: theme.colors.foregroundMuted }]}
          >
            {runsLabel}
          </Text>
          <Text
            testID={`bot-live-root-tasks-${choice.rootTaskId}`}
            numberOfLines={1}
            style={[
              styles.itemMetaText,
              styles.tabular,
              { color: theme.colors.foreground, fontWeight: "500" },
            ]}
          >
            {tasksLabel}
          </Text>
        </View>
        <View style={[styles.progressTrack, { backgroundColor: theme.colors.surface2 }]}>
          <View
            style={[
              styles.progressFill,
              { width: `${progress.taskPct}%`, backgroundColor: barColor },
            ]}
          />
        </View>
      </>
    );

    const handleCardLayout = (ev: LayoutChangeEvent) => {
      recordP1CardHeight(choice.rootTaskId, ev.nativeEvent.layout.height);
    };

    if (stage === "blocked" && onOpenBlockedForRoot) {
      return (
        <View
          key={choice.rootTaskId}
          onLayout={handleCardLayout}
          style={[
            styles.itemCard,
            {
              backgroundColor: theme.colors.surface0,
              borderColor: withColorAlpha(theme.colors.statusDanger, 0.35),
            },
          ]}
        >
          <Pressable
            testID={`bot-live-root-card-${choice.rootTaskId}`}
            accessibilityRole="button"
            onPress={() => onOpenRootTask(choice.rootTaskId)}
            style={({ pressed }) => [styles.itemCardBodyPress, pressed && { opacity: 0.8 }]}
          >
            {cardContent}
          </Pressable>
          <View style={styles.itemFooterActionRow}>
            <Pressable
              testID={`bot-live-root-handle-blocked-${choice.rootTaskId}`}
              accessibilityRole="button"
              hitSlop={mobileCompact ? { top: 8, bottom: 8, left: 6, right: 6 } : undefined}
              onPress={() => onOpenBlockedForRoot(choice)}
              style={({ pressed }) => [
                styles.handleBlockedBtn,
                mobileCompact && styles.handleBlockedBtnCompact,
                {
                  borderColor: withColorAlpha(theme.colors.statusDanger, 0.45),
                  backgroundColor: withColorAlpha(theme.colors.statusDanger, 0.08),
                },
                pressed && { backgroundColor: withColorAlpha(theme.colors.statusDanger, 0.16) },
              ]}
            >
              <Icon name="AlertTriangle" size={11} color={theme.colors.statusDanger} />
              <Text style={[styles.handleBlockedBtnText, { color: theme.colors.statusDanger }]}>
                {t("botGraph.liveBlockedHandleAction")}
              </Text>
            </Pressable>
          </View>
        </View>
      );
    }

    return (
      <Pressable
        key={choice.rootTaskId}
        testID={`bot-live-root-card-${choice.rootTaskId}`}
        accessibilityRole="button"
        onLayout={handleCardLayout}
        onPress={() => onOpenRootTask(choice.rootTaskId)}
        style={({ pressed }) => [
          styles.itemCard,
          {
            backgroundColor: isWarningCard
              ? withColorAlpha(theme.colors.statusWarning, 0.05)
              : theme.colors.surface0,
            borderColor: isWarningCard
              ? withColorAlpha(theme.colors.statusWarning, 0.35)
              : theme.colors.border,
          },
          pressed && { backgroundColor: theme.colors.surface2 },
        ]}
      >
        {cardContent}
      </Pressable>
    );
  };

  const renderWorkspaceListCard = (wg: BotGraphTopologyWorkspaceGroup) => {
    const wsStatus = computeLiveWorkspaceStatus(wg);
    const { fullLabel } = formatWorkspaceParts(wg, fallbackWorkspaceLabel);
    const ownerName = sanitizeLiveText(wg.ownerName);

    let statusText = t("botGraph.liveStatusSettled");
    let statusColor = theme.colors.foregroundMuted;
    let statusBg = theme.colors.surface2;
    let agentSummary = translateCount(
      t,
      wsStatus.totalAgents,
      "botGraph.liveWsAgentsAllIdleOne",
      "botGraph.liveWsAgentsAllIdle",
    );
    if (wsStatus.state === "attention") {
      statusText = t("botGraph.liveStatusAttention");
      statusBg = blendOpaqueColor(theme.colors.surface0, theme.colors.statusDanger, 0.14);
      statusColor = ensureContrastColor(theme.colors.statusDanger, statusBg, 4.5);
      agentSummary = translateCount(
        t,
        wsStatus.totalAgents,
        "botGraph.liveWsAgentsAttentionOne",
        "botGraph.liveWsAgentsAttention",
      );
    } else if (wsStatus.state === "running") {
      statusText = t("botGraph.liveStatusRunning");
      statusColor = theme.colors.statusSuccess;
      statusBg = withColorAlpha(theme.colors.statusSuccess, 0.12);
      agentSummary = t("botGraph.liveWsAgentsRunning", {
        running: wsStatus.runningCount,
        total: wsStatus.totalAgents,
      });
    }

    const primaryRunningAgent =
      wg.activeAgents.find(
        (ag) =>
          (ag.runtimeStatus === "running" || ag.runtimeStatus === "initializing") &&
          ag.canCancel === true,
      ) ??
      wg.activeAgents.find(
        (ag) => ag.runtimeStatus === "running" || ag.runtimeStatus === "initializing",
      ) ??
      null;
    const effectiveHostId = hostId ?? topology.hostId;
    const hasCancelApi = Boolean(
      effectiveHostId && getTeamCollabHostEntry(effectiveHostId)?.cancelWorkspaceAgent,
    );
    const disabledReason = primaryRunningAgent?.cancelDisabledReason ?? null;
    const cancelDisabledReasonKey = primaryRunningAgent
      ? (getAgentCancelDisabledReasonLabelKey(disabledReason) ??
        (!primaryRunningAgent.activeTurnId ? "botGraph.wsAgentCancelDisabledMissingTurn" : null))
      : null;
    const canTriggerCancel = Boolean(
      onRequestCancelAgent &&
      hasCancelApi &&
      primaryRunningAgent &&
      primaryRunningAgent.canCancel === true &&
      !disabledReason &&
      primaryRunningAgent.activeTurnId &&
      wg.workspaceId,
    );
    const showCardCancelAction = Boolean(onRequestCancelAgent && primaryRunningAgent);
    const cardCancelBg = blendOpaqueColor(theme.colors.surface0, theme.colors.statusWarning, 0.12);
    const cardCancelFg = ensureContrastColor(theme.colors.statusWarning, cardCancelBg, 4.5);
    const wsDispatchPreview = selectWorkspaceDirectDispatchRows(
      wg,
      topology.bots,
      BOT_GRAPH_LIVE_WS_MAX_DIRECT_DISPATCH_ROWS,
    );
    const wsOverflowBot = wsDispatchPreview.primaryBotId
      ? (topology.bots.find((b) => b.botId === wsDispatchPreview.primaryBotId) ?? null)
      : null;

    return (
      <View
        key={wg.nodeKey}
        style={[
          styles.itemCard,
          { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
        ]}
      >
        <Pressable
          testID={`bot-live-ws-card-${wg.workspaceId ?? wg.nodeKey}`}
          accessibilityRole="button"
          onPress={() => onSelect({ kind: "workspace", workspace: wg })}
          style={({ pressed }) => [pressed && { opacity: 0.8 }]}
        >
          <View style={styles.itemTop}>
            <Text
              numberOfLines={1}
              style={[styles.itemTitle, styles.wsMonoTitle, { color: theme.colors.foreground }]}
            >
              {fullLabel}
            </Text>
            <View
              style={[
                styles.stagePill,
                { backgroundColor: statusBg, borderColor: withColorAlpha(statusColor, 0.3) },
              ]}
            >
              <Text style={[styles.stagePillText, { color: statusColor }]}>{statusText}</Text>
            </View>
          </View>
          <View style={styles.itemMetaRow}>
            <Text
              numberOfLines={1}
              style={[styles.itemMetaText, { color: theme.colors.foregroundMuted }]}
            >
              {ownerName ? t("botGraph.liveWsOwnerPrefix", { owner: ownerName }) : "—"}
            </Text>
            <Text
              numberOfLines={1}
              style={[styles.itemMetaText, styles.tabular, { color: theme.colors.foregroundMuted }]}
            >
              {agentSummary}
            </Text>
          </View>
        </Pressable>
        {wsDispatchPreview.rows.length > 0 ? (
          <View
            testID={`bot-live-ws-dispatches-${wg.workspaceId ?? wg.nodeKey}`}
            style={[styles.wsDispatchList, { borderTopColor: theme.colors.border }]}
          >
            {wsDispatchPreview.rows.map((row) => {
              const stMeta = getDirectDispatchStatusMeta(row.status, t, theme);
              const rowBot = row.sourceBotId
                ? (topology.bots.find((b) => b.botId === row.sourceBotId) ?? null)
                : null;
              return (
                <Pressable
                  key={row.key}
                  testID={`bot-live-ws-dispatch-row-${wg.workspaceId ?? wg.nodeKey}-${row.targetAgentId}`}
                  accessibilityRole="button"
                  onPress={() => {
                    if (rowBot && onOpenBotWorkspaces) {
                      onOpenBotWorkspaces(rowBot);
                    } else {
                      onSelect({ kind: "workspace", workspace: wg });
                    }
                  }}
                  style={styles.wsDispatchRow}
                >
                  <View style={[styles.wsDispatchDot, { backgroundColor: stMeta.color }]} />
                  <Text
                    numberOfLines={1}
                    style={[styles.wsDispatchTitle, { color: theme.colors.foreground }]}
                  >
                    {row.title}
                  </Text>
                  {row.sourceBotLabel ? (
                    <Text
                      numberOfLines={1}
                      style={[styles.wsDispatchMeta, { color: theme.colors.foregroundMuted }]}
                    >
                      {row.sourceBotLabel}
                    </Text>
                  ) : null}
                  <Text
                    numberOfLines={1}
                    style={[styles.wsDispatchStatus, { color: stMeta.color }]}
                  >
                    {stMeta.label}
                  </Text>
                </Pressable>
              );
            })}
            {wsDispatchPreview.overflowCount > 0 ? (
              <Pressable
                testID={`bot-live-ws-dispatches-more-${wg.workspaceId ?? wg.nodeKey}`}
                accessibilityRole="button"
                accessibilityLabel={t("botGraph.liveDirectDispatchesMoreA11y", {
                  count: wsDispatchPreview.overflowCount,
                })}
                onPress={() => {
                  if (wsOverflowBot && onOpenBotWorkspaces) {
                    onOpenBotWorkspaces(wsOverflowBot);
                  } else {
                    onSelect({ kind: "workspace", workspace: wg });
                  }
                }}
                style={styles.wsDispatchMoreRow}
              >
                <Text style={[styles.wsDispatchMoreText, { color: readableAccentOnSurface1 }]}>
                  {t("botGraph.liveDirectDispatchesMore", {
                    count: wsDispatchPreview.overflowCount,
                  })}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
        {showCardCancelAction && primaryRunningAgent ? (
          <View style={{ flexDirection: "row", justifyContent: "flex-end", marginTop: 6 }}>
            <Pressable
              testID={`bot-live-ws-cancel-${wg.workspaceId ?? wg.nodeKey}`}
              accessibilityRole="button"
              accessibilityLabel={
                !canTriggerCancel && cancelDisabledReasonKey
                  ? `${t("botGraph.wsAgentCancelAction")}: ${t(cancelDisabledReasonKey)}`
                  : t("botGraph.wsAgentCancelAction")
              }
              accessibilityState={{ disabled: !canTriggerCancel }}
              disabled={!canTriggerCancel}
              hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
              ref={(node) => {
                if (Platform.OS === "web") {
                  setWebElementTitle(
                    node,
                    !canTriggerCancel && cancelDisabledReasonKey
                      ? t(cancelDisabledReasonKey)
                      : undefined,
                  );
                }
              }}
              onPress={() => onRequestCancelAgent?.(wg, primaryRunningAgent)}
              style={[
                {
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  borderWidth: 1,
                  borderRadius: 6,
                  paddingHorizontal: 8,
                  paddingVertical: 4,
                  minHeight: 32,
                  borderColor: canTriggerCancel
                    ? withColorAlpha(theme.colors.statusWarning, 0.45)
                    : theme.colors.border,
                  backgroundColor: canTriggerCancel ? cardCancelBg : theme.colors.surface1,
                  opacity: canTriggerCancel ? 1 : 0.5,
                },
              ]}
            >
              <Icon
                name="Square"
                size={10}
                color={canTriggerCancel ? cardCancelFg : theme.colors.foregroundMuted}
              />
              <Text
                style={{
                  fontSize: 10,
                  fontWeight: canTriggerCancel ? "500" : "400",
                  color: canTriggerCancel ? cardCancelFg : theme.colors.foregroundMuted,
                }}
              >
                {t("botGraph.wsAgentCancelAction")}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </View>
    );
  };

  const graphPanelContent = (
    <View
      testID="bot-live-graph-panel"
      style={[
        styles.panel,
        isWideSplit && styles.graphPanelWide,
        { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
      ]}
    >
      {/* Minimal 1-line canvas header with corner badge key + 2 compact toggles */}
      <View
        testID="bot-live-canvas-header"
        style={[
          isCompactHeader ? styles.panelHeadStacked : styles.panelHead,
          { borderBottomColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <View style={isCompactHeader ? styles.panelHeadLeftStacked : styles.panelHeadLeft}>
          <View style={styles.panelHeadTitleRow}>
            <View style={styles.panelTitleCluster}>
              <Text
                numberOfLines={1}
                style={[styles.panelTitle, { color: theme.colors.foreground }]}
              >
                {panelTitle}
              </Text>
              <View
                testID="bot-live-archetype-badge"
                style={[
                  styles.archetypePill,
                  {
                    backgroundColor: theme.colors.surface2,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[styles.archetypePillText, { color: theme.colors.foregroundMuted }]}
                >
                  {getArchetypeLabel(canvasLayout.archetype, t)}
                </Text>
              </View>
            </View>
            {isCompactHeader ? (
              <View style={styles.panelHeadActions}>
                <Pressable
                  testID="bot-live-overlay-30d-toggle"
                  accessibilityRole="button"
                  accessibilityState={{ selected: show30dOverlay }}
                  onPress={onToggle30dOverlay}
                  style={[
                    styles.headBtn,
                    {
                      backgroundColor: show30dOverlay
                        ? withColorAlpha(theme.colors.accent, 0.16)
                        : theme.colors.surface0,
                      borderColor: show30dOverlay ? readableAccentOnSurface1 : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.headBtnText,
                      {
                        color: show30dOverlay ? readableAccentOnSurface1 : theme.colors.foreground,
                        fontWeight: show30dOverlay ? "600" : "500",
                      },
                    ]}
                  >
                    {t("botGraph.liveOverlay30d")}
                  </Text>
                </Pressable>
                {omittedIdleBotsCount > 0 ? (
                  <Pressable
                    testID="bot-live-idle-bots-toggle"
                    accessibilityRole="button"
                    accessibilityState={{ selected: showIdleBots }}
                    onPress={onToggleIdleBots}
                    style={[
                      styles.headBtn,
                      {
                        backgroundColor: showIdleBots
                          ? withColorAlpha(theme.colors.accent, 0.14)
                          : theme.colors.surface0,
                        borderColor: showIdleBots ? theme.colors.accent : theme.colors.border,
                      },
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.headBtnText,
                        {
                          color: showIdleBots ? theme.colors.accent : theme.colors.foreground,
                          fontWeight: showIdleBots ? "600" : "500",
                        },
                      ]}
                    >
                      {showIdleBots
                        ? t("botGraph.liveHideIdleBots", { count: omittedIdleBotsCount })
                        : t("botGraph.liveShowIdleBots", { count: omittedIdleBotsCount })}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
          </View>
          <View testID="bot-live-badge-legend" style={styles.badgeKeyRow}>
            <View style={styles.badgeKeyItem}>
              <View
                style={[styles.legendLineSolid, { backgroundColor: readableAccentOnSurface1 }]}
              />
              <Text style={[styles.badgeKeyLabel, { color: theme.colors.foregroundMuted }]}>
                {t("botGraph.liveEdgeKindDelegate")}
              </Text>
            </View>
            <View style={styles.badgeKeyItem}>
              <View style={styles.legendLineSegmented}>
                <View
                  style={[styles.legendDashSeg, { backgroundColor: theme.colors.statusWarning }]}
                />
                <View
                  style={[styles.legendDashSeg, { backgroundColor: theme.colors.statusWarning }]}
                />
              </View>
              <Text style={[styles.badgeKeyLabel, { color: theme.colors.foregroundMuted }]}>
                {t("botGraph.liveEdgeKindHandoff")}
              </Text>
            </View>
            <View style={styles.badgeKeyItem}>
              <View style={styles.legendLineSegmented}>
                <View
                  style={[styles.legendDotSeg, { backgroundColor: theme.colors.foregroundMuted }]}
                />
                <View
                  style={[styles.legendDotSeg, { backgroundColor: theme.colors.foregroundMuted }]}
                />
                <View
                  style={[styles.legendDotSeg, { backgroundColor: theme.colors.foregroundMuted }]}
                />
              </View>
              <Text style={[styles.badgeKeyLabel, { color: theme.colors.foregroundMuted }]}>
                {t("botGraph.liveEdgeKindSubagent")}
              </Text>
            </View>
            <View style={styles.badgeKeyItem}>
              <View
                style={[styles.legendLineBlocked, { backgroundColor: theme.colors.statusDanger }]}
              />
              <Text style={[styles.badgeKeyLabel, { color: theme.colors.statusDanger }]}>
                {t("botGraph.liveEdgeKindBlocked")}
              </Text>
            </View>
            <View
              testID="bot-live-layer-legend"
              accessibilityLabel={t("botGraph.liveLayerLegendPair")}
              style={styles.layerLegendGroup}
            >
              <View style={styles.badgeKeyItem}>
                <View
                  style={[styles.legendLineSolid, { backgroundColor: theme.colors.foreground }]}
                />
                <Text style={[styles.badgeKeyLabel, { color: theme.colors.foregroundMuted }]}>
                  {t("botGraph.liveLayerLegendLive")}
                </Text>
              </View>
              <Text style={[styles.badgeKeyLabel, { color: theme.colors.foregroundMuted }]}>·</Text>
              <View style={styles.badgeKeyItem}>
                <View style={styles.legendLineSegmented}>
                  <View
                    style={[
                      styles.legendDashSeg,
                      { backgroundColor: theme.colors.foregroundMuted },
                    ]}
                  />
                  <View
                    style={[
                      styles.legendDashSeg,
                      { backgroundColor: theme.colors.foregroundMuted },
                    ]}
                  />
                </View>
                <Text style={[styles.badgeKeyLabel, { color: theme.colors.foregroundMuted }]}>
                  {t("botGraph.liveLayerLegendHistory")}
                </Text>
              </View>
            </View>
            {chainHighlight.active ? (
              <View
                testID="bot-live-chain-banner"
                style={[
                  styles.chainBanner,
                  {
                    backgroundColor: withColorAlpha(theme.colors.accent, 0.12),
                    borderColor: withColorAlpha(theme.colors.accent, 0.38),
                  },
                ]}
              >
                <Text style={[styles.chainBannerText, { color: readableAccentOnSurface1 }]}>
                  {t("botGraph.liveChainHighlightSummary", {
                    nodes: chainHighlight.nodeCount,
                    edges: chainHighlight.edgeCount,
                  })}
                </Text>
                {(selectedNodeKey || selectedEdgeKey) && onClearSelection ? (
                  <Pressable
                    testID="bot-live-chain-clear-btn"
                    accessibilityRole="button"
                    onPress={() => {
                      setHoveredNodeKey(null);
                      setHoveredEdgeKey(null);
                      onClearSelection();
                    }}
                    style={[
                      styles.chainClearBtn,
                      { borderColor: withColorAlpha(theme.colors.accent, 0.45) },
                    ]}
                  >
                    <Text style={[styles.chainClearText, { color: readableAccentOnSurface1 }]}>
                      {t("botGraph.liveChainClearAction")}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
          </View>
        </View>

        {!isCompactHeader ? (
          <View style={styles.panelHeadActions}>
            <Pressable
              testID="bot-live-overlay-30d-toggle"
              accessibilityRole="button"
              accessibilityState={{ selected: show30dOverlay }}
              onPress={onToggle30dOverlay}
              style={[
                styles.headBtn,
                {
                  backgroundColor: show30dOverlay
                    ? withColorAlpha(theme.colors.accent, 0.16)
                    : theme.colors.surface0,
                  borderColor: show30dOverlay ? readableAccentOnSurface1 : theme.colors.border,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={[
                  styles.headBtnText,
                  {
                    color: show30dOverlay ? readableAccentOnSurface1 : theme.colors.foreground,
                    fontWeight: show30dOverlay ? "600" : "500",
                  },
                ]}
              >
                {t("botGraph.liveOverlay30d")}
              </Text>
            </Pressable>
            {omittedIdleBotsCount > 0 ? (
              <Pressable
                testID="bot-live-idle-bots-toggle"
                accessibilityRole="button"
                accessibilityState={{ selected: showIdleBots }}
                onPress={onToggleIdleBots}
                style={[
                  styles.headBtn,
                  {
                    backgroundColor: showIdleBots
                      ? withColorAlpha(theme.colors.accent, 0.14)
                      : theme.colors.surface0,
                    borderColor: showIdleBots ? theme.colors.accent : theme.colors.border,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.headBtnText,
                    {
                      color: showIdleBots ? theme.colors.accent : theme.colors.foreground,
                      fontWeight: showIdleBots ? "600" : "500",
                    },
                  ]}
                >
                  {showIdleBots
                    ? t("botGraph.liveHideIdleBots", { count: omittedIdleBotsCount })
                    : t("botGraph.liveShowIdleBots", { count: omittedIdleBotsCount })}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </View>

      {/* Compact Canvas Control Bar: Anomalies-only, Active filter tags, Auto-refresh, Last updated, Zoom/Reset */}
      <View
        testID="bot-live-canvas-controls"
        style={[
          styles.controlBar,
          {
            borderBottomColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
          },
        ]}
      >
        <View style={styles.controlBarLeft}>
          <Pressable
            testID="bot-live-anomalies-toggle"
            accessibilityRole="button"
            accessibilityState={{ selected: anomaliesOnly }}
            onPress={handleToggleAnomaliesOnly}
            style={[
              styles.controlChip,
              {
                backgroundColor: anomaliesOnly
                  ? blendOpaqueColor(theme.colors.surface1, theme.colors.statusWarning, 0.16)
                  : theme.colors.surface1,
                borderColor: anomaliesOnly ? theme.colors.statusWarning : theme.colors.border,
              },
            ]}
          >
            <Icon
              name="AlertTriangle"
              size={12}
              color={anomaliesOnly ? theme.colors.statusWarning : theme.colors.foregroundMuted}
            />
            <Text
              numberOfLines={1}
              style={[
                styles.controlChipText,
                styles.tabular,
                {
                  color: anomaliesOnly
                    ? ensureContrastColor(
                        theme.colors.statusWarning,
                        blendOpaqueColor(theme.colors.surface1, theme.colors.statusWarning, 0.16),
                        4.5,
                      )
                    : theme.colors.foreground,
                  fontWeight: anomaliesOnly ? "600" : "500",
                },
              ]}
            >
              {anomalyFocusBadgeCount > 0
                ? t("botGraph.liveAnomaliesOnlyCount", { count: anomalyFocusBadgeCount })
                : t("botGraph.liveAnomaliesOnly")}
            </Text>
          </Pressable>

          {activeFilterTags && activeFilterTags.length > 0 ? (
            <View testID="bot-live-active-filters" style={styles.activeFiltersRow}>
              {activeFilterTags.map((tag) => (
                <View
                  key={tag.key}
                  testID={`bot-live-filter-tag-${tag.key}`}
                  style={[
                    styles.filterTag,
                    {
                      backgroundColor: blendOpaqueColor(
                        theme.colors.surface1,
                        theme.colors.accent,
                        0.12,
                      ),
                      borderColor: withColorAlpha(readableAccentOnSurface1, 0.4),
                    },
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    style={[styles.filterTagText, { color: readableAccentOnSurface1 }]}
                  >
                    {tag.label}
                  </Text>
                  <Pressable
                    testID={`bot-live-filter-tag-remove-${tag.key}`}
                    accessibilityRole="button"
                    accessibilityLabel={t("botGraph.liveFilterRemoveTagA11y", {
                      label: tag.label,
                    })}
                    hitSlop={{ top: 6, bottom: 6, left: 4, right: 6 }}
                    onPress={tag.onRemove}
                    style={styles.filterTagRemove}
                  >
                    <Icon name="X" size={10} color={readableAccentOnSurface1} />
                  </Pressable>
                </View>
              ))}
              {onClearAllFilters ? (
                <Pressable
                  testID="bot-live-filter-clear-all"
                  accessibilityRole="button"
                  onPress={onClearAllFilters}
                  style={styles.filterClearAllBtn}
                >
                  <Text
                    style={[styles.filterClearAllText, { color: theme.colors.foregroundMuted }]}
                  >
                    {t("botGraph.liveFilterClearAll")}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>

        <View style={styles.controlBarRight}>
          {onToggleAutoRefresh ? (
            <Pressable
              ref={autoRefreshBtnRef}
              testID="bot-live-auto-refresh-toggle"
              accessibilityRole="button"
              accessibilityLabel={t("botGraph.liveAutoRefreshA11y")}
              accessibilityState={{ selected: autoRefreshEnabled }}
              onPress={onToggleAutoRefresh}
              style={[
                styles.controlChip,
                {
                  backgroundColor: autoRefreshEnabled
                    ? blendOpaqueColor(theme.colors.surface1, theme.colors.accent, 0.14)
                    : theme.colors.surface1,
                  borderColor: autoRefreshEnabled ? readableAccentOnSurface1 : theme.colors.border,
                },
              ]}
            >
              <Icon
                name="RefreshCw"
                size={11}
                color={autoRefreshEnabled ? readableAccentOnSurface1 : theme.colors.foregroundMuted}
              />
              <Text
                numberOfLines={1}
                style={[
                  styles.controlChipText,
                  styles.tabular,
                  {
                    color: autoRefreshEnabled ? readableAccentOnSurface1 : theme.colors.foreground,
                    fontWeight: autoRefreshEnabled ? "600" : "500",
                  },
                ]}
              >
                {autoRefreshEnabled
                  ? t("botGraph.liveAutoRefreshOn")
                  : t("botGraph.liveAutoRefreshOff")}
              </Text>
            </Pressable>
          ) : null}

          <Text
            testID="bot-live-last-updated"
            numberOfLines={1}
            style={[
              styles.lastUpdatedText,
              styles.tabular,
              { color: theme.colors.foregroundMuted },
            ]}
          >
            {lastUpdatedText
              ? t("botGraph.liveLastUpdated", { time: lastUpdatedText })
              : t("botGraph.liveLastUpdatedEmpty")}
          </Text>

          <View
            testID="bot-live-zoom-controls"
            style={[
              styles.zoomGroup,
              {
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              },
            ]}
          >
            <Pressable
              testID="bot-live-zoom-out-btn"
              accessibilityRole="button"
              accessibilityLabel={t("botGraph.liveZoomOutA11y")}
              disabled={canvasZoom <= LIVE_CANVAS_ZOOM_MIN}
              onPress={handleZoomOut}
              style={[styles.zoomIconBtn, canvasZoom <= LIVE_CANVAS_ZOOM_MIN && { opacity: 0.4 }]}
            >
              <Icon name="Minus" size={12} color={theme.colors.foreground} />
            </Pressable>
            <Text
              testID="bot-live-zoom-label"
              accessibilityLabel={t("botGraph.liveZoomLabelA11y", { pct: zoomPercent })}
              style={[styles.zoomLabelText, styles.tabular, { color: theme.colors.foreground }]}
            >
              {`${zoomPercent}%`}
            </Text>
            <Pressable
              testID="bot-live-zoom-in-btn"
              accessibilityRole="button"
              accessibilityLabel={t("botGraph.liveZoomInA11y")}
              disabled={canvasZoom >= LIVE_CANVAS_ZOOM_MAX}
              onPress={handleZoomIn}
              style={[styles.zoomIconBtn, canvasZoom >= LIVE_CANVAS_ZOOM_MAX && { opacity: 0.4 }]}
            >
              <Icon name="Plus" size={12} color={theme.colors.foreground} />
            </Pressable>
            <View style={[styles.zoomDivider, { backgroundColor: theme.colors.border }]} />
            <Pressable
              testID="bot-live-zoom-reset-btn"
              accessibilityRole="button"
              accessibilityLabel={t("botGraph.liveZoomResetA11y")}
              disabled={!isViewportModified}
              onPress={handleZoomReset}
              style={[styles.zoomResetBtn, !isViewportModified && { opacity: 0.5 }]}
            >
              <Icon name="RotateCcw" size={11} color={theme.colors.foregroundMuted} />
              <Text style={[styles.zoomResetText, { color: theme.colors.foreground }]}>
                {t("botGraph.liveZoomReset")}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>

      {anomaliesOnly && !anomalyFocus.hasVisibleCanvasAnomaly ? (
        <View
          testID="bot-live-anomaly-empty"
          style={[
            styles.anomalyEmptyBar,
            {
              backgroundColor: blendOpaqueColor(
                theme.colors.surface1,
                anomalyFocus.anomalyTriggerCount > 0
                  ? theme.colors.statusWarning
                  : theme.colors.statusSuccess,
                0.1,
              ),
              borderBottomColor: theme.colors.border,
            },
          ]}
        >
          <Text style={[styles.anomalyEmptyText, { color: theme.colors.foregroundMuted }]}>
            {anomalyFocus.anomalyTriggerCount > 0
              ? t("botGraph.liveAnomaliesTriggerOnlyHint", {
                  count: anomalyFocus.anomalyTriggerCount,
                })
              : t("botGraph.liveAnomaliesOnlyEmpty")}
          </Text>
        </View>
      ) : null}

      {/* Canvas Stage (4 columns when coordinator exists, 3 columns otherwise; ZERO trigger nodes!) */}
      <View
        ref={stageViewportRef}
        testID="bot-live-canvas-viewport"
        onLayout={(ev) => {
          const { width, height } = ev.nativeEvent.layout;
          if (width > 0 && height > 0) {
            setViewportSize((prev) =>
              Math.abs(prev.width - width) < 1 && Math.abs(prev.height - height) < 1
                ? prev
                : { width: Math.round(width), height: Math.round(height) },
            );
          }
        }}
        style={styles.stageScrollWrap}
      >
        <ScrollView
          ref={scrollHRef as React.Ref<never>}
          horizontal
          showsHorizontalScrollIndicator
          scrollEventThrottle={16}
          onScroll={(ev) => {
            const nextX = Math.max(0, Math.round(ev.nativeEvent.contentOffset.x));
            if (Math.abs(nextX - scrollOffsetRef.current.x) >= 1) {
              const next = { x: nextX, y: scrollOffsetRef.current.y };
              scrollOffsetRef.current = next;
              setScrollOffset(next);
            }
          }}
          style={[styles.stageScrollH, { backgroundColor: theme.colors.surface0 }]}
          contentContainerStyle={[
            styles.stageScrollHContent,
            { justifyContent: isCanvasCenteredH ? "center" : "flex-start" },
          ]}
        >
          <ScrollView
            ref={scrollVRef as React.Ref<never>}
            scrollEventThrottle={16}
            onScroll={(ev) => {
              const nextY = Math.max(0, Math.round(ev.nativeEvent.contentOffset.y));
              if (Math.abs(nextY - scrollOffsetRef.current.y) >= 1) {
                const next = { x: scrollOffsetRef.current.x, y: nextY };
                scrollOffsetRef.current = next;
                setScrollOffset(next);
              }
            }}
            style={[styles.stageScrollV, { backgroundColor: theme.colors.surface0 }]}
            contentContainerStyle={[
              styles.stageScrollVContent,
              { justifyContent: isCanvasCenteredV ? "center" : "flex-start" },
            ]}
          >
            <View
              testID="bot-live-canvas-spacer"
              style={{
                width: canvasSpacerSize.width,
                height: canvasSpacerSize.height,
                position: "relative",
              }}
            >
              <View
                ref={canvasStageRef}
                testID="bot-live-canvas"
                style={[
                  styles.stage,
                  {
                    width: canvasLayout.width,
                    height: canvasLayout.height,
                    backgroundColor: theme.colors.surface0,
                    transform: [
                      { translateX: canvasPan.x },
                      { translateY: canvasPan.y },
                      { scale: canvasZoom },
                    ],
                  },
                  Platform.OS === "web"
                    ? ({ transformOrigin: "0 0" } as Record<string, string>)
                    : null,
                ]}
              >
                {/* Hybrid Archetype Group Bands (quiet hairlines, no heavy nested cards) */}
                {canvasLayout.groupBoxes.map((gb) => (
                  <View
                    key={gb.groupKey}
                    testID={`bot-live-group-${gb.kind}`}
                    pointerEvents="none"
                    style={[
                      styles.hybridGroupBand,
                      {
                        left: gb.x,
                        top: gb.y,
                        width: gb.width,
                        height: gb.height,
                        borderColor: withColorAlpha(
                          gb.kind === "team" ? theme.colors.accent : theme.colors.border,
                          gb.kind === "team" ? 0.34 : 0.85,
                        ),
                        backgroundColor: withColorAlpha(
                          gb.kind === "team" ? theme.colors.accent : theme.colors.surface2,
                          gb.kind === "team" ? 0.04 : 0.32,
                        ),
                      },
                    ]}
                  >
                    <View style={styles.hybridGroupLabelRow}>
                      <Icon
                        name={gb.kind === "team" ? "Users" : "User"}
                        size={11}
                        color={
                          gb.kind === "team"
                            ? readableAccentOnSurface1
                            : theme.colors.foregroundMuted
                        }
                      />
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.hybridGroupLabel,
                          {
                            color:
                              gb.kind === "team"
                                ? readableAccentOnSurface1
                                : theme.colors.foregroundMuted,
                          },
                        ]}
                      >
                        {gb.kind === "team"
                          ? t("botGraph.liveGroupTeamCount", { count: gb.count })
                          : t("botGraph.liveGroupPersonalCount", { count: gb.count })}
                      </Text>
                    </View>
                  </View>
                ))}

                {/* Column Headers */}
                {canvasLayout.columns.map((col) => (
                  <View
                    key={`col:${col.col}`}
                    testID={`bot-live-col-header-${col.col}`}
                    style={[styles.colHeader, { left: col.x, top: col.y, width: col.width }]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[styles.colHeaderText, { color: theme.colors.foregroundMuted }]}
                    >
                      {renderColumnLabel(col.role, col.labelVariant)}
                    </Text>
                  </View>
                ))}

                {/* SVG Edges Overlay */}
                <GraphEdgeSvgOverlay
                  width={canvasLayout.width}
                  height={canvasLayout.height}
                  paths={svgPaths}
                  zIndex={2}
                />

                {/* Edge Count Capsules (siblings, never nested) */}
                {canvasLayout.edgePaths.map((ep) => {
                  const edgeStyle = resolveLiveEdgeStyle(
                    ep.isHistory,
                    ep.semantic,
                    ep.isBypass,
                    theme,
                  );
                  const capBg = theme.colors.surface1;
                  const capTextColor = ensureContrastColor(edgeStyle.stroke, capBg, 4.5);
                  const isEdgeInChain =
                    chainHighlight.active && chainHighlight.highlightedEdgeKeys.has(ep.edgeKey);
                  const isAnomalyEdge =
                    isAnomalyFilterDimming && anomalyFocus.anomalyEdgeKeys.has(ep.edgeKey);
                  const isEdgeDimmed = chainHighlight.active
                    ? !isEdgeInChain
                    : isAnomalyFilterDimming && !isAnomalyEdge;
                  const isEdgeActive = activePreviewEdgeKey === ep.edgeKey;
                  const fromLabel = resolveNodeShortLabel(ep.fromNodeKey);
                  const toLabel = resolveNodeShortLabel(ep.toNodeKey);
                  const capAriaLabel = t("botGraph.liveEdgePreviewAria", {
                    from: fromLabel,
                    to: toLabel,
                    count: ep.count,
                  });
                  return (
                    <Pressable
                      key={`cap:${ep.edgeKey}`}
                      testID={`bot-live-edge-cap-${ep.edgeKey}`}
                      accessibilityRole="button"
                      accessibilityLabel={capAriaLabel}
                      onPress={() => handleEdgePress(ep)}
                      onHoverIn={() => setHoveredEdgeKey(ep.edgeKey)}
                      onHoverOut={() =>
                        setHoveredEdgeKey((cur) => (cur === ep.edgeKey ? null : cur))
                      }
                      onFocus={() => setFocusedEdgeKey(ep.edgeKey)}
                      onBlur={() => setFocusedEdgeKey((cur) => (cur === ep.edgeKey ? null : cur))}
                      style={[
                        styles.edgeCap,
                        {
                          left: Math.max(4, ep.midX - LIVE_EDGE_CAP_MIN_WIDTH / 2),
                          top: Math.max(4, ep.midY - LIVE_EDGE_CAP_HEIGHT / 2),
                          backgroundColor: capBg,
                          borderColor: isEdgeActive ? theme.colors.foreground : edgeStyle.stroke,
                          borderWidth: isEdgeActive ? 2 : 1.5,
                          opacity: isEdgeDimmed ? 0.28 : 1,
                          zIndex: isEdgeActive ? 12 : 4,
                        },
                      ]}
                    >
                      <Text style={[styles.edgeCapText, { color: capTextColor }]}>{ep.count}</Text>
                    </Pressable>
                  );
                })}

                {/* Column 0: Owners / Members */}
                {canvasLayout.ownerRects.map((rect) => {
                  const m = memberByKey.get(rect.nodeKey);
                  if (!m) return null;
                  const isSelected = selectedKey === m.nodeKey;
                  const inChain = isNodeInChain(m.nodeKey);
                  const isAnomalyLit = isNodeAnomalyHighlighted(m.nodeKey);
                  const opacity = nodeOpacity(m.nodeKey);
                  let ownerBorderColor = theme.colors.border;
                  if (isSelected || inChain) {
                    ownerBorderColor = theme.colors.accent;
                  } else if (isAnomalyLit) {
                    ownerBorderColor = theme.colors.statusWarning;
                  }
                  return (
                    <View
                      key={rect.nodeKey}
                      style={[
                        styles.nodeWrapper,
                        {
                          left: rect.x,
                          top: rect.y,
                          width: rect.width,
                          height: rect.height,
                          opacity,
                          zIndex: isSelected || hoveredNodeKey === m.nodeKey ? 9 : 5,
                        },
                      ]}
                    >
                      <Pressable
                        testID={`graph-node-${m.nodeKey}`}
                        accessibilityRole="button"
                        onPress={() => onSelect({ kind: "member", member: m })}
                        onHoverIn={() => setHoveredNodeKey(m.nodeKey)}
                        onHoverOut={() =>
                          setHoveredNodeKey((cur) => (cur === m.nodeKey ? null : cur))
                        }
                        style={[
                          styles.nodeCard,
                          {
                            backgroundColor: theme.colors.surface1,
                            borderColor: ownerBorderColor,
                            borderWidth: isSelected || inChain ? 2 : 1,
                          },
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={[styles.nodeTitle, { color: theme.colors.foreground }]}
                        >
                          {sanitizeLiveText(m.name) || m.memberId}
                        </Text>
                        <Text
                          numberOfLines={1}
                          style={[styles.nodeSub, { color: theme.colors.foregroundMuted }]}
                        >
                          {t("botGraph.liveOwnerRole")}
                        </Text>
                      </Pressable>
                    </View>
                  );
                })}

                {/* Columns 1 & 2: Coordinator & Execution Bots with Four-Corner Port Badges */}
                {canvasLayout.botRects.map((rect) => {
                  const bot = botByKey.get(rect.nodeKey);
                  if (!bot) return null;
                  const isSelected = selectedKey === bot.nodeKey;
                  const corners = computeLiveBotCornerBadges({
                    bot,
                    historyCount: historyCountsByBot.get(bot.botId) ?? 0,
                    referenceIso: topology.generatedAt,
                  });
                  const statusColors = resolveBotStatusBadgeColors(corners.status.kind, theme);
                  const isWarnBorder =
                    corners.status.kind === "waiting_permission" ||
                    corners.status.kind === "pending" ||
                    corners.status.kind === "blocked";
                  const inChain = isNodeInChain(bot.nodeKey);
                  const isAnomalyLit = isNodeAnomalyHighlighted(bot.nodeKey);
                  const opacity = nodeOpacity(bot.nodeKey);
                  let botBorderColor = theme.colors.border;
                  if (isSelected || inChain) {
                    botBorderColor = theme.colors.accent;
                  } else if (corners.status.kind === "blocked") {
                    botBorderColor = blendOpaqueColor(
                      theme.colors.surface1,
                      theme.colors.statusDanger,
                      0.65,
                    );
                  } else if (isWarnBorder || isAnomalyLit) {
                    botBorderColor = blendOpaqueColor(
                      theme.colors.surface1,
                      theme.colors.statusWarning,
                      0.58,
                    );
                  }
                  const botHasTopLeft = Boolean(corners.firstScheduleTime);
                  const topBadgeMaxW = computeLivePortBadgeMaxWidth(
                    rect.width,
                    botHasTopLeft ? "paired" : "single",
                  );
                  const { histMaxWidth: botHistMaxW, outMaxWidth: botOutMaxW } =
                    computeLiveBottomPortBadgeMaxWidths(rect.width, show30dOverlay);

                  let statusText = t("botGraph.liveStatusIdle");
                  if (corners.status.kind === "waiting_permission") {
                    statusText = t(
                      corners.status.count === 1
                        ? "botGraph.officeBadgeApprovalShortOne"
                        : "botGraph.officeBadgeApprovalShort",
                      { count: corners.status.count },
                    );
                  } else if (corners.status.kind === "blocked") {
                    statusText = t("botGraph.liveStatusStuck");
                  } else if (corners.status.kind === "pending") {
                    statusText = t("botGraph.liveStatusWaitingReply", {
                      count: corners.status.count,
                    });
                  } else if (corners.status.kind === "downstream") {
                    statusText = t("botGraph.blockedByCalleeCount", {
                      count: corners.status.count,
                    });
                  } else if (corners.status.kind === "upstream") {
                    statusText = t("botGraph.runtimeStatusDelegationWaiting");
                  } else if (corners.status.kind === "unread") {
                    statusText = t("botGraph.liveStatusUnread", {
                      count: corners.status.count,
                    });
                  } else if (corners.status.kind === "running") {
                    statusText = t("botGraph.liveStatusRunning");
                  }

                  const botShortLabel = getBotDisplayShortLabel(bot, fallbackBotLabel);
                  const showBotSub = shouldShowBotSubtitle(bot, fallbackBotLabel);
                  const botFullName = sanitizeLiveText(bot.name);
                  const botOutgoing = resolveBotOutgoing(bot);
                  const outText = botOutgoing?.text ?? null;
                  const isBlockedOut = botOutgoing?.isBlocked ?? false;

                  return (
                    <View
                      key={rect.nodeKey}
                      style={[
                        styles.nodeWrapper,
                        {
                          left: rect.x,
                          top: rect.y,
                          width: rect.width,
                          height: rect.height,
                          opacity,
                          zIndex: isSelected || hoveredNodeKey === bot.nodeKey ? 9 : 5,
                        },
                      ]}
                    >
                      {/* Main Bot Card Body */}
                      <Pressable
                        testID={`graph-node-${bot.nodeKey}`}
                        accessibilityRole="button"
                        onPress={() => onSelect({ kind: "bot", bot })}
                        onHoverIn={() => setHoveredNodeKey(bot.nodeKey)}
                        onHoverOut={() =>
                          setHoveredNodeKey((cur) => (cur === bot.nodeKey ? null : cur))
                        }
                        style={[
                          styles.nodeCard,
                          {
                            backgroundColor: isWarnBorder
                              ? blendOpaqueColor(
                                  theme.colors.surface1,
                                  theme.colors.statusWarning,
                                  0.06,
                                )
                              : theme.colors.surface1,
                            borderColor: botBorderColor,
                            borderWidth: isSelected || inChain ? 2 : 1,
                          },
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={[styles.nodeTitle, { color: theme.colors.foreground }]}
                        >
                          {botShortLabel}
                        </Text>
                        {showBotSub ? (
                          <Text
                            testID={`bot-node-sub-${bot.botId}`}
                            numberOfLines={1}
                            style={[styles.nodeSub, { color: theme.colors.foregroundMuted }]}
                          >
                            {botFullName}
                          </Text>
                        ) : null}
                      </Pressable>

                      {/* Top-Left Corner Badge: IN (upcoming schedule) */}
                      {corners.firstScheduleTime
                        ? (() => {
                            const scheduleBadgeText =
                              corners.extraScheduleCount > 0
                                ? `${corners.firstScheduleTime} (${t("botGraph.liveScheduleMoreCount", { count: corners.extraScheduleCount })})`
                                : corners.firstScheduleTime;
                            const scheduleTooltip = t("botGraph.liveScheduleBadgeTooltip", {
                              time: scheduleBadgeText,
                            });
                            return (
                              <Pressable
                                ref={(node) => setWebElementTitle(node, scheduleTooltip)}
                                testID={`bot-badge-in-${bot.botId}`}
                                accessibilityRole="button"
                                accessibilityLabel={scheduleTooltip}
                                onPress={() => onOpenBotSchedules(bot)}
                                style={[
                                  styles.portBadge,
                                  styles.portTopLeft,
                                  {
                                    maxWidth: topBadgeMaxW,
                                    backgroundColor: theme.colors.surface1,
                                    borderColor: blendOpaqueColor(
                                      theme.colors.surface1,
                                      readableAccentOnSurface1,
                                      0.72,
                                    ),
                                  },
                                ]}
                              >
                                <Icon name="Clock" size={10} color={readableAccentOnSurface1} />
                                <Text
                                  numberOfLines={1}
                                  style={[
                                    styles.portBadgeText,
                                    { color: readableAccentOnSurface1 },
                                  ]}
                                >
                                  {scheduleBadgeText}
                                </Text>
                              </Pressable>
                            );
                          })()
                        : null}

                      {/* Top-Right Corner Badge: STATUS */}
                      <Pressable
                        testID={`bot-badge-status-${bot.botId}`}
                        accessibilityRole="button"
                        onPress={() => onSelect({ kind: "bot", bot })}
                        style={[
                          styles.portBadge,
                          styles.portTopRight,
                          {
                            maxWidth: topBadgeMaxW,
                            backgroundColor: statusColors.bg,
                            borderColor: statusColors.border,
                          },
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={[styles.portBadgeText, { color: statusColors.fg }]}
                        >
                          {statusText}
                        </Text>
                      </Pressable>

                      {/* Bottom-Right Corner Badge: OUT */}
                      {outText ? (
                        <Pressable
                          testID={`bot-badge-out-${bot.botId}`}
                          accessibilityRole="button"
                          accessibilityLabel={
                            isBlockedOut
                              ? t("botGraph.liveOpenBotBlockedA11y", {
                                  name: botShortLabel,
                                  count: bot.outgoingSummary?.blockedCount ?? 0,
                                })
                              : outText
                          }
                          onPress={(ev?: { stopPropagation?: () => void }) => {
                            ev?.stopPropagation?.();
                            if (isBlockedOut && onOpenBotBlockedTasks) {
                              onOpenBotBlockedTasks(bot);
                            } else if (onOpenBotWorkspaces && botOutgoing?.opensWorkspaces) {
                              onOpenBotWorkspaces(bot);
                            } else {
                              onSelect({ kind: "bot", bot });
                            }
                          }}
                          style={[
                            styles.portBadge,
                            styles.portBottomRight,
                            {
                              maxWidth: botOutMaxW,
                              backgroundColor: isBlockedOut
                                ? blendOpaqueColor(
                                    theme.colors.surface1,
                                    theme.colors.statusDanger,
                                    0.16,
                                  )
                                : theme.colors.surface2,
                              borderColor: isBlockedOut
                                ? blendOpaqueColor(
                                    theme.colors.surface1,
                                    theme.colors.statusDanger,
                                    0.62,
                                  )
                                : theme.colors.border,
                            },
                          ]}
                        >
                          <Icon
                            name="ArrowUpRight"
                            size={10}
                            color={
                              isBlockedOut
                                ? ensureContrastColor(
                                    theme.colors.statusDanger,
                                    blendOpaqueColor(
                                      theme.colors.surface1,
                                      theme.colors.statusDanger,
                                      0.16,
                                    ),
                                    4.5,
                                  )
                                : theme.colors.foreground
                            }
                          />
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.portBadgeText,
                              {
                                color: isBlockedOut
                                  ? ensureContrastColor(
                                      theme.colors.statusDanger,
                                      blendOpaqueColor(
                                        theme.colors.surface1,
                                        theme.colors.statusDanger,
                                        0.16,
                                      ),
                                      4.5,
                                    )
                                  : theme.colors.foreground,
                              },
                            ]}
                          >
                            {outText}
                          </Text>
                        </Pressable>
                      ) : null}

                      {/* Bottom-Left Corner Badge: 30d HISTORY (hidden by default!) */}
                      {show30dOverlay ? (
                        <View
                          testID={`bot-badge-hist-${bot.botId}`}
                          style={[
                            styles.portBadge,
                            styles.portBottomLeft,
                            {
                              maxWidth: botHistMaxW,
                              backgroundColor: theme.colors.surface2,
                              borderColor: theme.colors.border,
                            },
                          ]}
                        >
                          <Text
                            numberOfLines={1}
                            style={[styles.portBadgeText, { color: theme.colors.foregroundMuted }]}
                          >
                            {t("botGraph.liveHistoryBadge", { count: corners.historyCount })}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  );
                })}

                {/* Outbound Column: Active / Pending Workspaces with Four-Corner Port Badges */}
                {canvasLayout.workspaceRects.map((rect) => {
                  const wg = wsByKey.get(rect.nodeKey);
                  if (!wg) return null;
                  const isSelected = selectedKey === wg.nodeKey;
                  const wsStatus = computeLiveWorkspaceStatus(wg);
                  const { repo, branch } = formatWorkspaceParts(wg, fallbackWorkspaceLabel);
                  const ownerName = sanitizeLiveText(wg.ownerName);
                  let statusKind: "blocked" | "running" | "idle" = "idle";
                  let wsStatusText = t("botGraph.liveStatusSettled");
                  if (wsStatus.state === "attention") {
                    statusKind = "blocked";
                    wsStatusText = t("botGraph.liveStatusAttention");
                  } else if (wsStatus.state === "running") {
                    statusKind = "running";
                    wsStatusText = t("botGraph.liveStatusRunning");
                  }
                  const statusColors = resolveBotStatusBadgeColors(statusKind, theme);
                  const wsSubtitleParts: string[] = [];
                  if (ownerName) {
                    wsSubtitleParts.push(t("botGraph.liveWsOwnerPrefix", { owner: ownerName }));
                  }
                  const callerLabel = sanitizeLiveText(wg.requester ?? wg.callerBotId);
                  if (callerLabel && callerLabel !== ownerName) {
                    wsSubtitleParts.push(
                      t("botGraph.liveWsDispatcherPrefix", { caller: callerLabel }),
                    );
                  }
                  const wsSubtitle =
                    wsSubtitleParts.length > 0 ? wsSubtitleParts.join(" · ") : null;
                  const wsTaskTitle = sanitizeLiveText(wg.activeTaskTitle);
                  const wsElapsed =
                    wsStatus.state === "running"
                      ? formatLiveElapsedDuration(wg.activeTurnStartedAt, elapsedNowMs)
                      : null;
                  const wsModelLabel = formatCompactModelLabel(
                    wg.provider,
                    wg.model,
                    wg.thinkingOptionId,
                  );
                  const wsHostStatusKey =
                    wg.hostStatus === "offline" || wg.hostStatus === "error"
                      ? getWorkspaceHostStatusLabelKey(wg.hostStatus)
                      : null;
                  const wsPrStateKey = getWorkspacePrStateLabelKey(wg.prState);
                  const wsSafePrUrl = sanitizeRelatedPrUrl(wg.relatedPrUrl);
                  const wsModelParts: string[] = [];
                  if (wsElapsed) {
                    wsModelParts.push(wsElapsed);
                  }
                  if (wsModelLabel) {
                    wsModelParts.push(wsModelLabel);
                  }
                  const wsModelLine = wsModelParts.length > 0 ? wsModelParts.join(" · ") : null;
                  const wsPrBadgeLabel = (() => {
                    if (!wsSafePrUrl && !wsPrStateKey) return null;
                    return wsPrStateKey
                      ? `${t("botGraph.liveWsPrLink")} ${t(wsPrStateKey)}`
                      : t("botGraph.liveWsPrLink");
                  })();
                  const wsHasStatusRow = Boolean(
                    wsHostStatusKey || wg.isDirty === true || wsPrBadgeLabel,
                  );
                  const wsBlockedCount = wg.outgoingSummary?.blockedCount ?? 0;
                  const wsInChain = isNodeInChain(wg.nodeKey);
                  const wsAnomalyLit = isNodeAnomalyHighlighted(wg.nodeKey);
                  const wsOpacity = nodeOpacity(wg.nodeKey);
                  let wsBorderColor = theme.colors.border;
                  if (isSelected || wsInChain) {
                    wsBorderColor = theme.colors.accent;
                  } else if (wsAnomalyLit) {
                    wsBorderColor = theme.colors.statusWarning;
                  }
                  const wsTopMaxW = computeLivePortBadgeMaxWidth(rect.width, "paired");
                  const wsHasBottomLeft = show30dOverlay && wg.archivedCount > 0;
                  const wsBottomMaxW = computeLivePortBadgeMaxWidth(
                    rect.width,
                    wsHasBottomLeft ? "paired" : "single",
                  );
                  const wsDispatchPreview = selectWorkspaceDirectDispatchRows(
                    wg,
                    topology.bots,
                    BOT_GRAPH_LIVE_WS_MAX_DIRECT_DISPATCH_ROWS,
                  );
                  const wsOverflowBot = wsDispatchPreview.primaryBotId
                    ? (botByKey.get(`bot:${wsDispatchPreview.primaryBotId}`) ??
                      topology.bots.find((b) => b.botId === wsDispatchPreview.primaryBotId) ??
                      null)
                    : null;

                  return (
                    <View
                      key={rect.nodeKey}
                      style={[
                        styles.nodeWrapper,
                        {
                          left: rect.x,
                          top: rect.y,
                          width: rect.width,
                          height: rect.height,
                          opacity: wsOpacity,
                          zIndex: isSelected || hoveredNodeKey === wg.nodeKey ? 9 : 5,
                        },
                      ]}
                    >
                      <View
                        style={[
                          styles.nodeCard,
                          styles.wsNodeCard,
                          {
                            backgroundColor: theme.colors.surface1,
                            borderColor: wsBorderColor,
                            borderWidth: isSelected || wsInChain ? 2 : 1,
                          },
                        ]}
                      >
                        <Pressable
                          testID={`graph-node-${wg.nodeKey}`}
                          accessibilityRole="button"
                          onPress={() => onSelect({ kind: "workspace", workspace: wg })}
                          onHoverIn={() => setHoveredNodeKey(wg.nodeKey)}
                          onHoverOut={() =>
                            setHoveredNodeKey((cur) => (cur === wg.nodeKey ? null : cur))
                          }
                          style={styles.wsCardBodyPress}
                        >
                          <Text
                            numberOfLines={1}
                            style={[styles.wsRepoText, { color: theme.colors.foregroundMuted }]}
                          >
                            {repo}
                          </Text>
                          {branch ? (
                            <Text
                              numberOfLines={1}
                              style={[styles.wsBranchText, { color: theme.colors.foreground }]}
                            >
                              {branch}
                            </Text>
                          ) : null}
                          {wsSubtitle ? (
                            <Text
                              numberOfLines={1}
                              style={[styles.nodeSub, { color: theme.colors.foregroundMuted }]}
                            >
                              {wsSubtitle}
                            </Text>
                          ) : null}
                          {wsTaskTitle ? (
                            <Text
                              testID={`ws-task-title-${wg.workspaceId ?? wg.nodeKey}`}
                              numberOfLines={1}
                              style={[styles.wsMetaText, { color: theme.colors.foreground }]}
                            >
                              {wsTaskTitle}
                            </Text>
                          ) : null}
                          {wsModelLine ? (
                            <Text
                              testID={`ws-meta-line-${wg.workspaceId ?? wg.nodeKey}`}
                              numberOfLines={1}
                              style={[
                                styles.wsMetaText,
                                styles.tabular,
                                { color: theme.colors.foregroundMuted },
                              ]}
                            >
                              {wsModelLine}
                            </Text>
                          ) : null}
                          {wsHasStatusRow ? (
                            <View
                              testID={`ws-status-row-${wg.workspaceId ?? wg.nodeKey}`}
                              style={styles.wsStatusBadgeRow}
                            >
                              {wsHostStatusKey ? (
                                <View style={styles.wsStatusInline}>
                                  <View
                                    testID={`ws-host-status-${wg.workspaceId ?? wg.nodeKey}`}
                                    style={[
                                      styles.wsHostDot,
                                      {
                                        backgroundColor:
                                          wg.hostStatus === "error"
                                            ? theme.colors.statusDanger
                                            : theme.colors.foregroundMuted,
                                      },
                                    ]}
                                  />
                                  <Text
                                    numberOfLines={1}
                                    style={[
                                      styles.wsMetaText,
                                      {
                                        color:
                                          wg.hostStatus === "error"
                                            ? ensureContrastColor(
                                                theme.colors.statusDanger,
                                                theme.colors.surface1,
                                                4.5,
                                              )
                                            : theme.colors.foregroundMuted,
                                      },
                                    ]}
                                  >
                                    {t(wsHostStatusKey)}
                                  </Text>
                                </View>
                              ) : null}
                              {wg.isDirty === true ? (
                                <Text
                                  style={[
                                    styles.wsMetaText,
                                    {
                                      color: ensureContrastColor(
                                        theme.colors.statusWarning,
                                        theme.colors.surface1,
                                        4.5,
                                      ),
                                      fontWeight: "600",
                                    },
                                  ]}
                                >
                                  {t("botGraph.liveWsDirtyBadge")}
                                </Text>
                              ) : null}
                              {wsPrBadgeLabel ? (
                                <Text
                                  testID={`ws-pr-badge-${wg.workspaceId ?? wg.nodeKey}`}
                                  numberOfLines={1}
                                  style={[
                                    styles.wsMetaText,
                                    {
                                      color:
                                        wg.prState === "merged"
                                          ? theme.colors.foregroundMuted
                                          : readableAccentOnSurface1,
                                      fontWeight: "500",
                                    },
                                  ]}
                                >
                                  {wsPrBadgeLabel}
                                </Text>
                              ) : null}
                            </View>
                          ) : null}
                        </Pressable>
                        {wsDispatchPreview.rows.length > 0 ? (
                          <View
                            testID={`ws-dispatches-${wg.workspaceId ?? wg.nodeKey}`}
                            style={[styles.wsDispatchList, { borderTopColor: theme.colors.border }]}
                          >
                            {wsDispatchPreview.rows.map((row) => {
                              const stMeta = getDirectDispatchStatusMeta(row.status, t, theme);
                              const rowBot = row.sourceBotId
                                ? (botByKey.get(`bot:${row.sourceBotId}`) ??
                                  topology.bots.find((b) => b.botId === row.sourceBotId) ??
                                  null)
                                : null;
                              return (
                                <Pressable
                                  key={row.key}
                                  testID={`ws-dispatch-row-${wg.workspaceId ?? wg.nodeKey}-${row.targetAgentId}`}
                                  accessibilityRole="button"
                                  onHoverIn={() => setHoveredNodeKey(wg.nodeKey)}
                                  onHoverOut={() =>
                                    setHoveredNodeKey((cur) => (cur === wg.nodeKey ? null : cur))
                                  }
                                  onPress={() => {
                                    if (rowBot && onOpenBotWorkspaces) {
                                      onOpenBotWorkspaces(rowBot);
                                    } else {
                                      onSelect({ kind: "workspace", workspace: wg });
                                    }
                                  }}
                                  style={styles.wsDispatchRow}
                                >
                                  <View
                                    style={[
                                      styles.wsDispatchDot,
                                      { backgroundColor: stMeta.color },
                                    ]}
                                  />
                                  <Text
                                    numberOfLines={1}
                                    style={[
                                      styles.wsDispatchTitle,
                                      { color: theme.colors.foreground },
                                    ]}
                                  >
                                    {row.title}
                                  </Text>
                                  {row.sourceBotLabel ? (
                                    <Text
                                      numberOfLines={1}
                                      style={[
                                        styles.wsDispatchMeta,
                                        { color: theme.colors.foregroundMuted },
                                      ]}
                                    >
                                      {row.sourceBotLabel}
                                    </Text>
                                  ) : null}
                                  <Text
                                    numberOfLines={1}
                                    style={[styles.wsDispatchStatus, { color: stMeta.color }]}
                                  >
                                    {stMeta.label}
                                  </Text>
                                </Pressable>
                              );
                            })}
                            {wsDispatchPreview.overflowCount > 0 ? (
                              <Pressable
                                testID={`ws-dispatches-more-${wg.workspaceId ?? wg.nodeKey}`}
                                accessibilityRole="button"
                                accessibilityLabel={t("botGraph.liveDirectDispatchesMoreA11y", {
                                  count: wsDispatchPreview.overflowCount,
                                })}
                                onHoverIn={() => setHoveredNodeKey(wg.nodeKey)}
                                onHoverOut={() =>
                                  setHoveredNodeKey((cur) => (cur === wg.nodeKey ? null : cur))
                                }
                                onPress={() => {
                                  if (wsOverflowBot && onOpenBotWorkspaces) {
                                    onOpenBotWorkspaces(wsOverflowBot);
                                  } else {
                                    onSelect({ kind: "workspace", workspace: wg });
                                  }
                                }}
                                style={styles.wsDispatchMoreRow}
                              >
                                <Text
                                  style={[
                                    styles.wsDispatchMoreText,
                                    { color: readableAccentOnSurface1 },
                                  ]}
                                >
                                  {t("botGraph.liveDirectDispatchesMore", {
                                    count: wsDispatchPreview.overflowCount,
                                  })}
                                </Text>
                              </Pressable>
                            ) : null}
                          </View>
                        ) : null}
                      </View>

                      {/* Top-Left: IN agents count */}
                      <Pressable
                        testID={`ws-badge-in-${wg.workspaceId ?? wg.nodeKey}`}
                        accessibilityRole="button"
                        onPress={() => onSelect({ kind: "workspace", workspace: wg })}
                        style={[
                          styles.portBadge,
                          styles.portTopLeft,
                          {
                            maxWidth: wsTopMaxW,
                            backgroundColor: theme.colors.surface1,
                            borderColor: blendOpaqueColor(
                              theme.colors.surface1,
                              readableAccentOnSurface1,
                              0.72,
                            ),
                          },
                        ]}
                      >
                        <Icon name="ArrowRight" size={10} color={readableAccentOnSurface1} />
                        <Text
                          numberOfLines={1}
                          style={[styles.portBadgeText, { color: readableAccentOnSurface1 }]}
                        >
                          {translateCount(
                            t,
                            wsStatus.totalAgents,
                            "botGraph.liveWsIncomingAgentsOne",
                            "botGraph.liveWsIncomingAgents",
                          )}
                        </Text>
                      </Pressable>

                      {/* Top-Right: STATUS */}
                      <View
                        testID={`ws-badge-status-${wg.workspaceId ?? wg.nodeKey}`}
                        style={[
                          styles.portBadge,
                          styles.portTopRight,
                          {
                            maxWidth: wsTopMaxW,
                            backgroundColor: statusColors.bg,
                            borderColor: statusColors.border,
                          },
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={[styles.portBadgeText, { color: statusColors.fg }]}
                        >
                          {wsStatusText}
                        </Text>
                      </View>

                      {/* Bottom-Right: only render when workspace has blocked items (avoids duplicate agents pill) */}
                      {wsBlockedCount > 0 ? (
                        <Pressable
                          testID={`ws-badge-out-${wg.workspaceId ?? wg.nodeKey}`}
                          accessibilityRole="button"
                          onPress={() => onSelect({ kind: "workspace", workspace: wg })}
                          style={[
                            styles.portBadge,
                            styles.portBottomRight,
                            {
                              maxWidth: wsBottomMaxW,
                              backgroundColor: blendOpaqueColor(
                                theme.colors.surface1,
                                theme.colors.statusDanger,
                                0.16,
                              ),
                              borderColor: blendOpaqueColor(
                                theme.colors.surface1,
                                theme.colors.statusDanger,
                                0.62,
                              ),
                            },
                          ]}
                        >
                          <Icon
                            name="ArrowUpRight"
                            size={10}
                            color={ensureContrastColor(
                              theme.colors.statusDanger,
                              blendOpaqueColor(
                                theme.colors.surface1,
                                theme.colors.statusDanger,
                                0.16,
                              ),
                              4.5,
                            )}
                          />
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.portBadgeText,
                              {
                                color: ensureContrastColor(
                                  theme.colors.statusDanger,
                                  blendOpaqueColor(
                                    theme.colors.surface1,
                                    theme.colors.statusDanger,
                                    0.16,
                                  ),
                                  4.5,
                                ),
                              },
                            ]}
                          >
                            {t("botGraph.liveOutSummaryBlocked", { count: wsBlockedCount })}
                          </Text>
                        </Pressable>
                      ) : null}

                      {/* Bottom-Left: 30d history (hidden by default) */}
                      {show30dOverlay && wg.archivedCount > 0 ? (
                        <View
                          testID={`ws-badge-hist-${wg.workspaceId ?? wg.nodeKey}`}
                          style={[
                            styles.portBadge,
                            styles.portBottomLeft,
                            {
                              maxWidth: wsBottomMaxW,
                              backgroundColor: theme.colors.surface2,
                              borderColor: theme.colors.border,
                            },
                          ]}
                        >
                          <Text
                            numberOfLines={1}
                            style={[styles.portBadgeText, { color: theme.colors.foregroundMuted }]}
                          >
                            {t("botGraph.liveHistoryBadge", { count: wg.archivedCount })}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  );
                })}
              </View>
            </View>
          </ScrollView>
        </ScrollView>
        {/* Edge Hover / Keyboard Focus Preview rendered OUTSIDE zoom transform, clamped in viewport coords */}
        {activeEdgePreview && graphPanelWidth >= 560
          ? (() => {
              const { edgePath, detail } = activeEdgePreview;
              const previewEstHeight = detail.topItems.length === 0 ? 64 : 132;
              const vpW = viewportSize.width > 0 ? viewportSize.width : graphPanelWidth;
              const vpH =
                viewportSize.height > 0 ? viewportSize.height : Math.max(360, canvasLayout.height);
              const placement = computeEdgePreviewPosition({
                edgeMidX: edgePath.midX,
                edgeMidY: edgePath.midY,
                viewportWidth: vpW,
                viewportHeight: vpH,
                scrollLeft: scrollOffset.x,
                scrollTop: scrollOffset.y,
                stageOffsetX,
                stageOffsetY,
                canvasZoom,
                canvasPan,
                previewHeight: previewEstHeight,
                nodeRects: [
                  ...canvasLayout.ownerRects,
                  ...canvasLayout.botRects,
                  ...canvasLayout.workspaceRects,
                ],
              });
              const { left, top, width: previewWidth } = placement;
              const previewEdgeStyle = resolveLiveEdgeStyle(
                edgePath.isHistory,
                edgePath.semantic,
                edgePath.isBypass,
                theme,
              );
              return (
                <View
                  testID="bot-live-edge-preview"
                  pointerEvents="none"
                  style={[
                    styles.edgePreviewCard,
                    {
                      left,
                      top,
                      width: previewWidth,
                      backgroundColor: theme.colors.surface1,
                      borderColor: previewEdgeStyle.stroke,
                    },
                  ]}
                >
                  <View style={styles.edgePreviewHeader}>
                    <Text
                      numberOfLines={1}
                      style={[styles.edgePreviewTitle, { color: theme.colors.foreground }]}
                    >
                      {`${detail.fromLabel} → ${detail.toLabel}`}
                    </Text>
                    <Text
                      style={[
                        styles.edgePreviewCount,
                        styles.tabular,
                        {
                          color: ensureContrastColor(
                            previewEdgeStyle.stroke,
                            theme.colors.surface1,
                            4.5,
                          ),
                        },
                      ]}
                    >
                      {t("botGraph.liveEdgePreviewCount", { count: detail.totalCount })}
                    </Text>
                  </View>
                  {detail.topItems.length === 0 ? (
                    <Text
                      style={[styles.edgePreviewEmpty, { color: theme.colors.foregroundMuted }]}
                    >
                      {t("botGraph.liveEdgePreviewEmpty")}
                    </Text>
                  ) : (
                    <View style={styles.edgePreviewList}>
                      {detail.topItems.map((it) => {
                        let dotColor = theme.colors.accent;
                        if (it.status === "blocked" || it.status === "failed") {
                          dotColor = theme.colors.statusDanger;
                        } else if (
                          it.status === "needs_input" ||
                          it.status === "waiting_permission"
                        ) {
                          dotColor = theme.colors.statusWarning;
                        }
                        return (
                          <View key={`${it.kind}:${it.id}`} style={styles.edgePreviewRow}>
                            <View style={[styles.edgePreviewDot, { backgroundColor: dotColor }]} />
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.edgePreviewItemText,
                                { color: theme.colors.foreground },
                              ]}
                            >
                              {it.title}
                            </Text>
                          </View>
                        );
                      })}
                      {detail.remainingCount > 0 ? (
                        <Text
                          style={[
                            styles.edgePreviewMore,
                            styles.tabular,
                            { color: theme.colors.foregroundMuted },
                          ]}
                        >
                          {t("botGraph.liveEdgePreviewMore", {
                            count: detail.remainingCount,
                          })}
                        </Text>
                      ) : null}
                    </View>
                  )}
                </View>
              );
            })()
          : null}
        {graphPanelWidth < canvasLayout.width && !isViewportModified ? (
          <View
            testID="bot-live-canvas-scroll-fade"
            pointerEvents="none"
            style={styles.scrollFadeRight}
          >
            <View
              style={[
                styles.scrollFadeStep1,
                { backgroundColor: withColorAlpha(theme.colors.surface0, 0.25) },
              ]}
            />
            <View
              style={[
                styles.scrollFadeStep2,
                { backgroundColor: withColorAlpha(theme.colors.surface0, 0.6) },
              ]}
            />
            <View
              style={[
                styles.scrollFadeStep3,
                { backgroundColor: withColorAlpha(theme.colors.surface0, 0.92) },
              ]}
            />
          </View>
        ) : null}
      </View>

      {/* Docked edge preview on narrow canvases so tooltip never clips */}
      {activeEdgePreview && graphPanelWidth < 560 ? (
        <View
          testID="bot-live-edge-preview"
          style={[
            styles.edgePreviewDocked,
            {
              backgroundColor: theme.colors.surface1,
              borderTopColor: theme.colors.border,
            },
          ]}
        >
          <View style={styles.edgePreviewHeader}>
            <Text
              numberOfLines={1}
              style={[styles.edgePreviewTitle, { color: theme.colors.foreground }]}
            >
              {`${activeEdgePreview.detail.fromLabel} → ${activeEdgePreview.detail.toLabel}`}
            </Text>
            <Text
              style={[
                styles.edgePreviewCount,
                styles.tabular,
                { color: theme.colors.foregroundMuted },
              ]}
            >
              {t("botGraph.liveEdgePreviewCount", { count: activeEdgePreview.detail.totalCount })}
            </Text>
          </View>
          {activeEdgePreview.detail.topItems.slice(0, 2).map((it) => (
            <Text
              key={`${it.kind}:${it.id}`}
              numberOfLines={1}
              style={[styles.edgePreviewItemText, { color: theme.colors.foregroundMuted }]}
            >
              {it.title}
            </Text>
          ))}
        </View>
      ) : null}

      {/* Transparent Hidden-Summary Footer (duplicate idle-bots button removed; top-right toggle is canonical) */}
      {showFooter ? (
        <View
          testID="bot-live-hidden-footer"
          style={[
            styles.graphFooterWrap,
            { borderTopColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <View style={styles.graphFooter}>
            <Text style={[styles.footerPrefix, { color: theme.colors.foregroundMuted }]}>
              {t("botGraph.liveFooterPrefix")}
            </Text>
            {omittedTriggers > 0 || (triggerRunSummary && triggerAnomalyCount > 0) ? (
              <View style={styles.triggerFooterGroup}>
                {omittedTriggers > 0 ? (
                  <Pressable
                    testID="bot-live-footer-triggers"
                    accessibilityRole="button"
                    onPress={onJumpToTriggers}
                    style={[
                      styles.foldPill,
                      { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                    ]}
                  >
                    <Text style={[styles.foldPillText, { color: theme.colors.foreground }]}>
                      {t("botGraph.liveFooterTriggersCompact", { count: omittedTriggers })}
                    </Text>
                  </Pressable>
                ) : null}
                {omittedTriggers > 0 && triggerRunSummary && triggerAnomalyCount > 0 ? (
                  <Text style={[styles.footerPrefix, { color: theme.colors.foregroundMuted }]}>
                    ·
                  </Text>
                ) : null}
                {triggerRunSummary && triggerAnomalyCount > 0 ? (
                  <Pressable
                    testID="bot-live-footer-trigger-anomalies"
                    accessibilityRole="button"
                    accessibilityLabel={t("botGraph.liveFooterTriggerBreakdownA11y")}
                    accessibilityState={{ expanded: showTriggerSummaryDetail }}
                    onPress={() => setShowTriggerSummaryDetail((prev) => !prev)}
                    style={[
                      styles.foldPill,
                      {
                        borderColor: withColorAlpha(theme.colors.statusDanger, 0.55),
                        backgroundColor: showTriggerSummaryDetail
                          ? withColorAlpha(theme.colors.statusDanger, 0.16)
                          : withColorAlpha(theme.colors.statusDanger, 0.08),
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.foldPillText,
                        styles.tabular,
                        { color: theme.colors.statusDanger, fontWeight: "600" },
                      ]}
                    >
                      {t("botGraph.liveFooterTriggerAnomalies", { count: triggerAnomalyCount })}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
            {omittedEmptyWorkspaces > 0 ? (
              <Pressable
                testID="bot-live-footer-empty-ws"
                accessibilityRole="button"
                onPress={onJumpToArchivedWorkspaces}
                style={[
                  styles.foldPill,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                ]}
              >
                <Text style={[styles.foldPillText, { color: theme.colors.foreground }]}>
                  {t("botGraph.liveFooterEmptyWs", { count: omittedEmptyWorkspaces })}
                </Text>
              </Pressable>
            ) : null}
          </View>
          {showTriggerSummaryDetail && triggerRunSummary && triggerAnomalyCount > 0 ? (
            <View
              testID="bot-live-trigger-summary-detail"
              style={[
                styles.triggerSummaryCard,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <View style={styles.triggerSummaryHeader}>
                <Text style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground }}>
                  {t("botGraph.liveFooterTriggerSummaryTitle")}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("botGraph.closeActionA11y")}
                  onPress={() => setShowTriggerSummaryDetail(false)}
                >
                  <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
                </Pressable>
              </View>
              <View style={styles.triggerSummaryChips}>
                <View
                  testID="bot-live-trigger-failed-chip"
                  style={[
                    styles.triggerMetricPill,
                    {
                      borderColor:
                        triggerRunSummary.failed > 0
                          ? withColorAlpha(theme.colors.statusDanger, 0.5)
                          : theme.colors.border,
                      backgroundColor:
                        triggerRunSummary.failed > 0
                          ? withColorAlpha(theme.colors.statusDanger, 0.1)
                          : theme.colors.surface1,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.foldPillText,
                      styles.tabular,
                      {
                        color:
                          triggerRunSummary.failed > 0
                            ? theme.colors.statusDanger
                            : theme.colors.foregroundMuted,
                      },
                    ]}
                  >
                    {t("botGraph.liveFooterTriggerFailed", { count: triggerRunSummary.failed })}
                  </Text>
                </View>
                <View
                  testID="bot-live-trigger-fallback-chip"
                  style={[
                    styles.triggerMetricPill,
                    {
                      borderColor:
                        triggerRunSummary.fallbackCount > 0
                          ? withColorAlpha(theme.colors.statusWarning, 0.5)
                          : theme.colors.border,
                      backgroundColor:
                        triggerRunSummary.fallbackCount > 0
                          ? withColorAlpha(theme.colors.statusWarning, 0.1)
                          : theme.colors.surface1,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.foldPillText,
                      styles.tabular,
                      {
                        color:
                          triggerRunSummary.fallbackCount > 0
                            ? theme.colors.statusWarning
                            : theme.colors.foregroundMuted,
                      },
                    ]}
                  >
                    {t("botGraph.liveFooterTriggerFallback", {
                      count: triggerRunSummary.fallbackCount,
                    })}
                  </Text>
                </View>
                <Text
                  style={[
                    styles.foldPillText,
                    styles.tabular,
                    { color: theme.colors.foregroundMuted },
                  ]}
                >
                  {t("botGraph.liveFooterTriggerSucceeded", {
                    count: triggerRunSummary.succeeded,
                  })}
                </Text>
                {triggerRunSummary.unsettled > 0 ? (
                  <Text
                    style={[
                      styles.foldPillText,
                      styles.tabular,
                      { color: theme.colors.foregroundMuted },
                    ]}
                  >
                    {t("botGraph.liveFooterTriggerUnsettled", {
                      count: triggerRunSummary.unsettled,
                    })}
                  </Text>
                ) : null}
              </View>
              {triggerRunSummary.topFallbackReasons.length > 0 ? (
                <View style={styles.triggerReasonsRow}>
                  <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                    {t("botGraph.liveFooterTriggerReasonsTitle")}
                  </Text>
                  {triggerRunSummary.topFallbackReasons.map((entry) => (
                    <View
                      key={entry.reason}
                      style={[
                        styles.triggerMetricPill,
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface1,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          fontSize: 11,
                          color: theme.colors.foregroundMuted,
                          fontVariant: ["tabular-nums"],
                        }}
                      >
                        {`${formatTriggerFallbackReasonLabel(entry.reason, t)} ×${entry.count}`}
                      </Text>
                    </View>
                  ))}
                </View>
              ) : null}
              <Pressable
                accessibilityRole="button"
                onPress={onJumpToTriggers}
                style={styles.triggerJumpLink}
              >
                <Text style={{ fontSize: 11, fontWeight: "500", color: readableAccentOnSurface1 }}>
                  {t("botGraph.liveFooterTriggerViewAll")}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );

  const rightRailContent = (
    <View
      testID="bot-live-right-rail"
      style={[styles.sideStack, isWideSplit && { width: rightRailWidth }]}
    >
      {/* Card 1: P1 Root Task Progress */}
      <View
        testID="bot-live-p1-panel"
        style={[
          styles.panel,
          styles.sideCardFlex,
          { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
        ]}
      >
        <View style={[styles.panelHead, { borderBottomColor: theme.colors.border }]}>
          <Text style={[styles.panelTitle, { color: theme.colors.foreground }]}>
            {t("botGraph.liveP1TitleRankedClean")}
          </Text>
          <View style={[styles.countBadge, { backgroundColor: theme.colors.surface2 }]}>
            <Text style={[styles.countBadgeText, { color: theme.colors.foregroundMuted }]}>
              {sortedRootTasks.length}
            </Text>
          </View>
        </View>
        <View style={styles.p1ScrollWrap}>
          <ScrollView
            style={styles.sideScroll}
            contentContainerStyle={styles.sideScrollContent}
            onLayout={(ev) => {
              const h = Math.round(ev.nativeEvent.layout.height);
              if (h > 0) setP1ViewportHeight(h);
            }}
            onContentSizeChange={(_, h) => {
              const rounded = Math.round(h);
              if (rounded > 0) setP1ContentHeight(rounded);
            }}
          >
            <View
              testID="bot-live-p1-note"
              onLayout={(ev) => {
                const h = Math.round(ev.nativeEvent.layout.height);
                if (h > 0 && Math.abs(h - p1NoteHeight) >= 1) {
                  setP1NoteHeight(h);
                }
              }}
              style={[
                styles.stageNote,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <Text style={[styles.stageNoteText, { color: theme.colors.foregroundMuted }]}>
                {`${t(
                  runningAgentCount === 1
                    ? "botGraph.liveP1NoteActiveOne"
                    : "botGraph.liveP1NoteActive",
                  { running: runningAgentCount },
                )} ${
                  stoppedMismatchCount > 0
                    ? translateCount(
                        t,
                        stoppedMismatchCount,
                        "botGraph.liveP1NoteStoppedMismatchOne",
                        "botGraph.liveP1NoteStoppedMismatch",
                      )
                    : t("botGraph.liveP1NoteAllClear")
                }`}
              </Text>
            </View>
            {sortedRootTasks.length === 0 ? (
              <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>
                {t("botGraph.liveP1Empty")}
              </Text>
            ) : (
              sortedRootTasks.map((item) =>
                renderRootTaskCard(item.choice, item.stage, item.progress),
              )
            )}
          </ScrollView>
          {p1ScrollHint ? (
            <View
              testID="bot-live-p1-scroll-fade"
              pointerEvents="none"
              style={styles.p1ScrollFadeBottom}
            >
              <View
                style={[
                  styles.p1ScrollFadeStep,
                  { backgroundColor: withColorAlpha(theme.colors.surface1, 0.25) },
                ]}
              />
              <View
                style={[
                  styles.p1ScrollFadeStep,
                  { backgroundColor: withColorAlpha(theme.colors.surface1, 0.62) },
                ]}
              />
              <View
                style={[
                  styles.p1ScrollFadeStep,
                  { backgroundColor: withColorAlpha(theme.colors.surface1, 0.94) },
                ]}
              />
            </View>
          ) : null}
        </View>
        {p1ScrollHint ? (
          <View
            testID="bot-live-p1-scroll-hint"
            style={[
              styles.p1ScrollHintBar,
              { borderTopColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
            ]}
          >
            <Text style={[styles.p1ScrollHintText, { color: theme.colors.foregroundMuted }]}>
              {t("botGraph.liveP1ScrollHint", {
                shown: p1ScrollHint.shown,
                total: p1ScrollHint.total,
              })}
            </Text>
            <Icon name="ChevronDown" size={12} color={theme.colors.foregroundMuted} />
          </View>
        ) : null}
      </View>

      {/* Card 2: Active / Settled Workspaces */}
      <View
        testID="bot-live-workspaces-panel"
        style={[
          styles.panel,
          styles.sideCardFlex,
          { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
        ]}
      >
        <View style={[styles.panelHead, { borderBottomColor: theme.colors.border }]}>
          <View style={styles.wsHeadTextWrap}>
            <Text style={[styles.panelTitle, { color: theme.colors.foreground }]}>
              {t("botGraph.liveWsPanelTitle")}
            </Text>
            <Text style={[styles.panelSub, { color: theme.colors.foregroundMuted }]}>
              {runningAgentCount > 0
                ? t("botGraph.liveWsPanelSubRunning", { count: runningAgentCount })
                : t("botGraph.liveWsPanelSubIdle")}
            </Text>
          </View>
          <View style={[styles.countBadge, { backgroundColor: theme.colors.surface2 }]}>
            <Text style={[styles.countBadgeText, { color: theme.colors.foregroundMuted }]}>
              {`${visibleWorkspaces.length} / ${totalWorkspaceCount}`}
            </Text>
          </View>
        </View>
        <ScrollView style={styles.sideScroll} contentContainerStyle={styles.sideScrollContent}>
          {visibleWorkspaces.length === 0 ? (
            <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>
              {t("botGraph.liveWsEmpty")}
            </Text>
          ) : (
            visibleWorkspaces.map(renderWorkspaceListCard)
          )}
        </ScrollView>
      </View>
    </View>
  );

  if (mobileCompact) {
    const mobilePaneOptions: ReadonlyArray<{ key: MobileLivePane; label: string }> = [
      { key: "tasks", label: t("botGraph.mobileLivePaneTasks") },
      { key: "indicator", label: t("botGraph.mobileLivePaneIndicator") },
      { key: "office", label: t("botGraph.mobileLivePaneOffice") },
    ];
    const mobileTaskFilterOptions: ReadonlyArray<{
      key: "all" | "blocked" | "pending_confirm" | "in_progress";
      label: string;
      count: number;
    }> = [
      { key: "all", label: t("botGraph.taskPanelFilterAll"), count: sortedRootTasks.length },
      {
        key: "blocked",
        label: t("botGraph.taskPanelFilterBlocked"),
        count: sortedRootTasks.filter((it) => it.stage === "blocked").length,
      },
      {
        key: "pending_confirm",
        label: t("botGraph.taskPanelFilterPendingReply"),
        count: sortedRootTasks.filter((it) => it.stage === "pending_confirm").length,
      },
      {
        key: "in_progress",
        label: t("botGraph.taskPanelFilterInProgress"),
        count: sortedRootTasks.filter(
          (it) => it.stage === "in_progress" || it.stage === "pending_review",
        ).length,
      },
    ];
    const filteredMobileTasks = sortedRootTasks.filter((item) => {
      if (mobileTaskFilter === "all") return true;
      if (mobileTaskFilter === "blocked") return item.stage === "blocked";
      if (mobileTaskFilter === "pending_confirm") return item.stage === "pending_confirm";
      return item.stage === "in_progress" || item.stage === "pending_review";
    });
    const listBots = visibleBots;
    let mobilePaneContent: React.ReactNode;
    if (activeMobilePane === "office") {
      mobilePaneContent = (
        <View style={styles.mobilePaneFill}>
          <BotDigitalOfficeView
            topology={topology}
            selectedKey={selectedKey}
            containerWidth={containerWidth}
            compact
            theme={theme}
            onSelect={onSelect}
            onOpenBotSchedules={onOpenBotSchedules}
            onOpenBotBlockedTasks={onOpenBotBlockedTasks}
          />
        </View>
      );
    } else if (activeMobilePane === "indicator") {
      mobilePaneContent = (
        <ScrollView
          testID="cc-indicator-list-view"
          style={styles.rootScroll}
          contentContainerStyle={styles.stackedContent}
        >
          <View
            style={[
              styles.panel,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <View style={[styles.panelHead, { borderBottomColor: theme.colors.border }]}>
              <Text style={[styles.panelTitle, { color: theme.colors.foreground }]}>
                {t("botGraph.liveColExec")}
              </Text>
              <View style={[styles.countBadge, { backgroundColor: theme.colors.surface2 }]}>
                <Text style={[styles.countBadgeText, { color: theme.colors.foregroundMuted }]}>
                  {listBots.length}
                </Text>
              </View>
            </View>
            <View style={styles.mobileListBody}>
              {listBots.map((bot) => {
                const corners = computeLiveBotCornerBadges({
                  bot,
                  historyCount: historyCountsByBot.get(bot.botId) ?? 0,
                  referenceIso: topology.generatedAt,
                });
                const statusColors = resolveBotStatusBadgeColors(corners.status.kind, theme);
                let statusText = t("botGraph.liveStatusIdle");
                if (corners.status.kind === "waiting_permission") {
                  statusText = t(
                    corners.status.count === 1
                      ? "botGraph.officeBadgeApprovalShortOne"
                      : "botGraph.officeBadgeApprovalShort",
                    { count: corners.status.count },
                  );
                } else if (corners.status.kind === "blocked") {
                  statusText = t("botGraph.liveStatusStuck");
                } else if (corners.status.kind === "pending") {
                  statusText = t("botGraph.liveStatusWaitingReply", {
                    count: corners.status.count,
                  });
                } else if (corners.status.kind === "downstream") {
                  statusText = t("botGraph.blockedByCalleeCount", {
                    count: corners.status.count,
                  });
                } else if (corners.status.kind === "upstream") {
                  statusText = t("botGraph.runtimeStatusDelegationWaiting");
                } else if (corners.status.kind === "unread") {
                  statusText = t("botGraph.liveStatusUnread", {
                    count: corners.status.count,
                  });
                } else if (corners.status.kind === "running") {
                  statusText = t("botGraph.liveStatusRunning");
                }
                const botShortLabel = getBotDisplayShortLabel(bot, fallbackBotLabel);
                const botOutgoing = resolveBotOutgoing(bot);
                const outText = botOutgoing?.text ?? null;
                const isBlockedOut = botOutgoing?.isBlocked ?? false;
                return (
                  <Pressable
                    key={bot.nodeKey}
                    testID={`mobile-indicator-bot-${bot.botId}`}
                    accessibilityRole="button"
                    onPress={() => onSelect({ kind: "bot", bot })}
                    style={[
                      styles.mobileIndicatorRow,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor:
                          selectedKey === bot.nodeKey ? theme.colors.accent : theme.colors.border,
                      },
                    ]}
                  >
                    <View style={styles.mobileIndicatorRowMain}>
                      <Text
                        numberOfLines={1}
                        style={[styles.mobileIndicatorTitle, { color: theme.colors.foreground }]}
                      >
                        {botShortLabel}
                      </Text>
                      <View
                        style={[
                          styles.mobileStatusBadge,
                          {
                            backgroundColor: statusColors.bg,
                            borderColor: statusColors.border,
                          },
                        ]}
                      >
                        <Text style={[styles.portBadgeText, { color: statusColors.fg }]}>
                          {statusText}
                        </Text>
                      </View>
                    </View>
                    {outText ? (
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.mobileIndicatorMeta,
                          {
                            color: isBlockedOut
                              ? theme.colors.statusDanger
                              : theme.colors.foregroundMuted,
                          },
                        ]}
                      >
                        {outText}
                      </Text>
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View
            testID="bot-live-ws-panel"
            style={[
              styles.panel,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <View style={[styles.panelHead, { borderBottomColor: theme.colors.border }]}>
              <Text style={[styles.panelTitle, { color: theme.colors.foreground }]}>
                {t("botGraph.liveWsPanelTitle")}
              </Text>
              <View style={[styles.countBadge, { backgroundColor: theme.colors.surface2 }]}>
                <Text style={[styles.countBadgeText, { color: theme.colors.foregroundMuted }]}>
                  {`${visibleWorkspaces.length} / ${totalWorkspaceCount}`}
                </Text>
              </View>
            </View>
            <View style={styles.mobileListBody}>
              {visibleWorkspaces.length === 0 ? (
                <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>
                  {t("botGraph.liveWsEmpty")}
                </Text>
              ) : (
                visibleWorkspaces.map(renderWorkspaceListCard)
              )}
            </View>
          </View>
        </ScrollView>
      );
    } else {
      mobilePaneContent = (
        <View testID="bot-live-p1-panel" style={styles.mobilePaneFill}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.mobileFilterScroll}
            contentContainerStyle={styles.mobileFilterRow}
          >
            {mobileTaskFilterOptions.map((opt) => {
              const active = mobileTaskFilter === opt.key;
              return (
                <Pressable
                  key={opt.key}
                  testID={`cc-task-filter-${opt.key}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
                  onPress={() => setMobileTaskFilter(opt.key)}
                  style={[
                    styles.mobileFilterChip,
                    {
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.mobileFilterChipText,
                      {
                        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                        fontWeight: active ? "600" : "400",
                      },
                    ]}
                  >
                    {`${opt.label} ${opt.count}`}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
          <ScrollView style={styles.rootScroll} contentContainerStyle={styles.stackedContent}>
            {filteredMobileTasks.length === 0 ? (
              <Text
                testID="mobile-task-empty-hint"
                style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}
              >
                {mobileTaskFilter !== "all" && sortedRootTasks.length > 0
                  ? t("botGraph.mobileTaskFilterEmpty")
                  : t("botGraph.liveP1Empty")}
              </Text>
            ) : (
              filteredMobileTasks.map((item) =>
                renderRootTaskCard(item.choice, item.stage, item.progress),
              )
            )}
          </ScrollView>
        </View>
      );
    }

    return (
      <View testID="bot-live-view" style={styles.mobileRoot}>
        <View
          testID="cc-mobile-live-pane-toggle"
          style={[
            styles.mobilePaneBar,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          {mobilePaneOptions.map((opt) => {
            const active = activeMobilePane === opt.key;
            return (
              <Pressable
                key={opt.key}
                testID={`cc-mobile-live-pane-${opt.key}`}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
                onPress={() => setActiveMobilePane(opt.key)}
                style={[
                  styles.mobilePaneBtn,
                  active && {
                    backgroundColor: theme.colors.surface2,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.mobilePaneBtnText,
                    {
                      color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontWeight: active ? "600" : "400",
                    },
                  ]}
                >
                  {opt.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {mobilePaneContent}
      </View>
    );
  }

  if (!isWideSplit) {
    if (hideRightRail) {
      return (
        <View testID="bot-live-view" style={styles.splitRoot}>
          {graphPanelContent}
        </View>
      );
    }
    return (
      <ScrollView
        testID="bot-live-view"
        style={styles.rootScroll}
        contentContainerStyle={styles.stackedContent}
      >
        {graphPanelContent}
        {rightRailContent}
      </ScrollView>
    );
  }

  return (
    <View testID="bot-live-view" style={styles.splitRoot}>
      {graphPanelContent}
      {rightRailContent}
    </View>
  );
}

const styles = StyleSheet.create({
  splitRoot: {
    flex: 1,
    flexDirection: "row",
    gap: 12,
    minHeight: 0,
    minWidth: 0,
    maxWidth: "100%",
  },
  rootScroll: {
    flex: 1,
    minWidth: 0,
    maxWidth: "100%",
  },
  stackedContent: {
    gap: 12,
    paddingBottom: 20,
    minWidth: 0,
    maxWidth: "100%",
  },
  panel: {
    borderWidth: 1,
    borderRadius: 12,
    overflow: "hidden",
    minHeight: 0,
    minWidth: 0,
    maxWidth: "100%",
  },
  graphPanelWide: {
    flex: 1,
  },
  panelHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderBottomWidth: 1,
  },
  panelHeadStacked: {
    flexDirection: "column",
    alignItems: "stretch",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderBottomWidth: 1,
  },
  panelHeadLeft: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 10,
    flex: 1,
    minWidth: 0,
  },
  panelHeadLeftStacked: {
    flexDirection: "column",
    alignItems: "stretch",
    gap: 8,
    width: "100%",
  },
  panelHeadTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  panelTitleCluster: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minWidth: 0,
  },
  archetypePill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 2,
    flexShrink: 0,
  },
  archetypePillText: {
    fontSize: 10,
    fontWeight: "600",
  },
  panelTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  panelSub: {
    fontSize: 11,
  },
  wsHeadTextWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  badgeKeyRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 10,
  },
  badgeKeyItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  legendLineSolid: {
    width: 14,
    height: 2,
    borderRadius: 1,
  },
  legendLineSegmented: {
    width: 14,
    height: 2,
    overflow: "hidden",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  legendDashSeg: {
    width: 5.5,
    height: 2,
    borderRadius: 1,
  },
  legendDotSeg: {
    width: 2.5,
    height: 2,
    borderRadius: 1,
  },
  legendLineBlocked: {
    width: 14,
    height: 2.5,
    borderRadius: 1,
  },
  chainBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  chainBannerText: {
    fontSize: 10,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  chainClearBtn: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  chainClearText: {
    fontSize: 10,
    fontWeight: "600",
  },
  hybridGroupBand: {
    position: "absolute",
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingTop: 6,
    zIndex: 0,
  },
  hybridGroupLabelRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  hybridGroupLabel: {
    fontSize: 10,
    fontWeight: "600",
  },
  badgeKeyLabel: {
    fontSize: 11,
  },
  panelHeadActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  headBtn: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  headBtnText: {
    fontSize: 11,
  },
  stageScrollWrap: {
    flex: 1,
    position: "relative",
    minWidth: 0,
    minHeight: 0,
    overflow: "hidden",
  },
  controlBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderBottomWidth: 1,
  },
  controlBarLeft: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    minWidth: 0,
    flexShrink: 1,
  },
  controlBarRight: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    flexShrink: 0,
    maxWidth: "100%",
  },
  controlChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
    minHeight: 26,
  },
  controlChipText: {
    fontSize: 11,
  },
  activeFiltersRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    minWidth: 0,
  },
  filterTag: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 999,
    paddingLeft: 8,
    paddingRight: 4,
    paddingVertical: 2,
    minHeight: 22,
  },
  filterTagText: {
    fontSize: 10,
    fontWeight: "600",
  },
  filterTagRemove: {
    width: 16,
    height: 16,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  filterClearAllBtn: {
    paddingHorizontal: 4,
    paddingVertical: 2,
  },
  filterClearAllText: {
    fontSize: 11,
    fontWeight: "500",
  },
  lastUpdatedText: {
    fontSize: 11,
  },
  zoomGroup: {
    flexDirection: "row",
    alignItems: "center",
    borderWidth: 1,
    borderRadius: 6,
    overflow: "hidden",
    minHeight: 26,
  },
  zoomIconBtn: {
    width: 24,
    height: 24,
    alignItems: "center",
    justifyContent: "center",
  },
  zoomLabelText: {
    fontSize: 11,
    fontWeight: "500",
    minWidth: 38,
    textAlign: "center",
  },
  zoomDivider: {
    width: 1,
    height: 14,
  },
  zoomResetBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 7,
    height: 24,
  },
  zoomResetText: {
    fontSize: 11,
    fontWeight: "500",
  },
  anomalyEmptyBar: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderBottomWidth: 1,
  },
  anomalyEmptyText: {
    fontSize: 11,
    fontWeight: "500",
  },
  stageScrollH: {
    flex: 1,
  },
  scrollFadeRight: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    width: 24,
    flexDirection: "row",
    zIndex: 8,
  },
  scrollFadeStep1: {
    width: 8,
    height: "100%",
  },
  scrollFadeStep2: {
    width: 8,
    height: "100%",
  },
  scrollFadeStep3: {
    width: 8,
    height: "100%",
  },
  stageScrollHContent: {
    flexGrow: 1,
    justifyContent: "center",
  },
  stageScrollV: {
    flex: 1,
  },
  stageScrollVContent: {
    flexGrow: 1,
    justifyContent: "center",
  },
  stage: {
    position: "relative",
    minHeight: 420,
  },
  colHeader: {
    position: "absolute",
    top: 12,
    alignItems: "center",
  },
  colHeaderText: {
    fontSize: 11,
    fontWeight: "600",
  },
  edgeCap: {
    position: "absolute",
    minWidth: LIVE_EDGE_CAP_MIN_WIDTH,
    height: LIVE_EDGE_CAP_HEIGHT,
    borderWidth: 1.5,
    borderRadius: 999,
    paddingHorizontal: 6,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 4,
  },
  edgeCapText: {
    fontSize: 10,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  edgePreviewCard: {
    position: "absolute",
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 6,
    zIndex: 14,
  },
  edgePreviewDocked: {
    borderTopWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 8,
    gap: 4,
  },
  edgePreviewHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  edgePreviewTitle: {
    fontSize: 11,
    fontWeight: "600",
    flex: 1,
    minWidth: 0,
  },
  edgePreviewCount: {
    fontSize: 10,
    fontWeight: "600",
    flexShrink: 0,
  },
  edgePreviewList: {
    gap: 4,
  },
  edgePreviewRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  edgePreviewDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  edgePreviewItemText: {
    fontSize: 11,
    flex: 1,
    minWidth: 0,
  },
  edgePreviewMore: {
    fontSize: 10,
  },
  edgePreviewEmpty: {
    fontSize: 11,
  },
  nodeWrapper: {
    position: "absolute",
    zIndex: 5,
  },
  nodeCard: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingTop: 14,
    paddingBottom: 14,
    justifyContent: "center",
    gap: 2,
  },
  nodeTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  nodeSub: {
    fontSize: 11,
  },
  wsRepoText: {
    fontSize: 10,
    fontVariant: ["tabular-nums"],
  },
  wsBranchText: {
    fontSize: 11,
    fontWeight: "600",
  },
  wsMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    minWidth: 0,
  },
  wsStatusBadgeRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    minWidth: 0,
  },
  wsStatusInline: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    flexShrink: 0,
  },
  wsMetaText: {
    fontSize: 10,
    minWidth: 0,
    flexShrink: 0,
  },
  wsHostDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  wsNodeCard: {
    justifyContent: "flex-start",
    overflow: "hidden",
  },
  wsCardBodyPress: {
    gap: 2,
    minWidth: 0,
  },
  wsDispatchList: {
    borderTopWidth: 1,
    marginTop: 6,
    paddingTop: 4,
    gap: 2,
    minWidth: 0,
  },
  wsDispatchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    height: 18,
    minWidth: 0,
  },
  wsDispatchDot: {
    width: 5,
    height: 5,
    borderRadius: 3,
    flexShrink: 0,
  },
  wsDispatchTitle: {
    fontSize: 10,
    fontWeight: "500",
    flex: 1,
    minWidth: 0,
  },
  wsDispatchMeta: {
    fontSize: 10,
    flexShrink: 0,
    maxWidth: 44,
  },
  wsDispatchStatus: {
    fontSize: 10,
    fontWeight: "500",
    flexShrink: 0,
  },
  wsDispatchMoreRow: {
    alignSelf: "flex-start",
    justifyContent: "center",
    height: 18,
    paddingHorizontal: 2,
  },
  wsDispatchMoreText: {
    fontSize: 10,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  portBadge: {
    position: "absolute",
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 6,
    height: LIVE_NODE_PORT_BADGE_HEIGHT,
    zIndex: 6,
    overflow: "hidden",
  },
  portTopLeft: {
    top: -LIVE_NODE_PORT_BADGE_OVERHANG_Y,
    left: LIVE_NODE_PORT_BADGE_INSET_X,
  },
  portTopRight: {
    top: -LIVE_NODE_PORT_BADGE_OVERHANG_Y,
    right: LIVE_NODE_PORT_BADGE_INSET_X,
  },
  portBottomLeft: {
    bottom: -LIVE_NODE_PORT_BADGE_OVERHANG_Y,
    left: LIVE_NODE_PORT_BADGE_INSET_X,
  },
  portBottomRight: {
    bottom: -LIVE_NODE_PORT_BADGE_OVERHANG_Y,
    right: LIVE_NODE_PORT_BADGE_INSET_X,
  },
  portBadgeText: {
    fontSize: 10,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  graphFooterWrap: {
    borderTopWidth: 1,
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  graphFooter: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  layerLegendGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    marginLeft: 4,
  },
  triggerFooterGroup: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  triggerSummaryCard: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 8,
  },
  triggerSummaryHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  triggerSummaryChips: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  triggerMetricPill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  triggerReasonsRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  triggerJumpLink: {
    alignSelf: "flex-start",
    paddingVertical: 2,
  },
  footerPrefix: {
    fontSize: 11,
  },
  foldPill: {
    borderWidth: 1,
    borderStyle: "dashed",
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 3,
  },
  foldPillText: {
    fontSize: 11,
    fontWeight: "500",
  },
  sideStack: {
    gap: 12,
    minHeight: 0,
  },
  sideCardFlex: {
    flex: 1,
  },
  p1ScrollWrap: {
    flex: 1,
    position: "relative",
    minHeight: 0,
  },
  sideScroll: {
    flex: 1,
  },
  sideScrollContent: {
    padding: 10,
    paddingBottom: 18,
    gap: 8,
  },
  countBadge: {
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  countBadgeText: {
    fontSize: 11,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  stageNote: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  stageNoteText: {
    fontSize: 11,
    lineHeight: 16,
  },
  itemCard: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 9,
    gap: 5,
  },
  itemCardBodyPress: {
    gap: 5,
  },
  itemFooterActionRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    paddingTop: 2,
  },
  handleBlockedBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  handleBlockedBtnCompact: {
    minHeight: 34,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  handleBlockedBtnText: {
    fontSize: 11,
    fontWeight: "600",
  },
  itemTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  itemTitle: {
    fontSize: 12,
    fontWeight: "600",
    flex: 1,
    minWidth: 0,
  },
  wsMonoTitle: {
    fontSize: 11,
  },
  stagePill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 2,
    flexShrink: 0,
  },
  stagePillText: {
    fontSize: 10,
    fontWeight: "600",
  },
  itemMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  itemMetaText: {
    fontSize: 11,
  },
  tabular: {
    fontVariant: ["tabular-nums"],
  },
  progressTrack: {
    height: 4,
    borderRadius: 999,
    overflow: "hidden",
  },
  progressFill: {
    height: 4,
    borderRadius: 999,
  },
  emptyHint: {
    fontSize: 12,
    paddingVertical: 12,
    textAlign: "center",
  },
  p1ScrollFadeBottom: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    height: 24,
    flexDirection: "column",
  },
  p1ScrollFadeStep: {
    flex: 1,
    width: "100%",
  },
  p1ScrollHintBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderTopWidth: 1,
  },
  p1ScrollHintText: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  mobileRoot: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    gap: 8,
  },
  mobilePaneBar: {
    flexDirection: "row",
    alignItems: "center",
    borderWidth: 1,
    borderRadius: 10,
    padding: 3,
    gap: 4,
  },
  mobilePaneBtn: {
    flex: 1,
    minHeight: 36,
    borderRadius: 7,
    borderWidth: 1,
    borderColor: "transparent",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 8,
  },
  mobilePaneBtnText: {
    fontSize: 12,
  },
  mobilePaneFill: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    gap: 8,
  },
  mobileFilterScroll: {
    flexGrow: 0,
    maxHeight: 42,
  },
  mobileFilterRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 2,
  },
  mobileFilterChip: {
    minHeight: 34,
    paddingHorizontal: 10,
    borderRadius: 999,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  mobileFilterChipText: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  mobileListBody: {
    padding: 10,
    gap: 8,
  },
  mobileIndicatorRow: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    minHeight: 44,
    gap: 4,
  },
  mobileIndicatorRowMain: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  mobileIndicatorTitle: {
    fontSize: 13,
    fontWeight: "600",
    flexShrink: 1,
  },
  mobileStatusBadge: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  mobileIndicatorMeta: {
    fontSize: 12,
  },
});
