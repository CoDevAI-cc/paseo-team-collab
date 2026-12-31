import React, { useCallback, useMemo, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import {
  dedupeCrossKindEdgeItems,
  type BotGraphTopologyBotNode,
  type BotGraphTopologyEdge,
  type BotGraphTopologyMemberNode,
  type BotGraphTopologyPayload,
} from "../shared/contracts.js";
import { withColorAlpha } from "./appearance.js";
import { BotAvatar } from "./bot-avatars.js";
import {
  buildStackedBarSegments,
  classifyBotStatusBucket,
  computeEcosystemGalaxyLayout,
  computeMergedEdgeCount,
  resolveBucketBorderColor,
  resolveBucketColor,
  resolveBucketSoftColor,
  type CommandCenterGroupBy,
  type CommandCenterGroupEntry,
  type CommandCenterProgressCounts,
  type CommandCenterStatusBucket,
  type EcoEdgeSpec,
} from "./bot-command-center-model.js";
import {
  resolveBotAvatarThemeAccent,
  resolveOwnerCenterRingTokens,
  type CommandCenterPalette,
} from "./bot-command-center-theme.js";
import type { BotGraphSelection } from "./bot-graph-detail-drawer.js";
import {
  computeHistoryCountsByBot,
  computeLiveBotCornerBadges,
  formatOutgoingSummaryLabel,
  getBotDisplayShortLabel,
  sanitizeLiveText,
} from "./bot-graph-live-model.js";
import {
  translateCount,
  useTeamCollabTranslation,
  type TeamCollabTranslateFn,
} from "./messages.js";
import {
  CommandCenterEcoSvgLayer,
  type CommandCenterEcoSvgClusterSpec,
  type CommandCenterEcoSvgEdgeSpec,
  type CommandCenterEcoSvgRingSpec,
  type CommandCenterEcoSvgSatelliteSpec,
} from "./web.js";

export type EcoViewMode = "map" | "list";

export const ECO_NARROW_BREAKPOINT = 640;
export const ECO_DESKTOP_MIN_SCALE = 0.68;
export const ECO_MOBILE_MIN_SCALE = 0.24;

export const ECO_DESKTOP_MAX_UPSCALE = 1.24;

export interface ComputeEcoFitScaleInput {
  platformOs: string;
  containerWidth: number;
  availableHeight?: number;
  canvasWidth: number;
  canvasHeight: number;
  groupBy: CommandCenterGroupBy;
  contentWidth?: number;
  contentHeight?: number;
  maxScale?: number;
}

/**
 * Uniform fit-to-view scale shared by SVG backdrop and HTML nodes on Web.
 * - Native (`ios`/`android`) always returns `1` (native renders `CommandCenterEcoListView`).
 * - Web narrow viewports (`< 640px`) relax the minimum floor to `0.24` so the full canvas fits
 *   without right-half clipping.
 * - Web desktop/tablet (`>= 640px`) preserves the `0.68` floor and exact frame-1 formula when
 *   called with default `maxScale = 1`. Sparse content callers may pass `contentWidth` /
 *   `contentHeight` and `maxScale` (up to `ECO_DESKTOP_MAX_UPSCALE`) to center and gently zoom in.
 */
export function computeEcoFitScale({
  platformOs,
  containerWidth,
  availableHeight = 0,
  canvasWidth,
  canvasHeight,
  groupBy,
  contentWidth,
  contentHeight,
  maxScale = 1,
}: ComputeEcoFitScaleInput): number {
  if (platformOs !== "web") {
    return 1;
  }
  const isNarrowWeb = Number.isFinite(containerWidth) && containerWidth < ECO_NARROW_BREAKPOINT;
  const rawContainerW =
    Number.isFinite(containerWidth) && containerWidth > 0 ? containerWidth : 1260;
  const safeContainerW = Math.max(isNarrowWeb ? 240 : 320, rawContainerW - 6);
  const safeCanvasW = Number.isFinite(canvasWidth) && canvasWidth > 0 ? canvasWidth : 1;
  const safeCanvasH = Number.isFinite(canvasHeight) && canvasHeight > 0 ? canvasHeight : 1;
  const fitW =
    contentWidth !== undefined && Number.isFinite(contentWidth) && contentWidth > 0
      ? contentWidth
      : safeCanvasW;
  const fitH =
    contentHeight !== undefined && Number.isFinite(contentHeight) && contentHeight > 0
      ? contentHeight
      : safeCanvasH;
  const safeMaxScale = Number.isFinite(maxScale) && maxScale > 0 ? maxScale : 1;
  const effectiveMax = isNarrowWeb
    ? 1
    : Math.max(1, Math.min(ECO_DESKTOP_MAX_UPSCALE, safeMaxScale));
  const safeAvailableH =
    Number.isFinite(availableHeight) && availableHeight > 0 ? availableHeight : 0;
  const widthScale = Math.min(effectiveMax, safeContainerW / fitW);
  let heightScale = effectiveMax;
  if (safeAvailableH > 120) {
    heightScale = Math.min(effectiveMax, (safeAvailableH - 16) / fitH);
  } else if (safeContainerW >= 960) {
    // Frame-1 conservative cap before onLayout reports stage height (keeps scaledH <= 580px at 1440×900)
    if (effectiveMax > 1) {
      heightScale = Math.min(effectiveMax, 580 / fitH);
    } else {
      heightScale = groupBy === "project" ? 0.74 : 0.78;
    }
  }
  const minScale = isNarrowWeb ? ECO_MOBILE_MIN_SCALE : ECO_DESKTOP_MIN_SCALE;
  const result = Math.max(minScale, Math.min(effectiveMax, widthScale, heightScale));
  return Number.isFinite(result) ? result : 1;
}

export interface CommandCenterEcoListViewProps {
  topology: BotGraphTopologyPayload;
  visibleBots: readonly BotGraphTopologyBotNode[];
  groups: readonly CommandCenterGroupEntry[];
  groupBy: CommandCenterGroupBy;
  show30dOverlay?: boolean;
  historyCountsByBot?: ReadonlyMap<string, number>;
  selectedKey: string | null;
  compactPadding?: boolean;
  palette: CommandCenterPalette;
  theme: PluginHostProps["theme"];
  onSelect(selection: BotGraphSelection): void;
  onOpenBotSchedules(bot: BotGraphTopologyBotNode): void;
  onOpenBotBlockedTasks?(bot: BotGraphTopologyBotNode): void;
}

export interface BotCommandCenterEcoViewProps {
  topology: BotGraphTopologyPayload;
  extraEdges?: readonly BotGraphTopologyEdge[];
  visibleBots: readonly BotGraphTopologyBotNode[];
  groups: readonly CommandCenterGroupEntry[];
  groupBy: CommandCenterGroupBy;
  show30dOverlay: boolean;
  motionEnabled: boolean;
  ecoViewMode?: EcoViewMode;
  onChangeEcoViewMode?(next: EcoViewMode): void;
  selectedKey: string | null;
  containerWidth: number;
  availableHeight?: number;
  palette: CommandCenterPalette;
  theme: PluginHostProps["theme"];
  onSelect(selection: BotGraphSelection): void;
  onOpenBotSchedules(bot: BotGraphTopologyBotNode): void;
  onOpenBotBlockedTasks?(bot: BotGraphTopologyBotNode): void;
}

function synthesizeEdge(ep: EcoEdgeSpec): BotGraphTopologyEdge {
  if (ep.sourceEdges.length === 1) {
    return ep.sourceEdges[0]!;
  }
  const deduped = dedupeCrossKindEdgeItems(ep.sourceEdges);
  const mergedRoots = Array.from(
    new Set([...ep.sourceEdges.flatMap((se) => se.rootTaskIds), ...deduped.dedupedTaskIds]),
  );
  const count = computeMergedEdgeCount(ep.sourceEdges, deduped.dedupedCount);
  return {
    edgeKey: ep.edgeKey,
    kind: ep.sourceEdges[0]?.kind ?? "delegation",
    layer: ep.isHistory ? "history_30d" : "active",
    fromNodeKey: ep.fromNodeKey,
    toNodeKey: ep.toNodeKey,
    count,
    dedupedTaskCount: deduped.dedupedTaskCount,
    dedupedCount: deduped.dedupedCount,
    severity: ep.isBlocked ? "danger" : "normal",
    rootTaskIds: mergedRoots,
    items: [...deduped.items],
  };
}

function buildStatusLabel(bucket: CommandCenterStatusBucket, t: TeamCollabTranslateFn): string {
  if (bucket === "bad") return t("botGraph.ccBucketBlocked");
  if (bucket === "warn") return t("botGraph.ccBucketPending");
  if (bucket === "run") return t("botGraph.ccBucketRunning");
  return t("botGraph.ccBucketSettled");
}

function resolveBotBadgeLabel(bot: BotGraphTopologyBotNode, t: TeamCollabTranslateFn): string {
  const blockedCount = Math.max(0, bot.outgoingSummary?.blockedCount ?? 0);
  const needsReply = Math.max(bot.needsReplyThreadCount ?? 0, bot.status === "needs_input" ? 1 : 0);
  const waitingPerm = Math.max(
    bot.waitingPermissionCount,
    bot.status === "waiting_permission" ? 1 : 0,
  );
  const blockedByCallee = Math.max(0, bot.blockedByCalleeCount ?? 0);
  const delegationWaiting = Math.max(
    bot.delegationWaitingCount ?? 0,
    bot.status === "delegation_waiting" ? 1 : 0,
  );

  if (blockedCount > 0 || bot.status === "error" || bot.driftAlertTaskCount > 0) {
    const count = Math.max(1, blockedCount || bot.driftAlertTaskCount);
    return t("botGraph.ccBotBlockedCount", { count });
  }
  if (waitingPerm > 0) {
    return t("botGraph.ccBotApprovalCount", { count: waitingPerm });
  }
  if (needsReply > 0) {
    return t("botGraph.ccBotReplyCount", { count: needsReply });
  }
  if (blockedByCallee > 0) {
    return t("botGraph.blockedByCalleeCount", { count: blockedByCallee });
  }
  if (delegationWaiting > 0) {
    return t("botGraph.runtimeStatusDelegationWaiting");
  }
  if (bot.status === "running") {
    return t("botGraph.ccBotRunning");
  }
  return t("botGraph.ccBotIdle");
}

function webButtonProps(ariaLabel: string, onPress: () => void): Record<string, unknown> {
  if (Platform.OS !== "web") {
    return {};
  }
  return {
    tabIndex: 0,
    "aria-label": ariaLabel,
    onKeyDown: (ev: { key?: string; preventDefault?: () => void }) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault?.();
        onPress();
      }
    },
  };
}

