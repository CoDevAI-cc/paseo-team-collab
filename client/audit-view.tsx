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
import { copyText, Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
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
import { openWorkspaceWithHistory, type TeamCollabHostEntry } from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";
import {
  ActionButton,
  CompactDropdownTrigger,
  monoFontFamily,
  resolveDateRangeFromPreset,
  SegmentedTabs,
  StatusTag,
  formatShortTimestamp,
  type DateRangePreset,
  type SegmentedOption,
  type StatusTone,
} from "./ui-primitives.js";
import { setWebElementTitle } from "./web.js";

const AUDIT_PAGE_SIZE = 60;
const MAX_AUDIT_QUERY_LIMIT = 500;
const ALL_RISK_FILTER = "__all__" as const;
const ALL_CATEGORY_FILTER = "__all__" as const;
const ALL_MEMBERS_FILTER = "__all__" as const;

type RiskFilterValue = typeof ALL_RISK_FILTER | AuditRiskLevel;
type CategoryFilterValue = typeof ALL_CATEGORY_FILTER | AuditCategory;

export function formatTruncatedDeviceId(deviceReaderId: string): string {
  return deviceReaderId.length > 12 ? `${deviceReaderId.slice(0, 12)}…` : deviceReaderId;
}

export function countActiveAuditFilters(state: {
  rangePreset: DateRangePreset;
  riskFilter: string;
  categoryFilter: string;
  memberFilter: string;
}): number {
  let count = 0;
  if (state.rangePreset !== "7d") count += 1;
  if (state.riskFilter !== ALL_RISK_FILTER) count += 1;
  if (state.categoryFilter !== ALL_CATEGORY_FILTER) count += 1;
  if (state.memberFilter !== ALL_MEMBERS_FILTER) count += 1;
  return count;
}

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
  | "audit.catBudgetAlert"
  | "audit.catDecisionProxy"
  | "audit.catAgent" {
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
    case "decision_proxy":
      return "audit.catDecisionProxy";
    case "agent":
      return "audit.catAgent";
    case "workspace_lifecycle":
    default:
      return "audit.catWorkspaceLifecycle";
  }
}

export const AUDIT_ACTION_LABEL_KEYS = {
  "bot.routing.selected": "audit.actionBotRoutingSelected",
  "bot.routing.fallback": "audit.actionBotRoutingFallback",
  "bot.routing.switched": "audit.actionBotRoutingSwitched",
  "bot.routing.step_down": "audit.actionBotRoutingStepDown",
  "bot.routing.step_down_skipped": "audit.actionBotRoutingStepDownSkipped",
  "bot.routing.step_down_failed": "audit.actionBotRoutingStepDownFailed",
  "bot.routing.escalated": "audit.actionBotRoutingEscalated",
  "bot.routing.escalation_blocked": "audit.actionBotRoutingEscalationBlocked",
  "bot.routing.advisor_failed": "audit.actionBotRoutingAdvisorFailed",
  "bot.dispatch.leaf_blocked": "audit.actionBotDispatchLeafBlocked",
  "bot.dispatch.readonly_blocked": "audit.actionBotDispatchReadonlyBlocked",
  "bot.dispatch.readonly_violation": "audit.actionBotDispatchReadonlyViolation",
} as const;

export type AuditActionLabelKey =
  (typeof AUDIT_ACTION_LABEL_KEYS)[keyof typeof AUDIT_ACTION_LABEL_KEYS];

export function resolveAuditActionLabelKey(action: string): AuditActionLabelKey | null {
  return Object.prototype.hasOwnProperty.call(AUDIT_ACTION_LABEL_KEYS, action)
    ? AUDIT_ACTION_LABEL_KEYS[action as keyof typeof AUDIT_ACTION_LABEL_KEYS]
    : null;
}

