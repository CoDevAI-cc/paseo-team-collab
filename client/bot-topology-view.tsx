import React, { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  BOT_GRAPH_TOPOLOGY_MAX_TASKS_PER_THREAD,
  BOT_GRAPH_TOPOLOGY_MAX_THREADS_PER_BOT,
  BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_EDGES,
  BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_TASKS,
  BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_THREADS,
  aggregateFoldedTopologyEdges,
  computeTopologyCanvasLayout,
  computeTopologyHighlightSubgraph,
  filterTopologyEdgesByHistoryToggle,
  filterTopologyEdgesByKind,
  formatCronHumanReadable,
  formatTaskDurationCompact,
  resolveThreadWaitingDurationMs,
  type BotGraphBotThreadSummary,
  type BotGraphEdgeKind,
  type BotGraphRootTaskChoice,
  type BotGraphTopologyAgentSummary,
  type BotGraphTopologyBotNode,
  type BotGraphTopologyEdge,
  type BotGraphTopologyEdgeFilter,
  type BotGraphTopologyHandoffTargetNode,
  type BotGraphTopologyMemberNode,
  type BotGraphTopologyPayload,
  type BotGraphTopologyTaskNode,
  type BotGraphTopologyThreadNode,
  type BotGraphTopologyTriggerNode,
  type BotGraphTopologyWorkspaceGroup,
  type BotTaskExecutionProgress,
  type BotTaskExecutorKind,
} from "../shared/contracts.js";
import { BotAvatar } from "./bot-avatars.js";
import { withColorAlpha } from "./appearance.js";
import type { BotGraphSelection } from "./bot-graph-detail-drawer.js";
import {
  getAgentRuntimeStatusLabelKey,
  getBotRuntimeStatusLabelKey,
  getBotTaskStatusTone,
} from "./bot-task-timeline-card.js";
import { openHostBotWorkbench } from "./host-registry.js";
import {
  translateCount,
  useTeamCollabTranslation,
  type TeamCollabTranslateFn,
} from "./messages.js";
import { GraphEdgeSvgOverlay, updateSidebarPreferences, type GraphSvgPathSpec } from "./web.js";

export type TopologyEdgeKindLabelKey =
  | "botGraph.edgeKindMemberThread"
  | "botGraph.edgeKindTriggerThread"
  | "botGraph.edgeKindThreadTask"
  | "botGraph.edgeKindDelegation"
  | "botGraph.edgeKindCrossBotTask"
  | "botGraph.edgeKindTaskEvent"
  | "botGraph.edgeKindAgentDispatch"
  | "botGraph.edgeKindWorkspaceLink"
  | "botGraph.edgeKindHandoff";

export function getTopologyEdgeKindLabelKey(kind: BotGraphEdgeKind): TopologyEdgeKindLabelKey {
  if (kind === "member_thread" || kind === "member_bot") {
    return "botGraph.edgeKindMemberThread";
  }
  if (kind === "trigger_thread" || kind === "trigger_bot") {
    return "botGraph.edgeKindTriggerThread";
  }
  if (kind === "thread_task") {
    return "botGraph.edgeKindThreadTask";
  }
  if (kind === "cross_bot_task") {
    return "botGraph.edgeKindCrossBotTask";
  }
  if (kind === "task_event") {
    return "botGraph.edgeKindTaskEvent";
  }
  if (kind === "agent_dispatch" || kind === "bot_agent") {
    return "botGraph.edgeKindAgentDispatch";
  }
  if (kind === "workspace_link" || kind === "bot_workspace") {
    return "botGraph.edgeKindWorkspaceLink";
  }
  if (kind === "handoff") {
    return "botGraph.edgeKindHandoff";
  }
  return "botGraph.edgeKindDelegation";
}

const KNOWN_TRIGGER_EVENT_LABEL_KEYS: Readonly<
  Record<
    string,
    | "botGraph.triggerEventPrCreated"
    | "botGraph.triggerEventTurnCompleted"
    | "botGraph.triggerEventTaskFailed"
    | "botGraph.triggerEventTaskBlocked"
  >
> = {
  "turn.pr_created": "botGraph.triggerEventPrCreated",
  "turn.completed": "botGraph.triggerEventTurnCompleted",
  "task.failed": "botGraph.triggerEventTaskFailed",
  "task.blocked": "botGraph.triggerEventTaskBlocked",
};

export function getTriggerSourceKindLabelKey(
  tr: Pick<BotGraphTopologyTriggerNode, "kind" | "sourceKind">,
):
  | "botGraph.triggerScheduleKind"
  | "botGraph.triggerEventKind"
  | "botGraph.triggerTaskReconcileKind" {
  if (tr.sourceKind === "task_reconcile") return "botGraph.triggerTaskReconcileKind";
  if ((tr.sourceKind ?? tr.kind) === "schedule") return "botGraph.triggerScheduleKind";
  return "botGraph.triggerEventKind";
}

export function getTriggerStatusLabelKey(
  status: NonNullable<BotGraphTopologyTriggerNode["status"]>,
):
  | "botGraph.triggerStatusActive"
  | "botGraph.triggerStatusIdle"
  | "botGraph.triggerStatusWarning"
  | "botGraph.triggerStatusPaused" {
  if (status === "active") return "botGraph.triggerStatusActive";
  if (status === "warning") return "botGraph.triggerStatusWarning";
  if (status === "paused") return "botGraph.triggerStatusPaused";
  return "botGraph.triggerStatusIdle";
}

export function formatTriggerDisplayTitle(
  tr: BotGraphTopologyTriggerNode,
  t: TeamCollabTranslateFn,
): string {
  const rawName = tr.name?.trim();
  const candidate = rawName || tr.label.replace(/\s*\([^)]*\)\s*$/, "").trim() || tr.label;
  const normalized = candidate.toLowerCase();
  if (tr.sourceKind === "task_reconcile" || normalized === "task_reconcile") {
    return t("botGraph.triggerTaskReconcileKind");
  }
  const knownKey = KNOWN_TRIGGER_EVENT_LABEL_KEYS[normalized];
  if (knownKey) {
    return t(knownKey);
  }
  if (/^[a-z][a-z0-9]*([._][a-z0-9]+)+$/i.test(candidate)) {
    return candidate
      .split(/[._]+/)
      .filter(Boolean)
      .map((part) => (part.length <= 2 ? part.toUpperCase() : part))
      .join(" ");
  }
  return candidate;
}

export function formatWorkspaceLabel(wg: BotGraphTopologyWorkspaceGroup): string {
  return wg.displayLabel?.trim() || wg.name;
}

const EDGE_FILTER_OPTIONS: ReadonlyArray<{
  readonly value: BotGraphTopologyEdgeFilter;
  readonly labelKey: "botGraph.filterEdgeAll" | TopologyEdgeKindLabelKey;
}> = [
  { value: "all", labelKey: "botGraph.filterEdgeAll" },
  { value: "delegation", labelKey: "botGraph.edgeKindDelegation" },
  { value: "cross_bot_task", labelKey: "botGraph.edgeKindCrossBotTask" },
  { value: "agent_dispatch", labelKey: "botGraph.edgeKindAgentDispatch" },
  { value: "handoff", labelKey: "botGraph.edgeKindHandoff" },
  { value: "trigger", labelKey: "botGraph.edgeKindTriggerThread" },
  { value: "task_event", labelKey: "botGraph.edgeKindTaskEvent" },
];

function computeExecutionTotals(exec: BotTaskExecutionProgress | undefined): {
  active: number;
  done: number;
  failed: number;
  total: number;
} {
  if (!exec) {
    return { active: 0, done: 0, failed: 0, total: 0 };
  }
  const active = exec.agentActive + exec.delegationActive + exec.handoffActive;
  const done = exec.agentTerminal + exec.delegationSettled + exec.handoffSettled;
  const failed = exec.agentFailed + exec.delegationFailed;
  return { active, done, failed, total: active + done };
}

function getTopoExecutorMeta(kind: BotTaskExecutorKind) {
  if (kind === "bot") {
    return { icon: "Bot" as const, labelKey: "bots.tasksExecutorBot" as const };
  }
  if (kind === "agent") {
    return { icon: "Terminal" as const, labelKey: "bots.tasksExecutorAgent" as const };
  }
  if (kind === "member") {
    return { icon: "Users" as const, labelKey: "bots.tasksExecutorMember" as const };
  }
  return { icon: "CheckSquare" as const, labelKey: "bots.tasksExecutorSelf" as const };
}

function isHistoryEdge(edge: BotGraphTopologyEdge): boolean {
  return edge.layer === "history_30d" || edge.kind === "bot_bot_history_30d";
}

function isInteractiveEdgeCapsule(edge: BotGraphTopologyEdge): boolean {
  return (
    edge.kind === "delegation" ||
    edge.kind === "cross_bot_task" ||
    edge.kind === "task_event" ||
    edge.kind === "agent_dispatch" ||
    edge.kind === "handoff" ||
    edge.kind === "bot_bot_active" ||
    edge.kind === "bot_bot_history_30d" ||
    edge.count > 1 ||
    edge.severity !== "normal"
  );
}

export type MemberLifecycleTone = "default" | "accent" | "warning" | "danger" | "muted";

export interface MemberLifecycleSegment {
  readonly key: string;
  readonly label: string;
  readonly tone: MemberLifecycleTone;
}

export function buildMemberLifecycleSegments(
  member: BotGraphTopologyMemberNode,
  t: TeamCollabTranslateFn,
): MemberLifecycleSegment[] {
  const ls = member.lifecycleSummary;
  const totalBots = Math.max(ls?.totalBots ?? 0, member.activeBotCount);
  const segments: MemberLifecycleSegment[] = [
    {
      key: "total",
      label: translateCount(
        t,
        totalBots,
        "botGraph.memberBotsCountOne",
        "botGraph.memberBotsCount",
      ),
      tone: "default",
    },
  ];
  const runningBots = ls?.runningBots ?? 0;
  const waitingPermissionBots = ls?.waitingPermissionBots ?? 0;
  const needsReplyBots = ls?.needsReplyBots ?? 0;
  const errorBots = ls?.errorBots ?? 0;
  const delegationWaitingBots = ls?.delegationWaitingBots ?? 0;
  const unreadBots = ls?.unreadBots ?? 0;
  const pausedBots = ls?.pausedBots ?? 0;

  if (runningBots > 0) {
    segments.push({
      key: "running",
      label: t("botGraph.memberRunningCount", { count: runningBots }),
      tone: "accent",
    });
  }
  if (waitingPermissionBots > 0) {
    segments.push({
      key: "waiting_permission",
      label: t("botGraph.memberAwaitingApprovalCount", { count: waitingPermissionBots }),
      tone: "danger",
    });
  }
  if (needsReplyBots > 0) {
    segments.push({
      key: "needs_input",
      label: t("botGraph.memberNeedsReplyCount", { count: needsReplyBots }),
      tone: "warning",
    });
  }
  if (errorBots > 0) {
    segments.push({
      key: "error",
      label: t("botGraph.memberErrorCount", { count: errorBots }),
      tone: "danger",
    });
  }
  if (delegationWaitingBots > 0) {
    segments.push({
      key: "delegation_waiting",
      label: t("botGraph.runtimeStatusDelegationWaiting"),
      tone: "muted",
    });
  }
  if (unreadBots > 0) {
    segments.push({
      key: "unread",
      label: t("botGraph.liveStatusUnread", { count: unreadBots }),
      tone: "accent",
    });
  }
  if (pausedBots > 0) {
    segments.push({
      key: "paused",
      label: t("botGraph.memberPausedCount", { count: pausedBots }),
      tone: "muted",
    });
  }
  if (
    (ls?.totalBots ?? 0) > 0 &&
    runningBots === 0 &&
    waitingPermissionBots === 0 &&
    needsReplyBots === 0 &&
    errorBots === 0 &&
    delegationWaitingBots === 0 &&
    unreadBots === 0 &&
    pausedBots === 0
  ) {
    segments.push({
      key: "idle",
      label: t("botGraph.runtimeStatusIdle"),
      tone: "muted",
    });
  }
  return segments;
}

export function getGraphThreadKindLabelKey(
  kind: BotGraphBotThreadSummary["kind"],
): "bots.threadKindHuman" | "bots.threadKindDelegation" | "bots.threadKindSchedule" {
  if (kind === "delegation") return "bots.threadKindDelegation";
  if (kind === "schedule") return "bots.threadKindSchedule";
  return "bots.threadKindHuman";
}

export function getGraphThreadLifecycleLabelKey(
  lifecycleState: BotGraphBotThreadSummary["lifecycleState"],
): "bots.threadLifecycleActive" | "bots.threadLifecycleReady" | "bots.threadLifecycleArchived" {
  if (lifecycleState === "ready_to_archive") return "bots.threadLifecycleReady";
  if (lifecycleState === "archived") return "bots.threadLifecycleArchived";
  return "bots.threadLifecycleActive";
}

export interface BotTopologyViewProps {
  topology: BotGraphTopologyPayload;
  showHistory30d: boolean;
  focusRootTaskId: string | null;
  focusRootTaskIds?: readonly string[] | null;
  focusNodeKey: string | null;
  selectedKey: string | null;
  containerWidth: number;
  theme: PluginHostProps["theme"];
  onSelect(selection: BotGraphSelection): void;
  onOpenThread?(botId: string, threadId: string, botName?: string): void;
  onClearFocus(): void;
  onToggleFocusRoot?(rootTaskId: string): void;
  onEnableHistory30d?(): void;
}

function resolveEdgeStrokeColor(
  edge: BotGraphTopologyEdge,
  theme: PluginHostProps["theme"],
): string {
  if (isHistoryEdge(edge)) {
    return theme.colors.foregroundMuted;
  }
  if (edge.severity === "danger") {
    return theme.colors.statusDanger;
  }
  if (edge.severity === "warning") {
    return theme.colors.statusWarning;
  }
  if (
    edge.kind === "delegation" ||
    edge.kind === "cross_bot_task" ||
    edge.kind === "task_event" ||
    edge.kind === "bot_bot_active"
  ) {
    return theme.colors.accent;
  }
  if (edge.kind === "handoff" || edge.kind === "trigger_thread" || edge.kind === "trigger_bot") {
    return theme.colors.statusWarning;
  }
  if (edge.kind === "agent_dispatch") {
    return theme.colors.statusSuccess;
  }
  if (edge.kind === "thread_task") {
    return theme.colors.foregroundMuted;
  }
  return theme.colors.border;
}

