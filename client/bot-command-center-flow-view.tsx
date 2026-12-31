import React, { useMemo, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { BotGraphTopologyBotNode, BotGraphTopologyPayload } from "../shared/contracts.js";
import { withColorAlpha } from "./appearance.js";
import { BotAvatar } from "./bot-avatars.js";
import {
  buildStackedBarSegments,
  classifyBotStatusBucket,
  COMMAND_CENTER_STATUS_ORDER,
  computeFlowOrthogonalEdges,
  computeProgressCounts,
  resolveBucketBorderColor,
  resolveBucketColor,
  resolveBucketSoftColor,
  type CommandCenterGroupBy,
  type CommandCenterGroupEntry,
  type CommandCenterProgressCounts,
  type CommandCenterStatusBucket,
  type CommandCenterWorkspaceEntry,
} from "./bot-command-center-model.js";
import {
  resolveOwnerCenterRingTokens,
  type CommandCenterPalette,
} from "./bot-command-center-theme.js";
import type { BotGraphSelection } from "./bot-graph-detail-drawer.js";
import { getBotDisplayShortLabel, sanitizeLiveText } from "./bot-graph-live-model.js";
import { useTeamCollabTranslation, type TeamCollabTranslateFn } from "./messages.js";
import { CommandCenterFlowOrthogonalSvg, type CommandCenterFlowSvgEdgeSpec } from "./web.js";

export interface BotCommandCenterFlowViewProps {
  topology: BotGraphTopologyPayload;
  visibleBots: readonly BotGraphTopologyBotNode[];
  groups: readonly CommandCenterGroupEntry[];
  groupBy: CommandCenterGroupBy;
  selectedKey: string | null;
  containerWidth: number;
  palette: CommandCenterPalette;
  theme: PluginHostProps["theme"];
  onSelect(selection: BotGraphSelection): void;
  onOpenBotBlockedTasks?(bot: BotGraphTopologyBotNode): void;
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

function getBucketLabel(bucket: CommandCenterStatusBucket, t: TeamCollabTranslateFn): string {
  if (bucket === "bad") return t("botGraph.ccBucketBlocked");
  if (bucket === "warn") return t("botGraph.ccBucketPending");
  if (bucket === "run") return t("botGraph.ccBucketRunning");
  return t("botGraph.ccBucketSettled");
}

function StackedProgressBar({
  counts,
  palette,
  height = 6,
  testID,
}: {
  counts: CommandCenterProgressCounts;
  palette: CommandCenterPalette;
  height?: number;
  testID?: string;
}) {
  const segments = buildStackedBarSegments(counts, palette);
  return (
    <View
      testID={testID}
      style={[
        styles.stackedTrack,
        {
          height,
          borderRadius: Math.ceil(height / 2),
          backgroundColor: withColorAlpha(palette.borderStrong, palette.isDark ? 0.55 : 0.4),
        },
      ]}
    >
      {segments.map((seg) => (
        <View
          key={seg.bucket}
          testID={testID ? `${testID}-${seg.bucket}` : undefined}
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
 * Disciplined Hierarchy / Flow Matrix view for Command Center v3.
 * - Left column: Command Ledger (`@jerry` + active Bots) with horizontal 4-color stacked progress bars.
 * - Orthogonal right-angle SVG rail (`H`/`V` elbows only; zero diagonal tangles).
 * - Right matrix: Strict 3-layer cards (`分组 → 工作区 → Agent`).
 *   - `status`: Outer status group -> project sub-sections -> workspaces -> agents.
 *   - `project`: Outer project group -> workspaces -> agents stratified by status.
 */
export function BotCommandCenterFlowView({
  topology,
  visibleBots,
  groups,
  groupBy,
  selectedKey,
  containerWidth,
  palette,
  theme,
  onSelect,
  onOpenBotBlockedTasks,
}: BotCommandCenterFlowViewProps) {
  const { t } = useTeamCollabTranslation();
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const ownerRing = useMemo(() => resolveOwnerCenterRingTokens(palette), [palette]);
  const isCompact = containerWidth < 780;
  const isNarrowMobile = containerWidth < 640;

  const totalCounts = useMemo(() => {
    let ok = 0;
    let run = 0;
    let warn = 0;
    let bad = 0;
    groups.forEach((g) => {
      ok += g.counts.ok;
      run += g.counts.run;
      warn += g.counts.warn;
      bad += g.counts.bad;
    });
    return computeProgressCounts({ ok, run, warn, bad });
  }, [groups]);

  // Compute progress counts per Bot from owned workspaces
  const botCountsById = useMemo(() => {
    const map = new Map<string, { ok: number; run: number; warn: number; bad: number }>();
    visibleBots.forEach((bot) => {
      map.set(bot.botId, { ok: 0, run: 0, warn: 0, bad: 0 });
    });
    groups.forEach((g) => {
      g.workspaces.forEach((ws) => {
        if (!ws.ownerBotId) return;
        const cur = map.get(ws.ownerBotId) ?? { ok: 0, run: 0, warn: 0, bad: 0 };
        cur.ok += ws.counts.ok;
        cur.run += ws.counts.run;
        cur.warn += ws.counts.warn;
        cur.bad += ws.counts.bad;
        map.set(ws.ownerBotId, cur);
      });
    });
    return map;
  }, [groups, visibleBots]);

  // Orthogonal connector rail between left bot ledger cards and right group bands
  const railHeight = Math.max(220, Math.max(visibleBots.length, groups.length) * 84 + 72);
  const orthoEdges: CommandCenterFlowSvgEdgeSpec[] = useMemo(() => {
    const botRows = visibleBots.map((bot, idx) => ({
      nodeKey: bot.nodeKey,
      y: 78 + idx * 80,
      bucket: classifyBotStatusBucket(bot),
    }));
    const groupRows = groups.map((g, idx) => ({
      groupKey: g.groupKey,
      y: 54 + idx * Math.max(82, Math.round((railHeight - 72) / Math.max(1, groups.length))),
      bucket: g.dominantBucket,
    }));
    const links: {
      fromBotNodeKey: string;
      toGroupKey: string;
      isBlocked: boolean;
      count: number;
    }[] = [];
    const seen = new Set<string>();
    groups.forEach((g) => {
      g.workspaces.forEach((ws) => {
        if (!ws.ownerBotId) return;
        const fromKey = `bot:${ws.ownerBotId}`;
        const key = `${fromKey}->${g.groupKey}`;
        if (seen.has(key)) return;
        seen.add(key);
        links.push({
          fromBotNodeKey: fromKey,
          toGroupKey: g.groupKey,
          isBlocked: ws.dominantBucket === "bad",
          count: ws.counts.total,
        });
      });
    });
    return computeFlowOrthogonalEdges({
      botRowCentersY: botRows,
      groupRowCentersY: groupRows,
      botToGroupLinks: links,
      width: 32,
    }).map((oe) => ({
      edgeKey: oe.edgeKey,
      d: oe.d,
      stroke: oe.isBlocked ? palette.bad : resolveBucketColor(oe.bucket, palette),
      strokeWidth: oe.isBlocked ? 2 : 1.4,
      dashed: oe.isBlocked,
      opacity: oe.isBlocked ? 0.9 : 0.6,
    }));
  }, [visibleBots, groups, palette, railHeight]);

  const primaryMember = topology.members[0] ?? null;

  const renderWorkspaceCard = (entry: CommandCenterWorkspaceEntry) => {
    const wg = entry.workspace;
    const isSelected = selectedKey === wg.nodeKey;
    const isFocused = focusedKey === wg.nodeKey;
    const bucketColor = resolveBucketColor(entry.dominantBucket, palette);
    const ariaLabel = t("botGraph.ccWorkspaceAriaLabel", {
      name: entry.workspaceLabel,
      done: entry.counts.ok,
      total: entry.counts.total,
    });
    const onWsPress = () => onSelect({ kind: "workspace", workspace: wg });

    return (
      <View
        key={wg.nodeKey}
        testID={`cc-flow-ws-${wg.workspaceId ?? wg.nodeKey}`}
        style={[
          styles.wsCard,
          isNarrowMobile && styles.wsCardMobileCompact,
          {
            backgroundColor: palette.surface1,
            borderColor: (() => {
              if (isSelected || isFocused) return palette.accent;
              if (entry.dominantBucket === "bad") return palette.badBorder;
              return palette.border;
            })(),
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
          style={styles.wsCardHead}
        >
          <View style={styles.wsCardTitleRow}>
            <View style={[styles.dotSmall, { backgroundColor: bucketColor }]} />
            <Text numberOfLines={1} style={[styles.wsCardTitle, { color: palette.text }]}>
              {entry.workspaceLabel}
            </Text>
          </View>
          <Text numberOfLines={1} style={[styles.wsCardMeta, { color: palette.textMuted }]}>
            {`${entry.counts.ok}/${entry.counts.total}`}
          </Text>
        </Pressable>

        <StackedProgressBar
          counts={entry.counts}
          palette={palette}
          height={5}
          testID={`cc-flow-ws-bar-${wg.workspaceId ?? wg.nodeKey}`}
        />

        {/* Layer 3: Agents (stratified by status in `project` mode, flat urgency-ordered in `status` mode) */}
        {groupBy === "project" ? (
          <View style={styles.stratifiedWrap}>
            {COMMAND_CENTER_STATUS_ORDER.filter(
              (bucket) => entry.agentsByBucket[bucket].length > 0,
            ).map((bucket) => {
              const bucketAgents = entry.agentsByBucket[bucket];
              const bColor = resolveBucketColor(bucket, palette);
              return (
                <View
                  key={`${wg.nodeKey}:strat:${bucket}`}
                  testID={`cc-flow-agent-stratum-${wg.workspaceId ?? wg.nodeKey}-${bucket}`}
                  style={styles.stratumBlock}
                >
                  <Text style={[styles.stratumHeader, { color: bColor }]}>
                    {`${getBucketLabel(bucket, t)} (${bucketAgents.length})`}
                  </Text>
                  {bucketAgents.map((agEntry) => {
                    const agAria = t("botGraph.ccSatelliteAriaLabel", {
                      title: agEntry.title,
                      status: getBucketLabel(agEntry.bucket, t),
                    });
                    const onAgPress = () => onSelect({ kind: "agent", agent: agEntry.agent });
                    return (
                      <Pressable
                        key={agEntry.agent.nodeKey}
                        accessibilityRole="button"
                        accessibilityLabel={agAria}
                        onPress={onAgPress}
                        {...webButtonProps(agAria, onAgPress)}
                        style={styles.agentRow}
                      >
                        <View style={[styles.agentDot, { backgroundColor: bColor }]} />
                        <Text
                          numberOfLines={1}
                          style={[styles.agentTitle, { color: palette.textSecondary }]}
                        >
                          {agEntry.title}
                        </Text>
                        <Text numberOfLines={1} style={[styles.agentStatusText, { color: bColor }]}>
                          {getBucketLabel(agEntry.bucket, t)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              );
            })}
          </View>
        ) : (
          <View style={styles.agentList}>
            {entry.agents.map((agEntry) => {
              const bColor = resolveBucketColor(agEntry.bucket, palette);
              const agAria = t("botGraph.ccSatelliteAriaLabel", {
                title: agEntry.title,
                status: getBucketLabel(agEntry.bucket, t),
              });
              const onAgPress = () => onSelect({ kind: "agent", agent: agEntry.agent });
              return (
                <Pressable
                  key={agEntry.agent.nodeKey}
                  accessibilityRole="button"
                  accessibilityLabel={agAria}
                  onPress={onAgPress}
                  {...webButtonProps(agAria, onAgPress)}
                  style={styles.agentRow}
                >
                  <View style={[styles.agentDot, { backgroundColor: bColor }]} />
                  <Text
                    numberOfLines={1}
                    style={[styles.agentTitle, { color: palette.textSecondary }]}
                  >
                    {agEntry.title}
                  </Text>
                  <Text numberOfLines={1} style={[styles.agentStatusText, { color: bColor }]}>
                    {getBucketLabel(agEntry.bucket, t)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        )}
      </View>
    );
  };

  return (
    <View
      testID="bot-live-canvas"
      style={[
        styles.matrixRoot,
        isCompact && styles.matrixRootCompact,
        isNarrowMobile && styles.matrixRootMobileCompact,
        { backgroundColor: palette.bg },
      ]}
    >
      {/* Column 1: Command Ledger (`@jerry` + active Bots) */}
      <View
        testID="cc-flow-command-ledger"
        style={[
          styles.ledgerCol,
          isCompact && styles.ledgerColCompact,
          isNarrowMobile && styles.ledgerColMobileCompact,
          {
            backgroundColor: palette.surface1,
            borderColor: palette.border,
          },
        ]}
      >
        <Text style={[styles.zoneTitle, { color: palette.textSecondary }]}>
          {t(
            visibleBots.length === 1
              ? "botGraph.ccFlowLedgerTitleOne"
              : "botGraph.ccFlowLedgerTitle",
            { count: visibleBots.length },
          )}
        </Text>

        {primaryMember
          ? (() => {
              const ownerLabel = sanitizeLiveText(primaryMember.name) || primaryMember.memberId;
              const ownerAria = t("botGraph.ccOwnerAriaLabel", {
                name: ownerLabel,
                done: totalCounts.ok,
                total: totalCounts.total,
              });
              const onOwnerPress = () => onSelect({ kind: "member", member: primaryMember });
              const isOwnerActive =
                selectedKey === primaryMember.nodeKey || focusedKey === primaryMember.nodeKey;
              return (
                <Pressable
                  testID={`graph-node-${primaryMember.nodeKey}`}
                  accessibilityRole="button"
                  accessibilityLabel={ownerAria}
                  onPress={onOwnerPress}
                  onFocus={() => setFocusedKey(primaryMember.nodeKey)}
                  onBlur={() =>
                    setFocusedKey((cur) => (cur === primaryMember.nodeKey ? null : cur))
                  }
                  {...webButtonProps(ownerAria, onOwnerPress)}
                  style={[
                    styles.ownerLedgerCard,
                    {
                      backgroundColor: ownerRing.innerBackgroundColor,
                      borderColor: isOwnerActive ? palette.accent : ownerRing.outerBorderColor,
                      borderWidth: isOwnerActive ? 2.5 : 1.5,
                    },
                  ]}
                >
                  <View style={styles.ownerLedgerTop}>
                    <View style={styles.ownerLedgerNameRow}>
                      <Icon name="User" size={14} color={ownerRing.innerBorderColor} />
                      <Text
                        numberOfLines={1}
                        style={[styles.ownerLedgerName, { color: palette.text }]}
                      >
                        {ownerLabel}
                      </Text>
                    </View>
                    <Text style={[styles.ratioMono, { color: palette.text }]}>
                      {`${totalCounts.ok}/${totalCounts.total}`}
                    </Text>
                  </View>
                  <StackedProgressBar
                    counts={totalCounts}
                    palette={palette}
                    height={6}
                    testID="cc-flow-total-bar"
                  />
                  <Text style={[styles.ledgerSummaryText, { color: palette.textMuted }]}>
                    {t("botGraph.ccFlowLedgerSummary", {
                      ok: totalCounts.ok,
                      run: totalCounts.run,
                      warn: totalCounts.warn,
                      bad: totalCounts.bad,
                    })}
                  </Text>
                </Pressable>
              );
            })()
          : null}

        {visibleBots.map((bot) => {
          const shortLabel = getBotDisplayShortLabel(bot);
          const bucket = classifyBotStatusBucket(bot);
          const bColor = resolveBucketColor(bucket, palette);
          const counts = computeProgressCounts(
            botCountsById.get(bot.botId) ?? { ok: 0, run: 0, warn: 0, bad: 0 },
          );
          const isSelected = selectedKey === bot.nodeKey;
          const isFocused = focusedKey === bot.nodeKey;
          const statusLabel = getBucketLabel(bucket, t);
          const onBotPress = () => onSelect({ kind: "bot", bot });
          const ariaLabel = t("botGraph.ccBotAriaLabel", {
            name: shortLabel,
            status: statusLabel,
          });
          return (
            <View
              key={bot.nodeKey}
              style={[
                styles.botLedgerCard,
                {
                  backgroundColor: palette.surface2,
                  borderColor: (() => {
                    if (isSelected || isFocused) return palette.accent;
                    if (bucket === "bad") return palette.badBorder;
                    return palette.border;
                  })(),
                },
              ]}
            >
              <View style={styles.botLedgerTop}>
                <Pressable
                  testID={`graph-node-${bot.nodeKey}`}
                  accessibilityRole="button"
                  accessibilityLabel={ariaLabel}
                  onPress={onBotPress}
                  onFocus={() => setFocusedKey(bot.nodeKey)}
                  onBlur={() => setFocusedKey((cur) => (cur === bot.nodeKey ? null : cur))}
                  {...webButtonProps(ariaLabel, onBotPress)}
                  style={styles.botLedgerIdentity}
                >
                  <BotAvatar
                    avatar={bot.avatar}
                    avatarDataUri={bot.avatarDataUri}
                    size={24}
                    status={bot.status}
                    showBadges={false}
                    theme={theme}
                  />
                  <View style={styles.botLedgerNameWrap}>
                    <Text numberOfLines={1} style={[styles.botLedgerName, { color: palette.text }]}>
                      {shortLabel}
                    </Text>
                    <Text
                      numberOfLines={2}
                      style={[styles.botLedgerRole, { color: palette.textMuted }]}
                    >
                      {sanitizeLiveText(bot.name) || shortLabel}
                    </Text>
                  </View>
                </Pressable>
                <View style={styles.botLedgerRight}>
                  <Text style={[styles.ratioMono, { color: palette.text }]}>
                    {`${counts.ok}/${counts.total}`}
                  </Text>
                  <Pressable
                    testID={`bot-badge-status-${bot.botId}`}
                    accessibilityRole="button"
                    accessibilityLabel={ariaLabel}
                    onPress={() => {
                      if (bucket === "bad" && onOpenBotBlockedTasks) {
                        onOpenBotBlockedTasks(bot);
                      } else {
                        onBotPress();
                      }
                    }}
                    style={[
                      styles.statusChip,
                      {
                        backgroundColor: resolveBucketSoftColor(bucket, palette),
                        borderColor: resolveBucketBorderColor(bucket, palette),
                      },
                    ]}
                  >
                    <Text style={[styles.statusChipText, { color: bColor }]}>{statusLabel}</Text>
                  </Pressable>
                </View>
              </View>
              <StackedProgressBar
                counts={counts}
                palette={palette}
                height={5}
                testID={`cc-flow-bot-bar-${bot.botId}`}
              />
            </View>
          );
        })}
      </View>

      {/* Orthogonal Right-Angle SVG Connector Rail */}
      {!isCompact ? (
        <View style={styles.connectorRail} pointerEvents="none">
          <CommandCenterFlowOrthogonalSvg width={32} height={railHeight} edges={orthoEdges} />
        </View>
      ) : null}

      {/* Column 2: Strict 3-layer grouped matrix */}
      <View testID="cc-flow-matrix-area" style={styles.matrixArea}>
        <Text style={[styles.zoneTitle, { color: palette.textSecondary }]}>
          {groupBy === "status"
            ? t("botGraph.ccFlowMatrixTitleStatus")
            : t("botGraph.ccFlowMatrixTitleProject")}
        </Text>

        {groups.map((group) => {
          const gColor = resolveBucketColor(group.dominantBucket, palette);
          return (
            <View
              key={group.groupKey}
              testID={`cc-flow-group-${group.groupKey}`}
              style={[
                styles.groupCard,
                isNarrowMobile && styles.groupCardMobileCompact,
                {
                  backgroundColor: palette.surface1,
                  borderColor: resolveBucketBorderColor(group.dominantBucket, palette),
                },
              ]}
            >
              <View style={styles.groupHead}>
                <View style={styles.groupTitleRow}>
                  <View style={[styles.dotSmall, { backgroundColor: gColor }]} />
                  <Text numberOfLines={1} style={[styles.groupTitle, { color: palette.text }]}>
                    {group.label}
                  </Text>
                  <Text style={[styles.groupMeta, { color: palette.textMuted }]}>
                    {groupBy === "status"
                      ? t("botGraph.ccGroupStatusMeta", {
                          ws: group.workspaceCount,
                          proj: group.projectSubgroups.length,
                        })
                      : t("botGraph.ccGroupProjectMeta", {
                          ws: group.workspaceCount,
                        })}
                  </Text>
                </View>
                <Text style={[styles.ratioMono, { color: palette.text }]}>
                  {`${group.counts.ok}/${group.counts.total} (${group.counts.okPct}%)`}
                </Text>
              </View>

              <StackedProgressBar
                counts={group.counts}
                palette={palette}
                height={6}
                testID={`cc-flow-group-bar-${group.groupKey}`}
              />

              {groupBy === "status" ? (
                <View style={styles.subGroupList}>
                  {group.projectSubgroups.map((sub) => (
                    <View
                      key={`${group.groupKey}:${sub.projectKey}`}
                      testID={`cc-flow-subproj-${group.groupKey}-${sub.projectKey}`}
                      style={[
                        styles.projectSubBox,
                        isNarrowMobile && styles.projectSubBoxMobileCompact,
                        {
                          borderColor: palette.border,
                          backgroundColor: palette.surface2,
                        },
                      ]}
                    >
                      <View style={styles.subProjHead}>
                        <Text
                          numberOfLines={1}
                          style={[styles.subProjTitle, { color: palette.textSecondary }]}
                        >
                          {sub.projectLabel}
                        </Text>
                        <Text style={[styles.subProjCount, { color: palette.textMuted }]}>
                          {`${sub.counts.ok}/${sub.counts.total}`}
                        </Text>
                      </View>
                      <View style={styles.wsGrid}>
                        {sub.workspaces.map((ws) => renderWorkspaceCard(ws))}
                      </View>
                    </View>
                  ))}
                </View>
              ) : (
                <View style={styles.wsGrid}>
                  {group.workspaces.map((ws) => renderWorkspaceCard(ws))}
                </View>
              )}
            </View>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  matrixRoot: {
    flexDirection: "row",
    alignItems: "flex-start",
    padding: 14,
    gap: 0,
    minWidth: 0,
  },
  matrixRootCompact: {
    flexDirection: "column",
    gap: 12,
  },
  matrixRootMobileCompact: {
    paddingHorizontal: 4,
    paddingVertical: 8,
    paddingBottom: 24,
    gap: 8,
  },
  ledgerCol: {
    width: 268,
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    gap: 8,
    flexShrink: 0,
  },
  ledgerColCompact: {
    width: "100%",
  },
  ledgerColMobileCompact: {
    padding: 6,
  },
  connectorRail: {
    width: 32,
    flexShrink: 0,
    alignItems: "center",
  },
  matrixArea: {
    flex: 1,
    minWidth: 0,
    gap: 10,
  },
  zoneTitle: {
    fontSize: 11,
    fontWeight: "600",
    marginBottom: 2,
  },
  ownerLedgerCard: {
    borderWidth: 1.5,
    borderRadius: 10,
    padding: 10,
    gap: 6,
  },
  ownerLedgerTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  ownerLedgerNameRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  ownerLedgerName: {
    fontSize: 12,
    fontWeight: "600",
  },
  ledgerSummaryText: {
    fontSize: 10,
  },
  botLedgerCard: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 9,
    gap: 6,
  },
  botLedgerTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  botLedgerIdentity: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  botLedgerNameWrap: {
    flex: 1,
    minWidth: 0,
  },
  botLedgerName: {
    fontSize: 12,
    fontWeight: "600",
  },
  botLedgerRole: {
    fontSize: 10,
  },
  botLedgerRight: {
    alignItems: "flex-end",
    gap: 2,
    flexShrink: 0,
  },
  ratioMono: {
    fontSize: 10,
    fontWeight: "600",
  },
  statusChip: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  statusChipText: {
    fontSize: 10,
    fontWeight: "600",
  },
  stackedTrack: {
    width: "100%",
    flexDirection: "row",
    overflow: "hidden",
  },
  groupCard: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    gap: 8,
  },
  groupCardMobileCompact: {
    padding: 6,
  },
  groupHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    flexWrap: "wrap",
  },
  groupTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  groupTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  groupMeta: {
    fontSize: 10,
  },
  dotSmall: {
    width: 7,
    height: 7,
    borderRadius: 4,
    flexShrink: 0,
  },
  subGroupList: {
    gap: 8,
  },
  projectSubBox: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 8,
    gap: 6,
  },
  projectSubBoxMobileCompact: {
    padding: 4,
  },
  subProjHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  subProjTitle: {
    fontSize: 11,
    fontWeight: "600",
  },
  subProjCount: {
    fontSize: 10,
  },
  wsGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  wsCard: {
    minWidth: 210,
    flexGrow: 1,
    flexBasis: 220,
    borderWidth: 1,
    borderRadius: 9,
    padding: 9,
    gap: 6,
  },
  wsCardMobileCompact: {
    padding: 6,
    minWidth: 0,
    flexBasis: "100%",
  },
  wsCardHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  wsCardTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  wsCardTitle: {
    fontSize: 11,
    fontWeight: "600",
  },
  wsCardMeta: {
    fontSize: 10,
    fontWeight: "600",
  },
  stratifiedWrap: {
    gap: 4,
  },
  stratumBlock: {
    gap: 2,
  },
  stratumHeader: {
    fontSize: 10,
    fontWeight: "600",
  },
  agentList: {
    gap: 3,
  },
  agentRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 1,
  },
  agentDot: {
    width: 5,
    height: 5,
    borderRadius: 3,
    flexShrink: 0,
  },
  agentTitle: {
    fontSize: 10,
    flex: 1,
    minWidth: 0,
  },
  agentStatusText: {
    fontSize: 10,
    fontWeight: "500",
    flexShrink: 0,
  },
});
