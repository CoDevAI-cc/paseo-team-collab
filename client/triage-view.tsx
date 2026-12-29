import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { type PluginHostNavigationActions, type PluginHostProps } from "@getpaseo/plugin/client";
import { copyText, Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import {
  formatTeamWorkspaceLabel,
  normalizeTeamSlug,
  resolveReaderKey,
  type CacheWarmthEntry,
  type TriageMarkReadAction,
} from "../shared/contracts.js";
import {
  hashIdentityColor,
  isDarkSurface,
  resolveIdentityForeground,
} from "../shared/identity-palette.js";
import { buildStopIssueKey } from "../shared/turn-classifier.js";
import {
  markFederatedTriageRead,
  type FederatedTriageItem,
  type FederatedTriageResult,
  type FederatedWorkspaceHandoff,
} from "./federated-observability.js";
import { formatHandoffBriefText } from "./handoff-card.js";
import {
  callHostHandoffClaim,
  openAgentWithHistory,
  openHostHandoffPanel,
  openWorkspaceWithHistory,
  refreshHostSnapshot,
} from "./host-registry.js";
import { InPlacePermissionPanel, InPlaceQuickReplyPanel } from "./in-place-actions.js";
import { formatHandoffConflictMessage, useTeamCollabTranslation } from "./messages.js";
import { assignCrossHostWorkspace, setOptimisticCrossHostOwner } from "./remote-workspaces.js";
import {
  ActionButton,
  computeCacheWarmthDisplay,
  formatShortTimestamp,
  monoFontFamily,
  StatusSpinner,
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
    stage === "handoff" ||
    stage === "error" ||
    stage === "live_issue" ||
    stage === "unread"
  );
}

