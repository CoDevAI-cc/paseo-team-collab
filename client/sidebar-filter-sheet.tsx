import React, { memo, useCallback, useMemo, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type NativeSyntheticEvent,
  type TextInputKeyPressEventData,
} from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import type {
  IdentityColorName,
  SavedSidebarView,
  SidebarBotCatalogEntry,
  SidebarFacetFilters,
  SidebarPrStateFacet,
  SidebarStatusFacet,
} from "../shared/contracts.js";
import {
  ALL_PR_STATE_FACETS,
  ALL_STATUS_FACETS,
  buildLabelFacetGroups,
  computeFacetCounts,
  EMPTY_SIDEBAR_FACET_FILTERS,
  isEmptyFacetFilters,
  resolveWorkspaceProjectFacetKey,
} from "../shared/faceted-filters.js";
import {
  isDarkSurface,
  normalizeWorkspaceLabelKey,
  resolveHostIdentityColor,
  resolveMergedStatusColor,
  resolveWorkspaceLabelColors,
} from "../shared/identity-palette.js";
import {
  matchesQuickFilter,
  matchesSidebarSearch,
  SIDEBAR_BOT_MANUAL_KEY,
  SIDEBAR_BOT_SYSTEM_KEY,
  type SidebarFilterCounts,
  type SidebarGroupBy,
  type SidebarQuickFilter,
  type SidebarWorkspaceItem,
} from "../shared/sidebar-model.js";
import { useTeamCollabTranslation } from "./messages.js";
import { saveCrossHostSavedViews } from "./remote-workspaces.js";
import { ActionButton } from "./ui-primitives.js";

function toggleArrayToken<T extends string>(list: readonly T[], target: T): T[] {
  if (list.includes(target)) {
    return list.filter((entry) => entry !== target);
  }
  return [...list, target];
}

function createSavedViewId(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `sv_${Date.now().toString(36)}_${rand}`;
}

export function countActiveFacetSelections(filters: SidebarFacetFilters): number {
  return (
    filters.statuses.length +
    filters.hostIds.length +
    filters.projectKeys.length +
    filters.labels.length +
    filters.prStates.length +
    (filters.botIds?.length ?? 0)
  );
}

export interface SavedViewsQuickBarProps {
  savedViews: readonly SavedSidebarView[];
  activeSavedViewId: string | null;
  facetFilters: SidebarFacetFilters;
  botCatalog?: readonly SidebarBotCatalogEntry[];
  items?: readonly SidebarWorkspaceItem[];
  isCompactOrTouch: boolean;
  mono: string;
  theme: PluginTheme;
  onSelectSavedView(view: SavedSidebarView): void;
  onClearSavedView(): void;
  onRemoveFacetChip(dimension: keyof SidebarFacetFilters, value: string): void;
}

