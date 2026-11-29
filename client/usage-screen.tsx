import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  openExternalUrl,
  useHosts,
  useRpc,
  useTranslation,
  type PluginScreenProps,
  type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { copyText, Icon, ScrollView, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import {
  SYSTEM_BOT_DEFAULT_NAME,
  SYSTEM_BOT_MEMBER_ID,
  teamCollabRosterStatusRpc,
  teamCollabTriageSnapshotRpc,
  teamCollabUsageExportRpc,
  teamCollabUsageQueryRpc,
  type BudgetStatusEntry,
  type MemberUsageSummary,
  type RosterMemberStatus,
  type TeamCollabTriageSnapshotOutput,
  type TeamMemberProfile,
  type TurnStopKind,
  type UsageExportFormat,
} from "../shared/contracts.js";
import { resolveMemberTeams } from "../shared/sidebar-model.js";
import {
  fetchFederatedTriageSnapshot,
  fetchFederatedUsageLedger,
  formatFederatedUsageExport,
  type FederatedRecentTurnRecord,
  type FederatedTriageResult,
  type FederatedUsageResult,
} from "./federated-observability.js";
import { FlowBoardView } from "./flow-board-view.js";
import { openHostHandoffPanel, refreshHostSnapshot, useTeamCollabHosts } from "./host-registry.js";
import { messages, TEAM_USAGE_SCREEN_ID } from "./messages.js";
import { TriageView } from "./triage-view.js";
import {
  ActionButton,
  formatCompactNumber,
  formatDurationMs,
  formatShortTimestamp,
  formatUsd,
  monoFontFamily,
  resolveDateRangeFromPreset,
  SegmentedTabs,
  StatusTag,
  type DateRangePreset,
  type SegmentedOption,
  type StatusTone,
} from "./ui-primitives.js";
import { getDeviceReaderId, useDefaultMemberId } from "./web.js";
import { useRosterRefreshVersion } from "./workspace-store.js";

const ALL_MEMBERS_FILTER: string = "__all__";
const ALL_HOSTS_FILTER: string = "__all__";
const TRIAGE_POLL_INTERVAL_MS = 15_000;

type HubTabId = "triage" | "board" | "ledger";
type MemberFilterValue = string;
type OptionalErrorText = string | null;

interface MemberFilterOption {
  value: string;
  label: string;
  isBot?: boolean;
}

function resolveInitialTab(params?: Record<string, string>): HubTabId {
  const rawTab = params?.tab?.trim().toLowerCase();
  if (rawTab === "ledger") {
    return "ledger";
  }
  if (rawTab === "board") {
    return "board";
  }
  if (rawTab === "triage") {
    return "triage";
  }
  if (params?.memberId?.trim()) {
    return "ledger";
  }
  return "triage";
}

export const TeamSidebarFooterItem = memo(function TeamSidebarFooterItem({
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  const { t } = useTranslation(messages);
  const [defaultMemberId] = useDefaultMemberId();

  const label = defaultMemberId
    ? t("sidebar.teamWithIdentity", { id: defaultMemberId })
    : t("sidebar.teamUsage");

  return (
    <SidebarRow
      icon="Users"
      label={label}
      active={currentScreen?.screenId === TEAM_USAGE_SCREEN_ID}
      onPress={() => openScreen({ screenId: TEAM_USAGE_SCREEN_ID })}
    />
  );
});

export type TeamUsageScreenProps = PluginScreenProps & {
  onOpenSettings(): void;
};

export const TeamUsageScreen = memo(function TeamUsageScreen({
  theme,
  layout,
  host,
  params,
  navigation,
  onOpenSettings,
}: TeamUsageScreenProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();

  const allHosts = useHosts();
  const teamHosts = useTeamCollabHosts();
  const queryRoster = useRpc(teamCollabRosterStatusRpc);
  const queryUsageDirect = useRpc(teamCollabUsageQueryRpc);
  const queryTriageDirect = useRpc(teamCollabTriageSnapshotRpc);
  const exportUsageDirect = useRpc(teamCollabUsageExportRpc);

  const [defaultMemberId, setDefaultMemberId] = useDefaultMemberId();
  const rosterRefreshVersion = useRosterRefreshVersion();

  const [activeTab, setActiveTab] = useState<HubTabId>(() => resolveInitialTab(params));
  const [selectedHostId, setSelectedHostId] = useState<string>(ALL_HOSTS_FILTER);
  const [rangePreset, setRangePreset] = useState<DateRangePreset>("30d");
  const [memberFilter, setMemberFilter] = useState<MemberFilterValue>(() => {
    const incoming = params?.memberId?.trim();
    return incoming || ALL_MEMBERS_FILTER;
  });
  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    const rawTab = params?.tab?.trim().toLowerCase();
    if (rawTab === "ledger" || rawTab === "triage" || rawTab === "board") {
      setActiveTab(rawTab);
    }
  }, [params?.tab]);

  useEffect(() => {
    const trimmed = params?.memberId?.trim();
    if (trimmed) {
      setMemberFilter(trimmed);
    } else {
      setMemberFilter(ALL_MEMBERS_FILTER);
    }
  }, [params?.memberId]);

  const [localRosterMembers, setLocalRosterMembers] = useState<RosterMemberStatus[]>([]);
  const [usage, setUsage] = useState<FederatedUsageResult | null>(null);
  const [usageLoading, setUsageLoading] = useState(true);
  const [usageError, setUsageError] = useState<OptionalErrorText>(null);
  const [exportingFormat, setExportingFormat] = useState<UsageExportFormat | null>(null);

  const [triageData, setTriageData] = useState<FederatedTriageResult | null>(null);
  const [triageLoading, setTriageLoading] = useState(true);
  const [boardRefreshing, setBoardRefreshing] = useState(false);
  const triageSnapshotsRef = useRef<Map<string, TeamCollabTriageSnapshotOutput>>(new Map());

  const hostLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const h of allHosts) {
      map.set(h.serverId, h.label);
    }
    if (host?.id && host?.label && !map.has(host.id)) {
      map.set(host.id, host.label);
    }
    return map;
  }, [allHosts, host?.id, host?.label]);

  const selectableHosts = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{ id: string; label: string }> = [];
    for (const entry of teamHosts) {
      if (!entry.hostId || seen.has(entry.hostId)) continue;
      seen.add(entry.hostId);
      list.push({
        id: entry.hostId,
        label: hostLabelMap.get(entry.hostId) ?? entry.hostId,
      });
    }
    return list;
  }, [hostLabelMap, teamHosts]);

  useEffect(() => {
    if (
      selectedHostId !== ALL_HOSTS_FILTER &&
      selectableHosts.length > 0 &&
      !selectableHosts.some((h) => h.id === selectedHostId)
    ) {
      setSelectedHostId(ALL_HOSTS_FILTER);
    }
  }, [selectableHosts, selectedHostId]);

  useEffect(() => {
    let cancelled = false;
    void queryRoster({})
      .then((res) => {
        if (!cancelled) {
          setLocalRosterMembers(res.members);
        }
      })
      .catch(() => {
        // Fallback to host snapshots or usage rows if needed
      });
    return () => {
      cancelled = true;
    };
  }, [queryRoster, rosterRefreshVersion, refreshTick]);

  const mergedMembers = useMemo(() => {
    const byId = new Map<string, TeamMemberProfile>();
    for (const m of localRosterMembers) {
      byId.set(m.id, m);
    }
    for (const entry of teamHosts) {
      for (const m of entry.latestSnapshot?.members ?? []) {
        if (!byId.has(m.id)) {
          byId.set(m.id, m);
        }
      }
    }
    return Array.from(byId.values()).sort(
      (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
    );
  }, [localRosterMembers, teamHosts]);

  const enabledMembers = useMemo(
    () => mergedMembers.filter((m) => m.enabled !== false),
    [mergedMembers],
  );

  const actingMemberTeams = useMemo(
    () => resolveMemberTeams(defaultMemberId, mergedMembers),
    [defaultMemberId, mergedMembers],
  );

  // Reset revision cache on manual refresh, host filter change, or member perspective switch
  useEffect(() => {
    triageSnapshotsRef.current = new Map();
  }, [defaultMemberId, refreshTick, selectedHostId]);

  // Federated Triage polling & refresh
  useEffect(() => {
    let cancelled = false;

    const loadTriage = async (useRevisions: boolean) => {
      if (!useRevisions) {
        setTriageLoading(true);
      }
      try {
        if (teamHosts.length > 0) {
          const result = await fetchFederatedTriageSnapshot({
            hosts: teamHosts,
            hostLabels: hostLabelMap,
            selectedHostId: selectedHostId === ALL_HOSTS_FILTER ? null : selectedHostId,
            memberId: defaultMemberId,
            deviceReaderId: getDeviceReaderId(),
            includeIdle: false,
            previousByHost: useRevisions ? triageSnapshotsRef.current : undefined,
          });
          if (cancelled) return;
          triageSnapshotsRef.current = result.snapshotsByHost;
          setTriageData(result);
          setTriageLoading(false);
          return;
        }

        // Single-host direct RPC fallback if host registry hasn't settled yet
        const snap = await queryTriageDirect({
          memberId: defaultMemberId,
          deviceReaderId: getDeviceReaderId(),
          includeIdle: false,
        });
        if (cancelled) return;
        const resolvedId = snap.hostId || host?.id || "local";
        const resolvedLabel = hostLabelMap.get(resolvedId) ?? resolvedId;
        setTriageData({
          items: snap.items.map((item) => ({
            ...item,
            hostId: resolvedId,
            hostLabel: resolvedLabel,
            basicMode: false,
          })),
          handoffs: snap.handoffs.map((h) => ({
            ...h,
            hostId: resolvedId,
            hostLabel: resolvedLabel,
          })),
          cacheWarmth: snap.cacheWarmth.map((c) => ({
            ...c,
            hostId: resolvedId,
            hostLabel: resolvedLabel,
          })),
          budgetStatuses: snap.budgetStatuses.map((b) => ({
            ...b,
            hostId: resolvedId,
            hostLabel: resolvedLabel,
          })),
          counts: snap.counts,
          hostStatuses: [
            {
              hostId: resolvedId,
              hostLabel: resolvedLabel,
              mode: "full",
              monitorActive: snap.monitorActive,
              revision: snap.revision,
              error: null,
            },
          ],
          degradedHosts: [],
          snapshotsByHost: new Map([[resolvedId, snap]]),
        });
        setTriageLoading(false);
      } catch {
        if (!cancelled) {
          setTriageLoading(false);
        }
      }
    };

    void loadTriage(false);

    if (activeTab !== "triage" && activeTab !== "board") {
      return () => {
        cancelled = true;
      };
    }

    const timer = setInterval(() => {
      void loadTriage(true);
    }, TRIAGE_POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [
    activeTab,
    defaultMemberId,
    host?.id,
    hostLabelMap,
    queryTriageDirect,
    refreshTick,
    rosterRefreshVersion,
    selectedHostId,
    teamHosts,
  ]);

  const dateRange = useMemo(() => resolveDateRangeFromPreset(rangePreset), [rangePreset]);

  // Federated Usage Ledger query
  useEffect(() => {
    let cancelled = false;
    setUsageLoading(true);
    setUsageError(null);

    const queryInput = {
      ...dateRange,
      memberId: memberFilter === ALL_MEMBERS_FILTER ? undefined : memberFilter,
      limitTurns: 60,
    };

    const run = async () => {
      try {
        const hasFederatedLedgerHosts = teamHosts.some((h) => Boolean(h.fetchUsageLedger));
        if (hasFederatedLedgerHosts) {
          const result = await fetchFederatedUsageLedger({
            hosts: teamHosts,
            hostLabels: hostLabelMap,
            selectedHostId: selectedHostId === ALL_HOSTS_FILTER ? null : selectedHostId,
            query: queryInput,
          });
          if (cancelled) return;
          setUsage(result);
          setUsageLoading(false);
          return;
        }

        const direct = await queryUsageDirect(queryInput);
        if (cancelled) return;
        const resolvedId = host?.id ?? "local";
        const resolvedLabel = hostLabelMap.get(resolvedId) ?? resolvedId;
        setUsage({
          totals: direct.totals,
          byMember: direct.byMember,
          dailySeries: direct.dailySeries,
          recentTurns: direct.recentTurns.map((turn) => ({
            ...turn,
            hostId: resolvedId,
            hostLabel: resolvedLabel,
          })),
          budgetStatuses: (direct.budgetStatuses ?? []).map((b) => ({
            ...b,
            hostId: resolvedId,
            hostLabel: resolvedLabel,
          })),
          hostStatuses: [
            {
              hostId: resolvedId,
              hostLabel: resolvedLabel,
              mode: "full",
              monitorActive: false,
              revision: null,
              error: null,
            },
          ],
          degradedHosts: [],
        });
        setUsageLoading(false);
      } catch (error) {
        if (cancelled) return;
        const msg = error instanceof Error ? error.message : String(error);
        setUsageError(msg);
        setUsageLoading(false);
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [
    dateRange,
    host?.id,
    hostLabelMap,
    memberFilter,
    queryUsageDirect,
    refreshTick,
    rosterRefreshVersion,
    selectedHostId,
    teamHosts,
  ]);

  const memberFilterOptions = useMemo(() => {
    const items: MemberFilterOption[] = [
      { value: ALL_MEMBERS_FILTER, label: t("usage.memberAll") },
    ];
    const seen = new Set([ALL_MEMBERS_FILTER]);

    for (const m of mergedMembers) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      items.push({ value: m.id, label: `@${m.id}` });
    }
    if (usage) {
      for (const row of usage.byMember) {
        if (seen.has(row.ownerId)) continue;
        seen.add(row.ownerId);
        items.push({
          value: row.ownerId,
          label: `@${row.ownerId}`,
          isBot: row.kind === "bot" || row.ownerId === SYSTEM_BOT_MEMBER_ID,
        });
      }
    }
    if (!seen.has(SYSTEM_BOT_MEMBER_ID)) {
      seen.add(SYSTEM_BOT_MEMBER_ID);
      items.push({
        value: SYSTEM_BOT_MEMBER_ID,
        label: `@${SYSTEM_BOT_MEMBER_ID}`,
        isBot: true,
      });
    }
    if (memberFilter !== ALL_MEMBERS_FILTER && !seen.has(memberFilter)) {
      seen.add(memberFilter);
      items.push({
        value: memberFilter,
        label: `@${memberFilter}`,
      });
    }
    return items;
  }, [memberFilter, mergedMembers, t, usage]);

  const rangeOptions: readonly SegmentedOption<DateRangePreset>[] = useMemo(
    () => [
      { value: "7d", label: t("usage.range7d") },
      { value: "30d", label: t("usage.range30d") },
      { value: "90d", label: t("usage.range90d") },
      { value: "all", label: t("usage.rangeAll") },
    ],
    [t],
  );

  const actionableCount = triageData?.counts.totalActionable ?? 0;
  const handoffCount = triageData?.counts.handoff ?? 0;
  const hubTabOptions: readonly SegmentedOption<HubTabId>[] = useMemo(
    () => [
      {
        value: "triage",
        label:
          actionableCount > 0
            ? t("usage.tabTriageWithCount", { count: actionableCount })
            : t("usage.tabTriage"),
      },
      {
        value: "board",
        label:
          handoffCount > 0
            ? t("usage.tabBoardWithCount", { count: handoffCount })
            : t("usage.tabBoard"),
      },
      {
        value: "ledger",
        label: t("usage.tabLedger"),
      },
    ],
    [actionableCount, handoffCount, t],
  );

  const handleExport = useCallback(
    async (format: UsageExportFormat) => {
      if (exportingFormat !== null) return;
      setExportingFormat(format);
      try {
        const isMultiHostAll = selectedHostId === ALL_HOSTS_FILTER && selectableHosts.length > 1;
        if (isMultiHostAll && usage) {
          const exported = formatFederatedUsageExport(usage, format);
          await copyText(exported.content);
          toast.show(
            t("usage.toastExportCopied", {
              count: exported.rowCount,
              format: format.toUpperCase(),
            }),
            { variant: "success" },
          );
          return;
        }

        const targetHost =
          selectedHostId !== ALL_HOSTS_FILTER
            ? teamHosts.find((h) => h.hostId === selectedHostId)
            : teamHosts[0];

        const exportPayload = {
          ...dateRange,
          memberId: memberFilter === ALL_MEMBERS_FILTER ? undefined : memberFilter,
          format,
        };

        const res = targetHost?.exportUsageLedger
          ? await targetHost.exportUsageLedger(exportPayload)
          : await exportUsageDirect(exportPayload);

        await copyText(res.content);
        toast.show(
          t("usage.toastExportCopied", {
            count: res.rowCount,
            format: format.toUpperCase(),
          }),
          { variant: "success" },
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        toast.error(t("usage.toastExportFailed", { error: msg }));
      } finally {
        setExportingFormat(null);
      }
    },
    [
      dateRange,
      exportUsageDirect,
      exportingFormat,
      memberFilter,
      selectableHosts.length,
      selectedHostId,
      t,
      teamHosts,
      toast,
      usage,
    ],
  );

  const rankedMembers = useMemo(() => {
    if (!usage) return [];
    return [...usage.byMember].sort((a, b) => {
      if (b.totalCostUsd !== a.totalCostUsd) {
        return b.totalCostUsd - a.totalCostUsd;
      }
      if (b.turns !== a.turns) {
        return b.turns - a.turns;
      }
      return b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens);
    });
  }, [usage]);

  const maxMemberWeight = useMemo(() => {
    if (rankedMembers.length === 0) return 1;
    const maxCost = Math.max(...rankedMembers.map((m) => m.totalCostUsd));
    if (maxCost > 0) return maxCost;
    const maxTurns = Math.max(...rankedMembers.map((m) => m.turns));
    return maxTurns > 0 ? maxTurns : 1;
  }, [rankedMembers]);

  const memberBudgetMap = useMemo(() => {
    const map = new Map<string, BudgetStatusEntry>();
    for (const b of usage?.budgetStatuses ?? []) {
      if (b.scopeKind !== "member") continue;
      const existing = map.get(b.scopeId);
      if (!existing || b.ratio > existing.ratio) {
        map.set(b.scopeId, b);
      }
    }
    return map;
  }, [usage?.budgetStatuses]);

  const budgetWarnings = useMemo(
    () => (usage?.budgetStatuses ?? []).filter((b) => b.level !== "ok"),
    [usage?.budgetStatuses],
  );

  const totals = usage?.totals ?? {
    turns: 0,
    completedTurns: 0,
    failedTurns: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    totalCostUsd: 0,
    durationMs: 0,
    commitCount: 0,
  };

  const completionRate =
    totals.turns > 0 ? Math.round((totals.completedTurns / totals.turns) * 100) : 0;
  const totalTokens = totals.inputTokens + totals.outputTokens;
  const avgCostPerTurn = totals.turns > 0 ? totals.totalCostUsd / totals.turns : 0;
  const showMultiHostBadges = selectedHostId === ALL_HOSTS_FILTER && selectableHosts.length > 1;
  let isBusy = usageLoading;
  if (activeTab === "triage") {
    isBusy = triageLoading;
  } else if (activeTab === "board") {
    isBusy = boardRefreshing || triageLoading;
  }

  const mono = monoFontFamily(layout.platform);

  const triggerRefresh = useCallback(() => {
    setRefreshTick((v) => v + 1);
    if (activeTab === "board") {
      const targetHosts = teamHosts.filter((entry) => {
        if (!entry.hostId) return false;
        if (selectedHostId !== ALL_HOSTS_FILTER && entry.hostId !== selectedHostId) {
          return false;
        }
        return true;
      });
      if (targetHosts.length > 0) {
        setBoardRefreshing(true);
        void Promise.allSettled(
          targetHosts.map((entry) =>
            entry.hostId ? refreshHostSnapshot(entry.hostId) : Promise.resolve(null),
          ),
        ).finally(() => {
          setBoardRefreshing(false);
        });
      }
    }
  }, [activeTab, selectedHostId, teamHosts]);

  const handleOpenHandoff = useCallback(
    (targetHostId: string, workspaceId: string) => {
      if (navigation?.openWorkspace) {
        navigation.openWorkspace({ workspaceId, serverId: targetHostId });
      }
      openHostHandoffPanel(targetHostId, workspaceId);
    },
    [navigation],
  );

  return (
    <ScrollView
      style={[styles.scrollRoot, { backgroundColor: theme.colors.surface0 }]}
      contentContainerStyle={[styles.scrollContent, { padding: layout.compact ? 16 : 24 }]}
    >
      <View
        style={[
          styles.pageColumn,
          activeTab === "board" && !layout.compact && styles.pageColumnWide,
        ]}
      >
        {/* 1. Common Control Bar: Dual-View Switch + Perspective + Host Scope */}
        <View
          style={[
            styles.identityCard,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <View style={styles.identityHeaderRow}>
            <SegmentedTabs<HubTabId>
              options={hubTabOptions}
              value={activeTab}
              onChange={setActiveTab}
              theme={theme}
              compactLayout={layout.compact}
            />

            <View style={styles.exportRow}>
              <ActionButton
                accessibilityLabel={t("usage.refreshAction")}
                icon="RefreshCw"
                variant="outline"
                compactSize
                disabled={isBusy}
                theme={theme}
                compactLayout={layout.compact}
                onPress={triggerRefresh}
              />
              <ActionButton
                label={t("usage.manageMembersAction")}
                icon="KeyRound"
                variant="outline"
                compactSize
                theme={theme}
                compactLayout={layout.compact}
                onPress={onOpenSettings}
              />
            </View>
          </View>

          <View style={styles.controlSectionBlock}>
            <View style={styles.identityTitleRow}>
              <Icon
                name={defaultMemberId ? "UserCheck" : "Users"}
                size={14}
                color={defaultMemberId ? theme.colors.accent : theme.colors.foregroundMuted}
              />
              <Text style={[styles.controlMetaLabel, { color: theme.colors.foregroundMuted }]}>
                {t("usage.deviceIdentityLabel")}
              </Text>
            </View>
            <View style={styles.chipWrapRow}>
              <IdentityChip
                label={t("usage.identityNone")}
                selected={defaultMemberId === null}
                mono={false}
                platform={layout.platform}
                theme={theme}
                compactLayout={layout.compact}
                onPress={() => setDefaultMemberId(null)}
              />
              {enabledMembers.map((m) => (
                <IdentityChip
                  key={m.id}
                  label={`${m.name} · @${m.id}`}
                  selected={defaultMemberId === m.id}
                  mono={false}
                  platform={layout.platform}
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() => setDefaultMemberId(m.id)}
                />
              ))}
            </View>
          </View>

          {selectableHosts.length > 1 ? (
            <View style={styles.controlSectionBlock}>
              <View style={styles.identityTitleRow}>
                <Icon name="Server" size={14} color={theme.colors.foregroundMuted} />
                <Text style={[styles.controlMetaLabel, { color: theme.colors.foregroundMuted }]}>
                  {t("usage.hostScopeLabel")}
                </Text>
              </View>
              <View style={styles.chipWrapRow}>
                <IdentityChip
                  label={t("usage.hostScopeAll", { count: selectableHosts.length })}
                  selected={selectedHostId === ALL_HOSTS_FILTER}
                  mono={false}
                  platform={layout.platform}
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() => setSelectedHostId(ALL_HOSTS_FILTER)}
                />
                {selectableHosts.map((h) => (
                  <IdentityChip
                    key={h.id}
                    label={h.label}
                    icon="Server"
                    selected={selectedHostId === h.id}
                    mono={false}
                    platform={layout.platform}
                    theme={theme}
                    compactLayout={layout.compact}
                    onPress={() => setSelectedHostId(h.id)}
                  />
                ))}
              </View>
            </View>
          ) : null}
        </View>

        {/* View 1: Real-time Triage Hub */}
        {activeTab === "triage" ? (
          <TriageView
            data={triageData}
            loading={triageLoading}
            actingMemberId={defaultMemberId}
            actingMemberTeams={actingMemberTeams}
            showHostBadge={showMultiHostBadges}
            navigation={navigation}
            theme={theme}
            layout={layout}
            onOpenHandoff={handleOpenHandoff}
            onRefresh={triggerRefresh}
          />
        ) : null}

        {/* View 2: Live Flow Board */}
        {activeTab === "board" ? (
          <FlowBoardView
            actingMemberId={defaultMemberId}
            actingMemberTeams={actingMemberTeams}
            selectedHostId={selectedHostId === ALL_HOSTS_FILTER ? null : selectedHostId}
            showHostBadge={showMultiHostBadges}
            navigation={navigation}
            theme={theme}
            layout={layout}
            onOpenHandoff={handleOpenHandoff}
            onRefresh={triggerRefresh}
          />
        ) : null}

        {/* View 3: Federated Usage Ledger */}
        {activeTab === "ledger" ? (
          <>
            {usage && usage.degradedHosts.length > 0 ? (
              <View
                style={[
                  styles.noticeCard,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Text style={[styles.noticeText, { color: theme.colors.foregroundMuted }]}>
                  {t("usage.partialHostsNotice", {
                    hosts: usage.degradedHosts.map((h) => h.hostLabel).join("、"),
                  })}
                </Text>
              </View>
            ) : null}

            {budgetWarnings.length > 0 ? (
              <View
                style={[
                  styles.noticeCard,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: budgetWarnings.some((b) => b.level === "limit_100")
                      ? theme.colors.statusDanger
                      : theme.colors.statusWarning,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.noticeText,
                    {
                      color: budgetWarnings.some((b) => b.level === "limit_100")
                        ? theme.colors.statusDanger
                        : theme.colors.statusWarning,
                    },
                  ]}
                >
                  {t("usage.budgetWarningBanner", {
                    count: budgetWarnings.length,
                    topScope: budgetWarnings[0].scopeId,
                    spent: formatUsd(budgetWarnings[0].spentUsd),
                    limit: formatUsd(budgetWarnings[0].limitUsd),
                  })}
                </Text>
              </View>
            ) : null}

            {/* Ledger Filter & Export Toolbar */}
            <View style={styles.toolbarBlock}>
              <View style={styles.toolbarTopRow}>
                <SegmentedTabs<DateRangePreset>
                  options={rangeOptions}
                  value={rangePreset}
                  onChange={setRangePreset}
                  theme={theme}
                  compactLayout={layout.compact}
                />

                <View style={styles.exportRow}>
                  <ActionButton
                    label={
                      exportingFormat === "csv"
                        ? t("usage.copyingAction")
                        : t("usage.copyCsvAction")
                    }
                    icon="Download"
                    variant="secondary"
                    compactSize
                    disabled={exportingFormat !== null}
                    theme={theme}
                    compactLayout={layout.compact}
                    onPress={() => void handleExport("csv")}
                  />
                  <ActionButton
                    label={
                      exportingFormat === "json"
                        ? t("usage.copyingAction")
                        : t("usage.copyJsonAction")
                    }
                    icon="Download"
                    variant="outline"
                    compactSize
                    disabled={exportingFormat !== null}
                    theme={theme}
                    compactLayout={layout.compact}
                    onPress={() => void handleExport("json")}
                  />
                </View>
              </View>

              <View style={styles.chipWrapRow}>
                {memberFilterOptions.map((opt) => (
                  <IdentityChip
                    key={opt.value}
                    label={opt.label}
                    icon={opt.isBot ? "Bot" : undefined}
                    selected={memberFilter === opt.value}
                    mono={opt.value !== ALL_MEMBERS_FILTER}
                    platform={layout.platform}
                    theme={theme}
                    compactLayout={layout.compact}
                    onPress={() => setMemberFilter(opt.value)}
                  />
                ))}
              </View>
            </View>

            {usageError ? (
              <View
                style={[
                  styles.noticeCard,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.statusDanger,
                  },
                ]}
              >
                <Text style={[styles.noticeText, { color: theme.colors.statusDanger }]}>
                  {t("usage.loadError", { error: usageError })}
                </Text>
              </View>
            ) : null}

            {/* KPI Summary Cards */}
            {layout.compact ? (
              <View style={styles.kpiCompactStack}>
                <View style={styles.kpiRow}>
                  <KpiStatCard
                    label={t("usage.kpiTurns")}
                    value={formatCompactNumber(totals.turns)}
                    subtext={
                      totals.turns > 0
                        ? t("usage.kpiTurnsSub", {
                            rate: completionRate,
                            failed: totals.failedTurns,
                          })
                        : t("usage.kpiTurnsEmpty")
                    }
                    theme={theme}
                  />
                  <KpiStatCard
                    label={t("usage.kpiCost")}
                    value={formatUsd(totals.totalCostUsd)}
                    subtext={t("usage.kpiCostSub", {
                      avg: formatUsd(avgCostPerTurn),
                    })}
                    highlight
                    theme={theme}
                  />
                </View>
                <View style={styles.kpiRow}>
                  <KpiStatCard
                    label={t("usage.kpiTokens")}
                    value={formatCompactNumber(totalTokens)}
                    subtext={t("usage.kpiTokensSub", {
                      input: formatCompactNumber(totals.inputTokens),
                      cache: formatCompactNumber(totals.cachedInputTokens),
                      output: formatCompactNumber(totals.outputTokens),
                    })}
                    theme={theme}
                  />
                  <KpiStatCard
                    label={t("usage.kpiCommits")}
                    value={String(totals.commitCount)}
                    subtext={t("usage.kpiCommitsSub", {
                      duration: formatDurationMs(totals.durationMs),
                    })}
                    theme={theme}
                  />
                </View>
              </View>
            ) : (
              <View style={styles.kpiRow}>
                <KpiStatCard
                  label={t("usage.kpiTurns")}
                  value={formatCompactNumber(totals.turns)}
                  subtext={
                    totals.turns > 0
                      ? t("usage.kpiTurnsSub", {
                          rate: completionRate,
                          failed: totals.failedTurns,
                        })
                      : t("usage.kpiTurnsEmpty")
                  }
                  theme={theme}
                />
                <KpiStatCard
                  label={t("usage.kpiTokens")}
                  value={formatCompactNumber(totalTokens)}
                  subtext={t("usage.kpiTokensSub", {
                    input: formatCompactNumber(totals.inputTokens),
                    cache: formatCompactNumber(totals.cachedInputTokens),
                    output: formatCompactNumber(totals.outputTokens),
                  })}
                  theme={theme}
                />
                <KpiStatCard
                  label={t("usage.kpiCost")}
                  value={formatUsd(totals.totalCostUsd)}
                  subtext={t("usage.kpiCostSub", {
                    avg: formatUsd(avgCostPerTurn),
                  })}
                  highlight
                  theme={theme}
                />
                <KpiStatCard
                  label={t("usage.kpiCommits")}
                  value={String(totals.commitCount)}
                  subtext={t("usage.kpiCommitsSub", {
                    duration: formatDurationMs(totals.durationMs),
                  })}
                  theme={theme}
                />
              </View>
            )}

            {/* Member Usage Leaderboard & Model Distribution */}
            <View style={styles.sectionBlock}>
              <Text style={[styles.sectionHeading, { color: theme.colors.foreground }]}>
                {t("usage.leaderboardTitle")}
              </Text>

              <View
                style={[
                  styles.tableCard,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                {usageLoading && !usage ? (
                  <View style={styles.emptyBlock}>
                    <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
                      {t("usage.loadingLedger")}
                    </Text>
                  </View>
                ) : null}

                {(!usageLoading || usage) && rankedMembers.length === 0 ? (
                  <View style={styles.emptyBlock}>
                    <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
                      {t("usage.emptyLeaderboard")}
                    </Text>
                  </View>
                ) : null}

                {(!usageLoading || usage) && rankedMembers.length > 0 ? (
                  <>
                    {!layout.compact ? (
                      <View
                        style={[styles.tableHeaderRow, { borderBottomColor: theme.colors.border }]}
                      >
                        <Text
                          style={[
                            styles.thText,
                            styles.colMember,
                            { color: theme.colors.foregroundMuted },
                          ]}
                        >
                          {t("usage.colMember")}
                        </Text>
                        <Text
                          style={[
                            styles.thText,
                            styles.colTurns,
                            { color: theme.colors.foregroundMuted },
                          ]}
                        >
                          {t("usage.colTurns")}
                        </Text>
                        <Text
                          style={[
                            styles.thText,
                            styles.colTokens,
                            { color: theme.colors.foregroundMuted },
                          ]}
                        >
                          {t("usage.colTokens")}
                        </Text>
                        <Text
                          style={[
                            styles.thText,
                            styles.colDuration,
                            { color: theme.colors.foregroundMuted },
                          ]}
                        >
                          {t("usage.colDuration")}
                        </Text>
                        <Text
                          style={[
                            styles.thText,
                            styles.colCommits,
                            { color: theme.colors.foregroundMuted },
                          ]}
                        >
                          {t("usage.colCommits")}
                        </Text>
                        <Text
                          style={[
                            styles.thText,
                            styles.colCost,
                            { color: theme.colors.foregroundMuted },
                          ]}
                        >
                          {t("usage.colCost")}
                        </Text>
                      </View>
                    ) : null}

                    {rankedMembers.map((row, index) => (
                      <MemberUsageRow
                        key={row.ownerId}
                        row={row}
                        index={index}
                        maxWeight={maxMemberWeight}
                        budgetStatus={memberBudgetMap.get(row.ownerId) ?? null}
                        compact={layout.compact}
                        platform={layout.platform}
                        mono={mono}
                        theme={theme}
                      />
                    ))}
                  </>
                ) : null}
              </View>
            </View>

            {/* Recent Turns & Prompt/Result Audit Stream */}
            <View style={styles.sectionBlock}>
              <Text style={[styles.sectionHeading, { color: theme.colors.foreground }]}>
                {t("usage.recentTurnsTitle")}
              </Text>

              <View
                style={[
                  styles.tableCard,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                {!usage || usage.recentTurns.length === 0 ? (
                  <View style={styles.emptyBlock}>
                    <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
                      {usageLoading ? t("usage.loadingLedger") : t("usage.emptyRecentTurns")}
                    </Text>
                  </View>
                ) : (
                  usage.recentTurns.map((turn, idx) => (
                    <RecentTurnRow
                      key={`${turn.hostId}-${turn.turnId ?? turn.agentId}-${turn.timestamp}-${idx}`}
                      turn={turn}
                      index={idx}
                      showHostBadge={showMultiHostBadges}
                      compact={layout.compact}
                      platform={layout.platform}
                      mono={mono}
                      theme={theme}
                      openWorkspaceLabel={t("usage.openWorkspaceAction")}
                      noPromptLabel={t("usage.noPromptPreview")}
                      onOpenWorkspace={
                        turn.workspaceId && navigation?.openWorkspace
                          ? () =>
                              navigation.openWorkspace({
                                workspaceId: turn.workspaceId!,
                                serverId: turn.hostId,
                              })
                          : undefined
                      }
                    />
                  ))
                )}
              </View>
            </View>
          </>
        ) : null}
      </View>
    </ScrollView>
  );
});

const IdentityChip = memo(function IdentityChip({
  label,
  icon,
  selected,
  mono,
  platform,
  theme,
  compactLayout,
  onPress,
}: {
  label: string;
  icon?: string;
  selected: boolean;
  mono: boolean;
  platform: PluginScreenProps["layout"]["platform"];
  theme: PluginScreenProps["theme"];
  compactLayout: boolean;
  onPress(): void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => [
        styles.chip,
        {
          minHeight: compactLayout ? 36 : 28,
          backgroundColor: selected ? theme.colors.surface2 : "transparent",
          borderColor: selected ? theme.colors.accent : theme.colors.border,
        },
        pressed && { opacity: 0.78 },
      ]}
    >
      {icon ? (
        <Icon
          name={icon}
          size={12}
          color={selected ? theme.colors.accent : theme.colors.foregroundMuted}
        />
      ) : null}
      <Text
        numberOfLines={1}
        style={[
          styles.chipLabel,
          {
            color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
            fontWeight: selected ? "500" : "400",
            fontFamily: mono ? monoFontFamily(platform) : undefined,
          },
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
});

const KpiStatCard = memo(function KpiStatCard({
  label,
  value,
  subtext,
  highlight = false,
  theme,
}: {
  label: string;
  value: string;
  subtext: string;
  highlight?: boolean;
  theme: PluginScreenProps["theme"];
}) {
  return (
    <View
      style={[
        styles.kpiCard,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <Text numberOfLines={1} style={[styles.kpiLabel, { color: theme.colors.foregroundMuted }]}>
        {label}
      </Text>
      <Text
        numberOfLines={1}
        style={[
          styles.kpiFigure,
          {
            color: highlight ? theme.colors.accent : theme.colors.foreground,
          },
        ]}
      >
        {value}
      </Text>
      <Text numberOfLines={1} style={[styles.kpiSubtext, { color: theme.colors.foregroundMuted }]}>
        {subtext}
      </Text>
    </View>
  );
});

const MemberUsageRow = memo(function MemberUsageRow({
  row,
  index,
  maxWeight,
  budgetStatus,
  compact,
  platform,
  mono,
  theme,
}: {
  row: MemberUsageSummary;
  index: number;
  maxWeight: number;
  budgetStatus: BudgetStatusEntry | null;
  compact: boolean;
  platform: PluginScreenProps["layout"]["platform"];
  mono: string;
  theme: PluginScreenProps["theme"];
}) {
  const { t } = useTranslation(messages);
  const isBot = row.kind === "bot" || row.ownerId === SYSTEM_BOT_MEMBER_ID;
  const weight = row.totalCostUsd > 0 ? row.totalCostUsd : row.turns;
  const shareRatio = Math.max(0.04, Math.min(1, weight / maxWeight));
  const isLead = index === 0 && weight > 0;
  const topModels = row.models.slice(0, 4);

  const tokenTriple = `${formatCompactNumber(row.inputTokens)} / ${formatCompactNumber(row.cachedInputTokens)} / ${formatCompactNumber(row.outputTokens)}`;

  const budgetTag =
    budgetStatus && budgetStatus.level !== "ok" ? (
      <StatusTag
        label={t("usage.dailyBudgetPctTag", {
          pct: Math.round(budgetStatus.ratio * 100),
        })}
        tone={budgetStatus.level === "limit_100" ? "danger" : "warning"}
        mono
        platform={platform}
        theme={theme}
      />
    ) : null;

  if (compact) {
    return (
      <View
        style={[
          styles.compactMemberCard,
          {
            borderTopWidth: index > 0 ? StyleSheet.hairlineWidth : 0,
            borderTopColor: theme.colors.border,
          },
        ]}
      >
        <View style={styles.compactMemberHeader}>
          <View style={styles.memberTitleGroup}>
            <Icon
              name={isBot ? "Bot" : "UserCheck"}
              size={14}
              color={isBot ? theme.colors.accent : theme.colors.foregroundMuted}
            />
            <Text numberOfLines={1} style={[styles.memberName, { color: theme.colors.foreground }]}>
              {row.ownerName || SYSTEM_BOT_DEFAULT_NAME}
            </Text>
            <Text
              numberOfLines={1}
              style={[
                styles.memberHandle,
                { color: theme.colors.foregroundMuted, fontFamily: mono },
              ]}
            >
              @{row.ownerId}
            </Text>
            {budgetTag}
          </View>
          <Text
            style={[
              styles.costFigure,
              {
                color: isLead ? theme.colors.accent : theme.colors.foreground,
              },
            ]}
          >
            {formatUsd(row.totalCostUsd)}
          </Text>
        </View>

        <View style={[styles.shareTrack, { backgroundColor: theme.colors.surface2 }]}>
          <View
            style={[
              styles.shareFill,
              {
                width: `${Math.round(shareRatio * 100)}%`,
                backgroundColor: isLead ? theme.colors.accent : theme.colors.foregroundMuted,
              },
            ]}
          />
        </View>

        <View style={styles.compactMetricsLine}>
          <Text style={[styles.compactMetricText, { color: theme.colors.foregroundMuted }]}>
            {t("usage.compactMemberMetrics", {
              turns: row.turns,
              tokens: tokenTriple,
              duration: formatDurationMs(row.durationMs),
              commits: row.commitCount,
            })}
          </Text>
        </View>

        {topModels.length > 0 ? (
          <View style={styles.modelTagRow}>
            {topModels.map((m) => (
              <StatusTag
                key={`${m.provider}-${m.model}`}
                label={`${m.model || m.provider} · ${m.turns}`}
                mono
                platform={platform}
                theme={theme}
              />
            ))}
          </View>
        ) : null}
      </View>
    );
  }

  return (
    <View
      style={[
        styles.desktopMemberBlock,
        {
          borderTopWidth: index > 0 ? StyleSheet.hairlineWidth : 0,
          borderTopColor: theme.colors.border,
        },
      ]}
    >
      <View style={styles.tableDataRow}>
        <View style={[styles.colMember, styles.desktopMemberCell]}>
          <View style={styles.memberTitleGroup}>
            <Icon
              name={isBot ? "Bot" : "UserCheck"}
              size={14}
              color={isBot ? theme.colors.accent : theme.colors.foregroundMuted}
            />
            <Text numberOfLines={1} style={[styles.memberName, { color: theme.colors.foreground }]}>
              {row.ownerName || SYSTEM_BOT_DEFAULT_NAME}
            </Text>
            <Text
              numberOfLines={1}
              style={[
                styles.memberHandle,
                { color: theme.colors.foregroundMuted, fontFamily: mono },
              ]}
            >
              @{row.ownerId}
            </Text>
            {budgetTag}
          </View>
          <View style={[styles.shareTrack, { backgroundColor: theme.colors.surface2 }]}>
            <View
              style={[
                styles.shareFill,
                {
                  width: `${Math.round(shareRatio * 100)}%`,
                  backgroundColor: isLead ? theme.colors.accent : theme.colors.foregroundMuted,
                },
              ]}
            />
          </View>
        </View>

        <Text style={[styles.tdNumber, styles.colTurns, { color: theme.colors.foreground }]}>
          {row.turns}
        </Text>
        <Text
          style={[
            styles.tdNumber,
            styles.colTokens,
            { color: theme.colors.foregroundMuted, fontFamily: mono },
          ]}
        >
          {tokenTriple}
        </Text>
        <Text
          style={[styles.tdNumber, styles.colDuration, { color: theme.colors.foregroundMuted }]}
        >
          {formatDurationMs(row.durationMs)}
        </Text>
        <Text style={[styles.tdNumber, styles.colCommits, { color: theme.colors.foreground }]}>
          {row.commitCount}
        </Text>
        <Text
          style={[
            styles.tdNumber,
            styles.colCost,
            {
              color: isLead ? theme.colors.accent : theme.colors.foreground,
              fontWeight: isLead ? "500" : "400",
            },
          ]}
        >
          {formatUsd(row.totalCostUsd)}
        </Text>
      </View>

      {topModels.length > 0 ? (
        <View style={styles.modelTagRow}>
          {topModels.map((m) => {
            const modelId = m.model ? `${m.provider}/${m.model}` : m.provider;
            return (
              <StatusTag
                key={`${m.provider}-${m.model}`}
                label={`${modelId} · ${m.turns}`}
                mono
                platform={platform}
                theme={theme}
              />
            );
          })}
        </View>
      ) : null}
    </View>
  );
});

type StopTagKey =
  | "triage.stageQuota"
  | "triage.stageError"
  | "triage.stageQuestion"
  | "triage.stageUnfinished"
  | "triage.stageSilent"
  | "usage.stopCanceled";

function resolveStopDisplay(
  stopKind: TurnStopKind | undefined,
  outcome: string,
  theme: PluginScreenProps["theme"],
): { dotColor: string; tone: StatusTone; tagKey: StopTagKey | null } {
  const effectiveStop = stopKind ?? outcome.toLowerCase();
  if (effectiveStop === "completed") {
    return { dotColor: theme.colors.statusSuccess, tone: "success", tagKey: null };
  }
  if (effectiveStop === "quota") {
    return { dotColor: theme.colors.statusDanger, tone: "danger", tagKey: "triage.stageQuota" };
  }
  if (effectiveStop === "failed" || effectiveStop === "error") {
    return { dotColor: theme.colors.statusDanger, tone: "danger", tagKey: "triage.stageError" };
  }
  if (effectiveStop === "asks_user") {
    return {
      dotColor: theme.colors.statusWarning,
      tone: "warning",
      tagKey: "triage.stageQuestion",
    };
  }
  if (effectiveStop === "unfinished") {
    return {
      dotColor: theme.colors.statusWarning,
      tone: "warning",
      tagKey: "triage.stageUnfinished",
    };
  }
  if (effectiveStop === "silent") {
    return {
      dotColor: theme.colors.statusWarning,
      tone: "warning",
      tagKey: "triage.stageSilent",
    };
  }
  if (effectiveStop === "canceled") {
    return {
      dotColor: theme.colors.foregroundMuted,
      tone: "neutral",
      tagKey: "usage.stopCanceled",
    };
  }
  return { dotColor: theme.colors.statusWarning, tone: "warning", tagKey: null };
}

const RecentTurnRow = memo(function RecentTurnRow({
  turn,
  index,
  showHostBadge,
  compact,
  platform,
  mono,
  theme,
  openWorkspaceLabel,
  noPromptLabel,
  onOpenWorkspace,
}: {
  turn: FederatedRecentTurnRecord;
  index: number;
  showHostBadge: boolean;
  compact: boolean;
  platform: PluginScreenProps["layout"]["platform"];
  mono: string;
  theme: PluginScreenProps["theme"];
  openWorkspaceLabel: string;
  noPromptLabel: string;
  onOpenWorkspace?: () => void;
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();

  const stopDisplay = resolveStopDisplay(turn.stopKind, turn.outcome, theme);
  const modelText = turn.model ? `${turn.provider}/${turn.model}` : turn.provider;
  const totalTurnTokens = turn.inputTokens + turn.outputTokens;
  const preview = turn.promptPreview?.trim().slice(0, 100) || null;
  const resultSummary = turn.resultSummary?.trim() || null;
  const changedFiles = turn.changedFiles?.files ?? [];
  const totalChanged = turn.changedFiles
    ? Math.max(turn.changedFiles.totalFiles, changedFiles.length)
    : 0;
  const visibleChangedFiles = changedFiles.slice(0, 4);
  const extraChangedCount = Math.max(0, totalChanged - visibleChangedFiles.length);

  const handleOpenPr = useCallback(() => {
    if (!turn.prUrl) return;
    void openExternalUrl(turn.prUrl).catch(() => {
      toast.error(t("handoff.toastOpenLinkFailed"));
    });
  }, [t, toast, turn.prUrl]);

  return (
    <View
      style={[
        styles.turnRow,
        {
          borderTopWidth: index > 0 ? StyleSheet.hairlineWidth : 0,
          borderTopColor: theme.colors.border,
        },
      ]}
    >
      <View style={styles.turnMetaRow}>
        <View style={styles.turnMetaLeft}>
          <View style={[styles.statusDot, { backgroundColor: stopDisplay.dotColor }]} />
          <Text
            style={[
              styles.turnTimestamp,
              { color: theme.colors.foregroundMuted, fontFamily: mono },
            ]}
          >
            {formatShortTimestamp(turn.timestamp)}
          </Text>
          {showHostBadge ? (
            <StatusTag
              icon="Server"
              label={turn.hostLabel}
              tone="neutral"
              platform={platform}
              theme={theme}
            />
          ) : null}
          <StatusTag
            icon={turn.ownerId === SYSTEM_BOT_MEMBER_ID ? "Bot" : undefined}
            label={`@${turn.ownerId}`}
            mono
            platform={platform}
            theme={theme}
          />
          {stopDisplay.tagKey ? (
            <StatusTag
              label={t(stopDisplay.tagKey)}
              tone={stopDisplay.tone}
              platform={platform}
              theme={theme}
            />
          ) : null}
          <Text
            numberOfLines={1}
            style={[
              styles.turnModelText,
              { color: theme.colors.foregroundMuted, fontFamily: mono },
            ]}
          >
            {modelText}
          </Text>
          {turn.branch ? (
            <StatusTag
              icon="GitBranch"
              label={turn.branch}
              mono
              platform={platform}
              theme={theme}
            />
          ) : null}
        </View>

        <View style={styles.turnMetaRight}>
          <Text
            style={[
              styles.turnMetricsText,
              { color: theme.colors.foregroundMuted, fontFamily: mono },
            ]}
          >
            {t("usage.turnMetricsSummary", {
              tokens: formatCompactNumber(totalTurnTokens),
              duration: formatDurationMs(turn.durationMs),
              cost: formatUsd(turn.costUsd),
            })}
          </Text>
          {turn.prUrl ? (
            <ActionButton
              accessibilityLabel={t("handoff.openPrAction")}
              label={compact ? undefined : t("handoff.openPrAction")}
              icon="ExternalLink"
              variant="ghost"
              compactSize
              theme={theme}
              compactLayout={compact}
              onPress={handleOpenPr}
            />
          ) : null}
          {onOpenWorkspace ? (
            <ActionButton
              accessibilityLabel={openWorkspaceLabel}
              label={compact ? undefined : openWorkspaceLabel}
              icon="GitBranch"
              variant="ghost"
              compactSize
              theme={theme}
              compactLayout={compact}
              onPress={onOpenWorkspace}
            />
          ) : null}
        </View>
      </View>

      <Text
        numberOfLines={2}
        style={[
          styles.turnPromptText,
          {
            color: preview ? theme.colors.foreground : theme.colors.foregroundMuted,
          },
        ]}
      >
        {preview ?? noPromptLabel}
      </Text>

      {resultSummary ? (
        <Text
          numberOfLines={3}
          style={[styles.turnResultText, { color: theme.colors.foregroundMuted }]}
        >
          {resultSummary}
        </Text>
      ) : null}

      {visibleChangedFiles.length > 0 || (turn.toolCallCount ?? 0) > 0 ? (
        <View style={styles.modelTagRow}>
          {visibleChangedFiles.map((file) => (
            <StatusTag
              key={file}
              label={file}
              mono
              tone="neutral"
              platform={platform}
              theme={theme}
            />
          ))}
          {extraChangedCount > 0 ? (
            <StatusTag
              label={t("handoff.moreFilesBadge", { count: extraChangedCount })}
              mono
              tone="neutral"
              platform={platform}
              theme={theme}
            />
          ) : null}
          {(turn.toolCallCount ?? 0) > 0 ? (
            <StatusTag
              label={t("usage.toolCallsTag", { count: turn.toolCallCount ?? 0 })}
              mono
              tone="neutral"
              platform={platform}
              theme={theme}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  scrollRoot: {
    flex: 1,
  },
  scrollContent: {
    alignItems: "center",
  },
  pageColumn: {
    width: "100%",
    maxWidth: 1120,
    gap: 20,
  },
  pageColumnWide: {
    maxWidth: 1600,
  },
  identityCard: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 16,
    gap: 12,
  },
  identityHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 12,
  },
  controlSectionBlock: {
    gap: 8,
  },
  controlMetaLabel: {
    fontSize: 12,
    fontWeight: "500",
  },
  identityTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  chipWrapRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    borderRadius: 999,
    borderWidth: 1,
  },
  chipLabel: {
    fontSize: 12,
  },
  toolbarBlock: {
    gap: 12,
  },
  toolbarTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 12,
  },
  exportRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  noticeCard: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
  },
  noticeText: {
    fontSize: 13,
    lineHeight: 18,
  },
  kpiCompactStack: {
    gap: 12,
  },
  kpiRow: {
    flexDirection: "row",
    gap: 12,
  },
  kpiCard: {
    flex: 1,
    minWidth: 0,
    borderRadius: 12,
    borderWidth: 1,
    padding: 16,
    gap: 8,
  },
  kpiLabel: {
    fontSize: 12,
    fontWeight: "500",
  },
  kpiFigure: {
    fontSize: 24,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  kpiSubtext: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  sectionBlock: {
    gap: 12,
  },
  sectionHeading: {
    fontSize: 14,
    fontWeight: "500",
  },
  tableCard: {
    borderRadius: 12,
    borderWidth: 1,
    overflow: "hidden",
  },
  emptyBlock: {
    padding: 24,
    alignItems: "center",
    justifyContent: "center",
  },
  emptyText: {
    fontSize: 13,
  },
  tableHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 12,
  },
  thText: {
    fontSize: 12,
    fontWeight: "500",
  },
  colMember: {
    flex: 2,
    minWidth: 0,
  },
  colTurns: {
    width: 68,
    textAlign: "right",
  },
  colTokens: {
    width: 176,
    textAlign: "right",
  },
  colDuration: {
    width: 88,
    textAlign: "right",
  },
  colCommits: {
    width: 72,
    textAlign: "right",
  },
  colCost: {
    width: 92,
    textAlign: "right",
  },
  desktopMemberBlock: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 8,
  },
  tableDataRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  desktopMemberCell: {
    gap: 6,
  },
  memberTitleGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minWidth: 0,
    flexShrink: 1,
  },
  memberName: {
    fontSize: 14,
    fontWeight: "400",
    flexShrink: 1,
  },
  memberHandle: {
    fontSize: 12,
  },
  tdNumber: {
    fontSize: 13,
    fontVariant: ["tabular-nums"],
  },
  shareTrack: {
    height: 4,
    borderRadius: 2,
    overflow: "hidden",
    width: "100%",
  },
  shareFill: {
    height: 4,
    borderRadius: 2,
  },
  modelTagRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  compactMemberCard: {
    padding: 16,
    gap: 8,
  },
  compactMemberHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  costFigure: {
    fontSize: 14,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
  },
  compactMetricsLine: {
    flexDirection: "row",
    alignItems: "center",
  },
  compactMetricText: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  turnRow: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 8,
  },
  turnMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  turnMetaLeft: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    flexShrink: 1,
  },
  turnMetaRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  turnTimestamp: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  turnModelText: {
    fontSize: 12,
    maxWidth: 240,
  },
  turnMetricsText: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  turnPromptText: {
    fontSize: 13,
    lineHeight: 20,
  },
  turnResultText: {
    fontSize: 12,
    lineHeight: 18,
  },
});
