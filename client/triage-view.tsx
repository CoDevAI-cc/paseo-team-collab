import React, { memo, useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  useTranslation,
  type PluginHostNavigationActions,
  type PluginHostProps,
} from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import {
  resolveReaderKey,
  type CacheWarmthEntry,
  type TriageMarkReadAction,
} from "../shared/contracts.js";
import { buildStopIssueKey } from "../shared/turn-classifier.js";
import {
  markFederatedTriageRead,
  type FederatedTriageItem,
  type FederatedTriageResult,
  type FederatedWorkspaceHandoff,
} from "./federated-observability.js";
import { HandoffBriefCard } from "./handoff-card.js";
import { InPlacePermissionPanel, InPlaceQuickReplyPanel } from "./in-place-actions.js";
import { messages } from "./messages.js";
import {
  ActionButton,
  computeCacheWarmthDisplay,
  formatShortTimestamp,
  monoFontFamily,
  StatusTag,
  type StatusTone,
} from "./ui-primitives.js";
import { getDeviceReaderId } from "./web.js";

export type TriageFilterId = "mine_todo" | "all_actionable" | "unclaimed" | "unread" | "running";

function itemKey(item: FederatedTriageItem): string {
  return `${item.hostId}\u0000${item.agentId}`;
}

function isActionableStage(stage: FederatedTriageItem["stage"]): boolean {
  return (
    stage === "permission" ||
    stage === "question" ||
    stage === "error" ||
    stage === "live_issue" ||
    stage === "unread"
  );
}

function matchesTriageFilter(
  item: FederatedTriageItem,
  filter: TriageFilterId,
  actingMemberId: string | null,
): boolean {
  switch (filter) {
    case "mine_todo":
      return (
        Boolean(actingMemberId) &&
        item.owner?.id === actingMemberId &&
        isActionableStage(item.stage)
      );
    case "all_actionable":
      return isActionableStage(item.stage);
    case "unclaimed":
      return item.owner === null && (isActionableStage(item.stage) || item.stage === "running");
    case "unread":
      return item.stage === "unread";
    case "running":
      return (
        item.stage === "running" ||
        item.stage === "delegated_running" ||
        item.stage === "live_issue"
      );
  }
}

export function resolveAckIssueKey(
  item: Pick<
    FederatedTriageItem,
    "liveIssue" | "stopKind" | "latestTurnId" | "lastTurnEndedAt" | "lastActivityAt"
  >,
): string | null {
  if (item.liveIssue?.key) {
    return item.liveIssue.key;
  }
  if (
    item.stopKind &&
    (item.stopKind === "failed" ||
      item.stopKind === "quota" ||
      item.stopKind === "unfinished" ||
      item.stopKind === "silent")
  ) {
    return buildStopIssueKey(
      item.latestTurnId,
      item.lastTurnEndedAt ?? item.lastActivityAt,
      item.stopKind,
    );
  }
  return null;
}

export interface TriageViewProps {
  data: FederatedTriageResult | null;
  loading: boolean;
  actingMemberId: string | null;
  showHostBadge: boolean;
  navigation?: PluginHostNavigationActions;
  theme: PluginTheme;
  layout: PluginHostProps["layout"];
  onRefresh(): void;
}