function resolveEdgeStrokeWidth(edge: BotGraphTopologyEdge): number {
  const baseWidth = (() => {
    if (isHistoryEdge(edge)) return 1.5;
    if (edge.kind === "delegation" || edge.kind === "bot_bot_active") {
      return edge.severity === "danger" ? 2.6 : 2.1;
    }
    if (edge.kind === "handoff") return 2.0;
    if (edge.kind === "cross_bot_task") return 1.9;
    if (edge.kind === "agent_dispatch") return 1.8;
    if (edge.kind === "task_event" || edge.kind === "thread_task") return 1.6;
    return 1.4;
  })();
  if (edge.count <= 1) return baseWidth;
  return Math.min(4, Number((baseWidth + Math.log2(edge.count) * 0.4).toFixed(2)));
}

function resolveAgentStatusColor(
  agent: BotGraphTopologyAgentSummary,
  theme: PluginHostProps["theme"],
): string {
  if (agent.pendingPermissions.length > 0 || agent.runtimeStatus === "failed") {
    return theme.colors.statusDanger;
  }
  if (agent.runtimeStatus === "waiting_permission" || agent.runtimeStatus === "needs_input") {
    return theme.colors.statusWarning;
  }
  if (agent.runtimeStatus === "running" || agent.runtimeStatus === "initializing") {
    return theme.colors.accent;
  }
  return theme.colors.foregroundMuted;
}

export interface TopologyEdgeCapsuleInput {
  readonly edge: BotGraphTopologyEdge;
  readonly midX: number;
  readonly midY: number;
}

function hasCapsuleOverlap(
  placed: ReadonlyArray<{ left: number; top: number }>,
  left: number,
  top: number,
): boolean {
  return placed.some((p) => Math.abs(p.left - left) < 40 && Math.abs(p.top - top) < 24);
}

export function resolveTopologyEdgeCapsulePositions(
  edgePaths: readonly TopologyEdgeCapsuleInput[],
): Map<string, { left: number; top: number }> {
  const candidates = edgePaths
    .filter((ep) => isInteractiveEdgeCapsule(ep.edge))
    .map((ep) => ({
      edgeKey: ep.edge.edgeKey,
      left: Math.max(4, ep.midX - 18),
      top: Math.max(4, ep.midY - 10),
    }))
    .sort((a, b) => a.top - b.top || a.left - b.left || a.edgeKey.localeCompare(b.edgeKey));

  const placed: Array<{ left: number; top: number }> = [];
  const positions = new Map<string, { left: number; top: number }>();

  candidates.forEach((cand) => {
    let nextTop = cand.top;
    while (hasCapsuleOverlap(placed, cand.left, nextTop)) {
      nextTop += 24;
    }
    placed.push({ left: cand.left, top: nextTop });
    positions.set(cand.edgeKey, { left: cand.left, top: nextTop });
  });

  return positions;
}

export function isTopologyEdgeAdjacentToNode(
  edge: BotGraphTopologyEdge,
  nodeKey: string,
  ownerBotKeyByNodeKey: ReadonlyMap<string, string>,
  ownerWorkspaceKeyByAgentKey: ReadonlyMap<string, string>,
): boolean {
  return (
    edge.fromNodeKey === nodeKey ||
    edge.toNodeKey === nodeKey ||
    ownerBotKeyByNodeKey.get(edge.fromNodeKey) === nodeKey ||
    ownerBotKeyByNodeKey.get(edge.toNodeKey) === nodeKey ||
    ownerWorkspaceKeyByAgentKey.get(edge.fromNodeKey) === nodeKey ||
    ownerWorkspaceKeyByAgentKey.get(edge.toNodeKey) === nodeKey
  );
}

function resolveBotTopAccentColor(
  bot: BotGraphTopologyBotNode,
  theme: PluginHostProps["theme"],
): string | null {
  if (bot.driftAlertTaskCount > 0 || bot.waitingPermissionCount > 0 || bot.status === "error") {
    return theme.colors.statusDanger;
  }
  if (bot.status === "needs_input" || (bot.blockedByCalleeCount ?? 0) > 0) {
    return theme.colors.statusWarning;
  }
  if (bot.status === "running" || bot.status === "unread") {
    return theme.colors.accent;
  }
  return null;
}

function resolveBotStatusDotColor(
  bot: BotGraphTopologyBotNode,
  theme: PluginHostProps["theme"],
): string {
  return resolveBotTopAccentColor(bot, theme) ?? theme.colors.foregroundMuted;
}

function resolveThreadTopAccentColor(
  thr: BotGraphTopologyThreadNode,
  theme: PluginHostProps["theme"],
): string | null {
  if (thr.runtimeStatus === "waiting_permission") {
    return theme.colors.statusDanger;
  }
  if (thr.needsReply || thr.runtimeStatus === "needs_input") {
    return theme.colors.statusWarning;
  }
  if (thr.runtimeStatus === "unread") {
    return theme.colors.accent;
  }
  return null;
}

function resolveTaskTopAccentColor(
  task: BotGraphTopologyTaskNode,
  theme: PluginHostProps["theme"],
): string | null {
  if (task.driftState === "needs_review" || task.status === "blocked") {
    return theme.colors.statusDanger;
  }
  if (task.status === "in_progress") {
    return theme.colors.accent;
  }
  return null;
}

function resolveNodeBorderColor(
  nodeKey: string,
  selectedKey: string | null,
  theme: PluginHostProps["theme"],
): string {
  return selectedKey === nodeKey ? theme.colors.accent : theme.colors.border;
}

