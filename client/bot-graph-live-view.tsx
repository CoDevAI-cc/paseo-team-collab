import React, { useEffect, useMemo, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  inferOrgArchetype,
  type BotGraphOrgArchetype,
  type BotGraphRootTaskChoice,
  type BotGraphTopologyBotNode,
  type BotGraphTopologyEdge,
  type BotGraphTopologyPayload,
} from "../shared/contracts.js";
import { isDarkSurface } from "../shared/identity-palette.js";
import { withColorAlpha } from "./appearance.js";
import {
  BotCommandCenterEcoView,
  ECO_NARROW_BREAKPOINT,
  type EcoViewMode,
} from "./bot-command-center-eco-view.js";
import { BotCommandCenterFlowView } from "./bot-command-center-flow-view.js";
import { buildCommandCenterGroups, type CommandCenterGroupBy } from "./bot-command-center-model.js";
import { BotCommandCenterTaskPanel } from "./bot-command-center-task-panel.js";
import {
  buildCommandCenterPalette,
  type CommandCenterPalette,
} from "./bot-command-center-theme.js";
import { BotDigitalOfficeView, OFFICE_NARROW_BREAKPOINT } from "./bot-digital-office-view.js";
import type { BotGraphSelection } from "./bot-graph-detail-drawer.js";
import {
  buildTopologyNodeToBotResolver,
  filterLiveWorkspaces,
  getBotDisplayShortLabel,
  isSilentIdleBot,
} from "./bot-graph-live-model.js";
import { useTeamCollabTranslation, type TeamCollabTranslateFn } from "./messages.js";
import { prefersReducedMotionWeb, subscribePrefersReducedMotionWeb } from "./web.js";

export type CommandCenterDiagramMode = "eco" | "flow" | "office";
export type MobileLivePane = "tasks" | "eco" | "flow" | "office";

export interface BotGraphLiveViewProps {
  topology: BotGraphTopologyPayload;
  historyOverlayEdges?: readonly BotGraphTopologyEdge[];
  show30dOverlay: boolean;
  showIdleBots: boolean;
  hideRightRail?: boolean;
  isActive?: boolean;
  mobileCompact?: boolean;
  mobileLivePane?: MobileLivePane;
  onChangeMobileLivePane?(next: MobileLivePane): void;
  groupBy?: CommandCenterGroupBy;
  onChangeGroupBy?(next: CommandCenterGroupBy): void;
  showLegend?: boolean;
  onToggleLegend?(): void;
  motionEnabled?: boolean;
  onToggleMotion?(): void;
  diagramMode?: CommandCenterDiagramMode;
  ecoViewMode?: EcoViewMode;
  onChangeEcoViewMode?(next: EcoViewMode): void;
  defaultGroupBy?: CommandCenterGroupBy;
  selectedKey: string | null;
  containerWidth: number;
  theme: PluginHostProps["theme"];
  hostId?: string;
  actorMemberId?: string | null;
  palette?: CommandCenterPalette;
  onToggle30dOverlay(): void;
  onToggleIdleBots(): void;
  onClearSelection?(): void;
  onSelect(selection: BotGraphSelection): void;
  onOpenBotSchedules(bot: BotGraphTopologyBotNode): void;
  onOpenBotBlockedTasks?(bot: BotGraphTopologyBotNode): void;
  onOpenBlockedForRoot?(choice: BotGraphRootTaskChoice): void;
  onOpenRootTask(rootTaskId: string): void;
  onJumpToTriggers(): void;
  onJumpToArchivedWorkspaces(): void;
  onOpenEmptyWorkspaces?(): void;
  onTaskMutated?(): void;
  onToast?(toast: { tone: "ok" | "warn" | "bad"; message: string }): void;
}

function getArchetypeLabel(archetype: BotGraphOrgArchetype, t: TeamCollabTranslateFn): string {
  if (archetype === "single") return t("botGraph.archetypeSingle");
  if (archetype === "flat") return t("botGraph.archetypeFlat");
  if (archetype === "hybrid") return t("botGraph.archetypeHybrid");
  return t("botGraph.archetypeHubSpoke");
}

