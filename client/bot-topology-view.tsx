import React, { useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  computeTopologyCanvasLayout,
  computeTopologyHighlightSubgraph,
  filterTopologyEdgesByHistoryToggle,
  formatTaskDurationCompact,
  resolveThreadWaitingDurationMs,
  type BotGraphBotThreadSummary,
  type BotGraphSeverity,
  type BotGraphTopologyAgentSummary,
  type BotGraphTopologyBotNode,
  type BotGraphTopologyEdge,
  type BotGraphTopologyMemberNode,
  type BotGraphTopologyPayload,
  type BotGraphTopologyTriggerNode,
  type BotGraphTopologyWorkspaceGroup,
} from "../shared/contracts.js";
import { BotAvatar } from "./bot-avatars.js";
import type { BotGraphSelection } from "./bot-graph-detail-drawer.js";
import {
  getAgentRuntimeStatusLabelKey,
  getBotRuntimeStatusLabelKey,
} from "./bot-task-timeline-card.js";
import { openHostBotWorkbench } from "./host-registry.js";
import {
  translateCount,
  useTeamCollabTranslation,
  type TeamCollabTranslateFn,
} from "./messages.js";
import { GraphEdgeSvgOverlay, type GraphSvgPathSpec } from "./web.js";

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
  onOpenThread?(botId: string, threadId: string): void;
  onClearFocus(): void;
}

function resolveEdgeStrokeColor(
  edge: BotGraphTopologyEdge,
  theme: PluginHostProps["theme"],
): string {
  if (edge.kind === "bot_bot_history_30d") {
    return theme.colors.foregroundMuted;
  }
  if (edge.severity === "danger") {
    return theme.colors.statusDanger;
  }
  if (edge.severity === "warning") {
    return theme.colors.statusWarning;
  }
  if (edge.kind === "bot_bot_active") {
    return theme.colors.accent;
  }
  return theme.colors.border;
}

