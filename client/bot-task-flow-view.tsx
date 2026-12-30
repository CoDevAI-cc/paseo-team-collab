import React, { useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  BOT_GRAPH_TASK_FLOW_MAX_ROOTS,
  computeTaskFlowCanvasLayout,
  formatTaskDurationCompact,
  getActiveTopologyTruncationKeys,
  isBotTaskActiveStatus,
  isBotTaskTerminalStatus,
  type BotGraphRootTaskChoice,
  type BotGraphTaskFlowEdge,
  type BotGraphTaskFlowLane,
  type BotGraphTaskFlowLayoutMode,
  type BotGraphTaskFlowNode,
  type BotGraphTaskFlowPayload,
  type BotGraphTaskFlowRootGroup,
  type BotGraphTopologyAgentSummary,
  type BotGraphTopologyTruncated,
  type BotGraphTopologyWorkspaceGroup,
  type BotGraphTruncationKey,
  type BotTaskExecutionProgress,
  type BotTaskExecutorKind,
  type BotTaskStatus,
} from "../shared/contracts.js";
import { withColorAlpha } from "./appearance.js";
import { BotAvatar } from "./bot-avatars.js";
import { deriveTaskFlowBusinessStage, type LiveBusinessStage } from "./bot-graph-live-model.js";
import { formatWorkspaceLabel } from "./bot-topology-view.js";
import { translateCount, useTeamCollabTranslation } from "./messages.js";
import { SegmentedTabs } from "./ui-primitives.js";
import { GraphEdgeSvgOverlay, type GraphSvgPathSpec } from "./web.js";

const FLOW_TRUNCATION_LABEL_KEYS: Readonly<
  Record<
    BotGraphTruncationKey,
    | "botGraph.truncatedTasks"
    | "botGraph.truncatedDispatches"
    | "botGraph.truncatedDelegations"
    | "botGraph.truncatedTriggerRuns"
    | "botGraph.truncatedTaskEvents"
  >
> = {
  tasks: "botGraph.truncatedTasks",
  dispatches: "botGraph.truncatedDispatches",
  delegations: "botGraph.truncatedDelegations",
  triggerRuns: "botGraph.truncatedTriggerRuns",
  taskEvents: "botGraph.truncatedTaskEvents",
};

export interface BotTaskFlowViewProps {
  rootTaskChoices: readonly BotGraphRootTaskChoice[];
  selectedRootTaskIds?: readonly string[];
  selectedRootTaskId?: string | null;
  maxRootsHintVisible?: boolean;
  flow: BotGraphTaskFlowPayload | null;
  workspaceGroups?: readonly BotGraphTopologyWorkspaceGroup[];
  topologyTruncated?: BotGraphTopologyTruncated;
  loading: boolean;
  layoutMode: BotGraphTaskFlowLayoutMode;
  selectedTaskId: string | null;
  containerWidth: number;
  compactLayout: boolean;
  theme: PluginHostProps["theme"];
  onToggleRootTask?(rootTaskId: string): void;
  onRemoveRootTask?(rootTaskId: string): void;
  onSelectRootTask?(rootTaskId: string): void;
  onChangeLayoutMode(mode: BotGraphTaskFlowLayoutMode): void;
  onSelectTask(task: BotGraphTaskFlowNode): void;
  onLocateInTopology(params: {
    rootTaskId?: string | null;
    rootTaskIds?: readonly string[] | null;
    nodeKey?: string | null;
  }): void;
  onSelectAgent(agent: BotGraphTopologyAgentSummary): void;
}

function computeExecutionTotals(
  exec: BotTaskExecutionProgress | undefined,
  status?: BotTaskStatus,
): {
  active: number;
  done: number;
  failed: number;
  total: number;
  pendingPermissions: number;
} {
  if (!exec) {
    return { active: 0, done: 0, failed: 0, total: 0, pendingPermissions: 0 };
  }
  const active = exec.agentActive + exec.delegationActive + exec.handoffActive;
  const done = exec.agentTerminal + exec.delegationSettled + exec.handoffSettled;
  const isTerminal = status ? isBotTaskTerminalStatus(status) : false;
  const failed = isTerminal ? 0 : exec.agentFailed + exec.delegationFailed;
  return {
    active,
    done,
    failed,
    total: active + done,
    pendingPermissions: isTerminal ? 0 : exec.pendingPermissions,
  };
}

function getBusinessStageLabelKey(stage: LiveBusinessStage) {
  if (stage === "blocked") return "botGraph.liveStageBlocked" as const;
  if (stage === "pending_confirm") return "botGraph.liveStagePendingConfirm" as const;
  if (stage === "pending_review") return "botGraph.liveStagePendingReview" as const;
  if (stage === "done") return "botGraph.liveStageDone" as const;
  return "botGraph.liveStageInProgress" as const;
}

function getBusinessStageTone(stage: LiveBusinessStage, theme: PluginHostProps["theme"]): string {
  if (stage === "blocked") return theme.colors.statusDanger;
  if (stage === "pending_confirm") return theme.colors.statusWarning;
  if (stage === "pending_review") return theme.colors.foreground;
  if (stage === "done") return theme.colors.statusSuccess;
  return theme.colors.accent;
}

function getRatioPct(done: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
}

const CROSS_ROOT_LABEL_COLLISION_X = 120;
const CROSS_ROOT_LABEL_COLLISION_Y = 20;
const CROSS_ROOT_LABEL_STEP_Y = 20;

function hasCrossRootLabelCollision(
  placed: ReadonlyArray<{ left: number; top: number }>,
  left: number,
  top: number,
): boolean {
  for (let i = 0; i < placed.length; i += 1) {
    const item = placed[i]!;
    if (
      Math.abs(item.left - left) < CROSS_ROOT_LABEL_COLLISION_X &&
      Math.abs(item.top - top) < CROSS_ROOT_LABEL_COLLISION_Y
    ) {
      return true;
    }
  }
  return false;
}

function layoutCrossRootTargetLabels<
  T extends { edge: { edgeKey: string; toTaskId: string }; endX: number; endY: number },