export function BotGraphLiveView({
  topology,
  historyOverlayEdges,
  show30dOverlay,
  showIdleBots,
  hideRightRail = false,
  mobileCompact = false,
  mobileLivePane,
  onChangeMobileLivePane,
  groupBy: groupByProp,
  onChangeGroupBy,
  showLegend: showLegendProp,
  onToggleLegend,
  motionEnabled: motionEnabledProp,
  onToggleMotion,
  diagramMode = "eco",
  ecoViewMode,
  onChangeEcoViewMode,
  defaultGroupBy = "status",
  selectedKey,
  containerWidth,
  theme,
  hostId,
  actorMemberId = null,
  palette,
  onToggle30dOverlay,
  onToggleIdleBots,
  onClearSelection,
  onSelect,
  onOpenBotSchedules,
  onOpenBotBlockedTasks,
  onOpenBlockedForRoot,
  onOpenRootTask,
  onJumpToTriggers,
  onJumpToArchivedWorkspaces,
  onOpenEmptyWorkspaces,
  onTaskMutated,
  onToast,
}: BotGraphLiveViewProps) {
  const { t } = useTeamCollabTranslation();
  const activePalette = useMemo(
    () => palette ?? buildCommandCenterPalette(isDarkSurface(theme.colors.surface0)),
    [palette, theme.colors.surface0],
  );
  const fallbackBotLabel = t("botGraph.liveFallbackBot");
  const fallbackWorkspaceLabel = t("botGraph.liveFallbackWorkspace");

  const [internalGroupBy, setInternalGroupBy] = useState<CommandCenterGroupBy>(defaultGroupBy);
  const [internalShowLegend, setInternalShowLegend] = useState(false);
  const [internalMobilePane, setInternalMobilePane] = useState<MobileLivePane>("tasks");
  const [stageHeight, setStageHeight] = useState<number>(0);
  const [systemReducedMotion, setSystemReducedMotion] = useState<boolean>(() =>
    prefersReducedMotionWeb(),
  );
  const [userMotionOverride, setUserMotionOverride] = useState<boolean | null>(null);

  const groupBy = groupByProp ?? internalGroupBy;
  const setGroupBy = (next: CommandCenterGroupBy) => {
    setInternalGroupBy(next);
    onChangeGroupBy?.(next);
  };
  const showLegend = showLegendProp ?? internalShowLegend;
  const handleToggleLegend = () => {
    if (onToggleLegend) onToggleLegend();
    else setInternalShowLegend((cur) => !cur);
  };
  const activeMobilePane: MobileLivePane = mobileLivePane ?? internalMobilePane;
  const handleChangeMobilePane = (next: MobileLivePane) => {
    setInternalMobilePane(next);
    onChangeMobileLivePane?.(next);
  };
  const effectiveDiagramMode: CommandCenterDiagramMode =
    mobileCompact && activeMobilePane !== "tasks" ? activeMobilePane : diagramMode;

  // Respect OS `prefers-reduced-motion` on mount and live changes, with guaranteed unmount cleanup
  useEffect(() => {
    setSystemReducedMotion(prefersReducedMotionWeb());
    return subscribePrefersReducedMotionWeb((reduced) => {
      setSystemReducedMotion(reduced);
      if (reduced) {
        setUserMotionOverride(null);
      }
    });
  }, []);

  const motionEnabled = motionEnabledProp ?? userMotionOverride ?? !systemReducedMotion;
  const handleToggleMotion = () => {
    if (onToggleMotion) onToggleMotion();
    else setUserMotionOverride(!motionEnabled);
  };

  const isWideSplit = containerWidth >= 1020 && !hideRightRail;
  const isCompactHeader = containerWidth < 760;
  const rightRailWidth = isWideSplit
    ? Math.min(400, Math.max(320, Math.min(372, Math.round(containerWidth * 0.34))))
    : containerWidth;
  const graphPanelWidth = isWideSplit
    ? Math.max(580, containerWidth - rightRailWidth - 12)
    : containerWidth;

  const { visible: visibleWorkspaces, omittedCount: locallyDroppedWs } = useMemo(
    () => filterLiveWorkspaces(topology.workspaceGroups),
    [topology.workspaceGroups],
  );

  const silentIdleBots = useMemo(
    () => topology.bots.filter((bot) => isSilentIdleBot(bot, visibleWorkspaces)),
    [topology.bots, visibleWorkspaces],
  );

  const visibleBots = useMemo(
    () =>
      (showIdleBots
        ? topology.bots
        : topology.bots.filter((bot) => !isSilentIdleBot(bot, visibleWorkspaces))
      ).filter((bot) => bot.hidden !== true),
    [topology.bots, visibleWorkspaces, showIdleBots],
  );

  // Fold `thread:` / `task:` endpoints to `bot:` so live collab edges are never misclassified as `flat`
  const archetypeInfo = useMemo(() => {
    const resolveNodeToBotKey = buildTopologyNodeToBotResolver(topology);
    return inferOrgArchetype({
      bots: visibleBots,
      edges: topology.edges,
      threads: topology.threads,
      tasks: topology.tasks,
      resolveNodeToBotKey,
    });
  }, [topology, visibleBots]);

  const statusGroupLabels = useMemo(
    () => ({
      bad: t("botGraph.ccGroupBlocked"),
      warn: t("botGraph.ccGroupPending"),
      run: t("botGraph.ccGroupRunning"),
      ok: t("botGraph.ccGroupSettled"),
    }),
    [t],
  );

  const groupedData = useMemo(
    () =>
      buildCommandCenterGroups({
        topology,
        visibleBots,
        visibleWorkspaces,
        groupBy,
        fallbackWorkspaceLabel,
        statusGroupLabels,
      }),
    [topology, visibleBots, visibleWorkspaces, groupBy, fallbackWorkspaceLabel, statusGroupLabels],
  );

  const omittedTriggers = Math.max(
    topology.hiddenSummary?.omittedTriggers ?? 0,
    topology.triggers.length,
  );
  const omittedEmptyWorkspaces = Math.max(
    topology.hiddenSummary?.omittedEmptyWorkspaces ?? 0,
    locallyDroppedWs,
  );
  const omittedIdleBotsCount = silentIdleBots.length;
  const showFooter = omittedTriggers > 0 || omittedEmptyWorkspaces > 0 || omittedIdleBotsCount > 0;
  const idleBotNames = silentIdleBots
    .map((b) => getBotDisplayShortLabel(b, fallbackBotLabel))
    .join(" / ");

  let modeHintKey:
    | "botGraph.ccFlowHintStatus"
    | "botGraph.ccFlowHintProject"
    | "botGraph.ccEcoHintStatus"
    | "botGraph.ccEcoHintProject"
    | null = null;
  if (effectiveDiagramMode === "flow") {
    modeHintKey = groupBy === "status" ? "botGraph.ccFlowHintStatus" : "botGraph.ccFlowHintProject";
  } else if (effectiveDiagramMode === "eco") {
    modeHintKey = groupBy === "status" ? "botGraph.ccEcoHintStatus" : "botGraph.ccEcoHintProject";
  }

  const isEcoListMode =
    effectiveDiagramMode === "eco" &&
    (Platform.OS !== "web" ||
      (graphPanelWidth < ECO_NARROW_BREAKPOINT && (ecoViewMode ?? "list") === "list"));
  const isOfficeFallbackList =
    effectiveDiagramMode === "office" &&
    (Platform.OS !== "web" || graphPanelWidth <= OFFICE_NARROW_BREAKPOINT);
  const isVisualCanvasMode = !isEcoListMode && !isOfficeFallbackList;
  const hideCanvasToolbar = mobileCompact;

  const ecoUsesHorizontalScroll = Platform.OS === "web" && graphPanelWidth >= ECO_NARROW_BREAKPOINT;

  const ecoInner = (
    <BotCommandCenterEcoView
      topology={topology}
      extraEdges={show30dOverlay ? historyOverlayEdges : undefined}
      visibleBots={visibleBots}
      groups={groupedData.groups}
      groupBy={groupBy}
      show30dOverlay={show30dOverlay}
      motionEnabled={motionEnabled}
      ecoViewMode={ecoViewMode}
      onChangeEcoViewMode={onChangeEcoViewMode}
      selectedKey={selectedKey}
      containerWidth={graphPanelWidth}
      availableHeight={stageHeight}
      palette={activePalette}
      theme={theme}
      onSelect={onSelect}
      onOpenBotSchedules={onOpenBotSchedules}
      onOpenBotBlockedTasks={onOpenBotBlockedTasks}
    />
  );

  let ecoContent: React.ReactNode = null;
  if (effectiveDiagramMode === "eco") {
    ecoContent = mobileCompact ? (
      ecoInner
    ) : (
      <ScrollView
        style={[styles.stageScrollV, { backgroundColor: activePalette.bg }]}
        contentContainerStyle={styles.stageScrollVContent}
      >
        {ecoInner}
      </ScrollView>
    );
  }

  const graphPanelContent = (
    <View
      testID="bot-live-graph-panel"
      style={[
        styles.panel,
        isWideSplit && styles.graphPanelWide,
        { backgroundColor: activePalette.surface1, borderColor: activePalette.border },
      ]}
    >
      {/* Compact single-row canvas toolbar: hidden in list modes & mobile compact (moved to ⋯ drawer) */}
      {!hideCanvasToolbar ? (
        <View
          testID="bot-live-canvas-header"
          style={[
            isCompactHeader ? styles.panelHeadStacked : styles.panelHead,
            {
              borderBottomColor: activePalette.border,
              backgroundColor: activePalette.surface1,
            },
          ]}
        >
          <View style={styles.toolbarLeft}>
            {/* Dual grouping switcher: 按状态 / 按项目 */}
            <View
              testID="cc-groupby-toggle"
              style={[
                styles.segmentedWrap,
                {
                  backgroundColor: activePalette.surface2,
                  borderColor: activePalette.border,
                },
              ]}
            >
              <Text style={[styles.segmentedPrefix, { color: activePalette.textMuted }]}>
                {t("botGraph.ccGroupByLabel")}
              </Text>
              <Pressable
                testID="cc-groupby-status"
                accessibilityRole="button"
                accessibilityState={{ selected: groupBy === "status" }}
                onPress={() => setGroupBy("status")}
                style={[
                  styles.segmentedBtn,
                  groupBy === "status" && {
                    backgroundColor: activePalette.surface1,
                    borderColor: activePalette.borderStrong,
                    borderWidth: 1,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.segmentedText,
                    {
                      color: groupBy === "status" ? activePalette.text : activePalette.textMuted,
                      fontWeight: groupBy === "status" ? "600" : "500",
                    },
                  ]}
                >
                  {t("botGraph.ccGroupByStatus")}
                </Text>
              </Pressable>
              <Pressable
                testID="cc-groupby-project"
                accessibilityRole="button"
                accessibilityState={{ selected: groupBy === "project" }}
                onPress={() => setGroupBy("project")}
                style={[
                  styles.segmentedBtn,
                  groupBy === "project" && {
                    backgroundColor: activePalette.surface1,
                    borderColor: activePalette.borderStrong,
                    borderWidth: 1,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.segmentedText,
                    {
                      color: groupBy === "project" ? activePalette.text : activePalette.textMuted,
                      fontWeight: groupBy === "project" ? "600" : "500",
                    },
                  ]}
                >
                  {t("botGraph.ccGroupByProject")}
                </Text>
              </Pressable>
            </View>

            {/* 4-color legend toggle (visual canvas modes only) */}
            {isVisualCanvasMode ? (
              <Pressable
                testID="cc-legend-toggle"
                accessibilityRole="button"
                accessibilityState={{ expanded: showLegend }}
                onPress={handleToggleLegend}
                style={[
                  styles.headBtn,
                  {
                    backgroundColor: showLegend ? activePalette.accentSoft : activePalette.surface2,
                    borderColor: showLegend ? activePalette.accentBorder : activePalette.border,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.headBtnText,
                    { color: showLegend ? activePalette.accent : activePalette.textSecondary },
                  ]}
                >
                  {t("botGraph.ccLegendAction")}
                </Text>
              </Pressable>
            ) : null}

            {/* Motion toggle (visual canvas eco + office views, respects prefers-reduced-motion) */}
            {isVisualCanvasMode &&
            (effectiveDiagramMode === "eco" || effectiveDiagramMode === "office") ? (
              <Pressable
                testID="cc-motion-toggle"
                accessibilityRole="button"
                accessibilityState={{ selected: motionEnabled }}
                onPress={handleToggleMotion}
                style={[
                  styles.headBtn,
                  {
                    backgroundColor: motionEnabled
                      ? activePalette.accentSoft
                      : activePalette.surface2,
                    borderColor: motionEnabled ? activePalette.accentBorder : activePalette.border,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.headBtnText,
                    {
                      color: motionEnabled ? activePalette.accent : activePalette.textSecondary,
                      fontWeight: motionEnabled ? "600" : "500",
                    },
                  ]}
                >
                  {motionEnabled ? t("botGraph.ccMotionOn") : t("botGraph.ccMotionOff")}
                </Text>
              </Pressable>
            ) : null}

            {selectedKey && onClearSelection ? (
              <Pressable
                testID="bot-live-chain-clear-btn"
                accessibilityRole="button"
                onPress={onClearSelection}
                style={[
                  styles.headBtn,
                  {
                    backgroundColor: activePalette.accentSoft,
                    borderColor: activePalette.accentBorder,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[styles.headBtnText, { color: activePalette.accent }]}
                >
                  {t("botGraph.liveChainClearAction")}
                </Text>
              </Pressable>
            ) : null}

            <View
              testID="bot-live-archetype-badge"
              style={[
                styles.archetypePill,
                {
                  backgroundColor: activePalette.surface2,
                  borderColor: activePalette.border,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={[styles.archetypePillText, { color: activePalette.textMuted }]}
              >
                {getArchetypeLabel(archetypeInfo.archetype, t)}
              </Text>
            </View>
          </View>

          <View style={styles.toolbarRight}>
            {!isCompactHeader && isVisualCanvasMode && modeHintKey ? (
              <View
                style={[
                  styles.modeHintPill,
                  {
                    backgroundColor: activePalette.surface2,
                    borderColor: activePalette.border,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[styles.modeHintText, { color: activePalette.textMuted }]}
                >
                  {t(modeHintKey)}
                </Text>
              </View>
            ) : null}

            <Pressable
              testID="bot-live-overlay-30d-toggle"
              accessibilityRole="button"
              accessibilityState={{ selected: show30dOverlay }}
              onPress={onToggle30dOverlay}
              style={[
                styles.headBtn,
                {
                  backgroundColor: show30dOverlay
                    ? activePalette.accentSoft
                    : activePalette.surface2,
                  borderColor: show30dOverlay ? activePalette.accentBorder : activePalette.border,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={[
                  styles.headBtnText,
                  {
                    color: show30dOverlay ? activePalette.accent : activePalette.textSecondary,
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
                      ? activePalette.accentSoft
                      : activePalette.surface2,
                    borderColor: showIdleBots ? activePalette.accentBorder : activePalette.border,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.headBtnText,
                    {
                      color: showIdleBots ? activePalette.accent : activePalette.textSecondary,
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
        </View>
      ) : null}

      {/* Expandable 4-color legend strip (strictly aligned with #218 semantics) */}
      {showLegend || (effectiveDiagramMode === "flow" && !mobileCompact) ? (
        <View
          testID="cc-legend-popover"
          style={[
            styles.legendBar,
            {
              backgroundColor: activePalette.surface2,
              borderBottomColor: activePalette.border,
            },
          ]}
        >
          <View style={styles.legendItem}>
            <View style={[styles.legendDot, { backgroundColor: activePalette.ok }]} />
            <Text style={[styles.legendLabel, { color: activePalette.textSecondary }]}>
              {t("botGraph.ccBucketSettled")}
            </Text>
          </View>
          <View style={styles.legendItem}>
            <View style={[styles.legendDot, { backgroundColor: activePalette.run }]} />
            <Text style={[styles.legendLabel, { color: activePalette.textSecondary }]}>
              {t("botGraph.ccBucketRunning")}
            </Text>
          </View>
          <View style={styles.legendItem}>
            <View style={[styles.legendDot, { backgroundColor: activePalette.warn }]} />
            <Text style={[styles.legendLabel, { color: activePalette.textSecondary }]}>
              {t("botGraph.ccBucketPending")}
            </Text>
          </View>
          <View style={styles.legendItem}>
            <View style={[styles.legendDot, { backgroundColor: activePalette.bad }]} />
            <Text style={[styles.legendLabel, { color: activePalette.textSecondary }]}>
              {t("botGraph.ccBucketBlocked")}
            </Text>
          </View>
          {effectiveDiagramMode === "eco" && systemReducedMotion ? (
            <Text
              testID="cc-reduced-motion-hint"
              style={[styles.reducedMotionHint, { color: activePalette.textMuted }]}
            >
              {t("botGraph.ccReducedMotionActive")}
            </Text>
          ) : null}
        </View>
      ) : null}

      {/* Main diagram canvas: Ecosystem (default) vs Hierarchy Matrix */}
      <View
        style={styles.stageScrollWrap}
        onLayout={(ev) => {
          const h = Math.round(ev.nativeEvent?.layout?.height ?? 0);
          if (h > 0 && h !== stageHeight) {
            setStageHeight(h);
          }
        }}
      >
        {effectiveDiagramMode === "office" && mobileCompact ? (
          <BotDigitalOfficeView
            topology={topology}
            selectedKey={selectedKey}
            containerWidth={graphPanelWidth}
            theme={theme}
            palette={activePalette}
            motionEnabled={motionEnabled}
            embeddedInLiveView
            onSelect={onSelect}
            onOpenBotSchedules={onOpenBotSchedules}
            onOpenBotBlockedTasks={onOpenBotBlockedTasks}
          />
        ) : null}
        {effectiveDiagramMode === "office" && !mobileCompact ? (
          <ScrollView
            style={[styles.stageScrollV, { backgroundColor: activePalette.bg }]}
            contentContainerStyle={styles.stageScrollVContent}
          >
            <BotDigitalOfficeView
              topology={topology}
              selectedKey={selectedKey}
              containerWidth={graphPanelWidth}
              theme={theme}
              palette={activePalette}
              motionEnabled={motionEnabled}
              embeddedInLiveView
              onSelect={onSelect}
              onOpenBotSchedules={onOpenBotSchedules}
              onOpenBotBlockedTasks={onOpenBotBlockedTasks}
            />
          </ScrollView>
        ) : null}
        {effectiveDiagramMode === "flow" && mobileCompact ? (
          <BotCommandCenterFlowView
            topology={topology}
            visibleBots={visibleBots}
            groups={groupedData.groups}
            groupBy={groupBy}
            selectedKey={selectedKey}
            containerWidth={graphPanelWidth}
            palette={activePalette}
            theme={theme}
            onSelect={onSelect}
            onOpenBotBlockedTasks={onOpenBotBlockedTasks}
          />
        ) : null}
        {effectiveDiagramMode === "flow" && !mobileCompact ? (
          <ScrollView
            style={[styles.stageScrollV, { backgroundColor: activePalette.bg }]}
            contentContainerStyle={styles.stageScrollVContent}
          >
            <BotCommandCenterFlowView
              topology={topology}
              visibleBots={visibleBots}
              groups={groupedData.groups}
              groupBy={groupBy}
              selectedKey={selectedKey}
              containerWidth={graphPanelWidth}
              palette={activePalette}
              theme={theme}
              onSelect={onSelect}
              onOpenBotBlockedTasks={onOpenBotBlockedTasks}
            />
          </ScrollView>
        ) : null}
        {effectiveDiagramMode === "eco" && !ecoUsesHorizontalScroll ? ecoContent : null}
        {effectiveDiagramMode === "eco" && ecoUsesHorizontalScroll ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator
            style={[styles.stageScrollH, { backgroundColor: activePalette.bg }]}
            contentContainerStyle={styles.stageScrollHContent}
          >
            {ecoContent}
          </ScrollView>
        ) : null}

        {ecoUsesHorizontalScroll && graphPanelWidth < 908 && effectiveDiagramMode === "eco" ? (
          <View
            testID="bot-live-canvas-scroll-fade"
            pointerEvents="none"
            style={[
              styles.scrollFadeRight,
              { backgroundColor: withColorAlpha(activePalette.bg, 0.72) },
            ]}
          />
        ) : null}
      </View>

      {/* Transparent Hidden-Summary Footer (zero trigger nodes / empty workspaces on canvas) */}
      {showFooter ? (
        <View
          testID="bot-live-hidden-footer"
          style={[
            styles.graphFooter,
            {
              borderTopColor: activePalette.border,
              backgroundColor: activePalette.surface1,
            },
          ]}
        >
          <Text style={[styles.footerPrefix, { color: activePalette.textMuted }]}>
            {t("botGraph.liveFooterPrefix")}
          </Text>
          {omittedTriggers > 0 ? (
            <Pressable
              testID="bot-live-footer-triggers"
              accessibilityRole="button"
              onPress={onJumpToTriggers}
              style={[
                styles.foldPill,
                {
                  borderColor: activePalette.border,
                  backgroundColor: activePalette.surface2,
                },
              ]}
            >
              <Text style={[styles.foldPillText, { color: activePalette.text }]}>
                {t("botGraph.liveFooterTriggers", { count: omittedTriggers })}
              </Text>
            </Pressable>
          ) : null}
          {omittedEmptyWorkspaces > 0 ? (
            <Pressable
              testID="bot-live-footer-empty-ws"
              accessibilityRole="button"
              onPress={() => {
                if (onOpenEmptyWorkspaces) {
                  onOpenEmptyWorkspaces();
                } else {
                  onJumpToArchivedWorkspaces();
                }
              }}
              style={[
                styles.foldPill,
                {
                  borderColor: activePalette.border,
                  backgroundColor: activePalette.surface2,
                },
              ]}
            >
              <Text style={[styles.foldPillText, { color: activePalette.text }]}>
                {t("botGraph.liveFooterEmptyWs", { count: omittedEmptyWorkspaces })}
              </Text>
            </Pressable>
          ) : null}
          {omittedIdleBotsCount > 0 ? (
            <Pressable
              testID="bot-live-footer-idle-bots"
              accessibilityRole="button"
              onPress={onToggleIdleBots}
              style={[
                styles.foldPill,
                {
                  borderColor: showIdleBots ? activePalette.accentBorder : activePalette.border,
                  backgroundColor: showIdleBots ? activePalette.accentSoft : activePalette.surface2,
                },
              ]}
            >
              <Text
                style={[
                  styles.foldPillText,
                  { color: showIdleBots ? activePalette.accent : activePalette.text },
                ]}
              >
                {idleBotNames
                  ? t("botGraph.liveFooterIdleBotsNamed", {
                      names: idleBotNames,
                      count: omittedIdleBotsCount,
                    })
                  : t("botGraph.liveFooterIdleBots", { count: omittedIdleBotsCount })}
              </Text>
            </Pressable>
          ) : null}
          <Icon name="Info" size={11} color={activePalette.textMuted} />
        </View>
      ) : null}
    </View>
  );

  const rightRailContent = (
    <BotCommandCenterTaskPanel
      topology={topology}
      hostId={hostId ?? topology.hostId}
      actorMemberId={actorMemberId}
      palette={activePalette}
      theme={theme}
      width={isWideSplit ? rightRailWidth : undefined}
      compact={mobileCompact}
      onOpenRootTask={onOpenRootTask}
      onOpenBlockedForRoot={onOpenBlockedForRoot}
      onTaskMutated={() => onTaskMutated?.()}
      onToast={onToast}
    />
  );

  if (mobileCompact) {
    const mobilePaneOptions: { key: MobileLivePane; label: string }[] = [
      { key: "tasks", label: t("botGraph.mobileLivePaneTasks") },
      { key: "eco", label: t("botGraph.mobileLivePaneEco") },
      { key: "flow", label: t("botGraph.mobileLivePaneFlow") },
      { key: "office", label: t("botGraph.mobileLivePaneOffice") },
    ];
    return (
      <ScrollView
        testID="bot-live-view"
        style={styles.rootScroll}
        contentContainerStyle={[styles.stackedContent, styles.stackedContentCompact]}
      >
        <View
          testID="cc-mobile-live-pane-toggle"
          style={[
            styles.mobilePaneTrack,
            {
              backgroundColor: activePalette.surface1,
              borderColor: activePalette.border,
            },
          ]}
        >
          {mobilePaneOptions.map((opt) => {
            const active = activeMobilePane === opt.key;
            return (
              <Pressable
                key={opt.key}
                testID={`cc-mobile-live-pane-${opt.key}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
                onPress={() => handleChangeMobilePane(opt.key)}
                style={[
                  styles.mobilePaneBtn,
                  active && {
                    backgroundColor: activePalette.surface2,
                    borderColor: activePalette.borderStrong,
                    borderWidth: 1,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.mobilePaneBtnText,
                    {
                      color: active ? activePalette.text : activePalette.textMuted,
                      fontWeight: active ? "600" : "500",
                    },
                  ]}
                >
                  {opt.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
        {activeMobilePane === "tasks" ? rightRailContent : graphPanelContent}
      </ScrollView>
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
  stackedContentCompact: {
    gap: 8,
    paddingBottom: 24,
  },
  mobilePaneTrack: {
    flexDirection: "row",
    alignItems: "center",
    borderWidth: 1,
    borderRadius: 10,
    padding: 3,
    gap: 3,
  },
  mobilePaneBtn: {
    flex: 1,
    minHeight: 36,
    borderRadius: 7,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 6,
  },
  mobilePaneBtnText: {
    fontSize: 12,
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
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  panelHeadStacked: {
    flexDirection: "column",
    alignItems: "stretch",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  toolbarLeft: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    minWidth: 0,
  },
  toolbarRight: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    minWidth: 0,
  },
  segmentedWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    borderWidth: 1,
    borderRadius: 8,
    padding: 2,
  },
  segmentedPrefix: {
    fontSize: 10,
    fontWeight: "500",
    paddingHorizontal: 6,
  },
  segmentedBtn: {
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  segmentedText: {
    fontSize: 11,
  },
  headBtn: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  headBtnText: {
    fontSize: 11,
    fontWeight: "500",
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
  modeHintPill: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 3,
    maxWidth: 260,
  },
  modeHintText: {
    fontSize: 10,
  },
  legendBar: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 12,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderBottomWidth: 1,
  },
  legendItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  legendDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  legendLabel: {
    fontSize: 11,
  },
  reducedMotionHint: {
    fontSize: 10,
    marginLeft: "auto" as unknown as number,
  },
  stageScrollWrap: {
    flex: 1,
    position: "relative",
    minHeight: 0,
    minWidth: 0,
  },
  stageScrollH: {
    flex: 1,
    minHeight: 0,
  },
  stageScrollHContent: {
    flexGrow: 1,
  },
  stageScrollV: {
    flex: 1,
    minHeight: 0,
  },
  stageScrollVContent: {
    flexGrow: 1,
  },
  scrollFadeRight: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    width: 18,
  },
  graphFooter: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderTopWidth: 1,
  },
  footerPrefix: {
    fontSize: 10,
    fontWeight: "500",
  },
  foldPill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  foldPillText: {
    fontSize: 10,
    fontWeight: "500",
  },
});
