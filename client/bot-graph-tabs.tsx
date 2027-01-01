import React, { useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  computeScheduleNextRunAt,
  formatCronHumanReadable,
  getActiveTopologyTruncationKeys,
  isValidSimpleCronExpr,
  type BotGraphTopologyAgentSummary,
  type BotGraphTopologyEdge,
  type BotGraphTopologyPayload,
  type BotGraphTopologyTriggerNode,
  type BotGraphTopologyWorkspaceGroup,
  type BotGraphTruncationKey,
} from "../shared/contracts.js";
import { withColorAlpha } from "./appearance.js";
import { formatTriggerFallbackReasonLabel } from "./bot-graph-live-model.js";
import {
  formatTriggerDisplayTitle,
  formatWorkspaceLabel,
  getTriggerSourceKindLabelKey,
  getTriggerStatusLabelKey,
} from "./bot-topology-view.js";
import {
  getAgentRuntimeStatusLabelKey,
  getAnyBotOrTaskStatusLabelKey,
} from "./bot-task-timeline-card.js";
import {
  translateCount,
  useTeamCollabTranslation,
  type TeamCollabTranslateFn,
} from "./messages.js";
import { formatShortTimestamp, SegmentedTabs } from "./ui-primitives.js";

export type BotGraphHistorySubTab = "events_30d" | "archived";

export type BotGraphHistoryEventCategory = "all" | "delegation" | "dispatch" | "trigger" | "status";

export interface BotGraphHistoryEventRow {
  readonly rowKey: string;
  readonly category: Exclude<BotGraphHistoryEventCategory, "all">;
  readonly timestamp: string;
  readonly timestampMs: number;
  readonly title: string;
  readonly targetLabel: string;
  readonly status: string;
  readonly edge?: BotGraphTopologyEdge;
  readonly trigger?: BotGraphTopologyTriggerNode;
}

export interface BotGraphArchivedRepoGroup {
  readonly repoKey: string;
  readonly repoLabel: string;
  readonly workspaces: BotGraphTopologyWorkspaceGroup[];
  readonly totalArchivedCount: number;
}

const TRUNCATION_INLINE_KEYS: Readonly<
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

const HISTORY_CATEGORY_LABEL_KEYS: Readonly<
  Record<
    BotGraphHistoryEventCategory,
    | "botGraph.historyFilterAll"
    | "botGraph.historyFilterDelegation"
    | "botGraph.historyFilterDispatch"
    | "botGraph.historyFilterTrigger"
    | "botGraph.historyFilterStatus"
  >
> = {
  all: "botGraph.historyFilterAll",
  delegation: "botGraph.historyFilterDelegation",
  dispatch: "botGraph.historyFilterDispatch",
  trigger: "botGraph.historyFilterTrigger",
  status: "botGraph.historyFilterStatus",
};

const HISTORY_FILTER_ORDER: readonly BotGraphHistoryEventCategory[] = [
  "all",
  "delegation",
  "dispatch",
  "trigger",
  "status",
];

function parseIntervalMinutes(schedule: string | null | undefined): number | null {
  const raw = schedule?.trim().toLowerCase();
  if (!raw) return null;
  const minMatch = /^every\s+(\d+)\s*m(?:in(?:utes?)?)?$/.exec(raw);
  if (minMatch) {
    const val = Number(minMatch[1]);
    return Number.isInteger(val) && val > 0 ? val : null;
  }
  const hrMatch = /^every\s+(\d+)\s*h(?:ours?|r)?$/.exec(raw);
  if (hrMatch) {
    const val = Number(hrMatch[1]);
    return Number.isInteger(val) && val > 0 ? val * 60 : null;
  }
  return null;
}

export function resolveTriggerNextRunLabel(
  tr: BotGraphTopologyTriggerNode,
  nowMs: number = Date.now(),
): string {
  const isEnabled = tr.enabled !== false && tr.status !== "paused";
  const sourceKind = tr.sourceKind ?? tr.kind;
  if (!isEnabled || sourceKind !== "schedule") {
    return "—";
  }
  const rawSchedule = tr.schedule?.trim();
  if (!rawSchedule) {
    return "—";
  }
  if (isValidSimpleCronExpr(rawSchedule)) {
    const nextIso = computeScheduleNextRunAt(
      {
        kind: "cron",
        cronExpr: rawSchedule,
        intervalMinutes: 60,
        timezone: undefined,
      },
      { nowMs, lastTriggerAt: tr.lastRunAt ?? null },
    );
    return nextIso ? formatShortTimestamp(nextIso) : "—";
  }
  const intervalMinutes = parseIntervalMinutes(rawSchedule);
  if (intervalMinutes !== null && tr.lastRunAt) {
    const lastMs = Date.parse(tr.lastRunAt);
    if (Number.isFinite(lastMs)) {
      const nextMs = lastMs + intervalMinutes * 60_000;
      if (nextMs > nowMs) {
        return formatShortTimestamp(new Date(nextMs).toISOString());
      }
    }
  }
  return "—";
}

function resolveTriggerStatusColor(
  status: NonNullable<BotGraphTopologyTriggerNode["status"]>,
  enabled: boolean,
  theme: PluginHostProps["theme"],
): string {
  if (!enabled || status === "paused") return theme.colors.foregroundMuted;
  if (status === "warning") return theme.colors.statusWarning;
  if (status === "active") return theme.colors.statusSuccess;
  return theme.colors.foregroundMuted;
}

function resolveStatusTone(status: string, theme: PluginHostProps["theme"]): string {
  const norm = status.trim().toLowerCase();
  if (
    norm === "failed" ||
    norm === "error" ||
    norm === "blocked" ||
    norm === "aborted" ||
    norm === "blocked_budget"
  ) {
    return theme.colors.statusDanger;
  }
  if (
    norm === "waiting" ||
    norm === "waiting_permission" ||
    norm === "needs_input" ||
    norm === "blocked_rate_limit" ||
    norm === "skipped_quiet_hours" ||
    norm === "skipped_cooldown" ||
    norm === "changes_requested"
  ) {
    return theme.colors.statusWarning;
  }
  if (norm === "completed" || norm === "done" || norm === "ok" || norm === "succeeded") {
    return theme.colors.statusSuccess;
  }
  if (norm === "running" || norm === "in_progress" || norm === "active") {
    return theme.colors.accent;
  }
  return theme.colors.foregroundMuted;
}

function resolveReadableNodeLabel(nodeKey: string, nodeMap: ReadonlyMap<string, string>): string {
  const hit = nodeMap.get(nodeKey);
  if (hit) return hit;
  const idx = nodeKey.indexOf(":");
  return idx >= 0 ? nodeKey.slice(idx + 1) : nodeKey;
}

