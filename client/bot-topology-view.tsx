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
  computeTopologyCanvasLayout,
  computeTopologyHighlightSubgraph,
  filterTopologyEdgesByHistoryToggle,
  filterTopologyEdgesByKind,
  formatTaskDurationCompact,
  resolveThreadWaitingDurationMs,
  type BotGraphBotThreadSummary,
  type BotGraphEdgeKind,
  type BotGraphRootTaskChoice,
  type BotGraphSeverity,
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
  if (isHistoryEdge(edge)) {
    return 1.5;
  }
  if (edge.kind === "delegation" || edge.kind === "bot_bot_active") {
    return edge.severity === "danger" ? 2.6 : 2.1;
  }
  if (edge.kind === "handoff") {
    return 2.0;
  }
  if (edge.kind === "cross_bot_task") {
    return 1.9;
  }
  if (edge.kind === "agent_dispatch") {
    return 1.8;
  }
  if (edge.kind === "task_event" || edge.kind === "thread_task") {
    return 1.6;
  }
  return 1.4;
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

function resolveSeverityBorderColor(
  severity: BotGraphSeverity,
  selected: boolean,
  theme: PluginHostProps["theme"],
): string {
  if (selected) return theme.colors.accent;
  if (severity === "danger") return theme.colors.statusDanger;
  if (severity === "warning") return theme.colors.statusWarning;
  return theme.colors.border;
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
  const { t } = useTeamCollabTranslation();
  const [tier0Open, setTier0Open] = useState(true);
  const [tier1Open, setTier1Open] = useState(true);
  const [tierTasksOpen, setTierTasksOpen] = useState(true);
  const [tier2Open, setTier2Open] = useState(true);
  const [edgeFilter, setEdgeFilter] = useState<BotGraphTopologyEdgeFilter>("all");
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
      if (matchedTrigger?.label) return matchedTrigger.label;
      const matchedWg = topology.workspaceGroups.find(
        (wg) =>
          wg.nodeKey === focusNodeKey ||
          wg.activeAgents.some((ag) => ag.nodeKey === focusNodeKey) ||
          wg.archivedAgents.some((ag) => ag.nodeKey === focusNodeKey),
      );
      if (matchedWg) {
        if (matchedWg.nodeKey === focusNodeKey && matchedWg.name) return matchedWg.name;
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

  const nodeOpacity = (nodeKey: string): number => {
    if (!focus.active) return 1;
    return focus.highlightedNodeKeys.has(nodeKey) ? 1 : 0.25;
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
                      borderColor: thr.needsReply
                        ? theme.colors.statusWarning
                        : theme.colors.border,
                    },
                  ]}
                >
                  <View style={styles.botThreadSubTop}>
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

  const renderToolbarAndBanners = () => (
    <View style={styles.toolbarStack}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false}>
        <View testID="bot-topology-edge-filter-bar" style={styles.chipBarRow}>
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

      {topology.rootTaskChoices.length > 0 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View testID="bot-topology-focus-roots-bar" style={styles.chipBarRow}>
            {topology.rootTaskChoices.map(renderFocusRootChip)}
          </View>
        </ScrollView>
      ) : null}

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
    const interactiveEdges = filteredEdges.filter(isInteractiveEdgeCapsule);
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

    const resolveEdgeEndpointLabel = (nodeKey: string): string =>
      botByKey.get(nodeKey)?.shortName ??
      botByKey.get(nodeKey)?.name ??
      threadByKey.get(nodeKey)?.title ??
      taskByKey.get(nodeKey)?.title ??
      handoffTargetByKey.get(nodeKey)?.label ??
      memberByKey.get(nodeKey)?.name ??
      triggerByKey.get(nodeKey)?.label ??
      nodeKey;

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
                    borderColor:
                      selectedKey === tr.nodeKey ? theme.colors.accent : theme.colors.border,
                    opacity: nodeOpacity(tr.nodeKey),
                  },
                ]}
              >
                <Icon name="Zap" size={13} color={theme.colors.statusWarning} />
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground }}>
                    {tr.label}
                  </Text>
                  <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                    {translateCount(
                      t,
                      tr.recentRunCount,
                      "botGraph.recentRunsCountOne",
                      "botGraph.recentRunsCount",
                    )}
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
              let sev: BotGraphSeverity = "normal";
              if (
                b.driftAlertTaskCount > 0 ||
                b.waitingPermissionCount > 0 ||
                b.status === "error"
              ) {
                sev = "danger";
              } else if (b.status === "needs_input") {
                sev = "warning";
              }
              return (
                <View
                  key={b.nodeKey}
                  style={[
                    styles.compactBotCard,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: resolveSeverityBorderColor(
                        sev,
                        selectedKey === b.nodeKey,
                        theme,
                      ),
                      opacity: nodeOpacity(b.nodeKey),
                    },
                  ]}
                >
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
                      <Text
                        numberOfLines={1}
                        style={{ fontSize: 10, color: theme.colors.foregroundMuted }}
                      >
                        {b.scope === "team" ? t("botGraph.scopeTeam") : t("botGraph.scopePersonal")}{" "}
                        · {t(getBotRuntimeStatusLabelKey(b.status))}
                      </Text>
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
                                    borderColor: thr.needsReply
                                      ? theme.colors.statusWarning
                                      : theme.colors.border,
                                    opacity: nodeOpacity(thr.nodeKey),
                                  },
                                ]}
                              >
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
                      onPress={() => onSelect({ kind: "edge", edge })}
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
                {expandedNarrowTasks.map((task) => {
                  let borderColor = theme.colors.border;
                  if (selectedKey === task.nodeKey) {
                    borderColor = theme.colors.accent;
                  } else if (task.driftState === "needs_review") {
                    borderColor = theme.colors.statusDanger;
                  }
                  return (
                    <Pressable
                      key={task.nodeKey}
                      testID={`graph-node-${task.nodeKey}`}
                      accessibilityRole="button"
                      onPress={() => onSelect({ kind: "topology_task", task })}
                      style={[
                        styles.compactTaskCard,
                        {
                          backgroundColor: theme.colors.surface1,
                          borderColor,
                          opacity: nodeOpacity(task.nodeKey),
                        },
                      ]}
                    >
                      {renderTaskCardContent(task)}
                    </Pressable>
                  );
                })}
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
                    {wg.name}
                  </Text>
                </Pressable>
                {wg.activeAgents.map((ag) => (
                  <Pressable
                    key={ag.nodeKey}
                    testID={`graph-node-${ag.nodeKey}`}
                    accessibilityRole="button"
                    onPress={() => onSelect({ kind: "agent", agent: ag })}
                    style={[
                      styles.agentChipCompact,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: resolveAgentStatusColor(ag, theme),
                      },
                    ]}
                  >
                    <Icon name="Terminal" size={11} color={resolveAgentStatusColor(ag, theme)} />
                    <Text style={{ fontSize: 11, color: theme.colors.foreground, flex: 1 }}>
                      {ag.title}
                    </Text>
                  </Pressable>
                ))}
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
                    borderColor:
                      selectedKey === target.nodeKey
                        ? theme.colors.accent
                        : theme.colors.statusWarning,
                    opacity: nodeOpacity(target.nodeKey),
                  },
                ]}
              >
                {renderHandoffTargetContent(target)}
              </Pressable>
            ))}
          </View>
        ) : null}
      </ScrollView>
    );
  }

  const svgPaths: GraphSvgPathSpec[] = canvasLayout.edgePaths.map((ep) => {
    const dimmed = focus.active && !focus.highlightedEdgeKeys.has(ep.edge.edgeKey);
    let opacity = ep.isDashed ? 0.72 : 0.92;
    if (dimmed) opacity = 0.16;
    return {
      edgeKey: ep.edge.edgeKey,
      d: ep.d,
      stroke: resolveEdgeStrokeColor(ep.edge, theme),
      strokeWidth: resolveEdgeStrokeWidth(ep.edge),
      dashed: ep.isDashed,
      opacity,
      arrowPoints: ep.arrowPoints,
    };
  });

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
            testID="bot-topology-canvas"
            style={{
              width: canvasLayout.width,
              height: canvasLayout.height,
              position: "relative",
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
              height={canvasLayout.height}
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
                  onPress={() => onSelect({ kind: "member", member: m })}
                  style={[
                    styles.absCard,
                    {
                      left: rect.x,
                      top: rect.y,
                      width: rect.width,
                      height: rect.height,
                      backgroundColor: theme.colors.surface1,
                      borderColor:
                        selectedKey === rect.nodeKey ? theme.colors.accent : theme.colors.border,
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
                  onPress={() => onSelect({ kind: "trigger", trigger: tr })}
                  style={[
                    styles.absCard,
                    {
                      left: rect.x,
                      top: rect.y,
                      width: rect.width,
                      height: rect.height,
                      backgroundColor: theme.colors.surface1,
                      borderColor:
                        selectedKey === rect.nodeKey ? theme.colors.accent : theme.colors.border,
                      opacity: nodeOpacity(rect.nodeKey),
                    },
                  ]}
                >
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
                      {tr.label}
                    </Text>
                  </View>
                  <Text
                    numberOfLines={1}
                    style={{ fontSize: 10, color: theme.colors.foregroundMuted }}
                  >
                    {translateCount(
                      t,
                      tr.recentRunCount,
                      "botGraph.recentRunsCountOne",
                      "botGraph.recentRunsCount",
                    )}
                  </Text>
                </Pressable>
              );
            })}

            {canvasLayout.botRects.map((rect) => {
              const b = botByKey.get(rect.nodeKey);
              if (!b) return null;
              let sev: BotGraphSeverity = "normal";
              if (
                b.driftAlertTaskCount > 0 ||
                b.waitingPermissionCount > 0 ||
                b.status === "error"
              ) {
                sev = "danger";
              } else if (b.status === "needs_input") {
                sev = "warning";
              }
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
                      borderColor: resolveSeverityBorderColor(
                        sev,
                        selectedKey === rect.nodeKey,
                        theme,
                      ),
                      opacity: nodeOpacity(rect.nodeKey),
                    },
                  ]}
                >
                  <Pressable
                    testID={`graph-node-${rect.nodeKey}`}
                    accessibilityRole="button"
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
                      <Text
                        numberOfLines={1}
                        style={{ fontSize: 10, color: theme.colors.foregroundMuted }}
                      >
                        {b.scope === "team" ? t("botGraph.scopeTeam") : t("botGraph.scopePersonal")}{" "}
                        · {t(getBotRuntimeStatusLabelKey(b.status))}
                      </Text>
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
              let borderColor = theme.colors.border;
              if (selectedKey === rect.nodeKey) {
                borderColor = theme.colors.accent;
              } else if (thr.needsReply) {
                borderColor = theme.colors.statusWarning;
              }
              return (
                <Pressable
                  key={rect.nodeKey}
                  testID={`graph-node-${rect.nodeKey}`}
                  accessibilityRole="button"
                  onPress={() => onSelect({ kind: "thread", thread: thr })}
                  style={[
                    styles.absThreadCard,
                    {
                      left: rect.x,
                      top: rect.y,
                      width: rect.width,
                      height: rect.height,
                      backgroundColor: theme.colors.surface0,
                      borderColor,
                      opacity: nodeOpacity(rect.nodeKey),
                    },
                  ]}
                >
                  {renderThreadCardContent(thr)}
                </Pressable>
              );
            })}

            {canvasLayout.taskRects.map((rect) => {
              const task = taskByKey.get(rect.nodeKey);
              if (!task) return null;
              let borderColor = theme.colors.border;
              if (selectedKey === rect.nodeKey) {
                borderColor = theme.colors.accent;
              } else if (task.driftState === "needs_review") {
                borderColor = theme.colors.statusDanger;
              }
              return (
                <Pressable
                  key={rect.nodeKey}
                  testID={`graph-node-${rect.nodeKey}`}
                  accessibilityRole="button"
                  onPress={() => onSelect({ kind: "topology_task", task })}
                  style={[
                    styles.absTaskCard,
                    {
                      left: rect.x,
                      top: rect.y,
                      width: rect.width,
                      height: rect.height,
                      backgroundColor: theme.colors.surface1,
                      borderColor,
                      opacity: nodeOpacity(rect.nodeKey),
                    },
                  ]}
                >
                  {renderTaskCardContent(task)}
                </Pressable>
              );
            })}

            {canvasLayout.workspaceLayouts.map((wl) => {
              const wg = wl.workspaceGroup;
              const wsSelected = selectedKey === wg.nodeKey;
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
                      borderColor: wsSelected ? theme.colors.accent : theme.colors.border,
                      opacity: nodeOpacity(wg.nodeKey),
                    },
                  ]}
                >
                  <Pressable
                    testID={`graph-node-${wg.nodeKey}`}
                    accessibilityRole="button"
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
                      {wg.name}
                    </Text>
                    {wg.branch ? (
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
                    const agSelected = selectedKey === ag.nodeKey;
                    return (
                      <Pressable
                        key={ag.nodeKey}
                        testID={`graph-node-${ag.nodeKey}`}
                        accessibilityRole="button"
                        onPress={() => onSelect({ kind: "agent", agent: ag })}
                        style={[
                          styles.absAgentCard,
                          {
                            left: agRect.x - wl.x,
                            top: agRect.y - wl.y,
                            width: agRect.width,
                            height: agRect.height,
                            backgroundColor: theme.colors.surface0,
                            borderColor: agSelected ? theme.colors.accent : agColor,
                            opacity: nodeOpacity(ag.nodeKey),
                          },
                        ]}
                      >
                        <View style={styles.cardTopRow}>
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
                  onPress={() => onSelect({ kind: "handoff_target", target })}
                  style={[
                    styles.absCard,
                    {
                      left: rect.x,
                      top: rect.y,
                      width: rect.width,
                      height: rect.height,
                      backgroundColor: theme.colors.surface1,
                      borderColor:
                        selectedKey === rect.nodeKey
                          ? theme.colors.accent
                          : theme.colors.statusWarning,
                      opacity: nodeOpacity(rect.nodeKey),
                    },
                  ]}
                >
                  {renderHandoffTargetContent(target)}
                </Pressable>
              );
            })}

            {canvasLayout.edgePaths.map((ep) => {
              if (!isInteractiveEdgeCapsule(ep.edge)) {
                return null;
              }
              const color = resolveEdgeStrokeColor(ep.edge, theme);
              const dimmed = focus.active && !focus.highlightedEdgeKeys.has(ep.edge.edgeKey);
              return (
                <Pressable
                  key={`cap:${ep.edge.edgeKey}`}
                  testID={`graph-edge-${ep.edge.edgeKey}`}
                  accessibilityRole="button"
                  onPress={() => onSelect({ kind: "edge", edge: ep.edge })}
                  style={[
                    styles.edgeCapsule,
                    {
                      left: Math.max(4, ep.midX - 18),
                      top: Math.max(4, ep.midY - 10),
                      backgroundColor: theme.colors.surface0,
                      borderColor: selectedKey === ep.edge.edgeKey ? theme.colors.accent : color,
                      opacity: dimmed ? 0.25 : 1,
                    },
                  ]}
                >
                  <Text style={{ fontSize: 10, fontWeight: "700", color }}>{ep.edge.count}</Text>
                </Pressable>
              );
            })}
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
  chipBarRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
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
  },
  compactTaskCard: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 7,
    gap: 4,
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