export function BotTopologyView({
  topology,
  showHistory30d,
  focusRootTaskId,
  focusRootTaskIds,
  focusNodeKey,
  selectedKey,
  containerWidth,
  theme,
  onSelect,
  onOpenThread,
  onClearFocus,
  onToggleFocusRoot,
  onEnableHistory30d,
}: BotTopologyViewProps) {
  const { t, locale } = useTeamCollabTranslation();
  const isZhLocale = locale.toLowerCase().startsWith("zh");
  const [tier0Open, setTier0Open] = useState(true);
  const [tier1Open, setTier1Open] = useState(true);
  const [tierTasksOpen, setTierTasksOpen] = useState(true);
  const [tier2Open, setTier2Open] = useState(true);
  const [edgeFilter, setEdgeFilter] = useState<BotGraphTopologyEdgeFilter>("all");
  const [hoveredNodeKey, setHoveredNodeKey] = useState<string | null>(null);
  const [hoveredEdgeKey, setHoveredEdgeKey] = useState<string | null>(null);
  const [zoomMode, setZoomMode] = useState<"fit" | "custom">("fit");
  const [customScale, setCustomScale] = useState<number>(1);
  const [expandedScopedKeys, setExpandedScopedKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [collapsedScopedKeys, setCollapsedScopedKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const prevHostIdRef = useRef(topology.hostId);
  useEffect(() => {
    if (prevHostIdRef.current !== topology.hostId) {
      prevHostIdRef.current = topology.hostId;
      setEdgeFilter("all");
      setHoveredNodeKey(null);
      setHoveredEdgeKey(null);
      setZoomMode("fit");
      setCustomScale(1);
    }
  }, [topology.hostId]);

  const expandedBotKeys = useMemo(() => {
    const prefix = `${topology.hostId}:`;
    const scoped = new Set<string>();
    expandedScopedKeys.forEach((key) => {
      if (key.startsWith(prefix)) {
        scoped.add(key.slice(prefix.length));
      }
    });
    return scoped;
  }, [expandedScopedKeys, topology.hostId]);

  const collapsedBotKeys = useMemo(() => {
    const prefix = `${topology.hostId}:`;
    const scoped = new Set<string>();
    collapsedScopedKeys.forEach((key) => {
      if (key.startsWith(prefix)) {
        scoped.add(key.slice(prefix.length));
      }
    });
    return scoped;
  }, [collapsedScopedKeys, topology.hostId]);

  const handleOpenThread = (botId: string, threadId: string) => {
    const botName = topology.bots.find((b) => b.botId === botId)?.name?.trim() || undefined;
    if (onOpenThread) {
      onOpenThread(botId, threadId, botName);
      return;
    }
    openHostBotWorkbench({
      hostId: topology.hostId,
      botId,
      ...(botName ? { botName } : {}),
      threadId,
    });
  };

  const handleEnableHistory30d = () => {
    if (onEnableHistory30d) {
      onEnableHistory30d();
      return;
    }
    updateSidebarPreferences({ botGraphShowHistory30d: true });
  };

  const toggleBotThreads = (nodeKey: string) => {
    const scopedKey = `${topology.hostId}:${nodeKey}`;
    setExpandedScopedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(scopedKey)) {
        next.delete(scopedKey);
      } else {
        next.add(scopedKey);
      }
      return next;
    });
  };

  const setFirstClassBotExpanded = (nodeKey: string, nextExpanded: boolean) => {
    const scopedKey = `${topology.hostId}:${nodeKey}`;
    if (nextExpanded) {
      setExpandedScopedKeys((prev) => {
        const next = new Set(prev);
        next.add(scopedKey);
        return next;
      });
      setCollapsedScopedKeys((prev) => {
        if (!prev.has(scopedKey)) return prev;
        const next = new Set(prev);
        next.delete(scopedKey);
        return next;
      });
    } else {
      setCollapsedScopedKeys((prev) => {
        const next = new Set(prev);
        next.add(scopedKey);
        return next;
      });
      setExpandedScopedKeys((prev) => {
        if (!prev.has(scopedKey)) return prev;
        const next = new Set(prev);
        next.delete(scopedKey);
        return next;
      });
    }
  };

  const rawThreads = topology.threads ?? [];
  const rawTasks = topology.tasks ?? [];
  const rawHandoffTargets = topology.handoffTargets ?? [];
  const hasFirstClassModel =
    rawThreads.length > 0 || rawTasks.length > 0 || rawHandoffTargets.length > 0;

  const historyVisibleEdges = useMemo(
    () => filterTopologyEdgesByHistoryToggle(topology.edges, showHistory30d),
    [topology.edges, showHistory30d],
  );

  const filteredEdges = useMemo(
    () => filterTopologyEdgesByKind(historyVisibleEdges, edgeFilter),
    [historyVisibleEdges, edgeFilter],
  );

  const activeEdgeCount = useMemo(
    () => topology.edges.filter((edge) => !isHistoryEdge(edge)).length,
    [topology.edges],
  );

  const localHiddenHistoryCount = useMemo(
    () => topology.edges.filter((edge) => isHistoryEdge(edge)).length,
    [topology.edges],
  );

  const hiddenHistoryCount = Math.max(
    topology.hiddenHistoryEdgeCount ?? 0,
    showHistory30d ? 0 : localHiddenHistoryCount,
  );
  const showHiddenHistoryHint = !showHistory30d && activeEdgeCount === 0 && hiddenHistoryCount > 0;

  const effectiveFocusRoots = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    const addRoot = (raw: string | null | undefined) => {
      const clean = raw?.trim() ?? "";
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    };
    (focusRootTaskIds ?? []).forEach((id) => addRoot(id));
    addRoot(focusRootTaskId);
    return out;
  }, [focusRootTaskId, focusRootTaskIds]);

  const focusRootSet = useMemo(() => new Set<string>(effectiveFocusRoots), [effectiveFocusRoots]);

  const isScaleAutoFolded = useMemo(() => {
    if (!hasFirstClassModel) return Boolean(topology.autoFolded);
    return (
      Boolean(topology.autoFolded) ||
      (topology.threads ?? []).filter((thr) => thr.isExpanded).length >
        BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_THREADS ||
      (topology.tasks ?? []).filter((task) => task.isExpanded).length >
        BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_TASKS ||
      historyVisibleEdges.length > BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_EDGES
    );
  }, [
    hasFirstClassModel,
    topology.autoFolded,
    topology.threads,
    topology.tasks,
    historyVisibleEdges.length,
  ]);

  const { effectiveTopology, effectiveExpandedBotKeys } = useMemo(() => {
    if (!hasFirstClassModel) {
      return {
        effectiveTopology: {
          ...topology,
          edges: filteredEdges,
        },
        effectiveExpandedBotKeys: expandedBotKeys,
      };
    }

    const threadsList = topology.threads ?? [];
    const tasksList = topology.tasks ?? [];
    const focusMode = focusRootSet.size > 0;

    const matchingTaskThreadIds = new Set<string>();
    tasksList.forEach((tk) => {
      if (tk.threadId && (focusRootSet.has(tk.rootTaskId) || focusRootSet.has(tk.taskId))) {
        matchingTaskThreadIds.add(tk.threadId);
      }
    });

    const botExpandedCounts = new Map<string, number>();
    let totalExpandedThreads = 0;
    const expandedThreadIds = new Set<string>();
    const autoExpandedBotKeys = new Set<string>(expandedBotKeys);

    const nextThreads: BotGraphTopologyThreadNode[] = threadsList.map((thr) => {
      const botKey = `bot:${thr.botId}`;
      const isManuallyCollapsed = collapsedBotKeys.has(botKey);
      const isManuallyExpanded = expandedBotKeys.has(botKey);
      const matchesFocus =
        focusMode &&
        (thr.relatedRootTaskIds.some((rid) => focusRootSet.has(rid)) ||
          matchingTaskThreadIds.has(thr.threadId));

      let shouldExpand = false;
      if (isManuallyCollapsed) {
        shouldExpand = false;
      } else if (focusMode) {
        shouldExpand = matchesFocus || isManuallyExpanded;
      } else if (isScaleAutoFolded) {
        shouldExpand = isManuallyExpanded;
      } else {
        shouldExpand = thr.isExpanded || isManuallyExpanded;
      }

      if (shouldExpand) {
        const botCount = botExpandedCounts.get(thr.botId) ?? 0;
        const withinBotCap =
          matchesFocus || isManuallyExpanded
            ? botCount < BOT_GRAPH_TOPOLOGY_MAX_THREADS_PER_BOT || thr.isExpanded
            : botCount < BOT_GRAPH_TOPOLOGY_MAX_THREADS_PER_BOT;
        if (withinBotCap && totalExpandedThreads < BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_THREADS) {
          botExpandedCounts.set(thr.botId, botCount + 1);
          totalExpandedThreads += 1;
          expandedThreadIds.add(thr.threadId);
          if (matchesFocus) {
            autoExpandedBotKeys.add(botKey);
          }
          return thr.isExpanded ? thr : { ...thr, isExpanded: true };
        }
        return thr.isExpanded ? { ...thr, isExpanded: false } : thr;
      }

      return thr.isExpanded ? { ...thr, isExpanded: false } : thr;
    });

    const threadExpandedCounts = new Map<string, number>();
    let totalExpandedTasks = 0;
    const nextTasks: BotGraphTopologyTaskNode[] = tasksList.map((tk) => {
      const botKey = `bot:${tk.ownerBotId}`;
      const isManuallyCollapsed = collapsedBotKeys.has(botKey);
      const isManuallyExpanded = expandedBotKeys.has(botKey);
      const matchesFocus =
        focusMode && (focusRootSet.has(tk.rootTaskId) || focusRootSet.has(tk.taskId));
      const parentThreadExpanded = tk.threadId ? expandedThreadIds.has(tk.threadId) : true;

      let shouldExpand = false;
      if (isManuallyCollapsed) {
        shouldExpand = false;
      } else if (focusMode) {
        shouldExpand = matchesFocus || (isManuallyExpanded && parentThreadExpanded);
      } else if (isScaleAutoFolded) {
        shouldExpand = isManuallyExpanded && parentThreadExpanded;
      } else {
        shouldExpand = tk.isExpanded && parentThreadExpanded;
      }

      if (shouldExpand) {
        const thrSlotKey = tk.threadId ?? `__bot:${tk.ownerBotId}`;
        const thrCount = threadExpandedCounts.get(thrSlotKey) ?? 0;
        const withinThreadCap = matchesFocus || thrCount < BOT_GRAPH_TOPOLOGY_MAX_TASKS_PER_THREAD;
        if (withinThreadCap && totalExpandedTasks < BOT_GRAPH_TOPOLOGY_MAX_VISIBLE_TASKS) {
          threadExpandedCounts.set(thrSlotKey, thrCount + 1);
          totalExpandedTasks += 1;
          return tk.isExpanded ? tk : { ...tk, isExpanded: true };
        }
        return tk.isExpanded ? { ...tk, isExpanded: false } : tk;
      }

      return tk.isExpanded ? { ...tk, isExpanded: false } : tk;
    });

    const allowManualOrFocusExpansion = focusMode || expandedBotKeys.size > 0;
    const nextAutoFolded = isScaleAutoFolded && !allowManualOrFocusExpansion;

    return {
      effectiveTopology: {
        ...topology,
        edges: filteredEdges,
        threads: nextThreads,
        tasks: nextTasks,
        autoFolded: nextAutoFolded,
      },
      effectiveExpandedBotKeys: autoExpandedBotKeys,
    };
  }, [
    hasFirstClassModel,
    topology,
    filteredEdges,
    focusRootSet,
    expandedBotKeys,
    collapsedBotKeys,
    isScaleAutoFolded,
  ]);

  const focus = useMemo(
    () =>
      computeTopologyHighlightSubgraph(effectiveTopology, {
        focusRootTaskId,
        focusRootTaskIds,
        focusNodeKey,
      }),
    [effectiveTopology, focusRootTaskId, focusRootTaskIds, focusNodeKey],
  );

  const isWideCanvas = containerWidth >= 900;

  const canvasLayout = useMemo(
    () =>
      isWideCanvas
        ? computeTopologyCanvasLayout(effectiveTopology, {
            width: Math.max(920, containerWidth - 24),
            showHistory30d,
            expandedBotKeys: effectiveExpandedBotKeys,
          })
        : null,
    [isWideCanvas, effectiveTopology, containerWidth, showHistory30d, effectiveExpandedBotKeys],
  );

  const memberByKey = useMemo(
    () => new Map<string, BotGraphTopologyMemberNode>(topology.members.map((m) => [m.nodeKey, m])),
    [topology.members],
  );
  const triggerByKey = useMemo(
    () =>
      new Map<string, BotGraphTopologyTriggerNode>(topology.triggers.map((tr) => [tr.nodeKey, tr])),
    [topology.triggers],
  );
  const botByKey = useMemo(
    () => new Map<string, BotGraphTopologyBotNode>(topology.bots.map((b) => [b.nodeKey, b])),
    [topology.bots],
  );
  const threadByKey = useMemo(
    () =>
      new Map<string, BotGraphTopologyThreadNode>(
        (effectiveTopology.threads ?? []).map((thr) => [thr.nodeKey, thr]),
      ),
    [effectiveTopology.threads],
  );
  const taskByKey = useMemo(
    () =>
      new Map<string, BotGraphTopologyTaskNode>(
        (effectiveTopology.tasks ?? []).map((tk) => [tk.nodeKey, tk]),
      ),
    [effectiveTopology.tasks],
  );
  const handoffTargetByKey = useMemo(
    () =>
      new Map<string, BotGraphTopologyHandoffTargetNode>(
        (effectiveTopology.handoffTargets ?? []).map((ht) => [ht.nodeKey, ht]),
      ),
    [effectiveTopology.handoffTargets],
  );

  const ownerBotKeyByNodeKey = useMemo(() => {
    const map = new Map<string, string>();
    (effectiveTopology.threads ?? []).forEach((thr) => {
      map.set(thr.nodeKey, `bot:${thr.botId}`);
    });
    (effectiveTopology.tasks ?? []).forEach((tk) => {
      map.set(tk.nodeKey, `bot:${tk.ownerBotId}`);
    });
    topology.bots.forEach((bot) => {
      (bot.threadSummaries ?? []).forEach((s) => {
        map.set(`thread:${s.threadId}`, bot.nodeKey);
      });
      (bot.extraThreads ?? []).forEach((s) => {
        map.set(`thread:${s.threadId}`, bot.nodeKey);
      });
    });
    return map;
  }, [effectiveTopology.threads, effectiveTopology.tasks, topology.bots]);

  const ownerWorkspaceKeyByAgentKey = useMemo(() => {
    const map = new Map<string, string>();
    topology.workspaceGroups.forEach((wg) => {
      wg.activeAgents.forEach((ag) => {
        map.set(ag.nodeKey, wg.nodeKey);
      });
      wg.archivedAgents.forEach((ag) => {
        map.set(ag.nodeKey, wg.nodeKey);
      });
    });
    return map;
  }, [topology.workspaceGroups]);

  const visibleNarrowNodeKeySet = useMemo(() => {
    const set = new Set<string>();
    topology.members.forEach((m) => set.add(m.nodeKey));
    topology.triggers.forEach((tr) => set.add(tr.nodeKey));
    topology.bots.forEach((b) => set.add(b.nodeKey));
    (effectiveTopology.threads ?? []).forEach((thr) => {
      if (thr.isExpanded) set.add(thr.nodeKey);
    });
    (effectiveTopology.tasks ?? []).forEach((tk) => {
      if (tk.isExpanded) set.add(tk.nodeKey);
    });
    topology.workspaceGroups.forEach((wg) => {
      set.add(wg.nodeKey);
      wg.activeAgents.forEach((ag) => set.add(ag.nodeKey));
    });
    (effectiveTopology.handoffTargets ?? []).forEach((ht) => set.add(ht.nodeKey));
    return set;
  }, [
    topology.members,
    topology.triggers,
    topology.bots,
    topology.workspaceGroups,
    effectiveTopology.threads,
    effectiveTopology.tasks,
    effectiveTopology.handoffTargets,
  ]);

  const narrowInteractiveEdges = useMemo(
    () =>
      aggregateFoldedTopologyEdges(filteredEdges.filter(isInteractiveEdgeCapsule), (nodeKey) => {
        if (visibleNarrowNodeKeySet.has(nodeKey)) return nodeKey;
        return ownerBotKeyByNodeKey.get(nodeKey) ?? nodeKey;
      }),
    [filteredEdges, visibleNarrowNodeKeySet, ownerBotKeyByNodeKey],
  );

  const edgeKeySet = useMemo(() => {
    const set = new Set<string>(filteredEdges.map((edge) => edge.edgeKey));
    if (canvasLayout) {
      canvasLayout.edgePaths.forEach((ep) => set.add(ep.edge.edgeKey));
    }
    narrowInteractiveEdges.forEach((edge) => set.add(edge.edgeKey));
    return set;
  }, [filteredEdges, canvasLayout, narrowInteractiveEdges]);

  const selectedEdgeKey = selectedKey && edgeKeySet.has(selectedKey) ? selectedKey : null;
  const selectedNodeKey = selectedKey && !edgeKeySet.has(selectedKey) ? selectedKey : null;
  const activeNodeKey = hoveredNodeKey ?? selectedNodeKey;

  const resolveEdgeOpacity = (
    edge: BotGraphTopologyEdge,
    isDashed: boolean,
    surface: "svg" | "capsule",
    sourceEdges?: readonly BotGraphTopologyEdge[],
  ): number => {
    let highlightOpacity = 0.95;
    if (surface === "capsule") {
      highlightOpacity = 1;
    } else if (isDashed) {
      highlightOpacity = 0.78;
    }
    if (activeNodeKey) {
      return isTopologyEdgeAdjacentToNode(
        edge,
        activeNodeKey,
        ownerBotKeyByNodeKey,
        ownerWorkspaceKeyByAgentKey,
      )
        ? highlightOpacity
        : 0.12;
    }
    if (selectedEdgeKey) {
      return edge.edgeKey === selectedEdgeKey ? highlightOpacity : 0.12;
    }
    if (focus.active) {
      const matchesFocus =
        focus.highlightedEdgeKeys.has(edge.edgeKey) ||
        Boolean(sourceEdges?.some((se) => focus.highlightedEdgeKeys.has(se.edgeKey)));
      return matchesFocus ? highlightOpacity : 0.12;
    }
    if (surface === "capsule") {
      return 0.88;
    }
    return isDashed ? 0.28 : 0.42;
  };

  const visibleCapsulePaths = useMemo(
    () =>
      canvasLayout
        ? canvasLayout.edgePaths.filter(
            (ep) =>
              ep.edge.count >= 2 ||
              ep.edge.edgeKey === hoveredEdgeKey ||
              ep.edge.edgeKey === selectedEdgeKey,
          )
        : [],
    [canvasLayout, hoveredEdgeKey, selectedEdgeKey],
  );

  const capsulePositions = useMemo(
    () => resolveTopologyEdgeCapsulePositions(visibleCapsulePaths),
    [visibleCapsulePaths],
  );

  const effectiveCanvasHeight = useMemo(() => {
    if (!canvasLayout) return 0;
    let maxCapsuleTop = 0;
    capsulePositions.forEach((pos) => {
      if (pos.top > maxCapsuleTop) {
        maxCapsuleTop = pos.top;
      }
    });
    return Math.max(canvasLayout.height, maxCapsuleTop > 0 ? maxCapsuleTop + 28 : 0);
  }, [canvasLayout, capsulePositions]);

  const availableCanvasWidth = Math.max(320, containerWidth - 16);
  const fitScale =
    canvasLayout && canvasLayout.width > availableCanvasWidth
      ? Math.max(0.55, Math.min(1, Number((availableCanvasWidth / canvasLayout.width).toFixed(3))))
      : 1;
  const effectiveScale = zoomMode === "fit" ? fitScale : customScale;

  const bindNodeHoverProps = (nodeKey: string) => ({
    onHoverIn: () => setHoveredNodeKey(nodeKey),
    onHoverOut: () => setHoveredNodeKey((curr) => (curr === nodeKey ? null : curr)),
  });

  const renderNodeTopAccent = (nodeKey: string, accentColor: string | null) =>
    accentColor ? (
      <View
        testID={`graph-node-accent-${nodeKey}`}
        pointerEvents="none"
        style={[styles.nodeTopAccentBar, { backgroundColor: accentColor }]}
      />
    ) : null;

  const expandedThreadCountByBotId = useMemo(() => {
    const counts = new Map<string, number>();
    if (!canvasLayout) return counts;
    canvasLayout.threadRects.forEach((rect) => {
      const thr = threadByKey.get(rect.nodeKey);
      if (thr) {
        counts.set(thr.botId, (counts.get(thr.botId) ?? 0) + 1);
      }
    });
    return counts;
  }, [canvasLayout, threadByKey]);

  const focusTargetLabel = useMemo(() => {
    if (effectiveFocusRoots.length > 1) {
      return t("botGraph.focusMultiRootsCount", { count: effectiveFocusRoots.length });
    }
    const singleRootId = effectiveFocusRoots[0] ?? null;
    if (singleRootId) {
      const matchedRoot = topology.rootTaskChoices.find((r) => r.rootTaskId === singleRootId);
      if (matchedRoot?.title) return matchedRoot.title;
      const edgeMatched = topology.edges.find((edge) =>
        edge.items.some((item) => item.rootTaskId === singleRootId || item.id === singleRootId),
      );
      if (edgeMatched) {
        const matchedItem = edgeMatched.items.find(
          (item) => item.rootTaskId === singleRootId || item.id === singleRootId,
        );
        if (matchedItem?.title) return matchedItem.title;
      }
      const matchedTask = (topology.tasks ?? []).find(
        (tk) => tk.rootTaskId === singleRootId || tk.taskId === singleRootId,
      );
      if (matchedTask?.title) return matchedTask.title;
    }
    if (focusNodeKey) {
      const matchedBot = botByKey.get(focusNodeKey);
      if (matchedBot?.name) return matchedBot.name;
      const matchedThread = threadByKey.get(focusNodeKey);
      if (matchedThread?.title) return matchedThread.title;
      const matchedTask = taskByKey.get(focusNodeKey);
      if (matchedTask?.title) return matchedTask.title;
      const matchedHandoff = handoffTargetByKey.get(focusNodeKey);
      if (matchedHandoff?.label) return matchedHandoff.label;
      const matchedMember = memberByKey.get(focusNodeKey);
      if (matchedMember?.name) return matchedMember.name;
      const matchedTrigger = triggerByKey.get(focusNodeKey);
      if (matchedTrigger) return formatTriggerDisplayTitle(matchedTrigger, t);
      const matchedWg = topology.workspaceGroups.find(
        (wg) =>
          wg.nodeKey === focusNodeKey ||
          wg.activeAgents.some((ag) => ag.nodeKey === focusNodeKey) ||
          wg.archivedAgents.some((ag) => ag.nodeKey === focusNodeKey),
      );
      if (matchedWg) {
        if (matchedWg.nodeKey === focusNodeKey) return formatWorkspaceLabel(matchedWg);
        const activeAg = matchedWg.activeAgents.find((ag) => ag.nodeKey === focusNodeKey);
        if (activeAg?.title) return activeAg.title;
        const archivedAg = matchedWg.archivedAgents.find((ag) => ag.nodeKey === focusNodeKey);
        if (archivedAg?.title) return archivedAg.title;
      }
    }
    return t("botGraph.focusFallbackTarget");
  }, [
    botByKey,
    effectiveFocusRoots,
    focusNodeKey,
    handoffTargetByKey,
    memberByKey,
    t,
    taskByKey,
    threadByKey,
    topology.edges,
    topology.rootTaskChoices,
    topology.tasks,
    topology.workspaceGroups,
    triggerByKey,
  ]);

  const activeNodeAdjacentKeys = useMemo(() => {
    if (!activeNodeKey) return null;
    const adj = new Set<string>([activeNodeKey]);
    for (const edge of filteredEdges) {
      if (
        isTopologyEdgeAdjacentToNode(
          edge,
          activeNodeKey,
          ownerBotKeyByNodeKey,
          ownerWorkspaceKeyByAgentKey,
        )
      ) {
        adj.add(edge.fromNodeKey);
        adj.add(edge.toNodeKey);
        const fromBot = ownerBotKeyByNodeKey.get(edge.fromNodeKey);
        if (fromBot) adj.add(fromBot);
        const toBot = ownerBotKeyByNodeKey.get(edge.toNodeKey);
        if (toBot) adj.add(toBot);
        const fromWs = ownerWorkspaceKeyByAgentKey.get(edge.fromNodeKey);
        if (fromWs) adj.add(fromWs);
        const toWs = ownerWorkspaceKeyByAgentKey.get(edge.toNodeKey);
        if (toWs) adj.add(toWs);
      }
    }
    return adj;
  }, [activeNodeKey, filteredEdges, ownerBotKeyByNodeKey, ownerWorkspaceKeyByAgentKey]);

  const nodeOpacity = (nodeKey: string): number => {
    if (focus.active) {
      return focus.highlightedNodeKeys.has(nodeKey) ? 1 : 0.25;
    }
    if (activeNodeAdjacentKeys) {
      return activeNodeAdjacentKeys.has(nodeKey) ? 1 : 0.5;
    }
    return 1;
  };

  const renderBotCardThreads = (b: BotGraphTopologyBotNode) => {
    const visibleThreads = b.threadSummaries ?? [];
    const extraThreads = b.extraThreads ?? [];
    const totalThreads = Math.max(
      b.activeThreadCount ?? 0,
      visibleThreads.length + extraThreads.length,
    );
    const overflowCount = Math.max(0, totalThreads - visibleThreads.length);
    const needsReplyCount = b.needsReplyThreadCount ?? 0;
    const isExpanded = expandedBotKeys.has(b.nodeKey) && visibleThreads.length > 0;
    const needsReplyTarget =
      visibleThreads.find((item) => item.needsReply) ??
      extraThreads.find((item) => item.needsReply) ??
      null;
    const targetThreadId = needsReplyTarget?.threadId ?? b.primaryThreadId ?? null;

    return (
      <>
        <View style={styles.botThreadSummaryRow}>
          {visibleThreads.length > 0 ? (
            <Pressable
              testID={`bot-card-threads-toggle-${b.botId}`}
              accessibilityRole="button"
              accessibilityLabel={t("botGraph.expandThreadsA11y")}
              accessibilityState={{ expanded: isExpanded }}
              onPress={() => toggleBotThreads(b.nodeKey)}
              style={[
                styles.threadToggleBtn,
                {
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            >
              <Icon
                name={isExpanded ? "ChevronDown" : "ChevronRight"}
                size={11}
                color={theme.colors.foregroundMuted}
              />
              <Icon name="MessageSquare" size={11} color={theme.colors.foregroundMuted} />
              <Text
                numberOfLines={1}
                style={{ fontSize: 10, fontWeight: "600", color: theme.colors.foreground }}
              >
                {translateCount(
                  t,
                  totalThreads,
                  "botGraph.botThreadsCountOne",
                  "botGraph.botThreadsCount",
                )}
              </Text>
            </Pressable>
          ) : (
            <View style={styles.threadStaticCount}>
              <Icon name="MessageSquare" size={11} color={theme.colors.foregroundMuted} />
              <Text numberOfLines={1} style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                {translateCount(
                  t,
                  totalThreads,
                  "botGraph.botThreadsCountOne",
                  "botGraph.botThreadsCount",
                )}
              </Text>
            </View>
          )}

          {needsReplyCount > 0 ? (
            <Pressable
              testID={`bot-card-needs-reply-${b.botId}`}
              accessibilityRole="button"
              onPress={() => {
                if (targetThreadId) {
                  handleOpenThread(b.botId, targetThreadId);
                } else {
                  onSelect({ kind: "bot", bot: b });
                }
              }}
              style={[
                styles.needsReplyPill,
                {
                  borderColor: theme.colors.statusWarning,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={{ fontSize: 10, fontWeight: "700", color: theme.colors.statusWarning }}
              >
                {translateCount(
                  t,
                  needsReplyCount,
                  "botGraph.botThreadsNeedsReplyOne",
                  "botGraph.botThreadsNeedsReply",
                )}
              </Text>
            </Pressable>
          ) : null}
        </View>

        {isExpanded ? (
          <View
            testID={`bot-card-threads-list-${b.botId}`}
            style={[styles.expandedThreadsWrap, { borderTopColor: theme.colors.border }]}
          >
            {visibleThreads.map((thr) => {
              const waitMs = resolveThreadWaitingDurationMs(thr, topology.generatedAt);
              let statusHint: string | null = null;
              let statusColor = theme.colors.foregroundMuted;
              if (thr.runtimeStatus === "waiting_permission") {
                statusHint = t("botGraph.runtimeStatusWaitingPermission");
                statusColor = theme.colors.statusDanger;
              } else if (thr.needsReply || thr.runtimeStatus === "needs_input") {
                statusHint = t("botGraph.runtimeStatusNeedsInput");
                statusColor = theme.colors.statusWarning;
              } else if (thr.runtimeStatus === "delegation_waiting") {
                statusHint = t("botGraph.runtimeStatusDelegationWaiting");
                statusColor = theme.colors.foregroundMuted;
              } else if (thr.runtimeStatus === "unread") {
                statusHint = t("botGraph.runtimeStatusUnread");
                statusColor = theme.colors.accent;
              }
              const lifecycleColor =
                thr.lifecycleState === "ready_to_archive"
                  ? theme.colors.statusWarning
                  : theme.colors.foregroundMuted;

              return (
                <Pressable
                  key={thr.threadId}
                  testID={`bot-card-thread-row-${thr.threadId}`}
                  accessibilityRole="button"
                  onPress={() => handleOpenThread(b.botId, thr.threadId)}
                  style={[
                    styles.botThreadSubRow,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <View style={styles.botThreadSubTop}>
                    {thr.needsReply || thr.runtimeStatus === "waiting_permission" ? (
                      <View
                        style={[
                          styles.statusDot,
                          {
                            backgroundColor:
                              thr.runtimeStatus === "waiting_permission"
                                ? theme.colors.statusDanger
                                : theme.colors.statusWarning,
                          },
                        ]}
                      />
                    ) : null}
                    <Text
                      numberOfLines={1}
                      style={{
                        fontSize: 11,
                        fontWeight: "600",
                        color: theme.colors.foreground,
                        flex: 1,
                      }}
                    >
                      {thr.title}
                    </Text>
                    {waitMs !== null ? (
                      <View style={styles.inlineAlertBadge}>
                        <Icon name="Clock" size={10} color={statusColor} />
                        <Text style={{ fontSize: 10, fontWeight: "600", color: statusColor }}>
                          {formatTaskDurationCompact(waitMs)}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                  <Text
                    numberOfLines={1}
                    style={{ fontSize: 10, color: theme.colors.foregroundMuted }}
                  >
                    {t(getGraphThreadKindLabelKey(thr.kind))} ·{" "}
                    <Text style={{ fontSize: 10, color: lifecycleColor }}>
                      {t(getGraphThreadLifecycleLabelKey(thr.lifecycleState))}
                    </Text>
                    {statusHint ? (
                      <Text style={{ fontSize: 10, color: statusColor }}> · {statusHint}</Text>
                    ) : null}
                  </Text>
                </Pressable>
              );
            })}

            {overflowCount > 0 ? (
              <Pressable
                testID={`bot-card-threads-overflow-${b.botId}`}
                accessibilityRole="button"
                onPress={() => onSelect({ kind: "bot", bot: b })}
                style={[
                  styles.overflowThreadsBtn,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              >
                <Text style={{ fontSize: 10, fontWeight: "600", color: theme.colors.accent }}>
                  {t("botGraph.botThreadsOverflow", { count: overflowCount })}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </>
    );
  };

  const renderFirstClassBotThreadSummaryRow = (
    b: BotGraphTopologyBotNode,
    totalThreads: number,
    isExpanded: boolean,
  ) => {
    const needsReplyCount = b.needsReplyThreadCount ?? 0;
    const botThreads = (effectiveTopology.threads ?? []).filter((thr) => thr.botId === b.botId);
    const needsReplyTarget = botThreads.find((thr) => thr.needsReply) ?? null;
    const targetThreadId = needsReplyTarget?.threadId ?? b.primaryThreadId ?? null;

    return (
      <View style={styles.botThreadSummaryRow}>
        <Pressable
          testID={`bot-card-threads-toggle-${b.botId}`}
          accessibilityRole="button"
          accessibilityLabel={t("botGraph.expandThreadsA11y")}
          accessibilityState={{ expanded: isExpanded }}
          onPress={() => setFirstClassBotExpanded(b.nodeKey, !isExpanded)}
          style={[
            styles.threadToggleBtn,
            {
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface0,
            },
          ]}
        >
          <Icon
            name={isExpanded ? "ChevronDown" : "ChevronRight"}
            size={11}
            color={theme.colors.foregroundMuted}
          />
          <Icon name="MessageSquare" size={11} color={theme.colors.foregroundMuted} />
          <Text
            numberOfLines={1}
            style={{ fontSize: 10, fontWeight: "600", color: theme.colors.foreground }}
          >
            {translateCount(
              t,
              totalThreads,
              "botGraph.botThreadsCountOne",
              "botGraph.botThreadsCount",
            )}
          </Text>
        </Pressable>

        {needsReplyCount > 0 ? (
          <Pressable
            testID={`bot-card-needs-reply-${b.botId}`}
            accessibilityRole="button"
            onPress={() => {
              if (targetThreadId) {
                handleOpenThread(b.botId, targetThreadId);
              } else {
                onSelect({ kind: "bot", bot: b });
              }
            }}
            style={[
              styles.needsReplyPill,
              {
                borderColor: theme.colors.statusWarning,
                backgroundColor: theme.colors.surface0,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              style={{ fontSize: 10, fontWeight: "700", color: theme.colors.statusWarning }}
            >
              {translateCount(
                t,
                needsReplyCount,
                "botGraph.botThreadsNeedsReplyOne",
                "botGraph.botThreadsNeedsReply",
              )}
            </Text>
          </Pressable>
        ) : null}
      </View>
    );
  };

  const renderThreadCardContent = (thr: BotGraphTopologyThreadNode) => {
    const waitMs = resolveThreadWaitingDurationMs(thr, topology.generatedAt);
    let statusHint: string | null = null;
    let statusColor = theme.colors.foregroundMuted;
    if (thr.runtimeStatus === "waiting_permission") {
      statusHint = t("botGraph.runtimeStatusWaitingPermission");
      statusColor = theme.colors.statusDanger;
    } else if (thr.needsReply || thr.runtimeStatus === "needs_input") {
      statusHint = t("botGraph.runtimeStatusNeedsInput");
      statusColor = theme.colors.statusWarning;
    } else if (thr.runtimeStatus === "delegation_waiting") {
      statusHint = t("botGraph.runtimeStatusDelegationWaiting");
      statusColor = theme.colors.foregroundMuted;
    } else if (thr.runtimeStatus === "unread") {
      statusHint = t("botGraph.runtimeStatusUnread");
      statusColor = theme.colors.accent;
    }
    const lifecycleColor =
      thr.lifecycleState === "ready_to_archive"
        ? theme.colors.statusWarning
        : theme.colors.foregroundMuted;

    return (
      <>
        <View style={styles.botThreadSubTop}>
          <Icon name="MessageSquare" size={11} color={lifecycleColor} />
          <Text
            numberOfLines={1}
            style={{
              fontSize: 11,
              fontWeight: "600",
              color: theme.colors.foreground,
              flex: 1,
            }}
          >
            {thr.title}
          </Text>
          {waitMs !== null ? (
            <View style={styles.inlineAlertBadge}>
              <Icon name="Clock" size={10} color={statusColor} />
              <Text style={{ fontSize: 10, fontWeight: "600", color: statusColor }}>
                {formatTaskDurationCompact(waitMs)}
              </Text>
            </View>
          ) : null}
        </View>
        <Text numberOfLines={1} style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
          {t(getGraphThreadKindLabelKey(thr.kind))} ·{" "}
          <Text style={{ fontSize: 10, color: lifecycleColor }}>
            {t(getGraphThreadLifecycleLabelKey(thr.lifecycleState))}
          </Text>
          {statusHint ? (
            <Text style={{ fontSize: 10, color: statusColor }}> · {statusHint}</Text>
          ) : null}
          {thr.taskCount > 0 ? ` · ${thr.taskCount}` : ""}
        </Text>
      </>
    );
  };

  const renderTaskCardContent = (task: BotGraphTopologyTaskNode) => {
    const statusColor = getBotTaskStatusTone(task.status, theme);
    const executorMeta = getTopoExecutorMeta(task.executorKind);
    const depthLimit = task.delegationDepthLimitReached || task.delegationDepth >= 2;
    return (
      <>
        <View style={styles.taskCardTopRow}>
          <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
          <Text
            numberOfLines={1}
            style={{ fontSize: 11, fontWeight: "600", color: theme.colors.foreground, flex: 1 }}
          >
            {task.title}
          </Text>
          {depthLimit ? (
            <View
              testID={`graph-task-depth-limit-${task.taskId}`}
              style={[
                styles.compactBadge,
                { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 10, fontWeight: "600", color: theme.colors.statusWarning }}>
                {t("botGraph.flowDepthLimitShort")}
              </Text>
            </View>
          ) : null}
        </View>
        <View style={styles.taskCardMetaRow}>
          <Icon name={executorMeta.icon} size={10} color={theme.colors.foregroundMuted} />
          <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
            {t(executorMeta.labelKey)}
          </Text>
          {task.delegationRunCount > 0 ? (
            <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
              {translateCount(
                t,
                task.delegationRunCount,
                "bots.tasksDelegationRunCountBadgeOne",
                "bots.tasksDelegationRunCountBadge",
              )}
            </Text>
          ) : null}
          {task.reopenCount > 0 ? (
            <Text style={{ fontSize: 10, color: theme.colors.statusWarning }}>
              {t("bots.tasksReopenHistoryCount", { count: task.reopenCount })}
            </Text>
          ) : null}
          {task.driftState === "needs_review" ? (
            <Text style={{ fontSize: 10, fontWeight: "700", color: theme.colors.statusDanger }}>
              {t("botGraph.driftBadge")}
            </Text>
          ) : null}
          {task.driftState === "pending_confirm" ? (
            <Text
              testID={`graph-task-pending-confirm-${task.taskId}`}
              style={{ fontSize: 10, color: theme.colors.foregroundMuted }}
            >
              {task.driftReason === "subtree_finished_unconfirmed"
                ? t("botGraph.subtreePendingConfirmBadge")
                : t("botGraph.pendingConfirmBadge")}
            </Text>
          ) : null}
        </View>
      </>
    );
  };

  const renderHandoffTargetContent = (target: BotGraphTopologyHandoffTargetNode) => (
    <>
      <View style={styles.cardTopRow}>
        <Icon
          name={target.targetKind === "member" ? "UserCheck" : "Users"}
          size={13}
          color={theme.colors.statusWarning}
        />
        <Text
          numberOfLines={1}
          style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground, flex: 1 }}
        >
          {target.label}
        </Text>
        <View
          style={[
            styles.compactBadge,
            { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface0 },
          ]}
        >
          <Text style={{ fontSize: 10, fontWeight: "700", color: theme.colors.statusWarning }}>
            {target.activeCount}
          </Text>
        </View>
      </View>
      <Text numberOfLines={1} style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
        {t(
          target.targetKind === "member"
            ? "botGraph.handoffTargetMember"
            : "botGraph.handoffTargetTeam",
        )}
      </Text>
    </>
  );

  const renderFocusRootChip = (rc: BotGraphRootTaskChoice) => {
    const active = focusRootSet.has(rc.rootTaskId);
    const subtree = rc.progress?.subtree;
    const execTotals = computeExecutionTotals(rc.progress?.execution);
    const isPendingRollup =
      (rc.subtreePendingRollupTasks ?? 0) > 0 ||
      (rc.status !== "done" &&
        rc.status !== "cancelled" &&
        Boolean(subtree && subtree.settled && !subtree.stuck && subtree.done > 0));
    const isPendingConfirm = !isPendingRollup && (rc.pendingConfirmTasks ?? 0) > 0;
    const showGenericBlocked = Boolean(
      subtree && subtree.blocked > 0 && subtree.blockedReasons.length === 0,
    );

    return (
      <Pressable
        key={rc.rootTaskId}
        testID={`bot-topology-focus-root-${rc.rootTaskId}`}
        accessibilityRole="button"
        accessibilityState={{ selected: active }}
        onPress={() => onToggleFocusRoot?.(rc.rootTaskId)}
        style={[
          styles.focusRootChip,
          {
            backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
            borderColor: active ? theme.colors.accent : theme.colors.border,
          },
        ]}
      >
        <Text
          numberOfLines={1}
          style={{
            fontSize: 11,
            fontWeight: active ? "700" : "500",
            color: theme.colors.foreground,
            maxWidth: 168,
          }}
        >
          {rc.title}
        </Text>
        {subtree && subtree.total > 0 ? (
          <Text
            testID={`bot-topology-focus-root-progress-${rc.rootTaskId}`}
            style={{ fontSize: 10, color: theme.colors.foregroundMuted }}
          >
            {t("bots.tasksProgressSummary", {
              done: subtree.done,
              total: subtree.effectiveTotal,
              execDone: execTotals.done,
              execTotal: execTotals.total,
            })}
          </Text>
        ) : null}
        {isPendingRollup || isPendingConfirm ? (
          <View
            testID={`bot-topology-focus-root-pending-${rc.rootTaskId}`}
            style={[
              styles.compactBadge,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
              {isPendingRollup
                ? t("botGraph.subtreePendingConfirmBadge")
                : t("botGraph.pendingConfirmBadge")}
            </Text>
          </View>
        ) : null}
        {showGenericBlocked ? (
          <Text
            testID={`bot-topology-focus-root-blocked-${rc.rootTaskId}`}
            style={{ fontSize: 10, color: theme.colors.statusDanger }}
          >
            {t("bots.tasksSubtreeBlockedCount", { count: subtree!.blocked })}
          </Text>
        ) : null}
      </Pressable>
    );
  };

  const renderLegendAndZoomBar = () => (
    <View testID="bot-topology-legend-bar" style={styles.legendAndZoomRow}>
      <View testID="bot-topology-legend" style={styles.legendRow}>
        <View style={styles.legendItem}>
          <View style={[styles.legendLine, { backgroundColor: theme.colors.accent }]} />
          <Text style={[styles.legendText, { color: theme.colors.foregroundMuted }]}>
            {t("botGraph.topologyLegendDelegation")}
          </Text>
        </View>
        <View style={styles.legendItem}>
          <View style={[styles.legendLine, { backgroundColor: theme.colors.statusSuccess }]} />
          <Text style={[styles.legendText, { color: theme.colors.foregroundMuted }]}>
            {t("botGraph.topologyLegendAgent")}
          </Text>
        </View>
        <View style={styles.legendItem}>
          <View style={[styles.legendLine, { backgroundColor: theme.colors.statusWarning }]} />
          <Text style={[styles.legendText, { color: theme.colors.foregroundMuted }]}>
            {t("botGraph.topologyLegendHandoff")}
          </Text>
        </View>
        <View style={styles.legendItem}>
          <View style={[styles.legendLine, { backgroundColor: theme.colors.statusDanger }]} />
          <Text style={[styles.legendText, { color: theme.colors.foregroundMuted }]}>
            {t("botGraph.topologyLegendAlert")}
          </Text>
        </View>
        {showHistory30d ? (
          <View style={styles.legendItem}>
            <View style={styles.legendDashedRow}>
              <View
                style={[styles.legendDashSeg, { backgroundColor: theme.colors.foregroundMuted }]}
              />
              <View
                style={[styles.legendDashSeg, { backgroundColor: theme.colors.foregroundMuted }]}
              />
            </View>
            <Text style={[styles.legendText, { color: theme.colors.foregroundMuted }]}>
              {t("botGraph.history30dBadge")}
            </Text>
          </View>
        ) : null}
      </View>

      {isWideCanvas && canvasLayout ? (
        <View testID="bot-topology-zoom-controls" style={styles.zoomControlsRow}>
          <Pressable
            testID="bot-topology-zoom-out"
            accessibilityRole="button"
            accessibilityLabel={t("botGraph.zoomOutA11y")}
            onPress={() => {
              setZoomMode("custom");
              setCustomScale(Math.max(0.5, Number((effectiveScale - 0.15).toFixed(2))));
            }}
            style={[
              styles.zoomBtn,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <Icon name="Minus" size={12} color={theme.colors.foregroundMuted} />
          </Pressable>
          <Pressable
            testID="bot-topology-zoom-fit"
            accessibilityRole="button"
            accessibilityLabel={t("botGraph.zoomFitA11y")}
            onPress={() => {
              setZoomMode("fit");
              setCustomScale(1);
            }}
            style={[
              styles.zoomFitBtn,
              {
                backgroundColor: zoomMode === "fit" ? theme.colors.surface2 : theme.colors.surface1,
                borderColor: zoomMode === "fit" ? theme.colors.accent : theme.colors.border,
              },
            ]}
          >
            <Text
              style={{
                fontSize: 11,
                fontWeight: "600",
                color: theme.colors.foreground,
                fontVariant: ["tabular-nums"],
              }}
            >
              {`${t("botGraph.zoomFitAction")} ${Math.round(effectiveScale * 100)}%`}
            </Text>
          </Pressable>
          <Pressable
            testID="bot-topology-zoom-in"
            accessibilityRole="button"
            accessibilityLabel={t("botGraph.zoomInA11y")}
            onPress={() => {
              setZoomMode("custom");
              setCustomScale(Math.min(1.5, Number((effectiveScale + 0.15).toFixed(2))));
            }}
            style={[
              styles.zoomBtn,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <Icon name="Plus" size={12} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
      ) : null}
    </View>
  );

  const renderToolbarAndBanners = () => (
    <View style={styles.toolbarStack}>
      <View style={styles.filterBarFadeWrap}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View testID="bot-topology-edge-filter-bar" style={styles.chipBarRowWithFade}>
            {EDGE_FILTER_OPTIONS.map((opt) => {
              const active = edgeFilter === opt.value;
              return (
                <Pressable
                  key={opt.value}
                  testID={`bot-topology-edge-filter-${opt.value}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => setEdgeFilter(opt.value)}
                  style={[
                    styles.filterChip,
                    {
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 11,
                      fontWeight: active ? "600" : "400",
                      color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                    }}
                  >
                    {t(opt.labelKey)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </ScrollView>
        {!isWideCanvas ? (
          <View
            testID="bot-topology-filter-fade-hint"
            pointerEvents="none"
            style={styles.filterRightFadeStack}
          >
            <View
              style={[
                styles.filterRightFadeStep,
                { backgroundColor: withColorAlpha(theme.colors.surface0, 0.25) },
              ]}
            />
            <View
              style={[
                styles.filterRightFadeStep,
                { backgroundColor: withColorAlpha(theme.colors.surface0, 0.65) },
              ]}
            />
            <View
              style={[
                styles.filterRightFadeStep,
                { backgroundColor: withColorAlpha(theme.colors.surface0, 0.92) },
              ]}
            />
            <View
              style={[styles.filterRightFadeStep, { backgroundColor: theme.colors.surface0 }]}
            />
          </View>
        ) : null}
      </View>

      {topology.rootTaskChoices.length > 0 ? (
        <View style={styles.filterBarFadeWrap}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <View testID="bot-topology-focus-roots-bar" style={styles.chipBarRowWithFade}>
              {topology.rootTaskChoices.map(renderFocusRootChip)}
            </View>
          </ScrollView>
          {!isWideCanvas ? (
            <View
              testID="bot-topology-roots-fade-hint"
              pointerEvents="none"
              style={styles.filterRightFadeStack}
            >
              <View
                style={[
                  styles.filterRightFadeStep,
                  { backgroundColor: withColorAlpha(theme.colors.surface0, 0.25) },
                ]}
              />
              <View
                style={[
                  styles.filterRightFadeStep,
                  { backgroundColor: withColorAlpha(theme.colors.surface0, 0.65) },
                ]}
              />
              <View
                style={[
                  styles.filterRightFadeStep,
                  { backgroundColor: withColorAlpha(theme.colors.surface0, 0.92) },
                ]}
              />
              <View
                style={[styles.filterRightFadeStep, { backgroundColor: theme.colors.surface0 }]}
              />
            </View>
          ) : null}
        </View>
      ) : null}

      {renderLegendAndZoomBar()}

      {isScaleAutoFolded ? (
        <View
          testID="bot-topology-autofolded-banner"
          style={[
            styles.hintBanner,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          <Icon name="Layers" size={12} color={theme.colors.foregroundMuted} />
          <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted, flex: 1 }}>
            {t("botGraph.topologyAutoFoldedBanner")}
          </Text>
        </View>
      ) : null}

      {showHiddenHistoryHint ? (
        <Pressable
          testID="bot-topology-hidden-history-hint"
          accessibilityRole="button"
          onPress={handleEnableHistory30d}
          style={[
            styles.hintBanner,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.accent },
          ]}
        >
          <Icon name="Clock" size={12} color={theme.colors.accent} />
          <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.accent, flex: 1 }}>
            {t("botGraph.hiddenHistoryHint", { count: hiddenHistoryCount })}
          </Text>
        </Pressable>
      ) : null}

      {renderFocusBanner()}
    </View>
  );

  if (
    topology.members.length === 0 &&
    topology.triggers.length === 0 &&
    topology.bots.length === 0 &&
    topology.workspaceGroups.length === 0 &&
    rawThreads.length === 0 &&
    rawTasks.length === 0 &&
    rawHandoffTargets.length === 0
  ) {
    return (
      <View style={styles.emptyWrap}>
        {showHiddenHistoryHint ? (
          <Pressable
            testID="bot-topology-hidden-history-hint"
            accessibilityRole="button"
            onPress={handleEnableHistory30d}
            style={[
              styles.hintBanner,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.accent },
            ]}
          >
            <Icon name="Clock" size={12} color={theme.colors.accent} />
            <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.accent, flex: 1 }}>
              {t("botGraph.hiddenHistoryHint", { count: hiddenHistoryCount })}
            </Text>
          </Pressable>
        ) : null}
        <View
          testID="bot-topology-empty"
          style={[
            styles.emptyCard,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          <Icon name="GitMerge" size={20} color={theme.colors.foregroundMuted} />
          <Text style={{ fontSize: 13, fontWeight: "600", color: theme.colors.foreground }}>
            {t("botGraph.topologyEmptyTitle")}
          </Text>
          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted, textAlign: "center" }}>
            {t("botGraph.topologyEmptyHint")}
          </Text>
        </View>
      </View>
    );
  }

  const renderFocusBanner = () => {
    if (!focus.active) return null;
    return (
      <View
        style={[
          styles.focusBanner,
          { backgroundColor: theme.colors.surface1, borderColor: theme.colors.accent },
        ]}
      >
        <Icon name="Filter" size={12} color={theme.colors.accent} />
        <Text style={{ fontSize: 11, color: theme.colors.foreground, flex: 1 }}>
          {t("botGraph.focusActiveBanner", {
            target: focusTargetLabel,
          })}
        </Text>
        <Pressable
          testID="bot-topology-clear-focus-btn"
          accessibilityRole="button"
          onPress={onClearFocus}
          style={[styles.clearFocusBtn, { borderColor: theme.colors.border }]}
        >
          <Text style={{ fontSize: 11, color: theme.colors.accent }}>
            {t("botGraph.clearFocusAction")}
          </Text>
        </Pressable>
      </View>
    );
  };

  if (!isWideCanvas || !canvasLayout) {
    const interactiveEdges = narrowInteractiveEdges;
    const expandedNarrowTasks = (effectiveTopology.tasks ?? []).filter((tk) => tk.isExpanded);
    const handoffTargets = effectiveTopology.handoffTargets ?? [];

    const renderArchivedChip = (wg: BotGraphTopologyWorkspaceGroup) => {
      if (wg.archivedCount <= 0) return null;
      return (
        <Pressable
          testID={`graph-archived-${wg.nodeKey}`}
          accessibilityRole="button"
          onPress={() => onSelect({ kind: "archived_agents", workspace: wg })}
          style={[
            styles.archivedPill,
            { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
          ]}
        >
          <Icon name="Archive" size={11} color={theme.colors.foregroundMuted} />
          <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
            {t("botGraph.archivedCountBadge", { count: wg.archivedCount })}
          </Text>
        </Pressable>
      );
    };

    const resolveEdgeEndpointLabel = (nodeKey: string): string => {
      const trig = triggerByKey.get(nodeKey);
      if (trig) return formatTriggerDisplayTitle(trig, t);
      return (
        botByKey.get(nodeKey)?.shortName ??
        botByKey.get(nodeKey)?.name ??
        threadByKey.get(nodeKey)?.title ??
        taskByKey.get(nodeKey)?.title ??
        handoffTargetByKey.get(nodeKey)?.label ??
        memberByKey.get(nodeKey)?.name ??
        nodeKey
      );
    };

    return (
      <ScrollView style={styles.narrowScroll} contentContainerStyle={styles.narrowContent}>
        {renderToolbarAndBanners()}

        <Pressable
          accessibilityRole="button"
          onPress={() => setTier0Open((v) => !v)}
          style={[styles.tierSectionHeader, { borderColor: theme.colors.border }]}
        >
          <Icon
            name={tier0Open ? "ChevronDown" : "ChevronRight"}
            size={13}
            color={theme.colors.foregroundMuted}
          />
          <Text style={[styles.tierTitle, { color: theme.colors.foreground }]}>
            {t("botGraph.tier0Header")} ({topology.members.length + topology.triggers.length})
          </Text>
        </Pressable>
        {tier0Open ? (
          <View style={styles.cardList}>
            {topology.members.map((m) => (
              <Pressable
                key={m.nodeKey}
                testID={`graph-node-${m.nodeKey}`}
                accessibilityRole="button"
                onPress={() => onSelect({ kind: "member", member: m })}
                style={[
                  styles.compactCard,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor:
                      selectedKey === m.nodeKey ? theme.colors.accent : theme.colors.border,
                    opacity: nodeOpacity(m.nodeKey),
                  },
                ]}
              >
                <Icon name="Users" size={13} color={theme.colors.accent} />
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground }}>
                    {m.name}
                  </Text>
                  <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                    {buildMemberLifecycleSegments(m, t)
                      .map((s) => s.label)
                      .join(" · ")}
                  </Text>
                </View>
              </Pressable>
            ))}
            {topology.triggers.map((tr) => (
              <Pressable
                key={tr.nodeKey}
                testID={`graph-node-${tr.nodeKey}`}
                accessibilityRole="button"
                onPress={() => onSelect({ kind: "trigger", trigger: tr })}
                style={[
                  styles.compactCard,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: resolveNodeBorderColor(tr.nodeKey, selectedKey, theme),
                    opacity: nodeOpacity(tr.nodeKey),
                  },
                ]}
              >
                {renderNodeTopAccent(tr.nodeKey, theme.colors.statusWarning)}
                <Icon name="Zap" size={13} color={theme.colors.statusWarning} />
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground }}>
                    {formatTriggerDisplayTitle(tr, t)}
                  </Text>
                  <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                    {[
                      tr.botName,
                      formatCronHumanReadable(tr.schedule, isZhLocale ? "zh" : "en"),
                      translateCount(
                        t,
                        tr.runs ?? tr.recentRunCount,
                        "botGraph.recentRunsCompactOne",
                        "botGraph.recentRunsCompact",
                      ),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </Text>
                </View>
              </Pressable>
            ))}
          </View>
        ) : null}

        <Pressable
          accessibilityRole="button"
          onPress={() => setTier1Open((v) => !v)}
          style={[styles.tierSectionHeader, { borderColor: theme.colors.border }]}
        >
          <Icon
            name={tier1Open ? "ChevronDown" : "ChevronRight"}
            size={13}
            color={theme.colors.foregroundMuted}
          />
          <Text style={[styles.tierTitle, { color: theme.colors.foreground }]}>
            {t("botGraph.tier1Header")} ({topology.bots.length})
          </Text>
        </Pressable>
        {tier1Open ? (
          <View style={styles.cardList}>
            {topology.bots.map((b) => {
              const botAccent = resolveBotTopAccentColor(b, theme);
              const botDotColor = resolveBotStatusDotColor(b, theme);
              return (
                <View
                  key={b.nodeKey}
                  style={[
                    styles.compactBotCard,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: resolveNodeBorderColor(b.nodeKey, selectedKey, theme),
                      opacity: nodeOpacity(b.nodeKey),
                    },
                  ]}
                >
                  {renderNodeTopAccent(b.nodeKey, botAccent)}
                  <Pressable
                    testID={`graph-node-${b.nodeKey}`}
                    accessibilityRole="button"
                    onPress={() => onSelect({ kind: "bot", bot: b })}
                    style={styles.cardTopRow}
                  >
                    <BotAvatar
                      avatar={b.avatar}
                      avatarDataUri={b.avatarDataUri}
                      size={28}
                      status={b.status}
                      scope={b.scope}
                      showBadges={false}
                      theme={theme}
                    />
                    <View style={{ flex: 1, gap: 2 }}>
                      <View style={styles.botTitleRow}>
                        <Text
                          numberOfLines={1}
                          style={{
                            fontSize: 12,
                            fontWeight: "600",
                            color: theme.colors.foreground,
                            flexShrink: 1,
                          }}
                        >
                          {b.name}
                        </Text>
                        {b.hidden ? (
                          <View
                            testID={`graph-bot-hidden-badge-${b.botId}`}
                            style={[
                              styles.hiddenBadge,
                              {
                                backgroundColor: theme.colors.surface0,
                                borderColor: theme.colors.border,
                              },
                            ]}
                          >
                            <Text
                              style={{
                                fontSize: 10,
                                fontWeight: "600",
                                color: theme.colors.foregroundMuted,
                              }}
                            >
                              {t("bots.hiddenBadge")}
                            </Text>
                          </View>
                        ) : null}
                      </View>
                      <View style={styles.inlineStatusMetaRow}>
                        <View style={[styles.statusDot, { backgroundColor: botDotColor }]} />
                        <Text
                          numberOfLines={1}
                          style={{
                            fontSize: 10,
                            color: theme.colors.foregroundMuted,
                            flexShrink: 1,
                          }}
                        >
                          {b.scope === "team"
                            ? t("botGraph.scopeTeam")
                            : t("botGraph.scopePersonal")}{" "}
                          ·{" "}
                          {(b.blockedByCalleeCount ?? 0) > 0 &&
                          b.status !== "waiting_permission" &&
                          b.status !== "needs_input" &&
                          b.status !== "error" &&
                          b.status !== "running" &&
                          b.status !== "paused"
                            ? t("botGraph.blockedByCalleeCount", {
                                count: b.blockedByCalleeCount ?? 0,
                              })
                            : t(getBotRuntimeStatusLabelKey(b.status))}
                        </Text>
                      </View>
                    </View>
                    {b.waitingPermissionCount > 0 ? (
                      <View style={styles.inlineAlertBadge}>
                        <Icon name="AlertTriangle" size={10} color={theme.colors.statusDanger} />
                        <Text
                          style={{
                            fontSize: 10,
                            fontWeight: "700",
                            color: theme.colors.statusDanger,
                          }}
                        >
                          {b.waitingPermissionCount}
                        </Text>
                      </View>
                    ) : null}
                    {b.waitingPermissionCount === 0 && b.driftAlertTaskCount > 0 ? (
                      <Text
                        style={{
                          fontSize: 10,
                          fontWeight: "700",
                          color: theme.colors.statusDanger,
                        }}
                      >
                        {translateCount(
                          t,
                          b.driftAlertTaskCount,
                          "botGraph.driftAlertCountOne",
                          "botGraph.driftAlertCount",
                        )}
                      </Text>
                    ) : null}
                  </Pressable>
                  {(() => {
                    const botThreads = (effectiveTopology.threads ?? []).filter(
                      (thr) => thr.botId === b.botId,
                    );
                    if (botThreads.length === 0) {
                      return renderBotCardThreads(b);
                    }
                    const expandedThreadsForBot = botThreads.filter((thr) => thr.isExpanded);
                    const foldedCount = botThreads.length - expandedThreadsForBot.length;
                    const totalThreads = Math.max(b.activeThreadCount ?? 0, botThreads.length);
                    return (
                      <>
                        {renderFirstClassBotThreadSummaryRow(
                          b,
                          totalThreads,
                          expandedThreadsForBot.length > 0,
                        )}
                        {expandedThreadsForBot.length > 0 ? (
                          <View
                            testID={`bot-card-threads-list-${b.botId}`}
                            style={[
                              styles.expandedThreadsWrap,
                              { borderTopColor: theme.colors.border },
                            ]}
                          >
                            {expandedThreadsForBot.map((thr) => (
                              <Pressable
                                key={thr.nodeKey}
                                testID={`graph-node-${thr.nodeKey}`}
                                accessibilityRole="button"
                                onPress={() => onSelect({ kind: "thread", thread: thr })}
                                style={[
                                  styles.botThreadSubRow,
                                  {
                                    backgroundColor: theme.colors.surface0,
                                    borderColor: resolveNodeBorderColor(
                                      thr.nodeKey,
                                      selectedKey,
                                      theme,
                                    ),
                                    opacity: nodeOpacity(thr.nodeKey),
                                  },
                                ]}
                              >
                                {renderNodeTopAccent(
                                  thr.nodeKey,
                                  resolveThreadTopAccentColor(thr, theme),
                                )}
                                {renderThreadCardContent(thr)}
                              </Pressable>
                            ))}
                            {foldedCount > 0 ? (
                              <Pressable
                                testID={`bot-card-threads-overflow-${b.botId}`}
                                accessibilityRole="button"
                                onPress={() => onSelect({ kind: "bot", bot: b })}
                                style={[
                                  styles.overflowThreadsBtn,
                                  {
                                    borderColor: theme.colors.border,
                                    backgroundColor: theme.colors.surface0,
                                  },
                                ]}
                              >
                                <Text
                                  style={{
                                    fontSize: 10,
                                    fontWeight: "600",
                                    color: theme.colors.accent,
                                  }}
                                >
                                  {t("botGraph.botThreadsOverflow", { count: foldedCount })}
                                </Text>
                              </Pressable>
                            ) : null}
                          </View>
                        ) : null}
                      </>
                    );
                  })()}
                </View>
              );
            })}

            {interactiveEdges.length > 0 ? (
              <View style={styles.connectorPillsWrap}>
                {interactiveEdges.map((edge) => {
                  const fromName = resolveEdgeEndpointLabel(edge.fromNodeKey);
                  const toName = resolveEdgeEndpointLabel(edge.toNodeKey);
                  const color = resolveEdgeStrokeColor(edge, theme);
                  return (
                    <Pressable
                      key={edge.edgeKey}
                      testID={`graph-edge-${edge.edgeKey}`}
                      accessibilityRole="button"
                      onPress={() =>
                        onSelect({
                          kind: "edge",
                          edge,
                          ...(edge.sourceEdges.length > 1 ? { sourceEdges: edge.sourceEdges } : {}),
                        })
                      }
                      style={[
                        styles.connectorPill,
                        {
                          borderColor: color,
                          backgroundColor: theme.colors.surface0,
                          borderStyle: isHistoryEdge(edge) ? "dashed" : "solid",
                        },
                      ]}
                    >
                      <Icon name="ArrowRightLeft" size={11} color={color} />
                      <Text style={{ fontSize: 11, color }}>
                        {`${t(getTopologyEdgeKindLabelKey(edge.kind))} · ${fromName} → ${toName} (${edge.count})`}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}
          </View>
        ) : null}

        {expandedNarrowTasks.length > 0 ? (
          <>
            <Pressable
              accessibilityRole="button"
              onPress={() => setTierTasksOpen((v) => !v)}
              style={[styles.tierSectionHeader, { borderColor: theme.colors.border }]}
            >
              <Icon
                name={tierTasksOpen ? "ChevronDown" : "ChevronRight"}
                size={13}
                color={theme.colors.foregroundMuted}
              />
              <Text style={[styles.tierTitle, { color: theme.colors.foreground }]}>
                {t("botGraph.tierTasksHeader")} ({expandedNarrowTasks.length})
              </Text>
            </Pressable>
            {tierTasksOpen ? (
              <View style={styles.cardList}>
                {expandedNarrowTasks.map((task) => (
                  <Pressable
                    key={task.nodeKey}
                    testID={`graph-node-${task.nodeKey}`}
                    accessibilityRole="button"
                    onPress={() => onSelect({ kind: "topology_task", task })}
                    style={[
                      styles.compactTaskCard,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderColor: resolveNodeBorderColor(task.nodeKey, selectedKey, theme),
                        opacity: nodeOpacity(task.nodeKey),
                      },
                    ]}
                  >
                    {renderNodeTopAccent(task.nodeKey, resolveTaskTopAccentColor(task, theme))}
                    {renderTaskCardContent(task)}
                  </Pressable>
                ))}
              </View>
            ) : null}
          </>
        ) : null}

        <Pressable
          accessibilityRole="button"
          onPress={() => setTier2Open((v) => !v)}
          style={[styles.tierSectionHeader, { borderColor: theme.colors.border }]}
        >
          <Icon
            name={tier2Open ? "ChevronDown" : "ChevronRight"}
            size={13}
            color={theme.colors.foregroundMuted}
          />
          <Text style={[styles.tierTitle, { color: theme.colors.foreground }]}>
            {hasFirstClassModel ? t("botGraph.tierOutboundHeader") : t("botGraph.tier2Header")} (
            {topology.workspaceGroups.length + handoffTargets.length})
          </Text>
        </Pressable>
        {tier2Open ? (
          <View style={styles.cardList}>
            {topology.workspaceGroups.map((wg) => (
              <View
                key={wg.nodeKey}
                style={[
                  styles.wsGroupBoxCompact,
                  { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                ]}
              >
                <Pressable
                  testID={`graph-node-${wg.nodeKey}`}
                  accessibilityRole="button"
                  onPress={() => onSelect({ kind: "workspace", workspace: wg })}
                  style={styles.wsHeaderBtn}
                >
                  <Icon name="Server" size={12} color={theme.colors.accent} />
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: "600",
                      color: theme.colors.foreground,
                      flex: 1,
                    }}
                  >
                    {formatWorkspaceLabel(wg)}
                  </Text>
                </Pressable>
                {wg.activeAgents.map((ag) => {
                  const agColor = resolveAgentStatusColor(ag, theme);
                  const agAccent = agColor === theme.colors.foregroundMuted ? null : agColor;
                  return (
                    <Pressable
                      key={ag.nodeKey}
                      testID={`graph-node-${ag.nodeKey}`}
                      accessibilityRole="button"
                      onPress={() => onSelect({ kind: "agent", agent: ag })}
                      style={[
                        styles.agentChipCompact,
                        {
                          backgroundColor: theme.colors.surface0,
                          borderColor: resolveNodeBorderColor(ag.nodeKey, selectedKey, theme),
                        },
                      ]}
                    >
                      {renderNodeTopAccent(ag.nodeKey, agAccent)}
                      <View style={[styles.statusDot, { backgroundColor: agColor }]} />
                      <Icon name="Terminal" size={11} color={agColor} />
                      <Text style={{ fontSize: 11, color: theme.colors.foreground, flex: 1 }}>
                        {ag.title}
                      </Text>
                    </Pressable>
                  );
                })}
                {renderArchivedChip(wg)}
              </View>
            ))}
            {handoffTargets.map((target) => (
              <Pressable
                key={target.nodeKey}
                testID={`graph-node-${target.nodeKey}`}
                accessibilityRole="button"
                onPress={() => onSelect({ kind: "handoff_target", target })}
                style={[
                  styles.compactTaskCard,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: resolveNodeBorderColor(target.nodeKey, selectedKey, theme),
                    opacity: nodeOpacity(target.nodeKey),
                  },
                ]}
              >
                {renderNodeTopAccent(target.nodeKey, theme.colors.statusWarning)}
                {renderHandoffTargetContent(target)}
              </Pressable>
            ))}
          </View>
        ) : null}
      </ScrollView>
    );
  }

  const svgPaths: GraphSvgPathSpec[] = canvasLayout.edgePaths.map((ep) => ({
    edgeKey: ep.edge.edgeKey,
    d: ep.d,
    stroke: resolveEdgeStrokeColor(ep.edge, theme),
    strokeWidth: resolveEdgeStrokeWidth(ep.edge),
    dashed: ep.isDashed,
    opacity: resolveEdgeOpacity(ep.edge, ep.isDashed, "svg", ep.sourceEdges),
    arrowPoints: ep.arrowPoints,
    onPress: () =>
      onSelect({
        kind: "edge",
        edge: ep.edge,
        ...(ep.sourceEdges && ep.sourceEdges.length > 1 ? { sourceEdges: ep.sourceEdges } : {}),
      }),
    onHoverIn: () => setHoveredEdgeKey(ep.edge.edgeKey),
    onHoverOut: () => setHoveredEdgeKey((curr) => (curr === ep.edge.edgeKey ? null : curr)),
  }));

  const scaledWidth = Math.round(canvasLayout.width * effectiveScale);
  const scaledHeight = Math.round(effectiveCanvasHeight * effectiveScale);

  const tierLabels =
    canvasLayout.tierHeaders.length === 4
      ? [
          t("botGraph.tier0Header"),
          t("botGraph.tier1Header"),
          t("botGraph.tierTasksHeader"),
          t("botGraph.tierOutboundHeader"),
        ]
      : [
          t("botGraph.tier0Header"),
          t("botGraph.tier1Header"),
          hasFirstClassModel ? t("botGraph.tierOutboundHeader") : t("botGraph.tier2Header"),
        ];

  return (
    <View style={styles.wideWrap}>
      {renderToolbarAndBanners()}
      <ScrollView horizontal style={styles.wideScroll}>
        <ScrollView style={styles.wideVerticalScroll}>
          <View
            testID="bot-topology-canvas-viewport"
            style={[
              styles.canvasViewport,
              {
                width: scaledWidth,
                height: scaledHeight,
              },
            ]}
          >
            <View
              testID="bot-topology-canvas"
              style={{
                width: canvasLayout.width,
                height: effectiveCanvasHeight,
                position: "relative",
                ...(effectiveScale !== 1
                  ? {
                      transform: [
                        { translateX: -((canvasLayout.width * (1 - effectiveScale)) / 2) },
                        { translateY: -((effectiveCanvasHeight * (1 - effectiveScale)) / 2) },
                        { scale: effectiveScale },
                      ],
                    }
                  : {}),
              }}
            >
              {canvasLayout.tierHeaders.map((th, idx) => (
                <View
                  key={`th:${th.tier}`}
                  style={{
                    position: "absolute",
                    left: th.x,
                    top: 8,
                    width: th.width,
                  }}
                >
                  <Text
                    style={{ fontSize: 11, fontWeight: "700", color: theme.colors.foregroundMuted }}
                  >
                    {tierLabels[idx] ?? ""}
                  </Text>
                </View>
              ))}

              <GraphEdgeSvgOverlay
                width={canvasLayout.width}
                height={effectiveCanvasHeight}
                paths={svgPaths}
              />

              {canvasLayout.memberRects.map((rect) => {
                const m = memberByKey.get(rect.nodeKey);
                if (!m) return null;
                return (
                  <Pressable
                    key={rect.nodeKey}
                    testID={`graph-node-${rect.nodeKey}`}
                    accessibilityRole="button"
                    {...bindNodeHoverProps(rect.nodeKey)}
                    onPress={() => onSelect({ kind: "member", member: m })}
                    style={[
                      styles.absCard,
                      {
                        left: rect.x,
                        top: rect.y,
                        width: rect.width,
                        height: rect.height,
                        backgroundColor: theme.colors.surface1,
                        borderColor: resolveNodeBorderColor(rect.nodeKey, selectedKey, theme),
                        opacity: nodeOpacity(rect.nodeKey),
                      },
                    ]}
                  >
                    <View style={styles.cardTopRow}>
                      <Icon name="Users" size={13} color={theme.colors.accent} />
                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: 12,
                          fontWeight: "600",
                          color: theme.colors.foreground,
                          flex: 1,
                        }}
                      >
                        {m.name}
                      </Text>
                    </View>
                    <Text
                      numberOfLines={2}
                      style={{ fontSize: 11, color: theme.colors.foregroundMuted }}
                    >
                      {buildMemberLifecycleSegments(m, t)
                        .map((s) => s.label)
                        .join(" · ")}
                    </Text>
                  </Pressable>
                );
              })}

              {canvasLayout.triggerRects.map((rect) => {
                const tr = triggerByKey.get(rect.nodeKey);
                if (!tr) return null;
                return (
                  <Pressable
                    key={rect.nodeKey}
                    testID={`graph-node-${rect.nodeKey}`}
                    accessibilityRole="button"
                    {...bindNodeHoverProps(rect.nodeKey)}
                    onPress={() => onSelect({ kind: "trigger", trigger: tr })}
                    style={[
                      styles.absCard,
                      {
                        left: rect.x,
                        top: rect.y,
                        width: rect.width,
                        height: rect.height,
                        backgroundColor: theme.colors.surface1,
                        borderColor: resolveNodeBorderColor(rect.nodeKey, selectedKey, theme),
                        opacity: nodeOpacity(rect.nodeKey),
                      },
                    ]}
                  >
                    {renderNodeTopAccent(rect.nodeKey, theme.colors.statusWarning)}
                    <View style={styles.cardTopRow}>
                      <Icon name="Zap" size={12} color={theme.colors.statusWarning} />
                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: 11,
                          fontWeight: "600",
                          color: theme.colors.foreground,
                          flex: 1,
                        }}
                      >
                        {formatTriggerDisplayTitle(tr, t)}
                      </Text>
                    </View>
                    <Text
                      numberOfLines={2}
                      style={{ fontSize: 10, color: theme.colors.foregroundMuted, lineHeight: 14 }}
                    >
                      {[
                        [tr.botName, formatCronHumanReadable(tr.schedule, isZhLocale ? "zh" : "en")]
                          .filter(Boolean)
                          .join(" · "),
                        translateCount(
                          t,
                          tr.runs ?? tr.recentRunCount,
                          "botGraph.recentRunsCompactOne",
                          "botGraph.recentRunsCompact",
                        ),
                      ]
                        .filter(Boolean)
                        .join("\n")}
                    </Text>
                  </Pressable>
                );
              })}

              {canvasLayout.botRects.map((rect) => {
                const b = botByKey.get(rect.nodeKey);
                if (!b) return null;
                const botAccent = resolveBotTopAccentColor(b, theme);
                const botDotColor = resolveBotStatusDotColor(b, theme);
                return (
                  <View
                    key={rect.nodeKey}
                    style={[
                      styles.absBotCard,
                      {
                        left: rect.x,
                        top: rect.y,
                        width: rect.width,
                        height: rect.height,
                        backgroundColor: theme.colors.surface1,
                        borderColor: resolveNodeBorderColor(rect.nodeKey, selectedKey, theme),
                        opacity: nodeOpacity(rect.nodeKey),
                      },
                    ]}
                  >
                    {renderNodeTopAccent(rect.nodeKey, botAccent)}
                    <Pressable
                      testID={`graph-node-${rect.nodeKey}`}
                      accessibilityRole="button"
                      {...bindNodeHoverProps(rect.nodeKey)}
                      onPress={() => onSelect({ kind: "bot", bot: b })}
                      style={styles.cardTopRow}
                    >
                      <BotAvatar
                        avatar={b.avatar}
                        avatarDataUri={b.avatarDataUri}
                        size={26}
                        status={b.status}
                        scope={b.scope}
                        showBadges={false}
                        theme={theme}
                      />
                      <View style={{ flex: 1 }}>
                        <View style={styles.botTitleRow}>
                          <Text
                            numberOfLines={1}
                            style={{
                              fontSize: 12,
                              fontWeight: "700",
                              color: theme.colors.foreground,
                              flexShrink: 1,
                            }}
                          >
                            {b.name}
                          </Text>
                          {b.hidden ? (
                            <View
                              testID={`graph-bot-hidden-badge-${b.botId}`}
                              style={[
                                styles.hiddenBadge,
                                {
                                  backgroundColor: theme.colors.surface0,
                                  borderColor: theme.colors.border,
                                },
                              ]}
                            >
                              <Text
                                style={{
                                  fontSize: 10,
                                  fontWeight: "600",
                                  color: theme.colors.foregroundMuted,
                                }}
                              >
                                {t("bots.hiddenBadge")}
                              </Text>
                            </View>
                          ) : null}
                        </View>
                        <View style={styles.inlineStatusMetaRow}>
                          <View style={[styles.statusDot, { backgroundColor: botDotColor }]} />
                          <Text
                            numberOfLines={1}
                            style={{
                              fontSize: 10,
                              color: theme.colors.foregroundMuted,
                              flexShrink: 1,
                            }}
                          >
                            {b.scope === "team"
                              ? t("botGraph.scopeTeam")
                              : t("botGraph.scopePersonal")}{" "}
                            ·{" "}
                            {(b.blockedByCalleeCount ?? 0) > 0 &&
                            b.status !== "waiting_permission" &&
                            b.status !== "needs_input" &&
                            b.status !== "error" &&
                            b.status !== "running" &&
                            b.status !== "paused"
                              ? t("botGraph.blockedByCalleeCount", {
                                  count: b.blockedByCalleeCount ?? 0,
                                })
                              : t(getBotRuntimeStatusLabelKey(b.status))}
                          </Text>
                        </View>
                      </View>
                      {b.waitingPermissionCount > 0 ? (
                        <View style={styles.inlineAlertBadge}>
                          <Icon name="AlertTriangle" size={10} color={theme.colors.statusDanger} />
                          <Text
                            style={{
                              fontSize: 10,
                              fontWeight: "700",
                              color: theme.colors.statusDanger,
                            }}
                          >
                            {b.waitingPermissionCount}
                          </Text>
                        </View>
                      ) : null}
                      {b.waitingPermissionCount === 0 && b.driftAlertTaskCount > 0 ? (
                        <Text
                          style={{
                            fontSize: 10,
                            fontWeight: "700",
                            color: theme.colors.statusDanger,
                          }}
                        >
                          {translateCount(
                            t,
                            b.driftAlertTaskCount,
                            "botGraph.driftAlertCountOne",
                            "botGraph.driftAlertCount",
                          )}
                        </Text>
                      ) : null}
                    </Pressable>
                    {(() => {
                      const botFirstClassThreads = (effectiveTopology.threads ?? []).filter(
                        (thr) => thr.botId === b.botId,
                      );
                      if (botFirstClassThreads.length === 0) {
                        return renderBotCardThreads(b);
                      }
                      const expandedCount = expandedThreadCountByBotId.get(b.botId) ?? 0;
                      const foldedCount = Math.max(0, botFirstClassThreads.length - expandedCount);
                      const totalThreads = Math.max(
                        b.activeThreadCount ?? 0,
                        botFirstClassThreads.length,
                      );
                      return (
                        <>
                          {renderFirstClassBotThreadSummaryRow(b, totalThreads, expandedCount > 0)}
                          {expandedCount > 0 && foldedCount > 0 ? (
                            <Pressable
                              testID={`bot-card-threads-overflow-${b.botId}`}
                              accessibilityRole="button"
                              onPress={() => onSelect({ kind: "bot", bot: b })}
                              style={[
                                styles.absFoldedThreadsFooter,
                                {
                                  borderColor: theme.colors.border,
                                  backgroundColor: theme.colors.surface0,
                                },
                              ]}
                            >
                              <Text
                                style={{
                                  fontSize: 10,
                                  fontWeight: "600",
                                  color: theme.colors.accent,
                                }}
                              >
                                {t("botGraph.botThreadsOverflow", { count: foldedCount })}
                              </Text>
                            </Pressable>
                          ) : null}
                        </>
                      );
                    })()}
                  </View>
                );
              })}

              {canvasLayout.threadRects.map((rect) => {
                const thr = threadByKey.get(rect.nodeKey);
                if (!thr) return null;
                return (
                  <Pressable
                    key={rect.nodeKey}
                    testID={`graph-node-${rect.nodeKey}`}
                    accessibilityRole="button"
                    {...bindNodeHoverProps(rect.nodeKey)}
                    onPress={() => onSelect({ kind: "thread", thread: thr })}
                    style={[
                      styles.absThreadCard,
                      {
                        left: rect.x,
                        top: rect.y,
                        width: rect.width,
                        height: rect.height,
                        backgroundColor: theme.colors.surface0,
                        borderColor: resolveNodeBorderColor(rect.nodeKey, selectedKey, theme),
                        opacity: nodeOpacity(rect.nodeKey),
                      },
                    ]}
                  >
                    {renderNodeTopAccent(rect.nodeKey, resolveThreadTopAccentColor(thr, theme))}
                    {renderThreadCardContent(thr)}
                  </Pressable>
                );
              })}

              {canvasLayout.taskRects.map((rect) => {
                const task = taskByKey.get(rect.nodeKey);
                if (!task) return null;
                return (
                  <Pressable
                    key={rect.nodeKey}
                    testID={`graph-node-${rect.nodeKey}`}
                    accessibilityRole="button"
                    {...bindNodeHoverProps(rect.nodeKey)}
                    onPress={() => onSelect({ kind: "topology_task", task })}
                    style={[
                      styles.absTaskCard,
                      {
                        left: rect.x,
                        top: rect.y,
                        width: rect.width,
                        height: rect.height,
                        backgroundColor: theme.colors.surface1,
                        borderColor: resolveNodeBorderColor(rect.nodeKey, selectedKey, theme),
                        opacity: nodeOpacity(rect.nodeKey),
                      },
                    ]}
                  >
                    {renderNodeTopAccent(rect.nodeKey, resolveTaskTopAccentColor(task, theme))}
                    {renderTaskCardContent(task)}
                  </Pressable>
                );
              })}

              {canvasLayout.workspaceLayouts.map((wl) => {
                const wg = wl.workspaceGroup;
                return (
                  <View
                    key={wg.nodeKey}
                    style={[
                      styles.absWorkspaceBox,
                      {
                        left: wl.x,
                        top: wl.y,
                        width: wl.width,
                        height: wl.height,
                        backgroundColor: theme.colors.surface1,
                        borderColor: resolveNodeBorderColor(wg.nodeKey, selectedKey, theme),
                        opacity: nodeOpacity(wg.nodeKey),
                      },
                    ]}
                  >
                    <Pressable
                      testID={`graph-node-${wg.nodeKey}`}
                      accessibilityRole="button"
                      {...bindNodeHoverProps(wg.nodeKey)}
                      onPress={() => onSelect({ kind: "workspace", workspace: wg })}
                      style={styles.absWsHeaderBtn}
                    >
                      <Icon name="Server" size={12} color={theme.colors.accent} />
                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: 12,
                          fontWeight: "600",
                          color: theme.colors.foreground,
                          flex: 1,
                        }}
                      >
                        {formatWorkspaceLabel(wg)}
                      </Text>
                      {wg.branch && !wg.displayLabel?.includes(wg.branch) ? (
                        <Text
                          numberOfLines={1}
                          style={{ fontSize: 10, color: theme.colors.foregroundMuted }}
                        >
                          {wg.branch}
                        </Text>
                      ) : null}
                    </Pressable>

                    {wl.agentRects.map((agRect) => {
                      const ag = wg.activeAgents.find((a) => a.nodeKey === agRect.nodeKey);
                      if (!ag) return null;
                      const agColor = resolveAgentStatusColor(ag, theme);
                      const agAccent = agColor === theme.colors.foregroundMuted ? null : agColor;
                      return (
                        <Pressable
                          key={ag.nodeKey}
                          testID={`graph-node-${ag.nodeKey}`}
                          accessibilityRole="button"
                          {...bindNodeHoverProps(ag.nodeKey)}
                          onPress={() => onSelect({ kind: "agent", agent: ag })}
                          style={[
                            styles.absAgentCard,
                            {
                              left: agRect.x - wl.x,
                              top: agRect.y - wl.y,
                              width: agRect.width,
                              height: agRect.height,
                              backgroundColor: theme.colors.surface0,
                              borderColor: resolveNodeBorderColor(ag.nodeKey, selectedKey, theme),
                              opacity: nodeOpacity(ag.nodeKey),
                            },
                          ]}
                        >
                          {renderNodeTopAccent(ag.nodeKey, agAccent)}
                          <View style={styles.cardTopRow}>
                            <View style={[styles.statusDot, { backgroundColor: agColor }]} />
                            <Icon name="Terminal" size={11} color={agColor} />
                            <Text
                              numberOfLines={1}
                              style={{
                                fontSize: 11,
                                fontWeight: "500",
                                color: theme.colors.foreground,
                                flex: 1,
                              }}
                            >
                              {ag.title}
                            </Text>
                            {ag.pendingPermissions.length > 0 ? (
                              <View style={styles.inlineAlertBadge}>
                                <Icon
                                  name="AlertTriangle"
                                  size={10}
                                  color={theme.colors.statusDanger}
                                />
                                <Text
                                  style={{
                                    fontSize: 10,
                                    fontWeight: "700",
                                    color: theme.colors.statusDanger,
                                  }}
                                >
                                  {ag.pendingPermissions.length}
                                </Text>
                              </View>
                            ) : null}
                          </View>
                          <Text
                            numberOfLines={1}
                            style={{ fontSize: 10, color: theme.colors.foregroundMuted }}
                          >
                            {t(getAgentRuntimeStatusLabelKey(ag.runtimeStatus))}
                          </Text>
                        </Pressable>
                      );
                    })}

                    {wg.archivedCount > 0 ? (
                      <Pressable
                        testID={`graph-archived-${wg.nodeKey}`}
                        accessibilityRole="button"
                        onPress={() => onSelect({ kind: "archived_agents", workspace: wg })}
                        style={[
                          styles.absArchivedFooter,
                          {
                            backgroundColor: theme.colors.surface0,
                            borderColor: theme.colors.border,
                          },
                        ]}
                      >
                        <Icon name="Archive" size={10} color={theme.colors.foregroundMuted} />
                        <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                          {t("botGraph.archivedCountBadge", { count: wg.archivedCount })}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                );
              })}

              {canvasLayout.handoffTargetRects.map((rect) => {
                const target = handoffTargetByKey.get(rect.nodeKey);
                if (!target) return null;
                return (
                  <Pressable
                    key={rect.nodeKey}
                    testID={`graph-node-${rect.nodeKey}`}
                    accessibilityRole="button"
                    {...bindNodeHoverProps(rect.nodeKey)}
                    onPress={() => onSelect({ kind: "handoff_target", target })}
                    style={[
                      styles.absCard,
                      {
                        left: rect.x,
                        top: rect.y,
                        width: rect.width,
                        height: rect.height,
                        backgroundColor: theme.colors.surface1,
                        borderColor: resolveNodeBorderColor(rect.nodeKey, selectedKey, theme),
                        opacity: nodeOpacity(rect.nodeKey),
                      },
                    ]}
                  >
                    {renderNodeTopAccent(rect.nodeKey, theme.colors.statusWarning)}
                    {renderHandoffTargetContent(target)}
                  </Pressable>
                );
              })}

              {canvasLayout.edgePaths.map((ep) => {
                const isInteractive = isInteractiveEdgeCapsule(ep.edge);
                if (!isInteractive) {
                  return null;
                }
                const showVisiblePill =
                  ep.edge.count >= 2 ||
                  hoveredEdgeKey === ep.edge.edgeKey ||
                  selectedEdgeKey === ep.edge.edgeKey;
                const pos = showVisiblePill
                  ? capsulePositions.get(ep.edge.edgeKey)
                  : {
                      left: Math.max(4, ep.midX - 18),
                      top: Math.max(4, ep.midY - 10),
                    };
                if (!pos) {
                  return null;
                }
                const color = resolveEdgeStrokeColor(ep.edge, theme);
                return (
                  <Pressable
                    key={`cap:${ep.edge.edgeKey}`}
                    testID={`graph-edge-${ep.edge.edgeKey}`}
                    accessibilityRole="button"
                    onHoverIn={() => setHoveredEdgeKey(ep.edge.edgeKey)}
                    onHoverOut={() =>
                      setHoveredEdgeKey((curr) => (curr === ep.edge.edgeKey ? null : curr))
                    }
                    onPress={() =>
                      onSelect({
                        kind: "edge",
                        edge: ep.edge,
                        ...(ep.sourceEdges && ep.sourceEdges.length > 1
                          ? { sourceEdges: ep.sourceEdges }
                          : {}),
                      })
                    }
                    style={[
                      showVisiblePill ? styles.edgeCapsule : styles.edgeHitOnly,
                      showVisiblePill
                        ? {
                            left: pos.left,
                            top: pos.top,
                            backgroundColor: theme.colors.surface0,
                            borderColor:
                              selectedKey === ep.edge.edgeKey ? theme.colors.accent : color,
                            opacity: resolveEdgeOpacity(
                              ep.edge,
                              ep.isDashed,
                              "capsule",
                              ep.sourceEdges,
                            ),
                          }
                        : {
                            left: pos.left,
                            top: pos.top,
                            opacity: resolveEdgeOpacity(
                              ep.edge,
                              ep.isDashed,
                              "capsule",
                              ep.sourceEdges,
                            ),
                          },
                    ]}
                  >
                    {showVisiblePill ? (
                      <Text
                        style={{
                          fontSize: 10,
                          fontWeight: "600",
                          color,
                          fontVariant: ["tabular-nums"],
                        }}
                      >
                        {ep.edge.count}
                      </Text>
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          </View>
        </ScrollView>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  wideWrap: {
    flex: 1,
    gap: 8,
  },
  wideScroll: {
    flex: 1,
  },
  wideVerticalScroll: {
    flex: 1,
  },
  canvasViewport: {
    overflow: "hidden",
  },
  narrowScroll: {
    flex: 1,
  },
  narrowContent: {
    gap: 10,
    paddingBottom: 20,
  },
  emptyCard: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 24,
    alignItems: "center",
    gap: 8,
  },
  focusBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  clearFocusBtn: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  absCard: {
    position: "absolute",
    borderWidth: 1,
    borderRadius: 9,
    paddingHorizontal: 10,
    paddingVertical: 7,
    justifyContent: "space-between",
    overflow: "hidden",
  },
  absBotCard: {
    position: "absolute",
    borderWidth: 1,
    borderRadius: 9,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 8,
    overflow: "hidden",
  },
  compactBotCard: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 9,
    gap: 8,
    overflow: "hidden",
  },
  nodeTopAccentBar: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    height: 2,
  },
  inlineStatusMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  legendAndZoomRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    maxWidth: "100%",
  },
  legendRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 12,
    maxWidth: "100%",
    flexShrink: 1,
  },
  legendItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  legendLine: {
    width: 14,
    height: 2,
    borderRadius: 1,
  },
  legendDashedRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
  },
  legendDashSeg: {
    width: 6,
    height: 2,
    borderRadius: 1,
  },
  legendText: {
    fontSize: 12,
  },
  zoomControlsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  zoomBtn: {
    width: 24,
    height: 24,
    borderWidth: 1,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  zoomFitBtn: {
    height: 24,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  botThreadSummaryRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  threadToggleBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 3,
  },
  threadStaticCount: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 2,
    paddingVertical: 3,
  },
  needsReplyPill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  expandedThreadsWrap: {
    borderTopWidth: 1,
    paddingTop: 6,
    gap: 4,
  },
  botThreadSubRow: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 4,
    height: 40,
    justifyContent: "center",
    gap: 2,
    overflow: "hidden",
  },
  botThreadSubTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  overflowThreadsBtn: {
    borderWidth: 1,
    borderRadius: 6,
    height: 24,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 2,
  },
  cardTopRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  absWorkspaceBox: {
    position: "absolute",
    borderWidth: 1,
    borderRadius: 10,
    overflow: "hidden",
  },
  absWsHeaderBtn: {
    height: 40,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
  },
  absAgentCard: {
    position: "absolute",
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 8,
    paddingVertical: 5,
    justifyContent: "space-between",
    overflow: "hidden",
  },
  absArchivedFooter: {
    position: "absolute",
    left: 10,
    right: 10,
    bottom: 6,
    height: 24,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  edgeCapsule: {
    position: "absolute",
    minWidth: 32,
    height: 20,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  edgeHitOnly: {
    position: "absolute",
    width: 36,
    height: 20,
    backgroundColor: "transparent",
  },
  tierSectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingBottom: 6,
    borderBottomWidth: 1,
  },
  tierTitle: {
    fontSize: 12,
    fontWeight: "700",
  },
  cardList: {
    gap: 8,
  },
  compactCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    padding: 9,
    overflow: "hidden",
  },
  connectorPillsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  connectorPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  wsGroupBoxCompact: {
    borderWidth: 1,
    borderRadius: 9,
    padding: 9,
    gap: 6,
  },
  wsHeaderBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  agentChipCompact: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 8,
    paddingVertical: 5,
    overflow: "hidden",
  },
  archivedPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
    alignSelf: "flex-start",
  },
  inlineMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexWrap: "wrap",
  },
  inlineAlertBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
  },
  botTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    minWidth: 0,
  },
  hiddenBadge: {
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 4,
    borderWidth: 1,
    flexShrink: 0,
  },
  toolbarStack: {
    gap: 6,
  },
  filterBarFadeWrap: {
    position: "relative",
  },
  chipBarRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  chipBarRowWithFade: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingRight: 32,
  },
  filterRightFadeStack: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    width: 32,
    flexDirection: "row",
  },
  filterRightFadeStep: {
    flex: 1,
  },
  filterChip: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  focusRootChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  hintBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  emptyWrap: {
    gap: 8,
  },
  absThreadCard: {
    position: "absolute",
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 4,
    justifyContent: "center",
    gap: 2,
    overflow: "hidden",
  },
  absFoldedThreadsFooter: {
    position: "absolute",
    left: 10,
    right: 10,
    bottom: 6,
    height: 22,
    borderWidth: 1,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  absTaskCard: {
    position: "absolute",
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 6,
    justifyContent: "space-between",
    overflow: "hidden",
  },
  compactTaskCard: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 7,
    gap: 4,
    overflow: "hidden",
  },
  taskCardTopRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  taskCardMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  compactBadge: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 5,
    paddingVertical: 1,
    flexShrink: 0,
  },
});