export const SavedViewsQuickBar = memo(function SavedViewsQuickBar({
  savedViews,
  activeSavedViewId,
  facetFilters,
  botCatalog,
  items,
  isCompactOrTouch,
  mono,
  theme,
  onSelectSavedView,
  onClearSavedView,
  onRemoveFacetChip,
}: SavedViewsQuickBarProps) {
  const { t } = useTeamCollabTranslation();

  const activeFacetChips = useMemo(() => {
    const chips: Array<{
      key: string;
      dimension: keyof SidebarFacetFilters;
      rawValue: string;
      label: string;
    }> = [];

    for (const st of facetFilters.statuses) {
      let label: string = st;
      if (st === "running") label = t("filterSheet.statusRunning");
      else if (st === "waiting_permission") label = t("filterSheet.statusWaitingPermission");
      else if (st === "needs_input") label = t("filterSheet.statusNeedsInput");
      else if (st === "attention") label = t("filterSheet.statusAttention");
      else if (st === "error") label = t("filterSheet.statusError");
      else if (st === "unread") label = t("filterSheet.statusUnread");
      else if (st === "idle") label = t("filterSheet.statusIdle");
      chips.push({ key: `st:${st}`, dimension: "statuses", rawValue: st, label });
    }

    for (const hostId of facetFilters.hostIds) {
      chips.push({ key: `host:${hostId}`, dimension: "hostIds", rawValue: hostId, label: hostId });
    }

    for (const proj of facetFilters.projectKeys) {
      const displayProj = proj === "Uncategorized" ? t("sidebarView.groupUncategorized") : proj;
      chips.push({
        key: `proj:${proj}`,
        dimension: "projectKeys",
        rawValue: proj,
        label: displayProj,
      });
    }

    for (const lbl of facetFilters.labels) {
      const displayLbl = lbl.startsWith("=") ? lbl.slice(1) : `${lbl}:*`;
      chips.push({
        key: `lbl:${lbl}`,
        dimension: "labels",
        rawValue: lbl,
        label: displayLbl,
      });
    }

    for (const pr of facetFilters.prStates) {
      let label: string = pr;
      if (pr === "open") label = t("filterSheet.prOpen");
      else if (pr === "draft") label = t("filterSheet.prDraft");
      else if (pr === "merged") label = t("filterSheet.prMerged");
      else if (pr === "conflict") label = t("filterSheet.prConflict");
      else if (pr === "failing_ci") label = t("filterSheet.prFailingCi");
      else if (pr === "none") label = t("filterSheet.prNone");
      chips.push({ key: `pr:${pr}`, dimension: "prStates", rawValue: pr, label });
    }

    const botById = new Map((botCatalog ?? []).map((b) => [b.botId, b]));
    const participantById = new Map<
      string,
      { name: string; shortName: string | null; isDeleted: boolean }
    >();
    for (const item of items ?? []) {
      for (const participant of item.botAttribution?.allBots ?? []) {
        if (!participantById.has(participant.botId)) {
          participantById.set(participant.botId, {
            name: participant.name,
            shortName: participant.shortName ?? null,
            isDeleted: Boolean(participant.isDeleted),
          });
        }
      }
    }
    for (const botId of facetFilters.botIds ?? []) {
      let label: string;
      if (botId === SIDEBAR_BOT_SYSTEM_KEY) {
        label = t("sidebarView.groupBot");
      } else if (botId === SIDEBAR_BOT_MANUAL_KEY) {
        label = t("filterSheet.botManual");
      } else {
        const matched = botById.get(botId);
        const participant = participantById.get(botId);
        const baseLabel =
          matched?.shortName ||
          matched?.name ||
          participant?.shortName ||
          participant?.name ||
          botId;
        label =
          !matched && participant?.isDeleted
            ? t("sidebarView.groupBotDeletedSuffix", { name: baseLabel })
            : baseLabel;
      }
      chips.push({ key: `bot:${botId}`, dimension: "botIds", rawValue: botId, label });
    }

    return chips;
  }, [botCatalog, facetFilters, items, t]);

  if (savedViews.length === 0 && activeFacetChips.length === 0) {
    return null;
  }

  return (
    <ScrollView
      testID="sidebar-saved-views-quick-bar"
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      style={styles.quickBarScroll}
      contentContainerStyle={styles.quickBarWrap}
    >
      {savedViews.map((view) => {
        const selected = activeSavedViewId === view.id;
        return (
          <SavedViewQuickChip
            key={view.id}
            name={view.name}
            selected={selected}
            isCompactOrTouch={isCompactOrTouch}
            theme={theme}
            onPress={() => {
              if (selected) {
                onClearSavedView();
              } else {
                onSelectSavedView(view);
              }
            }}
          />
        );
      })}
      {activeSavedViewId === null
        ? activeFacetChips.map((chip) => (
            <ActiveFacetRemovableChip
              key={chip.key}
              label={chip.label}
              clearLabel={t("sidebarView.clearFilter")}
              isCompactOrTouch={isCompactOrTouch}
              mono={mono}
              theme={theme}
              onRemove={() => onRemoveFacetChip(chip.dimension, chip.rawValue)}
            />
          ))
        : null}
    </ScrollView>
  );
});

const SavedViewQuickChip = memo(function SavedViewQuickChip({
  name,
  selected,
  isCompactOrTouch,
  theme,
  onPress,
}: {
  name: string;
  selected: boolean;
  isCompactOrTouch: boolean;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={name}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.quickViewChip,
        {
          minHeight: isCompactOrTouch ? 28 : 22,
          backgroundColor: selected || hovered ? theme.colors.surface2 : theme.colors.surface1,
          borderColor: selected ? theme.colors.accent : theme.colors.border,
        },
        pressed && styles.pressedDim,
      ]}
    >
      <Icon
        name="Bookmark"
        size={11}
        color={selected ? theme.colors.accent : theme.colors.foregroundMuted}
      />
      <Text
        numberOfLines={1}
        style={[
          styles.quickChipText,
          {
            color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
          },
        ]}
      >
        {name}
      </Text>
    </Pressable>
  );
});