function EcoStackedBar({
  counts,
  palette,
  height = 4,
}: {
  counts: CommandCenterProgressCounts;
  palette: CommandCenterPalette;
  height?: number;
}) {
  const segments = buildStackedBarSegments(counts, palette);
  return (
    <View
      style={[
        styles.listStackedTrack,
        {
          height,
          borderRadius: Math.ceil(height / 2),
          backgroundColor: withColorAlpha(palette.borderStrong, palette.isDark ? 0.5 : 0.36),
        },
      ]}
    >
      {segments.map((seg) => (
        <View
          key={seg.bucket}
          style={{
            flex: seg.count,
            height: "100%",
            backgroundColor: seg.color,
          }}
        />
      ))}
    </View>
  );
}

/**
 * Pure React Native grouped card list for Ecosystem view (native default + Web narrow `< 640px`).
 * Renders `Command (Owner + Bots)` and `Group -> Workspace -> Agents` with real `BotAvatar`,
 * status dots, progress bars, schedule pills, and full drawer/schedule/blocked callbacks.
 */
export function CommandCenterEcoListView({
  topology,
  visibleBots,
  groups,
  groupBy,
  show30dOverlay = false,
  historyCountsByBot,
  selectedKey,
  compactPadding = false,
  palette,
  theme,
  onSelect,
  onOpenBotSchedules,
  onOpenBotBlockedTasks,
}: CommandCenterEcoListViewProps) {
  const { t } = useTeamCollabTranslation();
  const owner = topology.members[0] ?? null;
  const totalAgents = useMemo(() => groups.reduce((sum, g) => sum + g.counts.total, 0), [groups]);
  const settledAgents = useMemo(() => groups.reduce((sum, g) => sum + g.counts.ok, 0), [groups]);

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

  const visibleActiveBots = useMemo(
    () => visibleBots.filter((b) => b.hidden !== true),
    [visibleBots],
  );

  if (visibleActiveBots.length === 0 && groups.length === 0) {
    return (
      <View
        testID="cc-eco-list-empty"
        style={[
          styles.listEmptyCard,
          { backgroundColor: palette.surface1, borderColor: palette.border },
        ]}
      >
        <Text style={[styles.listEmptyText, { color: palette.textMuted }]}>
          {t("botGraph.ccEcoListEmpty")}
        </Text>
      </View>
    );
  }

  return (
    <View
      testID="cc-eco-list-view"
      style={[
        styles.listRoot,
        compactPadding && styles.listRootCompact,
        { backgroundColor: palette.bg },
      ]}
    >
      {owner || visibleActiveBots.length > 0 ? (
        <View
          testID="cc-eco-list-command-section"
          style={[
            styles.listSectionCard,
            compactPadding && styles.listSectionCardCompact,
            { backgroundColor: palette.surface1, borderColor: palette.border },
          ]}
        >
          <View style={styles.listSectionHead}>
            <Text style={[styles.listSectionTitle, { color: palette.textMuted }]}>
              {t("botGraph.ccEcoListCommandTitle")}
            </Text>
            {owner ? (
              <Pressable
                testID={`cc-eco-list-owner-${owner.memberId}`}
                accessibilityRole="button"
                accessibilityLabel={t("botGraph.ccOwnerAriaLabel", {
                  name: sanitizeLiveText(owner.name) || owner.memberId,
                  done: settledAgents,
                  total: totalAgents,
                })}
                onPress={() => onSelect({ kind: "member", member: owner })}
                style={[
                  styles.listOwnerChip,
                  {
                    backgroundColor:
                      selectedKey === owner.nodeKey ? palette.accentSoft : palette.surface2,
                    borderColor:
                      selectedKey === owner.nodeKey ? palette.accentBorder : palette.border,
                  },
                ]}
              >
                <Icon name="User" size={11} color={palette.textSecondary} />
                <Text numberOfLines={1} style={[styles.listOwnerName, { color: palette.text }]}>
                  {sanitizeLiveText(owner.name) || owner.memberId}
                </Text>
                <Text style={[styles.listOwnerRatio, { color: palette.textMuted }]}>
                  {t("botGraph.ccOwnerAgentsRatio", { done: settledAgents, total: totalAgents })}
                </Text>
              </Pressable>
            ) : null}
          </View>

          <View style={styles.listBotsStack}>
            {visibleActiveBots.map((bot) => {
              const bucket = classifyBotStatusBucket(bot);
              const bucketColor = resolveBucketColor(bucket, palette);
              const shortLabel = getBotDisplayShortLabel(bot);
              const badgeLabel = resolveBotBadgeLabel(bot, t);
              const blockedCount = Math.max(0, bot.outgoingSummary?.blockedCount ?? 0);
              const corners = computeLiveBotCornerBadges({
                bot,
                historyCount: 0,
                referenceIso: topology.generatedAt,
              });
              let scheduleBadgeText: string | null = null;
              if (corners.firstScheduleTime) {
                scheduleBadgeText =
                  corners.extraScheduleCount > 0
                    ? `${corners.firstScheduleTime} (${t("botGraph.liveScheduleMoreCount", { count: corners.extraScheduleCount })})`
                    : corners.firstScheduleTime;
              }
              const outLabel =
                blockedCount === 0
                  ? formatOutgoingSummaryLabel(bot.outgoingSummary, outgoingFormatters)
                  : null;
              const isSelected = selectedKey === bot.nodeKey;
              return (
                <View
                  key={bot.nodeKey}
                  testID={`cc-eco-list-bot-${bot.botId}`}
                  style={[
                    styles.listBotRow,
                    compactPadding && styles.listBotRowCompact,
                    {
                      backgroundColor: isSelected ? palette.accentSoft : palette.surface2,
                      borderColor: isSelected ? palette.accentBorder : palette.border,
                    },
                  ]}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("botGraph.ccBotAriaLabel", {
                      name: shortLabel,
                      status: badgeLabel,
                    })}
                    onPress={() => onSelect({ kind: "bot", bot })}
                    style={styles.listBotMainPress}
                  >
                    <BotAvatar
                      avatar={bot.avatar}
                      avatarDataUri={bot.avatarDataUri}
                      size={32}
                      status={bot.status}
                      showBadges={false}
                      theme={theme}
                    />
                    <View style={styles.listBotMeta}>
                      <View style={styles.listBotTitleLine}>
                        <Text
                          numberOfLines={1}
                          style={[styles.listBotName, { color: palette.text }]}
                        >
                          {shortLabel}
                        </Text>
                        <View
                          style={[
                            styles.listStatusPill,
                            {
                              backgroundColor: resolveBucketSoftColor(bucket, palette),
                              borderColor: resolveBucketBorderColor(bucket, palette),
                            },
                          ]}
                        >
                          <Text
                            numberOfLines={1}
                            style={[styles.listStatusPillText, { color: bucketColor }]}
                          >
                            {badgeLabel}
                          </Text>
                        </View>
                      </View>
                      {outLabel ? (
                        <Text
                          numberOfLines={1}
                          style={[styles.listBotSubText, { color: palette.textMuted }]}
                        >
                          {outLabel}
                        </Text>
                      ) : null}
                      {show30dOverlay ? (
                        <View
                          testID={`cc-eco-list-bot-hist-${bot.botId}`}
                          style={[
                            styles.listHistPill,
                            {
                              backgroundColor: palette.surface1,
                              borderColor: palette.borderStrong,
                            },
                          ]}
                        >
                          <Text
                            numberOfLines={1}
                            style={[styles.listHistText, { color: palette.textSecondary }]}
                          >
                            {t("botGraph.liveHistoryBadge", {
                              count: historyCountsByBot?.get(bot.botId) ?? 0,
                            })}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  </Pressable>

                  {scheduleBadgeText || blockedCount > 0 ? (
                    <View style={styles.listBotActions}>
                      {scheduleBadgeText ? (
                        <Pressable
                          testID={`cc-eco-list-bot-schedule-${bot.botId}`}
                          accessibilityRole="button"
                          accessibilityLabel={t("botGraph.liveScheduleBadgeTooltip", {
                            time: scheduleBadgeText,
                          })}
                          hitSlop={
                            compactPadding
                              ? ({ top: 6, bottom: 6, left: 2, right: 2 } as const)
                              : undefined
                          }
                          onPress={() => onOpenBotSchedules(bot)}
                          style={[
                            styles.listSchedulePill,
                            compactPadding && styles.listSchedulePillCompact,
                            {
                              backgroundColor: palette.surface1,
                              borderColor: palette.border,
                            },
                          ]}
                        >
                          <Icon name="Clock" size={10} color={palette.textSecondary} />
                          <Text
                            numberOfLines={1}
                            style={[styles.listScheduleText, { color: palette.textSecondary }]}
                          >
                            {scheduleBadgeText}
                          </Text>
                        </Pressable>
                      ) : null}
                      {blockedCount > 0 ? (
                        <Pressable
                          testID={`cc-eco-list-bot-blocked-${bot.botId}`}
                          accessibilityRole="button"
                          accessibilityLabel={t("botGraph.liveOpenBotBlockedA11y", {
                            name: shortLabel,
                            count: blockedCount,
                          })}
                          hitSlop={
                            compactPadding
                              ? ({ top: 8, bottom: 8, left: 6, right: 6 } as const)
                              : undefined
                          }
                          onPress={() =>
                            onOpenBotBlockedTasks
                              ? onOpenBotBlockedTasks(bot)
                              : onSelect({ kind: "bot", bot })
                          }
                          style={[styles.listBlockedBadge, { backgroundColor: palette.bad }]}
                        >
                          <Text style={[styles.listBlockedBadgeText, { color: palette.badFg }]}>
                            {blockedCount}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                  ) : null}

                  <Pressable
                    testID={`cc-eco-list-bot-chevron-${bot.botId}`}
                    accessibilityRole="button"
                    accessibilityLabel={t("botGraph.ccBotAriaLabel", {
                      name: shortLabel,
                      status: badgeLabel,
                    })}
                    hitSlop={
                      compactPadding
                        ? ({ top: 6, bottom: 6, left: 6, right: 6 } as const)
                        : undefined
                    }
                    onPress={() => onSelect({ kind: "bot", bot })}
                    style={[
                      styles.listBotChevronPress,
                      compactPadding && styles.listBotChevronPressCompact,
                    ]}
                  >
                    <Icon name="ChevronRight" size={14} color={palette.textMuted} />
                  </Pressable>
                </View>
              );
            })}
          </View>
        </View>
      ) : null}

      {groups.map((group) => {
        const groupColor = resolveBucketColor(group.dominantBucket, palette);
        const groupSummary =
          groupBy === "status"
            ? t("botGraph.ccClusterStatusSummary", {
                label: group.label,
                ws: group.workspaceCount,
                done: group.counts.ok,
                total: group.counts.total,
                pct: group.counts.okPct,
              })
            : t("botGraph.ccClusterProjectSummary", {
                label: group.label,
                done: group.counts.ok,
                total: group.counts.total,
                pct: group.counts.okPct,
              });
        return (
          <View
            key={group.groupKey}
            testID={`cc-eco-list-group-${group.groupKey}`}
            style={[
              styles.listSectionCard,
              compactPadding && styles.listSectionCardCompact,
              { backgroundColor: palette.surface1, borderColor: palette.border },
            ]}
          >
            <View style={styles.listGroupHeader}>
              <View style={styles.listGroupTitleRow}>
                <View style={[styles.statusDot, { backgroundColor: groupColor }]} />
                <Text numberOfLines={2} style={[styles.listGroupTitle, { color: palette.text }]}>
                  {groupSummary}
                </Text>
              </View>
              <EcoStackedBar counts={group.counts} palette={palette} height={4} />
            </View>

            <View style={styles.listWorkspacesStack}>
              {group.workspaces.map((wsEntry) => {
                const ws = wsEntry.workspace;
                const wsColor = resolveBucketColor(wsEntry.dominantBucket, palette);
                const wsSelected = selectedKey === ws.nodeKey;
                const wsStatus = buildStatusLabel(wsEntry.dominantBucket, t);
                return (
                  <View
                    key={ws.nodeKey}
                    testID={`cc-eco-list-ws-${ws.workspaceId ?? ws.nodeKey}`}
                    style={[
                      styles.listWsCard,
                      {
                        backgroundColor: wsSelected ? palette.accentSoft : palette.surface2,
                        borderColor: wsSelected ? palette.accentBorder : palette.border,
                      },
                    ]}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t("botGraph.ccWorkspaceAriaLabel", {
                        name: wsEntry.workspaceLabel,
                        done: wsEntry.counts.ok,
                        total: wsEntry.counts.total,
                      })}
                      onPress={() => onSelect({ kind: "workspace", workspace: ws })}
                      style={styles.listWsHeaderPress}
                    >
                      <View style={styles.listWsTitleWrap}>
                        <View style={styles.listWsTitleLine}>
                          <Icon name="GitBranch" size={12} color={palette.textSecondary} />
                          <Text
                            numberOfLines={1}
                            style={[styles.listWsTitle, { color: palette.text }]}
                          >
                            {wsEntry.workspaceLabel}
                          </Text>
                        </View>
                        <Text
                          numberOfLines={1}
                          style={[styles.listWsMeta, { color: palette.textMuted }]}
                        >
                          {wsEntry.ownerLabel
                            ? `${wsEntry.ownerLabel} · ${wsEntry.counts.ok}/${wsEntry.counts.total}`
                            : `${wsEntry.counts.ok}/${wsEntry.counts.total}`}
                        </Text>
                      </View>
                      <View
                        style={[
                          styles.listStatusPill,
                          {
                            backgroundColor: resolveBucketSoftColor(
                              wsEntry.dominantBucket,
                              palette,
                            ),
                            borderColor: resolveBucketBorderColor(wsEntry.dominantBucket, palette),
                          },
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={[styles.listStatusPillText, { color: wsColor }]}
                        >
                          {wsStatus}
                        </Text>
                      </View>
                    </Pressable>

                    {wsEntry.agents.length > 0 ? (
                      <View style={[styles.listAgentsStack, { borderTopColor: palette.border }]}>
                        {wsEntry.agents.map((ag) => {
                          const agColor = resolveBucketColor(ag.bucket, palette);
                          const agSelected = selectedKey === ag.agent.nodeKey;
                          const agStatus = buildStatusLabel(ag.bucket, t);
                          return (
                            <Pressable
                              key={ag.agent.nodeKey}
                              testID={`cc-eco-list-agent-${ag.agent.agentId}`}
                              accessibilityRole="button"
                              accessibilityLabel={t("botGraph.ccSatelliteAriaLabel", {
                                title: ag.title,
                                status: agStatus,
                              })}
                              onPress={() => onSelect({ kind: "agent", agent: ag.agent })}
                              style={[
                                styles.listAgentRow,
                                agSelected && {
                                  backgroundColor: palette.accentSoft,
                                  borderRadius: 6,
                                },
                              ]}
                            >
                              <View style={[styles.listAgentDot, { backgroundColor: agColor }]} />
                              <Text
                                numberOfLines={1}
                                style={[styles.listAgentTitle, { color: palette.textSecondary }]}
                              >
                                {ag.title}
                              </Text>
                              <Text
                                numberOfLines={1}
                                style={[styles.listAgentStatus, { color: agColor }]}
                              >
                                {agStatus}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          </View>
        );
      })}
    </View>
  );
}

/**
 * Thin dispatcher for Ecosystem view:
 * - Native (`ios`/`android`) returns `CommandCenterEcoListView` without running Galaxy/SVG memos.
 * - Narrow Web (`< 640px`) defaults to `"list"` with a compact inline `List`/`Map` toggle.
 * - Desktop/tablet Web (`>= 640px`) mounts `BotCommandCenterEcoMapView` directly with `0.68` floor.
 */
export function BotCommandCenterEcoView(props: BotCommandCenterEcoViewProps) {
  const {
    topology,
    extraEdges,
    visibleBots,
    groups,
    groupBy,
    show30dOverlay,
    ecoViewMode,
    onChangeEcoViewMode,
    selectedKey,
    containerWidth,
    palette,
    theme,
    onSelect,
    onOpenBotSchedules,
    onOpenBotBlockedTasks,
  } = props;
  const { t } = useTeamCollabTranslation();
  const [internalEcoViewMode, setInternalEcoViewMode] = useState<EcoViewMode>("list");

  const activeEcoViewMode: EcoViewMode = ecoViewMode ?? internalEcoViewMode;
  const handleChangeEcoViewMode = useCallback(
    (next: EcoViewMode) => {
      setInternalEcoViewMode(next);
      onChangeEcoViewMode?.(next);
    },
    [onChangeEcoViewMode],
  );

  const isWeb = Platform.OS === "web";
  const isNarrowWeb = isWeb && containerWidth < ECO_NARROW_BREAKPOINT;

  const listHistoryCounts = useMemo(
    () =>
      show30dOverlay
        ? computeHistoryCountsByBot(topology, extraEdges)
        : (undefined as ReadonlyMap<string, number> | undefined),
    [topology, extraEdges, show30dOverlay],
  );

  const isCompactList = !isWeb || containerWidth < ECO_NARROW_BREAKPOINT;

  if (!isWeb) {
    return (
      <CommandCenterEcoListView
        topology={topology}
        visibleBots={visibleBots}
        groups={groups}
        groupBy={groupBy}
        show30dOverlay={show30dOverlay}
        historyCountsByBot={listHistoryCounts}
        selectedKey={selectedKey}
        compactPadding={isCompactList}
        palette={palette}
        theme={theme}
        onSelect={onSelect}
        onOpenBotSchedules={onOpenBotSchedules}
        onOpenBotBlockedTasks={onOpenBotBlockedTasks}
      />
    );
  }

  const narrowWebToggle = isNarrowWeb ? (
    <View
      testID="cc-eco-view-mode-toggle"
      style={[
        styles.ecoViewToggleBar,
        { borderBottomColor: palette.border, backgroundColor: palette.surface1 },
      ]}
    >
      <Text numberOfLines={1} style={[styles.ecoViewToggleLabel, { color: palette.textMuted }]}>
        {groupBy === "status" ? t("botGraph.ccGroupByStatus") : t("botGraph.ccGroupByProject")}
      </Text>
      <View
        style={[
          styles.ecoViewToggleWrap,
          { backgroundColor: palette.surface2, borderColor: palette.border },
        ]}
      >
        <Pressable
          testID="cc-eco-view-mode-list"
          accessibilityRole="button"
          accessibilityState={{ selected: activeEcoViewMode === "list" }}
          onPress={() => handleChangeEcoViewMode("list")}
          style={[
            styles.ecoViewToggleBtn,
            activeEcoViewMode === "list" && {
              backgroundColor: palette.surface1,
              borderColor: palette.borderStrong,
              borderWidth: 1,
            },
          ]}
        >
          <Text
            style={[
              styles.ecoViewToggleText,
              {
                color: activeEcoViewMode === "list" ? palette.text : palette.textMuted,
                fontWeight: activeEcoViewMode === "list" ? "600" : "500",
              },
            ]}
          >
            {t("botGraph.ccEcoViewList")}
          </Text>
        </Pressable>
        <Pressable
          testID="cc-eco-view-mode-map"
          accessibilityRole="button"
          accessibilityState={{ selected: activeEcoViewMode === "map" }}
          onPress={() => handleChangeEcoViewMode("map")}
          style={[
            styles.ecoViewToggleBtn,
            activeEcoViewMode === "map" && {
              backgroundColor: palette.surface1,
              borderColor: palette.borderStrong,
              borderWidth: 1,
            },
          ]}
        >
          <Text
            style={[
              styles.ecoViewToggleText,
              {
                color: activeEcoViewMode === "map" ? palette.text : palette.textMuted,
                fontWeight: activeEcoViewMode === "map" ? "600" : "500",
              },
            ]}
          >
            {t("botGraph.ccEcoViewMap")}
          </Text>
        </Pressable>
      </View>
    </View>
  ) : null;

  if (isNarrowWeb && activeEcoViewMode === "list") {
    return (
      <View style={[styles.narrowWebShell, { backgroundColor: palette.bg }]}>
        {narrowWebToggle}
        <CommandCenterEcoListView
          topology={topology}
          visibleBots={visibleBots}
          groups={groups}
          groupBy={groupBy}
          show30dOverlay={show30dOverlay}
          historyCountsByBot={listHistoryCounts}
          selectedKey={selectedKey}
          compactPadding
          palette={palette}
          theme={theme}
          onSelect={onSelect}
          onOpenBotSchedules={onOpenBotSchedules}
          onOpenBotBlockedTasks={onOpenBotBlockedTasks}
        />
      </View>
    );
  }

  if (isNarrowWeb) {
    return (
      <View style={[styles.narrowWebShell, { backgroundColor: palette.bg }]}>
        {narrowWebToggle}
        <BotCommandCenterEcoMapView {...props} />
      </View>
    );
  }

  return <BotCommandCenterEcoMapView {...props} />;
}

/**
 * Web-only Galaxy / Ecosystem map canvas with synchronized SVG backdrop and HTML orbs.
 */
function BotCommandCenterEcoMapView({
  topology,
  extraEdges,
  visibleBots,
  groups,
  groupBy,
  show30dOverlay,
  motionEnabled,
  selectedKey,
  containerWidth,
  availableHeight = 0,
  palette,
  theme,
  onSelect,
  onOpenBotSchedules,
  onOpenBotBlockedTasks,
}: BotCommandCenterEcoViewProps) {
  const { t } = useTeamCollabTranslation();
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const [hoveredEdgeKey, setHoveredEdgeKey] = useState<string | null>(null);

  const logicalWidth = 1260;
  const logicalHeight = groupBy === "project" ? 780 : 784;

  const ecoLayout = useMemo(
    () =>
      computeEcosystemGalaxyLayout({
        topology,
        extraEdges,
        visibleBots,
        groups,
        show30dOverlay,
        palette,
        width: logicalWidth,
        height: logicalHeight,
      }),
    [topology, extraEdges, visibleBots, groups, show30dOverlay, palette, logicalHeight],
  );

  const isSparseEco = ecoLayout.workspaceNodes.length <= 2;
  const bounds = ecoLayout.contentBounds;
  const useContentFraming = containerWidth >= ECO_NARROW_BREAKPOINT && isSparseEco;
  const fitWidth = useContentFraming ? bounds.width : ecoLayout.width;
  const fitHeight = useContentFraming ? bounds.height : ecoLayout.height;

  const fitScale = useMemo(
    () =>
      computeEcoFitScale({
        platformOs: Platform.OS,
        containerWidth,
        availableHeight,
        canvasWidth: ecoLayout.width,
        canvasHeight: ecoLayout.height,
        groupBy,
        ...(useContentFraming
          ? {
              contentWidth: fitWidth,
              contentHeight: fitHeight,
              maxScale: ECO_DESKTOP_MAX_UPSCALE,
            }
          : {}),
      }),
    [
      availableHeight,
      containerWidth,
      ecoLayout.height,
      ecoLayout.width,
      fitHeight,
      fitWidth,
      groupBy,
      useContentFraming,
    ],
  );

  const scaledW = Math.round(fitWidth * fitScale);
  const scaledH = Math.round(fitHeight * fitScale);
  const canvasOffsetX = useContentFraming ? Math.round(-bounds.minX * fitScale) : 0;
  const canvasOffsetY = useContentFraming ? Math.round(-bounds.minY * fitScale) : 0;

  const renderedNodeKeys = useMemo(() => {
    const keys = new Set<string>();
    if (ecoLayout.owner) keys.add(ecoLayout.owner.member.nodeKey);
    ecoLayout.extraOwners.forEach((eo) => keys.add(eo.member.nodeKey));
    ecoLayout.bots.forEach((bn) => keys.add(bn.bot.nodeKey));
    ecoLayout.workspaceNodes.forEach((wn) => keys.add(wn.entry.workspace.nodeKey));
    return keys;
  }, [ecoLayout.bots, ecoLayout.extraOwners, ecoLayout.owner, ecoLayout.workspaceNodes]);

  const wsLabelWidthByKey = useMemo(() => {
    const map = new Map<string, number>();
    const nodes = ecoLayout.workspaceNodes;
    nodes.forEach((wn) => {
      let minSameRowDx = Number.POSITIVE_INFINITY;
      nodes.forEach((other) => {
        if (other.entry.workspace.nodeKey === wn.entry.workspace.nodeKey) return;
        if (Math.abs(other.cy - wn.cy) < 56) {
          const dx = Math.abs(other.cx - wn.cx);
          if (dx < minSameRowDx) minSameRowDx = dx;
        }
      });
      const width = Number.isFinite(minSameRowDx)
        ? Math.max(88, Math.min(208, Math.floor(minSameRowDx - 12)))
        : 208;
      map.set(wn.entry.workspace.nodeKey, width);
    });
    return map;
  }, [ecoLayout.workspaceNodes]);

  const ownerRing = useMemo(() => resolveOwnerCenterRingTokens(palette), [palette]);

  const historyCountsByBot = useMemo(
    () => computeHistoryCountsByBot(topology, show30dOverlay ? extraEdges : undefined),
    [topology, extraEdges, show30dOverlay],
  );

  const botByKey = useMemo(
    () => new Map<string, BotGraphTopologyBotNode>(topology.bots.map((b) => [b.nodeKey, b])),
    [topology.bots],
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

  const svgClusters: CommandCenterEcoSvgClusterSpec[] = useMemo(
    () =>
      ecoLayout.clusters.map((c) => ({
        clusterKey: c.clusterKey,
        cx: c.cx,
        cy: c.cy,
        rx: c.rx,
        ry: c.ry,
        stroke: resolveBucketBorderColor(c.bucket, palette),
        fill: withColorAlpha(resolveBucketColor(c.bucket, palette), palette.isDark ? 0.06 : 0.045),
        subClusters: c.subClusters.map((sc) => ({
          subKey: sc.subKey,
          cx: sc.cx,
          cy: sc.cy,
          rx: sc.rx,
          ry: sc.ry,
          stroke: withColorAlpha(palette.textMuted, palette.isDark ? 0.35 : 0.28),
        })),
      })),
    [ecoLayout.clusters, palette],
  );

  const handleEdgePress = useCallback(
    (ep: EcoEdgeSpec) => {
      if (ep.isBlocked && onOpenBotBlockedTasks) {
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
        let target: BotGraphTopologyBotNode | undefined;
        if (fromBlocked && !toBlocked) {
          target = fromBot;
        } else if (toBlocked && !fromBlocked) {
          target = toBot;
        } else {
          target = toBot ?? fromBot;
        }
        if (target) {
          onOpenBotBlockedTasks(target);
          return;
        }
      }
      if (ep.sourceEdges.length > 0) {
        onSelect({
          kind: "edge",
          edge: synthesizeEdge(ep),
          ...(ep.sourceEdges.length > 1 ? { sourceEdges: ep.sourceEdges } : {}),
        });
      }
    },
    [botByKey, onOpenBotBlockedTasks, onSelect, topology.tasks],
  );

  const svgEdges: CommandCenterEcoSvgEdgeSpec[] = useMemo(
    () =>
      ecoLayout.edges
        .filter(
          (ep) =>
            ep.d.trim().length > 0 &&
            renderedNodeKeys.has(ep.fromNodeKey) &&
            renderedNodeKeys.has(ep.toNodeKey),
        )
        .map((ep) => {
          const isActive = hoveredEdgeKey === ep.edgeKey || selectedKey === ep.edgeKey;
          let stroke = resolveBucketColor(ep.bucket, palette);
          if (ep.isHistory) {
            stroke = palette.ok;
          } else if (ep.isBlocked) {
            stroke = palette.bad;
          }
          let strokeWidth = 1.6;
          if (isActive) {
            strokeWidth = ep.isBlocked ? 2.8 : 2.6;
          } else if (ep.isBlocked) {
            strokeWidth = 2.2;
          } else if (ep.isHistory) {
            strokeWidth = 1.5;
          }
          let dashArray: string | undefined;
          if (ep.isHistory) {
            dashArray = "4 4";
          } else if (ep.isBlocked) {
            dashArray = "5 4";
          }
          let opacity = 0.76;
          if (isActive) {
            opacity = 1;
          } else if (ep.isHistory) {
            opacity = palette.isDark ? 0.72 : 0.68;
          } else if (ep.isBlocked) {
            opacity = 0.92;
          }
          return {
            edgeKey: ep.edgeKey,
            d: ep.d,
            stroke,
            strokeWidth,
            dashArray,
            opacity,
            animated: ep.animated,
            pulseDurationSec: ep.pulseDurationSec,
            ariaLabel: t("botGraph.ccEdgeAriaLabel", { count: ep.count }),
            onPress:
              ep.sourceEdges.length > 0 || ep.isBlocked ? () => handleEdgePress(ep) : undefined,
            onHoverIn: () => setHoveredEdgeKey(ep.edgeKey),
            onHoverOut: () => setHoveredEdgeKey((cur) => (cur === ep.edgeKey ? null : cur)),
          };
        }),
    [ecoLayout.edges, handleEdgePress, hoveredEdgeKey, renderedNodeKeys, selectedKey, palette, t],
  );

  const svgRings: CommandCenterEcoSvgRingSpec[] = useMemo(
    () =>
      ecoLayout.workspaceNodes.map((wn) => ({
        ringKey: wn.entry.workspace.nodeKey,
        cx: wn.cx,
        cy: wn.cy,
        r: wn.r + 4,
        trackColor: withColorAlpha(palette.borderStrong, palette.isDark ? 0.55 : 0.45),
        arcs: wn.arcs.map((arc) => ({
          key: arc.bucket,
          stroke: arc.stroke,
          dashArray: arc.dashArray,
          dashOffset: arc.dashOffset,
        })),
      })),
    [ecoLayout.workspaceNodes, palette],
  );

  const svgSatellites: CommandCenterEcoSvgSatelliteSpec[] = useMemo(
    () =>
      ecoLayout.workspaceNodes.flatMap((wn) =>
        wn.satellites.map((sat) => ({
          nodeKey: sat.nodeKey,
          x: sat.x,
          y: sat.y,
          r: sat.r,
          fill: resolveBucketColor(sat.bucket, palette),
          stroke: palette.surface1,
          ariaLabel: t("botGraph.ccSatelliteAriaLabel", {
            title: sat.title,
            status: buildStatusLabel(sat.bucket, t),
          }),
          onPress: () => onSelect({ kind: "agent", agent: sat.agent }),
        })),
      ),
    [ecoLayout.workspaceNodes, onSelect, palette, t],
  );

  const totalAgentsCount = useMemo(
    () => groups.reduce((sum, g) => sum + g.counts.total, 0),
    [groups],
  );
  const settledAgentsCount = useMemo(
    () => groups.reduce((sum, g) => sum + g.counts.ok, 0),
    [groups],
  );

  const renderOwnerButton = (owner: {
    member: BotGraphTopologyMemberNode;
    cx: number;
    cy: number;
    r: number;
    label: string;
  }) => {
    const isPrimary = ecoLayout.owner?.member.memberId === owner.member.memberId;
    const isSelected = selectedKey === owner.member.nodeKey;
    const isFocused = focusedKey === owner.member.nodeKey;
    const visualR = isPrimary ? Math.max(owner.r, 42) : owner.r;
    const size = visualR * 2;
    const ariaLabel = t("botGraph.ccOwnerAriaLabel", {
      name: owner.label,
      done: settledAgentsCount,
      total: totalAgentsCount,
    });
    const onPress = () => onSelect({ kind: "member", member: owner.member });
    let borderWidth = 1.5;
    if (isSelected || isFocused) {
      borderWidth = 3;
    } else if (isPrimary) {
      borderWidth = 2.5;
    }
    return (
      <View
        key={owner.member.nodeKey}
        style={[
          styles.absoluteAnchor,
          {
            left: owner.cx - visualR,
            top: owner.cy - visualR,
            zIndex: 4,
          },
        ]}
      >
        <Pressable
          testID={`graph-node-${owner.member.nodeKey}`}
          accessibilityRole="button"
          accessibilityLabel={ariaLabel}
          onPress={onPress}
          onFocus={() => setFocusedKey(owner.member.nodeKey)}
          onBlur={() => setFocusedKey((cur) => (cur === owner.member.nodeKey ? null : cur))}
          {...webButtonProps(ariaLabel, onPress)}
          style={[
            styles.ownerOrb,
            {
              width: size,
              height: size,
              borderRadius: visualR,
              backgroundColor: ownerRing.innerBackgroundColor,
              borderColor: isSelected || isFocused ? palette.accent : ownerRing.outerBorderColor,
              borderWidth,
            },
          ]}
        >
          <View testID={`owner-center-ring-${owner.member.memberId}`} style={styles.ownerOrbInner}>
            <Icon name="User" size={isPrimary ? 14 : 12} color={ownerRing.innerBorderColor} />
            <Text numberOfLines={1} style={[styles.ownerNameText, { color: ownerRing.textColor }]}>
              {owner.label}
            </Text>
            {isPrimary ? (
              <Text numberOfLines={1} style={[styles.ownerSubText, { color: palette.textMuted }]}>
                {t("botGraph.ccOwnerAgentsRatio", {
                  done: settledAgentsCount,
                  total: totalAgentsCount,
                })}
              </Text>
            ) : null}
          </View>
        </Pressable>
      </View>
    );
  };

  const scaleTransformStyle =
    fitScale !== 1
      ? ({
          transform: `scale(${fitScale.toFixed(4)})`,
          transformOrigin: "top left",
        } as object)
      : undefined;

  return (
    <>
      <View
        testID="bot-live-canvas"
        style={[
          styles.outerFrame,
          {
            width: scaledW,
            height: scaledH,
            alignSelf: "center",
            backgroundColor: palette.bg,
          },
        ]}
      >
        <View
          style={[
            styles.canvasShell,
            {
              left: canvasOffsetX,
              top: canvasOffsetY,
              width: ecoLayout.width,
              height: ecoLayout.height,
              backgroundColor: palette.bg,
            },
            scaleTransformStyle,
          ]}
        >
          {/* Web-only SVG backdrop sharing exact 1:1 logical pixel coordinates with HTML nodes */}
          <CommandCenterEcoSvgLayer
            width={ecoLayout.width}
            height={ecoLayout.height}
            orbitCenterX={ecoLayout.orbitCenterX}
            orbitCenterY={ecoLayout.orbitCenterY}
            orbitRadius={ecoLayout.orbitRadius}
            ownerRadius={ecoLayout.owner?.r ?? 42}
            orbitStroke={withColorAlpha(palette.accent, palette.isDark ? 0.3 : 0.25)}
            accentColor={palette.accent}
            clusters={svgClusters}
            edges={svgEdges}
            rings={svgRings}
            satellites={svgSatellites}
            motionEnabled={motionEnabled}
            isDark={palette.isDark}
          />

          {/* Top-right short edge count legend note (hidden on narrow <640px where text shrinks too small) */}
          {containerWidth >= ECO_NARROW_BREAKPOINT ? (
            <View
              testID="cc-eco-edge-count-note"
              pointerEvents="none"
              style={{
                position: "absolute",
                right: useContentFraming ? Math.max(12, ecoLayout.width - bounds.maxX + 12) : 16,
                top: useContentFraming ? Math.max(8, bounds.minY + 4) : 10,
                zIndex: 8,
                paddingHorizontal: 8,
                paddingVertical: 3,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: palette.border,
                backgroundColor: palette.surface1,
              }}
            >
              <Text style={{ fontSize: 10, color: palette.textMuted }}>
                {t("botGraph.ccEdgeCountNote")}
              </Text>
            </View>
          ) : null}

          {/* Cluster pill headers + sub-cluster project captions */}
          {ecoLayout.clusters.map((c) => {
            const accentColor = resolveBucketColor(c.bucket, palette);
            const borderCol = resolveBucketBorderColor(c.bucket, palette);
            const headerY = Math.max(8, c.cy - c.ry - 11);
            return (
              <React.Fragment key={`clabel:${c.clusterKey}`}>
                <View
                  testID={`cc-eco-cluster-${c.clusterKey}`}
                  pointerEvents="none"
                  style={[
                    styles.clusterLabelAnchor,
                    {
                      left: c.cx - 125,
                      top: headerY,
                      width: 250,
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.clusterPill,
                      {
                        backgroundColor: palette.surface1,
                        borderColor: borderCol,
                      },
                    ]}
                  >
                    <View style={[styles.statusDot, { backgroundColor: accentColor }]} />
                    <Text
                      numberOfLines={1}
                      style={[styles.clusterPillText, { color: palette.text }]}
                    >
                      {c.groupKind === "status"
                        ? t("botGraph.ccClusterStatusSummary", {
                            label: c.label,
                            ws: c.workspaceCount,
                            done: c.counts.ok,
                            total: c.counts.total,
                            pct: c.counts.okPct,
                          })
                        : t("botGraph.ccClusterProjectSummary", {
                            label: c.label,
                            done: c.counts.ok,
                            total: c.counts.total,
                            pct: c.counts.okPct,
                          })}
                    </Text>
                  </View>
                </View>

                {c.subClusters.map((sc) => (
                  <View
                    key={`sclabel:${sc.subKey}`}
                    pointerEvents="none"
                    style={[
                      styles.subClusterLabelAnchor,
                      {
                        left: sc.cx - 72,
                        top: Math.max(16, sc.cy - sc.ry - 6),
                        width: 144,
                        zIndex: 4,
                      },
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.subClusterLabelText,
                        {
                          color: palette.textSecondary,
                          backgroundColor: palette.surface1,
                          borderColor: withColorAlpha(palette.textMuted, 0.35),
                          borderWidth: 1,
                        },
                      ]}
                    >
                      {sc.label}
                    </Text>
                  </View>
                ))}
              </React.Fragment>
            );
          })}

          {/* Clickable edge count capsules for real collaboration & 30d history edges */}
          {ecoLayout.edges
            .filter(
              (ep) =>
                ep.sourceEdges.length > 0 &&
                ep.d.trim().length > 0 &&
                renderedNodeKeys.has(ep.fromNodeKey) &&
                renderedNodeKeys.has(ep.toNodeKey),
            )
            .map((ep) => {
              let stroke = resolveBucketColor(ep.bucket, palette);
              if (ep.isHistory) {
                stroke = palette.ok;
              } else if (ep.isBlocked) {
                stroke = palette.bad;
              }
              const edgeAria = t("botGraph.ccEdgeAriaLabel", { count: ep.count });
              const onEdgePress = () => handleEdgePress(ep);
              return (
                <Pressable
                  key={`cap:${ep.edgeKey}`}
                  testID={`bot-live-edge-cap-${ep.edgeKey}`}
                  accessibilityRole="button"
                  accessibilityLabel={edgeAria}
                  onPress={onEdgePress}
                  onHoverIn={() => setHoveredEdgeKey(ep.edgeKey)}
                  onHoverOut={() => setHoveredEdgeKey((cur) => (cur === ep.edgeKey ? null : cur))}
                  {...webButtonProps(edgeAria, onEdgePress)}
                  style={[
                    styles.edgeCap,
                    {
                      left: ep.midX - 11,
                      top: ep.midY - 9,
                      backgroundColor: palette.surface1,
                      borderColor: stroke,
                    },
                  ]}
                >
                  <Text style={[styles.edgeCapText, { color: stroke }]}>{ep.count}</Text>
                </Pressable>
              );
            })}

          {/* Center Owner node + extra owners */}
          {ecoLayout.owner ? renderOwnerButton(ecoLayout.owner) : null}
          {ecoLayout.extraOwners.map((eo) => renderOwnerButton(eo))}

          {/* Orbiting Active Bots with authentic `BotAvatar` icons & colors */}
          {ecoLayout.bots.map((bn) => {
            const { bot } = bn;
            const avatarAccent = resolveBotAvatarThemeAccent(bot, palette.isDark, palette.surface1);
            const bucketColor = resolveBucketColor(bn.bucket, palette);
            const isSelected = selectedKey === bot.nodeKey;
            const isFocused = focusedKey === bot.nodeKey;
            const blockedCount = Math.max(0, bot.outgoingSummary?.blockedCount ?? 0);
            const corners = computeLiveBotCornerBadges({
              bot,
              historyCount: historyCountsByBot.get(bot.botId) ?? 0,
              referenceIso: topology.generatedAt,
            });
            let scheduleBadgeText: string | null = null;
            if (corners.firstScheduleTime) {
              scheduleBadgeText =
                corners.extraScheduleCount > 0
                  ? `${corners.firstScheduleTime} (${t("botGraph.liveScheduleMoreCount", { count: corners.extraScheduleCount })})`
                  : corners.firstScheduleTime;
            }
            const badgeLabel = resolveBotBadgeLabel(bot, t);
            const ariaLabel = t("botGraph.ccBotAriaLabel", {
              name: bn.shortLabel,
              status: badgeLabel,
            });
            const onBotPress = () => onSelect({ kind: "bot", bot });
            const orbSize = bn.r * 2;
            let botBorderColor = avatarAccent.ringBorder;
            if (isSelected || isFocused) {
              botBorderColor = palette.accent;
            } else if (bn.bucket === "bad") {
              botBorderColor = palette.bad;
            } else if (bn.bucket === "warn") {
              botBorderColor = palette.warn;
            }

            const isUpperHalfBot = bn.cy < ecoLayout.orbitCenterY - 12;
            const outLabel =
              blockedCount === 0
                ? formatOutgoingSummaryLabel(bot.outgoingSummary, outgoingFormatters)
                : null;

            return (
              <View
                key={bot.nodeKey}
                style={[
                  styles.absoluteAnchor,
                  {
                    left: bn.cx - bn.r,
                    top: bn.cy - bn.r,
                    zIndex: 5,
                  },
                ]}
              >
                <Pressable
                  testID={`graph-node-${bot.nodeKey}`}
                  accessibilityRole="button"
                  accessibilityLabel={ariaLabel}
                  onPress={onBotPress}
                  onFocus={() => setFocusedKey(bot.nodeKey)}
                  onBlur={() => setFocusedKey((cur) => (cur === bot.nodeKey ? null : cur))}
                  {...webButtonProps(ariaLabel, onBotPress)}
                  style={[
                    styles.botOrb,
                    {
                      width: orbSize,
                      height: orbSize,
                      borderRadius: bn.r,
                      backgroundColor: palette.surface1,
                      borderColor: botBorderColor,
                      borderWidth: isSelected || isFocused ? 3 : 2,
                    },
                  ]}
                >
                  <BotAvatar
                    avatar={bot.avatar}
                    avatarDataUri={bot.avatarDataUri}
                    size={28}
                    status={bot.status}
                    showBadges={false}
                    theme={theme}
                  />
                </Pressable>

                {/* Non-overlapping bot label + status badge (+ outgoing/history pills when in lower half) */}
                <View
                  testID={`bot-caption-wrap-${bot.botId}`}
                  style={[
                    styles.botCaptionWrap,
                    {
                      top: orbSize + (isUpperHalfBot ? 2 : 4),
                      left: bn.r - 78,
                      gap: isUpperHalfBot ? 2 : 3,
                    },
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.botShortLabel,
                      {
                        color: palette.text,
                        backgroundColor: withColorAlpha(palette.bg, 0.92),
                      },
                    ]}
                  >
                    {bn.shortLabel}
                  </Text>
                  <View style={[styles.botStatusBackdrop, { backgroundColor: palette.surface1 }]}>
                    <Pressable
                      testID={`bot-badge-status-${bot.botId}`}
                      accessibilityRole="button"
                      accessibilityLabel={ariaLabel}
                      onPress={() => {
                        if (
                          (blockedCount > 0 || bot.driftAlertTaskCount > 0) &&
                          onOpenBotBlockedTasks
                        ) {
                          onOpenBotBlockedTasks(bot);
                        } else {
                          onBotPress();
                        }
                      }}
                      style={[
                        styles.botStatusPill,
                        {
                          backgroundColor: resolveBucketSoftColor(bn.bucket, palette),
                          borderColor: resolveBucketBorderColor(bn.bucket, palette),
                        },
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[styles.botStatusText, { color: bucketColor }]}
                      >
                        {badgeLabel}
                      </Text>
                    </Pressable>
                  </View>

                  {!isUpperHalfBot && outLabel ? (
                    <Pressable
                      testID={`bot-badge-out-${bot.botId}`}
                      accessibilityRole="button"
                      accessibilityLabel={outLabel}
                      onPress={onBotPress}
                      style={[
                        styles.botOutSummaryPill,
                        {
                          backgroundColor: palette.surface1,
                          borderColor: palette.borderStrong,
                        },
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[styles.botOutSummaryText, { color: palette.textSecondary }]}
                      >
                        {outLabel}
                      </Text>
                    </Pressable>
                  ) : null}

                  {!isUpperHalfBot && show30dOverlay ? (
                    <View
                      testID={`bot-badge-hist-${bot.botId}`}
                      style={[
                        styles.botHistPill,
                        {
                          backgroundColor: palette.surface1,
                          borderColor: palette.borderStrong,
                        },
                      ]}
                    >
                      <Text style={[styles.botHistText, { color: palette.textSecondary }]}>
                        {t("botGraph.liveHistoryBadge", { count: corners.historyCount })}
                      </Text>
                    </View>
                  ) : null}
                </View>

                {/* Wide centered schedule pill strictly above the orb (zero ring overlap, zero truncation) */}
                {scheduleBadgeText ? (
                  <View
                    testID={`bot-schedule-wrap-${bot.botId}`}
                    pointerEvents="box-none"
                    style={[styles.botScheduleWrap, { top: -29, left: bn.r - 70 }]}
                  >
                    <Pressable
                      testID={`bot-badge-in-${bot.botId}`}
                      accessibilityRole="button"
                      accessibilityLabel={t("botGraph.liveScheduleBadgeTooltip", {
                        time: scheduleBadgeText,
                      })}
                      onPress={() => onOpenBotSchedules(bot)}
                      style={[
                        styles.botScheduleDot,
                        {
                          backgroundColor: palette.surface1,
                          borderColor: palette.accent,
                        },
                      ]}
                    >
                      <Icon name="Clock" size={10} color={palette.accent} />
                      <Text
                        numberOfLines={1}
                        style={[styles.botScheduleText, { color: palette.accent }]}
                      >
                        {scheduleBadgeText}
                      </Text>
                    </Pressable>
                  </View>
                ) : null}

                {/* Upper-half bots stack outgoing summary cleanly above the schedule pill */}
                {isUpperHalfBot && outLabel ? (
                  <View
                    testID={`bot-out-top-wrap-${bot.botId}`}
                    pointerEvents="box-none"
                    style={[
                      styles.botOutSummaryTopWrap,
                      { top: scheduleBadgeText ? -52 : -29, left: bn.r - 78 },
                    ]}
                  >
                    <Pressable
                      testID={`bot-badge-out-${bot.botId}`}
                      accessibilityRole="button"
                      accessibilityLabel={outLabel}
                      onPress={onBotPress}
                      style={[
                        styles.botOutSummaryPill,
                        {
                          backgroundColor: palette.surface1,
                          borderColor: palette.borderStrong,
                        },
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[styles.botOutSummaryText, { color: palette.textSecondary }]}
                      >
                        {outLabel}
                      </Text>
                    </Pressable>
                  </View>
                ) : null}

                {/* Upper-half bots place 30d history pill strictly above orb/schedule/out pills */}
                {isUpperHalfBot && show30dOverlay ? (
                  <View
                    testID={`bot-hist-wrap-${bot.botId}`}
                    pointerEvents="box-none"
                    style={[
                      styles.botOutSummaryTopWrap,
                      {
                        top: -29 - (scheduleBadgeText ? 23 : 0) - (outLabel ? 23 : 0),
                        left: bn.r - 78,
                      },
                    ]}
                  >
                    <View
                      testID={`bot-badge-hist-${bot.botId}`}
                      style={[
                        styles.botHistPill,
                        {
                          backgroundColor: palette.surface1,
                          borderColor: palette.borderStrong,
                        },
                      ]}
                    >
                      <Text style={[styles.botHistText, { color: palette.textSecondary }]}>
                        {t("botGraph.liveHistoryBadge", { count: corners.historyCount })}
                      </Text>
                    </View>
                  </View>
                ) : null}

                {/* Outgoing blocked count hotspot positioned cleanly outside top-right ring edge */}
                {blockedCount > 0 ? (
                  <Pressable
                    testID={`bot-badge-out-${bot.botId}`}
                    accessibilityRole="button"
                    accessibilityLabel={t("botGraph.liveOpenBotBlockedA11y", {
                      name: bn.shortLabel,
                      count: blockedCount,
                    })}
                    onPress={() =>
                      onOpenBotBlockedTasks ? onOpenBotBlockedTasks(bot) : onBotPress()
                    }
                    style={[
                      styles.botBlockedCorner,
                      {
                        top: -2,
                        left: orbSize + 2,
                        backgroundColor: palette.bad,
                        borderColor: palette.surface1,
                      },
                    ]}
                  >
                    <Text style={[styles.botBlockedCornerText, { color: palette.badFg }]}>
                      {blockedCount}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })}

          {/* Circular Workspace Nodes aligned 1:1 with SVG segmented progress rings */}
          {ecoLayout.workspaceNodes.map((wn) => {
            const wg = wn.entry.workspace;
            const isSelected = selectedKey === wg.nodeKey;
            const isFocused = focusedKey === wg.nodeKey;
            const size = wn.r * 2;
            const bucketColor = resolveBucketColor(wn.entry.dominantBucket, palette);
            const ariaLabel = t("botGraph.ccWorkspaceAriaLabel", {
              name: wn.entry.workspaceLabel,
              done: wn.entry.counts.ok,
              total: wn.entry.counts.total,
            });
            const onWsPress = () => onSelect({ kind: "workspace", workspace: wg });

            return (
              <View
                key={wg.nodeKey}
                style={[
                  styles.absoluteAnchor,
                  {
                    left: wn.cx - wn.r,
                    top: wn.cy - wn.r,
                    zIndex: 3,
                  },
                ]}
              >
                <Pressable
                  testID={`graph-node-${wg.nodeKey}`}
                  accessibilityRole="button"
                  accessibilityLabel={ariaLabel}
                  onPress={onWsPress}
                  onFocus={() => setFocusedKey(wg.nodeKey)}
                  onBlur={() => setFocusedKey((cur) => (cur === wg.nodeKey ? null : cur))}
                  {...webButtonProps(ariaLabel, onWsPress)}
                  style={[
                    styles.wsOrb,
                    {
                      width: size,
                      height: size,
                      borderRadius: wn.r,
                      backgroundColor: palette.surface1,
                      borderColor:
                        isSelected || isFocused
                          ? palette.accent
                          : withColorAlpha(bucketColor, 0.45),
                      borderWidth: isSelected || isFocused ? 2.5 : 1,
                    },
                  ]}
                >
                  <Text
                    testID={`cc-eco-ws-ratio-${wg.workspaceId ?? wg.nodeKey}`}
                    numberOfLines={1}
                    style={[styles.wsRatioText, { color: palette.text }]}
                  >
                    {`${wn.entry.counts.ok}/${wn.entry.counts.total}`}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={[styles.wsAgentsSub, { color: palette.textMuted }]}
                  >
                    {t("botGraph.ccWsAgentsShort", { count: wn.entry.counts.total })}
                  </Text>
                </Pressable>

                <View
                  pointerEvents="none"
                  style={[
                    styles.wsLabelWrap,
                    {
                      top: size + 5,
                      width: wsLabelWidthByKey.get(wg.nodeKey) ?? 208,
                      left: wn.r - (wsLabelWidthByKey.get(wg.nodeKey) ?? 208) / 2,
                    },
                  ]}
                >
                  <Text
                    testID={`cc-eco-ws-label-${wg.workspaceId ?? wg.nodeKey}`}
                    numberOfLines={1}
                    style={[
                      styles.wsLabelText,
                      {
                        color: palette.textSecondary,
                        backgroundColor: withColorAlpha(palette.surface1, 0.92),
                      },
                    ]}
                  >
                    {wn.label}
                  </Text>
                  <View
                    style={[
                      styles.botStatusBackdrop,
                      { marginTop: 2, backgroundColor: palette.surface1 },
                    ]}
                  >
                    <View
                      testID={`ws-badge-status-${wg.workspaceId ?? wg.nodeKey}`}
                      style={[
                        styles.wsStatusBadge,
                        {
                          backgroundColor: resolveBucketSoftColor(wn.entry.dominantBucket, palette),
                          borderColor: resolveBucketBorderColor(wn.entry.dominantBucket, palette),
                        },
                      ]}
                    >
                      <Text style={[styles.wsStatusBadgeText, { color: bucketColor }]}>
                        {buildStatusLabel(wn.entry.dominantBucket, t)}
                      </Text>
                    </View>
                  </View>
                </View>
              </View>
            );
          })}
        </View>
      </View>
      {containerWidth < ECO_NARROW_BREAKPOINT ? (
        <Text
          testID="cc-eco-map-tap-hint"
          style={[styles.narrowMapHintText, { color: palette.textMuted }]}
        >
          {t("botGraph.ccMapTapHint")}
        </Text>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  outerFrame: {
    position: "relative",
    overflow: "hidden",
    borderRadius: 12,
  },
  canvasShell: {
    position: "relative",
    overflow: "visible",
  },
  absoluteAnchor: {
    position: "absolute",
  },
  clusterLabelAnchor: {
    position: "absolute",
    alignItems: "center",
    zIndex: 6,
  },
  clusterPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 2,
  },
  clusterPillText: {
    fontSize: 10,
    fontWeight: "600",
  },
  subClusterLabelAnchor: {
    position: "absolute",
    alignItems: "center",
    zIndex: 4,
  },
  subClusterLabelText: {
    fontSize: 10,
    fontWeight: "600",
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 999,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  ownerOrb: {
    alignItems: "center",
    justifyContent: "center",
    padding: 4,
  },
  ownerOrbInner: {
    alignItems: "center",
    justifyContent: "center",
    gap: 0,
    maxWidth: "100%",
  },
  ownerNameText: {
    fontSize: 11,
    lineHeight: 13,
    fontWeight: "600",
    textAlign: "center",
    maxWidth: 72,
  },
  ownerSubText: {
    fontSize: 10,
    lineHeight: 12,
    textAlign: "center",
    maxWidth: 74,
  },
  botOrb: {
    alignItems: "center",
    justifyContent: "center",
  },
  botCaptionWrap: {
    position: "absolute",
    width: 156,
    alignItems: "center",
    gap: 2,
    zIndex: 6,
  },
  botShortLabel: {
    fontSize: 11,
    lineHeight: 13,
    fontWeight: "600",
    textAlign: "center",
    paddingHorizontal: 4,
    borderRadius: 4,
  },
  botStatusBackdrop: {
    borderRadius: 999,
  },
  botStatusPill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 1,
    maxWidth: 156,
  },
  botStatusText: {
    fontSize: 10,
    fontWeight: "600",
  },
  botScheduleWrap: {
    position: "absolute",
    width: 140,
    alignItems: "center",
    zIndex: 7,
  },
  botScheduleDot: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 3,
    minWidth: 44,
    minHeight: 18,
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 9,
    borderWidth: 1,
  },
  botScheduleText: {
    fontSize: 10,
    fontWeight: "600",
  },
  botOutSummaryTopWrap: {
    position: "absolute",
    width: 156,
    alignItems: "center",
    zIndex: 7,
  },
  edgeCap: {
    position: "absolute",
    minWidth: 22,
    height: 18,
    paddingHorizontal: 5,
    borderRadius: 9,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 7,
  },
  edgeCapText: {
    fontSize: 10,
    fontWeight: "600",
  },
  botBlockedCorner: {
    position: "absolute",
    minWidth: 20,
    height: 20,
    paddingHorizontal: 5,
    borderRadius: 10,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 8,
  },
  botBlockedCornerText: {
    fontSize: 10,
    fontWeight: "700",
  },
  botOutSummaryPill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 1,
    maxWidth: 148,
  },
  botOutSummaryText: {
    fontSize: 10,
    fontWeight: "500",
  },
  botHistPill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  botHistText: {
    fontSize: 10,
  },
  narrowWebShell: {
    width: "100%",
    minWidth: 0,
  },
  ecoViewToggleBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 10,
    paddingVertical: 4,
    minHeight: 32,
    borderBottomWidth: 1,
  },
  ecoViewToggleLabel: {
    fontSize: 11,
    fontWeight: "500",
  },
  ecoViewToggleWrap: {
    flexDirection: "row",
    alignItems: "center",
    borderWidth: 1,
    borderRadius: 8,
    padding: 2,
    gap: 2,
  },
  ecoViewToggleBtn: {
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  ecoViewToggleText: {
    fontSize: 11,
  },
  listRoot: {
    width: "100%",
    padding: 12,
    gap: 12,
  },
  listRootCompact: {
    paddingHorizontal: 6,
    paddingVertical: 8,
    paddingBottom: 24,
    gap: 8,
  },
  listEmptyCard: {
    margin: 12,
    padding: 16,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: "center",
  },
  listEmptyText: {
    fontSize: 12,
  },
  listSectionCard: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    gap: 8,
  },
  listSectionCardCompact: {
    paddingHorizontal: 6,
    paddingVertical: 8,
  },
  listSectionHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  listSectionTitle: {
    fontSize: 11,
    fontWeight: "600",
  },
  listOwnerChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 4,
    maxWidth: "100%",
  },
  listOwnerName: {
    fontSize: 11,
    fontWeight: "600",
  },
  listOwnerRatio: {
    fontSize: 10,
  },
  listBotsStack: {
    gap: 8,
  },
  listBotRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 10,
    padding: 8,
  },
  listBotRowCompact: {
    paddingHorizontal: 6,
    paddingVertical: 8,
    gap: 6,
  },
  listBotChevronPress: {
    alignItems: "center",
    justifyContent: "center",
    minWidth: 24,
    minHeight: 28,
    flexShrink: 0,
  },
  listBotChevronPressCompact: {
    minWidth: 32,
    minHeight: 32,
  },
  listSchedulePillCompact: {
    minHeight: 32,
    paddingHorizontal: 8,
  },
  narrowMapHintText: {
    fontSize: 11,
    paddingHorizontal: 10,
    paddingVertical: 6,
    textAlign: "center",
  },
  listBotMainPress: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  listBotMeta: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  listBotTitleLine: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  listBotName: {
    fontSize: 13,
    fontWeight: "600",
  },
  listBotSubText: {
    fontSize: 11,
  },
  listHistPill: {
    alignSelf: "flex-start",
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 1,
    marginTop: 2,
  },
  listHistText: {
    fontSize: 10,
  },
  listBotActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  listSchedulePill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 2,
    maxWidth: 112,
  },
  listScheduleText: {
    fontSize: 10,
    fontWeight: "500",
  },
  listBlockedBadge: {
    minWidth: 20,
    height: 20,
    paddingHorizontal: 6,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  listBlockedBadgeText: {
    fontSize: 10,
    fontWeight: "700",
  },
  listGroupHeader: {
    gap: 6,
  },
  listGroupTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  listGroupTitle: {
    flex: 1,
    fontSize: 12,
    fontWeight: "600",
  },
  listStackedTrack: {
    width: "100%",
    flexDirection: "row",
    overflow: "hidden",
  },
  listWorkspacesStack: {
    gap: 8,
  },
  listWsCard: {
    borderWidth: 1,
    borderRadius: 10,
    overflow: "hidden",
  },
  listWsHeaderPress: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  listWsTitleWrap: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  listWsTitleLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  listWsTitle: {
    flex: 1,
    fontSize: 12,
    fontWeight: "600",
  },
  listWsMeta: {
    fontSize: 10,
  },
  listStatusPill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 2,
    flexShrink: 0,
  },
  listStatusPillText: {
    fontSize: 10,
    fontWeight: "600",
  },
  listAgentsStack: {
    borderTopWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 4,
  },
  listAgentRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 4,
    paddingVertical: 4,
    minHeight: 28,
  },
  listAgentDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  listAgentTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: 11,
  },
  listAgentStatus: {
    fontSize: 10,
    fontWeight: "500",
    flexShrink: 0,
  },
  wsOrb: {
    alignItems: "center",
    justifyContent: "center",
    padding: 0,
  },
  wsRatioText: {
    fontSize: 11,
    lineHeight: 13,
    fontWeight: "600",
    textAlign: "center",
  },
  wsAgentsSub: {
    fontSize: 10,
    lineHeight: 11,
    textAlign: "center",
  },
  wsLabelWrap: {
    position: "absolute",
    width: 208,
    alignItems: "center",
  },
  wsLabelText: {
    fontSize: 10,
    fontWeight: "500",
    textAlign: "center",
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 4,
    maxWidth: "100%",
  },
  wsStatusBadge: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 5,
    paddingVertical: 0.5,
  },
  wsStatusBadgeText: {
    fontSize: 10,
    fontWeight: "600",
  },
});
