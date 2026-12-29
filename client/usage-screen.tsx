import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  ScrollView as RNScrollView,
  StyleSheet,
  Text,
  View,
  type NativeSyntheticEvent,
  type TextInputKeyPressEventData,
} from "react-native";
import {
  openExternalUrl,
  useHosts,
  useRpc,
  type PluginScreenProps,
  type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import {
  copyText,
  Icon,
  Modal,
  ScrollView,
  SidebarRow,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  SYSTEM_BOT_DEFAULT_NAME,
  SYSTEM_BOT_MEMBER_ID,
  teamCollabModelPricingLookupRpc,
  teamCollabModelPricingRefreshRpc,
  teamCollabRosterStatusRpc,
  teamCollabTriageSnapshotRpc,
  teamCollabUsageBackfillCostRpc,
  teamCollabUsageExportRpc,
  teamCollabUsageQueryRpc,
  type BudgetStatusEntry,
  type DailyUsagePoint,
  type HourlyUsagePoint,
  type MemberUsageSummary,
  type ModelPriceEntry,
  type ModelUsageDetail,
  type RosterMemberStatus,
  type TeamCollabModelPricingLookupOutput,
  type TeamCollabTriageSnapshotOutput,
  type TeamMemberProfile,
  type TurnStopKind,
  type UsageExportFormat,
  type UsageExportScope,
} from "../shared/contracts.js";
import { resolveMemberTeams } from "../shared/sidebar-model.js";
import { withColorAlpha } from "./appearance.js";
import { AuditView } from "./audit-view.js";
import {
  exportFederatedUsageLedger,
  fetchFederatedTriageSnapshot,
  fetchFederatedUsageLedger,
  type FederatedHostStatus,
  type FederatedRecentTurnRecord,
  type FederatedTriageResult,
  type FederatedUsageResult,
  type FederatedWorkspaceUsageDetail,
} from "./federated-observability.js";
import { FlowBoardView } from "./flow-board-view.js";
import {
  openHostBotGraph,
  openHostHandoffPanel,
  openScreenWithHistory,
  openWorkspaceWithHistory,
  refreshHostSnapshot,
  useTeamCollabHosts,
} from "./host-registry.js";
import { TEAM_USAGE_SCREEN_ID, useTeamCollabTranslation } from "./messages.js";
import { TriageView } from "./triage-view.js";
import {
  ActionButton,
  CompactDropdownTrigger,
  formatCompactNumber,
  formatDurationMs,
  formatShortTimestamp,
  formatUsd,
  monoFontFamily,
  resolveDateRangeFromPreset,
  resolveDayTimestampWindow,
  resolveHourTimestampWindow,
  SegmentedTabs,
  StatusSpinner,
  StatusTag,
  type DateRangePreset,
  type SegmentedOption,
  type StatusTone,
} from "./ui-primitives.js";
import {
  getDeviceReaderId,
  isWebDocumentHidden,
  subscribeWebVisibilityChange,
  useDefaultMemberId,
} from "./web.js";
import { useRosterRefreshVersion } from "./workspace-store.js";

const ALL_MEMBERS_FILTER: string = "__all__";
const ALL_HOSTS_FILTER: string = "__all__";
const ALL_STOPS_FILTER: string = "__all__";
const TRIAGE_POLL_INTERVAL_MS = 15_000;
const LEDGER_PAGE_SIZE = 60;
const MAX_LEDGER_QUERY_LIMIT = 500;

type HubTabId = "triage" | "board" | "ledger" | "audit";
type UsageMetricKind = "cost" | "tokens" | "turns";

function formatRankPrimaryFigure(
  metricKind: UsageMetricKind,
  row: { totalCostUsd: number; inputTokens: number; outputTokens: number; turns: number },
): string {
  if (metricKind === "tokens") {
    return formatCompactNumber(row.inputTokens + row.outputTokens);
  }
  if (metricKind === "turns") {
    return String(row.turns);
  }
  return formatUsd(row.totalCostUsd);
}
type RankDimension = "member" | "workspace" | "model";
type DrillBucket = { kind: "day"; date: string } | { kind: "hour"; hour: number };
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
  if (rawTab === "audit") {
    return "audit";
  }
  if (rawTab === "triage") {
    return "triage";
  }
  if (params?.memberId?.trim()) {
    return "ledger";
  }
  return "triage";
}

function resolveInitialRangePreset(params?: Record<string, string>): DateRangePreset {
  const raw = params?.range?.trim().toLowerCase();
  if (raw === "today" || raw === "7d" || raw === "30d" || raw === "90d" || raw === "all") {
    return raw;
  }
  return "today";
}