function matchesTriageFilter(
  item: FederatedTriageItem,
  filter: TriageFilterId,
  actingMemberId: string | null,
  actingTeamSet: ReadonlySet<string>,
): boolean {
  const pendingTeamSlug = normalizeTeamSlug(item.pendingTeam?.teamId);
  const matchesMyTeam = Boolean(pendingTeamSlug && actingTeamSet.has(pendingTeamSlug));

  switch (filter) {
    case "mine_todo":
      return (
        Boolean(actingMemberId) &&
        (item.owner?.id === actingMemberId || matchesMyTeam) &&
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
  actingMemberTeams?: readonly string[];
  showHostBadge: boolean;
  hideDegradedBanner?: boolean;
  error?: string | null;
  refreshing?: boolean;
  onRetry?: () => void;
  navigation?: PluginHostNavigationActions;
  theme: PluginTheme;
  layout: PluginHostProps["layout"];
  onOpenHandoff?: (hostId: string, workspaceId: string) => void;
  onRefresh(): void;
}

export const TriageView = memo(function TriageView({
  data,
  loading,
  actingMemberId,
  actingMemberTeams,
  showHostBadge,
  hideDegradedBanner = false,
  error = null,
  refreshing = false,
  onRetry,
  navigation,
  theme,
  layout,
  onOpenHandoff,
  onRefresh,
}: TriageViewProps) {
  const { t } = useTeamCollabTranslation();
  const toast = useToast();
  const mono = monoFontFamily(layout.platform);

  const actingTeamSet = useMemo(() => {
    const set = new Set<string>();
    for (const raw of actingMemberTeams ?? []) {
      const slug = normalizeTeamSlug(raw);
      if (slug) set.add(slug);
    }
    return set;
  }, [actingMemberTeams]);

  const [filter, setFilter] = useState<TriageFilterId>(() =>
    actingMemberId ? "mine_todo" : "all_actionable",
  );
  const userExplicitFilterRef = useRef(false);
  const prevActingMemberIdRef = useRef<string | null>(actingMemberId);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [busyMarkKey, setBusyMarkKey] = useState<string | null>(null);
  const [claimingKey, setClaimingKey] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const prevMemberId = prevActingMemberIdRef.current;
    prevActingMemberIdRef.current = actingMemberId;
    if (!actingMemberId) {
      if (prevMemberId !== null) {
        userExplicitFilterRef.current = false;
      }
      if (filter === "mine_todo") {
        setFilter("all_actionable");
      }
      return;
    }
    if (prevMemberId === null && !userExplicitFilterRef.current && filter === "all_actionable") {
      setFilter("mine_todo");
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
      if (matchesTriageFilter(item, "mine_todo", actingMemberId, actingTeamSet)) {
        counts.mine_todo += 1;
      }
      if (matchesTriageFilter(item, "all_actionable", actingMemberId, actingTeamSet)) {
        counts.all_actionable += 1;
      }
      if (matchesTriageFilter(item, "unclaimed", actingMemberId, actingTeamSet)) {
        counts.unclaimed += 1;
      }
      if (matchesTriageFilter(item, "unread", actingMemberId, actingTeamSet)) {
        counts.unread += 1;
      }
      if (matchesTriageFilter(item, "running", actingMemberId, actingTeamSet)) {
        counts.running += 1;
      }
    }
    return counts;
  }, [actingMemberId, actingTeamSet, items]);

  const filteredItems = useMemo(
    () => items.filter((it) => matchesTriageFilter(it, filter, actingMemberId, actingTeamSet)),
    [actingMemberId, actingTeamSet, filter, items],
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

  const handleOpenHandoffForItem = useCallback(
    (item: FederatedTriageItem) => {
      if (!item.workspaceId) return;
      if (onOpenHandoff) {
        onOpenHandoff(item.hostId, item.workspaceId);
        return;
      }
      if (navigation?.openWorkspace) {
        openWorkspaceWithHistory(navigation, {
          workspaceId: item.workspaceId,
          serverId: item.hostId,
          label: item.title ?? undefined,
        });
      }
      openHostHandoffPanel(item.hostId, item.workspaceId);
    },
    [navigation, onOpenHandoff],
  );

  const handleClaimItem = useCallback(
    async (item: FederatedTriageItem) => {
      if (!item.workspaceId || !actingMemberId || claimingKey !== null) {
        return;
      }
      const key = itemKey(item);
      setClaimingKey(key);
      try {
        const res = await callHostHandoffClaim(item.hostId, {
          workspaceId: item.workspaceId,
          memberId: actingMemberId,
          expectedHandoffId: item.pendingTeam ? item.pendingTeam.handoffId : null,
        });
        if (!res.supported) {
          const fallback = await assignCrossHostWorkspace(
            item.hostId,
            item.workspaceId,
            actingMemberId,
          );
          toast.show(t("triage.toastClaimed", { id: fallback.owner?.id ?? actingMemberId }), {
            variant: "success",
          });
          onRefresh();
          return;
        }
        if (res.data.conflict) {
          toast.show(formatHandoffConflictMessage(res.data.conflict, t), {
            variant: "warning",
          });
          onRefresh();
          return;
        }
        setOptimisticCrossHostOwner(
          item.hostId,
          item.workspaceId,
          res.data.owner,
          res.data.isWorktree,
          res.data.pendingTeam,
        );
        void refreshHostSnapshot(item.hostId, [item.workspaceId]).catch(() => {});
        toast.show(t("triage.toastClaimed", { id: res.data.owner?.id ?? actingMemberId }), {
          variant: "success",
        });
        onRefresh();
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        toast.error(t("triage.toastClaimFailed", { error: msg }));
      } finally {
        setClaimingKey(null);
      }
    },
    [actingMemberId, claimingKey, onRefresh, t, toast],
  );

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

    const canClaimItem = Boolean(
      item.workspaceId && actingMemberId && (item.owner === null || Boolean(item.pendingTeam)),
    );
    const isClaimBusy = claimingKey === itemKey(item);

    return (
      <View style={styles.detailStack}>
        <View style={styles.detailActionBar}>
          {canClaimItem ? (
            <ActionButton
              label={isClaimBusy ? t("triage.claimingAction") : t("triage.claimAction")}
              icon="UserCheck"
              variant="primary"
              compactSize
              disabled={claimingKey !== null}
              theme={theme}
              compactLayout={layout.compact}
              onPress={() => void handleClaimItem(item)}
            />
          ) : null}
          {item.workspaceId ? (
            <ActionButton
              label={t("triage.openHandoffAction")}
              icon="ArrowRightLeft"
              variant="secondary"
              compactSize
              theme={theme}
              compactLayout={layout.compact}
              onPress={() => handleOpenHandoffForItem(item)}
            />
          ) : null}
          {navigation?.openAgent && !item.agentId.startsWith("handoff:") ? (
            <ActionButton
              label={t("triage.openAgentAction")}
              icon="ExternalLink"
              variant="outline"
              compactSize
              theme={theme}
              compactLayout={layout.compact}
              onPress={() =>
                openAgentWithHistory(navigation, {
                  agentId: item.agentId,
                  serverId: item.hostId,
                  label: item.title ?? undefined,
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
                openWorkspaceWithHistory(navigation, {
                  workspaceId: item.workspaceId!,
                  serverId: item.hostId,
                  label: item.title ?? undefined,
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

        {showQuickReply && item.status !== "closed" && !item.agentId.startsWith("handoff:") ? (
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
          <TriageRightBrief
            brief={handoff}
            hostLabel={showHostBadge ? item.hostLabel : null}
            workspaceTitle={item.title}
            mono={mono}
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
      {!hideDegradedBanner && degradedHosts.length > 0 ? (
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
      {(() => {
        const filterPillNodes = filterOptions.map((opt) => {
          const selected = filter === opt.id;
          return (
            <Pressable
              key={opt.id}
              accessibilityRole="button"
              accessibilityLabel={`${opt.label} ${opt.count}`}
              accessibilityState={{ selected }}
              onPress={() => {
                userExplicitFilterRef.current = true;
                setFilter(opt.id);
              }}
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
        });
        if (layout.compact) {
          return (
            <ScrollView
              testID="triage-filter-scroll"
              horizontal
              showsHorizontalScrollIndicator={false}
              style={styles.filterScrollCompact}
              contentContainerStyle={styles.filterRowCompact}
            >
              {filterPillNodes}
            </ScrollView>
          );
        }
        return <View style={styles.filterRow}>{filterPillNodes}</View>;
      })()}

      {/* Main Content Area: Error / Refreshing / Initial Loading / Empty / Data */}
      {error ? (
        <View
          testID="triage-error-banner"
          style={[
            styles.errorBanner,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.statusDanger,
            },
          ]}
        >
          <View style={styles.errorBannerLeft}>
            <Icon name="AlertTriangle" size={14} color={theme.colors.statusDanger} />
            <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
              {t("triage.loadError", { error })}
            </Text>
          </View>
          <ActionButton
            accessibilityLabel={t("triage.retryAction")}
            label={t("triage.retryAction")}
            icon="RefreshCw"
            variant="outline"
            compactSize
            theme={theme}
            compactLayout={layout.compact}
            onPress={onRetry ?? onRefresh}
          />
        </View>
      ) : null}

      {refreshing ? (
        <View
          testID="triage-refreshing-banner"
          style={[
            styles.refreshBanner,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <StatusSpinner size={12} color={theme.colors.accent} />
          <Text style={[styles.refreshText, { color: theme.colors.foregroundMuted }]}>
            {t("triage.refreshing")}
          </Text>
        </View>
      ) : null}

      {loading && !data && !error ? (
        <View
          testID="triage-initial-loading"
          style={[
            styles.emptyCard,
            styles.loadingCardRow,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          <StatusSpinner size={14} color={theme.colors.accent} />
          <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
            {t("triage.loading")}
          </Text>
        </View>
      ) : null}

      {(!loading || data) && !error && filteredItems.length === 0 ? (
        <View
          testID="triage-empty-card"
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
  const { t } = useTeamCollabTranslation();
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

const TriageRightBrief = memo(function TriageRightBrief({
  brief,
  hostLabel,
  workspaceTitle,
  mono,
  theme,
  layout,
}: {
  brief: FederatedWorkspaceHandoff;
  hostLabel: string | null;
  workspaceTitle: string | null;
  mono: string;
  theme: PluginTheme;
  layout: PluginHostProps["layout"];
}) {
  const { t } = useTeamCollabTranslation();
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  const handleCopy = useCallback(() => {
    const text = formatHandoffBriefText(brief, {
      hostLabel,
      workspaceTitle,
      t: (key, params) => t(key, params),
    });
    if (!text) return;
    void copyText(text).then(
      () => {
        setCopied(true);
        toast.show(t("handoff.toastCopied"), { variant: "success" });
        if (copiedTimerRef.current !== null) {
          clearTimeout(copiedTimerRef.current);
        }
        copiedTimerRef.current = setTimeout(() => {
          copiedTimerRef.current = null;
          setCopied(false);
        }, 1800);
      },
      () => {
        toast.error(t("handoff.toastCopyFailed"));
      },
    );
  }, [brief, hostLabel, t, toast, workspaceTitle]);

  const toDisplay =
    brief.currentOwnerName ??
    (brief.pendingTeamId ? t("handoff.pendingTeamTag", { team: brief.pendingTeamId }) : null);
  let ownerFlowText: string | null = null;
  if (brief.previousOwnerName && toDisplay) {
    ownerFlowText = t("handoff.ownerTransition", {
      from: brief.previousOwnerName,
      to: toDisplay,
    });
  } else if (brief.previousOwnerName) {
    ownerFlowText = t("handoff.previousOwnerOnly", { from: brief.previousOwnerName });
  } else if (brief.lastTurnOwnerName) {
    ownerFlowText = t("handoff.lastContributor", { name: brief.lastTurnOwnerName });
  }

  let branchSegment: string | null = brief.branch ?? null;
  if (branchSegment && brief.isDirty === true) {
    const suffix =
      brief.dirtyFileCount && brief.dirtyFileCount > 0
        ? t("handoff.dirtyFilesCount", { count: brief.dirtyFileCount })
        : t("handoff.dirtyTag");
    branchSegment = `${branchSegment} (${suffix})`;
  } else if (branchSegment && brief.isDirty === false) {
    branchSegment = `${branchSegment} (${t("handoff.cleanTag")})`;
  }

  const hopCount = Math.max(0, brief.hopCount ?? 0);
  const openAnnotationCount = Math.max(0, brief.openAnnotationCount ?? 0);
  const changedFilesList = brief.changedFiles?.files ?? [];
  const totalChangedFiles = brief.changedFiles
    ? Math.max(brief.changedFiles.totalFiles, changedFilesList.length)
    : 0;

  const briefParts = [
    ownerFlowText,
    hostLabel,
    branchSegment,
    hopCount > 1 ? t("handoff.hopCountTag", { count: hopCount }) : null,
    openAnnotationCount > 0
      ? t("handoff.openAnnotationsTag", { count: openAnnotationCount })
      : null,
    totalChangedFiles > 0 ? t("triage.changedFilesShort", { count: totalChangedFiles }) : null,
  ].filter((part): part is string => Boolean(part && part.trim()));

  return (
    <View
      testID="triage-right-brief"
      style={[
        styles.briefCard,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <View style={styles.briefHeaderRow}>
        <View style={styles.briefHeaderLeft}>
          <Icon name="FileText" size={14} color={theme.colors.foregroundMuted} />
          <Text numberOfLines={1} style={[styles.briefTitle, { color: theme.colors.foreground }]}>
            {t("handoff.title")}
          </Text>
          {brief.lastTurnAt ? (
            <Text
              numberOfLines={1}
              style={[styles.cardTime, { color: theme.colors.foregroundMuted, fontFamily: mono }]}
            >
              {formatShortTimestamp(brief.lastTurnAt)}
            </Text>
          ) : null}
        </View>
        <ActionButton
          label={copied ? t("handoff.copiedAction") : t("handoff.copyAction")}
          icon={copied ? "Check" : "Copy"}
          variant="outline"
          compactSize
          theme={theme}
          compactLayout={layout.compact}
          onPress={handleCopy}
        />
      </View>

      {briefParts.length > 0 ? (
        <Text
          testID="triage-right-brief-line"
          numberOfLines={1}
          style={[styles.briefMetaLine, { color: theme.colors.foregroundMuted, fontFamily: mono }]}
        >
          {briefParts.join(" · ")}
        </Text>
      ) : null}

      {brief.blockingSummary ? (
        <Text style={[styles.briefText, { color: theme.colors.statusWarning }]}>
          {brief.blockingSummary}
        </Text>
      ) : null}

      {brief.note ? (
        <Text numberOfLines={4} style={[styles.briefText, { color: theme.colors.foreground }]}>
          {brief.note}
        </Text>
      ) : null}

      {brief.resultSummary ? (
        <Text
          numberOfLines={layout.compact ? 3 : 6}
          style={[styles.briefText, { color: theme.colors.foregroundMuted }]}
        >
          {brief.resultSummary}
        </Text>
      ) : null}

      {!brief.resultSummary && brief.promptPreview ? (
        <Text
          numberOfLines={layout.compact ? 2 : 4}
          style={[styles.briefText, { color: theme.colors.foregroundMuted }]}
        >
          {brief.promptPreview}
        </Text>
      ) : null}
    </View>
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
}) {
  const { t } = useTeamCollabTranslation();

  const isDark = isDarkSurface(theme.colors.surface0);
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
  } else if (item.stage === "handoff") {
    const isChangesRequested =
      item.handoffStatus === "changes_requested" ||
      item.pendingTeam?.status === "changes_requested" ||
      (item.openActionRequiredCount ?? 0) > 0;
    railColor = isChangesRequested ? theme.colors.statusDanger : theme.colors.statusWarning;
    stageLabel = isChangesRequested ? t("triage.stageChangesRequested") : t("triage.stageHandoff");
    stageTone = isChangesRequested ? "danger" : "warning";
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
    item.handoffNote ??
    item.liveIssue?.summary ??
    item.nudgeQuote ??
    item.resultSummary ??
    item.promptPreview ??
    null;

  const pendingTeamColor = item.pendingTeam
    ? resolveIdentityForeground(hashIdentityColor(`team:${item.pendingTeam.teamId}`), isDark)
    : null;
  const openActionReqCount = Math.max(0, item.openActionRequiredCount ?? 0);
  const openAnnCount = Math.max(0, item.openAnnotationCount ?? 0);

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
              testID={`triage-card-time-${item.agentId}`}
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
          ) : null}
          {!item.owner && item.pendingTeam && pendingTeamColor ? (
            <View
              style={[
                styles.teamPill,
                {
                  backgroundColor: theme.colors.surface2,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Icon name="Users" size={12} color={pendingTeamColor} />
              <Text
                numberOfLines={1}
                style={[styles.teamPillText, { color: pendingTeamColor, fontFamily: mono }]}
              >
                {formatTeamWorkspaceLabel(item.pendingTeam.teamId)}
              </Text>
            </View>
          ) : null}
          {!item.owner && !(item.pendingTeam && pendingTeamColor) ? (
            <StatusTag
              icon="AlertTriangle"
              label={t("sidebarRow.unclaimedBadge")}
              tone="warning"
              platform={layout.platform}
              theme={theme}
            />
          ) : null}
          {openActionReqCount > 0 ? (
            <StatusTag
              icon="CircleAlert"
              label={t("handoff.actionRequiredTag", { count: openActionReqCount })}
              tone="danger"
              platform={layout.platform}
              theme={theme}
            />
          ) : null}
          {openActionReqCount === 0 && openAnnCount > 0 ? (
            <StatusTag
              icon="MessageSquare"
              label={t("handoff.openAnnotationsTag", { count: openAnnCount })}
              tone="warning"
              platform={layout.platform}
              theme={theme}
            />
          ) : null}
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
      {canMarkRead || canAck || canSnooze ? (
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
        </View>
      ) : null}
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
  filterScrollCompact: {
    flexGrow: 0,
  },
  filterRowCompact: {
    flexDirection: "row",
    flexWrap: "nowrap",
    alignItems: "center",
    gap: 8,
  },
  briefCard: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
    gap: 8,
  },
  briefHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  briefHeaderLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexShrink: 1,
    minWidth: 0,
  },
  briefTitle: {
    fontSize: 13,
    fontWeight: "500",
    flexShrink: 1,
  },
  briefMetaLine: {
    fontSize: 11,
    lineHeight: 16,
    fontVariant: ["tabular-nums"],
  },
  briefText: {
    fontSize: 12,
    lineHeight: 18,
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
  errorBanner: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
  },
  errorBannerLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  errorText: {
    fontSize: 12,
    flex: 1,
    lineHeight: 18,
  },
  refreshBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: 1,
  },
  refreshText: {
    fontSize: 12,
  },
  emptyCard: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 24,
    alignItems: "center",
    justifyContent: "center",
  },
  loadingCardRow: {
    flexDirection: "row",
    gap: 8,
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
    flex: 1,
    minWidth: 0,
  },
  cardTime: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
    flexShrink: 0,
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
  teamPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  teamPillText: {
    fontSize: 11,
    fontWeight: "500",
  },
});