function resolveEdgeStrokeWidth(edge: BotGraphTopologyEdge): number {
  if (edge.kind === "bot_bot_active") {
    return edge.severity === "danger" ? 2.6 : 2.1;
  }
  if (edge.kind === "bot_bot_history_30d") {
    return 1.5;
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
}: BotTopologyViewProps) {
  const { t } = useTeamCollabTranslation();
  const [tier0Open, setTier0Open] = useState(true);
  const [tier1Open, setTier1Open] = useState(true);
  const [tier2Open, setTier2Open] = useState(true);
  const [expandedScopedKeys, setExpandedScopedKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const expandedBotKeys = useMemo(() => {
    const prefix = `${topology.hostId}:`;
    const scoped = new Set<string>();
    for (const key of expandedScopedKeys) {
      if (key.startsWith(prefix)) {
        scoped.add(key.slice(prefix.length));
      }
    }
    return scoped;
  }, [expandedScopedKeys, topology.hostId]);

  const handleOpenThread = (botId: string, threadId: string) => {
    if (onOpenThread) {
      onOpenThread(botId, threadId);
      return;
    }
    openHostBotWorkbench({ hostId: topology.hostId, botId, threadId });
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

  const visibleEdges = useMemo(
    () => filterTopologyEdgesByHistoryToggle(topology.edges, showHistory30d),
    [topology.edges, showHistory30d],
  );

  const focus = useMemo(
    () =>
      computeTopologyHighlightSubgraph(topology, {
        focusRootTaskId,
        focusRootTaskIds,
        focusNodeKey,
      }),
    [topology, focusRootTaskId, focusRootTaskIds, focusNodeKey],
  );

  const isWideCanvas = containerWidth >= 900;

  const canvasLayout = useMemo(
    () =>
      isWideCanvas
        ? computeTopologyCanvasLayout(topology, {
            width: Math.max(920, containerWidth - 24),
            showHistory30d,
            expandedBotKeys,
          })
        : null,
    [isWideCanvas, topology, containerWidth, showHistory30d, expandedBotKeys],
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

  const focusTargetLabel = useMemo(() => {
    const effectiveFocusRoots: string[] = [];
    const seenRoots = new Set<string>();
    const addRoot = (raw: string | null | undefined) => {
      const clean = raw?.trim() ?? "";
      if (clean && !seenRoots.has(clean)) {
        seenRoots.add(clean);
        effectiveFocusRoots.push(clean);
      }
    };
    (focusRootTaskIds ?? []).forEach((id) => addRoot(id));
    addRoot(focusRootTaskId);

    if (effectiveFocusRoots.length > 1) {
      return t("botGraph.focusMultiRootsCount", { count: effectiveFocusRoots.length });
    }
    const singleRootId = effectiveFocusRoots[0] ?? null;
    if (singleRootId) {
      const matchedRoot = topology.rootTaskChoices.find((r) => r.rootTaskId === singleRootId);
      if (matchedRoot?.title) return matchedRoot.title;
      for (const edge of topology.edges) {
        const matchedItem = edge.items.find(
          (item) => item.rootTaskId === singleRootId || item.id === singleRootId,
        );
        if (matchedItem?.title) return matchedItem.title;
      }
    }
    if (focusNodeKey) {
      const matchedBot = botByKey.get(focusNodeKey);
      if (matchedBot?.name) return matchedBot.name;
      const matchedMember = memberByKey.get(focusNodeKey);
      if (matchedMember?.name) return matchedMember.name;
      const matchedTrigger = triggerByKey.get(focusNodeKey);
      if (matchedTrigger?.label) return matchedTrigger.label;
      for (const wg of topology.workspaceGroups) {
        if (wg.nodeKey === focusNodeKey && wg.name) return wg.name;
        const activeAg = wg.activeAgents.find((ag) => ag.nodeKey === focusNodeKey);
        if (activeAg?.title) return activeAg.title;
        const archivedAg = wg.archivedAgents.find((ag) => ag.nodeKey === focusNodeKey);
        if (archivedAg?.title) return archivedAg.title;
      }
    }
    return t("botGraph.focusFallbackTarget");
  }, [
    botByKey,
    focusNodeKey,
    focusRootTaskId,
    focusRootTaskIds,
    memberByKey,
    t,
    topology.edges,
    topology.rootTaskChoices,
    topology.workspaceGroups,
    triggerByKey,
  ]);

  const nodeOpacity = (nodeKey: string): number => {
    if (!focus.active) return 1;
    return focus.highlightedNodeKeys.has(nodeKey) ? 1 : 0.3;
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

  if (
    topology.members.length === 0 &&
    topology.triggers.length === 0 &&
    topology.bots.length === 0 &&
    topology.workspaceGroups.length === 0
  ) {
    return (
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
    const botToBotEdges = visibleEdges.filter(
      (e) => e.kind === "bot_bot_active" || e.kind === "bot_bot_history_30d",
    );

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

    return (
      <ScrollView style={styles.narrowScroll} contentContainerStyle={styles.narrowContent}>
        {renderFocusBanner()}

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
                  {renderBotCardThreads(b)}
                </View>
              );
            })}

            {botToBotEdges.length > 0 ? (
              <View style={styles.connectorPillsWrap}>
                {botToBotEdges.map((edge) => {
                  const fromName =
                    botByKey.get(edge.fromNodeKey)?.shortName ??
                    botByKey.get(edge.fromNodeKey)?.name ??
                    edge.fromNodeKey;
                  const toName =
                    botByKey.get(edge.toNodeKey)?.shortName ??
                    botByKey.get(edge.toNodeKey)?.name ??
                    edge.toNodeKey;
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
                          borderStyle: edge.kind === "bot_bot_history_30d" ? "dashed" : "solid",
                        },
                      ]}
                    >
                      <Icon name="ArrowRightLeft" size={11} color={color} />
                      <Text style={{ fontSize: 11, color }}>
                        {fromName} → {toName} ({edge.count})
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}
          </View>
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
            {t("botGraph.tier2Header")} ({topology.workspaceGroups.length})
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

  const tierLabels = [
    t("botGraph.tier0Header"),
    t("botGraph.tier1Header"),
    t("botGraph.tier2Header"),
  ];

  return (
    <View style={styles.wideWrap}>
      {renderFocusBanner()}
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
                  {renderBotCardThreads(b)}
                </View>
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

            {canvasLayout.edgePaths.map((ep) => {
              const isBotEdge =
                ep.edge.kind === "bot_bot_active" || ep.edge.kind === "bot_bot_history_30d";
              if (!isBotEdge && ep.edge.count <= 1 && ep.edge.severity === "normal") {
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
});