export function resolveAuditActionTone(action: string): StatusTone {
  switch (action) {
    case "bot.routing.selected":
    case "bot.routing.switched":
    case "bot.routing.step_down":
      return "accent";
    case "bot.routing.fallback":
    case "bot.routing.step_down_skipped":
    case "bot.routing.escalated":
    case "bot.routing.escalation_blocked":
      return "warning";
    case "bot.routing.step_down_failed":
    case "bot.routing.advisor_failed":
    case "bot.dispatch.leaf_blocked":
    case "bot.dispatch.readonly_blocked":
    case "bot.dispatch.readonly_violation":
      return "danger";
    default:
      return "neutral";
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
  const [filterModalOpen, setFilterModalOpen] = useState(false);
  const [categoryModalOpen, setCategoryModalOpen] = useState(false);
  const [memberModalOpen, setMemberModalOpen] = useState(false);
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const auditReqSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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
    const seq = ++auditReqSeqRef.current;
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
          if (!mountedRef.current || seq !== auditReqSeqRef.current) return;
          setAuditData(res);
          return;
        }

        const direct = await queryAuditDirect(queryInput);
        if (!mountedRef.current || seq !== auditReqSeqRef.current) return;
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
      } catch (err) {
        if (!mountedRef.current || seq !== auditReqSeqRef.current) return;
        setErrorText(err instanceof Error ? err.message : String(err));
      } finally {
        if (mountedRef.current && seq === auditReqSeqRef.current) {
          setLoading(false);
        }
      }
    };

    void run();
    return () => {
      auditReqSeqRef.current += 1;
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
      { value: "decision_proxy", label: t("audit.catDecisionProxy") },
      { value: "agent", label: t("audit.catAgent") },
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

  const activeFilterCount = useMemo(
    () =>
      countActiveAuditFilters({
        rangePreset,
        riskFilter,
        categoryFilter,
        memberFilter,
      }),
    [categoryFilter, memberFilter, rangePreset, riskFilter],
  );

  const selectedCategoryLabel =
    categoryOptions.find((opt) => opt.value === categoryFilter)?.label ?? t("audit.catAll");
  const selectedMemberLabel =
    memberOptions.find((opt) => opt.value === memberFilter)?.label ?? t("usage.memberAll");

  const handleResetFilters = useCallback(() => {
    setRangePreset("7d");
    setRiskFilter(ALL_RISK_FILTER);
    setCategoryFilter(ALL_CATEGORY_FILTER);
    setMemberFilter(ALL_MEMBERS_FILTER);
    setSearchDraft("");
    setAppliedSearch("");
  }, []);

  const searchInputControl = (compactMode: boolean) => (
    <View
      style={[
        compactMode ? styles.searchWrapCompact : styles.searchWrap,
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
  );

  const exportTriggerLabel = exportingFormat
    ? t("usage.copyingAction")
    : t("audit.exportMenuTrigger");

  return (
    <View style={[styles.rootStack, layout.compact && styles.rootStackCompact]}>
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

      {layout.compact ? (
        <View testID="audit-compact-toolbar" style={styles.compactToolbarRow}>
          {searchInputControl(true)}
          <CompactDropdownTrigger
            testID="audit-mobile-filter-trigger"
            icon="SlidersHorizontal"
            label={
              activeFilterCount > 0
                ? t("audit.filterTriggerWithCount", { count: activeFilterCount })
                : t("audit.filterTrigger")
            }
            tone={activeFilterCount > 0 ? "accent" : "default"}
            compactLayout
            theme={theme}
            onPress={() => setFilterModalOpen(true)}
          />
          <CompactDropdownTrigger
            testID="audit-export-trigger"
            icon="Download"
            label={exportTriggerLabel}
            compactLayout
            disabled={exportingFormat !== null}
            theme={theme}
            onPress={() => setExportModalOpen(true)}
          />
        </View>
      ) : (
        <View style={styles.toolbarBlock}>
          <View style={styles.toolbarTopRow}>
            <View style={styles.toolbarLeftGroup}>
              <SegmentedTabs<DateRangePreset>
                options={rangeOptions}
                value={rangePreset}
                onChange={setRangePreset}
                theme={theme}
                compactLayout={false}
              />
              <SegmentedTabs<RiskFilterValue>
                options={riskOptions}
                value={riskFilter}
                onChange={setRiskFilter}
                theme={theme}
                compactLayout={false}
              />
            </View>
            <CompactDropdownTrigger
              testID="audit-export-trigger"
              icon="Download"
              label={exportTriggerLabel}
              compactLayout={false}
              disabled={exportingFormat !== null}
              theme={theme}
              onPress={() => setExportModalOpen(true)}
            />
          </View>

          <View style={styles.toolbarSecondRow}>
            {searchInputControl(false)}
            <CompactDropdownTrigger
              testID="audit-category-trigger"
              label={t("audit.categoryTriggerLabel", { value: selectedCategoryLabel })}
              tone={categoryFilter !== ALL_CATEGORY_FILTER ? "accent" : "default"}
              compactLayout={false}
              theme={theme}
              onPress={() => setCategoryModalOpen(true)}
            />
            <CompactDropdownTrigger
              testID="audit-member-trigger"
              label={t("audit.memberTriggerLabel", { value: selectedMemberLabel })}
              tone={memberFilter !== ALL_MEMBERS_FILTER ? "accent" : "default"}
              compactLayout={false}
              theme={theme}
              onPress={() => setMemberModalOpen(true)}
            />
            {activeFilterCount > 0 || appliedSearch ? (
              <ActionButton
                label={t("audit.resetFiltersAction")}
                variant="ghost"
                compactSize
                theme={theme}
                compactLayout={false}
                onPress={handleResetFilters}
              />
            ) : null}
          </View>
        </View>
      )}

      <Modal
        open={filterModalOpen}
        onOpenChange={setFilterModalOpen}
        title={t("audit.filterModalTitle")}
      >
        <Modal.Content contentContainerStyle={styles.modalStack}>
          <View style={styles.modalSection}>
            <Text style={[styles.modalSectionLabel, { color: theme.colors.foregroundMuted }]}>
              {t("audit.filterTimeRangeLabel")}
            </Text>
            <View style={styles.chipWrapRow}>
              {rangeOptions.map((opt) => (
                <FilterChip
                  key={opt.value}
                  label={opt.label}
                  selected={rangePreset === opt.value}
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() => setRangePreset(opt.value)}
                />
              ))}
            </View>
          </View>

          <View style={styles.modalSection}>
            <Text style={[styles.modalSectionLabel, { color: theme.colors.foregroundMuted }]}>
              {t("audit.filterRiskLabel")}
            </Text>
            <View style={styles.chipWrapRow}>
              {riskOptions.map((opt) => (
                <FilterChip
                  key={opt.value}
                  label={opt.label}
                  selected={riskFilter === opt.value}
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() => setRiskFilter(opt.value)}
                />
              ))}
            </View>
          </View>

          <View style={styles.modalSection}>
            <Text style={[styles.modalSectionLabel, { color: theme.colors.foregroundMuted }]}>
              {t("audit.filterCategoryLabel")}
            </Text>
            <View style={styles.chipWrapRow}>
              {categoryOptions.map((opt) => (
                <FilterChip
                  key={opt.value}
                  label={opt.label}
                  selected={categoryFilter === opt.value}
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() => setCategoryFilter(opt.value)}
                />
              ))}
            </View>
          </View>

          <View style={styles.modalSection}>
            <Text style={[styles.modalSectionLabel, { color: theme.colors.foregroundMuted }]}>
              {t("audit.filterMemberLabel")}
            </Text>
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

          <View style={[styles.modalFooterRow, { borderTopColor: theme.colors.border }]}>
            <ActionButton
              label={t("audit.resetFiltersAction")}
              variant="outline"
              compactSize
              disabled={activeFilterCount === 0 && !searchDraft && !appliedSearch}
              theme={theme}
              compactLayout={layout.compact}
              onPress={handleResetFilters}
            />
            <ActionButton
              label={t("audit.filterDoneAction")}
              variant="primary"
              compactSize
              theme={theme}
              compactLayout={layout.compact}
              onPress={() => setFilterModalOpen(false)}
            />
          </View>
        </Modal.Content>
      </Modal>

      <Modal
        open={categoryModalOpen}
        onOpenChange={setCategoryModalOpen}
        title={t("audit.categoryPickerTitle")}
      >
        <Modal.Content contentContainerStyle={styles.pickerModalList}>
          {categoryOptions.map((opt) => {
            const selected = categoryFilter === opt.value;
            return (
              <Pressable
                key={opt.value}
                accessibilityRole="button"
                accessibilityLabel={opt.label}
                accessibilityState={{ selected }}
                onPress={() => {
                  setCategoryFilter(opt.value);
                  setCategoryModalOpen(false);
                }}
                style={({ pressed }) => [
                  styles.pickerMenuRow,
                  {
                    backgroundColor: selected ? theme.colors.surface2 : "transparent",
                    borderColor: selected ? theme.colors.accent : theme.colors.border,
                  },
                  pressed && { opacity: 0.78 },
                ]}
              >
                <Text style={[styles.pickerMenuLabel, { color: theme.colors.foreground }]}>
                  {opt.label}
                </Text>
                {selected ? <Icon name="Check" size={14} color={theme.colors.accent} /> : null}
              </Pressable>
            );
          })}
        </Modal.Content>
      </Modal>

      <Modal
        open={memberModalOpen}
        onOpenChange={setMemberModalOpen}
        title={t("audit.memberPickerTitle")}
      >
        <Modal.Content contentContainerStyle={styles.pickerModalList}>
          {memberOptions.map((opt) => {
            const selected = memberFilter === opt.value;
            return (
              <Pressable
                key={opt.value}
                accessibilityRole="button"
                accessibilityLabel={opt.label}
                accessibilityState={{ selected }}
                onPress={() => {
                  setMemberFilter(opt.value);
                  setMemberModalOpen(false);
                }}
                style={({ pressed }) => [
                  styles.pickerMenuRow,
                  {
                    backgroundColor: selected ? theme.colors.surface2 : "transparent",
                    borderColor: selected ? theme.colors.accent : theme.colors.border,
                  },
                  pressed && { opacity: 0.78 },
                ]}
              >
                <View style={styles.pickerMenuLeft}>
                  {opt.isBot ? (
                    <Icon name="Bot" size={13} color={theme.colors.foregroundMuted} />
                  ) : null}
                  <Text
                    style={[
                      styles.pickerMenuLabel,
                      {
                        color: theme.colors.foreground,
                        fontFamily: opt.value !== ALL_MEMBERS_FILTER ? mono : undefined,
                      },
                    ]}
                  >
                    {opt.label}
                  </Text>
                </View>
                {selected ? <Icon name="Check" size={14} color={theme.colors.accent} /> : null}
              </Pressable>
            );
          })}
        </Modal.Content>
      </Modal>

      <Modal
        open={exportModalOpen}
        onOpenChange={setExportModalOpen}
        title={t("audit.exportMenuTitle")}
      >
        <Modal.Content contentContainerStyle={styles.pickerModalList}>
          <Pressable
            testID="audit-export-option-csv"
            accessibilityRole="button"
            accessibilityLabel={t("audit.exportCsvAction")}
            disabled={exportingFormat !== null}
            onPress={() => {
              setExportModalOpen(false);
              void handleExport("csv");
            }}
            style={({ pressed }) => [
              styles.pickerMenuRow,
              {
                backgroundColor: "transparent",
                borderColor: theme.colors.border,
                opacity: exportingFormat !== null ? 0.5 : 1,
              },
              pressed && { opacity: 0.78 },
            ]}
          >
            <View style={styles.pickerMenuLeft}>
              <Icon name="Download" size={14} color={theme.colors.foregroundMuted} />
              <Text style={[styles.pickerMenuLabel, { color: theme.colors.foreground }]}>
                {t("audit.exportCsvAction")}
              </Text>
            </View>
          </Pressable>
          <Pressable
            testID="audit-export-option-json"
            accessibilityRole="button"
            accessibilityLabel={t("audit.exportJsonAction")}
            disabled={exportingFormat !== null}
            onPress={() => {
              setExportModalOpen(false);
              void handleExport("json");
            }}
            style={({ pressed }) => [
              styles.pickerMenuRow,
              {
                backgroundColor: "transparent",
                borderColor: theme.colors.border,
                opacity: exportingFormat !== null ? 0.5 : 1,
              },
              pressed && { opacity: 0.78 },
            ]}
          >
            <View style={styles.pickerMenuLeft}>
              <Icon name="Download" size={14} color={theme.colors.foregroundMuted} />
              <Text style={[styles.pickerMenuLabel, { color: theme.colors.foreground }]}>
                {t("audit.exportJsonAction")}
              </Text>
            </View>
          </Pressable>
        </Modal.Content>
      </Modal>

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
                    openWorkspaceWithHistory(navigation, {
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
  const actionLabelKey = resolveAuditActionLabelKey(event.action);
  const actorText = event.actorId ? `@${event.actorId}` : t("audit.actorSystem");

  return (
    <View
      testID={`audit-event-row-${event.auditId}`}
      style={[
        styles.eventRow,
        compact && styles.eventRowCompact,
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
          {actionLabelKey ? (
            <StatusTag
              label={t(actionLabelKey)}
              tone={resolveAuditActionTone(event.action)}
              platform={platform}
              theme={theme}
            />
          ) : null}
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
            ref={
              Platform.OS === "web"
                ? (node: unknown) => {
                    setWebElementTitle(node, event.deviceReaderId ?? undefined);
                  }
                : undefined
            }
            testID={`audit-device-id-${event.auditId}`}
            accessibilityLabel={t("audit.deviceTag", { id: event.deviceReaderId })}
            style={[styles.subMetaText, { color: theme.colors.foregroundMuted, fontFamily: mono }]}
          >
            {t("audit.deviceTag", { id: formatTruncatedDeviceId(event.deviceReaderId) })}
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
  rootStackCompact: {
    gap: 10,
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
  compactToolbarRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  toolbarBlock: {
    gap: 8,
  },
  toolbarTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  toolbarLeftGroup: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    flexShrink: 1,
  },
  toolbarSecondRow: {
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
    minHeight: 30,
    minWidth: 200,
    flexGrow: 1,
    maxWidth: 380,
    borderRadius: 8,
    borderWidth: 1,
  },
  searchWrapCompact: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 8,
    minHeight: 34,
    flex: 1,
    minWidth: 0,
    borderRadius: 8,
    borderWidth: 1,
  },
  searchInput: {
    flex: 1,
    minWidth: 0,
    fontSize: 12,
    paddingVertical: 4,
  },
  modalStack: {
    gap: 14,
  },
  modalSection: {
    gap: 8,
  },
  modalSectionLabel: {
    fontSize: 12,
    fontWeight: "500",
  },
  modalFooterRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  pickerModalList: {
    gap: 6,
  },
  pickerMenuRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 8,
    borderWidth: 1,
  },
  pickerMenuLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexShrink: 1,
    minWidth: 0,
  },
  pickerMenuLabel: {
    fontSize: 13,
    fontWeight: "500",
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
  eventRowCompact: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 6,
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
