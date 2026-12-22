import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type NativeSyntheticEvent,
  type TextInputKeyPressEventData,
} from "react-native";
import {
  useRpc,
  type PluginHostNavigationActions,
  type PluginHostProps,
} from "@getpaseo/plugin/client";
import { copyText, Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  teamCollabAuditExportRpc,
  teamCollabAuditQueryRpc,
  type AuditActorSource,
  type AuditCategory,
  type AuditRiskLevel,
  type UsageExportFormat,
} from "../shared/contracts.js";
import {
  exportFederatedAuditEvents,
  fetchFederatedAuditEvents,
  type FederatedAuditEvent,
  type FederatedAuditResult,
  type FederatedHostStatus,
} from "./federated-observability.js";
import type { TeamCollabHostEntry } from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";
import {
  ActionButton,
  monoFontFamily,
  resolveDateRangeFromPreset,
  SegmentedTabs,
  StatusTag,
  formatShortTimestamp,
  type DateRangePreset,
  type SegmentedOption,
  type StatusTone,
} from "./ui-primitives.js";

const AUDIT_PAGE_SIZE = 60;
const MAX_AUDIT_QUERY_LIMIT = 500;
const ALL_RISK_FILTER = "__all__" as const;
const ALL_CATEGORY_FILTER = "__all__" as const;
const ALL_MEMBERS_FILTER = "__all__" as const;

type RiskFilterValue = typeof ALL_RISK_FILTER | AuditRiskLevel;
type CategoryFilterValue = typeof ALL_CATEGORY_FILTER | AuditCategory;

export interface AuditViewProps {
  teamHosts: readonly TeamCollabHostEntry[];
  hostLabels: ReadonlyMap<string, string>;
  selectedHostId: string | null;
  currentHostId: string | null;
  showHostBadge: boolean;
  hideDegradedBanner?: boolean;
  onDegradedHostsChange?: (hosts: readonly FederatedHostStatus[]) => void;
  memberOptions: readonly { value: string; label: string; isBot?: boolean }[];
  refreshTick: number;
  navigation?: PluginHostNavigationActions;
  theme: PluginHostProps["theme"];
  layout: PluginHostProps["layout"];
}

function resolveRiskStyle(
  risk: AuditRiskLevel,
  theme: PluginHostProps["theme"],
): {
  dotColor: string;
  tone: StatusTone;
  labelKey: "audit.riskTagHigh" | "audit.riskTagMedium" | "audit.riskTagInfo";
} {
  if (risk === "high") {
    return {
      dotColor: theme.colors.statusDanger,
      tone: "danger",
      labelKey: "audit.riskTagHigh",
    };
  }
  if (risk === "medium") {
    return {
      dotColor: theme.colors.statusWarning,
      tone: "warning",
      labelKey: "audit.riskTagMedium",
    };
  }
  return {
    dotColor: theme.colors.foregroundMuted,
    tone: "neutral",
    labelKey: "audit.riskTagInfo",
  };
}

function resolveSourceLabelKey(
  source: AuditActorSource,
):
  | "audit.sourceInPlace"
  | "audit.sourcePluginRpc"
  | "audit.sourcePolicyGuard"
  | "audit.sourceNativeSession"
  | "audit.sourceSettingsSync"
  | "audit.sourceSystem" {
  switch (source) {
    case "in_place_ui":
      return "audit.sourceInPlace";
    case "plugin_rpc":
      return "audit.sourcePluginRpc";
    case "policy_guard":
      return "audit.sourcePolicyGuard";
    case "native_session":
      return "audit.sourceNativeSession";
    case "settings_sync":
      return "audit.sourceSettingsSync";
    case "system":
    default:
      return "audit.sourceSystem";
  }
}

function resolveCategoryLabelKey(
  category: AuditCategory,
):
  | "audit.catPermission"
  | "audit.catPolicyGuard"
  | "audit.catMemberAdmin"
  | "audit.catPolicyChange"
  | "audit.catWorkspaceLifecycle"
  | "audit.catHandoff"
  | "audit.catBudgetAlert" {
  switch (category) {
    case "permission":
      return "audit.catPermission";
    case "policy_guard":
      return "audit.catPolicyGuard";
    case "member_admin":
      return "audit.catMemberAdmin";
    case "policy_change":
      return "audit.catPolicyChange";
    case "handoff":
      return "audit.catHandoff";
    case "budget_alert":
      return "audit.catBudgetAlert";
    case "workspace_lifecycle":
    default:
      return "audit.catWorkspaceLifecycle";
  }
}