>(
  edgePaths: readonly T[],
  crossRootEdgeKeySet: ReadonlySet<string>,
  layoutWidth: number,
  targetRectByTaskId?: ReadonlyMap<string, { x: number; y: number; width: number; height: number }>,
): Array<{ ep: T; left: number; top: number }> {
  const placed: Array<{ left: number; top: number }> = [];
  const result: Array<{ ep: T; left: number; top: number }> = [];
  for (let i = 0; i < edgePaths.length; i += 1) {
    const ep = edgePaths[i]!;
    if (!crossRootEdgeKeySet.has(ep.edge.edgeKey)) {
      continue;
    }
    const targetRect = targetRectByTaskId?.get(ep.edge.toTaskId);
    const pillWidth = 126;
    let left: number;
    let top: number;
    if (targetRect && targetRect.x >= pillWidth + 16) {
      // Place cleanly in the gutter left of the target card so title text is never covered.
      left = Math.max(8, targetRect.x - pillWidth - 8);
      top = Math.max(4, targetRect.y + 4);
    } else if (targetRect) {
      left = Math.min(Math.max(8, targetRect.x), Math.max(8, layoutWidth - (pillWidth + 8)));
      top = Math.max(4, targetRect.y - 22);
    } else {
      left = Math.min(
        Math.max(8, ep.endX - pillWidth - 8),
        Math.max(8, layoutWidth - (pillWidth + 8)),
      );
      top = Math.max(4, ep.endY - 26);
    }
    let attempts = 0;
    const maxAttempts = placed.length * 2 + 2;
    while (hasCrossRootLabelCollision(placed, left, top) && attempts < maxAttempts) {
      top += CROSS_ROOT_LABEL_STEP_Y;
      attempts += 1;
    }
    placed.push({ left, top });
    result.push({ ep, left, top });
  }
  return result;
}