function buildTopologyNodeLabelMap(
  topology: BotGraphTopologyPayload,
  t: TeamCollabTranslateFn,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const m of topology.members) {
    map.set(m.nodeKey, m.name);
  }
  for (const b of topology.bots) {
    map.set(b.nodeKey, b.shortName?.trim() || b.name);
  }
  for (const tr of topology.triggers) {
    map.set(tr.nodeKey, formatTriggerDisplayTitle(tr, t));
  }
  for (const thr of topology.threads ?? []) {
    map.set(thr.nodeKey, thr.title);
  }
  for (const task of topology.tasks ?? []) {
    map.set(task.nodeKey, task.title);
  }
  for (const ht of topology.handoffTargets ?? []) {
    map.set(ht.nodeKey, ht.label);
  }
  for (const wg of topology.workspaceGroups) {
    map.set(wg.nodeKey, formatWorkspaceLabel(wg));
    for (const ag of wg.activeAgents) map.set(ag.nodeKey, ag.title);
    for (const ag of wg.archivedAgents) map.set(ag.nodeKey, ag.title);
  }
  return map;
}

export function buildHistoryEventsFromTopology(
  topology: BotGraphTopologyPayload | null,
  t: TeamCollabTranslateFn,
): BotGraphHistoryEventRow[] {
  if (!topology) return [];
  const nodeMap = buildTopologyNodeLabelMap(topology, t);
  const rows: BotGraphHistoryEventRow[] = [];
  const seen = new Set<string>();
  const seenTriggerNodes = new Set<string>();

  for (const edge of topology.edges) {
    const fromLabel = resolveReadableNodeLabel(edge.fromNodeKey, nodeMap);
    const toLabel = resolveReadableNodeLabel(edge.toNodeKey, nodeMap);
    const pairLabel = fromLabel === toLabel ? fromLabel : `${fromLabel} → ${toLabel}`;
    const isTriggerEdge = edge.kind === "trigger_thread" || edge.kind === "trigger_bot";
    const isDispatchEdge = edge.kind === "agent_dispatch" || edge.kind === "bot_agent";
    for (const item of edge.items) {
      const dedupeKey = `${item.kind}:${item.id}:${item.createdAt}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      let category: Exclude<BotGraphHistoryEventCategory, "all">;
      if (isTriggerEdge) {
        category = "trigger";
        seenTriggerNodes.add(edge.fromNodeKey);
      } else if (isDispatchEdge) {
        category = "dispatch";
      } else if (item.kind === "delegation" || edge.kind === "delegation") {
        category = "delegation";
      } else {
        category = "status";
      }
      const parsedMs = Date.parse(item.createdAt);
      rows.push({
        rowKey: `edge:${edge.edgeKey}:${dedupeKey}`,
        category,
        timestamp: item.createdAt,
        timestampMs: Number.isFinite(parsedMs) ? parsedMs : 0,
        title: item.title,
        targetLabel: pairLabel,
        status: item.status,
        edge,
      });
    }
  }

  for (const tr of topology.triggers) {
    if (seenTriggerNodes.has(tr.nodeKey)) continue;
    const runs = tr.runs ?? tr.recentRunCount;
    if (runs <= 0 || !tr.lastRunAt) continue;
    const dedupeKey = `trigger:${tr.nodeKey}:${tr.lastRunAt}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const parsedMs = Date.parse(tr.lastRunAt);
    const displayName = formatTriggerDisplayTitle(tr, t);
    const targetLabel = tr.botName?.trim() || tr.botId || "—";
    rows.push({
      rowKey: dedupeKey,
      category: "trigger",
      timestamp: tr.lastRunAt,
      timestampMs: Number.isFinite(parsedMs) ? parsedMs : 0,
      title: t(
        runs === 1
          ? "botGraph.historyEventTriggerSummaryOne"
          : "botGraph.historyEventTriggerSummary",
        { name: displayName, runs },
      ),
      targetLabel,
      status: tr.lastRunStatus?.trim() || tr.status || "completed",
      trigger: tr,
    });
  }

  rows.sort((a, b) => {
    if (b.timestampMs !== a.timestampMs) return b.timestampMs - a.timestampMs;
    return a.rowKey.localeCompare(b.rowKey);
  });
  return rows;
}

export function groupArchivedWorkspacesByRepo(
  workspaceGroups: readonly BotGraphTopologyWorkspaceGroup[],
): BotGraphArchivedRepoGroup[] {
  const buckets = new Map<
    string,
    { repoLabel: string; workspaces: BotGraphTopologyWorkspaceGroup[]; totalArchivedCount: number }
  >();

  for (const wg of workspaceGroups) {
    const count = Math.max(wg.archivedCount, wg.archivedAgents.length);
    if (count <= 0) continue;

    let repoLabel = wg.projectName?.trim() ?? "";
    if (!repoLabel && wg.displayLabel?.includes(" / ")) {
      repoLabel = wg.displayLabel.split(" / ")[0]?.trim() ?? "";
    }
    if (!repoLabel) {
      repoLabel = wg.name.trim() || wg.workspaceId || "workspace";
    }
    const repoKey = repoLabel.toLowerCase();
    const existing = buckets.get(repoKey);
    if (existing) {
      existing.workspaces.push(wg);
      existing.totalArchivedCount += count;
    } else {
      buckets.set(repoKey, {
        repoLabel,
        workspaces: [wg],
        totalArchivedCount: count,
      });
    }
  }

  const groups: BotGraphArchivedRepoGroup[] = [];
  for (const [repoKey, bucket] of buckets) {
    if (bucket.workspaces.length === 0) continue;
    bucket.workspaces.sort((a, b) =>
      formatWorkspaceLabel(a).localeCompare(formatWorkspaceLabel(b)),
    );
    groups.push({
      repoKey,
      repoLabel: bucket.repoLabel,
      workspaces: bucket.workspaces,
      totalArchivedCount: bucket.totalArchivedCount,
    });
  }

  groups.sort((a, b) => {
    if (b.totalArchivedCount !== a.totalArchivedCount) {
      return b.totalArchivedCount - a.totalArchivedCount;
    }
    return a.repoLabel.localeCompare(b.repoLabel);
  });
  return groups;
}

function renderStatusLabel(status: string, t: TeamCollabTranslateFn): string {
  const key = getAnyBotOrTaskStatusLabelKey(status);
  return key ? t(key) : status || "—";
}

function TruncationNoticeBanner({
  topology,
  theme,
  testID,
}: {
  topology: BotGraphTopologyPayload | null;
  theme: PluginHostProps["theme"];
  testID: string;
}) {
  const { t } = useTeamCollabTranslation();
  const keys = getActiveTopologyTruncationKeys(topology?.truncated);
  if (keys.length === 0) return null;
  const itemsText = keys.map((k) => t(TRUNCATION_INLINE_KEYS[k])).join(" · ");
  return (
    <View
      testID={testID}
      style={[
        styles.noticeBanner,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: withColorAlpha(theme.colors.statusWarning, 0.5),
        },
      ]}
    >
      <Icon name="AlertCircle" size={13} color={theme.colors.statusWarning} />
      <Text numberOfLines={2} style={{ fontSize: 12, color: theme.colors.statusWarning, flex: 1 }}>
        {`${t("botGraph.truncatedPillLabel", { count: keys.length })} · ${itemsText}`}
      </Text>
    </View>
  );
}