const ActiveFacetRemovableChip = memo(function ActiveFacetRemovableChip({
  label,
  clearLabel,
  isCompactOrTouch,
  mono,
  theme,
  onRemove,
}: {
  label: string;
  clearLabel: string;
  isCompactOrTouch: boolean;
  mono: string;
  theme: PluginTheme;
  onRemove(): void;
}) {
  const [hovered, setHovered] = useState(false);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${label} · ${clearLabel}`}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onRemove}
      style={({ pressed }) => [
        styles.quickViewChip,
        {
          minHeight: isCompactOrTouch ? 28 : 22,
          backgroundColor: hovered ? theme.colors.surface1 : theme.colors.surface2,
          borderColor: theme.colors.accent,
        },
        pressed && styles.pressedDim,
      ]}
    >
      <Text
        numberOfLines={1}
        style={[
          styles.quickChipText,
          {
            color: theme.colors.foreground,
            fontFamily: mono,
          },
        ]}
      >
        {label}
      </Text>
      <Icon name="X" size={10} color={theme.colors.foregroundMuted} />
    </Pressable>
  );
});

export interface SidebarFilterSheetProps {
  items: readonly SidebarWorkspaceItem[];
  searchQuery: string;
  actingMemberId: string | null;
  quickFilter: SidebarQuickFilter;
  quickFilterCounts: SidebarFilterCounts;
  facetFilters: SidebarFacetFilters;
  groupBy: SidebarGroupBy;
  savedViews: readonly SavedSidebarView[];
  activeSavedViewId: string | null;
  labelColorsByHost: ReadonlyMap<string, ReadonlyMap<string, IdentityColorName>>;
  botCatalog?: readonly SidebarBotCatalogEntry[];
  compactLayout: boolean;
  isCompactOrTouch: boolean;
  maxScrollHeight?: number;
  mono: string;
  theme: PluginTheme;
  sheetRef?: (node: unknown) => void;
  onSelectQuickFilter(next: SidebarQuickFilter): void;
  onChangeFacetFilters(next: SidebarFacetFilters): void;
  onApplySavedView(view: SavedSidebarView): void;
  onSelectSavedViewId(id: string | null): void;
  onClearAll(): void;
  onClose(): void;
}

export const SidebarFilterSheet = memo(function SidebarFilterSheet({
  items,
  searchQuery,
  actingMemberId,
  quickFilter,
  quickFilterCounts,
  facetFilters,
  groupBy,
  savedViews,
  activeSavedViewId,
  labelColorsByHost,
  botCatalog,
  compactLayout,
  isCompactOrTouch,
  maxScrollHeight,
  mono,
  theme,
  sheetRef,
  onSelectQuickFilter,
  onChangeFacetFilters,
  onApplySavedView,
  onSelectSavedViewId,
  onClearAll,
  onClose,
}: SidebarFilterSheetProps) {
  const { t } = useTeamCollabTranslation();
  const toast = useToast();
  const isDark = isDarkSurface(theme.colors.surface0);

  const [draftViewName, setDraftViewName] = useState("");
  const [savingView, setSavingView] = useState(false);
  const nameComposingRef = useRef(false);

  const scopedItems = useMemo(
    () =>
      items.filter(
        (item) =>
          matchesSidebarSearch(item, searchQuery) &&
          matchesQuickFilter(item, quickFilter, actingMemberId),
      ),
    [actingMemberId, items, quickFilter, searchQuery],
  );

  const hostOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const hostId of facetFilters.hostIds) {
      map.set(hostId, hostId);
    }
    for (const item of items) {
      if (!item.hostId) continue;
      const existing = map.get(item.hostId);
      const display = item.hostName?.trim() || item.hostId;
      if (!existing || existing === item.hostId) {
        map.set(item.hostId, display);
      }
    }
    return Array.from(map.entries())
      .map(([id, label]) => ({ id, label }))
      .sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
  }, [facetFilters.hostIds, items]);

  const projectOptions = useMemo(() => {
    const set = new Set<string>(facetFilters.projectKeys);
    for (const item of items) {
      set.add(resolveWorkspaceProjectFacetKey(item));
    }
    return Array.from(set).sort((a, b) => {
      if (a === "Uncategorized" && b !== "Uncategorized") return 1;
      if (b === "Uncategorized" && a !== "Uncategorized") return -1;
      return a.localeCompare(b);
    });
  }, [facetFilters.projectKeys, items]);

  const mergedLabelColorCatalog = useMemo(() => {
    const merged = new Map<string, IdentityColorName>();
    for (const hostCatalog of labelColorsByHost.values()) {
      for (const [k, color] of hostCatalog.entries()) {
        if (!merged.has(k)) {
          merged.set(k, color);
        }
      }
    }
    return merged;
  }, [labelColorsByHost]);

  const labelTaxonomy = useMemo(() => {
    const rawLabels: string[] = [];
    for (const item of items) {
      for (const lbl of item.labels) {
        if (lbl) rawLabels.push(lbl);
      }
    }
    for (const token of facetFilters.labels) {
      const cleaned = token.startsWith("=") ? token.slice(1) : token;
      if (cleaned) rawLabels.push(cleaned);
    }
    return buildLabelFacetGroups(rawLabels);
  }, [facetFilters.labels, items]);

  const allLabelCountTokens = useMemo(() => {
    const set = new Set<string>(facetFilters.labels);
    for (const grp of labelTaxonomy.groups) {
      set.add(grp.group);
      for (const lbl of grp.labels) {
        set.add(`=${lbl.toLowerCase()}`);
      }
    }
    for (const lbl of labelTaxonomy.ungrouped) {
      set.add(`=${lbl.toLowerCase()}`);
    }
    return Array.from(set);
  }, [facetFilters.labels, labelTaxonomy]);

  const botOptions = useMemo(() => {
    const map = new Map<string, { id: string; label: string; isDeleted?: boolean }>();
    for (const entry of botCatalog ?? []) {
      map.set(entry.botId, {
        id: entry.botId,
        label: entry.shortName || entry.name,
      });
    }
    for (const item of items) {
      for (const participant of item.botAttribution?.allBots ?? []) {
        if (!map.has(participant.botId)) {
          map.set(participant.botId, {
            id: participant.botId,
            label: participant.shortName || participant.name,
            isDeleted: participant.isDeleted,
          });
        }
      }
    }
    for (const botId of facetFilters.botIds ?? []) {
      if (botId !== SIDEBAR_BOT_SYSTEM_KEY && botId !== SIDEBAR_BOT_MANUAL_KEY && !map.has(botId)) {
        map.set(botId, { id: botId, label: botId });
      }
    }
    const dynamicEntries = Array.from(map.values()).sort(
      (a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id),
    );
    return [
      ...dynamicEntries,
      { id: SIDEBAR_BOT_SYSTEM_KEY, label: t("sidebarView.groupBot") },
      { id: SIDEBAR_BOT_MANUAL_KEY, label: t("filterSheet.botManual") },
    ];
  }, [botCatalog, facetFilters.botIds, items, t]);

  const facetCounts = useMemo(
    () =>
      computeFacetCounts(scopedItems, facetFilters, {
        statuses: ALL_STATUS_FACETS,
        hostIds: hostOptions.map((h) => h.id),
        projectKeys: projectOptions,
        labels: allLabelCountTokens,
        prStates: ALL_PR_STATE_FACETS,
        botIds: botOptions.map((b) => b.id),
      }),
    [allLabelCountTokens, botOptions, facetFilters, hostOptions, projectOptions, scopedItems],
  );

  const hasAnyActiveFilter =
    quickFilter !== "all" || !isEmptyFacetFilters(facetFilters) || activeSavedViewId !== null;

  const updateFacets = useCallback(
    (patch: Partial<SidebarFacetFilters>) => {
      onSelectSavedViewId(null);
      onChangeFacetFilters({
        ...facetFilters,
        ...patch,
      });
    },
    [facetFilters, onChangeFacetFilters, onSelectSavedViewId],
  );

  const handleToggleLabelToken = useCallback(
    (canonicalToken: string, legacyPlain?: string) => {
      let current = facetFilters.labels;
      if (legacyPlain && current.includes(legacyPlain) && !current.includes(canonicalToken)) {
        current = current.filter((item) => item !== legacyPlain);
      } else {
        current = toggleArrayToken(current, canonicalToken);
      }
      updateFacets({ labels: current });
    },
    [facetFilters.labels, updateFacets],
  );

  const handleSaveCurrentView = useCallback(async () => {
    if (savingView) return;
    const trimmedName = draftViewName.trim();
    if (!trimmedName) {
      toast.show(t("filterSheet.toastViewNameRequired"), { variant: "warning" });
      return;
    }

    const existingMatch = savedViews.find(
      (v) => v.name.trim().toLowerCase() === trimmedName.toLowerCase(),
    );
    const nowIso = new Date().toISOString();
    const viewEntry: SavedSidebarView = {
      id: existingMatch ? existingMatch.id : createSavedViewId(),
      name: trimmedName,
      query: searchQuery.trim(),
      quickFilter,
      facets: {
        statuses: [...facetFilters.statuses],
        hostIds: [...facetFilters.hostIds],
        projectKeys: [...facetFilters.projectKeys],
        labels: [...facetFilters.labels],
        prStates: [...facetFilters.prStates],
        botIds: [...(facetFilters.botIds ?? [])],
      },
      groupBy,
      updatedAt: nowIso,
      deletedAt: null,
    };

    const nextList = existingMatch
      ? savedViews.map((v) => (v.id === existingMatch.id ? viewEntry : v))
      : [...savedViews, viewEntry];

    setSavingView(true);
    try {
      await saveCrossHostSavedViews(nextList);
      setDraftViewName("");
      onSelectSavedViewId(viewEntry.id);
      toast.show(t("filterSheet.toastViewSaved", { name: trimmedName }), { variant: "success" });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      toast.error(t("filterSheet.toastViewFailed", { error: msg }));
    } finally {
      setSavingView(false);
    }
  }, [
    draftViewName,
    facetFilters,
    groupBy,
    onSelectSavedViewId,
    quickFilter,
    savedViews,
    savingView,
    searchQuery,
    t,
    toast,
  ]);

  const handleDeleteSavedView = useCallback(
    async (target: SavedSidebarView) => {
      if (savingView) return;
      setSavingView(true);
      try {
        const remaining = savedViews.filter((v) => v.id !== target.id);
        await saveCrossHostSavedViews(remaining);
        if (activeSavedViewId === target.id) {
          onSelectSavedViewId(null);
        }
        toast.show(t("filterSheet.toastViewDeleted", { name: target.name }), { variant: "info" });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        toast.error(t("filterSheet.toastViewFailed", { error: msg }));
      } finally {
        setSavingView(false);
      }
    },
    [activeSavedViewId, onSelectSavedViewId, savedViews, savingView, t, toast],
  );

  const handleNameKeyPress = useCallback(
    (event: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
      const nativeEvt = event.nativeEvent as TextInputKeyPressEventData & {
        isComposing?: boolean;
      };
      if (nativeEvt.isComposing || nameComposingRef.current) {
        return;
      }
      if (nativeEvt.key === "Enter") {
        void handleSaveCurrentView();
      } else if (nativeEvt.key === "Escape") {
        onClose();
      }
    },
    [handleSaveCurrentView, onClose],
  );

  const quickScopeOptions: ReadonlyArray<{
    id: SidebarQuickFilter;
    label: string;
    count: number;
    mono?: boolean;
  }> = useMemo(
    () => [
      { id: "all", label: t("sidebarView.filterAll"), count: quickFilterCounts.all },
      { id: "mine", label: t("sidebarView.filterMine"), count: quickFilterCounts.mine },
      {
        id: "unclaimed",
        label: t("sidebarView.filterUnclaimed"),
        count: quickFilterCounts.unclaimed,
      },
      {
        id: "attention",
        label: t("sidebarView.filterAttention"),
        count: quickFilterCounts.attention,
      },
      {
        id: "bot",
        label: t("sidebarView.filterBot"),
        count: quickFilterCounts.bot,
      },
    ],
    [quickFilterCounts, t],
  );

  const statusOptions: ReadonlyArray<{ value: SidebarStatusFacet; label: string }> = useMemo(
    () => [
      { value: "waiting_permission", label: t("filterSheet.statusWaitingPermission") },
      { value: "needs_input", label: t("filterSheet.statusNeedsInput") },
      { value: "error", label: t("filterSheet.statusError") },
      { value: "unread", label: t("filterSheet.statusUnread") },
      { value: "running", label: t("filterSheet.statusRunning") },
      { value: "attention", label: t("filterSheet.statusAttention") },
      { value: "idle", label: t("filterSheet.statusIdle") },
    ],
    [t],
  );

  const prStateOptions: ReadonlyArray<{
    value: SidebarPrStateFacet;
    label: string;
    accentColor?: string;
  }> = useMemo(
    () => [
      { value: "open", label: t("filterSheet.prOpen"), accentColor: theme.colors.statusSuccess },
      { value: "draft", label: t("filterSheet.prDraft") },
      {
        value: "merged",
        label: t("filterSheet.prMerged"),
        accentColor: resolveMergedStatusColor(isDark),
      },
      {
        value: "conflict",
        label: t("filterSheet.prConflict"),
        accentColor: theme.colors.statusDanger,
      },
      {
        value: "failing_ci",
        label: t("filterSheet.prFailingCi"),
        accentColor: theme.colors.statusDanger,
      },
      { value: "none", label: t("filterSheet.prNone") },
    ],
    [isDark, t, theme.colors.statusDanger, theme.colors.statusSuccess],
  );

  const hasAnyLabels = labelTaxonomy.groups.length > 0 || labelTaxonomy.ungrouped.length > 0;

  return (
    <View
      ref={sheetRef}
      testID="sidebar-filter-sheet"
      style={[
        styles.sheetContainer,
        !isCompactOrTouch && styles.sheetContainerDesktop,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      {/* Sheet Header */}
      <View style={[styles.sheetHeader, { borderBottomColor: theme.colors.border }]}>
        <Text style={[styles.sheetTitle, { color: theme.colors.foreground }]}>
          {t("filterSheet.heading")}
        </Text>
        <View style={styles.sheetHeaderActions}>
          {hasAnyActiveFilter ? (
            <ActionButton
              label={t("filterSheet.clearAllAction")}
              variant="ghost"
              compactSize
              theme={theme}
              compactLayout={compactLayout}
              onPress={onClearAll}
            />
          ) : null}
          <ActionButton
            label={t("filterSheet.closeAction")}
            variant="secondary"
            compactSize
            theme={theme}
            compactLayout={compactLayout}
            onPress={onClose}
          />
        </View>
      </View>

      <ScrollView
        testID="sidebar-filter-sheet-scroll"
        showsVerticalScrollIndicator={true}
        keyboardShouldPersistTaps="handled"
        style={[
          styles.sheetScroll,
          { maxHeight: maxScrollHeight ?? (isCompactOrTouch ? 380 : 340) },
        ]}
        contentContainerStyle={styles.sheetScrollContent}
      >
        {/* 1. Quick Scope */}
        <View style={styles.dimensionBlock}>
          <Text style={[styles.dimensionHeading, { color: theme.colors.foregroundMuted }]}>
            {t("filterSheet.quickSection")}
          </Text>
          <View style={styles.chipsWrap}>
            {quickScopeOptions.map((opt) => (
              <FacetOptionChip
                key={opt.id}
                label={opt.label}
                count={opt.count}
                selected={quickFilter === opt.id}
                monoLabel={opt.mono}
                isCompactOrTouch={isCompactOrTouch}
                mono={mono}
                theme={theme}
                onPress={() => {
                  onSelectSavedViewId(null);
                  onSelectQuickFilter(opt.id);
                }}
              />
            ))}
          </View>
        </View>

        {/* 2. Status Facets */}
        <View style={styles.dimensionBlock}>
          <Text style={[styles.dimensionHeading, { color: theme.colors.foregroundMuted }]}>
            {t("filterSheet.statusSection")}
          </Text>
          <View style={styles.chipsWrap}>
            {statusOptions.map((opt) => (
              <FacetOptionChip
                key={opt.value}
                label={opt.label}
                count={facetCounts.statuses[opt.value] ?? 0}
                selected={facetFilters.statuses.includes(opt.value)}
                isCompactOrTouch={isCompactOrTouch}
                mono={mono}
                theme={theme}
                onPress={() =>
                  updateFacets({
                    statuses: toggleArrayToken(facetFilters.statuses, opt.value),
                  })
                }
              />
            ))}
          </View>
        </View>

        {/* 3. PR / MR State Facets */}
        <View style={styles.dimensionBlock}>
          <Text style={[styles.dimensionHeading, { color: theme.colors.foregroundMuted }]}>
            {t("filterSheet.prSection")}
          </Text>
          <View style={styles.chipsWrap}>
            {prStateOptions.map((opt) => (
              <FacetOptionChip
                key={opt.value}
                label={opt.label}
                count={facetCounts.prStates[opt.value] ?? 0}
                selected={facetFilters.prStates.includes(opt.value)}
                dotColor={opt.accentColor}
                isCompactOrTouch={isCompactOrTouch}
                mono={mono}
                theme={theme}
                onPress={() =>
                  updateFacets({
                    prStates: toggleArrayToken(facetFilters.prStates, opt.value),
                  })
                }
              />
            ))}
          </View>
        </View>

        {/* 4. Host Facets (shown when hosts exist) */}
        {hostOptions.length > 1 || facetFilters.hostIds.length > 0 ? (
          <View style={styles.dimensionBlock}>
            <Text style={[styles.dimensionHeading, { color: theme.colors.foregroundMuted }]}>
              {t("filterSheet.hostSection")}
            </Text>
            <View style={styles.chipsWrap}>
              {hostOptions.map((host) => (
                <FacetOptionChip
                  key={host.id}
                  label={host.label}
                  count={facetCounts.hostIds[host.id] ?? 0}
                  selected={facetFilters.hostIds.includes(host.id)}
                  dotColor={resolveHostIdentityColor(host.id, isDark)}
                  isCompactOrTouch={isCompactOrTouch}
                  mono={mono}
                  theme={theme}
                  onPress={() =>
                    updateFacets({
                      hostIds: toggleArrayToken(facetFilters.hostIds, host.id),
                    })
                  }
                />
              ))}
            </View>
          </View>
        ) : null}

        {/* 5. Project Facets */}
        {projectOptions.length > 0 ? (
          <View style={styles.dimensionBlock}>
            <Text style={[styles.dimensionHeading, { color: theme.colors.foregroundMuted }]}>
              {t("filterSheet.projectSection")}
            </Text>
            <View style={styles.chipsWrap}>
              {projectOptions.map((projKey) => {
                const displayLabel =
                  projKey === "Uncategorized" ? t("sidebarView.groupUncategorized") : projKey;
                return (
                  <FacetOptionChip
                    key={projKey}
                    label={displayLabel}
                    count={facetCounts.projectKeys[projKey] ?? 0}
                    selected={facetFilters.projectKeys.includes(projKey)}
                    isCompactOrTouch={isCompactOrTouch}
                    mono={mono}
                    theme={theme}
                    onPress={() =>
                      updateFacets({
                        projectKeys: toggleArrayToken(facetFilters.projectKeys, projKey),
                      })
                    }
                  />
                );
              })}
            </View>
          </View>
        ) : null}

        {/* 6. Grouped Label Facets */}
        {hasAnyLabels ? (
          <View style={styles.dimensionBlock}>
            <Text style={[styles.dimensionHeading, { color: theme.colors.foregroundMuted }]}>
              {t("filterSheet.labelSection")}
            </Text>
            {labelTaxonomy.groups.map((grp) => {
              const groupSelected = facetFilters.labels.includes(grp.group);
              return (
                <View key={grp.group} style={styles.labelGroupSubBlock}>
                  <View style={styles.chipsWrap}>
                    <FacetOptionChip
                      label={`${grp.group}:*`}
                      count={facetCounts.labels[grp.group] ?? 0}
                      selected={groupSelected}
                      monoLabel
                      isCompactOrTouch={isCompactOrTouch}
                      mono={mono}
                      theme={theme}
                      onPress={() =>
                        updateFacets({
                          labels: toggleArrayToken(facetFilters.labels, grp.group),
                        })
                      }
                    />
                    {grp.labels.map((lbl) => {
                      const exactToken = `=${lbl.toLowerCase()}`;
                      const selected =
                        facetFilters.labels.includes(exactToken) ||
                        facetFilters.labels.includes(lbl);
                      const resolvedColor = resolveWorkspaceLabelColors(
                        lbl,
                        mergedLabelColorCatalog,
                        isDark,
                      );
                      return (
                        <FacetOptionChip
                          key={exactToken}
                          label={lbl}
                          count={facetCounts.labels[exactToken] ?? 0}
                          selected={selected}
                          dotColor={resolvedColor?.foreground}
                          monoLabel
                          isCompactOrTouch={isCompactOrTouch}
                          mono={mono}
                          theme={theme}
                          onPress={() => handleToggleLabelToken(exactToken, lbl)}
                        />
                      );
                    })}
                  </View>
                </View>
              );
            })}

            {labelTaxonomy.ungrouped.length > 0 ? (
              <View style={styles.labelGroupSubBlock}>
                {labelTaxonomy.groups.length > 0 ? (
                  <Text style={[styles.subGroupCaption, { color: theme.colors.foregroundMuted }]}>
                    {t("filterSheet.labelUngrouped")}
                  </Text>
                ) : null}
                <View style={styles.chipsWrap}>
                  {labelTaxonomy.ungrouped.map((lbl) => {
                    const exactToken = `=${lbl.toLowerCase()}`;
                    const selected =
                      facetFilters.labels.includes(exactToken) ||
                      facetFilters.labels.includes(lbl) ||
                      facetFilters.labels.includes(normalizeWorkspaceLabelKey(lbl));
                    const resolvedColor = resolveWorkspaceLabelColors(
                      lbl,
                      mergedLabelColorCatalog,
                      isDark,
                    );
                    return (
                      <FacetOptionChip
                        key={exactToken}
                        label={lbl}
                        count={facetCounts.labels[exactToken] ?? 0}
                        selected={selected}
                        dotColor={resolvedColor?.foreground}
                        monoLabel
                        isCompactOrTouch={isCompactOrTouch}
                        mono={mono}
                        theme={theme}
                        onPress={() => handleToggleLabelToken(exactToken, lbl)}
                      />
                    );
                  })}
                </View>
              </View>
            ) : null}
          </View>
        ) : null}

        {/* 6. Dispatched Bot Facets */}
        {botOptions.length > 0 ? (
          <View style={styles.dimensionBlock}>
            <Text style={[styles.dimensionHeading, { color: theme.colors.foregroundMuted }]}>
              {t("filterSheet.botSection")}
            </Text>
            <View style={styles.chipsWrap}>
              {botOptions.map((bot) => {
                const selected = (facetFilters.botIds ?? []).includes(bot.id);
                const count = facetCounts.botIds?.[bot.id] ?? 0;
                if (
                  !selected &&
                  count === 0 &&
                  bot.id !== SIDEBAR_BOT_MANUAL_KEY &&
                  bot.id !== SIDEBAR_BOT_SYSTEM_KEY
                ) {
                  return null;
                }
                return (
                  <FacetOptionChip
                    key={bot.id}
                    label={
                      bot.isDeleted
                        ? t("sidebarView.groupBotDeletedSuffix", { name: bot.label })
                        : bot.label
                    }
                    count={count}
                    selected={selected}
                    isCompactOrTouch={isCompactOrTouch}
                    mono={mono}
                    theme={theme}
                    onPress={() =>
                      updateFacets({
                        botIds: toggleArrayToken(facetFilters.botIds ?? [], bot.id),
                      })
                    }
                  />
                );
              })}
            </View>
          </View>
        ) : null}

        {/* 7. Saved Views */}
        <View style={[styles.savedViewsBlock, { borderTopColor: theme.colors.border }]}>
          <Text style={[styles.dimensionHeading, { color: theme.colors.foregroundMuted }]}>
            {t("filterSheet.savedViewsSection")}
          </Text>

          {savedViews.length === 0 ? (
            <Text style={[styles.emptySavedHint, { color: theme.colors.foregroundMuted }]}>
              {t("filterSheet.savedViewsEmpty")}
            </Text>
          ) : (
            <View style={styles.savedViewsList}>
              {savedViews.map((view) => {
                const selected = activeSavedViewId === view.id;
                return (
                  <SavedViewRowItem
                    key={view.id}
                    view={view}
                    selected={selected}
                    deleteLabel={t("filterSheet.deleteViewLabel", { name: view.name })}
                    disabled={savingView}
                    isCompactOrTouch={isCompactOrTouch}
                    theme={theme}
                    onSelect={() => onApplySavedView(view)}
                    onDelete={() => void handleDeleteSavedView(view)}
                  />
                );
              })}
            </View>
          )}

          {/* Save Current View Input */}
          <View style={styles.saveViewFormRow}>
            <View
              style={[
                styles.saveViewInputWrap,
                {
                  minHeight: isCompactOrTouch ? 36 : 30,
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <TextInput
                value={draftViewName}
                onChangeText={setDraftViewName}
                placeholder={t("filterSheet.viewNamePlaceholder")}
                placeholderTextColor={theme.colors.foregroundMuted}
                editable={!savingView}
                onKeyPress={handleNameKeyPress}
                {...(Platform.OS === "web"
                  ? ({
                      onCompositionStart: () => {
                        nameComposingRef.current = true;
                      },
                      onCompositionEnd: () => {
                        nameComposingRef.current = false;
                      },
                    } as object)
                  : {})}
                style={[styles.saveViewInput, { color: theme.colors.foreground }]}
              />
            </View>
            <ActionButton
              label={
                savingView ? t("filterSheet.savingViewAction") : t("filterSheet.saveViewAction")
              }
              variant="secondary"
              compactSize
              disabled={savingView || draftViewName.trim().length === 0}
              theme={theme}
              compactLayout={compactLayout}
              onPress={() => void handleSaveCurrentView()}
            />
          </View>
        </View>
      </ScrollView>
    </View>
  );
});

const FacetOptionChip = memo(function FacetOptionChip({
  label,
  count,
  selected,
  dotColor,
  monoLabel = false,
  isCompactOrTouch,
  mono,
  theme,
  onPress,
}: {
  label: string;
  count: number;
  selected: boolean;
  dotColor?: string;
  monoLabel?: boolean;
  isCompactOrTouch: boolean;
  mono: string;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={`${label} ${count}`}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.facetChip,
        {
          minHeight: isCompactOrTouch ? 32 : 24,
          backgroundColor: selected || hovered ? theme.colors.surface2 : theme.colors.surface0,
          borderColor: selected ? theme.colors.accent : theme.colors.border,
          opacity: count === 0 && !selected ? 0.65 : 1,
        },
        pressed && styles.pressedDim,
      ]}
    >
      {dotColor ? <View style={[styles.facetDot, { backgroundColor: dotColor }]} /> : null}
      <Text
        numberOfLines={1}
        style={[
          styles.facetChipLabel,
          {
            color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
            fontFamily: monoLabel ? mono : undefined,
          },
        ]}
      >
        {label}
      </Text>
      <Text
        numberOfLines={1}
        style={[
          styles.facetChipCount,
          {
            color: selected ? theme.colors.accent : theme.colors.foregroundMuted,
            fontFamily: mono,
          },
        ]}
      >
        {count}
      </Text>
    </Pressable>
  );
});

const SavedViewRowItem = memo(function SavedViewRowItem({
  view,
  selected,
  deleteLabel,
  disabled,
  isCompactOrTouch,
  theme,
  onSelect,
  onDelete,
}: {
  view: SavedSidebarView;
  selected: boolean;
  deleteLabel: string;
  disabled: boolean;
  isCompactOrTouch: boolean;
  theme: PluginTheme;
  onSelect(): void;
  onDelete(): void;
}) {
  const [mainHovered, setMainHovered] = useState(false);
  const [delHovered, setDelHovered] = useState(false);

  return (
    <View
      style={[
        styles.savedViewItemShell,
        {
          backgroundColor: selected || mainHovered ? theme.colors.surface2 : theme.colors.surface0,
          borderColor: selected ? theme.colors.accent : theme.colors.border,
        },
      ]}
    >
      {/* Sibling #1: Apply Saved View */}
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected, disabled }}
        accessibilityLabel={view.name}
        disabled={disabled}
        onHoverIn={() => setMainHovered(true)}
        onHoverOut={() => setMainHovered(false)}
        onPress={onSelect}
        style={({ pressed }) => [
          styles.savedViewMainBtn,
          { minHeight: isCompactOrTouch ? 36 : 28 },
          pressed && !disabled && styles.pressedDim,
        ]}
      >
        <Icon
          name={selected ? "Check" : "Bookmark"}
          size={12}
          color={selected ? theme.colors.accent : theme.colors.foregroundMuted}
        />
        <Text numberOfLines={1} style={[styles.savedViewName, { color: theme.colors.foreground }]}>
          {view.name}
        </Text>
      </Pressable>

      {/* Sibling #2: Soft-Delete Saved View */}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={deleteLabel}
        disabled={disabled}
        hitSlop={4}
        onHoverIn={() => setDelHovered(true)}
        onHoverOut={() => setDelHovered(false)}
        onPress={onDelete}
        style={({ pressed }) => [
          styles.savedViewDeleteBtn,
          {
            minWidth: isCompactOrTouch ? 36 : 28,
            minHeight: isCompactOrTouch ? 36 : 28,
          },
          pressed && !disabled && styles.pressedDim,
        ]}
      >
        <Icon
          name="Trash2"
          size={12}
          color={delHovered ? theme.colors.statusDanger : theme.colors.foregroundMuted}
        />
      </Pressable>
    </View>
  );
});

export { EMPTY_SIDEBAR_FACET_FILTERS };

const styles = StyleSheet.create({
  quickBarScroll: {
    flexGrow: 0,
  },
  quickBarWrap: {
    flexDirection: "row",
    flexWrap: "nowrap",
    alignItems: "center",
    gap: 4,
    paddingTop: 2,
  },
  quickViewChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 180,
  },
  quickChipText: {
    fontSize: 11,
    fontWeight: "400",
    flexShrink: 1,
  },
  sheetContainer: {
    width: "100%",
    marginTop: 4,
    borderRadius: 8,
    borderWidth: 1,
    flexShrink: 1,
    minHeight: 0,
    overflow: "hidden",
    zIndex: 45,
  },
  sheetContainerDesktop: {
    width: 480,
    maxWidth: "100%",
    alignSelf: "flex-start",
  },
  sheetHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  sheetTitle: {
    fontSize: 12,
    fontWeight: "500",
    flexShrink: 1,
  },
  sheetHeaderActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  sheetScroll: {
    flexGrow: 0,
    minHeight: 0,
  },
  sheetScrollContent: {
    padding: 12,
    gap: 12,
  },
  dimensionBlock: {
    gap: 6,
  },
  dimensionHeading: {
    fontSize: 11,
    fontWeight: "500",
  },
  subGroupCaption: {
    fontSize: 11,
    fontWeight: "400",
  },
  labelGroupSubBlock: {
    gap: 4,
  },
  chipsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 4,
  },
  facetChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 220,
  },
  facetDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  facetChipLabel: {
    fontSize: 11,
    fontWeight: "400",
    flexShrink: 1,
  },
  facetChipCount: {
    fontSize: 11,
    fontWeight: "400",
    fontVariant: ["tabular-nums"],
  },
  savedViewsBlock: {
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  emptySavedHint: {
    fontSize: 11,
    fontWeight: "400",
    lineHeight: 16,
  },
  savedViewsList: {
    gap: 4,
  },
  savedViewItemShell: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  savedViewMainBtn: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 8,
    minWidth: 0,
  },
  savedViewName: {
    fontSize: 12,
    fontWeight: "400",
    flexShrink: 1,
  },
  savedViewDeleteBtn: {
    alignItems: "center",
    justifyContent: "center",
  },
  saveViewFormRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  saveViewInputWrap: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 8,
    borderRadius: 6,
    borderWidth: 1,
  },
  saveViewInput: {
    flex: 1,
    fontSize: 12,
    paddingVertical: 4,
  },
  pressedDim: {
    opacity: 0.78,
  },
});
