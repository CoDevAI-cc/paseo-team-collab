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
  computeEcosystemGalaxyLayout,
  computeMergedEdgeCount,
  resolveBucketBorderColor,
  resolveBucketColor,
  resolveBucketSoftColor,
  type CommandCenterGroupBy,
  type CommandCenterGroupEntry,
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

export interface BotCommandCenterEcoViewProps {
  topology: BotGraphTopologyPayload;
  extraEdges?: readonly BotGraphTopologyEdge[];
  visibleBots: readonly BotGraphTopologyBotNode[];
  groups: readonly CommandCenterGroupEntry[];
  groupBy: CommandCenterGroupBy;
  show30dOverlay: boolean;
  motionEnabled: boolean;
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

/**
 * Organic Galaxy / Ecosystem view for Command Center v3.
 * - Single logical pixel coordinate frame (`ecoLayout.width × ecoLayout.height`) shared 1:1
 *   between SVG backdrop (rings/satellites/links) and HTML orbs, scaled uniformly together so
 *   rings and nodes never drift on narrow, desktop, or ultrawide viewports.
 * - Strictly separates left Command Orbit from right Status clusters (zero CMO/OPS overlap).
 * - Zero rectangular outer boxes, zero trigger nodes, zero empty workspaces.
 */
export function BotCommandCenterEcoView({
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

  // Uniform fit-to-view scale shared by SVG + HTML inside one parent frame (web only; native stays 1:1 inside scroll views).
  // Caps scale by both container width and visible stage height so bottom badges never clip at 1440×900 or 1280×800.
  const fitScale = useMemo(() => {
    if (Platform.OS !== "web") {
      return 1;
    }
    const safeContainerW = Math.max(320, containerWidth - 6);
    const widthScale = Math.min(1, safeContainerW / ecoLayout.width);
    let heightScale = 1;
    if (availableHeight > 120) {
      heightScale = Math.min(1, (availableHeight - 16) / ecoLayout.height);
    } else if (safeContainerW >= 960) {
      // Frame-1 conservative cap before onLayout reports stage height (keeps scaledH <= 580px at 1440×900)
      heightScale = groupBy === "project" ? 0.74 : 0.78;
    }
    return Math.max(0.68, Math.min(1, widthScale, heightScale));
  }, [availableHeight, containerWidth, ecoLayout.height, ecoLayout.width, groupBy]);

  const scaledW = Math.round(ecoLayout.width * fitScale);
  const scaledH = Math.round(ecoLayout.height * fitScale);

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
      ecoLayout.edges.map((ep) => {
        const isActive = hoveredEdgeKey === ep.edgeKey || selectedKey === ep.edgeKey;
        let stroke = resolveBucketColor(ep.bucket, palette);
        if (ep.isHistory) {
          stroke = palette.textMuted;
        } else if (ep.isBlocked) {
          stroke = palette.bad;
        }
        let strokeWidth = 1.5;
        if (isActive) {
          strokeWidth = 2.6;
        } else if (ep.isBlocked) {
          strokeWidth = 2.1;
        }
        let dashArray: string | undefined;
        if (ep.isHistory) {
          dashArray = "2 4";
        } else if (ep.isBlocked) {
          dashArray = "5 4";
        }
        let opacity = 0.62;
        if (isActive) {
          opacity = 1;
        } else if (ep.isHistory) {
          opacity = 0.42;
        } else if (ep.isBlocked) {
          opacity = 0.85;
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
    [ecoLayout.edges, handleEdgePress, hoveredEdgeKey, selectedKey, palette, t],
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
    const size = owner.r * 2;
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
            left: owner.cx - owner.r,
            top: owner.cy - owner.r,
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
              borderRadius: owner.r,
              backgroundColor: ownerRing.innerBackgroundColor,
              borderColor: isSelected || isFocused ? palette.accent : ownerRing.outerBorderColor,
              borderWidth,
            },
          ]}
        >
          <View testID={`owner-center-ring-${owner.member.memberId}`} style={styles.ownerOrbInner}>
            <Icon name="User" size={isPrimary ? 16 : 12} color={ownerRing.innerBorderColor} />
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
    fitScale < 1 && Platform.OS === "web"
      ? ({
          transform: `scale(${fitScale.toFixed(4)})`,
          transformOrigin: "top left",
        } as object)
      : undefined;

  return (
    <View
      testID="bot-live-canvas"
      style={[
        styles.outerFrame,
        {
          width: scaledW,
          height: scaledH,
          backgroundColor: palette.bg,
        },
      ]}
    >
      <View
        style={[
          styles.canvasShell,
          {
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
          orbitStroke={withColorAlpha(palette.accent, palette.isDark ? 0.3 : 0.25)}
          accentColor={palette.accent}
          clusters={svgClusters}
          edges={svgEdges}
          rings={svgRings}
          satellites={svgSatellites}
          motionEnabled={motionEnabled}
          isDark={palette.isDark}
        />

        {/* Top-right short edge count legend note (P2 CMO clarity) */}
        <View
          testID="cc-eco-edge-count-note"
          pointerEvents="none"
          style={{
            position: "absolute",
            right: 16,
            top: 10,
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
                  <Text numberOfLines={1} style={[styles.clusterPillText, { color: palette.text }]}>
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
                      top: Math.max(16, sc.cy - sc.ry - 14),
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
          .filter((ep) => ep.sourceEdges.length > 0)
          .map((ep) => {
            let stroke = resolveBucketColor(ep.bucket, palette);
            if (ep.isHistory) {
              stroke = palette.textMuted;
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

              {/* Non-overlapping bot label + status badge underneath orb */}
              <View style={[styles.botCaptionWrap, { top: orbSize + 2, left: bn.r - 56 }]}>
                <Text numberOfLines={1} style={[styles.botShortLabel, { color: palette.text }]}>
                  {bn.shortLabel}
                </Text>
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
                  <Text numberOfLines={1} style={[styles.botStatusText, { color: bucketColor }]}>
                    {badgeLabel}
                  </Text>
                </Pressable>
              </View>

              {/* Compact corner schedule pill outside the orb */}
              {scheduleBadgeText ? (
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
              ) : null}

              {/* Optional 30d history count pill when overlay is active */}
              {show30dOverlay ? (
                <View
                  testID={`bot-badge-hist-${bot.botId}`}
                  style={[
                    styles.botHistPill,
                    {
                      backgroundColor: palette.surface2,
                      borderColor: palette.borderStrong,
                    },
                  ]}
                >
                  <Text style={[styles.botHistText, { color: palette.textSecondary }]}>
                    {t("botGraph.liveHistoryBadge", { count: corners.historyCount })}
                  </Text>
                </View>
              ) : null}

              {/* Outgoing blocked/summary count hotspot */}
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
                      backgroundColor: palette.bad,
                      borderColor: palette.surface1,
                    },
                  ]}
                >
                  <Text style={[styles.botBlockedCornerText, { color: palette.badFg }]}>
                    {blockedCount}
                  </Text>
                </Pressable>
              ) : (
                (() => {
                  const outLabel = formatOutgoingSummaryLabel(
                    bot.outgoingSummary,
                    outgoingFormatters,
                  );
                  if (!outLabel) return null;
                  return (
                    <Pressable
                      testID={`bot-badge-out-${bot.botId}`}
                      accessibilityRole="button"
                      accessibilityLabel={outLabel}
                      onPress={onBotPress}
                      style={[
                        styles.botOutSummaryPill,
                        {
                          backgroundColor: palette.surface2,
                          borderColor: palette.border,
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
                  );
                })()
              )}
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
                      isSelected || isFocused ? palette.accent : withColorAlpha(bucketColor, 0.45),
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
                <Text numberOfLines={1} style={[styles.wsAgentsSub, { color: palette.textMuted }]}>
                  {t("botGraph.ccWsAgentsShort", { count: wn.entry.counts.total })}
                </Text>
              </Pressable>

              <View
                pointerEvents="none"
                style={[styles.wsLabelWrap, { top: size + 8, left: wn.r - 72 }]}
              >
                <Text
                  testID={`cc-eco-ws-label-${wg.workspaceId ?? wg.nodeKey}`}
                  numberOfLines={1}
                  style={[
                    styles.wsLabelText,
                    {
                      color: palette.textSecondary,
                      backgroundColor: withColorAlpha(palette.bg, 0.88),
                    },
                  ]}
                >
                  {wn.label}
                </Text>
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
          );
        })}
      </View>
    </View>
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
    gap: 1,
  },
  ownerNameText: {
    fontSize: 11,
    fontWeight: "600",
  },
  ownerSubText: {
    fontSize: 10,
  },
  botOrb: {
    alignItems: "center",
    justifyContent: "center",
  },
  botCaptionWrap: {
    position: "absolute",
    width: 112,
    alignItems: "center",
    gap: 2,
  },
  botShortLabel: {
    fontSize: 11,
    fontWeight: "600",
    textAlign: "center",
  },
  botStatusPill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  botStatusText: {
    fontSize: 10,
    fontWeight: "600",
  },
  botScheduleDot: {
    position: "absolute",
    top: -12,
    left: -18,
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    minHeight: 18,
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 9,
    borderWidth: 1,
  },
  botScheduleText: {
    fontSize: 10,
    fontWeight: "600",
  },
  edgeCap: {
    position: "absolute",
    minWidth: 20,
    height: 18,
    paddingHorizontal: 4,
    borderRadius: 9,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 6,
  },
  edgeCapText: {
    fontSize: 10,
    fontWeight: "600",
  },
  botBlockedCorner: {
    position: "absolute",
    top: -6,
    right: -6,
    minWidth: 18,
    height: 18,
    paddingHorizontal: 4,
    borderRadius: 9,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  botBlockedCornerText: {
    fontSize: 10,
    fontWeight: "700",
  },
  botOutSummaryPill: {
    position: "absolute",
    top: -12,
    right: -22,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 5,
    paddingVertical: 1,
    maxWidth: 96,
  },
  botOutSummaryText: {
    fontSize: 10,
    fontWeight: "500",
  },
  botHistPill: {
    position: "absolute",
    bottom: -36,
    left: 2,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 5,
    paddingVertical: 1,
  },
  botHistText: {
    fontSize: 10,
  },
  wsOrb: {
    alignItems: "center",
    justifyContent: "center",
    padding: 2,
  },
  wsRatioText: {
    fontSize: 11,
    fontWeight: "600",
  },
  wsAgentsSub: {
    fontSize: 10,
  },
  wsLabelWrap: {
    position: "absolute",
    width: 144,
    alignItems: "center",
  },
  wsLabelText: {
    fontSize: 10,
    fontWeight: "500",
    textAlign: "center",
    paddingHorizontal: 4,
    borderRadius: 4,
  },
  wsStatusBadge: {
    marginTop: 2,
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