function ErrorInlineBanner({
  message,
  theme,
  onRetry,
}: {
  message: string;
  theme: PluginHostProps["theme"];
  onRetry(): void;
}) {
  const { t } = useTeamCollabTranslation();
  return (
    <View
      testID="bot-graph-tab-error"
      style={[
        styles.noticeBanner,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: withColorAlpha(theme.colors.statusDanger, 0.55),
        },
      ]}
    >
      <Icon name="AlertTriangle" size={13} color={theme.colors.statusDanger} />
      <Text style={{ fontSize: 12, color: theme.colors.statusDanger, flex: 1 }}>{message}</Text>
      <Pressable
        accessibilityRole="button"
        onPress={onRetry}
        style={[
          styles.retryBtn,
          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
        ]}
      >
        <Text style={{ fontSize: 11, fontWeight: "500", color: theme.colors.foreground }}>
          {t("botGraph.retryAction")}
        </Text>
      </Pressable>
    </View>
  );
}

export interface BotTriggersTabViewProps {
  topology: BotGraphTopologyPayload | null;
  loading: boolean;
  errorMsg: string | null;
  containerWidth: number;
  theme: PluginHostProps["theme"];
  onRetry(): void;
  onSelectTrigger(trigger: BotGraphTopologyTriggerNode): void;
}