export const TriageView = memo(function TriageView({
  data,
  loading,
  actingMemberId,
  showHostBadge,
  navigation,
  theme,
  layout,
  onRefresh,
}: TriageViewProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const mono = monoFontFamily(layout.platform);

  const [filter, setFilter] = useState<TriageFilterId>(() =>
    actingMemberId ? "mine_todo" : "all_actionable",
  );
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [busyMarkKey, setBusyMarkKey] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!actingMemberId && filter === "mine_todo") {
      setFilter("all_actionable");
    }
  }, [actingMemberId, filter]);

  const items = useMemo(() => data?.items ?? [], [data?.items]);

  const hasWarmCache = useMemo(
    () =>
      items.some(
        (it) => it.cacheWarmth && it.cacheWarmth.state !== "cold" && !it.cacheWarmth.compacted,
      ),
    [items],
  );

  useEffect(() => {
    if (!hasWarmCache) {
      return;
    }
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [hasWarmCache]);

  const filterCounts = useMemo(() => {
    const counts: Record<TriageFilterId, number> = {
      mine_todo: 0,
      all_actionable: 0,
      unclaimed: 0,
      unread: 0,
      running: 0,
    };
    for (const item of items) {
      if (matchesTriageFilter(item, "mine_todo", actingMemberId)) counts.mine_todo += 1;
      if (matchesTriageFilter(item, "all_actionable", actingMemberId)) counts.all_actionable += 1;
      if (matchesTriageFilter(item, "unclaimed", actingMemberId)) counts.unclaimed += 1;
      if (matchesTriageFilter(item, "unread", actingMemberId)) counts.unread += 1;
      if (matchesTriageFilter(item, "running", actingMemberId)) counts.running += 1;
    }
    return counts;
  }, [actingMemberId, items]);

  const filteredItems = useMemo(
    () => items.filter((it) => matchesTriageFilter(it, filter, actingMemberId)),
    [actingMemberId, filter, items],
  );

  const handoffByHostWs = useMemo(() => {
    const map = new Map<string, FederatedWorkspaceHandoff>();
    for (const h of data?.handoffs ?? []) {
      map.set(`${h.hostId}\u0000${h.workspaceId}`, h);
    }
    return map;
  }, [data?.handoffs]);

  useEffect(() => {
    if (filteredItems.length === 0) {
      setSelectedKey(null);
      return;
    }
    const exists = selectedKey && filteredItems.some((it) => itemKey(it) === selectedKey);
    if (!exists && !layout.compact) {
      setSelectedKey(itemKey(filteredItems[0]));
    }
  }, [filteredItems, layout.compact, selectedKey]);

  const selectedItem = useMemo(
    () => filteredItems.find((it) => itemKey(it) === selectedKey) ?? null,
    [filteredItems, selectedKey],
  );

  const handleMarkRead = useCallback(
    async (item: FederatedTriageItem, action: TriageMarkReadAction) => {
      if (item.basicMode) {
        toast.show(t("triage.basicModeReadOnlyToast"), { variant: "info" });
        return;
      }
      const key = `${itemKey(item)}:${action}`;
      if (busyMarkKey !== null) return;
      setBusyMarkKey(key);
      try {
        const deviceReaderId = getDeviceReaderId();
        const readerKey = resolveReaderKey({
          memberId: actingMemberId,
          deviceReaderId,
        });
        await markFederatedTriageRead({
          hostId: item.hostId,
          input: {
            readerKey,
            memberId: actingMemberId,
            deviceReaderId,
            agentId: item.agentId,
            workspaceId: item.workspaceId,
            action,
            ackIssueKey: action === "ack" ? resolveAckIssueKey(item) : null,
            completionAt: item.lastTurnEndedAt ?? item.lastActivityAt,
          },
        });
        if (action === "snooze_1h") {
          toast.show(t("triage.toastSnoozed"), { variant: "info" });
        } else if (action === "ack") {
          toast.show(t("triage.toastAcknowledged"), { variant: "success" });
        } else {
          toast.show(t("triage.toastMarkedRead"), { variant: "success" });
        }
        onRefresh();
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        toast.error(t("triage.toastMarkFailed", { error: msg }));
      } finally {
        setBusyMarkKey(null);
      }
    },
    [actingMemberId, busyMarkKey, onRefresh, t, toast],
  );

  const filterOptions: ReadonlyArray<{ id: TriageFilterId; label: string; count: number }> =
    useMemo(() => {
      const list: Array<{ id: TriageFilterId; label: string; count: number }> = [];
      if (actingMemberId) {
        list.push({
          id: "mine_todo",
          label: t("triage.filterMineTodo"),
          count: filterCounts.mine_todo,
        });
      }
      list.push(
        {
          id: "all_actionable",
          label: t("triage.filterAllActionable"),
          count: filterCounts.all_actionable,
        },
        {
          id: "unclaimed",
          label: t("triage.filterUnclaimed"),
          count: filterCounts.unclaimed,
        },
        {
          id: "unread",
          label: t("triage.filterUnread"),
          count: filterCounts.unread,
        },
        {
          id: "running",
          label: t("triage.filterRunning"),
          count: filterCounts.running,
        },
      );
      return list;
    }, [actingMemberId, filterCounts, t]);

  const degradedHosts = data?.degradedHosts ?? [];

  const renderDetailContent = (item: FederatedTriageItem) => {
    const handoff = item.workspaceId
      ? (handoffByHostWs.get(`${item.hostId}\u0000${item.workspaceId}`) ?? null)
      : null;

    const showQuickReply =
      item.stage === "question" ||
      item.nudgeKind !== null ||
      item.stage === "running" ||
      item.stage === "live_issue" ||
      item.stage === "unread";

    return (
      <View style={styles.detailStack}>
        <View style={styles.detailActionBar}>
          {navigation?.openAgent ? (
            <ActionButton
              label={t("triage.openAgentAction")}
              icon="ExternalLink"
              variant="secondary"
              compactSize
              theme={theme}
              compactLayout={layout.compact}
              onPress={() =>
                navigation.openAgent({
                  agentId: item.agentId,
                  serverId: item.hostId,
                })
              }
            />
          ) : null}
          {item.workspaceId && navigation?.openWorkspace ? (
            <ActionButton
              label={t("usage.openWorkspaceAction")}
              icon="GitBranch"
              variant="outline"
              compactSize
              theme={theme}
              compactLayout={layout.compact}
              onPress={() =>
                navigation.openWorkspace({
                  workspaceId: item.workspaceId!,
                  serverId: item.hostId,
                })
              }
            />
          ) : null}
        </View>

        {item.pendingPermissions.map((perm) => (
          <InPlacePermissionPanel
            key={perm.requestId}
            hostId={item.hostId}
            agentId={item.agentId}
            workspaceId={item.workspaceId}
            permission={perm}
            owner={item.owner}
            actingMemberId={actingMemberId}
            navigation={navigation}
            theme={theme}
            layout={layout}
            onCompleted={onRefresh}
          />
        ))}

        {showQuickReply && item.status !== "closed" ? (
          <InPlaceQuickReplyPanel
            hostId={item.hostId}
            agentId={item.agentId}
            workspaceId={item.workspaceId}
            status={item.status}
            nudgeKind={item.nudgeKind}
            nudgeQuote={item.nudgeQuote}
            expectedLastUserMessageAt={item.lastUserMessageAt}
            expectedActiveTurnId={item.activeTurnId}
            owner={item.owner}
            actingMemberId={actingMemberId}
            theme={theme}
            layout={layout}
            onSent={onRefresh}
          />
        ) : null}

        {handoff ? (
          <HandoffBriefCard
            brief={handoff}
            hostLabel={showHostBadge ? item.hostLabel : null}
            workspaceTitle={item.title}
            compact={layout.compact}
            theme={theme}
            layout={layout}
          />
        ) : null}
      </View>
    );
  };

  return (
    <View style={styles.root}>
      {/* Degraded / Legacy Host Notice */}
      {degradedHosts.length > 0 ? (
        <View
          style={[
            styles.noticeBanner,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Icon name="Info" size={14} color={theme.colors.statusWarning} />
          <Text style={[styles.noticeText, { color: theme.colors.foregroundMuted }]}>
            {t("triage.degradedHostsNotice", {
              hosts: degradedHosts
                .map((h) =>
                  h.mode === "basic"
                    ? `${h.hostLabel} (${t("triage.basicModeTag")})`
                    : `${h.hostLabel} (${t("triage.offlineTag")})`,
                )
                .join("、"),
            })}
          </Text>
        </View>
      ) : null}

      {/* Filter Capsules */}
      <View style={styles.filterRow}>
        {filterOptions.map((opt) => {
          const selected = filter === opt.id;
          return (
            <Pressable
              key={opt.id}
              accessibilityRole="button"
              accessibilityLabel={`${opt.label} ${opt.count}`}
              accessibilityState={{ selected }}
              onPress={() => setFilter(opt.id)}
              style={({ pressed }) => [
                styles.filterPill,
                {
                  minHeight: layout.compact ? 36 : 28,
                  backgroundColor: selected ? theme.colors.surface2 : "transparent",
                  borderColor: selected ? theme.colors.accent : theme.colors.border,
                },
                pressed && styles.pressedDim,
              ]}
            >
              <Text
                numberOfLines={1}
                style={[
                  styles.filterPillLabel,
                  {
                    color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontWeight: selected ? "500" : "400",
                  },
                ]}
              >
                {opt.label}
              </Text>
              <Text
                numberOfLines={1}
                style={[
                  styles.filterPillCount,
                  {
                    color: selected ? theme.colors.accent : theme.colors.foregroundMuted,
                    fontFamily: mono,
                  },
                ]}
              >
                {opt.count}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {/* Main Content Area: Empty / Loading / Two-Column Desktop or Stacked Compact */}
      {loading && !data ? (
        <View
          style={[
            styles.emptyCard,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
            {t("triage.loading")}
          </Text>
        </View>
      ) : null}

      {(!loading || data) && filteredItems.length === 0 ? (
        <View
          style={[
            styles.emptyCard,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
            {t("triage.emptyQueue")}
          </Text>
        </View>
      ) : null}

      {filteredItems.length > 0 && layout.compact ? (
        <View style={styles.cardsColumn}>
          {filteredItems.map((item) => {
            const key = itemKey(item);
            const isExpanded = selectedKey === key;
            return (
              <View key={key} style={styles.compactCardBlock}>
                <TriageItemCard
                  item={item}
                  selected={isExpanded}
                  showHostBadge={showHostBadge}
                  nowMs={nowMs}
                  busyMarkKey={busyMarkKey}
                  mono={mono}
                  theme={theme}
                  layout={layout}
                  onSelect={() => setSelectedKey((prev) => (prev === key ? null : key))}
                  onMarkRead={(action) => void handleMarkRead(item, action)}
                  onOpenAgent={
                    navigation?.openAgent
                      ? () =>
                          navigation.openAgent({
                            agentId: item.agentId,
                            serverId: item.hostId,
                          })
                      : undefined
                  }
                />
                {isExpanded ? renderDetailContent(item) : null}
              </View>
            );
          })}
        </View>
      ) : null}

      {filteredItems.length > 0 && !layout.compact ? (
        <View style={styles.splitRow}>
          <View style={styles.splitLeftCol}>
            {filteredItems.map((item) => {
              const key = itemKey(item);
              return (
                <TriageItemCard
                  key={key}
                  item={item}
                  selected={selectedKey === key}
                  showHostBadge={showHostBadge}
                  nowMs={nowMs}
                  busyMarkKey={busyMarkKey}
                  mono={mono}
                  theme={theme}
                  layout={layout}
                  onSelect={() => setSelectedKey(key)}
                  onMarkRead={(action) => void handleMarkRead(item, action)}
                  onOpenAgent={
                    navigation?.openAgent
                      ? () =>
                          navigation.openAgent({
                            agentId: item.agentId,
                            serverId: item.hostId,
                          })
                      : undefined
                  }
                />
              );
            })}
          </View>

          <View style={styles.splitRightCol}>
            {selectedItem ? (
              renderDetailContent(selectedItem)
            ) : (
              <View
                style={[
                  styles.emptyCard,
                  { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                ]}
              >
                <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
                  {t("triage.selectItemPrompt")}
                </Text>
              </View>
            )}
          </View>
        </View>
      ) : null}
    </View>
  );
});

export const CacheWarmthPill = memo(function CacheWarmthPill({
  entry,
  nowMs,
  platform,
  theme,
}: {
  entry: CacheWarmthEntry;
  nowMs: number;
  platform: PluginHostProps["layout"]["platform"];
  theme: PluginTheme;
}) {
  const { t } = useTranslation(messages);
  const display = computeCacheWarmthDisplay(entry, nowMs);

  let label = "";
  let tone: StatusTone = "neutral";
  if (display.state === "cold") {
    label = t("triage.cacheCold");
    tone = "neutral";
  } else {
    tone = display.state === "expiring" ? "warning" : "success";
    label = display.estimated
      ? t("triage.cacheEstimatedCountdown", { time: display.countdownText })
      : t("triage.cacheCountdown", { time: display.countdownText });
  }

  return (
    <StatusTag icon="Clock" label={label} tone={tone} mono platform={platform} theme={theme} />
  );
});

const TriageItemCard = memo(function TriageItemCard({
  item,
  selected,
  showHostBadge,
  nowMs,
  busyMarkKey,
  mono,
  theme,
  layout,
  onSelect,
  onMarkRead,
  onOpenAgent,
}: {
  item: FederatedTriageItem;
  selected: boolean;
  showHostBadge: boolean;
  nowMs: number;
  busyMarkKey: string | null;
  mono: string;
  theme: PluginTheme;
  layout: PluginHostProps["layout"];
  onSelect(): void;
  onMarkRead(action: TriageMarkReadAction): void;
  onOpenAgent?: () => void;
}) {
  const { t } = useTranslation(messages);

  let railColor = theme.colors.border;
  let stageLabel = t("triage.stageIdle");
  let stageTone: StatusTone = "neutral";

  if (item.stage === "permission") {
    railColor = theme.colors.statusWarning;
    stageLabel = t("triage.stagePermission");
    stageTone = "warning";
  } else if (item.stage === "question") {
    railColor = theme.colors.statusWarning;
    stageLabel = t("triage.stageQuestion");
    stageTone = "warning";
  } else if (item.stage === "error") {
    railColor = theme.colors.statusDanger;
    stageTone = "danger";
    if (item.stopKind === "quota") {
      stageLabel = item.quotaResetAt
        ? t("triage.stageQuotaWithReset", { time: formatShortTimestamp(item.quotaResetAt) })
        : t("triage.stageQuota");
    } else if (item.stopKind === "unfinished") {
      stageLabel = t("triage.stageUnfinished");
    } else if (item.stopKind === "silent") {
      stageLabel = t("triage.stageSilent");
    } else {
      stageLabel = t("triage.stageError");
    }
  } else if (item.stage === "live_issue") {
    railColor = theme.colors.statusDanger;
    stageTone = "danger";
    if (item.liveIssue?.kind === "looping") {
      stageLabel = item.liveIssue.toolName
        ? t("triage.stageLoopingTool", {
            tool: item.liveIssue.toolName,
            count: item.liveIssue.repeatCount ?? 3,
          })
        : t("triage.stageLooping");
    } else {
      stageLabel = t("triage.stageStuck");
    }
  } else if (item.stage === "unread") {
    railColor = theme.colors.accent;
    stageLabel = t("triage.stageUnread");
    stageTone = "accent";
  } else if (item.stage === "delegated_running") {
    railColor = theme.colors.accent;
    stageLabel = t("triage.stageDelegatedRunning", { count: item.activeChildCount });
    stageTone = "accent";
  } else if (item.stage === "running") {
    railColor = theme.colors.accent;
    stageLabel = t("triage.stageRunning");
    stageTone = "accent";
  }

  const cardTitle = item.title?.trim() || item.branch?.trim() || item.agentId;
  const summaryLine =
    item.liveIssue?.summary ?? item.nudgeQuote ?? item.resultSummary ?? item.promptPreview ?? null;

  const canMarkRead = !item.basicMode && (item.stage === "unread" || item.stage === "question");
  const canAck = !item.basicMode && (item.stage === "live_issue" || item.stage === "error");
  const canSnooze =
    !item.basicMode &&
    (item.stage === "unread" || item.stage === "question" || item.stage === "error");

  const baseKey = itemKey(item);
  const changedCount = item.changedFiles
    ? Math.max(item.changedFiles.totalFiles, item.changedFiles.files.length)
    : 0;

  return (
    <View
      style={[
        styles.cardEnvelope,
        {
          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
          borderColor: selected ? theme.colors.accent : theme.colors.border,
        },
      ]}
    >
      <View pointerEvents="none" style={[styles.leftRail, { backgroundColor: railColor }]} />

      {/* Main selectable card body (Sibling #1 — NO nested Pressables) */}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={cardTitle}
        accessibilityState={{ selected }}
        onPress={onSelect}
        style={({ pressed }) => [styles.cardBodyPressable, pressed && styles.pressedDim]}
      >
        <View style={styles.cardTopRow}>
          <Text numberOfLines={1} style={[styles.cardTitle, { color: theme.colors.foreground }]}>
            {cardTitle}
          </Text>
          {item.lastActivityAt ? (
            <Text
              numberOfLines={1}
              style={[styles.cardTime, { color: theme.colors.foregroundMuted, fontFamily: mono }]}
            >
              {formatShortTimestamp(item.lastActivityAt)}
            </Text>
          ) : null}
        </View>

        <View style={styles.cardTagsRow}>
          <StatusTag label={stageLabel} tone={stageTone} platform={layout.platform} theme={theme} />
          {showHostBadge ? (
            <StatusTag
              icon="Server"
              label={item.hostLabel}
              tone="neutral"
              platform={layout.platform}
              theme={theme}
            />
          ) : null}
          {item.branch ? (
            <StatusTag
              icon="GitBranch"
              label={item.branch}
              mono
              tone="neutral"
              platform={layout.platform}
              theme={theme}
            />
          ) : null}
          {item.owner ? (
            <StatusTag
              icon={item.owner.kind === "bot" ? "Bot" : "User"}
              label={`@${item.owner.id}`}
              mono
              tone="neutral"
              platform={layout.platform}
              theme={theme}
            />
          ) : (
            <StatusTag
              icon="AlertTriangle"
              label={t("sidebarRow.unclaimedBadge")}
              tone="warning"
              platform={layout.platform}
              theme={theme}
            />
          )}
          {item.isSubagent ? (
            <StatusTag
              label={t("triage.subagentTag")}
              tone="neutral"
              platform={layout.platform}
              theme={theme}
            />
          ) : null}
          {item.basicMode ? (
            <StatusTag
              label={t("triage.basicModeTag")}
              tone="warning"
              platform={layout.platform}
              theme={theme}
            />
          ) : null}
          {item.cacheWarmth ? (
            <CacheWarmthPill
              entry={item.cacheWarmth}
              nowMs={nowMs}
              platform={layout.platform}
              theme={theme}
            />
          ) : null}
        </View>

        {summaryLine ? (
          <Text
            numberOfLines={2}
            style={[styles.cardSummary, { color: theme.colors.foregroundMuted }]}
          >
            {summaryLine}
          </Text>
        ) : null}

        {item.todoProgress && item.todoProgress.total > 0 ? (
          <Text
            numberOfLines={1}
            style={[styles.cardMetaLine, { color: theme.colors.foregroundMuted, fontFamily: mono }]}
          >
            {t("triage.todoProgressLine", {
              completed: item.todoProgress.completed,
              total: item.todoProgress.total,
            })}
            {item.todoProgress.activeText ? ` · ${item.todoProgress.activeText}` : ""}
          </Text>
        ) : null}

        {changedCount > 0 ? (
          <Text
            numberOfLines={1}
            style={[styles.cardMetaLine, { color: theme.colors.foregroundMuted, fontFamily: mono }]}
          >
            {t("triage.changedFilesShort", { count: changedCount })}
          </Text>
        ) : null}
      </Pressable>

      {/* Sibling #2: Card Quick Actions Bar */}
      <View style={[styles.cardFooterRow, { borderTopColor: theme.colors.border }]}>
        {canMarkRead ? (
          <ActionButton
            label={t("triage.markReadAction")}
            icon="Check"
            variant="ghost"
            compactSize
            disabled={busyMarkKey === `${baseKey}:read`}
            theme={theme}
            compactLayout={layout.compact}
            onPress={() => onMarkRead("read")}
          />
        ) : null}
        {canAck ? (
          <ActionButton
            label={t("triage.acknowledgeAction")}
            icon="Check"
            variant="ghost"
            compactSize
            disabled={busyMarkKey === `${baseKey}:ack`}
            theme={theme}
            compactLayout={layout.compact}
            onPress={() => onMarkRead("ack")}
          />
        ) : null}
        {canSnooze ? (
          <ActionButton
            label={t("triage.snooze1hAction")}
            icon="Clock"
            variant="ghost"
            compactSize
            disabled={busyMarkKey === `${baseKey}:snooze_1h`}
            theme={theme}
            compactLayout={layout.compact}
            onPress={() => onMarkRead("snooze_1h")}
          />
        ) : null}
        {onOpenAgent ? (
          <ActionButton
            label={t("triage.openAgentAction")}
            icon="ExternalLink"
            variant="ghost"
            compactSize
            theme={theme}
            compactLayout={layout.compact}
            onPress={onOpenAgent}
          />
        ) : null}
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  root: {
    gap: 16,
  },
  noticeBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
  },
  noticeText: {
    fontSize: 12,
    flex: 1,
    lineHeight: 18,
  },
  filterRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  filterPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    borderRadius: 999,
    borderWidth: 1,
  },
  filterPillLabel: {
    fontSize: 12,
  },
  filterPillCount: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  pressedDim: {
    opacity: 0.78,
  },
  emptyCard: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 24,
    alignItems: "center",
    justifyContent: "center",
  },
  emptyText: {
    fontSize: 13,
  },
  cardsColumn: {
    gap: 12,
  },
  compactCardBlock: {
    gap: 8,
  },
  splitRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 16,
  },
  splitLeftCol: {
    flex: 5,
    minWidth: 0,
    gap: 12,
  },
  splitRightCol: {
    flex: 4,
    minWidth: 0,
    gap: 12,
  },
  detailStack: {
    gap: 12,
  },
  detailActionBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  cardEnvelope: {
    borderRadius: 12,
    borderWidth: 1,
    overflow: "hidden",
    position: "relative",
  },
  leftRail: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    width: 3,
  },
  cardBodyPressable: {
    paddingLeft: 16,
    paddingRight: 12,
    paddingTop: 12,
    paddingBottom: 10,
    gap: 8,
  },
  cardTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  cardTitle: {
    fontSize: 14,
    fontWeight: "500",
    flexShrink: 1,
  },
  cardTime: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  cardTagsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  cardSummary: {
    fontSize: 12,
    lineHeight: 18,
  },
  cardMetaLine: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  cardFooterRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
});