export const TeamSidebarFooterItem = memo(function TeamSidebarFooterItem({
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  const { t } = useTeamCollabTranslation();
  const [defaultMemberId] = useDefaultMemberId();

  const label = defaultMemberId
    ? t("sidebar.teamWithIdentity", { id: defaultMemberId })
    : t("sidebar.teamUsage");

  return (
    <SidebarRow
      icon="Users"
      label={label}
      active={currentScreen?.screenId === TEAM_USAGE_SCREEN_ID}
      onPress={() => openScreenWithHistory(openScreen, { screenId: TEAM_USAGE_SCREEN_ID })}
    />
  );
});

function formatUnitRateUsd(rate: number): string {
  if (rate > 0 && rate < 0.1) {
    return `$${rate.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}`;
  }
  return `$${rate.toFixed(2)}`;
}

export function formatTrendMetricValue(metricKind: UsageMetricKind, value: number): string {
  if (metricKind === "tokens") {
    return formatCompactNumber(value);
  }
  if (metricKind === "turns") {
    return String(Math.round(Math.max(0, value)));
  }
  if (!Number.isFinite(value) || value <= 0) {
    return "$0";
  }
  if (value >= 100) {
    return `$${Math.round(value)}`;
  }
  if (value >= 10) {
    return `$${value.toFixed(1)}`;
  }
  return formatUsd(value);
}

export function computeVisibleTrendValueIndices(
  bars: ReadonlyArray<{ turns: number; value: number; selected: boolean }>,
  maxValue: number,
): ReadonlySet<number> {
  const visible = new Set<number>();
  if (bars.length <= 14) {
    bars.forEach((bar, idx) => {
      if (bar.turns > 0) {
        visible.add(idx);
      }
    });
    return visible;
  }

  let peakIdx = -1;
  let peakVal = -1;
  bars.forEach((bar, idx) => {
    const raw = bar.value > 0 ? bar.value : bar.turns;
    if (bar.selected) {
      visible.add(idx);
    }
    if (bar.turns > 0 && raw > peakVal && raw <= maxValue) {
      peakVal = raw;
      peakIdx = idx;
    }
  });
  if (peakIdx >= 0) {
    visible.add(peakIdx);
  }

  let lastShown = -10;
  bars.forEach((bar, idx) => {
    if (bar.turns <= 0 || visible.has(idx)) {
      if (visible.has(idx)) {
        lastShown = idx;
      }
      return;
    }
    const tooCloseToExisting = Array.from(visible).some((shownIdx) => Math.abs(shownIdx - idx) < 2);
    if (!tooCloseToExisting && idx - lastShown >= 2) {
      visible.add(idx);
      lastShown = idx;
    }
  });
  return visible;
}

export function mergeDegradedHosts(
  ...lists: ReadonlyArray<readonly FederatedHostStatus[] | undefined>
): FederatedHostStatus[] {
  const byHostId = new Map<string, FederatedHostStatus>();
  lists.forEach((list) => {
    if (!list) return;
    list.forEach((entry) => {
      if (!entry.hostId) return;
      const existing = byHostId.get(entry.hostId);
      if (!existing) {
        byHostId.set(entry.hostId, entry);
        return;
      }
      const nextMode =
        existing.mode === "offline" || entry.mode === "offline" ? "offline" : entry.mode;
      const nextError = entry.error?.trim() ? entry.error : existing.error;
      byHostId.set(entry.hostId, {
        ...existing,
        ...entry,
        hostLabel: existing.hostLabel || entry.hostLabel,
        mode: nextMode,
        error: nextError ?? null,
      });
    });
  });
  return Array.from(byHostId.values());
}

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
  const { t } = useTeamCollabTranslation();
  const toast = useToast();

  const allHosts = useHosts();
  const teamHosts = useTeamCollabHosts();
  const queryRoster = useRpc(teamCollabRosterStatusRpc);
  const queryUsageDirect = useRpc(teamCollabUsageQueryRpc);
  const queryTriageDirect = useRpc(teamCollabTriageSnapshotRpc);
  const exportUsageDirect = useRpc(teamCollabUsageExportRpc);
  const lookupModelPricingDirect = useRpc(teamCollabModelPricingLookupRpc);
  const refreshModelPricingDirect = useRpc(teamCollabModelPricingRefreshRpc);
  const backfillUsageCostDirect = useRpc(teamCollabUsageBackfillCostRpc);

  const [defaultMemberId, setDefaultMemberId] = useDefaultMemberId();
  const rosterRefreshVersion = useRosterRefreshVersion();

  const [activeTab, setActiveTab] = useState<HubTabId>(() => resolveInitialTab(params));
  const [selectedHostId, setSelectedHostId] = useState<string>(ALL_HOSTS_FILTER);
  const [rangePreset, setRangePreset] = useState<DateRangePreset>(() =>
    resolveInitialRangePreset(params),
  );
  const [memberFilter, setMemberFilter] = useState<MemberFilterValue>(() => {
    const incoming = params?.memberId?.trim();
    return incoming || ALL_MEMBERS_FILTER;
  });
  const [metricKind, setMetricKind] = useState<UsageMetricKind>("cost");
  const [rankDimension, setRankDimension] = useState<RankDimension>("member");
  const [workspaceFilter, setWorkspaceFilter] = useState<string | null>(null);
  const [modelFilter, setModelFilter] = useState<{ provider: string; model: string } | null>(null);
  const [stopKindFilter, setStopKindFilter] = useState<string>(ALL_STOPS_FILTER);
  const [searchDraft, setSearchDraft] = useState<string>("");
  const [appliedSearch, setAppliedSearch] = useState<string>("");
  const [drillBucket, setDrillBucket] = useState<DrillBucket | null>(null);
  const [visibleTurnLimit, setVisibleTurnLimit] = useState<number>(LEDGER_PAGE_SIZE);
  const searchImeComposingRef = useRef(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [pricingPanelOpen, setPricingPanelOpen] = useState(false);
  const [pricingQuery, setPricingQuery] = useState("");
  const [pricingResult, setPricingResult] = useState<TeamCollabModelPricingLookupOutput | null>(
    null,
  );
  const [pricingLoading, setPricingLoading] = useState(false);
  const [pricingError, setPricingError] = useState<string | null>(null);
  const [pricingRefreshing, setPricingRefreshing] = useState(false);
  const [backfillingCost, setBackfillingCost] = useState(false);
  const [identityModalOpen, setIdentityModalOpen] = useState(false);
  const [hostModalOpen, setHostModalOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [auditDegradedHosts, setAuditDegradedHosts] = useState<readonly FederatedHostStatus[]>([]);
  const pricingLookupSeqRef = useRef(0);

  useEffect(() => {
    const rawTab = params?.tab?.trim().toLowerCase();
    if (rawTab === "ledger" || rawTab === "triage" || rawTab === "board" || rawTab === "audit") {
      setActiveTab(rawTab);
    }
  }, [params?.tab]);

  useEffect(() => {
    const rawRange = params?.range?.trim().toLowerCase();
    if (
      rawRange === "today" ||
      rawRange === "7d" ||
      rawRange === "30d" ||
      rawRange === "90d" ||
      rawRange === "all"
    ) {
      setRangePreset(rawRange);
      setDrillBucket(null);
    }
  }, [params?.range]);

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
  const [trendSeries, setTrendSeries] = useState<{
    key: string;
    dailySeries: DailyUsagePoint[];
    hourlySeries?: HourlyUsagePoint[];
  } | null>(null);
  const [usageLoading, setUsageLoading] = useState(true);
  const [usageError, setUsageError] = useState<OptionalErrorText>(null);
  const [exportingKey, setExportingKey] = useState<string | null>(null);

  const [triageData, setTriageData] = useState<FederatedTriageResult | null>(null);
  const [triageLoading, setTriageLoading] = useState(true);
  const [triageError, setTriageError] = useState<OptionalErrorText>(null);
  const [boardRefreshing, setBoardRefreshing] = useState(false);
  const triageSnapshotsRef = useRef<Map<string, TeamCollabTriageSnapshotOutput>>(new Map());
  const triageReqSeqRef = useRef(0);
  const usageReqSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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
    setAuditDegradedHosts([]);
  }, [defaultMemberId, refreshTick, selectedHostId]);

  // Federated Triage polling & refresh with monotonic stale-response guard
  useEffect(() => {
    const loadTriage = async (useRevisions: boolean) => {
      const seq = ++triageReqSeqRef.current;
      if (!useRevisions) {
        setTriageLoading(true);
        setTriageError(null);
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
          if (!mountedRef.current || seq !== triageReqSeqRef.current) return;
          triageSnapshotsRef.current = result.snapshotsByHost;
          setTriageData(result);
          const allOffline =
            result.hostStatuses.length > 0 &&
            result.hostStatuses.every((s) => s.mode === "offline");
          if (allOffline) {
            setTriageError(
              result.hostStatuses.find((s) => Boolean(s.error))?.error ??
                t("usage.hostDegradedOfflineReason"),
            );
          } else {
            setTriageError(null);
          }
          return;
        }

        // Single-host direct RPC fallback if host registry hasn't settled yet
        const snap = await queryTriageDirect({
          memberId: defaultMemberId,
          deviceReaderId: getDeviceReaderId(),
          includeIdle: false,
        });
        if (!mountedRef.current || seq !== triageReqSeqRef.current) return;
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
        setTriageError(null);
      } catch (error) {
        if (!mountedRef.current || seq !== triageReqSeqRef.current) return;
        setTriageError(error instanceof Error ? error.message : String(error));
      } finally {
        if (mountedRef.current && seq === triageReqSeqRef.current) {
          setTriageLoading(false);
        }
      }
    };

    void loadTriage(false);

    if (activeTab !== "triage" && activeTab !== "board") {
      return () => {
        triageReqSeqRef.current += 1;
      };
    }

    const pollIfVisible = () => {
      if (isWebDocumentHidden()) return;
      void loadTriage(true);
    };
    const timer = setInterval(pollIfVisible, TRIAGE_POLL_INTERVAL_MS);
    const unsubscribeVisibility = subscribeWebVisibilityChange(pollIfVisible);

    return () => {
      triageReqSeqRef.current += 1;
      clearInterval(timer);
      unsubscribeVisibility();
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

  const dateRange = useMemo(() => {
    void refreshTick;
    return resolveDateRangeFromPreset(rangePreset);
  }, [rangePreset, refreshTick]);

  const outerTrendKey = useMemo(
    () =>
      JSON.stringify([
        dateRange.fromDate ?? "",
        dateRange.toDate ?? "",
        dateRange.fromTimestamp ?? "",
        dateRange.toTimestamp ?? "",
        memberFilter,
        workspaceFilter ?? "",
        modelFilter?.provider ?? "",
        modelFilter?.model ?? "",
        stopKindFilter,
        appliedSearch,
        selectedHostId,
        refreshTick,
        rosterRefreshVersion,
      ]),
    [
      appliedSearch,
      dateRange.fromDate,
      dateRange.fromTimestamp,
      dateRange.toDate,
      dateRange.toTimestamp,
      memberFilter,
      modelFilter?.model,
      modelFilter?.provider,
      refreshTick,
      rosterRefreshVersion,
      selectedHostId,
      stopKindFilter,
      workspaceFilter,
    ],
  );

  useEffect(() => {
    setDrillBucket(null);
  }, [rangePreset]);

  useEffect(() => {
    setVisibleTurnLimit(LEDGER_PAGE_SIZE);
  }, [
    rangePreset,
    memberFilter,
    workspaceFilter,
    modelFilter,
    stopKindFilter,
    appliedSearch,
    drillBucket,
    selectedHostId,
  ]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setAppliedSearch(searchDraft.trim());
    }, 250);
    return () => clearTimeout(timer);
  }, [searchDraft]);

  const effectiveQueryRange = useMemo(() => {
    if (drillBucket?.kind === "day") {
      return resolveDayTimestampWindow(drillBucket.date);
    }
    if (drillBucket?.kind === "hour") {
      return resolveHourTimestampWindow(drillBucket.hour);
    }
    return dateRange;
  }, [dateRange, drillBucket]);

  const trendSeriesKeyRef = useRef<string | null>(null);

  // Federated Usage Ledger query with monotonic stale-response guard
  useEffect(() => {
    const seq = ++usageReqSeqRef.current;
    setUsageLoading(true);
    setUsageError(null);

    const commonFilters = {
      memberId: memberFilter === ALL_MEMBERS_FILTER ? undefined : memberFilter,
      workspaceId: workspaceFilter ?? undefined,
      provider: modelFilter?.provider,
      model: modelFilter?.model,
      stopKind: stopKindFilter === ALL_STOPS_FILTER ? undefined : (stopKindFilter as TurnStopKind),
      searchQuery: appliedSearch || undefined,
    };

    const queryInput = {
      ...effectiveQueryRange,
      ...commonFilters,
      limitTurns: visibleTurnLimit,
    };

    const run = async () => {
      try {
        const hasFederatedLedgerHosts = teamHosts.some((h) => Boolean(h.fetchUsageLedger));
        const shouldRefreshOuterSeries =
          drillBucket === null || trendSeriesKeyRef.current !== outerTrendKey;

        if (hasFederatedLedgerHosts) {
          const result = await fetchFederatedUsageLedger({
            hosts: teamHosts,
            hostLabels: hostLabelMap,
            selectedHostId: selectedHostId === ALL_HOSTS_FILTER ? null : selectedHostId,
            query: queryInput,
          });
          if (!mountedRef.current || seq !== usageReqSeqRef.current) return;
          if (drillBucket === null) {
            trendSeriesKeyRef.current = outerTrendKey;
            setTrendSeries({
              key: outerTrendKey,
              dailySeries: result.dailySeries,
              hourlySeries: result.hourlySeries,
            });
          } else if (shouldRefreshOuterSeries) {
            const outerResult = await fetchFederatedUsageLedger({
              hosts: teamHosts,
              hostLabels: hostLabelMap,
              selectedHostId: selectedHostId === ALL_HOSTS_FILTER ? null : selectedHostId,
              query: { ...dateRange, ...commonFilters, limitTurns: 1 },
            });
            if (!mountedRef.current || seq !== usageReqSeqRef.current) return;
            trendSeriesKeyRef.current = outerTrendKey;
            setTrendSeries({
              key: outerTrendKey,
              dailySeries: outerResult.dailySeries,
              hourlySeries: outerResult.hourlySeries,
            });
          }
          setUsage(result);
          const allOffline =
            result.hostStatuses.length > 0 &&
            result.hostStatuses.every((s) => s.mode === "offline");
          if (allOffline) {
            setUsageError(
              result.hostStatuses.find((s) => Boolean(s.error))?.error ??
                t("usage.hostDegradedOfflineReason"),
            );
          }
          return;
        }

        const direct = await queryUsageDirect(queryInput);
        if (!mountedRef.current || seq !== usageReqSeqRef.current) return;
        const resolvedId = host?.id ?? "local";
        const resolvedLabel = hostLabelMap.get(resolvedId) ?? resolvedId;
        if (drillBucket === null) {
          trendSeriesKeyRef.current = outerTrendKey;
          setTrendSeries({
            key: outerTrendKey,
            dailySeries: direct.dailySeries,
            hourlySeries: direct.hourlySeries,
          });
        } else if (shouldRefreshOuterSeries) {
          const outerDirect = await queryUsageDirect({
            ...dateRange,
            ...commonFilters,
            limitTurns: 1,
          });
          if (!mountedRef.current || seq !== usageReqSeqRef.current) return;
          trendSeriesKeyRef.current = outerTrendKey;
          setTrendSeries({
            key: outerTrendKey,
            dailySeries: outerDirect.dailySeries,
            hourlySeries: outerDirect.hourlySeries,
          });
        }
        setUsage({
          totals: direct.totals,
          byMember: direct.byMember,
          dailySeries: direct.dailySeries,
          recentTurns: direct.recentTurns.map((turn) => ({
            ...turn,
            hostId: resolvedId,
            hostLabel: resolvedLabel,
          })),
          byWorkspace: (direct.byWorkspace ?? []).map((ws) => ({
            ...ws,
            hostId: resolvedId,
            hostLabel: resolvedLabel,
          })),
          byModel: direct.byModel ?? [],
          ...(direct.hourlySeries ? { hourlySeries: direct.hourlySeries } : {}),
          efficiency: direct.efficiency ?? {
            failedCostUsd: 0,
            failedTurns: direct.totals.failedTurns,
            canceledTurns: 0,
            zeroChangeHighCostTurns: 0,
            zeroChangeCostUsd: 0,
            cacheEligibleInputTokens: direct.totals.inputTokens + direct.totals.cachedInputTokens,
            cachedInputTokens: direct.totals.cachedInputTokens,
            cacheHitRatePct:
              direct.totals.inputTokens + direct.totals.cachedInputTokens > 0
                ? Math.round(
                    (direct.totals.cachedInputTokens /
                      (direct.totals.inputTokens + direct.totals.cachedInputTokens)) *
                      1000,
                  ) / 10
                : 0,
          },
          totalMatchingTurns: direct.totalMatchingTurns ?? direct.recentTurns.length,
          hasMoreTurns: Boolean(direct.hasMoreTurns),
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
      } catch (error) {
        if (!mountedRef.current || seq !== usageReqSeqRef.current) return;
        const msg = error instanceof Error ? error.message : String(error);
        setUsageError(msg);
      } finally {
        if (mountedRef.current && seq === usageReqSeqRef.current) {
          setUsageLoading(false);
        }
      }
    };

    void run();
    return () => {
      usageReqSeqRef.current += 1;
    };
  }, [
    appliedSearch,
    dateRange,
    drillBucket,
    effectiveQueryRange,
    host?.id,
    hostLabelMap,
    memberFilter,
    modelFilter,
    outerTrendKey,
    queryUsageDirect,
    refreshTick,
    rosterRefreshVersion,
    selectedHostId,
    stopKindFilter,
    teamHosts,
    visibleTurnLimit,
    workspaceFilter,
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
      { value: "today", label: t("usage.rangeToday") },
      { value: "7d", label: t("usage.range7d") },
      { value: "30d", label: t("usage.range30d") },
      { value: "90d", label: t("usage.range90d") },
      { value: "all", label: t("usage.rangeAll") },
    ],
    [t],
  );

  const metricOptions: readonly SegmentedOption<UsageMetricKind>[] = useMemo(
    () => [
      { value: "cost", label: t("usage.metricCost") },
      { value: "tokens", label: t("usage.metricTokens") },
      { value: "turns", label: t("usage.metricTurns") },
    ],
    [t],
  );

  const rankDimensionOptions: readonly SegmentedOption<RankDimension>[] = useMemo(
    () => [
      { value: "member", label: t("usage.rankByMember") },
      { value: "workspace", label: t("usage.rankByWorkspace") },
      { value: "model", label: t("usage.rankByModel") },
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
      {
        value: "audit",
        label: t("usage.tabAudit"),
      },
    ],
    [actionableCount, handoffCount, t],
  );

  const mobileHubTabOptions: readonly SegmentedOption<HubTabId>[] = useMemo(
    () => [
      {
        value: "triage",
        label:
          actionableCount > 0
            ? t("usage.tabTriageShortWithCount", { count: actionableCount })
            : t("usage.tabTriageShort"),
      },
      {
        value: "board",
        label:
          handoffCount > 0
            ? t("usage.tabBoardShortWithCount", { count: handoffCount })
            : t("usage.tabBoardShort"),
      },
      {
        value: "ledger",
        label: t("usage.tabLedgerShort"),
      },
      {
        value: "audit",
        label: t("usage.tabAuditShort"),
      },
    ],
    [actionableCount, handoffCount, t],
  );

  const aggregatedDegradedHosts = useMemo(
    () => mergeDegradedHosts(triageData?.degradedHosts, usage?.degradedHosts, auditDegradedHosts),
    [auditDegradedHosts, triageData?.degradedHosts, usage?.degradedHosts],
  );

  const allKnownHosts = useMemo(() => {
    const byId = new Map<string, { id: string; label: string }>();
    selectableHosts.forEach((h) => {
      byId.set(h.id, h);
    });
    aggregatedDegradedHosts.forEach((h) => {
      if (!byId.has(h.hostId)) {
        byId.set(h.hostId, {
          id: h.hostId,
          label: hostLabelMap.get(h.hostId) ?? h.hostLabel,
        });
      }
    });
    return Array.from(byId.values());
  }, [aggregatedDegradedHosts, hostLabelMap, selectableHosts]);

  const degradedByHostId = useMemo(() => {
    const map = new Map<string, FederatedHostStatus>();
    aggregatedDegradedHosts.forEach((h) => {
      map.set(h.hostId, h);
    });
    return map;
  }, [aggregatedDegradedHosts]);

  const totalHostsCount = allKnownHosts.length;
  const degradedCount = aggregatedDegradedHosts.length;
  const healthyHostsCount = Math.max(0, totalHostsCount - degradedCount);

  let hostTriggerLabel = "";
  if (selectedHostId === ALL_HOSTS_FILTER) {
    hostTriggerLabel =
      degradedCount > 0
        ? t("usage.hostScopeAllDegraded", { healthy: healthyHostsCount, total: totalHostsCount })
        : t("usage.hostScopeAllShort", { count: totalHostsCount });
  } else {
    const selectedLabel =
      allKnownHosts.find((h) => h.id === selectedHostId)?.label ?? selectedHostId;
    hostTriggerLabel = degradedByHostId.has(selectedHostId)
      ? t("usage.hostScopeSingleDegraded", { label: selectedLabel })
      : selectedLabel;
  }

  const hostTriggerIsDegraded =
    selectedHostId === ALL_HOSTS_FILTER ? degradedCount > 0 : degradedByHostId.has(selectedHostId);

  const identityTriggerLabel = defaultMemberId
    ? `@${defaultMemberId}`
    : t("usage.identityUnselected");

  const handleExport = useCallback(
    async (scope: UsageExportScope, format: UsageExportFormat) => {
      const opKey = `${scope}:${format}`;
      if (exportingKey !== null) return;
      setExportingKey(opKey);
      try {
        const exportPayload = {
          ...effectiveQueryRange,
          memberId: memberFilter === ALL_MEMBERS_FILTER ? undefined : memberFilter,
          workspaceId: workspaceFilter ?? undefined,
          provider: modelFilter?.provider,
          model: modelFilter?.model,
          stopKind:
            stopKindFilter === ALL_STOPS_FILTER ? undefined : (stopKindFilter as TurnStopKind),
          searchQuery: appliedSearch || undefined,
          scope,
          format,
          limitRows: 10_000,
        };
        const hasFederatedExport = teamHosts.some((h) => Boolean(h.exportUsageLedger));
        const res = hasFederatedExport
          ? await exportFederatedUsageLedger({
              hosts: teamHosts,
              hostLabels: hostLabelMap,
              selectedHostId: selectedHostId === ALL_HOSTS_FILTER ? null : selectedHostId,
              query: exportPayload,
              scope,
              format,
            })
          : await exportUsageDirect(exportPayload);

        await copyText(res.content);
        toast.show(
          res.truncated
            ? t("usage.exportTruncatedNotice", { count: res.rowCount })
            : t("usage.toastExportCopied", {
                count: res.rowCount,
                format: format.toUpperCase(),
              }),
          { variant: "success" },
        );
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        toast.error(t("usage.toastExportFailed", { error: msg }));
      } finally {
        setExportingKey(null);
      }
    },
    [
      appliedSearch,
      effectiveQueryRange,
      exportUsageDirect,
      exportingKey,
      hostLabelMap,
      memberFilter,
      modelFilter,
      selectedHostId,
      stopKindFilter,
      t,
      teamHosts,
      toast,
      workspaceFilter,
    ],
  );

  const getMetricValue = useCallback(
    (entry: { totalCostUsd: number; inputTokens: number; outputTokens: number; turns: number }) => {
      if (metricKind === "tokens") return entry.inputTokens + entry.outputTokens;
      if (metricKind === "turns") return entry.turns;
      return entry.totalCostUsd;
    },
    [metricKind],
  );

  const rankedMembers = useMemo(() => {
    if (!usage) return [];
    return [...usage.byMember].sort((a, b) => {
      const diff = getMetricValue(b) - getMetricValue(a);
      if (diff !== 0) return diff;
      if (b.totalCostUsd !== a.totalCostUsd) return b.totalCostUsd - a.totalCostUsd;
      if (b.turns !== a.turns) return b.turns - a.turns;
      return b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens);
    });
  }, [getMetricValue, usage]);

  const rankedWorkspaces = useMemo(() => {
    if (!usage) return [];
    return [...usage.byWorkspace].sort((a, b) => {
      const diff = getMetricValue(b) - getMetricValue(a);
      if (diff !== 0) return diff;
      return b.turns - a.turns || a.workspaceId.localeCompare(b.workspaceId);
    });
  }, [getMetricValue, usage]);

  const rankedModels = useMemo(() => {
    if (!usage) return [];
    return [...usage.byModel].sort((a, b) => {
      const diff = getMetricValue(b) - getMetricValue(a);
      if (diff !== 0) return diff;
      return b.turns - a.turns || a.model.localeCompare(b.model);
    });
  }, [getMetricValue, usage]);

  const maxRankWeight = useMemo(() => {
    let items: Array<{
      totalCostUsd: number;
      inputTokens: number;
      outputTokens: number;
      turns: number;
    }> = rankedMembers;
    if (rankDimension === "workspace") items = rankedWorkspaces;
    else if (rankDimension === "model") items = rankedModels;
    if (items.length === 0) return 1;
    const maxMetric = Math.max(...items.map((item) => getMetricValue(item)));
    if (maxMetric > 0) return maxMetric;
    const maxTurns = Math.max(...items.map((item) => item.turns));
    return maxTurns > 0 ? maxTurns : 1;
  }, [getMetricValue, rankDimension, rankedMembers, rankedModels, rankedWorkspaces]);

  const aggregatedDailyBuckets = useMemo(() => {
    const sourceDaily =
      trendSeries?.key === outerTrendKey ? trendSeries.dailySeries : (usage?.dailySeries ?? []);
    if (sourceDaily.length === 0) return [];
    const byDate = new Map<
      string,
      {
        date: string;
        turns: number;
        completedTurns: number;
        failedTurns: number;
        inputTokens: number;
        cachedInputTokens: number;
        outputTokens: number;
        totalCostUsd: number;
      }
    >();
    for (const pt of sourceDaily) {
      const existing = byDate.get(pt.date);
      if (!existing) {
        byDate.set(pt.date, {
          date: pt.date,
          turns: pt.turns,
          completedTurns: pt.completedTurns,
          failedTurns: pt.failedTurns,
          inputTokens: pt.inputTokens,
          cachedInputTokens: pt.cachedInputTokens,
          outputTokens: pt.outputTokens,
          totalCostUsd: pt.totalCostUsd,
        });
      } else {
        existing.turns += pt.turns;
        existing.completedTurns += pt.completedTurns;
        existing.failedTurns += pt.failedTurns;
        existing.inputTokens += pt.inputTokens;
        existing.cachedInputTokens += pt.cachedInputTokens;
        existing.outputTokens += pt.outputTokens;
        existing.totalCostUsd += pt.totalCostUsd;
      }
    }
    return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
  }, [outerTrendKey, trendSeries, usage]);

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
        openWorkspaceWithHistory(navigation, { workspaceId, serverId: targetHostId });
      }
      openHostHandoffPanel(targetHostId, workspaceId);
    },
    [navigation],
  );

  const pricingTargetHostEntry = useMemo(() => {
    if (selectedHostId !== ALL_HOSTS_FILTER) {
      return teamHosts.find((h) => h.hostId === selectedHostId) ?? null;
    }
    return teamHosts.find((h) => h.hostId === host.id) ?? teamHosts[0] ?? null;
  }, [host.id, selectedHostId, teamHosts]);

  const isExplicitRemoteHost = selectedHostId !== ALL_HOSTS_FILTER && selectedHostId !== host.id;

  const fetchPricingLookup = useCallback(
    async (queryText: string) => {
      const seq = ++pricingLookupSeqRef.current;
      if (isExplicitRemoteHost && !pricingTargetHostEntry?.lookupModelPricing) {
        setPricingLoading(false);
        setPricingResult(null);
        setPricingError(t("usage.hostPricingUnsupported"));
        return;
      }
      setPricingLoading(true);
      setPricingError(null);
      try {
        const res = pricingTargetHostEntry?.lookupModelPricing
          ? await pricingTargetHostEntry.lookupModelPricing({ query: queryText, limit: 20 })
          : await lookupModelPricingDirect({ query: queryText, limit: 20 });
        if (seq === pricingLookupSeqRef.current) {
          setPricingResult(res);
        }
      } catch (err) {
        if (seq === pricingLookupSeqRef.current) {
          const msg = err instanceof Error ? err.message : String(err);
          setPricingError(msg);
          toast.error(msg);
        }
      } finally {
        if (seq === pricingLookupSeqRef.current) {
          setPricingLoading(false);
        }
      }
    },
    [isExplicitRemoteHost, lookupModelPricingDirect, pricingTargetHostEntry, t, toast],
  );

  useEffect(() => {
    if (!pricingPanelOpen) return;
    const timer = setTimeout(() => {
      void fetchPricingLookup(pricingQuery);
    }, 180);
    return () => clearTimeout(timer);
  }, [fetchPricingLookup, pricingPanelOpen, pricingQuery]);

  const handleRefreshModelPricing = useCallback(async () => {
    if (pricingRefreshing) return;
    if (isExplicitRemoteHost && !pricingTargetHostEntry?.refreshModelPricing) {
      toast.error(t("usage.hostPricingUnsupported"));
      return;
    }
    setPricingRefreshing(true);
    try {
      const res = pricingTargetHostEntry?.refreshModelPricing
        ? await pricingTargetHostEntry.refreshModelPricing()
        : await refreshModelPricingDirect({});
      if (res.ok) {
        toast.show(t("settings.modelsDevRefreshSuccess", { count: res.totalModels }), {
          variant: "success",
        });
        await fetchPricingLookup(pricingQuery);
      } else {
        toast.error(
          t("settings.modelsDevRefreshError", {
            error: res.error ?? t("settings.unknownError"),
          }),
        );
      }
    } catch (err) {
      toast.error(
        t("settings.modelsDevRefreshError", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setPricingRefreshing(false);
    }
  }, [
    fetchPricingLookup,
    isExplicitRemoteHost,
    pricingQuery,
    pricingRefreshing,
    pricingTargetHostEntry,
    refreshModelPricingDirect,
    t,
    toast,
  ]);

  const handleBackfillZeroCost = useCallback(async () => {
    if (backfillingCost) return;
    if (isExplicitRemoteHost && !pricingTargetHostEntry?.backfillUsageCost) {
      toast.error(t("usage.hostPricingUnsupported"));
      return;
    }
    setBackfillingCost(true);
    try {
      let targetEntries: typeof teamHosts = [];
      if (selectedHostId === ALL_HOSTS_FILTER) {
        targetEntries = teamHosts.filter((h) => Boolean(h.backfillUsageCost));
      } else if (pricingTargetHostEntry?.backfillUsageCost) {
        targetEntries = [pricingTargetHostEntry];
      }

      let totalUpdated = 0;
      let totalAddedUsd = 0;
      let fulfilledCount = 0;
      const errors: string[] = [];

      if (targetEntries.length > 0) {
        const settled = await Promise.allSettled(
          targetEntries.map((entry) => entry.backfillUsageCost!({ dryRun: false })),
        );
        for (const r of settled) {
          if (r.status === "fulfilled") {
            fulfilledCount += 1;
            totalUpdated += r.value.updatedTurns;
            totalAddedUsd += r.value.totalAddedCostUsd;
          } else {
            errors.push(r.reason instanceof Error ? r.reason.message : String(r.reason));
          }
        }
      } else {
        const res = await backfillUsageCostDirect({ dryRun: false });
        fulfilledCount = 1;
        totalUpdated = res.updatedTurns;
        totalAddedUsd = res.totalAddedCostUsd;
      }

      if (fulfilledCount === 0 && errors.length > 0) {
        toast.error(t("usage.backfillCostError", { error: errors[0] }));
        return;
      }

      if (totalUpdated > 0) {
        toast.show(
          t("usage.backfillCostDone", {
            updated: totalUpdated,
            added: formatUsd(totalAddedUsd),
          }),
          { variant: "success" },
        );
        triggerRefresh();
      } else if (errors.length === 0) {
        toast.show(t("usage.backfillCostNone"), { variant: "info" });
      }

      if (errors.length > 0) {
        toast.error(t("usage.backfillCostError", { error: errors[0] }));
      }
    } catch (err) {
      toast.error(
        t("usage.backfillCostError", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setBackfillingCost(false);
    }
  }, [
    backfillUsageCostDirect,
    backfillingCost,
    isExplicitRemoteHost,
    pricingTargetHostEntry,
    selectedHostId,
    t,
    teamHosts,
    toast,
    triggerRefresh,
  ]);

  const backfillCostLabel = backfillingCost
    ? t("usage.backfillingCostButton")
    : t("usage.backfillCostButton");

  return (
    <ScrollView
      style={[styles.scrollRoot, { backgroundColor: theme.colors.surface0 }]}
      contentContainerStyle={[styles.scrollContent, { padding: layout.compact ? 12 : 16 }]}
    >
      <View
        style={[
          styles.pageColumn,
          layout.compact && styles.pageColumnCompact,
          activeTab === "board" && !layout.compact && styles.pageColumnWide,
        ]}
      >
        {/* 1. Compact Shared Header */}
        <View
          testID="team-usage-shared-header"
          style={[
            styles.sharedHeaderCard,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          {layout.compact ? (
            <View style={styles.sharedHeaderCompactStack}>
              <View style={styles.sharedHeaderCompactTopRow}>
                <CompactDropdownTrigger
                  testID="team-usage-identity-trigger"
                  icon={defaultMemberId ? "UserCheck" : "User"}
                  label={identityTriggerLabel}
                  tone={defaultMemberId ? "accent" : "default"}
                  compactLayout
                  theme={theme}
                  onPress={() => setIdentityModalOpen(true)}
                  style={styles.compactIdentityTrigger}
                />
                {totalHostsCount > 0 ? (
                  <CompactDropdownTrigger
                    testID="team-usage-host-trigger"
                    icon={hostTriggerIsDegraded ? "AlertTriangle" : "Server"}
                    label={hostTriggerLabel}
                    tone={hostTriggerIsDegraded ? "warning" : "default"}
                    compactLayout
                    theme={theme}
                    onPress={() => setHostModalOpen(true)}
                    style={styles.compactHostTrigger}
                  />
                ) : null}
                <View style={styles.compactIconActionsRow}>
                  <ActionButton
                    accessibilityLabel={t("usage.openBotGraphAction")}
                    icon="GitMerge"
                    variant="outline"
                    compactSize
                    theme={theme}
                    compactLayout
                    style={styles.compactHeaderIconBtn}
                    onPress={() =>
                      openHostBotGraph({
                        hostId: selectedHostId === ALL_HOSTS_FILTER ? host.id : selectedHostId,
                        tab: "topology",
                        ...(defaultMemberId ? { actorMemberId: defaultMemberId } : {}),
                      })
                    }
                  />
                  <ActionButton
                    accessibilityLabel={t("usage.refreshAction")}
                    icon="RefreshCw"
                    variant="outline"
                    compactSize
                    disabled={isBusy}
                    theme={theme}
                    compactLayout
                    style={styles.compactHeaderIconBtn}
                    onPress={triggerRefresh}
                  />
                  <ActionButton
                    accessibilityLabel={t("usage.manageMembersAction")}
                    icon="Settings"
                    variant="outline"
                    compactSize
                    theme={theme}
                    compactLayout
                    style={styles.compactHeaderIconBtn}
                    onPress={onOpenSettings}
                  />
                </View>
              </View>
              <SegmentedTabs<HubTabId>
                testID="team-usage-tabs"
                itemTestIdPrefix="team-usage-tab"
                stretch
                options={mobileHubTabOptions}
                value={activeTab}
                onChange={setActiveTab}
                theme={theme}
                compactLayout
              />
            </View>
          ) : (
            <View style={styles.sharedHeaderDesktopRow}>
              <SegmentedTabs<HubTabId>
                testID="team-usage-tabs"
                itemTestIdPrefix="team-usage-tab"
                options={hubTabOptions}
                value={activeTab}
                onChange={setActiveTab}
                theme={theme}
                compactLayout={false}
              />

              <View style={styles.sharedHeaderRightRow}>
                <CompactDropdownTrigger
                  testID="team-usage-identity-trigger"
                  icon={defaultMemberId ? "UserCheck" : "User"}
                  label={identityTriggerLabel}
                  tone={defaultMemberId ? "accent" : "default"}
                  compactLayout={false}
                  theme={theme}
                  onPress={() => setIdentityModalOpen(true)}
                />
                {totalHostsCount > 0 ? (
                  <CompactDropdownTrigger
                    testID="team-usage-host-trigger"
                    icon={hostTriggerIsDegraded ? "AlertTriangle" : "Server"}
                    label={hostTriggerLabel}
                    tone={hostTriggerIsDegraded ? "warning" : "default"}
                    compactLayout={false}
                    theme={theme}
                    onPress={() => setHostModalOpen(true)}
                  />
                ) : null}
                <ActionButton
                  accessibilityLabel={t("usage.openBotGraphAction")}
                  label={t("usage.openBotGraphShortAction")}
                  icon="GitMerge"
                  variant="outline"
                  compactSize
                  theme={theme}
                  compactLayout={false}
                  onPress={() =>
                    openHostBotGraph({
                      hostId: selectedHostId === ALL_HOSTS_FILTER ? host.id : selectedHostId,
                      tab: "topology",
                      ...(defaultMemberId ? { actorMemberId: defaultMemberId } : {}),
                    })
                  }
                />
                <ActionButton
                  accessibilityLabel={t("usage.refreshAction")}
                  icon="RefreshCw"
                  variant="outline"
                  compactSize
                  disabled={isBusy}
                  theme={theme}
                  compactLayout={false}
                  onPress={triggerRefresh}
                />
                <ActionButton
                  accessibilityLabel={t("usage.manageMembersAction")}
                  label={t("usage.settingsShortAction")}
                  icon="Settings"
                  variant="outline"
                  compactSize
                  theme={theme}
                  compactLayout={false}
                  onPress={onOpenSettings}
                />
              </View>
            </View>
          )}
        </View>

        <Modal
          open={identityModalOpen}
          onOpenChange={setIdentityModalOpen}
          title={t("usage.identityPickerTitle")}
        >
          <Modal.Content contentContainerStyle={styles.pickerModalContent}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("usage.identityNone")}
              accessibilityState={{ selected: defaultMemberId === null }}
              onPress={() => {
                setDefaultMemberId(null);
                setIdentityModalOpen(false);
              }}
              style={({ pressed }) => [
                styles.pickerRow,
                {
                  backgroundColor: defaultMemberId === null ? theme.colors.surface2 : "transparent",
                  borderColor: defaultMemberId === null ? theme.colors.accent : theme.colors.border,
                },
                pressed && { opacity: 0.78 },
              ]}
            >
              <Text style={[styles.pickerRowLabel, { color: theme.colors.foreground }]}>
                {t("usage.identityNone")}
              </Text>
              {defaultMemberId === null ? (
                <Icon name="Check" size={14} color={theme.colors.accent} />
              ) : null}
            </Pressable>
            {enabledMembers.map((m) => {
              const selected = defaultMemberId === m.id;
              return (
                <Pressable
                  key={m.id}
                  accessibilityRole="button"
                  accessibilityLabel={`${m.name} · @${m.id}`}
                  accessibilityState={{ selected }}
                  onPress={() => {
                    setDefaultMemberId(m.id);
                    setIdentityModalOpen(false);
                  }}
                  style={({ pressed }) => [
                    styles.pickerRow,
                    {
                      backgroundColor: selected ? theme.colors.surface2 : "transparent",
                      borderColor: selected ? theme.colors.accent : theme.colors.border,
                    },
                    pressed && { opacity: 0.78 },
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    style={[styles.pickerRowLabel, { color: theme.colors.foreground }]}
                  >
                    {`${m.name} · @${m.id}`}
                  </Text>
                  {selected ? <Icon name="Check" size={14} color={theme.colors.accent} /> : null}
                </Pressable>
              );
            })}
          </Modal.Content>
        </Modal>

        <Modal
          open={hostModalOpen}
          onOpenChange={setHostModalOpen}
          title={t("usage.hostPickerTitle")}
        >
          <Modal.Content contentContainerStyle={styles.pickerModalContent}>
            <Pressable
              testID="team-usage-host-option-all"
              accessibilityRole="button"
              accessibilityLabel={t("usage.hostScopeAllShort", { count: totalHostsCount })}
              accessibilityState={{ selected: selectedHostId === ALL_HOSTS_FILTER }}
              onPress={() => {
                setSelectedHostId(ALL_HOSTS_FILTER);
                setHostModalOpen(false);
              }}
              style={({ pressed }) => [
                styles.pickerRow,
                {
                  backgroundColor:
                    selectedHostId === ALL_HOSTS_FILTER ? theme.colors.surface2 : "transparent",
                  borderColor:
                    selectedHostId === ALL_HOSTS_FILTER ? theme.colors.accent : theme.colors.border,
                },
                pressed && { opacity: 0.78 },
              ]}
            >
              <View style={styles.pickerRowLeft}>
                <Icon name="Server" size={13} color={theme.colors.foregroundMuted} />
                <Text style={[styles.pickerRowLabel, { color: theme.colors.foreground }]}>
                  {t("usage.hostScopeAllShort", { count: totalHostsCount })}
                </Text>
              </View>
              {selectedHostId === ALL_HOSTS_FILTER ? (
                <Icon name="Check" size={14} color={theme.colors.accent} />
              ) : null}
            </Pressable>

            {allKnownHosts.map((h) => {
              const selected = selectedHostId === h.id;
              const degraded = degradedByHostId.get(h.id) ?? null;
              let statusLabel = t("usage.hostStatusOnline");
              let statusTone: StatusTone = "success";
              let reasonText: string | null = null;
              if (degraded) {
                if (degraded.mode === "basic") {
                  statusLabel = t("triage.basicModeTag");
                  statusTone = "warning";
                  reasonText = degraded.error?.trim() || t("usage.hostDegradedBasicReason");
                } else {
                  statusLabel = t("triage.offlineTag");
                  statusTone = "danger";
                  reasonText = degraded.error?.trim() || t("usage.hostDegradedOfflineReason");
                }
              }
              return (
                <Pressable
                  key={h.id}
                  testID={`team-usage-host-option-${h.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={h.label}
                  accessibilityState={{ selected }}
                  onPress={() => {
                    setSelectedHostId(h.id);
                    setHostModalOpen(false);
                  }}
                  style={({ pressed }) => [
                    styles.pickerRowColumn,
                    {
                      backgroundColor: selected ? theme.colors.surface2 : "transparent",
                      borderColor: selected ? theme.colors.accent : theme.colors.border,
                    },
                    pressed && { opacity: 0.78 },
                  ]}
                >
                  <View style={styles.pickerRowHeader}>
                    <View style={styles.pickerRowLeft}>
                      <Text
                        numberOfLines={1}
                        style={[styles.pickerRowLabel, { color: theme.colors.foreground }]}
                      >
                        {h.label}
                      </Text>
                      <StatusTag
                        label={statusLabel}
                        tone={statusTone}
                        platform={layout.platform}
                        theme={theme}
                      />
                    </View>
                    {selected ? <Icon name="Check" size={14} color={theme.colors.accent} /> : null}
                  </View>
                  {reasonText ? (
                    <Text
                      style={[styles.pickerReasonText, { color: theme.colors.foregroundMuted }]}
                    >
                      {reasonText}
                    </Text>
                  ) : null}
                </Pressable>
              );
            })}

            <View style={[styles.pickerFooterRow, { borderTopColor: theme.colors.border }]}>
              <ActionButton
                label={t("usage.retryAction")}
                icon="RefreshCw"
                variant="outline"
                compactSize
                theme={theme}
                compactLayout={layout.compact}
                onPress={() => {
                  setHostModalOpen(false);
                  triggerRefresh();
                }}
              />
            </View>
          </Modal.Content>
        </Modal>

        {/* View 1: Real-time Triage Hub */}
        {activeTab === "triage" ? (
          <TriageView
            data={triageData}
            loading={triageLoading}
            error={triageError}
            refreshing={triageLoading && triageData !== null}
            onRetry={triggerRefresh}
            actingMemberId={defaultMemberId}
            actingMemberTeams={actingMemberTeams}
            showHostBadge={showMultiHostBadges}
            hideDegradedBanner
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
                {layout.compact ? (
                  <RNScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={styles.tabScrollContent}
                  >
                    <SegmentedTabs<DateRangePreset>
                      options={rangeOptions}
                      value={rangePreset}
                      onChange={setRangePreset}
                      theme={theme}
                      compactLayout={layout.compact}
                    />
                  </RNScrollView>
                ) : (
                  <SegmentedTabs<DateRangePreset>
                    options={rangeOptions}
                    value={rangePreset}
                    onChange={setRangePreset}
                    theme={theme}
                    compactLayout={layout.compact}
                  />
                )}

                <SegmentedTabs<UsageMetricKind>
                  options={metricOptions}
                  value={metricKind}
                  onChange={setMetricKind}
                  theme={theme}
                  compactLayout={layout.compact}
                />
              </View>

              <View style={styles.toolbarTopRow}>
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

                <View style={styles.exportRow}>
                  <CompactDropdownTrigger
                    testID="usage-export-trigger"
                    icon="Download"
                    label={
                      exportingKey !== null
                        ? t("usage.copyingAction")
                        : t("usage.exportMenuTrigger")
                    }
                    disabled={exportingKey !== null}
                    compactLayout={layout.compact}
                    theme={theme}
                    onPress={() => setExportMenuOpen(true)}
                  />
                  <CompactDropdownTrigger
                    testID="usage-more-trigger"
                    icon="MoreHorizontal"
                    label={t("usage.moreMenuTrigger")}
                    tone={pricingPanelOpen ? "accent" : "default"}
                    compactLayout={layout.compact}
                    theme={theme}
                    onPress={() => setMoreMenuOpen(true)}
                  />
                </View>
              </View>
            </View>

            <Modal
              open={exportMenuOpen}
              onOpenChange={setExportMenuOpen}
              title={t("usage.exportMenuTitle")}
            >
              <Modal.Content contentContainerStyle={styles.pickerModalContent}>
                {[
                  {
                    scope: "rollups" as UsageExportScope,
                    format: "csv" as UsageExportFormat,
                    label: t("usage.exportRollupsCsv"),
                    key: "rollups:csv",
                  },
                  {
                    scope: "rollups" as UsageExportScope,
                    format: "json" as UsageExportFormat,
                    label: t("usage.exportRollupsJson"),
                    key: "rollups:json",
                  },
                  {
                    scope: "turns" as UsageExportScope,
                    format: "csv" as UsageExportFormat,
                    label: t("usage.exportTurnsCsv"),
                    key: "turns:csv",
                  },
                  {
                    scope: "turns" as UsageExportScope,
                    format: "json" as UsageExportFormat,
                    label: t("usage.exportTurnsJson"),
                    key: "turns:json",
                  },
                ].map((opt) => (
                  <Pressable
                    key={opt.key}
                    testID={`usage-export-option-${opt.key}`}
                    accessibilityRole="button"
                    accessibilityLabel={opt.label}
                    disabled={exportingKey !== null}
                    onPress={() => {
                      setExportMenuOpen(false);
                      void handleExport(opt.scope, opt.format);
                    }}
                    style={({ pressed }) => [
                      styles.pickerRow,
                      {
                        borderColor: theme.colors.border,
                        opacity: exportingKey !== null ? 0.5 : 1,
                      },
                      pressed && { opacity: 0.78 },
                    ]}
                  >
                    <View style={styles.pickerRowLeft}>
                      <Icon name="Download" size={14} color={theme.colors.foregroundMuted} />
                      <Text style={[styles.pickerRowLabel, { color: theme.colors.foreground }]}>
                        {exportingKey === opt.key ? t("usage.copyingAction") : opt.label}
                      </Text>
                    </View>
                  </Pressable>
                ))}
              </Modal.Content>
            </Modal>

            <Modal
              open={moreMenuOpen}
              onOpenChange={setMoreMenuOpen}
              title={t("usage.moreMenuTitle")}
            >
              <Modal.Content contentContainerStyle={styles.pickerModalContent}>
                <Pressable
                  testID="usage-more-option-pricing"
                  accessibilityRole="button"
                  accessibilityLabel={t("usage.modelPricingButton")}
                  onPress={() => {
                    setMoreMenuOpen(false);
                    setPricingPanelOpen((prev) => !prev);
                  }}
                  style={({ pressed }) => [
                    styles.pickerRow,
                    {
                      borderColor: pricingPanelOpen ? theme.colors.accent : theme.colors.border,
                      backgroundColor: pricingPanelOpen ? theme.colors.surface2 : "transparent",
                    },
                    pressed && { opacity: 0.78 },
                  ]}
                >
                  <View style={styles.pickerRowLeft}>
                    <Icon name="DollarSign" size={14} color={theme.colors.foregroundMuted} />
                    <Text style={[styles.pickerRowLabel, { color: theme.colors.foreground }]}>
                      {t("usage.modelPricingButton")}
                    </Text>
                  </View>
                  {pricingPanelOpen ? (
                    <Icon name="Check" size={14} color={theme.colors.accent} />
                  ) : null}
                </Pressable>
                <Pressable
                  testID="usage-more-option-backfill"
                  accessibilityRole="button"
                  accessibilityLabel={backfillCostLabel}
                  disabled={backfillingCost}
                  onPress={() => {
                    setMoreMenuOpen(false);
                    void handleBackfillZeroCost();
                  }}
                  style={({ pressed }) => [
                    styles.pickerRow,
                    {
                      borderColor: theme.colors.border,
                      opacity: backfillingCost ? 0.5 : 1,
                    },
                    pressed && { opacity: 0.78 },
                  ]}
                >
                  <View style={styles.pickerRowLeft}>
                    <Icon name="RefreshCw" size={14} color={theme.colors.foregroundMuted} />
                    <Text style={[styles.pickerRowLabel, { color: theme.colors.foreground }]}>
                      {backfillCostLabel}
                    </Text>
                  </View>
                </Pressable>
              </Modal.Content>
            </Modal>

            {pricingPanelOpen ? (
              <View
                style={[
                  styles.pricingPanelCard,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <View style={styles.pricingHeaderRow}>
                  <View style={styles.pricingTitleWrap}>
                    <Text style={[styles.pricingTitle, { color: theme.colors.foreground }]}>
                      {t("usage.modelPricingTitle")}
                    </Text>
                    <Text style={[styles.pricingMeta, { color: theme.colors.foregroundMuted }]}>
                      {(() => {
                        if (pricingError) {
                          return t("usage.modelPricingLoadError", { error: pricingError });
                        }
                        if (!pricingResult) {
                          return "...";
                        }
                        if (!pricingResult.enabled) {
                          return t("usage.modelPricingDisabled");
                        }
                        return t("usage.modelPricingCacheSummary", {
                          count: pricingResult.totalModels,
                          status: pricingResult.stale
                            ? t("usage.modelPricingStale")
                            : t("usage.modelPricingFresh"),
                        });
                      })()}
                    </Text>
                  </View>
                  <ActionButton
                    label={
                      pricingRefreshing
                        ? t("settings.modelsDevRefreshingAction")
                        : t("settings.modelsDevRefreshAction")
                    }
                    icon="RefreshCw"
                    variant="outline"
                    compactSize
                    disabled={pricingRefreshing}
                    theme={theme}
                    compactLayout={layout.compact}
                    onPress={() => void handleRefreshModelPricing()}
                  />
                </View>

                <View
                  style={[
                    styles.searchWrap,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                      maxWidth: "100%",
                    },
                  ]}
                >
                  <Icon name="Search" size={13} color={theme.colors.foregroundMuted} />
                  <TextInput
                    value={pricingQuery}
                    onChangeText={setPricingQuery}
                    placeholder={t("usage.modelPricingSearchPlaceholder")}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[styles.searchInput, { color: theme.colors.foreground }]}
                  />
                </View>

                {pricingLoading && !pricingResult ? (
                  <Text style={[styles.pricingMeta, { color: theme.colors.foregroundMuted }]}>
                    ...
                  </Text>
                ) : null}
                {!pricingLoading && pricingError ? (
                  <Text style={[styles.pricingMeta, { color: theme.colors.statusDanger }]}>
                    {t("usage.modelPricingLoadError", { error: pricingError })}
                  </Text>
                ) : null}
                {!pricingError && pricingResult && pricingResult.matches.length > 0 ? (
                  <View style={styles.pricingTable}>
                    <View
                      style={[
                        styles.pricingTableHeader,
                        { borderBottomColor: theme.colors.border },
                      ]}
                    >
                      <Text
                        style={[
                          styles.pricingColModel,
                          styles.pricingHeaderCell,
                          { color: theme.colors.foregroundMuted },
                        ]}
                      >
                        {t("usage.modelPricingColModel")}
                      </Text>
                      <Text
                        style={[
                          styles.pricingColNum,
                          styles.pricingHeaderCell,
                          { color: theme.colors.foregroundMuted },
                        ]}
                      >
                        {t("usage.modelPricingColInput")}
                      </Text>
                      <Text
                        style={[
                          styles.pricingColNum,
                          styles.pricingHeaderCell,
                          { color: theme.colors.foregroundMuted },
                        ]}
                      >
                        {t("usage.modelPricingColCache")}
                      </Text>
                      <Text
                        style={[
                          styles.pricingColNum,
                          styles.pricingHeaderCell,
                          { color: theme.colors.foregroundMuted },
                        ]}
                      >
                        {t("usage.modelPricingColOutput")}
                      </Text>
                    </View>
                    {pricingResult.matches.slice(0, 20).map((entry: ModelPriceEntry) => (
                      <View
                        key={`${entry.providerId}/${entry.modelId}`}
                        style={[styles.pricingTableRow, { borderBottomColor: theme.colors.border }]}
                      >
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.pricingColModel,
                            styles.pricingCellText,
                            { color: theme.colors.foreground, fontFamily: mono },
                          ]}
                        >
                          {entry.providerId}/{entry.modelId}
                        </Text>
                        <Text
                          style={[
                            styles.pricingColNum,
                            styles.pricingCellText,
                            { color: theme.colors.foreground, fontFamily: mono },
                          ]}
                        >
                          {formatUnitRateUsd(entry.inputPerMillionUsd)}
                        </Text>
                        <Text
                          style={[
                            styles.pricingColNum,
                            styles.pricingCellText,
                            { color: theme.colors.foregroundMuted, fontFamily: mono },
                          ]}
                        >
                          {entry.cacheReadPerMillionUsd !== null
                            ? formatUnitRateUsd(entry.cacheReadPerMillionUsd)
                            : "—"}
                        </Text>
                        <Text
                          style={[
                            styles.pricingColNum,
                            styles.pricingCellText,
                            { color: theme.colors.foreground, fontFamily: mono },
                          ]}
                        >
                          {formatUnitRateUsd(entry.outputPerMillionUsd)}
                        </Text>
                      </View>
                    ))}
                  </View>
                ) : null}
                {!pricingLoading &&
                !pricingError &&
                (!pricingResult || pricingResult.matches.length === 0) ? (
                  <Text style={[styles.pricingMeta, { color: theme.colors.foregroundMuted }]}>
                    {t("usage.modelPricingEmpty")}
                  </Text>
                ) : null}
              </View>
            ) : null}

            {usageLoading && usage !== null ? (
              <View
                testID="usage-refreshing-banner"
                style={[
                  styles.refreshingBanner,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <StatusSpinner size={12} color={theme.colors.accent} />
                <Text style={[styles.noticeText, { color: theme.colors.foregroundMuted }]}>
                  {t("usage.refreshingLedger")}
                </Text>
              </View>
            ) : null}

            {usageError ? (
              <View
                testID="usage-error-banner"
                style={[
                  styles.noticeCard,
                  styles.noticeCardWithAction,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.statusDanger,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.noticeText,
                    styles.noticeTextFlex,
                    { color: theme.colors.statusDanger },
                  ]}
                >
                  {t("usage.loadError", { error: usageError })}
                </Text>
                <ActionButton
                  accessibilityLabel={t("usage.retryAction")}
                  label={t("usage.retryAction")}
                  icon="RefreshCw"
                  variant="outline"
                  compactSize
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={triggerRefresh}
                />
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

            {/* Efficiency & Waste Insight Strip */}
            {usage && totals.turns > 0 ? (
              <View
                style={[
                  styles.efficiencyCard,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Text style={[styles.efficiencyTitle, { color: theme.colors.foregroundMuted }]}>
                  {t("usage.efficiencyTitle")}
                </Text>
                <View style={styles.chipWrapRow}>
                  <StatusTag
                    icon="Zap"
                    label={t("usage.effCacheHit", {
                      rate: usage.efficiency.cacheHitRatePct,
                    })}
                    tone={usage.efficiency.cacheHitRatePct >= 50 ? "success" : "neutral"}
                    mono
                    platform={layout.platform}
                    theme={theme}
                  />
                  <StatusTag
                    icon="AlertCircle"
                    label={t("usage.effFailedCost", {
                      count: usage.efficiency.failedTurns,
                      cost: formatUsd(usage.efficiency.failedCostUsd),
                    })}
                    tone={usage.efficiency.failedTurns > 0 ? "danger" : "neutral"}
                    mono
                    platform={layout.platform}
                    theme={theme}
                  />
                  <StatusTag
                    icon="FileWarning"
                    label={t("usage.effZeroChange", {
                      count: usage.efficiency.zeroChangeHighCostTurns,
                      cost: formatUsd(usage.efficiency.zeroChangeCostUsd),
                    })}
                    tone={usage.efficiency.zeroChangeHighCostTurns > 0 ? "warning" : "neutral"}
                    mono
                    platform={layout.platform}
                    theme={theme}
                  />
                  {rankedModels.some((m) => m.turns > 0 && m.totalCostUsd === 0) ? (
                    <StatusTag
                      label={t("usage.effSubZeroNote")}
                      tone="neutral"
                      platform={layout.platform}
                      theme={theme}
                    />
                  ) : null}
                </View>
              </View>
            ) : null}

            {/* Trend Chart: Hourly (Today) or Daily (7d/30d/90d/all) */}
            {usage ? (
              <UsageTrendCard
                rangePreset={rangePreset}
                metricKind={metricKind}
                hourlySeries={
                  trendSeries?.key === outerTrendKey ? trendSeries.hourlySeries : usage.hourlySeries
                }
                dailyBuckets={aggregatedDailyBuckets}
                drillBucket={drillBucket}
                onSelectDrill={(next) => setDrillBucket(next)}
                mono={mono}
                platform={layout.platform}
                theme={theme}
                compact={layout.compact}
              />
            ) : null}

            {/* Usage Breakdown Leaderboard (Member / Workspace / Model) */}
            <View style={styles.sectionBlock}>
              <View style={styles.sectionHeaderRow}>
                <Text style={[styles.sectionHeading, { color: theme.colors.foreground }]}>
                  {t("usage.leaderboardTitle")}
                </Text>
                <SegmentedTabs<RankDimension>
                  options={rankDimensionOptions}
                  value={rankDimension}
                  onChange={setRankDimension}
                  theme={theme}
                  compactLayout={layout.compact}
                />
              </View>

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

                {(!usageLoading || usage) &&
                ((rankDimension === "member" && rankedMembers.length === 0) ||
                  (rankDimension === "workspace" && rankedWorkspaces.length === 0) ||
                  (rankDimension === "model" && rankedModels.length === 0)) ? (
                  <View style={styles.emptyBlock}>
                    <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
                      {t("usage.emptyLeaderboard")}
                    </Text>
                  </View>
                ) : null}

                {rankDimension === "member" &&
                (!usageLoading || usage) &&
                rankedMembers.length > 0 ? (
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
                        metricKind={metricKind}
                        maxWeight={maxRankWeight}
                        budgetStatus={memberBudgetMap.get(row.ownerId) ?? null}
                        compact={layout.compact}
                        platform={layout.platform}
                        mono={mono}
                        theme={theme}
                        onPress={() =>
                          setMemberFilter((prev) =>
                            prev === row.ownerId ? ALL_MEMBERS_FILTER : row.ownerId,
                          )
                        }
                      />
                    ))}
                  </>
                ) : null}

                {rankDimension === "workspace" &&
                (!usageLoading || usage) &&
                rankedWorkspaces.length > 0 ? (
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
                          {t("usage.colWorkspace")}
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
                          {t("usage.colCacheHit")}
                        </Text>
                        <Text
                          style={[
                            styles.thText,
                            styles.colCommits,
                            { color: theme.colors.foregroundMuted },
                          ]}
                        >
                          {t("usage.colFailRate")}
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

                    {rankedWorkspaces.map((ws, index) => (
                      <WorkspaceUsageRankRow
                        key={`${ws.hostId}-${ws.workspaceId}`}
                        row={ws}
                        index={index}
                        metricKind={metricKind}
                        maxWeight={maxRankWeight}
                        showHostBadge={showMultiHostBadges}
                        selected={workspaceFilter === ws.workspaceId}
                        compact={layout.compact}
                        platform={layout.platform}
                        mono={mono}
                        theme={theme}
                        onPress={() =>
                          setWorkspaceFilter((prev) =>
                            prev === ws.workspaceId ? null : ws.workspaceId,
                          )
                        }
                      />
                    ))}
                  </>
                ) : null}

                {rankDimension === "model" &&
                (!usageLoading || usage) &&
                rankedModels.length > 0 ? (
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
                          {t("usage.colModel")}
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
                          {t("usage.colCacheHit")}
                        </Text>
                        <Text
                          style={[
                            styles.thText,
                            styles.colCommits,
                            { color: theme.colors.foregroundMuted },
                          ]}
                        >
                          {t("usage.colFailRate")}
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

                    {rankedModels.map((mod, index) => (
                      <ModelUsageRankRow
                        key={`${mod.provider}-${mod.model}`}
                        row={mod}
                        index={index}
                        metricKind={metricKind}
                        maxWeight={maxRankWeight}
                        selected={
                          modelFilter?.provider === mod.provider && modelFilter?.model === mod.model
                        }
                        compact={layout.compact}
                        platform={layout.platform}
                        mono={mono}
                        theme={theme}
                        onPress={() =>
                          setModelFilter((prev) =>
                            prev?.provider === mod.provider && prev?.model === mod.model
                              ? null
                              : { provider: mod.provider, model: mod.model },
                          )
                        }
                      />
                    ))}
                  </>
                ) : null}
              </View>
            </View>

            {/* Recent Turns & Prompt/Result Audit Stream */}
            <View style={styles.sectionBlock}>
              <View style={styles.sectionHeaderRow}>
                <Text style={[styles.sectionHeading, { color: theme.colors.foreground }]}>
                  {t("usage.recentTurnsTitle")}
                </Text>
                {usage ? (
                  <Text style={[styles.countMeta, { color: theme.colors.foregroundMuted }]}>
                    {t("usage.turnsCountSummary", {
                      shown: usage.recentTurns.length,
                      total: usage.totalMatchingTurns,
                    })}
                  </Text>
                ) : null}
              </View>

              <View style={styles.toolbarBlock}>
                <View style={styles.toolbarTopRow}>
                  <View
                    style={[
                      styles.searchWrap,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Icon name="Search" size={14} color={theme.colors.foregroundMuted} />
                    <TextInput
                      value={searchDraft}
                      onChangeText={setSearchDraft}
                      placeholder={t("usage.filterSearchPlaceholder")}
                      placeholderTextColor={theme.colors.foregroundMuted}
                      style={[styles.searchInput, { color: theme.colors.foreground }]}
                      onKeyPress={(e: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
                        const nativeEvt = e.nativeEvent as TextInputKeyPressEventData & {
                          isComposing?: boolean;
                        };
                        if (nativeEvt.isComposing || searchImeComposingRef.current) return;
                        if (nativeEvt.key === "Enter") {
                          setAppliedSearch(searchDraft.trim());
                        }
                      }}
                      onSubmitEditing={() => {
                        if (!searchImeComposingRef.current) {
                          setAppliedSearch(searchDraft.trim());
                        }
                      }}
                      {...(Platform.OS === "web"
                        ? ({
                            onCompositionStart: () => {
                              searchImeComposingRef.current = true;
                            },
                            onCompositionEnd: () => {
                              searchImeComposingRef.current = false;
                            },
                          } as Record<string, unknown>)
                        : {})}
                    />
                    {searchDraft ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("sidebarView.searchClear")}
                        onPress={() => {
                          setSearchDraft("");
                          setAppliedSearch("");
                        }}
                      >
                        <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
                      </Pressable>
                    ) : null}
                  </View>

                  {workspaceFilter ||
                  modelFilter ||
                  drillBucket ||
                  stopKindFilter !== ALL_STOPS_FILTER ||
                  appliedSearch ? (
                    <ActionButton
                      label={t("usage.filterClearAll")}
                      variant="ghost"
                      compactSize
                      theme={theme}
                      compactLayout={layout.compact}
                      onPress={() => {
                        setWorkspaceFilter(null);
                        setModelFilter(null);
                        setDrillBucket(null);
                        setStopKindFilter(ALL_STOPS_FILTER);
                        setSearchDraft("");
                        setAppliedSearch("");
                      }}
                    />
                  ) : null}
                </View>

                <View style={styles.chipWrapRow}>
                  {[
                    { value: ALL_STOPS_FILTER, label: t("usage.filterStopAll") },
                    { value: "failed", label: t("usage.filterStopFailed") },
                    { value: "quota", label: t("usage.filterStopQuota") },
                    { value: "unfinished", label: t("usage.filterStopUnfinished") },
                    { value: "asks_user", label: t("usage.filterStopAsksUser") },
                    { value: "canceled", label: t("usage.filterStopCanceled") },
                  ].map((opt) => (
                    <IdentityChip
                      key={opt.value}
                      label={opt.label}
                      selected={stopKindFilter === opt.value}
                      mono={false}
                      platform={layout.platform}
                      theme={theme}
                      compactLayout={layout.compact}
                      onPress={() => setStopKindFilter(opt.value)}
                    />
                  ))}
                  {workspaceFilter ? (
                    <IdentityChip
                      label={t("usage.filterWorkspaceTag", { id: workspaceFilter })}
                      icon="X"
                      selected
                      mono
                      platform={layout.platform}
                      theme={theme}
                      compactLayout={layout.compact}
                      onPress={() => setWorkspaceFilter(null)}
                    />
                  ) : null}
                  {modelFilter ? (
                    <IdentityChip
                      label={t("usage.filterModelTag", {
                        model: `${modelFilter.provider}/${modelFilter.model}`,
                      })}
                      icon="X"
                      selected
                      mono
                      platform={layout.platform}
                      theme={theme}
                      compactLayout={layout.compact}
                      onPress={() => setModelFilter(null)}
                    />
                  ) : null}
                </View>
              </View>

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
                              openWorkspaceWithHistory(navigation, {
                                workspaceId: turn.workspaceId!,
                                serverId: turn.hostId,
                              })
                          : undefined
                      }
                    />
                  ))
                )}
              </View>

              {usage?.hasMoreTurns && visibleTurnLimit < MAX_LEDGER_QUERY_LIMIT ? (
                <View style={styles.loadMoreRow}>
                  <ActionButton
                    label={t("usage.loadMoreAction", {
                      loaded: usage.recentTurns.length,
                      total: usage.totalMatchingTurns,
                    })}
                    variant="outline"
                    disabled={usageLoading}
                    theme={theme}
                    compactLayout={layout.compact}
                    onPress={() =>
                      setVisibleTurnLimit((prev) =>
                        Math.min(prev + LEDGER_PAGE_SIZE, MAX_LEDGER_QUERY_LIMIT),
                      )
                    }
                  />
                </View>
              ) : null}
              {usage?.hasMoreTurns && visibleTurnLimit >= MAX_LEDGER_QUERY_LIMIT ? (
                <View style={styles.loadMoreRow}>
                  <Text style={[styles.turnMetricsText, { color: theme.colors.foregroundMuted }]}>
                    {t("usage.limitReachedHint", { limit: MAX_LEDGER_QUERY_LIMIT })}
                  </Text>
                </View>
              ) : null}
            </View>
          </>
        ) : null}

        {/* View 4: Security & Governance Audit Log */}
        {activeTab === "audit" ? (
          <AuditView
            teamHosts={teamHosts}
            hostLabels={hostLabelMap}
            selectedHostId={selectedHostId === ALL_HOSTS_FILTER ? null : selectedHostId}
            currentHostId={host?.id ?? null}
            showHostBadge={showMultiHostBadges}
            hideDegradedBanner
            onDegradedHostsChange={setAuditDegradedHosts}
            memberOptions={memberFilterOptions}
            refreshTick={refreshTick}
            navigation={navigation}
            theme={theme}
            layout={layout}
          />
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

export const UsageTrendCard = memo(function UsageTrendCard({
  rangePreset,
  metricKind,
  hourlySeries,
  dailyBuckets,
  drillBucket,
  onSelectDrill,
  mono,
  platform,
  theme,
  compact,
}: {
  rangePreset: DateRangePreset;
  metricKind: UsageMetricKind;
  hourlySeries?: readonly HourlyUsagePoint[];
  dailyBuckets: ReadonlyArray<{
    date: string;
    turns: number;
    completedTurns: number;
    failedTurns: number;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    totalCostUsd: number;
  }>;
  drillBucket: DrillBucket | null;
  onSelectDrill(next: DrillBucket | null): void;
  mono: string;
  platform: PluginScreenProps["layout"]["platform"];
  theme: PluginScreenProps["theme"];
  compact: boolean;
}) {
  const { t } = useTeamCollabTranslation();
  const isHourly =
    rangePreset === "today" && Array.isArray(hourlySeries) && hourlySeries.length > 0;
  const isFallbackDaily = rangePreset === "today" && !isHourly && dailyBuckets.length > 0;

  let metricUnitLabel = t("usage.trendUnitUsd");
  if (metricKind === "tokens") {
    metricUnitLabel = t("usage.trendUnitTokens");
  } else if (metricKind === "turns") {
    metricUnitLabel = t("usage.trendUnitTurns");
  }

  const bars = useMemo(() => {
    const metricVal = (pt: {
      totalCostUsd: number;
      inputTokens: number;
      outputTokens: number;
      turns: number;
    }) => {
      if (metricKind === "tokens") return pt.inputTokens + pt.outputTokens;
      if (metricKind === "turns") return pt.turns;
      return pt.totalCostUsd;
    };

    if (isHourly && hourlySeries) {
      return hourlySeries.map((pt) => ({
        key: `h-${pt.hour}`,
        label: String(pt.hour).padStart(2, "0"),
        value: metricVal(pt),
        turns: pt.turns,
        costUsd: pt.totalCostUsd,
        tokens: pt.inputTokens + pt.outputTokens,
        failedTurns: pt.failedTurns,
        selected: drillBucket?.kind === "hour" && drillBucket.hour === pt.hour,
        onPress: () =>
          onSelectDrill(
            drillBucket?.kind === "hour" && drillBucket.hour === pt.hour
              ? null
              : { kind: "hour", hour: pt.hour },
          ),
      }));
    }

    return dailyBuckets.map((pt) => ({
      key: `d-${pt.date}`,
      label: pt.date.slice(5),
      value: metricVal(pt),
      turns: pt.turns,
      costUsd: pt.totalCostUsd,
      tokens: pt.inputTokens + pt.outputTokens,
      failedTurns: pt.failedTurns,
      selected: drillBucket?.kind === "day" && drillBucket.date === pt.date,
      onPress: () =>
        onSelectDrill(
          drillBucket?.kind === "day" && drillBucket.date === pt.date
            ? null
            : { kind: "day", date: pt.date },
        ),
    }));
  }, [dailyBuckets, drillBucket, hourlySeries, isHourly, metricKind, onSelectDrill]);

  const maxValue = useMemo(() => {
    const maxVal = Math.max(0, ...bars.map((b) => b.value));
    if (maxVal > 0) return maxVal;
    const maxTurns = Math.max(0, ...bars.map((b) => b.turns));
    return maxTurns > 0 ? maxTurns : 1;
  }, [bars]);

  const visibleValueIndices = useMemo(
    () => computeVisibleTrendValueIndices(bars, maxValue),
    [bars, maxValue],
  );

  const activeBarsCount = bars.filter((b) => b.turns > 0).length;
  const isDense = bars.length > 14;
  const gridLineColor = withColorAlpha(theme.colors.border, 0.7);
  const yTicks = [
    formatTrendMetricValue(metricKind, maxValue),
    formatTrendMetricValue(metricKind, maxValue / 2),
    formatTrendMetricValue(metricKind, 0),
  ];

  const renderBarColumn = (bar: (typeof bars)[number], idx: number) => {
    const rawVal = bar.value > 0 ? bar.value : bar.turns;
    const heightPct = bar.turns === 0 ? 0 : Math.max(8, Math.round((rawVal / maxValue) * 100));
    let barColor = theme.colors.foregroundMuted;
    if (bar.selected) {
      barColor = theme.colors.accent;
    } else if (bar.failedTurns > 0 && bar.failedTurns === bar.turns) {
      barColor = theme.colors.statusDanger;
    } else if (bar.turns > 0) {
      barColor = theme.colors.accent;
    }
    const showTopValue = visibleValueIndices.has(idx);
    const colStyle = isDense
      ? [styles.trendBarColumnDense, compact && styles.trendBarColumnDenseCompact]
      : styles.trendBarColumnFill;

    return (
      <Pressable
        key={bar.key}
        accessibilityRole="button"
        accessibilityLabel={t("usage.trendBarA11y", {
          label: bar.label,
          turns: bar.turns,
        })}
        onPress={bar.onPress}
        style={({ pressed }) => [
          styles.trendBarColumnBase,
          colStyle,
          bar.selected && {
            backgroundColor: theme.colors.surface2,
            borderColor: theme.colors.accent,
            borderWidth: StyleSheet.hairlineWidth,
          },
          pressed && { opacity: 0.75 },
        ]}
      >
        <View style={styles.trendBarValueSlot}>
          {showTopValue ? (
            <Text
              numberOfLines={1}
              style={[
                styles.trendBarValueText,
                {
                  color: bar.selected ? theme.colors.foreground : theme.colors.foregroundMuted,
                  fontFamily: mono,
                },
              ]}
            >
              {formatTrendMetricValue(metricKind, bar.value)}
            </Text>
          ) : null}
        </View>
        <View style={styles.trendBarTrack}>
          {bar.turns > 0 ? (
            <View
              style={[
                isDense ? styles.trendBarFillDense : styles.trendBarFillWide,
                {
                  height: `${heightPct}%`,
                  backgroundColor: barColor,
                  opacity: drillBucket && !bar.selected ? 0.42 : 1,
                },
              ]}
            />
          ) : (
            <View style={[styles.trendBarZero, { backgroundColor: theme.colors.border }]} />
          )}
        </View>
        <Text
          numberOfLines={1}
          style={[
            styles.trendBarLabel,
            {
              color: bar.selected ? theme.colors.foreground : theme.colors.foregroundMuted,
              fontFamily: mono,
              fontWeight: bar.selected ? "600" : "400",
            },
          ]}
        >
          {bar.label}
        </Text>
      </Pressable>
    );
  };

  return (
    <View style={styles.sectionBlock}>
      <View style={styles.sectionHeaderRow}>
        <View style={styles.trendHeaderLeft}>
          <Text style={[styles.sectionHeading, { color: theme.colors.foreground }]}>
            {isHourly ? t("usage.trendHourlyTitle") : t("usage.trendDailyTitle")}
          </Text>
          <View testID="usage-trend-unit">
            <StatusTag
              label={metricUnitLabel}
              tone="neutral"
              mono
              platform={platform}
              theme={theme}
            />
          </View>
          {isFallbackDaily ? (
            <View testID="usage-trend-fallback-tag">
              <StatusTag
                label={t("usage.trendFallbackDailySummary", { count: dailyBuckets.length })}
                tone="warning"
                platform={platform}
                theme={theme}
              />
            </View>
          ) : null}
        </View>
        {drillBucket ? (
          <ActionButton
            label={
              drillBucket.kind === "hour"
                ? t("usage.trendDrillHourTag", {
                    hour: String(drillBucket.hour).padStart(2, "0"),
                  })
                : t("usage.trendDrillDayTag", { date: drillBucket.date })
            }
            icon="X"
            variant="outline"
            compactSize
            theme={theme}
            compactLayout={compact}
            onPress={() => onSelectDrill(null)}
          />
        ) : null}
      </View>

      <View
        testID="usage-trend-chart"
        style={[
          styles.trendCard,
          {
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.border,
          },
        ]}
      >
        {bars.length === 0 || activeBarsCount === 0 ? (
          <View style={styles.emptyBlock}>
            <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
              {t("usage.trendEmpty")}
            </Text>
          </View>
        ) : (
          <View style={styles.trendChartRow}>
            <View testID="usage-trend-yaxis" style={styles.trendYAxis}>
              {yTicks.map((tick, idx) => (
                <Text
                  key={`${tick}-${idx}`}
                  numberOfLines={1}
                  style={[
                    styles.trendYAxisLabel,
                    { color: theme.colors.foregroundMuted, fontFamily: mono },
                  ]}
                >
                  {tick}
                </Text>
              ))}
            </View>

            <View style={styles.trendPlotRegion}>
              <View pointerEvents="none" style={styles.trendGridLayer}>
                <View style={[styles.trendGridLine, { backgroundColor: gridLineColor }]} />
                <View style={[styles.trendGridLine, { backgroundColor: gridLineColor }]} />
                <View style={[styles.trendGridLine, { backgroundColor: gridLineColor }]} />
              </View>

              {isDense ? (
                <RNScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  style={styles.trendScrollWrap}
                  contentContainerStyle={styles.trendBarsScrollExpand}
                >
                  <View testID="usage-trend-bars-container" style={styles.trendBarsScrollInner}>
                    {bars.map(renderBarColumn)}
                  </View>
                </RNScrollView>
              ) : (
                <View testID="usage-trend-bars-container" style={styles.trendBarsFillRow}>
                  {bars.map(renderBarColumn)}
                </View>
              )}
            </View>
          </View>
        )}
      </View>
    </View>
  );
});

function formatCacheHitLabel(cached: number, input: number): string {
  const denom = cached + input;
  if (denom <= 0) return "0%";
  return `${Math.round((cached / denom) * 100)}%`;
}

function formatFailRateLabel(failed: number, turns: number): string {
  if (turns <= 0) return "0%";
  return `${Math.round((failed / turns) * 100)}%`;
}

const MemberUsageRow = memo(function MemberUsageRow({
  row,
  index,
  metricKind,
  maxWeight,
  budgetStatus,
  compact,
  platform,
  mono,
  theme,
  onPress,
}: {
  row: MemberUsageSummary;
  index: number;
  metricKind: UsageMetricKind;
  maxWeight: number;
  budgetStatus: BudgetStatusEntry | null;
  compact: boolean;
  platform: PluginScreenProps["layout"]["platform"];
  mono: string;
  theme: PluginScreenProps["theme"];
  onPress?(): void;
}) {
  const { t } = useTeamCollabTranslation();
  const isBot = row.kind === "bot" || row.ownerId === SYSTEM_BOT_MEMBER_ID;
  let weight = row.totalCostUsd;
  if (metricKind === "tokens") weight = row.inputTokens + row.outputTokens;
  else if (metricKind === "turns") weight = row.turns;
  const effectiveWeight = weight > 0 ? weight : row.turns;
  const shareRatio = Math.max(0.04, Math.min(1, effectiveWeight / maxWeight));
  const isLead = index === 0 && effectiveWeight > 0;
  const isSubZero = row.turns > 0 && row.totalCostUsd === 0;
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

  const subZeroTag = isSubZero ? (
    <StatusTag
      label={t("usage.subscriptionZeroBadge")}
      tone="neutral"
      mono
      platform={platform}
      theme={theme}
    />
  ) : null;

  const primaryFigure = formatRankPrimaryFigure(metricKind, row);

  if (compact) {
    return (
      <Pressable
        onPress={onPress}
        style={({ pressed }) => [
          styles.compactMemberCard,
          {
            borderTopWidth: index > 0 ? StyleSheet.hairlineWidth : 0,
            borderTopColor: theme.colors.border,
          },
          pressed && { opacity: 0.78 },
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
            {subZeroTag}
          </View>
          <Text
            style={[
              styles.costFigure,
              {
                color: isLead ? theme.colors.accent : theme.colors.foreground,
              },
            ]}
          >
            {primaryFigure}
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
      </Pressable>
    );
  }

  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.desktopMemberBlock,
        {
          borderTopWidth: index > 0 ? StyleSheet.hairlineWidth : 0,
          borderTopColor: theme.colors.border,
        },
        pressed && { opacity: 0.78 },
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
            {subZeroTag}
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
    </Pressable>
  );
});

const WorkspaceUsageRankRow = memo(function WorkspaceUsageRankRow({
  row,
  index,
  metricKind,
  maxWeight,
  showHostBadge,
  selected,
  compact,
  platform,
  mono,
  theme,
  onPress,
}: {
  row: FederatedWorkspaceUsageDetail;
  index: number;
  metricKind: UsageMetricKind;
  maxWeight: number;
  showHostBadge: boolean;
  selected: boolean;
  compact: boolean;
  platform: PluginScreenProps["layout"]["platform"];
  mono: string;
  theme: PluginScreenProps["theme"];
  onPress(): void;
}) {
  const { t } = useTeamCollabTranslation();
  let weight = row.totalCostUsd;
  if (metricKind === "tokens") weight = row.inputTokens + row.outputTokens;
  else if (metricKind === "turns") weight = row.turns;
  const effectiveWeight = weight > 0 ? weight : row.turns;
  const shareRatio = Math.max(0.04, Math.min(1, effectiveWeight / maxWeight));
  const isLead = index === 0 && effectiveWeight > 0;
  const isSubZero = row.turns > 0 && row.totalCostUsd === 0;
  const tokenTriple = `${formatCompactNumber(row.inputTokens)} / ${formatCompactNumber(row.cachedInputTokens)} / ${formatCompactNumber(row.outputTokens)}`;
  const cacheHit = formatCacheHitLabel(row.cachedInputTokens, row.inputTokens);
  const failRate = formatFailRateLabel(row.failedTurns, row.turns);
  const titleText = row.branch || row.workspaceId;

  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        compact ? styles.compactMemberCard : styles.desktopMemberBlock,
        {
          borderTopWidth: index > 0 ? StyleSheet.hairlineWidth : 0,
          borderTopColor: theme.colors.border,
          backgroundColor: selected ? theme.colors.surface2 : "transparent",
        },
        pressed && { opacity: 0.78 },
      ]}
    >
      {compact ? (
        <>
          <View style={styles.compactMemberHeader}>
            <View style={styles.memberTitleGroup}>
              <Icon name="GitBranch" size={14} color={theme.colors.foregroundMuted} />
              <Text
                numberOfLines={1}
                style={[styles.memberName, { color: theme.colors.foreground, fontFamily: mono }]}
              >
                {titleText}
              </Text>
              {isSubZero ? (
                <StatusTag
                  label={t("usage.subscriptionZeroBadge")}
                  tone="neutral"
                  mono
                  platform={platform}
                  theme={theme}
                />
              ) : null}
            </View>
            <Text
              style={[
                styles.costFigure,
                { color: isLead ? theme.colors.accent : theme.colors.foreground },
              ]}
            >
              {formatRankPrimaryFigure(metricKind, row)}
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
          <Text style={[styles.compactMetricText, { color: theme.colors.foregroundMuted }]}>
            {t("usage.rankCompactStats", {
              turns: row.turns,
              tokens: tokenTriple,
              cacheHit,
              failRate,
            })}
          </Text>
        </>
      ) : (
        <View style={styles.tableDataRow}>
          <View style={[styles.colMember, styles.desktopMemberCell]}>
            <View style={styles.memberTitleGroup}>
              <Icon name="GitBranch" size={14} color={theme.colors.foregroundMuted} />
              <Text
                numberOfLines={1}
                style={[styles.memberName, { color: theme.colors.foreground, fontFamily: mono }]}
              >
                {titleText}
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
              {showHostBadge ? (
                <StatusTag
                  icon="Server"
                  label={row.hostLabel}
                  tone="neutral"
                  platform={platform}
                  theme={theme}
                />
              ) : null}
              {row.zeroChangeTurns > 0 ? (
                <StatusTag
                  label={t("usage.workspaceZeroChangeSub", { count: row.zeroChangeTurns })}
                  tone="neutral"
                  mono
                  platform={platform}
                  theme={theme}
                />
              ) : null}
              {isSubZero ? (
                <StatusTag
                  label={t("usage.subscriptionZeroBadge")}
                  tone="neutral"
                  mono
                  platform={platform}
                  theme={theme}
                />
              ) : null}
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
            {cacheHit}
          </Text>
          <Text
            style={[
              styles.tdNumber,
              styles.colCommits,
              {
                color:
                  row.failedTurns > 0 ? theme.colors.statusDanger : theme.colors.foregroundMuted,
              },
            ]}
          >
            {failRate}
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
      )}
    </Pressable>
  );
});

const ModelUsageRankRow = memo(function ModelUsageRankRow({
  row,
  index,
  metricKind,
  maxWeight,
  selected,
  compact,
  platform,
  mono,
  theme,
  onPress,
}: {
  row: ModelUsageDetail;
  index: number;
  metricKind: UsageMetricKind;
  maxWeight: number;
  selected: boolean;
  compact: boolean;
  platform: PluginScreenProps["layout"]["platform"];
  mono: string;
  theme: PluginScreenProps["theme"];
  onPress(): void;
}) {
  const { t } = useTeamCollabTranslation();
  let weight = row.totalCostUsd;
  if (metricKind === "tokens") weight = row.inputTokens + row.outputTokens;
  else if (metricKind === "turns") weight = row.turns;
  const effectiveWeight = weight > 0 ? weight : row.turns;
  const shareRatio = Math.max(0.04, Math.min(1, effectiveWeight / maxWeight));
  const isLead = index === 0 && effectiveWeight > 0;
  const isSubZero = row.turns > 0 && row.totalCostUsd === 0;
  const tokenTriple = `${formatCompactNumber(row.inputTokens)} / ${formatCompactNumber(row.cachedInputTokens)} / ${formatCompactNumber(row.outputTokens)}`;
  const cacheHit = formatCacheHitLabel(row.cachedInputTokens, row.inputTokens);
  const failRate = formatFailRateLabel(row.failedTurns, row.turns);
  const modelLabel =
    row.model && row.model !== "unknown" ? `${row.provider}/${row.model}` : row.provider;

  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        compact ? styles.compactMemberCard : styles.desktopMemberBlock,
        {
          borderTopWidth: index > 0 ? StyleSheet.hairlineWidth : 0,
          borderTopColor: theme.colors.border,
          backgroundColor: selected ? theme.colors.surface2 : "transparent",
        },
        pressed && { opacity: 0.78 },
      ]}
    >
      {compact ? (
        <>
          <View style={styles.compactMemberHeader}>
            <View style={styles.memberTitleGroup}>
              <Text
                numberOfLines={1}
                style={[styles.memberName, { color: theme.colors.foreground, fontFamily: mono }]}
              >
                {modelLabel}
              </Text>
              {isSubZero ? (
                <StatusTag
                  label={t("usage.subscriptionZeroBadge")}
                  tone="neutral"
                  mono
                  platform={platform}
                  theme={theme}
                />
              ) : null}
            </View>
            <Text
              style={[
                styles.costFigure,
                { color: isLead ? theme.colors.accent : theme.colors.foreground },
              ]}
            >
              {formatRankPrimaryFigure(metricKind, row)}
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
          <Text style={[styles.compactMetricText, { color: theme.colors.foregroundMuted }]}>
            {t("usage.rankCompactStats", {
              turns: row.turns,
              tokens: tokenTriple,
              cacheHit,
              failRate,
            })}
          </Text>
        </>
      ) : (
        <View style={styles.tableDataRow}>
          <View style={[styles.colMember, styles.desktopMemberCell]}>
            <View style={styles.memberTitleGroup}>
              <Text
                numberOfLines={1}
                style={[styles.memberName, { color: theme.colors.foreground, fontFamily: mono }]}
              >
                {modelLabel}
              </Text>
              {isSubZero ? (
                <StatusTag
                  label={t("usage.subscriptionZeroBadge")}
                  tone="neutral"
                  mono
                  platform={platform}
                  theme={theme}
                />
              ) : null}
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
            {cacheHit}
          </Text>
          <Text
            style={[
              styles.tdNumber,
              styles.colCommits,
              {
                color:
                  row.failedTurns > 0 ? theme.colors.statusDanger : theme.colors.foregroundMuted,
              },
            ]}
          >
            {failRate}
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
      )}
    </Pressable>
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
  const { t } = useTeamCollabTranslation();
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
    gap: 16,
  },
  pageColumnCompact: {
    gap: 12,
  },
  pageColumnWide: {
    maxWidth: 1600,
  },
  sharedHeaderCard: {
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  sharedHeaderDesktopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  sharedHeaderRightRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  sharedHeaderCompactStack: {
    gap: 8,
  },
  sharedHeaderCompactTopRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  compactIdentityTrigger: {
    flex: 1,
    minWidth: 0,
  },
  compactHostTrigger: {
    flex: 1.25,
    minWidth: 0,
  },
  compactIconActionsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 0,
  },
  compactHeaderIconBtn: {
    minHeight: 34,
    minWidth: 34,
    paddingHorizontal: 0,
  },
  pickerModalContent: {
    gap: 8,
  },
  pickerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 8,
    borderWidth: 1,
  },
  pickerRowColumn: {
    gap: 4,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 8,
    borderWidth: 1,
  },
  pickerRowHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  pickerRowLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  pickerRowLabel: {
    fontSize: 13,
    fontWeight: "500",
    flexShrink: 1,
  },
  pickerReasonText: {
    fontSize: 12,
    lineHeight: 16,
  },
  pickerFooterRow: {
    flexDirection: "row",
    justifyContent: "flex-end",
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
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
  noticeCardWithAction: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  refreshingBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  noticeTextFlex: {
    flex: 1,
    minWidth: 0,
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
  tabScrollContent: {
    flexGrow: 0,
  },
  efficiencyCard: {
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 8,
  },
  efficiencyTitle: {
    fontSize: 12,
    fontWeight: "500",
  },
  sectionHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 12,
  },
  countMeta: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  trendCard: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
  },
  trendHeaderLeft: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    flexShrink: 1,
  },
  trendChartRow: {
    flexDirection: "row",
    alignItems: "stretch",
    gap: 8,
    width: "100%",
  },
  trendYAxis: {
    width: 46,
    justifyContent: "space-between",
    alignItems: "flex-end",
    paddingTop: 18,
    paddingBottom: 18,
    flexShrink: 0,
  },
  trendYAxisLabel: {
    fontSize: 10,
    fontVariant: ["tabular-nums"],
  },
  trendPlotRegion: {
    flex: 1,
    minWidth: 0,
    position: "relative",
  },
  trendGridLayer: {
    position: "absolute",
    left: 0,
    right: 0,
    top: 20,
    bottom: 20,
    justifyContent: "space-between",
  },
  trendGridLine: {
    height: StyleSheet.hairlineWidth,
    width: "100%",
  },
  trendScrollWrap: {
    width: "100%",
  },
  trendBarsScrollExpand: {
    flexGrow: 1,
    minWidth: "100%",
  },
  trendBarsScrollInner: {
    flexDirection: "row",
    alignItems: "flex-end",
    flexGrow: 1,
    minWidth: "100%",
    gap: 4,
    paddingVertical: 2,
  },
  trendBarsFillRow: {
    flexDirection: "row",
    alignItems: "flex-end",
    width: "100%",
    gap: 6,
    paddingVertical: 2,
  },
  trendBarColumnBase: {
    alignItems: "center",
    gap: 2,
    paddingHorizontal: 2,
    paddingVertical: 2,
    borderRadius: 6,
  },
  trendBarColumnFill: {
    flex: 1,
    minWidth: 0,
  },
  trendBarColumnDense: {
    flex: 1,
    minWidth: 30,
  },
  trendBarColumnDenseCompact: {
    minWidth: 28,
  },
  trendBarValueSlot: {
    height: 16,
    justifyContent: "flex-end",
    alignItems: "center",
  },
  trendBarValueText: {
    fontSize: 10,
    fontVariant: ["tabular-nums"],
  },
  trendBarTrack: {
    height: 88,
    width: "100%",
    justifyContent: "flex-end",
    alignItems: "center",
  },
  trendBarFillWide: {
    width: "56%",
    minWidth: 16,
    maxWidth: 48,
    borderRadius: 4,
    minHeight: 4,
  },
  trendBarFillDense: {
    width: "64%",
    minWidth: 12,
    maxWidth: 24,
    borderRadius: 3,
    minHeight: 4,
  },
  trendBarZero: {
    width: 12,
    height: 2,
    borderRadius: 1,
    opacity: 0.5,
  },
  trendBarLabel: {
    fontSize: 10,
  },
  searchWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 10,
    minHeight: 32,
    minWidth: 220,
    flexGrow: 1,
    maxWidth: 380,
    borderRadius: 8,
    borderWidth: 1,
  },
  searchInput: {
    flex: 1,
    fontSize: 12,
    paddingVertical: 4,
  },
  loadMoreRow: {
    alignItems: "center",
    paddingTop: 4,
  },
  pricingPanelCard: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
    gap: 10,
  },
  pricingHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    flexWrap: "wrap",
  },
  pricingTitleWrap: {
    flex: 1,
    minWidth: 160,
    gap: 2,
  },
  pricingTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  pricingMeta: {
    fontSize: 11,
  },
  pricingTable: {
    gap: 2,
  },
  pricingTableHeader: {
    flexDirection: "row",
    alignItems: "center",
    paddingBottom: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 6,
  },
  pricingTableRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 5,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 6,
  },
  pricingHeaderCell: {
    fontSize: 10,
    fontWeight: "600",
  },
  pricingCellText: {
    fontSize: 11,
  },
  pricingColModel: {
    flex: 2.2,
    minWidth: 120,
  },
  pricingColNum: {
    flex: 0.9,
    textAlign: "right",
  },
});