export function BotTriggersTabView({
  topology,
  loading,
  errorMsg,
  containerWidth,
  theme,
  onRetry,
  onSelectTrigger,
}: BotTriggersTabViewProps) {
  const { t, locale } = useTeamCollabTranslation();
  const [showTaskReconcile, setShowTaskReconcile] = useState(false);

  const allTriggers = topology?.triggers ?? [];
  const reconcileCount = useMemo(
    () => allTriggers.filter((tr) => tr.sourceKind === "task_reconcile").length,
    [allTriggers],
  );
  const visibleTriggers = useMemo(() => {
    const filtered = showTaskReconcile
      ? allTriggers
      : allTriggers.filter((tr) => tr.sourceKind !== "task_reconcile");
    return [...filtered].sort((a, b) => {
      const aEnabled = a.enabled !== false && a.status !== "paused" ? 0 : 1;
      const bEnabled = b.enabled !== false && b.status !== "paused" ? 0 : 1;
      if (aEnabled !== bEnabled) return aEnabled - bEnabled;
      const aRuns = a.runs ?? a.recentRunCount;
      const bRuns = b.runs ?? b.recentRunCount;
      if (bRuns !== aRuns) return bRuns - aRuns;
      return (a.name ?? a.label).localeCompare(b.name ?? b.label);
    });
  }, [allTriggers, showTaskReconcile]);

  const isWide = containerWidth >= 760;
  const nowMs = useMemo(() => {
    const parsed = topology?.generatedAt ? Date.parse(topology.generatedAt) : Number.NaN;
    return Number.isFinite(parsed) ? parsed : Date.now();
  }, [topology?.generatedAt]);
  const cronLocale: "zh" | "en" = locale.toLowerCase().startsWith("zh") ? "zh" : "en";

  const renderScheduleSubtitle = (tr: BotGraphTopologyTriggerNode): string | null => {
    const raw = tr.schedule?.trim();
    if (!raw) return null;
    const human = formatCronHumanReadable(raw, cronLocale);
    if (human && human !== raw) {
      return `${human} · ${raw}`;
    }
    return raw;
  };

  const renderRunsText = (runs: number): string => {
    if (runs <= 0) return t("botGraph.triggersIdle30d");
    return translateCount(t, runs, "botGraph.triggersRunsCountOne", "botGraph.triggersRunsCount");
  };

  return (
    <View testID="bot-triggers-tab" style={styles.tabRoot}>
      <View style={styles.inlineToolbar}>
        <Text style={[styles.toolbarSummary, { color: theme.colors.foregroundMuted }]}>
          {t("botGraph.triggersSummaryCount", { count: visibleTriggers.length })}
        </Text>
        <Pressable
          testID="bot-triggers-reconcile-toggle"
          accessibilityRole="button"
          accessibilityState={{ selected: showTaskReconcile }}
          onPress={() => setShowTaskReconcile((prev) => !prev)}
          style={[
            styles.filterChip,
            {
              backgroundColor: showTaskReconcile ? theme.colors.surface2 : theme.colors.surface1,
              borderColor: showTaskReconcile ? theme.colors.accent : theme.colors.border,
            },
          ]}
        >
          <Icon
            name={showTaskReconcile ? "Check" : "Zap"}
            size={12}
            color={showTaskReconcile ? theme.colors.accent : theme.colors.foregroundMuted}
          />
          <Text
            numberOfLines={1}
            style={{
              fontSize: 12,
              fontWeight: showTaskReconcile ? "500" : "400",
              color: showTaskReconcile ? theme.colors.foreground : theme.colors.foregroundMuted,
            }}
          >
            {reconcileCount > 0
              ? t("botGraph.triggersShowReconcileWithCount", { count: reconcileCount })
              : t("botGraph.triggersShowReconcile")}
          </Text>
        </Pressable>
      </View>

      <TruncationNoticeBanner
        topology={topology}
        theme={theme}
        testID="bot-triggers-truncated-banner"
      />
      {topology?.triggerRunSummary ? (
        <View
          testID="bot-triggers-run-summary-bar"
          style={[
            styles.summaryStrip,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Text
            style={{
              fontSize: 12,
              fontWeight: "600",
              color: theme.colors.foreground,
            }}
          >
            {t("botGraph.liveFooterTriggerSummaryTitle")}
          </Text>
          <Text
            style={{
              fontSize: 11,
              color:
                topology.triggerRunSummary.failed > 0
                  ? theme.colors.statusDanger
                  : theme.colors.foregroundMuted,
              fontVariant: ["tabular-nums"],
            }}
          >
            {t("botGraph.liveFooterTriggerFailed", { count: topology.triggerRunSummary.failed })}
          </Text>
          <Text
            style={{
              fontSize: 11,
              color:
                topology.triggerRunSummary.fallbackCount > 0
                  ? theme.colors.statusWarning
                  : theme.colors.foregroundMuted,
              fontVariant: ["tabular-nums"],
            }}
          >
            {t("botGraph.liveFooterTriggerFallback", {
              count: topology.triggerRunSummary.fallbackCount,
            })}
          </Text>
          <Text
            style={{
              fontSize: 11,
              color: theme.colors.foregroundMuted,
              fontVariant: ["tabular-nums"],
            }}
          >
            {t("botGraph.liveFooterTriggerSucceeded", {
              count: topology.triggerRunSummary.succeeded,
            })}
          </Text>
          {topology.triggerRunSummary.unsettled > 0 ? (
            <Text
              style={{
                fontSize: 11,
                color: theme.colors.foregroundMuted,
                fontVariant: ["tabular-nums"],
              }}
            >
              {t("botGraph.liveFooterTriggerUnsettled", {
                count: topology.triggerRunSummary.unsettled,
              })}
            </Text>
          ) : null}
          {topology.triggerRunSummary.topFallbackReasons.map((entry) => (
            <Text
              key={entry.reason}
              style={{
                fontSize: 11,
                color: theme.colors.foregroundMuted,
                fontVariant: ["tabular-nums"],
              }}
            >
              {`${formatTriggerFallbackReasonLabel(entry.reason, t)} ×${entry.count}`}
            </Text>
          ))}
        </View>
      ) : null}
      {errorMsg ? <ErrorInlineBanner message={errorMsg} theme={theme} onRetry={onRetry} /> : null}
      {loading && !topology ? <Loading /> : null}

      {!loading && topology && visibleTriggers.length === 0 ? (
        <View
          testID="bot-triggers-empty"
          style={[
            styles.emptyCard,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          <Icon name="Clock" size={20} color={theme.colors.foregroundMuted} />
          <Text style={[styles.emptyTitle, { color: theme.colors.foreground }]}>
            {t("botGraph.triggersEmptyTitle")}
          </Text>
          <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>
            {reconcileCount > 0 && !showTaskReconcile
              ? t("botGraph.triggersOnlyReconcileHint")
              : t("botGraph.triggersEmptyHint")}
          </Text>
          {reconcileCount > 0 && !showTaskReconcile ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => setShowTaskReconcile(true)}
              style={[
                styles.emptyActionBtn,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 12, fontWeight: "500", color: theme.colors.foreground }}>
                {t("botGraph.triggersShowReconcileWithCount", { count: reconcileCount })}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {visibleTriggers.length > 0 && isWide ? (
        <ScrollView horizontal showsHorizontalScrollIndicator style={styles.tableOuterScroll}>
          <View
            testID="bot-triggers-table"
            style={[
              styles.tableCard,
              {
                minWidth: Math.max(820, containerWidth - 4),
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <View
              style={[
                styles.tableHeaderRow,
                {
                  borderBottomColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            >
              <Text
                style={[
                  styles.colHeaderText,
                  styles.colTrigName,
                  { color: theme.colors.foregroundMuted },
                ]}
              >
                {t("botGraph.triggersColName")}
              </Text>
              <Text
                style={[
                  styles.colHeaderText,
                  styles.colTrigBot,
                  { color: theme.colors.foregroundMuted },
                ]}
              >
                {t("botGraph.triggersColBot")}
              </Text>
              <Text
                style={[
                  styles.colHeaderText,
                  styles.colTrigStatus,
                  { color: theme.colors.foregroundMuted },
                ]}
              >
                {t("botGraph.triggersColStatus")}
              </Text>
              <Text
                style={[
                  styles.colHeaderText,
                  styles.colTrigType,
                  { color: theme.colors.foregroundMuted },
                ]}
              >
                {t("botGraph.triggersColType")}
              </Text>
              <Text
                style={[
                  styles.colHeaderText,
                  styles.colTrigRuns,
                  styles.alignRight,
                  { color: theme.colors.foregroundMuted },
                ]}
              >
                {t("botGraph.triggersColRuns30d")}
              </Text>
              <Text
                style={[
                  styles.colHeaderText,
                  styles.colTrigNext,
                  { color: theme.colors.foregroundMuted },
                ]}
              >
                {t("botGraph.triggersColNextRun")}
              </Text>
              <Text
                style={[
                  styles.colHeaderText,
                  styles.colTrigLast,
                  { color: theme.colors.foregroundMuted },
                ]}
              >
                {t("botGraph.triggersColLastResult")}
              </Text>
            </View>
            <ScrollView style={styles.tableBodyScroll}>
              {visibleTriggers.map((tr, idx) => {
                const enabled = tr.enabled !== false;
                const statusKey = tr.status ?? (enabled ? "idle" : "paused");
                const statusColor = resolveTriggerStatusColor(statusKey, enabled, theme);
                const runs = tr.runs ?? tr.recentRunCount;
                const scheduleSub = renderScheduleSubtitle(tr);
                const nextRunLabel = resolveTriggerNextRunLabel(tr, nowMs);
                const lastStatusText = tr.lastRunStatus
                  ? renderStatusLabel(tr.lastRunStatus, t)
                  : null;
                const lastTimeText = tr.lastRunAt ? formatShortTimestamp(tr.lastRunAt) : null;
                const botDisplay = tr.botName?.trim() || tr.botId || "—";
                const rowKey = tr.nodeKey;
                return (
                  <Pressable
                    key={rowKey}
                    testID={`bot-trigger-row-${tr.nodeKey}`}
                    accessibilityRole="button"
                    onPress={() => onSelectTrigger(tr)}
                    style={({ pressed }) => [
                      styles.tableRow,
                      idx > 0 && { borderTopWidth: 1, borderTopColor: theme.colors.border },
                      pressed && { backgroundColor: theme.colors.surface2 },
                    ]}
                  >
                    <View style={styles.colTrigName}>
                      <Text
                        numberOfLines={1}
                        style={{ fontSize: 13, fontWeight: "500", color: theme.colors.foreground }}
                      >
                        {formatTriggerDisplayTitle(tr, t)}
                      </Text>
                      {scheduleSub ? (
                        <Text
                          numberOfLines={1}
                          style={{
                            fontSize: 11,
                            color: theme.colors.foregroundMuted,
                            fontVariant: ["tabular-nums"],
                          }}
                        >
                          {scheduleSub}
                        </Text>
                      ) : null}
                    </View>
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.cellText,
                        styles.colTrigBot,
                        { color: theme.colors.foreground },
                      ]}
                    >
                      {botDisplay}
                    </Text>
                    <View style={[styles.colTrigStatus, styles.statusCell]}>
                      <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
                      <Text
                        numberOfLines={1}
                        style={[styles.cellText, { color: theme.colors.foreground }]}
                      >
                        {enabled
                          ? t(getTriggerStatusLabelKey(statusKey))
                          : t("botGraph.triggersDisabledLabel")}
                      </Text>
                    </View>
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.cellText,
                        styles.colTrigType,
                        { color: theme.colors.foregroundMuted },
                      ]}
                    >
                      {t(getTriggerSourceKindLabelKey(tr))}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.cellText,
                        styles.colTrigRuns,
                        styles.alignRight,
                        styles.tabular,
                        {
                          color: runs > 0 ? theme.colors.foreground : theme.colors.foregroundMuted,
                        },
                      ]}
                    >
                      {renderRunsText(runs)}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.cellText,
                        styles.colTrigNext,
                        styles.tabular,
                        {
                          color:
                            nextRunLabel === "—"
                              ? theme.colors.foregroundMuted
                              : theme.colors.foreground,
                        },
                      ]}
                    >
                      {nextRunLabel}
                    </Text>
                    <View style={styles.colTrigLast}>
                      {lastStatusText || lastTimeText ? (
                        <>
                          {lastStatusText ? (
                            <Text
                              numberOfLines={1}
                              style={{
                                fontSize: 12,
                                color: resolveStatusTone(tr.lastRunStatus ?? "", theme),
                              }}
                            >
                              {lastStatusText}
                            </Text>
                          ) : null}
                          {lastTimeText ? (
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.subCellText,
                                styles.tabular,
                                { color: theme.colors.foregroundMuted },
                              ]}
                            >
                              {lastTimeText}
                            </Text>
                          ) : null}
                        </>
                      ) : (
                        <Text style={[styles.cellText, { color: theme.colors.foregroundMuted }]}>
                          —
                        </Text>
                      )}
                    </View>
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
        </ScrollView>
      ) : null}

      {visibleTriggers.length > 0 && !isWide ? (
        <ScrollView style={styles.cardsScroll} contentContainerStyle={styles.cardsContent}>
          {visibleTriggers.map((tr) => {
            const enabled = tr.enabled !== false;
            const statusKey = tr.status ?? (enabled ? "idle" : "paused");
            const statusColor = resolveTriggerStatusColor(statusKey, enabled, theme);
            const runs = tr.runs ?? tr.recentRunCount;
            const scheduleSub = renderScheduleSubtitle(tr);
            const nextRunLabel = resolveTriggerNextRunLabel(tr, nowMs);
            const lastStatusText = tr.lastRunStatus ? renderStatusLabel(tr.lastRunStatus, t) : null;
            const lastTimeText = tr.lastRunAt ? formatShortTimestamp(tr.lastRunAt) : null;
            const rowKey = tr.nodeKey;
            return (
              <Pressable
                key={rowKey}
                testID={`bot-trigger-row-${tr.nodeKey}`}
                accessibilityRole="button"
                onPress={() => onSelectTrigger(tr)}
                style={[
                  styles.compactCard,
                  { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                ]}
              >
                <View style={styles.compactCardHeader}>
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: 13,
                      fontWeight: "500",
                      color: theme.colors.foreground,
                      flex: 1,
                    }}
                  >
                    {formatTriggerDisplayTitle(tr, t)}
                  </Text>
                  <View style={styles.statusCell}>
                    <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
                    <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                      {enabled
                        ? t(getTriggerStatusLabelKey(statusKey))
                        : t("botGraph.triggersDisabledLabel")}
                    </Text>
                  </View>
                </View>
                <Text
                  numberOfLines={1}
                  style={{ fontSize: 11, color: theme.colors.foregroundMuted }}
                >
                  {`${t(getTriggerSourceKindLabelKey(tr))} · ${tr.botName?.trim() || tr.botId || "—"}${scheduleSub ? ` · ${scheduleSub}` : ""}`}
                </Text>
                <View style={styles.compactMetaGrid}>
                  <View style={styles.compactMetaCell}>
                    <Text style={[styles.metaLabel, { color: theme.colors.foregroundMuted }]}>
                      {t("botGraph.triggersColRuns30d")}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.metaValue,
                        styles.tabular,
                        {
                          color: runs > 0 ? theme.colors.foreground : theme.colors.foregroundMuted,
                        },
                      ]}
                    >
                      {renderRunsText(runs)}
                    </Text>
                  </View>
                  <View style={styles.compactMetaCell}>
                    <Text style={[styles.metaLabel, { color: theme.colors.foregroundMuted }]}>
                      {t("botGraph.triggersColNextRun")}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={[styles.metaValue, styles.tabular, { color: theme.colors.foreground }]}
                    >
                      {nextRunLabel}
                    </Text>
                  </View>
                  <View style={[styles.compactMetaCell, { flex: 1.4 }]}>
                    <Text style={[styles.metaLabel, { color: theme.colors.foregroundMuted }]}>
                      {t("botGraph.triggersColLastResult")}
                    </Text>
                    {lastStatusText || lastTimeText ? (
                      <>
                        {lastStatusText ? (
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.metaValue,
                              {
                                color: resolveStatusTone(tr.lastRunStatus ?? "", theme),
                              },
                            ]}
                          >
                            {lastStatusText}
                          </Text>
                        ) : null}
                        {lastTimeText ? (
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.subCellText,
                              styles.tabular,
                              { color: theme.colors.foregroundMuted },
                            ]}
                          >
                            {lastTimeText}
                          </Text>
                        ) : null}
                      </>
                    ) : (
                      <Text style={[styles.metaValue, { color: theme.colors.foregroundMuted }]}>
                        —
                      </Text>
                    )}
                  </View>
                </View>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}
    </View>
  );
}

export interface BotHistoryTabViewProps {
  subTab: BotGraphHistorySubTab;
  eventFilter: BotGraphHistoryEventCategory;
  eventsTopology: BotGraphTopologyPayload | null;
  archivedTopology: BotGraphTopologyPayload | null;
  loading: boolean;
  errorMsg: string | null;
  containerWidth: number;
  theme: PluginHostProps["theme"];
  onChangeSubTab(subTab: BotGraphHistorySubTab): void;
  onChangeEventFilter(filter: BotGraphHistoryEventCategory): void;
  onRetry(): void;
  onSelectEdge(edge: BotGraphTopologyEdge): void;
  onSelectTrigger(trigger: BotGraphTopologyTriggerNode): void;
  onSelectAgent(agent: BotGraphTopologyAgentSummary): void;
  onSelectWorkspace(workspace: BotGraphTopologyWorkspaceGroup): void;
}

export function BotHistoryTabView({
  subTab,
  eventFilter,
  eventsTopology,
  archivedTopology,
  loading,
  errorMsg,
  containerWidth,
  theme,
  onChangeSubTab,
  onChangeEventFilter,
  onRetry,
  onSelectEdge,
  onSelectTrigger,
  onSelectAgent,
  onSelectWorkspace,
}: BotHistoryTabViewProps) {
  const { t } = useTeamCollabTranslation();
  const isWide = containerWidth >= 760;

  const subTabOptions = useMemo(
    () => [
      { value: "events_30d" as const, label: t("botGraph.historySubEvents") },
      { value: "archived" as const, label: t("botGraph.historySubArchived") },
    ],
    [t],
  );

  const allEvents = useMemo(
    () => buildHistoryEventsFromTopology(eventsTopology, t),
    [eventsTopology, t],
  );

  const categoryCounts = useMemo(() => {
    const counts: Record<BotGraphHistoryEventCategory, number> = {
      all: allEvents.length,
      delegation: 0,
      dispatch: 0,
      trigger: 0,
      status: 0,
    };
    for (const ev of allEvents) {
      counts[ev.category] += 1;
    }
    return counts;
  }, [allEvents]);

  const filteredEvents = useMemo(
    () =>
      eventFilter === "all" ? allEvents : allEvents.filter((ev) => ev.category === eventFilter),
    [allEvents, eventFilter],
  );

  const archivedRepoGroups = useMemo(
    () => groupArchivedWorkspacesByRepo(archivedTopology?.workspaceGroups ?? []),
    [archivedTopology?.workspaceGroups],
  );

  const [collapsedRepos, setCollapsedRepos] = useState<ReadonlySet<string>>(() => new Set());
  const toggleRepoCollapsed = (repoKey: string) => {
    setCollapsedRepos((prev) => {
      const next = new Set(prev);
      if (next.has(repoKey)) next.delete(repoKey);
      else next.add(repoKey);
      return next;
    });
  };

  const activeTopology = subTab === "events_30d" ? eventsTopology : archivedTopology;

  return (
    <View testID="bot-history-tab" style={styles.tabRoot}>
      <View style={styles.historyToolbar}>
        <SegmentedTabs<BotGraphHistorySubTab>
          testID="bot-history-subtabs"
          itemTestIdPrefix="bot-history-subtab"
          options={subTabOptions}
          value={subTab}
          onChange={onChangeSubTab}
          theme={theme}
          compactLayout={!isWide}
        />

        {subTab === "events_30d" ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.filterScroll}
            contentContainerStyle={styles.filterScrollContent}
          >
            {HISTORY_FILTER_ORDER.map((cat) => {
              const active = eventFilter === cat;
              return (
                <Pressable
                  key={cat}
                  testID={`bot-history-filter-${cat}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => onChangeEventFilter(cat)}
                  style={[
                    styles.filterChip,
                    {
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: 12,
                      fontWeight: active ? "500" : "400",
                      color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                    }}
                  >
                    {t(HISTORY_CATEGORY_LABEL_KEYS[cat])}
                  </Text>
                  <Text
                    style={[
                      styles.filterCountText,
                      styles.tabular,
                      { color: theme.colors.foregroundMuted },
                    ]}
                  >
                    {categoryCounts[cat]}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        ) : null}
      </View>

      <TruncationNoticeBanner
        topology={activeTopology}
        theme={theme}
        testID="bot-history-truncated-banner"
      />
      {errorMsg ? <ErrorInlineBanner message={errorMsg} theme={theme} onRetry={onRetry} /> : null}
      {loading && !activeTopology ? <Loading /> : null}

      {subTab === "events_30d" ? (
        <>
          {!loading && eventsTopology && filteredEvents.length === 0 ? (
            <View
              testID="bot-history-events-empty"
              style={[
                styles.emptyCard,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="Clock" size={20} color={theme.colors.foregroundMuted} />
              <Text style={[styles.emptyTitle, { color: theme.colors.foreground }]}>
                {allEvents.length > 0
                  ? t("botGraph.historyFilteredEmptyTitle")
                  : t("botGraph.historyEmptyTitle")}
              </Text>
              <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>
                {allEvents.length > 0
                  ? t("botGraph.historyFilteredEmptyHint")
                  : t("botGraph.historyEmptyHint")}
              </Text>
            </View>
          ) : null}

          {filteredEvents.length > 0 && isWide ? (
            <ScrollView horizontal showsHorizontalScrollIndicator style={styles.tableOuterScroll}>
              <View
                testID="bot-history-events-table"
                style={[
                  styles.tableCard,
                  {
                    minWidth: Math.max(760, containerWidth - 4),
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <View
                  style={[
                    styles.tableHeaderRow,
                    {
                      borderBottomColor: theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.colHeaderText,
                      styles.colEvTime,
                      { color: theme.colors.foregroundMuted },
                    ]}
                  >
                    {t("botGraph.historyColTime")}
                  </Text>
                  <Text
                    style={[
                      styles.colHeaderText,
                      styles.colEvType,
                      { color: theme.colors.foregroundMuted },
                    ]}
                  >
                    {t("botGraph.historyColType")}
                  </Text>
                  <Text
                    style={[
                      styles.colHeaderText,
                      styles.colEvSummary,
                      { color: theme.colors.foregroundMuted },
                    ]}
                  >
                    {t("botGraph.historyColSummary")}
                  </Text>
                  <Text
                    style={[
                      styles.colHeaderText,
                      styles.colEvTarget,
                      { color: theme.colors.foregroundMuted },
                    ]}
                  >
                    {t("botGraph.historyColTarget")}
                  </Text>
                  <Text
                    style={[
                      styles.colHeaderText,
                      styles.colEvStatus,
                      { color: theme.colors.foregroundMuted },
                    ]}
                  >
                    {t("botGraph.historyColStatus")}
                  </Text>
                </View>
                <ScrollView style={styles.tableBodyScroll}>
                  {filteredEvents.map((ev, idx) => {
                    const statusColor = resolveStatusTone(ev.status, theme);
                    return (
                      <Pressable
                        key={ev.rowKey}
                        testID={`bot-history-event-row-${idx}`}
                        accessibilityRole="button"
                        onPress={() => {
                          if (ev.edge) onSelectEdge(ev.edge);
                          else if (ev.trigger) onSelectTrigger(ev.trigger);
                        }}
                        style={({ pressed }) => [
                          styles.tableRow,
                          idx > 0 && { borderTopWidth: 1, borderTopColor: theme.colors.border },
                          pressed && { backgroundColor: theme.colors.surface2 },
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.cellText,
                            styles.colEvTime,
                            styles.tabular,
                            { color: theme.colors.foregroundMuted },
                          ]}
                        >
                          {formatShortTimestamp(ev.timestamp)}
                        </Text>
                        <View style={styles.colEvType}>
                          <View
                            style={[
                              styles.typePill,
                              {
                                backgroundColor: theme.colors.surface0,
                                borderColor: theme.colors.border,
                              },
                            ]}
                          >
                            <Text
                              numberOfLines={1}
                              style={{ fontSize: 11, color: theme.colors.foregroundMuted }}
                            >
                              {t(HISTORY_CATEGORY_LABEL_KEYS[ev.category])}
                            </Text>
                          </View>
                        </View>
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.cellText,
                            styles.colEvSummary,
                            { color: theme.colors.foreground, fontWeight: "500" },
                          ]}
                        >
                          {ev.title}
                        </Text>
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.cellText,
                            styles.colEvTarget,
                            { color: theme.colors.foregroundMuted },
                          ]}
                        >
                          {ev.targetLabel}
                        </Text>
                        <View style={[styles.colEvStatus, styles.statusCell]}>
                          <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
                          <Text numberOfLines={1} style={[styles.cellText, { color: statusColor }]}>
                            {renderStatusLabel(ev.status, t)}
                          </Text>
                        </View>
                      </Pressable>
                    );
                  })}
                </ScrollView>
              </View>
            </ScrollView>
          ) : null}

          {filteredEvents.length > 0 && !isWide ? (
            <ScrollView style={styles.cardsScroll} contentContainerStyle={styles.cardsContent}>
              {filteredEvents.map((ev, idx) => {
                const statusColor = resolveStatusTone(ev.status, theme);
                return (
                  <Pressable
                    key={ev.rowKey}
                    testID={`bot-history-event-row-${idx}`}
                    accessibilityRole="button"
                    onPress={() => {
                      if (ev.edge) onSelectEdge(ev.edge);
                      else if (ev.trigger) onSelectTrigger(ev.trigger);
                    }}
                    style={[
                      styles.compactCard,
                      { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                    ]}
                  >
                    <View style={styles.compactCardHeader}>
                      <View
                        style={[
                          styles.typePill,
                          {
                            backgroundColor: theme.colors.surface0,
                            borderColor: theme.colors.border,
                          },
                        ]}
                      >
                        <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                          {t(HISTORY_CATEGORY_LABEL_KEYS[ev.category])}
                        </Text>
                      </View>
                      <Text
                        style={[
                          styles.subCellText,
                          styles.tabular,
                          { color: theme.colors.foregroundMuted },
                        ]}
                      >
                        {formatShortTimestamp(ev.timestamp)}
                      </Text>
                    </View>
                    <Text
                      numberOfLines={2}
                      style={{ fontSize: 13, fontWeight: "500", color: theme.colors.foreground }}
                    >
                      {ev.title}
                    </Text>
                    <View style={styles.compactCardFooter}>
                      <Text
                        numberOfLines={1}
                        style={{ fontSize: 11, color: theme.colors.foregroundMuted, flex: 1 }}
                      >
                        {ev.targetLabel}
                      </Text>
                      <View style={styles.statusCell}>
                        <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
                        <Text style={{ fontSize: 11, color: statusColor }}>
                          {renderStatusLabel(ev.status, t)}
                        </Text>
                      </View>
                    </View>
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}
        </>
      ) : (
        <>
          {!loading && archivedTopology && archivedRepoGroups.length === 0 ? (
            <View
              testID="bot-archived-empty"
              style={[
                styles.emptyCard,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="Archive" size={20} color={theme.colors.foregroundMuted} />
              <Text style={[styles.emptyTitle, { color: theme.colors.foreground }]}>
                {t("botGraph.archivedEmptyTitle")}
              </Text>
              <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>
                {t("botGraph.archivedEmptyHint")}
              </Text>
            </View>
          ) : null}

          {archivedRepoGroups.length > 0 ? (
            <ScrollView style={styles.cardsScroll} contentContainerStyle={styles.cardsContent}>
              {archivedRepoGroups.map((group) => {
                const collapsed = collapsedRepos.has(group.repoKey);
                const repoMetaText = t(
                  group.workspaces.length === 1
                    ? "botGraph.archivedRepoMetaOne"
                    : "botGraph.archivedRepoMeta",
                  { workspaces: group.workspaces.length, agents: group.totalArchivedCount },
                );
                return (
                  <View
                    key={group.repoKey}
                    testID={`bot-archived-repo-${group.repoKey}`}
                    style={[
                      styles.repoAccordion,
                      { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                    ]}
                  >
                    <Pressable
                      testID={`bot-archived-repo-toggle-${group.repoKey}`}
                      accessibilityRole="button"
                      accessibilityLabel={`${t("botGraph.archivedRepoToggleA11y")}: ${group.repoLabel}`}
                      accessibilityState={{ expanded: !collapsed }}
                      onPress={() => toggleRepoCollapsed(group.repoKey)}
                      style={({ pressed }) => [
                        styles.repoHeader,
                        !collapsed && {
                          borderBottomWidth: 1,
                          borderBottomColor: theme.colors.border,
                        },
                        pressed && { backgroundColor: theme.colors.surface2 },
                      ]}
                    >
                      <Icon
                        name={collapsed ? "ChevronRight" : "ChevronDown"}
                        size={14}
                        color={theme.colors.foregroundMuted}
                      />
                      <Icon name="GitBranch" size={14} color={theme.colors.foregroundMuted} />
                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: 13,
                          fontWeight: "600",
                          color: theme.colors.foreground,
                          flex: 1,
                        }}
                      >
                        {group.repoLabel}
                      </Text>
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.subCellText,
                          styles.tabular,
                          { color: theme.colors.foregroundMuted },
                        ]}
                      >
                        {repoMetaText}
                      </Text>
                    </Pressable>

                    {!collapsed ? (
                      <View style={styles.repoBody}>
                        {group.workspaces.map((wg, wsIdx) => {
                          const totalForWs = Math.max(wg.archivedCount, wg.archivedAgents.length);
                          const hiddenCount = Math.max(0, totalForWs - wg.archivedAgents.length);
                          return (
                            <View
                              key={wg.nodeKey}
                              testID={`bot-archived-workspace-${wg.workspaceId ?? wg.nodeKey}`}
                              style={[
                                styles.wsBlock,
                                wsIdx > 0 && {
                                  borderTopWidth: 1,
                                  borderTopColor: theme.colors.border,
                                },
                              ]}
                            >
                              <Pressable
                                accessibilityRole="button"
                                onPress={() => onSelectWorkspace(wg)}
                                style={({ pressed }) => [
                                  styles.wsHeaderRow,
                                  pressed && { backgroundColor: theme.colors.surface2 },
                                ]}
                              >
                                <Text
                                  numberOfLines={1}
                                  style={{
                                    fontSize: 12,
                                    fontWeight: "500",
                                    color: theme.colors.foreground,
                                    flex: 1,
                                  }}
                                >
                                  {formatWorkspaceLabel(wg)}
                                </Text>
                                {wg.ownerName ? (
                                  <Text
                                    numberOfLines={1}
                                    style={{ fontSize: 11, color: theme.colors.foregroundMuted }}
                                  >
                                    {wg.ownerName}
                                  </Text>
                                ) : null}
                                <Text
                                  style={[
                                    styles.subCellText,
                                    styles.tabular,
                                    { color: theme.colors.foregroundMuted },
                                  ]}
                                >
                                  {t("botGraph.archivedWorkspaceAgentsCount", {
                                    count: totalForWs,
                                  })}
                                </Text>
                              </Pressable>

                              {wg.archivedAgents.map((ag) => (
                                <Pressable
                                  key={ag.nodeKey}
                                  testID={`bot-archived-agent-${ag.agentId}`}
                                  accessibilityRole="button"
                                  onPress={() => onSelectAgent(ag)}
                                  style={({ pressed }) => [
                                    styles.archivedAgentRow,
                                    { backgroundColor: theme.colors.surface0 },
                                    pressed && { backgroundColor: theme.colors.surface2 },
                                  ]}
                                >
                                  <Icon
                                    name="Terminal"
                                    size={12}
                                    color={theme.colors.foregroundMuted}
                                  />
                                  <Text
                                    numberOfLines={1}
                                    style={{
                                      fontSize: 12,
                                      color: theme.colors.foreground,
                                      flex: 1,
                                    }}
                                  >
                                    {ag.title}
                                  </Text>
                                  <Text
                                    numberOfLines={1}
                                    style={{ fontSize: 11, color: theme.colors.foregroundMuted }}
                                  >
                                    {t(getAgentRuntimeStatusLabelKey(ag.runtimeStatus))}
                                  </Text>
                                  <Text
                                    numberOfLines={1}
                                    style={[
                                      styles.subCellText,
                                      styles.tabular,
                                      { color: theme.colors.foregroundMuted },
                                    ]}
                                  >
                                    {ag.lastActivityAt
                                      ? formatShortTimestamp(ag.lastActivityAt)
                                      : "—"}
                                  </Text>
                                </Pressable>
                              ))}

                              {hiddenCount > 0 ? (
                                <Text
                                  style={{
                                    fontSize: 11,
                                    color: theme.colors.foregroundMuted,
                                    paddingLeft: 12,
                                    paddingTop: 4,
                                  }}
                                >
                                  {t("botGraph.archivedMoreAgentsHint", { count: hiddenCount })}
                                </Text>
                              ) : null}
                            </View>
                          );
                        })}
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </ScrollView>
          ) : null}
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  tabRoot: {
    flex: 1,
    gap: 12,
  },
  summaryStrip: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 10,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  inlineToolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  historyToolbar: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  toolbarSummary: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  filterScroll: {
    flexGrow: 0,
    flexShrink: 1,
    maxWidth: "100%",
  },
  filterScrollContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  filterChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 5,
    minHeight: 28,
  },
  filterCountText: {
    fontSize: 11,
  },
  noticeBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  retryBtn: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  emptyCard: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 24,
    alignItems: "center",
    gap: 8,
  },
  emptyTitle: {
    fontSize: 14,
    fontWeight: "600",
  },
  emptyHint: {
    fontSize: 12,
    textAlign: "center",
    maxWidth: 420,
  },
  emptyActionBtn: {
    marginTop: 4,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  tableOuterScroll: {
    flex: 1,
  },
  tableCard: {
    borderWidth: 1,
    borderRadius: 12,
    overflow: "hidden",
    flex: 1,
  },
  tableHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: 1,
  },
  tableBodyScroll: {
    flex: 1,
  },
  tableRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  colHeaderText: {
    fontSize: 11,
    fontWeight: "500",
  },
  cellText: {
    fontSize: 12,
  },
  subCellText: {
    fontSize: 11,
  },
  tabular: {
    fontVariant: ["tabular-nums"],
  },
  alignRight: {
    textAlign: "right",
  },
  colTrigName: {
    flex: 2.2,
    minWidth: 180,
    gap: 2,
  },
  colTrigBot: {
    flex: 1.1,
    minWidth: 100,
  },
  colTrigStatus: {
    flex: 0.9,
    minWidth: 84,
  },
  colTrigType: {
    flex: 1,
    minWidth: 96,
  },
  colTrigRuns: {
    flex: 0.9,
    minWidth: 100,
    paddingRight: 8,
  },
  colTrigNext: {
    flex: 1,
    minWidth: 108,
    paddingLeft: 8,
  },
  colTrigLast: {
    flex: 1.2,
    minWidth: 112,
    gap: 2,
  },
  colEvTime: {
    flex: 0.9,
    minWidth: 92,
  },
  colEvType: {
    flex: 0.8,
    minWidth: 80,
  },
  colEvSummary: {
    flex: 2.6,
    minWidth: 200,
  },
  colEvTarget: {
    flex: 1.8,
    minWidth: 140,
  },
  colEvStatus: {
    flex: 1,
    minWidth: 92,
  },
  statusCell: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  typePill: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 2,
    alignSelf: "flex-start",
  },
  cardsScroll: {
    flex: 1,
  },
  cardsContent: {
    gap: 8,
    paddingBottom: 20,
  },
  compactCard: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    gap: 6,
  },
  compactCardHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  compactCardFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  compactMetaGrid: {
    flexDirection: "row",
    gap: 8,
    paddingTop: 4,
  },
  compactMetaCell: {
    flex: 1,
    gap: 2,
    minWidth: 0,
  },
  metaLabel: {
    fontSize: 10,
  },
  metaValue: {
    fontSize: 11,
    fontWeight: "500",
  },
  repoAccordion: {
    borderWidth: 1,
    borderRadius: 12,
    overflow: "hidden",
  },
  repoHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 11,
  },
  repoBody: {
    paddingHorizontal: 10,
    paddingBottom: 10,
    gap: 4,
  },
  wsBlock: {
    paddingTop: 6,
    gap: 4,
  },
  wsHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 6,
    paddingVertical: 6,
    borderRadius: 6,
  },
  archivedAgentRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 6,
    marginLeft: 12,
  },
});
