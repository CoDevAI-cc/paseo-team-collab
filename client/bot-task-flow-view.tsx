import React, { useMemo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  computeTaskFlowCanvasLayout,
  formatTaskDurationCompact,
  type BotGraphRootTaskChoice,
  type BotGraphTaskFlowEdge,
  type BotGraphTaskFlowLayoutMode,
  type BotGraphTaskFlowNode,
  type BotGraphTaskFlowPayload,
  type BotGraphTopologyAgentSummary,
} from "../shared/contracts.js";
import { BotAvatar } from "./bot-avatars.js";
import { getBotTaskStatusLabelKey, getBotTaskStatusTone } from "./bot-task-timeline-card.js";
import { useTeamCollabTranslation } from "./messages.js";
import { SegmentedTabs } from "./ui-primitives.js";
import { GraphEdgeSvgOverlay, type GraphSvgPathSpec } from "./web.js";

export interface BotTaskFlowViewProps {
  rootTaskChoices: readonly BotGraphRootTaskChoice[];
  selectedRootTaskId: string | null;
  flow: BotGraphTaskFlowPayload | null;
  loading: boolean;
  layoutMode: BotGraphTaskFlowLayoutMode;
  selectedTaskId: string | null;
  containerWidth: number;
  compactLayout: boolean;
  theme: PluginHostProps["theme"];
  onSelectRootTask(rootTaskId: string): void;
  onChangeLayoutMode(mode: BotGraphTaskFlowLayoutMode): void;
  onSelectTask(task: BotGraphTaskFlowNode): void;
  onLocateInTopology(params: { rootTaskId?: string | null; nodeKey?: string | null }): void;
  onSelectAgent(agent: BotGraphTopologyAgentSummary): void;
}

function resolveFlowEdgeColor(edge: BotGraphTaskFlowEdge, theme: PluginHostProps["theme"]): string {
  if (edge.kind === "depends_on") {
    return edge.satisfied ? theme.colors.statusSuccess : theme.colors.statusWarning;
  }
  if (edge.kind === "handoff") {
    return theme.colors.accent;
  }
  return edge.crossBot ? theme.colors.accent : theme.colors.border;
}