function getExecutorMeta(kind: BotTaskExecutorKind) {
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

function resolveStatusFallbackPct(status: BotTaskStatus): number {
  if (status === "done") return 100;
  if (status === "in_progress" || status === "waiting" || status === "blocked") return 50;
  if (status === "pending") return 8;
  return 0;
}

function isSubtreePendingRollup(task: BotGraphTaskFlowNode): boolean {
  if (task.driftState !== "pending_confirm") return false;
  if (task.driftReason === "subtree_finished_unconfirmed") return true;
  const subtree = task.progress?.subtree;
  return Boolean(subtree && subtree.settled && !subtree.stuck && subtree.done > 0);
}

function resolveFlowEdgeColor(
  edge: BotGraphTaskFlowEdge,
  theme: PluginHostProps["theme"],
  isCrossRoot: boolean,
): string {
  if (edge.kind === "depends_on") {
    if (edge.satisfied) {
      return theme.colors.statusSuccess;
    }
    return isCrossRoot ? theme.colors.accent : theme.colors.statusWarning;
  }
  if (edge.kind === "handoff") {
    return theme.colors.accent;
  }
  return edge.crossBot ? theme.colors.accent : theme.colors.border;
}

export interface BotFlowNarrowGroup {
  botKey: string;
  botName: string;
  lane: BotGraphTaskFlowLane | null;
  tasks: BotGraphTaskFlowNode[];
}

export function groupFlowTasksByBot(
  tasks: readonly BotGraphTaskFlowNode[],
  lanes: readonly BotGraphTaskFlowLane[],
  unassignedLabel: string,
): BotFlowNarrowGroup[] {
  const laneByBotId = new Map<string, BotGraphTaskFlowLane>();
  lanes.forEach((lane) => {
    if (lane.botId) {
      laneByBotId.set(lane.botId, lane);
    }
  });

  const groups = new Map<string, BotFlowNarrowGroup>();
  tasks.forEach((task) => {
    const rawBotId = task.ownerBotId?.trim() || "";
    const botKey = rawBotId || "__unassigned__";
    const existing = groups.get(botKey);
    if (existing) {
      existing.tasks.push(task);
      return;
    }
    const lane = rawBotId ? (laneByBotId.get(rawBotId) ?? null) : null;
    const resolvedName =
      task.ownerBotName?.trim() || lane?.botName?.trim() || rawBotId || unassignedLabel;
    groups.set(botKey, {
      botKey,
      botName: resolvedName,
      lane,
      tasks: [task],
    });
  });

  const ordered: BotFlowNarrowGroup[] = [];
  lanes.forEach((lane) => {
    const found = groups.get(lane.botId);
    if (found) {
      ordered.push(found);
      groups.delete(lane.botId);
    }
  });
  let unassignedGroup: BotFlowNarrowGroup | null = null;
  groups.forEach((group) => {
    if (group.botKey === "__unassigned__") {
      unassignedGroup = group;
      return;
    }
    ordered.push(group);
  });
  if (unassignedGroup) {
    ordered.push(unassignedGroup);
  }
  return ordered;
}

export function BotTaskFlowView({
  rootTaskChoices,
  selectedRootTaskIds,
  selectedRootTaskId = null,
  maxRootsHintVisible,
  flow,
  workspaceGroups,
  topologyTruncated,
  loading,
  layoutMode,
  selectedTaskId,
  containerWidth,
  compactLayout,
  theme,
  onToggleRootTask,
  onRemoveRootTask,
  onSelectRootTask,
  onChangeLayoutMode,
  onSelectTask,
  onLocateInTopology,
  onSelectAgent,
}: BotTaskFlowViewProps) {
  const { t } = useTeamCollabTranslation();
  const [localMaxRootsHint, setLocalMaxRootsHint] = useState(false);
  const [collapsedRootKeys, setCollapsedRootKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [collapsedBotSections, setCollapsedBotSections] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const workspaceById = useMemo(() => {
    const map = new Map<string, BotGraphTopologyWorkspaceGroup>();
    for (const wg of workspaceGroups ?? []) {
      if (wg.workspaceId) {
        map.set(wg.workspaceId, wg);
      }
    }
    return map;
  }, [workspaceGroups]);
  const activeTopologyTruncationKeys = useMemo(
    () => getActiveTopologyTruncationKeys(topologyTruncated),
    [topologyTruncated],
  );

  const toggleBotSectionCollapsed = (scopedKey: string) => {
    setCollapsedBotSections((prev) => {
      const next = new Set(prev);
      if (next.has(scopedKey)) {
        next.delete(scopedKey);
      } else {
        next.add(scopedKey);
      }
      return next;
    });
  };

  const effectiveSelectedRootIds = useMemo<readonly string[]>(() => {
    if (selectedRootTaskIds !== undefined) {
      return selectedRootTaskIds;
    }
    return selectedRootTaskId ? [selectedRootTaskId] : [];
  }, [selectedRootTaskIds, selectedRootTaskId]);

  const selectedRootIdSet = useMemo(
    () => new Set(effectiveSelectedRootIds),
    [effectiveSelectedRootIds],
  );

  const showMaxRootsHint = Boolean(maxRootsHintVisible ?? localMaxRootsHint);
  const isWideCanvas = containerWidth >= 820;
  const hostPrefix = `${flow?.hostId ?? ""}:`;

  const rawRootGroups = useMemo<BotGraphTaskFlowRootGroup[]>(() => {
    if (!flow) return [];
    if (flow.rootGroups && flow.rootGroups.length > 0) {
      return flow.rootGroups;
    }
    return [
      {
        rootTaskId: flow.rootTaskId,
        rootTask: flow.rootTask,
        tasks: flow.tasks,
        lanes: flow.lanes,
        edges: flow.edges,
      },
    ];
  }, [flow]);

  const rawRootGroupById = useMemo(
    () => new Map(rawRootGroups.map((g) => [g.rootTaskId, g])),
    [rawRootGroups],
  );

  const rootChoiceById = useMemo(
    () => new Map(rootTaskChoices.map((rc) => [rc.rootTaskId, rc])),
    [rootTaskChoices],
  );

  const isMultiRoot = rawRootGroups.length > 1;
  const hasCrossRootEdges = (flow?.crossRootEdges?.length ?? 0) > 0;
  const crossRootEdgeKeySet = useMemo(
    () => new Set((flow?.crossRootEdges ?? []).map((e) => e.edgeKey)),
    [flow?.crossRootEdges],
  );

  const taskById = useMemo(() => {
    const map = new Map<string, BotGraphTaskFlowNode>();
    (flow?.tasks ?? []).forEach((task) => {
      map.set(task.taskId, task);
    });
    rawRootGroups.forEach((group) => {
      group.tasks.forEach((task) => {
        map.set(task.taskId, task);
      });
    });
    return map;
  }, [flow?.tasks, rawRootGroups]);

  const isRootCollapsed = (rootTaskId: string): boolean =>
    collapsedRootKeys.has(`${hostPrefix}${rootTaskId}`);

  const toggleRootCollapsed = (rootTaskId: string) => {
    const scopedKey = `${hostPrefix}${rootTaskId}`;
    setCollapsedRootKeys((prev) => {
      const next = new Set(prev);
      if (next.has(scopedKey)) {
        next.delete(scopedKey);
      } else {
        next.add(scopedKey);
      }
      return next;
    });
  };

  const handleToggleRoot = (rootId: string) => {
    const isAlreadySelected = selectedRootIdSet.has(rootId);
    if (maxRootsHintVisible === undefined) {
      if (!isAlreadySelected && effectiveSelectedRootIds.length >= BOT_GRAPH_TASK_FLOW_MAX_ROOTS) {
        setLocalMaxRootsHint(true);
        return;
      }
      setLocalMaxRootsHint(false);
    }
    if (onToggleRootTask) {
      onToggleRootTask(rootId);
      return;
    }
    onSelectRootTask?.(rootId);
  };

  const handleRemoveRoot = (rootId: string) => {
    if (maxRootsHintVisible === undefined) {
      setLocalMaxRootsHint(false);
    }
    if (onRemoveRootTask) {
      onRemoveRootTask(rootId);
      return;
    }
    if (onToggleRootTask) {
      onToggleRootTask(rootId);
      return;
    }
    onSelectRootTask?.(rootId);
  };

  const layoutInputFlow = useMemo<BotGraphTaskFlowPayload | null>(() => {
    if (!flow) return null;
    if (!isMultiRoot || collapsedRootKeys.size === 0) {
      return flow;
    }
    const nextGroups = rawRootGroups.map((group) =>
      collapsedRootKeys.has(`${hostPrefix}${group.rootTaskId}`)
        ? { ...group, tasks: [], lanes: [], edges: [] }
        : group,
    );
    return {
      ...flow,
      rootGroups: nextGroups,
    };
  }, [flow, isMultiRoot, collapsedRootKeys, rawRootGroups, hostPrefix]);

  const dagLayout = useMemo(() => {
    if (!isWideCanvas || !layoutInputFlow) {
      return null;
    }
    const hasRenderableRoot = isMultiRoot || layoutInputFlow.tasks.length > 0;
    if (!hasRenderableRoot) {
      return null;
    }
    return computeTaskFlowCanvasLayout(layoutInputFlow, { mode: layoutMode });
  }, [isWideCanvas, layoutInputFlow, isMultiRoot, layoutMode]);

  const layoutOptions = useMemo(
    () => [
      { value: "swimlane" as const, label: t("botGraph.layoutSwimlane") },
      { value: "tree" as const, label: t("botGraph.layoutTree") },
    ],
    [t],
  );

  const renderRootBlockHeader = (
    rootTaskId: string,
    options: { absolute: boolean; y?: number; width?: number; height?: number },
  ) => {
    const group = rawRootGroupById.get(rootTaskId);
    const choice = rootChoiceById.get(rootTaskId);
    const rootNode = group?.rootTask ?? null;
    const title = rootNode?.title ?? choice?.title ?? rootTaskId;
    const status: BotTaskStatus = rootNode?.status ?? choice?.status ?? "pending";
    const stage = deriveTaskFlowBusinessStage({
      status,
      driftState: rootNode?.driftState,
    });
    const statusColor = getBusinessStageTone(stage, theme);
    const groupTasks = group?.tasks ?? [];
    const activeCount = groupTasks.filter((item) => isBotTaskActiveStatus(item.status)).length;
    const blockedCount = groupTasks.filter((item) => item.status === "blocked").length;
    const pendingConfirmCount = groupTasks.filter(
      (item) => item.driftState === "pending_confirm",
    ).length;

    const progress = rootNode?.progress ?? choice?.progress;
    const subtree = progress?.subtree;
    const execTotals = computeExecutionTotals(progress?.execution, rootNode?.status);
    const collapsed = isRootCollapsed(rootTaskId);

    return (
      <View
        key={`root-block:${rootTaskId}`}
        testID={`bot-flow-root-block-header-${rootTaskId}`}
        style={[
          options.absolute ? styles.rootBlockHeaderAbs : styles.rootBlockHeaderNarrow,
          options.absolute
            ? {
                left: 12,
                top: options.y ?? 0,
                width: options.width ?? 600,
                height: Math.max(36, (options.height ?? 44) - 4),
              }
            : null,
          {
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <Pressable
          testID={`bot-flow-root-block-toggle-${rootTaskId}`}
          accessibilityRole="button"
          accessibilityLabel={t("botGraph.flowRootBlockCollapseA11y")}
          accessibilityState={{ expanded: !collapsed }}
          onPress={() => toggleRootCollapsed(rootTaskId)}
          style={styles.rootBlockToggleBtn}
        >
          <Icon
            name={collapsed ? "ChevronRight" : "ChevronDown"}
            size={13}
            color={theme.colors.foregroundMuted}
          />
          <View style={[styles.statusBadge, { borderColor: statusColor }]}>
            <Text style={{ fontSize: 10, fontWeight: "700", color: statusColor }}>
              {t(getBusinessStageLabelKey(stage))}
            </Text>
          </View>
          <Text
            numberOfLines={1}
            style={{
              fontSize: 12,
              fontWeight: "700",
              color: theme.colors.foreground,
              flexShrink: 1,
            }}
          >
            {title}
          </Text>
        </Pressable>

        <View style={styles.rootBlockMetaRow}>
          {subtree && subtree.total > 0 ? (
            <View
              testID={`bot-flow-root-block-progress-${rootTaskId}`}
              style={[styles.miniPill, { borderColor: theme.colors.border }]}
            >
              <Text style={{ fontSize: 10, color: theme.colors.foreground }}>
                {t("bots.tasksProgressSummary", {
                  done: subtree.done,
                  total: subtree.effectiveTotal,
                  execDone: execTotals.done,
                  execTotal: execTotals.total,
                })}
              </Text>
            </View>
          ) : null}
          <Text numberOfLines={1} style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
            {t("botGraph.flowRootBlockSummary", {
              active: activeCount,
              blocked: blockedCount,
              pending: pendingConfirmCount,
            })}
          </Text>
          <Pressable
            testID={`bot-flow-root-block-remove-${rootTaskId}`}
            accessibilityRole="button"
            accessibilityLabel={t("botGraph.flowRootBlockRemoveA11y")}
            hitSlop={4}
            onPress={() => handleRemoveRoot(rootTaskId)}
            style={[
              styles.rootBlockRemoveBtn,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <Icon name="X" size={11} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
      </View>
    );
  };

  const renderTaskCardContent = (task: BotGraphTaskFlowNode) => {
    const taskStage = deriveTaskFlowBusinessStage({
      status: task.status,
      driftState: task.driftState,
    });
    const statusColor = getBusinessStageTone(taskStage, theme);
    const isTerminal = isBotTaskTerminalStatus(task.status);
    const hasPendingPerm =
      !isTerminal && task.mountedAgents.some((a) => a.pendingPermissions.length > 0);
    const isDriftAlert = !isTerminal && task.driftState === "needs_review";
    const isPendingConfirm = !isTerminal && task.driftState === "pending_confirm";
    const pendingRollup = isSubtreePendingRollup(task);

    const executorKind: BotTaskExecutorKind = task.executorKind ?? "self";
    const executorMeta = getExecutorMeta(executorKind);
    const delegationRunCount = task.delegationRunCount ?? 0;
    const reopenCount = task.reopenCount ?? 0;
    const depthLimitReached = Boolean(
      task.delegationDepthLimitReached || (task.delegationDepth ?? 0) >= 2,
    );

    const progress = task.progress;
    const subtree = progress?.subtree;
    const execTotals = computeExecutionTotals(progress?.execution, task.status);
    const hasSubtree = Boolean(subtree && subtree.total > 0);
    const hasChecklist = Boolean(progress?.self && progress.self.acceptanceTotal > 0);
    const linkedThreads = task.linkedThreads ?? [];
    const primaryThread =
      linkedThreads.length > 0
        ? (linkedThreads.find((th) => th.relation === "source") ?? linkedThreads[0]!)
        : null;
    const extraThreadCount = Math.max(0, linkedThreads.length - 1);

    const metaSegments: Array<{
      key: string;
      testID?: string;
      text: string;
      color?: string;
    }> = [
      { key: "owner", text: task.ownerBotName },
      { key: "duration", text: formatTaskDurationCompact(task.durationMs) },
    ];
    if (hasSubtree && subtree) {
      metaSegments.push({
        key: "progress",
        testID: `bot-flow-progress-${task.taskId}`,
        text: t("bots.tasksProgressSummary", {
          done: subtree.done,
          total: subtree.effectiveTotal,
          execDone: execTotals.done,
          execTotal: execTotals.total,
        }),
      });
    } else if (hasChecklist && progress) {
      metaSegments.push({
        key: "progress",
        testID: `bot-flow-progress-${task.taskId}`,
        text: t("bots.tasksChecklistProgress", {
          done: progress.self.acceptanceDone,
          total: progress.self.acceptanceTotal,
        }),
      });
    }
    metaSegments.push({
      key: "executor",
      testID: `bot-flow-executor-${task.taskId}`,
      text: t(executorMeta.labelKey),
    });
    if (delegationRunCount > 0) {
      metaSegments.push({
        key: "runs",
        testID: `bot-flow-delegation-runs-${task.taskId}`,
        text: translateCount(
          t,
          delegationRunCount,
          "bots.tasksDelegationRunCountBadgeOne",
          "bots.tasksDelegationRunCountBadge",
        ),
      });
    }
    if (reopenCount > 0) {
      metaSegments.push({
        key: "reopen",
        testID: `bot-flow-reopen-count-${task.taskId}`,
        text: t("bots.tasksReopenHistoryCount", { count: reopenCount }),
        color: theme.colors.statusWarning,
      });
    }
    if (depthLimitReached) {
      metaSegments.push({
        key: "depth",
        testID: `bot-flow-depth-limit-${task.taskId}`,
        text: t("botGraph.flowDepthLimitShort"),
        color: theme.colors.statusWarning,
      });
    }
    if (isPendingConfirm) {
      metaSegments.push({
        key: "pending",
        testID: `bot-flow-pending-confirm-${task.taskId}`,
        text: pendingRollup
          ? t("botGraph.subtreePendingConfirmBadge")
          : t("botGraph.pendingConfirmBadge"),
      });
    }
    if (primaryThread) {
      metaSegments.push({
        key: "thread",
        testID: `bot-flow-thread-pill-${task.taskId}`,
        text: `${primaryThread.title}${extraThreadCount > 0 ? ` +${extraThreadCount}` : ""}`,
        color:
          primaryThread.lifecycleState === "ready_to_archive"
            ? theme.colors.statusWarning
            : undefined,
      });
    }

    const hasSubtreeGenericBlock = Boolean(
      subtree && subtree.blocked > 0 && subtree.blockedReasons.length === 0,
    );
    const hasBlockerIndicator = Boolean(
      task.blockedReason || hasSubtreeGenericBlock || task.unmetDependencies.length > 0,
    );

    let progressBarNode: React.ReactNode;
    if (hasSubtree && subtree) {
      progressBarNode = (
        <View style={styles.dualTrackRow}>
          <View style={[styles.progressTrack, { backgroundColor: theme.colors.surface2 }]}>
            <View
              style={[
                styles.progressFill,
                {
                  width: `${getRatioPct(subtree.done, subtree.effectiveTotal)}%`,
                  backgroundColor:
                    subtree.blocked > 0 ? theme.colors.statusDanger : theme.colors.statusSuccess,
                },
              ]}
            />
          </View>
          <View style={[styles.progressTrack, { backgroundColor: theme.colors.surface2 }]}>
            <View
              style={[
                styles.progressFill,
                {
                  width: `${getRatioPct(execTotals.done, execTotals.total)}%`,
                  backgroundColor:
                    execTotals.failed > 0 ? theme.colors.statusDanger : theme.colors.accent,
                },
              ]}
            />
          </View>
        </View>
      );
    } else if (hasChecklist && progress) {
      progressBarNode = (
        <View style={[styles.progressTrack, { backgroundColor: theme.colors.surface2 }]}>
          <View
            style={[
              styles.progressFill,
              {
                width: `${getRatioPct(progress.self.acceptanceDone, progress.self.acceptanceTotal)}%`,
                backgroundColor: theme.colors.accent,
              },
            ]}
          />
        </View>
      );
    } else {
      progressBarNode = (
        <View
          testID={`bot-flow-progress-${task.taskId}`}
          style={[styles.progressTrackThin, { backgroundColor: theme.colors.surface2 }]}
        >
          <View
            style={[
              styles.progressFill,
              {
                width: `${resolveStatusFallbackPct(task.status)}%`,
                backgroundColor: statusColor,
              },
            ]}
          />
        </View>
      );
    }

    return (
      <>
        <Pressable
          testID={`bot-flow-node-${task.taskId}`}
          accessibilityRole="button"
          onPress={() => onSelectTask(task)}
          style={styles.cardBodyPressable}
        >
          {/* Layer 1: Title + status badge + explicit alert header badge */}
          <View testID={`bot-flow-card-layer1-${task.taskId}`} style={styles.cardHeader}>
            <Text
              numberOfLines={isWideCanvas ? 1 : 2}
              style={{
                fontSize: 12,
                lineHeight: 17,
                fontWeight: "600",
                color: theme.colors.foreground,
                flex: 1,
                minWidth: 0,
              }}
            >
              {task.title}
            </Text>
            <View style={styles.headerBadgesRow}>
              <View
                testID={`bot-flow-stage-${task.taskId}`}
                style={[
                  styles.statusBadge,
                  {
                    backgroundColor: withColorAlpha(statusColor, 0.1),
                    borderColor: withColorAlpha(statusColor, 0.35),
                  },
                ]}
              >
                <Text style={{ fontSize: 10, fontWeight: "700", color: statusColor }}>
                  {t(getBusinessStageLabelKey(taskStage))}
                </Text>
              </View>
              {hasPendingPerm ? (
                <View
                  testID={`bot-flow-header-pending-approval-${task.taskId}`}
                  style={[
                    styles.headerAlertBadge,
                    { backgroundColor: withColorAlpha(theme.colors.statusDanger, 0.12) },
                  ]}
                >
                  <Text
                    style={{ fontSize: 10, fontWeight: "700", color: theme.colors.statusDanger }}
                  >
                    {t("botGraph.flowPendingApprovalBadge")}
                  </Text>
                </View>
              ) : null}
              {isDriftAlert ? (
                <View
                  testID={`bot-flow-header-needs-review-${task.taskId}`}
                  style={[
                    styles.headerAlertBadge,
                    { backgroundColor: withColorAlpha(theme.colors.statusDanger, 0.12) },
                  ]}
                >
                  <Text
                    style={{ fontSize: 10, fontWeight: "700", color: theme.colors.statusDanger }}
                  >
                    {t("botGraph.flowNeedsReviewBadge")}
                  </Text>
                </View>
              ) : null}
            </View>
          </View>

          {/* Layer 2: Single-line middot-separated metadata + slim progress track */}
          <View testID={`bot-flow-card-layer2-${task.taskId}`} style={styles.layer2Wrap}>
            <Text
              numberOfLines={1}
              style={[styles.metaLine, { color: theme.colors.foregroundMuted }]}
            >
              {metaSegments.map((seg, idx) => (
                <Text
                  key={seg.key}
                  testID={seg.testID}
                  style={seg.color ? { color: seg.color } : undefined}
                >
                  {`${idx > 0 ? " · " : ""}${seg.text}`}
                </Text>
              ))}
            </Text>
            {progressBarNode}
          </View>
        </Pressable>

        {/* Layer 3: Blocker indicator + jump action */}
        <View testID={`bot-flow-card-layer3-${task.taskId}`} style={styles.cardFooterRow}>
          <View style={styles.footerLeftSlot}>
            {task.blockedReason ? (
              <View style={styles.blockerInline}>
                <Icon name="AlertTriangle" size={10} color={theme.colors.statusDanger} />
                <Text
                  numberOfLines={1}
                  style={{ fontSize: 10, color: theme.colors.statusDanger, flexShrink: 1 }}
                >
                  {task.blockedReason}
                </Text>
              </View>
            ) : null}
            {!task.blockedReason && hasSubtreeGenericBlock ? (
              <View testID={`bot-flow-subtree-blocked-${task.taskId}`} style={styles.blockerInline}>
                <Icon name="AlertTriangle" size={10} color={theme.colors.statusDanger} />
                <Text
                  numberOfLines={1}
                  style={{ fontSize: 10, color: theme.colors.statusDanger, flexShrink: 1 }}
                >
                  {t("bots.tasksSubtreeBlockedCount", { count: subtree!.blocked })}
                </Text>
              </View>
            ) : null}
            {!task.blockedReason && !hasSubtreeGenericBlock && task.unmetDependencies.length > 0 ? (
              <View style={styles.blockerInline}>
                <Icon name="Clock" size={10} color={theme.colors.statusWarning} />
                <Text
                  numberOfLines={1}
                  style={{ fontSize: 10, color: theme.colors.statusWarning, flexShrink: 1 }}
                >
                  {t("botGraph.unmetDepsCount", { count: task.unmetDependencies.length })}
                </Text>
              </View>
            ) : null}
            {!hasBlockerIndicator
              ? task.mountedAgents.slice(0, 2).map((ag) => {
                  const matchedWs = ag.workspaceId ? workspaceById.get(ag.workspaceId) : undefined;
                  const wsLabel = matchedWs ? formatWorkspaceLabel(matchedWs) : null;
                  return (
                    <Pressable
                      key={ag.agentId}
                      accessibilityRole="button"
                      onPress={() => onSelectAgent(ag)}
                      style={[
                        styles.footerChip,
                        styles.footerAgentChip,
                        {
                          borderColor:
                            ag.pendingPermissions.length > 0
                              ? theme.colors.statusDanger
                              : theme.colors.border,
                          backgroundColor: theme.colors.surface0,
                        },
                      ]}
                    >
                      <Icon
                        name="Terminal"
                        size={10}
                        color={
                          ag.pendingPermissions.length > 0
                            ? theme.colors.statusDanger
                            : theme.colors.foregroundMuted
                        }
                      />
                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: 10,
                          color: theme.colors.foreground,
                          flexShrink: 1,
                          minWidth: 0,
                        }}
                      >
                        {ag.title}
                      </Text>
                      {wsLabel ? (
                        <Text
                          testID={`bot-flow-workspace-label-${task.taskId}`}
                          numberOfLines={1}
                          style={{
                            fontSize: 10,
                            color: theme.colors.foregroundMuted,
                            flexShrink: 1,
                            minWidth: 0,
                          }}
                        >
                          {wsLabel}
                        </Text>
                      ) : null}
                    </Pressable>
                  );
                })
              : null}
          </View>
          <Pressable
            testID={`bot-flow-locate-${task.taskId}`}
            accessibilityRole="button"
            onPress={() =>
              onLocateInTopology({
                rootTaskId: task.rootTaskId,
                rootTaskIds: [task.rootTaskId],
                nodeKey: `bot:${task.ownerBotId}`,
              })
            }
            style={[
              styles.footerChip,
              styles.locateChip,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <Icon name="GitMerge" size={10} color={theme.colors.accent} />
            <Text style={{ fontSize: 10, color: theme.colors.accent }}>
              {t("botGraph.locateAction")}
            </Text>
          </Pressable>
        </View>
      </>
    );
  };

  const renderTaskCardOuterBorder = (task: BotGraphTaskFlowNode): string => {
    const isTerminal = isBotTaskTerminalStatus(task.status);
    const isDriftAlert = !isTerminal && task.driftState === "needs_review";
    const hasPendingPerm =
      !isTerminal && task.mountedAgents.some((a) => a.pendingPermissions.length > 0);
    const isSelected = selectedTaskId === task.taskId;
    if (isSelected) {
      return theme.colors.accent;
    }
    if (isDriftAlert || hasPendingPerm || task.status === "blocked") {
      return theme.colors.statusDanger;
    }
    if (task.unmetDependencies.length > 0) {
      return theme.colors.statusWarning;
    }
    return theme.colors.border;
  };

  return (
    <View style={styles.root}>
      <View style={styles.toolbarRow}>
        <View
          testID="bot-flow-selector-group"
          style={[styles.selectorGroup, compactLayout && styles.selectorGroupCompact]}
        >
          <View style={styles.selectorMetaRow}>
            <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.foregroundMuted }}>
              {t("botGraph.flowRootSelectorLabel", { max: BOT_GRAPH_TASK_FLOW_MAX_ROOTS })}
            </Text>
            <View style={[styles.countChip, { borderColor: theme.colors.border }]}>
              <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                {t("botGraph.flowRootSelectedCount", {
                  count: effectiveSelectedRootIds.length,
                  max: BOT_GRAPH_TASK_FLOW_MAX_ROOTS,
                })}
              </Text>
            </View>
          </View>

          <ScrollView
            testID="bot-flow-root-choices-scroll"
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.rootChoicesScroll}
            contentContainerStyle={styles.rootChoicesContent}
          >
            {rootTaskChoices.map((rc) => {
              const active = selectedRootIdSet.has(rc.rootTaskId);
              const hasAlert = rc.blockedTasks > 0 || rc.driftAlertTasks > 0;
              const choiceSubtree = rc.progress?.subtree;
              const choiceRootGroup = rawRootGroupById.get(rc.rootTaskId);
              const choiceHasPendingRollup =
                (rc.subtreePendingRollupTasks ?? 0) > 0 ||
                (rc.status !== "done" &&
                  rc.status !== "cancelled" &&
                  Boolean(
                    choiceSubtree &&
                    choiceSubtree.settled &&
                    !choiceSubtree.stuck &&
                    choiceSubtree.done > 0,
                  )) ||
                Boolean(choiceRootGroup?.tasks.some((task) => isSubtreePendingRollup(task)));
              const choiceHasPendingConfirm =
                !choiceHasPendingRollup && (rc.pendingConfirmTasks ?? 0) > 0;
              let borderColor = active ? theme.colors.accent : theme.colors.border;
              if (!active && hasAlert) {
                borderColor = theme.colors.statusDanger;
              }
              let iconName: "AlertTriangle" | "Check" | "GitBranch" = "GitBranch";
              if (hasAlert) {
                iconName = "AlertTriangle";
              } else if (active) {
                iconName = "Check";
              }
              return (
                <Pressable
                  key={rc.rootTaskId}
                  testID={`bot-flow-root-choice-${rc.rootTaskId}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => handleToggleRoot(rc.rootTaskId)}
                  style={[
                    styles.rootChoicePill,
                    {
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                      borderColor,
                    },
                  ]}
                >
                  <Icon
                    name={iconName}
                    size={11}
                    color={hasAlert ? theme.colors.statusDanger : theme.colors.accent}
                  />
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: 11,
                      fontWeight: active ? "700" : "500",
                      color: theme.colors.foreground,
                      maxWidth: 180,
                    }}
                  >
                    {rc.title}
                  </Text>
                  <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                    {choiceSubtree && choiceSubtree.total > 0
                      ? `${choiceSubtree.done}/${choiceSubtree.effectiveTotal}`
                      : `(${rc.totalTasks})`}
                  </Text>
                  {choiceHasPendingRollup || choiceHasPendingConfirm ? (
                    <Text
                      testID={`bot-flow-root-choice-pending-${rc.rootTaskId}`}
                      style={{ fontSize: 10, color: theme.colors.foregroundMuted }}
                    >
                      {choiceHasPendingRollup
                        ? t("botGraph.subtreePendingConfirmBadge")
                        : t("botGraph.pendingConfirmBadge")}
                    </Text>
                  ) : null}
                </Pressable>
              );
            })}
          </ScrollView>
        </View>

        <View testID="bot-flow-toolbar-actions" style={styles.toolbarRightActions}>
          {effectiveSelectedRootIds.length > 0 ? (
            <Pressable
              testID="bot-flow-locate-roots-btn"
              accessibilityRole="button"
              onPress={() =>
                onLocateInTopology({
                  rootTaskIds: effectiveSelectedRootIds,
                  rootTaskId: effectiveSelectedRootIds[0] ?? null,
                })
              }
              style={[
                styles.toolbarActionBtn,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="GitMerge" size={12} color={theme.colors.accent} />
              <Text style={{ fontSize: 11, fontWeight: "500", color: theme.colors.accent }}>
                {t("botGraph.locateAction")}
              </Text>
            </Pressable>
          ) : null}

          <SegmentedTabs<BotGraphTaskFlowLayoutMode>
            options={layoutOptions}
            value={layoutMode}
            onChange={onChangeLayoutMode}
            theme={theme}
            compactLayout={compactLayout}
          />
        </View>
      </View>

      {showMaxRootsHint ? (
        <View
          testID="bot-flow-max-roots-hint"
          style={[
            styles.noticeBanner,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.statusWarning },
          ]}
        >
          <Icon name="Info" size={12} color={theme.colors.statusWarning} />
          <Text style={{ fontSize: 11, color: theme.colors.foreground, flex: 1 }}>
            {t("botGraph.flowMaxRootsHint", { max: BOT_GRAPH_TASK_FLOW_MAX_ROOTS })}
          </Text>
        </View>
      ) : null}

      {(flow?.truncatedTaskCount ?? 0) > 0 ? (
        <View
          testID="bot-flow-truncated-hint"
          style={[
            styles.noticeBanner,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.statusWarning },
          ]}
        >
          <Icon name="Info" size={12} color={theme.colors.statusWarning} />
          <Text style={{ fontSize: 11, color: theme.colors.foreground, flex: 1 }}>
            {t("botGraph.flowTruncatedNodesHint", { count: flow!.truncatedTaskCount! })}
          </Text>
        </View>
      ) : null}

      {activeTopologyTruncationKeys.length > 0 ? (
        <View
          testID="bot-flow-topology-truncated-hint"
          style={[
            styles.noticeBanner,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.statusWarning },
          ]}
        >
          <Icon name="AlertCircle" size={12} color={theme.colors.statusWarning} />
          <Text
            numberOfLines={2}
            style={{ fontSize: 11, color: theme.colors.statusWarning, flex: 1 }}
          >
            {`${t("botGraph.truncatedPillLabel", { count: activeTopologyTruncationKeys.length })} · ${activeTopologyTruncationKeys
              .map((key) => t(FLOW_TRUNCATION_LABEL_KEYS[key]))
              .join(" · ")}`}
          </Text>
        </View>
      ) : null}

      {isWideCanvas ? (
        <View testID="bot-flow-legend-row" style={styles.legendRow}>
          <View style={styles.legendItem}>
            <View style={[styles.legendLine, { backgroundColor: theme.colors.border }]} />
            <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
              {t("botGraph.legendParent")}
            </Text>
          </View>
          <View style={styles.legendItem}>
            <View style={[styles.legendLine, { backgroundColor: theme.colors.statusWarning }]} />
            <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
              {t("botGraph.legendDependsUnmet")}
            </Text>
          </View>
          <View style={styles.legendItem}>
            <View style={[styles.legendLine, { backgroundColor: theme.colors.statusSuccess }]} />
            <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
              {t("botGraph.legendDependsDone")}
            </Text>
          </View>
          <View style={styles.legendItem}>
            <View style={[styles.legendLine, { backgroundColor: theme.colors.accent }]} />
            <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
              {t("botGraph.legendHandoff")}
            </Text>
          </View>
          {isMultiRoot || hasCrossRootEdges ? (
            <View testID="bot-flow-cross-root-legend" style={styles.legendItem}>
              <View style={styles.legendDashedRow}>
                <View style={[styles.legendDashSeg, { backgroundColor: theme.colors.accent }]} />
                <View style={[styles.legendDashSeg, { backgroundColor: theme.colors.accent }]} />
              </View>
              <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
                {t("botGraph.flowCrossRootDepLegend")}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {loading && (!flow || flow.tasks.length === 0) ? <Loading /> : null}

      {!loading && (!flow || flow.tasks.length === 0) ? (
        <View
          testID="bot-flow-empty"
          style={[
            styles.emptyCard,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          <Icon name="GitBranch" size={20} color={theme.colors.foregroundMuted} />
          <Text style={{ fontSize: 13, fontWeight: "600", color: theme.colors.foreground }}>
            {t("botGraph.flowEmptyTitle")}
          </Text>
          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted, textAlign: "center" }}>
            {t("botGraph.flowEmptyHint")}
          </Text>
        </View>
      ) : null}

      {flow && flow.tasks.length > 0 && dagLayout ? (
        <ScrollView horizontal style={styles.canvasScroll}>
          <ScrollView style={styles.canvasScroll}>
            <View
              testID="bot-flow-canvas"
              style={{
                width: dagLayout.width,
                height: dagLayout.height,
                position: "relative",
              }}
            >
              {isMultiRoot
                ? (dagLayout.rootBlocks ?? []).map((block) =>
                    block.headerHeight > 0
                      ? renderRootBlockHeader(block.rootTaskId, {
                          absolute: true,
                          y: block.y,
                          width: dagLayout.width - 24,
                          height: block.headerHeight,
                        })
                      : null,
                  )
                : null}

              {dagLayout.swimlanes.map((sl, slIdx) => (
                <View
                  key={`lane:${slIdx}:${sl.lane.botId}`}
                  style={[
                    styles.swimlaneRow,
                    {
                      left: 12,
                      top: sl.y,
                      width: dagLayout.width - 24,
                      height: sl.height,
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.swimlaneHeader,
                      {
                        width: dagLayout.laneHeaderWidth - 16,
                        borderRightColor: theme.colors.border,
                      },
                    ]}
                  >
                    {sl.lane.avatar ? (
                      <BotAvatar
                        avatar={sl.lane.avatar}
                        avatarDataUri={sl.lane.avatarDataUri}
                        size={24}
                        scope={sl.lane.scope}
                        showBadges={false}
                        theme={theme}
                      />
                    ) : (
                      <Icon name="Bot" size={16} color={theme.colors.accent} />
                    )}
                    <Text
                      numberOfLines={2}
                      style={{
                        fontSize: 11,
                        fontWeight: "700",
                        color: theme.colors.foreground,
                        flex: 1,
                      }}
                    >
                      {sl.lane.botName}
                    </Text>
                  </View>
                </View>
              ))}

              <GraphEdgeSvgOverlay
                width={dagLayout.width}
                height={dagLayout.height}
                paths={dagLayout.edgePaths.map((ep): GraphSvgPathSpec => {
                  const isCrossRoot = crossRootEdgeKeySet.has(ep.edge.edgeKey);
                  let strokeWidth = 1.5;
                  if (isCrossRoot) {
                    strokeWidth = 2.4;
                  } else if (ep.edge.crossBot) {
                    strokeWidth = 2.1;
                  }
                  return {
                    edgeKey: ep.edge.edgeKey,
                    d: ep.d,
                    stroke: resolveFlowEdgeColor(ep.edge, theme, isCrossRoot),
                    strokeWidth,
                    dashed: ep.isDashed || (isCrossRoot && ep.edge.satisfied !== true),
                    opacity: 0.9,
                    arrowPoints: ep.arrowPoints,
                  };
                })}
              />

              {layoutCrossRootTargetLabels(
                dagLayout.edgePaths,
                crossRootEdgeKeySet,
                dagLayout.width,
                new Map(
                  dagLayout.nodeRects.map((rect) => [
                    rect.node.taskId,
                    { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
                  ]),
                ),
              ).map(({ ep, left, top }) => {
                const targetTask = taskById.get(ep.edge.toTaskId);
                const edgeColor = resolveFlowEdgeColor(ep.edge, theme, true);
                return (
                  <View
                    key={`cross-target:${ep.edge.edgeKey}`}
                    testID={`bot-flow-cross-root-target-${ep.edge.edgeKey}`}
                    pointerEvents="none"
                    style={[
                      styles.crossRootTargetLabel,
                      {
                        left,
                        top,
                        backgroundColor: theme.colors.surface0,
                        borderColor: withColorAlpha(edgeColor, 0.55),
                      },
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={{ fontSize: 10, fontWeight: "600", color: edgeColor }}
                    >
                      {`→ ${targetTask?.title ?? ep.edge.toTaskId}`}
                    </Text>
                  </View>
                );
              })}

              {dagLayout.nodeRects.map((rect) => {
                const task = rect.node;
                const borderColor = renderTaskCardOuterBorder(task);

                return (
                  <View
                    key={task.taskId}
                    testID={`bot-flow-card-frame-${task.taskId}`}
                    style={[
                      styles.absTaskCard,
                      {
                        left: rect.x,
                        top: rect.y,
                        width: rect.width,
                        height: rect.height,
                        backgroundColor: theme.colors.surface1,
                        borderColor,
                      },
                    ]}
                  >
                    {renderTaskCardContent(task)}
                  </View>
                );
              })}
            </View>
          </ScrollView>
        </ScrollView>
      ) : null}

      {flow && flow.tasks.length > 0 && !dagLayout ? (
        <ScrollView style={styles.narrowList} contentContainerStyle={styles.narrowListContent}>
          {rawRootGroups.map((group) => {
            const collapsed = isMultiRoot && isRootCollapsed(group.rootTaskId);
            const sortedTasks = [...group.tasks].sort(
              (a, b) => a.columnIndex - b.columnIndex || a.treeRowIndex - b.treeRowIndex,
            );
            const botSections = groupFlowTasksByBot(
              sortedTasks,
              group.lanes,
              t("botGraph.flowUnassignedBotLabel"),
            );
            return (
              <View key={`narrow-group:${group.rootTaskId}`} style={styles.narrowGroupWrap}>
                {isMultiRoot ? renderRootBlockHeader(group.rootTaskId, { absolute: false }) : null}
                {!collapsed
                  ? botSections.map((section) => {
                      const sectionKey = `${hostPrefix}${group.rootTaskId}:${section.botKey}`;
                      const botCollapsed = collapsedBotSections.has(sectionKey);
                      return (
                        <View
                          key={`bot-section:${sectionKey}`}
                          testID={`bot-flow-narrow-bot-section-${section.botKey}`}
                          style={styles.narrowBotSection}
                        >
                          <Pressable
                            testID={`bot-flow-narrow-bot-toggle-${section.botKey}`}
                            accessibilityRole="button"
                            accessibilityLabel={`${t("botGraph.flowBotGroupToggleA11y")}: ${section.botName}`}
                            accessibilityState={{ expanded: !botCollapsed }}
                            onPress={() => toggleBotSectionCollapsed(sectionKey)}
                            style={[
                              styles.narrowBotHeader,
                              {
                                backgroundColor: theme.colors.surface1,
                                borderColor: theme.colors.border,
                              },
                            ]}
                          >
                            <Icon
                              name={botCollapsed ? "ChevronRight" : "ChevronDown"}
                              size={13}
                              color={theme.colors.foregroundMuted}
                            />
                            {section.lane?.avatar ? (
                              <BotAvatar
                                avatar={section.lane.avatar}
                                avatarDataUri={section.lane.avatarDataUri}
                                size={20}
                                scope={section.lane.scope}
                                showBadges={false}
                                theme={theme}
                              />
                            ) : (
                              <Icon name="Bot" size={14} color={theme.colors.accent} />
                            )}
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.narrowBotHeaderName,
                                { color: theme.colors.foreground },
                              ]}
                            >
                              {section.botName}
                            </Text>
                            <View style={[styles.countChip, { borderColor: theme.colors.border }]}>
                              <Text
                                style={{
                                  fontSize: 10,
                                  color: theme.colors.foregroundMuted,
                                  fontVariant: ["tabular-nums"],
                                }}
                              >
                                {section.tasks.length}
                              </Text>
                            </View>
                          </Pressable>
                          {!botCollapsed ? (
                            <View style={styles.narrowBotTasksStack}>
                              {section.tasks.map((task) => (
                                <View
                                  key={task.taskId}
                                  testID={`bot-flow-card-frame-${task.taskId}`}
                                  style={[
                                    styles.narrowTaskCard,
                                    {
                                      backgroundColor: theme.colors.surface1,
                                      borderColor: renderTaskCardOuterBorder(task),
                                    },
                                  ]}
                                >
                                  {renderTaskCardContent(task)}
                                </View>
                              ))}
                            </View>
                          ) : null}
                        </View>
                      );
                    })
                  : null}
              </View>
            );
          })}
        </ScrollView>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    gap: 10,
  },
  toolbarRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  selectorGroup: {
    flex: 1,
    minWidth: 220,
    gap: 6,
  },
  selectorGroupCompact: {
    width: "100%",
    flexBasis: "100%",
    flexGrow: 0,
    minWidth: 0,
  },
  selectorMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  countChip: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  toolbarRightActions: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    maxWidth: "100%",
  },
  toolbarActionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  rootChoicesScroll: {
    flexGrow: 0,
    flexShrink: 1,
  },
  rootChoicesContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  rootChoicePill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  noticeBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  legendRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 12,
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
  emptyCard: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 24,
    alignItems: "center",
    gap: 8,
  },
  canvasScroll: {
    flex: 1,
  },
  rootBlockHeaderAbs: {
    position: "absolute",
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  rootBlockHeaderNarrow: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  rootBlockToggleBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 120,
  },
  rootBlockMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  rootBlockRemoveBtn: {
    borderWidth: 1,
    borderRadius: 6,
    padding: 4,
  },
  swimlaneRow: {
    position: "absolute",
    borderWidth: 1,
    borderRadius: 10,
    flexDirection: "row",
  },
  swimlaneHeader: {
    paddingHorizontal: 10,
    paddingVertical: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderRightWidth: 1,
  },
  absTaskCard: {
    position: "absolute",
    borderWidth: 1,
    borderRadius: 9,
    padding: 8,
    justifyContent: "space-between",
    gap: 8,
    overflow: "hidden",
  },
  cardBodyPressable: {
    flexGrow: 0,
    flexShrink: 1,
    gap: 6,
  },
  cardHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  headerBadgesRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 0,
  },
  statusBadge: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  headerAlertBadge: {
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  layer2Wrap: {
    gap: 5,
  },
  metaLine: {
    fontSize: 11,
  },
  crossRootTargetLabel: {
    position: "absolute",
    maxWidth: 126,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  progressWrap: {
    gap: 2,
  },
  dualTrackRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  progressTrack: {
    flex: 1,
    height: 4,
    borderRadius: 2,
    overflow: "hidden",
  },
  progressTrackThin: {
    width: "100%",
    height: 3,
    borderRadius: 2,
    overflow: "hidden",
  },
  progressFill: {
    height: "100%",
    borderRadius: 2,
  },
  pillRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 3,
  },
  miniPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    borderWidth: 1,
    borderRadius: 5,
    paddingHorizontal: 5,
    paddingVertical: 1,
    maxWidth: 136,
  },
  cardFooterRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
    paddingTop: 3,
  },
  footerLeftSlot: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    overflow: "hidden",
  },
  blockerInline: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 1,
    minWidth: 0,
  },
  footerChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  footerAgentChip: {
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "100%",
    overflow: "hidden",
  },
  locateChip: {
    flexShrink: 0,
  },
  narrowList: {
    flex: 1,
  },
  narrowListContent: {
    gap: 8,
    paddingBottom: 20,
  },
  narrowGroupWrap: {
    gap: 8,
  },
  narrowBotSection: {
    gap: 6,
  },
  narrowBotHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  narrowBotHeaderName: {
    fontSize: 12,
    fontWeight: "600",
    flex: 1,
    minWidth: 0,
  },
  narrowBotTasksStack: {
    gap: 8,
  },
  narrowTaskCard: {
    borderWidth: 1,
    borderRadius: 9,
    padding: 10,
    gap: 6,
  },
});