export const AuditView = memo(function AuditView({
  teamHosts,
  hostLabels,
  selectedHostId,
  currentHostId,
  showHostBadge,
  hideDegradedBanner = false,
  onDegradedHostsChange,
  memberOptions,
  refreshTick,
  navigation,
  theme,
  layout,
}: AuditViewProps) {
  const { t } = useTeamCollabTranslation();
  const toast = useToast();
  const queryAuditDirect = useRpc(teamCollabAuditQueryRpc);
  const exportAuditDirect = useRpc(teamCollabAuditExportRpc);

  const [rangePreset, setRangePreset] = useState<DateRangePreset>("7d");
  const [riskFilter, setRiskFilter] = useState<RiskFilterValue>(ALL_RISK_FILTER);
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilterValue>(ALL_CATEGORY_FILTER);
  const [memberFilter, setMemberFilter] = useState<string>(ALL_MEMBERS_FILTER);
  const [searchDraft, setSearchDraft] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [visibleLimit, setVisibleLimit] = useState(AUDIT_PAGE_SIZE);
  const searchImeComposingRef = useRef(false);

  const [auditData, setAuditData] = useState<FederatedAuditResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [exportingFormat, setExportingFormat] = useState<UsageExportFormat | null>(null);

  const dateRange = useMemo(() => {
    void refreshTick;
    return resolveDateRangeFromPreset(rangePreset);
  }, [rangePreset, refreshTick]);

  useEffect(() => {
    setVisibleLimit(AUDIT_PAGE_SIZE);
  }, [rangePreset, riskFilter, categoryFilter, memberFilter, appliedSearch, selectedHostId]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setAppliedSearch(searchDraft.trim());
    }, 250);
    return () => clearTimeout(timer);
  }, [searchDraft]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setErrorText(null);

    const queryInput = {
      fromDate: dateRange.fromDate,
      toDate: dateRange.toDate,
      fromTimestamp: dateRange.fromTimestamp,
      toTimestamp: dateRange.toTimestamp,
      riskLevel: riskFilter === ALL_RISK_FILTER ? undefined : riskFilter,
      category: categoryFilter === ALL_CATEGORY_FILTER ? undefined : categoryFilter,
      memberId: memberFilter === ALL_MEMBERS_FILTER ? undefined : memberFilter,
      searchQuery: appliedSearch || undefined,
      limit: visibleLimit,
      offset: 0,
    };

    const run = async () => {
      try {
        const hasFederated = teamHosts.some((h) => Boolean(h.fetchAuditEvents));
        if (hasFederated) {
          const res = await fetchFederatedAuditEvents({
            hosts: teamHosts,
            hostLabels,
            selectedHostId,
            query: queryInput,
          });
          if (!cancelled) {
            setAuditData(res);
            setLoading(false);
          }
          return;
        }

        const direct = await queryAuditDirect(queryInput);
        if (cancelled) return;
        const resolvedId = currentHostId ?? "local";
        const resolvedLabel = hostLabels.get(resolvedId) ?? resolvedId;
        setAuditData({
          events: direct.events.map((ev) => ({
            ...ev,
            hostId: resolvedId,
            hostLabel: resolvedLabel,
          })),
          totalCount: direct.totalCount,
          hasMore: direct.hasMore,
          countsByRisk: direct.countsByRisk,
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
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        setErrorText(err instanceof Error ? err.message : String(err));
        setLoading(false);
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [
    appliedSearch,
    categoryFilter,
    currentHostId,
    dateRange,
    hostLabels,
    memberFilter,
    queryAuditDirect,
    refreshTick,
    riskFilter,
    selectedHostId,
    teamHosts,
    visibleLimit,
  ]);

  const handleExport = useCallback(
    async (format: UsageExportFormat) => {
      if (exportingFormat !== null) return;
      setExportingFormat(format);
      try {
        const exportQuery = {
          fromDate: dateRange.fromDate,
          toDate: dateRange.toDate,
          fromTimestamp: dateRange.fromTimestamp,
          toTimestamp: dateRange.toTimestamp,
          riskLevel: riskFilter === ALL_RISK_FILTER ? undefined : riskFilter,
          category: categoryFilter === ALL_CATEGORY_FILTER ? undefined : categoryFilter,
          memberId: memberFilter === ALL_MEMBERS_FILTER ? undefined : memberFilter,
          searchQuery: appliedSearch || undefined,
        };
        const hasFederated = teamHosts.some((h) => Boolean(h.exportAuditEvents));
        const res = hasFederated
          ? await exportFederatedAuditEvents({
              hosts: teamHosts,
              hostLabels,
              selectedHostId,
              query: exportQuery,
              format,
            })
          : await exportAuditDirect({
              ...exportQuery,
              format,
              limitRows: 10_000,
            });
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
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(t("usage.toastExportFailed", { error: msg }));
      } finally {
        setExportingFormat(null);
      }
    },
    [
      appliedSearch,
      categoryFilter,
      dateRange,
      exportAuditDirect,
      exportingFormat,
      hostLabels,
      memberFilter,
      riskFilter,
      selectedHostId,
      t,
      teamHosts,
      toast,
    ],
  );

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

  const counts = auditData?.countsByRisk ?? { high: 0, medium: 0, info: 0 };
  const totalRiskCount = counts.high + counts.medium + counts.info;
  const riskOptions: readonly SegmentedOption<RiskFilterValue>[] = useMemo(
    () => [
      { value: ALL_RISK_FILTER, label: t("audit.riskAll", { count: totalRiskCount }) },
      { value: "high", label: t("audit.riskHigh", { count: counts.high }) },
      { value: "medium", label: t("audit.riskMedium", { count: counts.medium }) },
      { value: "info", label: t("audit.riskInfo", { count: counts.info }) },
    ],
    [counts.high, counts.info, counts.medium, t, totalRiskCount],
  );

  const categoryOptions: readonly { value: CategoryFilterValue; label: string }[] = useMemo(
    () => [
      { value: ALL_CATEGORY_FILTER, label: t("audit.catAll") },
      { value: "permission", label: t("audit.catPermission") },
      { value: "policy_guard", label: t("audit.catPolicyGuard") },
      { value: "member_admin", label: t("audit.catMemberAdmin") },
      { value: "policy_change", label: t("audit.catPolicyChange") },
      { value: "workspace_lifecycle", label: t("audit.catWorkspaceLifecycle") },
      { value: "handoff", label: t("audit.catHandoff") },
      { value: "budget_alert", label: t("audit.catBudgetAlert") },
    ],
    [t],
  );

  const mono = monoFontFamily(layout.platform);
  const events = auditData?.events ?? [];
  const degradedList = auditData?.degradedHosts ?? [];
  const offlineHosts = degradedList.filter((h) => h.mode === "offline");
  const unsupportedHosts = degradedList.filter((h) => h.mode === "basic");
  const listSep = t("usage.listSeparator");

  useEffect(() => {
    onDegradedHostsChange?.(auditData?.degradedHosts ?? []);
  }, [auditData?.degradedHosts, onDegradedHostsChange]);

  useEffect(() => {
    return () => {
      onDegradedHostsChange?.([]);
    };
  }, [onDegradedHostsChange]);

  return (
    <View style={styles.rootStack}>
      {!hideDegradedBanner && offlineHosts.length > 0 ? (
        <View
          style={[
            styles.noticeCard,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.statusWarning },
          ]}
        >
          <Text style={[styles.noticeText, { color: theme.colors.foregroundMuted }]}>
            {t("audit.offlineNotice", {
              hosts: offlineHosts.map((h) => h.hostLabel).join(listSep),
            })}
          </Text>
        </View>
      ) : null}

      {!hideDegradedBanner && unsupportedHosts.length > 0 ? (
        <View
          style={[
            styles.noticeCard,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          <Text style={[styles.noticeText, { color: theme.colors.foregroundMuted }]}>
            {t("audit.degradedNotice", {
              hosts: unsupportedHosts.map((h) => h.hostLabel).join(listSep),
            })}
          </Text>
        </View>
      ) : null}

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
                exportingFormat === "csv" ? t("usage.copyingAction") : t("audit.exportCsvAction")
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
                exportingFormat === "json" ? t("usage.copyingAction") : t("audit.exportJsonAction")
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

        <View style={styles.toolbarTopRow}>
          <SegmentedTabs<RiskFilterValue>
            options={riskOptions}
            value={riskFilter}
            onChange={setRiskFilter}
            theme={theme}
            compactLayout={layout.compact}
          />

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
              placeholder={t("audit.searchPlaceholder")}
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
        </View>

        <View style={styles.chipWrapRow}>
          {categoryOptions.map((opt) => {
            const selected = categoryFilter === opt.value;
            return (
              <FilterChip
                key={opt.value}
                label={opt.label}
                selected={selected}
                theme={theme}
                compactLayout={layout.compact}
                onPress={() => setCategoryFilter(opt.value)}
              />
            );
          })}
        </View>

        <View style={styles.chipWrapRow}>
          {memberOptions.map((opt) => (
            <FilterChip
              key={opt.value}
              label={opt.label}
              icon={opt.isBot ? "Bot" : undefined}
              selected={memberFilter === opt.value}
              mono={opt.value !== ALL_MEMBERS_FILTER ? mono : undefined}
              theme={theme}
              compactLayout={layout.compact}
              onPress={() => setMemberFilter(opt.value)}
            />
          ))}
        </View>
      </View>

      {errorText ? (
        <View
          style={[
            styles.noticeCard,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.statusDanger },
          ]}
        >
          <Text style={[styles.noticeText, { color: theme.colors.statusDanger }]}>
            {t("audit.loadError", { error: errorText })}
          </Text>
        </View>
      ) : null}

      <View style={styles.sectionHeaderRow}>
        <Text style={[styles.sectionHeading, { color: theme.colors.foreground }]}>
          {t("audit.title")}
        </Text>
        {auditData ? (
          <Text style={[styles.countMeta, { color: theme.colors.foregroundMuted }]}>
            {t("audit.totalCountSummary", {
              shown: events.length,
              total: auditData.totalCount,
            })}
          </Text>
        ) : null}
      </View>

      <View
        style={[
          styles.tableCard,
          { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
        ]}
      >
        {loading && events.length === 0 ? (
          <View style={styles.emptyBlock}>
            <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
              {t("audit.loading")}
            </Text>
          </View>
        ) : null}

        {!loading && events.length === 0 ? (
          <View style={styles.emptyBlock}>
            <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
              {t("audit.empty")}
            </Text>
          </View>
        ) : null}

        {events.map((ev, index) => (
          <AuditEventRow
            key={`${ev.hostId}-${ev.auditId}-${index}`}
            event={ev}
            index={index}
            showHostBadge={showHostBadge}
            compact={layout.compact}
            platform={layout.platform}
            mono={mono}
            theme={theme}
            onOpenWorkspace={
              ev.workspaceId && navigation?.openWorkspace
                ? () =>
                    navigation.openWorkspace({
                      workspaceId: ev.workspaceId!,
                      serverId: ev.hostId,
                    })
                : undefined
            }
          />
        ))}
      </View>

      {auditData?.hasMore && visibleLimit < MAX_AUDIT_QUERY_LIMIT ? (
        <View style={styles.loadMoreRow}>
          <ActionButton
            label={t("audit.loadMoreAction", {
              loaded: events.length,
              total: auditData.totalCount,
            })}
            variant="outline"
            disabled={loading}
            theme={theme}
            compactLayout={layout.compact}
            onPress={() =>
              setVisibleLimit((prev) => Math.min(prev + AUDIT_PAGE_SIZE, MAX_AUDIT_QUERY_LIMIT))
            }
          />
        </View>
      ) : null}
      {auditData?.hasMore && visibleLimit >= MAX_AUDIT_QUERY_LIMIT ? (
        <View style={styles.loadMoreRow}>
          <Text style={[styles.countMeta, { color: theme.colors.foregroundMuted }]}>
            {t("audit.limitReachedHint", { limit: MAX_AUDIT_QUERY_LIMIT })}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

const FilterChip = memo(function FilterChip({
  label,
  icon,
  selected,
  mono,
  theme,
  compactLayout,
  onPress,
}: {
  label: string;
  icon?: string;
  selected: boolean;
  mono?: string;
  theme: PluginHostProps["theme"];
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
            fontFamily: mono,
          },
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
});

const AuditEventRow = memo(function AuditEventRow({
  event,
  index,
  showHostBadge,
  compact,
  platform,
  mono,
  theme,
  onOpenWorkspace,
}: {
  event: FederatedAuditEvent;
  index: number;
  showHostBadge: boolean;
  compact: boolean;
  platform: PluginHostProps["layout"]["platform"];
  mono: string;
  theme: PluginHostProps["theme"];
  onOpenWorkspace?: () => void;
}) {
  const { t } = useTeamCollabTranslation();
  const [expanded, setExpanded] = useState(false);

  const riskDisplay = resolveRiskStyle(event.riskLevel, theme);
  const categoryLabel = t(resolveCategoryLabelKey(event.category));
  const sourceLabel = t(resolveSourceLabelKey(event.actorSource));
  const actorText = event.actorId ? `@${event.actorId}` : t("audit.actorSystem");

  return (
    <View
      style={[
        styles.eventRow,
        {
          borderTopWidth: index > 0 ? StyleSheet.hairlineWidth : 0,
          borderTopColor: theme.colors.border,
        },
      ]}
    >
      <View style={styles.metaRow}>
        <View style={styles.metaLeft}>
          <View style={[styles.riskDot, { backgroundColor: riskDisplay.dotColor }]} />
          <Text
            style={[styles.timestamp, { color: theme.colors.foregroundMuted, fontFamily: mono }]}
          >
            {formatShortTimestamp(event.timestamp)}
          </Text>
          {showHostBadge ? (
            <StatusTag
              icon="Server"
              label={event.hostLabel}
              tone="neutral"
              platform={platform}
              theme={theme}
            />
          ) : null}
          <StatusTag
            label={t(riskDisplay.labelKey)}
            tone={riskDisplay.tone}
            platform={platform}
            theme={theme}
          />
          <StatusTag label={categoryLabel} tone="neutral" platform={platform} theme={theme} />
          <StatusTag label={sourceLabel} tone="neutral" platform={platform} theme={theme} />
          {event.isPersistent ? (
            <StatusTag
              label={t("audit.persistentTag")}
              tone="warning"
              platform={platform}
              theme={theme}
            />
          ) : null}
          {event.isCrossMember ? (
            <StatusTag
              label={t("audit.crossMemberTag")}
              tone="warning"
              platform={platform}
              theme={theme}
            />
          ) : null}
        </View>

        <View style={styles.metaRight}>
          {event.detail ? (
            <ActionButton
              label={expanded ? t("audit.hideDetailAction") : t("audit.showDetailAction")}
              variant="ghost"
              compactSize
              theme={theme}
              compactLayout={compact}
              onPress={() => setExpanded((v) => !v)}
            />
          ) : null}
          {onOpenWorkspace ? (
            <ActionButton
              accessibilityLabel={t("usage.openWorkspaceAction")}
              label={compact ? undefined : t("usage.openWorkspaceAction")}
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

      <Text style={[styles.summaryText, { color: theme.colors.foreground }]}>{event.summary}</Text>

      <View style={styles.subMetaRow}>
        <Text
          style={[styles.subMetaText, { color: theme.colors.foregroundMuted, fontFamily: mono }]}
        >
          {t("audit.actorLabel", { actor: actorText })}
        </Text>
        {event.targetOwnerId ? (
          <Text
            style={[styles.subMetaText, { color: theme.colors.foregroundMuted, fontFamily: mono }]}
          >
            {t("audit.targetLabel", { target: `@${event.targetOwnerId}` })}
          </Text>
        ) : null}
        {event.deviceReaderId ? (
          <Text
            style={[styles.subMetaText, { color: theme.colors.foregroundMuted, fontFamily: mono }]}
          >
            {t("audit.deviceTag", { id: event.deviceReaderId.slice(0, 12) })}
          </Text>
        ) : null}
        <Text
          style={[styles.subMetaText, { color: theme.colors.foregroundMuted, fontFamily: mono }]}
        >
          {event.action}
        </Text>
      </View>

      {expanded && event.detail ? (
        <View
          style={[
            styles.detailBox,
            { backgroundColor: theme.colors.surface2, borderColor: theme.colors.border },
          ]}
        >
          <Text
            selectable
            style={[styles.detailText, { color: theme.colors.foregroundMuted, fontFamily: mono }]}
          >
            {event.detail}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  rootStack: {
    gap: 16,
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
  sectionHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  sectionHeading: {
    fontSize: 14,
    fontWeight: "500",
  },
  countMeta: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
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
  eventRow: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 8,
  },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  metaLeft: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    flexShrink: 1,
  },
  metaRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  riskDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  timestamp: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  summaryText: {
    fontSize: 13,
    lineHeight: 20,
  },
  subMetaRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 12,
  },
  subMetaText: {
    fontSize: 11,
  },
  detailBox: {
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 10,
  },
  detailText: {
    fontSize: 11,
    lineHeight: 16,
  },
  loadMoreRow: {
    alignItems: "center",
    paddingTop: 4,
  },
});