export function BotTaskFlowView({
  rootTaskChoices,
  selectedRootTaskId,
  flow,
  loading,
  layoutMode,
  selectedTaskId,
  containerWidth,
  compactLayout,
  theme,
  onSelectRootTask,
  onChangeLayoutMode,
  onSelectTask,
  onLocateInTopology,
  onSelectAgent,
}: BotTaskFlowViewProps) {
  const { t } = useTeamCollabTranslation();

  const isWideCanvas = containerWidth >= 820;

  const dagLayout = useMemo(() => {
    if (!isWideCanvas || !flow || flow.tasks.length === 0) {
      return null;
    }
    return computeTaskFlowCanvasLayout(flow, { mode: layoutMode });
  }, [isWideCanvas, flow, layoutMode]);

  const layoutOptions = useMemo(
    () => [
      { value: "swimlane" as const, label: t("botGraph.layoutSwimlane") },
      { value: "tree" as const, label: t("botGraph.layoutTree") },
    ],
    [t],
  );

  const renderTaskCardContent = (task: BotGraphTaskFlowNode) => {
    const statusColor = getBotTaskStatusTone(task.status, theme);
    const isDriftAlert = task.driftState === "needs_review";
    const isPendingConfirm = task.driftState === "pending_confirm";
    return (
      <>
        <Pressable
          testID={`bot-flow-node-${task.taskId}`}
          accessibilityRole="button"
          onPress={() => onSelectTask(task)}
          style={styles.cardBodyPressable}
        >
          <View style={styles.cardHeader}>
            <View style={[styles.statusBadge, { borderColor: statusColor }]}>
              <Text style={{ fontSize: 10, fontWeight: "700", color: statusColor }}>
                {t(getBotTaskStatusLabelKey(task.status))}
              </Text>
            </View>
            <Text
              numberOfLines={1}
              style={{ fontSize: 10, color: theme.colors.foregroundMuted, flex: 1 }}
            >
              {task.ownerBotName}
            </Text>
            <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
              {formatTaskDurationCompact(task.durationMs)}
            </Text>
          </View>

          <Text
            numberOfLines={2}
            style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground }}
          >
            {task.title}
          </Text>

          <View style={styles.pillRow}>
            {isDriftAlert ? (
              <View style={[styles.miniPill, { borderColor: theme.colors.statusDanger }]}>
                <Icon name="AlertTriangle" size={10} color={theme.colors.statusDanger} />
                <Text style={{ fontSize: 10, fontWeight: "700", color: theme.colors.statusDanger }}>
                  {t("botGraph.driftBadge")}
                </Text>
              </View>
            ) : null}
            {isPendingConfirm ? (
              <View
                testID={`bot-flow-pending-confirm-${task.taskId}`}
                style={[styles.miniPill, { borderColor: theme.colors.border }]}
              >
                <Icon name="Clock" size={10} color={theme.colors.foregroundMuted} />
                <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                  {t("botGraph.pendingConfirmBadge")}
                </Text>
              </View>
            ) : null}
            {task.blockedReason ? (
              <View style={[styles.miniPill, { borderColor: theme.colors.statusDanger }]}>
                <Text numberOfLines={1} style={{ fontSize: 10, color: theme.colors.statusDanger }}>
                  {task.blockedReason}
                </Text>
              </View>
            ) : null}
            {task.unmetDependencies.length > 0 ? (
              <View style={[styles.miniPill, { borderColor: theme.colors.statusWarning }]}>
                <Text style={{ fontSize: 10, color: theme.colors.statusWarning }}>
                  {t("botGraph.unmetDepsCount", { count: task.unmetDependencies.length })}
                </Text>
              </View>
            ) : null}
            {task.deliverables.length > 0 ? (
              <View style={[styles.miniPill, { borderColor: theme.colors.accent }]}>
                <Icon name="FileText" size={10} color={theme.colors.accent} />
                <Text style={{ fontSize: 10, color: theme.colors.accent }}>
                  {task.deliverables.length}
                </Text>
              </View>
            ) : null}
            {(() => {
              const linkedThreads = task.linkedThreads ?? [];
              if (linkedThreads.length === 0) return null;
              const primaryThread =
                linkedThreads.find((th) => th.relation === "source") ?? linkedThreads[0]!;
              const extraCount = linkedThreads.length - 1;
              let threadPillBorder = theme.colors.border;
              let threadPillColor = theme.colors.foreground;
              if (primaryThread.lifecycleState === "ready_to_archive") {
                threadPillBorder = theme.colors.statusWarning;
                threadPillColor = theme.colors.statusWarning;
              } else if (primaryThread.lifecycleState === "archived") {
                threadPillColor = theme.colors.foregroundMuted;
              }
              return (
                <View
                  testID={`bot-flow-thread-pill-${task.taskId}`}
                  style={[styles.miniPill, { borderColor: threadPillBorder }]}
                >
                  <Icon name="MessageSquare" size={10} color={threadPillColor} />
                  <Text
                    numberOfLines={1}
                    style={{ fontSize: 10, color: threadPillColor, flexShrink: 1 }}
                  >
                    {primaryThread.title}
                  </Text>
                  {extraCount > 0 ? (
                    <Text style={{ fontSize: 10, color: threadPillColor, flexShrink: 0 }}>
                      {`+${extraCount}`}
                    </Text>
                  ) : null}
                </View>
              );
            })()}
          </View>
        </Pressable>

        <View style={styles.cardFooterRow}>
          {task.mountedAgents.slice(0, 2).map((ag) => (
            <Pressable
              key={ag.agentId}
              accessibilityRole="button"
              onPress={() => onSelectAgent(ag)}
              style={[
                styles.footerChip,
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
                style={{ fontSize: 10, color: theme.colors.foreground, maxWidth: 88 }}
              >
                {ag.title}
              </Text>
            </Pressable>
          ))}
          <Pressable
            testID={`bot-flow-locate-${task.taskId}`}
            accessibilityRole="button"
            onPress={() =>
              onLocateInTopology({
                rootTaskId: flow?.rootTaskId ?? task.rootTaskId,
                nodeKey: `bot:${task.ownerBotId}`,
              })
            }
            style={[
              styles.footerChip,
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

  return (
    <View style={styles.root}>
      <View style={styles.toolbarRow}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.rootChoicesScroll}
          contentContainerStyle={styles.rootChoicesContent}
        >
          {rootTaskChoices.map((rc) => {
            const active = rc.rootTaskId === selectedRootTaskId;
            const hasAlert = rc.blockedTasks > 0 || rc.driftAlertTasks > 0;
            let borderColor = active ? theme.colors.accent : theme.colors.border;
            if (!active && hasAlert) {
              borderColor = theme.colors.statusDanger;
            }
            return (
              <Pressable
                key={rc.rootTaskId}
                testID={`bot-flow-root-choice-${rc.rootTaskId}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => onSelectRootTask(rc.rootTaskId)}
                style={[
                  styles.rootChoicePill,
                  {
                    backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                    borderColor,
                  },
                ]}
              >
                <Icon
                  name={hasAlert ? "AlertTriangle" : "GitBranch"}
                  size={11}
                  color={hasAlert ? theme.colors.statusDanger : theme.colors.accent}
                />
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: 11,
                    fontWeight: active ? "700" : "500",
                    color: theme.colors.foreground,
                    maxWidth: 200,
                  }}
                >
                  {rc.title}
                </Text>
                <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                  ({rc.totalTasks})
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>

        <SegmentedTabs<BotGraphTaskFlowLayoutMode>
          options={layoutOptions}
          value={layoutMode}
          onChange={onChangeLayoutMode}
          theme={theme}
          compactLayout={compactLayout}
        />
      </View>

      <View style={styles.legendRow}>
        <View style={styles.legendItem}>
          <View style={[styles.legendLine, { backgroundColor: theme.colors.border }]} />
          <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
            {t("botGraph.legendParent")}
          </Text>
        </View>
        <View style={styles.legendItem}>
          <View style={[styles.legendLine, { backgroundColor: theme.colors.statusWarning }]} />
          <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
            {t("botGraph.legendDependsUnmet")}
          </Text>
        </View>
        <View style={styles.legendItem}>
          <View style={[styles.legendLine, { backgroundColor: theme.colors.statusSuccess }]} />
          <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
            {t("botGraph.legendDependsDone")}
          </Text>
        </View>
        <View style={styles.legendItem}>
          <View style={[styles.legendLine, { backgroundColor: theme.colors.accent }]} />
          <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
            {t("botGraph.legendHandoff")}
          </Text>
        </View>
      </View>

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
              {dagLayout.swimlanes.map((sl) => (
                <View
                  key={`lane:${sl.lane.botId}`}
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
                paths={dagLayout.edgePaths.map(
                  (ep): GraphSvgPathSpec => ({
                    edgeKey: ep.edge.edgeKey,
                    d: ep.d,
                    stroke: resolveFlowEdgeColor(ep.edge, theme),
                    strokeWidth: ep.edge.crossBot ? 2.1 : 1.5,
                    dashed: ep.isDashed,
                    opacity: 0.9,
                    arrowPoints: ep.arrowPoints,
                  }),
                )}
              />

              {dagLayout.nodeRects.map((rect) => {
                const task = rect.node;
                const isDriftAlert = task.driftState === "needs_review";
                const hasPendingPerm = task.mountedAgents.some(
                  (a) => a.pendingPermissions.length > 0,
                );
                const isSelected = selectedTaskId === task.taskId;
                let borderColor = theme.colors.border;
                if (isSelected) {
                  borderColor = theme.colors.accent;
                } else if (isDriftAlert || hasPendingPerm || task.status === "blocked") {
                  borderColor = theme.colors.statusDanger;
                } else if (task.unmetDependencies.length > 0) {
                  borderColor = theme.colors.statusWarning;
                }

                return (
                  <View
                    key={task.taskId}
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
          {[...flow.tasks]
            .sort((a, b) => a.columnIndex - b.columnIndex || a.treeRowIndex - b.treeRowIndex)
            .map((task) => {
              const isDriftAlert = task.driftState === "needs_review";
              const hasPendingPerm = task.mountedAgents.some(
                (a) => a.pendingPermissions.length > 0,
              );
              const isSelected = selectedTaskId === task.taskId;
              let borderColor = theme.colors.border;
              if (isSelected) {
                borderColor = theme.colors.accent;
              } else if (isDriftAlert || hasPendingPerm || task.status === "blocked") {
                borderColor = theme.colors.statusDanger;
              }
              return (
                <View
                  key={task.taskId}
                  style={[
                    styles.narrowTaskCard,
                    { backgroundColor: theme.colors.surface1, borderColor },
                  ]}
                >
                  {renderTaskCardContent(task)}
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
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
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
    padding: 9,
    justifyContent: "space-between",
  },
  cardBodyPressable: {
    flex: 1,
    gap: 5,
  },
  cardHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  statusBadge: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  pillRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 4,
  },
  miniPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    borderWidth: 1,
    borderRadius: 5,
    paddingHorizontal: 5,
    paddingVertical: 1,
    maxWidth: 140,
  },
  cardFooterRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 5,
    paddingTop: 4,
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
  narrowList: {
    flex: 1,
  },
  narrowListContent: {
    gap: 8,
    paddingBottom: 20,
  },
  narrowTaskCard: {
    borderWidth: 1,
    borderRadius: 9,
    padding: 10,
    gap: 6,
  },
});
